//! Config lookup without git (`docs/v2/hooks-plan.md` 1.1) and the keys of section 3, checked as
//! `lib/validate.cjs` checks them; other keys of 1.1.x are not read (except the F6 line).

use std::fs;
use std::path::{Component, Path, PathBuf};

use serde_json::{Map, Value};

/// Most directories walked up from `cwd` (`root.cjs:87-98`).
const MAX_UP: usize = 64;
/// Backtracking limit of the `fancy-regex` fallback; past it a match is "cannot decide".
pub const BACKTRACK_LIMIT: usize = 100_000;

/// Rewrites the escapes whose meaning differs between JS and the Rust crates to their JS meaning
/// (plan, section 3): `\d \w \b` are ASCII in JS; `\b` in a class is a backspace. `\s` stays the
/// Unicode class: it differs from JS only on U+0085 and U+FEFF, and an explicit JS list under `i`
/// costs more to compile than the whole pattern set. Everything else passes through. `ascii_b`: `\b` as `(?-u:\b)` (the `regex` crate;
/// `fancy-regex` refuses it and keeps the Unicode `\b`, which differs only next to a non-ASCII letter).
/// than Unicode classes under the `i` flag.
pub fn js_classes(src: &str, ascii_b: bool) -> String {
    let mut out = String::with_capacity(src.len() + 16);
    let mut chars = src.chars();
    let mut in_class = false;
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                let Some(e) = chars.next() else {
                    out.push('\\');
                    break;
                };
                let set = match e {
                    'd' | 'D' => Some("0-9"),
                    'w' | 'W' => Some("A-Za-z0-9_"),
                    _ => None,
                };
                match (set, in_class) {
                    (Some(set), false) => {
                        let neg = if e.is_ascii_uppercase() { "^" } else { "" };
                        out.push_str(&format!("[{neg}{set}]"));
                    }
                    (Some(set), true) if e.is_ascii_lowercase() => out.push_str(set),
                    (Some(set), true) => out.push_str(&format!("[^{set}]")),
                    (None, false) if ascii_b && (e == 'b' || e == 'B') => {
                        out.push_str(&format!("(?-u:\\{e})"));
                    }
                    (None, true) if e == 'b' => out.push_str("\\x08"),
                    (None, _) => {
                        out.push('\\');
                        out.push(e);
                    }
                }
            }
            '[' if !in_class => {
                // JS: `[]` matches nothing, `[^]` any character; a `]` right after `[` closes the class
                let rest = chars.as_str();
                if let Some(r) = rest.strip_prefix(']') {
                    out.push_str("[^\\x00-\\x{10FFFF}]");
                    chars = r.chars();
                } else if let Some(r) = rest.strip_prefix("^]") {
                    out.push_str("[\\x00-\\x{10FFFF}]");
                    chars = r.chars();
                } else {
                    in_class = true;
                    out.push(c);
                    if let Some(r) = rest.strip_prefix('^') {
                        out.push('^');
                        chars = r.chars();
                    }
                }
            }
            // Rust class set operators (`&&`, `~~`) and nested classes are plain characters in JS
            '&' | '~' if in_class => {
                out.push('\\');
                out.push(c);
            }
            '[' => out.push_str("\\["),
            ']' if in_class => {
                in_class = false;
                out.push(c);
            }
            _ => out.push(c),
        }
    }
    out
}

/// A compiled `heavyCommands` (or `isolation.allowTools`) pattern: `regex` first, `fancy-regex`
/// only for a pattern `regex` refused (lookaround).
pub enum Pattern {
    Plain(regex::Regex),
    Fancy(Box<fancy_regex::Regex>),
}

impl Pattern {
    /// `case_insensitive` is the JS `i` flag.
    pub fn compile(src: &str, case_insensitive: bool) -> Result<Pattern, String> {
        let plain = regex::RegexBuilder::new(&js_classes(src, true))
            .case_insensitive(case_insensitive)
            .build();
        match plain {
            Ok(re) => Ok(Pattern::Plain(re)),
            Err(plain_err) => {
                let js = js_classes(src, false);
                let src = if case_insensitive {
                    format!("(?i){js}")
                } else {
                    js
                };
                fancy_regex::RegexBuilder::new(&src)
                    .backtrack_limit(BACKTRACK_LIMIT)
                    .build()
                    .map(|re| Pattern::Fancy(Box::new(re)))
                    .map_err(|e| format!("{e}; regex: {}", first_line(&plain_err.to_string())))
            }
        }
    }

