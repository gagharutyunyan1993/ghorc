//! P3–P5, the rules on a Bash or PowerShell command (plan, section 1.1): P3 and P4 are the port of
//! `heavy-check-guard.cjs`, P5 of `git-guard.cjs`. The command is read once per call
//! ([`Command`]) and only when a rule needs it.

use std::collections::HashSet;

use serde_json::Value;

use super::cmd::{self, AGENT_START, CLEAR, DEFAULT_HEAVY, ORDERS_APPROVE, heavy_slot_wrapped};
use super::config::Config;

/// A command as the rules see it: its distinct segments, each with its readings.
pub struct Command {
    segs: Vec<Vec<String>>,
}

impl Command {
    pub fn read(command: &str, powershell: bool) -> Command {
        let mut seen = HashSet::new();
        let segs = cmd::segments(command, powershell)
            .into_iter()
            .filter(|s| seen.insert(s.clone()))
            .map(|s| cmd::variants(&s))
            .collect();
        Command { segs }
    }

    fn readings(&self) -> impl Iterator<Item = &String> {
        self.segs.iter().flatten()
    }
}

/// What a rule answers: nothing, a deny reason, or "cannot decide" (a pattern hit the
/// backtracking limit).
pub enum Verdict {
    Pass,
    Deny(String),
    Undecided(String),
}

const AGENTS: &str = "subagents and daemon attempts may not start other agents (claude -p, herdr agent start/prompt/send-keys, herdr pane run/send-keys/send-text, herdr tab create, hc run/exec/keys/interrupt/send, tmux, wezterm, wt, Warp, ghorc submit/cancel/drain/daemon/expect/set_screen/config set/wake/order run/orders approve/alarm test/ack/flow add,set,driver,mode,resume,release/fact/reports --take): ask the lead.";

/// P3: for a subagent or a daemon attempt (`sub`), the built-in agent-start list.
pub fn agent_start(c: &Command) -> Option<String> {
    c.readings()
        .any(|v| AGENT_START.iter().any(|re| re.at_start(v)))
        .then(|| AGENTS.to_string())
}

/// P3 for a worker session (`GHORC_ROLE=worker`): `ghorc clear` is the lead's.
pub fn worker_clear(c: &Command) -> Option<String> {
    c.readings().any(|v| CLEAR.at_start(v)).then(|| {
        "a worker may not run ghorc clear: it lets go of what holds the service; ask the lead"
            .to_string()
    })
}

/// The orders of a project are approved, the alarm line is tried and the flow is changed by the
/// lead or the owner, not by a worker session.
pub fn orders_approve(c: &Command) -> Option<String> {
    c.readings().any(|v| ORDERS_APPROVE.at_start(v)).then(|| {
        "ghorc orders approve, alarm test, ack and flow add|set|driver|mode|resume|release are for the lead and \
         the owner's console: ask the lead."
            .into()
    })
}

/// P4. Valid config: a subagent or a daemon attempt may not run a command that matches
/// `heavyCommands`, unless the segment is wrapped in `ghorc run --slot heavy --` (O4). Invalid
/// config: every session is denied what matches the patterns that compile and the built-in list.
pub fn heavy(c: &Command, cfg: &Config, sub: bool) -> Verdict {
    let invalid = cfg.invalid.is_some();
    if !invalid && (!sub || cfg.heavy.is_empty()) {
        return Verdict::Pass;
    }
    for seg in &c.segs {
        if !invalid && seg.iter().any(|v| heavy_slot_wrapped(v)) {
            continue;
        }
        for v in seg {
            for i in 0..cfg.heavy.len() {
                match cfg.heavy.at_start(i, v) {
                    Ok(false) => {}
                    Ok(true) => return deny_heavy(invalid),
                    Err(e) => {
                        return Verdict::Undecided(format!(
                            "heavyCommands[{i}] could not be matched ({e})"
                        ));
                    }
                }
            }
            if invalid && DEFAULT_HEAVY.iter().any(|re| re.at_start(v)) {
                return deny_heavy(true);
            }
        }
    }
    Verdict::Pass
}

fn deny_heavy(invalid: bool) -> Verdict {
    Verdict::Deny(if invalid {
        "heavy-command rules cannot be trusted while the config is invalid: fix .claude/ghorc.json (ghorc check-config)."
            .to_string()
    } else {
        "only the lead runs heavy checks: hand the command to the lead (or to a ghorc attempt with slot heavy)."
            .to_string()
    })
}

