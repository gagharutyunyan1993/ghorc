// P3–P5 against 1.1.x (plan, section 6: U). The parity table is `testdata/cmd-parity.json`
// (`tests/v2/cmd-parity-gen.cjs`): for each command and quoting it holds the 1.1.x answer of the
// built-in subagent deny (`p3`, with `hc send` always denied, O5), of the default heavy list
// (`dh`) and of `git-guard` `decide` (`git`).

use serde_json::{Value, json};

use super::*;
use crate::hook::Decision;
use crate::hook::config::{Config, HeavySet};

const PARITY: &str = include_str!("testdata/cmd-parity.json");

fn cfg(raw: Value, invalid: Option<&str>) -> Config {
    Config {
        root: std::env::temp_dir(),
        invalid: invalid.map(String::from),
        heavy: HeavySet::new(&raw),
        raw,
        agent_guard: false,
    }
}

fn read(c: &str, ps: bool) -> Command {
    Command::read(c, ps)
}

fn main_list() -> Vec<String> {
    vec!["main".into(), "master".into()]
}

fn rule_name(r: Option<GitRule>) -> Option<&'static str> {
    r.map(|r| match r {
        GitRule::NoVerify => "noVerify",
        GitRule::Force => "force",
        GitRule::Protected => "protected",
        GitRule::NoBranch => "noBranch",
        GitRule::Config => "config",
    })
}

/// The first git rule of a command (the reason is `git_reason` of it).
fn git_rule_of(c: &Command, list: &[String]) -> Option<GitRule> {
    c.readings().find_map(|v| {
        let t = words(v);
        let first = t.first()?.to_ascii_lowercase();
        if first != "git" && first != "git.exe" {
            return None;
        }
        git_rule(&t[1..], list)
    })
}

#[test]
fn parity_with_heavy_check_guard_and_git_guard() {
    let data: Value = serde_json::from_str(PARITY).unwrap();
    let mut bad = Vec::new();
    let mut n = [0usize; 3];
    for case in data["cases"].as_array().unwrap() {
        let c = case["c"].as_str().unwrap();
        let ps = case["ps"].as_bool().unwrap();
        let cmd = read(c, ps);
        if let Some(want) = case["p3"].as_bool() {
            n[0] += 1;
            if agent_start(&cmd).is_some() != want {
                bad.push(format!("p3 {want} ps={ps}: {c:?}"));
            }
        }
        n[1] += 1;
        let dh = cmd
            .readings()
            .any(|v| DEFAULT_HEAVY.iter().any(|re| re.at_start(v)));
        if dh != case["dh"].as_bool().unwrap() {
            bad.push(format!("dh ps={ps}: {c:?}"));
        }
        n[2] += 1;
        let got = rule_name(git_rule_of(&cmd, &main_list()));
        if got.is_some() {
            assert!(may_be_git(c), "the pre-check misses {c:?}");
        }
        if got != case["git"].as_str() {
            bad.push(format!("git {got:?} vs {} ps={ps}: {c:?}", case["git"]));
        }
        // the reason is the one of the rule, and git() is git_rule_of
        assert_eq!(
            git(&cmd, &main_list()),
            git_rule_of(&cmd, &main_list()).map(|r| git_reason(r, &main_list()))
        );
    }
    assert!(n[0] > 3000, "{n:?}");
    assert!(
        bad.is_empty(),
        "{} differences, first: {:#?}",
        bad.len(),
        &bad[..bad.len().min(20)]
    );
}

