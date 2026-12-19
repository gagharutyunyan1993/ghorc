//! The joint of the two seams: the core (`core::Executor`, a trait the core calls under its
//! lock) and the attempt executor (`exec::Executor`, which reports through `exec::Sink` from
//! its own threads, inside `launch` among them).
//!
//! The sink never touches the core: it only queues what it is told (`Shared`). The core takes
//! the queue back under its own lock (so a `launch` under it cannot deadlock with
//! `before_resume`, nor a `cancel` with `on_outcome`): the clock of the daemon applies it
//! (`settle`). A run is written `finished` when its tree is gone, with its log figures and
//! peaks; until then it is `running` and keeps its slot. A decided outcome is kept in its row
//! at once, for a restart, and a tree stuck in its job holds the run `DRAIN_TREES_WAIT` only.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
#[cfg(debug_assertions)]
use std::time::Duration;
use std::time::SystemTime;

use super::check::{Reply, rfc3339, unix_ms};
use super::core::{Core, Executor, Launched, StartError};
use super::exec::{self, Key, Launch, Sink, Watch};
use super::logs::LogState;
use super::server::DRAIN_TREES_WAIT;
use super::store::*;
use crate::proto::*;
use crate::run::{self, Snapshot, Started};

/// An outcome the sink reported, of a run that is not written `finished` yet.
struct Decided {
    outcome: Outcome,
    at_ms: u64,
    /// Kept in its row (`RunRow::decided`).
    saved: bool,
}

#[derive(Default)]
struct Pending {
    started: HashMap<Key, (Started, SystemTime)>,
    decided: HashMap<Key, Decided>,
    /// Attempts a write failed for and the log was told.
    failed: HashSet<Key>,
    finished: Vec<(Key, Snapshot)>,
    watches: Vec<(Key, Watch)>,
    /// From `launch` to `finished`.
    held: HashMap<Key, Launched>,
}

/// The sink of the executor, and (debug builds only) the test pause (`GHORC_TEST_PHASE`).
pub struct Shared {
    pending: Mutex<Pending>,
    /// Test-only: stop in this phase of a start (`starting`, `suspended`, `resumed`) after
    /// writing `phase <name>` to the file, so that a test can kill the daemon exactly there.
    /// A release build has neither this nor the variables.
    #[cfg(debug_assertions)]
    pause: Option<(String, PathBuf)>,
}

impl Shared {
    fn pending(&self) -> MutexGuard<'_, Pending> {
        self.pending.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The attempts with a decided outcome that `pick` takes.
    fn decided_where(&self, pick: impl Fn(&Decided) -> bool) -> Vec<(Key, Outcome)> {
        (self.pending().decided.iter().filter(|(_, d)| pick(d)))
            .map(|(k, d)| (k.clone(), d.outcome.clone()))
            .collect()
    }

    /// Whether a write for `key` succeeded. A failure is logged once, until a write for the
    /// key succeeds; the caller tries again on the next step of the clock.
    fn written<T>(&self, key: &Key, done: Result<T>, log: &dyn Fn(&str)) -> bool {
        let Err(e) = done else {
            self.pending().failed.remove(key);
            return true;
        };
        if self.pending().failed.insert(key.clone()) {
            let (p, r) = (&key.project, &key.run_id);
            log(&format!("run {p}/{r}: not written, will try again: {e}"));
        }
        false
    }

    #[cfg(not(debug_assertions))]
    fn phase(&self, _name: &str, _pid: Option<u32>) {}

    #[cfg(debug_assertions)]
    fn phase(&self, name: &str, pid: Option<u32>) {
        let Some((want, file)) = &self.pause else {
            return;
        };
        if want == name {
            use std::io::Write;
            // The process, in the record format of `ghorc-stub`, so that no orphan goes unseen.
            let created = pid.and_then(run::creation_time).unwrap_or(0);
            let main = pid.map_or(String::new(), |p| format!("main {p} {created}\n"));
            let line = format!("{main}phase {name}\n");
            if let Ok(mut f) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(file)
            {
                let _ = f.write_all(line.as_bytes());
            }
            std::thread::sleep(Duration::from_secs(600));
        }
    }
}

impl Sink for Shared {
    fn running(&self, key: &Key, started: Started, deadline: SystemTime) {
        self.pending()
            .started
            .insert(key.clone(), (started, deadline));
        self.phase("suspended", Some(started.pid));
    }

