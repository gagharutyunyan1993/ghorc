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
use super::holds::{OPEN_ALARM_MS, UNKNOWN};
use super::orders::{FAILING, fresh};
use super::report;
use super::store::*;
use crate::proto::*;

/// Heartbeat periods without a heartbeat that make an engine `missed`.
pub const MISSED_PERIODS: u64 = 3;
/// Pressure that holds this long rings. Over the 60 s between probes: one slow start is measured
/// again before the alarm.
pub const PRESSURE_ALARM_S: u64 = 62;
/// A wait this long without a break rings too, however quick the last starts are.
pub const RECOVER_ALARM_S: u64 = 300;
/// From this many known sessions on, a watch pass that would mark more than half of them does
/// nothing: it is the probe that is wrong then (protocol 4.12).
const FUSE_KNOWN: usize = 5;
/// The alarm of the fuse rings no more often than this.
const SUSPECT_EVERY_MS: u64 = 3_600_000;

/// A session that stands because of a usage limit: not silent and not lost. `limited`: the
/// limit of the subscription stands.
pub(super) fn waits_limit(row: &SessionRow, now: u64, limited: bool) -> bool {
    let ttl_ms = defaults::SESSION_TTL_S * 1000;
    let own = row.limit.as_ref().is_some_and(|l| {
        matches!(l.state, LimitState::Waiting | LimitState::Resuming)
            && now < l.until_ms.saturating_add(ttl_ms)
    });
    let SessionRow { info: i, .. } = row;
    own || limited && i.status == SessionStatus::Error && i.message.as_deref() == Some("rate_limit")
}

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
    /// The watch pass over the sessions (section 4.5): who is lost, who is forgotten, who stopped
    /// without a report. When that is most of them, nothing changes and `probe_suspect` rings
    /// (section 4.12), until `clear --probe` (`apply`).
    pub(super) fn observe(&mut self, now: u64, apply: bool) -> Result<()> {
        let sessions = self.store.sessions()?;
        let limited = self.subscription(now)?.is_some();
        let ladder_types = self.ladder_mode() == 2;
        let ttl_ms = defaults::SESSION_TTL_S * 1000;
        let keep_ms = ttl_ms + defaults::SESSION_LOST_KEEP_S * 1000;
        let (mut lost, mut gone, mut silent) = (Vec::new(), Vec::new(), Vec::new());
        let mut marked = 0;
        for row in sessions.iter().filter(|r| !waits_limit(r, now, limited)) {
            let quiet = now.saturating_sub(row.last_ms);
            if quiet > keep_ms {
                gone.push(row);
                // The removal of one that was marked already is no news.
                marked += usize::from(!row.lost);
                continue;
            }
            let goes = quiet > ttl_ms && !row.lost;
            if goes {
                lost.push(row);
            }
            let report = report::silent_report(row, &sessions, now, ladder_types);
            marked += usize::from(goes || report.is_some());
            silent.extend(report.map(|info| (row.info.session_id.clone(), info)));
        }
        let suspect = sessions.len() >= FUSE_KNOWN && marked * 2 > sessions.len();
        if suspect && !apply {
            let message = format!(
                "a watch pass would mark {marked} of {} sessions: nothing changed; check herdr, then `ghorc clear --probe`",
                sessions.len()
            );
            return self.edit_holds(|h| h.fuse.suspect = Some(message));
        }
        self.edit_holds(|h| h.fuse.suspect = None)?;
        if lost.is_empty() && gone.is_empty() && silent.is_empty() {
            return Ok(());
        }
        self.store.atomic(|s| {
            let status = SessionStatus::Lost;
            let lost_event = |row: &SessionRow| EventBody::SessionStatus {
                session_id: row.info.session_id.clone(),
                status,
                project: row.info.project.clone(),
            };
            for row in &lost {
                let mut row = (*row).clone();
                row.lost = true;
                s.put_session(&row)?;
                s.emit(now, lost_event(&row))?;
            }
            for row in &gone {
                if !row.lost {
                    s.emit(now, lost_event(row))?;
                }
                s.remove_session(&row.info.session_id)?;
            }
            for (id, info) in silent {
                // Read again: it may have just been marked lost.
                let Some(mut row) = s.session(&id)? else {
                    continue;
                };
                row.reported_ms = Some(now);
                // The lead has been told: the ladder does not tell it again.
                if let Some(l) = row.ladder.as_mut() {
                    l.escalated = true;
                }
                s.put_session(&row)?;
                report::add(s, now, info)?;
            }
            Ok(())
        })
    }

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
        let mut out = self.wanted_of_holds(now, burning)?;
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
                acked: None,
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
            // Only a ladder that typed a line rings.
            let spent = s.ladder.as_ref().filter(|l| l.exhausted && l.lines > 0);
            if let Some(l) = spent {
                let name = s.info.title.as_deref().unwrap_or(&s.info.session_id);
                out.push(Alert {
                    id: format!("{}:{}", kind_name(LadderExhausted), s.info.session_id),
                    kind: LadderExhausted,
                    since: rfc3339(l.last_ms.unwrap_or(now)),
                    project: s.info.project.clone(),
                    run_id: None,
                    message: format!("{name}: {} ladder lines and no report", l.step),
                    notified: None,
                    acked: None,
                });
            }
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
                acked: None,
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
                acked: None,
            });
        }
        for row in self.store.order_rows()? {
            if row.failures < FAILING {
                continue;
            }
            let (p, n) = (row.project.as_str(), row.name.as_str());
            let message = format!("order {n} of {p} failed {} times in a row", row.failures);
            let mut alert = want(OrderFailing, [Some(p), Some(n)], message, now);
            // The id names the order; `run_id` names its last run.
            alert.run_id = row.last_run.clone();
            out.push(alert);
        }
        for row in self.store.projects()? {
            if !row.changed && row.differs.is_empty() || !fresh(now, row.seen_ms) {
                continue;
            }
            let p = row.project.as_str();
            let message = match row.differs.is_empty() {
                true => format!(
                    "the orders of {p} or their folder changed: they wait for ghorc orders approve {p}"
                ),
                false => format!(
                    "{} of {p} differs from the approved list: ghorc orders approve {p}",
                    row.differs.join(", ")
                ),
            };
            out.push(want(OrdersChanged, [Some(p), None], message, now));
        }
        self.watch.seen = seen;
        out.extend(self.watch_wanted()?);
        Ok(out)
    }

    /// The alarms of what holds the service back (sections 4.12 and 4.13). Writes down what it
    /// has rung for, so that each rings once.
    fn wanted_of_holds(&mut self, now: u64, burning: &BTreeSet<String>) -> Result<Vec<Alert>> {
        use AlertKind::*;
        let holds = self.store.holds()?;
        let mut out = Vec::new();
        let mut want = |kind, name: Option<&str>, message: String, since: u64| {
            let mut id = kind_name(kind);
            if let Some(name) = name {
                id = format!("{id}:{name}");
            }
            out.push(Alert {
                id,
                kind,
                since: rfc3339(since),
                project: None,
                run_id: None,
                message,
                notified: None,
                acked: None,
            });
        };
        let guess = |l: &super::holds::SubLimit| l.source == ResetSource::Guess && now < l.until_ms;
        if let Some(l) = holds.limit.filter(guess) {
            let message = format!(
                "two runs with uses claude in a row ended within 10 s: they wait until {} (`ghorc clear --limit`)",
                rfc3339(l.until_ms)
            );
            want(SubscriptionLimitGuess, None, message, now);
        }
        let rings = burning.contains(&kind_name(ProbeSuspect))
            || now.saturating_sub(holds.fuse.alarmed_ms) >= SUSPECT_EVERY_MS;
        if let Some(message) = holds.fuse.suspect.clone().filter(|_| rings) {
            if !burning.contains(&kind_name(ProbeSuspect)) {
                self.edit_holds(|h| h.fuse.alarmed_ms = now)?;
            }
            want(ProbeSuspect, None, message, now);
        }
        let version = holds.herdr.version.as_deref().unwrap_or_default();
        let id = format!("{}:{version}", kind_name(HerdrUnverified));
        let burns = burning.contains(&id);
        if let Some(version) = self.unverified(&holds.herdr, burns) {
            if !burns {
                self.told_version(version)?;
            }
            let what = match version {
                UNKNOWN => "the version of herdr cannot be read".to_string(),
                _ => format!("herdr {version} is not verified"),
            };
            let message = format!(
                "{what}: no key is pressed (docs/v2/troubleshooting.md, then `ghorc config set herdr_verified`)"
            );
            want(HerdrUnverified, Some(version), message, now);
        }
        // A short break rings nothing; once it rings, it burns until the breaker closes.
        let rung = burning.contains(&kind_name(HerdrFailing));
        let long = |at: &u64| rung || now.saturating_sub(*at) >= OPEN_ALARM_MS;
        if let Some(since) = holds.herdr.since_ms.filter(long) {
            let message = "herdr does not answer: the service only probes it now and then";
            want(HerdrFailing, None, message.into(), since);
        }
        for (name, since) in &holds.storm.blocked {
            let message = format!(
                "a storm of starts of {name}: more are refused until `ghorc clear --storm {name}`"
            );
            want(SpawnStorm, Some(name), message, *since);
        }
        if let Some(e) = &holds.episode {
            let message = "a limit episode: one continue line and one expect in 30 min (`ghorc clear --limit`)";
            want(LimitEpisode, None, message.into(), e.since_ms);
        }
        // These two are about a project, whose lead is told (`notice`).
        let of_project = |kind, name: &str, project: Option<&str>, message, since| Alert {
            id: format!("{}:{name}", kind_name(kind)),
            kind,
            since: rfc3339(since),
            project: project.map(str::to_string),
            run_id: None,
            message,
            notified: None,
            acked: None,
        };
        for (name, q) in &holds.storm.quarantine {
            let until = match q.held {
                true => "the word".to_string(),
                false => rfc3339(q.until_ms),
            };
            let message = format!(
                "{name}: over 5 starts in an hour, refused until {until} (`ghorc clear --storm {name}`)"
            );
            let project = q.project.as_deref();
            let w = of_project(SessionQuarantined, name, project, message, q.since_ms);
            out.push(w);
        }
        for (project, since) in &holds.flow.paused {
            let message = format!(
                "the flow of {project} started more than 12 actions in 10 minutes: it is paused until `ghorc flow resume {project}`"
            );
            out.push(of_project(
                FlowStorm,
                project,
                Some(project),
                message,
                *since,
            ));
        }
        for (project, idle) in &holds.idle_starts {
            let Some(since) = idle.since_ms else {
                continue;
            };
            let message = format!("{} sessions started and took no work", idle.starts.len());
            let w = of_project(StartsIdle, project, Some(project), message, since);
            out.push(w);
        }
        Ok(out)
    }
}
