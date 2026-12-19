//! Transport and CLI against the mock server on a private pipe, in this process.

use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ghorc::mock::{self, Mock, MockOptions};
use ghorc::pipe::Stop;
use ghorc::proto::MAX_FRAME_BYTES;
use ghorc::transport::{self, CallError, Conns};
use serde_json::{Value, json};

static N: AtomicU32 = AtomicU32::new(0);

fn unique_pipe() -> String {
    format!(
        r"\\.\pipe\ghorc-test-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed)
    )
}

/// Serves until the test process ends: the stop event is never set.
fn serve_forever(listener: transport::Listener, handler: Arc<transport::Handler>) {
    let stop = Stop::new().expect("stop event");
    let _ = transport::serve_until(
        listener,
        handler,
        &stop,
        usize::MAX,
        &Arc::new(Conns::default()),
        &|_| {},
    );
}

/// Starts a mock server thread on a fresh pipe; the thread lives until the test process ends.
fn start(opts: MockOptions) -> String {
    let pipe = unique_pipe();
    let listener = transport::bind(&pipe).expect("bind");
    let handler = mock::handler(Arc::new(Mutex::new(Mock::new(
        MockOptions {
            pipe: pipe.clone(),
            ..opts
        },
        mock::now_ms(),
    ))));
    std::thread::spawn(move || serve_forever(listener, handler));
    pipe
}

fn request(cmd: &str, args: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({"proto": 1, "id": "p-1", "cmd": cmd, "args": args})).unwrap()
}

fn ask(pipe: &str, cmd: &str, args: Value) -> Value {
    let out = transport::call(pipe, &request(cmd, args)).expect("answer");
    serde_json::from_slice(&out).unwrap()
}

fn run_args(id: &str) -> Value {
    json!({"project": "demo", "run_id": id, "cmd": ["mock:sleep", "60"],
           "cwd": "C:/work", "timeout_s": 3600})
}

#[test]
fn request_and_response_roundtrip() {
    let pipe = start(MockOptions::default());
    let r = ask(&pipe, "hello", json!({"client": "pipe-test"}));
    assert_eq!(r["ok"], true);
    assert_eq!(r["id"], "p-1");
    assert_eq!(r["result"]["pipe"], pipe);
    // Several connections in a row and at once.
    let threads: Vec<_> = (0..8)
        .map(|_| {
            let pipe = pipe.clone();
            std::thread::spawn(move || ask(&pipe, "status", json!({}))["ok"] == true)
        })
        .collect();
    assert!(threads.into_iter().all(|t| t.join().unwrap()));
}

#[test]
fn big_response_arrives_whole_after_the_server_closes() {
    let pipe = start(MockOptions {
        slots: 1,
        ..MockOptions::default()
    });
    for i in 0..400 {
        let mut args = run_args(&format!("r{i}"));
        args["task"] = json!("x".repeat(200));
        args["cwd"] = json!(format!("C:/{}", "w".repeat(400)));
        assert_eq!(ask(&pipe, "submit", args)["ok"], true);
    }
    let out = transport::call(&pipe, &request("list", json!({"limit": 1000}))).unwrap();
    assert!(out.len() > 200_000, "response was {} bytes", out.len());
    let r: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(r["result"]["runs"].as_array().unwrap().len(), 400);
}

#[test]
fn no_daemon_is_reported_at_once() {
    let started = Instant::now();
    let err = transport::call(&unique_pipe(), &request("hello", json!({}))).unwrap_err();
    assert!(matches!(err, CallError::NoDaemon), "{err:?}");
    assert!(started.elapsed() < Duration::from_secs(1));
}

#[test]
fn dropped_reply_is_a_lost_connection_but_the_command_ran() {
    let pipe = start(MockOptions {
        drop_reply: [("submit".to_string(), 1)].into(),
        ..MockOptions::default()
    });
    let err = transport::call(&pipe, &request("submit", run_args("a"))).unwrap_err();
    assert!(matches!(err, CallError::Lost(_)), "{err:?}");
    let r = ask(&pipe, "submit", run_args("a"));
    assert_eq!(r["result"]["created"], false);
}

