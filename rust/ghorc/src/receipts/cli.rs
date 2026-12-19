//! `ghorc receipt put|check` and `ghorc receipts` (protocol, section 7). `put` asks the service
//! through the pipe; `check` and the list read the files and ask nobody, so a job without
//! elevation may run them.

use std::io::Write;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use super::store::{self, fresh, green};
use super::{Receipt, SHA_LEN, TESTS_HASH_LEN, hex, line, profile_ok, project_name};
use crate::daemon::check::now_ms;
use crate::proto::{ENV_HOME, exit};

/// Exit codes of the receipts; 0 is done or a green receipt, 2 also a bad command line.
pub mod code {
    /// `check`: no green receipt.
    pub const NONE: i32 = 1;
    /// `put`: the service refused a field.
    pub const BAD_FIELD: i32 = 1;
    /// `check`, `receipts`: the files cannot be read or trusted.
    pub const UNREADABLE: i32 = 2;
    /// `put`: nothing was written: no service, a client it does not take (not elevated, a
    /// process of an attempt), or it could not write.
    pub const NOT_STORED: i32 = 3;
}

pub const USAGE: &str =
    "usage: ghorc receipt put --project P --sha SHA --profile F --tests-hash H \
--result passed|failed --at TIME [--log PATH] [--json]
       ghorc receipt check --project P --sha SHA --profile F [--tests-hash H] [--home DIR] [--json]
       ghorc receipts --project P [--sha SHA] [--home DIR] [--json]";

const PUT: [&str; 7] = [
    "project",
    "sha",
    "profile",
    "tests-hash",
    "result",
    "at",
    "log",
];
const CHECK: [&str; 5] = ["project", "sha", "profile", "tests-hash", "home"];
const LIST: [&str; 3] = ["project", "sha", "home"];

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
            let value = it.next().ok_or_else(|| format!("{flag} needs a value"))?;
            if values
                .insert(name.replace('-', "_"), json!(value))
                .is_some()
            {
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
        ("receipts", _) => Flags::parse(rest, &LIST).and_then(|f| list(&f, stdout, stderr)),
        ("receipt", _) => Err("use `receipt put` or `receipt check`".into()),
        _ => return None,
    };
    Some(done.unwrap_or_else(|why| {
        let _ = writeln!(stderr, "ghorc: {why}\n{USAGE}");
        exit::USAGE
    }))
}

/// The command `receipt_put`, sent as every command is; one line of reason when nothing was
/// written.
fn put(flags: &Flags, stdout: &mut dyn Write, stderr: &mut dyn Write) -> i32 {
    let request = Value::Object(flags.values.clone()).to_string();
    let argv = ["receipt_put", "--args", "-", "--json"].map(String::from);
    let (mut out, mut said) = (Vec::new(), Vec::new());
    let sent = crate::cli::run(&argv, &mut request.as_bytes(), &mut out, &mut said);
    let answer: Value = serde_json::from_slice(&out).unwrap_or(Value::Null);
    if flags.json && !out.is_empty() {
        let _ = stdout.write_all(&out);
    }
    if sent == exit::OK && answer["ok"] == true {
        if !flags.json {
            let r = &answer["result"];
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
        return exit::OK;
    }
    let why = answer["error"]["message"].as_str().map(str::to_string);
    let why = why.unwrap_or_else(|| String::from_utf8_lossy(&said).trim().to_string());
    let _ = writeln!(
        stderr,
        "ghorc: receipt not stored: {}",
        why.replace('\n', " ")
    );
    // A refused client is named in `cmd`; a refused value in its own field.
    let error = &answer["error"];
    let field = error["details"]["field"].as_str();
    if error["code"] == "invalid_request" && field.is_some_and(|f| f != "cmd") {
        code::BAD_FIELD
    } else {
        code::NOT_STORED
    }
}

/// No folder at all there: a wrong `--home` or another account, not "no receipt". A folder the
/// caller may not look into is there.
fn absent(home: &Path) -> bool {
    std::fs::symlink_metadata(home).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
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
    let unreadable = |stderr: &mut dyn Write, why: String| {
        let _ = writeln!(stderr, "ghorc: receipts cannot be read: {why}");
        Ok(code::UNREADABLE)
    };
    let home = match flags.home() {
        Ok(home) => home,
        Err(why) => return unreadable(stderr, why),
    };
    let found = match store::load(&home, &project, &sha) {
        Ok(Some(receipts)) => green(&receipts, profile, tests_hash.as_deref(), now_ms()),
        Ok(None) if absent(&home) => {
            return unreadable(stderr, format!("no state directory {}", home.display()));
        }
        Ok(None) => None,
        Err(why) => return unreadable(stderr, why),
    };
    let Some(receipt) = found else {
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
