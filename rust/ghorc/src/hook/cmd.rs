//! Command reading for P1 and P3–P5: the port of `scripts/lib/cmd.cjs` (plan, section 1.2).
//!
//! A command is cut into segments on `&& || ; | & ( ) { } $(`, a line break and backticks. Quoted
//! text is blanked first, but the quoted argument of a shell wrapper (`bash -c`, `cmd /c`,
//! `powershell -Command`, `iex`, `env -S`, `npx -c`, `script -c`, `flock -c`) is inlined, and
//! `$(..)` or backticks inside double quotes stay segments. Heredoc bodies are not commands. For
//! the PowerShell tool and `powershell`/`pwsh` wrappers the command is also read with PowerShell
//! quoting. More readings of the same command (line continuations joined, quotes and escapes
//! dropped, a quoted program in command position, scripts sent to a shell on stdin,
//! `-EncodedCommand`) only add segments. [`variants`] then peels wrappers off one segment.
//!
//! The JS regular expressions are kept in JS syntax and translated by [`js_classes`] (JS meaning
//! of `\s \w \d \b .`). The `regex` crate has no lookaround and no backreference, so: a lookahead
//! at the end of a pattern is written as a group named `la` whose text is not part of the match
//! (the crate tries the alternatives in the same order as JS, so the first match is the same);
//! `(["'])..\1` is written as two alternatives; the two negative lookaheads in the middle of a
//! pattern are spelled as the words they allow (comments at `ENV_WRAPPER` and `WRAP_HEAD`). Every
//! search is linear, nothing backtracks, and reading never fails: a command that cannot be read
//! is matched as written, as in 1.1.x (`hooks.md:239`).
//!
//! Left out of the port, by the approved differences: the `<tmp>/workers/` and `worker.cjs` forms
//! (O13), `hcSendTargets` (O5), `isPaneSend` and the interlocutor (O6).

use std::cell::{Cell, RefCell};
use std::collections::{BTreeSet, HashSet};
use std::sync::LazyLock;

use regex::Captures;

use super::config::{Gate, js_classes};

/// A fixed pattern of this module: a JS regular expression compiled with its JS meaning.
pub(crate) struct Re {
    re: regex::Regex,
    /// The group that stands for a final lookahead: the match ends where it starts.
    la: Option<usize>,
}

impl Re {
    fn new(js: &str, ci: bool) -> Re {
        let src = js_classes(js, true).unwrap_or_else(|e| panic!("cmd.rs pattern {js}: {e}"));
        let re = regex::RegexBuilder::new(&src)
            .case_insensitive(ci)
            .build()
            .unwrap_or_else(|e| panic!("cmd.rs pattern {js}: {e}"));
        let la = re.capture_names().position(|n| n == Some("la"));
        Re { re, la }
    }

    /// JS `test`.
    pub(crate) fn test(&self, s: &str) -> bool {
        self.re.is_match(s)
    }

    /// JS `m = re.exec(s); m && m.index === 0` (`cmd.cjs:1021-1022`).
    pub(crate) fn at_start(&self, s: &str) -> bool {
        self.re.find(s).is_some_and(|m| m.start() == 0)
    }

    fn span(&self, c: &Captures) -> (usize, usize) {
        let m = c.get(0).expect("group 0");
        let end = self
            .la
            .and_then(|i| c.get(i))
            .map_or(m.end(), |l| l.start());
        (m.start(), end)
    }

    /// JS `exec`: the first match and its span (a final lookahead is not part of it).
    fn exec<'h>(&self, s: &'h str) -> Option<(Captures<'h>, usize, usize)> {
        let c = self.re.captures(s)?;
        let (a, b) = self.span(&c);
        Some((c, a, b))
    }

    /// JS `replace` with a function: the first match, or every match when `global`.
    fn replace(&self, s: &str, global: bool, mut f: impl FnMut(&Captures) -> String) -> String {
        let mut out = String::new();
        let (mut last, mut pos) = (0, 0);
        while pos <= s.len() {
            let Some(c) = self.re.captures_at(s, pos) else {
                break;
            };
            let (a, b) = self.span(&c);
            out.push_str(&s[last..a]);
            out.push_str(&f(&c));
            last = b;
            if !global {
                break;
            }
            pos = match (b > a, s[b..].chars().next()) {
                (true, _) => b,
                (false, Some(ch)) => b + ch.len_utf8(),
                (false, None) => break,
            };
        }
        out.push_str(&s[last..]);
        out
    }

    /// `replace(re, '')` of an anchored pattern.
    fn strip(&self, s: &str) -> String {
        self.replace(s, false, |_| String::new())
    }

    /// JS `split`.
    fn split<'h>(&self, s: &'h str) -> Vec<&'h str> {
        self.re.split(s).collect()
    }
}

macro_rules! re {
    ($name:ident, $ci:expr, $src:expr) => {
        static $name: LazyLock<Re> = LazyLock::new(|| Re::new(&$src, $ci));
    };
}

