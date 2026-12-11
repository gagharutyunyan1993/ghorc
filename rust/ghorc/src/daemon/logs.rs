//! Attempt logs on disk: `runs\<hash of the key>\stdout.log` and `stderr.log` (written by
//! `run/output.rs`, capped by `log_max_bytes`), their reading for `logs` (protocol 4.2) and
//! their cleaning (plan 1.2: older than 14 days after the end of the attempt, or beyond 2 GB
//! in total, the oldest first).

use std::collections::HashSet;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::json;

use crate::proto::{
    ErrorBody, ErrorCode, LogStream, LogsArgs, LogsResult, MAX_FRAME_BYTES, defaults,
};

/// Room left in a frame for the envelope, the `id` and the scalar result fields.
const FRAME_BUDGET: usize = MAX_FRAME_BYTES - 4096;
pub const KEEP_DAYS: u64 = 14;
pub const KEEP_BYTES: u64 = 2 << 30;

/// Name of the directory of one attempt: 128-bit FNV-1a of `project NUL run_id` in hex. Keys
/// are never reused, so the name never changes meaning.
pub fn key_dir_name(project: &str, run_id: &str) -> String {
    let mut hash: u128 = 0x6c62_272e_07bb_0142_62b8_2175_6295_c58d;
    for byte in project.bytes().chain([0]).chain(run_id.bytes()) {
        hash ^= u128::from(byte);
        hash = hash.wrapping_mul(0x0000_0000_0100_0000_0000_0000_0000_013b);
    }
    format!("{hash:032x}")
}

pub fn file_of(dir: &Path, stream: LogStream) -> PathBuf {
    dir.join(match stream {
        LogStream::Stdout => "stdout.log",
        LogStream::Stderr => "stderr.log",
    })
}

/// What `read` needs to know about the attempt besides the file.
#[derive(Debug, Clone, Copy, Default)]
pub struct LogState {
    /// The attempt is finished (its logs are closed).
    pub finished: bool,
    /// A stream reached `log_max_bytes` and output was dropped.
    pub truncated: bool,
}

fn invalid(message: &str, field: &str) -> ErrorBody {
    ErrorBody::new(ErrorCode::InvalidRequest, message).with_details(json!({ "field": field }))
}

/// Bytes to keep of `bytes` so that no UTF-8 sequence is cut at the end (the next read starts
/// inside it otherwise); the whole chunk if it is only one cut sequence, so a read moves on.
fn whole_chars(bytes: &[u8]) -> usize {
    let n = bytes.len();
    for back in 1..=n.min(3) {
        let lead = bytes[n - back];
        if lead & 0xC0 == 0x80 {
            continue;
        }
        let need = match lead {
            0xF0.. => 4,
            0xE0.. => 3,
            0xC0.. => 2,
            _ => 1,
        };
        return if need > back && n > back { n - back } else { n };
    }
    n
}

