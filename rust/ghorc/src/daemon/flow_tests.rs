use serde_json::json;

use super::*;

/// The formula of vids of the plan (section 1.4), as text: `json!` would sort the stages.
pub(in crate::daemon) const VIDS: &str = r#"{ "version": 1, "main": "main", "driver": "lead",
  "decider": "decider", "on_main_red": "revert",
  "commands": {
    "implement": {"cmd": ["node","scripts/wf/flow.mjs","implement","{item}","{branch}","{attempt}"], "uses": ["claude"], "timeout_s": 7200},
    "review":    {"cmd": ["node","scripts/wf/flow.mjs","review","{item}","{branch}","{sha}"], "uses": ["claude"], "timeout_s": 3600},
    "merge":     {"cmd": ["node","scripts/wf/flow.mjs","merge","{item}","{branch}","{sha}"], "timeout_s": 600, "gate": "main_green", "once": true},
    "steward":   {"cmd": ["node","scripts/wf/flow.mjs","steward","{item}","{branch}","{sha}","{cause}"], "uses": ["claude"], "timeout_s": 3600},
    "revert":    {"cmd": ["node","scripts/wf/flow.mjs","revert-main","{sha}"], "timeout_s": 600, "once": true},
    "decider":   {"cmd": ["C:/full/path/claude.exe","-p","--model","opus"], "stdin": "card", "uses": ["claude"], "timeout_s": 900} },
  "probes": [{"name": "gitlab", "cmd": ["node","scripts/wf/flow.mjs","probe"], "every_s": 120, "timeout_s": 60}],
  "stages": {
    "implement": {"run": "implement", "claim": true, "needs_push": true, "on": [{"result": "done", "to": "review"}]},
    "review": {"run": "review", "per_sha": true, "on": [
        {"result": "approved", "to": "ci"},
        {"result": "changes_requested", "to": "implement", "max_rounds": 2}]},
    "ci": {"timeout_s": 5400, "on": [
        {"fact": "ci", "state": "passed", "to": "merge"},
        {"fact": "ci", "state": "failed", "to": "steward", "max_rounds": 3}]},
    "merge": {"run": "merge", "on": [{"result": "merged", "to": "merged"}, {"result": "conflict", "to": "steward", "max_rounds": 2}]},
    "steward": {"run": "steward", "needs_push": true, "on": [{"result": "fixed", "to": "review"}, {"result": "gave_up", "to": "needs_decision"}]},
    "merged": {"final": true} } }"#;

/// `VIDS` as a value, for the checks that do not need the order of the stages.
pub(in crate::daemon) fn vids() -> Value {
    serde_json::from_str(VIDS).unwrap()
}

fn parse(flow: &Value) -> Result<Option<Formula>, String> {
    parse_text(&json!({ "orders": [], "flow": flow }).to_string())
}

fn refused(flow: Value) -> String {
    parse(&flow).expect_err("refused")
}

/// `vids` with `edit` applied to its JSON.
fn with(edit: impl FnOnce(&mut Value)) -> Value {
    let mut v = vids();
    edit(&mut v);
    v
}

#[test]
fn the_formula_of_vids_is_read_in_the_order_of_its_file() {
    let f = vids_formula();
    let names: Vec<&str> = f.stages.iter().map(|s| s.name.as_str()).collect();
    assert_eq!(
        names,
        ["implement", "review", "ci", "merge", "steward", "merged"]
    );
    assert_eq!(f.entry(), "implement");
    assert_eq!(f.driver, Driver::Lead);
    let merge = f.command("merge").unwrap();
    assert!(merge.once && merge.gate_main_green && !merge.uses_claude);
    assert!(f.command("decider").unwrap().stdin_card);
    let steward = f.stage("steward").unwrap();
    assert!(steward.needs_push && steward.retries == 2);
    assert!(f.stage("implement").unwrap().claim);
    assert_eq!(
        f.stage("ci").unwrap().on[1].cond,
        Cond::Fact(FactKind::Ci, "failed".into())
    );
    assert_eq!(f.probes[0].every_s, 120);
}

