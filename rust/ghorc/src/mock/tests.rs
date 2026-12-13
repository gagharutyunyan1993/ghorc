// State of the mock server, driven by an explicit clock: no pipe, no waiting. Included by
// `mock.rs` once per store, so `Backend` and `new_mock` come from the module around it.

type M = Mock<Backend>;

const T0: u64 = 1_000_000_000_000; // 2001-09-09T01:46:40Z

fn mock(slots: u32) -> M {
    new_mock(
        MockOptions {
            slots,
            ..MockOptions::default()
        },
        T0,
    )
}

fn frame(proto: u32, cmd: &str, args: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({"proto": proto, "id": "t-1", "cmd": cmd, "args": args})).unwrap()
}

/// Sends a request at `T0 + at_s` seconds; returns the parsed response.
fn call(m: &mut M, at_s: u64, cmd: &str, args: Value) -> Value {
    let out = m
        .handle(T0 + at_s * 1000, &frame(PROTO, cmd, args))
        .expect("answered");
    serde_json::from_slice(&out).unwrap()
}

fn run_args(id: &str, sleep_s: &str) -> Value {
    json!({
        "project": "demo", "run_id": id, "cmd": ["mock:sleep", sleep_s],
        "cwd": "C:/work", "timeout_s": 3600,
    })
}

fn submit(m: &mut M, at_s: u64, args: Value) -> Value {
    let r = call(m, at_s, "submit", args);
    assert_eq!(r["ok"], true, "{r}");
    r["result"].clone()
}

fn get(m: &mut M, at_s: u64, id: &str) -> Value {
    let r = call(m, at_s, "get", json!({"project": "demo", "run_id": id}));
    assert_eq!(r["ok"], true, "{r}");
    r["result"]["run"].clone()
}

fn kinds(m: &mut M, at_s: u64) -> Vec<(u64, String, String)> {
    let r = call(m, at_s, "events", json!({"after": 0}));
    r["result"]["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            (
                e["seq"].as_u64().unwrap(),
                e["kind"].as_str().unwrap().to_string(),
                e["run_id"].as_str().unwrap_or("").to_string(),
            )
        })
        .collect()
}

fn error_code(r: &Value) -> &str {
    assert_eq!(r["ok"], false, "{r}");
    r["error"]["code"].as_str().unwrap()
}

#[test]
fn time_format_matches_the_contract() {
    assert_eq!(rfc3339(T0 + 123), "2001-09-09T01:46:40.123Z");
    assert_eq!(rfc3339(0), "1970-01-01T00:00:00.000Z");
    // 2026-12-11T09:30:00.120Z
    assert_eq!(rfc3339(1_796_981_400_120), "2026-12-11T09:30:00.120Z");
    assert_eq!(rfc3339(951_782_400_000), "2000-02-29T00:00:00.000Z");
}

#[test]
fn run_sleeps_the_asked_seconds_then_succeeds() {
    let mut m = mock(2);
    let r = submit(&mut m, 0, run_args("a", "5"));
    assert_eq!(r["created"], true);
    assert_eq!(r["run"]["state"], "running");
    assert_eq!(r["run"]["started_at"], rfc3339(T0));
    assert_eq!(r["run"]["deadline_at"], rfc3339(T0 + 3_600_000));
    assert_eq!(get(&mut m, 4, "a")["state"], "running");
    let done = get(&mut m, 6, "a");
    assert_eq!(done["state"], "finished");
    assert_eq!(done["outcome"], json!({"kind": "succeeded"}));
    // Stamped with the moment it was due, not the moment somebody looked.
    assert_eq!(done["finished_at"], rfc3339(T0 + 5_000));
}

#[test]
fn sleep_past_the_timeout_is_timed_out_and_foreign_programs_fail_to_start() {
    let mut m = mock(2);
    let mut slow = run_args("slow", "100");
    slow["timeout_s"] = json!(10);
    submit(&mut m, 0, slow);
    let done = get(&mut m, 11, "slow");
    assert_eq!(
        done["outcome"],
        json!({"kind": "timed_out", "timeout_s": 10})
    );
    assert_eq!(done["finished_at"], rfc3339(T0 + 10_000));

    let mut other = run_args("other", "1");
    other["cmd"] = json!(["cargo", "test"]);
    let r = submit(&mut m, 12, other);
    assert_eq!(r["run"]["state"], "finished");
    assert_eq!(r["run"]["outcome"]["kind"], "start_failed");
    assert!(r["run"].get("started_at").is_none());
}

#[test]
fn same_key_same_request_is_the_same_record() {
    let mut m = mock(2);
    let first = submit(&mut m, 0, run_args("a", "30"));
    let again = submit(&mut m, 1, run_args("a", "30"));
    assert_eq!(again["created"], false);
    assert_eq!(again["run"], first["run"]);
    let list = call(&mut m, 2, "list", json!({}));
    assert_eq!(list["result"]["runs"].as_array().unwrap().len(), 1);
    // Starts once: one run_started event.
    let started = kinds(&mut m, 2)
        .iter()
        .filter(|k| k.1 == "run_started")
        .count();
    assert_eq!(started, 1);
}

#[test]
fn fingerprint_is_the_request_as_sent_without_defaults() {
    let mut m = mock(2);
    let plain = submit(&mut m, 0, run_args("a", "30"));
    // Another key order is the same canonical JSON.
    let raw = br#"{"proto":1,"id":"t-2","cmd":"submit","args":{"timeout_s":3600,"cwd":"C:/work","cmd":["mock:sleep","30"],"run_id":"a","project":"demo"}}"#;
    let r: Value = serde_json::from_slice(&m.handle(T0 + 1000, raw).unwrap()).unwrap();
    assert_eq!(r["result"]["created"], false, "{r}");
    // An explicit default is not filled in for the absent field: another request.
    let mut explicit = run_args("a", "30");
    explicit["priority"] = json!(0);
    assert_eq!(error_code(&call(&mut m, 1, "submit", explicit)), "conflict");

    let mut other = run_args("a", "30");
    other["timeout_s"] = json!(60);
    let r = call(&mut m, 2, "submit", other);
    assert_eq!(error_code(&r), "conflict");
    assert_eq!(r["error"]["retry"], "never");
    assert_eq!(
        r["error"]["details"],
        json!({"project": "demo", "run_id": "a", "fingerprint": plain["run"]["fingerprint"]})
    );
    // The stored record did not change.
    assert_eq!(get(&mut m, 3, "a")["timeout_s"], 3600);
    // cmd order matters.
    let mut swapped = run_args("a", "30");
    swapped["cmd"] = json!(["30", "mock:sleep"]);
    assert_eq!(error_code(&call(&mut m, 4, "submit", swapped)), "conflict");
}

