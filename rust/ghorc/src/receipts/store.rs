//! The files of the receipts: `<home>\receipts\<project>\<sha>.json`, one per commit, replaced
//! in one step. The service writes them; the folders are read by Users and written by
//! administrators alone, so a reader without elevation takes what it finds there, after it has
//! judged the file itself (`acl::read_trusted`). The home stays closed to it: a file is opened
//! by its full path.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::{Receipt, Verdict, ended_ms, policy};
use crate::daemon::acl;

/// A receipt lives this long, by the clock of the service.
pub const KEEP_MS: u64 = 14 * 24 * 3600 * 1000;
/// Files of one project; over it the oldest go.
pub const MAX_FILES: usize = 1000;
/// Receipts of one commit; over it the oldest go.
pub const MAX_PER_COMMIT: usize = 64;
/// 64 receipts with their longest fields are under half of this.
const MAX_BYTES: u64 = 1 << 20;

#[derive(Debug, Serialize, Deserialize)]
struct CommitFile {
    project: String,
    sha: String,
    receipts: Vec<Receipt>,
}

pub fn root(home: &Path) -> PathBuf {
    home.join("receipts")
}

pub fn file_of(home: &Path, project: &str, sha: &str) -> PathBuf {
    root(home).join(project).join(format!("{sha}.json"))
}

/// Younger than `KEEP_MS`: an older file that is not swept yet counts for nothing.
pub fn fresh(r: &Receipt, now_ms: u64) -> bool {
    now_ms.saturating_sub(r.received_ms) < KEEP_MS
}

/// The receipts of one commit. `Ok(None)`: no file. `Err`: something is there that cannot be
/// trusted or read, or that names another project or commit than its place does.
pub fn load(home: &Path, project: &str, sha: &str) -> Result<Option<Vec<Receipt>>, String> {
    let path = file_of(home, project, sha);
    let Some(bytes) = acl::read_trusted(&path, MAX_BYTES)? else {
        return Ok(None);
    };
    let file: CommitFile = serde_json::from_slice(&bytes)
        .map_err(|e| format!("{} is not a receipt file: {e}", path.display()))?;
    if file.project != project || file.sha != sha {
        return Err(format!("{} is of another commit", path.display()));
    }
    Ok(Some(file.receipts))
}

/// The receipt that lets a check be skipped: the newest of those of `(sha, profile)` that are
/// `passed` on a set of tests taken from the diff, each key by its newest record; with
/// `tests_hash`, of that key alone.
pub fn green(
    receipts: &[Receipt],
    profile: &str,
    tests_hash: Option<&str>,
    now_ms: u64,
) -> Option<Receipt> {
    (receipts.iter())
        .filter(|r| r.profile == profile && r.result == Verdict::Passed && fresh(r, now_ms))
        .filter(|r| r.tests_from_diff)
        .filter(|r| tests_hash.is_none_or(|h| r.tests_hash == h))
        .max_by_key(|r| r.received_ms)
        .cloned()
}

/// The commits of a project that have a file, in the order of their names.
pub fn commits(home: &Path, project: &str) -> Result<Vec<String>, String> {
    let dir = root(home).join(project);
    let read = match std::fs::read_dir(&dir) {
        Ok(read) => read,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("cannot list {}: {e}", dir.display())),
    };
    let mut shas = Vec::new();
    for entry in read {
        let entry = entry.map_err(|e| format!("cannot list {}: {e}", dir.display()))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Some(sha) = name.strip_suffix(".json") {
            shas.extend(super::hex(sha, super::SHA_LEN));
        }
    }
    shas.sort();
    Ok(shas)
}

