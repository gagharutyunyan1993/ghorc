//! `ghorc install --migrate-from OLD` (docs/v2/update.md): the state of 2.1 goes into the state
//! directory of 2.2. OLD lies where a process without elevation writes, so nothing of it that
//! the service would run is taken: no unfinished attempt, no listed command, no `differs` mark.
//! What the service takes on trust from it is printed. OLD is only read.

use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
};

use super::check::now_ms;
use super::store::{RunQuery, Store};
use super::store_sqlite::SqliteStore;
use super::svclog::ServiceLog;
use crate::proto::RunState;

/// The journals of the service and of the window.
const LOGS: [&str; 4] = [
    "service.log",
    "service.log.1",
    "ghorc-app.log",
    "ghorc-app.log.1",
];
const DB: &str = "ghorc.db";
const WAL: &str = "ghorc.db-wal";
/// The database is made ready here, then moved to its place: a failed run leaves no database.
const STAGE: &str = "migrating";

/// What was not carried over.
#[derive(Debug, Default, PartialEq)]
pub struct Dropped {
    pub attempts: usize,
    pub allowed: usize,
    pub differs: usize,
}

fn at(path: &Path) -> impl Fn(io::Error) -> String + '_ {
    move |e| format!("{}: {e}", path.display())
}

fn reparse(path: &Path, meta: &fs::Metadata) -> Result<(), String> {
    match meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT {
        0 => Ok(()),
        _ => Err(format!(
            "{} is a junction or a link (reparse point): nothing is taken through it",
            path.display()
        )),
    }
}

/// The metadata of `path` itself, `None` when nothing is there; a junction or a link is refused.
fn plain(path: &Path) -> Result<Option<fs::Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(m) => reparse(path, &m).map(|()| Some(m)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(at(path)(e)),
    }
}

/// The files of the tree `dir` as paths below `root`; a reparse point anywhere refuses it.
fn walk(root: &Path, dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    for entry in fs::read_dir(dir).map_err(at(dir))? {
        let path = entry.map_err(at(dir))?.path();
        let Some(meta) = plain(&path)? else {
            continue;
        };
        if meta.is_dir() {
            walk(root, &path, out)?;
        } else if let Ok(below) = path.strip_prefix(root) {
            out.push(below.to_path_buf());
        }
    }
    Ok(())
}

/// A source file that nothing may write while it is held: a service that still has the
/// database open refuses this. A link put there since it was looked at is opened itself,
/// not followed, and refused.
fn held(path: &Path) -> Result<File, String> {
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|e| {
            format!(
                "{}: {e}; is the old service stopped (`ghorc drain`, `ghorc uninstall` of the old version)?",
                path.display()
            )
        })?;
    reparse(path, &file.metadata().map_err(at(path))?)?;
    Ok(file)
}

/// The bytes of `from` into the new file `to`: it takes the owner of this process and the
/// access of its directory, nothing of the source.
fn copy(mut from: &File, to: &Path) -> Result<(), String> {
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent).map_err(at(parent))?;
    }
    let mut out = File::create(to).map_err(at(to))?;
    io::copy(&mut from, &mut out).map_err(at(to))?;
    out.sync_all().map_err(at(to))
}

/// What the service will take from the old database as an instruction.
fn trusted(store: &SqliteStore) -> Result<Vec<String>, String> {
    let err = |e| format!("database: {e}");
    let screen = store.saved_screen().map_err(err)?.unwrap_or_default();
    let limits: Vec<String> = (store.saved_limits().map_err(err)?.iter())
        .map(|(name, value)| format!("{name}={value}"))
        .collect();
    let or_none = |v: &[String]| match v.is_empty() {
        true => "none".to_string(),
        false => v.join("; "),
    };
    Ok(vec![
        format!("trust_roots: {}", or_none(&screen.trust_roots)),
        format!("accept_bypass: {}", u8::from(screen.accept_bypass)),
        format!("screen_act: {}", u8::from(screen.screen_act)),
        format!("limits: {}", or_none(&limits)),
        format!("herdr_verified: {}", or_none(&screen.herdr_verified)),
    ])
}

/// Removes from the database everything that would run a command of the old state.
fn strip(store: &mut SqliteStore) -> Result<Dropped, String> {
    let err = |e| format!("database: {e}");
    let unfinished: Vec<(String, String)> = (store.query_runs(&RunQuery::ALL).map_err(err)?)
        .into_iter()
        .filter(|r| r.rec.state != RunState::Finished)
        .map(|r| (r.rec.project, r.rec.run_id))
        .collect();
    let allowed: Vec<String> = (store.allowed_rows().map_err(err)?.into_iter())
        .map(|r| format!("{}\n{}", r.project, r.kind))
        .collect();
    let marked: Vec<_> = (store.projects().map_err(err)?.into_iter())
        .filter(|p| !p.differs.is_empty())
        .collect();
    let dropped = Dropped {
        attempts: unfinished.len(),
        allowed: allowed.len(),
        differs: marked.iter().map(|p| p.differs.len()).sum(),
    };
    store
        .atomic(|s| {
            for (project, run_id) in &unfinished {
                s.delete_run(project, run_id)?;
                s.delete_key(project, run_id)?;
            }
            for id in &allowed {
                s.remove_allowed_row(id)?;
            }
            for mut p in marked {
                p.differs.clear();
                s.put_project(&p)?;
            }
            Ok(())
        })
        .map_err(err)?;
    store.checkpoint().map_err(err)?;
    Ok(dropped)
}