    /// `Err` when the backtracking limit was hit: the caller cannot decide.
    pub fn is_match(&self, text: &str) -> Result<bool, String> {
        match self {
            Pattern::Plain(re) => Ok(re.is_match(text)),
            Pattern::Fancy(re) => re.is_match(text).map_err(|e| e.to_string()),
        }
    }
}

fn first_line(s: &str) -> &str {
    s.lines()
        .rfind(|l| !l.trim().is_empty())
        .unwrap_or(s)
        .trim()
}

/// The project config as the hook sees it.
pub struct Config {
    /// The project root: the directory holding `.claude/ghorc.json`.
    pub root: PathBuf,
    /// The first fatal problem of the file (parse error, wrong type, bad pattern).
    pub invalid: Option<String>,
    /// The parsed file (`Null` when it is not JSON).
    pub raw: Value,
    pub agent_guard: bool,
    /// `heavyCommands`, compiled on first use (P4, H2).
    pub heavy: HeavySet,
}

fn non_blank(v: Option<String>) -> Option<String> {
    v.filter(|s| !s.trim().is_empty())
}

/// `path.resolve(base, p)`: absolute, with `.` and `..` folded lexically.
pub fn resolve(base: &Path, p: &Path) -> PathBuf {
    let joined = base.join(p);
    let mut out = PathBuf::new();
    for c in joined.components() {
        match c {
            Component::ParentDir => {
                if !out.pop() {
                    out.push(c);
                }
            }
            Component::CurDir => {}
            _ => out.push(c),
        }
    }
    out
}

/// Directories from `cwd` up to the first one holding `.git`, inclusive.
pub fn ancestors(cwd: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut dir = cwd.to_path_buf();
    for _ in 0..MAX_UP {
        out.push(dir.clone());
        if dir.join(".git").exists() {
            break;
        }
        match dir.parent() {
            Some(up) if up != dir => dir = up.to_path_buf(),
            _ => break,
        }
    }
    out
}

/// The main checkout of a linked worktree or submodule whose `.git` is the file `dot_git`:
/// `gitdir: <path>` → `<gitdir>/commondir` → the parent of the common dir when it is named `.git`
/// (what `git rev-parse --git-common-dir` gives, `root.cjs:46-58`).
pub fn common_root(dot_git: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(dot_git).ok()?;
    let rel = text.lines().next()?.strip_prefix("gitdir:")?.trim();
    let gitdir = resolve(dot_git.parent()?, Path::new(rel));
    let common = match fs::read_to_string(gitdir.join("commondir")) {
        Ok(c) => resolve(&gitdir, Path::new(c.trim())),
        Err(_) => gitdir,
    };
    if common.file_name()?.eq_ignore_ascii_case(".git") {
        common.parent().map(Path::to_path_buf)
    } else {
        None
    }
}

/// `findConfig` (`lib/config.cjs:31-59`) without git: `CLAUDE_PROJECT_DIR`, then `cwd` and its
/// ancestors up to the git root, then (only when `.git` there is a file) the main checkout.
pub fn find_config(cwd: &Path, project_dir: Option<String>) -> Option<PathBuf> {
    let probe = |d: &Path| {
        let p = d.join(".claude").join("ghorc.json");
        p.exists().then_some(p)
    };
    let mut dirs = Vec::new();
    if let Some(env) = non_blank(project_dir) {
        dirs.push(resolve(cwd, Path::new(&env)));
    }
    let all = ancestors(cwd);
    for d in &all {
        if !dirs.contains(d) {
            dirs.push(d.clone());
        }
    }
    if let Some(hit) = dirs.iter().find_map(|d| probe(d)) {
        return Some(hit);
    }
    let dot_git = all.last()?.join(".git");
    if !dot_git.is_file() {
        return None;
    }
    let common = common_root(&dot_git)?;
    if dirs.contains(&common) {
        return None;
    }
    probe(&common)
}

