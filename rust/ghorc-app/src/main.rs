//! The desktop window of ghorc (docs/v2/window-plan.md). Rust only starts it; the tray, the toasts and the
//! polling are JS in `ui/`. Closing the window hides it, so the page lives as long as the tray icon.
#![windows_subsystem = "windows"]

#[cfg(feature = "measure")]
mod probe;
mod strings;

use tauri::{AppHandle, Manager, WindowEvent};
use tauri_plugin_autostart::MacosLauncher;

/// Start without showing the window (the autostart entry).
const TRAY: &str = "--tray";

fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn main() {
    let builder = tauri::Builder::default()
        // First, so that a second start hands over before anything else is set up.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if !args.iter().any(|a| a == TRAY) {
                show(app);
            }
        }))
        .plugin(strings::plugin())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec![TRAY]),
        ))
        .plugin(tauri_plugin_process::init())
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .setup(|app| {
            #[cfg(feature = "measure")]
            probe::limit(app.handle().clone());
            if !std::env::args_os().any(|a| a == TRAY) {
                show(app.handle());
            }
            Ok(())
        });
    #[cfg(feature = "measure")]
    let builder = builder.invoke_handler(tauri::generate_handler![probe::probe]);
    builder
        .run(tauri::generate_context!())
        .expect("error while running ghorc-app");
}
