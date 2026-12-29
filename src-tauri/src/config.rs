use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

pub const APP_NAME: &str = "Video Saver";
pub const APP_SLUG: &str = "video-saver";
pub const VERSION: &str = "1.0.0";
pub const AUTHOR: &str = "COCONAT10MEN";
pub const GITHUB_REPO: &str = "COCONAT10MEN/video-saver";
pub const EXTENSION_ID: &str = "cdpcomfdponhpnpdhmmkhlpnjjkkhomm";
pub const DEFAULT_PORT: u16 = 8782;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default = "default_output_dir_string")]
    pub output_dir: String,
    #[serde(default = "default_true")]
    pub auto_start: bool,
    #[serde(default = "default_true")]
    pub check_updates: bool,
    #[serde(default)]
    pub max_workers: u32, // 0 = Auto
    #[serde(default = "default_theme")]
    pub theme: String, // "dark" | "light"
    #[serde(default = "default_seed_color")]
    pub seed_color: String, // "#00687A" | "system" | custom hex
    #[serde(default = "default_transparency")]
    pub transparency: String, // "glass" | "reduced"
    #[serde(default = "default_install_dir_string")]
    pub install_dir: String,
    #[serde(default)]
    pub setup_complete: bool,
}

fn default_true() -> bool {
    true
}
fn default_theme() -> String {
    "dark".to_string()
}
fn default_seed_color() -> String {
    "#00687A".to_string()
}
fn default_transparency() -> String {
    "glass".to_string()
}
fn default_output_dir_string() -> String {
    get_default_output_dir().to_string_lossy().to_string()
}
fn default_install_dir_string() -> String {
    get_app_dir().to_string_lossy().to_string()
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            output_dir: default_output_dir_string(),
            auto_start: true,
            check_updates: true,
            max_workers: 0,
            theme: default_theme(),
            seed_color: default_seed_color(),
            transparency: default_transparency(),
            install_dir: default_install_dir_string(),
            setup_complete: false,
        }
    }
}

pub fn get_app_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
}

pub fn get_resource_dir() -> PathBuf {
    let app_dir = get_app_dir();
    if app_dir.join("extension").is_dir() {
        return app_dir;
    }
    if let Ok(cwd) = std::env::current_dir() {
        if cwd.join("extension").is_dir() {
            return cwd;
        }
    }
    app_dir
}

pub fn get_config_dir() -> PathBuf {
    if cfg!(windows) {
        if let Some(la) = std::env::var_os("LOCALAPPDATA") {
            return PathBuf::from(la).join("VideoSaver");
        }
    }
    if cfg!(target_os = "macos") {
        if let Some(home) = dirs::home_dir() {
            return home.join("Library/Application Support/VideoSaver");
        }
    }
    dirs::config_dir()
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".config"))
        .join(APP_SLUG)
}

pub fn get_data_dir() -> PathBuf {
    if cfg!(windows) {
        return get_config_dir();
    }
    if cfg!(target_os = "macos") {
        return dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("Library/Application Support/VideoSaver");
    }
    dirs::data_local_dir()
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".local/share"))
        .join("omnigrab")
}

pub fn get_default_output_dir() -> PathBuf {
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    let legacy = home.join("OmniGrabRecordings");
    if legacy.exists() {
        return legacy;
    }
    let videos = home.join("Videos");
    if videos.exists() {
        return videos.join(APP_NAME);
    }
    legacy
}

pub fn get_scratch_dir(output_dir: &Path) -> PathBuf {
    output_dir.join(".scratch")
}

pub fn get_settings_path() -> PathBuf {
    get_config_dir().join("settings.json")
}