fn type_of(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/// The section 3 keys with the type of their default value (`lib/defaults.json`).
/// (key, type, [(subkey, type)]).
type Section = (
    &'static str,
    &'static str,
    &'static [(&'static str, &'static str)],
);

const SECTIONS: [Section; 6] = [
    ("heavyCommands", "array", &[]),
    (
        "git",
        "object",
        &[("guard", "boolean"), ("protectedBranches", "array")],
    ),
    ("agentGuard", "object", &[("enabled", "boolean")]),
    (
        "readGuard",
        "object",
        &[
            ("maxRepeat", "number"),
            ("maxImageBytes", "number"),
            ("mediaRoles", "array"),
            ("pdfPageBudget", "number"),
            ("mediaByteBudget", "number"),
            ("maxScreenshots", "number"),
        ],
    ),
    (
        "isolation",
        "object",
        &[
            ("subagents", "string"),
            ("extraDirs", "array"),
            ("allowTools", "array"),
            ("commands", "array"),
        ],
    ),
    ("checks", "object", &[("fast", "string")]),
];

fn each<'a>(sec: &'a Map<String, Value>, key: &str) -> impl Iterator<Item = (usize, &'a Value)> {
    sec.get(key)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
}

fn is_absolute(s: &str) -> bool {
    let b = s.as_bytes();
    Path::new(s).is_absolute()
        || s.starts_with('/')
        || s.starts_with('\\')
        || (b.len() >= 3
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && (b[2] == b'\\' || b[2] == b'/'))
}

/// The fatal problems of the section 3 keys, in `validate.cjs` order and wording.
pub fn problems(data: &Value) -> Vec<String> {
    let Some(obj) = data.as_object() else {
        return vec!["the root must be an object".into()];
    };
    let mut out = Vec::new();
    for (key, want, subs) in SECTIONS {
        let Some(v) = obj.get(key) else { continue };
        if type_of(v) != want {
            out.push(format!("{key}: expected {want}, got {}", type_of(v)));
            continue;
        }
        let Some(sec) = v.as_object() else { continue };
        for (sub, sub_want) in subs {
            if let Some(sv) = sec.get(*sub)
                && type_of(sv) != *sub_want
            {
                out.push(format!(
                    "{key}.{sub}: expected {sub_want}, got {}",
                    type_of(sv)
                ));
            }
        }
    }
    if let Some(git) = obj.get("git").and_then(Value::as_object) {
        for (i, b) in each(git, "protectedBranches") {
            if b.as_str().is_none_or(|s| s.trim().is_empty()) {
                out.push(format!(
                    "git.protectedBranches[{i}]: must be a non-empty string"
                ));
            }
        }
    }
    if let Some(iso) = obj.get("isolation").and_then(Value::as_object) {
        if let Some(s) = iso.get("subagents").and_then(Value::as_str)
            && s != "off"
            && s != "on"
        {
            out.push(format!(
                "isolation.subagents: expected \"off\" or \"on\", got {}",
                Value::from(s)
            ));
        }
        for (i, v) in each(iso, "extraDirs") {
            if !v.as_str().is_some_and(is_absolute) {
                out.push(format!("isolation.extraDirs[{i}]: not an absolute path"));
            }
        }
        for (i, v) in each(iso, "allowTools") {
            match v.as_str() {
                None => out.push(format!("isolation.allowTools[{i}]: not a string")),
                Some(p) => {
                    if let Err(e) = Pattern::compile(p, false) {
                        out.push(format!("isolation.allowTools[{i}]: {e}"));
                    }
                }
            }
        }
        for (i, v) in each(iso, "commands") {
            let ok = v
                .as_str()
                .is_some_and(|s| !s.trim().is_empty() && !s.contains(['(', ')', '\r', '\n']));
            if !ok {
                out.push(format!(
                    "isolation.commands[{i}]: must be a non-empty command without ( ) or a line break"
                ));
            }
        }
    }
    out
}

