//! Transport of `docs/v2/protocol.md` sections 1 and 2: one frame per line, one request and one
//! response per connection. Client call and server loop; what the server answers is up to the
//! handler (the real daemon later, the mock server now).

use std::io::{self, Read, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::Duration;

use crate::pipe::{self, Accept, Pipe, PipeListener, Stop};
use crate::proto::{ENV_PIPE, ErrorBody, ErrorCode, MAX_FRAME_BYTES, PIPE_PREFIX, PROTO, Response};

/// Client waits this long for a free pipe instance.
pub const CONNECT_WAIT: Duration = Duration::from_secs(2);
/// Client waits this long for the response frame.
pub const REPLY_WAIT: Duration = Duration::from_secs(10);
/// Server waits this long for the request frame: a client writes it as soon as it is connected,
/// and a silent one holds a place of the bound while it waits.
pub const REQUEST_WAIT: Duration = Duration::from_secs(1);

/// Pipe of a client: `GHORC_PIPE`, else `own_pipe_name`. Only clients read the variable: a
/// client accepts no pipe that Administrators do not own (`pipe::check_server_owner`). The
/// window is the exception and takes `own_pipe_name`: it runs elevated, and a part of the
/// environment of its task comes from HKCU.
pub fn pipe_name() -> String {
    if let Some(name) = std::env::var(ENV_PIPE).ok().filter(|n| !n.is_empty()) {
        return name;
    }
    own_pipe_name()
}

/// The default pipe of this account, `\\.\pipe\ghorc-<account>`, the account from the token
/// (never `%USERNAME%`): what the service and the tasks use without `--pipe`.
pub fn own_pipe_name() -> String {
    let user = crate::elev::account().unwrap_or_else(|_| "user".to_string());
    format!("{PIPE_PREFIX}{user}")
}

#[derive(Debug)]
pub enum FrameError {
    /// More than `MAX_FRAME_BYTES` (newline included) without a newline.
    TooLarge,
    /// The peer closed before a complete frame arrived.
    Closed,
    TimedOut,
    Io(io::Error),
}

/// Reads one frame and returns it without the trailing `\n`. Bytes after the newline are dropped:
/// a connection carries one request and one response.
pub fn read_frame<R: Read>(reader: &mut R) -> Result<Vec<u8>, FrameError> {
    let mut frame = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = match reader.read(&mut chunk) {
            Ok(0) => return Err(FrameError::Closed),
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) if e.kind() == io::ErrorKind::TimedOut => return Err(FrameError::TimedOut),
            Err(e) => return Err(FrameError::Io(e)),
        };
        match chunk[..n].iter().position(|&b| b == b'\n') {
            Some(at) => {
                if frame.len() + at + 1 > MAX_FRAME_BYTES {
                    return Err(FrameError::TooLarge);
                }
                frame.extend_from_slice(&chunk[..at]);
                return Ok(frame);
            }
            None => {
                frame.extend_from_slice(&chunk[..n]);
                if frame.len() + 1 > MAX_FRAME_BYTES {
                    return Err(FrameError::TooLarge);
                }
            }
        }
    }
}

/// Writes `line` and the closing `\n` in one go. `line` must be compact JSON (no newline).
pub fn write_frame<W: Write>(writer: &mut W, line: &[u8]) -> io::Result<()> {
    if line.contains(&b'\n') || line.len() + 1 > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "frame has a newline or is over the size limit",
        ));
    }
    let mut buf = Vec::with_capacity(line.len() + 1);
    buf.extend_from_slice(line);
    buf.push(b'\n');
    writer.write_all(&buf)
}

/// Why a call produced no response frame. All of them are `daemon_unavailable` for the caller:
/// the request may or may not have been executed.
#[derive(Debug)]
pub enum CallError {
    /// No pipe of this name.
    NoDaemon,
    /// No free instance within `CONNECT_WAIT`.
    Busy,
    /// The pipe refused this client: the service takes only elevated clients.
    Denied,
    /// Connection broke, response timed out or response was malformed or too large.
    Lost(String),
}

