//! The modules of the window that need no running window. The service is a stand-in on a pipe of its
//! own, never the real one; nothing here touches the clipboard or the state directory.
#![allow(dead_code)]

#[path = "../src/bridge.rs"]
mod bridge;
#[path = "../src/clip.rs"]
mod clip;
#[path = "../src/log.rs"]
mod log;
#[path = "../src/strings.rs"]
mod strings;
#[path = "../src/watch.rs"]
mod watch;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use ghorc::pipe::Stop;
use ghorc::transport::{Conns, Incoming, bind, serve_until};
use serde_json::{Value, json};
use watch::{Action, Watch};

/// A stand-in service that counts the requests; silent, or answering with the request inside.
fn stand_in(name: &str, silent: bool) -> (String, Arc<AtomicUsize>) {
    let pipe = format!(r"\\.\pipe\ghorc-app-test-{}-{name}", std::process::id());
    let listener = bind(&pipe).expect("bind");
    let calls = Arc::new(AtomicUsize::new(0));
    let seen = calls.clone();
    std::thread::spawn(move || {
        let handler = Arc::new(move |incoming: Incoming| {
            seen.fetch_add(1, Ordering::SeqCst);
            if silent {
                std::thread::sleep(Duration::from_secs(20));
                return None;
            }
            let Incoming::Frame(frame, _) = incoming else {
                return None;
            };
            let request: Value = serde_json::from_slice(frame).expect("request");
            let answer = json!({"proto": 1, "id": request["id"], "ok": true, "result": request});
            Some(serde_json::to_vec(&answer).expect("answer"))
        });
        let stop = Stop::new().expect("stop");
        let _ = serve_until(
            listener,
            handler,
            &stop,
            8,
            &Arc::new(Conns::default()),
            &|_| {},
        );
    });
    (pipe, calls)
}

fn send(pipe: &str, method: &str, args: Value) -> Result<Value, Value> {
    tauri::async_runtime::block_on(bridge::send(pipe.to_string(), method.to_string(), args))
}

#[test]
fn the_five_methods_reach_the_service_and_its_answer_comes_back_as_it_is() {
    let (pipe, calls) = stand_in("ok", false);
    for method in ["status", "events", "list", "logs", "cancel"] {
        let args = json!({"project": "p".repeat(128), "run_id": "r".repeat(128)});
        let answer = send(&pipe, method, args.clone()).expect(method);
        assert_eq!(answer["ok"], true);
        assert_eq!(answer["result"]["cmd"], method);
        assert_eq!(answer["result"]["args"], args);
        assert_eq!(answer["result"]["proto"], 1);
    }
    send(&pipe, "logs", json!({"max_bytes": 512 * 1024})).expect("largest page");
    assert_eq!(calls.load(Ordering::SeqCst), 6);
}

