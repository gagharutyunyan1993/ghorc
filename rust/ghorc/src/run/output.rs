//! Output of a run: each stream goes from its pipe to a log file, up to `log_max_bytes`;
//! the rest is read and dropped, so the tree never blocks on a full pipe.

use std::fs::File;
use std::io::{ErrorKind, PipeReader, Read, Write};
use std::os::windows::io::AsRawHandle;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread::JoinHandle;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use windows_sys::Win32::System::IO::CancelSynchronousIo;

/// Counters of one stream, shared with the run.
pub(super) struct Stream {
    cap: u64,
    written: AtomicU64,
    truncated: AtomicBool,
    /// Output was lost for another reason than the cap: the log could not be written, or the
    /// reader was cut off before the end of the pipe.
    failed: AtomicBool,
    /// Last output, milliseconds since the Unix epoch; 0 before the first byte.
    last_ms: AtomicU64,
}

impl Stream {
    pub fn new(cap: u64) -> Stream {
        Stream {
            cap,
            written: AtomicU64::new(0),
            truncated: AtomicBool::new(false),
            failed: AtomicBool::new(false),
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

    pub fn failed(&self) -> bool {
        self.failed.load(Ordering::Acquire)
    }

    pub fn last(&self) -> Option<SystemTime> {
        match self.last_ms.load(Ordering::Acquire) {
            0 => None,
            ms => Some(UNIX_EPOCH + Duration::from_millis(ms)),
        }
    }
}

/// The thread copying one stream.
pub(super) struct Reader {
    thread: JoinHandle<()>,
    stop: Arc<AtomicBool>,
}

impl Reader {
    pub fn is_finished(&self) -> bool {
        self.thread.is_finished()
    }

    /// Ends the reader even if a writer of the pipe outlives the tree (a handle that leaked
    /// out of the job): its blocking read is cancelled until the thread is gone, so the
    /// thread, the pipe and the log are released. Output not read by then is lost and the
    /// stream is marked `failed`.
    pub fn cut(self) {
        self.stop.store(true, Ordering::Release);
        while !self.thread.is_finished() {
            // SAFETY: the thread handle stays valid while we hold the `JoinHandle`. A call
            // that finds no pending I/O does nothing; the reader then sees `stop` or the next
            // call cancels its read.
            unsafe { CancelSynchronousIo(self.thread.as_raw_handle() as _) };
            std::thread::sleep(Duration::from_millis(5));
        }
        let _ = self.thread.join();
    }
}

/// Copies `from` into `to` on its own thread until every writer of the pipe is closed or the
/// reader is cut. Fails only if the system refuses a thread.
pub(super) fn spawn(
    mut from: PipeReader,
    mut to: File,
    stream: Arc<Stream>,
) -> std::io::Result<Reader> {
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = stop.clone();
    let thread = std::thread::Builder::new()
        .name("run-log".into())
        .spawn(move || {
            let mut buf = vec![0u8; 64 * 1024];
            let mut log_ok = true;
            loop {
                if stopped.load(Ordering::Acquire) {
                    stream.failed.store(true, Ordering::Release);
                    break;
                }
                let n = match from.read(&mut buf) {
                    Ok(0) => break,
                    Err(e) if e.kind() == ErrorKind::BrokenPipe => break,
                    Err(_) => {
                        // Cancelled by `cut`, or a read error: the rest of the stream is lost.
                        stream.failed.store(true, Ordering::Release);
                        break;
                    }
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
                if take > 0 {
                    log_ok = log_ok && to.write_all(&buf[..take]).is_ok();
                    if log_ok {
                        stream
                            .written
                            .store(written + take as u64, Ordering::Release);
                    } else {
                        // The log cannot be written (disk full...): keep draining the pipe.
                        stream.failed.store(true, Ordering::Release);
                    }
                }
            }
            if to.flush().is_err() {
                stream.failed.store(true, Ordering::Release);
            }
        })?;
    Ok(Reader { thread, stop })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn temp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("ghorc-output-{name}-{}", std::process::id()));
        let _ = std::fs::remove_file(&d);
        d
    }

    #[test]
    fn a_log_write_error_is_not_silent() {
        let path = temp("ro");
        std::fs::write(&path, b"").unwrap();
        // Opened for reading only: every write fails.
        let log = File::open(&path).unwrap();
        let (r, mut w) = std::io::pipe().unwrap();
        let s = Arc::new(Stream::new(1 << 20));
        let reader = spawn(r, log, s.clone()).unwrap();
        w.write_all(b"lost output").unwrap();
        drop(w);
        reader.thread.join().unwrap();
        assert!(s.failed(), "write error not flagged");
        assert_eq!(s.bytes(), 0);
        assert!(!s.truncated());
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_reader_with_a_live_writer_is_cut() {
        let path = temp("cut");
        let (r, mut w) = std::io::pipe().unwrap();
        let s = Arc::new(Stream::new(1 << 20));
        let reader = spawn(r, File::create(&path).unwrap(), s.clone()).unwrap();
        w.write_all(b"before").unwrap();
        let end = Instant::now() + Duration::from_secs(5);
        while s.bytes() < 6 && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(5));
        }
        // `w` stays open: without the cut the reader would block for ever.
        let t = Instant::now();
        reader.cut();
        assert!(t.elapsed() < Duration::from_secs(2), "{:?}", t.elapsed());
        assert!(s.failed());
        assert_eq!(std::fs::read(&path).unwrap(), b"before");
        // The log is closed: it can be removed.
        std::fs::remove_file(&path).unwrap();
        drop(w);
    }

    #[test]
    fn a_clean_end_is_not_failed() {
        let path = temp("clean");
        let (r, mut w) = std::io::pipe().unwrap();
        let s = Arc::new(Stream::new(1 << 20));
        let reader = spawn(r, File::create(&path).unwrap(), s.clone()).unwrap();
        w.write_all(b"all").unwrap();
        drop(w);
        let end = Instant::now() + Duration::from_secs(5);
        while !reader.is_finished() && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(5));
        }
        reader.cut();
        assert!(!s.failed() && s.bytes() == 3);
        let _ = std::fs::remove_file(&path);
    }
}