/// JS `\s`: Unicode White_Space, plus U+FEFF, minus U+0085.
pub fn js_ws(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// JS `trim()`.
fn trim(s: &str) -> &str {
    s.trim_matches(js_ws)
}

/// JS `s.split(/\s+/).filter(Boolean)`.
fn split_ws(s: &str) -> Vec<&str> {
    s.split(js_ws).filter(|w| !w.is_empty()).collect()
}

/// `replace(/^.*[\\/]/, '')`: the text after the last slash of a word.
fn base_name(p: &str) -> &str {
    p.rfind(['\\', '/']).map_or(p, |i| &p[i + 1..])
}

/// `^(?:\S*[\\/])?(?:name1|name2..)(?:\.exe)?$` with the `i` flag, on one word.
fn is_prog(word: &str, names: &[&str]) -> bool {
    let b = base_name(word);
    let b = match b.len().checked_sub(4) {
        Some(n) if b.is_char_boundary(n) && b[n..].eq_ignore_ascii_case(".exe") => &b[..n],
        _ => b,
    };
    names.iter().any(|n| b.eq_ignore_ascii_case(n))
}

/// `replace(/^(["'])([\s\S]*)\1$/, '$2')`.
fn unq(t: &str) -> &str {
    let b = t.as_bytes();
    if b.len() >= 2 && (b[0] == b'"' || b[0] == b'\'') && b[b.len() - 1] == b[0] {
        &t[1..t.len() - 1]
    } else {
        t
    }
}

/// The text with every match replaced by spaces of the same length (in bytes, so offsets keep).
fn mask(re: &Re, s: &str, global: bool) -> String {
    re.replace(s, global, |c| " ".repeat(c.get(0).map_or(0, |m| m.len())))
}

/// Pushes `s` unless it is there already.
struct Uniq {
    out: Vec<String>,
    seen: HashSet<String>,
}

impl Uniq {
    fn new() -> Uniq {
        Uniq {
            out: Vec::new(),
            seen: HashSet::new(),
        }
    }
    fn push(&mut self, s: String) -> bool {
        if self.seen.contains(&s) {
            return false;
        }
        self.seen.insert(s.clone());
        self.out.push(s);
        true
    }
}

// ---- terminal hosts: the verb moved up front (canonical) ----------------------------------------

const HC_DANGEROUS: [&str; 4] = ["run", "exec", "keys", "interrupt"];
const HERDR_DANGEROUS: [(&str, &[&str]); 3] = [
    ("agent", &["start", "prompt", "send-keys"]),
    ("pane", &["run", "send-keys", "send-text"]),
    ("tab", &["create"]),
];
const TMUX_DANGEROUS: [&str; 12] = [
    "send-keys",
    "send",
    "paste-buffer",
    "pasteb",
    "new-window",
    "neww",
    "split-window",
    "splitw",
    "new-session",
    "new",
    "kill-pane",
    "killp",
];
const WEZTERM_DANGEROUS: [&str; 4] = ["send-text", "spawn", "split-pane", "kill-pane"];
const WTCLI_DANGEROUS: [&str; 3] = ["new-tab", "send-keys", "kill-pane"];
const WT_DANGEROUS: [&str; 4] = ["new-tab", "nt", "split-pane", "sp"];

/// hc, herdr, tmux, wezterm cli, wtcli and wt take global options with a value, so a pattern
/// cannot tell where the subcommand starts: the first dangerous verb (or verb pair) after the
/// program name - else, for hc, the first `send` - is moved right behind the program name.
fn canonical(v: &str) -> Option<String> {
    let t = trim(v);
    let words: Vec<&str> = if t.is_empty() { vec![""] } else { split_ws(t) };
    let low: Vec<String> = words[1..].iter().map(|w| w.to_lowercase()).collect();
    let find = |set: &[&str]| low.iter().position(|w| set.contains(&w.as_str()));
    let head = words[0];
    let i = if is_prog(head, &["hc"]) {
        find(&HC_DANGEROUS).or_else(|| low.iter().position(|w| w == "send"))
    } else if is_prog(head, &["herdr"]) {
        low.iter().enumerate().position(|(k, w)| {
            HERDR_DANGEROUS
                .iter()
                .any(|(a, b)| a == w && low.get(k + 1).is_some_and(|n| b.contains(&n.as_str())))
        })
    } else if is_prog(head, &["tmux"]) {
        find(&TMUX_DANGEROUS)
    } else if is_prog(head, &["wtcli"]) {
        find(&WTCLI_DANGEROUS)
    } else if is_prog(head, &["wt"]) {
        find(&WT_DANGEROUS)
    } else if is_prog(head, &["wezterm"]) {
        let c = low.iter().position(|w| w == "cli")?;
        let j = low
            .iter()
            .enumerate()
            .position(|(k, w)| k > c && WEZTERM_DANGEROUS.contains(&w.as_str()))?;
        let mut out = vec![head, "cli"];
        out.extend(&words[1 + j..]);
        return Some(out.join(" "));
    } else {
        return None;
    };
    let mut out = vec![head];
    out.extend(&words[1 + i?..]);
    Some(out.join(" "))
}

// ---- wrappers ---------------------------------------------------------------------------------

const ENV_PREFIX_SRC: &str = r"^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+";
re!(ENV_PREFIX, false, ENV_PREFIX_SRC);
re!(RUNNER_PREFIX, true, r"^(?:npm\s+run|npx)\s+");
const SHELLS: &str = r"(?:\S*[\\/])?(?:bash|sh|zsh|dash|ksh|cmd|powershell|pwsh)(?:\.exe)?";
/// env with a path and its options (cmd.cjs:173-179). JS `-(?![iv0]*S\S)\w*` (an option that is
/// not an attached `-S` string) is spelled as the words it allows: `-`, then `[iv0]*`, then
/// nothing, `s` alone, or a word character other than `i v 0 s` and the rest; the `\s+` after it
/// makes it a whole word either way (`[^\Wiv0s]` written as its set, see `NOT_START`).
/// `--(?=\s)` before `\s+` is plain `--`.
const ENV_WRAPPER: &str = r"(?:\S*[\\/])?env(?:\.exe)?\s+(?:(?:-[iv0]*[uCa]\s+\S+|-[iv0]*(?:[A-HJ-RT-UW-Za-hj-rt-uw-z1-9_]\w*|s)?|--(?:unset|chdir|argv0)\s+\S+|--|--[\w-]+(?:=\S*)?|[A-Za-z_][A-Za-z0-9_]*=\S*)\s+)*(?:-[iv0]*S(?<la>\S))?";
const XARGS_WRAPPER: &str =
    r"(?:\S*[\\/])?xargs(?:\.exe)?\s+(?:(?:-[InPsEdaLJ]\s*\S+|--[\w-]+(?:=\S+)?|-\w+)\s+)*";
re!(
    WRAPPER_PREFIX,
    true,
    format!(
        r"^(?:{SHELLS}(?:\s+(?:[-/][\w:-]+|\w+))*?\s+(?:-[A-Za-z]*c|/[ckr]|-command)\s+|call\s+|time\s+|exec\s+|{ENV_WRAPPER}|command\s+|nohup\s+)"
    )
);
const WRAPPER_PATH: &str = r"(?:\S*[\\/])?";
const NICE_WRAPPER: &str = r"(?:\S*[\\/])?nice(?:\.exe)?\s+(?:(?:-n\s*\S+|--adjustment(?:=|\s+)\S+|--?\d+|--?[A-Za-z][\w-]*)\s+)*";
const STDBUF_WRAPPER: &str = r"(?:\S*[\\/])?stdbuf(?:\.exe)?\s+(?:(?:-[ioe]\s*\S+|--(?:input|output|error)(?:=|\s+)\S+)\s+)+";
// sudo's options are case-sensitive (-H and -P take no value, -h and -p do): no `i` flag.
re!(
    SUDO_PREFIX,
    false,
    format!(
        r"^{WRAPPER_PATH}[Ss][Uu][Dd][Oo](?:\.[Ee][Xx][Ee])?\s+(?:(?:-[A-Za-z]*[ughpCDRrTU]\s+\S+|--(?:user|group|host|prompt|chdir|role|type|other-user|close-from)(?:=|\s+)\S+|--?[A-Za-z][\w-]*)\s+)*"
    )
);
const DOAS_WRAPPER: &str = r"(?:\S*[\\/])?doas(?:\.exe)?\s+(?:(?:-[uC]\s*\S+|-\w+)\s+)*";
const WATCH_WRAPPER: &str = r"(?:\S*[\\/])?watch(?:\.exe)?\s+(?:(?:-[ni]\s*\S+|--interval(?:=|\s+)\S+|--?[A-Za-z][\w-]*)\s+)*";
const PARALLEL_WRAPPER: &str = r"(?:\S*[\\/])?parallel(?:\.exe)?\s+(?:(?:-[jnNSalLsmXC]\s+\S+|--(?:jobs|max-args|max-procs|sshlogin|arg-file|delimiter)(?:=|\s+)\S+|--?[A-Za-z][\w-]*(?:=\S+)?)\s+)*";
const IONICE_WRAPPER: &str = r"(?:\S*[\\/])?ionice(?:\.exe)?\s+(?:(?:-[cn]\s*\S+|--(?:class|classdata)(?:=|\s+)\S+|--?[A-Za-z][\w-]*)\s+)*";
const CHRT_WRAPPER: &str = r"(?:\S*[\\/])?chrt(?:\.exe)?\s+(?:--?[A-Za-z][\w-]*\s+)*\d+\s+";
const TASKSET_WRAPPER: &str = r"(?:\S*[\\/])?taskset(?:\.exe)?\s+(?:-[A-Za-z]+\s+)*(?:(?:-c|--cpu-list)\s+\S+|0x[0-9a-f]+|\d[0-9a-f]*)\s+";
const FIND_WRAPPER: &str =
    r"(?:\S*[\\/])?find(?:\.exe)?\s+(?:\S+\s+)*?-(?:exec|execdir|ok|okdir)\s+";
const IEX_HEAD: &str = r"(?:Invoke-Expression|iex|eval)\s+(?:-Command\s+)?";
const SETSID_WRAPPER: &str =
    r"(?:\S*[\\/])?setsid(?:\.exe)?\s+(?:(?:-[wcf]+|--(?:wait|ctty|fork))\s+)*";
const START_WRAPPER: &str = r#"start\s+(?:""\s+|"[^"]*"\s+)?(?:\/[A-Za-z]+\s+)*"#;
re!(
    EXTRA_PREFIX,
    true,
    format!(
        "^(?:{XARGS_WRAPPER}|{NICE_WRAPPER}|{STDBUF_WRAPPER}|{SETSID_WRAPPER}|{START_WRAPPER}|{DOAS_WRAPPER}|{WATCH_WRAPPER}|{PARALLEL_WRAPPER}|{IONICE_WRAPPER}|{CHRT_WRAPPER}|{TASKSET_WRAPPER}|{FIND_WRAPPER}|{IEX_HEAD})"
    )
);
// The slot wrapper up to `run`; its options are read word by word (peel_slot). v2: `ghorc
// run [options] -- cmd` (O4); the 1.1.x `node heavy-slot.cjs run` stays readable until H4.
re!(
    SLOT_START,
    true,
    r"^(?:node(?:\.exe)?\s+(?:-[\w-]+(?:=\S+)?\s+)*\S*heavy-slot\.cjs|(?:\S*[\\/])?ghorc(?:\.exe)?)\s+run\s+"
);
const PS_VAR: &str = r"\$(?:\{[^}]*\}|[A-Za-z_][\w:.]*)";
re!(X2_FLOW, true, r"^(?:!|if|then|else|elif|while|until|do)\s+");
re!(
    X2_ASSIGN,
    false,
    format!(r"^{PS_VAR}(?:\s*,\s*{PS_VAR})*\s*[-+*/%]?=\s*")
);
re!(
    X2_REDIR,
    false,
    r"^(?:\d*>>?\s*[^\s&|<>]+\s+|\d*<\s*[^\s&|<>]+\s+)+"
);
re!(X2_AT, false, r"^@+(?<la>\S)");
re!(
    X2_WSL,
    true,
    format!(
        r"^{WRAPPER_PATH}wsl(?:\.exe)?\s+(?:(?:(?:-[duDU]|--(?:distribution|user|cd))\s+\S+|--?[A-Za-z][\w-]*)\s+)*(?:--\s+)?"
    )
);
re!(
    X2_COREPACK,
    true,
    format!(r"^{WRAPPER_PATH}corepack(?:\.exe)?\s+")
);
re!(
    X2_CROSS_ENV,
    true,
    format!(r"^{WRAPPER_PATH}cross-env(?:\.exe)?\s+(?:--?[\w-]+\s+)*")
);
re!(X2_BUILTIN, true, r"^(?:builtin|coproc)\s+");
re!(
    X2_POWERSHELL,
    true,
    format!(
        r"^{WRAPPER_PATH}(?:powershell|pwsh)(?:\.exe)?\s+(?:(?:-(?:ExecutionPolicy|ep|WindowStyle|w|InputFormat|OutputFormat|WorkingDirectory|Version|ConfigurationName)\s+\S+|-[A-Za-z]+)\s+)*"
    )
);
re!(
    NPX_PREFIX,
    true,
    r"^(?:npx|npm\s+(?:exec|x))\s+(?:(?:(?:-p|--package|--prefix|-w|--workspace)(?:=|\s+)\S+|--?[A-Za-z][\w-]*(?:=\S+)?|--)\s+)*"
);
re!(
    NODE_RUNNER,
    true,
    r"^node(?:\.exe)?\s+(?:-[\w-]+(?:=\S+)?\s+)*(?:\S*[\\/])?node_modules[\\/](?:\.bin[\\/](vitest|playwright)(?:\.cmd)?|(vitest)[\\/](?:dist[\\/])?(?:vitest|cli)\.m?js|(?:@playwright[\\/]test|(playwright))[\\/]cli\.js)(?<la>\s|$)"
);
re!(
    NPM_OPTS,
    true,
    r"^npm((?:\s+(?:(?:--prefix|-C|--workspace|-w)(?:=|\s+)\S+|-[\w-]+(?:=\S+)?))+)(?<la>\s)"
);
re!(NPM_RUN_SCRIPT, true, r"^npm\s+run-script\b");
re!(NPM_T, true, r"^npm\s+(?:t|tst)(?<la>\s|$)");

/// `HEAD_PATH` (cmd.cjs:238): the program word without its directory and one `.cmd .bat .exe
/// .ps1 .com` (`C:\x\npm.cmd test` -> `npm test`); unchanged when the name holds another character.
fn head_path(f: &str) -> String {
    let w_end = f.find(js_ws).unwrap_or(f.len());
    let name = base_name(&f[..w_end]);
    let ok = |c: char| c.is_ascii_alphanumeric() || "_.@+-".contains(c);
    if name.is_empty() || !name.chars().all(ok) {
        return f.to_string();
    }
    let n = name.len();
    let short = match n.checked_sub(4) {
        Some(k) if k >= 1 => {
            let ext = &name[k..];
            [".cmd", ".bat", ".exe", ".ps1", ".com"]
                .iter()
                .any(|e| ext.eq_ignore_ascii_case(e))
                .then(|| &name[..k])
        }
        _ => None,
    };
    format!("{}{}", short.unwrap_or(name), &f[w_end..])
}

// ---- heads read word by word (cmd.cjs:265-449) ------------------------------------------------

/// One word: its text, end, the start of the next word (or the end of the text), and whether
/// whitespace follows it.
#[derive(Clone, Copy)]
struct Word<'a> {
    t: &'a str,
    n: usize,
    blank: bool,
}

