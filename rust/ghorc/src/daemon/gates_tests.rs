//! The owner gates (protocol 4.19): who can answer an ask, when an answer counts, what a grant
//! opens and how often it can be asked. The answers come as `getUpdates` gives them, through the
//! reader of `notify telegram --poll`.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::super::alarm::Alarm;
use super::super::core::*;
use super::super::store_memory::MemoryStore;
use super::super::store_sqlite::SqliteStore;
use super::super::store_tests::TempDir;
use super::*;
use crate::notify::read_updates;

const T0: u64 = 1_765_000_000_000;
const SEC: u64 = 1000;
const MIN: u64 = 60 * SEC;
/// The private chat of the owner: its id is the user id too.
const OWNER: i64 = 4242;
const STRANGER: i64 = 7;
const GROUP: i64 = -100_555;

struct Idle;

impl Executor for Idle {
    fn start(&mut self, _: &RunRow, _: u64) -> std::result::Result<Launched, StartError> {
        unreachable!("no run in these tests")
    }
    fn cancel(&mut self, _: &str, _: &str, _: u64) {}
}

type Tested<S = MemoryStore> = Core<S, Idle>;

/// A state directory with the token and the chat, and a core whose alarm command is
/// `notify telegram` over it.
fn telegram(chat: &str) -> TempDir {
    let dir = TempDir::new();
    std::fs::write(dir.0.join("telegram-token.txt"), "T0KEN-1:x").unwrap();
    std::fs::write(dir.0.join("telegram-chat-id.txt"), chat).unwrap();
    dir
}

fn boot<S: Store>(store: S, dir: &TempDir, program: &str) -> Tested<S> {
    let opts = CoreOptions {
        home: dir.0.to_string_lossy().into_owned(),
        min_free_memory_mib: 0,
        ..CoreOptions::default()
    };
    let mut core = Core::new(store, Idle, Box::new(NoHost), opts, T0).unwrap();
    core.alarm_cmd = [program, "notify", "telegram"].map(String::from).to_vec();
    know(&mut core, &["p", "q", "r"]);
    core
}

/// Projects the service has seen, as a session or a `submit` of theirs leaves them.
fn know<S: Store>(c: &mut Tested<S>, projects: &[&str]) {
    for project in projects {
        let row = ProjectRow {
            project: project.to_string(),
            root: format!("C:\\no-such-folder\\{project}"),
            seen_ms: T0,
            approved: None,
            changed: false,
            differs: Vec::new(),
            flow_hash: None,
            flow_mode: None,
            flow_probes: Default::default(),
            watch: None,
        };
        c.store.atomic(|s| s.put_project(&row)).unwrap();
    }
}

fn core() -> (TempDir, Tested) {
    let dir = telegram(&OWNER.to_string());
    let core = boot(MemoryStore::new("e", 1000), &dir, "ghorc.exe");
    (dir, core)
}

/// A client bound to reading, as a process of a running attempt is.
fn attempt<S: Store>(c: &mut Tested<S>, now: u64, cmd: &str, args: Value) -> Value {
    let frame = json!({"proto": PROTO, "id": "t", "cmd": cmd, "args": args}).to_string();
    let (_, answer) = c.handle_client(now, frame.as_bytes(), || Err("a process of an attempt"));
    serde_json::from_slice(&answer).unwrap()
}

fn ok<S: Store>(c: &mut Tested<S>, now: u64, cmd: &str, args: Value) -> Value {
    let answer = attempt(c, now, cmd, args);
    assert_eq!(answer["ok"], true, "{cmd}: {answer}");
    answer["result"].clone()
}

fn triple(project: &str, gate: &str, subject: &str) -> Value {
    json!({"project": project, "gate": gate, "subject": subject})
}

/// An ask whose message went at `now`; its id.
fn asked<S: Store>(
    c: &mut Tested<S>,
    now: u64,
    project: &str,
    gate: &str,
    subject: &str,
) -> String {
    let out = ok(c, now, "gate_ask", triple(project, gate, subject));
    let id = out["ask"]["id"].as_str().unwrap().to_string();
    c.gate_sent(&id, now).unwrap();
    id
}

