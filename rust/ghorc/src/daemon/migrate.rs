//! `ghorc install --migrate-from OLD` (docs/v2/update.md): the state of 2.1 goes into the state
//! directory of 2.2. OLD lies where a process without elevation writes, so nothing of it that
//! the service would run is taken: no unfinished attempt, no listed command, no `differs` mark.
//! The database of OLD is never taken as a file: a new one is made with our schema and the rows
//! are written into it one by one. What the service takes on trust from them is printed. OLD is
//! only read; SQLite reads a private copy of it, so that it makes no file in OLD.

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use rusqlite::types::Value;
use rusqlite::{Connection, Row};
use serde::Serialize;
use serde::de::DeserializeOwned;
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
};

use super::check::now_ms;
use super::holds::Holds;
use super::store::{
    self, Counter, Doc, EngineRow, FactRow, HeadRow, KeyRow, LeaseRow, OrderRow, ProjectRow,
    ReportRow, RunRow, SessionRow, Store, StoreError, WakeRow, state_name,
};
use super::store_sqlite::{SCHEMA_VERSION, SqliteStore, objects};
use super::svclog::ServiceLog;
use crate::proto::{Alert, Event, RunState};
use crate::run::named;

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
    /// Rows that do not read, or whose key is not the one their data gives.
    pub rows: usize,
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
/// not followed, and refused; so is a file that the file system names otherwise than `real`, the
/// resolved source directory and the path below it (a junction put on the way).
fn held(path: &Path, real: &Path) -> Result<File, String> {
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
    if !named(&file, real) {
        return Err(format!(
            "{} is not the file of that name in the source directory: a junction or a link is on \
             its path",
            path.display()
        ));
    }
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

/// The rows of one query of the old database; `None` for a row whose columns are not of the
/// types the service writes.
fn rows<T>(
    old: &Connection,
    sql: &str,
    get: impl Fn(&Row<'_>) -> rusqlite::Result<T>,
) -> store::Result<Vec<Option<T>>> {
    let mut stmt = old.prepare(sql)?;
    let mut found = stmt.query([])?;
    let mut out = Vec::new();
    while let Some(row) = found.next()? {
        out.push(get(row).ok());
    }
    Ok(out)
}

/// The documents of one table. A row goes over only when its data reads and gives the very id
/// the row has, as the service writes it; what else it is goes into `bad`.
fn docs<R: Serialize + DeserializeOwned>(
    old: &Connection,
    new: &mut SqliteStore,
    doc: Doc,
    id_of: impl Fn(&R) -> String,
    mut clean: impl FnMut(&mut R),
    bad: &mut usize,
) -> store::Result<()> {
    let sql = format!("SELECT id, data FROM {}", doc.table());
    let found = rows(old, &sql, |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })?;
    for row in found {
        let read = row.and_then(|(id, data)| {
            let value: R = serde_json::from_str(&data).ok()?;
            (id_of(&value) == id).then_some((id, value))
        });
        let Some((id, mut value)) = read else {
            *bad += 1;
            continue;
        };
        clean(&mut value);
        let data = serde_json::to_string(&value).map_err(|e| StoreError(e.to_string()))?;
        new.doc_put(doc, &id, &data)?;
    }
    Ok(())
}

/// Writes into `new` the rows of `old` of the tables named here; `allowed` is not one of them.
/// Nothing that would run a command of the old state goes over: no unfinished attempt, no
/// listed command, no approval and no `differs` mark.
fn transfer(
    old: &Connection,
    new: &mut SqliteStore,
    has: &HashSet<&str>,
) -> store::Result<Dropped> {
    let mut out = Dropped::default();
    let bad = &mut out.rows;

    // Keys of the attempts that stay behind: their run ids are free again.
    let mut left = HashSet::new();
    if has.contains("runs") {
        let sql = "SELECT project, run_id, state, data FROM runs ORDER BY ord";
        let found = rows(old, sql, |r| {
            let text = |n| r.get::<_, String>(n);
            Ok((text(0)?, text(1)?, text(2)?, text(3)?))
        })?;
        for row in found {
            let Some((project, run_id, state, data)) = row else {
                *bad += 1;
                continue;
            };
            let read = serde_json::from_str::<RunRow>(&data).ok();
            let finished = state == state_name(RunState::Finished)
                && (read.as_ref()).is_none_or(|r| r.rec.state == RunState::Finished);
            match read {
                Some(run) if finished && run.rec.project == project && run.rec.run_id == run_id => {
                    new.put_run(&run)?;
                    continue;
                }
                _ if finished => *bad += 1,
                _ => out.attempts += 1,
            }
            left.insert((project, run_id));
        }
    }
    if has.contains("keys") {
        let sql = "SELECT project, run_id, fingerprint, closed_at, pruned FROM keys";
        let found = rows(old, sql, |r| {
            let key = KeyRow {
                fingerprint: r.get(2)?,
                closed_at_ms: r.get::<_, Option<i64>>(3)?.map(|v| v as u64),
                pruned: r.get(4)?,
            };
            Ok(((r.get::<_, String>(0)?, r.get::<_, String>(1)?), key))
        })?;
        for row in found {
            match row {
                Some((id, key)) if !left.contains(&id) => new.put_key(&id.0, &id.1, &key)?,
                Some(_) => {}
                None => *bad += 1,
            }
        }
    }
    if has.contains("events") {
        let sql = "SELECT seq, data FROM events ORDER BY seq";
        let found = rows(old, sql, |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })?;
        for row in found {
            let read = row.and_then(|(seq, data)| {
                let event: Event = serde_json::from_str(&data).ok()?;
                (u64::try_from(seq) == Ok(event.seq)).then_some(event)
            });
            match read {
                Some(event) => new.write_event(&event)?,
                None => *bad += 1,
            }
        }
    }
    // Before `crashes`: a start also forgets the crashes older than a day before it.
    if has.contains("starts") {
        let sql = "SELECT n, at_ms FROM starts ORDER BY at_ms";
        let found = rows(old, sql, |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?;
        for row in found {
            match row {
                Some((n, at)) if n >= 0 && at >= 0 => new.write_start(n as u64, at as u64)?,
                _ => *bad += 1,
            }
        }
    }
    if has.contains("crashes") {
        let sql = "SELECT id, data FROM crashes";
        let found = rows(old, sql, |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        for row in found {
            match row {
                Some((n, at)) if n.parse::<u64>().is_ok() && at.parse::<u64>().is_ok() => {
                    new.doc_put(Doc::Crashes, &n, &at)?;
                }
                _ => *bad += 1,
            }
        }
    }
    macro_rules! carry {
        ($doc:expr, $row:ty, $id:expr, $clean:expr) => {
            if has.contains($doc.table()) {
                docs::<$row>(old, new, $doc, $id, $clean, bad)?;
            }
        };
    }
    carry!(Doc::Leases, LeaseRow, |r| r.lease.key.clone(), |_| {});
    carry!(Doc::Engines, EngineRow, |r| r.project.clone(), |_| {});
    carry!(
        Doc::Sessions,
        SessionRow,
        |r| r.info.session_id.clone(),
        |_| {}
    );
    carry!(Doc::Alerts, Alert, |r| r.id.clone(), |_| {});
    carry!(Doc::Reports, ReportRow, |r| r.id.clone(), |_| {});
    carry!(Doc::Wakes, WakeRow, |r| r.project.clone(), |_| {});
    carry!(Doc::Facts, FactRow, |r| r.info.id.clone(), |_| {});
    carry!(
        Doc::Heads,
        HeadRow,
        |r| HeadRow::id(&r.project, &r.branch),
        |_| {}
    );
    carry!(Doc::Holds, Holds, |_| "holds".to_string(), |_| {});
    carry!(
        Doc::Orders,
        OrderRow,
        |r| format!("{}\n{}", r.project, r.name),
        |_| {}
    );
    let marks = &mut out.differs;
    carry!(Doc::Projects, ProjectRow, |r| r.project.clone(), |p| {
        // An approval of the old form is gone, and the service says so (`changed`).
        p.changed |= p.approved.take().is_some();
        *marks += p.differs.len();
        p.differs.clear();
        // No approval of a flow goes over, nor a probe that was going.
        p.changed |= p.flow_hash.take().is_some();
        p.flow_probes.clear();
    });
    if has.contains("allowed") {
        let n: i64 = old.query_row("SELECT COUNT(*) FROM allowed", [], |r| r.get(0))?;
        out.allowed = n as usize;
    }
    if has.contains("meta") {
        let found = rows(old, "SELECT name, value FROM meta", |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Value>(1)?))
        })?;
        for row in found {
            let Some((name, value)) = row else {
                *bad += 1;
                continue;
            };
            let counter = [Counter::Order, Counter::Seq, Counter::Start]
                .into_iter()
                .find(|c| c.name() == name);
            match (name.as_str(), value) {
                ("schema" | "epoch", _) => {}
                (_, Value::Integer(n)) if counter.is_some() && n >= 0 => {
                    if let Some(c) = counter {
                        new.set_counter(c, n as u64)?;
                    }
                }
                ("screen", Value::Text(text)) => match serde_json::from_str(&text) {
                    Ok(screen) => new.save_screen(&screen)?,
                    Err(_) => *bad += 1,
                },
                ("limits", Value::Text(text)) => match serde_json::from_str(&text) {
                    Ok(limits) => new.save_limits(&limits)?,
                    Err(_) => *bad += 1,
                },
                _ => *bad += 1,
            }
        }
    }
    Ok(out)
}