/// The words of `text` after `from`, read lazily.
struct Words<'a> {
    text: &'a str,
    list: RefCell<Vec<(usize, usize)>>,
    pos: Cell<usize>,
}

impl<'a> Words<'a> {
    fn new(text: &'a str, from: usize) -> Words<'a> {
        Words {
            text,
            list: RefCell::new(Vec::new()),
            pos: Cell::new(from),
        }
    }

    fn at(&self, i: usize) -> Option<Word<'a>> {
        let mut list = self.list.borrow_mut();
        while list.len() <= i + 1 && self.pos.get() < self.text.len() {
            let rest = &self.text[self.pos.get()..];
            let Some(s) = rest.find(|c| !js_ws(c)) else {
                self.pos.set(self.text.len());
                break;
            };
            let s = self.pos.get() + s;
            let e = self.text[s..]
                .find(js_ws)
                .map_or(self.text.len(), |k| s + k);
            list.push((s, e));
            self.pos.set(e);
        }
        let &(s, e) = list.get(i)?;
        let n = list.get(i + 1).map_or(self.text.len(), |w| w.0);
        Some(Word {
            t: &self.text[s..e],
            n,
            blank: e < self.text.len(),
        })
    }

    /// An option of a flag and its value word: to `i + 2`, the value being blank too.
    fn value_kid(&self, i: usize, kids: &mut Vec<usize>) {
        if self.at(i + 1).is_some_and(|v| v.blank) {
            kids.push(i + 2);
        }
    }
}

/// Depth-first search over word positions, each tried once, alternatives in the order the 1.1.x
/// regular expressions tried them. `end(i)`: the offset where the head ends at word `i`.
fn head_search(
    kids: impl Fn(usize) -> Vec<usize>,
    end: impl Fn(usize) -> Option<usize>,
    lazy: bool,
) -> Option<usize> {
    struct Frame {
        i: usize,
        ks: Option<Vec<usize>>,
        k: usize,
        ended: bool,
    }
    let frame = |i| Frame {
        i,
        ks: None,
        k: 0,
        ended: false,
    };
    let mut seen = HashSet::from([0usize]);
    let mut stack = vec![frame(0)];
    while let Some(f) = stack.last_mut() {
        if lazy && !f.ended {
            f.ended = true;
            if let Some(r) = end(f.i) {
                return Some(r);
            }
        }
        let i = f.i;
        let ks = f.ks.get_or_insert_with(|| kids(i));
        if f.k < ks.len() {
            let j = ks[f.k];
            f.k += 1;
            if seen.insert(j) {
                stack.push(frame(j));
            }
            continue;
        }
        if !lazy && let Some(r) = end(i) {
            return Some(r);
        }
        stack.pop();
    }
    None
}

fn alpha(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphabetic())
}

fn wordy(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `^--(?:name1|..)(?:(=)(.+)|$)` with the `i` flag: `Some(true)` with an attached value.
fn long_opt(t: &str, names: &[&str]) -> Option<bool> {
    let rest = t.strip_prefix("--")?;
    names.iter().find_map(|n| {
        let head = rest.get(..n.len())?;
        if !head.eq_ignore_ascii_case(n) {
            return None;
        }
        match &rest[n.len()..] {
            "" => Some(false),
            v if v.starts_with('=') && v.len() > 1 => Some(true),
            _ => None,
        }
    })
}

/// One head: `(text, from, accept, wrap)` -> the offset after the head and the whitespace behind
/// it. `accept(offset)` says whether the text there is acceptable (the quote after a wrapper).
fn head(
    name: &str,
    text: &str,
    from: usize,
    accept: &dyn Fn(usize) -> bool,
    wrap: bool,
) -> Option<usize> {
    let w = Words::new(text, from);
    let kids = |i: usize| -> Vec<usize> {
        let mut out = Vec::new();
        let Some(x) = w.at(i).filter(|x| x.blank) else {
            return out;
        };
        let t = x.t;
        let dash = t.strip_prefix('-');
        match name {
            "script" => {
                if t.len() == 2 && dash.is_some_and(|d| "iotemIOTEM".contains(d)) {
                    w.value_kid(i, &mut out);
                }
                let long = t.strip_prefix("--").is_some_and(|r| {
                    let k = r.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'));
                    let k = k.unwrap_or(r.len());
                    k > 0 && (k == r.len() || (r[k..].starts_with('=') && r.len() > k + 1))
                });
                if dash.is_some_and(alpha) || long {
                    out.push(i + 1);
                }
            }
            "flock" => {
                if t.len() >= 2
                    && t.starts_with('-')
                    && matches!(t.as_bytes()[1], b'w' | b'W' | b'e' | b'E')
                {
                    if t.len() > 2 {
                        out.push(i + 1);
                    } else {
                        w.value_kid(i, &mut out);
                    }
                }
                match long_opt(t, &["timeout", "wait", "conflict-exit-code"]) {
                    Some(true) => out.push(i + 1),
                    Some(false) => w.value_kid(i, &mut out),
                    None => {}
                }
                let d = t.strip_prefix("--").or(dash).unwrap_or("");
                if t.starts_with('-')
                    && d.starts_with(|c: char| c.is_ascii_alphabetic())
                    && wordy(d)
                {
                    out.push(i + 1);
                }
            }
            "timeout" => {
                if let Some(d) = dash {
                    let letters = &d[..d
                        .find(|c: char| !c.is_ascii_alphabetic())
                        .unwrap_or(d.len())];
                    for (q, c) in letters.char_indices().rev() {
                        if matches!(c, 'k' | 's' | 'K' | 'S') {
                            if q + 2 == t.len() {
                                w.value_kid(i, &mut out);
                            } else {
                                out.push(i + 1);
                            }
                        }
                    }
                }
                match long_opt(t, &["kill-after", "signal"]) {
                    Some(true) => out.push(i + 1),
                    Some(false) => w.value_kid(i, &mut out),
                    None => {}
                }
                let word = |s: &str| {
                    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                };
                if t.strip_prefix("--").is_some_and(wordy) || dash.is_some_and(word) {
                    out.push(i + 1);
                }
            }
            "chroot" => {
                match long_opt(t, &["userspec", "groups"]) {
                    Some(true) => out.push(i + 1),
                    Some(false) => w.value_kid(i, &mut out),
                    None => {}
                }
                if t.strip_prefix("--").is_some_and(wordy) {
                    out.push(i + 1);
                }
            }
            _ => {
                // slot: --opt=v, or --opt with or without a value word
                let Some(r) = t
                    .strip_prefix("--")
                    .filter(|r| r.starts_with(|c: char| c.is_ascii_alphabetic()))
                else {
                    return out;
                };
                let k = r.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'));
                match k.map(|k| &r[k..]) {
                    Some(v) if v.starts_with('=') => out.push(i + 1),
                    Some(_) => {}
                    None => {
                        if w.at(i + 1).is_some_and(|v| v.blank && v.t != "--") {
                            out.push(i + 2);
                        }
                        out.push(i + 1);
                    }
                }
            }
        }
        out
    };
    let end = |i: usize| -> Option<usize> {
        let x = w.at(i).filter(|x| x.blank)?;
        let t = x.t;
        let r = match name {
            "script" => {
                let d = t.strip_prefix('-')?;
                (d.ends_with(['c', 'C']) && d.bytes().all(|b| b.is_ascii_alphabetic()))
                    .then_some(x.n)?
            }
            "flock" => {
                let c = w
                    .at(i + 1)
                    .filter(|c| c.blank && c.t.eq_ignore_ascii_case("-c"));
                if wrap && c.is_none() {
                    return None;
                }
                c.map_or(x.n, |c| c.n)
            }
            "timeout" => {
                let l = t.to_ascii_lowercase();
                let num = |s: &str| {
                    let s = s.strip_suffix(['s', 'm', 'h', 'd']).unwrap_or(s);
                    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit() || b == b'.')
                };
                (l == "inf" || l == "infinity" || num(&l)).then_some(x.n)?
            }
            "chroot" => x.n,
            _ => (t == "--").then_some(x.n)?,
        };
        accept(r).then_some(r)
    };
    head_search(kids, end, name == "script")
}