pub fn load_settings() -> Settings {
    let sp = get_settings_path();
    let mut cfg = fs::read_to_string(&sp)
        .ok()
        .and_then(|s| serde_json::from_str::<Settings>(&s).ok())
        .unwrap_or_default();
    if cfg.output_dir.trim().is_empty() {
        cfg.output_dir = default_output_dir_string();
    }
    if cfg.theme != "light" && cfg.theme != "dark" {
        cfg.theme = "dark".to_string();
    }
    if cfg.transparency != "glass" && cfg.transparency != "reduced" {
        cfg.transparency = "glass".to_string();
    }
    cfg.max_workers = cfg.max_workers.min(8);
    cfg
}

pub fn save_settings(cfg: &Settings) -> Result<Settings, String> {
    let sp = get_settings_path();
    if let Some(parent) = sp.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = sp.with_extension("tmp");
    let json = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    fs::write(&tmp, format!("{}\n", json)).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &sp).map_err(|e| e.to_string())?;
    Ok(cfg.clone())
}

pub fn output_ready(output_dir: &Path) -> Result<(), String> {
    fs::create_dir_all(output_dir).map_err(|e| e.to_string())?;
    fs::create_dir_all(get_scratch_dir(output_dir)).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn remove_leftover_scratch(output_dir: &Path) {
    let sc = get_scratch_dir(output_dir);
    if !sc.exists() {
        return;
    }
    if let Ok(entries) = fs::read_dir(&sc) {
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                let _ = fs::remove_dir_all(&p);
            } else {
                let _ = fs::remove_file(&p);
            }
        }
    }
}

pub fn safe_folder_name(title: &str) -> String {
    let mut out = String::with_capacity(title.len());
    for c in title.chars() {
        if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || (c as u32) < 32 {
            out.push(' ');
        } else {
            out.push(c);
        }
    }
    let collapsed = out.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim().trim_matches('.');
    let limited: String = trimmed.chars().take(72).collect();
    if limited.is_empty() {
        "Video".to_string()
    } else {
        limited
    }
}

pub fn make_job_dir(output_dir: &Path, title: &str) -> Result<PathBuf, String> {
    output_ready(output_dir)?;
    let ts = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let dir = output_dir.join(format!("{} - {}", safe_folder_name(title), ts));
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

pub fn is_within_output_dir(output_dir: &Path, target: &Path) -> Option<PathBuf> {
    let base = fs::canonicalize(output_dir).ok()?;
    let cand = fs::canonicalize(target).ok()?;
    if cand.starts_with(&base) {
        Some(cand)
    } else {
        None
    }
}

pub fn find_binary(name: &str) -> String {
    let exe_name = if cfg!(windows) && !name.ends_with(".exe") {
        format!("{}.exe", name)
    } else {
        name.to_string()
    };
    for base in [get_app_dir().join("bin"), get_resource_dir().join("bin")] {
        let c1 = base.join(&exe_name);
        if c1.is_file() {
            return c1.to_string_lossy().to_string();
        }
        let c2 = base.join(name);
        if c2.is_file() {
            return c2.to_string_lossy().to_string();
        }
    }
    if let Some(p) = which_in_path(&exe_name).or_else(|| which_in_path(name)) {
        return p.to_string_lossy().to_string();
    }
    name.to_string()
}

pub fn binary_exists(resolved: &str) -> bool {
    let p = Path::new(resolved);
    if p.is_file() {
        return true;
    }
    which_in_path(resolved).is_some()
}

pub fn which_in_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let cand = dir.join(name);
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

pub fn find_chrome() -> Option<String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if cfg!(windows) {
        for var in ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"] {
            if let Some(base) = std::env::var_os(var) {
                let b = PathBuf::from(base);
                candidates.push(b.join("Google/Chrome/Application/chrome.exe"));
                candidates.push(b.join("Chromium/Application/chrome.exe"));
            }
        }
    } else if cfg!(target_os = "macos") {
        candidates.push(PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"));
        candidates.push(PathBuf::from("/Applications/Chromium.app/Contents/MacOS/Chromium"));
    } else {
        candidates.push(PathBuf::from("/opt/google/chrome/google-chrome"));
        for bin in ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser"] {
            if let Some(p) = which_in_path(bin) {
                candidates.push(p);
            }
        }
    }
    for c in candidates {
        if c.is_file() {
            return Some(c.to_string_lossy().to_string());
        }
    }
    None
}

