//! The alarm command (plan 1.4): what is done about an alert that burns. It is an attempt outside
//! the queue: its own Job Object, no window, 90 s to live, the alert as JSON on its stdin. Unlike
//! an attempt it runs at normal priority with no CPU ceiling (`run::start_urgent`): it is small
//! and rare, it is how the owner hears of a stall, and a loaded machine is when it is needed.
//! The command is polled, never waited for, so the core is not locked
//! while it works. One command per alert at a time; while the alert burns the command is called
//! again every `repeat_ms` (0: once). `notified` in the alert record is the memory of it, so a
//! restart of the daemon neither raises the alert again nor calls the command at once. An alert
//! that goes and comes back (a heartbeat that is late every other time) has no `notified` again:
//! the moment of the last call of each `id` is kept here, and a new burn waits for `repeat_ms` too
//! (not one of the watch: it has thresholds of its own, and a lead that dies again is told at once).
//! An alert of the watch is told every `repeat_s` of its `watch` instead, and none is told again
//! once somebody has acked it (protocol 4.18). A command that fails is an alarm of its own
//! (`alarm_undelivered`). While an alert waits for an ack, `notify telegram --poll` runs the same
//! way and brings what the owner answered: the service itself has no network code.
//! The owner gates (protocol 4.19) go the same way: one message per ask, and while an ask is open
//! the poll runs every 15 s.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::check::rfc3339;
use super::core::{Core, Executor};
use super::core_watch::kind_name;
use super::gates::{GateAnswer, GateRow};
use super::store::*;
use super::watch::{EVERY_MS, PolledAck, waits_for_ack};
use crate::proto::{Alert, EffectiveLimits, Notified};
use crate::run::{self, EnvVars, Hooks, Run, Spec};

/// Time an alarm command has; then its tree is killed.
pub const COMMAND_S: u64 = 90;
/// The flight of the poll of Telegram: no alert has this id.
const POLL: &str = "poll";
/// The flight of the message of the ask `<id>` is `gate:<id>`: no alert has such an id.
const GATE: &str = "gate:";
/// The time between two polls while an ask of a gate is open.
pub const GATE_POLL_MS: u64 = 15_000;
/// The longest repeat of any alert: a call is remembered at least this long.
const CALLED_MS: u64 = 24 * 3600 * 1000;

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
    /// `notify telegram --poll`; `None`: the alarm command is another one, nothing is asked.
    poll: Option<(Vec<String>, Option<PathBuf>)>,
    /// When the last poll was started.
    polled_ms: u64,
}

/// What the poll prints: the next update to ask for and the `ack`s it found.
#[derive(serde::Deserialize, serde::Serialize)]
pub struct Polled {
    pub offset: u64,
    pub acks: Vec<PolledAck>,
    /// Answers to the asks of the owner gates.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub answers: Vec<GateAnswer>,
    /// Answers over the most of one poll: the offset has passed them.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub dropped: u32,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// Whether `cmd` is `ghorc notify telegram`, whose exit codes and token are known.
fn is_telegram(cmd: &[String]) -> bool {
    matches!(cmd, [_, a, b, ..] if a == "notify" && b == "telegram")
}

/// Where the token and the chat id are when `cmd` is `notify telegram`: as the command reads
/// them (`--home`), else in `state`, the state directory. `None`: another command.
pub(super) fn telegram_home(cmd: &[String], state: &Path) -> Option<PathBuf> {
    let named = (cmd.windows(2))
        .find(|w| w[0] == "--home")
        .map(|w| PathBuf::from(&w[1]));
    is_telegram(cmd).then(|| named.unwrap_or_else(|| state.to_path_buf()))
}

/// Whether the command is to be called for `a` at `now`; `last` is the last call of its `id` that
/// this process made, which does not hold back a new burn of the watch.
pub fn due(a: &Alert, now: u64, repeat_ms: u64, last: Option<u64>) -> bool {
    let after = |at: u64| now >= at.saturating_add(repeat_ms);
    match &a.notified {
        None => waits_for_ack(a.kind) || last.is_none_or(after),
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
            poll: None,
            polled_ms: 0,
        }
    }

    /// Asks Telegram for the owner's `ack` with `notify telegram --poll`, when the alarm command
    /// is that one.
    pub fn with_poll(mut self) -> Alarm {
        // The state directory is beside the directory of the alarm files.
        let state = self.dir.parent().unwrap_or(&self.dir);
        if let Some(home) = telegram_home(&self.cmd, state) {
            let mut poll = self.cmd.clone();
            poll.push("--poll".into());
            self.poll = Some((poll, Some(home)));
        }
        self
    }

    pub fn in_flight(&self) -> usize {
        self.flights.len()
    }