const ANY: &dyn Fn(usize) -> bool = &|_| true;
re!(
    WORD_HEAD,
    true,
    r"^(?:\S*[\\/])?(g?timeout|chroot|flock|script)(?:\.exe)?\s+"
);

/// `replace(EXTRA_PREFIX, '')` with the four heads read by word.
fn peel_extra(s: &str) -> String {
    let Some((c, _, b)) = WORD_HEAD.exec(s) else {
        return EXTRA_PREFIX.strip(s);
    };
    let name = c[1].to_ascii_lowercase();
    let name = name.strip_prefix('g').unwrap_or(&name);
    match head(name, s, b, ANY, false) {
        Some(r) => s[r..].to_string(),
        None => s.to_string(),
    }
}

/// The slot wrapper peeled: the head up to `run` by pattern, its options by word.
fn peel_slot(s: &str) -> String {
    let Some((_, _, b)) = SLOT_START.exec(s) else {
        return s.to_string();
    };
    match head("slot", s, b, ANY, false) {
        Some(r) => s[r..].to_string(),
        None => s.to_string(),
    }
}

// ---- quotes -----------------------------------------------------------------------------------

const BASH_DQ: &str = r#""(?:[^"\\]|\\.)*""#;
const PS_DQ: &str = r#""(?:[^"\x60]|\x60[\s\S])*""#;
const SQ: &str = "'[^']*'";
/// JS `(?!start\b)\w+` before `\s+` is a whole word other than `start` (any case), spelled out:
/// in `cmd /c start "title" hc run claude` the title is blanked, not inlined.
/// `[^\Ws]` is written as the word characters without `s` and `S` (the same set; a negated
/// negated class costs the `regex` crate milliseconds to fold under `i`).
const NOT_START: &str = r"(?:[A-RT-Za-rt-z0-9_]\w*|s(?:[A-SU-Za-su-z0-9_]\w*)?|st(?:[B-Zb-z0-9_]\w*)?|sta(?:[A-QS-Za-qs-z0-9_]\w*)?|star(?:[A-SU-Za-su-z0-9_]\w*)?|start\w+)";
const SHELLS_OTHER: &str = r"(?:\S*[\\/])?(?:bash|sh|zsh|dash|ksh|powershell|pwsh)(?:\.exe)?";
const SHELL_CMD: &str = r"(?:\S*[\\/])?cmd(?:\.exe)?";
const ENV_S_HEAD: &str = r"(?:\S*[\\/])?env(?:\.exe)?\s+(?:-\w+\s+)*?-S\s+";
const NPX_C_HEAD: &str = r"(?:npx|npm\s+(?:exec|x))\s+(?:-\S+\s+)*?(?:-c|--call)\s+";

fn wrap_head() -> String {
    format!(
        r"(^|[\s;&|(\x60{{])({SHELLS_OTHER}(?:\s+(?:[-/][\w:-]+|\w+))*?\s+|{SHELL_CMD}(?:\s+(?:[-/][\w:-]+|{NOT_START}))*?\s+|{IEX_HEAD}|{ENV_S_HEAD}|{NPX_C_HEAD})"
    )
}
re!(
    WRAPPED_QUOTE,
    true,
    format!("{}({BASH_DQ}|{SQ})", wrap_head())
);
re!(
    WRAPPED_QUOTE_PS,
    true,
    format!("{}({PS_DQ}|{SQ})", wrap_head())
);
re!(
    PS_WRAPPER,
    true,
    r"(^|[\s;&|(\x60{])(?:\S*[\\/])?(?:powershell|pwsh)(?:\.exe)?\s"
);
re!(
    PS_GREEDY,
    true,
    r#"(^|[\s;&|(\x60{])((?:\S*[\\/])?(?:powershell|pwsh)(?:\.exe)?(?:\s+(?:[-/][\w:-]+|\w+))*?\s+)"([\s\S]*)"\s*$"#
);
re!(HEAD_NAME, true, r"(script|flock)(?:\.exe)?(?<la>\s)");
re!(QUOTE_AT, false, format!("^(?:{BASH_DQ}|{SQ})"));
re!(QUOTE_AT_PS, false, format!("^(?:{PS_DQ}|{SQ})"));
re!(QUOTED, false, format!("{BASH_DQ}|{SQ}"));
re!(QUOTED_PS, false, format!("{PS_DQ}|{SQ}"));
re!(DQ_SUBS, false, r"\$\(([^)]*)\)|`([^`]*)`");

/// `script -c "cmd"` and `flock FILE -c "cmd"`: the quoted command inlined.
fn inline_heads(s: &str, ps: bool) -> String {
    if !s.to_ascii_lowercase().contains("script") && !s.to_ascii_lowercase().contains("flock") {
        return s.to_string();
    }
    let quote: &Re = if ps { &QUOTE_AT_PS } else { &QUOTE_AT };
    let quote_len = |off: usize| quote.re.find(&s[off..]).map(|m| m.end());
    let (mut out, mut last, mut pos) = (String::new(), 0, 0);
    while let Some(c) = HEAD_NAME.re.captures_at(s, pos) {
        let (a, b) = HEAD_NAME.span(&c);
        pos = b;
        if a < last {
            continue;
        }
        // the head starts at a boundary, or after a path (a slash)
        if let Some(p) = s[..a].chars().next_back()
            && !(js_ws(p) || ";&|(`{\\/".contains(p))
        {
            continue;
        }
        let from = s[b..].find(|c| !js_ws(c)).map_or(s.len(), |k| b + k);
        let name = c[1].to_ascii_lowercase();
        let accept = |off: usize| quote_len(off).is_some();
        let Some(off) = head(&name, s, from, &accept, name == "flock") else {
            continue;
        };
        let Some(q) = quote_len(off) else { continue };
        out.push_str(&s[last..off]);
        out.push_str(&s[off + 1..off + q - 1]);
        last = off + q;
    }
    out.push_str(&s[last..]);
    out
}

/// A shell wrapper followed (after its flags) by a quoted argument: the quotes are dropped, so the
/// argument is matched too. Up to four rounds (a wrapper in a wrapper).
pub fn inline_wrapped(command: &str, ps: bool) -> String {
    let re: &Re = if ps {
        &WRAPPED_QUOTE_PS
    } else {
        &WRAPPED_QUOTE
    };
    let mut s = command.to_string();
    for _ in 0..4 {
        let next = if s.contains(['"', '\'']) {
            let r = re.replace(&s, true, |c| {
                let q = &c[3];
                format!("{}{}{}", &c[1], &c[2], &q[1..q.len() - 1])
            });
            inline_heads(&r, ps)
        } else {
            inline_heads(&s, ps)
        };
        if next == s {
            break;
        }
        s = next;
    }
    s
}

/// Quoted text blanked to `""`; `$(..)` and backticks inside double quotes kept as segments.
/// `ps`: PowerShell quoting (a backtick escapes, a backslash is plain text).
pub fn strip_quotes(command: &str, ps: bool) -> String {
    let quoted: &Re = if ps { &QUOTED_PS } else { &QUOTED };
    let s = inline_wrapped(command, ps);
    quoted.replace(&s, true, |c| {
        let q = &c[0];
        if !q.starts_with('"') {
            return "\"\"".into();
        }
        let subs: Vec<&str> = DQ_SUBS
            .re
            .captures_iter(q)
            .map(|m| m.get(1).or(m.get(2)).map_or("", |g| g.as_str()))
            .collect();
        if subs.is_empty() {
            "\"\"".into()
        } else {
            format!("\"\";{};", subs.join(";"))
        }
    })
}

// ---- here-documents: one reader, bash's rules (cmd.cjs:527-543) ---------------------------------

/// One here-document: body lines `from..to`, terminator line `to`; `quoted` tag (literal body).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Doc {
    pub from: usize,
    pub to: usize,
    pub quoted: bool,
}

/// The lines (0-based, split on `\n`) that are here-document bodies and terminators: `all`, and
/// those of quoted-tag documents `quoted`. Empty when not sure (cmd.cjs:538-540).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Heredocs {
    pub all: BTreeSet<usize>,
    pub quoted: BTreeSet<usize>,
    pub docs: Vec<Doc>,
}

/// The tag word of a here-document that starts at `s[from]`: (tag, quoted, end), or `None`
/// (empty or not sure).
fn heredoc_tag(s: &str, from: usize) -> Option<(String, bool, usize)> {
    let b = s.as_bytes();
    let mut tag = Vec::new();
    let mut quoted = false;
    let mut j = from;
    while j < b.len() && !b" \t\r;&|()<>".contains(&b[j]) {
        match b[j] {
            b'\'' => {
                let k = j + 1 + s[j + 1..].find('\'')?;
                tag.extend_from_slice(&b[j + 1..k]);
                quoted = true;
                j = k;
            }
            b'"' => {
                let mut k = j + 1;
                while k < b.len() && b[k] != b'"' {
                    if b[k] == b'$' || b[k] == b'`' {
                        return None;
                    }
                    if b[k] == b'\\' && k + 1 < b.len() && (b[k + 1] == b'"' || b[k + 1] == b'\\') {
                        k += 1;
                    }
                    tag.push(b[k]);
                    k += 1;
                }
                if k >= b.len() {
                    return None;
                }
                quoted = true;
                j = k;
            }
            b'\\' => {
                if j + 1 >= b.len() {
                    return None;
                }
                j += 1;
                tag.push(b[j]);
                quoted = true;
            }
            b'$' | b'`' => return None,
            d => tag.push(d),
        }
        j += 1;
    }
    let tag = String::from_utf8_lossy(&tag).into_owned();
    (!tag.is_empty()).then_some((tag, quoted, j))
}

