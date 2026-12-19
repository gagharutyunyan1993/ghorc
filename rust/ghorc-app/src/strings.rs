//! The string tables `ui/strings.{ru,en}.json` are embedded and handed to the page before its scripts run,
//! with the display language of Windows; the page picks the table (`ui/core/lang.js`).
//! The page cannot load them itself: `connect-src` of the CSP refuses a `fetch` and a JSON import alike.
use std::sync::LazyLock;

use tauri::{Runtime, plugin::TauriPlugin};
use windows_sys::Win32::Globalization::GetUserDefaultUILanguage;

const EN: &str = include_str!("../ui/strings.en.json");

/// The English string for `key` (the journal and the page's error frame); the key itself when there is none.
pub fn get(key: &str) -> String {
    static PARSED: LazyLock<serde_json::Value> =
        LazyLock::new(|| serde_json::from_str(EN).unwrap_or_default());
    PARSED[key].as_str().unwrap_or(key).to_string()
}

/// Whether the display language of Windows is Russian.
fn russian() -> bool {
    // The primary language of a LANGID is its low 10 bits; 0x19 is Russian.
    (unsafe { GetUserDefaultUILanguage() } & 0x3ff) == 0x19
}

/// The string for `key` in the display language, for what is shown before there is a page.
pub fn shown(key: &str) -> String {
    let table = if russian() {
        include_str!("../ui/strings.ru.json")
    } else {
        EN
    };
    let table: serde_json::Value = serde_json::from_str(table).unwrap_or_default();
    table[key].as_str().unwrap_or(key).to_string()
}

pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    let russian = russian();
    tauri::plugin::Builder::new("strings")
        .js_init_script(format!(
            "window.GHORC_STRINGS = {{ru: {}, en: {EN}}}; window.GHORC_OS_LANG = \"{}\";",
            include_str!("../ui/strings.ru.json"),
            if russian { "ru" } else { "en" }
        ))
        .build()
}
