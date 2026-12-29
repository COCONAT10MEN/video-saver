#[allow(unused_imports)]
use crate::config::{
    apply_autostart, apply_autostart_for_exe, get_app_dir, get_config_dir, get_data_dir,
    get_default_output_dir, load_settings, output_ready, save_settings, Settings, APP_NAME, AUTHOR,
    EXTENSION_ID, VERSION,
};
use crate::crx::{ensure_signing_key, install_extension_policy, pack_crx3, uninstall_extension_policy};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use sysinfo::{Pid, System};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupDefaults {
    pub platform: String,
    pub install_dir: String,
    pub output_dir: String,
    pub auto_start: bool,
    pub create_menu_shortcut: bool,
    pub create_desktop_shortcut: bool,
    pub installer_source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallOptions {
    pub installer_source: Option<String>,
    pub install_dir: String,
    pub output_dir: String,
    pub auto_start: bool,
    pub create_menu_shortcut: bool,
    pub create_desktop_shortcut: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallResult {
    pub ok: bool,
    pub installed_exe: String,
    pub install_dir: String,
    pub settings: Settings,
}

pub fn default_install_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(pf) = std::env::var_os("ProgramFiles") {
            return PathBuf::from(pf).join(APP_NAME);
        }
        if let Some(la) = std::env::var_os("LOCALAPPDATA") {
            return PathBuf::from(la).join("Programs").join(APP_NAME);
        }
        return PathBuf::from(r"C:\Program Files").join(APP_NAME);
    }
    #[cfg(target_os = "macos")]
    {
        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
        return home.join("Applications").join(APP_NAME);
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
        home.join(".local/opt/video-saver")
    }
}

pub fn main_exe_name() -> &'static str {
    if cfg!(windows) {
        "VideoSaver.exe"
    } else {
        "VideoSaver"
    }
}

fn is_under_temp_dir(path: &Path) -> bool {
    let tmp = std::env::temp_dir();
    let p_c = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let t_c = fs::canonicalize(&tmp).unwrap_or(tmp);
    p_c.starts_with(&t_c)
}

pub fn get_setup_defaults(installer_source: Option<&Path>) -> SetupDefaults {
    let cfg = load_settings();
    let install_dir = if !cfg.install_dir.trim().is_empty()
        && !is_under_temp_dir(Path::new(cfg.install_dir.trim()))
    {
        PathBuf::from(cfg.install_dir.trim())
    } else {
        default_install_dir()
    };
    let output_dir = if !cfg.output_dir.trim().is_empty() {
        PathBuf::from(cfg.output_dir.trim())
    } else {
        get_default_output_dir()
    };
    let src = installer_source
        .map(|p| p.to_path_buf())
        .unwrap_or_else(get_app_dir);

    SetupDefaults {
        platform: std::env::consts::OS.to_string(),
        install_dir: install_dir.to_string_lossy().to_string(),
        output_dir: output_dir.to_string_lossy().to_string(),
        auto_start: cfg.auto_start,
        create_menu_shortcut: true,
        create_desktop_shortcut: false,
        installer_source: src.to_string_lossy().to_string(),
    }
}

fn stop_existing_instances(target_exe: Option<&Path>) {
    let my_pid = Pid::from_u32(std::process::id());
    let my_exe = std::env::current_exe().ok().and_then(|p| fs::canonicalize(p).ok());
    let target_canon = target_exe.and_then(|p| fs::canonicalize(p).ok());
    let mut sys = System::new();
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    let mut killed_any = false;
    for (pid, proc_) in sys.processes() {
        if *pid == my_pid || proc_.thread_kind().is_some() {
            continue;
        }
        let proc_exe = proc_.exe().and_then(|p| fs::canonicalize(p).ok());
        // Never kill our own running binary (e.g. during in-place update or setup)
        if let (Some(ref me), Some(ref pe)) = (&my_exe, &proc_exe) {
            if me == pe && target_canon.as_ref() != Some(pe) {
                continue;
            }
            if *pid == my_pid {
                continue;
            }
        }
        let should_kill = match (&target_canon, &proc_exe) {
            (Some(t), Some(pe)) => t == pe,
            _ => {
                let name = proc_.name().to_string_lossy().to_lowercase();
                name == "videosaver" || name == "videosaver.exe"
            }
        };
        if should_kill && proc_exe != my_exe {
            let _ = proc_.kill();
            killed_any = true;
        }
    }
    if killed_any {
        std::thread::sleep(std::time::Duration::from_millis(800));
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("Failed creating {}: {}", dst.display(), e))?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let e = entry.map_err(|e| e.to_string())?;
        let from = e.path();
        let to = dst.join(e.file_name());
        if from.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else {
            fs::copy(&from, &to)
                .map_err(|err| format!("Failed copying {} -> {}: {}", from.display(), to.display(), err))?;
        }
    }
    Ok(())
}

