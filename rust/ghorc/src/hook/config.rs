//! Config lookup without git (`docs/v2/hooks-plan.md` 1.1) and the keys of section 3, checked as
//! `lib/validate.cjs` checks them; other keys of 1.1.x are not read (except the F6 line).

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::SystemTime;

use serde_json::{Map, Value};

/// Most directories walked up from `cwd` (`root.cjs:87-98`).
const MAX_UP: usize = 64;
/// Backtracking limit of the `fancy-regex` fallback; past it a match is "cannot decide".
pub const BACKTRACK_LIMIT: usize = 100_000;

/// Rewrites a JS pattern (no `u` flag) to the syntax of the Rust crates with its JS meaning
/// (plan, section 3), or names what has no single meaning. `\d \w \b` are ASCII in JS; `\b` in a
/// class is a backspace; `.` stops at `\n \r U+2028 U+2029`; an escaped punctuation or non-ASCII
/// character is that character (`\<` is not a word boundary); `{` that is not a quantifier is a
/// literal; `--` in a class is a range end, not a set difference (as `&&` and `~~`); `\s` is
/// the Unicode class plus U+FEFF minus U+0085, as in JS. Refused (config error, O19): an escaped
/// letter that JS reads as itself but Rust as something else (`\a \e \z \A \p{..} \c..`), `\0`
/// before a digit, a short `\x`/`\u`, `{,n}` (JS: literal text; Rust: a quantifier), and a
/// backreference (`\1`, `\k<n>`; Q-H2-3).
/// `ascii_b`: `\b \B` as `(?-u:\b)` (the `regex` crate); else, for `fancy-regex`, which refuses
/// that, as the same test written with lookaround. `\d \w \D \W` outside a class are wrapped in
/// `(?-i:..)`, so the `i` flag does not fold the Kelvin sign or the long s into them (JS without
/// `u` does not). A class escape that ends a range (`[+-\d]`) is refused: JS reads it as three
/// literals, Rust as a range. The rewrite is linear in the pattern length.
pub fn js_classes(src: &str, ascii_b: bool) -> Result<String, String> {
    let mut out = String::with_capacity(src.len() + 16);
    let mut chars = src.chars().peekable();
    let mut in_class = false;
    // in a class: 0 nothing yet, 1 a single atom (may start a range), 2 a range end or a set
    let (mut prev, mut range_op) = (0u8, false);
    let hex = |s: &str, n: usize| s.len() >= n && s[..n].chars().all(|c| c.is_ascii_hexdigit());
    while let Some(c) = chars.next() {
        let class_atom = in_class;
        match c {
            '\\' => {
                let Some(e) = chars.next() else {
                    return Err("a trailing backslash".into());
                };
                let set = match e {
                    'd' | 'D' => Some("0-9"),
                    'w' | 'W' => Some("A-Za-z0-9_"),
                    _ => None,
                };
                if let Some(set) = set {
                    if in_class && range_op {
                        return Err(format!(
                            "`-\\{e}` in a class: JS reads a literal `-`, Rust a range; write the `-` as \\-"
                        ));
                    }
                    match (in_class, e.is_ascii_lowercase()) {
                        (false, low) => {
                            let neg = if low { "" } else { "^" };
                            out.push_str(&format!("(?-i:[{neg}{set}])"));
                        }
                        (true, true) => out.push_str(set),
                        (true, false) => out.push_str(&format!("[^{set}]")),
                    }
                    (prev, range_op) = (2, false);
                    continue;
                }
                match e {
                    'b' if in_class => out.push_str("\\x08"),
                    'B' if in_class => out.push('B'),
                    'b' | 'B' if ascii_b => out.push_str(&format!("(?-u:\\{e})")),
                    // JS `\b` is ASCII; `fancy-regex` has no `(?-u:\b)`, so the same test by lookaround
                    'b' => out.push_str(r"(?-i:(?<=[A-Za-z0-9_])(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])(?=[A-Za-z0-9_]))"),
                    'B' => out.push_str(r"(?-i:(?<=[A-Za-z0-9_])(?=[A-Za-z0-9_])|(?<![A-Za-z0-9_])(?![A-Za-z0-9_]))"),
                    's' if in_class && range_op => {
                        return Err("`-\\s` in a class: JS reads a literal `-`, Rust a range; write the `-` as \\-".into());
                    }
                    'S' if in_class && range_op => {
                        return Err("`-\\S` in a class: JS reads a literal `-`, Rust a range; write the `-` as \\-".into());
                    }
                    // JS `\s` is Unicode White_Space with U+FEFF and without U+0085
                    's' if in_class => out.push_str("[\\s\\x{FEFF}--\\x{85}]"),
                    'S' if in_class => out.push_str("[^\\s\\x{FEFF}--\\x{85}]"),
                    // no white space has a case: `(?-i:..)` saves the case folding of a huge class
                    's' => out.push_str("(?-i:[\\s\\x{FEFF}--\\x{85}])"),
                    'S' => out.push_str("(?-i:[^\\s\\x{FEFF}--\\x{85}])"),
                    'f' | 'n' | 'r' | 't' | 'v' => {
                        out.push('\\');
                        out.push(e);
                    }
                    '0' if !chars.peek().is_some_and(char::is_ascii_digit) => out.push_str("\\x00"),
                    // JS reads a group that did not take part as an empty match, `fancy-regex` fails it
                    '1'..='9' | 'k' if !in_class => {
                        return Err(format!("\\{e}: a backreference; write the text again"));
                    }
                    'x' | 'u' => {
                        let n = if e == 'x' { 2 } else { 4 };
                        let rest: String = chars.clone().take(n).collect();
                        if !hex(&rest, n) {
                            return Err(format!("\\{e} without {n} hex digits"));
                        }
                        out.push_str(&format!("\\x{{{rest}}}"));
                        for _ in 0..n {
                            chars.next();
                        }
                    }
                    e if e.is_ascii_alphanumeric() => {
                        return Err(format!(
                            "\\{e}: a letter in JS, another meaning in ghorc 2; write it plainly"
                        ));
                    }
                    e => out.push_str(&regex::escape(e.encode_utf8(&mut [0; 4]))),
                }
            }
            '[' if !in_class => {
                // JS: `[]` matches nothing, `[^]` any character; a `]` right after `[` closes the class
                let mut ahead = chars.clone();
                let (a, b) = (ahead.next(), ahead.next());
                if a == Some(']') {
                    out.push_str("[^\\x00-\\x{10FFFF}]");
                    advance(&mut chars, 1);
                } else if (a, b) == (Some('^'), Some(']')) {
                    out.push_str("[\\x00-\\x{10FFFF}]");
                    advance(&mut chars, 2);
                } else {
                    in_class = true;
                    (prev, range_op) = (0, false);
                    out.push(c);
                    if chars.peek() == Some(&'^') {
                        chars.next();
                        out.push('^');
                    }
                }
            }
            // Rust class set operators (`&&`, `~~`, `--`) and nested classes are plain characters in JS
            '&' | '~' if in_class => {
                out.push('\\');
                out.push(c);
            }
            // JS `--` in a class: a range to `-` after a single atom (`[+--9]`), a literal `-` that
            // starts a range at the class start (`[--x]`); after a range it has no single reading here
            '-' if in_class && chars.peek() == Some(&'-') => match prev {
                0 => out.push_str("\\-"),
                1 if !range_op => {
                    chars.next();
                    out.push_str("-\\-");
                    (prev, range_op) = (2, false);
                    continue;
                }
                _ => return Err("`--` after a range in a class: write the `-` as \\-".into()),
            },
            '-' if in_class && prev == 1 && !range_op && chars.peek() != Some(&']') => {
                out.push('-');
                range_op = true;
                continue;
            }
            '[' => out.push_str("\\["),
            ']' if in_class => {
                in_class = false;
                out.push(c);
            }
            ']' => out.push_str("\\]"),
            '.' if !in_class => out.push_str("(?-i:[^\\n\\r\\x{2028}\\x{2029}])"),
            '{' if !in_class => {
                // only digits and commas can make a quantifier: the look-ahead stops at anything else
                let rest: String = chars
                    .clone()
                    .take_while(|&c| c.is_ascii_digit() || c == ',')
                    .collect();
                let closed = chars.clone().nth(rest.chars().count()) == Some('}');
                let (lo, hi) = rest.split_once(',').unwrap_or((&rest, ""));
                let digits = |s: &str| s.chars().all(|c| c.is_ascii_digit());
                if closed && !lo.is_empty() && digits(lo) && digits(hi) {
                    out.push('{');
                    out.push_str(&rest);
                    out.push('}');
                    advance(&mut chars, rest.chars().count() + 1);
                } else if closed && lo.is_empty() && rest.contains(',') && digits(hi) {
                    return Err(format!(
                        "{{{rest}}}: plain text in JS, a quantifier in ghorc 2; write \\{{ for the text"
                    ));
                } else {
                    out.push_str("\\{");
                }
            }
            '}' if !in_class => out.push_str("\\}"),
            _ => out.push(c),
        }
        if class_atom && in_class {
            prev = if std::mem::take(&mut range_op) { 2 } else { 1 };
        }
    }
    Ok(out)
}