#[test]
fn a_file_without_flow_has_none_and_the_same_formula_hashes_the_same() {
    assert_eq!(parse_text(r#"{"orders": []}"#), Ok(None));
    let (a, b) = (
        parse(&vids()).unwrap().unwrap(),
        parse(&vids()).unwrap().unwrap(),
    );
    assert_eq!(a.canonical(), b.canonical());
    let other = parse(&with(|v| v["commands"]["merge"]["timeout_s"] = json!(601)));
    assert_ne!(a.canonical(), other.unwrap().unwrap().canonical());
}

#[test]
fn unknown_fields_and_words_are_refused_whole() {
    let cases: Vec<(Value, &str)> = vec![
        (with(|v| v["extra"] = json!(1)), "unknown field"),
        (
            with(|v| v["commands"]["merge"]["shell"] = json!(true)),
            "unknown field",
        ),
        (
            with(|v| v["stages"]["ci"]["when"] = json!("x")),
            "unknown field",
        ),
        (
            with(|v| v["stages"]["ci"]["on"][0]["if"] = json!("x")),
            "unknown field",
        ),
        (
            with(|v| v["probes"][0]["at"] = json!("10:00")),
            "unknown field",
        ),
        (with(|v| v["version"] = json!(2)), "version"),
        (with(|v| v["driver"] = json!("owner")), "driver"),
        (with(|v| v["main"] = json!("-main")), "main"),
        (
            with(|v| v["commands"]["merge"]["uses"] = json!(["git"])),
            "uses",
        ),
        (
            with(|v| v["commands"]["merge"]["slot"] = json!("huge")),
            "slot",
        ),
        (
            with(|v| v["commands"]["merge"]["gate"] = json!("always")),
            "gate",
        ),
        (
            with(|v| v["commands"]["merge"]["stdin"] = json!("card")),
            "decider only",
        ),
        (
            with(|v| v["commands"]["merge"]["timeout_s"] = json!(59)),
            "timeout_s",
        ),
        (
            with(|v| v["commands"]["merge"]["timeout_s"] = json!(14_401)),
            "timeout_s",
        ),
        (
            with(|v| v["commands"]["merge"]["cmd"] = json!([])),
            "non-empty",
        ),
        (
            with(|v| v["commands"]["Merge!"] = json!({"cmd": ["x"], "timeout_s": 60})),
            "a name",
        ),
        (with(|v| v["decider"] = json!("review")), "decider"),
        (with(|v| v["decider"] = json!("nobody")), "decider"),
        (with(|v| v["on_main_red"] = json!("decider")), "on_main_red"),
        (
            with(|v| v["commands"]["revert"]["paid"] = json!(true)),
            "on_main_red: command revert is paid",
        ),
        (
            with(|v| v["commands"]["decider"]["paid"] = json!(true)),
            "decider: command decider is paid",
        ),
        (with(|v| v["probes"][0]["every_s"] = json!(59)), "every_s"),
        (
            with(|v| v["probes"][0]["timeout_s"] = json!(601)),
            "timeout_s",
        ),
        (
            with(|v| v["probes"][0]["cmd"] = json!(["node", "{item}"])),
            "no placeholder",
        ),
        (
            with(|v| v["stages"]["ci"]["run"] = json!("nothing")),
            "no command",
        ),
        (
            with(|v| v["stages"]["ci"]["run"] = json!("decider")),
            "decider is no action",
        ),
        (
            with(|v| v["stages"]["ci"]["claim"] = json!(true)),
            "need run",
        ),
        (with(|v| v["stages"]["ci"]["retries"] = json!(6)), "retries"),
        (
            with(|v| v["stages"]["ci"]["timeout_s"] = json!(10)),
            "timeout_s",
        ),
        (
            with(|v| v["stages"]["ci"]["on"][0]["to"] = json!("nowhere")),
            "no stage",
        ),
        (
            with(|v| v["stages"]["ci"]["on"][0]["state"] = json!("green")),
            "no state",
        ),
        (
            with(|v| v["stages"]["ci"]["on"][0]["fact"] = json!("deploy")),
            "ci or review",
        ),
        (
            with(|v| v["stages"]["ci"]["on"][0]["result"] = json!("x")),
            "exactly",
        ),
        (
            with(|v| v["stages"]["ci"]["on"][0] = json!({"result": "ok", "to": "merge"})),
            "needs run",
        ),
        (
            with(|v| v["stages"]["review"]["on"][0]["result"] = json!("Bad Word")),
            "result is",
        ),
        (
            with(|v| v["stages"]["review"]["on"][1]["max_rounds"] = json!(0)),
            "max_rounds",
        ),
        (
            with(|v| v["stages"]["merged"]["run"] = json!("merge")),
            "final",
        ),
        (with(|v| v["stages"]["merged"] = json!({})), "no final"),
        (
            with(|v| v["stages"]["needs_decision"] = json!({})),
            "needs_decision",
        ),
        (
            with(|v| v["stages"]["ci"]["on_fail"] = json!("nowhere")),
            "no stage",
        ),
        (with(|v| v["start"] = json!("merged")), "start"),
        (with(|v| v["stages"] = json!({})), "no stages"),
    ];
    for (flow, said) in cases {
        let why = refused(flow);
        assert!(why.contains(said), "{why} lacks {said}");
    }
}

#[test]
fn the_bounds_of_the_formula_are_refused() {
    let many = |n: usize, make: &dyn Fn(usize) -> (String, Value)| {
        Value::Object((0..n).map(make).collect())
    };
    let cmds = many(17, &|i| {
        (format!("c{i}"), json!({"cmd": ["x"], "timeout_s": 60}))
    });
    assert!(refused(with(|v| v["commands"] = cmds)).contains("more than 16 commands"));
    let stages = many(17, &|i| (format!("s{i}"), json!({"final": i == 0})));
    let mut v = vids();
    v["stages"] = stages;
    v["start"] = json!("s1");
    assert!(refused(v).contains("more than 16 stages"));
    let moves: Vec<Value> = (0..9)
        .map(|i| json!({"result": format!("w{i}"), "to": "review"}))
        .collect();
    let why = refused(with(|v| v["stages"]["merge"]["on"] = json!(moves)));
    assert!(why.contains("more than 8 moves"), "{why}");
    let probes: Vec<Value> = (0..5)
        .map(|i| json!({"name": format!("p{i}"), "cmd": ["x"], "every_s": 60, "timeout_s": 1}))
        .collect();
    assert!(refused(with(|v| v["probes"] = json!(probes))).contains("more than 4 probes"));
    let twice = vec![vids()["probes"][0].clone(), vids()["probes"][0].clone()];
    assert!(refused(with(|v| v["probes"] = json!(twice))).contains("twice"));
    let long = vec!["x".repeat(1001)];
    let why = refused(with(|v| v["commands"]["merge"]["cmd"] = json!(long)));
    assert!(why.contains("longer than 1000"), "{why}");
}

#[test]
fn a_name_given_twice_and_a_file_too_long_are_refused() {
    let text = r#"{"flow": {"version": 1, "main": "main", "commands": {"a": {"cmd": ["x"], "timeout_s": 60},
        "a": {"cmd": ["y"], "timeout_s": 60}}, "stages": {"s": {"final": true}}}}"#;
    assert!(parse_text(text).unwrap_err().contains("given twice"));
    let text = r#"{"flow": {"version": 1, "main": "main", "commands": {}, "stages":
        {"s": {"on": [{"fact": "ci", "state": "passed", "to": "e"}]}, "s": {"final": true}}}}"#;
    assert!(parse_text(text).unwrap_err().contains("given twice"));
    let mut big = vids();
    big["pad"] = json!("x".repeat(70_000));
    let text = json!({ "flow": big }).to_string();
    assert!(parse_text(&text).unwrap_err().contains("longer than"));
    assert!(
        parse_text(r#"{"flow": 7}"#)
            .unwrap_err()
            .starts_with("flow:")
    );
}

