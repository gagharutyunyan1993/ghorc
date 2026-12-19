//! `ghorc notify telegram`: the default alarm command (`docs/v2/daemon-plan.md` 1.4). It reads
//! the alert as JSON on stdin and sends one message through the Bot API with the system
//! `curl.exe`. The token is read from `%USERPROFILE%\.ghorc\telegram-token.txt` at the moment of
//! sending, together with `telegram-chat-id.txt`, and goes only into the configuration that
//! `curl -K -` reads from its stdin: it is in no argument of any process, and nothing this program
//! prints can hold it (what curl says is cleaned of it first).
//!
//! Exit codes: 0 sent; 2 the call or the alert on stdin is wrong; 3 the token or the chat id is
//! missing or unusable; 4 no `curl.exe`; 5 curl failed (the network, or an answer other than 2xx).
//! `curl -q` comes first: a `.curlrc` of the profile must not turn the request into a trace.

use std::io::{Read, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::Value;
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

/// The Bot API of the real service; `--api` replaces it (tests).
pub const API: &str = "https://api.telegram.org";
const STDIN_MAX: u64 = 64 * 1024;
const TEXT_MAX: usize = 1000;
/// A digest of the leads is longer than an alert; the Bot API takes 4096 characters.
const MESSAGE_MAX: usize = 4000;

type Failure = (i32, String);

pub fn main(args: &[String]) -> i32 {
    // `--home DIR` (a test service), else the state directory of the account; never the profile.
    let (mut rest, mut home) = (Vec::new(), None);
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--home" => home = it.next().map(PathBuf::from),
            _ => rest.push(a.clone()),
        }
    }
    let home = home.or_else(|| crate::elev::default_home().ok());
    match run(&rest, &mut std::io::stdin(), home.as_deref()) {
        Ok(()) => 0,
        Err((code, message)) => {
            eprintln!("ghorc notify: {message}");
            code
        }
    }
}

/// `"` quoted as curl's configuration reads it.
fn quote(text: &str) -> String {
    let mut out = String::from("\"");
    for c in text.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out + "\""
}

/// The text of the message, from the alert.
pub(crate) fn text_of(alert: &Value) -> String {
    let field = |k: &str| alert[k].as_str().unwrap_or("");
    let project = match field("project") {
        "" => String::new(),
        p => format!(" {p}"),
    };
    // What a lead tells the owner (`wake done`) is no alert: no `since`, no count of notices.
    if matches!(field("kind"), "tell" | "digest") {
        let text = format!("[ghorc] {}{project}: {}", field("kind"), field("message"));
        return text.chars().take(MESSAGE_MAX).collect();
    }
    let text = format!(
        "[ghorc] {}{project}: {} (since {}, notice {})",
        field("kind"),
        field("message"),
        field("since"),
        alert["count"].as_u64().unwrap_or(1)
    );
    text.chars().take(TEXT_MAX).collect()
}

/// The configuration for `curl -K -`: the only place the token is written to.
fn config(api: &str, token: &str, chat: &str, text: &str) -> String {
    let url = quote(&format!(
        "{}/bot{token}/sendMessage",
        api.trim_end_matches('/')
    ));
    let (chat, text) = (
        quote(&format!("chat_id={chat}")),
        quote(&format!("text={text}")),
    );
    format!(
        "url = {url}\ndata-urlencode = {chat}\ndata-urlencode = {text}\nsilent\nshow-error\nfail\n\
         output = \"NUL\"\nwrite-out = \"%{{http_code}}\"\nconnect-timeout = 10\nmax-time = 30\n"
    )
}

fn secret(dir: &Path, file: &str) -> Result<String, Failure> {
    let missing = || {
        (
            3,
            format!("{file} is missing or empty (in the state directory of the service)"),
        )
    };
    let text = std::fs::read_to_string(dir.join(file)).map_err(|_| missing())?;
    let value = text.trim();
    if value.is_empty() {
        return Err(missing());
    }
    if !value
        .chars()
        .all(|c| c.is_ascii_graphic() && c != '"' && c != '\\')
    {
        return Err((
            3,
            format!("{file} holds something that is not a {file} value"),
        ));
    }
    Ok(value.to_string())
}