    fn outcome(&self, key: &Key, outcome: &Outcome) -> std::result::Result<(), String> {
        // Written by `settle`, under the lock of the core.
        let decided = Decided {
            outcome: outcome.clone(),
            at_ms: unix_ms(SystemTime::now()),
            saved: false,
        };
        self.pending().decided.insert(key.clone(), decided);
        Ok(())
    }

    fn watch(&self, key: &Key, change: Watch) {
        self.pending().watches.push((key.clone(), change));
    }

    fn finished(&self, key: &Key, snapshot: &Snapshot) {
        self.pending()
            .finished
            .push((key.clone(), snapshot.clone()));
    }
}

/// The executor of the daemon, as the core sees it.
pub struct RealExec {
    /// Also driven by the clock of the daemon (`tick`), without the lock of the core.
    pub exec: Arc<exec::Executor>,
    shared: Arc<Shared>,
    daemon_env: Vec<(String, String)>,
    /// The daemon's pipe, told to attempts as `GHORC_PIPE`: their hooks ask it (S6-2).
    pub pipe: Option<String>,
}

impl RealExec {
    pub fn new(cfg: exec::Config) -> RealExec {
        let shared = Arc::new(Shared {
            pending: Mutex::new(Pending::default()),
            #[cfg(debug_assertions)]
            pause: std::env::var("GHORC_TEST_PHASE")
                .ok()
                .zip(std::env::var_os("GHORC_TEST_PHASE_FILE").map(PathBuf::from)),
        });
        RealExec {
            exec: Arc::new(exec::Executor::new(cfg, shared.clone())),
            shared,
            daemon_env: crate::elev::trusted_env(&std::env::vars().collect::<Vec<_>>()),
            pipe: None,
        }
    }
}

impl Executor for RealExec {
    fn start(&mut self, row: &RunRow, _now_ms: u64) -> std::result::Result<Launched, StartError> {
        let rec = &row.rec;
        let key = Key::new(&rec.project, &rec.run_id);
        // One key, one launch: a key held already answers with its first launch.
        if let Some(&launched) = self.shared.pending().held.get(&key) {
            return Ok(launched);
        }
        self.shared.phase("starting", None);
        let mut env = run::build_env(
            row.env.as_ref(),
            &rec.project,
            &rec.run_id,
            &self.daemon_env,
        );
        env.extend(self.pipe.clone().map(|p| (ENV_PIPE.to_string(), p)));
        // A run of a flow writes its result here (protocol 4.16); set after the spec, which may
        // not name a `GHORC_*` variable.
        env.retain(|(k, _)| {
            !k.eq_ignore_ascii_case(ENV_RESULT) && !k.eq_ignore_ascii_case(ENV_CLAIM)
        });
        env.extend((row.result_file.clone()).map(|p| (ENV_RESULT.to_string(), p)));
        env.extend((row.claim_file.clone()).map(|p| (ENV_CLAIM.to_string(), p)));
        let launched = self.exec.launch(Launch {
            key: key.clone(),
            cmd: rec.cmd.clone(),
            cwd: PathBuf::from(&rec.cwd),
            stdin: row.stdin.as_ref().map(|s| PathBuf::from(&s.path)),
            env,
            limits: rec.limits.clone(),
            timeout_s: rec.timeout_s,
            silence_s: rec.silence_s,
            pin: row.pin.clone(),
        });
        let mut st = self.shared.pending();
        let started = st.started.remove(&key);
        if let Err(e) = launched {
            // The executor also queued `start_failed`; the core writes it once, from the error.
            st.decided.remove(&key);
            return Err((e.code, e.message));
        }
        let Some((started, deadline)) = started else {
            let message = "the process was created but not reported".to_string();
            return Err((StartFailure::CreateFailed, message));
        };
        let launched = Launched {
            pid: started.pid,
            deadline_ms: unix_ms(deadline),
            started_ms: Some(unix_ms(started.at)),
        };
        st.held.insert(key, launched);
        drop(st);
        self.shared.phase("resumed", Some(started.pid));
        Ok(launched)
    }

    fn cancel(&mut self, project: &str, run_id: &str, _now_ms: u64) {
        // `Won` is a promise, not an outcome: the outcome arrives through the sink.
        let _ = self.exec.cancel(&Key::new(project, run_id), None);
    }

    fn decided(&self, project: &str, run_id: &str) -> bool {
        let key = Key::new(project, run_id);
        self.shared.pending().decided.contains_key(&key)
    }

    fn forget(&mut self, project: &str, run_id: &str) {
        let key = Key::new(project, run_id);
        self.shared.pending().decided.remove(&key);
    }