#[test]
fn p3_new_and_kept_forms() {
    let deny = [
        "hc send t5 done",
        "hc.exe --json send t5 x",
        "timeout 5 hc send t5 run",
        "ghorc submit job.json",
        "ghorc.exe --json cancel r1",
        "/opt/bin/ghorc drain",
        "bash -c \"ghorc daemon\"",
        "ghorc expect --pane p --cwd C:/w --title t",
        "ghorc.exe set_screen --args a.json",
        "ghorc config set screen_act 0",
        "ghorc order run vids sweep",
        "ghorc orders approve vids",
        "ghorc alarm test --project vids",
        "ghorc ack lead_missing:vids",
        "ghorc.exe --json alarm_test --project vids",
        "ghorc.exe --json orders_approve --project vids",
        "ghorc flow add vids pkg-1 --branch feat/pkg-1",
        "ghorc.exe --json flow_edit --args e.json",
        "ghorc reports --take",
        "ghorc.exe --json reports --project demo --take",
        "ghorc reports --args t.json",
        "ghorc wake done --outcome act --reason x",
        "ghorc wake_done --args w.json",
        "ghorc clear --probe",
        "ghorc.exe --json clear --storm a1",
        "ghorc fact --project p --branch b --kind ci --state failed",
        "ghorc.exe fact --args f.json",
        "bash -c \"ghorc reports --take\"",
        "ghorc.exe config --json set trust_roots C:\\w",
        "herdr tab create --label x",
        "tmux new-window claude",
        "start warp://action/new_tab?path=x",
        "claude -p hi",
    ];
    let ok = [
        "hc ls",
        "ghorc run --slot heavy -- npm test",
        "ghorc status",
        "ghorc config",
        "ghorc config --json",
        "ghorc screen classify s.txt",
        "ghorc report --state done --text r.md",
        "ghorc.exe report --state blocked --text \"reports --take\"",
        "ghorc reports",
        "ghorc reports --project demo --json",
        "ghorc fact show 1",
        "ghorc.exe --json fact show 1",
        "echo ghorc submit",
        "git submit",
        // O13: the worker forms are gone with the tabs
        "node scripts/worker.cjs spawn --name a1",
        "echo x > /tmp/ghorc-u/workers/a.json",
    ];
    for ps in [false, true] {
        for c in deny {
            assert!(agent_start(&read(c, ps)).is_some(), "ps={ps}: {c}");
        }
        for c in ok {
            assert!(agent_start(&read(c, ps)).is_none(), "ps={ps}: {c}");
        }
    }
}

#[test]
fn p4_slot_wrapper_hides_only_with_slot_heavy() {
    let c = cfg(
        json!({"heavyCommands": ["^npm\\s+test\\b", "^make full"]}),
        None,
    );
    let p4 = |s: &str, sub: bool| matches!(heavy(&read(s, false), &c, sub), Verdict::Deny(_));
    for s in [
        "ghorc run --slot heavy -- npm test",
        "ghorc run --slot=heavy -- make full",
        "GHORC_X=1 ghorc run --label a --slot heavy -- make full",
        "C:\\bin\\ghorc.exe run --slot HEAVY -- npm test",
    ] {
        assert!(!p4(s, true), "{s}");
    }
    for s in [
        "npm test",
        "ghorc run -- npm test",
        "ghorc run --slot light -- npm test",
        "ghorc run --slot heavy -- true && npm test",
        "echo ghorc run --slot heavy -- x; make full",
        "node scripts/heavy-slot.cjs run -- make full",
    ] {
        assert!(p4(s, true), "{s}");
    }
    // the main session runs heavy commands freely
    assert!(!p4("npm test", false));
    // anchored at the segment start, as m.index === 0
    let tail = cfg(json!({"heavyCommands": ["test"]}), None);
    assert!(!matches!(
        heavy(&read("npm test", false), &tail, true),
        Verdict::Deny(_)
    ));
    assert!(matches!(
        heavy(&read("test -f x", false), &tail, true),
        Verdict::Deny(_)
    ));
}

#[test]
fn p4_denial_names_no_missing_command() {
    let c = cfg(json!({"heavyCommands": ["^make full"]}), None);
    let Verdict::Deny(why) = heavy(&read("make full", false), &c, true) else {
        panic!("not denied");
    };
    assert!(
        why.contains("to the lead") && !why.contains("ghorc run"),
        "{why}"
    );
}

