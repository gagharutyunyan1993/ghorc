//! PreToolUse rules in plan order: P1 (`confine`), P2 (`secret`), P3-P5 (`shell.rs`, H2), P6 (the
//! port of `agent-guard.cjs`, with O16 and O17), P7 (`read_guard`).

use std::path::Path;
use std::time::Duration;

use serde_json::{Value, json};

use super::config::Config;
use super::shell::{self, Command, Verdict};
use super::{Decision, cannot_decide};
use crate::daemon::server::IN_ATTEMPT;
use crate::proto::{ENV_PIPE, PROTO};

/// The rules in plan order; the first deny is the answer. `tmp` is the ghorc temporary directory,
/// `proc_cwd` the directory of this process (a relative `cwd` of the input is read from it).
pub fn pre_tool_use(
    input: &Value,
    cfg: &Config,
    var: &dyn Fn(&str) -> Option<String>,
    tmp: &Path,
    proc_cwd: &Path,
) -> Decision {
    #[cfg(debug_assertions)]
    if var("GHORC_TEST_GUARD_THROW").is_some() {
        panic!("GHORC_TEST_GUARD_THROW");
    }
    let cwd = proc_cwd.to_string_lossy();
    let env = super::confine::Env {
        var,
        tmp,
        proc_cwd: &cwd,
    };
    if let Some(reason) = super::confine::p1(input, cfg, &env) {
        return Decision::Deny(1, "context-guard", reason);
    }
    match super::secret::p2(input, tmp, &cwd) {
        Ok(Some(reason)) => return Decision::Deny(2, "secret-guard", reason),
        Ok(None) => {}
        Err(e) => return super::cannot_decide(&format!("secret paths: {e}")),
    }
    if let Some(d) = command_rules(input, cfg, var) {
        return d;
    }
    if let Some(reason) = agent_guard(input, cfg) {
        return Decision::Deny(6, "agent-guard", reason);
    }
    if let Some(reason) = super::read_guard::p7(input, &cfg.raw, tmp, &cwd) {
        return Decision::Deny(7, "read-guard", reason);
    }
    Decision::Allow
}

/// P3–P5 on a Bash or PowerShell command; the command is read at most once.
fn command_rules(
    input: &Value,
    cfg: &Config,
    var: &dyn Fn(&str) -> Option<String>,
) -> Option<Decision> {
    let tool = input.get("tool_name").and_then(Value::as_str)?;
    if tool != "Bash" && tool != "PowerShell" {
        return None;
    }
    let text = input
        .pointer("/tool_input/command")
        .and_then(Value::as_str)?;
    // O16: a subagent (agent_id) or a daemon attempt (GHORC_RUN_ID); GHORC_ROLE is read below
    let sub = truthy(input.get("agent_id")) || var("GHORC_RUN_ID").is_some_and(|v| !v.is_empty());
    // `ghorc clear` is refused to `GHORC_ROLE=worker`; approving orders (changing the flow,
    // `ack`) to any role but the lead.
    let worker = var("GHORC_ROLE").is_some_and(|v| v == "worker");
    let approving = var("GHORC_ROLE")
        .is_some_and(|r| !matches!(r.trim().to_ascii_lowercase().as_str(), "" | "lead"))
        && ["approve", "alarm", "flow", "ack"]
            .iter()
            .any(|w| text.contains(w));
    let git = shell::git_guard(cfg);
    let git_text = git.is_some() && shell::may_be_git(text);
    if !sub && !worker && !approving && cfg.invalid.is_none() && !git_text {
        return None;
    }
    let c = Command::read(text, tool == "PowerShell");
    if sub && let Some(why) = shell::agent_start(&c) {
        return Some(Decision::Deny(3, "heavy-check-guard", why));
    }
    if worker && let Some(why) = shell::worker_clear(&c) {
        return Some(Decision::Deny(3, "heavy-check-guard", why));
    }
    if approving && let Some(why) = shell::orders_approve(&c) {
        return Some(Decision::Deny(3, "heavy-check-guard", why));
    }
    match shell::heavy(&c, cfg, sub) {
        Verdict::Pass => {}
        // an attempt took its slot at `submit` and may not `hold` another one (S6-2)
        Verdict::Deny(_) if cfg.invalid.is_none() && in_attempt(var) => {}
        Verdict::Deny(why) => return Some(Decision::Deny(4, "heavy-check-guard", why)),
        Verdict::Undecided(what) => return Some(cannot_decide(&what)),
    }
    let why = shell::git(&c, git.as_deref()?)?;
    Some(Decision::Deny(5, "git-guard", why))
}

