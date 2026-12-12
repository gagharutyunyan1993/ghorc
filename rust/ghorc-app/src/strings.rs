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

pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    // The primary language of a LANGID is its low 10 bits; 0x19 is Russian.
    let russian = unsafe { GetUserDefaultUILanguage() } & 0x3ff == 0x19;
    tauri::plugin::Builder::new("strings")
        .js_init_script(format!(
            "window.GHORC_STRINGS = {{ru: {}, en: {EN}}}; window.GHORC_OS_LANG = \"{}\";",
            include_str!("../ui/strings.ru.json"),
            if russian { "ru" } else { "en" }
        ))
        .build()
}
