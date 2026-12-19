//! The alarm command (plan 1.4): what is done about an alert that burns. It is an attempt outside
//! the queue: its own Job Object, no window, 90 s to live, the alert as JSON on its stdin. Unlike
//! an attempt it runs at normal priority with no CPU ceiling (`run::start_urgent`): it is small
//! and rare, it is how the owner hears of a stall, and a loaded machine is when it is needed.
//! The command is polled, never waited for, so the core is not locked
//! while it works. One command per alert at a time; while the alert burns the command is called
//! again every `repeat_ms` (0: once). `notified` in the alert record is the memory of it, so a
//! restart of the daemon neither raises the alert again nor calls the command at once. An alert
//! that goes and comes back (a heartbeat that is late every other time) has no `notified` again:
//! the moment of the last call of each `id` is kept here, and a new burn waits for `repeat_ms` too.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::check::rfc3339;
use super::core::{Core, Executor};
use super::core_watch::kind_name;
use super::store::*;
use crate::proto::{Alert, EffectiveLimits, Notified};
use crate::run::{self, EnvVars, Hooks, Run, Spec};

/// Time an alarm command has; then its tree is killed.
pub const COMMAND_S: u64 = 90;

struct Flight {
    run: Run,
    /// The alert on its stdin, and the two logs of the command.
    files: [PathBuf; 3],
}

pub struct Alarm {
    cmd: Vec<String>,
    dir: PathBuf,
    repeat_ms: u64,
    /// Time a command has (`COMMAND_S`; a test shortens it).
    pub timeout_s: u64,
    env: EnvVars,
    flights: HashMap<String, Flight>,
    /// The last call by alert id, while it is younger than `repeat_ms` (an alert raised again).
    called: HashMap<String, u64>,
    /// Messages of the leads launched so far: each has its own files.
    sent: u64,
}

/// Whether the command is to be called for `a` at `now`; `last` is the last call of its `id` that
/// this process made.
pub fn due(a: &Alert, now: u64, repeat_ms: u64, last: Option<u64>) -> bool {
    let after = |at: u64| now >= at.saturating_add(repeat_ms);
    match &a.notified {
        None => last.is_none_or(after),
        Some(n) => repeat_ms > 0 && parse_rfc3339(&n.last_at).is_none_or(after),
    }
}

fn stem(id: &str) -> String {
    let hash = (id.bytes()).fold(0xcbf2_9ce4_8422_2325u64, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3)
    });
    format!("{hash:016x}")
}

/// Writes `body` to `<dir>/<stem>.in` and starts `cmd` on it as an alarm command: logs in `.out`
/// and `.err`, no window, its own Job, normal priority, `timeout_s` to live (`COMMAND_S`; a test
/// shortens it).
/// The input is taken away again when the command does not start.
pub fn start_command(
    cmd: &[String],
    dir: &Path,
    stem: &str,
    body: &Value,
    env: &EnvVars,
    timeout_s: u64,
) -> std::result::Result<(Run, [PathBuf; 3]), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("alarm directory: {e}"))?;
    let files = ["in", "out", "err"].map(|e| dir.join(format!("{stem}.{e}")));
    std::fs::write(&files[0], body.to_string()).map_err(|e| format!("alarm input: {e}"))?;
    let spec = Spec {
        cmd: cmd.to_vec(),
        cwd: dir.to_path_buf(),
        stdin: Some(files[0].clone()),
        env: env.clone(),
        limits: EffectiveLimits {
            memory_mib: 256,
            // Not applied: `start_urgent` sets no ceiling.
            cpu_max_percent: 100,
            processes_warn: 16,
            processes_max: 32,
            log_max_bytes: 16 * 1024,
        },
        timeout_s,
        stdout_log: files[1].clone(),
        stderr_log: files[2].clone(),
    };
    match run::start_urgent(&spec, Hooks::default()) {
        Ok(run) => Ok((run, files)),
        Err(e) => {
            let _ = std::fs::remove_file(&files[0]);
            Err(e.message)
        }
    }
}