/// The service: `receipt` takes the place of the one of its key, unless that one ended later
/// (`at`; a tie goes to the one the service got last), so the order in which two puts arrive
/// does not count. `project` and `sha` are checked already. The record the key holds now.
pub fn save(home: &Path, project: &str, sha: &str, receipt: Receipt) -> Result<Receipt, String> {
    let root = root(home);
    let dir = root.join(project);
    acl::make_readable_dir(&root)?;
    acl::make_readable_dir(&dir)?;
    let now = receipt.received_ms;
    // A file that cannot be read is written anew: what it held counts for nothing.
    let mut receipts = load(home, project, sha).ok().flatten().unwrap_or_default();
    receipts.retain(|r| fresh(r, now));
    let same = |r: &Receipt| (&r.profile, &r.tests_hash) == (&receipt.profile, &receipt.tests_hash);
    let order = |r: &Receipt| (ended_ms(r), r.received_ms);
    let newer = receipts
        .iter()
        .find(|r| same(r) && order(r) > order(&receipt));
    if let Some(newer) = newer {
        return Ok(newer.clone());
    }
    receipts.retain(|r| !same(r));
    receipts.sort_by_key(|r| r.received_ms);
    let over = receipts.len().saturating_sub(MAX_PER_COMMIT - 1);
    receipts.drain(..over);
    receipts.push(receipt.clone());
    let file = CommitFile {
        project: project.to_string(),
        sha: sha.to_string(),
        receipts,
    };
    let bytes = serde_json::to_vec(&file).map_err(|e| e.to_string())?;
    let path = file_of(home, project, sha);
    replace(&path, &bytes).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    sweep_project(&dir, now, MAX_FILES);
    Ok(receipt)
}

