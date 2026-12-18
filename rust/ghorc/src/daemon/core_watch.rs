//! The watchers of the core (plan 1.4): which alerts must burn now, and the `alerts` table made
//! to say so. Every `tick` the conditions are read again, an alert that is not burning yet is
//! raised (`alert_raised`) and one whose condition is gone is cleared (`alert_cleared`).
//!
//! The condition is what the store and the heartbeats show, so a restart changes nothing: an
//! alert in the database stays while its condition holds, and a heartbeat counts from its saved
//! `last_heartbeat_at`. What must hold for a while (`queue_stuck`, `engine_idle`) is timed on the
//! clock of the core, from the first tick that saw it; an alert that burns already needs no wait.

use std::collections::{BTreeMap, BTreeSet};

use super::check::rfc3339;
use super::core::{CALM_MS, CALM_RUN, Core, Executor};
use super::store::*;
use crate::proto::*;

/// Heartbeat periods without a heartbeat that make an engine `missed`.
pub const MISSED_PERIODS: u64 = 3;
/// Pressure that holds this long rings. Over the 60 s between probes: one slow start is measured
/// again before the alarm.
pub const PRESSURE_ALARM_S: u64 = 62;
/// A wait this long without a break rings too, however quick the last starts are.
pub const RECOVER_ALARM_S: u64 = 300;

#[derive(Default)]
pub(super) struct WatchState {
    /// First tick that saw a timed condition, by alert id.
    seen: BTreeMap<String, u64>,
    /// First tick of the wait for the machine (`Load::pressure`) that has not ended.
    paused: Option<u64>,
    /// Runs at `processes_warn`, with the count the executor saw (`real::settle`).
    pub(super) high: BTreeMap<(String, String), u32>,
}

