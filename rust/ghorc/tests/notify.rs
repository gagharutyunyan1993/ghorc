//! `ghorc notify telegram` against a local stand-in for the Bot API (D5): the message arrives,
//! and the token (an invented `T0KEN-...`) is in no argument list while curl works, in nothing
//! the command prints, and the failures have their own exit codes.

mod common;

use std::io::Write;
use std::os::windows::process::CommandExt;
use std::process::{Command, Output, Stdio};
use std::time::Duration;

use common::*;
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

const GHORC: &str = env!("CARGO_BIN_EXE_ghorc");
const TOKEN: &str = "T0KEN-7788:AAFx_secret-part";
const ALERT: &str = r#"{"kind":"queue_stuck","project":"p","message":"queued work is ready and nothing starts","since":"2026-12-12T01:00:00.000Z","count":3}"#;

fn notify(profile: &std::path::Path, api: &str) -> std::process::Child {
    let mut c = Command::new(GHORC);
    c.args(["notify", "telegram", "--api", api])
        .arg("--home")
        .arg(profile.join(".ghorc"));
    c.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    c.creation_flags(CREATE_NO_WINDOW);
    let mut child = c.spawn().expect("spawn ghorc");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(ALERT.as_bytes())
        .unwrap();
    child
}

fn said(o: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&o.stdout),
        String::from_utf8_lossy(&o.stderr)
    )
}

/// Command lines of every process of the machine, as the system reports them.
fn command_lines() -> String {
    let script = "Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }";
    let out = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .expect("powershell");
    String::from_utf8_lossy(&out.stdout).to_string()
}

#[test]
fn the_message_arrives_and_the_token_is_in_no_command_line() {
    let home = profile("notify-ok", TOKEN, "-100777");
    // The answer is held until the snapshot is taken, however long that takes on a slow runner;
    // the cap only keeps a broken test from hanging.
    let api = Receiver::start_until_released(200, Duration::from_secs(60));
    let child = notify(&home, &api.url);
    // curl is connected and waiting for the answer: look at every process of the machine now.
    assert!(api.wait_for(1, 20), "no request reached the receiver");
    let lines = command_lines();
    api.release();
    assert!(
        lines.contains("curl") && lines.contains("-K"),
        "curl was not alive to be seen"
    );
    assert!(!lines.contains(TOKEN), "the token is in a command line");
    assert!(
        !lines.contains("T0KEN"),
        "a part of the token is in a command line"
    );
    let out = child.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    assert!(!said(&out).contains(TOKEN));
    let got = api.got.lock().unwrap()[0].clone();
    assert!(
        got.starts_with(&format!("POST /bot{TOKEN}/sendMessage")),
        "{got}"
    );
    assert!(
        got.contains("chat_id=-100777") && got.contains("queue_stuck"),
        "{got}"
    );
}

#[test]
fn failures_have_their_codes_and_say_nothing_of_the_token() {
    // No token file.
    let none = dir("notify-none");
    let out = notify(&none, "http://127.0.0.1:1")
        .wait_with_output()
        .unwrap();
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    // The network is down: nothing listens.
    let home = profile("notify-down", TOKEN, "-100777");
    let out = notify(&home, "http://127.0.0.1:1")
        .wait_with_output()
        .unwrap();
    assert_eq!(out.status.code(), Some(5), "{}", said(&out));
    assert!(said(&out).contains("curl exit 7"), "{}", said(&out));
    // The service answers with an error.
    let api = Receiver::start(401, Duration::ZERO);
    let out = notify(&home, &api.url).wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(5), "{}", said(&out));
    let clean = |o: &Output| !said(o).contains("T0KEN");
    assert!(clean(&out), "{}", said(&out));
    // Not an alert on stdin.
    let mut c = Command::new(GHORC);
    c.args(["notify", "telegram", "--home"])
        .arg(home.join(".ghorc"));
    c.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = c.spawn().unwrap();
    child.stdin.take().unwrap().write_all(b"nope").unwrap();
    assert_eq!(child.wait_with_output().unwrap().status.code(), Some(2));
}

#[test]
fn a_curlrc_of_the_profile_is_not_read() {
    // curl reads `.curlrc` of the profile unless `-q` comes first; this one would trace the
    // request, token and all, into a file.
    let home = profile("notify-curlrc", TOKEN, "-100777");
    let trace = home.join("trace.txt");
    let rc = format!(
        "verbose\ntrace-ascii = \"{}\"\n",
        trace.to_string_lossy().replace('\\', "/")
    );
    for name in [".curlrc", "_curlrc"] {
        std::fs::write(home.join(name), &rc).unwrap();
    }
    let api = Receiver::start(200, Duration::ZERO);
    let out = notify(&home, &api.url).wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    assert_eq!(api.count(), 1);
    assert!(!trace.exists(), "curl read the .curlrc of the profile");
    assert!(!said(&out).contains("T0KEN"));
}

#[test]
fn only_a_2xx_answer_is_a_delivery() {
    let home = profile("notify-3xx", TOKEN, "-100777");
    let api = Receiver::start(302, Duration::ZERO);
    let out = notify(&home, &api.url).wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(5), "{}", said(&out));
    assert!(said(&out).contains("302"), "{}", said(&out));
    assert!(!said(&out).contains("T0KEN"), "{}", said(&out));
}

/// The environment the service gives the alarm command finds the state directory of the
/// account: the known folder of ProgramData is written as `%SystemDrive%\ProgramData`. Asked
/// through `receipts`, which looks the folder up as `notify` does and reads no token there.
#[test]
fn the_environment_of_an_attempt_finds_the_state_directory() {
    let daemon = ghorc::elev::trusted_env(&std::env::vars().collect::<Vec<_>>());
    let env = ghorc::run::build_env(None, "ghorc", "alarm", &daemon);
    let out = Command::new(GHORC)
        .args(["receipts", "--project", "ghorc-no-such-project"])
        .env_clear()
        .envs(env)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .expect("spawn ghorc");
    // Found: listed (nothing), or the folder is named as not there. Not found: the reason.
    assert!(
        !said(&out).contains("no state directory: "),
        "{}",
        said(&out)
    );
}

#[test]
fn a_poll_brings_the_acks_of_the_chat_and_never_the_token() {
    let home = profile("notify-poll", TOKEN, "-100777");
    let api = Receiver::answering(
        r#"{"ok":true,"result":[{"update_id":41,"message":{"date":1765500000,"chat":{"id":-100777},"text":"ack"}}]}"#,
    );
    let out = Command::new(GHORC)
        .args(["notify", "telegram", "--poll", "--offset", "40", "--api"])
        .arg(&api.url)
        .arg("--home")
        .arg(home.join(".ghorc"))
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .expect("ghorc");
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    let line: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        line,
        serde_json::json!({"offset": 42, "acks": [{"at_ms": 1_765_500_000_000u64}]})
    );
    assert!(!said(&out).contains("T0KEN"), "{}", said(&out));
    let got = api.got.lock().unwrap()[0].clone();
    assert!(
        got.starts_with(&format!("GET /bot{TOKEN}/getUpdates?offset=40")),
        "{got}"
    );
}