pub fn get_system_accent_color() -> Option<String> {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Ok(key) = hkcu.open_subkey(r"SOFTWARE\Microsoft\Windows\DWM") {
            if let Ok(abgr) = key.get_value::<u32, _>("AccentColor") {
                let r = (abgr & 0xff) as u8;
                let g = ((abgr >> 8) & 0xff) as u8;
                let b = ((abgr >> 16) & 0xff) as u8;
                return Some(format!("#{:02X}{:02X}{:02X}", r, g, b));
            }
        }
    }
    None
}

pub fn apply_autostart(enabled: bool) {
    let exe = std::env::current_exe().unwrap_or_else(|_| get_app_dir().join(if cfg!(windows) { "VideoSaver.exe" } else { "VideoSaver" }));
    apply_autostart_for_exe(enabled, &exe);
}

pub fn apply_autostart_for_exe(enabled: bool, exe_path: &Path) {
    #[cfg(windows)]
    {
        use winreg::enums::{HKEY_CURRENT_USER, KEY_SET_VALUE};
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Ok(key) = hkcu.open_subkey_with_flags(
            r"Software\Microsoft\Windows\CurrentVersion\Run",
            KEY_SET_VALUE,
        ) {
            if enabled {
                let val = format!("\"{}\" --minimized", exe_path.to_string_lossy());
                let _ = key.set_value("VideoSaver", &val);
            } else {
                let _ = key.delete_value("VideoSaver");
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        let home = match dirs::home_dir() {
            Some(h) => h,
            None => return,
        };
        let svc_dir = home.join(".config/systemd/user");
        let svc_file = svc_dir.join("video-saver.service");
        if enabled {
            if fs::create_dir_all(&svc_dir).is_ok() {
                let body = format!(
                    "[Unit]\nDescription=Video Saver Background Service\nAfter=network.target graphical-session.target\n\n[Service]\nType=simple\nExecStart=\"{}\" --minimized\nRestart=on-failure\nRestartSec=3\n\n[Install]\nWantedBy=default.target\n",
                    exe_path.to_string_lossy()
                );
                let _ = fs::write(&svc_file, body);
                let _ = Command::new("systemctl").args(["--user", "daemon-reload"]).status();
                let _ = Command::new("systemctl").args(["--user", "enable", "video-saver.service"]).status();
            }
        } else {
            let _ = Command::new("systemctl").args(["--user", "disable", "--now", "video-saver.service"]).status();
            let _ = fs::remove_file(&svc_file);
            let _ = Command::new("systemctl").args(["--user", "daemon-reload"]).status();
        }
    }
}

pub fn install_linux_desktop_entry(exe_path: &Path, icon_path: &Path) {
    #[cfg(target_os = "linux")]
    {
        if let Some(home) = dirs::home_dir() {
            let dir = home.join(".local/share/applications");
            let _ = fs::create_dir_all(&dir);
            let body = format!(
                "[Desktop Entry]\nType=Application\nName=Video Saver\nComment=Save videos from Google Chrome\nExec=\"{}\"\nIcon={}\nTerminal=false\nCategories=Network;AudioVideo;\n",
                exe_path.to_string_lossy(),
                icon_path.to_string_lossy()
            );
            let _ = fs::write(dir.join("video-saver.desktop"), body);
        }
    }
}

pub fn open_path_in_os(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        Command::new("cmd")
            .args(["/C", "start", "", &path.to_string_lossy()])
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(path).spawn().map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open").arg(path).spawn().map_err(|e| e.to_string())?;
        Ok(())
    }
}

pub fn open_url_in_os(url: &str) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("Only http(s) URLs allowed".to_string());
    }
    open_path_in_os(Path::new(url))
}
