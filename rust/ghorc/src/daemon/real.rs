//! The joint of the two seams: the core (`core::Executor`, a trait the core calls under its
//! lock) and the attempt executor (`exec::Executor`, which reports through `exec::Sink` from
//! its own threads, inside `launch` among them).
//!
//! The sink never touches the core: it only queues what it is told (`Shared`). The core takes
//! the queue back under its own lock (so a `launch` under it cannot deadlock with
//! `before_resume`, nor a `cancel` with `on_outcome`): the clock of the daemon applies it
//! (`settle`: the tree is gone, a silence flag changed). A run is written `finished` only
//! then, with its log figures and peaks; until then it is `running` and keeps its slot.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
#[cfg(debug_assertions)]
use std::time::Duration;
use std::time::{SystemTime, UNIX_EPOCH};

use super::check::{Reply, rfc3339};
use super::core::{Core, Executor, Launched, StartError};
use super::exec::{self, Key, Launch, Sink, Watch};
use super::logs::LogState;
use super::store::*;
use crate::proto::*;
use crate::run::{self, Snapshot, Started};

fn unix_ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

#[derive(Default)]
struct Pending {
    started: HashMap<Key, (Started, SystemTime)>,
    /// Attempts whose outcome is decided and not written yet.
    decided: HashSet<Key>,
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

    fn outcome(&self, key: &Key, _: &Outcome) -> std::result::Result<(), String> {
        // Written by `settle`, from the final snapshot, which carries it.
        self.pending().decided.insert(key.clone());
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
            daemon_env: std::env::vars().collect(),
        }
    }
}

impl Executor for RealExec {
    fn start(&mut self, row: &RunRow, _now_ms: u64) -> std::result::Result<Launched, StartError> {
        let rec = &row.rec;
        let key = Key {
            project: rec.project.clone(),
            run_id: rec.run_id.clone(),
        };
        // One key, one launch: a key held already answers with its first launch.
        if let Some(&launched) = self.shared.pending().held.get(&key) {
            return Ok(launched);
        }
        self.shared.phase("starting", None);
        let env = run::build_env(
            row.env.as_ref(),
            &rec.project,
            &rec.run_id,
            &self.daemon_env,
        );
        let launched = self.exec.launch(Launch {
            key: key.clone(),
            cmd: rec.cmd.clone(),
            cwd: PathBuf::from(&rec.cwd),
            stdin: row.stdin.as_ref().map(|s| PathBuf::from(&s.path)),
            env,
            limits: rec.limits.clone(),
            timeout_s: rec.timeout_s,
            silence_s: rec.silence_s,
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
        let key = Key {
            project: project.to_string(),
            run_id: run_id.to_string(),
        };
        // `Won` is a promise, not an outcome: the outcome arrives through the sink.
        let _ = self.exec.cancel(&key, None);
    }

    fn decided(&self, project: &str, run_id: &str) -> bool {
        let key = Key {
            project: project.to_string(),
            run_id: run_id.to_string(),
        };
        self.shared.pending().decided.contains(&key)
    }

    fn forget(&mut self, project: &str, run_id: &str) {
        let key = Key {
            project: project.to_string(),
            run_id: run_id.to_string(),
        };
        self.shared.pending().decided.remove(&key);
    }

    fn real_time(&self) -> bool {
        true
    }

    fn read_logs(&self, a: &LogsArgs, db: LogState) -> Option<Reply<LogsResult>> {
        let key = Key {
            project: a.project.clone(),
            run_id: a.run_id.clone(),
        };
        let state = self.exec.log_state(&key).unwrap_or(db);
        Some(self.exec.read_logs(a, state))
    }
}

/// What the clock applies after `exec.tick`: attempts whose tree is gone (the log figures,
/// peaks and outcome are written from the snapshot, the slot is free), and the flags of the
/// running ones. Returns whether anything ended. Lines for
/// the service log go to `log`.
pub fn settle<S: Store>(
    core: &mut Core<S, RealExec>,
    now: u64,
    log: &dyn Fn(&str),
) -> Result<bool> {
    let (ended, watches) = {
        let mut st = core.exec.shared.pending();
        (!st.finished.is_empty(), std::mem::take(&mut st.watches))
    };
    for (key, change) in watches {
        let at = now;
        let id = (key.project.clone(), key.run_id.clone());
        match &change {
            Watch::ProcessesHigh { processes } => drop(core.watch.high.insert(id, *processes)),
            Watch::ProcessesNormal => drop(core.watch.high.remove(&id)),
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
                Watch::ProcessesHigh { .. } | Watch::ProcessesNormal => return Ok(None),
            };
            s.emit(at, body)?;
            Ok(Some(()))
        })?;
    }
    // An entry leaves the queue once it is written: a failed write is tried again.
    loop {
        let next = core.exec.shared.pending().finished.first().cloned();
        let Some((key, snap)) = next else { break };
        let (project, run_id) = (&key.project, &key.run_id);
        // Before the outcome: no reader of the core sees `finished` without them.
        core.store.edit_run(project, run_id, |_, row| {
            row.rec.log = LogInfo {
                stdout_bytes: snap.stdout_bytes,
                stderr_bytes: snap.stderr_bytes,
                truncated: snap.truncated,
            };
            row.rec.peak_memory_mib = Some(snap.peak_memory_mib);
            row.rec.peak_processes = Some(snap.peak_processes);
            Ok(Some(()))
        })?;
        if let Some(outcome) = snap.outcome.clone() {
            core.finish(project, run_id, now, outcome)?;
        }
        let mut st = core.exec.shared.pending();
        st.finished.remove(0);
        st.held.remove(&key);
        drop(st);
        for (flag, what) in [
            (snap.reader_detached, "a log reader was let go"),
            (snap.log_failed, "output was lost (log write failed)"),
            (snap.tree_stuck, "the tree was slow to leave its job"),
        ] {
            if flag {
                log(&format!("run {project}/{run_id}: {what}"));
            }
        }
    }
    Ok(ended)
}