// ---- P5: git-guard ----------------------------------------------------------------------------

const SAFE_PUSH: &str = "git push -u origin <feature-branch>";

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum GitRule {
    NoVerify,
    Force,
    Protected,
    NoBranch,
    Config,
}

fn git_reason(rule: GitRule, list: &[String]) -> String {
    match rule {
        GitRule::NoVerify => "git-guard (no-verify): --no-verify and git commit -n skip the git hooks. Fix what the hook reports and run the command again without it.".to_string(),
        GitRule::Force => format!("git-guard (force push): --force, -f, --force-with-lease and a +refspec rewrite published history. Push a new commit on top instead: {SAFE_PUSH}."),
        GitRule::Protected => format!(
            "git-guard (protected branch): pushing to {} (or --all, --mirror, --branches) is not allowed. Push a feature branch ({SAFE_PUSH}) and merge it through a pull or merge request.",
            if list.is_empty() { "a protected branch".to_string() } else { list.join(", ") }
        ),
        GitRule::NoBranch => format!("git-guard (explicit push): git push needs an explicit remote and a literal branch name, not a bare push, HEAD, @, a variable or a glob. Use {SAFE_PUSH}."),
        GitRule::Config => "git-guard (hooks config): writing core.hooksPath or alias.* (git config, or git -c on any command) can switch off the git hooks or hide a command from this guard. Leave them as they are and ask the owner if a change is needed.".to_string(),
    }
}

/// The protected branches when P5 is on: `None` when it is off. An invalid config turns it on
/// with the built-in branches (O7).
pub fn git_guard(cfg: &Config) -> Option<Vec<String>> {
    let builtin = || vec!["main".to_string(), "master".to_string()];
    if cfg.invalid.is_some() {
        return Some(builtin());
    }
    let g = cfg.raw.get("git").filter(|g| g.is_object())?;
    if g.get("guard") != Some(&Value::Bool(true)) {
        return None;
    }
    Some(match g.get("protectedBranches").and_then(Value::as_array) {
        Some(a) => a
            .iter()
            .filter_map(Value::as_str)
            .filter(|b| !b.is_empty())
            .map(String::from)
            .collect(),
        None => builtin(),
    })
}

/// Whether P5 could find a `git` word in some reading of `text`: a reading only drops quotes,
/// escapes and line continuations, or decodes `-EncodedCommand` after `powershell`/`pwsh`. So
/// with those characters and white space gone, the text must hold `git`, `pwsh` or
/// `powershell`. Saves the main session the reading (and its pattern compiles) of every other
/// command.
pub fn may_be_git(text: &str) -> bool {
    let flat: String = text
        .chars()
        .filter(|&c| !matches!(c, '"' | '\'' | '\\' | '^' | '`') && !cmd::js_ws(c))
        .map(|c| c.to_ascii_lowercase())
        .collect();
    flat.contains("git") || flat.contains("pwsh") || flat.contains("powershell")
}

/// P5: the reason of the first git rule the command breaks (`git-guard.cjs` `decide`).
pub fn git(c: &Command, list: &[String]) -> Option<String> {
    for v in c.readings() {
        let t = words(v);
        let Some(first) = t.first() else { continue };
        let first = first.to_ascii_lowercase();
        if first != "git" && first != "git.exe" {
            continue;
        }
        if let Some(rule) = git_rule(&t[1..], list) {
            return Some(git_reason(rule, list));
        }
    }
    None
}

const NOVERIFY_SUBS: [&str; 6] = ["commit", "push", "merge", "rebase", "pull", "am"];
const PUSH_FORCE: [&str; 3] = ["force", "force-with-lease", "force-if-includes"];
const PUSH_ALL: [&str; 3] = ["all", "mirror", "branches"];
const COMMIT_VAL: [&str; 11] = [
    "message",
    "file",
    "reuse-message",
    "reedit-message",
    "template",
    "author",
    "date",
    "cleanup",
    "fixup",
    "squash",
    "trailer",
];
const PUSH_VAL: [&str; 4] = ["repo", "receive-pack", "exec", "push-option"];
const GLOBAL_VAL: [&str; 7] = [
    "-C",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--attr-source",
    "--exec-path",
    "--super-prefix",
];
const CFG_VAL: [&str; 7] = [
    "-f",
    "--file",
    "--blob",
    "--type",
    "--default",
    "--comment",
    "--value",
];
const CFG_WRITE_VERBS: [&str; 6] = [
    "set",
    "unset",
    "replace-all",
    "rename-section",
    "remove-section",
    "edit",
];
const CFG_READ_VERBS: [&str; 7] = [
    "get-colorbool",
    "get",
    "get-all",
    "list",
    "get-regexp",
    "get-urlmatch",
    "get-color",
];

