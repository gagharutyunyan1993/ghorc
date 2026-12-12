//! Text to the clipboard past the clipboard history and the cloud clipboard (A21): logs may hold paths
//! and keys, so the three formats Windows looks for are set before the text.

use std::sync::Mutex;
use std::time::Duration;

use windows_sys::Win32::Foundation::{GlobalFree, HWND};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};

pub const TEXT_MAX_BYTES: usize = 1024 * 1024;
const CF_UNICODETEXT: u32 = 13;
/// Each takes a DWORD 0: not for monitors, not for the history, not for the cloud.
const FORMATS: [&str; 3] = [
    "ExcludeClipboardContentFromMonitorProcessing",
    "CanIncludeInClipboardHistory",
    "CanUploadToCloudClipboard",
];
/// Another program may hold the clipboard for a moment.
const OPEN_TRIES: u32 = 20;
const OPEN_PAUSE: Duration = Duration::from_millis(25);

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

/// `owner` is the window of the app: without an owner `SetClipboardData` fails.
pub fn copy_plain(owner: HWND, text: &str) -> Result<(), &'static str> {
    if text.len() > TEXT_MAX_BYTES {
        return Err("too_large");
    }
    // Two calls would both "open" it for the one owner window and empty each other's text.
    static ONE: Mutex<()> = Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let mut tries = 0;
    while unsafe { OpenClipboard(owner) } == 0 {
        tries += 1;
        if tries == OPEN_TRIES {
            return Err("busy");
        }
        std::thread::sleep(OPEN_PAUSE);
    }
    let done = fill(text);
    unsafe { CloseClipboard() };
    done
}

fn fill(text: &str) -> Result<(), &'static str> {
    if unsafe { EmptyClipboard() } == 0 {
        return Err("failed");
    }
    for name in FORMATS {
        let format = unsafe { RegisterClipboardFormatW(wide(name).as_ptr()) };
        if format == 0 {
            return Err("failed");
        }
        set(format, &[0u16, 0])?;
    }
    set(CF_UNICODETEXT, &wide(text))
}

fn set(format: u32, data: &[u16]) -> Result<(), &'static str> {
    unsafe {
        let memory = GlobalAlloc(GMEM_MOVEABLE, size_of_val(data));
        if memory.is_null() {
            return Err("failed");
        }
        let target = GlobalLock(memory).cast::<u16>();
        if !target.is_null() {
            target.copy_from_nonoverlapping(data.as_ptr(), data.len());
            GlobalUnlock(memory);
            // The system owns the memory once this succeeds.
            if !SetClipboardData(format, memory).is_null() {
                return Ok(());
            }
        }
        GlobalFree(memory);
        Err("failed")
    }
}