#[test]
fn queue_waits_for_a_slot_then_starts_in_priority_order() {
    let mut m = mock(1);
    submit(&mut m, 0, run_args("a", "10"));
    let b = submit(&mut m, 1, run_args("b", "10"));
    assert_eq!(b["run"]["state"], "queued");
    assert_eq!(b["run"]["wait_reason"], "machine_slots");
    let mut urgent = run_args("c", "10");
    urgent["priority"] = json!(5);
    submit(&mut m, 2, urgent);
    // a ends at 10; c (priority) starts before b at that very moment.
    assert_eq!(get(&mut m, 11, "c")["started_at"], rfc3339(T0 + 10_000));
    assert_eq!(get(&mut m, 11, "b")["state"], "queued");
    assert_eq!(get(&mut m, 21, "b")["started_at"], rfc3339(T0 + 20_000));
    let status = call(&mut m, 21, "status", json!({}));
    assert_eq!(status["result"]["slots"]["total"], 1);
    assert_eq!(status["result"]["slots"]["used"], 1);
}

#[test]
fn heavy_run_waits_for_the_heavy_slot_while_normal_runs_pass() {
    let mut m = mock(3);
    let mut h1 = run_args("h1", "50");
    h1["slot"] = json!("heavy");
    let mut h2 = run_args("h2", "50");
    h2["slot"] = json!("heavy");
    submit(&mut m, 0, h1);
    let r = submit(&mut m, 1, h2);
    assert_eq!(r["run"]["wait_reason"], "heavy_slot");
    assert_eq!(
        submit(&mut m, 2, run_args("n", "50"))["run"]["state"],
        "running"
    );
    let status = call(&mut m, 3, "status", json!({}));
    assert_eq!(
        status["result"]["slots"]["heavy"]["holders"],
        json!([{"project": "demo", "run_id": "h1", "pid": 40001, "since": rfc3339(T0)}])
    );
}

#[test]
fn cancelling_a_queued_run_never_starts_it_and_the_neighbour_keeps_running() {
    let mut m = mock(1);
    submit(&mut m, 0, run_args("a", "60"));
    submit(&mut m, 1, run_args("b", "60"));
    submit(&mut m, 2, run_args("c", "60"));
    let r = call(
        &mut m,
        3,
        "cancel",
        json!({"project": "demo", "run_id": "b", "reason": "dup"}),
    );
    let b = &r["result"]["run"];
    assert_eq!(b["state"], "finished");
    assert_eq!(b["outcome"], json!({"kind": "cancelled", "reason": "dup"}));
    assert!(b.get("started_at").is_none());
    assert_eq!(get(&mut m, 4, "a")["state"], "running");
    assert_eq!(get(&mut m, 4, "c")["state"], "queued");
    // Idempotent: the second cancel returns the record as it is.
    let again = call(
        &mut m,
        5,
        "cancel",
        json!({"project": "demo", "run_id": "b"}),
    );
    assert_eq!(again["result"]["run"], *b);
    // b has no run_started event; cancelling the running a hands the slot to c.
    let r = call(
        &mut m,
        6,
        "cancel",
        json!({"project": "demo", "run_id": "a"}),
    );
    assert_eq!(r["result"]["run"]["state"], "finished");
    assert!(r["result"]["run"]["cancel_requested_at"].is_string());
    assert_eq!(get(&mut m, 6, "c")["state"], "running");
    let ev = kinds(&mut m, 6);
    assert!(!ev.iter().any(|(_, k, id)| k == "run_started" && id == "b"));
    assert!(
        ev.iter()
            .any(|(_, k, id)| k == "run_cancel_requested" && id == "a")
    );
    // Unknown key.
    let r = call(
        &mut m,
        7,
        "cancel",
        json!({"project": "demo", "run_id": "zz"}),
    );
    assert_eq!(error_code(&r), "not_found");
}

#[test]
fn other_protocol_version_is_refused_without_effect_except_hello() {
    let mut m = new_mock(
        MockOptions {
            proto: 2,
            ..MockOptions::default()
        },
        T0,
    );
    let out = m
        .handle(T0, &frame(1, "submit", run_args("a", "5")))
        .unwrap();
    let r: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(error_code(&r), "version_mismatch");
    assert_eq!(r["error"]["retry"], "later");
    assert_eq!(
        r["error"]["details"],
        json!({"client_proto": 1, "daemon_proto": 2})
    );
    assert_eq!(r["proto"], 2);
    // Hello answers any version and tells the daemon's.
    let out = m.handle(T0, &frame(1, "hello", json!({}))).unwrap();
    let r: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(r["ok"], true);
    assert_eq!(r["result"]["proto"], 2);
    // A client of the daemon's own version gets through, and sees nothing was created.
    let out = m.handle(T0, &frame(2, "list", json!({}))).unwrap();
    let r: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(r["result"]["runs"], json!([]));
    assert_eq!(r["result"]["as_of_seq"], 0);
}

#[test]
fn events_window_cursor_and_expiry() {
    let mut m = new_mock(
        MockOptions {
            slots: 4,
            event_window: 3,
            ..MockOptions::default()
        },
        T0,
    );
    // Each instant run makes two events (run_started, run_finished).
    for i in 0..4 {
        submit(&mut m, 0, run_args(&format!("r{i}"), "0"));
    }
    let r = call(&mut m, 1, "events", json!({"after": 7}));
    assert_eq!(r["result"]["events"].as_array().unwrap().len(), 1);
    assert_eq!(r["result"]["latest_seq"], 8);
    assert_eq!(r["result"]["oldest_seq"], 6);
    // after = oldest - 1 is the first cursor still valid; below it events were lost.
    assert_eq!(call(&mut m, 1, "events", json!({"after": 5}))["ok"], true);
    let r = call(&mut m, 1, "events", json!({"after": 2}));
    assert_eq!(error_code(&r), "cursor_expired");
    assert_eq!(r["error"]["retry"], "never");
    assert_eq!(
        r["error"]["details"],
        json!({"oldest_seq": 6, "latest_seq": 8, "epoch": m.store.epoch()})
    );
    // A cursor ahead of the daemon means its database was recreated.
    assert_eq!(
        error_code(&call(&mut m, 1, "events", json!({"after": 99}))),
        "cursor_expired"
    );
    // after = 0 reads from the oldest stored event and never expires.
    let r = call(&mut m, 1, "events", json!({"after": 0}));
    assert_eq!(r["result"]["events"][0]["seq"], 6);
    assert_eq!(r["result"]["epoch"], m.store.epoch());
    // A cursor of another epoch (another database) is expired even inside the window.
    let r = call(&mut m, 1, "events", json!({"after": 7, "epoch": "other"}));
    assert_eq!(error_code(&r), "cursor_expired");
    let same = json!({"after": 7, "epoch": m.store.epoch()});
    assert_eq!(call(&mut m, 1, "events", same)["ok"], true);
    // list tells where to continue.
    let list = call(&mut m, 1, "list", json!({}));
    assert_eq!(list["result"]["as_of_seq"], 8);
    assert_eq!(list["result"]["epoch"], m.store.epoch());
    assert_eq!(list["result"]["runs"][0]["run_id"], "r3");
    // limit
    let r = call(&mut m, 1, "events", json!({"after": 5, "limit": 2}));
    assert_eq!(r["result"]["events"].as_array().unwrap().len(), 2);
}

