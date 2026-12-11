//! PreToolUse rules. H1: P6 (the port of `agent-guard.cjs`, with O16 and O17); P1–P5, P7 come
//! in H2 and H3.

use serde_json::Value;

use super::Decision;
use super::config::Config;

/// The rules in plan order; the first deny is the answer.
pub fn pre_tool_use(input: &Value, cfg: &Config, var: &dyn Fn(&str) -> Option<String>) -> Decision {
    #[cfg(debug_assertions)]
    if var("GHORC_TEST_GUARD_THROW").is_some() {
        panic!("GHORC_TEST_GUARD_THROW");
    }
    let _ = var;
    match agent_guard(input, cfg) {
        Some(reason) => Decision::Deny(6, "agent-guard", reason),
        None => Decision::Allow,
    }
}

/// JS truthiness of an input field.
fn truthy(v: Option<&Value>) -> bool {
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
/// session is a call without `agent_id`; `GHORC_ROLE` is not read (O16), so a daemon attempt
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