fn strip_cr(l: &str) -> &str {
    l.strip_suffix('\r').unwrap_or(l)
}

/// Reads the here-documents of a bash command (cmd.cjs:527-543): the operator `<<` or `<<-`
/// outside quotes and comments in a command context; the tag with its quotes removed; quote
/// state carried across lines; bodies one after the other; terminator = a line that is exactly
/// the tag (`<<-`: after leading tabs, a final CR ignored). Not sure -> nothing is dropped.
pub fn read_heredocs(text: &str) -> Heredocs {
    if !text.contains("<<") {
        return Heredocs::default();
    }
    #[derive(PartialEq, Clone, Copy)]
    enum St {
        Sq,
        Ansi,
        Dq,
        Paren,
        Bt,
        Brace,
    }
    let lines: Vec<&str> = text.split('\n').collect();
    let mut h = Heredocs::default();
    let mut stack: Vec<St> = Vec::new();
    let mut pending: Vec<(String, bool, bool)> = Vec::new();
    let mut l = 0;
    while l < lines.len() {
        let s = lines[l];
        let b = s.as_bytes();
        let at = |i: usize| b.get(i).copied().unwrap_or(0);
        let mut cont = false;
        let mut i = 0;
        while i < b.len() {
            let c = b[i];
            let top = stack.last().copied();
            if top == Some(St::Sq) {
                if c == b'\'' {
                    stack.pop();
                }
                i += 1;
                continue;
            }
            if top == Some(St::Ansi) {
                if c == b'\\' {
                    i += 1;
                } else if c == b'\'' {
                    stack.pop();
                }
                i += 1;
                continue;
            }
            if c == b'\\' {
                if i == b.len() - 1 {
                    cont = true;
                } else if (at(i + 1) == b'\r' && i + 2 == b.len())
                    || (top == Some(St::Bt) && at(i + 1) == b'`')
                {
                    return Heredocs::default();
                } else {
                    i += 1;
                }
                i += 1;
                continue;
            }
            if top == Some(St::Dq) {
                if c == b'"' {
                    stack.pop();
                } else if c == b'$' && at(i + 1) == b'(' {
                    if at(i + 2) == b'(' {
                        return Heredocs::default();
                    }
                    stack.push(St::Paren);
                    i += 1;
                } else if c == b'$' && at(i + 1) == b'{' {
                    stack.push(St::Brace);
                    i += 1;
                } else if c == b'`' {
                    stack.push(St::Bt);
                }
                i += 1;
                continue;
            }
            // a command context: the top level, $( ), ( ), backticks, and ${ }
            if c == b'\'' {
                stack.push(St::Sq);
            } else if c == b'"' {
                stack.push(St::Dq);
            } else if c == b'$' && at(i + 1) == b'\'' {
                stack.push(St::Ansi);
                i += 1;
            } else if c == b'$' && at(i + 1) == b'"' {
                stack.push(St::Dq);
                i += 1;
            } else if c == b'$' && at(i + 1) == b'(' {
                if at(i + 2) == b'(' {
                    return Heredocs::default();
                }
                stack.push(St::Paren);
                i += 1;
            } else if c == b'$' && at(i + 1) == b'{' {
                stack.push(St::Brace);
                i += 1;
            } else if c == b'`' {
                if top == Some(St::Bt) {
                    stack.pop();
                } else {
                    stack.push(St::Bt);
                }
            } else if top == Some(St::Brace) {
                if c == b'}' {
                    stack.pop();
                }
            } else if c == b'(' {
                if at(i + 1) == b'(' {
                    return Heredocs::default();
                }
                stack.push(St::Paren);
            } else if c == b')' {
                if top != Some(St::Paren) {
                    return Heredocs::default();
                }
                stack.pop();
            } else if c == b'#'
                && s[..i]
                    .chars()
                    .next_back()
                    .is_none_or(|p| js_ws(p) || ";&|()<>".contains(p))
            {
                break; // a comment to the end of the line
            } else if c == b'<' && at(i + 1) == b'<' {
                if at(i + 2) == b'<' {
                    i += 3; // a here-string
                    continue;
                }
                let mut j = i + 2;
                let dash = at(j) == b'-';
                if dash {
                    j += 1;
                }
                while at(j) == b' ' || at(j) == b'\t' {
                    j += 1;
                }
                let Some((tag, quoted, end)) = heredoc_tag(s, j) else {
                    return Heredocs::default();
                };
                pending.push((tag, dash, quoted));
                i = end;
                continue;
            }
            i += 1;
        }
        if cont || l == lines.len() - 1 || pending.is_empty() {
            l += 1;
            continue; // a continued line has no line end yet
        }
        let top = stack.last().copied();
        if top.is_some_and(|t| t != St::Paren && t != St::Bt) {
            return Heredocs::default(); // the line end is inside a quote or ${ }
        }
        let mut next = l + 1;
        let in_sub = stack.iter().any(|&x| x == St::Paren || x == St::Bt);
        for (tag, dash, quoted) in pending.drain(..) {
            let mut found = None;
            for (k, line) in lines.iter().enumerate().skip(next) {
                let mut t = strip_cr(line);
                if dash {
                    t = t.trim_start_matches('\t');
                }
                if t == tag {
                    found = Some(k);
                    break;
                }
                // bash 5.3 ends such a document at a line that is the tag followed by ) or a
                // backtick: not sure where it ends, so nothing is dropped
                if in_sub
                    && t.strip_prefix(tag.as_str())
                        .is_some_and(|r| r.starts_with([')', '`']))
                {
                    return Heredocs::default();
                }
            }
            let Some(at) = found else {
                return Heredocs::default();
            };
            for k in next..=at {
                h.all.insert(k);
                if quoted {
                    h.quoted.insert(k);
                }
            }
            h.docs.push(Doc {
                from: next,
                to: at,
                quoted,
            });
            next = at + 1;
        }
        l = next;
    }
    if !pending.is_empty() || !stack.is_empty() {
        return Heredocs::default();
    }
    h
}

/// The commands an unquoted-tag body runs (`$( )` and backticks), or `None` when one cannot be
/// read with certainty.
fn body_substitutions(body: &str) -> Option<Vec<&str>> {
    let b = body.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        if c == b'\\' {
            if matches!(b.get(i + 1), Some(b'$' | b'`')) {
                return None;
            }
        } else if c == b'$' && b.get(i + 1) == Some(&b'(') {
            let j = i + 2 + body.get(i + 2..)?.find(')')?;
            out.push(&body[i + 2..j]);
            i = j;
        } else if c == b'`' {
            let j = i + 1 + body[i + 1..].find('`')?;
            out.push(&body[i + 1..j]);
            i = j;
        }
        i += 1;
    }
    out.iter()
        .all(|t| !t.contains(['"', '\'', '\\', '(', ')', '`', '$']))
        .then_some(out)
}

/// Drops here-document bodies and their terminator lines; the line that opens a document stays.
/// The commands an unquoted-tag body runs stay as lines of their own; a body whose substitutions
/// cannot be read keeps all its lines.
pub fn strip_heredocs(text: &str) -> String {
    let h = read_heredocs(text);
    if h.all.is_empty() {
        return text.to_string();
    }
    let lines: Vec<&str> = text.split('\n').collect();
    let mut keep = HashSet::new();
    // first body line -> the lines that stand for the substitutions of its document
    let mut extra: Vec<(usize, Vec<String>)> = Vec::new();
    for d in h.docs.iter().filter(|d| !d.quoted) {
        let body = lines[d.from..d.to].join("\n");
        match body_substitutions(&body) {
            None => keep.extend(d.from..=d.to),
            Some(subs) if !subs.is_empty() => {
                extra.push((d.from, subs.into_iter().map(String::from).collect()));
            }
            Some(_) => {}
        }
    }
    let mut out: Vec<&str> = Vec::with_capacity(lines.len());
    for (k, line) in lines.iter().enumerate() {
        if let Some((_, subs)) = extra.iter().find(|(f, _)| *f == k) {
            out.extend(subs.iter().map(String::as_str));
        }
        if !h.all.contains(&k) || keep.contains(&k) {
            out.push(line);
        }
    }
    out.join("\n")
}

// ---- scripts sent to a shell on stdin, -EncodedCommand (cmd.cjs:820-929) ----------------------

re!(HEREDOC_OP_MASK_COMMENT, false, r"(^|\s)#.*$");
re!(HEREDOC_OP, false, r"<<(-?)[ \t]*");

