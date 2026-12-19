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
//!
//! `--poll [--offset N]` asks Telegram for the messages of the owner instead (protocol 4.18) and
//! prints one JSON line: the next offset and the `ack` / `ack <id>` messages of the stored chat.
//! A message of another chat is passed over, and its text is printed nowhere.
//!
//! An ask of an owner gate (protocol 4.19) is sent with two buttons. Its answer is a button of
//! the stored chat tapped by the user who is that chat, or an `allow <id>` / `deny <id>` typed
//! there by that user; the poll answers the tap (`answerCallbackQuery`) and prints it.

use std::io::{Read, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::Value;
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

use crate::daemon::alarm::Polled;
use crate::daemon::gates::{GateAnswer, is_id};
use crate::daemon::watch::PolledAck;

/// The Bot API of the real service; `--api` replaces it (tests).
pub const API: &str = "https://api.telegram.org";
const STDIN_MAX: u64 = 64 * 1024;
const TEXT_MAX: usize = 1000;
/// A digest of the leads is longer than an alert; the Bot API takes 4096 characters.
const MESSAGE_MAX: usize = 4000;
/// `ack`s of one answer: what the service reads of the output is bounded.
const ACKS_MAX: usize = 20;
/// An id longer than this is no alert.
const ACK_ID_MAX: usize = 256;
/// Answers to gates of one poll, and the taps of it that are answered back.
const ANSWERS_MAX: usize = 20;
const TAPS_ANSWERED_MAX: usize = 5;
/// The labels of the buttons of a gate, which are not English, one `<key>=<text>` each.
const WORDS: &str = include_str!("notify.ru.txt");

fn word(key: &str) -> &'static str {
    (WORDS.lines())
        .find_map(|l| l.strip_prefix(key)?.strip_prefix('='))
        .unwrap_or_default()
}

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
    let done = match rest.iter().any(|a| a == "--poll") {
        true => poll(&rest, home.as_deref()).map(|line| println!("{line}")),
        false => run(&rest, &mut std::io::stdin(), home.as_deref()),
    };
    match done {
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
    if field("kind") == "gate" {
        let id = field("id");
        let reason = match field("reason") {
            "" => String::new(),
            r => format!("\nreason: «{r}»"),
        };
        let text = format!(
            "[ghorc] gate {} of{project}\nsubject: «{}»{reason}\nid {id}\nallow {id} / deny {id}",
            field("gate"),
            field("subject"),
        );
        return text.chars().take(MESSAGE_MAX).collect();
    }
    // What a lead tells the owner (`wake done`) is no alert: no `since`, no count of notices.
    if matches!(field("kind"), "tell" | "digest") {
        let text = format!("[ghorc] {}{project}: {}", field("kind"), field("message"));
        return text.chars().take(MESSAGE_MAX).collect();
    }
    let mut text = format!(
        "[ghorc] {}{project}: {} (since {}, notice {})",
        field("kind"),
        field("message"),
        field("since"),
        alert["count"].as_u64().unwrap_or(1)
    );
    // An alert that waits for an ack names what to answer.
    if !field("id").is_empty() {
        text = format!("{text}\nack {}", field("id"));
    }
    text.chars().take(TEXT_MAX).collect()
}

/// The two buttons under an ask of a gate.
fn buttons(alert: &Value) -> Option<String> {
    let id = alert["id"].as_str().filter(|id| is_id(id))?;
    (alert["kind"] == "gate").then(|| {
        serde_json::json!({"inline_keyboard": [[
            {"text": word("allow"), "callback_data": format!("gate:allow:{id}")},
            {"text": word("deny"), "callback_data": format!("gate:deny:{id}")},
        ]]})
        .to_string()
    })
}