/// core.hooksPath and aliases change what a git command runs; include.path and
/// includeIf.<cond>.path pull in another file that may set them.
fn guarded_key(k: &str) -> bool {
    let key = k.to_lowercase();
    key == "core.hookspath"
        || key.starts_with("alias.")
        || key == "include.path"
        || (key.starts_with("includeif.") && key.ends_with(".path"))
}

/// Words of one reading; a redirection (`2>`, `>file`, `*>&1`) and its target are dropped.
fn words(text: &str) -> Vec<&str> {
    let w: Vec<&str> = text.split(cmd::js_ws).filter(|w| !w.is_empty()).collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < w.len() {
        let a = w[i];
        // `^(?:\d|\*)?>>?$|^<$`: the word is the operator, the next one its target
        let redir = a
            .strip_prefix(|c: char| c.is_ascii_digit() || c == '*')
            .unwrap_or(a);
        if matches!(redir, ">" | ">>") || a == "<" {
            i += 2;
            continue;
        }
        // `^(?:\d|\*)?>>?\S|^&>|^<\S`: the target is attached
        if (redir.starts_with('>') && redir.len() > 1)
            || a.starts_with("&>")
            || (a.starts_with('<') && a.len() > 1)
        {
            i += 1;
            continue;
        }
        out.push(a);
        i += 1;
    }
    out
}

/// Options of commit/push/merge/...: a rule, or the positional words and whether `--tags` came.
fn options<'a>(sub: &str, args: &[&'a str]) -> Result<(Vec<&'a str>, bool), GitRule> {
    let (push, commit) = (sub == "push", sub == "commit");
    let (mut pos, mut tags, mut end) = (Vec::new(), false, false);
    let mut i = 0;
    while i < args.len() {
        let a = args[i];
        i += 1;
        if end || !a.starts_with('-') || a == "-" {
            pos.push(a);
            continue;
        }
        if a == "--" {
            end = true;
            continue;
        }
        if let Some(long) = a.strip_prefix("--") {
            let eq = long.find('=');
            let n = long[..eq.unwrap_or(long.len())].to_lowercase();
            if NOVERIFY_SUBS.contains(&sub) && n.len() >= 4 && "no-verify".starts_with(&n) {
                return Err(GitRule::NoVerify);
            }
            if push {
                if !n.is_empty() && PUSH_FORCE.iter().any(|b| b.starts_with(&n)) {
                    return Err(GitRule::Force);
                }
                if !n.is_empty() && PUSH_ALL.iter().any(|b| b.starts_with(&n)) {
                    return Err(GitRule::Protected);
                }
                if n == "tags" {
                    tags = true;
                } else if eq.is_none() && PUSH_VAL.contains(&n.as_str()) {
                    i += 1;
                }
            } else if commit && eq.is_none() && COMMIT_VAL.contains(&n.as_str()) {
                i += 1;
            }
            continue;
        }
        // a bundle of short flags: -an, -fu, -m<msg>
        let flags: Vec<char> = a.chars().skip(1).collect();
        for (k, &c) in flags.iter().enumerate() {
            let last = k == flags.len() - 1;
            if commit && c == 'n' {
                return Err(GitRule::NoVerify);
            }
            if push && c == 'f' {
                return Err(GitRule::Force);
            }
            if (push && c == 'o') || (commit && "mFCct".contains(c)) {
                if last {
                    i += 1;
                }
                break;
            }
            if commit && "Su".contains(c) {
                break; // optional value, attached only
            }
        }
    }
    Ok((pos, tags))
}

/// One push refspec.
fn refspec(r: &str, list: &[String]) -> Option<GitRule> {
    if r.starts_with('+') {
        return Some(GitRule::Force);
    }
    if r == "\"\"" || r == "''" {
        return None; // a quoted value, blanked by the segment cutter: not readable here
    }
    if r.contains(['*', '$', '`', '{', '}']) {
        return Some(GitRule::NoBranch);
    }
    let colon = r.rfind(':');
    let dst = &r[colon.map_or(0, |c| c + 1)..];
    let strip_ci = |s: &'_ str, p: &str| -> usize {
        if s.len() >= p.len() && s.is_char_boundary(p.len()) && s[..p.len()].eq_ignore_ascii_case(p)
        {
            p.len()
        } else {
            0
        }
    };
    let dst = &dst[strip_ci(dst, "refs/")..];
    let dst = &dst[strip_ci(dst, "heads/")..];
    if list.iter().any(|b| b.to_lowercase() == dst.to_lowercase()) {
        return Some(GitRule::Protected);
    }
    let no_branch = match colon {
        Some(_) => dst.is_empty(),
        None => r == "HEAD" || r == "@",
    };
    no_branch.then_some(GitRule::NoBranch)
}