    fn drop_logs(&mut self, project: &str, run_id: &str) {
        self.exec.remove_logs(&Key::new(project, run_id));
    }

    fn real_time(&self) -> bool {
        true
    }

    fn holds_process(&self, pid: u32) -> bool {
        // Cannot be told (gone, an attempt being started): held, so never swept.
        self.exec.runs_in_attempt(pid).unwrap_or(true)
    }

    fn read_logs(&self, a: &LogsArgs, db: LogState) -> Option<Reply<LogsResult>> {
        let key = Key::new(&a.project, &a.run_id);
        let state = self.exec.log_state(&key).unwrap_or(db);
        Some(self.exec.read_logs(a, state))
    }
}

/// What the clock applies after `exec.tick`: the flags of the running attempts, the decided
/// outcomes (to their rows), then the ends: a tree that is gone, or one that has not left its
/// job `DRAIN_TREES_WAIT` after the outcome. A write that fails holds up its own attempt only.
/// Returns whether anything ended. Lines for the service log go to `log`.
pub fn settle<S: Store>(
    core: &mut Core<S, RealExec>,
    now: u64,
    log: &dyn Fn(&str),
) -> Result<bool> {
    let shared = core.exec.shared.clone();
    let watches = std::mem::take(&mut shared.pending().watches);
    for (key, change) in watches {
        let at = now;
        let id = (key.project.clone(), key.run_id.clone());
        match &change {
            Watch::ProcessesHigh { processes } => drop(core.watch.high.insert(id, *processes)),
            Watch::ProcessesNormal => drop(core.watch.high.remove(&id)),
            Watch::TreeStuck => log(&format!(
                "run {}/{}: the tree has not left its job",
                id.0, id.1
            )),
            _ => {}
        }
        let (project, run_id) = (key.project.clone(), key.run_id.clone());
        core.store.edit_run(&key.project, &key.run_id, |s, row| {
            let rec = &mut row.rec;
            if rec.state != RunState::Running {
                return Ok(None);
            }
            let body = match &change {
                Watch::Silent { since } => {
                    rec.silent = true;
                    rec.silent_since = Some(rfc3339(unix_ms(*since)));
                    EventBody::RunSilent {
                        project,
                        run_id,
                        silent_since: rfc3339(unix_ms(*since)),
                    }
                }
                Watch::OutputResumed => {
                    rec.silent = false;
                    rec.silent_since = None;
                    EventBody::RunOutputResumed { project, run_id }
                }
                // The alert is the watchers' (`core_watch.rs`), who read what is kept here.
                Watch::ProcessesHigh { .. } | Watch::ProcessesNormal | Watch::TreeStuck => {
                    return Ok(None);
                }
            };
            s.emit(at, body)?;
            Ok(Some(()))
        })?;
    }
    for (key, outcome) in shared.decided_where(|d| !d.saved) {
        let done = (core.store).edit_run(&key.project, &key.run_id, |_, row| {
            row.decided = Some(outcome.clone());
            Ok(Some(()))
        });
        if shared.written(&key, done, log)
            && let Some(d) = shared.pending().decided.get_mut(&key)
        {
            d.saved = true;
        }
    }
    let mut ended = false;
    // An entry leaves the queue once it is written.
    let gone = shared.pending().finished.clone();
    for (key, snap) in gone {
        let done = write_end(core, now, &key, &snap, snap.outcome.clone());
        if !shared.written(&key, done, log) {
            continue;
        }
        ended = true;
        let mut st = shared.pending();
        st.finished.retain(|f| f.0 != key);
        st.held.remove(&key);
        drop(st);
        for (flag, what) in [
            (snap.reader_detached, "a log reader was let go"),
            (snap.log_failed, "output was lost (log write failed)"),
            (snap.tree_stuck, "the tree was slow to leave its job"),
        ] {
            if flag {
                log(&format!("run {}/{}: {what}", key.project, key.run_id));
            }
        }
    }
    let wait = DRAIN_TREES_WAIT.as_millis() as u64;
    for (key, outcome) in shared.decided_where(|d| now >= d.at_ms.saturating_add(wait)) {
        // Reaped already: its end is in the queue.
        let Some(snap) = core.exec.exec.snapshot(&key) else {
            continue;
        };
        let done = write_end(core, now, &key, &snap, Some(outcome));
        if !shared.written(&key, done, log) {
            continue;
        }
        ended = true;
        shared.pending().held.remove(&key);
        log(&format!(
            "run {}/{}: the tree is still in its job {} s after the outcome; finished without it",
            key.project,
            key.run_id,
            DRAIN_TREES_WAIT.as_secs()
        ));
    }
    Ok(ended)
}