#[test]
fn a_placeholder_is_a_whole_argument_of_a_closed_set() {
    for arg in ["x{item}", "{item}y", "{items}", "{", "}", "{{item}}"] {
        let why = refused(with(|v| v["commands"]["merge"]["cmd"][4] = json!(arg)));
        assert!(why.contains("whole argument"), "{arg}: {why}");
    }
    let why = refused(with(|v| v["commands"]["merge"]["cmd"][0] = json!("{item}")));
    assert!(why.contains("never a placeholder"), "{why}");
}

#[test]
fn substitutions_check_every_value() {
    let cmd: Vec<String> = [
        "git",
        "{item}",
        "{branch}",
        "{sha}",
        "{stage}",
        "{attempt}",
        "{cause}",
    ]
    .map(String::from)
    .to_vec();
    let good = Vars {
        item: Some("pkg-1"),
        branch: Some("feat/x"),
        sha: Some("abcdef1"),
        stage: Some("steward"),
        attempt: Some(2),
        cause: Some("ci_failed"),
    };
    assert_eq!(
        substitute(&cmd, &good).unwrap(),
        [
            "git",
            "pkg-1",
            "feat/x",
            "abcdef1",
            "steward",
            "2",
            "ci_failed"
        ]
    );
    let bad = |edit: &dyn Fn(&mut Vars<'static>)| {
        let mut v = Vars {
            item: Some("pkg-1"),
            branch: Some("feat/x"),
            sha: Some("abcdef1"),
            stage: Some("steward"),
            attempt: Some(2),
            cause: Some("conflict"),
        };
        edit(&mut v);
        substitute(&cmd, &v).unwrap_err()
    };
    assert!(bad(&|v| v.branch = Some("-rf")).contains("branch"));
    assert!(bad(&|v| v.branch = Some("a..b")).contains("branch"));
    assert!(bad(&|v| v.sha = Some("xyz1234")).contains("hexadecimal"));
    assert!(bad(&|v| v.sha = Some("abc")).contains("hexadecimal"));
    assert!(bad(&|v| v.sha = None).contains("no value"));
    assert!(bad(&|v| v.item = Some("a b")).contains("item"));
    assert!(bad(&|v| v.item = Some("--x;rm")).contains("item"));
    assert!(bad(&|v| v.cause = Some("other")).contains("cause is one of"));
    assert!(bad(&|v| v.cause = None).contains("no value"));
    // An argument with no placeholder is taken as it is.
    let plain = ["node".to_string(), "-x".to_string()];
    assert_eq!(substitute(&plain, &Vars::default()).unwrap(), plain);
}

