mod crypt;
mod engine;
mod gdrive;
mod storage;
mod store;
mod workflow;

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};
use tauri_plugin_autostart::ManagerExt;

/// When on, closing the window hides it to the tray instead of quitting.
struct TrayMode(AtomicBool);

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Turns "keep running in the tray and start with Windows" on or off.
#[tauri::command]
fn set_tray_mode(app: AppHandle, on: bool) -> Result<(), String> {
    app.state::<TrayMode>().0.store(on, Ordering::Relaxed);
    let auto = app.autolaunch();
    let r = if on { auto.enable() } else { auto.disable() };
    r.map_err(|e| e.to_string())
}

/// The tray icon's tooltip, such as "Duskvault: 12 changes not backed up".
#[tauri::command]
fn set_tray_status(app: AppHandle, text: String) {
    if let Some(t) = app.tray_by_id("main") {
        let _ = t.set_tooltip(Some(text));
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // A second start (such as from Explorer's right-click) hands its folder to the running app.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            show_main(app);
            if let Some(f) = workflow::open_arg(&args) {
                let _ = app.emit("dv-open", f);
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--tray"]),
        ))
        .manage(TrayMode(AtomicBool::new(false)))
        .setup(|app| {
            let open = MenuItem::with_id(app, "open", "Open Duskvault", true, None::<&str>)?;
            let check = MenuItem::with_id(app, "check", "Check for changes", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &check, &PredefinedMenuItem::separator(app)?, &quit])?;
            TrayIconBuilder::with_id("main")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Duskvault")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "open" => show_main(app),
                    "check" => {
                        show_main(app);
                        let _ = app.emit("dv-tray", "check");
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, e| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;
            // Started with Windows: stay in the tray until asked for.
            if std::env::args().any(|a| a == "--tray") {
                app.state::<TrayMode>().0.store(true, Ordering::Relaxed);
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.hide();
                }
            }
            Ok(())
        })
        .on_window_event(|w, e| {
            if let WindowEvent::CloseRequested { api, .. } = e {
                if w.app_handle().state::<TrayMode>().0.load(Ordering::Relaxed) {
                    api.prevent_close();
                    let _ = w.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            set_tray_mode,
            set_tray_status,
            storage::save_key,
            storage::has_key,
            storage::forget_key,
            storage::test_connection,
            engine::list_projects,
            engine::add_project,
            engine::forget_project,
            engine::list_cloud_projects,
            engine::project_status,
            engine::push_files,
            engine::pull_files,
            engine::set_keep,
            engine::trash_files,
            engine::delete_cloud,
            engine::forget_base,
            engine::check_files,
            engine::pin_version,
            engine::restore_version,
            engine::verify_backups,
            engine::fetch_version,
            engine::lock_files,
            engine::share_link,
            engine::set_passphrase,
            workflow::make_folders,
            workflow::export_package,
            workflow::set_explorer_menu,
            workflow::explorer_menu_on,
            workflow::launch_folder,
            workflow::check_update,
            gdrive::google_sign_in,
            gdrive::google_sign_out,
            gdrive::google_signed_in,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
