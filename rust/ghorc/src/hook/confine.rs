//! P1, path confinement (`lib/confine.cjs` of 1.1.x without its worker thread and seams). Who is
//! confined (plan 1.2): a subagent (`agent_id`) while `isolation.subagents` is on, or by the sticky
//! record of its session (F3); every call of a session with `GHORC_PROFILE=1`, without a role (O16).
//! What is judged: the tool name, every path field against the writable or readable roots (links
//! resolved, `..` read twice), Glob and Grep patterns; shell commands come with the command parser.

use std::path::Path;
use std::sync::atomic::{AtomicU8, Ordering};

use serde_json::{Map, Value, json};

use super::config::{Config, Pattern};
use super::paths::{self, Canon, CanonError, INVALID, WIN};
use super::rules::truthy;

/// What the judgment in progress is (0 none, 1 a subagent, 2 a profiled session): the deadline
/// thread answers with the 1.1.x "could not be judged in time" text while it is not 0.
static JUDGING: AtomicU8 = AtomicU8::new(0);

/// The deadline text when a P1 judgment is running (`confine-time.test.cjs:92`).
pub fn deadline_text() -> Option<String> {
    match JUDGING.load(Ordering::Acquire) {
        0 => None,
        k => Some(mapped(k == 2, T_B9.to_string())),
    }
}

const CONFINED_TOOLS: [&str; 22] = [
    "Read",
    "Write",
    "Edit",
    "MultiEdit",
    "NotebookEdit",
    "Glob",
    "Grep",
    "Bash",
    "PowerShell",
    "BashOutput",
    "KillShell",
    "TaskStop",
    "TodoWrite",
    "TaskCreate",
    "TaskUpdate",
    "TaskList",
    "TaskGet",
    "Skill",
    "ToolSearch",
    "SendMessage",
    "SubagentHandback",
    "StructuredOutput",
];
pub const WRITE_TOOLS: [&str; 4] = ["Write", "Edit", "MultiEdit", "NotebookEdit"];
const RECORD: &str = "confine-on.json";

const P: &str = "isolation.subagents: ";
fn t_b1(tool: &str) -> String {
    format!(
        "{P}{tool} is not available to a subagent while subagent confinement is on. Work with Read, Grep, Glob, Edit, Write and the commands of isolation.commands inside the project, or report back to the lead; isolation.allowTools adds a tool."
    )
}
pub fn t_b2(p: &str, project: &str) -> String {
    format!(
        "{P}{p} is outside the project ({project}). A subagent may use the project, its .claude/ghorc-out, the session memory directory and isolation.extraDirs; the lead copies an outside file into .claude/ghorc-out first."
    )
}
fn t_b2r(p: &str) -> String {
    format!("{P}{p} is in the plugin directory, which a subagent may read but not change.")
}
fn t_b2t(p: &str) -> String {
    format!(
        "{P}{p} is in a review tree (the head under review, checked out by the lead), which a subagent may read but not change."
    )
}
pub fn t_b2g(p: &str) -> String {
    format!(
        "{P}{p} is inside a .git directory, which a subagent's commands may not name and its tools may not change (git settings and hooks run programs)."
    )
}
pub fn t_b2c(p: &str) -> String {
    format!(
        "{P}{p} is inside a .claude directory (or is .mcp.json), which a subagent may not change outside ghorc-out and worktrees (settings, hooks and skills there steer sessions)."
    )
}
fn t_b3(field: &str, value: &str) -> String {
    format!(
        "{P}the {field} pattern {value} reaches outside the project (absolute, ~, .. or a drive letter): pass the directory in path and keep the pattern relative."
    )
}
pub fn t_b2n(p: &str) -> String {
    format!(
        "{P}{p} has a \":\" inside a file name (an NTFS stream name), which a subagent may not use."
    )
}
fn t_b7(reason: &str) -> String {
    format!(
        "{P}.claude/ghorc.json is invalid ({reason}), so subagent confinement cannot be trusted and every subagent tool call is refused. Fix the file (node scripts/check-config.cjs)."
    )
}
pub fn t_b8(message: &str) -> String {
    format!(
        "{P}the confinement check failed ({message}), so the call is refused (fail-closed while isolation.subagents is \"on\"). Run node scripts/check-config.cjs; the owner can set isolation.subagents to \"off\", which takes effect in a new session (a session that has seen it on keeps confining)."
    )
}
const T_B9: &str = "isolation.subagents: the command could not be judged in time, so it is refused; write it shorter and simpler.";

