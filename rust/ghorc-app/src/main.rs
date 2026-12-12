//! The desktop window of ghorc (docs/v2/window-plan.md). Rust starts it, carries the three commands of the
//! page and watches that the page is alive; the tray, the toasts and the polling are JS in `ui/`.
//! Closing the window hides it, so the page lives as long as the tray icon.
#![windows_subsystem = "windows"]

mod bridge;
mod clip;
mod log;
mod strings;
mod update;
mod watch;

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use tauri::{
    AppHandle, Emitter, Manager, RunEvent, State, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

use watch::{Action, Watch};

/// Start without showing the window (the autostart entry).
const TRAY: &str = "--tray";
/// Set to journal every `rpc`, not only the changes (measurements).
const TRACE: &str = "GHORC_APP_TRACE";

#[tauri::command]
async fn rpc(watch: State<'_, Arc<Watch>>, method: String, params: Value) -> Result<Value, Value> {
    if watch.seen(Instant::now()) {
        log::write("page polls");
    }
    let name = bridge::clip_name(&method).to_string();
    let answer = bridge::send(ghorc::transport::pipe_name(), method, params).await;
    let outcome = match &answer {
        Ok(_) => "ok",
        Err(e) => e["code"].as_str().unwrap_or("error"),
    };
    if std::env::var_os(TRACE).is_some() {
        log::write(&format!("rpc {name} {outcome}"));
    }
    static LAST: Mutex<String> = Mutex::new(String::new());
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(line) = bridge::journal(outcome, &mut last) {
        log::write(&line);
    }
    answer
}

#[tauri::command]
async fn copy_plain(window: WebviewWindow, text: String) -> Result<(), String> {
    let owner = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
    tauri::async_runtime::spawn_blocking(move || clip::copy_plain(owner as _, &text))
        .await
        .map_err(|e| e.to_string())?
        .map_err(str::to_string)
}

/// The one window, as tauri.conf.json describes it; at start and when the watchdog replaces it.
fn build_window(app: &AppHandle, visible: bool, focused: bool) -> tauri::Result<WebviewWindow> {
    WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
        .visible(visible)
        .focused(focused)
        .build()
}

fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        // The page asks for the list at once instead of finding the window shown by its polling.
        let _ = app.emit("shown", ());
    }
}

fn recreate(app: &AppHandle) -> tauri::Result<()> {
    // The new window keeps the state of the old one: hidden stays hidden, focus is not taken.
    let (mut visible, mut minimized, mut focused) = (false, false, false);
    if let Some(old) = app.get_webview_window("main") {
        visible = old.is_visible()?;
        minimized = old.is_minimized()?;
        focused = old.is_focused()?;
        old.destroy()?;
    }
    // The label is free only after the event loop has dropped the old window.
    for _ in 0..50 {
        if app.get_webview_window("main").is_none() {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let window = build_window(app, visible, visible && focused && !minimized)?;
    // Minimising a hidden window would put it on the taskbar.
    if minimized && visible {
        window.minimize()?;
    }
    Ok(())
}

fn watchdog(app: AppHandle, watch: Arc<Watch>) {
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_secs(1));
            let done = match watch.check(Instant::now()) {
                Action::Wait => continue,
                Action::Reload => {
                    log::write("page silent: reload");
                    app.get_webview_window("main")
                        .map_or_else(|| recreate(&app), |w| w.reload())
                }
                Action::Recreate => {
                    log::write("page silent: new window");
                    recreate(&app)
                }
            };
            if let Err(e) = done {
                log::write(&format!("watchdog failed: {e}"));
            }
        }
    });
}

fn main() {
    log::panic_hook();
    let watch = Arc::new(Watch::new(Instant::now()));
    tauri::Builder::default()
        // First, so that a second start hands over before anything else is set up.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if !args.iter().any(|a| a == TRAY) {
                show(app);
            }
        }))
        .plugin(strings::plugin())
        .plugin(tauri_plugin_notification::init())
        // Its own name: the uninstaller of the template removes the `Run` value of `productName` also
        // when it runs before a reinstall, and this one must stay then (installer-hooks.nsh).
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name("ghorc-app")
                .args([TRAY])
                .build(),
        )
        .plugin(tauri_plugin_process::init())
        .manage(watch.clone())
        .invoke_handler(tauri::generate_handler![rpc, copy_plain, update::update])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .setup(move |app| {
            log::write("start");
            build_window(app.handle(), false, false)?;
            if !std::env::args_os().any(|a| a == TRAY) {
                show(app.handle());
            }
            watchdog(app.handle().clone(), watch);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building ghorc-app")
        .run(|_app, event| {
            // The watchdog destroys the only window to replace it: that must not end the app.
            // `code` is `None` only then; `exit` from the tray menu carries one.
            if let RunEvent::ExitRequested {
                code: None, api, ..
            } = event
            {
                api.prevent_exit();
            }
        });
}