impl std::fmt::Display for CallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CallError::NoDaemon => f.write_str("no daemon on the pipe"),
            CallError::Busy => f.write_str("pipe busy"),
            CallError::Denied => write!(
                f,
                "access denied: the ghorc service {}",
                crate::elev::NEED_ADMIN
            ),
            CallError::Lost(why) => write!(f, "connection lost: {why}"),
        }
    }
}

/// Sends one request frame and returns the response frame (without `\n`).
pub fn call(pipe_name: &str, request: &[u8]) -> Result<Vec<u8>, CallError> {
    call_with(pipe_name, request, CONNECT_WAIT, REPLY_WAIT)
}

pub fn call_with(
    pipe_name: &str,
    request: &[u8],
    connect_wait: Duration,
    reply_wait: Duration,
) -> Result<Vec<u8>, CallError> {
    let mut pipe = pipe::connect(pipe_name, connect_wait).map_err(|e| match e.kind() {
        io::ErrorKind::NotFound => CallError::NoDaemon,
        io::ErrorKind::TimedOut => CallError::Busy,
        _ if e.raw_os_error() == Some(5) => CallError::Denied,
        _ => CallError::Lost(e.to_string()),
    })?;
    pipe.set_timeout(reply_wait);
    write_frame(&mut pipe, request).map_err(|e| CallError::Lost(e.to_string()))?;
    read_frame(&mut pipe).map_err(|e| {
        CallError::Lost(match e {
            FrameError::TooLarge => "response frame too large".to_string(),
            FrameError::Closed => "closed before the response".to_string(),
            FrameError::TimedOut => "response timed out".to_string(),
            FrameError::Io(e) => e.to_string(),
        })
    })
}

/// What the server got from one connection.
pub enum Incoming<'a> {
    /// A complete request frame, without `\n`, and the PID of the client.
    Frame(&'a [u8], io::Result<u32>),
    /// The request frame was over the size limit.
    TooLarge,
}

/// Answers one connection: `Some(frame)` is written and the connection closed; `None` closes the
/// connection without a response (the daemon died, or a test wants a lost reply).
pub type Handler = dyn Fn(Incoming) -> Option<Vec<u8>> + Send + Sync;

pub use crate::pipe::PipeListener as Listener;

/// Binds the pipe. Fails with `AddrInUse` when another daemon holds the name.
pub fn bind(pipe_name: &str) -> io::Result<Listener> {
    PipeListener::bind(pipe_name)
}

fn serve_connection(mut pipe: Pipe, handler: &Handler) {
    pipe.set_timeout(REQUEST_WAIT);
    let answer = match read_frame(&mut pipe) {
        Ok(frame) => handler(Incoming::Frame(&frame, pipe.client_pid())),
        Err(FrameError::TooLarge) => handler(Incoming::TooLarge),
        // The client never finished its frame (silent past `REQUEST_WAIT`, or gone): nothing to
        // answer, the connection is closed.
        Err(_) => None,
    };
    if let Some(answer) = answer {
        pipe.set_timeout(REQUEST_WAIT);
        // A client that left meanwhile only loses its own answer.
        let _ = write_frame(&mut pipe, &fit_answer(answer));
    }
}

/// Connections being served now.
#[derive(Default)]
pub struct Conns {
    pub open: AtomicUsize,
}

/// A place among the open connections, given back when the thread ends, panic included.
struct Slot(Arc<Conns>);

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.open.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Unknown accept errors in a row after which `serve_until` gives up (Q-S2-1, N2).
pub const ACCEPT_ERRORS_MAX: u32 = 20;