/// Reads one stream of the attempt in `dir` (protocol 4.2). `args` keys were checked by the
/// caller. A missing file is an empty log (the attempt never ran, or its logs were cleaned):
/// the answer keeps the requested `offset` (0 for `tail_bytes`), has `next_offset == offset`,
/// `size` 0 and no data, and `complete` is whether the attempt is finished. A `tail_bytes`
/// start inside a UTF-8 sequence moves forward (by at most 3 bytes) to the next character; the
/// `offset` of the answer is where the data really begins.
/// The answer, as JSON, fits a frame together with its envelope; it holds at least one byte
/// while `offset < size`, and the bytes of `offset..next_offset` as they are in the file.
pub fn read(dir: &Path, args: &LogsArgs, state: LogState) -> Result<LogsResult, ErrorBody> {
    if args.offset.is_some() && args.tail_bytes.is_some() {
        return Err(invalid(
            "offset and tail_bytes exclude each other",
            "tail_bytes",
        ));
    }
    let stream = args.stream.unwrap_or_default();
    let path = file_of(dir, stream);
    let max = args
        .max_bytes
        .unwrap_or(defaults::LOGS_MAX_BYTES)
        .min(defaults::LOGS_MAX_BYTES_MAX);
    let internal = |e: std::io::Error| ErrorBody::new(ErrorCode::Internal, e.to_string());
    let (mut size, mut file) = match File::open(&path) {
        Ok(f) => (f.metadata().map_err(internal)?.len(), Some(f)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (0, None),
        Err(e) => return Err(internal(e)),
    };
    let missing = file.is_none();
    let mut offset = match (args.tail_bytes, missing) {
        (Some(tail), _) => size.saturating_sub(tail),
        (None, false) => args.offset.unwrap_or(0).min(size),
        (None, true) => args.offset.unwrap_or(0),
    };
    let mut bytes = Vec::new();
    if let Some(f) = file.as_mut() {
        f.seek(SeekFrom::Start(offset)).map_err(internal)?;
        // The file may grow while it is read: what was read is the truth.
        f.take(max).read_to_end(&mut bytes).map_err(internal)?;
        if args.tail_bytes.is_some() && offset > 0 {
            // The start fell inside a character: begin at the next one.
            let skip = bytes
                .iter()
                .take(3)
                .take_while(|b| **b & 0xC0 == 0x80)
                .count();
            bytes.drain(..skip);
            offset += skip as u64;
        }
        size = size.max(offset + bytes.len() as u64);
    }
    let build = |n: usize| LogsResult {
        stream,
        path: path.to_string_lossy().into_owned(),
        offset,
        next_offset: offset + n as u64,
        size,
        data: String::from_utf8_lossy(&bytes[..n]).into_owned(),
        truncated: state.truncated,
        complete: state.finished && (missing || offset + n as u64 == size),
    };
    let mut n = bytes.len();
    loop {
        // More bytes may follow (or arrive): do not end inside a sequence.
        let more = !state.finished || offset + (n as u64) < size;
        let cut = if more { whole_chars(&bytes[..n]) } else { n };
        let result = build(cut);
        let len = serde_json::to_vec(&result).map_or(usize::MAX, |v| v.len());
        if len <= FRAME_BUDGET || cut <= 1 {
            return Ok(result);
        }
        n = (cut * FRAME_BUDGET / len).clamp(1, cut - 1);
    }
}

/// What `prune` removed.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Pruned {
    pub removed: usize,
    pub freed_bytes: u64,
    /// Directories that could not be removed (still open by a reader, say); tried next time.
    pub failed: usize,
}

struct Entry {
    path: PathBuf,
    name: String,
    bytes: u64,
    last: SystemTime,
}

/// One attempt's directory: its size and the last write to its logs (the directory's own
/// time only if it holds no file).
fn scan(root: &Path) -> Vec<Entry> {
    let Ok(dirs) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    dirs.flatten()
        .filter_map(|d| {
            let (mut bytes, mut last) = (0, None);
            for f in std::fs::read_dir(d.path()).ok()?.flatten() {
                let m = f.metadata().ok()?;
                bytes += m.len();
                last = last.max(m.modified().ok());
            }
            Some(Entry {
                path: d.path(),
                name: d.file_name().to_string_lossy().into_owned(),
                bytes,
                last: last.or(d.metadata().ok()?.modified().ok())?,
            })
        })
        .collect()
}

