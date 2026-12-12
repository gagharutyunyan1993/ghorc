//! The string table: `ui/strings.json` is embedded and handed to the page before its scripts run.
//! The page cannot load it itself: `connect-src` of the CSP refuses a `fetch` and a JSON import alike.
use tauri::{Runtime, plugin::TauriPlugin};

pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("strings")
        .js_init_script(concat!(
            "window.GHORC_STRINGS = ",
            include_str!("../ui/strings.json"),
            ";"
        ))
        .build()
}