#[test]
fn oversized_request_is_invalid_request_with_null_id() {
    let pipe = start(MockOptions::default());
    let mut big = br#"{"proto":1,"id":"p","cmd":"status","args":{"pad":""#.to_vec();
    big.extend(std::iter::repeat_n(b'x', MAX_FRAME_BYTES));
    big.extend_from_slice(br#""}}"#);
    // The client refuses to write it, so use the raw pipe: write without the newline guard.
    let mut p = ghorc::pipe::connect(&pipe, Duration::from_secs(2)).unwrap();
    p.set_timeout(Duration::from_secs(5));
    big.push(b'\n');
    let _ = p.write_all(&big);
    let out = transport::read_frame(&mut p).unwrap();
    let r: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(r["error"]["code"], "invalid_request");
    assert!(r["id"].is_null());
}

#[test]
fn second_listener_on_the_same_name_is_refused() {
    let pipe = start(MockOptions::default());
    let err = transport::bind(&pipe).err().expect("second bind must fail");
    assert_eq!(err.kind(), std::io::ErrorKind::AddrInUse, "{err}");
}

#[test]
fn own_server_is_accepted() {
    // The server end is owned by this account (`O:` in its SDDL); the client checks it on
    // every connect and accepts. A server of another account is refused (not testable here).
    let pipe = start(MockOptions::default());
    let p = ghorc::pipe::connect(&pipe, Duration::from_secs(2)).expect("own server accepted");
    ghorc::pipe::check_server_owner(&p).expect("owner is the current account");
    drop(p);
    assert_eq!(ask(&pipe, "hello", json!({}))["ok"], true);
}

#[test]
fn clients_that_connect_and_leave_do_not_stop_the_server() {
    let pipe = start(MockOptions::default());
    for _ in 0..300 {
        let p = ghorc::pipe::connect(&pipe, Duration::from_secs(2)).expect("connect");
        drop(p);
    }
    assert_eq!(ask(&pipe, "hello", json!({}))["ok"], true);
    // A client that leaves halfway through its frame costs only its own connection.
    for _ in 0..20 {
        let mut p = ghorc::pipe::connect(&pipe, Duration::from_secs(2)).expect("connect");
        p.set_timeout(Duration::from_secs(2));
        let _ = p.write_all(br#"{"proto":1,"id":"half"#);
    }
    assert_eq!(ask(&pipe, "status", json!({}))["ok"], true);
}

#[test]
fn server_gives_up_on_a_silent_client_after_request_wait() {
    let pipe = start(MockOptions::default());
    let mut idle = ghorc::pipe::connect(&pipe, Duration::from_secs(2)).unwrap();
    let started = Instant::now();
    // Others are served while the silent client holds its connection.
    assert_eq!(ask(&pipe, "status", json!({}))["ok"], true);
    // The server cancels its read at REQUEST_WAIT and closes: the client sees the end, not its
    // own deadline.
    idle.set_timeout(transport::REQUEST_WAIT * 3);
    let r = transport::read_frame(&mut idle);
    let waited = started.elapsed();
    assert!(
        matches!(r, Err(transport::FrameError::Closed)),
        "{r:?} after {waited:?}"
    );
    assert!(
        waited >= transport::REQUEST_WAIT - Duration::from_millis(100)
            && waited < transport::REQUEST_WAIT * 2,
        "closed after {waited:?}"
    );
    // And the server still answers after that.
    assert_eq!(ask(&pipe, "hello", json!({}))["ok"], true);
}

/// A server whose handler answers every request with `answer(id)`.
fn start_raw(answer: fn(&str) -> Vec<u8>) -> String {
    let pipe = unique_pipe();
    let listener = transport::bind(&pipe).expect("bind");
    let handler: Arc<transport::Handler> = Arc::new(move |incoming| match incoming {
        transport::Incoming::Frame(frame, _) => {
            let v: Value = serde_json::from_slice(frame).unwrap();
            Some(answer(v["id"].as_str().unwrap()))
        }
        transport::Incoming::TooLarge => None,
    });
    std::thread::spawn(move || serve_forever(listener, handler));
    pipe
}

/// A success frame of exactly `len` bytes (newline not counted).
fn answer_of(id: &str, len: usize) -> Vec<u8> {
    let head = format!(r#"{{"proto":1,"id":"{id}","ok":true,"result":{{"pad":""#);
    let tail = r#""}}"#;
    let mut out = head.into_bytes();
    out.extend(std::iter::repeat_n(b'x', len - out.len() - tail.len()));
    out.extend_from_slice(tail.as_bytes());
    out
}

#[test]
fn response_of_a_full_frame_arrives_whole() {
    let pipe = start_raw(|id| answer_of(id, MAX_FRAME_BYTES - 1));
    let out = transport::call(&pipe, &request("status", json!({}))).expect("answer");
    assert_eq!(out.len(), MAX_FRAME_BYTES - 1);
    let r: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(r["id"], "p-1");
}

#[test]
fn response_over_the_frame_becomes_internal_with_the_same_id() {
    let pipe = start_raw(|id| answer_of(id, MAX_FRAME_BYTES));
    let r: Value = serde_json::from_slice(
        &transport::call(&pipe, &request("status", json!({}))).expect("answer"),
    )
    .unwrap();
    assert_eq!(r["ok"], false);
    assert_eq!(r["id"], "p-1");
    assert_eq!(r["error"]["code"], "internal");
    assert_eq!(r["error"]["retry"], "later");
}

// ------------------------------------------------------------------ CLI

struct Cli {
    code: i32,
    out: String,
    err: String,
}

fn cli(pipe: &str, args: &[&str], stdin: Option<&str>) -> Cli {
    let mut child = Command::new(env!("CARGO_BIN_EXE_ghorc"))
        .args(args)
        .env("GHORC_PIPE", pipe)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    if let Some(text) = stdin {
        input.write_all(text.as_bytes()).unwrap();
    }
    drop(input);
    let out = child.wait_with_output().unwrap();
    Cli {
        code: out.status.code().unwrap(),
        out: String::from_utf8(out.stdout).unwrap(),
        err: String::from_utf8(out.stderr).unwrap(),
    }
}

fn one_frame(c: &Cli) -> Value {
    assert_eq!(c.out.trim_end().lines().count(), 1, "stdout: {:?}", c.out);
    serde_json::from_str(&c.out).unwrap()
}

#[test]
fn cli_exit_codes_and_one_frame_on_stdout() {
    let pipe = start(MockOptions::default());

    let c = cli(&pipe, &["hello", "--json"], None);
    assert_eq!(c.code, 0);
    assert_eq!(one_frame(&c)["ok"], true);

    let c = cli(
        &pipe,
        &["submit", "--args", "-", "--json"],
        Some(&run_args("a").to_string()),
    );
    assert_eq!(c.code, 0, "{}", c.err);
    assert_eq!(one_frame(&c)["result"]["created"], true);

    // retry: never -> 1
    let c = cli(
        &pipe,
        &["get", "--project", "demo", "--run-id", "zz", "--json"],
        None,
    );
    assert_eq!(c.code, 1);
    assert_eq!(one_frame(&c)["error"]["code"], "not_found");
    let mut other = run_args("a");
    other["timeout_s"] = json!(10);
    let c = cli(
        &pipe,
        &["submit", "--args", "-", "--json"],
        Some(&other.to_string()),
    );
    assert_eq!(c.code, 1);
    assert_eq!(one_frame(&c)["error"]["code"], "conflict");

    // bad invocation -> 2, nothing printed on stdout
    for bad in [
        &["frobnicate"][..],
        &["get", "--bogus"],
        &["get", "--args", "Z:/no/such.json"],
    ] {
        let c = cli(&pipe, bad, None);
        assert_eq!(c.code, 2, "{bad:?}");
        assert_eq!(c.out, "");
    }
    let c = cli(&pipe, &["submit", "--args", "-"], Some("[1]"));
    assert_eq!(c.code, 2);

    // human text without --json
    let c = cli(&pipe, &["status"], None);
    assert_eq!(c.code, 0);
    assert!(c.out.contains("\"slots\""));
}

#[test]
fn cli_refuses_an_oversize_request_without_connecting() {
    // No server on this pipe: had the CLI connected, the answer would be daemon_unavailable.
    let pipe = unique_pipe();
    let mut args = run_args("big");
    args["task"] = json!("t".repeat(MAX_FRAME_BYTES));
    let c = cli(
        &pipe,
        &["submit", "--args", "-", "--json"],
        Some(&args.to_string()),
    );
    assert_eq!(c.code, 1, "{}", c.err);
    let v = one_frame(&c);
    assert_eq!(v["error"]["code"], "invalid_request");
    assert_eq!(v["error"]["retry"], "never");
    assert_eq!(v["error"]["details"]["field"], "frame");
}

#[test]
fn cli_without_daemon_prints_its_own_daemon_unavailable() {
    let pipe = unique_pipe();
    let c = cli(&pipe, &["status", "--json"], None);
    assert_eq!(c.code, 75);
    let v = one_frame(&c);
    assert_eq!(v["ok"], false);
    assert_eq!(v["error"]["code"], "daemon_unavailable");
    assert_eq!(v["error"]["retry"], "later");
    assert_eq!(v["error"]["details"]["pipe"], pipe);
    assert!(v["id"].as_str().unwrap().starts_with("cli-"));
}

#[test]
fn cli_version_mismatch_is_75_and_dropped_reply_is_75() {
    let pipe = start(MockOptions {
        proto: 2,
        ..MockOptions::default()
    });
    let c = cli(&pipe, &["status", "--json"], None);
    assert_eq!(c.code, 75);
    assert_eq!(one_frame(&c)["error"]["code"], "version_mismatch");
    // hello still answers, and exposes the other version
    let c = cli(&pipe, &["hello", "--json"], None);
    assert_eq!(c.code, 0);
    assert_eq!(one_frame(&c)["result"]["proto"], 2);

    let pipe = start(MockOptions {
        drop_reply: [("status".to_string(), 1)].into(),
        ..MockOptions::default()
    });
    let c = cli(&pipe, &["status", "--json"], None);
    assert_eq!(c.code, 75);
    assert_eq!(one_frame(&c)["error"]["code"], "daemon_unavailable");
    assert_eq!(cli(&pipe, &["status", "--json"], None).code, 0);
}

/// Needs administrator rights (the CI runner is one): fails, never skips.
fn admin() {
    assert!(
        ghorc::elev::elevated(),
        "this test needs a terminal with administrator rights"
    );
}

/// Plan 2.2: a server whose pipe is owned by the account itself (what a process without
/// elevation can make) is not taken, nothing is written to it.
#[test]
fn a_pipe_owned_by_the_account_is_refused() {
    admin();
    let pipe = unique_pipe();
    let me = ghorc::pipe::current_sid_text().unwrap();
    let sddl = format!("O:{me}D:P(A;;GA;;;{me})");
    let listener = ghorc::pipe::PipeListener::bind_sddl(&pipe, &sddl).expect("bind");
    let seen = Arc::new(AtomicU32::new(0));
    let count = seen.clone();
    std::thread::spawn(move || {
        serve_forever(
            listener,
            Arc::new(move |_| {
                count.fetch_add(1, Ordering::SeqCst);
                Some(b"{}".to_vec())
            }),
        )
    });
    let err = ghorc::pipe::connect(&pipe, Duration::from_secs(2)).err();
    assert_eq!(err.map(|e| e.kind()), Some(std::io::ErrorKind::InvalidData));
    assert!(matches!(
        transport::call(&pipe, b"{}"),
        Err(CallError::Lost(_))
    ));
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(seen.load(Ordering::SeqCst), 0);
}

/// Plan 2.2: the pipe of the service serves an elevated client and refuses the same account
/// without elevation (Administrators for deny only, medium integrity) with access denied.
#[test]
fn a_client_without_elevation_is_refused_by_the_pipe() {
    admin();
    let pipe = unique_pipe();
    let listener = transport::bind(&pipe).expect("bind");
    std::thread::spawn(move || serve_forever(listener, Arc::new(|_| Some(b"{}".to_vec()))));
    assert_eq!(transport::call(&pipe, b"{}").unwrap(), b"{}");
    let start = Instant::now();
    let refused = ghorc::elev::as_restricted(|| transport::call(&pipe, b"{}")).unwrap();
    assert!(matches!(refused, Err(CallError::Denied)), "{refused:?}");
    assert!(start.elapsed() < Duration::from_secs(2));
    let said = CallError::Denied.to_string();
    assert!(said.contains("administrator rights"), "{said}");
}
