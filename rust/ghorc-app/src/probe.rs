//! Temporary (W1): one line per poll tick in `GHORC_MEASURE_FILE`. W2 replaces it with the `rpc` log.
use std::io::Write;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// The measure build ends itself after `GHORC_MEASURE_SECS`, so that nothing has to end it from outside.
pub fn limit(app: tauri::AppHandle) {
    let secs = std::env::var("GHORC_MEASURE_SECS")
        .ok()
        .and_then(|s| s.parse().ok());
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(secs.unwrap_or(90)));
        app.exit(0);
    });
}

#[tauri::command]
pub fn probe(state: &str) {
    let path = std::env::var_os("GHORC_MEASURE_FILE").unwrap_or_default();
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = writeln!(file, "{ms} {state}");
    }
}