#[test]
fn dropped_reply_still_executes_and_counts_down() {
    let mut m = new_mock(
        MockOptions {
            drop_reply: BTreeMap::from([("submit".to_string(), 1)]),
            ..MockOptions::default()
        },
        T0,
    );
    let first = m.handle(T0, &frame(PROTO, "submit", run_args("a", "30")));
    assert!(first.is_none(), "reply must be swallowed");
    // The run exists nevertheless.
    assert_eq!(get(&mut m, 1, "a")["state"], "running");
    // The repeat is answered and is the same record.
    let again = submit(&mut m, 2, run_args("a", "30"));
    assert_eq!(again["created"], false);
    let list = call(&mut m, 3, "list", json!({}));
    assert_eq!(list["result"]["runs"].as_array().unwrap().len(), 1);
}

#[test]
fn drain_refuses_new_runs_and_keeps_the_queue() {
    let mut m = mock(1);
    submit(&mut m, 0, run_args("a", "5"));
    submit(&mut m, 0, run_args("b", "5"));
    let r = call(&mut m, 1, "drain", json!({}));
    assert_eq!(
        r["result"],
        json!({"state": "draining", "running": 1, "queued": 1})
    );
    assert_eq!(
        call(&mut m, 1, "drain", json!({}))["result"]["state"],
        "draining"
    );
    let r = call(&mut m, 1, "submit", run_args("c", "5"));
    assert_eq!(error_code(&r), "draining");
    assert_eq!(r["error"]["details"], json!({"running": 1, "queued": 1}));
    // A repeat of an existing key is still answered.
    assert_eq!(submit(&mut m, 1, run_args("a", "5"))["created"], false);
    // a finishes; b does not start.
    let b = get(&mut m, 10, "b");
    assert_eq!(b["state"], "queued");
    assert_eq!(b["wait_reason"], "draining");
    assert_eq!(get(&mut m, 10, "a")["state"], "finished");
    // One daemon_state event even after two drains.
    let n = kinds(&mut m, 10)
        .iter()
        .filter(|k| k.1 == "daemon_state")
        .count();
    assert_eq!(n, 1);
}

