//! P1 for Bash and PowerShell commands, variant 2 (plan section 8, O22; owner decision 12.12): a
//! confined session may run a command only when every segment (`cmd.rs`) is on the command list
//! (`isolation.commands`, the shipped list when the key is missing, then the segments of
//! `checks.fast`), matched as in 1.1.x. The paths inside a listed command are not read. Every
//! other form is refused: variables, substitutions, backticks, here-documents, redirection to or
//! from a file, comments, a directory change (not on the list), and the PowerShell stop-parsing
//! token and typographic quotes.

use serde_json::Value;

use super::cmd::segments;
use super::confine::{Roots, iso, t_b2c, t_b2g};
use super::paths;

const P: &str = "isolation.subagents: ";

const DEFAULT_COMMANDS: [&str; 20] = [
    "git status",
    "git diff",
    "git log",
    "git show",
    "git add",
    "git commit",
    "git restore",
    "git mv",
    "git rm",
    "git rev-parse",
    "git ls-files",
    "ls",
    "cat",
    "head",
    "tail",
    "wc",
    "grep",
    "pdftotext",
    "pdftoppm",
    "hc send",
];

fn t_b4(seg: &str, hint: bool) -> String {
    format!(
        "{P}\"{seg}\" is not on isolation.commands, so a subagent may not run it while confinement is on. Report back to the lead, or the owner adds the command to isolation.commands.{}",
        if hint {
            " Run the command from the project directory and name paths from there."
        } else {
            ""
        }
    )
}

const T_B5: &str = concat!(
    "isolation.subagents: a subagent command may not use variables, substitutions or backticks while confinement is on (they hide paths): write ",
    "the values out. Write the command without variables, substitutions and here-documents; a commit message goes into one or more plain -m \"...\" words."
);

fn t_b18(what: &str) -> String {
    format!(
        "{P}a subagent command may not use {what} while confinement is on: only the commands of isolation.commands run, with no redirection to a file, no comment and no directory change."
    )
}