/// `bytes` in place of `path` in one step: a reader sees the old file or the new one.
pub(super) fn replace(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    // The token of an elevated Git Bash owns as the account: a reader would refuse the file.
    acl::give_to_administrators(&tmp)?;
    let mut tries = 0;
    loop {
        match std::fs::rename(&tmp, path) {
            Ok(()) => return Ok(()),
            // Somebody holds the old one without sharing it (a virus scanner): a moment later.
            Err(_) if tries < 5 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// The service: in every project, what is older than `KEEP_MS` and what is over `MAX_FILES`.
pub fn sweep(home: &Path, now_ms: u64) {
    let Ok(projects) = std::fs::read_dir(root(home)) else {
        return;
    };
    for project in projects.flatten() {
        // A junction is no folder here: nothing is followed out of the receipts.
        if project.file_type().is_ok_and(|t| t.is_dir()) {
            sweep_project(&project.path(), now_ms, MAX_FILES);
        }
    }
}

/// By the time a file was last written, which is the clock of the service.
fn sweep_project(dir: &Path, now_ms: u64, max_files: usize) {
    let Ok(read) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(SystemTime, PathBuf)> = read
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        // The policy of the project stays until it is set anew.
        .filter(|e| e.file_name() != policy::FILE)
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    let now = UNIX_EPOCH + Duration::from_millis(now_ms);
    let keep = Duration::from_millis(KEEP_MS);
    // The newest first.
    files.sort_by_key(|f| std::cmp::Reverse(f.0));
    for (n, (written, path)) in files.iter().enumerate() {
        let old = now.duration_since(*written).is_ok_and(|age| age >= keep);
        if old || n >= max_files {
            let _ = std::fs::remove_file(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::check::now_ms;

    fn home(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ghorc-rcpt-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn receipt(profile: &str, hash: char, result: Verdict, at_ms: u64) -> Receipt {
        Receipt {
            profile: profile.into(),
            tests_hash: hash.to_string().repeat(64),
            result,
            at: "2026-12-19T16:47:00Z".into(),
            received_ms: at_ms,
            client: "c".into(),
            log: None,
            tests_from_diff: true,
        }
    }

    #[test]
    fn a_later_end_wins_whatever_order_the_puts_arrive_in() {
        let home = home("order");
        let now = now_ms();
        let ended = |at: &str, result: Verdict, got: u64| Receipt {
            at: at.into(),
            ..receipt("fast", 'a', result, got)
        };
        let green_now = |sha: &str| {
            let held = load(&home, "p", sha).unwrap().unwrap();
            assert_eq!(held.len(), 1);
            green(&held, "fast", None, now).is_some()
        };
        let passed = |got| ended("2026-01-02T17:00:00Z", Verdict::Passed, got);
        // 17:05 by another zone: later than the passed run.
        let failed = |got| ended("2026-01-02T21:05:00+04:00", Verdict::Failed, got);
        save(&home, "p", SHA, passed(now - 2)).unwrap();
        save(&home, "p", SHA, failed(now - 1)).unwrap();
        assert!(!green_now(SHA));
        let other = "f".repeat(40);
        save(&home, "p", &other, failed(now - 2)).unwrap();
        let kept = save(&home, "p", &other, passed(now - 1)).unwrap();
        assert_eq!(kept.result, Verdict::Failed);
        assert!(!green_now(&other));
        // The same end: the one the service got last.
        let tie = ended("2026-01-02T17:05:00Z", Verdict::Passed, now);
        save(&home, "p", &other, tie).unwrap();
        assert!(green_now(&other));
        // A time ahead of the service counts as the time it was got: a later run replaces it.
        let third = "e".repeat(40);
        let ahead = ended("2099-01-01T00:00:00Z", Verdict::Passed, now - 5);
        save(&home, "p", &third, ahead).unwrap();
        let after = ended("2098-01-01T00:00:00Z", Verdict::Failed, now);
        save(&home, "p", &third, after).unwrap();
        assert!(!green_now(&third));
        // A receipt whose set was not taken from the diff never counts.
        let chosen = Receipt {
            tests_from_diff: false,
            ..receipt("fast", 'a', Verdict::Passed, now)
        };
        assert_eq!(
            green(std::slice::from_ref(&chosen), "fast", None, now),
            None
        );
        let _ = std::fs::remove_dir_all(&home);
    }

    const SHA: &str = "0123456789012345678901234567890123456789";

    #[test]
    fn the_newest_of_a_key_wins_and_failed_hides_passed() {
        let home = home("keys");
        let now = now_ms();
        let put = |r: Receipt| save(&home, "p", SHA, r).unwrap();
        let ask = |profile: &str, hash: Option<char>| {
            let held = load(&home, "p", SHA).unwrap().unwrap();
            let hash = hash.map(|c| c.to_string().repeat(64));
            green(&held, profile, hash.as_deref(), now)
                .map(|r| r.tests_hash.chars().next().unwrap())
        };
        put(receipt("fast", 'a', Verdict::Passed, now - 30));
        put(receipt("fast", 'b', Verdict::Passed, now - 20));
        assert_eq!(ask("fast", None), Some('b'));
        assert_eq!(ask("fast", Some('a')), Some('a'));
        assert_eq!(ask("fast", Some('c')), None);
        assert_eq!(ask("full", None), None);
        // The same key failed later: its passed is gone, another key still counts.
        put(receipt("fast", 'b', Verdict::Failed, now - 10));
        assert_eq!(ask("fast", Some('b')), None);
        assert_eq!(ask("fast", None), Some('a'));
        put(receipt("fast", 'a', Verdict::Failed, now));
        assert_eq!(ask("fast", None), None);
        assert_eq!(load(&home, "p", SHA).unwrap().unwrap().len(), 2);
        // And passed again after failed.
        put(receipt("fast", 'a', Verdict::Passed, now));
        assert_eq!(ask("fast", None), Some('a'));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_receipt_lives_14_days_and_a_commit_holds_64() {
        let home = home("age");
        let now = now_ms();
        let old = receipt("fast", 'a', Verdict::Passed, now - KEEP_MS);
        assert_eq!(green(std::slice::from_ref(&old), "fast", None, now), None);
        let young = receipt("fast", 'a', Verdict::Passed, now - KEEP_MS + 1);
        assert!(green(&[young], "fast", None, now).is_some());
        save(&home, "p", SHA, old).unwrap();
        for n in 0..MAX_PER_COMMIT + 3 {
            let r = receipt(&format!("f{n}"), 'b', Verdict::Passed, now + n as u64);
            save(&home, "p", SHA, r).unwrap();
        }
        let held = load(&home, "p", SHA).unwrap().unwrap();
        assert_eq!(held.len(), MAX_PER_COMMIT);
        assert_eq!(held[0].profile, "f3");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn the_sweep_takes_the_old_and_what_is_over_the_cap() {
        let home = home("sweep");
        let now = now_ms();
        for n in 0..5 {
            let sha = n.to_string().repeat(40);
            save(&home, "p", &sha, receipt("fast", 'a', Verdict::Passed, now)).unwrap();
            let file = std::fs::OpenOptions::new()
                .write(true)
                .open(file_of(&home, "p", &sha))
                .unwrap();
            let written = UNIX_EPOCH + Duration::from_millis(now - 1000 * (5 - n));
            file.set_modified(written).unwrap();
        }
        let left = || commits(&home, "p").unwrap();
        let kept = policy::Policy {
            project: "p".into(),
            never: vec!["x".into()],
            received_ms: 0,
            client: "c".into(),
        };
        policy::save(&home, &kept).unwrap();
        sweep(&home, now);
        assert_eq!(left().len(), 5);
        sweep_project(&root(&home).join("p"), now, 3);
        let want: Vec<String> = [2, 3, 4].map(|n: u64| n.to_string().repeat(40)).into();
        assert_eq!(left(), want);
        // The last one was written 1 s ago: the other two are over 14 days by then.
        sweep(&home, now + KEEP_MS - 1500);
        assert_eq!(left(), ["4".repeat(40)]);
        sweep(&home, now + KEEP_MS);
        assert!(left().is_empty());
        sweep(&home, now + 3 * KEEP_MS);
        sweep_project(&root(&home).join("p"), now + 3 * KEEP_MS, 0);
        assert_eq!(policy::load(&home, "p"), Ok(Some(kept)));
        let _ = std::fs::remove_dir_all(&home);
    }

    /// What a reader must not take for a receipt: every case is an error, never "none" or green.
    #[test]
    fn a_file_that_cannot_be_trusted_is_an_error() {
        let home = home("trust");
        let now = now_ms();
        let path = file_of(&home, "p", SHA);
        assert_eq!(load(&home, "p", SHA), Ok(None));
        save(&home, "p", SHA, receipt("fast", 'a', Verdict::Passed, now)).unwrap();
        assert!(load(&home, "p", SHA).unwrap().is_some());
        let good = std::fs::read(&path).unwrap();
        let err = || load(&home, "p", SHA).unwrap_err();
        let me = crate::pipe::current_sid_text().unwrap();
        acl::set_owner(&path, &me).unwrap();
        assert!(err().contains("another account"), "{}", err());
        acl::give_to_administrators(&path).unwrap();
        std::fs::write(&path, b"{\"project\":").unwrap();
        assert!(err().contains("not a receipt file"), "{}", err());
        // The file of another commit under this name.
        let other = "f".repeat(40);
        std::fs::write(file_of(&home, "p", &other), &good).unwrap();
        acl::give_to_administrators(&file_of(&home, "p", &other)).unwrap();
        let e = load(&home, "p", &other).unwrap_err();
        assert!(e.contains("another commit"), "{e}");
        // Writable by Users: somebody may have changed it.
        std::fs::write(&path, &good).unwrap();
        let icacls = crate::elev::system_root().join(r"System32\icacls.exe");
        let grant = std::process::Command::new(icacls)
            .arg(&path)
            .args(["/grant", "*S-1-5-32-545:(M)"])
            .output()
            .unwrap();
        assert!(grant.status.success(), "{grant:?}");
        assert!(err().contains("may be written by"), "{}", err());
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(err().contains("not a plain file"), "{}", err());
        let _ = std::fs::remove_dir_all(&home);
    }
}