fn curl_path() -> PathBuf {
    // By API: `SystemRoot` of the environment is the account's.
    crate::elev::system_root().join("System32\\curl.exe")
}

pub fn run(args: &[String], input: &mut dyn Read, profile: Option<&Path>) -> Result<(), Failure> {
    let usage = || {
        (
            2,
            "usage: ghorc notify telegram [--api URL]; the alert as JSON on stdin".to_string(),
        )
    };
    let api = match args {
        [t] if t == "telegram" => API,
        [t, f, url] if t == "telegram" && f == "--api" => url,
        _ => return Err(usage()),
    };
    let mut raw = String::new();
    let read = input.take(STDIN_MAX).read_to_string(&mut raw);
    let alert: Value = read
        .ok()
        .and_then(|_| serde_json::from_str(&raw).ok())
        .ok_or_else(|| (2, "stdin is not an alert as JSON".to_string()))?;
    let dir = profile.ok_or((3, "no state directory".to_string()))?;
    let token = secret(&dir, "telegram-token.txt")?;
    let chat = secret(&dir, "telegram-chat-id.txt")?;
    let cfg = config(api, &token, &chat, &text_of(&alert));
    let mut child = Command::new(curl_path())
        .args(["-q", "-K", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|_| (4, "curl.exe cannot be started".to_string()))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or((5, "curl has no stdin".to_string()))?;
    let wrote = stdin.write_all(cfg.as_bytes());
    drop(stdin);
    let out = child
        .wait_with_output()
        .map_err(|_| (5, "curl did not finish".to_string()))?;
    // The body is discarded (`output`): what curl prints is the status of the answer.
    let http = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if wrote.is_ok() && out.status.success() && http.starts_with('2') {
        return Ok(());
    }
    // What curl says about itself, without the token, one line.
    let said = String::from_utf8_lossy(&out.stderr).replace(&token, "***");
    let line: String = said
        .lines()
        .next()
        .unwrap_or("")
        .chars()
        .take(200)
        .collect();
    let code = out
        .status
        .code()
        .map_or("none".to_string(), |c| c.to_string());
    Err((5, format!("curl exit {code}, http {http}: {line}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quote_escapes_what_curl_reads() {
        assert_eq!(quote("a\"b\\c\nd\u{1}"), "\"a\\\"b\\\\c\\nd\"");
    }

    #[test]
    fn the_token_is_only_in_the_configuration() {
        let alert =
            serde_json::json!({"kind": "queue_stuck", "message": "m", "since": "s", "count": 2});
        let text = text_of(&alert);
        assert_eq!(text, "[ghorc] queue_stuck: m (since s, notice 2)");
        let cfg = config("http://x/", "T0KEN-1", "-42", &text);
        assert!(cfg.starts_with("url = \"http://x/botT0KEN-1/sendMessage\"\n"));
        assert_eq!(cfg.matches("T0KEN-1").count(), 1);
    }

    #[test]
    fn a_bad_call_or_missing_files_are_told_apart() {
        let none = |a: &[&str], i: &str, p: Option<&Path>| {
            let args: Vec<String> = a.iter().map(|s| s.to_string()).collect();
            run(&args, &mut i.as_bytes(), p).unwrap_err().0
        };
        let dir = std::env::temp_dir().join("ghorc-notify-unit");
        assert_eq!(none(&[], "{}", Some(&dir)), 2);
        assert_eq!(none(&["telegram"], "not json", Some(&dir)), 2);
        assert_eq!(none(&["telegram"], "{}", Some(&dir)), 3);
        assert_eq!(none(&["telegram"], "{}", None), 3);
    }
}
