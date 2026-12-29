pub mod config;
pub mod crx;
pub mod device_stats;
pub mod installer;
pub mod parallel_chrome;
pub mod server;
pub mod stitch;
pub mod updater;

use crate::config::{
    get_app_dir, get_data_dir, get_resource_dir, get_system_accent_color, load_settings,
    remove_leftover_scratch, APP_NAME, DEFAULT_PORT, EXTENSION_ID, VERSION,
};
use crate::crx::{ensure_signing_key, install_extension_policy, pack_crx3, uninstall_extension_policy, write_updates_xml};
use crate::installer::{
    default_install_dir, get_setup_defaults as build_setup_defaults, perform_install,
    perform_uninstall, InstallOptions, InstallResult, SetupDefaults,
};
use crate::server::{build_router, AppState};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{LogicalSize, Manager, Size, WindowEvent};

fn cli_arg_value(flag: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter()
        .position(|a| a == flag)
        .and_then(|i| args.get(i + 1).cloned())
}

#[tauri::command]
fn get_os_accent() -> Option<String> {
    get_system_accent_color()
}

#[tauri::command]
fn get_launch_mode() -> String {
    if std::env::args().any(|a| a == "--setup") {
        "setup".to_string()
    } else {
        "app".to_string()
    }
}

#[tauri::command]
fn get_setup_defaults() -> SetupDefaults {
    let src = cli_arg_value("--installer-source").map(PathBuf::from);
    build_setup_defaults(src.as_deref())
}

#[tauri::command]
async fn complete_setup(
    install_dir: String,
    output_dir: String,
    auto_start: bool,
    create_menu_shortcut: bool,
    create_desktop_shortcut: bool,
) -> Result<InstallResult, String> {
    let installer_source = cli_arg_value("--installer-source");
    let opts = InstallOptions {
        installer_source,
        install_dir,
        output_dir,
        auto_start,
        create_menu_shortcut,
        create_desktop_shortcut,
    };
    tokio::task::spawn_blocking(move || perform_install(opts))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn launch_installed_and_exit(app: tauri::AppHandle, installed_exe: String) -> Result<(), String> {
    let p = PathBuf::from(&installed_exe);
    if p.is_file() {
        let mut cmd = std::process::Command::new(&p);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        cmd.spawn().map_err(|e| e.to_string())?;
    }
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn cancel_setup(app: tauri::AppHandle) {
    app.exit(0);
}

pub fn handle_cli() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();

    if args.iter().any(|a| a == "--install-extension") {
        let data_dir = get_data_dir();
        let _ = fs::create_dir_all(&data_dir);
        let crx = data_dir.join("omnigrab.crx");
        let xml = data_dir.join("updates.xml");
        let bundled = get_app_dir().join("omnigrab.crx");
        let res = if bundled.is_file() && !data_dir.join("key.pem").is_file() {
            fs::copy(&bundled, &crx)
                .map_err(|e| e.to_string())
                .and_then(|_| install_extension_policy(&crx, &xml, EXTENSION_ID, VERSION))
        } else {
            ensure_signing_key(None).and_then(|(kp, _, id)| {
                pack_crx3(&get_resource_dir().join("extension"), &kp, &crx, Some(VERSION))?;
                install_extension_policy(&crx, &xml, &id, VERSION)
            })
        };
        match res {
            Ok(v) => {
                println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default());
                return Some(0);
            }
            Err(e) => {
                eprintln!("Error: {}", e);
                return Some(1);
            }
        }
    }

    if args.iter().any(|a| a == "--uninstall-extension") {
        match uninstall_extension_policy(EXTENSION_ID) {
            Ok(v) => {
                println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default());
                return Some(0);
            }
            Err(e) => {
                eprintln!("Error: {}", e);
                return Some(1);
            }
        }
    }

    if args.iter().any(|a| a == "--silent-install") {
        let cfg = load_settings();
        let install_dir = if !cfg.install_dir.trim().is_empty() {
            cfg.install_dir.clone()
        } else {
            default_install_dir().to_string_lossy().to_string()
        };
        let opts = InstallOptions {
            installer_source: cli_arg_value("--installer-source"),
            install_dir,
            output_dir: cfg.output_dir,
            auto_start: cfg.auto_start,
            create_menu_shortcut: true,
            create_desktop_shortcut: false,
        };
        match perform_install(opts) {
            Ok(res) => {
                println!("Installed Video Saver to {}", res.install_dir);
                if !args.iter().any(|a| a == "--no-launch") {
                    let mut cmd = std::process::Command::new(&res.installed_exe);
                    if args.iter().any(|a| a == "--minimized") {
                        cmd.arg("--minimized");
                    }
                    let _ = cmd.spawn();
                }
                return Some(0);
            }
            Err(e) => {
                eprintln!("Silent install failed: {}", e);
                return Some(1);
            }
        }
    }

    if args.iter().any(|a| a == "--uninstall") {
        match perform_uninstall() {
            Ok(()) => {
                println!("Video Saver uninstalled.");
                return Some(0);
            }
            Err(e) => {
                eprintln!("Uninstall failed: {}", e);
                return Some(1);
            }
        }
    }

    if let Some(pos) = args.iter().position(|a| a == "--pack-crx") {
        if args.len() < pos + 4 {
            eprintln!("Usage: video-saver --pack-crx <ext_dir> <out_crx> <out_xml>");
            return Some(2);
        }
        let ext_dir = Path::new(&args[pos + 1]);
        let out_crx = Path::new(&args[pos + 2]);
        let out_xml = Path::new(&args[pos + 3]);
        let tmp_key = std::env::temp_dir().join("vs-ci-key.pem");
        let kp_res = if let Ok(b64) = std::env::var("CRX_SIGNING_KEY_B64") {
            let clean = b64.trim();
            if !clean.is_empty() {
                B64.decode(clean)
                    .map_err(|e| e.to_string())
                    .and_then(|bytes| fs::write(&tmp_key, bytes).map_err(|e| e.to_string()))
                    .map(|_| tmp_key.clone())
            } else {
                ensure_signing_key(None).map(|(p, _, _)| p)
            }
        } else {
            ensure_signing_key(None).map(|(p, _, _)| p)
        };
        let res = kp_res.and_then(|kp| {
            let (_, id, _) = pack_crx3(ext_dir, &kp, out_crx, Some(VERSION))?;
            write_updates_xml(out_crx, out_xml, &id, VERSION)?;
            Ok(id)
        });
        let _ = fs::remove_file(&tmp_key);
        match res {
            Ok(id) => {
                println!("Packed CRX3 for extension ID: {}", id);
                return Some(0);
            }
            Err(e) => {
                eprintln!("CRX pack failed: {}", e);
                return Some(1);
            }
        }
    }

    if args.iter().any(|a| a == "--headless-engine") {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let state = AppState::new(DEFAULT_PORT);
            remove_leftover_scratch(&state.output_dir());
            let app = build_router(state);
            let addr: SocketAddr = ([127, 0, 0, 1], DEFAULT_PORT).into();
            println!("[Video Saver Engine v{}] Listening on http://{}", VERSION, addr);
            let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
            axum::serve(listener, app).await.unwrap();
        });
        return Some(0);
    }

    None
}