/// The heredoc operators of one line, outside quotes and comments: (tag, dash, at).
fn heredoc_tags(line: &str) -> Vec<(String, bool, usize)> {
    let masked = mask(&QUOTED, line, true);
    let masked = mask(&HEREDOC_OP_MASK_COMMENT, &masked, false);
    let mut out = Vec::new();
    for c in HEREDOC_OP.re.captures_iter(line) {
        let m = c.get(0).expect("group 0");
        let i = m.start();
        let prev = line[..i].chars().next_back();
        if masked.get(i..i + 2) != Some("<<") || prev == Some('<') || prev == Some('\\') {
            continue;
        }
        if line.as_bytes().get(i + 2) == Some(&b'<') {
            continue;
        }
        if let Some((tag, _, _)) = heredoc_tag(line, m.end()) {
            out.push((tag, &c[1] == "-", i));
        }
    }
    out
}

re!(
    STDIN_PRE,
    true,
    r"\|\s*\S*(?:bash|sh|zsh|dash|ksh|powershell|pwsh|cmd)|(?:bash|sh|zsh|dash|ksh|powershell|pwsh|cmd)(?:\.exe)?\b[^\n]*<<|\|\s*(?:\S*[\\/])?xargs"
);
re!(STAGE_HEREDOC, false, r"<<-?[ \t]*\S*");
re!(STAGE_REDIR, false, r"\d*>>?&?\S*");
re!(STAGE_INPUT, false, r"<\s*\S");
re!(NO_REDIR, false, r"\d*>&\d*|&>>?|>\|");
re!(UNIT_CUT, false, r"\|\||&&|;|\(|\)|\{|\}|\x60|\||&");
re!(ECHO_HEAD, true, r"^\s*(?:builtin\s+)?(?:echo|printf)\b");
re!(ECHO_STRIP, true, r"^\s*(?:builtin\s+)?(?:echo|printf)\s+");
re!(ECHO_FLAGS, false, r"^(?:-[neE]+\s+)+");
re!(ECHO_PARTS, false, r#""[^"]*"|'[^']*'|[^\s"']+"#);
re!(
    XARGS_STAGE,
    true,
    r"^\s*(?:\S*[\\/])?xargs(?:\.exe)?\b(.*)$"
);
const SHELL_NAMES: [&str; 8] = [
    "bash",
    "sh",
    "zsh",
    "dash",
    "ksh",
    "powershell",
    "pwsh",
    "cmd",
];

/// A pipeline stage (quotes masked) that reads the commands it runs from stdin.
fn reads_shell_stdin(stage: &str) -> bool {
    let t = STAGE_HEREDOC.replace(stage, true, |_| " ".into());
    let t = STAGE_REDIR.replace(&t, true, |_| " ".into());
    if STAGE_INPUT.test(&t) {
        return false; // a file is the input
    }
    let w = split_ws(&t);
    let mut i = 0;
    while i < w.len()
        && (ENV_PREFIX.test(&format!("{} ", w[i]))
            || ["sudo", "env", "exec", "time", "nohup", "command"]
                .iter()
                .any(|n| w[i].eq_ignore_ascii_case(n)))
    {
        i += 1;
    }
    let Some(prog) = w.get(i).filter(|p| is_prog(p, &SHELL_NAMES)) else {
        return false;
    };
    let name = base_name(prog).to_ascii_lowercase();
    let name = name.strip_suffix(".exe").unwrap_or(&name);
    let rest = &w[i + 1..];
    let flag = |a: &str, pred: &dyn Fn(&str) -> bool| a.strip_prefix('-').is_some_and(pred);
    match name {
        "cmd" => !rest.iter().any(|a| {
            a.len() == 2
                && a.starts_with('/')
                && matches!(a.as_bytes()[1].to_ascii_lowercase(), b'c' | b'k' | b'r')
        }),
        "powershell" | "pwsh" => {
            let script = |f: &str| {
                let f = f.to_ascii_lowercase();
                [
                    "c",
                    "co",
                    "com",
                    "comm",
                    "comma",
                    "comman",
                    "command",
                    "f",
                    "fi",
                    "fil",
                    "file",
                    "e",
                    "ec",
                    "enc",
                    "encodedcommand",
                ]
                .contains(&f.as_str())
            };
            if rest.iter().any(|a| flag(a, &script)) {
                return rest.contains(&"-");
            }
            rest.iter().all(|a| a.starts_with('-'))
        }
        _ => {
            let letters = |l: u8| move |f: &str| alpha(f) && f.as_bytes().contains(&l);
            if rest.iter().any(|a| flag(a, &letters(b'c'))) {
                return false;
            }
            if rest.contains(&"-") || rest.iter().any(|a| flag(a, &letters(b's'))) {
                return true;
            }
            rest.iter().all(|a| a.starts_with('-'))
        }
    }
}

/// The words of an echo / printf stage as the text it writes: quotes dropped, `\n` a line break.
fn echo_text(stage: &str, joiner: &str) -> String {
    let body = ECHO_STRIP.strip(stage);
    let body = ECHO_FLAGS.strip(&body);
    let parts: Vec<&str> = ECHO_PARTS
        .re
        .find_iter(&body)
        .map(|m| unq(m.as_str()))
        .collect();
    parts.join(joiner).replace("\\n", "\n")
}

/// The first `n` UTF-16 units of `s` (JS `slice(0, n)`), rounded to a whole character.
fn utf16_prefix(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        if units >= n {
            return &s[..i];
        }
        units += c.len_utf16();
    }
    s
}

/// Text that goes to a shell on stdin is a script: `bash <<EOF .. EOF`, `cat <<EOF | bash`,
/// `echo 'npm test' | sh`, `printf '..' | sh`, and `echo test | xargs npm`.
pub fn stdin_scripts(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    if !STDIN_PRE.test(text) {
        return out;
    }
    let lines: Vec<&str> = text.split('\n').collect();
    let mut i = 0;
    while i < lines.len() {
        let line = strip_cr(lines[i]);
        let masked = mask(&QUOTED, line, true);
        let ops = heredoc_tags(line);
        let no_redir = mask(&NO_REDIR, &masked, true);
        // units (cut at && || ; & ( ) { } and backticks) and their pipe stages
        let mut stages: Vec<Vec<(usize, usize)>> = Vec::new();
        let mut unit = Vec::new();
        let mut start = 0;
        for m in UNIT_CUT.re.find_iter(&no_redir) {
            unit.push((start, m.start()));
            if m.as_str() != "|" {
                stages.push(std::mem::take(&mut unit));
            }
            start = m.end();
        }
        unit.push((start, no_redir.len()));
        stages.push(unit);
        let mut ptr = i + 1;
        let mut consumed_to = i;
        for u in &stages {
            let reads: Vec<bool> = u
                .iter()
                .map(|&(s, e)| reads_shell_stdin(&masked[s..e]))
                .collect();
            let shell_after = |j: usize| reads[j.min(reads.len())..].iter().any(|&r| r);
            for (j, &(ss, se)) in u.iter().enumerate() {
                for (tag, dash, _) in ops.iter().filter(|o| o.2 >= ss && o.2 < se) {
                    let mut end = None;
                    for (q, l) in lines.iter().enumerate().skip(ptr) {
                        let mut l = strip_cr(l);
                        if *dash {
                            l = l.trim_start_matches('\t');
                        }
                        if l == tag {
                            end = Some(q);
                            break;
                        }
                    }
                    let body_end = end.unwrap_or(lines.len());
                    if shell_after(j) {
                        out.push(lines[ptr.min(body_end)..body_end].join("\n"));
                    }
                    ptr = end.map_or(lines.len(), |e| e + 1);
                    consumed_to = ptr - 1;
                }
                let raw = &line[ss..se];
                if j + 1 < u.len() && ECHO_HEAD.test(raw) {
                    if shell_after(j + 1) {
                        let printf = utf16_prefix(raw, 20)
                            .to_ascii_lowercase()
                            .contains("printf");
                        out.push(echo_text(raw, if printf { "\n" } else { " " }));
                    }
                    let (ns, ne) = u[j + 1];
                    if let Some((c, _, _)) = XARGS_STAGE.exec(&line[ns..ne]) {
                        let w = split_ws(trim(&c[1]));
                        let mut k = 0;
                        while k < w.len() && w[k].starts_with('-') && w[k] != "--" {
                            let valued = w[k].len() == 2 && "InPdaLsE".contains(&w[k][1..]);
                            k += if valued { 2 } else { 1 };
                        }
                        if w.get(k) == Some(&"--") {
                            k += 1;
                        }
                        let args = w.get(k..).unwrap_or(&[]).join(" ");
                        out.push(format!("{args} {}", echo_text(raw, " ").replace('\n', " ")));
                    }
                }
            }
        }
        i = i.max(consumed_to) + 1;
    }
    out
}

re!(
    ENCODED,
    true,
    r"(?:^|[\s;&|(\x60{])(?:\S*[\\/])?(?:powershell|pwsh)(?:\.exe)?\b[^\n;|&]*?\s-(?:e|ec|enc|encodedcommand)\s+([A-Za-z0-9+/=]{8,})"
);

/// Node `Buffer.from(s, 'base64')` for `[A-Za-z0-9+/=]`: stops at the first `=`, drops a
/// partial byte.
fn base64(s: &str) -> Vec<u8> {
    let val = |c: u8| match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'+' => 62,
        _ => 63,
    };
    let (mut out, mut acc, mut bits) = (Vec::new(), 0u32, 0);
    for c in s.bytes().take_while(|&c| c != b'=') {
        acc = (acc << 6) | u32::from(val(c));
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}

