//! P2, secret paths, for every session (O12): a tool may not name `.env` or `.env.*` (not
//! `.env.example`), as written or through a link; and (Q-H3-1) a tool may not change the ghorc
//! temporary directory, which holds the config validity cache and the session records, so a
//! forged verdict there cannot turn a rule off: that directory is guarded like `ghorc.json`.
//! Shell commands: the words of each command segment (`cmd.rs`), for every session.

use std::path::Path;

use serde_json::Value;

use super::confine::{WRITE_TOOLS, path_values};
use super::paths::{self, Canon};

/// `.env` or `.env.<x>`, any case, but `.env.example`.
pub fn secret_name(path: &str) -> bool {
    let name = path.rsplit(['\\', '/']).next().unwrap_or("").to_lowercase();
    let name = if paths::WIN {
        name.trim_end_matches(['.', ' ']).to_string()
    } else {
        name
    };
    name == ".env" || (name.starts_with(".env.") && name != ".env.example")
}

fn t_secret(p: &str) -> String {
    format!(
        "secret paths: {p} is a secret file (.env or .env.*; .env.example is allowed), which no session reads or changes with a tool; ask the owner for the value you need."
    )
}

fn t_tmp(p: &str) -> String {
    format!(
        "secret paths: {p} is in the ghorc temporary directory (hook state and the config validity cache), which no session changes with a tool."
    )
}

/// The words of a command (segments of `cmd.rs`, split at blanks and shell punctuation, quotes
/// dropped, and also cut at `=`) as a secret path: `cat .env`, `type "C:\p\.env"`, `--env-file=.env`.
fn command_secret(text: &str, ps: bool) -> Option<String> {
    let flat: String = text.chars().filter(|c| !"\"'`".contains(*c)).collect();
    if !flat.to_ascii_lowercase().contains(".env") {
        return None;
    }
    let cut = |c: char| c.is_whitespace() || ";|&<>(){},".contains(c);
    for seg in super::cmd::segments(text, ps) {
        for w in seg.split(cut) {
            let bare: String = w.chars().filter(|c| !"\"'`".contains(*c)).collect();
            for x in std::iter::once(bare.as_str()).chain(bare.split('=')) {
                if secret_name(x) || paths::colon_cut_secret(x) {
                    return Some(x.to_string());
                }
            }
        }
    }
    None
}

/// `Ok(Some(text))` a deny, `Ok(None)` allowed, `Err` a path that could not be read (cannot decide).
pub fn p2(input: &Value, tmp: &Path, proc_cwd: &str) -> Result<Option<String>, String> {
    let tool = input.get("tool_name").and_then(Value::as_str).unwrap_or("");
    let Some(ti) = input.get("tool_input").filter(|t| t.is_object()) else {
        return Ok(None);
    };
    let cwd = match input.get("cwd").and_then(Value::as_str) {
        Some(c) if !c.is_empty() => paths::resolve(proc_cwd, c),
        _ => proc_cwd.to_string(),
    };
    if (tool == "Bash" || tool == "PowerShell")
        && let Some(w) = ti
            .get("command")
            .and_then(Value::as_str)
            .and_then(|c| command_secret(c, tool == "PowerShell"))
    {
        return Ok(Some(t_secret(&w)));
    }
    let write = WRITE_TOOLS.contains(&tool) || tool.starts_with("mcp__");
    let mut values = Vec::new();
    path_values(ti, "", 0, &mut values)?;
    let canon = Canon::default();
    let tmp_root = canon
        .any(&tmp.to_string_lossy(), proc_cwd)
        .map_err(|e| e.0)?;
    for given in values {
        let value = if given.len() >= 5 && given[..5].eq_ignore_ascii_case("file:") {
            paths::file_url_path(given).unwrap_or_else(|| given.to_string())
        } else {
            given.to_string()
        };
        let shown = paths::resolve(&cwd, &value);
        if secret_name(&shown) || secret_name(&value) || paths::colon_cut_secret(&value) {
            return Ok(Some(t_secret(&shown)));
        }
        if paths::never_inside(&value) || paths::unc_text(&shown) {
            continue; // not looked up: P1 refuses these for a confined session
        }
        let vars = canon.readings(&value, &cwd).map_err(|e| e.0)?;
        if vars.iter().any(|v| secret_name(v)) {
            return Ok(Some(t_secret(&shown)));
        }
        if write && vars.iter().any(|v| paths::inside(v, &tmp_root)) {
            return Ok(Some(t_tmp(&shown)));
        }
    }
    if tool == "Grep"
        && let Some(g) = ti.get("glob").and_then(Value::as_str)
    {
        let last = g.rsplit(['\\', '/']).next().unwrap_or("").to_lowercase();
        if last.starts_with(".env") && last != ".env.example" {
            return Ok(Some(t_secret(g)));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn names() {
        for s in [".env", "a/.ENV", ".env.local", "x\\.env.production"] {
            assert!(secret_name(s), "{s}");
        }
        for s in [".env.example", ".envrc", "env", "a.env", ".environment"] {
            assert!(!secret_name(s), "{s}");
        }
    }

    #[test]
    fn command_words() {
        for c in [
            "cat .env",
            "cat a/.env.local",
            "type \".ENV\"",
            "cat --file=.env.x",
            "cat .e\"\"nv",
            "ls; cat .env",
        ] {
            assert!(command_secret(c, false).is_some(), "{c}");
        }
        for c in [
            "cat .env.example",
            "git add .env.example",
            "cat a.env",
            "ls .envrc",
            "ls",
        ] {
            assert!(command_secret(c, false).is_none(), "{c}");
        }
        assert!(command_secret("Get-Content .env", true).is_some());
    }

    #[test]
    fn tools_and_links() {
        let base = std::env::temp_dir().join(format!("ghorc-h3-p2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (p, tmp) = (base.join("p"), base.join("tmp"));
        std::fs::create_dir_all(&p).unwrap();
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(p.join(".env"), "K=V").unwrap();
        let cwd = p.to_string_lossy().into_owned();
        let call = |tool: &str, ti: Value| {
            p2(
                &json!({"tool_name": tool, "tool_input": ti, "cwd": cwd}),
                &tmp,
                &cwd,
            )
            .unwrap()
        };
        assert!(call("Read", json!({"file_path": ".env"})).is_some());
        assert!(
            call(
                "Read",
                json!({"file_path": format!("file:///{}/.env", cwd.replace('\\', "/"))})
            )
            .is_some()
        );
        assert!(call("Edit", json!({"file_path": "sub/.env.local"})).is_some());
        assert!(call("Read", json!({"file_path": ".env.example"})).is_none());
        assert!(call("Grep", json!({"pattern": "K", "glob": ".env*"})).is_some());
        assert!(call("Grep", json!({"pattern": ".env", "glob": "*.js"})).is_none());
        let t = tmp
            .join("config-valid-2.json")
            .to_string_lossy()
            .into_owned();
        assert!(call("Write", json!({"file_path": t})).is_some());
        assert!(
            call("Read", json!({"file_path": t})).is_none(),
            "reads of the tmp dir stay allowed"
        );
        #[cfg(windows)]
        {
            std::fs::create_dir_all(base.join("sec")).unwrap();
            std::fs::write(base.join("sec").join(".env"), "K=V").unwrap();
            if super::super::paths::tests::junction(&base.join("sec"), &p.join("link")) {
                assert!(call("Read", json!({"file_path": "link/.env"})).is_some());
            }
        }
        let _ = std::fs::remove_dir_all(&base);
    }
}
