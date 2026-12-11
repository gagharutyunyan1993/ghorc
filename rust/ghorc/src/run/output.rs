//! Output of a run: each stream goes from its pipe to a log file, up to `log_max_bytes`;
//! the rest is read and dropped, so the tree never blocks on a full pipe.

use std::fs::File;
use std::io::{PipeReader, Read, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread::JoinHandle;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Counters of one stream, shared with the run.
pub(super) struct Stream {
    cap: u64,
    written: AtomicU64,
    truncated: AtomicBool,
    /// Last output, milliseconds since the Unix epoch; 0 before the first byte.
    last_ms: AtomicU64,
}

impl Stream {
    pub fn new(cap: u64) -> Stream {
        Stream {
            cap,
            written: AtomicU64::new(0),
            truncated: AtomicBool::new(false),
            last_ms: AtomicU64::new(0),
        }
    }

    /// Bytes written to the log.
    pub fn bytes(&self) -> u64 {
        self.written.load(Ordering::Acquire)
    }

    pub fn truncated(&self) -> bool {
        self.truncated.load(Ordering::Acquire)
    }

    pub fn last(&self) -> Option<SystemTime> {
        match self.last_ms.load(Ordering::Acquire) {
            0 => None,
            ms => Some(UNIX_EPOCH + Duration::from_millis(ms)),
        }
    }
}

/// Copies `from` into `to` on its own thread until every writer of the pipe is closed.
pub(super) fn spawn(mut from: PipeReader, mut to: File, stream: Arc<Stream>) -> JoinHandle<()> {
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        let mut log_ok = true;
        loop {
            let n = match from.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(1, |d| d.as_millis().max(1) as u64);
            stream.last_ms.store(now, Ordering::Release);
            let written = stream.written.load(Ordering::Acquire);
            let take = (n as u64).min(stream.cap.saturating_sub(written)) as usize;
            if take < n {
                stream.truncated.store(true, Ordering::Release);
            }
            if take > 0 && log_ok {
                log_ok = to.write_all(&buf[..take]).is_ok();
                stream
                    .written
                    .store(written + take as u64, Ordering::Release);
            }
        }
        let _ = to.flush();
    })
}