/// The scripts of `powershell -EncodedCommand <base64 of UTF-16LE>`.
pub fn encoded_scripts(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for c in ENCODED.re.captures_iter(text) {
        let bytes = base64(&c[1]);
        let units: Vec<u16> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|p| u16::from_le_bytes(*p))
            .collect();
        let d = String::from_utf16_lossy(&units);
        let printable = |ch: char| matches!(ch, '\t' | '\n' | '\r' | ' '..='~') || ch >= '\u{a0}';
        if !d.is_empty() && d.chars().all(printable) {
            out.push(d);
        }
    }
    out
}

// ---- segments ---------------------------------------------------------------------------------

re!(
    SAFE_QUOTED,
    false,
    r#""([\w.:/\\@%+=,-]*)"|'([\w.:/\\@%+=,-]*)'"#
);
re!(JOIN_LINES, false, r"(?:\\|\x60)[ \t]*\r?\n[ \t]*");
re!(UNBS, false, r"\\([A-Za-z])");
// a quoted program in command position: the file name alone
re!(
    QUOTED_CMD_POS,
    false,
    r#"(^|[\n;&|({\x60])([ \t]*)(?:"((?:[^"'\n;|&]*[\\/])?[\w.@+-]+)"|'((?:[^"'\n;|&]*[\\/])?[\w.@+-]+)')(?<la>[ \t]|$|[;|&)])"#
);

/// More readings of the same command; `plain` ones (quotes or escapes dropped) do not add hc or
/// herdr segments: `hc send t5 "run"` is a send, not a run.
fn extra_texts(raw: &str) -> Vec<(String, bool)> {
    let joined = JOIN_LINES.replace(raw, true, |_| " ".into());
    let unquoted = SAFE_QUOTED.replace(&joined, true, |c| {
        c.get(1).or(c.get(2)).map_or("", |m| m.as_str()).to_string()
    });
    let unbs = |t: &str| UNBS.replace(t, true, |c| c[1].to_string());
    let qprog = |t: &str| {
        QUOTED_CMD_POS.replace(t, true, |c| {
            let p = c.get(3).or(c.get(4)).map_or("", |m| m.as_str());
            format!("{}{}{}", &c[1], &c[2], base_name(p))
        })
    };
    let mut list: Vec<(String, bool)> = [
        joined.clone(),
        unquoted.clone(),
        unbs(&unquoted),
        qprog(&joined),
        qprog(&unquoted),
    ]
    .into_iter()
    .map(|t| (t, true))
    .collect();
    list.extend(stdin_scripts(&joined).into_iter().map(|t| (t, false)));
    list.extend(encoded_scripts(&joined).into_iter().map(|t| (t, false)));
    let mut seen = HashSet::new();
    list.into_iter()
        .filter(|(t, _)| seen.insert(t.clone()) && !t.is_empty() && t != raw)
        .collect()
}

re!(CUT, false, r"&&|\|\||\$\(|[;|&\n()`{}]");