/// Cleans `root`: attempts whose logs were last written more than `keep` ago go, then, while
/// the rest is above `max_bytes`, the oldest first. Attempts named in `live` (directory names)
/// stay whatever their age; they still count towards the total.
pub fn prune(
    root: &Path,
    now: SystemTime,
    (keep, max_bytes): (Duration, u64),
    live: &HashSet<String>,
) -> Pruned {
    let mut entries = scan(root);
    entries.sort_by_key(|e| e.last);
    let mut total: u64 = entries.iter().map(|e| e.bytes).sum();
    let mut out = Pruned::default();
    for e in entries.iter().filter(|e| !live.contains(&e.name)) {
        let old = now.duration_since(e.last).is_ok_and(|age| age > keep);
        if !old && total <= max_bytes {
            continue;
        }
        match std::fs::remove_dir_all(&e.path) {
            Ok(()) => {
                total = total.saturating_sub(e.bytes);
                out.removed += 1;
                out.freed_bytes += e.bytes;
            }
            Err(_) => out.failed += 1,
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::Response;

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ghorc-logs-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn args(offset: Option<u64>, tail: Option<u64>, max: u64) -> LogsArgs {
        LogsArgs {
            project: "p".into(),
            run_id: "r".into(),
            stream: None,
            offset,
            tail_bytes: tail,
            max_bytes: Some(max),
        }
    }

    const DONE: LogState = LogState {
        finished: true,
        truncated: false,
    };

    /// Reads the whole log in pieces of `max` bytes, checking each answer fits a frame.
    fn read_all(dir: &Path, max: u64) -> (Vec<u8>, usize) {
        let (mut text, mut next, mut reads) = (String::new(), 0, 0);
        loop {
            let r = read(dir, &args(Some(next), None, max), DONE).unwrap();
            let frame = serde_json::to_vec(&Response::success("x".repeat(128), &r)).unwrap();
            assert!(frame.len() < MAX_FRAME_BYTES, "{} bytes", frame.len());
            assert_eq!(r.offset, next);
            text.push_str(&r.data);
            next = r.next_offset;
            reads += 1;
            if r.complete {
                return (text.into_bytes(), reads);
            }
            assert!(r.next_offset > r.offset, "no progress");
        }
    }

    #[test]
    fn pages_join_into_the_file_and_never_split_a_character() {
        let d = temp("pages");
        // Two- and three-byte characters at every alignment.
        let text: String = (0..2000)
            .map(|i| ["a", "\u{e9}", "\u{4e2d}", "\n"][i % 4])
            .collect();
        std::fs::write(d.join("stdout.log"), &text).unwrap();
        // Below 3 bytes a three-byte character cannot be sent whole (one byte is the minimum).
        for max in [3, 5, 64, 1000] {
            let (got, reads) = read_all(&d, max);
            assert_eq!(got, text.as_bytes(), "max {max}");
            assert!(
                reads >= text.len() / max as usize / 2,
                "max {max}: {reads} reads"
            );
        }
        let r = read(&d, &args(None, Some(10), 100), DONE).unwrap();
        // The start moves on to a character boundary (by at most 3 bytes).
        let want = text.len() as u64 - 10;
        assert!((want..=want + 3).contains(&r.offset), "{}", r.offset);
        assert_eq!(r.size, text.len() as u64);
        assert!(text.is_char_boundary(r.offset as usize));
        assert!(r.complete && !r.truncated);
        assert!(read(&d, &args(Some(1), Some(1), 1), DONE).is_err());
    }

    #[test]
    fn an_answer_always_fits_a_frame() {
        let d = temp("frame");
        // Control bytes cost 6 bytes each in JSON: 512 KiB would be 3 MiB.
        std::fs::write(d.join("stdout.log"), vec![1u8; 600 * 1024]).unwrap();
        let first = read(&d, &args(None, None, u64::MAX), DONE).unwrap();
        assert!(
            first.next_offset > 1 && first.next_offset < 512 * 1024,
            "{}",
            first.next_offset
        );
        let (got, _) = read_all(&d, 512 * 1024);
        assert_eq!(got, vec![1u8; 600 * 1024]);
    }

    #[test]
    fn a_running_log_and_a_missing_one() {
        let d = temp("live");
        let live = LogState {
            finished: false,
            truncated: true,
        };
        std::fs::write(d.join("stdout.log"), b"abc\xe4\xb8").unwrap();
        // The cut character is not sent until the rest can arrive.
        let r = read(&d, &args(None, None, 100), live).unwrap();
        assert_eq!((r.data.as_str(), r.next_offset, r.size), ("abc", 3, 5));
        assert!(!r.complete && r.truncated);
        let none = read(&d.join("missing"), &args(None, None, 10), DONE).unwrap();
        assert_eq!(
            (none.size, none.next_offset, none.data.len(), none.complete),
            (0, 0, 0, true)
        );
    }

    /// A cleaned log answers at the requested offset, empty; `complete` follows the attempt.
    #[test]
    fn a_missing_log_keeps_the_requested_offset() {
        let d = temp("missing");
        let live = LogState::default();
        for (state, complete) in [(DONE, true), (live, false)] {
            let r = read(&d, &args(Some(5000), None, 10), state).unwrap();
            assert_eq!(
                (r.offset, r.next_offset, r.size, r.data.as_str(), r.complete),
                (5000, 5000, 0, "", complete)
            );
        }
        let r = read(&d, &args(None, Some(7), 10), DONE).unwrap();
        assert_eq!((r.offset, r.next_offset, r.size), (0, 0, 0));
    }

    /// `tail_bytes` never starts inside a character: the start moves on, `offset` says where.
    #[test]
    fn a_tail_starts_at_a_character() {
        let d = temp("tail");
        let text = "a\u{e9}".repeat(10);
        std::fs::write(d.join("stdout.log"), &text).unwrap();
        let size = text.len() as u64;
        assert_eq!(size, 30);
        for tail in 1..=size {
            let r = read(&d, &args(None, Some(tail), 100), DONE).unwrap();
            assert!(!r.data.contains('\u{fffd}'), "tail {tail}: {:?}", r.data);
            assert!(r.offset >= size - tail && r.offset - (size - tail) <= 3);
            assert_eq!(r.data.as_bytes(), &text.as_bytes()[r.offset as usize..]);
            assert_eq!((r.next_offset, r.size, r.complete), (size, size, true));
        }
        // Byte 26 is the second byte of an e-acute: the start moves to 27.
        let r = read(&d, &args(None, Some(4), 100), DONE).unwrap();
        assert_eq!((r.offset, r.data.as_str()), (27, "a\u{e9}"));
    }

    #[test]
    fn key_dirs_differ_by_key() {
        let a = key_dir_name("p", "r1");
        assert_eq!(a.len(), 32);
        assert_ne!(a, key_dir_name("p", "r2"));
        assert_ne!(key_dir_name("a", "bc"), key_dir_name("ab", "c"));
    }

    fn attempt(root: &Path, name: &str, bytes: usize, age_days: u64, now: SystemTime) {
        let d = root.join(name);
        std::fs::create_dir_all(&d).unwrap();
        let f = File::create(d.join("stdout.log")).unwrap();
        f.set_len(bytes as u64).unwrap();
        f.set_modified(now - Duration::from_secs(age_days * 86_400))
            .unwrap();
        File::create(d.join("stderr.log"))
            .unwrap()
            .set_modified(now - Duration::from_secs(age_days * 86_400))
            .unwrap();
        // The directory's own time must not make an old attempt look new.
        let _ = std::fs::File::open(&d)
            .map(|h| h.set_modified(now - Duration::from_secs(age_days * 86_400)));
    }

    #[test]
    fn prune_by_age_then_by_size_oldest_first() {
        let root = temp("prune");
        let now = SystemTime::now();
        let keep = Duration::from_secs(14 * 86_400);
        attempt(&root, "old", 10, 15, now);
        attempt(&root, "live-old", 10, 40, now);
        attempt(&root, "a", 100, 5, now);
        attempt(&root, "b", 100, 3, now);
        attempt(&root, "c", 100, 1, now);
        let live: HashSet<String> = ["live-old".to_string()].into();
        let p = prune(&root, now, (keep, 1000), &live);
        assert_eq!((p.removed, p.freed_bytes, p.failed), (1, 10, 0));
        assert!(
            !root.join("old").exists() && root.join("live-old").exists() && root.join("a").exists()
        );
        // 310 bytes left; a limit of 250 takes the oldest unprotected, `a`, and stops there.
        let p = prune(&root, now, (keep, 250), &live);
        assert_eq!((p.removed, p.freed_bytes), (1, 100));
        assert!(!root.join("a").exists() && root.join("b").exists() && root.join("c").exists());
        // Within both limits nothing goes; a missing root is not an error.
        assert_eq!(prune(&root, now, (keep, 250), &live).removed, 0);
        assert_eq!(
            prune(&root.join("none"), now, (keep, 1), &live),
            Pruned::default()
        );
    }
}