fn t_b6c(cwd: &str) -> String {
    format!(
        "{P}the command's working directory {cwd} is outside the directories a subagent may use."
    )
}
fn squash(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// `commandList`: `isolation.commands` (the shipped list when it is no array), then the
/// segments of `checks.fast` when it is a non-empty string (`npm test && npm run lint` allows
/// both parts).
pub fn command_list(cfg: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut add = |v: &str| {
        let e = squash(v);
        if !e.is_empty() && !v.contains(['(', ')', '\r', '\n']) && !out.contains(&e) {
            out.push(e);
        }
    };
    match iso(cfg).get("commands").and_then(Value::as_array) {
        Some(a) => a.iter().filter_map(Value::as_str).for_each(&mut add),
        None => DEFAULT_COMMANDS.iter().for_each(|s| add(s)),
    }
    if let Some(f) = cfg.pointer("/checks/fast").and_then(Value::as_str)
        && !f.trim().is_empty()
    {
        for ps in [false, true] {
            segments(f, ps).iter().for_each(|s| add(s));
        }
    }
    out
}

fn listed(list: &[String], s: &str) -> bool {
    list.iter()
        .any(|e| s == e || (s.starts_with(e.as_str()) && s[e.len()..].starts_with(' ')))
}

/// PowerShell reads U+2013..U+2015 as a hyphen and U+2018..U+201E as quotes.
fn typographic(c: char) -> bool {
    matches!(c, '\u{2013}'..='\u{2015}' | '\u{2018}'..='\u{201e}')
}

/// `N>&M` (a descriptor copy such as `2>&1`) is no file redirection when a blank, a separator
/// or the end follows it; `>&2.txt` and `>&2/../x` write a file.
fn without_fd_copies(text: &str) -> String {
    let b: Vec<char> = text.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < b.len() {
        let mut j = i;
        while j < b.len() && b[j].is_ascii_digit() {
            j += 1;
        }
        let prev_digit = i > 0 && b[i - 1].is_ascii_digit();
        if !prev_digit && j + 1 < b.len() && b[j] == '>' && b[j + 1] == '&' {
            let mut k = j + 2;
            while k < b.len() && b[k].is_ascii_digit() {
                k += 1;
            }
            if k > j + 2
                && b.get(k)
                    .is_none_or(|c| c.is_whitespace() || ";|&()<>".contains(*c))
            {
                out.push(' ');
                i = k;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    out
}

/// What the unquoted part of the text holds that a confined command may not: `#` (a comment
/// can hide the next line from the quote scan), `<` and `>` (a file), a here-string opener.
fn unquoted_form(text: &str, ps: bool) -> Option<&'static str> {
    let mut quote = None;
    let mut it = text.chars();
    while let Some(c) = it.next() {
        if let Some(q) = quote {
            if c == '\\' && q == '"' && !ps {
                it.next();
            } else if c == q {
                quote = None;
            }
            continue;
        }
        match c {
            '\\' if !ps => {
                it.next();
            }
            '\'' | '"' => quote = Some(c),
            '#' => return Some("a comment"),
            '<' | '>' => return Some("redirection to or from a file or a here-document"),
            '@' if ps => {
                let rest = it.as_str();
                if rest.starts_with(['\'', '"']) {
                    return Some("a here-string");
                }
            }
            _ => {}
        }
    }
    None
}

/// `None` allowed, `Some(text)` the deny. The working directory must be inside the readable
/// roots (T-B6C), as in 1.1.x.
pub fn command_reason(
    text: &str,
    ps: bool,
    list: &[String],
    cwd: &str,
    roots: &Roots,
) -> Result<Option<String>, String> {
    let text = text
        .replace("\r\n", "\n")
        .replace(['\r', '\u{85}', '\u{2028}', '\u{2029}'], "\n");
    if text.contains(['$', '`']) || (!ps && text.contains("\\'")) || (!ps && text.contains("\\\""))
    {
        return Ok(Some(T_B5.into()));
    }
    if ps && text.chars().any(typographic) {
        return Ok(Some(T_B5.into()));
    }
    if ps && text.contains("--%") {
        return Ok(Some(t_b18("the stop-parsing token --%")));
    }
    let canon = roots.canon.any(cwd, cwd).map_err(|e| e.0)?;
    if !paths::within(std::slice::from_ref(&canon), &roots.read) {
        return Ok(Some(t_b6c(cwd)));
    }
    let plain = without_fd_copies(&text);
    if let Some(what) = unquoted_form(&plain, ps) {
        return Ok(Some(t_b18(what)));
    }
    for raw in segments(&plain, ps) {
        let seg = squash(&raw);
        let alt = seg.replacen("git --no-pager ", "git ", 1);
        if !seg.is_empty() && !listed(list, &seg) && !listed(list, &alt) {
            let hint = seg == "cd" || seg.starts_with("cd ") || seg.starts_with("git -C");
            return Ok(Some(t_b4(&seg, hint)));
        }
    }
    Ok(protected_word(&plain, ps))
}

/// O22, narrowed: a word of a listed command (or its value after `=` or `-o`) that names a `.git`
/// segment, the protected part of `.claude` or `.mcp.json` (`git mv x .claude/settings.json`,
/// `git log --output=.git/config`): the same places the tool paths are guarded from.
fn protected_word(text: &str, ps: bool) -> Option<String> {
    super::secret::words(text, ps).iter().find_map(|w| {
        let w = w.text();
        let mut parts = std::iter::once(w.as_str())
            .chain(w.split('=').skip(1))
            .chain(w.strip_prefix("-o"));
        parts.find_map(|p| {
            // `D:.git/config` is a path from the current directory of drive D
            let p = match p.as_bytes() {
                [d, b':', ..] if d.is_ascii_alphabetic() => &p[2..],
                _ => p,
            };
            if paths::in_git_dir(p) {
                Some(t_b2g(p))
            } else {
                paths::protected_claude(p).then(|| t_b2c(p))
            }
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_list_and_the_forms() {
        let cfg = json!({"checks": {"fast": "npm test && npm run lint"}});
        let l = command_list(&cfg);
        assert!(l.contains(&"git status".to_string()) && l.contains(&"npm run lint".to_string()));
        let l2 = command_list(&json!({"isolation": {"commands": ["make"]}}));
        assert_eq!(l2, vec!["make".to_string()]);
        assert!(listed(&l, "npm test --silent") && !listed(&l, "npm testing"));
        assert!(!without_fd_copies("ls 2>&1 >&2 a").contains('>'));
        for c in ["ls >&2.txt", "ls >&2/../x", "ls >&12abc", "ls 2>&1x"] {
            assert!(without_fd_copies(c).contains('>'), "{c}");
        }
        assert!(protected_word("git mv a .claude/settings.json", false).is_some());
        assert!(protected_word("git log --output=.git/config", false).is_some());
        assert!(protected_word("git show HEAD:x -o.mcp.json", false).is_some());
        assert!(protected_word("cat .gitignore .claude/ghorc-out/r.md .github/x", false).is_none());
        assert!(unquoted_form("echo 'a > b' \"c # d\"", false).is_none());
        assert!(unquoted_form("echo a > b", false).is_some());
        assert!(unquoted_form("ls #'", false).is_some());
        assert!(unquoted_form("x @'", true).is_some());
    }
}