/// The configuration for `curl -K -`: the only place the token is written to.
fn config(api: &str, token: &str, chat: &str, text: &str, keyboard: Option<&str>) -> String {
    let url = quote(&format!(
        "{}/bot{token}/sendMessage",
        api.trim_end_matches('/')
    ));
    let (chat, text) = (
        quote(&format!("chat_id={chat}")),
        quote(&format!("text={text}")),
    );
    let keyboard = keyboard.map_or(String::new(), |k| {
        format!("data-urlencode = {}\n", quote(&format!("reply_markup={k}")))
    });
    format!(
        "url = {url}\ndata-urlencode = {chat}\ndata-urlencode = {text}\n{keyboard}silent\nshow-error\nfail\n\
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
    let token = secret(dir, "telegram-token.txt")?;
    let chat = secret(dir, "telegram-chat-id.txt")?;
    let keyboard = buttons(&alert);
    let cfg = config(api, &token, &chat, &text_of(&alert), keyboard.as_deref());
    let out = curl(&cfg, &token)?;
    // The body is discarded (`output`): what curl prints is the status of the answer.
    let http = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if out.status.success() && http.starts_with('2') {
        return Ok(());
    }
    Err(curl_failure(&out, &token, &format!(", http {http}")))
}

/// `curl -K -` with `cfg` on its stdin, so that the token is in no argument.
fn curl(cfg: &str, token: &str) -> Result<std::process::Output, Failure> {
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
    if wrote.is_err() {
        return Err(curl_failure(&out, token, ""));
    }
    Ok(out)
}

/// What curl says about itself, without the token, one line.
fn curl_failure(out: &std::process::Output, token: &str, more: &str) -> Failure {
    let said = String::from_utf8_lossy(&out.stderr).replace(token, "***");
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
    (5, format!("curl exit {code}{more}: {line}"))
}

/// `ack` or `ack <id>`, in any case and as a command (`/ack`); anything else is no answer.
fn ack_of(text: &str) -> Option<Option<String>> {
    let mut words = text.split_whitespace();
    let first = words.next()?.to_ascii_lowercase();
    if first != "ack" && first != "/ack" {
        return None;
    }
    let id = words.next().map(str::to_string);
    let fits = id.as_ref().is_none_or(|i| i.len() <= ACK_ID_MAX);
    (words.next().is_none() && fits).then_some(id)
}

/// `allow <id>` or `deny <id>`, in any case and as a command (`/allow`).
fn answer_of(text: &str) -> Option<(bool, String)> {
    let mut words = text.split_whitespace();
    let first = words.next()?.to_ascii_lowercase();
    let allow = match first.strip_prefix('/').unwrap_or(&first) {
        "allow" => true,
        "deny" => false,
        _ => return None,
    };
    let id = words.next()?.to_ascii_lowercase();
    (words.next().is_none() && is_id(&id)).then_some((allow, id))
}

/// `gate:allow:<id>` or `gate:deny:<id>`, as the buttons send it.
fn tap_of(data: &str) -> Option<(bool, String)> {
    let (word, id) = data.strip_prefix("gate:")?.split_once(':')?;
    let allow = match word {
        "allow" => true,
        "deny" => false,
        _ => return None,
    };
    is_id(id).then(|| (allow, id.to_string()))
}

/// The `ack`s and the answers to gates of the answer of `getUpdates` that the chat `chat` sent,
/// the next offset, and the ids of the taps to answer back. An answer to a gate counts only
/// when the user is the chat: a member of a group is not the owner.
pub(crate) fn read_updates(
    body: &str,
    chat: &str,
    offset: u64,
) -> Result<(Polled, Vec<String>), Failure> {
    let bad = || (5, "the answer of getUpdates is not one".to_string());
    let answer: Value = serde_json::from_str(body).map_err(|_| bad())?;
    let updates = answer["result"].as_array().filter(|_| answer["ok"] == true);
    let mut polled = Polled {
        offset,
        acks: Vec::new(),
        answers: Vec::new(),
        dropped: 0,
    };
    let mut taps = Vec::new();
    let is_chat = |v: &Value| v.as_i64().is_some_and(|c| c.to_string() == chat);
    for update in updates.ok_or_else(bad)? {
        let Some(id) = update["update_id"].as_u64() else {
            continue;
        };
        polled.offset = polled.offset.max(id.saturating_add(1));
        let tap = &update["callback_query"];
        if is_chat(&tap["from"]["id"])
            && is_chat(&tap["message"]["chat"]["id"])
            && let Some((allow, id)) = tap["data"].as_str().and_then(tap_of)
        {
            if polled.answers.len() < ANSWERS_MAX {
                polled.answers.push(GateAnswer {
                    id,
                    allow,
                    at_ms: None,
                });
                taps.extend(tap["id"].as_str().map(str::to_string));
            } else {
                polled.dropped += 1;
            }
        }
        let message = &update["message"];
        let ours = is_chat(&message["chat"]["id"]);
        let typed = message["text"].as_str().and_then(answer_of);
        if let (true, Some((allow, id)), Some(at)) = (ours, typed, message["date"].as_u64())
            && is_chat(&message["from"]["id"])
        {
            if polled.answers.len() < ANSWERS_MAX {
                polled.answers.push(GateAnswer {
                    id,
                    allow,
                    at_ms: Some(at.saturating_mul(1000)),
                });
            } else {
                polled.dropped += 1;
            }
        }
        let asked = message["text"].as_str().and_then(ack_of);
        let at = message["date"].as_u64();
        if let (true, Some(id), Some(at)) = (ours, asked, at)
            && polled.acks.len() < ACKS_MAX
        {
            polled.acks.push(PolledAck {
                id,
                at_ms: at.saturating_mul(1000),
            });
        }
    }
    Ok((polled, taps))
}

/// Tells Telegram that a tap has arrived, so the button stops waiting. It says nothing of what
/// became of it (the service sends that), and a failure changes nothing: the answer is read.
fn answer_tap(api: &str, token: &str, tap: &str) {
    let url = quote(&format!(
        "{}/bot{token}/answerCallbackQuery",
        api.trim_end_matches('/')
    ));
    let id = quote(&format!("callback_query_id={tap}"));
    let cfg = format!(
        "url = {url}\ndata-urlencode = {id}\nsilent\nfail\noutput = \"NUL\"\n\
         connect-timeout = 5\nmax-time = 10\n"
    );
    let _ = curl(&cfg, token);
}

/// `telegram --poll [--offset N] [--api URL]`: one short `getUpdates`; the line to print.
fn poll(args: &[String], profile: Option<&Path>) -> Result<String, Failure> {
    let usage = || {
        let text = "usage: ghorc notify telegram --poll [--offset N] [--api URL]";
        (2, text.to_string())
    };
    let (mut api, mut offset) = (API, 0u64);
    let mut it = args.iter();
    if it.next().is_none_or(|t| t != "telegram") {
        return Err(usage());
    }
    while let Some(a) = it.next() {
        match a.as_str() {
            "--poll" => {}
            "--api" => api = it.next().ok_or_else(usage)?,
            "--offset" => {
                offset = (it.next().and_then(|v| v.parse().ok())).ok_or_else(usage)?;
            }
            _ => return Err(usage()),
        }
    }
    let dir = profile.ok_or((3, "no state directory".to_string()))?;
    let token = secret(dir, "telegram-token.txt")?;
    let chat = secret(dir, "telegram-chat-id.txt")?;
    let url = quote(&format!(
        "{}/bot{token}/getUpdates",
        api.trim_end_matches('/')
    ));
    let data: String = [
        format!("offset={offset}"),
        "timeout=0".into(),
        "limit=100".into(),
        "allowed_updates=[\"message\",\"callback_query\"]".into(),
    ]
    .iter()
    .map(|d| format!("data-urlencode = {}\n", quote(d)))
    .collect();
    let cfg = format!(
        "url = {url}\nget\n{data}silent\nshow-error\nfail\nconnect-timeout = 10\nmax-time = 30\n"
    );
    let out = curl(&cfg, &token)?;
    if !out.status.success() {
        return Err(curl_failure(&out, &token, ""));
    }
    let (polled, taps) = read_updates(&String::from_utf8_lossy(&out.stdout), &chat, offset)?;
    for tap in taps.iter().take(TAPS_ANSWERED_MAX) {
        answer_tap(api, &token, tap);
    }
    serde_json::to_string(&polled).map_err(|_| (5, "the answer cannot be written".to_string()))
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
        let cfg = config("http://x/", "T0KEN-1", "-42", &text, None);
        assert!(cfg.starts_with("url = \"http://x/botT0KEN-1/sendMessage\"\n"));
        assert_eq!(cfg.matches("T0KEN-1").count(), 1);
    }

    #[test]
    fn both_buttons_have_a_label_in_the_file() {
        for key in ["allow", "deny"] {
            assert!(!word(key).is_empty(), "no {key} line in notify.ru.txt");
        }
    }

    #[test]
    fn an_ask_of_a_gate_has_its_words_and_two_buttons() {
        let ask = serde_json::json!({"kind": "gate", "id": "abcde12345", "project": "p",
            "gate": "ci-retry", "subject": "job 1", "reason": "the runner died"});
        let text = text_of(&ask);
        assert_eq!(
            text,
            "[ghorc] gate ci-retry of p\nsubject: «job 1»\nreason: «the runner died»\n\
             id abcde12345\nallow abcde12345 / deny abcde12345"
        );
        let keys: Value = serde_json::from_str(&buttons(&ask).unwrap()).unwrap();
        let row = &keys["inline_keyboard"][0];
        assert_eq!(row[0]["text"], word("allow"));
        assert_eq!(row[0]["callback_data"], "gate:allow:abcde12345");
        assert_eq!(row[1]["text"], word("deny"));
        assert_eq!(row[1]["callback_data"], "gate:deny:abcde12345");
        let cfg = config("http://x", "T0KEN-1", "42", &text, buttons(&ask).as_deref());
        assert!(cfg.contains("data-urlencode = \"reply_markup={"), "{cfg}");
        assert_eq!(cfg.matches("T0KEN-1").count(), 1);
        // No other message has buttons.
        let alert = serde_json::json!({"kind": "tell", "id": "abcde12345", "message": "m"});
        assert_eq!(buttons(&alert), None);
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

    #[test]
    fn only_an_ack_of_the_stored_chat_counts() {
        let message = |id: u64, chat: i64, text: &str| {
            serde_json::json!({"update_id": id,
                "message": {"date": 100, "chat": {"id": chat}, "text": text}})
        };
        let body = serde_json::json!({"ok": true, "result": [
            message(7, -42, "Ack"),
            message(8, 5, "ack lead_missing:vids"),
            message(9, -42, "/ack lead_missing:vids"),
            message(10, -42, "ack two words"),
            message(11, -42, "hello"),
            {"update_id": 12},
        ]});
        let (polled, taps) = read_updates(&body.to_string(), "-42", 3).unwrap();
        assert!(taps.is_empty() && polled.answers.is_empty());
        assert_eq!(polled.offset, 13);
        let ids: Vec<_> = polled.acks.iter().map(|a| a.id.clone()).collect();
        assert_eq!(ids, [None, Some("lead_missing:vids".to_string())]);
        assert_eq!(polled.acks[0].at_ms, 100_000);
        assert_eq!(
            read_updates(r#"{"ok":false}"#, "-42", 3).err().unwrap().0,
            5
        );
        assert_eq!(read_updates("<html>", "-42", 3).err().unwrap().0, 5);
    }
}