pub fn copy_payload_files(src_dir: &Path, dst_dir: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(dst_dir)
        .map_err(|e| format!("Cannot create install folder {}: {}", dst_dir.display(), e))?;

    let target_exe_name = main_exe_name();
    let dst_exe = dst_dir.join(target_exe_name);

    let same_dir = match (fs::canonicalize(src_dir), fs::canonicalize(dst_dir)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    };
    if same_dir {
        if dst_exe.is_file() {
            return Ok(dst_exe);
        }
    } else {
        // Remove legacy Python bundle folders if upgrading
        for old in ["_internal", "app", "companion"] {
            let p = dst_dir.join(old);
            if p.exists() {
                let _ = fs::remove_dir_all(&p);
            }
        }

        // Locate main executable inside source dir
        let candidates = if cfg!(windows) {
            ["VideoSaver.exe", "video-saver.exe"]
        } else {
            ["VideoSaver", "video-saver"]
        };
        let src_exe = candidates
            .iter()
            .map(|n| src_dir.join(n))
            .find(|p| p.is_file())
            .ok_or_else(|| format!("Executable not found in {}", src_dir.display()))?;

        // Replace binary cleanly
        let tmp_exe = dst_dir.join(format!("{}.new", target_exe_name));
        fs::copy(&src_exe, &tmp_exe)
            .map_err(|e| format!("Failed copying executable to {}: {}", tmp_exe.display(), e))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp_exe, fs::Permissions::from_mode(0o755));
        }
        fs::rename(&tmp_exe, &dst_exe)
            .map_err(|e| format!("Failed finalizing executable {}: {}", dst_exe.display(), e))?;

        // Copy extension directory
        let src_ext = src_dir.join("extension");
        if src_ext.is_dir() {
            let dst_ext = dst_dir.join("extension");
            if dst_ext.exists() {
                let _ = fs::remove_dir_all(&dst_ext);
            }
            copy_dir_recursive(&src_ext, &dst_ext)?;
        }

        // Copy optional bundled bin directory (ffmpeg/ffprobe on Windows)
        let src_bin = src_dir.join("bin");
        if src_bin.is_dir() {
            let dst_bin = dst_dir.join("bin");
            if dst_bin.exists() {
                let _ = fs::remove_dir_all(&dst_bin);
            }
            copy_dir_recursive(&src_bin, &dst_bin)?;
        }

        // Copy optional signed CRX and updates.xml
        for f in ["omnigrab.crx", "updates.xml"] {
            let s = src_dir.join(f);
            if s.is_file() {
                fs::copy(&s, dst_dir.join(f))
                    .map_err(|e| format!("Failed copying {}: {}", f, e))?;
            }
        }
    }

    Ok(dst_exe)
}

#[cfg(windows)]
fn create_windows_shortcut(lnk_path: &Path, target_exe: &Path, icon_path: &Path, description: &str) {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    if let Some(parent) = lnk_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let esc = |s: &str| s.replace('\'', "''");
    let work_dir = target_exe.parent().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    let script = format!(
        "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut('{}'); $s.TargetPath = '{}'; $s.WorkingDirectory = '{}'; $s.IconLocation = '{}'; $s.Description = '{}'; $s.Save()",
        esc(&lnk_path.to_string_lossy()),
        esc(&target_exe.to_string_lossy()),
        esc(&work_dir),
        esc(&icon_path.to_string_lossy()),
        esc(description),
    );
    let _ = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}

#[cfg(windows)]
fn register_windows_uninstall(dst_dir: &Path, installed_exe: &Path) {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;
    let subkey = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\VideoSaver";
    let key = RegKey::predef(HKEY_LOCAL_MACHINE)
        .create_subkey(subkey)
        .or_else(|_| RegKey::predef(HKEY_CURRENT_USER).create_subkey(subkey));
    if let Ok((k, _)) = key {
        let _ = k.set_value("DisplayName", &APP_NAME);
        let _ = k.set_value("DisplayVersion", &VERSION);
        let _ = k.set_value("Publisher", &AUTHOR);
        let _ = k.set_value("DisplayIcon", &format!("{},0", installed_exe.to_string_lossy()));
        let _ = k.set_value("InstallLocation", &dst_dir.to_string_lossy().to_string());
        let _ = k.set_value("UninstallString", &format!("\"{}\" --uninstall", installed_exe.to_string_lossy()));
        let _ = k.set_value("URLInfoAbout", &"https://github.com/COCONAT10MEN/video-saver");
        let _ = k.set_value("NoModify", &1u32);
        let _ = k.set_value("NoRepair", &1u32);
    }
}

