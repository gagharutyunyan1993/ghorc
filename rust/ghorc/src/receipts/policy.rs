//! What a receipt never counts for: the globs of a project, kept by the service in
//! `<home>\receipts\<project>\policy.json` with the access of the receipts. Never read from the
//! checkout, so a branch cannot loosen it.
//!
//! The globs err towards running the tests: a match is without regard to case; a glob with no
//! `/` matches a file or folder of that name at any depth, one with `/` starts at the root of
//! the repository; either way a matched folder takes what is below it.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::store;
use crate::daemon::acl;

pub const FILE: &str = "policy.json";
pub const MAX_GLOBS: usize = 512;
pub const MAX_GLOB_CHARS: usize = 256;
/// 512 globs of 256 characters of 4 bytes, and the rest.
const MAX_BYTES: u64 = 1 << 20;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Policy {
    pub project: String,
    /// A change of a file that one of these matches is not covered by a receipt.
    pub never: Vec<String>,
    /// The clock of the service.
    pub received_ms: u64,
    /// The program that asked the service to write it, for an audit.
    pub client: String,
}

/// Why `glob` is not one: relative, `/` between the parts, `*`, `**` (a whole part) and `?`
/// only.
fn check_glob(glob: &str) -> Result<(), &'static str> {
    if glob.chars().count() > MAX_GLOB_CHARS {
        return Err("at most 256 characters");
    }
    if glob
        .chars()
        .any(|c| c.is_control() || "\\:[]{}".contains(c))
        || glob.starts_with('!')
    {
        return Err("no `\\`, `:`, `[ ]`, `{ }` or leading `!`: `*`, `**` and `?` only");
    }
    for part in glob.split('/') {
        if matches!(part, "" | "." | "..") {
            return Err("a relative path with no empty, `.` or `..` part");
        }
        if part != "**" && part.contains("**") {
            return Err("`**` is a whole part, as in `a/**/b`");
        }
    }
    Ok(())
}

pub fn check_globs(globs: &[String]) -> Result<(), String> {
    if !(1..=MAX_GLOBS).contains(&globs.len()) {
        return Err("never: 1-512 globs".into());
    }
    for glob in globs {
        check_glob(glob).map_err(|why| format!("never: {glob:?}: {why}"))?;
    }
    Ok(())
}

/// `*` and `?` within one part of a path.
fn part_matches(pattern: &[char], text: &[char]) -> bool {
    let (mut p, mut t, mut star) = (0, 0, None);
    while t < text.len() {
        match pattern.get(p) {
            Some('*') => {
                star = Some((p, t));
                p += 1;
            }
            Some(&c) if c == '?' || c == text[t] => (p, t) = (p + 1, t + 1),
            _ => match star {
                // The last `*` takes one character more.
                Some((at, from)) => {
                    (p, t, star) = (at + 1, from + 1, Some((at, from + 1)));
                }
                None => return false,
            },
        }
    }
    pattern[p..].iter().all(|&c| c == '*')
}

fn chars(path: &str) -> Vec<Vec<char>> {
    path.to_lowercase()
        .split('/')
        .map(|part| part.chars().collect())
        .collect()
}

/// `glob` against the path of a file of the repository.
pub fn matches(glob: &str, path: &str) -> bool {
    let (pattern, parts) = (chars(glob), chars(path));
    if let [name] = pattern.as_slice()
        && name != &['*', '*']
    {
        return parts.iter().any(|part| part_matches(name, part));
    }
    // `reached[n]`: the pattern so far matches the first `n` parts of the path.
    let mut reached = vec![false; parts.len() + 1];
    reached[0] = true;
    for one in &pattern {
        if one == &['*', '*'] {
            for n in 1..=parts.len() {
                reached[n] |= reached[n - 1];
            }
        } else {
            for n in (1..=parts.len()).rev() {
                reached[n] = reached[n - 1] && part_matches(one, &parts[n - 1]);
            }
            reached[0] = false;
        }
    }
    reached.contains(&true)
}

/// The first of `paths` that a glob of `never` matches, with that glob.
pub fn first_match<'a>(never: &'a [String], paths: &'a [String]) -> Option<(&'a str, &'a str)> {
    paths.iter().find_map(|path| {
        let glob = never.iter().find(|glob| matches(glob, path))?;
        Some((path.as_str(), glob.as_str()))
    })
}

pub fn file_of(home: &Path, project: &str) -> PathBuf {
    store::root(home).join(project).join(FILE)
}