/// `profileText`: the texts of a profiled session.
pub fn profile_text(t: &str) -> String {
    static A: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let a = A.get_or_init(|| regex::Regex::new(r"\b([Aa]) subagent").expect("static"));
    let t = match t.strip_prefix(P) {
        Some(rest) => format!("worker profile: {rest}"),
        None => t.to_string(),
    };
    a.replace_all(&t, "$1 profiled worker")
        .replace("subagent confinement", "confinement")
}

fn mapped(profile: bool, t: String) -> String {
    if profile { profile_text(&t) } else { t }
}

/// The isolation object of an effective config (`{}` when absent or not an object).
pub(super) fn iso(cfg: &Value) -> &Map<String, Value> {
    static EMPTY: std::sync::OnceLock<Map<String, Value>> = std::sync::OnceLock::new();
    cfg.get("isolation")
        .and_then(Value::as_object)
        .unwrap_or_else(|| EMPTY.get_or_init(Map::new))
}

/// The canonical roots of one judgment and the project as written (for the texts).
pub struct Roots {
    pub read: Vec<String>,
    pub write: Vec<String>,
    pub project: String,
    pub trees: Option<String>,
    pub canon: Canon,
}

/// Everything a judgment reads besides the input: the environment and the places of this process.
pub struct Env<'a> {
    pub var: &'a dyn Fn(&str) -> Option<String>,
    pub tmp: &'a Path,
    pub proc_cwd: &'a str,
}

fn plugin_root(env: &Env) -> String {
    if let Some(p) = (env.var)("CLAUDE_PLUGIN_ROOT") {
        return paths::resolve(env.proc_cwd, &p);
    }
    // the plugin 2.0 layout: <root>/bin/ghorc.exe
    std::env::current_exe()
        .ok()
        .and_then(|e| {
            e.parent()?
                .parent()
                .map(|p| p.to_string_lossy().into_owned())
        })
        .unwrap_or_else(|| env.proc_cwd.to_string())
}

/// A real directory, not a link (`privateDir` of `tmp.cjs`; on unix also ours and not group- or
/// world-writable). Never created here.
fn private_existing(d: &Path) -> bool {
    let Ok(m) = std::fs::symlink_metadata(d) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if m.mode() & 0o022 != 0 {
            return false;
        }
    }
    m.is_dir() && !m.file_type().is_symlink()
}

/// The main checkout of a linked worktree: a session in `<root>/.claude/worktrees/<w>` is read from
/// its path; another linked worktree (a `.git` file) when `CLAUDE_PROJECT_DIR` is set, without git.
fn main_root_of(project: &str, env_project: bool) -> Option<String> {
    let low = if WIN {
        project.to_ascii_lowercase()
    } else {
        project.to_string()
    };
    let seps: &[char] = if WIN { &['\\', '/'] } else { &['/'] };
    let mut at = 0;
    while let Some(i) = low[at..].find(".claude") {
        let s = at + i;
        let before_ok = s > 0 && low[..s].ends_with(seps);
        let rest = &low[s + 7..];
        if before_ok && rest.starts_with(seps) && rest[1..].starts_with("worktrees") {
            let w = &rest[10..];
            if w.starts_with(seps) && w.len() > 1 && !w[1..].starts_with(seps) {
                let m = &project[..s - 1];
                return Some(if m.is_empty() {
                    paths::root_of(project).to_string()
                } else {
                    m.to_string()
                });
            }
        }
        at = s + 7;
    }
    if !env_project {
        return None;
    }
    let dot_git = Path::new(project).join(".git");
    if dot_git.is_file() {
        super::config::common_root(&dot_git).map(|p| p.to_string_lossy().into_owned())
    } else {
        None
    }
}