fn take<S: Store>(c: &mut Tested<S>, now: u64, project: &str, gate: &str, subject: &str) -> bool {
    let out = ok(c, now, "gate_take", triple(project, gate, subject));
    out["taken"].as_bool().unwrap()
}

fn state<S: Store>(c: &Tested<S>, id: &str) -> GateState {
    c.store.gate(id).unwrap().unwrap().state
}

fn tap(from: i64, chat: i64, data: &str) -> Value {
    json!({"callback_query": {"id": "cb", "from": {"id": from},
           "message": {"date": T0 / 1000, "chat": {"id": chat}}, "data": data}})
}

fn typed(from: i64, chat: i64, at_ms: u64, text: &str) -> Value {
    json!({"message": {"date": at_ms / 1000, "from": {"id": from}, "chat": {"id": chat},
           "text": text}})
}

/// A poll started and answered at `now` that brought `updates`.
fn poll<S: Store>(c: &mut Tested<S>, now: u64, updates: &[Value]) {
    let result: Vec<Value> = (updates.iter().enumerate())
        .map(|(n, u)| {
            let mut u = u.clone();
            u["update_id"] = json!(n + 1);
            u
        })
        .collect();
    let body = json!({"ok": true, "result": result}).to_string();
    let (polled, _) = read_updates(&body, &OWNER.to_string(), 0).unwrap();
    c.gate_answers(now, now, &polled.answers, polled.dropped)
        .unwrap();
}

/// The kinds of the events so far, in their order.
fn kinds<S: Store>(c: &mut Tested<S>, now: u64) -> Vec<String> {
    let events = ok(c, now, "events", json!({"after": 0}));
    (events["events"].as_array().unwrap().iter())
        .map(|e| e["kind"].as_str().unwrap().to_string())
        .collect()
}

#[test]
fn only_the_owner_in_the_owners_chat_answers() {
    let (_dir, mut c) = core();
    let id = asked(&mut c, T0, "p", "ci-retry", "job 1");
    let allow = format!("gate:allow:{id}");
    let text = format!("allow {id}");
    poll(
        &mut c,
        T0 + 15 * SEC,
        &[
            tap(STRANGER, OWNER, &allow),
            tap(OWNER, GROUP, &allow),
            tap(STRANGER, GROUP, &allow),
            typed(STRANGER, OWNER, T0 + 10 * SEC, &text),
            typed(OWNER, GROUP, T0 + 10 * SEC, &text),
            typed(STRANGER, STRANGER, T0 + 10 * SEC, &text),
        ],
    );
    assert_eq!(state(&c, &id), GateState::Open);
    assert!(!take(&mut c, T0 + 16 * SEC, "p", "ci-retry", "job 1"));
    assert!(c.outbox.is_empty(), "nothing to confirm");
    // The same button by the owner there.
    poll(&mut c, T0 + 30 * SEC, &[tap(OWNER, OWNER, &allow)]);
    assert_eq!(state(&c, &id), GateState::Granted);
    let said = c.outbox[0]["message"].as_str().unwrap();
    assert!(said.contains("granted until "), "{said}");
    assert!(take(&mut c, T0 + 31 * SEC, "p", "ci-retry", "job 1"));
}

#[test]
fn a_typed_answer_counts_as_a_button_does_and_a_deny_refuses() {
    let (_dir, mut c) = core();
    let yes = asked(&mut c, T0, "p", "g", "one");
    let no = asked(&mut c, T0, "p", "g", "two");
    let updates = [
        typed(OWNER, OWNER, T0 + 5 * SEC, &format!("/Allow {yes}")),
        tap(OWNER, OWNER, &format!("gate:deny:{no}")),
        // A second answer to an ask that is answered changes nothing.
        typed(OWNER, OWNER, T0 + 6 * SEC, &format!("allow {no}")),
    ];
    poll(&mut c, T0 + 15 * SEC, &updates);
    assert_eq!(state(&c, &yes), GateState::Granted);
    assert_eq!(state(&c, &no), GateState::Refused);
    let out = ok(&mut c, T0 + 16 * SEC, "gate_take", triple("p", "g", "two"));
    assert_eq!(
        (out["taken"].as_bool(), out["ask"]["state"].as_str()),
        (Some(false), Some("refused"))
    );
    assert_eq!(c.outbox.len(), 2);
    assert_eq!(
        kinds(&mut c, T0 + 17 * SEC),
        ["gate_asked", "gate_asked", "gate_granted", "gate_refused"]
    );
}