/// Compiles every `heavyCommands` pattern; a bad one is a problem (О19).
fn heavy_problems(data: &Value, out: &mut Vec<String>) {
    let Some(arr) = data.get("heavyCommands").and_then(Value::as_array) else {
        return;
    };
    for (i, p) in arr.iter().enumerate() {
        match p.as_str() {
            None => out.push(format!("heavyCommands[{i}]: not a string")),
            Some("") => out.push(format!(
                "heavyCommands[{i}]: an empty pattern matches everything"
            )),
            Some(src) => {
                if let Err(e) = Pattern::compile(src, true) {
                    out.push(format!("heavyCommands[{i}]: regex does not compile ({e})"));
                }
            }
        }
    }
}

/// `src` without its lookaround groups (`(?=`, `(?!`, `(?<=`, `(?<!`): a lookaround is a zero-width
/// condition, so the pattern without it matches every text the full pattern matches. `None` when
/// there is nothing to strip or the groups do not balance.
pub fn strip_lookaround(src: &str) -> Option<String> {
    let b = src.as_bytes();
    let mut out = String::with_capacity(src.len());
    let (mut i, mut start, mut stripped) = (0, 0, false);
    let mut in_class = false;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 1,
            b'[' => in_class = true,
            b']' => in_class = false,
            b'(' if !in_class => {
                let rest = &src[i..];
                let look = ["(?=", "(?!", "(?<=", "(?<!"]
                    .iter()
                    .any(|p| rest.starts_with(p));
                if look {
                    let end = group_end(b, i)?;
                    out.push_str(&src[start..i]);
                    start = end + 1;
                    i = end;
                    stripped = true;
                }
            }
            _ => {}
        }
        i += 1;
    }
    out.push_str(&src[start..]);
    stripped.then_some(out)
}