#[test]
fn bad_frames_are_invalid_request_with_the_id_when_there_is_one() {
    let mut m = mock(1);
    let bad = |m: &mut M, raw: &str| -> Value {
        serde_json::from_slice(&m.handle(T0, raw.as_bytes()).unwrap()).unwrap()
    };
    let r = bad(&mut m, "not json");
    assert_eq!(error_code(&r), "invalid_request");
    assert!(r["id"].is_null());
    let r = bad(
        &mut m,
        r#"{"proto":1,"id":"x","cmd":"frobnicate","args":{}}"#,
    );
    assert_eq!(error_code(&r), "invalid_request");
    assert_eq!(r["id"], "x");
    let r = bad(&mut m, r#"{"proto":1,"id":"x","cmd":"get","args":[]}"#);
    assert_eq!(r["error"]["details"], json!({"field": "args"}));
    let r = bad(
        &mut m,
        r#"{"proto":1,"id":"x","cmd":"get","args":{"project":"p"}}"#,
    );
    assert_eq!(error_code(&r), "invalid_request");
    let r = bad(
        &mut m,
        &format!(
            r#"{{"proto":1,"id":"{}","cmd":"status","args":{{}}}}"#,
            "i".repeat(65)
        ),
    );
    assert_eq!(error_code(&r), "invalid_request");
    let mut args = run_args("a", "1");
    args["cwd"] = json!("relative/dir");
    assert_eq!(
        error_code(&call(&mut m, 0, "submit", args)),
        "invalid_request"
    );
    let r: Value = serde_json::from_slice(&m.too_large()).unwrap();
    assert_eq!(error_code(&r), "invalid_request");
    assert!(r["id"].is_null());
    assert_eq!(
        error_code(&call(
            &mut m,
            0,
            "get",
            json!({"project": "demo", "run_id": "no"})
        )),
        "not_found"
    );
    let r = call(
        &mut m,
        0,
        "logs",
        json!({"project": "d", "run_id": "r", "offset": 1, "tail_bytes": 1}),
    );
    assert_eq!(error_code(&r), "invalid_request");
}

#[test]
fn heartbeat_session_status_and_logs() {
    let mut m = mock(2);
    let r = call(
        &mut m,
        5,
        "heartbeat",
        json!({"project": "demo", "interval_s": 10, "ready": 2, "running": 1}),
    );
    assert_eq!(r["result"]["received_at"], rfc3339(T0 + 5000));
    let st = call(&mut m, 20, "status", json!({}));
    assert_eq!(st["result"]["engines"][0]["state"], "alive");
    let st = call(&mut m, 40, "status", json!({}));
    assert_eq!(st["result"]["engines"][0]["state"], "missed");
    let s = json!({"session_id": "s1", "cwd": "C:/w", "status": "working"});
    assert_eq!(call(&mut m, 6, "session", s)["ok"], true);
    assert_eq!(
        call(&mut m, 6, "status", json!({}))["result"]["sessions"][0]["session_id"],
        "s1"
    );
    let ended = json!({"session_id": "s1", "cwd": "C:/w", "status": "ended"});
    call(&mut m, 7, "session", ended);
    assert_eq!(
        call(&mut m, 7, "status", json!({}))["result"]["sessions"],
        json!([])
    );
    submit(&mut m, 8, run_args("a", "1"));
    let l = call(&mut m, 8, "logs", json!({"project": "demo", "run_id": "a"}));
    assert_eq!(l["result"]["complete"], false);
    assert_eq!(l["result"]["stream"], "stdout");
}

#[test]
fn options_parse() {
    let args: Vec<String> = "--pipe X --slots 3 --event-window 7 --proto 2 --drop-reply submit:2 --drop-reply get --lifetime-s 9"
        .split(' ')
        .map(String::from)
        .collect();
    let (o, life) = parse_options(&args).unwrap();
    assert_eq!(
        (o.pipe.as_str(), o.slots, o.event_window, o.proto, life),
        ("X", 3, 7, 2, 9)
    );
    assert_eq!(o.drop_reply["submit"], 2);
    assert_eq!(o.drop_reply["get"], 1);
    assert!(parse_options(&["--nope".to_string()]).is_err());
    assert!(parse_options(&["--slots".to_string()]).is_err());
}

#[test]
fn empty_window_and_after_zero() {
    let mut m = mock(1);
    let r = call(&mut m, 0, "events", json!({"after": 0}));
    assert_eq!(r["result"]["events"], json!([]));
    assert_eq!(
        (
            r["result"]["oldest_seq"].clone(),
            r["result"]["latest_seq"].clone()
        ),
        (json!(1), json!(0))
    );
}

#[test]
fn other_version_is_refused_before_its_args_are_read() {
    // Finding 3: unknown command and args of version 2 -> version_mismatch, not invalid_request.
    let mut m = mock(1);
    let out = m
        .handle(T0, br#"{"proto":2,"id":"x","cmd":"hold","args":{}}"#)
        .unwrap();
    let r: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(error_code(&r), "version_mismatch");
    assert_eq!(r["id"], "x");
    assert_eq!(r["error"]["retry"], "later");
    assert_eq!(Retry::Later.exit_code(), 75);
    let out = m
        .handle(T0, br#"{"proto":2,"id":"y","cmd":"frobnicate","args":[1]}"#)
        .unwrap();
    let r: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(error_code(&r), "version_mismatch");
    // hello answers any version, also with args it does not know.
    let out = m
        .handle(
            T0,
            br#"{"proto":7,"id":"h","cmd":"hello","args":{"new":1}}"#,
        )
        .unwrap();
    let r: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(r["ok"], true);
    // Same version, bad args: invalid_request that still echoes the id.
    let out = m
        .handle(T0, br#"{"proto":1,"id":"z","cmd":"hold","args":{}}"#)
        .unwrap();
    let r: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(error_code(&r), "invalid_request");
    assert_eq!(r["id"], "z");
    // Nothing was executed.
    assert_eq!(kinds(&mut m, 0), vec![]);
}

#[test]
fn a_run_that_cannot_start_in_time_expires_and_never_starts() {
    let mut m = mock(1);
    submit(&mut m, 0, run_args("a", "100"));
    let mut late = run_args("b", "5");
    late["start_within_s"] = json!(30);
    let b = submit(&mut m, 1, late);
    assert_eq!(b["run"]["state"], "queued");
    assert_eq!(b["run"]["start_within_s"], 30);
    let b = get(&mut m, 40, "b");
    assert_eq!(b["state"], "finished");
    assert_eq!(
        b["outcome"],
        json!({"kind": "expired", "start_within_s": 30})
    );
    assert_eq!(b["finished_at"], rfc3339(T0 + 31_000));
    assert!(b.get("started_at").is_none());
    assert!(
        !kinds(&mut m, 40)
            .iter()
            .any(|(_, k, id)| k == "run_started" && id == "b")
    );
    // In time: it starts when the slot frees.
    let mut ok = run_args("c", "5");
    ok["start_within_s"] = json!(120);
    submit(&mut m, 41, ok);
    assert_eq!(get(&mut m, 101, "c")["started_at"], rfc3339(T0 + 100_000));
    let mut zero = run_args("d", "5");
    zero["start_within_s"] = json!(0);
    assert_eq!(
        error_code(&call(&mut m, 102, "submit", zero)),
        "invalid_request"
    );
}

#[test]
fn cancel_of_an_unknown_key_closes_it_for_a_late_submit() {
    let mut m = mock(1);
    let r = call(
        &mut m,
        0,
        "cancel",
        json!({"project": "demo", "run_id": "lost"}),
    );
    assert_eq!(error_code(&r), "not_found");
    let r = call(&mut m, 1, "submit", run_args("lost", "5"));
    assert_eq!(error_code(&r), "conflict");
    assert_eq!(r["error"]["details"]["closed"], true);
    assert_eq!(kinds(&mut m, 1), vec![]);
    let long = "x".repeat(201);
    let r = call(
        &mut m,
        2,
        "cancel",
        json!({"project": "demo", "run_id": "a", "reason": long}),
    );
    assert_eq!(error_code(&r), "invalid_request");
}

#[test]
fn env_names_ignore_case_and_anthropic_needs_consent() {
    let mut m = mock(1);
    let bad = [
        json!({"inherit": ["*"]}),
        json!({"inherit": ["anthropic_api_key"]}),
        json!({"set": {"Anthropic_Api_Key": "x"}}),
        json!({"set": {"ghorc_run_id": "x"}}),
        json!({"set": {"Path": "a", "PATH": "b"}}),
        // Not ASCII: Windows would fold the dotless i (U+0131) into I and let the key through.
        json!({"set": {"ANTHROP\u{131}C_API_KEY": "x"}}),
        json!({"inherit": ["ANTHROP\u{131}C_API_KEY"]}),
        json!({"set": {"A=B": "x"}}),
        json!({"set": {"NAME\n": "x"}}),
        json!({"set": {"BIG": "v".repeat(32 * 1024)}}),
    ];
    for (n, env) in bad.into_iter().enumerate() {
        let mut args = run_args(&format!("e{n}"), "1");
        args["env"] = env.clone();
        assert_eq!(
            error_code(&call(&mut m, 0, "submit", args)),
            "invalid_request",
            "{env}"
        );
    }
    let mut args = run_args("ok", "1");
    args["env"] = json!({"inherit": ["DEMO_*", "anthropic*"], "set": {"Anthropic_X": "1"}, "allow_anthropic": true});
    submit(&mut m, 0, args);
}

#[test]
fn hold_shares_the_heavy_slot_with_runs_in_one_order() {
    let mut m = mock(3);
    let hold = |key: &str, pid: u32| {
        json!({"class": "heavy", "label": "cargo test", "pid": pid,
               "pid_created_at": 1_796_981_499_850_u64, "key": key})
    };
    let mut h1 = run_args("h1", "50");
    h1["slot"] = json!("heavy");
    submit(&mut m, 0, h1);
    // The heavy run holds the slot: the lease waits.
    let r = call(&mut m, 1, "hold", hold("k1", 100));
    assert_eq!(r["result"]["lease"]["state"], "waiting", "{r}");
    assert_eq!(r["result"]["lease"]["wait_reason"], "heavy_slot");
    // A heavy run submitted later queues behind the lease.
    let mut h2 = run_args("h2", "50");
    h2["slot"] = json!("heavy");
    submit(&mut m, 2, h2);
    // Repeating with the same key is a poll; another holder under it is a conflict.
    assert_eq!(
        call(&mut m, 3, "hold", hold("k1", 100))["result"]["lease"]["state"],
        "waiting"
    );
    assert_eq!(
        error_code(&call(&mut m, 3, "hold", hold("k1", 101))),
        "conflict"
    );
    // h1 ends at 50: the lease gets the slot, h2 keeps waiting.
    let r = call(&mut m, 51, "hold", hold("k1", 100));
    assert_eq!(r["result"]["lease"]["state"], "held");
    assert_eq!(r["result"]["lease"]["granted_at"], rfc3339(T0 + 50_000));
    assert_eq!(get(&mut m, 51, "h2")["wait_reason"], "heavy_slot");
    let st = call(&mut m, 51, "status", json!({}));
    assert_eq!(st["result"]["slots"]["heavy"]["holders"][0]["key"], "k1");
    assert_eq!(st["result"]["slots"]["used"], 1);
    // Unhold hands the slot to h2; a second unhold finds nothing.
    assert_eq!(
        call(&mut m, 60, "unhold", json!({"key": "k1"}))["result"]["unheld"],
        true
    );
    assert_eq!(get(&mut m, 60, "h2")["started_at"], rfc3339(T0 + 60_000));
    assert_eq!(
        call(&mut m, 61, "unhold", json!({"key": "k1"}))["result"]["unheld"],
        false
    );
    // Drain: a new lease is refused, the queue stays.
    call(&mut m, 62, "drain", json!({}));
    assert_eq!(
        error_code(&call(&mut m, 62, "hold", hold("k2", 100))),
        "draining"
    );
}

/// The largest request `submit` takes: every capped field at its cap, filled with control
/// characters, which JSON escapes to six bytes each.
fn largest_run_args(n: usize) -> Value {
    let ctl = |units: usize| "\u{1}".repeat(units);
    let id = format!("{n:0>128}");
    // One argument without spaces: the command line is the argument itself.
    let line = defaults::CMD_LINE_MAX_UNITS - 1 - "mock:sleep 9".len() - 1;
    json!({
        "project": "p".repeat(defaults::PROJECT_MAX_BYTES), "run_id": id,
        "task": ctl(defaults::TASK_MAX_BYTES),
        "cmd": ["mock:sleep", "9", ctl(line)],
        "cwd": format!("C:/{}", ctl(defaults::CWD_MAX_UNITS - 3)),
        "timeout_s": 3600, "start_within_s": 604_800_u64, "silence_s": u64::MAX / 2,
        "priority": i32::MIN,
        "limits": {"memory_mib": u64::MAX, "cpu_max_percent": u32::MAX,
                   "processes_warn": u32::MAX, "processes_max": u32::MAX,
                   "log_max_bytes": u64::MAX},
    })
}

#[test]
fn records_at_the_caps_fit_and_a_big_list_is_cut_to_the_frame() {
    let mut m = mock(1);
    for n in 0..12 {
        let r = submit(&mut m, 0, largest_run_args(n));
        assert_eq!(r["created"], true);
    }
    // Cancel with the longest reason: the largest outcome a record can carry.
    let reason = "\u{1}".repeat(defaults::CANCEL_REASON_MAX_CHARS);
    let first = largest_run_args(0);
    let r = call(
        &mut m,
        1,
        "cancel",
        json!({"project": first["project"], "run_id": first["run_id"], "reason": reason}),
    );
    assert_eq!(r["ok"], true);
    let one = m
        .handle(
            T0 + 1000,
            &frame(
                PROTO,
                "get",
                json!({"project": first["project"], "run_id": first["run_id"]}),
            ),
        )
        .unwrap();
    // The bound of protocol.md section 5.1: a record at the caps stays far below the frame.
    assert!(
        one.len() < MAX_FRAME_BYTES / 2,
        "record of {} bytes",
        one.len()
    );
    let frame = m
        .handle(T0 + 1000, &frame(PROTO, "list", json!({"limit": 1000})))
        .unwrap();
    assert!(
        frame.len() < MAX_FRAME_BYTES,
        "list of {} bytes",
        frame.len()
    );
    let r: Value = serde_json::from_slice(&frame).unwrap();
    let runs = r["result"]["runs"].as_array().unwrap().len();
    assert!((1..12).contains(&runs), "{runs} runs");
    assert_eq!(r["result"]["truncated"], true);
    // Events always move on: at least one per call.
    let r = call(&mut m, 1, "events", json!({"after": 0, "limit": 5000}));
    assert!(!r["result"]["events"].as_array().unwrap().is_empty());
}

#[test]
fn submit_over_a_cap_is_invalid_request_naming_the_field() {
    let mut m = mock(1);
    let cases = [
        ("task", json!("t".repeat(defaults::TASK_MAX_BYTES + 1))),
        // 129 bytes of UTF-8 in 65 characters
        ("project", json!("\u{e9}".repeat(64) + "x")),
        ("run_id", json!("r".repeat(defaults::RUN_ID_MAX_BYTES + 1))),
        (
            "cwd",
            json!(format!("C:/{}", "d".repeat(defaults::CWD_MAX_UNITS))),
        ),
        // Quotes double in the command line: 16 384 quotes are 32 768 units with escapes.
        ("cmd", json!(["mock:sleep", "\"".repeat(16_384)])),
    ];
    for (field, value) in cases {
        let mut args = run_args("cap", "1");
        args[field] = value;
        let r = call(&mut m, 0, "submit", args);
        assert_eq!(error_code(&r), "invalid_request", "{field}");
        assert_eq!(r["error"]["details"]["field"], field);
    }
    // At the cap passes.
    let mut args = run_args("cap", "1");
    args["task"] = json!("\u{e9}".repeat(defaults::TASK_MAX_BYTES / 2));
    submit(&mut m, 0, args);
    assert_eq!(
        command_line(&[
            "a b".into(),
            String::new(),
            r#"c\"d"#.into(),
            r"e\".into(),
            r"f g\".into()
        ]),
        r#""a b" "" c\\\"d e\ "f g\\""#
    );
}

#[test]
fn a_stored_key_answers_before_the_machine_ceilings() {
    let mut m = mock(1);
    let mut args = run_args("c1", "100");
    args["limits"] = json!({"memory_mib": 4096});
    m.opts.memory_ceiling_mib = 8192;
    let first = submit(&mut m, 0, args.clone());
    // The ceiling is lowered between a lost answer and its repeat: the repeat finds its key.
    m.opts.memory_ceiling_mib = 2048;
    let again = submit(&mut m, 1, args.clone());
    assert_eq!(again["created"], false);
    assert_eq!(again["run"], get(&mut m, 1, "c1"));
    assert_eq!(first["run"]["fingerprint"], again["run"]["fingerprint"]);
    // A new key above the ceiling is refused.
    args["run_id"] = json!("c2");
    let r = call(&mut m, 2, "submit", args);
    assert_eq!(error_code(&r), "invalid_request");
    assert_eq!(r["error"]["details"]["field"], "limits.memory_mib");
}

#[test]
fn hold_without_pid_created_at_takes_the_daemon_time_and_compares_exactly() {
    let mut m = mock(2);
    let hold = json!({"class": "normal", "label": "build", "pid": 7, "key": "k"});
    let r = call(&mut m, 5, "hold", hold.clone());
    assert_eq!(r["result"]["lease"]["pid_created_at"], T0 + 5000);
    // A poll without the field, or with the same value, is the same lease.
    assert_eq!(call(&mut m, 6, "hold", hold.clone())["ok"], true);
    let mut same = hold.clone();
    same["pid_created_at"] = json!(T0 + 5000);
    assert_eq!(call(&mut m, 6, "hold", same)["ok"], true);
    // One millisecond off is another process.
    let mut other = hold;
    other["pid_created_at"] = json!(T0 + 5001);
    assert_eq!(error_code(&call(&mut m, 6, "hold", other)), "conflict");
}

#[test]
fn sessions_keep_message_and_last_seen_and_get_lost() {
    let mut m = mock(1);
    let s = json!({"session_id": "s1", "cwd": "C:/w", "status": "waiting_permission",
                   "hook_event": "PermissionRequest", "message": "needs Bash"});
    call(&mut m, 0, "session", s.clone());
    call(&mut m, 5, "session", s);
    let st = call(&mut m, 6, "status", json!({}));
    let info = &st["result"]["sessions"][0];
    assert_eq!(info["message"], "needs Bash");
    assert_eq!(info["updated_at"], rfc3339(T0));
    assert_eq!(info["last_seen"], rfc3339(T0 + 5_000));
    // One status change, one event.
    assert_eq!(kinds(&mut m, 6).len(), 1);
    let st = call(&mut m, 5 + 12 * 3600 + 1, "status", json!({}));
    assert_eq!(st["result"]["sessions"][0]["status"], "lost");
    let bad = json!({"session_id": "s2", "cwd": "C:/w", "status": "lost"});
    assert_eq!(
        error_code(&call(&mut m, 7, "session", bad)),
        "invalid_request"
    );
}

#[test]
fn a_report_without_a_title_keeps_the_known_one() {
    let mut m = mock(1);
    let mut s = json!({"session_id": "s1", "cwd": "C:/w", "status": "idle"});
    let mut report = |m: &mut _, at, title: Option<&str>| {
        s["title"] = json!(title);
        call(m, at, "session", s.clone());
        call(m, at, "status", json!({}))["result"]["sessions"][0]["title"].clone()
    };
    assert_eq!(report(&mut m, 0, Some("lead-n28")), "lead-n28");
    assert_eq!(report(&mut m, 1, None), "lead-n28");
    assert_eq!(report(&mut m, 2, Some("e984")), "e984");
    // A new title alone is no status change.
    assert_eq!(kinds(&mut m, 3).len(), 1);
    let long = "t".repeat(defaults::PROJECT_MAX_BYTES + 1);
    let bad = json!({"session_id": "s1", "cwd": "C:/w", "status": "idle", "title": long});
    let r = call(&mut m, 4, "session", bad);
    assert_eq!(r["error"]["details"]["field"], "title");
}

#[test]
fn stopping_engine_is_not_missed() {
    let mut m = mock(1);
    let hb =
        json!({"project": "demo", "interval_s": 10, "ready": 0, "running": 0, "state": "stopping"});
    call(&mut m, 0, "heartbeat", hb);
    let st = call(&mut m, 100, "status", json!({}));
    assert_eq!(st["result"]["engines"][0]["state"], "stopping");
    assert_eq!(st["result"]["runs"]["starting"], 0);
    assert_eq!(st["result"]["daemon"]["restarts_24h"], 0);
}

#[test]
fn batch_files_and_unknown_programs_fail_to_start_without_paths() {
    let mut m = mock(1);
    let mut args = run_args("b", "1");
    args["cmd"] = json!(["C:/tools/build.CMD"]);
    let r = submit(&mut m, 0, args);
    assert_eq!(r["run"]["outcome"]["code"], "batch_file");
    let mut args = run_args("p", "1");
    args["cmd"] = json!(["C:/tools/nope.exe"]);
    let r = submit(&mut m, 0, args);
    assert_eq!(r["run"]["outcome"]["code"], "program_not_found");
    assert!(
        !r["run"]["outcome"]["message"]
            .as_str()
            .unwrap()
            .contains("C:/")
    );
}

/// `n` control characters (6 bytes each in JSON) and the rest `x`, `bytes` UTF-8 bytes in all:
/// the most expensive text a cap of `bytes` lets through.
fn worst(bytes: usize, tag: usize) -> String {
    let head = format!("{tag:08}");
    head.clone() + &"\u{1}".repeat(bytes - head.len())
}

#[test]
fn keys_over_the_caps_are_invalid_request_and_cancel_closes_nothing() {
    let mut m = mock(1);
    let long_project =
        json!({"project": "p".repeat(defaults::PROJECT_MAX_BYTES + 1), "run_id": "r"});
    let long_run_id = json!({"project": "p", "run_id": "r".repeat(defaults::RUN_ID_MAX_BYTES + 1)});
    for cmd in ["get", "cancel", "logs"] {
        for (args, field) in [(&long_project, "project"), (&long_run_id, "run_id")] {
            let r = call(&mut m, 0, cmd, args.clone());
            assert_eq!(error_code(&r), "invalid_request", "{cmd} {field}");
            assert_eq!(r["error"]["details"]["field"], field, "{cmd}");
        }
    }
    assert!(m.store.keys_closed_before(u64::MAX).unwrap().is_empty(), "a key that cannot exist is not closed");
    // At the cap: an ordinary not_found, and cancel closes the key.
    let at_cap = json!({"project": "p".repeat(defaults::PROJECT_MAX_BYTES),
                        "run_id": "r".repeat(defaults::RUN_ID_MAX_BYTES)});
    assert_eq!(
        error_code(&call(&mut m, 0, "get", at_cap.clone())),
        "not_found"
    );
    assert_eq!(error_code(&call(&mut m, 0, "cancel", at_cap)), "not_found");
    assert_eq!(m.store.keys_closed_before(u64::MAX).unwrap().len(), 1);
}

#[test]
fn session_heartbeat_and_hold_over_a_cap_are_invalid_request_naming_the_field() {
    let mut m = mock(1);
    let session = json!({"session_id": "s1", "cwd": "C:/w", "project": "demo",
                         "status": "working", "hook_event": "Stop", "message": "m"});
    let cases = [
        ("session_id", defaults::SESSION_ID_MAX_BYTES),
        ("cwd", defaults::SESSION_CWD_MAX_BYTES),
        ("project", defaults::PROJECT_MAX_BYTES),
        ("hook_event", defaults::HOOK_EVENT_MAX_BYTES),
        ("message", defaults::SESSION_MESSAGE_MAX_BYTES),
    ];
    for (field, max) in cases {
        let mut args = session.clone();
        args[field] = json!("\u{e9}".repeat(max / 2) + "x");
        let r = call(&mut m, 0, "session", args);
        assert_eq!(error_code(&r), "invalid_request", "{field}");
        assert_eq!(r["error"]["details"]["field"], field);
        let mut args = session.clone();
        args[field] = json!("\u{e9}".repeat(max / 2));
        assert_eq!(
            call(&mut m, 0, "session", args)["ok"],
            true,
            "{field} at the cap"
        );
    }
    assert!(
        (m.store.sessions().unwrap().iter())
            .all(|s| s.info.session_id.len() <= defaults::SESSION_ID_MAX_BYTES)
    );

    let hb = json!({"project": "demo", "engine": "e", "interval_s": 10, "ready": 0, "running": 0});
    for (field, max) in [
        ("project", defaults::PROJECT_MAX_BYTES),
        ("engine", defaults::ENGINE_MAX_BYTES),
    ] {
        let mut args = hb.clone();
        args[field] = json!("e".repeat(max + 1));
        let r = call(&mut m, 0, "heartbeat", args);
        assert_eq!(error_code(&r), "invalid_request", "{field}");
        assert_eq!(r["error"]["details"]["field"], field);
        let mut args = hb.clone();
        args[field] = json!("e".repeat(max));
        assert_eq!(
            call(&mut m, 0, "heartbeat", args)["ok"],
            true,
            "{field} at the cap"
        );
    }

    let hold = |label: String| json!({"class": "heavy", "label": label, "pid": 1, "key": "k"});
    let r = call(
        &mut m,
        0,
        "hold",
        hold("L".repeat(defaults::HOLD_LABEL_MAX_BYTES + 1)),
    );
    assert_eq!(error_code(&r), "invalid_request");
    assert_eq!(r["error"]["details"]["field"], "label");
    assert!(m.store.leases().unwrap().is_empty());
    let r = call(
        &mut m,
        0,
        "hold",
        hold("L".repeat(defaults::HOLD_LABEL_MAX_BYTES)),
    );
    assert_eq!(r["ok"], true);
}

#[test]
fn status_at_the_caps_fits_the_frame_and_says_truncated() {
    let mut m = mock(1);
    let sessions = defaults::STATUS_SESSIONS_MAX + 8;
    for n in 0..sessions {
        let args = json!({
            "session_id": worst(defaults::SESSION_ID_MAX_BYTES, n),
            "cwd": worst(defaults::SESSION_CWD_MAX_BYTES, n),
            "project": worst(defaults::PROJECT_MAX_BYTES, n),
            "title": worst(defaults::PROJECT_MAX_BYTES, n),
            "status": "waiting_permission",
            "hook_event": worst(defaults::HOOK_EVENT_MAX_BYTES, n),
            "message": worst(defaults::SESSION_MESSAGE_MAX_BYTES, n),
        });
        assert_eq!(call(&mut m, n as u64, "session", args)["ok"], true);
    }
    let engines = defaults::ENGINES_MAX;
    for n in 0..engines {
        let args = json!({"project": worst(defaults::PROJECT_MAX_BYTES, n),
                          "engine": worst(defaults::ENGINE_MAX_BYTES, n),
                          "interval_s": defaults::HEARTBEAT_INTERVAL_MAX_S, "ready": u32::MAX, "running": u32::MAX,
                          "state": "stopping"});
        assert_eq!(call(&mut m, n as u64, "heartbeat", args)["ok"], true);
    }
    let hold = json!({"class": "heavy", "label": worst(defaults::HOLD_LABEL_MAX_BYTES, 0),
                      "pid": u32::MAX, "pid_created_at": u64::MAX,
                      "key": "\u{1}".repeat(128)});
    assert_eq!(call(&mut m, 0, "hold", hold)["ok"], true);

    let at = sessions.max(engines) as u64;
    let out = m
        .handle(T0 + at * 1000, &frame(PROTO, "status", json!({})))
        .unwrap();
    // The bound of protocol.md section 4.4 (no alerts in the mock).
    assert!(out.len() < 1_000_000, "status of {} bytes", out.len());
    let r: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(r["ok"], true);
    let res = &r["result"];
    assert_eq!(res["truncated"], true);
    let shown = res["sessions"].as_array().unwrap();
    assert_eq!(shown.len(), defaults::STATUS_SESSIONS_MAX);
    // The most recent first.
    assert_eq!(
        shown[0]["session_id"],
        worst(defaults::SESSION_ID_MAX_BYTES, sessions - 1)
    );
    assert_eq!(
        res["engines"].as_array().unwrap().len(),
        defaults::ENGINES_MAX
    );
    assert_eq!(
        res["slots"]["heavy"]["holders"].as_array().unwrap().len(),
        1
    );
    // Item bounds of protocol.md section 4.7 (without the array comma).
    let size = |v: &Value| serde_json::to_vec(v).unwrap().len();
    assert!(shown.iter().all(|s| size(s) <= 21_692), "session");
    let engines_shown = res["engines"].as_array().unwrap();
    assert!(engines_shown.iter().all(|e| size(e) <= 1_686), "engine");
    assert!(
        size(&res["slots"]["heavy"]["holders"][0]) <= 2_377,
        "holder"
    );

    // Every event fits and the reader moves on: session_status with the longest session_id.
    let r = call(&mut m, at, "events", json!({"after": 0, "limit": 5000}));
    assert_eq!(r["result"]["events"].as_array().unwrap().len(), sessions);

    // Under the caps nothing says truncated.
    let mut small = mock(1);
    call(
        &mut small,
        0,
        "session",
        json!({"session_id": "s", "cwd": "C:/w", "status": "idle"}),
    );
    assert!(
        call(&mut small, 0, "status", json!({}))["result"]
            .get("truncated")
            .is_none()
    );
}

#[test]
fn a_lost_session_is_removed_after_a_day_in_lost() {
    let mut m = mock(1);
    call(
        &mut m,
        0,
        "session",
        json!({"session_id": "s1", "cwd": "C:/w", "status": "idle"}),
    );
    let ttl = defaults::SESSION_TTL_S;
    let keep = defaults::SESSION_LOST_KEEP_S;
    let st = call(&mut m, ttl + keep, "status", json!({}));
    assert_eq!(st["result"]["sessions"][0]["status"], "lost");
    let st = call(&mut m, ttl + keep + 1, "status", json!({}));
    assert_eq!(st["result"]["sessions"], json!([]));
    assert!(m.store.sessions().unwrap().is_empty());
    // A later report brings it back as a new session.
    call(
        &mut m,
        ttl + keep + 2,
        "session",
        json!({"session_id": "s1", "cwd": "C:/w", "status": "idle"}),
    );
    assert_eq!(
        call(&mut m, ttl + keep + 2, "status", json!({}))["result"]["sessions"][0]["status"],
        "idle"
    );
}

/// `s0-closure2-scratch/status-repro.sh` at the level of the mock: the oversize fields are
/// refused, so `status`, `events` and `get` answer instead of `internal`.
#[test]
fn closure2_repro_status_events_and_get_answer() {
    let mut m = mock(1);
    let message = "m".repeat(600_000);
    for id in ["s1", "s2"] {
        let args =
            json!({"session_id": id, "cwd": "C:/x", "status": "working", "message": message});
        let r = call(&mut m, 0, "session", args);
        assert_eq!(r["error"]["details"]["field"], "message");
    }
    let out = m.handle(T0, &frame(PROTO, "status", json!({}))).unwrap();
    assert!(out.len() < MAX_FRAME_BYTES);
    assert_eq!(serde_json::from_slice::<Value>(&out).unwrap()["ok"], true);
    let r = call(
        &mut m,
        0,
        "get",
        json!({"project": "p".repeat(400_000), "run_id": "r".repeat(400_000)}),
    );
    assert_eq!(error_code(&r), "invalid_request");
    let r = call(
        &mut m,
        0,
        "hold",
        json!({"class": "heavy", "label": "L".repeat(1_048_300), "pid": 1, "key": "k"}),
    );
    assert_eq!(r["error"]["details"]["field"], "label");
    let r = call(
        &mut m,
        0,
        "session",
        json!({"session_id": "i".repeat(1_048_400), "cwd": "C:/x", "status": "working"}),
    );
    assert_eq!(r["error"]["details"]["field"], "session_id");
    for _ in 0..2 {
        let r = call(&mut m, 0, "events", json!({"after": 0}));
        assert_eq!(r["ok"], true);
    }
}

fn heartbeat(project: &str, interval_s: u64) -> Value {
    json!({"project": project, "interval_s": interval_s, "ready": 0, "running": 0})
}

/// Sends the frame; the response must be a short `invalid_request` naming `field`.
fn refused_shortly(m: &mut M, frame: &[u8], field: &str) -> String {
    let out = m.handle(T0, frame).expect("answered");
    assert!(out.len() < 4096, "{field}: response of {} bytes", out.len());
    let r: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(error_code(&r), "invalid_request", "{field}");
    assert_eq!(r["error"]["retry"], "never", "{field}");
    assert_eq!(r["error"]["details"]["field"], field);
    r["error"]["message"].as_str().unwrap().to_string()
}

#[test]
fn an_error_message_repeats_at_most_256_bytes_of_a_value() {
    let mut m = mock(1);
    let max = defaults::ERROR_VALUE_MAX_BYTES;
    // `s0-closure3-scratch/repro.sh`: frames of about 600 KB.
    let cmd = frame(PROTO, &"\"".repeat(300_000), json!({}));
    assert!(cmd.len() > 600_000);
    let message = refused_shortly(&mut m, &cmd, "cmd");
    assert_eq!(message, format!("unknown cmd {:?}", "\"".repeat(max) + "…"));

    let mut args = heartbeat("demo", 10);
    args["interval_s"] = json!("\\".repeat(300_000));
    let message = refused_shortly(&mut m, &frame(PROTO, "heartbeat", args), "args");
    assert!(message.starts_with("heartbeat: invalid type"), "{message}");
    assert!(message.ends_with('…'), "{message}");
    assert!(message.len() <= "heartbeat: ".len() + max + "…".len());

    // Environment names have no cap of their own. Control characters escape the longest.
    let long = "\u{1}".repeat(100_000);
    for (env, field) in [
        (json!({"inherit": [long]}), "env.inherit"),
        (json!({"set": {long.as_str(): ""}}), "env.set"),
        (
            json!({"inherit": ["ANTHROPIC".to_string() + &"A".repeat(300_000)]}),
            "env.inherit",
        ),
        (
            json!({"set": {"ANTHROPIC".to_string() + &"A".repeat(300_000): ""}}),
            "env.set",
        ),
        (
            json!({"set": {"A".repeat(200_000): "", "a".repeat(200_000): ""}}),
            "env.set",
        ),
    ] {
        let mut args = run_args("a", "1");
        args["env"] = env;
        let message = refused_shortly(&mut m, &frame(PROTO, "submit", args), field);
        assert!(message.contains('…'), "{message}");
    }
    assert!(m.store.query_runs(&crate::daemon::store::RunQuery::ALL).unwrap().is_empty());

    // The cut is at a character boundary: 'é' is 2 bytes, 255 of them do not split one.
    assert_eq!(clip(&("a".to_string() + &"é".repeat(200))).len(), 255 + 3);
    assert_eq!(clip(&"a".repeat(max)), "a".repeat(max));
}

#[test]
fn heartbeat_interval_is_from_1_to_3600_seconds() {
    let mut m = mock(1);
    for bad in [0, 3601, u64::MAX] {
        let r = call(&mut m, 0, "heartbeat", heartbeat("demo", bad));
        assert_eq!(error_code(&r), "invalid_request", "{bad}");
        assert_eq!(r["error"]["details"]["field"], "interval_s", "{bad}");
    }
    assert!(m.store.engines().unwrap().is_empty());
    for (project, good) in [("one", 1), ("hour", 3600)] {
        let r = call(&mut m, 0, "heartbeat", heartbeat(project, good));
        assert_eq!(r["ok"], true, "{good}");
    }
    let state = |m: &mut M, at_s, project: &str| {
        let r = call(m, at_s, "status", json!({}));
        let engines = r["result"]["engines"].as_array().unwrap().clone();
        let found = engines.iter().find(|e| e["project"] == project).unwrap();
        found["state"].as_str().unwrap().to_string()
    };
    assert_eq!(state(&mut m, 3, "one"), "alive");
    assert_eq!(state(&mut m, 4, "one"), "missed");
    assert_eq!(state(&mut m, 3 * 3600, "hour"), "alive");
    assert_eq!(state(&mut m, 3 * 3600 + 1, "hour"), "missed");
}

#[test]
fn time_arithmetic_saturates_on_any_request() {
    let mut m = mock(1);
    // Above the ceiling of seven days the request is refused before anything is written.
    for field in ["timeout_s", "start_within_s"] {
        let mut args = run_args("big", "1");
        args[field] = json!(u64::MAX);
        let r = call(&mut m, 0, "submit", args);
        assert_eq!(error_code(&r), "invalid_request", "{field}");
        assert_eq!(r["error"]["details"]["field"], field);
    }
    assert!(m.store.key("demo", "big").unwrap().is_none());
    let week = 7 * 24 * 3600;
    let mut args = run_args("a", &u64::MAX.to_string());
    args["timeout_s"] = json!(week);
    let r = submit(&mut m, 0, args);
    assert_eq!(r["run"]["deadline_at"], rfc3339(T0 + week * 1000));
    let mut queued = run_args("b", "1");
    queued["start_within_s"] = json!(week);
    assert_eq!(submit(&mut m, 1, queued)["run"]["state"], "queued");
    assert_eq!(get(&mut m, 2, "b")["state"], "queued");
    // A cursor at the end of u64 is outside the window, not an overflow.
    let r = call(&mut m, 2, "events", json!({"after": u64::MAX}));
    assert_eq!(error_code(&r), "cursor_expired");
}

#[test]
fn a_new_project_over_64_heartbeat_records_is_refused() {
    let mut m = mock(1);
    for n in 0..defaults::ENGINES_MAX {
        let r = call(&mut m, 0, "heartbeat", heartbeat(&format!("p{n}"), 10));
        assert_eq!(r["ok"], true, "{n}");
    }
    let r = call(&mut m, 0, "heartbeat", heartbeat("new", 10));
    assert_eq!(error_code(&r), "invalid_request");
    assert_eq!(r["error"]["details"]["field"], "project");
    assert_eq!(m.store.engines().unwrap().len(), defaults::ENGINES_MAX);
    // A recorded project still reports, and `status` shows every record.
    assert_eq!(
        call(&mut m, 0, "heartbeat", heartbeat("p0", 10))["ok"],
        true
    );
    let st = call(&mut m, 0, "status", json!({}));
    assert_eq!(st["result"]["engines"].as_array().unwrap().len(), 64);
    assert!(st["result"].get("truncated").is_none());
}

#[test]
fn a_record_is_removed_after_a_day_without_a_heartbeat() {
    let mut m = mock(1);
    let keep = defaults::ENGINE_FORGET_S;
    for n in 0..defaults::ENGINES_MAX {
        let mut args = heartbeat(&format!("p{n}"), 10);
        if n == 0 {
            args["state"] = json!("stopping");
        }
        assert_eq!(call(&mut m, 0, "heartbeat", args)["ok"], true, "{n}");
    }
    assert_eq!(call(&mut m, 1, "heartbeat", heartbeat("p1", 10))["ok"], true);
    let r = call(&mut m, keep, "heartbeat", heartbeat("new", 10));
    assert_eq!(error_code(&r), "invalid_request");
    assert!(m.store.engine("p0").unwrap().is_some());
    let seq = m.latest_seq().unwrap();
    let r = call(&mut m, keep + 1, "heartbeat", heartbeat("new", 10));
    assert_eq!(r["ok"], true);
    assert!(!m.store.engine("p0").unwrap().is_some());
    let left = m.store.engines().unwrap();
    let mut left: Vec<&str> = left.iter().map(|e| e.project.as_str()).collect();
    left.sort_unstable();
    assert_eq!(left, ["new", "p1"], "only the refreshed one stays");
    // p2..p63 had an alert, `p0` was stopping and `p1` is still recorded.
    let cleared = defaults::ENGINES_MAX as u64 - 2;
    assert_eq!(m.latest_seq().unwrap(), seq + cleared, "only the alerts are cleared");
}