fn create_shortcuts(dst_dir: &Path, installed_exe: &Path, menu: bool, desktop: bool) {
    let icon = dst_dir.join("extension/icons/icon128.png");

    #[cfg(windows)]
    {
        if menu {
            let start_dir = std::env::var_os("ProgramData")
                .map(|p| PathBuf::from(p).join(r"Microsoft\Windows\Start Menu\Programs"))
                .filter(|d| d.is_dir())
                .or_else(|| {
                    std::env::var_os("APPDATA")
                        .map(|p| PathBuf::from(p).join(r"Microsoft\Windows\Start Menu\Programs"))
                });
            if let Some(dir) = start_dir {
                create_windows_shortcut(
                    &dir.join("Video Saver.lnk"),
                    installed_exe,
                    installed_exe,
                    "Save videos from Google Chrome",
                );
            }
        }
        if desktop {
            if let Some(up) = std::env::var_os("USERPROFILE") {
                create_windows_shortcut(
                    &PathBuf::from(up).join("Desktop").join("Video Saver.lnk"),
                    installed_exe,
                    installed_exe,
                    "Save videos from Google Chrome",
                );
            }
        }
        register_windows_uninstall(dst_dir, installed_exe);
        let _ = icon;
    }

    #[cfg(target_os = "linux")]
    {
        let body = format!(
            "[Desktop Entry]\nType=Application\nName=Video Saver\nComment=Save videos from Google Chrome\nExec=\"{}\"\nIcon={}\nTerminal=false\nCategories=AudioVideo;Network;Utility;\nStartupWMClass=video-saver\n",
            installed_exe.to_string_lossy(),
            icon.to_string_lossy()
        );
        if let Some(home) = dirs::home_dir() {
            if menu {
                let dir = home.join(".local/share/applications");
                let _ = fs::create_dir_all(&dir);
                let _ = fs::write(dir.join("video-saver.desktop"), &body);
                let _ = std::process::Command::new("update-desktop-database").arg(&dir).status();
            }
            if desktop {
                let ddir = home.join("Desktop");
                if ddir.is_dir() {
                    let df = ddir.join("Video Saver.desktop");
                    let _ = fs::write(&df, &body);
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(&df, fs::Permissions::from_mode(0o755));
                }
            }
        }
    }
}

pub fn perform_install(opts: InstallOptions) -> Result<InstallResult, String> {
    let src_dir = opts
        .installer_source
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(get_app_dir);

    let dst_dir = if opts.install_dir.trim().is_empty() {
        default_install_dir()
    } else {
        PathBuf::from(opts.install_dir.trim())
    };
    let out_dir = if opts.output_dir.trim().is_empty() {
        get_default_output_dir()
    } else {
        PathBuf::from(opts.output_dir.trim())
    };

    // Stop any running Video Saver before overwriting binary
    let target_exe = dst_dir.join(main_exe_name());
    stop_existing_instances(Some(&target_exe));

    let installed_exe = copy_payload_files(&src_dir, &dst_dir)?;
    output_ready(&out_dir)?;

    // Install Chrome extension policy
    let data_dir = get_data_dir();
    let _ = fs::create_dir_all(&data_dir);
    let crx = data_dir.join("omnigrab.crx");
    let xml = data_dir.join("updates.xml");
    let bundled_crx = dst_dir.join("omnigrab.crx");
    let ext_dir = dst_dir.join("extension");

    if bundled_crx.is_file() && !data_dir.join("key.pem").is_file() {
        fs::copy(&bundled_crx, &crx).map_err(|e| e.to_string())?;
        install_extension_policy(&crx, &xml, EXTENSION_ID, VERSION)?;
    } else {
        let (kp, _, ext_id) = ensure_signing_key(None)?;
        if ext_dir.is_dir() {
            pack_crx3(&ext_dir, &kp, &crx, Some(VERSION))?;
        }
        install_extension_policy(&crx, &xml, &ext_id, VERSION)?;
    }

    // Save preferences
    let mut cfg = load_settings();
    cfg.install_dir = dst_dir.to_string_lossy().to_string();
    cfg.output_dir = out_dir.to_string_lossy().to_string();
    cfg.auto_start = opts.auto_start;
    cfg.setup_complete = true;
    save_settings(&cfg)?;

    apply_autostart_for_exe(opts.auto_start, &installed_exe);
    create_shortcuts(&dst_dir, &installed_exe, opts.create_menu_shortcut, opts.create_desktop_shortcut);

    Ok(InstallResult {
        ok: true,
        installed_exe: installed_exe.to_string_lossy().to_string(),
        install_dir: dst_dir.to_string_lossy().to_string(),
        settings: cfg,
    })
}

