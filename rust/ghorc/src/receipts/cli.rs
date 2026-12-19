//! `ghorc receipt put|check|policy` and `ghorc receipts` (protocol, section 7). `put` and
//! `policy set` ask the service through the pipe; `check`, `policy show` and the list read the
//! files and ask nobody, so a job without elevation may run them. `check` also asks git what the
//! commit and the base changed ([`git`](super::git)).

use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use super::store::{self, fresh, green};
use super::{Receipt, SHA_LEN, TESTS_HASH_LEN, git, hex, line, policy, profile_ok, project_name};
use crate::daemon::check::now_ms;
use crate::proto::{ENV_HOME, exit};

/// Exit codes of the receipts; 0 is done or a green receipt, 2 also a bad command line.
pub mod code {
    /// `check`: no receipt counts for this commit; `policy show`: no policy.
    pub const NONE: i32 = 1;
    /// `put`, `policy set`: the service refused a field.
    pub const BAD_FIELD: i32 = 1;
    /// `check`, `receipts`, `policy show`: the files cannot be read or trusted, or git failed.
    pub const UNREADABLE: i32 = 2;
    /// `put`, `policy set`: nothing was written: no service, a client it does not take (not elevated, a
    /// process of an attempt), or it could not write.
    pub const NOT_STORED: i32 = 3;
}

pub const USAGE: &str =
    "usage: ghorc receipt put --project P --sha SHA --profile F --tests-hash H \
--result passed|failed --at TIME [--tests-from-diff] [--log PATH] [--json]
       ghorc receipt check --project P --sha SHA --profile F --base REF [--repo DIR] \
[--tests-hash H] [--home DIR] [--json]
       ghorc receipt policy set --project P --never GLOB [--never GLOB ...] [--json]
       ghorc receipt policy show --project P [--home DIR] [--json]
       ghorc receipts --project P [--sha SHA] [--home DIR] [--json]";

const PUT: [&str; 8] = [
    "project",
    "sha",
    "profile",
    "tests-hash",
    "result",
    "at",
    "log",
    "tests-from-diff",
];
const CHECK: [&str; 7] = [
    "project",
    "sha",
    "profile",
    "tests-hash",
    "home",
    "base",
    "repo",
];
const LIST: [&str; 3] = ["project", "sha", "home"];
const POLICY_SET: [&str; 2] = ["project", "never"];
const POLICY_SHOW: [&str; 2] = ["project", "home"];
/// Flags with no value.
const SWITCHES: [&str; 1] = ["tests-from-diff"];
/// Flags that may be given again: a list.
const LISTS: [&str; 1] = ["never"];

/// The flags of one command: `--name value` of `known`, and `--json`.
struct Flags {
    values: Map<String, Value>,
    json: bool,
}

impl Flags {
    fn parse(argv: &[String], known: &[&str]) -> Result<Flags, String> {
        let (mut values, mut json) = (Map::new(), false);
        let mut it = argv.iter();
        while let Some(flag) = it.next() {
            if flag == "--json" {
                json = true;
                continue;
            }
            let name = (flag.strip_prefix("--"))
                .filter(|n| known.contains(n))
                .ok_or_else(|| format!("unknown argument {flag:?}"))?;
            let key = name.replace('-', "_");
            let value = if SWITCHES.contains(&name) {
                json!(true)
            } else {
                json!(it.next().ok_or_else(|| format!("{flag} needs a value"))?)
            };
            if LISTS.contains(&name) {
                let list = values.entry(key).or_insert_with(|| json!([]));
                list.as_array_mut()
                    .into_iter()
                    .for_each(|l| l.push(value.clone()));
            } else if values.insert(key, value).is_some() {
                return Err(format!("{flag} given twice"));
            }
        }
        Ok(Flags { values, json })
    }

    fn get(&self, name: &str) -> Option<&str> {
        self.values.get(name).and_then(Value::as_str)
    }

