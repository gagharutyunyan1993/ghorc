//! The button "update" of the window (docs/v2/update.md): the `ghorc update` of the newest plugin,
//! whose lines go to the page. It leaves before the installer; `ghorc update` starts it again.
use std::io::{BufRead, BufReader};
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};

use ghorc::update::{INSTALLING, config_dir, newer, newest};
use tauri::{AppHandle, Emitter};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

/// The version of the plugin cache that is newer than `service`; with `start`, installs it.
#[tauri::command(async)]
pub fn update(app: AppHandle, service: String, start: bool) -> Result<Option<String>, String> {
    let found = newest(&config_dir()).filter(|(version, _)| newer(version, &service));
    let Some((version, bin)) = found else {
        return Ok(None);
    };
    if start {
        let mut child = Command::new(bin.join("ghorc.exe"))
            .args(["update", "--yes", "--relaunch-window"])
            // Not the directory of the window: the installer would inherit it and keep it busy.
            .current_dir(&bin)
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?;
        let lines = BufReader::new(child.stdout.take().ok_or("no output")?).lines();
        std::thread::spawn(move || {
            for line in lines.map_while(Result::ok) {
                let leave = line.starts_with(INSTALLING);
                let _ = app.emit("update", line);
                if leave {
                    app.exit(0);
                }
            }
            let _ = app.emit("update-end", child.wait().ok().and_then(|s| s.code()));
        });
    }
    Ok(Some(version))
}