#[test]
fn p4_invalid_config_denies_everyone_the_valid_and_builtin_patterns() {
    let c = cfg(
        json!({"heavyCommands": ["^make full", "(", "^z\\d"]}),
        Some("x"),
    );
    let p4 = |s: &str, sub: bool| matches!(heavy(&read(s, false), &c, sub), Verdict::Deny(_));
    for sub in [false, true] {
        assert!(p4("make full", sub));
        assert!(p4("cargo test", sub));
        assert!(
            p4("ghorc run --slot heavy -- cargo test", sub),
            "no wrapper exception"
        );
        assert!(p4("z1", sub));
        assert!(!p4("ls", sub));
    }
}

#[test]
fn p4_backtracking_limit_cannot_decide() {
    // a look-ahead inside the loop keeps the pattern out of the linear engine; both branches match, so the paths double
    let c = cfg(json!({"heavyCommands": ["^(?:a(?=a)|a(?=a))+(?=c)"]}), None);
    let v = heavy(&read(&"a".repeat(40), false), &c, true);
    assert!(matches!(v, Verdict::Undecided(_)));
}

#[test]
fn p5_switch_and_branches() {
    assert_eq!(git_guard(&cfg(json!({}), None)), None);
    assert_eq!(
        git_guard(&cfg(json!({"git": {"guard": "true"}}), None)),
        None
    );
    assert_eq!(
        git_guard(&cfg(json!({"git": {"guard": true}}), None)),
        Some(main_list())
    );
    assert_eq!(
        git_guard(&cfg(
            json!({"git": {"guard": true, "protectedBranches": ["dev", "", 3]}}),
            None
        )),
        Some(vec!["dev".to_string()])
    );
    // O7: an invalid config turns P5 on with the built-in branches
    assert_eq!(
        git_guard(&cfg(
            json!({"git": {"guard": false, "protectedBranches": ["dev"]}}),
            Some("x")
        )),
        Some(main_list())
    );
    let dev = vec!["dev".to_string()];
    let r = |s: &str, l: &[String]| rule_name(git_rule_of(&read(s, false), l));
    assert_eq!(r("git push origin dev", &dev), Some("protected"));
    assert_eq!(r("git push origin main", &dev), None);
    assert_eq!(r("git push origin refs/heads/DEV", &dev), Some("protected"));
    assert!(git_reason(GitRule::Protected, &[]).contains("a protected branch"));
    assert!(git_reason(GitRule::Protected, &dev).contains("pushing to dev "));
}