/// Whether this process is one of a running attempt. Anybody can set `GHORC_RUN_ID`, so the daemon
/// is asked: it holds the attempt's Job and refuses its processes a change (B1). The request frees
/// a lease nobody has. No `GHORC_PIPE` (the daemon sets it in an attempt) or no answer: not one.
fn in_attempt(var: &dyn Fn(&str) -> Option<String>) -> bool {
    let set = |k: &str| var(k).filter(|v| !v.is_empty());
    let (Some(_), Some(pipe)) = (set("GHORC_RUN_ID"), set(ENV_PIPE)) else {
        return false;
    };
    let key = format!("hook-probe-{}", std::process::id());
    let request = json!({"proto": PROTO, "id": key, "cmd": "unhold", "args": {"key": key}});
    // both waits end before the hook's own deadline
    let wait = Duration::from_millis(500);
    crate::transport::call_with(&pipe, request.to_string().as_bytes(), wait, wait)
        .ok()
        .and_then(|a| serde_json::from_slice::<Value>(&a).ok())
        .is_some_and(|a| refused_as_attempt(&a))
}

/// A client the daemon could not check gets the same code, so the text decides.
fn refused_as_attempt(answer: &Value) -> bool {
    let error = &answer["error"];
    let text = error["message"].as_str().unwrap_or_default();
    error["code"] == "invalid_request" && text.starts_with(IN_ATTEMPT)
}

/// JS truthiness of an input field.
pub(super) fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(_) => true,
    }
}

const ROLES: &str = "Use a ghorc role (ghorc:scout for facts about code and git, ghorc:log-reader for logs, ghorc:implementer, ...) with model and effort from the Routing table (skill ghorc:lead)";