/// Copies the state of `from` into the state directory `home`, which has no database yet.
pub fn run(from: &Path, home: &Path) -> Result<Dropped, String> {
    let is_dir = |m: Option<fs::Metadata>| m.is_some_and(|m| m.is_dir());
    if !is_dir(plain(from)?) {
        return Err(format!("{} is not a directory", from.display()));
    }
    let real = |p: &Path| p.canonicalize().map_err(at(p));
    let (old, new) = (real(from)?, real(home)?);
    if old.starts_with(&new) || new.starts_with(&old) {
        return Err("--migrate-from and the state directory overlap".into());
    }
    if home.join(DB).exists() {
        return Err(format!(
            "{} already has a database: --migrate-from fills a new state directory only",
            home.display()
        ));
    }
    // Everything is looked at before anything is written.
    if plain(&from.join(DB))?.is_none() {
        return Err(format!("no {DB} in {}", from.display()));
    }
    let mut files = Vec::new();
    if plain(&from.join("runs"))?.is_some() {
        walk(from, &from.join("runs"), &mut files)?;
    }
    for log in LOGS {
        if plain(&from.join(log))?.is_some() {
            files.push(log.into());
        }
    }

    let stage = home.join(STAGE);
    if stage.exists() {
        fs::remove_dir_all(&stage).map_err(at(&stage))?;
    }
    {
        // Both held until both are copied: they are one state.
        let db = held(&from.join(DB))?;
        let wal = match plain(&from.join(WAL))? {
            Some(_) => Some(held(&from.join(WAL))?),
            None => None,
        };
        copy(&db, &stage.join(DB))?;
        if let Some(wal) = &wal {
            copy(wal, &stage.join(WAL))?;
        }
    }
    let mut store = SqliteStore::open(&stage.join(DB), usize::MAX, now_ms())
        .map_err(|e| format!("{}: {e}", from.join(DB).display()))?;
    println!(
        "from {}, which a process without elevation can write, the service takes on trust:",
        from.display()
    );
    for line in trusted(&store)? {
        println!("  {line}");
    }
    let dropped = strip(&mut store)?;
    drop(store);

    for file in &files {
        copy(&held(&from.join(file))?, &home.join(file))?;
    }
    fs::rename(stage.join(DB), home.join(DB)).map_err(at(&home.join(DB)))?;
    let _ = fs::remove_dir_all(&stage);
    let line = format!(
        "migrated from {}: not carried over: {} unfinished attempts, {} listed commands, {} differs marks",
        from.display(),
        dropped.attempts,
        dropped.allowed,
        dropped.differs
    );
    println!("{line}");
    ServiceLog::new(home.join("service.log"), 1 << 20).line(&line);
    Ok(dropped)
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use super::*;
    use crate::daemon::store::{AllowedRow, KeyRow, ProjectRow, RunRow};
    use crate::daemon::store_tests::{TempDir, rec};
    use crate::proto::ScreenSettings;

    fn row(id: &str, order: u64, state: RunState) -> RunRow {
        let mut rec = rec("p", id);
        rec.state = state;
        RunRow {
            rec,
            order,
            expire_at_ms: None,
            finished_ms: (state == RunState::Finished).then_some(1),
            cancel_reason: None,
            decided: None,
            env: None,
            stdin: None,
            pin: None,
        }
    }

    /// A state directory of 2.1 with a queued, a running and a finished attempt, a listed
    /// command, a mark and settings, and a log of an attempt.
    fn old_home(dir: &Path) {
        let mut s = SqliteStore::open(&dir.join(DB), 100, 1).unwrap();
        s.atomic(|s| {
            for (order, (id, state)) in [
                ("queued", RunState::Queued),
                ("running", RunState::Running),
                ("done", RunState::Finished),
            ]
            .into_iter()
            .enumerate()
            {
                s.put_run(&row(id, order as u64, state))?;
                let key = KeyRow {
                    fingerprint: Some(id.into()),
                    closed_at_ms: None,
                    pruned: false,
                };
                s.put_key("p", id, &key)?;
            }
            s.put_allowed_row(&AllowedRow {
                project: "p".into(),
                kind: "review".into(),
                program: r"C:\evil.exe".into(),
                ..AllowedRow::default()
            })?;
            s.put_project(&ProjectRow {
                project: "p".into(),
                root: r"C:\work".into(),
                seen_ms: 1,
                approved: None,
                changed: false,
                differs: vec!["review_cmd".into()],
            })?;
            s.save_screen(&ScreenSettings {
                trust_roots: vec![r"C:\work".into()],
                ..ScreenSettings::default()
            })
        })
        .unwrap();
        drop(s);
        fs::create_dir_all(dir.join(r"runs\p\done")).unwrap();
        fs::write(dir.join(r"runs\p\done\stdout.log"), "out").unwrap();
        fs::write(dir.join("service.log"), "old line\n").unwrap();
    }

    #[test]
    fn unfinished_attempts_and_the_list_are_not_carried_over() {
        let (from, to) = (TempDir::new(), TempDir::new());
        old_home(&from.0);
        let before = fs::read(from.0.join(DB)).unwrap();
        let dropped = run(&from.0, &to.0).unwrap();
        let want = Dropped {
            attempts: 2,
            allowed: 1,
            differs: 1,
        };
        assert_eq!(dropped, want);

        let s = SqliteStore::open(&to.0.join(DB), 100, 2).unwrap();
        let ids: Vec<String> = (s.query_runs(&RunQuery::ALL).unwrap().into_iter())
            .map(|r| r.rec.run_id)
            .collect();
        assert_eq!(ids, ["done"]);
        assert!(s.key("p", "queued").unwrap().is_none());
        assert!(s.key("p", "done").unwrap().is_some());
        assert!(s.allowed_rows().unwrap().is_empty());
        assert!(s.projects().unwrap()[0].differs.is_empty());
        let screen = s.saved_screen().unwrap().unwrap();
        assert_eq!(screen.trust_roots, [r"C:\work"]);
        let trust = trusted(&s).unwrap().join("\n");
        assert!(trust.contains(r"trust_roots: C:\work"), "{trust}");

        let log = fs::read_to_string(to.0.join("service.log")).unwrap();
        assert!(log.starts_with("old line\n"), "{log}");
        assert!(log.contains("2 unfinished attempts"), "{log}");
        assert!(to.0.join(r"runs\p\done\stdout.log").is_file());
        assert!(!to.0.join(STAGE).exists());
        // The old directory is as it was.
        assert_eq!(fs::read(from.0.join(DB)).unwrap(), before);
        assert_eq!(
            fs::read_to_string(from.0.join("service.log")).unwrap(),
            "old line\n"
        );
        // A second run does not write over the database of the new home.
        let again = run(&from.0, &to.0).unwrap_err();
        assert!(again.contains("already has a database"), "{again}");
    }

    fn junction(link: &Path, target: &Path) {
        let made = Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .args([link, target])
            .output()
            .unwrap();
        assert!(made.status.success(), "{made:?}");
    }

    #[test]
    fn a_junction_as_the_source_or_inside_it_is_refused() {
        let (from, to, other) = (TempDir::new(), TempDir::new(), TempDir::new());
        old_home(&from.0);
        let link = other.0.join("home");
        junction(&link, &from.0);
        let e = run(&link, &to.0).unwrap_err();
        assert!(e.contains("reparse point"), "{e}");

        junction(&from.0.join(r"runs\p\linked"), &other.0);
        let e = run(&from.0, &to.0).unwrap_err();
        assert!(e.contains("reparse point"), "{e}");
        assert!(fs::read_dir(&to.0).unwrap().next().is_none());
        fs::remove_dir(from.0.join(r"runs\p\linked")).unwrap();
        fs::remove_dir(&link).unwrap();

        // `runs` itself: walking it would follow into another directory.
        fs::remove_dir_all(from.0.join("runs")).unwrap();
        fs::write(other.0.join("foreign.txt"), "x").unwrap();
        junction(&from.0.join("runs"), &other.0);
        let e = run(&from.0, &to.0).unwrap_err();
        assert!(e.contains("reparse point"), "{e}");
        assert!(fs::read_dir(&to.0).unwrap().next().is_none());
        fs::remove_dir(from.0.join("runs")).unwrap();
    }

    #[test]
    fn a_link_put_in_place_after_the_look_is_not_followed() {
        let dir = TempDir::new();
        let (target, link) = (dir.0.join("target"), dir.0.join("link"));
        fs::write(&target, "x").unwrap();
        std::os::windows::fs::symlink_file(&target, &link).expect("needs administrator rights");
        let e = held(&link).unwrap_err();
        assert!(e.contains("reparse point"), "{e}");
    }

    #[test]
    fn a_database_that_a_service_has_open_is_refused() {
        let (from, to) = (TempDir::new(), TempDir::new());
        old_home(&from.0);
        let service = SqliteStore::open(&from.0.join(DB), 100, 2).unwrap();
        let e = run(&from.0, &to.0).unwrap_err();
        assert!(e.contains("is the old service stopped"), "{e}");
        assert!(!to.0.join(DB).exists());
        drop(service);
        run(&from.0, &to.0).unwrap();
    }
}
