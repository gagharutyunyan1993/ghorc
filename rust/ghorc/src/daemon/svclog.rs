//! The log of the service: `service.log` in the state directory, one line per event, cut over
//! by size (`service.log.1` keeps the previous one). It holds no secrets: the daemon writes
//! only what it decides itself, never request arguments (`env`, `stdin`, paths).

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

use super::check::{now_ms, rfc3339};

pub struct ServiceLog {
    path: PathBuf,
    max_bytes: u64,
    file: Mutex<Option<File>>,
}

impl ServiceLog {
    pub fn new(path: PathBuf, max_bytes: u64) -> ServiceLog {
        ServiceLog {
            path,
            max_bytes,
            file: Mutex::new(None),
        }
    }

    fn open(&self) -> Option<File> {
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
            .ok()
    }

    /// Appends a line; control characters of `text` become `?`, so a request cannot forge lines.
    pub fn line(&self, text: &str) {
        let text: String = (text.chars().take(400))
            .map(|c| if c.is_control() { '?' } else { c })
            .collect();
        let mut slot = self.file.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_none() {
            *slot = self.open();
        }
        if slot
            .as_ref()
            .and_then(|f| f.metadata().ok())
            .is_some_and(|m| m.len() > self.max_bytes)
        {
            *slot = None;
            let old = self.path.with_extension("log.1");
            let _ = std::fs::remove_file(&old);
            let _ = std::fs::rename(&self.path, &old);
            *slot = self.open();
        }
        if let Some(f) = slot.as_mut() {
            let _ = f.write_all(format!("{} {text}\n", rfc3339(now_ms())).as_bytes());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_are_clean_and_the_log_is_cut_by_size() {
        let dir = std::env::temp_dir().join(format!("ghorc-svclog-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let log = ServiceLog::new(dir.join("service.log"), 200);
        log.line("a\nforged line\r\n");
        let text = std::fs::read_to_string(dir.join("service.log")).unwrap();
        assert_eq!(text.lines().count(), 1, "{text}");
        assert!(text.contains("a?forged line??"));
        for n in 0..10 {
            log.line(&format!("filler line number {n} to pass the limit"));
        }
        assert!(dir.join("service.log.1").exists());
        let now = std::fs::metadata(dir.join("service.log")).unwrap().len();
        assert!(now < 400, "{now}");
    }
}
