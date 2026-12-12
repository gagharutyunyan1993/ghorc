//! The string table: `ui/strings.json` is embedded and handed to the page before its scripts run.
//! The page cannot load it itself: `connect-src` of the CSP refuses a `fetch` and a JSON import alike.
use std::sync::LazyLock;

use tauri::{Runtime, plugin::TauriPlugin};

const TABLE: &str = include_str!("../ui/strings.json");

/// The string for `key`; the key itself when the table has none (tests/strings.rs rules that out).
pub fn get(key: &str) -> String {
    static PARSED: LazyLock<serde_json::Value> =
        LazyLock::new(|| serde_json::from_str(TABLE).unwrap_or_default());
    PARSED[key].as_str().unwrap_or(key).to_string()
}

pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("strings")
        .js_init_script(concat!(
            "window.GHORC_STRINGS = ",
            include_str!("../ui/strings.json"),
            ";"
        ))
        .build()
}