impl Alarm {
    /// `dir` holds the files of the commands in flight; `cmd` is the program and its arguments.
    pub fn new(cmd: Vec<String>, dir: PathBuf, repeat_ms: u64) -> Alarm {
        let daemon = crate::elev::trusted_env(&std::env::vars().collect::<Vec<_>>());
        Alarm {
            cmd,
            dir,
            repeat_ms,
            timeout_s: COMMAND_S,
            env: run::build_env(None, "ghorc", "alarm", &daemon),
            flights: HashMap::new(),
            called: HashMap::new(),
            sent: 0,
        }
    }

    pub fn in_flight(&self) -> usize {
        self.flights.len()
    }

    fn launch(&self, a: &Alert, count: u32) -> std::result::Result<Flight, String> {
        let body = json!({"kind": kind_name(a.kind), "project": a.project, "message": a.message,
                          "since": a.since, "count": count});
        let (run, files) = start_command(
            &self.cmd,
            &self.dir,
            &stem(&a.id),
            &body,
            &self.env,
            self.timeout_s,
        )?;
        Ok(Flight { run, files })
    }

    /// Without a command the message is in the log only, as it is when the command fails to
    /// start.
    fn tell(&mut self, body: &Value, log: &dyn Fn(&str)) {
        self.sent += 1;
        let id = format!("message-{}", self.sent);
        let (cmd, dir) = (&self.cmd, &self.dir);
        let started = if cmd.is_empty() {
            Err("no alarm command".to_string())
        } else {
            start_command(cmd, dir, &stem(&id), body, &self.env, self.timeout_s)
        };
        match started {
            Ok((run, files)) => {
                self.flights.insert(id, Flight { run, files });
            }
            Err(e) => log(&format!("{id} not sent: {e}: {body}")),
        }
    }

    /// Writes down how a finished command ended (`last_exit_code`; -1: killed, no code).
    fn reap<S: Store, E: Executor>(
        &mut self,
        core: &mut Core<S, E>,
        log: &dyn Fn(&str),
    ) -> Result<()> {
        let done: Vec<String> = (self.flights.iter())
            .filter(|(_, f)| f.run.snapshot().finished)
            .map(|(id, _)| id.clone())
            .collect();
        for id in done {
            let Some(f) = self.flights.remove(&id) else {
                continue;
            };
            let code = f.run.snapshot().exit_code.map_or(-1, i64::from);
            if code != 0 {
                let err = std::fs::read_to_string(&f.files[2]).unwrap_or_default();
                let line = err.lines().next().unwrap_or("").chars().take(200);
                log(&format!(
                    "alarm {id}: exit {code}: {}",
                    line.collect::<String>()
                ));
            }
            for file in &f.files {
                let _ = std::fs::remove_file(file);
            }
            if let Some(mut a) = core.store.alert(&id)? {
                if let Some(n) = a.notified.as_mut() {
                    n.last_exit_code = Some(code);
                }
                core.store.atomic(|s| s.put_alert(&a))?;
            }
        }
        Ok(())
    }

    /// Reaps the commands that ended, then calls the command for every alert that is due.
    pub fn step<S: Store, E: Executor>(
        &mut self,
        core: &mut Core<S, E>,
        now: u64,
        log: &dyn Fn(&str),
    ) -> Result<()> {
        self.reap(core, log)?;
        // The messages of the leads (`wake done`, the digest): once each, no repeat.
        for body in std::mem::take(&mut core.outbox) {
            self.tell(&body, log);
        }
        if self.cmd.is_empty() {
            return Ok(()); // no command: nothing is noted on the alert
        }
        self.called
            .retain(|_, at| now < at.saturating_add(self.repeat_ms));
        for mut a in core.store.alerts()? {
            let last = self.called.get(&a.id).copied();
            if self.flights.contains_key(&a.id) || !due(&a, now, self.repeat_ms, last) {
                continue;
            }
            self.called.insert(a.id.clone(), now);
            let count = a.notified.as_ref().map_or(0, |n| n.count) + 1;
            let started = self.launch(&a, count);
            if let Err(m) = &started {
                log(&format!("alarm {}: cannot start: {m}", a.id));
            }
            a.notified = Some(Notified {
                count,
                last_at: rfc3339(now),
                last_exit_code: started.is_err().then_some(-1),
            });
            core.store.atomic(|s| s.put_alert(&a))?;
            if let Ok(f) = started {
                self.flights.insert(a.id, f);
            }
        }
        Ok(())
    }
}
