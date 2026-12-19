//! The banner "version X is there" (docs/v2/update.md): the newest version of the plugin cache and the
//! command for an administrator terminal. The window runs with the highest rights and the cache is
//! written without them, so it starts nothing out of it.
use ghorc::update::{config_dir, newer, newest};
use serde_json::{Value, json};

/// The version of the plugin cache that is newer than `service`, with the command that installs it.
#[tauri::command(async)]
pub fn update(service: String) -> Option<Value> {
    let (version, _) = newest(&config_dir()).filter(|(version, _)| newer(version, &service))?;
    let exe = ghorc::elev::program_dir().ok()?.join("ghorc.exe");
    // `--relaunch-window`: the installer closes the window, the update opens it again.
    let command = format!("\"{}\" update --relaunch-window", exe.display());
    Some(json!({"version": version, "command": command}))
}