/// Index of the `)` closing the group opened at `open`.
fn group_end(b: &[u8], open: usize) -> Option<usize> {
    let (mut depth, mut i, mut in_class) = (0usize, open, false);
    while i < b.len() {
        match b[i] {
            b'\\' => i += 1,
            b'[' => in_class = true,
            b']' => in_class = false,
            b'(' if !in_class => depth += 1,
            b')' if !in_class => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// One `heavyCommands` pattern as compiled on demand.
enum Lazy {
    Plain(regex::Regex),
    /// Lookaround: the stripped pattern first (cheap `regex`), `fancy-regex` only when it matches.
    Fancy {
        src: String,
        relaxed: Option<regex::Regex>,
        full: std::cell::OnceCell<Option<Pattern>>,
    },
}

/// The `heavyCommands` of a config. Nothing is compiled until a command is checked (P4), and a
/// lookaround pattern goes to `fancy-regex` only when its stripped form matched; so a call that
/// checks no command compiles nothing. A pattern that does not compile is skipped: the config is
/// invalid then, and P4 works with the patterns that do (plan, section 4).
#[derive(Default)]
pub struct HeavySet {
    src: Vec<String>,
    lazy: Vec<std::cell::OnceCell<Option<Lazy>>>,
}

fn plain(src: &str) -> Option<regex::Regex> {
    regex::RegexBuilder::new(&js_classes(src, true))
        .case_insensitive(true)
        .build()
        .ok()
}

impl HeavySet {
    pub fn new(raw: &Value) -> HeavySet {
        let src: Vec<String> = raw
            .get("heavyCommands")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect();
        let lazy = src.iter().map(|_| std::cell::OnceCell::new()).collect();
        HeavySet { src, lazy }
    }

    pub fn len(&self) -> usize {
        self.src.len()
    }

    pub fn is_empty(&self) -> bool {
        self.src.is_empty()
    }

    /// Whether pattern `i` matches `text`; `Err` when the backtracking limit was hit.
    pub fn is_match(&self, i: usize, text: &str) -> Result<bool, String> {
        let lazy = self.lazy[i].get_or_init(|| {
            let src = &self.src[i];
            Some(match plain(src) {
                Some(re) => Lazy::Plain(re),
                None => Lazy::Fancy {
                    src: src.clone(),
                    relaxed: strip_lookaround(src).and_then(|r| plain(&r)),
                    full: std::cell::OnceCell::new(),
                },
            })
        });
        match lazy {
            None => Ok(false),
            Some(Lazy::Plain(re)) => Ok(re.is_match(text)),
            Some(Lazy::Fancy { src, relaxed, full }) => {
                if relaxed.as_ref().is_some_and(|r| !r.is_match(text)) {
                    return Ok(false);
                }
                match full.get_or_init(|| Pattern::compile(src, true).ok()) {
                    Some(p) => p.is_match(text),
                    None => Ok(false),
                }
            }
        }
    }

    /// The first pattern that matches `text`.
    pub fn first_match(&self, text: &str) -> Result<Option<usize>, String> {
        for i in 0..self.len() {
            if self.is_match(i, text)? {
                return Ok(Some(i));
            }
        }
        Ok(None)
    }
}

/// Key of a verdict in the validity cache: the file, its mtime and size, a hash of the bytes that
/// were checked, and this binary. A verdict is bound to the content, not only to the metadata.
fn cache_key(file: &Path, bytes: &[u8]) -> Option<Value> {
    use std::hash::{Hash, Hasher};
    let mut h = std::hash::DefaultHasher::new();
    bytes.hash(&mut h);
    let m = fs::metadata(file).ok()?;
    let mtime = m
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    Some(serde_json::json!({
        "m": mtime.to_string(),
        "s": m.len(),
        "h": format!("{:016x}", h.finish()),
        "v": crate::VERSION
    }))
}

/// The first fatal problem of the file, from `<tmp>/config-valid-2.json` when the key matches,
/// else by the full check (which compiles every pattern), then stored. The cache is read only
/// from a private directory and never through a link; one that cannot be read is a miss, one that
/// cannot be written is skipped.
fn validity(file: &Path, bytes: &[u8], raw: &Value, tmp: Option<&Path>) -> Option<String> {
    let full = || {
        let mut found = problems(raw);
        heavy_problems(raw, &mut found);
        found.into_iter().next()
    };
    let (Some(tmp), Some(key)) = (tmp, cache_key(file, bytes)) else {
        return full();
    };
    let cache_file = tmp.join("config-valid-2.json");
    let name = file.to_string_lossy().into_owned();
    let mut cache = super::read_private(&cache_file)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    if let Some(hit) = cache.get(&name)
        && hit.get("key") == Some(&key)
    {
        match hit.get("reason") {
            Some(Value::Null) => return None,
            Some(Value::String(r)) => return Some(r.clone()),
            _ => {}
        }
    }
    let reason = full();
    if cache.len() >= 64 {
        cache.clear();
    }
    cache.insert(name, serde_json::json!({"key": key, "reason": reason}));
    let _ = super::write_private(&cache_file, Value::Object(cache).to_string().as_bytes());
    reason
}

/// Reads and checks the config file found by [`find_config`]; `tmp` holds the validity cache
/// (`None`: always the full check).
pub fn load(file: &Path, tmp: Option<&Path>) -> Config {
    let root = file
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .unwrap_or_default();
    let (raw, invalid) = match fs::read(file) {
        Err(e) => (Value::Null, Some(format!("cannot read: {e}"))),
        Ok(bytes) => {
            let text = String::from_utf8_lossy(&bytes);
            let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
            match serde_json::from_str::<Value>(text) {
                Ok(v) => {
                    let invalid = validity(file, &bytes, &v, tmp);
                    (v, invalid)
                }
                Err(e) => (Value::Null, Some(format!("invalid JSON: {e}"))),
            }
        }
    };
    let agent_guard = invalid.is_some()
        || raw.pointer("/agentGuard/enabled").and_then(Value::as_bool) != Some(false);
    let heavy = HeavySet::new(&raw);
    Config {
        root,
        invalid,
        raw,
        agent_guard,
        heavy,
    }
}

/// F6: keys that did something in 1.1.x and that ghorc 2 does not enforce, when the file turns them on.
pub fn not_enforced(raw: &Value) -> Vec<&'static str> {
    let on = |p: &str| raw.pointer(p).and_then(Value::as_bool) == Some(true);
    let mut out = Vec::new();
    if on("/ciRetry/enabled") {
        out.push("ciRetry.enabled");
    }
    let mode = raw.pointer("/commentTone/mode").and_then(Value::as_str);
    if on("/commentTone/enabled") || matches!(mode, Some("observe" | "enforce")) {
        out.push("commentTone");
    }
    for (p, name) in [
        ("/heavyGuard/requireLeadEnv", "heavyGuard.requireLeadEnv"),
        ("/heavyGuard/agentsWhenFree", "heavyGuard.agentsWhenFree"),
    ] {
        if on(p) {
            out.push(name);
        }
    }
    if raw
        .pointer("/heavySlots/slots")
        .and_then(Value::as_f64)
        .is_some_and(|n| n > 0.0)
    {
        out.push("heavySlots.slots");
    }
    for (p, name) in [
        ("/readGuard/leadNoMedia", "readGuard.leadNoMedia"),
        ("/handoff/pushGuard", "handoff.pushGuard"),
        ("/handoff/stickyOnCompact", "handoff.stickyOnCompact"),
        ("/capacity/enabled", "capacity.enabled"),
    ] {
        if on(p) {
            out.push(name);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ghorc-h1-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn with_config(dir: &Path, text: &str) -> PathBuf {
        fs::create_dir_all(dir.join(".claude")).unwrap();
        let f = dir.join(".claude").join("ghorc.json");
        fs::write(&f, text).unwrap();
        f
    }

    #[test]
    fn project_dir_comes_first_then_cwd() {
        let a = tmp("pd-a");
        let b = tmp("pd-b");
        let fa = with_config(&a, "{}");
        let fb = with_config(&b, "{}");
        let pd = Some(a.to_string_lossy().into_owned());
        assert_eq!(find_config(&b, pd), Some(fa));
        assert_eq!(find_config(&b, Some("  ".into())), Some(fb.clone()));
        assert_eq!(find_config(&b, None), Some(fb));
    }

    #[test]
    fn subdirectory_walks_up_to_the_git_root() {
        let root = tmp("sub");
        let f = with_config(&root, "{}");
        fs::create_dir_all(root.join(".git")).unwrap();
        let sub = root.join("a").join("b");
        fs::create_dir_all(&sub).unwrap();
        assert_eq!(find_config(&sub, None), Some(f));
        // a .git below the config stops the walk
        let inner = root.join("inner");
        fs::create_dir_all(inner.join(".git")).unwrap();
        assert_eq!(find_config(&inner, None), None);
    }

    #[test]
    fn linked_worktree_finds_the_main_checkout() {
        let main = tmp("wt-main");
        let f = with_config(&main, "{}");
        let wt_git = main.join(".git").join("worktrees").join("linked");
        fs::create_dir_all(&wt_git).unwrap();
        fs::write(wt_git.join("commondir"), "../..\n").unwrap();
        let linked = tmp("wt-linked");
        fs::write(
            linked.join(".git"),
            format!("gitdir: {}\n", wt_git.display()),
        )
        .unwrap();
        let sub = linked.join("src");
        fs::create_dir_all(&sub).unwrap();
        assert_eq!(find_config(&sub, None), Some(f));
        // a submodule: gitdir without commondir, not named .git → no main checkout
        let sm_git = main.join(".git").join("modules").join("sm");
        fs::create_dir_all(&sm_git).unwrap();
        let sm = tmp("wt-sm");
        fs::write(sm.join(".git"), format!("gitdir: {}\n", sm_git.display())).unwrap();
        assert_eq!(find_config(&sm, None), None);
        // relative gitdir
        let rel = main.join("nested");
        fs::create_dir_all(&rel).unwrap();
        fs::write(rel.join(".git"), "gitdir: ../.git/worktrees/linked\n").unwrap();
        assert_eq!(common_root(&rel.join(".git")), Some(main.clone()));
    }

    #[test]
    fn no_config_no_git() {
        let d = tmp("none");
        assert_eq!(find_config(&d, None), None);
    }

    #[test]
    fn section_3_types_and_values() {
        let cases = [
            (json!([1]), "the root must be an object"),
            (
                json!({"heavyCommands": "npm test"}),
                "heavyCommands: expected array, got string",
            ),
            (
                json!({"git": {"guard": "yes"}}),
                "git.guard: expected boolean, got string",
            ),
            (
                json!({"git": {"protectedBranches": ["main", " "]}}),
                "git.protectedBranches[1]: must be a non-empty string",
            ),
            (
                json!({"agentGuard": {"enabled": 1}}),
                "agentGuard.enabled: expected boolean, got number",
            ),
            (
                json!({"readGuard": {"maxRepeat": "3"}}),
                "readGuard.maxRepeat: expected number, got string",
            ),
            (
                json!({"readGuard": []}),
                "readGuard: expected object, got array",
            ),
            (
                json!({"isolation": {"subagents": "yes"}}),
                "isolation.subagents: expected \"off\" or \"on\", got \"yes\"",
            ),
            (
                json!({"isolation": {"extraDirs": ["rel/dir"]}}),
                "isolation.extraDirs[0]: not an absolute path",
            ),
            (
                json!({"isolation": {"commands": ["ls (x)"]}}),
                "isolation.commands[0]: must be a non-empty command without ( ) or a line break",
            ),
            (
                json!({"isolation": {"allowTools": [5]}}),
                "isolation.allowTools[0]: not a string",
            ),
            (
                json!({"checks": {"fast": 1}}),
                "checks.fast: expected string, got number",
            ),
        ];
        for (data, want) in cases {
            assert_eq!(
                problems(&data).first().map(String::as_str),
                Some(want),
                "{data}"
            );
        }
        // keys outside section 3 are not checked
        let fine = json!({"thresholds": 5, "heavyCommand": ["x"], "isolation": {"sandbox": "zz", "extraDirs": ["C:\\x", "/y"]}});
        assert!(problems(&fine).is_empty(), "{:?}", problems(&fine));
    }

    #[test]
    fn heavy_patterns_regex_fancy_and_bad() {
        let mut p = Vec::new();
        let raw = json!({"heavyCommands": ["\\bnpm\\s+test\\b", "live\\.mjs\\b(?!.*--plan\\b)", "([", "", 5]});
        heavy_problems(&raw, &mut p);
        assert!(
            p[0].starts_with("heavyCommands[2]: regex does not compile"),
            "{p:?}"
        );
        assert_eq!(
            p[1],
            "heavyCommands[3]: an empty pattern matches everything"
        );
        assert_eq!(p[2], "heavyCommands[4]: not a string");
        assert!(matches!(
            Pattern::compile("\\bnpm\\b", true),
            Ok(Pattern::Plain(_))
        ));
        assert!(matches!(
            Pattern::compile("a(?!b)", true),
            Ok(Pattern::Fancy(_))
        ));
        let set = HeavySet::new(&raw);
        assert_eq!(set.len(), 3, "strings only, the empty one left out");
        assert!(set.is_match(0, "NPM  test").unwrap());
        assert!(set.is_match(1, "node LIVE.mjs --x").unwrap());
        assert!(!set.is_match(1, "node live.mjs --plan").unwrap());
        assert!(
            !set.is_match(1, "ls").unwrap(),
            "the stripped form refuses, no fancy-regex"
        );
        assert!(!set.is_match(2, "([").unwrap(), "a bad pattern is skipped");
        assert_eq!(set.first_match("x live.mjs").unwrap(), Some(1));
        assert_eq!(set.first_match("ls").unwrap(), None);
    }

    #[test]
    fn strip_lookaround_and_js_classes() {
        assert_eq!(strip_lookaround("a(?=b)c(?!d(e))f").as_deref(), Some("acf"));
        assert_eq!(
            strip_lookaround("x(?<=y)(?<!z)(?<n>w)").as_deref(),
            Some("x(?<n>w)")
        );
        assert_eq!(strip_lookaround("[(?=]x\\(?!y)").as_deref(), None);
        assert_eq!(strip_lookaround("a(?!b").as_deref(), None);
        assert_eq!(
            js_classes("\\d\\W[\\w\\D\\b]\\b\\s", true),
            "[0-9][^A-Za-z0-9_][A-Za-z0-9_[^0-9]\\x08](?-u:\\b)\\s"
        );
        assert_eq!(
            js_classes("[]x[^]\\b", false),
            "[^\\x00-\\x{10FFFF}]x[\\x00-\\x{10FFFF}]\\b"
        );
        assert_eq!(js_classes("[a&&b~~[c]\\/", true), "[a\\&\\&b\\~\\~\\[c]\\/");
        // JS meaning, not Unicode: a Cyrillic letter is not \w, an Arabic-Indic digit is not \d
        let p = Pattern::compile("^\\w+\\d\\b", true).unwrap();
        assert!(p.is_match("ab1 ").unwrap());
        assert!(!p.is_match("я1 ").unwrap());
        assert!(!p.is_match("a\u{0663} ").unwrap());
    }

    #[test]
    fn load_reports_the_first_problem_and_keeps_agent_guard_on() {
        let d = tmp("load");
        let f = with_config(&d, "{\"agentGuard\":{\"enabled\":false}}");
        let c = load(&f, None);
        assert!(c.invalid.is_none());
        assert!(!c.agent_guard);
        assert_eq!(c.root, d);
        with_config(
            &d,
            "{\"agentGuard\":{\"enabled\":false},\"heavyCommands\":[\"([\"]}",
        );
        let c = load(&f, None);
        assert!(c.invalid.unwrap().starts_with("heavyCommands[0]"));
        assert!(c.agent_guard, "an invalid config runs P6 with its default");
        with_config(&d, "{ not json");
        assert!(load(&f, None).invalid.unwrap().starts_with("invalid JSON"));
    }

    #[test]
    fn validity_cache_hit_miss_and_garbage() {
        let d = tmp("cache");
        let cache = d.join("tmp");
        let f = with_config(&d, "{\"heavyCommands\":[\"x(?!y)\"]}");
        assert!(load(&f, Some(&cache)).invalid.is_none());
        let file = cache.join("config-valid-2.json");
        let mut v: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        let name = f.to_string_lossy().into_owned();
        v[&name]["reason"] = json!("planted");
        fs::write(&file, v.to_string()).unwrap();
        assert_eq!(
            load(&f, Some(&cache)).invalid.as_deref(),
            Some("planted"),
            "a hit skips the check"
        );
        // same size and mtime, other bytes: the content hash misses
        let mtime = fs::metadata(&f).unwrap().modified().unwrap();
        fs::write(&f, "{\"heavyCommands\":[\"x(?!y(\"]}").unwrap();
        fs::File::options()
            .write(true)
            .open(&f)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        assert!(
            load(&f, Some(&cache))
                .invalid
                .unwrap()
                .starts_with("heavyCommands[0]"),
            "same metadata, other content: full check"
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&f, "{\"heavyCommands\":[\"([\"]}").unwrap();
        assert!(
            load(&f, Some(&cache))
                .invalid
                .unwrap()
                .starts_with("heavyCommands[0]"),
            "another key: full check"
        );
        fs::write(&file, "{ bad").unwrap();
        assert!(
            load(&f, Some(&cache))
                .invalid
                .unwrap()
                .starts_with("heavyCommands[0]"),
            "garbage: full check"
        );
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn f6_lists_only_keys_turned_on() {
        let raw = json!({
            "ciRetry": {"enabled": true}, "commentTone": {"enabled": false, "mode": "enforce"},
            "heavyGuard": {"requireLeadEnv": true, "agentsWhenFree": false}, "heavySlots": {"slots": 2},
            "readGuard": {"leadNoMedia": true}, "handoff": {"pushGuard": true, "stickyOnCompact": false},
            "capacity": {"enabled": true}
        });
        assert_eq!(
            not_enforced(&raw),
            [
                "ciRetry.enabled",
                "commentTone",
                "heavyGuard.requireLeadEnv",
                "heavySlots.slots",
                "readGuard.leadNoMedia",
                "handoff.pushGuard",
                "capacity.enabled"
            ]
        );
        assert!(
            not_enforced(&json!({"heavySlots": {"slots": 0}, "commentTone": {"mode": ""}}))
                .is_empty()
        );
    }
}