    fn need(&self, name: &str) -> Result<&str, String> {
        self.get(name)
            .ok_or_else(|| format!("--{} is needed", name.replace('_', "-")))
    }

    fn project(&self) -> Result<String, String> {
        project_name(self.need("project")?).ok_or_else(|| "--project: no such name".into())
    }

    fn hex(&self, name: &str, len: usize) -> Result<String, String> {
        hex(self.need(name)?, len)
            .ok_or_else(|| format!("--{}: {len} hex digits", name.replace('_', "-")))
    }

    /// `--home`, else `GHORC_HOME`, else the state directory of the service of this account.
    fn home(&self) -> Result<PathBuf, String> {
        if let Some(home) = self.get("home") {
            return Ok(home.into());
        }
        if let Some(home) = std::env::var_os(ENV_HOME).filter(|h| !h.is_empty()) {
            return Ok(home.into());
        }
        crate::elev::default_home().map_err(|e| format!("no state directory: {e}"))
    }
}

/// `None`: the command line is not one of the receipts.
pub fn run(argv: &[String], stdout: &mut dyn Write, stderr: &mut dyn Write) -> Option<i32> {
    let (first, rest) = argv.split_first()?;
    let done = match (first.as_str(), rest.split_first()) {
        ("receipt", Some((word, rest))) if word == "put" => {
            Flags::parse(rest, &PUT).map(|f| put(&f, stdout, stderr))
        }
        ("receipt", Some((word, rest))) if word == "check" => {
            Flags::parse(rest, &CHECK).and_then(|f| check(&f, stdout, stderr))
        }
        ("receipt", Some((word, rest))) if word == "policy" => match rest.split_first() {
            Some((word, rest)) if word == "set" => {
                Flags::parse(rest, &POLICY_SET).and_then(|f| policy_set(&f, stdout, stderr))
            }
            Some((word, rest)) if word == "show" => {
                Flags::parse(rest, &POLICY_SHOW).and_then(|f| policy_show(&f, stdout, stderr))
            }
            _ => Err("use `receipt policy set` or `receipt policy show`".into()),
        },
        ("receipts", _) => Flags::parse(rest, &LIST).and_then(|f| list(&f, stdout, stderr)),
        ("receipt", _) => Err("use `receipt put`, `check` or `policy`".into()),
        _ => return None,
    };
    Some(done.unwrap_or_else(|why| {
        let _ = writeln!(stderr, "ghorc: {why}\n{USAGE}");
        exit::USAGE
    }))
}