/// P6: the main session's Agent calls name a role and a model (`agent-guard.cjs`). The main
/// session is a call without `agent_id`; `GHORC_ROLE` is not read here (O16), so a daemon attempt
/// (`GHORC_RUN_ID`, no `agent_id`) is under P6 too (O17).
fn agent_guard(input: &Value, cfg: &Config) -> Option<String> {
    let tool = input.get("tool_name").and_then(Value::as_str);
    if !matches!(tool, Some("Agent" | "Task")) || truthy(input.get("agent_id")) || !cfg.agent_guard
    {
        return None;
    }
    let ti = input.get("tool_input");
    let field = |k: &str| ti.and_then(|t| t.get(k)).and_then(Value::as_str);
    let kind = field("subagent_type").map_or("", str::trim);
    if kind.is_empty() {
        return Some(format!(
            "an Agent call without subagent_type starts general-purpose, which has no ghorc report contract. {ROLES}."
        ));
    }
    let lower = kind.to_lowercase();
    if lower == "fork" {
        return Some(format!(
            "a fork inherits the lead's whole context and always runs on the lead's model (a model override is ignored), so every turn costs the lead's rates. {ROLES}, with a brief instead of the context."
        ));
    }
    let own = cfg
        .root
        .join(".claude")
        .join("agents")
        .join(format!("{kind}.md"));
    if matches!(lower.as_str(), "explore" | "plan" | "general-purpose") && !own.is_file() {
        return Some(format!(
            "the built-in {kind} agent has no ghorc report contract (a short report, check rules, an effort in its frontmatter), and without a model it runs on the session model. {ROLES}; /ghorc:setup item explore adds a project Explore on haiku."
        ));
    }
    if field("model").is_none_or(|m| m.trim().is_empty()) {
        return Some(format!(
            "pass model (and effort) on every Agent call from the Routing table of skill ghorc:lead ({kind}): the call outranks the frontmatter, and a role without a model in its frontmatter runs on the lead model."
        ));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cfg(root: &std::path::Path, on: bool) -> Config {
        Config {
            root: root.to_path_buf(),
            invalid: None,
            raw: json!({}),
            agent_guard: on,
            heavy: Default::default(),
        }
    }

    #[test]
    fn an_unchecked_client_is_not_an_attempt() {
        let answer = |who: &str| {
            json!({"error": {"code": "invalid_request",
                "message": format!("{who} may only read: unhold is refused")}})
        };
        assert!(refused_as_attempt(&answer(IN_ATTEMPT)));
        let unchecked = answer("a client that could not be checked");
        assert!(!refused_as_attempt(&unchecked));
    }

    #[test]
    fn only_the_lead_approves_orders() {
        let c = cfg(std::path::Path::new("."), true);
        let call = |role: &str, agent: &str, text: &str| {
            let input = json!({"tool_name": "Bash", "agent_id": agent,
                "tool_input": {"command": text}});
            let var = |name: &str| (name == "GHORC_ROLE").then(|| role.to_string());
            command_rules(&input, &c, &var).is_some()
        };
        for text in [
            "ghorc orders approve vids",
            "cd x && ghorc.exe orders_approve --project vids",
            "ghorc alarm test --project vids --notify",
            "ghorc.exe alarm_test --project vids",
            "ghorc flow set vids pkg-1 --stage review",
            "ghorc flow mode vids act",
            "ghorc flow resume vids",
            "ghorc flow release vids pkg-1",
            "ghorc ack lead_missing:vids",
            "ghorc.exe --json flow_edit --args e.json",
        ] {
            assert!(call("worker", "", text), "{text}");
            assert!(call("lead", "a1", text), "a subagent: {text}");
            assert!(!call("lead", "", text), "{text}");
            assert!(!call("", "", text), "{text}");
        }
        assert!(!call("worker", "", "ghorc orders"), "a read");
        assert!(
            !call("worker", "", "ghorc flow journal vids --diff"),
            "a read"
        );
        assert!(!call("worker", "", "git log --grep approve"));
        // A worker of the flow takes and reports its item.
        assert!(!call("worker", "", "ghorc flow claim vids"));
        assert!(!call(
            "worker",
            "",
            "ghorc flow done vids pkg-1 --generation 1 --outcome done"
        ));
    }

    #[test]
    fn p6_table() {
        let root = std::env::temp_dir().join(format!("ghorc-h1-p6-{}", std::process::id()));
        std::fs::create_dir_all(root.join(".claude").join("agents")).unwrap();
        std::fs::write(root.join(".claude").join("agents").join("Plan.md"), "x").unwrap();
        let c = cfg(&root, true);
        let call = |ti: Value, extra: Value| {
            let mut v = json!({"tool_name": "Agent", "tool_input": ti});
            for (k, x) in extra.as_object().unwrap() {
                v[k] = x.clone();
            }
            agent_guard(&v, &c)
        };
        let has = |r: Option<String>, s: &str| r.is_some_and(|r| r.contains(s));
        assert!(has(
            call(json!({"model": "haiku"}), json!({})),
            "without subagent_type"
        ));
        assert!(has(
            call(json!({"subagent_type": " Fork ", "model": "x"}), json!({})),
            "a fork inherits"
        ));
        assert!(has(
            call(json!({"subagent_type": "Explore", "model": "x"}), json!({})),
            "built-in Explore agent"
        ));
        assert!(
            call(json!({"subagent_type": "Plan", "model": "x"}), json!({})).is_none(),
            "own Plan.md"
        );
        assert!(has(
            call(json!({"subagent_type": "ghorc:scout"}), json!({})),
            "(ghorc:scout)"
        ));
        assert!(has(
            call(
                json!({"subagent_type": "ghorc:scout", "model": " "}),
                json!({})
            ),
            "pass model"
        ));
        assert!(
            call(
                json!({"subagent_type": "ghorc:scout", "model": "sonnet"}),
                json!({})
            )
            .is_none()
        );
        // subagents are silent; an empty agent_id is the main session; GHORC_RUN_ID changes nothing (O17)
        assert!(call(json!({}), json!({"agent_id": "a1"})).is_none());
        assert!(call(json!({}), json!({"agent_id": ""})).is_some());
        assert!(agent_guard(&json!({"tool_name": "Bash", "tool_input": {}}), &c).is_none());
        assert!(agent_guard(&json!({"tool_name": "Task", "tool_input": {}}), &c).is_some());
        assert!(
            agent_guard(
                &json!({"tool_name": "Agent", "tool_input": {}}),
                &cfg(&root, false)
            )
            .is_none()
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