#[test]
fn a_cause_word_comes_from_a_closed_set() {
    assert_eq!(cause_word("fact:ci:failed"), Some("ci_failed"));
    assert_eq!(cause_word("result:conflict"), Some("conflict"));
    assert_eq!(cause_word("observed:conflict"), Some("conflict"));
    assert_eq!(cause_word("result:merged"), None);
}

fn probe_result() -> Value {
    json!({ "outcome": "ok",
        "facts": [{"branch": "main", "head_sha": "abcdef12", "kind": "ci", "state": "failed", "url": "https://x"}],
        "items": [{"item": "pkg-1", "branch": "feat/pkg-1", "label": "artem", "outcome": "merged"}] })
}

#[test]
fn the_result_of_a_probe_is_read_strictly() {
    let bytes = probe_result().to_string().into_bytes();
    let r = check_result(&bytes, true).unwrap();
    assert_eq!(
        (r.outcome.as_str(), r.facts.len(), r.items.len()),
        ("ok", 1, 1)
    );
    // With a BOM too.
    let mut bom = "\u{feff}".as_bytes().to_vec();
    bom.extend(&bytes);
    assert!(check_result(&bom, true).is_ok());
    // Facts and items of anything but a probe are refused whole.
    assert!(
        check_result(&bytes, false)
            .unwrap_err()
            .contains("from a probe only")
    );
    let only = json!({"outcome": "done", "head_sha": "abcdef1", "note": "ok"}).to_string();
    assert!(check_result(only.as_bytes(), false).is_ok());
}