#[test]
fn rules_in_order_through_the_hook() {
    fn pre_tool_use(i: &Value, c: &Config, v: &dyn Fn(&str) -> Option<String>) -> Decision {
        let t = std::env::temp_dir();
        crate::hook::rules::pre_tool_use(i, c, v, &t, &t)
    }
    let none = |_: &str| None;
    let run_id = |k: &str| (k == "GHORC_RUN_ID").then(|| "r1".to_string());
    let call = |c: &str, agent: Option<&str>| json!({"tool_name": "Bash", "tool_input": {"command": c}, "agent_id": agent});
    let valid = cfg(
        json!({"heavyCommands": ["^npm\\s+test\\b"], "git": {"guard": true}}),
        None,
    );
    let rule = |d: Decision| match d {
        Decision::Deny(n, s, _) => Some((n, s)),
        _ => None,
    };
    assert_eq!(
        rule(pre_tool_use(
            &call("hc run claude", Some("a")),
            &valid,
            &none
        )),
        Some((3, "heavy-check-guard"))
    );
    assert_eq!(
        rule(pre_tool_use(&call("hc run claude", None), &valid, &run_id)),
        Some((3, "heavy-check-guard"))
    );
    assert_eq!(
        rule(pre_tool_use(&call("hc run claude", None), &valid, &none)),
        None,
        "the main session"
    );
    assert_eq!(
        rule(pre_tool_use(&call("npm test", Some("a")), &valid, &none)),
        Some((4, "heavy-check-guard"))
    );
    assert_eq!(
        rule(pre_tool_use(&call("npm test", None), &valid, &none)),
        None
    );
    assert_eq!(
        rule(pre_tool_use(&call("npm test", None), &valid, &run_id)),
        Some((4, "heavy-check-guard"))
    );
    assert_eq!(
        rule(pre_tool_use(
            &call("git push origin main", None),
            &valid,
            &none
        )),
        Some((5, "git-guard"))
    );
    // P3 before P4 before P5
    assert_eq!(
        rule(pre_tool_use(
            &call("git push origin main; npm test; hc run x", Some("a")),
            &valid,
            &none
        )),
        Some((3, "heavy-check-guard"))
    );
    assert_eq!(
        rule(pre_tool_use(
            &call("git push origin main; npm test", Some("a")),
            &valid,
            &none
        )),
        Some((4, "heavy-check-guard"))
    );
    // an empty GHORC_RUN_ID is not a daemon attempt; GHORC_ROLE is not read (O16)
    let empty = |k: &str| (k == "GHORC_RUN_ID" || k == "GHORC_ROLE").then(String::new);
    assert_eq!(
        rule(pre_tool_use(&call("npm test", None), &valid, &empty)),
        None
    );
    let worker = |k: &str| (k == "GHORC_ROLE").then(|| "worker".to_string());
    assert_eq!(
        rule(pre_tool_use(&call("hc run x", None), &valid, &worker)),
        None
    );
    // other tools and a missing command are not read
    let read_tool =
        json!({"tool_name": "Read", "tool_input": {"command": "npm test"}, "agent_id": "a"});
    assert_eq!(rule(pre_tool_use(&read_tool, &valid, &none)), None);
    let ps = json!({"tool_name": "PowerShell", "tool_input": {"command": "& 'hc' run x"}, "agent_id": "a"});
    assert_eq!(
        rule(pre_tool_use(&ps, &valid, &none)),
        Some((3, "heavy-check-guard"))
    );
}

#[test]
fn the_git_precheck() {
    for c in [
        "git push",
        "G\"i\"t push",
        "g\\\nit push",
        "x | g`it push",
        "pw^sh -ec AAAA",
        "PowerShell -e x",
    ] {
        assert!(may_be_git(c), "{c}");
    }
    for c in ["npm test", "ls -la", "cargo test --release", "echo 'gi'"] {
        assert!(!may_be_git(c), "{c}");
    }
}

/// What steers the keys of the service is the lead's: not for an attempt, not for a subagent.
#[test]
fn p3_the_screen_commands_are_the_leads() {
    let c = cfg(json!({}), None);
    let attempt = |k: &str| (k == "GHORC_RUN_ID").then(|| "r1".to_string());
    let none = |_: &str| None;
    let t = std::env::temp_dir();
    let denied = |text: &str, agent: Option<&str>, var: &dyn Fn(&str) -> Option<String>| {
        let i = json!({"tool_name": "Bash", "tool_input": {"command": text}, "agent_id": agent});
        matches!(
            crate::hook::rules::pre_tool_use(&i, &c, var, &t, &t),
            Decision::Deny(3, ..)
        )
    };
    for text in [
        "ghorc expect --pane p --cwd C:/w --title t",
        "ghorc set_screen --args a.json",
        "ghorc config set trust_roots C:/w",
    ] {
        assert!(denied(text, None, &attempt), "attempt: {text}");
        assert!(denied(text, Some("a1"), &none), "subagent: {text}");
        assert!(!denied(text, None, &none), "lead: {text}");
    }
    let worker = |k: &str| (k == "GHORC_ROLE").then(|| "worker".to_string());
    for text in [
        "ghorc clear --probe",
        "ghorc.exe --json clear --limit --screen",
        "ghorc status && ghorc cle'ar' --storm a1",
    ] {
        assert!(denied(text, None, &worker), "worker: {text}");
        assert!(!denied(text, None, &none), "lead: {text}");
    }
    assert!(!denied("ghorc status", None, &worker));
}