#[test]
fn an_answer_before_the_ask_or_after_it_expired_grants_nothing() {
    let (_dir, mut c) = core();
    let id = asked(&mut c, T0, "p", "g", "s");
    let before = typed(OWNER, OWNER, T0 - 2 * SEC, &format!("allow {id}"));
    poll(&mut c, T0 + 15 * SEC, &[before]);
    assert_eq!(state(&c, &id), GateState::Open);
    // Not sent yet: no answer counts, whoever knows the id.
    let out = ok(
        &mut c,
        T0 + 16 * SEC,
        "gate_ask",
        triple("p", "g", "unsent"),
    );
    let unsent = out["ask"]["id"].as_str().unwrap().to_string();
    let early = tap(OWNER, OWNER, &format!("gate:allow:{unsent}"));
    poll(&mut c, T0 + 30 * SEC, &[early]);
    assert_eq!(state(&c, &unsent), GateState::Open);
    // Two hours: the ask is over, whether the poll or the clock sees it first.
    let late = T0 + ASK_MS;
    let updates = [
        tap(OWNER, OWNER, &format!("gate:allow:{id}")),
        typed(OWNER, OWNER, late - SEC, &format!("allow {id}")),
    ];
    poll(&mut c, late, &updates);
    assert_eq!(state(&c, &id), GateState::Expired);
    assert!(!take(&mut c, late + SEC, "p", "g", "s"));
    assert!(c.outbox.is_empty());
}

#[test]
fn a_grant_lasts_30_min_from_the_earliest_moment_of_the_tap() {
    let (_dir, mut c) = core();
    let id = asked(&mut c, T0, "p", "g", "s");
    poll(&mut c, T0 + 15 * SEC, &[]);
    // The service heard nothing for 40 min: the tap may be as old as the last poll.
    let tapped = tap(OWNER, OWNER, &format!("gate:allow:{id}"));
    poll(&mut c, T0 + 40 * MIN, std::slice::from_ref(&tapped));
    assert_eq!(state(&c, &id), GateState::Open);
    let said = c.outbox[0]["message"].as_str().unwrap();
    assert!(said.contains("too late"), "{said}");
    // Tapped again, between two polls 15 s apart.
    poll(&mut c, T0 + 40 * MIN + 15 * SEC, &[tapped]);
    let until = T0 + 40 * MIN + GRANT_MS;
    assert_eq!(c.store.gate(&id).unwrap().unwrap().until_ms, Some(until));
    let out = ok(&mut c, until, "gate_take", triple("p", "g", "s"));
    assert_eq!(out["taken"], false, "{out}");
    assert_eq!(out["ask"]["state"], "expired", "{out}");
    assert_eq!(
        kinds(&mut c, until),
        ["gate_asked", "gate_granted", "gate_expired"]
    );
}

#[test]
fn a_grant_is_used_once() {
    let (_dir, mut c) = core();
    let id = asked(&mut c, T0, "p", "g", "s");
    poll(
        &mut c,
        T0 + SEC,
        &[tap(OWNER, OWNER, &format!("gate:allow:{id}"))],
    );
    assert!(take(&mut c, T0 + 2 * SEC, "p", "g", "s"));
    let out = ok(&mut c, T0 + 3 * SEC, "gate_take", triple("p", "g", "s"));
    assert_eq!(out["taken"], false, "{out}");
    assert_eq!(out["ask"]["state"], "used", "{out}");
    // The same tap, delivered once more, opens nothing.
    poll(
        &mut c,
        T0 + 4 * SEC,
        &[tap(OWNER, OWNER, &format!("gate:allow:{id}"))],
    );
    assert_eq!(state(&c, &id), GateState::Used);
    assert_eq!(
        kinds(&mut c, T0 + 5 * SEC),
        ["gate_asked", "gate_granted", "gate_used"]
    );
}