#[test]
fn a_bad_result_file_is_refused() {
    let refuse = |v: Value| check_result(v.to_string().as_bytes(), true).unwrap_err();
    assert!(refuse(json!({"outcome": "ok", "extra": 1})).contains("not a result"));
    assert!(refuse(json!({"outcome": "Done!"})).contains("outcome"));
    assert!(refuse(json!({"outcome": "ok", "head_sha": "zz"})).contains("head_sha"));
    assert!(refuse(json!({"outcome": "ok", "note": "x".repeat(1001)})).contains("note"));
    assert!(refuse(json!({"outcome": "ok", "decision": "rm -rf"})).contains("decision"));
    let mut v = probe_result();
    v["facts"][0]["state"] = json!("green");
    assert!(refuse(v).contains("fact #0"));
    let mut v = probe_result();
    v["facts"][0]["branch"] = json!("-x");
    assert!(refuse(v).contains("fact #0"));
    let mut v = probe_result();
    v["facts"][0]["path"] = json!("C:/x");
    assert!(refuse(v).contains("not a result"));
    let mut v = probe_result();
    v["items"][0]["label"] = json!("a label");
    assert!(refuse(v).contains("item #0"));
    let facts: Vec<Value> = (0..33)
        .map(|_| probe_result()["facts"][0].clone())
        .collect();
    assert!(refuse(json!({"outcome": "ok", "facts": facts})).contains("more than 32"));
    let items: Vec<Value> = (0..17)
        .map(|_| probe_result()["items"][0].clone())
        .collect();
    assert!(refuse(json!({"outcome": "ok", "items": items})).contains("more than 16"));
    assert!(
        check_result(b"{not json", true)
            .unwrap_err()
            .contains("not a result")
    );
    assert!(
        check_result(&[0xff, 0xfe], true)
            .unwrap_err()
            .contains("UTF-8")
    );
    let big = vec![b' '; RESULT_MAX_BYTES as usize + 1];
    assert!(check_result(&big, true).unwrap_err().contains("longer"));
    assert_eq!(
        check_result(b"[]", true).unwrap_err(),
        "not a result: line 1"
    );
}

#[test]
fn a_result_file_is_read_once_only_as_a_plain_file_of_its_size() {
    let dir = std::env::temp_dir().join(format!("ghorc-result-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("r.json");
    assert_eq!(read_result(&file), ReadResult::Missing);
    std::fs::write(&file, b"{}").unwrap();
    assert_eq!(read_result(&file), ReadResult::Read(b"{}".to_vec()));
    std::fs::write(&file, vec![b' '; RESULT_MAX_BYTES as usize + 1]).unwrap();
    assert!(matches!(read_result(&file), ReadResult::Refused(w) if w.contains("longer")));
    let sub = dir.join("folder.json");
    std::fs::create_dir_all(&sub).unwrap();
    assert!(matches!(read_result(&sub), ReadResult::Refused(w) if w.contains("plain")));
    // A link is opened itself, never followed (where this account may make one).
    std::fs::write(&file, b"{}").unwrap();
    let link = dir.join("link.json");
    if std::os::windows::fs::symlink_file(&file, &link).is_ok() {
        assert!(matches!(read_result(&link), ReadResult::Refused(w) if w.contains("plain")));
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_run_id_of_a_long_key_is_cut_and_stays_one() {
    let key = format!("p|{}:review:abcdef1:1", "x".repeat(40));
    assert_eq!(run_id_of(&key), format!("flow:{key}"));
    let long_a = format!("{}|item:review:{}:1", "p".repeat(100), "a".repeat(40));
    let long_b = format!("{}|item:review:{}:2", "p".repeat(100), "a".repeat(40));
    let (a, b) = (run_id_of(&long_a), run_id_of(&long_b));
    assert!(a.len() <= crate::proto::defaults::RUN_ID_MAX_BYTES && a.starts_with("flow:"));
    assert_ne!(a, b);
    assert_eq!(a, run_id_of(&long_a));
}

#[test]
fn the_key_names_item_stage_head_and_attempt() {
    let mut item = ItemRow {
        item: "pkg".into(),
        stage: "review".into(),
        attempt: 1,
        ..ItemRow::default()
    };
    assert_eq!(step_key("p", &item), "p|pkg:review:-:1");
    item.sha = Some("abcdef1".into());
    item.attempt = 2;
    assert_eq!(step_key("p", &item), "p|pkg:review:abcdef1:2");
}

/// The formula of vids, checked.
pub(in crate::daemon) fn vids_formula() -> Formula {
    parse_text(&format!(r#"{{"flow": {VIDS}}}"#))
        .unwrap()
        .unwrap()
}