fn config_rule(args: &[&str]) -> Option<GitRule> {
    let mut pos: Vec<&str> = Vec::new();
    let (mut flag_write, mut read, mut section_op) = (false, false, false);
    let mut i = 0;
    while i < args.len() {
        let a = args[i];
        i += 1;
        if !a.starts_with('-') {
            pos.push(a);
            continue;
        }
        let n = a.split('=').next().unwrap_or(a);
        if CFG_VAL.contains(&n) && !a.contains('=') {
            i += 1;
        }
        if matches!(n, "--unset" | "--unset-all" | "--replace-all" | "--add") {
            flag_write = true;
        } else if matches!(n, "--remove-section" | "--rename-section") {
            section_op = true;
        } else if n == "--list" || n == "-l" || n.starts_with("--get") {
            read = true;
        }
    }
    let verb = match pos.first() {
        Some(v) if CFG_WRITE_VERBS.contains(v) || CFG_READ_VERBS.contains(v) => Some(pos.remove(0)),
        _ => None,
    };
    let key = pos.first().map_or(String::new(), |k| k.to_lowercase());
    if section_op || matches!(verb, Some("remove-section" | "rename-section")) {
        // both names: renaming a harmless section to alias or include creates guarded keys
        let guarded = |n: &str| {
            let head = n.to_lowercase();
            let head = head.split('.').next().unwrap_or("");
            matches!(head, "core" | "alias" | "include" | "includeif")
        };
        let second = pos.get(1).copied().unwrap_or("");
        return (guarded(&key) || guarded(second)).then_some(GitRule::Config);
    }
    if read || !guarded_key(&key) {
        return None;
    }
    let write = flag_write || verb.is_some_and(|v| CFG_WRITE_VERBS.contains(&v)) || pos.len() > 1;
    write.then_some(GitRule::Config)
}

/// The words after `git`.
fn git_rule(t: &[&str], list: &[String]) -> Option<GitRule> {
    let mut i = 0;
    while i < t.len() && t[i].starts_with('-') {
        let o = t[i];
        if o == "--help" || o == "-h" {
            return None;
        }
        let key = |s: &str| s.split('=').next().unwrap_or("").to_string();
        if o == "-c" || o == "--config-env" {
            if guarded_key(&key(t.get(i + 1).copied().unwrap_or(""))) {
                return Some(GitRule::Config);
            }
            i += 2;
        } else if let Some(rest) = o
            .strip_prefix("-c")
            .filter(|r| r.chars().next().is_some_and(|c| !cmd::js_ws(c)))
            .or_else(|| o.strip_prefix("--config-env="))
        {
            if guarded_key(&key(rest)) {
                return Some(GitRule::Config);
            }
            i += 1;
        } else {
            i += if GLOBAL_VAL.contains(&o) { 2 } else { 1 };
        }
    }
    let sub = t.get(i).map_or(String::new(), |s| s.to_lowercase());
    let args = t.get(i + 1..).unwrap_or(&[]);
    // help only as the first word after the subcommand: further on, --help can be a value (-m --help)
    if args.first() == Some(&"--help") || (args.first() == Some(&"-h") && sub != "config") {
        return None;
    }
    if sub == "config" {
        return config_rule(args);
    }
    if !NOVERIFY_SUBS.contains(&sub.as_str()) {
        return None;
    }
    let (pos, tags) = match options(&sub, args) {
        Ok(o) => o,
        Err(rule) => return Some(rule),
    };
    if sub != "push" {
        return None;
    }
    let Some((_, refs)) = pos.split_first() else {
        return Some(GitRule::NoBranch); // no remote
    };
    if refs.is_empty() {
        return (!tags).then_some(GitRule::NoBranch);
    }
    refs.iter().find_map(|r| refspec(r, list))
}

#[cfg(test)]
#[path = "shell_tests.rs"]
mod tests;