pub fn perform_uninstall() -> Result<(), String> {
    let cfg = load_settings();
    let install_dir = if !cfg.install_dir.trim().is_empty() {
        PathBuf::from(cfg.install_dir.trim())
    } else {
        default_install_dir()
    };
    let target_exe = install_dir.join(main_exe_name());
    stop_existing_instances(Some(&target_exe));
    let _ = uninstall_extension_policy(EXTENSION_ID);
    apply_autostart(false);

    #[cfg(windows)]
    {
        use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
        use winreg::RegKey;
        use std::os::windows::process::CommandExt;
        use std::process::Command;

        if let Some(pd) = std::env::var_os("ProgramData") {
            let _ = fs::remove_file(PathBuf::from(pd).join(r"Microsoft\Windows\Start Menu\Programs\Video Saver.lnk"));
        }
        if let Some(ad) = std::env::var_os("APPDATA") {
            let _ = fs::remove_file(PathBuf::from(ad).join(r"Microsoft\Windows\Start Menu\Programs\Video Saver.lnk"));
        }
        if let Some(up) = std::env::var_os("USERPROFILE") {
            let _ = fs::remove_file(PathBuf::from(up).join("Desktop").join("Video Saver.lnk"));
        }
        let subkey = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\VideoSaver";
        let _ = RegKey::predef(HKEY_LOCAL_MACHINE).delete_subkey_all(subkey);
        let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(subkey);

        let _ = fs::remove_dir_all(get_config_dir());

        if install_dir.is_dir() && !is_under_temp_dir(&install_dir) {
            let cmd_arg = format!(
                "/C ping 127.0.0.1 -n 3 >NUL & rmdir /S /Q \"{}\"",
                install_dir.to_string_lossy()
            );
            let _ = Command::new("cmd.exe")
                .raw_arg(cmd_arg)
                .creation_flags(CREATE_NO_WINDOW)
                .spawn();
        }
    }

    #[cfg(target_os = "linux")]
    {
        if let Some(home) = dirs::home_dir() {
            let apps = home.join(".local/share/applications");
            let _ = fs::remove_file(apps.join("video-saver.desktop"));
            let _ = fs::remove_file(home.join("Desktop").join("Video Saver.desktop"));
            let _ = std::process::Command::new("update-desktop-database").arg(&apps).status();
        }
        let _ = fs::remove_dir_all(get_config_dir());
        let data_dir = get_data_dir();
        let _ = fs::remove_file(data_dir.join("omnigrab.crx"));
        let _ = fs::remove_file(data_dir.join("updates.xml"));
        if install_dir.is_dir() && !is_under_temp_dir(&install_dir) {
            let _ = fs::remove_dir_all(&install_dir);
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_install_dir_is_non_empty() {
        let d = default_install_dir();
        assert!(!d.as_os_str().is_empty());
    }

    #[test]
    fn copy_payload_files_copies_bundle_and_cleans_legacy() {
        let tmp = std::env::temp_dir().join(format!("vs-inst-test-{}", uuid::Uuid::new_v4().simple()));
        let src = tmp.join("src");
        let dst = tmp.join("dst");
        fs::create_dir_all(src.join("extension/icons")).unwrap();
        fs::create_dir_all(src.join("bin")).unwrap();
        fs::create_dir_all(dst.join("_internal")).unwrap();
        fs::create_dir_all(dst.join("app")).unwrap();
        fs::write(src.join(if cfg!(windows) { "video-saver.exe" } else { "video-saver" }), b"fakebin").unwrap();
        fs::write(src.join("extension/manifest.json"), r#"{"name":"VS"}"#).unwrap();
        fs::write(src.join("extension/icons/icon128.png"), b"png").unwrap();
        fs::write(src.join("bin/ffmpeg"), b"ff").unwrap();
        fs::write(src.join("omnigrab.crx"), b"crx").unwrap();

        let exe = copy_payload_files(&src, &dst).unwrap();
        assert_eq!(exe, dst.join(main_exe_name()));
        assert!(exe.is_file());
        assert!(dst.join("extension/manifest.json").is_file());
        assert!(dst.join("extension/icons/icon128.png").is_file());
        assert!(dst.join("bin/ffmpeg").is_file());
        assert!(dst.join("omnigrab.crx").is_file());
        assert!(!dst.join("_internal").exists());
        assert!(!dst.join("app").exists());

        let _ = fs::remove_dir_all(&tmp);
    }
}
