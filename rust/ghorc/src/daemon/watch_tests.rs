use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::json;

use super::*;
use crate::daemon::alarm::Alarm;
use crate::daemon::allow;
use crate::daemon::core::{CoreOptions, NoHost};
use crate::daemon::flow::tests::VIDS;
use crate::daemon::holds::MainRed;
use crate::daemon::nudge::tests::row;
use crate::daemon::react::tests::Starts;
use crate::daemon::report::tests::T0;
use crate::daemon::server::IN_ATTEMPT;
use crate::daemon::store_memory::MemoryStore;
use crate::daemon::store_sqlite::SqliteStore;
use crate::hook::paths;

const SEC: u64 = 1_000;
const MIN: u64 = 60 * SEC;
const HOUR: u64 = 60 * MIN;

type Tested<S = MemoryStore> = Core<S, Starts>;

/// A project folder with a `.git`, the flow of vids without probes, these `orders` and `watch`.
fn folder(name: &str, watch: Value, orders: Value) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ghorc-watch-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join(".claude")).unwrap();
    std::fs::create_dir_all(dir.join(".git")).unwrap();
    write(&dir, watch, orders);
    PathBuf::from(paths::real(&dir.display().to_string()).unwrap().unwrap())
}

fn write(dir: &Path, watch: Value, orders: Value) {
    let formula = VIDS.replace("C:/full/path/claude.exe", "node");
    let probes = (formula.lines())
        .find(|l| l.contains("\"probes\""))
        .unwrap()
        .to_string();
    let formula = formula.replace(&probes, r#"  "probes": [],"#);
    let watch = match watch {
        Value::Null => String::new(),
        w => format!(r#", "watch": {w}"#),
    };
    let text = format!(r#"{{"orders": {orders}, "flow": {formula}{watch}}}"#);
    std::fs::write(dir.join(".claude/ghorc.json"), text).unwrap();
}

fn start<S: Store>(store: S, dir: &Path, now: u64) -> Tested<S> {
    let mut c = Core::new(store, Starts, Box::new(NoHost), CoreOptions::default(), now).unwrap();
    c.orders.path = Some(allow::tools());
    c.flow.result_dir = Some(dir.join("results"));
    c
}

/// A core that has seen the project `p` in `dir` and has its list approved.
fn seen<S: Store>(store: S, dir: &Path, now: u64) -> Tested<S> {
    let mut c = start(store, dir, now);
    c.note_project(now, "p", &dir.display().to_string())
        .unwrap();
    let a = OrdersApproveArgs {
        project: "p".into(),
        expect: None,
    };
    c.orders_approve(now, a).unwrap();
    c
}

fn watched(name: &str, watch: Value) -> (PathBuf, Tested) {
    let dir = folder(name, watch, json!([]));
    let c = seen(MemoryStore::new("e", 256), &dir, T0);
    (dir, c)
}

fn pass<S: Store>(c: &mut Tested<S>, now: u64) {
    c.watch_pass(now, &BTreeMap::new()).unwrap();
}

fn session<S: Store>(c: &mut Tested<S>, id: &str, title: &str, status: SessionStatus) {
    let mut r = row(id, status, 0);
    r.info.title = Some(title.into());
    r.info.project = Some("p".into());
    // A pane herdr says nothing of: the record stands for the session.
    r.info.pane = Some(format!("w1:{id}"));
    // Heard from at the start of the test's clock, not the machine's.
    r.last_ms = T0;
    c.store.atomic(|s| s.put_session(&r)).unwrap();
}

/// The lead and the companion are there: only the rule under test burns.
fn staffed<S: Store>(c: &mut Tested<S>) {
    session(c, "s1", "lead-x", SessionStatus::Idle);
    session(c, "s2", "talk-x", SessionStatus::Idle);
}

/// The ids of the burning alerts of the watch.
fn burning<S: Store>(c: &Tested<S>) -> Vec<String> {
    let all = c.store.alerts().unwrap().into_iter();
    let ours = |a: &Alert| waits_for_ack(a.kind) || a.kind == AlertKind::AlarmUndelivered;
    let mut ids: Vec<String> = all.filter(ours).map(|a| a.id).collect();
    ids.sort();
    ids
}

fn alert<S: Store>(c: &Tested<S>, id: &str) -> Alert {
    c.store.alert(id).unwrap().expect("the alert burns")
}

fn state<S: Store>(c: &Tested<S>, id: &str) -> RuleState {
    let view = c.watch_view(Some("p")).unwrap();
    let mut rules = view.projects.into_iter().flat_map(|p| p.rules);
    rules.find(|r| r.id == id).expect("the rule").state
}

fn done(dir: &Path) {
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_missing_lead_and_companion_burn_after_the_grace_and_clear() {
    let (dir, mut c) = watched("sessions", json!({}));
    for s in [0, 60, 120, 179] {
        pass(&mut c, T0 + s * SEC);
        assert!(burning(&c).is_empty(), "at {s} s");
    }
    assert_eq!(state(&c, "lead_missing:p"), RuleState::Pending);
    pass(&mut c, T0 + 180 * SEC);
    assert_eq!(burning(&c), ["lead_missing:p", "talk_missing:p"]);
    assert_eq!(alert(&c, "lead_missing:p").since, rfc3339(T0));

    staffed(&mut c);
    pass(&mut c, T0 + 240 * SEC);
    assert!(burning(&c).is_empty());
    assert_eq!(state(&c, "talk_missing:p"), RuleState::Ok);

    // Killed just after a pass: counted from that pass, so 4 minutes at the worst.
    session(&mut c, "s1", "lead-x", SessionStatus::Ended);
    pass(&mut c, T0 + 300 * SEC);
    pass(&mut c, T0 + 360 * SEC);
    assert!(burning(&c).is_empty());
    pass(&mut c, T0 + 420 * SEC);
    assert_eq!(burning(&c), ["lead_missing:p"]);
    assert_eq!(alert(&c, "lead_missing:p").since, rfc3339(T0 + 240 * SEC));

    // The record says lost, herdr says the pane still holds it: herdr wins.
    session(&mut c, "s1", "lead-x", SessionStatus::Lost);
    let alive = BTreeMap::from([("s1".to_string(), true)]);
    c.watch_pass(T0 + 480 * SEC, &alive).unwrap();
    assert!(burning(&c).is_empty());
    done(&dir);
}

#[test]
fn a_project_without_watch_has_no_rules() {
    let (dir, mut c) = watched("none", Value::Null);
    pass(&mut c, T0);
    pass(&mut c, T0 + HOUR);
    assert!(burning(&c).is_empty());
    assert!(c.watch_view(None).unwrap().projects.is_empty());
    done(&dir);
}

#[test]
fn red_main_burns_at_30_min_and_again_as_long_at_2_h() {
    let (dir, mut c) = watched("red", json!({}));
    staffed(&mut c);
    let mut holds = c.store.holds().unwrap();
    let red = MainRed {
        sha: "1111111a".into(),
        since_ms: T0,
        fails: 1,
        seq: 0,
    };
    holds.flow.main_red.insert("p".into(), red);
    c.store.atomic(|s| s.put_holds(&holds)).unwrap();
    pass(&mut c, T0 + 30 * MIN - SEC);
    assert!(burning(&c).is_empty());
    pass(&mut c, T0 + 30 * MIN);
    assert_eq!(burning(&c), ["main_red:p"]);
    pass(&mut c, T0 + 2 * HOUR - SEC);
    assert_eq!(burning(&c), ["main_red:p"]);
    pass(&mut c, T0 + 2 * HOUR);
    assert_eq!(burning(&c), ["main_red_long:p"]);
    holds.flow.main_red.clear();
    c.store.atomic(|s| s.put_holds(&holds)).unwrap();
    pass(&mut c, T0 + 2 * HOUR + MIN);
    assert!(burning(&c).is_empty());
    assert_eq!(state(&c, "main_red:p"), RuleState::Ok);
    done(&dir);
}

fn add(c: &mut Tested, now: u64, item: &str, stage: Option<&str>) {
    let a = FlowEditArgs {
        project: "p".into(),
        op: "add".into(),
        item: Some(item.into()),
        branch: Some(format!("feat/{item}")),
        label: None,
        stage: stage.map(String::from),
        state: None,
        driver: None,
        mode: None,
        ..FlowEditArgs::default()
    };
    c.flow_edit(now, a).unwrap();
}

#[test]
fn a_step_nothing_moves_for_10_min_is_a_stalled_flow() {
    let (dir, mut c) = watched("stalled", json!({}));
    staffed(&mut c);
    add(&mut c, T0, "t1", None);
    let item = c.store.flow_items().unwrap().remove(0);
    let step = flow::StepRow {
        key: flow::step_key("p", &item),
        project: "p".into(),
        item: Some("t1".into()),
        command: "implement".into(),
        run_id: None,
        state: flow::WOULD.into(),
        outcome: None,
        result: None,
        at_ms: T0,
        ..Default::default()
    };
    c.store.atomic(|s| s.put_flow_step(&step)).unwrap();
    pass(&mut c, T0 + 10 * MIN - SEC);
    assert!(burning(&c).is_empty());
    pass(&mut c, T0 + 10 * MIN);
    assert_eq!(burning(&c), ["flow_stalled:p"]);
    let message = alert(&c, "flow_stalled:p").message;
    assert_eq!(message, "waiting for a step: t1 (implement)");
    // Moved on: the step belongs to the stage the item was at.
    let mut moved = item.clone();
    moved.stage = "review".into();
    c.store.atomic(|s| s.put_flow_item(&moved)).unwrap();
    pass(&mut c, T0 + 11 * MIN);
    assert!(burning(&c).is_empty());
    done(&dir);
}

#[test]
fn an_item_at_the_gate_of_main_for_45_min_waits_for_its_merge() {
    let (dir, mut c) = watched("merge", json!({}));
    staffed(&mut c);
    let gates = c.store.project("p").unwrap().unwrap().watch.unwrap().gates;
    assert_eq!(gates, ["merge"]);
    add(&mut c, T0, "t1", Some("merge"));
    add(&mut c, T0, "t2", Some("review"));
    pass(&mut c, T0 + 45 * MIN - SEC);
    assert!(burning(&c).is_empty());
    pass(&mut c, T0 + 45 * MIN);
    assert_eq!(burning(&c), ["merge_waiting:p"]);
    let message = alert(&c, "merge_waiting:p").message;
    assert_eq!(message, "waiting for a merge: t1");
    let mut item = c.store.flow_items().unwrap().into_iter();
    let mut t1 = item.find(|i| i.item == "t1").unwrap();
    t1.stage = "merged".into();
    t1.state = flow::DONE.into();
    c.store.atomic(|s| s.put_flow_item(&t1)).unwrap();
    pass(&mut c, T0 + 46 * MIN);
    assert!(burning(&c).is_empty());
    done(&dir);
}

#[test]
fn an_order_with_no_run_for_2_periods_is_missed() {
    let orders = json!([{ "name": "sweep", "cmd": ["node", "x.mjs"], "every_s": 600 }]);
    let dir = folder("order", json!({}), orders);
    let mut c = seen(MemoryStore::new("e", 256), &dir, T0);
    staffed(&mut c);
    // Never ran: counted from the first pass that saw it.
    pass(&mut c, T0);
    pass(&mut c, T0 + 20 * MIN);
    assert!(burning(&c).is_empty());
    pass(&mut c, T0 + 20 * MIN + SEC);
    assert_eq!(burning(&c), ["order_missed:p:sweep"]);
    assert_eq!(alert(&c, "order_missed:p:sweep").since, rfc3339(T0));
    c.run_orders(T0 + 21 * MIN).unwrap();
    pass(&mut c, T0 + 22 * MIN);
    assert!(burning(&c).is_empty());
    pass(&mut c, T0 + 41 * MIN + SEC);
    assert_eq!(burning(&c), ["order_missed:p:sweep"]);
    done(&dir);
}

fn metrics<S: Store>(c: &mut Tested<S>, now: u64, values: &[(&str, f64)]) {
    let values: Vec<(String, f64)> = (values.iter()).map(|(n, v)| (n.to_string(), *v)).collect();
    c.take_metrics(now, "p", &values).unwrap();
}

#[test]
fn an_slo_burns_after_for_s_out_of_the_approved_bounds() {
    let slo = json!({"slo": {"queue": {"max": 5, "for_s": 60}, "free": {"min": 2}}});
    let (dir, mut c) = watched("slo", slo);
    staffed(&mut c);
    pass(&mut c, T0);
    assert_eq!(state(&c, "slo_queue:p"), RuleState::NoData);
    metrics(
        &mut c,
        T0 + SEC,
        &[("queue", 9.0), ("free", 1.0), ("other", 1.0)],
    );
    assert!(!c.store.watch().unwrap().metrics.contains_key("p\nother"));
    pass(&mut c, T0 + 30 * SEC);
    assert_eq!(burning(&c), ["slo_free:p"], "for_s 0 burns at once");
    assert_eq!(state(&c, "slo_queue:p"), RuleState::Pending);
    pass(&mut c, T0 + 61 * SEC);
    assert_eq!(burning(&c), ["slo_free:p", "slo_queue:p"]);
    assert_eq!(alert(&c, "slo_queue:p").message, "queue is 9 over 5");
    metrics(&mut c, T0 + 90 * SEC, &[("queue", 5.0), ("free", 2.0)]);
    pass(&mut c, T0 + 120 * SEC);
    assert!(burning(&c).is_empty(), "the bound itself is inside");
    done(&dir);
}

#[test]
fn a_probe_result_brings_numbers_and_never_bounds() {
    let good = r#"{"outcome":"ok","metrics":[{"name":"queue","value":9}]}"#;
    assert!(flow::check_result(good.as_bytes(), true).is_ok());
    assert!(flow::check_result(good.as_bytes(), false).is_err());
    let many: Vec<Value> = (0..17)
        .map(|i| json!({"name": format!("m{i}"), "value": 1}))
        .collect();
    let bad = [
        json!({"outcome":"ok","metrics":[{"name":"queue","value":9,"max":100}]}),
        json!({"outcome":"ok","watch":{"slo":{}}}),
        json!({"outcome":"ok","metrics":[{"name":"Queue","value":9}]}),
        json!({"outcome":"ok","metrics":[{"name":"queue","value":"9"}]}),
        json!({"outcome":"ok","metrics":[{"name":"a","value":1},{"name":"a","value":2}]}),
        json!({"outcome":"ok","metrics": many}),
    ];
    for result in bad {
        let text = result.to_string();
        assert!(flow::check_result(text.as_bytes(), true).is_err(), "{text}");
    }
}

#[test]
fn a_change_of_watch_counts_only_once_approved() {
    let (dir, mut c) = watched("edit", json!({}));
    write(&dir, json!({"grace_s": 86400}), json!([]));
    c.run_orders(T0 + SEC).unwrap();
    let differs = c.store.project("p").unwrap().unwrap().differs;
    assert!(format!("{differs:?}").contains(DIFFERS), "{differs:?}");
    pass(&mut c, T0 + SEC);
    pass(&mut c, T0 + 181 * SEC);
    assert!(burning(&c).contains(&"lead_missing:p".to_string()));
    // Taken away altogether: the approved one still watches.
    write(&dir, Value::Null, json!([]));
    c.run_orders(T0 + 200 * SEC).unwrap();
    pass(&mut c, T0 + 240 * SEC);
    assert!(burning(&c).contains(&"lead_missing:p".to_string()));
    done(&dir);
}

#[test]
fn a_watch_out_of_range_is_refused() {
    for bad in [
        json!({"grace_s": 0}),
        json!({"repeat_s": 5}),
        json!({"main_red_2_s": 60}),
        json!({"order_missed_periods": 0}),
        json!({"unknown": 1}),
        json!({"slo": {"Bad": {"max": 1}}}),
        json!({"slo": {"a": {}}}),
        json!({"slo": {"a": {"min": 2, "max": 1}}}),
    ] {
        let text = json!({ "watch": bad }).to_string();
        assert!(parse_text(&text).is_err(), "{text}");
    }
    assert_eq!(parse_text(r#"{"orders": []}"#), Ok(None));
    let empty = parse_text(r#"{"watch": {}}"#).unwrap().unwrap();
    assert_eq!(empty, WatchConfig::default());
}

#[test]
fn a_restart_keeps_since_and_the_ack() {
    let dir = folder("restart", json!({}), json!([]));
    let db = dir.join("db");
    let open = |now| SqliteStore::open(&db, 256, now).unwrap();
    let mut c = seen(open(T0), &dir, T0);
    pass(&mut c, T0);
    pass(&mut c, T0 + 180 * SEC);
    let ack = AckArgs {
        alert_id: "lead_missing:p".into(),
        by: Some("owner".into()),
    };
    c.ack(T0 + 181 * SEC, ack).unwrap();
    drop(c);
    let mut c = start(open(T0 + 10 * MIN), &dir, T0 + 10 * MIN);
    pass(&mut c, T0 + 10 * MIN);
    assert_eq!(burning(&c), ["lead_missing:p", "talk_missing:p"]);
    let lead = alert(&c, "lead_missing:p");
    assert_eq!(lead.since, rfc3339(T0));
    assert_eq!(lead.acked.unwrap().by, "owner");
    let talk = alert(&c, "talk_missing:p");
    assert_eq!((talk.since, talk.acked), (rfc3339(T0), None));
    drop(c);
    done(&dir);
}

#[test]
fn ack_is_for_the_lead_and_the_owner_and_never_from_an_attempt() {
    let (dir, mut c) = watched("ack", json!({}));
    pass(&mut c, T0);
    pass(&mut c, T0 + 180 * SEC);
    let send = |c: &mut Tested, cmd: &str, args: Value| {
        let frame = json!({"proto": PROTO, "id": "t-1", "cmd": cmd, "args": args});
        let bytes = serde_json::to_vec(&frame).unwrap();
        let (_, out) = c.handle_client(T0 + 181 * SEC, &bytes, || Err(IN_ATTEMPT));
        serde_json::from_slice::<Value>(&out).unwrap()
    };
    let refused = send(&mut c, "ack", json!({"alert_id": "lead_missing:p"}));
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(alert(&c, "lead_missing:p").acked, None);
    let read = send(&mut c, "watch", json!({}));
    assert_eq!(read["ok"], true, "{read}");

    let ack = |c: &mut Tested, id: &str, by: Option<&str>| {
        let a = AckArgs {
            alert_id: id.into(),
            by: by.map(String::from),
        };
        c.ack(T0 + 182 * SEC, a)
    };
    let gone = ack(&mut c, "lead_missing:q", None).unwrap_err();
    assert_eq!(gone.code, ErrorCode::NotFound);
    assert!(ack(&mut c, "lead_missing:p", Some("a\nb")).is_err());
    ack(&mut c, "lead_missing:p", None).unwrap();
    ack(&mut c, "lead_missing:p", Some("other")).unwrap();
    assert_eq!(alert(&c, "lead_missing:p").acked.unwrap().by, "cli");
    let view = c.watch_view(None).unwrap();
    let rules = &view.projects[0].rules;
    let lead = rules.iter().find(|r| r.id == "lead_missing:p").unwrap();
    assert!(lead.acked.is_some());
    done(&dir);
}

fn sent(id: Option<&str>, at_ms: u64) -> PolledAck {
    PolledAck {
        id: id.map(String::from),
        at_ms,
    }
}

#[test]
fn a_poll_of_telegram_acks_only_what_was_told_before_the_message() {
    let (dir, mut c) = watched("poll", json!({}));
    pass(&mut c, T0);
    pass(&mut c, T0 + 180 * SEC);
    let (lead, talk) = ("lead_missing:p", "talk_missing:p");
    // Burning, and told to nobody: the message is about something else.
    c.polled(T0 + 181 * SEC, 7, &[sent(None, T0 + 181 * SEC)])
        .unwrap();
    assert_eq!(alert(&c, lead).acked, None);
    // Nor has a command that failed told anybody.
    settle(&mut c, &mut exits("3", &dir), T0 + 182 * SEC);
    c.polled(T0 + 183 * SEC, 8, &[sent(None, T0 + 183 * SEC)])
        .unwrap();
    assert_eq!(alert(&c, lead).acked, None);
    let mut alarm = exits("0", &dir);
    let first = T0 + 182 * SEC + 15 * MIN;
    settle(&mut c, &mut alarm, first);
    // Sent after the condition began and before the alert was raised and told.
    c.polled(first + SEC, 9, &[sent(None, T0 + MIN)]).unwrap();
    assert_eq!(alert(&c, lead).acked, None);
    c.polled(first + SEC, 9, &[sent(Some(talk), first + SEC)])
        .unwrap();
    assert_eq!(alert(&c, lead).acked, None);
    assert_eq!(alert(&c, talk).acked.unwrap().by, "telegram");
    // What counts is the first call, not the last repeat.
    settle(&mut c, &mut alarm, first + 15 * MIN);
    assert_eq!(told(&c, lead), 3);
    c.polled(first + 16 * MIN, 3, &[sent(None, first + MIN)])
        .unwrap();
    assert!(alert(&c, lead).acked.is_some());
    assert_eq!(c.poll_offset().unwrap(), 9, "the offset never goes back");
    done(&dir);
}

#[test]
fn ack_refuses_an_alert_that_does_not_wait_for_one() {
    let (dir, mut c) = watched("kinds", json!({}));
    staffed(&mut c);
    c.delivery(T0, 3, true).unwrap();
    pass(&mut c, T0);
    let id = "alarm_undelivered:3";
    let a = AckArgs {
        alert_id: id.into(),
        by: None,
    };
    let refused = c.ack(T0 + SEC, a).unwrap_err();
    assert_eq!(refused.code, ErrorCode::InvalidRequest);
    assert!(refused.message.contains("alarm_undelivered"), "{refused:?}");
    c.polled(T0 + 2 * SEC, 1, &[sent(Some(id), T0 + SEC)])
        .unwrap();
    assert_eq!(alert(&c, id).acked, None);
    done(&dir);
}

#[test]
fn no_order_is_missed_while_orders_are_off_or_the_service_drains() {
    let orders = json!([{ "name": "sweep", "cmd": ["node", "x.mjs"], "every_s": 600 }]);
    let dir = folder("off", json!({}), orders);
    let mut c = seen(MemoryStore::new("e", 256), &dir, T0);
    staffed(&mut c);
    let limit = c.opts.orders;
    c.opts.orders = 0;
    pass(&mut c, T0);
    pass(&mut c, T0 + HOUR);
    assert!(burning(&c).is_empty(), "orders off");
    c.opts.orders = limit;
    c.draining = true;
    pass(&mut c, T0 + 2 * HOUR);
    pass(&mut c, T0 + 3 * HOUR);
    assert!(burning(&c).is_empty(), "draining");
    // Counted again from the first pass that may start it.
    c.draining = false;
    pass(&mut c, T0 + 4 * HOUR);
    pass(&mut c, T0 + 4 * HOUR + 21 * MIN);
    assert_eq!(burning(&c), ["order_missed:p:sweep"]);
    done(&dir);
}

#[test]
fn with_herdr_silent_a_lost_record_is_no_lead_and_a_quiet_one_without_a_pane_is() {
    let (dir, mut c) = watched("lost", json!({}));
    staffed(&mut c);
    pass(&mut c, T0);
    let mut lead = c.store.session("s1").unwrap().unwrap();
    lead.lost = true;
    c.store.atomic(|s| s.put_session(&lead)).unwrap();
    pass(&mut c, T0 + MIN);
    pass(&mut c, T0 + 4 * MIN);
    assert_eq!(burning(&c), ["lead_missing:p"]);
    // Without a pane an hour of silence is an idle session, not a gone one.
    let mut talk = c.store.session("s2").unwrap().unwrap();
    talk.info.pane = None;
    talk.last_ms = T0;
    c.store.atomic(|s| s.put_session(&talk)).unwrap();
    pass(&mut c, T0 + HOUR);
    pass(&mut c, T0 + HOUR + 4 * MIN);
    assert_eq!(state(&c, "talk_missing:p"), RuleState::Ok);
    // Marked lost, it is gone.
    talk.lost = true;
    c.store.atomic(|s| s.put_session(&talk)).unwrap();
    pass(&mut c, T0 + HOUR + 5 * MIN);
    pass(&mut c, T0 + HOUR + 9 * MIN);
    assert_eq!(burning(&c), ["lead_missing:p", "talk_missing:p"]);
    done(&dir);
}

/// An item whose step would have started at `at`.
fn would(c: &mut Tested, item: &str, at: u64) {
    add(c, at, item, None);
    let mut all = c.store.flow_items().unwrap().into_iter();
    let row = all.find(|i| i.item == item).unwrap();
    let step = flow::StepRow {
        key: flow::step_key("p", &row),
        project: "p".into(),
        item: Some(item.into()),
        command: "implement".into(),
        run_id: None,
        state: flow::WOULD.into(),
        outcome: None,
        result: None,
        at_ms: at,
        ..Default::default()
    };
    c.store.atomic(|s| s.put_flow_step(&step)).unwrap();
}

#[test]
fn the_items_of_a_project_are_one_alarm_and_a_new_one_ends_its_ack() {
    let (dir, mut c) = watched("group", json!({}));
    staffed(&mut c);
    let mut alarm = exits("0", &dir);
    for i in 1..=7 {
        would(&mut c, &format!("t{i}"), T0 + i * SEC);
    }
    let id = "flow_stalled:p";
    let named = |from: u64| {
        let items: Vec<String> = (from..from + 5)
            .map(|i| format!("t{i} (implement)"))
            .collect();
        format!("waiting for a step: {}", items.join(", "))
    };
    pass(&mut c, T0 + 11 * MIN);
    assert_eq!(burning(&c), [id]);
    assert_eq!(alert(&c, id).since, rfc3339(T0 + SEC));
    assert_eq!(alert(&c, id).message, format!("{} +2", named(1)));
    settle(&mut c, &mut alarm, T0 + 11 * MIN);
    assert_eq!(told(&c, id), 1);
    let ack = AckArgs {
        alert_id: id.into(),
        by: None,
    };
    c.ack(T0 + 12 * MIN, ack).unwrap();

    // One item gone: the rest is the same list, still acked.
    let mut all = c.store.flow_items().unwrap().into_iter();
    let mut t1 = all.find(|i| i.item == "t1").unwrap();
    t1.stage = "review".into();
    c.store.atomic(|s| s.put_flow_item(&t1)).unwrap();
    would(&mut c, "t8", T0 + 12 * MIN);
    pass(&mut c, T0 + 13 * MIN);
    assert!(alert(&c, id).acked.is_some());
    assert_eq!(alert(&c, id).message, format!("{} +1", named(2)));
    assert_eq!(alert(&c, id).since, rfc3339(T0 + 2 * SEC));

    // One more: told again with the next repeat, not before.
    pass(&mut c, T0 + 23 * MIN);
    assert_eq!(alert(&c, id).acked, None);
    assert_eq!(alert(&c, id).message, format!("{} +2", named(2)));
    settle(&mut c, &mut alarm, T0 + 23 * MIN);
    assert_eq!(told(&c, id), 1, "not before 15 min");
    // An `ack` sent before the new list was told is not about it.
    c.polled(T0 + 24 * MIN, 1, &[sent(Some(id), T0 + 24 * MIN)])
        .unwrap();
    assert_eq!(alert(&c, id).acked, None);
    settle(&mut c, &mut alarm, T0 + 26 * MIN);
    assert_eq!(told(&c, id), 2);
    c.polled(T0 + 28 * MIN, 2, &[sent(Some(id), T0 + 27 * MIN)])
        .unwrap();
    assert!(alert(&c, id).acked.is_some());
    done(&dir);
}

#[test]
fn a_new_burn_of_the_watch_is_told_at_once() {
    let (dir, mut c) = watched("again", json!({}));
    session(&mut c, "s2", "talk-x", SessionStatus::Idle);
    let mut alarm = exits("0", &dir);
    let id = "lead_missing:p";
    pass(&mut c, T0);
    pass(&mut c, T0 + 3 * MIN);
    settle(&mut c, &mut alarm, T0 + 3 * MIN);
    assert_eq!(told(&c, id), 1);
    session(&mut c, "s1", "lead-x", SessionStatus::Idle);
    pass(&mut c, T0 + 4 * MIN);
    settle(&mut c, &mut alarm, T0 + 4 * MIN);
    assert!(burning(&c).is_empty());
    session(&mut c, "s1", "lead-x", SessionStatus::Ended);
    pass(&mut c, T0 + 5 * MIN);
    pass(&mut c, T0 + 7 * MIN);
    // 4 min after the last call of this id: its 15 min are of the burn that ended.
    settle(&mut c, &mut alarm, T0 + 7 * MIN);
    assert_eq!(told(&c, id), 1);
    done(&dir);
}

/// Steps the alarm at the fake moment `now` until no command is in flight.
fn settle(c: &mut Tested, alarm: &mut Alarm, now: u64) {
    let end = Instant::now() + Duration::from_secs(20);
    loop {
        alarm.step(c, now, &|m| eprintln!("{m}")).unwrap();
        if alarm.in_flight() == 0 {
            return;
        }
        assert!(Instant::now() < end, "the command never ended");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn exits(code: &str, dir: &Path) -> Alarm {
    let cmd = ["cmd.exe", "/c", "exit", code].map(String::from).to_vec();
    Alarm::new(cmd, dir.join("alarm"), HOUR)
}

fn told<S: Store>(c: &Tested<S>, id: &str) -> u32 {
    alert(c, id).notified.map_or(0, |n| n.count)
}

#[test]
fn with_both_panes_gone_the_alarm_command_repeats_until_the_ack() {
    let (dir, mut c) = watched("gone", json!({}));
    let mut alarm = exits("0", &dir);
    pass(&mut c, T0);
    pass(&mut c, T0 + 180 * SEC);
    assert!(c.watch_panes().unwrap().is_empty());
    let first = T0 + 180 * SEC;
    settle(&mut c, &mut alarm, first);
    let (lead, talk) = ("lead_missing:p", "talk_missing:p");
    assert_eq!((told(&c, lead), told(&c, talk)), (1, 1));
    settle(&mut c, &mut alarm, first + 15 * MIN - SEC);
    assert_eq!(told(&c, lead), 1, "not before 15 min");
    settle(&mut c, &mut alarm, first + 15 * MIN);
    assert_eq!((told(&c, lead), told(&c, talk)), (2, 2));
    let ack = AckArgs {
        alert_id: lead.into(),
        by: None,
    };
    c.ack(first + 16 * MIN, ack).unwrap();
    settle(&mut c, &mut alarm, first + 30 * MIN);
    assert_eq!((told(&c, lead), told(&c, talk)), (2, 3));
    done(&dir);
}

#[test]
fn an_alarm_command_that_fails_is_an_alarm_told_once_an_hour() {
    let (dir, mut c) = watched("undelivered", json!({}));
    let mut alarm = exits("3", &dir);
    pass(&mut c, T0);
    pass(&mut c, T0 + 180 * SEC);
    settle(&mut c, &mut alarm, T0 + 181 * SEC);
    pass(&mut c, T0 + 240 * SEC);
    let id = "alarm_undelivered:3";
    assert!(burning(&c).contains(&id.to_string()), "{:?}", burning(&c));
    let at = T0 + 240 * SEC;
    let line = c.undelivered_line(at, id).unwrap().unwrap();
    let reason = word("other").replace("{code}", "3");
    assert_eq!(reason, reason_of(3, false));
    assert_eq!(line, word("undelivered").replace("{}", &reason));
    assert_eq!(c.undelivered_line(at + HOUR - SEC, id).unwrap(), None);
    assert!(c.undelivered_line(at + HOUR, id).unwrap().is_some());
    // The token is there again.
    c.delivery(at + HOUR, 0, true).unwrap();
    pass(&mut c, at + HOUR + MIN);
    assert!(!burning(&c).contains(&id.to_string()));
    assert_eq!(c.undelivered_line(at + 3 * HOUR, id).unwrap(), None);
    let said = word("said").replace("{said}", word("3"));
    assert_eq!(reason_of(3, true), said.replace("{code}", "3"));
    // Every code `ghorc notify telegram` ends with has its words, and so has a command that did
    // not run.
    for key in ["undelivered", "-1", "2", "3", "4", "5", "said", "other"] {
        assert!(!word(key).is_empty(), "{key}");
    }
    done(&dir);
}