/// `GHORC_OUTBOX` of a profiled session as a writable root: an absolute existing real directory.
fn outbox_root(env: &Env, canon: &Canon) -> Result<Option<String>, CanonError> {
    let Some(raw) = (env.var)("GHORC_OUTBOX") else {
        return Ok(None);
    };
    let abs = if WIN {
        let b = raw.as_bytes();
        (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'\\' | b'/'))
            || raw.starts_with("\\\\")
    } else {
        raw.starts_with('/')
    };
    if !abs {
        return Ok(None);
    }
    match std::fs::symlink_metadata(&raw) {
        Ok(m) if m.is_dir() && !m.file_type().is_symlink() => {
            Ok(Some(canon.any(&raw, env.proc_cwd)?))
        }
        _ => Ok(None),
    }
}

/// `rootsOf`: the writable roots (the project, the main checkout's ghorc-out, a profiled session's
/// outbox, the memory directory, `isolation.extraDirs`) and the readable ones (those, the plugin
/// root, the private review trees).
pub fn roots_of(
    input: &Value,
    cfg: &Value,
    env: &Env,
    profiled: bool,
) -> Result<Roots, CanonError> {
    let cwd = cwd_of(input, env);
    let env_project = (env.var)("CLAUDE_PROJECT_DIR");
    let project = match &env_project {
        Some(p) => paths::resolve(env.proc_cwd, p),
        None => paths::project_root(&cwd),
    };
    let extra: Vec<&str> = iso(cfg)
        .get("extraDirs")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let transcript = input
        .get("transcript_path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let plugin = plugin_root(env);
    let outbox_raw = if profiled {
        (env.var)("GHORC_OUTBOX")
    } else {
        None
    };
    let mut canon = Canon {
        unc_fs: [
            Some(project.as_str()),
            Some(cwd.as_str()),
            transcript,
            Some(plugin.as_str()),
            outbox_raw.as_deref(),
        ]
        .into_iter()
        .flatten()
        .chain(extra.iter().copied())
        .any(paths::unc_text),
    };
    let main = main_root_of(&project, env_project.is_some());
    if main.as_deref().is_some_and(paths::unc_text) {
        canon.unc_fs = true;
    }
    let mut write = vec![canon.any(&project, env.proc_cwd)?];
    if let Some(m) = &main {
        write.push(canon.any(
            &paths::join(&paths::join(m, ".claude"), "ghorc-out"),
            env.proc_cwd,
        )?);
    }
    if profiled && let Some(o) = outbox_root(env, &canon)? {
        write.push(o);
    }
    if let Some(t) = transcript {
        let dir = paths::dirname(&paths::resolve(&cwd, t));
        write.push(canon.any(&paths::join(&dir, "memory"), env.proc_cwd)?);
    }
    for d in extra {
        if paths::is_absolute(d) {
            write.push(canon.any(d, env.proc_cwd)?);
        }
    }
    let mut writable: Vec<String> = Vec::new();
    for w in write {
        if !writable.contains(&w) {
            writable.push(w);
        }
    }
    let trees_raw = env.tmp.join("review-trees");
    let trees = if private_existing(env.tmp) && private_existing(&trees_raw) {
        Some(canon.any(&trees_raw.to_string_lossy(), env.proc_cwd)?)
    } else {
        None
    };
    let mut read = writable.clone();
    for r in std::iter::once(canon.any(&plugin, env.proc_cwd)?).chain(trees.clone()) {
        if !read.contains(&r) {
            read.push(r);
        }
    }
    if !canon.unc_fs
        && (read.iter().any(|x| paths::unc_text(x))
            || paths::unc_text(&canon.any(&cwd, env.proc_cwd)?))
    {
        canon.unc_fs = true;
    }
    Ok(Roots {
        read,
        write: writable,
        project,
        trees,
        canon,
    })
}

fn cwd_of(input: &Value, env: &Env) -> String {
    match input.get("cwd").and_then(Value::as_str) {
        Some(c) if !c.is_empty() => paths::resolve(env.proc_cwd, c),
        _ => env.proc_cwd.to_string(),
    }
}

fn ro_text(vars: &[String], shown: &str, roots: &Roots) -> String {
    match &roots.trees {
        Some(t) if paths::within(vars, std::slice::from_ref(t)) => t_b2t(shown),
        _ => t_b2r(shown),
    }
}

fn tool_allowed(input: &Value, cfg: &Value) -> bool {
    let tool = input.get("tool_name").and_then(Value::as_str).unwrap_or("");
    if CONFINED_TOOLS.contains(&tool) {
        return true;
    }
    if input.get("agent_type").and_then(Value::as_str) == Some("ghorc:consult")
        && (tool.starts_with("mcp__chrome-devtools__")
            || tool.starts_with("mcp__claude-in-chrome__"))
    {
        return true;
    }
    iso(cfg)
        .get("allowTools")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .any(|re| {
            Pattern::compile(&format!("^(?:{re})$"), false)
                .and_then(|p| p.is_match(tool))
                .unwrap_or(false)
        })
}

/// A field holds a path when its name ends in path, file or dir (any case, plural too), at any depth.
fn path_key(k: &str) -> bool {
    let k = k.to_ascii_lowercase();
    let k = k.strip_suffix('s').unwrap_or(&k);
    k.ends_with("path") || k.ends_with("file") || k.ends_with("dir")
}

/// `pathValues`: the path strings of a tool input. `Err` when nested deeper than 16.
pub fn path_values<'a>(
    v: &'a Value,
    key: &str,
    depth: usize,
    out: &mut Vec<&'a str>,
) -> Result<(), String> {
    if depth > 16 {
        return Err("the tool input is nested too deeply to judge".into());
    }
    match v {
        Value::String(s) if !s.is_empty() && path_key(key) => out.push(s),
        Value::Array(a) => {
            for e in a {
                path_values(e, key, depth + 1, out)?;
            }
        }
        Value::Object(o) => {
            for (k, e) in o {
                path_values(e, k, depth + 1, out)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// A Glob / Grep pattern that reaches outside: absolute, `~`, a drive, a `..` piece, or an
/// alternative of a brace or group that starts like that.
fn pattern_problem(s: &str) -> bool {
    let b = s.as_bytes();
    let drive =
        |i: usize| b.get(i).is_some_and(u8::is_ascii_alphabetic) && b.get(i + 1) == Some(&b':');
    if s.starts_with(['\\', '/', '~']) || drive(0) {
        return true;
    }
    if s.split(['\\', '/', '{', '}', ',', '(', ')', '|'])
        .any(|p| p == "..")
    {
        return true;
    }
    (0..b.len()).any(|i| {
        matches!(b[i], b'{' | b',' | b'(' | b'|')
            && (matches!(b.get(i + 1), Some(b'\\' | b'/' | b'~')) || drive(i + 1))
    })
}

fn has_link(dir: &str) -> bool {
    match std::fs::read_dir(dir) {
        Ok(rd) => rd.into_iter().any(|e| {
            e.and_then(|e| e.file_type())
                .map_or(true, |t| t.is_symlink())
        }),
        Err(_) => true,
    }
}

/// `prefixReason`: the fixed prefix of a pattern is a path under the tool's path; with a glob,
/// the directory before the glob segment must hold no link.
fn prefix_reason(
    pattern: &str,
    base: &str,
    cwd: &str,
    roots: &Roots,
) -> Result<Option<String>, CanonError> {
    let mut fixed = Vec::new();
    let mut glob = false;
    for s in pattern.split(['\\', '/']) {
        if s.contains(['*', '?', '[', ']', '{', '}', '(', ')', ',', '|']) {
            glob = true;
            break;
        }
        fixed.push(s);
    }
    let prefix = fixed
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("/");
    let based = paths::resolve(cwd, base);
    let dir = if prefix.is_empty() {
        based
    } else {
        format!("{based}{}{prefix}", if WIN { '\\' } else { '/' })
    };
    let vars = roots.canon.readings(&dir, cwd)?;
    if !paths::within(&vars, &roots.read) {
        return Ok(Some(t_b2(&dir, &roots.project)));
    }
    if glob && vars.iter().any(|v| v == INVALID || has_link(v)) {
        return Ok(Some(t_b2(&dir, &roots.project)));
    }
    Ok(None)
}

fn path_reason(tool: &str, ti: &Value, cwd: &str, roots: &Roots) -> Result<Option<String>, String> {
    let need_write = WRITE_TOOLS.contains(&tool) || tool.starts_with("mcp__");
    let mut values = Vec::new();
    path_values(ti, "", 0, &mut values)?;
    for given in values {
        let mut value = given.to_string();
        if given.len() >= 5 && given[..5].eq_ignore_ascii_case("file:") {
            match paths::file_url_path(given) {
                Some(v) => value = v,
                None => return Ok(Some(t_b2(given, &roots.project))),
            }
        }
        let shown = paths::resolve(cwd, &value);
        if paths::never_inside(&value) || value != value.trim() {
            return Ok(Some(t_b2(&shown, &roots.project)));
        }
        if paths::stream_name(&value) {
            return Ok(Some(t_b2n(&shown)));
        }
        let vars = roots.canon.readings(&value, cwd).map_err(|e| e.0)?;
        let mut all = vec![shown.clone()];
        all.extend(vars.iter().cloned());
        if need_write && paths::in_git_dir(&all) {
            return Ok(Some(t_b2g(&shown)));
        }
        if !paths::within(
            &vars,
            if need_write {
                &roots.write
            } else {
                &roots.read
            },
        ) {
            return Ok(Some(if need_write && paths::within(&vars, &roots.read) {
                ro_text(&vars, &shown, roots)
            } else {
                t_b2(&shown, &roots.project)
            }));
        }
        if need_write
            && vars
                .iter()
                .any(|x| paths::in_protected_claude(x, &roots.write))
        {
            return Ok(Some(t_b2c(&shown)));
        }
    }
    Ok(None)
}

/// `check`: `Ok(None)` allowed, `Ok(Some(text))` denied, `Err` an internal error (T-B8).
pub fn check(
    input: &Value,
    cfg: &Value,
    roots: &Roots,
    env: &Env,
) -> Result<Option<String>, String> {
    #[cfg(debug_assertions)]
    if (env.var)("GHORC_CONFINE_TEST_THROW").as_deref() == Some("1") {
        return Err("GHORC_CONFINE_TEST_THROW is set".into());
    }
    let tool = input.get("tool_name").and_then(Value::as_str).unwrap_or("");
    if !tool_allowed(input, cfg) {
        return Ok(Some(t_b1(if tool.is_empty() {
            "(unnamed tool)"
        } else {
            tool
        })));
    }
    let cwd = cwd_of(input, env);
    let empty = json!({});
    let ti = input
        .get("tool_input")
        .filter(|t| t.is_object())
        .unwrap_or(&empty);
    if let Some(r) = path_reason(tool, ti, &cwd, roots)? {
        return Ok(Some(r));
    }
    for (name, field) in [("Glob", "pattern"), ("Grep", "glob")] {
        let Some(v) = ti
            .get(field)
            .and_then(Value::as_str)
            .filter(|_| tool == name)
        else {
            continue;
        };
        if pattern_problem(v) {
            return Ok(Some(t_b3(if field == "glob" { "glob" } else { "Glob" }, v)));
        }
        let base = ti
            .get("path")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(".");
        if let Some(r) = prefix_reason(v, base, &cwd, roots).map_err(|e| e.0)? {
            return Ok(Some(r));
        }
    }
    if tool == "Bash" || tool == "PowerShell" {
        if !ti.get("command").is_some_and(Value::is_string) {
            return Err(format!("{tool} call without a command string"));
        }
        let text = ti.get("command").and_then(Value::as_str).unwrap_or("");
        return super::confine_cmd::command_reason(
            text,
            tool == "PowerShell",
            &super::confine_cmd::command_list(cfg),
            &cwd,
            roots,
        );
    }
    Ok(None)
}

/// Whether the key confines, read from the raw text first (`RAW_KEY`, F12) and then from the
/// parsed file: unless it is absent, "off", false or null, every value does.
fn raw_key_on(text: &str) -> bool {
    let mut at = 0;
    while let Some(i) = text[at..].find("\"subagents\"") {
        let rest =
            text[at + i + 11..].trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        if let Some(r) = rest.strip_prefix(':') {
            let r = r.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
            if !(r.starts_with("\"off\"") || r.starts_with("false") || r.starts_with("null")) {
                return true;
            }
        }
        at += i + 11;
    }
    false
}

/// `readKey`: `(on, parse error)` for the project file of `cfg`.
fn read_key(cfg: &Config) -> (bool, Option<String>) {
    let file = cfg.root.join(".claude").join("ghorc.json");
    let text = match std::fs::read(&file) {
        Ok(b) => String::from_utf8_lossy(&b).into_owned(),
        Err(e) => return (e.kind() != std::io::ErrorKind::NotFound, None),
    };
    if cfg.raw.is_object() {
        let v = cfg
            .raw
            .pointer("/isolation/subagents")
            .filter(|_| cfg.raw["isolation"].is_object());
        let on = !matches!(v, None | Some(Value::Null) | Some(Value::Bool(false)))
            && v != Some(&json!("off"));
        return (on, None);
    }
    let parse = match &cfg.invalid {
        Some(r) if cfg.raw.is_null() => {
            Some(r.strip_prefix("invalid JSON: ").unwrap_or(r).to_string())
        }
        _ => None,
    };
    (raw_key_on(&text), parse)
}

fn record_file(tmp: &Path, sid: &str) -> std::path::PathBuf {
    let safe: String = sid
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') {
                c
            } else {
                '_'
            }
        })
        .take(80)
        .collect();
    tmp.join(safe).join(RECORD)
}

/// The sticky record of a session (F3): read back only when it is an object with an isolation object.
fn read_record(tmp: &Path, sid: Option<&str>) -> Option<Value> {
    let bytes = super::read_private(&record_file(tmp, sid?)).ok()?;
    let v: Value = serde_json::from_slice(&bytes).ok()?;
    v.get("isolation")
        .is_some_and(Value::is_object)
        .then_some(v)
}

fn keep_record(tmp: &Path, sid: Option<&str>, raw: &Value) {
    let Some(sid) = sid else { return };
    let mut checks = Map::new();
    if let Some(f) = raw
        .pointer("/checks/fast")
        .filter(|_| raw["checks"].is_object())
    {
        checks.insert("fast".into(), f.clone());
    }
    let rec = json!({"isolation": iso(raw).clone(), "checks": checks});
    if read_record(tmp, Some(sid)).as_ref() != Some(&rec) {
        let _ = super::write_private(&record_file(tmp, sid), rec.to_string().as_bytes());
    }
}

/// What a call is judged with (`plan`): `None` not confined; `Some(Err(text))` a deny decided
/// without judging; `Some(Ok(cfg))` judge with that effective config.
fn plan(input: &Value, cfg: &Config, env: &Env, profile: bool) -> Option<Result<Value, String>> {
    let sid = input
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    if profile {
        return Some(Ok(if cfg.invalid.is_some() {
            json!({})
        } else {
            cfg.raw.clone()
        }));
    }
    if !truthy(input.get("agent_id")) {
        return None;
    }
    let (on, parse) = read_key(cfg);
    if !on {
        return read_record(env.tmp, sid).map(Ok);
    }
    if let Some(e) = parse {
        return Some(Err(t_b7(&format!("not valid JSON: {e}"))));
    }
    if let Some(why) = &cfg.invalid {
        return Some(Err(t_b7(why)));
    }
    keep_record(env.tmp, sid, &cfg.raw);
    Some(Ok(cfg.raw.clone()))
}

/// P1 for one PreToolUse call: the deny text (in the words of the session kind) or `None`.
pub fn p1(input: &Value, cfg: &Config, env: &Env) -> Option<String> {
    let profile = (env.var)("GHORC_PROFILE").is_some_and(|v| v.trim() == "1");
    let work = plan(input, cfg, env, profile)?;
    let reason = match work {
        Err(t) => Some(t),
        Ok(eff) => {
            JUDGING.store(if profile { 2 } else { 1 }, Ordering::Release);
            #[cfg(debug_assertions)]
            if let Some(ms) =
                (env.var)("GHORC_TEST_CONFINE_DELAY_MS").and_then(|v| v.parse::<u64>().ok())
            {
                std::thread::sleep(std::time::Duration::from_millis(ms));
            }
            let r = roots_of(input, &eff, env, profile)
                .map_err(|e| e.0)
                .and_then(|roots| check(input, &eff, &roots, env));
            JUDGING.store(0, Ordering::Release);
            match r {
                Ok(r) => r,
                Err(e) => Some(t_b8(&e)),
            }
        }
    };
    reason.map(|r| mapped(profile, r))
}

/// A subagent call (`agent_id`) whose session holds a sticky record.
pub fn has_record(input: &Value, tmp: &Path) -> bool {
    truthy(input.get("agent_id"))
        && read_record(
            tmp,
            input
                .get("session_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty()),
        )
        .is_some()
}

/// P1 alone, judged with the sticky record, for a call that found no project config (F3: "the
/// file gone"); every other rule needs the config, so nothing else is judged.
pub fn without_config(
    input: &Value,
    cwd: &Path,
    var: &dyn Fn(&str) -> Option<String>,
    tmp: &Path,
    proc_cwd: &Path,
) -> super::Decision {
    let cfg = Config {
        root: cwd.to_path_buf(),
        invalid: None,
        raw: Value::Null,
        agent_guard: false,
        heavy: super::config::HeavySet::new(&Value::Null),
    };
    let pc = proc_cwd.to_string_lossy();
    match p1(
        input,
        &cfg,
        &Env {
            var,
            tmp,
            proc_cwd: &pc,
        },
    ) {
        Some(reason) => super::Decision::Deny(1, "context-guard", reason),
        None => super::Decision::Allow,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patterns_and_keys() {
        for p in [
            "C:/x/**",
            "/etc/*",
            "~/x",
            "../x/*",
            "a/../../x",
            "\\etc\\*",
            "c:x",
            "{../x,y}/*",
            "{/etc,y}/*",
            "a/{b,..}/c",
            "{a,~}/x",
            "{a,C:/x}/y",
            "(../x|y)/*",
            "a\\..\\b",
            "{a,\\etc}/*",
        ] {
            assert!(pattern_problem(p), "{p}");
        }
        for p in [
            "src/**/*.cjs",
            "**/*.md",
            "{a,b}/*.md",
            "src/**/*.{cjs,js}",
            "a..b/*",
        ] {
            assert!(!pattern_problem(p), "{p}");
        }
        for k in [
            "file_path",
            "notebook_path",
            "path",
            "outputPath",
            "srcFile",
            "workDir",
            "out_path",
            "in_file",
            "tmp_dir",
            "paths",
            "FILE_PATH",
            "filepath",
        ] {
            assert!(path_key(k), "{k}");
        }
        for k in ["note", "content", "pattern", "url"] {
            assert!(!path_key(k), "{k}");
        }
        let deep = (0..20).fold(json!("x"), |v, _| json!({"file": v}));
        assert!(path_values(&deep, "", 0, &mut Vec::new()).is_err());
        let mut out = Vec::new();
        let v = json!({"a": [{"b": {"workDir": "w"}}], "paths": ["p", "q"], "note": "n"});
        path_values(&v, "", 0, &mut out).unwrap();
        out.sort();
        assert_eq!(out, ["p", "q", "w"]);
    }

    #[test]
    fn raw_key_and_profile_text() {
        assert!(raw_key_on(r#"{ "isolation": { "subagents": "on", }"#));
        assert!(raw_key_on(r#"{"subagents" :true"#));
        assert!(raw_key_on(r#"{"subagents":"#));
        for off in [
            r#"{"subagents": "off",}"#,
            r#"{"subagents":false"#,
            r#"{"subagents" : null"#,
            "{}",
        ] {
            assert!(!raw_key_on(off), "{off}");
        }
        assert_eq!(
            profile_text("isolation.subagents: a subagent x A subagent y"),
            "worker profile: a profiled worker x A profiled worker y"
        );
        assert_eq!(
            profile_text("isolation.subagents: subagent confinement is on"),
            "worker profile: confinement is on"
        );
        assert!(
            profile_text(T_B9)
                .starts_with("worker profile: the command could not be judged in time")
        );
    }

    #[test]
    fn main_root_from_worktree_path() {
        let sep = if WIN { "\\" } else { "/" };
        let p = format!("{sep}r{sep}.claude{sep}worktrees{sep}w");
        assert_eq!(
            main_root_of(&p, false).as_deref(),
            Some(format!("{sep}r").as_str())
        );
        assert_eq!(
            main_root_of(&format!("{sep}r{sep}.claude{sep}worktreesx{sep}w"), false),
            None
        );
        assert_eq!(main_root_of(&format!("{sep}r"), false), None);
    }
}
