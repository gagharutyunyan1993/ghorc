//! The journal of the window, `ghorc-app.log` in the state directory of the service: the exe has no
//! console. At most two files of `MAX_BYTES`, the previous one as `ghorc-app.log.1`.
use std::io::Write;
use std::path::{Path, PathBuf};

use windows_sys::Win32::Foundation::SYSTEMTIME;
use windows_sys::Win32::System::SystemInformation::GetSystemTime;

use crate::strings;

const NAME: &str = "ghorc-app.log";
pub const MAX_BYTES: u64 = 256 * 1024;

/// The state directory of the service, `C:\ProgramData\ghorc\<account>`, by API: the window runs
/// with the highest rights and takes no place from the environment.
pub fn home() -> Option<PathBuf> {
    ghorc::elev::default_home().ok()
}

pub fn write(line: &str) {
    // `install` makes the home; made here it would take the open access of ProgramData.
    if let Some(home) = home().filter(|h| h.is_dir()) {
        write_to(&home, line);
    }
}

/// A failure to write is dropped: there is nowhere to report it.
pub fn write_to(dir: &Path, line: &str) {
    let mut t: SYSTEMTIME = unsafe { std::mem::zeroed() };
    unsafe { GetSystemTime(&mut t) };
    let line = format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z {} {}\n",
        t.wYear,
        t.wMonth,
        t.wDay,
        t.wHour,
        t.wMinute,
        t.wSecond,
        t.wMilliseconds,
        std::process::id(),
        line.replace(['\r', '\n'], " ")
    );
    let path = dir.join(NAME);
    if std::fs::metadata(&path).is_ok_and(|m| m.len() + line.len() as u64 > MAX_BYTES) {
        let _ = std::fs::rename(&path, dir.join(format!("{NAME}.1")));
    }
    let _ = std::fs::create_dir_all(dir);
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = file.write_all(line.as_bytes());
    }
}

pub fn panic_hook() {
    std::panic::set_hook(Box::new(|info| {
        write(&format!("{}: {info}", strings::get("log.panic")));
    }));
}