/// A command that changes something, sent as every command is. `Ok`: its result (with `--json`
/// the frame is printed already). `Err`: the exit code, with one line of reason said.
fn send(
    cmd: &str,
    flags: &Flags,
    not_done: &str,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> Result<Value, i32> {
    let request = Value::Object(flags.values.clone()).to_string();
    let argv = [cmd, "--args", "-", "--json"].map(String::from);
    let (mut out, mut said) = (Vec::new(), Vec::new());
    let sent = crate::cli::run(&argv, &mut request.as_bytes(), &mut out, &mut said);
    let answer: Value = serde_json::from_slice(&out).unwrap_or(Value::Null);
    if flags.json && !out.is_empty() {
        let _ = stdout.write_all(&out);
    }
    if sent == exit::OK && answer["ok"] == true {
        return Ok(answer["result"].clone());
    }
    let why = answer["error"]["message"].as_str().map(str::to_string);
    let why = why.unwrap_or_else(|| String::from_utf8_lossy(&said).trim().to_string());
    let _ = writeln!(stderr, "ghorc: {not_done}: {}", why.replace('\n', " "));
    // A refused client is named in `cmd`; a refused value in its own field.
    let error = &answer["error"];
    let field = error["details"]["field"].as_str();
    if error["code"] == "invalid_request" && field.is_some_and(|f| f != "cmd") {
        Err(code::BAD_FIELD)
    } else {
        Err(code::NOT_STORED)
    }
}

/// `receipt_put`.
fn put(flags: &Flags, stdout: &mut dyn Write, stderr: &mut dyn Write) -> i32 {
    match send("receipt_put", flags, "receipt not stored", stdout, stderr) {
        Ok(r) => {
            if !flags.json {
                let word = |name: &str| r[name].as_str().unwrap_or("?");
                let _ = writeln!(
                    stdout,
                    "receipt {} {} {} {} {}",
                    word("sha"),
                    word("profile"),
                    word("result"),
                    word("at"),
                    word("tests_hash")
                );
            }
            exit::OK
        }
        Err(code) => code,
    }
}

/// `receipt_policy`.
fn policy_set(
    flags: &Flags,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> Result<i32, String> {
    flags.project()?;
    if !flags.values.contains_key("never") {
        return Err("--never is needed".into());
    }
    Ok(
        match send("receipt_policy", flags, "policy not stored", stdout, stderr) {
            Ok(r) => {
                if !flags.json {
                    for glob in r["never"].as_array().into_iter().flatten() {
                        let _ = writeln!(stdout, "never {}", glob.as_str().unwrap_or("?"));
                    }
                }
                exit::OK
            }
            Err(code) => code,
        },
    )
}

/// No folder at all there: a wrong `--home` or another account, not "no receipt". A folder the
/// caller may not look into is there.
fn absent(home: &Path) -> bool {
    std::fs::symlink_metadata(home).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
}

fn unreadable(stderr: &mut dyn Write, why: String) -> Result<i32, String> {
    let _ = writeln!(stderr, "ghorc: receipts cannot be read: {why}");
    Ok(code::UNREADABLE)
}

/// The policy of `project`, or the code to leave with and its line said.
fn policy_of(
    home: &Path,
    project: &str,
    stderr: &mut dyn Write,
) -> Result<Result<policy::Policy, i32>, String> {
    Ok(match policy::load(home, project) {
        Ok(Some(found)) => Ok(found),
        Ok(None) if absent(home) => {
            let why = format!("no state directory {}", home.display());
            Err(unreadable(stderr, why)?)
        }
        Ok(None) => {
            let _ = writeln!(
                stderr,
                "ghorc: not counted: {project} has no receipt policy (ghorc receipt policy set)"
            );
            Err(code::NONE)
        }
        Err(why) => Err(unreadable(stderr, why)?),
    })
}

fn policy_show(
    flags: &Flags,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> Result<i32, String> {
    let project = flags.project()?;
    let home = match flags.home() {
        Ok(home) => home,
        Err(why) => return unreadable(stderr, why),
    };
    let found = match policy_of(&home, &project, stderr)? {
        Ok(found) => found,
        Err(code) => return Ok(code),
    };
    if flags.json {
        let _ = writeln!(stdout, "{}", json!(found));
    } else {
        for glob in &found.never {
            let _ = writeln!(stdout, "never {glob}");
        }
    }
    Ok(exit::OK)
}

/// Why the changes of the commit are not covered by any receipt; `None`: they may be.
fn not_covered(never: &[String], changes: &git::Changes) -> Option<String> {
    if changes.own.is_empty() {
        return Some("the commit changes nothing against the base".into());
    }
    // The files inside a submodule cannot be held against the globs.
    if let Some(path) = changes.submodules.first() {
        return Some(format!("a submodule changed: {path}"));
    }
    if let Some((path, glob)) = policy::first_match(never, &changes.own) {
        return Some(format!("{path} matches the never glob {glob}"));
    }
    // A name that differs in case only is the same file here.
    let of_base: HashSet<String> = changes.base.iter().map(|p| p.to_lowercase()).collect();
    let both = changes
        .own
        .iter()
        .find(|p| of_base.contains(&p.to_lowercase()));
    both.map(|path| format!("{path} was changed in the base too since the commit left it"))
}

fn check(flags: &Flags, stdout: &mut dyn Write, stderr: &mut dyn Write) -> Result<i32, String> {
    let (project, sha) = (flags.project()?, flags.hex("sha", SHA_LEN)?);
    let profile = flags.need("profile")?;
    if !profile_ok(profile) {
        return Err("--profile: 1-32 of a-z 0-9 _ -".into());
    }
    let tests_hash = match flags.get("tests_hash") {
        Some(_) => Some(flags.hex("tests_hash", TESTS_HASH_LEN)?),
        None => None,
    };
    let base = flags.need("base")?;
    let repo = Path::new(flags.get("repo").unwrap_or("."));
    let home = match flags.home() {
        Ok(home) => home,
        Err(why) => return unreadable(stderr, why),
    };
    let never = match policy_of(&home, &project, stderr)? {
        Ok(found) => found.never,
        Err(code) => return Ok(code),
    };
    let receipts = match store::load(&home, &project, &sha) {
        Ok(receipts) => receipts.unwrap_or_default(),
        Err(why) => return unreadable(stderr, why),
    };
    let changes = match git::changes(repo, &sha, base) {
        Ok(changes) => changes,
        Err(why) => {
            let _ = writeln!(stderr, "ghorc: the change cannot be judged: {why}");
            return Ok(code::UNREADABLE);
        }
    };
    if let Some(why) = not_covered(&never, &changes) {
        let _ = writeln!(stderr, "ghorc: not counted: {why}");
        return Ok(code::NONE);
    }
    let Some(receipt) = green(&receipts, profile, tests_hash.as_deref(), now_ms()) else {
        let _ = writeln!(stderr, "ghorc: no green receipt for {sha} {profile}");
        return Ok(code::NONE);
    };
    if flags.json {
        let _ = writeln!(stdout, "{}", with_sha(&sha, &receipt));
    } else {
        let _ = writeln!(stdout, "{}", line(&sha, &receipt));
    }
    Ok(exit::OK)
}

fn with_sha(sha: &str, receipt: &Receipt) -> Value {
    let mut v = serde_json::to_value(receipt).unwrap_or_default();
    v["sha"] = json!(sha);
    v
}

/// The receipts of a project that still count by age, the oldest first.
fn list(flags: &Flags, stdout: &mut dyn Write, stderr: &mut dyn Write) -> Result<i32, String> {
    let project = flags.project()?;
    let sha = match flags.get("sha") {
        Some(_) => Some(flags.hex("sha", SHA_LEN)?),
        None => None,
    };
    let mut failed = Vec::new();
    let mut found: Vec<(String, Receipt)> = Vec::new();
    match flags.home() {
        Err(why) => failed.push(why),
        Ok(home) if absent(&home) => {
            failed.push(format!("no state directory {}", home.display()));
        }
        Ok(home) => {
            let shas = match sha {
                Some(sha) => Ok(vec![sha]),
                None => store::commits(&home, &project),
            };
            match shas {
                Err(why) => failed.push(why),
                Ok(shas) => {
                    let now = now_ms();
                    for sha in shas {
                        match store::load(&home, &project, &sha) {
                            Ok(receipts) => found.extend(
                                (receipts.into_iter().flatten())
                                    .filter(|r| fresh(r, now))
                                    .map(|r| (sha.clone(), r)),
                            ),
                            Err(why) => failed.push(why),
                        }
                    }
                }
            }
        }
    }
    found.sort_by_key(|(_, r)| r.received_ms);
    if flags.json {
        let all: Vec<Value> = found.iter().map(|(sha, r)| with_sha(sha, r)).collect();
        let _ = writeln!(stdout, "{}", Value::Array(all));
    } else {
        for (sha, r) in &found {
            let _ = writeln!(stdout, "{}", line(sha, r));
        }
    }
    for why in &failed {
        let _ = writeln!(stderr, "ghorc: receipts cannot be read: {why}");
    }
    Ok(if failed.is_empty() {
        exit::OK
    } else {
        code::UNREADABLE
    })
}