fn cut(text: &str, ps: bool) -> Vec<String> {
    let s = strip_quotes(text, ps);
    CUT.split(&s)
        .into_iter()
        .map(trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect()
}

/// The segments of one reading: cut with bash quoting (heredoc bodies dropped), plus those found
/// with PowerShell quoting for the PowerShell tool or a `powershell`/`pwsh` wrapper. Repeats of the
/// first cut stay, as in 1.1.x.
fn cut_raw(raw: &str, ps: bool) -> Vec<String> {
    let mut out = cut(&strip_heredocs(raw), false);
    if ps || PS_WRAPPER.test(raw) {
        let t = PS_GREEDY.replace(raw, false, |c| format!("{}{}{}", &c[1], &c[2], &c[3]));
        let mut have: HashSet<String> = out.iter().cloned().collect();
        for s in cut(&t, true) {
            if have.insert(s.clone()) {
                out.push(s);
            }
        }
    }
    out
}

// a quoted path to a program the guards know: the quoted path is replaced by the program name
re!(
    QUOTED_PROGRAM,
    true,
    r#""(?:[^"'\n;|&]*[\\/])?((?:hc|herdr|env|xargs|bash|sh|zsh|dash|cmd|powershell|pwsh|claude)(?:\.exe)?)"|'(?:[^"'\n;|&]*[\\/])?((?:hc|herdr|env|xargs|bash|sh|zsh|dash|cmd|powershell|pwsh|claude)(?:\.exe)?)'"#
);
re!(
    QUOTED_SLOT_PATH,
    false,
    r#""(?:[^"']*[\\/])?heavy-slot\.cjs"|'(?:[^"']*[\\/])?heavy-slot\.cjs'"#
);
re!(
    QUOTED_WARP_URI,
    true,
    r#""(warp(?:preview)?:\/\/)[^"'\n]*"|'(warp(?:preview)?:\/\/)[^"'\n]*'"#
);
const CLI_OPTS: &str = r#"(?:\s+-[\w-]+(?:=\S+)?(?:\s+[^\s"'-]\S*)?)*"#;
const WORD: &str = r#"(?:"[\w-]+"|'[\w-]+'|[\w-]+)"#;
re!(
    QUOTED_HC_VERB,
    true,
    format!(r"((?:^|[\s;&|(\x60{{])(?:\S*[\\/])?hc(?:\.exe)?{CLI_OPTS}\s+)({WORD})")
);
re!(
    QUOTED_HERDR_VERB,
    true,
    format!(
        r"((?:^|[\s;&|(\x60{{])(?:\S*[\\/])?herdr(?:\.exe)?{CLI_OPTS}\s+)({WORD}(?:\s+{WORD})?)"
    )
);
re!(
    START_PROCESS,
    true,
    r#"(^|[\s;&|(\x60{"'])(?:Start-Process|saps)\b([^;|&\n]*)"#
);
re!(SP_TOKENS, false, r#""[^"]*"|'[^']*'|[^\s"',]+"#);
re!(SP_ARGS, true, r"-(?:ArgumentList|Args)\s+(.*)$");
const SP_VALUE_OPT: [&str; 9] = [
    "-windowstyle",
    "-workingdirectory",
    "-redirectstandardoutput",
    "-redirectstandarderror",
    "-redirectstandardinput",
    "-credential",
    "-verb",
    "-argumentlist",
    "-args",
];

/// PowerShell `Start-Process <program> -ArgumentList ..` (and `saps`): the program and its
/// arguments also written out as one command; the original stays.
fn start_process(text: &str) -> String {
    let low = text.to_ascii_lowercase();
    if !low.contains("start-process") && !low.contains("saps") {
        return text.to_string();
    }
    START_PROCESS.replace(text, true, |c| {
        let (m, pre, rest) = (&c[0], &c[1], &c[2]);
        let toks: Vec<&str> = SP_TOKENS.re.find_iter(rest).map(|t| t.as_str()).collect();
        let (mut file, mut at) = (None, 0);
        let mut i = 0;
        while i < toks.len() && file.is_none() {
            let t = toks[i];
            if t.eq_ignore_ascii_case("-filepath") {
                file = toks.get(i + 1).copied();
                at = i + 1;
            } else if SP_VALUE_OPT.iter().any(|o| t.eq_ignore_ascii_case(o)) {
                i += 1;
            } else if !t.starts_with('-') {
                file = Some(t);
                at = i;
            }
            i += 1;
        }
        let Some(file) = file else {
            return m.to_string();
        };
        let args = match SP_ARGS.exec(rest) {
            Some((al, _, _)) => al[1].replace(['"', '\'', ','], " "),
            None => toks
                .get(at + 1..)
                .unwrap_or(&[])
                .iter()
                .filter(|t| !t.starts_with('-'))
                .map(|t| unq(t))
                .collect::<Vec<_>>()
                .join(" "),
        };
        format!("{pre}{} {args};{m}", base_name(unq(file)))
    })
}

fn unquote_verb(c: &Captures) -> String {
    format!("{}{}", &c[1], c[2].replace(['"', '\''], ""))
}

fn is_cli_segment(seg: &str) -> bool {
    variants(seg).iter().any(|v| {
        let first = v.split(js_ws).next().unwrap_or("");
        is_prog(first, &["hc", "herdr"])
    })
}

/// The segments of a command (cmd.cjs:957-975), each trimmed, in order, without repeats.
/// `powershell`: the command comes from the PowerShell tool (also read with PowerShell quoting).
/// Never fails: an unreadable part is cut as written.
pub fn segments(command: &str, powershell: bool) -> Vec<String> {
    let mut raw = start_process(command);
    let low = raw.to_ascii_lowercase();
    if low.contains("hc") {
        raw = QUOTED_HC_VERB.replace(&raw, true, unquote_verb);
    }
    if low.contains("herdr") {
        raw = QUOTED_HERDR_VERB.replace(&raw, true, unquote_verb);
    }
    if raw.contains("heavy-slot.cjs") {
        raw = QUOTED_SLOT_PATH.replace(&raw, true, |_| "heavy-slot.cjs".into());
    }
    if low.contains("warp") {
        raw = QUOTED_WARP_URI.replace(&raw, true, |c| {
            c.get(1).or(c.get(2)).map_or("", |m| m.as_str()).into()
        });
    }
    if raw.contains(['"', '\'']) {
        raw = QUOTED_PROGRAM.replace(&raw, true, |c| {
            c.get(1).or(c.get(2)).map_or("", |m| m.as_str()).into()
        });
    }
    let mut out = cut_raw(&raw, powershell);
    let mut have: HashSet<String> = out.iter().cloned().collect();
    for (t, plain) in extra_texts(&raw) {
        for s in cut_raw(&t, powershell) {
            if !have.contains(&s) && !(plain && is_cli_segment(&s)) {
                have.insert(s.clone());
                out.push(s);
            }
        }
    }
    out
}

// ---- variants ---------------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum Peel {
    Re(&'static LazyLock<Re>),
    F(fn(&str) -> String),
}

/// The segment with env assignments and the given wrappers peeled off, until nothing changes.
fn peel(segment: &str, wrappers: &[Peel], rounds: usize) -> String {
    let mut a = ENV_PREFIX.strip(segment);
    for _ in 0..rounds {
        let mut b = a.clone();
        for w in wrappers {
            b = match w {
                Peel::Re(re) => re.strip(&b),
                Peel::F(f) => f(&b),
            };
        }
        let b = ENV_PREFIX.strip(&b);
        if b == a {
            break;
        }
        a = b;
    }
    a
}

/// The forms of one segment a pattern is tried against (cmd.cjs:990-1013): shell wrappers peeled;
/// the slot wrapper peeled too; every wrapper of 1.1.x peeled; the last also with flow keywords,
/// assignments, redirections and the like. Each also with the program's directory and extension
/// dropped, npm options dropped, without `npm run` / `npx`, and with the terminal verb up front.
pub fn variants(segment: &str) -> Vec<String> {
    let wp = Peel::Re(&WRAPPER_PREFIX);
    let all = [
        wp,
        Peel::F(peel_slot),
        Peel::F(peel_extra),
        Peel::Re(&SUDO_PREFIX),
    ];
    let mut all2 = all.to_vec();
    all2.extend(
        [
            &X2_FLOW,
            &X2_ASSIGN,
            &X2_REDIR,
            &X2_AT,
            &X2_WSL,
            &X2_COREPACK,
            &X2_CROSS_ENV,
            &X2_BUILTIN,
            &X2_POWERSHELL,
        ]
        .map(Peel::Re),
    );
    let mut forms = Uniq::new();
    forms.push(peel(segment, &[wp], 4));
    forms.push(peel(segment, &[wp, Peel::F(peel_slot)], 8));
    forms.push(peel(segment, &all, 8));
    forms.push(peel(segment, &all2, 8));
    let mut out = Uniq::new();
    for f0 in &forms.out {
        let mut fs = Uniq::new();
        fs.push(f0.clone());
        fs.push(head_path(f0));
        for f in &fs.out {
            let mut a = NPM_OPTS.replace(f, false, |_| "npm".into());
            a = NPM_RUN_SCRIPT.replace(&a, false, |_| "npm run".into());
            a = NPM_T.replace(&a, false, |_| "npm test".into());
            // as JS `x || y || z`: no group (the @playwright/test form) gives "undefined"
            let runner = NODE_RUNNER.replace(&a, false, |c| {
                c.get(1)
                    .or(c.get(2))
                    .or(c.get(3))
                    .map_or("undefined", |m| m.as_str())
                    .into()
            });
            for v in [
                a.clone(),
                RUNNER_PREFIX.strip(&a),
                NPX_PREFIX.strip(&a),
                runner,
            ] {
                let c = canonical(&v);
                out.push(v);
                if let Some(c) = c {
                    out.push(c);
                }
            }
        }
    }
    out.out
}

// ---- built-in lists (P3, P4) ------------------------------------------------------------------

/// A program in command position with its global options (`cmd.cjs:19-29`).
fn prog(name: &str) -> String {
    format!(r"^\s*(?:\S*[\\/])?{name}(?:\.exe)?(?:\s+-[\w-]+(?:=\S+)?)*\s+")
}

/// A built-in pattern compiled on first use, and only for a text its `gate` lets through (Q-H2-1).
pub(crate) struct Gated {
    gate: Gate,
    src: String,
    re: std::sync::OnceLock<Re>,
}

impl Gated {
    pub(crate) fn at_start(&self, v: &str) -> bool {
        self.gate.open(v) && self.re.get_or_init(|| Re::new(&self.src, true)).at_start(v)
    }
}

/// P3: what a subagent or a daemon attempt may not run (`cmd.cjs:47-63` without the worker
/// lines, O13), plus `hc send` (O5) and the daemon verbs of `ghorc` (O14).
pub(crate) static AGENT_START: LazyLock<Vec<Gated>> = LazyLock::new(|| {
    let (herdr, hc, tmux) = (prog("herdr"), prog("hc"), prog("tmux"));
    let (wezterm, wtcli, wt, ghorc) = (prog("wezterm"), prog("wtcli"), prog("wt"), prog("ghorc"));
    [
        ("claude", r"^\s*claude\b.*\s(?:-p|--print)\b".to_string()),
        ("herdr", format!(r"{herdr}(?:agent\s+(?:start|prompt|send-keys)|pane\s+(?:run|send-keys|send-text)|tab\s+create)\b")),
        ("hc", format!(r"{hc}(?:run|exec|keys|interrupt|send)\b")),
        ("tmux", format!(r"{tmux}(?:send-keys|send|paste-buffer|pasteb|new-window|neww|split-window|splitw|new-session|new|kill-pane|killp)\b")),
        ("wezterm", format!(r"{wezterm}cli\s+(?:send-text|spawn|split-pane|kill-pane)\b")),
        ("wtcli", format!(r"{wtcli}(?:new-tab|send-keys|kill-pane)\b")),
        ("wt", format!(r"{wt}(?:new-tab|nt|split-pane|sp)\b")),
        ("warp", r"^.*\bwarp(?:preview)?:\/\/".to_string()),
        ("ghorc", format!(r"{ghorc}(?:submit|cancel|drain|daemon|expect|set_screen|clear|config\s+(?:--json\s+)*set|wake|wake_done|order_run|order\s+run|orders_approve|orders\s+approve|alarm_test|alarm\s+test|ack|flow_edit|flow\s+(?:add|set|driver|mode|resume|release)|fact\s+--|reports(?:\s+\S+)*\s+--(?:take|args))\b")),
    ]
    .into_iter()
    .map(|(word, src)| Gated { gate: Gate::word(word), src, re: Default::default() })
    .collect()
});

/// `ghorc clear`, which a worker session may not run either.
pub(crate) static CLEAR: LazyLock<Gated> = LazyLock::new(|| Gated {
    gate: Gate::word("ghorc"),
    src: format!(r"{}clear\b", prog("ghorc")),
    re: Default::default(),
});

/// `orders approve`, `alarm test`, `ack` and a change of the flow, refused also to a worker session
/// (protocol 4.14, 4.5, 4.16, 4.18).
pub(crate) static ORDERS_APPROVE: LazyLock<Gated> = LazyLock::new(|| {
    let src = format!(
        r"{}(?:orders_approve|orders\s+approve|alarm_test|alarm\s+test|ack|flow_edit|flow\s+(?:add|set|driver|mode|resume|release))\b",
        prog("ghorc")
    );
    Gated {
        gate: Gate::word("ghorc"),
        src,
        re: Default::default(),
    }
});

/// P4 while the config is invalid: the 1.1.x default heavy commands (`cmd.cjs:157-167`).
pub(crate) static DEFAULT_HEAVY: LazyLock<Vec<Re>> = LazyLock::new(|| {
    [
        r"^npm\s+(?:run\s+)?test\b",
        r"^npm\s+run\s+(?:test:\S+|wf:check|e2e)\b",
        r"^npx\s+(?:playwright|vitest|jest)\b",
        r"^(?:pytest|py\.test)\b",
        r"^cargo\s+test\b",
        r"^go\s+test\b",
        r"^dotnet\s+test\b",
        r"^make\s+(?:full|test|check)\b",
        r"^(?:gradlew?|mvn)\s+(?:test|verify)\b",
    ]
    .iter()
    .map(|p| Re::new(p, true))
    .collect()
});

re!(GHORC_RUN, true, r"^(?:\S*[\\/])?ghorc(?:\.exe)?\s+run\s");

/// O4: a reading of a segment that is `ghorc run [options] -- cmd` with `--slot heavy` (or
/// `--slot=heavy`) among the options. The daemon holds the slot; P4 lets the command through.
pub fn heavy_slot_wrapped(variant: &str) -> bool {
    let v = ENV_PREFIX.strip(trim(variant));
    if !GHORC_RUN.test(&v) {
        return false;
    }
    let words = split_ws(&v);
    let mut i = 2;
    while i < words.len() {
        let w = words[i];
        if w == "--" {
            return false;
        }
        if w.eq_ignore_ascii_case("--slot=heavy") {
            return words[i + 1..].contains(&"--");
        }
        if w.eq_ignore_ascii_case("--slot") {
            if words
                .get(i + 1)
                .is_some_and(|n| n.eq_ignore_ascii_case("heavy"))
            {
                return words[i + 2..].contains(&"--");
            }
            i += 1;
        }
        i += 1;
    }
    false
}

/// True when `hit` accepts a form of a segment (cmd.cjs:1015-1027); each distinct segment once. `hit` gets one variant and
/// says whether a pattern matches at its start; an `Err` (a pattern that could not decide) stops
/// the search and is returned.
pub fn matches<E>(
    command: &str,
    powershell: bool,
    mut hit: impl FnMut(&str) -> Result<bool, E>,
) -> Result<bool, E> {
    let mut seen = HashSet::new();
    for seg in segments(command, powershell) {
        // a repeated segment has the same variants and the same answer
        if !seen.insert(seg.clone()) {
            continue;
        }
        for v in variants(&seg) {
            if hit(&v)? {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

#[cfg(test)]
#[path = "cmd_tests.rs"]
mod tests;
