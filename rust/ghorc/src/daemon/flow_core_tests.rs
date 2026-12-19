use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::*;
use crate::daemon::allow;
use crate::daemon::core::{CoreOptions, NoHost};
use crate::daemon::flow::tests::VIDS;
use crate::daemon::react::tests::Starts;
use crate::daemon::report::tests::{MIN, T0};
use crate::daemon::store_memory::MemoryStore;
use crate::daemon::store_sqlite::SqliteStore;
use crate::hook::paths;

const SEC: u64 = 1_000;
const A: &str = "aaaaaaa1";
const B: &str = "bbbbbbb2";
const M1: &str = "1111111a";
const M2: &str = "2222222b";

type Tested<S = MemoryStore> = Core<S, Starts>;

/// The formula of vids, as text: every program is `node`, which the tools folder has.
fn formula() -> String {
    VIDS.replace("C:/full/path/claude.exe", "node")
}

/// `formula()` with no probe.
fn quiet() -> String {
    let probes = formula()
        .lines()
        .find(|l| l.contains("\"probes\""))
        .unwrap()
        .to_string();
    formula().replace(&probes, r#"  "probes": [],"#)
}

/// A project folder with a `.git` and this flow.
fn folder(name: &str, flow: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ghorc-flow-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join(".claude")).unwrap();
    std::fs::create_dir_all(dir.join(".git")).unwrap();
    write(&dir, flow);
    PathBuf::from(paths::real(&dir.display().to_string()).unwrap().unwrap())
}