pub fn kind_name(kind: AlertKind) -> String {
    serde_json::to_value(kind)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

/// The queue is ready but nothing starts: a queued run in time that the scheduler found no
/// reason to hold, or that waits for memory while nothing of ours runs (so nothing will free it).
pub fn queue_ready(queued: &[QueuedRun], now: u64, busy: bool) -> bool {
    queued.iter().any(|r| ready(r, now, busy))
}

/// One run that `queue_ready` counts.
pub(super) fn ready(r: &QueuedRun, now: u64, busy: bool) -> bool {
    r.expire_at_ms.is_none_or(|at| now < at)
        && match r.wait_reason {
            None => true,
            Some(WaitReason::Memory) => !busy,
            Some(_) => false,
        }
}

/// The first tick that saw `id` (`now` if new). A condition that is gone is forgotten.
fn held(old: &BTreeMap<String, u64>, new: &mut BTreeMap<String, u64>, id: &str, now: u64) -> u64 {
    let since = old.get(id).copied().unwrap_or(now);
    new.insert(id.to_string(), since);
    since
}

impl<S: Store, E: Executor> Core<S, E> {
    /// A stall alarm burns, and the attempts: the inputs of `keep_awake`.
    pub fn awake_inputs(&self) -> Result<(u32, bool)> {
        let attempts = self.store.count_runs(RunState::Starting)?
            + self.store.count_runs(RunState::Running)?;
        let stall = (self.store.alerts()?.iter()).any(|a| {
            matches!(
                a.kind,
                AlertKind::QueueStuck | AlertKind::EngineHeartbeatMissed | AlertKind::EngineIdle
            )
        });
        Ok((attempts, stall))
    }

    /// Raises what burns and is not in the table, clears what is in the table and no longer burns.
    pub(super) fn watch_alerts(&mut self, now: u64) -> Result<()> {
        let have = self.store.alerts()?;
        let burning: BTreeSet<String> = have.iter().map(|a| a.id.clone()).collect();
        let wanted = self.wanted(now, &burning)?;
        let ids: BTreeSet<&str> = wanted.iter().map(|w| w.id.as_str()).collect();
        for a in &have {
            if !ids.contains(a.id.as_str()) {
                self.store.clear_alert(&a.id, now)?;
            }
        }
        for w in wanted.iter().filter(|w| !burning.contains(&w.id)) {
            self.store.raise_alert(w, now)?;
        }
        Ok(())
    }

    /// The alerts that must burn, not yet notified.
    fn wanted(&mut self, now: u64, burning: &BTreeSet<String>) -> Result<Vec<Alert>> {
        use AlertKind::*;
        let old = std::mem::take(&mut self.watch.seen);
        let mut seen = BTreeMap::new();
        let mut out = Vec::new();
        let want = |kind, key: [Option<&str>; 2], message: String, since| {
            let mut id = vec![kind_name(kind)];
            id.extend(key.into_iter().flatten().map(String::from));
            let [project, run_id] = key.map(|k| k.map(String::from));
            let (id, since) = (id.join(":"), rfc3339(since));
            Alert {
                id,
                kind,
                since,
                project,
                run_id,
                message,
                notified: None,
            }
        };
        // A condition that must hold for `after_s` first (it burns already: no wait).
        let mut timed = |w: Alert, after_s: u64| {
            let since = held(&old, &mut seen, &w.id, now);
            let ripe = burning.contains(&w.id) || now.saturating_sub(since) >= after_s * 1000;
            ripe.then(|| Alert {
                since: rfc3339(since),
                ..w
            })
        };
        let running = self.store.query_runs(&RunQuery {
            states: Some(&[RunState::Running]),
            ..RunQuery::ALL
        })?;
        let alive = |k: &(String, String)| {
            running
                .iter()
                .any(|r| (&r.rec.project, &r.rec.run_id) == (&k.0, &k.1))
        };
        self.watch.high.retain(|k, _| alive(k));
        for row in &running {
            let (p, r) = (row.rec.project.as_str(), row.rec.run_id.as_str());
            let key = [Some(p), Some(r)];
            if row.rec.silent {
                let at = (row.rec.silent_since.as_deref()).and_then(parse_rfc3339);
                let message = format!(
                    "run {p}/{r} has printed nothing for {} s",
                    row.rec.silence_s
                );
                out.push(want(RunSilent, key, message, at.unwrap_or(now)));
            }
            if let Some(n) = self.watch.high.get(&(p.to_string(), r.to_string())) {
                let message = format!("run {p}/{r} has {n} processes");
                out.push(want(RunProcessesHigh, key, message, now));
            }
        }
        for e in self.store.engines()?.into_iter().filter(|e| !e.stopping) {
            let (p, key) = (e.project.as_str(), [Some(e.project.as_str()), None]);
            let period_ms = e.interval_s.saturating_mul(1000);
            let missed_at = e
                .last_ms
                .saturating_add(period_ms.saturating_mul(MISSED_PERIODS));
            if now > missed_at {
                let message = format!(
                    "no heartbeat of {p} for {MISSED_PERIODS} periods of {} s",
                    e.interval_s
                );
                out.push(want(EngineHeartbeatMissed, key, message, missed_at));
                continue;
            }
            let mine = [RunState::Queued, RunState::Starting, RunState::Running];
            let q = RunQuery {
                project: Some(p),
                states: Some(&mine),
                limit: 1,
                ..RunQuery::ALL
            };
            if !self.draining
                && e.ready > 0
                && e.running == 0
                && self.store.query_runs(&q)?.is_empty()
            {
                let message = format!("{p} reports {} ready and nothing runs", e.ready);
                let w = want(EngineIdle, key, message, now);
                out.extend(timed(w, self.opts.idle_after_s));
            }
        }
        // A machine that is slow now rings soon; the wait after a slow start only if it lasts.
        let slow = |l: &Load| {
            let over = self.crowded.get() || self.busy.get() || self.swollen.get();
            over || l.spawn_ms >= Some(l.max_spawn_ms)
        };
        let load = self.load().filter(|l| l.pressure);
        self.watch.paused = load.and(self.watch.paused.or(Some(now)));
        let since = self.watch.paused.unwrap_or(now);
        let long = now.saturating_sub(since) >= RECOVER_ALARM_S * 1000;
        if let Some(l) = load.filter(|l| long || slow(l)) {
            let min = now.saturating_sub(since) / 60_000;
            let spawn = l.spawn_ms.map_or("?".to_string(), |ms| ms.to_string());
            let cpu = l.cpu_percent.map_or("?".to_string(), |p| p.to_string());
            let message = format!(
                "new attempts have waited {min} min: CPU {cpu}% (max {}), kernel pools {} MiB (max {}), {} processes (max {}), a process start takes {spawn} ms (max {}; after a slow one, {CALM_RUN} in a row under {CALM_MS} ms)",
                l.max_cpu_percent,
                l.pool_mib,
                l.max_pool_mib,
                l.processes,
                l.max_processes,
                l.max_spawn_ms
            );
            let w = want(MachinePressure, [None, None], message, since);
            out.extend(timed(w.clone(), PRESSURE_ALARM_S).or(long.then_some(w)));
        }
        if !self.draining {
            let busy = self.store.count_runs(RunState::Starting)? + running.len() as u32 > 0;
            if queue_ready(&self.store.queued_runs()?, now, busy) {
                let message = "queued work is ready and nothing starts".into();
                let w = want(QueueStuck, [None, None], message, now);
                out.extend(timed(w, self.opts.stuck_after_s));
            }
        }
        for s in self.store.sessions()? {
            let Some((hit_ms, message)) =
                (s.limit.as_ref()).and_then(|l| Some((l.hit_ms, l.alarm()?)))
            else {
                continue;
            };
            out.push(Alert {
                id: format!("{}:{}", kind_name(SessionLimited), s.info.session_id),
                kind: SessionLimited,
                since: rfc3339(hit_ms),
                project: s.info.project,
                run_id: None,
                message,
                notified: None,
            });
        }
        for (pane, message, since) in self.dialog_alarms(now) {
            out.push(Alert {
                id: format!("{}:{pane}", kind_name(SessionDialog)),
                kind: SessionDialog,
                since: rfc3339(since),
                project: None,
                run_id: None,
                message,
                notified: None,
            });
        }
        self.watch.seen = seen;
        Ok(out)
    }
}