fn advance(chars: &mut std::iter::Peekable<std::str::Chars>, n: usize) {
    for _ in 0..n {
        chars.next();
    }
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
        let plain = regex::RegexBuilder::new(&js_classes(src, true)?)
            .case_insensitive(case_insensitive)
            .build();
        match plain {
            Ok(re) => Ok(Pattern::Plain(re)),
            Err(plain_err) => {
                let js = js_classes(src, false)?;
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

    /// JS `m = re.exec(text); m && m.index === 0`: the first match starts at 0. `Err` as above.
    pub fn at_start(&self, text: &str) -> Result<bool, String> {
        match self {
            Pattern::Plain(re) => Ok(re.find(text).is_some_and(|m| m.start() == 0)),
            Pattern::Fancy(re) => re
                .find(text)
                .map(|m| m.is_some_and(|m| m.start() == 0))
                .map_err(|e| e.to_string()),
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
    let gitdir = git_dir(dot_git)?;
    let common = fs::read_to_string(gitdir.join("commondir"));
    let common = common.map_or(gitdir.clone(), |c| resolve(&gitdir, Path::new(c.trim())));
    let named = common.file_name()?.eq_ignore_ascii_case(".git");
    common.parent().filter(|_| named).map(Path::to_path_buf)
}

/// Where the `.git` file `dot_git` points: its first line, `gitdir: <path>`.
fn git_dir(dot_git: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(dot_git).ok()?;
    let rel = text.lines().next()?.strip_prefix("gitdir:")?.trim();
    Some(resolve(dot_git.parent()?, Path::new(rel)))
}

/// The project of the window: the folder `root`; a linked worktree (its `gitdir` is
/// `<repo>/.git/worktrees/<name>`) is named after `<repo>`.
pub fn project_name(root: &Path) -> Option<String> {
    let main = git_dir(&root.join(".git")).and_then(|dir| {
        let mut up = dir.ancestors().skip(1);
        let mut is = |s| {
            up.next()?
                .file_name()?
                .eq_ignore_ascii_case(s)
                .then_some(())
        };
        is("worktrees")?;
        is(".git")?;
        Some(up.next()?.file_name()?.to_os_string())
    });
    let name = main.as_deref().or_else(|| root.file_name());
    name.map(|n| n.to_string_lossy().into_owned())
}

/// `findConfig` (`lib/config.cjs:31-59`) without git: `CLAUDE_PROJECT_DIR`, then `cwd` and its
/// ancestors up to the git root, then (only when `.git` there is a file) the main checkout.
/// `Err` when a place could not be looked at (access denied): the caller cannot decide.
pub fn find_config(cwd: &Path, project_dir: Option<String>) -> Result<Option<PathBuf>, String> {
    let probe = |d: &Path| {
        let p = d.join(".claude").join("ghorc.json");
        match p.try_exists() {
            Ok(true) => Ok(Some(p)),
            Ok(false) => Ok(None),
            Err(e) if e.kind() == std::io::ErrorKind::NotADirectory => Ok(None),
            Err(e) => Err(format!("{}: {e}", p.display())),
        }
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
    for d in &dirs {
        if let Some(hit) = probe(d)? {
            return Ok(Some(hit));
        }
    }
    let Some(top) = all.last() else {
        return Ok(None);
    };
    let dot_git = top.join(".git");
    if !dot_git.is_file() {
        return Ok(None);
    }
    match common_root(&dot_git) {
        Some(common) if !dirs.contains(&common) => probe(&common),
        _ => Ok(None),
    }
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

/// Compiles every `heavyCommands` pattern; a bad one is a problem (O19).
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
    gate: Vec<std::cell::OnceCell<Option<Gate>>>,
}

/// Q-H2-1: a text that no match of a pattern can come from is not worth compiling the pattern
/// for: the literals every match starts with (taken from the `regex-syntax` HIR, with its case
/// folding), or a word the text must hold.
pub(crate) struct Gate {
    lits: Vec<Vec<u8>>,
    at_start: bool,
}

impl Gate {
    /// `None` for a pattern `regex` does not parse (lookaround) or whose matches have no common start.
    fn prefix(src: &str) -> Option<Gate> {
        use regex_syntax::hir::literal::{ExtractKind, Extractor};
        let hir = regex_syntax::ParserBuilder::new()
            .case_insensitive(true)
            .build()
            .parse(&js_classes(src, true).ok()?)
            .ok()?;
        let seq = Extractor::new().kind(ExtractKind::Prefix).extract(&hir);
        let lits = seq.literals()?;
        (!lits.is_empty() && lits.iter().all(|l| !l.as_bytes().is_empty())).then(|| Gate {
            lits: lits.iter().map(|l| l.as_bytes().to_vec()).collect(),
            at_start: true,
        })
    }

    /// A lower-case ASCII word (no `k` or `s`: their Unicode folds are not ASCII) that every
    /// match holds, in a text of ASCII.
    pub(crate) fn word(word: &str) -> Gate {
        Gate {
            lits: vec![word.as_bytes().to_vec()],
            at_start: false,
        }
    }

    pub(crate) fn open(&self, text: &str) -> bool {
        if self.at_start {
            return self.lits.iter().any(|l| text.as_bytes().starts_with(l));
        }
        if !text.is_ascii() {
            return true;
        }
        let low = text.to_ascii_lowercase();
        self.lits
            .iter()
            .any(|l| low.as_bytes().windows(l.len()).any(|w| w == l))
    }
}

fn plain(src: &str) -> Option<regex::Regex> {
    regex::RegexBuilder::new(&js_classes(src, true).ok()?)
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
        let gate = src.iter().map(|_| std::cell::OnceCell::new()).collect();
        HeavySet { src, lazy, gate }
    }

    pub fn len(&self) -> usize {
        self.src.len()
    }

    pub fn is_empty(&self) -> bool {
        self.src.is_empty()
    }

    /// Whether pattern `i` matches `text`; `Err` when the backtracking limit was hit.
    pub fn is_match(&self, i: usize, text: &str) -> Result<bool, String> {
        self.check(i, text, false)
    }

    /// Whether the first match of pattern `i` in `text` starts at 0 (`cmd.cjs:1021-1022`).
    pub fn at_start(&self, i: usize, text: &str) -> Result<bool, String> {
        self.check(i, text, true)
    }

    fn check(&self, i: usize, text: &str, anchored: bool) -> Result<bool, String> {
        if anchored
            && self.gate[i]
                .get_or_init(|| Gate::prefix(&self.src[i]))
                .as_ref()
                .is_some_and(|g| !g.open(text))
        {
            return Ok(false);
        }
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
            Some(Lazy::Plain(re)) if anchored => Ok(re.find(text).is_some_and(|m| m.start() == 0)),
            Some(Lazy::Plain(re)) => Ok(re.is_match(text)),
            Some(Lazy::Fancy { src, relaxed, full }) => {
                if relaxed.as_ref().is_some_and(|r| !r.is_match(text)) {
                    return Ok(false);
                }
                match full.get_or_init(|| Pattern::compile(src, true).ok()) {
                    Some(p) if anchored => p.at_start(text),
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
/// were checked, this version and this build. A verdict is bound to the content, not only to the metadata.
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
        "v": crate::VERSION,
        "b": build_stamp()
    }))
}

/// Nanoseconds from 1970 to the last write; 0: Windows does not say.
pub(super) fn mtime_ns(m: &fs::Metadata) -> u128 {
    let since = |t: SystemTime| t.duration_since(std::time::UNIX_EPOCH).ok();
    (m.modified().ok().and_then(since)).map_or(0, |d| d.as_nanos())
}

/// This executable's mtime and size: every alpha build is `VERSION` 2.0.0-alpha.0, and a verdict
/// of one build must not outlive it (a later one may check more).
fn build_stamp() -> &'static str {
    static STAMP: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    STAMP.get_or_init(|| {
        std::env::current_exe()
            .and_then(fs::metadata)
            .map(|m| format!("{}-{}", mtime_ns(&m), m.len()))
            .unwrap_or_default()
    })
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

    fn lookup(cwd: &Path, pd: Option<String>) -> Option<PathBuf> {
        find_config(cwd, pd).unwrap()
    }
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
        assert_eq!(lookup(&b, pd), Some(fa));
        assert_eq!(lookup(&b, Some("  ".into())), Some(fb.clone()));
        assert_eq!(lookup(&b, None), Some(fb));
    }

    #[test]
    fn subdirectory_walks_up_to_the_git_root() {
        let root = tmp("sub");
        let f = with_config(&root, "{}");
        fs::create_dir_all(root.join(".git")).unwrap();
        let sub = root.join("a").join("b");
        fs::create_dir_all(&sub).unwrap();
        assert_eq!(lookup(&sub, None), Some(f));
        // a .git below the config stops the walk
        let inner = root.join("inner");
        fs::create_dir_all(inner.join(".git")).unwrap();
        assert_eq!(lookup(&inner, None), None);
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
        assert_eq!(lookup(&sub, None), Some(f));
        // a submodule: gitdir without commondir, not named .git → no main checkout
        let sm_git = main.join(".git").join("modules").join("sm");
        fs::create_dir_all(&sm_git).unwrap();
        let sm = tmp("wt-sm");
        fs::write(sm.join(".git"), format!("gitdir: {}\n", sm_git.display())).unwrap();
        assert_eq!(lookup(&sm, None), None);
        // relative gitdir
        let rel = main.join("nested");
        fs::create_dir_all(&rel).unwrap();
        fs::write(rel.join(".git"), "gitdir: ../.git/worktrees/linked\n").unwrap();
        assert_eq!(common_root(&rel.join(".git")), Some(main.clone()));
    }

    #[test]
    fn a_worktree_is_named_after_its_repository() {
        let base = tmp("name");
        let at = |dir: &str, dot_git: Option<&str>| {
            let d = base.join(dir);
            fs::create_dir_all(&d).unwrap();
            if let Some(text) = dot_git {
                fs::write(d.join(".git"), text).unwrap();
            }
            project_name(&d)
        };
        fs::create_dir_all(base.join("repo/.git/worktrees/wt")).unwrap();
        let full = format!(
            "gitdir: {}\n",
            base.join("repo/.git/worktrees/wt").display()
        );
        let inside = "repo/.claude/worktrees/in";
        for (dir, dot_git, name) in [
            ("wt", Some(full.as_str()), "repo"),
            ("rel", Some("gitdir: ../repo/.git/worktrees/wt\n"), "repo"),
            (inside, Some("gitdir: ../../../.git/worktrees/in\n"), "repo"),
            (
                "case",
                Some("gitdir: ..\\repo\\.GIT\\Worktrees\\wt"),
                "repo",
            ),
            ("repo", None, "repo"),
            ("sm", Some("gitdir: ../repo/.git/modules/x\n"), "sm"),
            ("bare", Some("gitdir: ../x.git/worktrees/bare\n"), "bare"),
            ("junk", Some("not a gitdir line"), "junk"),
            ("plain", None, "plain"),
        ] {
            assert_eq!(at(dir, dot_git).as_deref(), Some(name), "{dir}");
        }
    }

    #[test]
    fn no_config_no_git() {
        let d = tmp("none");
        assert_eq!(lookup(&d, None), None);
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
        let js = |s: &str, b: bool| js_classes(s, b).unwrap();
        assert_eq!(
            js("\\d\\W[\\w\\D\\b]\\b\\s", true),
            "(?-i:[0-9])(?-i:[^A-Za-z0-9_])[A-Za-z0-9_[^0-9]\\x08](?-u:\\b)(?-i:[\\s\\x{FEFF}--\\x{85}])"
        );
        assert_eq!(
            js("[]x[^]", false),
            "[^\\x00-\\x{10FFFF}]x[\\x00-\\x{10FFFF}]"
        );
        assert_eq!(js("[a&&b~~[c]\\/", true), "[a\\&\\&b\\~\\~\\[c]/");
        // JS meaning, not Unicode: a Cyrillic letter is not \w, an Arabic-Indic digit is not \d
        let p = Pattern::compile("^\\w+\\d\\b", true).unwrap();
        assert!(p.is_match("ab1 ").unwrap());
        assert!(!p.is_match("\u{44f}1 ").unwrap());
        assert!(!p.is_match("a\u{0663} ").unwrap());
    }

    /// H2, item 5: a class escape after a range `-` is refused; the rewrite is linear; `\b` is
    /// ASCII also in the `fancy-regex` path; `i` does not fold the Kelvin sign or the long s into
    /// `\w \d \W` (Q-H1-1).
    #[test]
    fn h1_leftovers() {
        for p in ["[+-\\d]", "[a-\\W]", "[+-\\s]", "[+-\\S]"] {
            let e = js_classes(p, true).unwrap_err();
            assert!(e.contains("write the `-` as"), "{p}: {e}");
        }
        assert!(js_classes("[\\d-]", true).is_ok());
        assert!(js_classes("[a-z\\d]", true).is_ok());
        let budget =
            std::time::Duration::from_millis(if cfg!(debug_assertions) { 500 } else { 50 });
        for (unit, n) in [
            ("[a]", 50_000),
            ("[]", 50_000),
            ("{", 100_000),
            ("{1", 50_000),
            ("x{1,", 40_000),
        ] {
            let p = unit.repeat(n);
            let t = std::time::Instant::now();
            let _ = js_classes(&p, true);
            let _ = js_classes(&p, false);
            assert!(t.elapsed() < budget, "{unit} x {n}: {:?}", t.elapsed());
        }
        // JS `\b` next to a non-ASCII letter: `\u{e9}t\b` does not end a word at `\u{e9}` in ASCII terms
        let fancy = Pattern::compile("\\bt\\b(?!x)", true).unwrap();
        assert!(matches!(fancy, Pattern::Fancy(_)));
        let plain = Pattern::compile("\\bt\\b", true).unwrap();
        for (text, want) in [
            ("t", true),
            ("\u{e9}t", true),
            ("at", false),
            ("\u{44f}t", true),
            ("t\u{e9}", true),
        ] {
            assert_eq!(plain.is_match(text).unwrap(), want, "plain {text}");
            assert_eq!(fancy.is_match(text).unwrap(), want, "fancy {text}");
        }
        let b_inner = Pattern::compile("a\\Bb(?!c)", true).unwrap();
        assert!(b_inner.is_match("ab").unwrap());
        assert!(!b_inner.is_match("a b").unwrap());
        // `i` and the ASCII classes: the Kelvin sign and the long s are not \w (JS without `u`)
        for p in ["^\\w$", "^\\w$(?!x)"] {
            let re = Pattern::compile(p, true).unwrap();
            assert!(
                re.is_match("k").unwrap() && re.is_match("S").unwrap(),
                "{p}"
            );
            assert!(
                !re.is_match("\u{212a}").unwrap() && !re.is_match("\u{17f}").unwrap(),
                "{p}"
            );
        }
        for p in ["^\\W$", "^\\W$(?!x)"] {
            let re = Pattern::compile(p, true).unwrap();
            assert!(
                re.is_match("\u{212a}").unwrap() && !re.is_match("k").unwrap(),
                "{p}"
            );
        }
    }

    /// Review r3, P1-2 and P2: each pattern against texts with the JS verdict (`new RegExp(p, 'i')`,
    /// node 22), or the refusal of a pattern whose meaning differs between JS and the Rust crates.
    #[test]
    fn js_escapes_braces_dot_and_class_ranges_keep_the_js_meaning() {
        let cases: &[(&str, &[(&str, bool)])] = &[
            // identity escapes are literals in JS; `\<` `\>` are word boundaries in `regex`
            (
                "npm test \\> out",
                &[("npm test > out", true), ("npm test  out", false)],
            ),
            ("a\\<b", &[("a<b", true), ("ab", false)]),
            (
                "a\\=b\\:c\\%d\\@e\\,f\\;g\\!h\\~i\\&j",
                &[("a=b:c%d@e,f;g!h~i&j", true)],
            ),
            ("npm\\ test", &[("npm test", true)]),
            ("a\\_b", &[("a_b", true)]),
            ("a\\-b\\/c\\#d\\\"e\\'f", &[("a-b/c#d\"e'f", true)]),
            ("\\$HOME", &[("$HOME", true), ("HOME", false)]),
            ("\\u0041b\\x41c", &[("aBac", true), ("ab", false)]),
            ("a\\0b", &[("a\0b", true)]),
            ("\\v\\f", &[("\u{b}\u{c}", true)]),
            ("[\\B]x", &[("bx", true), ("\u{8}x", false)]),
            // `--` in a class is a range end in JS, a set difference in `regex`
            ("x[+--9]y", &[("x,y", true), ("x9y", true), ("x.y", false)]),
            ("[--x]", &[("a", true), ("-", true), ("~", false)]),
            ("[^--x]", &[("a", false), ("~", true)]),
            ("[a-c-]", &[("-", true), ("b", true), ("d", false)]),
            ("[\\d-z]", &[("-", true), ("5", true)]),
            // `.` stops at line terminators in JS
            (
                "live-probes\\.mjs\\b(?!.*--plan\\b)",
                &[
                    ("live-probes.mjs\r--plan", true),
                    ("live-probes.mjs --plan", false),
                    ("live-probes.mjs x", true),
                ],
            ),
            ("^.$", &[("\u{2028}", false), ("\n", false), ("x", true)]),
            (
                "npm.test",
                &[("npm\u{2029}test", false), ("npm test", true)],
            ),
            // a brace that is not a quantifier is text in JS
            ("x{", &[("x{", true), ("x", false)]),
            ("x}", &[("x}", true)]),
            ("a{2}", &[("aa", true), ("a", false)]),
            ("a{1,}b{0,1}", &[("aab", true), ("b", false)]),
            ("{foo}", &[("{foo}", true)]),
            ("]", &[("]", true)]),
            ("[^]]x", &[("]]x", true), ("ax", false), ("]x", false)]),
            // JS `\s`: U+FEFF yes, U+0085 no; also inside a class and on the fancy path
            (
                "npm\\stest",
                &[
                    ("npm\u{feff}test", true),
                    ("npm\u{85}test", false),
                    ("npm\u{a0}test", true),
                ],
            ),
            ("\\S\\s\\S", &[("m\u{feff}t", true), ("m\u{85}t", false)]),
            ("[\\s\\S]x", &[("\u{85}x", true), ("\u{feff}x", true)]),
            ("[^\\sa]x", &[("\u{85}x", true), ("\u{feff}x", false)]),
            (
                "npm\\s(?!x)",
                &[("npm\u{feff}", true), ("npm\u{85}", false)],
            ),
        ];
        for (src, texts) in cases {
            let p = Pattern::compile(src, true).unwrap_or_else(|e| panic!("{src}: {e}"));
            for (t, want) in *texts {
                assert_eq!(p.is_match(t).unwrap(), *want, "/{src}/i on {t:?}");
            }
        }
        // a letter that JS reads as itself and Rust as something else, and `{,n}`: config errors
        for src in [
            "\\a",
            "a\\e",
            "foo\\z",
            "\\Anpm",
            "\\p{L}",
            "\\cJ",
            "a{,3}",
            "\\x4",
            "\\u41",
            "\\q",
            "[\\1]",
            "\\01",
            "x\\",
            "[a-c--x]",
            // Q-H2-3: a backreference is a config error (JS and Rust read a group that did not take part differently)
            "(a)\\1",
            "(a|b)\\1",
            "(a)|(b)\\2",
            "(?:(a)|b)(c)\\2",
            "(?<n>a)\\k<n>",
            "(a)+\\1",
            "(a){1,2}\\1",
            "(a)|\\1b",
            "(a)?\\1",
            "(a)*\\1",
            "(a){0,2}\\1",
            "\\1(a)",
            "(a\\1)",
            "(?:(a)|b)\\1",
            "(?!(a))\\1",
            "(?<n>a)?\\k<n>",
            "(?:(a)?)\\1",
            "\\k<n>(?<n>a)",
        ] {
            assert!(
                Pattern::compile(src, true).is_err(),
                "{src} must be refused"
            );
        }
    }

    /// Q-H2-1: the prefilter changes no answer: `HeavySet` says what the pattern says, for the
    /// patterns whose `|`, `(`, `)`, `[` and `]` once hid a top-level alternative.
    #[test]
    fn prefilter_keeps_the_answers() {
        let srcs = [
            "npm[(]x|yarn test",
            "npm[)]|yarn",
            "npm]|pnpm",
            "ab[[]|make",
            "^npm[(]x|^yarn",
            "^npm[)]|^yarn",
            "^ab[[]|^make",
            "npm[\\]]x|yarn",
            "a\\(b|yarn",
            "(?:npm|yarn) test",
            "^cargo\\s+test\\b",
            "^abc?d",
            "^kubectl x|^helm",
            "live-probes\\.mjs\\b(?!.*--plan\\b)",
            "^n",
        ];
        let texts = [
            "yarn test",
            "yarn",
            "YARN x",
            "npm(x",
            "npm)",
            "npm]",
            "pnpm i",
            "ab[",
            "make all",
            "NPM(X",
            "npm]x",
            "a(b",
            "cargo test",
            "CARGO  Test x",
            "cargo build",
            "ad",
            "abd",
            "abcd",
            "ls",
            "kubectl x",
            "KUBECTL x",
            "\u{212a}ubectl x",
            "helm x",
            "live-probes.mjs",
            "live-probes.mjs --plan",
            "npm test",
            "n",
            "",
        ];
        for src in srcs {
            let set = HeavySet::new(&json!({ "heavyCommands": [src] }));
            let Ok(want) = Pattern::compile(src, true) else {
                continue;
            };
            for t in texts {
                assert_eq!(
                    set.at_start(0, t).unwrap(),
                    want.at_start(t).unwrap(),
                    "/{src}/ at the start of {t:?}"
                );
            }
        }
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