fn write(dir: &Path, flow: &str) {
    let text = format!(r#"{{"orders": [], "flow": {flow}}}"#);
    std::fs::write(dir.join(".claude/ghorc.json"), text).unwrap();
}

fn start<S: Store>(store: S, dir: &Path, now: u64) -> Tested<S> {
    let mut c = Core::new(store, Starts, Box::new(NoHost), CoreOptions::default(), now).unwrap();
    c.orders.path = Some(allow::tools());
    c.flow.result_dir = Some(dir.join("results"));
    c
}

/// A core that has seen the project `p` in `dir`, with its orders and flow approved.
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

fn memory(dir: &Path) -> Tested {
    seen(MemoryStore::new("e", 256), dir, T0)
}

fn runs<S: Store>(c: &Tested<S>) -> Vec<RunRow> {
    c.store.query_runs(&RunQuery::ALL).unwrap()
}

fn running<S: Store>(c: &Tested<S>) -> Vec<RunRow> {
    runs(c)
        .into_iter()
        .filter(|r| r.rec.state == RunState::Running)
        .collect()
}

/// Ends the probe that runs, leaving `result` (`None`: no file) where it was told to.
fn end_probe<S: Store>(c: &mut Tested<S>, now: u64, result: Option<&[u8]>) -> String {
    let run = running(c).pop().expect("a probe runs");
    let file = run.result_file.clone().expect("a result file is named");
    if let Some(bytes) = result {
        std::fs::write(&file, bytes).unwrap();
    }
    let id = run.rec.run_id.clone();
    c.finish("p", &id, now, Outcome::Succeeded).unwrap();
    id
}

fn fact<S: Store>(
    c: &mut Tested<S>,
    now: u64,
    branch: &str,
    sha: &str,
    kind: FactKind,
    state: &str,
) {
    let a = FactArgs {
        project: "p".into(),
        branch: branch.into(),
        head_sha: Some(sha.into()),
        kind,
        state: state.into(),
        check: None,
        url: None,
        log_file: None,
        owner_title: None,
        draft: false,
    };
    c.fact(now, a).unwrap();
}

fn add<S: Store>(c: &mut Tested<S>, now: u64, item: &str, stage: Option<&str>) {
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

fn item<S: Store>(c: &Tested<S>, name: &str) -> ItemRow {
    c.store
        .flow_item(&item_id("p", name))
        .unwrap()
        .expect("the item")
}

fn lines<S: Store>(c: &Tested<S>) -> Vec<JournalRow> {
    c.store.flow_journal().unwrap()
}

fn texts<S: Store>(c: &Tested<S>) -> Vec<String> {
    lines(c)
        .into_iter()
        .map(|l| format!("{} {}", l.item, l.text))
        .collect()
}

fn view<S: Store>(c: &mut Tested<S>, now: u64, view: &str, item: Option<&str>) -> Value {
    let a = FlowArgs {
        project: Some("p".into()),
        item: item.map(String::from),
        view: Some(view.into()),
        limit: None,
    };
    c.flow_cmd(now, a).unwrap()
}

fn done(dir: &Path) {
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn the_approval_lists_the_flow_and_a_change_of_it_stops_the_probes() {
    let dir = folder("approve", &formula());
    let mut c = memory(&dir);
    let row = c.store.project("p").unwrap().unwrap();
    assert!(row.flow_hash.is_some());
    let kinds: Vec<String> = (c.store.allowed_rows().unwrap().into_iter())
        .filter(|r| r.kind.starts_with("flow:"))
        .map(|r| r.kind)
        .collect();
    let want = [
        "decider",
        "implement",
        "merge",
        "probe:gitlab",
        "revert",
        "review",
        "steward",
    ];
    let want: Vec<String> = want.iter().map(|k| format!("flow:{k}")).collect();
    assert_eq!(kinds, want);
    let check = view(&mut c, T0, "check", None);
    assert_eq!(
        (check["ok"].as_bool(), check["approved"].as_bool()),
        (Some(true), Some(true))
    );
    // The orders hash names the flow: a change of a command is a change of the list.
    let hash = |c: &mut Tested| {
        let a = OrdersArgs {
            project: Some("p".into()),
        };
        c.orders_cmd(T0, a).unwrap()["list_hash"].clone()
    };
    let before = hash(&mut c);
    let f = formula().replace(r#""timeout_s": 600, "gate""#, r#""timeout_s": 900, "gate""#);
    assert_ne!(f, formula());
    write(&dir, &f);
    c.run_flow(T0).unwrap();
    assert_ne!(hash(&mut c), before);
    let check = view(&mut c, T0, "check", None);
    assert_eq!(check["approved"].as_bool(), Some(false));
    assert!(check["hint"].as_str().unwrap().contains("--expect"));
    assert!(
        runs(&c).is_empty(),
        "a formula not approved as it is starts no probe"
    );
    let status = c.flow_status().unwrap().unwrap();
    assert_eq!(
        status.projects[0].waits.as_deref(),
        Some("not approved as it is")
    );
    // A refused formula is refused whole and says why.
    write(&dir, r#"{ "version": 2 }"#);
    c.run_flow(T0 + 10 * SEC).unwrap();
    let status = c.flow_status().unwrap().unwrap();
    assert!(
        status.projects[0]
            .waits
            .as_deref()
            .unwrap()
            .starts_with("refused:")
    );
    let a = OrdersApproveArgs {
        project: "p".into(),
        expect: None,
    };
    assert!(
        c.orders_approve(T0, a).is_err(),
        "a refused flow is never approved"
    );
    done(&dir);
}

#[test]
fn the_shadow_starts_the_probe_only_and_writes_what_would_start() {
    let dir = folder("shadow", &formula());
    let mut c = memory(&dir);
    c.run_flow(T0).unwrap();
    let probe = running(&c);
    assert_eq!(probe.len(), 1);
    let rec = &probe[0].rec;
    assert_eq!(rec.run_id, format!("flow:p|probe:gitlab:t{}", T0 / 1000));
    assert_eq!(
        (rec.task.as_deref(), rec.timeout_s),
        (Some("flow-probe"), 60)
    );
    assert!(probe[0].pin.is_some(), "the program is pinned");
    let result = json!({ "outcome": "ok",
        "facts": [{"branch": "feat/pkg-1", "head_sha": A, "kind": "ci", "state": "running",
                   "url": "https://ci/1"}],
        "items": [{"item": "pkg-1", "branch": "feat/pkg-1", "label": "artem"}] });
    let id = end_probe(&mut c, T0 + SEC, Some(result.to_string().as_bytes()));
    let file = runs(&c)[0].result_file.clone().unwrap();
    c.run_flow(T0 + 2 * SEC).unwrap();
    assert!(!Path::new(&file).exists(), "a result file is read once");
    let step = c
        .store
        .flow_step(&id.replacen("flow:", "", 1))
        .unwrap()
        .unwrap();
    assert_eq!(
        (step.state.as_str(), step.result.as_deref()),
        (FINISHED, Some("ok"))
    );
    // The fact of the probe is stored as `fact` stores it, without its url.
    let head = c
        .store
        .head(&HeadRow::id("p", "feat/pkg-1"))
        .unwrap()
        .unwrap();
    assert_eq!(
        (head.sha.as_str(), head.ci.as_deref()),
        (A, Some("running"))
    );
    let facts = c.store.facts().unwrap();
    assert_eq!(facts[0].source.as_deref(), Some("probe:gitlab"));
    assert_eq!(facts[0].info.fact.url, None);
    // The item came in, took its head and would start its action; nothing started.
    let it = item(&c, "pkg-1");
    assert_eq!(
        (it.stage.as_str(), it.sha.as_deref(), it.label.as_deref()),
        ("implement", Some(A), Some("artem"))
    );
    let key = format!("p|pkg-1:implement:{A}:1");
    let step = c.store.flow_step(&key).unwrap().unwrap();
    assert_eq!(
        (step.state.as_str(), step.command.as_str()),
        (WOULD, "implement")
    );
    assert_eq!(runs(&c).len(), 1, "only the probe ever ran");
    assert_eq!(
        texts(&c),
        [
            "pkg-1 added".to_string(),
            format!("pkg-1 head {A}"),
            format!("pkg-1 would: implement pkg-1:implement:{A}:1"),
        ]
    );
    assert!(lines(&c).iter().all(|l| l.mode == "shadow" && !l.applied));
    // The key is written once: more passes add nothing.
    for n in 3..6 {
        c.run_flow(T0 + n * 10 * SEC).unwrap();
    }
    assert_eq!(lines(&c).len(), 3);
    // The next probe comes after its time.
    c.run_flow(T0 + 119 * SEC).unwrap();
    assert!(running(&c).is_empty());
    c.run_flow(T0 + 125 * SEC).unwrap();
    assert_eq!(running(&c).len(), 1);
    done(&dir);
}

#[test]
fn a_bad_result_file_brings_nothing() {
    let dir = folder("refused", &formula());
    let mut c = memory(&dir);
    let fact = json!({"branch": "main", "head_sha": M1, "kind": "ci", "state": "failed"});
    let cases: Vec<(Option<Vec<u8>>, &str)> = vec![
        (None, ""),
        (Some(vec![b' '; 20_000]), "longer"),
        (Some(b"{\"outcome\": ".to_vec()), "not a result"),
        (
            Some(
                json!({"outcome": "ok", "extra": 1})
                    .to_string()
                    .into_bytes(),
            ),
            "not a result",
        ),
        (
            Some(
                json!({"outcome": "ok", "facts": [fact], "x": 1})
                    .to_string()
                    .into_bytes(),
            ),
            "not a result",
        ),
    ];
    let mut now = T0;
    for (n, (bytes, said)) in cases.into_iter().enumerate() {
        c.lines.clear();
        c.run_flow(now).unwrap();
        let id = end_probe(&mut c, now + SEC, bytes.as_deref());
        c.run_flow(now + 2 * SEC).unwrap();
        let step = c
            .store
            .flow_step(&id.replacen("flow:", "", 1))
            .unwrap()
            .unwrap();
        assert_eq!(step.outcome.as_deref(), Some("no_result"), "case {n}");
        let row = c.store.project("p").unwrap().unwrap();
        assert_eq!(row.flow_probes["gitlab"].failures, n as u32 + 1);
        if !said.is_empty() {
            assert!(
                c.lines.iter().any(|l| l.contains(said)),
                "case {n}: {:?}",
                c.lines
            );
        }
        now += 120 * SEC;
    }
    assert!(c.store.facts().unwrap().is_empty());
    assert!(c.store.flow_items().unwrap().is_empty());
    done(&dir);
}

#[test]
fn a_probe_taken_out_of_the_formula_is_closed_and_its_file_never_read() {
    let dir = folder("probegone", &formula());
    let mut c = memory(&dir);
    c.run_flow(T0).unwrap();
    let fact = json!({"branch": "feat/x", "head_sha": A, "kind": "ci", "state": "running"});
    let result = json!({"outcome": "ok", "facts": [fact]}).to_string();
    let id = end_probe(&mut c, T0 + SEC, Some(result.as_bytes()));
    let file = runs(&c)[0].result_file.clone().unwrap();
    // The probe leaves the formula before its result is judged.
    write(&dir, &quiet());
    c.run_flow(T0 + 10 * SEC).unwrap();
    let step = c
        .store
        .flow_step(&id.replacen("flow:", "", 1))
        .unwrap()
        .unwrap();
    assert_eq!(
        (step.state.as_str(), step.outcome.as_deref()),
        (FINISHED, Some("gone"))
    );
    assert!(!Path::new(&file).exists(), "the file of a gone probe stays");
    let row = c.store.project("p").unwrap().unwrap();
    assert!(row.flow_probes.is_empty());
    // The same name comes back, approved again: a new run, and the old result is never taken.
    write(&dir, &formula());
    c.load_flows(T0 + 20 * SEC).unwrap();
    let a = OrdersApproveArgs {
        project: "p".into(),
        expect: None,
    };
    c.orders_approve(T0 + 20 * SEC, a).unwrap();
    c.run_flow(T0 + 20 * SEC).unwrap();
    assert!(c.store.facts().unwrap().is_empty());
    assert_eq!(running(&c).len(), 1);
    done(&dir);
}

/// The whole `flow` section goes while a probe runs, and the project has no item: the pass
/// still closes the step and removes its file unread; the same name back starts afresh.
#[test]
fn a_probe_of_a_flow_section_taken_out_is_closed_and_its_file_never_read() {
    let dir = folder("sectiongone", &formula());
    let mut c = memory(&dir);
    c.run_flow(T0).unwrap();
    assert_eq!(running(&c).len(), 1);
    std::fs::write(dir.join(".claude/ghorc.json"), r#"{"orders": []}"#).unwrap();
    c.load_flows(T0 + SEC).unwrap();
    assert!(c.flow_projects().is_empty());
    let fact = json!({"branch": "feat/x", "head_sha": A, "kind": "ci", "state": "running"});
    let result = json!({"outcome": "ok", "facts": [fact]}).to_string();
    let id = end_probe(&mut c, T0 + 2 * SEC, Some(result.as_bytes()));
    let file = runs(&c)[0].result_file.clone().unwrap();
    c.run_flow(T0 + 10 * SEC).unwrap();
    let step = c
        .store
        .flow_step(&id.replacen("flow:", "", 1))
        .unwrap()
        .unwrap();
    assert_eq!(
        (step.state.as_str(), step.outcome.as_deref()),
        (FINISHED, Some("gone"))
    );
    assert!(!Path::new(&file).exists(), "the file of a gone probe stays");
    let row = c.store.project("p").unwrap().unwrap();
    assert!(row.flow_probes.is_empty());
    // The section comes back, approved again: a new run, and the old result is never taken.
    write(&dir, &formula());
    c.load_flows(T0 + 20 * SEC).unwrap();
    let a = OrdersApproveArgs {
        project: "p".into(),
        expect: None,
    };
    c.orders_approve(T0 + 20 * SEC, a).unwrap();
    c.run_flow(T0 + 20 * SEC).unwrap();
    assert!(c.store.facts().unwrap().is_empty());
    let fresh = running(&c);
    assert_eq!(fresh.len(), 1);
    assert_ne!(fresh[0].rec.run_id, id);
    done(&dir);
}

#[test]
fn a_formula_changed_before_the_start_of_a_probe_starts_nothing() {
    let dir = folder("swapped", &formula());
    let mut c = memory(&dir);
    let f = formula().replace(r#""probe"], "every_s""#, r#""probe","x"], "every_s""#);
    assert_ne!(f, formula());
    write(&dir, &f);
    c.run_flow(T0).unwrap();
    assert!(runs(&c).is_empty());
    let row = c.store.project("p").unwrap().unwrap();
    assert!(row.differs.iter().any(|d| d == "flow") || row.flow_probes.is_empty());
    done(&dir);
}

#[test]
fn a_new_head_moves_the_item_back_and_a_late_one_does_not() {
    let dir = folder("sha", &quiet());
    let mut c = memory(&dir);
    c.run_flow(T0).unwrap();
    add(&mut c, T0, "pkg-1", Some("ci"));
    fact(&mut c, T0 + SEC, "feat/pkg-1", A, FactKind::Ci, "running");
    c.run_flow(T0 + SEC).unwrap();
    assert_eq!(item(&c, "pkg-1").sha.as_deref(), Some(A));
    // The first head: the item stays on ci.
    assert_eq!(item(&c, "pkg-1").stage, "ci");
    fact(
        &mut c,
        T0 + 2 * SEC,
        "feat/pkg-1",
        B,
        FactKind::Ci,
        "running",
    );
    c.run_flow(T0 + 2 * SEC).unwrap();
    let it = item(&c, "pkg-1");
    assert_eq!((it.stage.as_str(), it.sha.as_deref()), ("review", Some(B)));
    // A late fact of A changes neither the head nor the item.
    fact(
        &mut c,
        T0 + 3 * SEC,
        "feat/pkg-1",
        A,
        FactKind::Ci,
        "passed",
    );
    c.run_flow(T0 + 3 * SEC).unwrap();
    let it = item(&c, "pkg-1");
    assert_eq!((it.stage.as_str(), it.sha.as_deref()), ("review", Some(B)));
    let key = format!("p|pkg-1:review:{B}:1");
    assert_eq!(c.store.flow_step(&key).unwrap().unwrap().state, WOULD);
    done(&dir);
}

#[test]
fn a_red_main_holds_merges_and_would_revert_after_two_failures() {
    let dir = folder("red", &quiet());
    let mut c = memory(&dir);
    c.run_flow(T0).unwrap();
    fact(&mut c, T0 + SEC, "feat/pkg-1", A, FactKind::Ci, "passed");
    add(&mut c, T0 + SEC, "pkg-1", Some("merge"));
    fact(&mut c, T0 + SEC, "main", M1, FactKind::Ci, "failed");
    c.run_flow(T0 + SEC).unwrap();
    let red = c.store.holds().unwrap().flow.main_red["p"].clone();
    assert_eq!((red.sha.as_str(), red.fails), (M1, 1));
    let it = item(&c, "pkg-1");
    assert_eq!(
        (it.state.as_str(), it.wait_reason.as_deref()),
        (HELD, Some("main_red"))
    );
    assert_eq!(it.held_since_ms, Some(T0 + SEC));
    assert!(
        c.store
            .flow_step(&format!("p|main:{M1}"))
            .unwrap()
            .is_none(),
        "a blink is no red"
    );
    fact(&mut c, T0 + MIN, "main", M1, FactKind::Ci, "failed");
    c.run_flow(T0 + MIN).unwrap();
    let step = c.store.flow_step(&format!("p|main:{M1}")).unwrap().unwrap();
    assert_eq!(
        (step.state.as_str(), step.command.as_str()),
        (WOULD, "revert")
    );
    let status = c.flow_status().unwrap().unwrap();
    assert!(status.projects[0].main_red.is_some());
    // A late pass on the red head turns nothing green; a pass on a newer head does.
    fact(&mut c, T0 + 2 * MIN, "main", M2, FactKind::Ci, "passed");
    c.run_flow(T0 + 2 * MIN).unwrap();
    assert!(c.store.holds().unwrap().flow.main_red.is_empty());
    let it = item(&c, "pkg-1");
    assert_eq!(
        (it.state.as_str(), it.held_since_ms, it.held_ms),
        (ACTIVE, None, 2 * MIN - SEC)
    );
    let key = format!("p|pkg-1:merge:{A}:1");
    assert_eq!(c.store.flow_step(&key).unwrap().unwrap().command, "merge");
    // A late failure of the old head is not a red main.
    fact(&mut c, T0 + 3 * MIN, "main", M1, FactKind::Ci, "failed");
    c.run_flow(T0 + 3 * MIN).unwrap();
    assert!(c.store.holds().unwrap().flow.main_red.is_empty());
    let main: Vec<String> = (lines(&c).into_iter())
        .filter(|l| l.item == "main")
        .map(|l| l.text)
        .collect();
    let want = [
        format!("main is red at {M1}"),
        format!("would: revert main:{M1}"),
        format!("main is green at {M2}"),
    ];
    assert_eq!(main, want);
    done(&dir);
}

#[test]
fn a_retried_pipeline_on_the_red_head_turns_main_green() {
    let dir = folder("retried", &quiet());
    let mut c = memory(&dir);
    c.run_flow(T0).unwrap();
    fact(&mut c, T0 + SEC, "main", M1, FactKind::Ci, "failed");
    c.run_flow(T0 + SEC).unwrap();
    assert_eq!(c.store.holds().unwrap().flow.main_red["p"].sha, M1);
    // The same SHA passes when its pipeline runs again: no new head is needed.
    fact(&mut c, T0 + MIN, "main", M1, FactKind::Ci, "passed");
    c.run_flow(T0 + MIN).unwrap();
    assert!(c.store.holds().unwrap().flow.main_red.is_empty());
    done(&dir);
}

#[test]
fn a_red_main_whose_event_was_missed_is_seen_by_the_pass() {
    let dir = folder("missed", &quiet());
    let mut c = memory(&dir);
    // Before the first pass: its event is behind the cursor and never read as an event.
    fact(&mut c, T0, "main", M1, FactKind::Ci, "failed");
    c.run_flow(T0 + SEC).unwrap();
    let red = c.store.holds().unwrap().flow.main_red["p"].clone();
    assert_eq!((red.sha.as_str(), red.fails), (M1, 1));
    // Passes go on: the level does not count the same failure again.
    c.run_flow(T0 + MIN).unwrap();
    assert_eq!(c.store.holds().unwrap().flow.main_red["p"].fails, 1);
    // A green main whose event is lost heals too: the event is read while the file gives no
    // formula.
    write(&dir, "{\"version\": 2}");
    fact(&mut c, T0 + 2 * MIN, "main", M2, FactKind::Ci, "passed");
    c.run_flow(T0 + 2 * MIN).unwrap();
    assert!(c.store.holds().unwrap().flow.main_red.contains_key("p"));
    write(&dir, &quiet());
    c.run_flow(T0 + 3 * MIN).unwrap();
    assert!(c.store.holds().unwrap().flow.main_red.is_empty());
    done(&dir);
}

/// More events wait than one pass reads: the level sees the red head first, and the event of
/// the same fact, read on the next pass, does not count that failure again.
#[test]
fn one_failure_of_main_counts_once_when_the_level_sees_it_first() {
    let dir = folder("onefail", &quiet());
    let mut c = seen(MemoryStore::new("e", 4 * EVENTS_PER_PASS), &dir, T0);
    c.run_flow(T0).unwrap();
    for _ in 0..=EVENTS_PER_PASS {
        let body = EventBody::DaemonState {
            state: DaemonState::Running,
        };
        c.store.emit(T0, body).unwrap();
    }
    fact(&mut c, T0 + SEC, "main", M1, FactKind::Ci, "failed");
    c.run_flow(T0 + SEC).unwrap();
    assert_eq!(c.store.holds().unwrap().flow.main_red["p"].fails, 1);
    c.run_flow(T0 + MIN).unwrap();
    c.run_flow(T0 + 2 * MIN).unwrap();
    let red = c.store.holds().unwrap().flow.main_red["p"].clone();
    assert_eq!((red.sha.as_str(), red.fails), (M1, 1));
    let step = c.store.flow_step(&format!("p|main:{M1}")).unwrap();
    assert!(step.is_none(), "one failure made main red twice");
    // A second failure of the head, told later, still counts.
    fact(&mut c, T0 + 3 * MIN, "main", M1, FactKind::Ci, "failed");
    c.run_flow(T0 + 3 * MIN).unwrap();
    assert_eq!(c.store.holds().unwrap().flow.main_red["p"].fails, 2);
    done(&dir);
}

#[test]
fn the_diff_says_what_the_lead_did_after_each_would() {
    let dir = folder("diff", &quiet());
    let mut c = memory(&dir);
    c.run_flow(T0).unwrap();
    for (name, sha) in [("pkg-1", A), ("pkg-2", B), ("pkg-3", M1)] {
        fact(
            &mut c,
            T0 + SEC,
            &format!("feat/{name}"),
            sha,
            FactKind::Ci,
            "running",
        );
        add(&mut c, T0 + SEC, name, Some("review"));
    }
    c.run_flow(T0 + SEC).unwrap();
    // The lead's review of pkg-1 came: in the shadow it stands for the result of review.
    fact(
        &mut c,
        T0 + 31 * MIN,
        "feat/pkg-1",
        A,
        FactKind::Review,
        "approved",
    );
    c.run_flow(T0 + 31 * MIN).unwrap();
    assert_eq!(item(&c, "pkg-1").stage, "ci");
    // The owner moved pkg-2.
    let a = FlowEditArgs {
        project: "p".into(),
        op: "set".into(),
        item: Some("pkg-2".into()),
        branch: None,
        label: None,
        stage: Some("merged".into()),
        state: None,
        driver: None,
        mode: None,
        ..FlowEditArgs::default()
    };
    c.flow_edit(T0 + 40 * MIN, a).unwrap();
    let diff = view(&mut c, T0 + 41 * MIN, "diff", None);
    let rows: Vec<(String, String, Value)> = (diff["diff"].as_array().unwrap().iter())
        .map(|r| {
            (
                r["item"].as_str().unwrap().into(),
                r["verdict"].as_str().unwrap().into(),
                r["minutes"].clone(),
            )
        })
        .collect();
    let want = vec![
        ("pkg-1".to_string(), "matched".to_string(), json!(30)),
        ("pkg-2".to_string(), "other".to_string(), json!(39)),
        ("pkg-3".to_string(), "nothing".to_string(), Value::Null),
    ];
    assert_eq!(rows, want);
    // `show` has the steps and the journal of the item.
    let show = view(&mut c, T0 + 41 * MIN, "show", Some("pkg-1"));
    assert_eq!(show["steps"][0]["command"], "review");
    assert!(show["journal"].as_array().unwrap().len() >= 2);
    done(&dir);
}

#[test]
fn an_attempt_may_read_the_flow_and_not_edit_it() {
    let dir = folder("attempt", &quiet());
    let mut c = memory(&dir);
    let attempt = || Err("a process of a running attempt");
    let frame = |cmd: &str, args: Value| {
        let f = json!({ "proto": PROTO, "id": "i", "cmd": cmd, "args": args });
        serde_json::to_vec(&f).unwrap()
    };
    let add = json!({ "project": "p", "op": "add", "item": "pkg-1", "branch": "feat/pkg-1" });
    let (_, answer) = c.handle_client(T0, &frame("flow_edit", add), attempt);
    let answer: Value = serde_json::from_slice(&answer).unwrap();
    let why = answer["error"]["message"].as_str().unwrap();
    assert!(
        why.contains("orders, flow, watch, gates, sweep): flow_edit is refused"),
        "{why}"
    );
    assert!(c.store.flow_items().unwrap().is_empty());
    let (_, answer) = c.handle_client(T0, &frame("flow", json!({ "project": "p" })), attempt);
    let answer: Value = serde_json::from_slice(&answer).unwrap();
    assert_eq!(answer["ok"], true, "{answer}");
    done(&dir);
}

#[test]
fn the_reads_of_the_flow_are_bounded() {
    let dir = folder("bounded", &quiet());
    let mut c = memory(&dir);
    let line = |seq: u64, item: &str, cause: &str| JournalRow {
        seq,
        at_ms: T0,
        project: "p".into(),
        item: item.into(),
        from: "review".into(),
        to: "review".into(),
        cause: cause.into(),
        mode: "shadow".into(),
        applied: false,
        text: String::new(),
    };
    c.store
        .atomic(|s| {
            s.put_flow_line(&line(1, "old", "would:review"))?;
            for n in 0..DIFF_SCAN as u64 {
                s.put_flow_line(&line(n + 2, "other", "wait:head"))?;
            }
            Ok(())
        })
        .unwrap();
    let diff = view(&mut c, T0, "diff", None);
    assert_eq!(diff["diff"], json!([]), "a line older than the scan");
    c.store
        .atomic(|s| {
            for n in 0..REPLY_ITEMS + 1 {
                s.put_flow_item(&ItemRow {
                    project: "p".into(),
                    item: format!("i{n}"),
                    branch: format!("feat/i{n}"),
                    stage: "merged".into(),
                    state: DONE.into(),
                    ..ItemRow::default()
                })?;
            }
            Ok(())
        })
        .unwrap();
    let items = view(&mut c, T0, "items", None);
    assert_eq!(items["items"].as_array().unwrap().len(), REPLY_ITEMS);
    assert_eq!(items["truncated"], json!(true));
    done(&dir);
}

#[test]
fn a_missing_value_of_a_line_waits_and_a_bad_one_asks() {
    let dir = folder("badline", &quiet());
    let mut c = memory(&dir);
    c.run_flow(T0).unwrap();
    // On steward with a head and no cause: the line of steward has `{cause}`, and a cause is
    // set only on entering the stage, so it never comes: the item asks, naming the value.
    fact(&mut c, T0, "feat/pkg-1", A, FactKind::Ci, "running");
    add(&mut c, T0, "pkg-1", Some("steward"));
    c.run_flow(T0 + 10 * SEC).unwrap();
    let it = item(&c, "pkg-1");
    assert_eq!(
        (it.state.as_str(), it.wait_reason.as_deref()),
        (NEEDS_DECISION, Some("no_cause"))
    );
    assert!(c.store.flow_steps().unwrap().is_empty());
    assert!(
        texts(&c).iter().any(|t| t.contains("{cause} has no value")),
        "{:?}",
        texts(&c)
    );
    // On review before the first head: `{sha}` waits for the head, and the head starts it.
    add(&mut c, T0, "pkg-3", Some("review"));
    c.run_flow(T0 + 30 * SEC).unwrap();
    let it = item(&c, "pkg-3");
    assert_eq!(
        (it.state.as_str(), it.wait_reason.as_deref()),
        (WAITING, Some("head"))
    );
    c.run_flow(T0 + 40 * SEC).unwrap();
    assert_eq!(
        lines(&c).iter().filter(|l| l.item == "pkg-3").count(),
        2,
        "a wait is journaled once"
    );
    fact(
        &mut c,
        T0 + 50 * SEC,
        "feat/pkg-3",
        B,
        FactKind::Ci,
        "running",
    );
    c.run_flow(T0 + 50 * SEC).unwrap();
    let it = item(&c, "pkg-3");
    assert_eq!(
        (
            it.state.as_str(),
            it.wait_reason.as_deref(),
            it.sha.as_deref()
        ),
        (ACTIVE, None, Some(B))
    );
    let key = format!("p|pkg-3:review:{B}:1");
    assert_eq!(c.store.flow_step(&key).unwrap().unwrap().state, WOULD);
    // A value that breaks its rule asks: a head that is not hexadecimal.
    add(&mut c, T0, "pkg-4", Some("review"));
    let mut bad = item(&c, "pkg-4");
    bad.sha = Some("not-a-sha".into());
    c.store.atomic(|s| s.put_flow_item(&bad)).unwrap();
    c.run_flow(T0 + 60 * SEC).unwrap();
    let it = item(&c, "pkg-4");
    assert_eq!(
        (it.state.as_str(), it.wait_reason.as_deref()),
        (NEEDS_DECISION, Some("bad_line"))
    );
    // A move by a failed ci gives it its cause.
    add(&mut c, T0, "pkg-2", Some("ci"));
    fact(
        &mut c,
        T0 + 70 * SEC,
        "feat/pkg-2",
        A,
        FactKind::Ci,
        "failed",
    );
    c.run_flow(T0 + 70 * SEC).unwrap();
    let it = item(&c, "pkg-2");
    assert_eq!(
        (it.stage.as_str(), it.cause.as_deref()),
        ("steward", Some("ci_failed"))
    );
    let text = lines(&c).last().unwrap().text.clone();
    assert_eq!(text, format!("would: steward pkg-2:steward:{A}:1"));
    done(&dir);
}

#[test]
fn the_edits_of_the_flow_are_checked_and_journaled() {
    let dir = folder("edit", &formula());
    let mut c = memory(&dir);
    let edit = |op: &str| FlowEditArgs {
        project: "p".into(),
        op: op.into(),
        item: Some("pkg-1".into()),
        branch: Some("feat/pkg-1".into()),
        label: None,
        stage: None,
        state: None,
        driver: None,
        mode: None,
        ..FlowEditArgs::default()
    };
    c.flow_edit(T0, edit("add")).unwrap();
    assert_eq!(
        c.flow_edit(T0, edit("add")).unwrap_err().code,
        ErrorCode::Conflict
    );
    let bad = FlowEditArgs {
        branch: Some("-x".into()),
        item: Some("pkg-2".into()),
        ..edit("add")
    };
    assert_eq!(
        c.flow_edit(T0, bad).unwrap_err().code,
        ErrorCode::InvalidRequest
    );
    let bad = FlowEditArgs {
        stage: Some("nowhere".into()),
        ..edit("set")
    };
    assert_eq!(
        c.flow_edit(T0, bad).unwrap_err().code,
        ErrorCode::InvalidRequest
    );
    let bad = FlowEditArgs {
        state: Some("held".into()),
        ..edit("set")
    };
    assert_eq!(
        c.flow_edit(T0, bad).unwrap_err().code,
        ErrorCode::InvalidRequest
    );
    let set = FlowEditArgs {
        stage: Some("merge".into()),
        ..edit("set")
    };
    c.flow_edit(T0, set).unwrap();
    let drv = FlowEditArgs {
        driver: Some("controller".into()),
        ..edit("driver")
    };
    c.flow_edit(T0, drv).unwrap();
    let it = item(&c, "pkg-1");
    assert_eq!(
        (it.stage.as_str(), it.driver.as_str()),
        ("merge", "controller")
    );
    let act = FlowEditArgs {
        mode: Some("act".into()),
        ..edit("mode")
    };
    let why = c.flow_edit(T0, act).unwrap_err().message;
    assert!(why.contains("flow 2"), "{why}");
    let shadow = FlowEditArgs {
        mode: Some("shadow".into()),
        ..edit("mode")
    };
    c.flow_edit(T0, shadow).unwrap();
    let none = FlowEditArgs {
        project: "q".into(),
        ..edit("set")
    };
    assert_eq!(c.flow_edit(T0, none).unwrap_err().code, ErrorCode::NotFound);
    let causes: Vec<String> = lines(&c).into_iter().map(|l| l.cause).collect();
    assert_eq!(causes, ["owner"; 4]);
    // `status.flow` names the item and the limit; the limit 0 is no pass at all.
    let status = c.flow_status().unwrap().unwrap();
    assert_eq!(
        (
            status.limit,
            status.items.len(),
            status.items[0].item.as_str()
        ),
        (1, 1, "pkg-1")
    );
    c.opts.flow = 0;
    c.run_flow(T0 + MIN).unwrap();
    assert!(runs(&c).is_empty());
    let (lo, hi) = crate::daemon::core::limit_range("flow", 1, 1);
    assert_eq!((lo, hi), (0, 2), "2 is act");
    done(&dir);
}

#[test]
fn a_restart_at_each_step_state_neither_repeats_nor_loses_it() {
    let dir = folder("restart", &formula());
    let db = dir.join("ghorc.db");
    let open = |now| SqliteStore::open(&db, 256, now).unwrap();
    let key_at = |t: u64| format!("p|probe:gitlab:t{}", t / 1000);
    let mut c = seen(open(T0), &dir, T0);
    c.run_flow(T0).unwrap();
    fact(&mut c, T0 + SEC, "feat/pkg-1", A, FactKind::Ci, "passed");
    add(&mut c, T0 + SEC, "pkg-1", Some("merge"));
    c.run_flow(T0 + SEC).unwrap();
    let would = format!("p|pkg-1:merge:{A}:1");
    assert_eq!(c.store.flow_step(&would).unwrap().unwrap().state, WOULD);
    // Finished while the service was away: judged after the restart, once.
    let item_json = json!({"item": "pkg-1", "branch": "feat/pkg-1", "outcome": "merged"});
    let result = json!({"outcome": "ok", "items": [item_json]}).to_string();
    end_probe(&mut c, T0 + 2 * SEC, Some(result.as_bytes()));
    drop(c);
    let mut c = start(open(T0 + MIN), &dir, T0 + MIN);
    c.run_flow(T0 + MIN).unwrap();
    assert_eq!(
        c.store.flow_step(&key_at(T0)).unwrap().unwrap().state,
        FINISHED
    );
    let it = item(&c, "pkg-1");
    assert_eq!((it.stage.as_str(), it.state.as_str()), ("merged", DONE));
    // Submitted when the service stopped: its run is judged, and nothing starts again.
    c.run_flow(T0 + 125 * SEC).unwrap();
    assert_eq!(runs(&c).len(), 2);
    drop(c);
    let mut c = start(open(T0 + 130 * SEC), &dir, T0 + 130 * SEC);
    for n in 0..3 {
        c.run_flow(T0 + (130 + 10 * n) * SEC).unwrap();
    }
    assert_eq!(runs(&c).len(), 2, "a run that went is not started again");
    let step = c.store.flow_step(&key_at(T0 + 125 * SEC)).unwrap().unwrap();
    if running(&c).is_empty() {
        assert_eq!(step.state, FINISHED);
    } else {
        assert_eq!(step.state, SUBMITTED);
        end_probe(&mut c, T0 + 160 * SEC, None);
    }
    // Written and not submitted, as a crash between the two leaves it: submitted once, with
    // the run id of its key.
    let key = key_at(T0 + 250 * SEC);
    let id = run_id_of(&key);
    let step = StepRow {
        key: key.clone(),
        project: "p".into(),
        command: "gitlab".into(),
        run_id: Some(id.clone()),
        state: INTENDED.into(),
        at_ms: T0 + 250 * SEC,
        ..StepRow::default()
    };
    let mut row = c.store.project("p").unwrap().unwrap();
    let entry = row.flow_probes.entry("gitlab".into()).or_default();
    (entry.last_ms, entry.step) = (T0 + 250 * SEC, Some(key.clone()));
    c.store
        .atomic(|s| {
            s.put_flow_step(&step)?;
            s.put_project(&row)
        })
        .unwrap();
    drop(c);
    let mut c = start(open(T0 + 251 * SEC), &dir, T0 + 251 * SEC);
    c.run_flow(T0 + 251 * SEC).unwrap();
    assert_eq!(c.store.flow_step(&key).unwrap().unwrap().state, SUBMITTED);
    let ids: Vec<String> = runs(&c).into_iter().map(|r| r.rec.run_id).collect();
    assert_eq!((ids.len(), ids.contains(&id)), (3, true));
    let n = lines(&c).len();
    drop(c);
    let mut c = start(open(T0 + 300 * SEC), &dir, T0 + 300 * SEC);
    c.run_flow(T0 + 300 * SEC).unwrap();
    assert_eq!(runs(&c).len(), 3);
    assert_eq!(lines(&c).len(), n, "a restart repeats no line");
    done(&dir);
}

#[test]
fn a_database_of_2_2_1_opens_and_gets_the_tables_of_the_flow() {
    let dir = folder("rollback", &formula());
    let db = dir.join("ghorc.db");
    let open = |now| SqliteStore::open(&db, 256, now).unwrap();
    let mut c = seen(open(T0), &dir, T0);
    add(&mut c, T0, "pkg-1", None);
    drop(c);
    // As 2.2.1 left it: the same schema, without the tables of the flow.
    let conn = rusqlite::Connection::open(&db).unwrap();
    for t in [
        "flow_items",
        "flow_steps",
        "flow_journal",
        "flow_cards",
        "flow_claims",
    ] {
        conn.execute(&format!("DROP TABLE {t}"), []).unwrap();
    }
    drop(conn);
    let c = start(open(T0 + SEC), &dir, T0 + SEC);
    assert!(c.store.flow_items().unwrap().is_empty());
    assert!(c.store.flow_claims().unwrap().is_empty());
    assert!(c.store.flow_cards().unwrap().is_empty());
    // A row 2.3 wrote keeps every field 2.2.1 reads: the new ones are optional.
    let row = c.store.project("p").unwrap().unwrap();
    let mut v = serde_json::to_value(&row).unwrap();
    for k in ["flow_hash", "flow_mode", "flow_probes"] {
        v.as_object_mut().unwrap().remove(k);
    }
    let back: ProjectRow = serde_json::from_value(v).unwrap();
    assert_eq!(back.root, row.root);
    done(&dir);
}