/// `Ok(None)`: the project has none. `Err`: what is there cannot be trusted or read.
pub fn load(home: &Path, project: &str) -> Result<Option<Policy>, String> {
    let path = file_of(home, project);
    let Some(bytes) = acl::read_trusted(&path, MAX_BYTES)? else {
        return Ok(None);
    };
    let policy: Policy = serde_json::from_slice(&bytes)
        .map_err(|e| format!("{} is not a policy file: {e}", path.display()))?;
    if policy.project != project {
        return Err(format!("{} is of another project", path.display()));
    }
    // Written by hand, it may be one `policy set` refuses: a list that would never match.
    check_globs(&policy.never).map_err(|why| format!("{}: {why}", path.display()))?;
    Ok(Some(policy))
}

/// The service: in place of the one before; the project and the globs are checked already.
pub fn save(home: &Path, policy: &Policy) -> Result<(), String> {
    let root = store::root(home);
    acl::make_readable_dir(&root)?;
    acl::make_readable_dir(&root.join(&policy.project))?;
    let bytes = serde_json::to_vec(policy).map_err(|e| e.to_string())?;
    let path = file_of(home, &policy.project);
    store::replace(&path, &bytes).map_err(|e| format!("cannot write {}: {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_a_glob_matches() {
        for (glob, path) in [
            (".gitlab-ci.yml", ".gitlab-ci.yml"),
            (".gitlab-ci.yml", "sub/.GitLab-CI.yml"),
            ("wf-*", "wf-build.yml"),
            ("wf-*", ".github/workflows/wf-deploy/x.js"),
            ("*.sql", "db/migrations/001.sql"),
            (".github/**", ".github/workflows/ci.yml"),
            ("src/money", "src/money/a.rs"),
            ("src/*/pay?.rs", "src/core/pay1.rs"),
            ("src/**/pay.rs", "src/pay.rs"),
            ("src/**/pay.rs", "SRC/a/b/Pay.rs"),
            ("**/contracts/**", "contracts/a.json"),
            ("**", "anything"),
            ("*a*b*", "xxaxxbxx"),
        ] {
            assert!(matches(glob, path), "{glob} {path}");
        }
        for (glob, path) in [
            ("src/money", "lib/src/money/a.rs"),
            ("src/*", "src"),
            ("src/*.rs", "src/a/b.rsx"),
            ("wf-*", "swf-1"),
            ("pay?", "pay"),
            ("a/**/b", "a/c"),
            ("*a*b", "ba/c"),
        ] {
            assert!(!matches(glob, path), "{glob} {path}");
        }
    }

    #[test]
    fn what_is_not_a_glob() {
        let ok = |globs: &[&str]| {
            let globs: Vec<String> = globs.iter().map(|g| g.to_string()).collect();
            check_globs(&globs)
        };
        assert_eq!(ok(&["a/**/b", "wf-*", "?x", &"a".repeat(256)]), Ok(()));
        for bad in [
            "", "/a", "a/", "a//b", "../a", "a/..", "./a", "a\\b", "C:/a", "[ab]", "{a,b}", "!a",
            "a**", "a\nb",
        ] {
            assert!(ok(&["ok", bad]).is_err(), "{bad:?}");
        }
        assert!(ok(&[&"a".repeat(257)]).is_err());
        assert!(ok(&[]).is_err());
        assert!(check_globs(&vec!["a".to_string(); 513]).is_err());
        assert!(check_globs(&vec!["a".to_string(); 512]).is_ok());
    }

    #[test]
    fn the_policy_is_owned_by_administrators_and_a_changed_access_refuses_it() {
        let home = std::env::temp_dir().join(format!("ghorc-policy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        assert_eq!(load(&home, "p"), Ok(None));
        let policy = Policy {
            project: "p".into(),
            never: vec!["wf-*".into()],
            received_ms: 1,
            client: "c".into(),
        };
        save(&home, &policy).unwrap();
        // `load` judges the owner and the DACL of the file it reads.
        assert_eq!(load(&home, "p"), Ok(Some(policy)));
        let path = file_of(&home, "p");
        let me = crate::pipe::current_sid_text().unwrap();
        acl::set_owner(&path, &me).unwrap();
        let e = load(&home, "p").unwrap_err();
        assert!(e.contains("another account"), "{e}");
        acl::give_to_administrators(&path).unwrap();
        let icacls = crate::elev::system_root().join(r"System32\icacls.exe");
        let grant = std::process::Command::new(icacls)
            .arg(&path)
            .args(["/grant", "*S-1-5-32-545:(M)"])
            .output()
            .unwrap();
        assert!(grant.status.success(), "{grant:?}");
        let e = load(&home, "p").unwrap_err();
        assert!(e.contains("may be written by"), "{e}");
        let _ = std::fs::remove_dir_all(&home);
    }
}