#[test]
fn of_two_takes_at_once_one_gets_the_grant() {
    let dir = telegram(&OWNER.to_string());
    let store = SqliteStore::open(&dir.0.join("ghorc.db"), 256, T0).unwrap();
    let mut c = boot(store, &dir, "ghorc.exe");
    for round in 0..20 {
        let subject = format!("job {round}");
        let id = asked(&mut c, T0 + round * MIN * 7, "p", "g", &subject);
        let at = T0 + round * MIN * 7 + SEC;
        poll(
            &mut c,
            at,
            &[tap(OWNER, OWNER, &format!("gate:allow:{id}"))],
        );
        // As the server does it: each request holds the core.
        let shared = Arc::new(Mutex::new(c));
        let taken: Vec<bool> = std::thread::scope(|s| {
            let threads: Vec<_> = (0..2)
                .map(|_| {
                    let (shared, subject) = (&shared, &subject);
                    s.spawn(move || take(&mut shared.lock().unwrap(), at + SEC, "p", "g", subject))
                })
                .collect();
            threads.into_iter().map(|t| t.join().unwrap()).collect()
        });
        assert_eq!(taken.iter().filter(|t| **t).count(), 1, "{taken:?}");
        c = Arc::into_inner(shared).unwrap().into_inner().unwrap();
    }
}

#[test]
fn a_grant_opens_its_own_project_gate_and_subject_only() {
    let (_dir, mut c) = core();
    let id = asked(&mut c, T0, "p", "ci-retry", "job 1");
    poll(
        &mut c,
        T0 + SEC,
        &[tap(OWNER, OWNER, &format!("gate:allow:{id}"))],
    );
    let at = T0 + 2 * SEC;
    assert!(!take(&mut c, at, "p", "ci-retry", "job 2"));
    assert!(!take(&mut c, at, "p", "release", "job 1"));
    assert!(!take(&mut c, at, "q", "ci-retry", "job 1"));
    assert!(!take(&mut c, at, "P", "ci-retry", "job 1"));
    assert!(!take(&mut c, at, "p", "ci-retry", "job 1 "));
    assert!(take(&mut c, at, "p", "ci-retry", "job 1"));
}

#[test]
fn an_unknown_id_changes_nothing_and_the_rest_of_the_poll_counts() {
    let (_dir, mut c) = core();
    let id = asked(&mut c, T0, "p", "g", "s");
    let before = c.store.gates().unwrap();
    let unknown = [
        typed(OWNER, OWNER, T0 + SEC, "allow zzzzzzzzzz"),
        typed(OWNER, OWNER, T0 + SEC, "deny short"),
        tap(OWNER, OWNER, "gate:allow:zzzzzzzzzz"),
        tap(OWNER, OWNER, "gate:allow:../../x"),
    ];
    poll(&mut c, T0 + 15 * SEC, &unknown);
    assert_eq!(c.store.gates().unwrap(), before);
    assert!(c.outbox.is_empty());
    let mut both = unknown.to_vec();
    both.push(typed(OWNER, OWNER, T0 + 20 * SEC, &format!("allow {id}")));
    poll(&mut c, T0 + 30 * SEC, &both);
    assert_eq!(state(&c, &id), GateState::Granted);
}

#[test]
fn a_repeat_is_the_same_ask_and_the_eleventh_of_an_hour_is_refused() {
    let (_dir, mut c) = core();
    let first = ok(&mut c, T0, "gate_ask", triple("p", "g", "s0"));
    assert_eq!(first["created"], true);
    let id = first["ask"]["id"].as_str().unwrap();
    assert!(crate::daemon::gates::is_id(id), "{id}");
    let again = ok(&mut c, T0 + SEC, "gate_ask", triple("p", "g", "s0"));
    assert_eq!(again["created"], false);
    assert_eq!(again["ask"]["id"].as_str(), Some(id));
    for n in 1..10 {
        ok(
            &mut c,
            T0 + n * MIN,
            "gate_ask",
            triple("p", "g", &format!("s{n}")),
        );
    }
    let answer = attempt(&mut c, T0 + 30 * MIN, "gate_ask", triple("p", "g", "s10"));
    assert_eq!(answer["ok"], false, "{answer}");
    assert_eq!(answer["error"]["details"]["reason"], "ask_limit");
    // Nothing stored, so nothing is sent.
    assert_eq!(c.gates_unsent().unwrap().len(), 10);
    assert!(c.lines.iter().any(|l| l.contains("gate ask of p refused")));
    // Another project has asks of its own; an hour after the first, one fits again.
    ok(&mut c, T0 + 30 * MIN, "gate_ask", triple("q", "g", "s10"));
    ok(&mut c, T0 + 60 * MIN, "gate_ask", triple("p", "g", "s10"));
}