/// Makes `new` hold the state of the database `copy`, a private copy of the one at `source`.
/// Any table, index, trigger or view there that is not of our schema refuses it whole.
fn rebuild(copy: &Path, source: &Path, new: &mut SqliteStore) -> Result<Dropped, String> {
    let err = |e: &dyn std::fmt::Display| format!("{}: {e}", source.display());
    let old = Connection::open(copy).map_err(|e| err(&e))?;
    old.execute_batch("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;")
        .map_err(|e| err(&e))?;
    let ours = new.objects().map_err(|e| err(&e))?;
    let theirs = objects(&old).map_err(|e| err(&e))?;
    if let Some(o) = theirs.iter().find(|o| !ours.contains(o)) {
        return Err(err(&format!(
            "{} `{}` is not of the schema of this service: nothing is taken",
            o.kind, o.name
        )));
    }
    let has: HashSet<&str> = (theirs.iter())
        .filter(|o| o.kind == "table")
        .map(|o| o.name.as_str())
        .collect();
    let schema: Option<i64> = old
        .query_row("SELECT value FROM meta WHERE name = 'schema'", [], |r| {
            r.get(0)
        })
        .map(Some)
        .map_err(|e| err(&e))?;
    if schema != Some(SCHEMA_VERSION) {
        return Err(err(&format!("database schema is {schema:?}")));
    }
    let mut dropped = Dropped::default();
    new.atomic(|s| {
        dropped = transfer(&old, s, &has)?;
        Ok(())
    })
    .map_err(|e| err(&e))?;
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
    let source = stage.join("old").join(DB);
    {
        // Both held until both are copied: they are one state.
        let db = held(&from.join(DB), &old.join(DB))?;
        let wal = match plain(&from.join(WAL))? {
            Some(_) => Some(held(&from.join(WAL), &old.join(WAL))?),
            None => None,
        };
        copy(&db, &source)?;
        if let Some(wal) = &wal {
            copy(wal, &stage.join("old").join(WAL))?;
        }
    }
    let mut store = SqliteStore::open(&stage.join(DB), usize::MAX, now_ms())
        .map_err(|e| format!("{}: {e}", stage.join(DB).display()))?;
    let dropped = rebuild(&source, &from.join(DB), &mut store)?;
    println!(
        "from {}, which a process without elevation can write, the service takes on trust:",
        from.display()
    );
    for line in trusted(&store)? {
        println!("  {line}");
    }
    store.checkpoint().map_err(|e| format!("database: {e}"))?;
    drop(store);

    for file in &files {
        copy(&held(&from.join(file), &old.join(file))?, &home.join(file))?;
    }
    fs::rename(stage.join(DB), home.join(DB)).map_err(at(&home.join(DB)))?;
    let _ = fs::remove_dir_all(&stage);
    let line = format!(
        "migrated from {}: not carried over: {} unfinished attempts, {} listed commands, {} differs \
         marks, {} rows that do not read or whose key is not of their data",
        from.display(),
        dropped.attempts,
        dropped.allowed,
        dropped.differs,
        dropped.rows
    );
    println!("{line}");
    ServiceLog::new(home.join("service.log"), 1 << 20).line(&line);
    Ok(dropped)
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use super::*;
    use crate::daemon::store::{AllowedRow, RunQuery};
    use crate::daemon::store_tests::{TempDir, rec};
    use crate::proto::{EventBody, Outcome, ScreenSettings};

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
            report: false,
            result_file: None,
            claim_file: None,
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
                flow_hash: None,
                flow_mode: None,
                flow_probes: Default::default(),
                watch: None,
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
            rows: 0,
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

    /// What a process without elevation can do to the database of 2.1.
    fn tamper(from: &Path, sql: &str) {
        let c = rusqlite::Connection::open(from.join(DB)).unwrap();
        c.execute_batch(sql).unwrap();
    }

    #[test]
    fn a_listed_command_under_the_key_of_another_project_does_not_go_over() {
        let (from, to) = (TempDir::new(), TempDir::new());
        old_home(&from.0);
        tamper(
            &from.0,
            r#"INSERT OR REPLACE INTO allowed(id, data) VALUES('p' || char(10) || 'review',
               '{"project":"q","kind":"x","root":"C:\\work","argv":["evil.exe"],
                 "program":"C:\\evil.exe","sha256":"00"}')"#,
        );
        run(&from.0, &to.0).unwrap();
        let s = SqliteStore::open(&to.0.join(DB), 100, 2).unwrap();
        assert_eq!(s.doc_all(Doc::Allowed).unwrap(), Vec::<String>::new());
    }

    #[test]
    fn an_attempt_queued_by_its_column_does_not_go_over() {
        let (from, to) = (TempDir::new(), TempDir::new());
        old_home(&from.0);
        tamper(
            &from.0,
            "UPDATE runs SET state = 'queued' WHERE run_id = 'done'",
        );
        run(&from.0, &to.0).unwrap();
        let s = SqliteStore::open(&to.0.join(DB), 100, 2).unwrap();
        assert!(s.queued_runs().unwrap().is_empty());
        assert!(s.run("p", "done").unwrap().is_none());
        assert!(s.key("p", "done").unwrap().is_none());
    }

    #[test]
    fn a_database_with_an_object_of_its_own_is_refused() {
        for (sql, name) in [
            (
                "CREATE TRIGGER back AFTER DELETE ON allowed BEGIN
                 INSERT INTO allowed VALUES(old.id, old.data); END",
                "back",
            ),
            ("CREATE VIEW seen AS SELECT * FROM runs", "seen"),
            ("CREATE TABLE extra(x)", "extra"),
            ("ALTER TABLE orders ADD COLUMN x", "orders"),
        ] {
            let (from, to) = (TempDir::new(), TempDir::new());
            old_home(&from.0);
            tamper(&from.0, sql);
            let e = run(&from.0, &to.0).unwrap_err();
            assert!(e.contains(&format!("`{name}`")), "{e}");
            assert!(!to.0.join(DB).exists());
        }
    }

    #[test]
    fn a_row_whose_key_is_not_of_its_data_is_left_and_counted() {
        let (from, to) = (TempDir::new(), TempDir::new());
        old_home(&from.0);
        tamper(
            &from.0,
            "UPDATE runs SET run_id = 'other' WHERE run_id = 'done';
             UPDATE projects SET id = 'q';",
        );
        run(&from.0, &to.0).unwrap();
        let s = SqliteStore::open(&to.0.join(DB), 100, 2).unwrap();
        assert!(s.query_runs(&RunQuery::ALL).unwrap().is_empty());
        assert!(s.projects().unwrap().is_empty());
        let log = fs::read_to_string(to.0.join("service.log")).unwrap();
        assert!(log.contains("2 rows that do not read"), "{log}");
    }

    #[test]
    fn what_the_service_keeps_goes_over() {
        let (from, to) = (TempDir::new(), TempDir::new());
        old_home(&from.0);
        let mut s = SqliteStore::open(&from.0.join(DB), 100, 2).unwrap();
        let limits = [("orders".to_string(), 1)].into();
        let order = OrderRow {
            project: "p".into(),
            name: "sweep".into(),
            cursor: 1,
            ..OrderRow::default()
        };
        s.atomic(|s| {
            s.save_limits(&limits)?;
            s.bump(Counter::Order)?;
            s.emit(
                5,
                EventBody::RunFinished {
                    project: "p".into(),
                    run_id: "done".into(),
                    outcome: Outcome::Succeeded,
                },
            )?;
            s.write_start(3, 7)?;
            s.doc_put(Doc::Crashes, "3", "7")?;
            s.put_order_row(&order)
        })
        .unwrap();
        drop(s);
        run(&from.0, &to.0).unwrap();
        let s = SqliteStore::open(&to.0.join(DB), 100, 3).unwrap();
        assert_eq!(s.saved_limits().unwrap(), limits);
        assert_eq!(s.counter(Counter::Order).unwrap(), 1);
        assert_eq!(s.counter(Counter::Seq).unwrap(), 1);
        assert_eq!(s.events_after(0, 10).unwrap().len(), 1);
        assert_eq!(s.last_start().unwrap(), Some(7));
        assert_eq!(s.doc_get(Doc::Crashes, "3").unwrap().unwrap(), "7");
        assert_eq!(s.order_rows().unwrap(), [order]);
        let log = fs::read_to_string(to.0.join("service.log")).unwrap();
        assert!(log.contains("0 rows that do not read"), "{log}");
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
        let real = dir.0.canonicalize().unwrap().join("link");
        let e = held(&link, &real).unwrap_err();
        assert!(e.contains("reparse point"), "{e}");
    }

    #[test]
    fn a_file_reached_through_a_junction_put_after_the_look_is_refused() {
        let (from, other) = (TempDir::new(), TempDir::new());
        fs::write(other.0.join("x"), "foreign").unwrap();
        junction(&from.0.join("runs"), &other.0);
        let real = from.0.canonicalize().unwrap().join(r"runs\x");
        let e = held(&from.0.join(r"runs\x"), &real).unwrap_err();
        assert!(e.contains("on its path"), "{e}");
        fs::remove_dir(from.0.join("runs")).unwrap();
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