#[test]
fn anything_else_is_refused_without_a_call() {
    let (pipe, calls) = stand_in("refused", false);
    let long = "x".repeat(129);
    for (method, args) in [
        ("submit", json!({})),
        ("drain", json!({})),
        ("hold", json!({})),
        ("Status", json!({})),
        ("", json!({})),
        ("list", json!({"project": long})),
        ("cancel", json!({"project": "p", "run_id": long})),
        // 128 bytes are 64 two-byte characters; one more is over.
        ("list", json!({"project": "é".repeat(65)})),
        ("list", json!({"project": 1})),
        ("logs", json!({"max_bytes": 512 * 1024 + 1})),
        ("logs", json!({"max_bytes": "1"})),
        ("status", json!([])),
        ("status", Value::Null),
    ] {
        let error = send(&pipe, method, args.clone()).expect_err("refused");
        assert_eq!(error["code"], "refused", "{method} {args}");
        assert!(error["message"].as_str().is_some_and(|m| !m.is_empty()));
    }
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[test]
fn params_over_one_mib_are_refused_before_the_pipe() {
    let (pipe, calls) = stand_in("large", false);
    let args = json!({"project": "p", "run_id": "r", "reason": "x".repeat(1024 * 1024)});
    assert_eq!(
        send(&pipe, "cancel", args).expect_err("large")["code"],
        "refused"
    );
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[test]
fn the_journal_cuts_the_method_and_tells_a_refusal_from_the_service() {
    assert_eq!(bridge::clip_name("status"), "status");
    assert_eq!(bridge::clip_name(&"x".repeat(1000)).len(), 64);
    assert_eq!(bridge::clip_name(&format!("a{}", "é".repeat(40))).len(), 63);
    let mut last = String::new();
    assert_eq!(
        bridge::journal("ok", &mut last).as_deref(),
        Some("service: ok")
    );
    assert_eq!(bridge::journal("ok", &mut last), None);
    assert_eq!(
        bridge::journal("refused", &mut last).as_deref(),
        Some("refused")
    );
    assert_eq!(bridge::journal("ok", &mut last), None);
}

#[test]
fn new_windows_in_vain_back_off_to_five_minutes_until_an_rpc() {
    let start = Instant::now();
    let watch = Watch::new(start);
    let mut at = 0;
    let mut waits = Vec::new();
    let mut since = 0;
    while waits.len() < 24 {
        at += 1;
        if watch.check(start + Duration::from_secs(at)) != Action::Wait {
            waits.push(at - since);
            since = at;
        }
    }
    // Three windows (three actions each) at 30 s, then 60, 120, 240 and no more than 300.
    let per_window: Vec<u64> = waits.chunks(3).map(|c| c[0]).collect();
    assert_eq!(per_window, [31, 31, 31, 61, 121, 241, 301, 301]);
    watch.seen(start + Duration::from_secs(at));
    assert_eq!(
        watch.check(start + Duration::from_secs(at + 1)),
        Action::Wait
    );
    let back =
        (at + 2..at + 40).find(|s| watch.check(start + Duration::from_secs(*s)) != Action::Wait);
    assert_eq!(back, Some(at + 31));
}

#[test]
fn a_silent_service_is_an_error_within_five_seconds() {
    let (pipe, calls) = stand_in("silent", true);
    let from = Instant::now();
    let error = send(&pipe, "status", json!({})).expect_err("no answer");
    let took = from.elapsed();
    println!("silent service: {error} after {took:?}");
    assert_eq!(error["code"], "lost");
    assert!(took < Duration::from_secs(5), "{took:?}");
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[test]
fn no_service_is_told_apart() {
    let error = send(r"\\.\pipe\ghorc-app-test-nobody", "status", json!({})).expect_err("none");
    assert_eq!(error["code"], "no_daemon");
}

#[test]
fn the_watchdog_reloads_twice_and_then_replaces_the_window() {
    let start = Instant::now();
    let watch = Watch::new(start);
    let mut actions = Vec::new();
    for s in 1..=124 {
        match watch.check(start + Duration::from_secs(s)) {
            Action::Wait => {}
            action => actions.push((s, action)),
        }
    }
    assert_eq!(
        actions,
        [
            (31, Action::Reload),
            (62, Action::Reload),
            (93, Action::Recreate),
            (124, Action::Reload),
        ]
    );
}

#[test]
fn a_polling_page_is_left_alone_and_its_return_clears_the_count() {
    let start = Instant::now();
    let at = |s| start + Duration::from_secs(s);
    let watch = Watch::new(start);
    assert!(watch.seen(at(0)));
    for s in 1..=300 {
        if s % 30 == 0 {
            assert!(!watch.seen(at(s)));
        }
        assert_eq!(watch.check(at(s)), Action::Wait, "{s}");
    }
    for round in [0, 100] {
        let base = 300 + round;
        for s in base + 1..base + 31 {
            assert_eq!(watch.check(at(s)), Action::Wait, "{s}");
        }
        assert_eq!(watch.check(at(base + 31)), Action::Reload);
        assert!(watch.seen(at(base + 32)), "the reloaded page");
        for s in base + 32..=base + 62 {
            assert_eq!(watch.check(at(s)), Action::Wait, "{s}");
        }
        assert!(!watch.seen(at(base + 62)));
        for s in base + 63..=base + 92 {
            assert_eq!(watch.check(at(s)), Action::Wait, "{s}");
        }
        watch.seen(at(base + 100));
    }
}

#[test]
fn a_machine_that_slept_does_not_reload_the_page() {
    let start = Instant::now();
    let watch = Watch::new(start);
    let woke = start + Duration::from_secs(3600);
    assert_eq!(watch.check(woke), Action::Wait);
}

/// The window runs with the highest rights: its home is the service's, not the one of the profile.
#[test]
fn the_home_of_the_window_is_that_of_the_service() {
    let home = log::home().expect("home");
    assert_eq!(home, ghorc::elev::default_home().expect("default home"));
    let profile = std::env::var("LOCALAPPDATA").expect("LOCALAPPDATA");
    assert!(!home.starts_with(profile), "{}", home.display());
}

#[test]
fn the_journal_keeps_two_files_of_bounded_size() {
    let dir = std::env::temp_dir().join(format!("ghorc-app-log-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let line = "x".repeat(10_000);
    for _ in 0..100 {
        log::write_to(&dir, &line);
    }
    log::write_to(&dir, "two\r\nlines");
    let current = std::fs::read_to_string(dir.join("ghorc-app.log")).expect("journal");
    let previous = std::fs::read(dir.join("ghorc-app.log.1")).expect("previous");
    assert!(current.len() as u64 <= log::MAX_BYTES);
    assert!(previous.len() as u64 <= log::MAX_BYTES);
    assert!(current.ends_with(" two  lines\n"));
    assert_eq!(std::fs::read_dir(&dir).expect("dir").count(), 2);
    std::fs::remove_dir_all(&dir).expect("clean");
}

#[test]
fn a_text_over_the_limit_never_reaches_the_clipboard() {
    let text = "x".repeat(clip::TEXT_MAX_BYTES + 1);
    assert_eq!(
        clip::copy_plain(std::ptr::null_mut(), &text),
        Err("too_large")
    );
}