#[test]
fn an_unknown_project_is_refused_and_nothing_is_sent() {
    let (_dir, mut c) = core();
    for project in ["made-up", "P", "p "] {
        let answer = attempt(&mut c, T0, "gate_ask", triple(project, "g", "s"));
        assert_eq!(answer["ok"], false, "{answer}");
        assert_eq!(answer["error"]["code"], "not_found", "{answer}");
    }
    // Nothing stored, so no message, and no event.
    assert!(c.store.gates().unwrap().is_empty());
    assert!(c.gates_unsent().unwrap().is_empty());
    assert!(c.outbox.is_empty() && kinds(&mut c, T0 + SEC).is_empty());
}

#[test]
fn the_21st_ask_of_an_hour_over_all_projects_is_refused() {
    let (_dir, mut c) = core();
    for n in 0..20 {
        let project = ["p", "q", "r"][n % 3];
        let now = T0 + n as u64 * SEC;
        ok(
            &mut c,
            now,
            "gate_ask",
            triple(project, "g", &format!("s{n}")),
        );
    }
    // `r` has asked 6 times only: it is the sum that is over.
    let answer = attempt(&mut c, T0 + 30 * MIN, "gate_ask", triple("r", "g", "s20"));
    assert_eq!(answer["ok"], false, "{answer}");
    assert_eq!(answer["error"]["details"]["reason"], "ask_limit");
    assert_eq!(c.gates_unsent().unwrap().len(), 20);
    assert!(c.lines.iter().any(|l| l.contains("asks of all projects")));
    // An hour after the first ask there is room for one.
    ok(&mut c, T0 + 60 * MIN, "gate_ask", triple("r", "g", "s20"));
}

#[test]
fn answers_over_the_most_of_one_poll_are_counted_in_one_line() {
    let (_dir, mut c) = core();
    let id = asked(&mut c, T0, "p", "g", "s");
    let mut updates = vec![tap(OWNER, OWNER, "gate:allow:zzzzzzzzzz"); 20];
    // A stranger's is not an answer: it is not counted.
    updates.push(tap(STRANGER, STRANGER, &format!("gate:allow:{id}")));
    updates.push(tap(OWNER, OWNER, &format!("gate:allow:{id}")));
    updates.push(typed(OWNER, OWNER, T0 + SEC, &format!("allow {id}")));
    poll(&mut c, T0 + 15 * SEC, &updates);
    assert_eq!(state(&c, &id), GateState::Open);
    let lines: Vec<&String> = c.lines.iter().filter(|l| l.contains("dropped")).collect();
    assert_eq!(
        lines,
        ["gate answers over the most of one poll, dropped: 2"]
    );
}

#[test]
fn without_a_token_or_a_private_chat_nothing_is_stored() {
    let group = telegram(&GROUP.to_string());
    let mut cases = vec![boot(MemoryStore::new("e", 100), &group, "ghorc.exe")];
    for gone in ["telegram-token.txt", "telegram-chat-id.txt"] {
        let dir = telegram(&OWNER.to_string());
        let c = boot(MemoryStore::new("e", 100), &dir, "ghorc.exe");
        std::fs::remove_file(dir.0.join(gone)).unwrap();
        cases.push(c);
    }
    let dir = telegram(&OWNER.to_string());
    let mut other = boot(MemoryStore::new("e", 100), &dir, "ghorc.exe");
    other.alarm_cmd = vec!["notify.cmd".into()];
    cases.push(other);
    for c in &mut cases {
        let answer = attempt(c, T0, "gate_ask", triple("p", "g", "s"));
        assert_eq!(answer["ok"], false, "{answer}");
        assert_eq!(answer["error"]["details"]["reason"], "telegram_missing");
        assert!(!answer.to_string().contains("T0KEN"), "{answer}");
        assert!(c.store.gates().unwrap().is_empty());
    }
}