pub fn run() {
    if let Some(code) = handle_cli() {
        std::process::exit(code);
    }

    let is_setup = std::env::args().any(|a| a == "--setup");
    let minimized = std::env::args().any(|a| a == "--minimized");

    if is_setup {
        tauri::Builder::default()
            .plugin(tauri_plugin_dialog::init())
            .invoke_handler(tauri::generate_handler![
                get_os_accent,
                get_launch_mode,
                get_setup_defaults,
                complete_setup,
                launch_installed_and_exit,
                cancel_setup
            ])
            .setup(|app| {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.set_title("Video Saver Setup");
                    let _ = w.set_size(Size::Logical(LogicalSize {
                        width: 900.0,
                        height: 680.0,
                    }));
                    let _ = w.center();
                }
                Ok(())
            })
            .run(tauri::generate_context!())
            .expect("error while running Video Saver Setup");
        return;
    }

    let state = AppState::new(DEFAULT_PORT);
    remove_leftover_scratch(&state.output_dir());

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .invoke_handler(tauri::generate_handler![
            get_os_accent,
            get_launch_mode,
            get_setup_defaults,
            complete_setup,
            launch_installed_and_exit,
            cancel_setup
        ])
        .setup(move |app| {
            let st_srv = state.clone();
            tauri::async_runtime::spawn(async move {
                let router = build_router(st_srv);
                let addr: SocketAddr = ([127, 0, 0, 1], DEFAULT_PORT).into();
                if let Ok(listener) = tokio::net::TcpListener::bind(addr).await {
                    let _ = axum::serve(listener, router).await;
                }
            });

            // Native system tray
            let open_i = MenuItem::with_id(app, "open", "Open Video Saver", true, None::<&str>)?;
            let folder_i = MenuItem::with_id(app, "folder", "Open Save Folder", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_i, &folder_i, &quit_i])?;
            let st_tray = state.clone();
            let _tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().cloned().unwrap())
                .tooltip(format!("{} v{}", APP_NAME, VERSION))
                .menu(&menu)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "open" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "folder" => {
                        let _ = crate::config::open_path_in_os(&st_tray.output_dir());
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(w) = tray.app_handle().get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                })
                .build(app)?;

            if minimized {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.hide();
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Video Saver");
}

#[cfg(test)]
mod tests {
    #[test]
    fn embedded_frontend_assets_include_index_html() {
        let ctx: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let assets = ctx.assets();
        let key: tauri::utils::assets::AssetKey = "index.html".into();
        let index = assets
            .get(&key)
            .expect("index.html must be embedded in the binary (enable custom-protocol)");
        let html = std::str::from_utf8(index.as_ref()).expect("index.html should be UTF-8");
        assert!(html.contains("<div id=\"root\">"), "embedded index.html missing root div");
    }
}