    fn launch(&self, a: &Alert, count: u32) -> std::result::Result<Flight, String> {
        let mut body = json!({"kind": kind_name(a.kind), "project": a.project,
                              "message": a.message, "since": a.since, "count": count});
        // The id the owner answers with: `ack <id>`.
        if waits_for_ack(a.kind) {
            body["id"] = a.id.clone().into();
        }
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
        now: u64,
        log: &dyn Fn(&str),
    ) -> Result<()> {
        let mut done: Vec<String> = (self.flights.iter())
            .filter(|(_, f)| f.run.snapshot().finished)
            .map(|(id, _)| id.clone())
            .collect();
        // The poll last: an `ack` it brings may answer a call that ended just now.
        done.sort_by_key(|id| id == POLL);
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
            let said = (id == POLL && code == 0)
                .then(|| std::fs::read_to_string(&f.files[1]).ok())
                .flatten();
            for file in &f.files {
                let _ = std::fs::remove_file(file);
            }
            if id == POLL {
                match said.map(|t| serde_json::from_str::<Polled>(t.trim())) {
                    Some(Ok(p)) => {
                        core.polled(now, p.offset, &p.acks)?;
                        // `polled_ms` is still the start of this very poll: one at a time.
                        core.gate_answers(now, self.polled_ms, &p.answers, p.dropped)?;
                    }
                    Some(Err(e)) => log(&format!("alarm poll: not an answer: {e}")),
                    None => {}
                }
                continue;
            }
            core.delivery(now, code, is_telegram(&self.cmd))?;
            if let Some(ask) = id.strip_prefix(GATE) {
                if code != 0 {
                    core.gate_unsent(ask, now)?;
                }
                continue;
            }
            if let Some(mut a) = core.store.alert(&id)? {
                if let Some(n) = a.notified.as_mut() {
                    n.last_exit_code = Some(code);
                }
                core.store.atomic(|s| s.put_alert(&a))?;
                let at = (a.notified.as_ref()).and_then(|n| parse_rfc3339(&n.last_at));
                if let Some(at) = at.filter(|_| code == 0 && waits_for_ack(a.kind)) {
                    core.told(&id, at)?;
                }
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
        self.reap(core, now, log)?;
        // The messages of the leads (`wake done`, the digest): once each, no repeat.
        for body in std::mem::take(&mut core.outbox) {
            self.tell(&body, log);
        }
        if self.cmd.is_empty() {
            return Ok(()); // no command: nothing is noted on the alert
        }
        let keep = self.repeat_ms.max(CALLED_MS);
        self.called.retain(|_, at| now < at.saturating_add(keep));
        for mut a in core.store.alerts()? {
            let last = self.called.get(&a.id).copied();
            let repeat = core.repeat_of(&a, self.repeat_ms)?;
            if self.flights.contains_key(&a.id) || a.acked.is_some() || !due(&a, now, repeat, last)
            {
                continue;
            }
            self.called.insert(a.id.clone(), now);
            let count = a.notified.as_ref().map_or(0, |n| n.count) + 1;
            let started = self.launch(&a, count);
            if let Err(m) = &started {
                log(&format!("alarm {}: cannot start: {m}", a.id));
                core.delivery(now, -1, is_telegram(&self.cmd))?;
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
        self.send_gates(core, now, log)?;
        self.ask(core, now, log)
    }

    /// Starts the message of every open ask that has none yet: the alarm command with the ask
    /// on its stdin. Another command than `notify telegram` gets none (`gate_ask` refuses then).
    fn send_gates<S: Store, E: Executor>(
        &mut self,
        core: &mut Core<S, E>,
        now: u64,
        log: &dyn Fn(&str),
    ) -> Result<()> {
        if self.poll.is_none() {
            return Ok(());
        }
        for row in core.gates_unsent()? {
            let GateRow {
                id,
                project,
                gate,
                subject,
                reason,
                ..
            } = row;
            let body = json!({"kind": "gate", "id": id, "project": project, "gate": gate,
                              "subject": subject, "reason": reason});
            let flight = format!("{GATE}{id}");
            core.gate_sent(&id, now)?;
            match start_command(
                &self.cmd,
                &self.dir,
                &stem(&flight),
                &body,
                &self.env,
                self.timeout_s,
            ) {
                Ok((run, files)) => {
                    self.flights.insert(flight, Flight { run, files });
                }
                Err(e) => {
                    log(&format!("gate ask {id}: cannot start: {e}"));
                    core.delivery(now, -1, true)?;
                    core.gate_unsent(&id, now)?;
                }
            }
        }
        Ok(())
    }

    /// Starts the poll while there is a token and somebody waits for the owner: every 15 s while
    /// an ask of a gate is open, else once a minute while an alert waits for an ack.
    fn ask<S: Store, E: Executor>(
        &mut self,
        core: &mut Core<S, E>,
        now: u64,
        log: &dyn Fn(&str),
    ) -> Result<()> {
        let Some((poll, home)) = &self.poll else {
            return Ok(());
        };
        let gates = core.awaits_answer()?;
        let every = if gates { GATE_POLL_MS } else { EVERY_MS };
        let early = self.polled_ms <= now && now < self.polled_ms.saturating_add(every);
        if early || self.flights.contains_key(POLL) || !(gates || core.awaits_ack()?) {
            return Ok(());
        }
        let token = home.as_ref().map(|h| h.join("telegram-token.txt"));
        if !token.is_some_and(|t| t.metadata().is_ok_and(|m| m.is_file() && m.len() > 0)) {
            return Ok(());
        }
        self.polled_ms = now;
        let mut cmd = poll.clone();
        cmd.extend(["--offset".into(), core.poll_offset()?.to_string()]);
        let body = json!({});
        match start_command(
            &cmd,
            &self.dir,
            &stem(POLL),
            &body,
            &self.env,
            self.timeout_s,
        ) {
            Ok((run, files)) => {
                self.flights.insert(POLL.into(), Flight { run, files });
            }
            Err(e) => log(&format!("alarm poll: cannot start: {e}")),
        }
        Ok(())
    }
}