#[test]
fn names_that_would_not_read_as_one_line_are_refused() {
    let (_dir, mut c) = core();
    let long = "x".repeat(201);
    let bad = [
        triple("p", "CI", "s"),
        triple("p", "a_b", "s"),
        triple("p", &"g".repeat(33), "s"),
        triple("p", "g", ""),
        triple("p", "g", &long),
        triple("p", "g", "a\nallow zzzzzzzzzz"),
        triple("p", "g", "a\u{2028}b"),
        triple("p", "g", "a\u{202e}b"),
        triple("", "g", "s"),
        json!({"project": "p", "gate": "g", "subject": "s", "reason": "x".repeat(301)}),
        json!({"project": "p", "gate": "g", "subject": "s", "reason": "a\tb"}),
    ];
    for args in bad {
        let answer = attempt(&mut c, T0, "gate_ask", args.clone());
        assert_eq!(answer["ok"], false, "{args}");
    }
    assert!(c.store.gates().unwrap().is_empty());
}

#[test]
fn an_attempt_may_ask_take_and_see_and_no_command_grants() {
    let (_dir, mut c) = core();
    let id = asked(&mut c, T0, "p", "g", "s");
    let seen = ok(&mut c, T0 + SEC, "gates", json!({"project": "p"}));
    assert_eq!(seen["gates"][0]["state"], "open");
    let status = ok(&mut c, T0 + SEC, "status", json!({}));
    assert_eq!(status["gates_open"], 1);
    let other = attempt(&mut c, T0 + SEC, "drain", json!({}));
    assert_eq!(other["ok"], false, "{other}");
    // No command of the protocol takes an answer to an ask.
    for name in Command::NAMES {
        assert!(!name.contains("allow") && !name.contains("grant"), "{name}");
    }
    let gate: Vec<&str> = (Command::NAMES.into_iter())
        .filter(|n| n.contains("gate"))
        .collect();
    assert_eq!(gate, ["gate_ask", "gate_take", "gates"]);
    assert_eq!(state(&c, &id), GateState::Open);
}

#[test]
fn a_message_that_did_not_go_ends_the_ask() {
    let dir = telegram(&OWNER.to_string());
    let mut c = boot(MemoryStore::new("e", 100), &dir, "where.exe");
    // `where.exe notify telegram` finds no such file and ends with 1: a send that failed.
    let cmd = c.alarm_cmd.clone();
    let mut alarm = Alarm::new(cmd, dir.0.join("alarm"), 3_600_000).with_poll();
    let first = ok(&mut c, T0, "gate_ask", triple("p", "g", "s"));
    let id = first["ask"]["id"].as_str().unwrap().to_string();
    let end = Instant::now() + Duration::from_secs(20);
    while state(&c, &id) == GateState::Open {
        alarm.step(&mut c, T0 + SEC, &|m| eprintln!("{m}")).unwrap();
        assert!(Instant::now() < end, "the command never ended");
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(state(&c, &id), GateState::Unsent);
    let again = ok(&mut c, T0 + 2 * SEC, "gate_ask", triple("p", "g", "s"));
    assert_eq!(again["created"], true);
}

#[test]
fn a_database_of_2_3_1_opens_and_gets_the_table() {
    let dir = telegram(&OWNER.to_string());
    let db = dir.0.join("ghorc.db");
    drop(SqliteStore::open(&db, 256, T0).unwrap());
    let conn = rusqlite::Connection::open(&db).unwrap();
    conn.execute("DROP TABLE gates", []).unwrap();
    drop(conn);
    let store = SqliteStore::open(&db, 256, T0 + SEC).unwrap();
    let mut c = boot(store, &dir, "ghorc.exe");
    asked(&mut c, T0 + SEC, "p", "g", "s");
    assert_eq!(c.store.gates().unwrap().len(), 1);
}