/// Serves connections, one thread per connection, until `stop` is set (`Ok`) or
/// `ACCEPT_ERRORS_MAX` accept errors in a row (that error); every accept error goes to `log`. At
/// most `max` connections at a time. One client over the bound is held (connected, not read)
/// until a place is free, and while it is held no pipe instance waits, so every further client
/// sees the pipe busy (`CallError::Busy` after `CONNECT_WAIT`): none is accepted and then left
/// unanswered, and the name never disappears (the held instance and the served ones keep it).
pub fn serve_until(
    mut listener: Listener,
    handler: Arc<Handler>,
    stop: &Stop,
    max: usize,
    conns: &Arc<Conns>,
    log: &dyn Fn(&str),
) -> io::Result<()> {
    let mut errors = 0;
    loop {
        // A place is free for this client: serve it and keep an instance waiting for the next.
        let spare = || conns.open.load(Ordering::SeqCst) < max;
        let failure = match listener.accept_until(stop, &spare) {
            Ok(Accept::Client(pipe)) => {
                errors = 0;
                while conns.open.load(Ordering::SeqCst) >= max {
                    if stop.is_set() {
                        return Ok(());
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                conns.open.fetch_add(1, Ordering::SeqCst);
                let slot = Slot(Arc::clone(conns));
                let handler = Arc::clone(&handler);
                let spawned = thread::Builder::new().spawn(move || {
                    let _slot = slot;
                    serve_connection(pipe, &*handler);
                });
                if let Err(e) = spawned {
                    log(&format!("cannot start a connection thread: {e}"));
                }
                continue;
            }
            Ok(Accept::Stopped) => return Ok(()),
            Ok(Accept::Failed(e)) | Err(e) => e,
        };
        errors += 1;
        log(&format!("accept failed ({errors} in a row): {failure}"));
        if errors >= ACCEPT_ERRORS_MAX {
            return Err(failure);
        }
        thread::sleep(Duration::from_millis(50));
    }
}

/// An answer that does not fit into a frame is never dropped silently: it becomes `internal`
/// with the same `id` and `proto` (`docs/v2/protocol.md`, section 2).
pub fn fit_answer(answer: Vec<u8>) -> Vec<u8> {
    if answer.len() < MAX_FRAME_BYTES && !answer.contains(&b'\n') {
        return answer;
    }
    #[derive(serde::Deserialize)]
    struct Envelope {
        proto: Option<u32>,
        id: Option<String>,
    }
    let env: Envelope = serde_json::from_slice(&answer).unwrap_or(Envelope {
        proto: None,
        id: None,
    });
    let mut response = Response::<serde_json::Value>::failure(
        env.id,
        ErrorBody::new(
            ErrorCode::Internal,
            format!(
                "the response of {} bytes does not fit into a frame",
                answer.len()
            ),
        ),
    );
    response.proto = env.proto.unwrap_or(PROTO);
    serde_json::to_vec(&response).expect("error response serializes")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn frame_roundtrip_drops_the_tail() {
        let mut wire = Vec::new();
        write_frame(&mut wire, br#"{"a":1}"#).unwrap();
        assert_eq!(wire, b"{\"a\":1}\n");
        wire.extend_from_slice(b"junk after");
        assert_eq!(read_frame(&mut Cursor::new(wire)).unwrap(), br#"{"a":1}"#);
    }

    #[test]
    fn frame_limit_counts_the_newline() {
        let mut ok = vec![b'x'; MAX_FRAME_BYTES - 1];
        ok.push(b'\n');
        assert_eq!(
            read_frame(&mut Cursor::new(ok)).unwrap().len(),
            MAX_FRAME_BYTES - 1
        );
        let mut big = vec![b'x'; MAX_FRAME_BYTES];
        big.push(b'\n');
        assert!(matches!(
            read_frame(&mut Cursor::new(big)),
            Err(FrameError::TooLarge)
        ));
        let no_newline = vec![b'x'; MAX_FRAME_BYTES + 10];
        assert!(matches!(
            read_frame(&mut Cursor::new(no_newline)),
            Err(FrameError::TooLarge)
        ));
    }

    #[test]
    fn eof_before_newline_is_closed() {
        assert!(matches!(
            read_frame(&mut Cursor::new(b"{\"a\"".to_vec())),
            Err(FrameError::Closed)
        ));
    }

    #[test]
    fn write_refuses_newline_and_oversize() {
        let mut out = Vec::new();
        assert!(write_frame(&mut out, b"a\nb").is_err());
        assert!(write_frame(&mut out, &vec![b'x'; MAX_FRAME_BYTES]).is_err());
        assert!(out.is_empty());
    }
}