/// Writes the end of an attempt: the log figures and peaks first, then the outcome, both under
/// the lock of the core, so that no reader sees `finished` without them. A record that is
/// `finished` already (its tree was stuck) stays as it is.
fn write_end<S: Store>(
    core: &mut Core<S, RealExec>,
    now: u64,
    key: &Key,
    snap: &Snapshot,
    outcome: Option<Outcome>,
) -> Result<()> {
    let (project, run_id) = (&key.project, &key.run_id);
    core.store.edit_run(project, run_id, |_, row| {
        if row.rec.state == RunState::Finished {
            return Ok(None);
        }
        row.rec.log = LogInfo {
            stdout_bytes: snap.stdout_bytes,
            stderr_bytes: snap.stderr_bytes,
            truncated: snap.truncated,
        };
        row.rec.peak_memory_mib = Some(snap.peak_memory_mib);
        row.rec.peak_processes = Some(snap.peak_processes);
        Ok(Some(()))
    })?;
    if let Some(outcome) = outcome {
        core.finish(project, run_id, now, outcome)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::time::{Duration, Instant};

    use serde_json::{Value, json};

    use super::*;
    use crate::daemon::check::now_ms;
    use crate::daemon::core::CoreOptions;
    use crate::daemon::host::SystemHost;
    use crate::daemon::store_sqlite::SqliteStore;

    type Service = Core<SqliteStore, RealExec>;

    fn dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ghorc-real-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn boot(dir: &Path) -> Service {
        let store = SqliteStore::open(&dir.join("ghorc.db"), 100, now_ms()).unwrap();
        let exec = RealExec::new(exec::Config::new(dir.join("runs")));
        let opts = CoreOptions {
            min_free_memory_mib: 0,
            max_processes: 0,
            max_spawn_ms: 0,
            ..CoreOptions::default()
        };
        Core::new(store, exec, Box::new(SystemHost), opts, now_ms()).unwrap()
    }

    fn call(c: &mut Service, cmd: &str, args: Value) -> Value {
        let frame = json!({"proto": PROTO, "id": "t-1", "cmd": cmd, "args": args});
        let out = c.handle(now_ms(), &serde_json::to_vec(&frame).unwrap());
        serde_json::from_slice(&out).unwrap()
    }

    fn record(c: &Service, id: &str) -> RunRow {
        c.store.run("p", id).unwrap().expect("run exists")
    }

    #[test]
    fn a_removed_record_takes_its_logs() {
        let dir = dir("drop-logs");
        let mut real = RealExec::new(exec::Config::new(dir.join("runs")));
        let logs = dir
            .join("runs")
            .join(crate::daemon::logs::key_dir_name("p", "r"));
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(logs.join("stdout.log"), "x").unwrap();
        real.drop_logs("p", "r");
        assert!(!logs.exists() && dir.join("runs").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A run whose process stays alive while its outcome is decided by hand: the stand-in for
    /// a killed tree that does not leave its job.
    fn stuck(c: &mut Service, dir: &Path, id: &str) -> Key {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        let ping = format!("{root}\\System32\\PING.EXE");
        let args = json!({"project": "p", "run_id": id, "cmd": [ping, "-n", "90", "127.0.0.1"],
                          "cwd": dir.to_string_lossy(), "timeout_s": 120});
        let answer = call(c, "submit", args);
        assert_eq!(record(c, id).rec.state, RunState::Running, "{answer}");
        let key = Key {
            project: "p".into(),
            run_id: id.into(),
        };
        let outcome = Outcome::Failed { exit_code: 7 };
        c.exec.shared.outcome(&key, &outcome).unwrap();
        key
    }

    fn decided_at(c: &Service, key: &Key) -> u64 {
        c.exec.shared.pending().decided[key].at_ms
    }

    /// Kills the tree and waits until the executor has reaped it.
    fn end_tree(c: &mut Service, key: &Key) {
        c.exec.exec.cancel(key, None);
        let end = Instant::now() + Duration::from_secs(30);
        while c.exec.exec.snapshot(key).is_some() {
            assert!(Instant::now() < end, "the tree never left");
            c.exec.exec.tick(SystemTime::now());
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn a_stuck_tree_holds_its_run_for_the_drain_wait_only() {
        let dir = dir("stuck");
        let mut c = boot(&dir);
        let key = stuck(&mut c, &dir, "a");
        let at = decided_at(&c, &key);
        let lines = Mutex::new(Vec::<String>::new());
        let log = |m: &str| lines.lock().unwrap().push(m.to_string());
        c.exec.shared.watch(&key, Watch::TreeStuck);
        // Saved for a restart, shown to nobody; a `cancel` is too late.
        assert!(!settle(&mut c, at, &log).unwrap());
        let failed = Some(Outcome::Failed { exit_code: 7 });
        assert_eq!(record(&c, "a").decided, failed);
        call(&mut c, "cancel", json!({"project": "p", "run_id": "a"}));
        assert_eq!(record(&c, "a").rec.cancel_requested_at, None);
        assert_eq!(
            *lines.lock().unwrap(),
            ["run p/a: the tree has not left its job"]
        );
        let wait = DRAIN_TREES_WAIT.as_millis() as u64;
        assert!(!settle(&mut c, at + wait - 1, &log).unwrap());
        assert_eq!(record(&c, "a").rec.state, RunState::Running);

        assert!(settle(&mut c, at + wait, &log).unwrap());
        let given_up = record(&c, "a").rec;
        assert_eq!(given_up.state, RunState::Finished);
        assert_eq!(given_up.outcome, failed);
        assert!(given_up.peak_memory_mib.is_some() && given_up.peak_processes.is_some());
        assert_eq!(c.store.count_runs(RunState::Running).unwrap(), 0);
        let told = lines.lock().unwrap().last().unwrap().clone();
        assert!(
            told.starts_with("run p/a: the tree is still in its job 60 s"),
            "{told}"
        );

        // The tree leaves in the end: the record stays as it was, nothing is left queued.
        end_tree(&mut c, &key);
        settle(&mut c, at + wait + 1, &log).unwrap();
        assert_eq!(record(&c, "a").rec, given_up);
        let st = c.exec.shared.pending();
        assert!(st.finished.is_empty() && st.decided.is_empty() && st.held.is_empty());
    }

    #[test]
    fn a_restart_keeps_a_decided_outcome() {
        let dir = dir("restart");
        let mut c = boot(&dir);
        let key = stuck(&mut c, &dir, "a");
        let at = decided_at(&c, &key);
        settle(&mut c, at, &|_| {}).unwrap();
        // The daemon goes with the tree still in its job: nothing after this is written.
        end_tree(&mut c, &key);
        drop(c);
        let before = now_ms();
        let c = boot(&dir);
        let rec = record(&c, "a").rec;
        assert_eq!(rec.state, RunState::Finished);
        assert_eq!(rec.outcome, Some(Outcome::Failed { exit_code: 7 }));
        assert!(rec.finished_at >= Some(rfc3339(before)), "{rec:?}");

        // A row written by an older daemon has no such field.
        let mut old = serde_json::to_value(record(&c, "a")).unwrap();
        old.as_object_mut().unwrap().remove("decided").unwrap();
        assert_eq!(serde_json::from_value::<RunRow>(old).unwrap().decided, None);
    }

    #[test]
    fn a_run_that_cannot_be_written_holds_up_no_other() {
        let dir = dir("broken");
        let mut c = boot(&dir);
        let bad = stuck(&mut c, &dir, "bad");
        let good = stuck(&mut c, &dir, "good");
        let db = rusqlite::Connection::open(dir.join("ghorc.db")).unwrap();
        db.execute_batch(
            "CREATE TRIGGER broken BEFORE INSERT ON runs WHEN NEW.run_id = 'bad' \
             BEGIN SELECT RAISE(ABORT, 'broken'); END",
        )
        .unwrap();
        let lines = Mutex::new(Vec::<String>::new());
        let log = |m: &str| lines.lock().unwrap().push(m.to_string());
        end_tree(&mut c, &bad);
        end_tree(&mut c, &good);
        for _ in 0..2 {
            settle(&mut c, now_ms(), &log).unwrap();
        }
        assert_eq!(record(&c, "good").rec.state, RunState::Finished);
        assert_eq!(record(&c, "bad").rec.state, RunState::Running);
        let told = lines.lock().unwrap().clone();
        let broken = |l: &&String| l.starts_with("run p/bad: not written");
        assert_eq!(told.iter().filter(broken).count(), 1, "{told:?}");

        // Once the database takes it again, so is the run.
        db.execute_batch("DROP TRIGGER broken").unwrap();
        settle(&mut c, now_ms(), &log).unwrap();
        assert_eq!(record(&c, "bad").rec.state, RunState::Finished);
    }
}
