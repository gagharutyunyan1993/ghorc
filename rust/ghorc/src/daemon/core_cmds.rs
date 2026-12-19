//! The commands of the core: `submit`, `list`, `cancel`, `logs`, `events`, `heartbeat`,
//! `session`, `hold` and `status`, over the `Store`. The order of the checks of `submit` is
//! section 5.3 of the protocol.

use std::path::Path;

use serde_json::{Value, json};

use super::check::*;
use super::core::{Core, Executor, limit_range};
use super::core_sched::aged;
use super::core_watch::MISSED_PERIODS;
use super::ladder;
use super::limit::LimitRow;
use super::logs::LogState;
use super::nudge;
use super::starts;
use super::store::*;
use crate::proto::*;

const TRUST_ROOTS_MAX: usize = 32;
const TRUST_ROOT_BYTES: usize = 1024;

impl<S: Store, E: Executor> Core<S, E> {
    /// A key that is taken answers as before, whatever the settings are now (a lowered
    /// ceiling, `drain`): closed or pruned is `conflict`, another request is `conflict`, the
    /// same request is the stored record with `created: false`.
    fn answer_taken(
        &self,
        project: &str,
        run_id: &str,
        fingerprint: &str,
        key: &KeyRow,
    ) -> Reply<Value> {
        let flag = match key.state() {
            KeyState::Closed => Some(("closed", "was closed by cancel before it arrived")),
            KeyState::Pruned => Some(("pruned", "is kept as a key only, its record was removed")),
            KeyState::Run => None,
        };
        if let Some((name, what)) = flag {
            let e = ErrorBody::new(
                ErrorCode::Conflict,
                format!("{project}/{run_id} {what}; use a new run_id"),
            );
            return Err(e.with_details(json!({ "project": project, "run_id": run_id, name: true })));
        }
        let stored = self.find(project, run_id)?.rec;
        if stored.fingerprint != fingerprint {
            return Err(ErrorBody::new(
                ErrorCode::Conflict,
                format!("{project}/{run_id} exists with a different request; use a new run_id"),
            )
            .with_details(json!({
                "project": stored.project,
                "run_id": stored.run_id,
                "fingerprint": stored.fingerprint,
            })));
        }
        to_value(&SubmitResult {
            created: false,
            run: stored,
        })
    }

    /// Order (section 5.3): the key first, then the checks of the request and of the daemon
    /// settings, then `drain`, then the new record.
    pub(super) fn submit(&mut self, now: u64, req: RunRequest, raw: &Value) -> Reply<Value> {
        self.submit_pinned(now, req, raw, None)
    }

    /// `submit` of a listed command: `pin` is kept with the run and checked where its process
    /// is created, however long it waits in the queue.
    pub(super) fn submit_pinned(
        &mut self,
        now: u64,
        req: RunRequest,
        raw: &Value,
        pin: Option<String>,
    ) -> Reply<Value> {
        self.submit_marked(now, req, raw, pin, None)
    }

    /// `submit_pinned` of a command of a flow: `result_file` is given to its process as
    /// `GHORC_RESULT` (protocol 4.16).
    pub(super) fn submit_marked(
        &mut self,
        now: u64,
        req: RunRequest,
        raw: &Value,
        pin: Option<String>,
        result_file: Option<String>,
    ) -> Reply<Value> {
        let fingerprint = fingerprint(raw);
        if let Some(key) = self.store.key(&req.project, &req.run_id)? {
            return self.answer_taken(&req.project, &req.run_id, &fingerprint, &key);
        }
        if req.project.is_empty() {
            return Err(invalid("project is empty", "project"));
        }
        if req.run_id.is_empty() {
            return Err(invalid("run_id is empty", "run_id"));
        }
        if req.cmd.is_empty() || req.cmd[0].is_empty() {
            return Err(invalid("cmd is empty", "cmd"));
        }
        if !std::path::Path::new(&req.cwd).is_absolute() {
            return Err(invalid("cwd must be an absolute path", "cwd"));
        }
        if req.start_within_s == Some(0) {
            return Err(invalid(
                "start_within_s must be at least 1",
                "start_within_s",
            ));
        }
        if req.uses.iter().any(|u| u != USES_CLAUDE) || req.uses.len() > 1 {
            let why = format!("uses may only be [\"{USES_CLAUDE}\"]");
            return Err(invalid(why, "uses"));
        }
        check_time_caps(&req, self.opts.time_cap_s)?;
        check_sizes(&req)?;
        check_env(req.env.as_ref())?;
        let ceiling = self.opts.memory_ceiling_mib;
        if let Some(mib) = req.limits.as_ref().and_then(|l| l.memory_mib)
            && mib > ceiling
        {
            return Err(invalid(
                format!("limits.memory_mib {mib} is above the machine ceiling {ceiling}"),
                "limits.memory_mib",
            ));
        }
        if self.draining {
            return Err(self.draining_error()?);
        }
        let (project, run_id) = (req.project.clone(), req.run_id.clone());
        let rec = RunRecord {
            project: req.project,
            run_id: req.run_id,
            task: req.task,
            cmd: req.cmd,
            cwd: req.cwd,
            slot: req.slot.unwrap_or_default(),
            // Clamped, not refused: an old client keeps working, and no value outranks K0.
            priority: (req.priority.unwrap_or(priority::K3)).clamp(priority::K4, priority::K0),
            limits: req.limits.unwrap_or_default().effective(),
            timeout_s: req.timeout_s,
            start_within_s: req.start_within_s,
            silence_s: req.silence_s.unwrap_or(defaults::SILENCE_S),
            uses: req.uses,
            fingerprint: fingerprint.clone(),
            state: RunState::Queued,
            wait_reason: None,
            silent: false,
            silent_since: None,
            outcome: None,
            submitted_at: rfc3339(now),
            started_at: None,
            deadline_at: None,
            finished_at: None,
            cancel_requested_at: None,
            pid: None,
            peak_memory_mib: None,
            peak_processes: None,
            memory_mib: None,
            processes: None,
            cpu_percent: None,
            log: LogInfo {
                stdout_bytes: 0,
                stderr_bytes: 0,
                truncated: false,
            },
        };
        let (env, stdin) = (req.env, req.stdin);
        let report = req.report == Some(true);
        let done = self.store.atomic(|s| {
            let done = s.submit_run(rec, env, stdin)?;
            let marked = pin.is_some() || report || result_file.is_some();
            if matches!(done, Submit::Created) && marked {
                s.set_marks(&project, &run_id, pin, report, result_file)?;
            }
            Ok(done)
        })?;
        match done {
            Submit::Exists(key) => {
                return self.answer_taken(&project, &run_id, &fingerprint, &key);
            }
            Submit::Created => {}
        }
        self.tick(now)?;
        let run = self.find(&project, &run_id)?.rec;
        to_value(&SubmitResult { created: true, run })
    }

    pub(super) fn list(&self, a: ListArgs) -> Reply<Value> {
        // Above the maximum is clamped, not refused (section 4.1).
        let limit = a
            .limit
            .unwrap_or(defaults::LIST_LIMIT)
            .min(defaults::LIST_LIMIT_MAX) as usize;
        let q = RunQuery {
            project: a.project.as_deref(),
            states: a.states.as_deref(),
            newest_first: true,
            limit: limit.saturating_add(1),
        };
        let mut runs: Vec<RunRecord> = (self.store.query_runs(&q)?.into_iter())
            .map(|r| r.rec)
            .collect();
        let mut truncated = runs.len() > limit;
        runs.truncate(limit);
        let fit = fitting(&runs);
        if fit < runs.len() {
            runs.truncate(fit);
            truncated = true;
        }
        to_value(&ListResult {
            runs,
            as_of_seq: self.store.latest_seq()?,
            truncated,
            epoch: self.store.epoch().to_string(),
            load: self.load().filter(|l| l.pressure),
        })
    }

    pub(super) fn cancel(&mut self, now: u64, a: CancelArgs) -> Reply<Value> {
        check_key(&a.project, &a.run_id)?;
        if a.reason
            .as_ref()
            .is_some_and(|r| r.chars().count() > defaults::CANCEL_REASON_MAX_CHARS)
        {
            return Err(invalid("reason is over 200 characters", "reason"));
        }
        let row = match self.find(&a.project, &a.run_id) {
            Ok(row) => row,
            Err(e) => {
                // The key is closed: a submit that arrives later gets `conflict` (section 10).
                self.store.close_key(&a.project, &a.run_id, now)?;
                return Err(e);
            }
        };
        match row.rec.state {
            RunState::Queued => {
                let outcome = Outcome::Cancelled { reason: a.reason };
                self.store.finish_run(&a.project, &a.run_id, now, outcome)?;
                self.schedule(now)?;
            }
            RunState::Starting | RunState::Running if !self.exec.decided(&a.project, &a.run_id) => {
                // The request is written first, so it wins the race against any outcome.
                if self
                    .store
                    .request_cancel(&a.project, &a.run_id, now, a.reason)?
                {
                    self.exec.cancel(&a.project, &a.run_id, now);
                }
                self.tick(now)?;
            }
            // Finished, or decided already: nothing changes.
            _ => {}
        }
        let run = self.find(&a.project, &a.run_id)?.rec;
        to_value(&RunResult { run })
    }

    pub(super) fn logs(&self, a: LogsArgs) -> Reply<Value> {
        if a.offset.is_some() && a.tail_bytes.is_some() {
            return Err(invalid(
                "offset and tail_bytes exclude each other",
                "tail_bytes",
            ));
        }
        check_key(&a.project, &a.run_id)?;
        let row = self.find(&a.project, &a.run_id)?;
        let db = LogState {
            finished: row.rec.state == RunState::Finished,
            truncated: row.rec.log.truncated,
        };
        if let Some(read) = self.exec.read_logs(&a, db) {
            return to_value(&read?);
        }
        let stream = a.stream.unwrap_or_default();
        let name = match stream {
            LogStream::Stdout => "stdout",
            LogStream::Stderr => "stderr",
        };
        // An executor without logs (the stand-in): a log is empty.
        to_value(&LogsResult {
            stream,
            path: format!("mock://{}/{}/{name}.log", a.project, a.run_id),
            offset: 0,
            next_offset: 0,
            size: 0,
            data: String::new(),
            truncated: false,
            complete: row.rec.state == RunState::Finished,
        })
    }

    pub(super) fn events(&self, a: EventsArgs) -> Reply<Value> {
        let (oldest, latest) = (self.store.oldest_seq()?, self.store.latest_seq()?);
        let epoch = self.store.epoch();
        // `after: 0` reads from the oldest stored event and never expires (section 6); any
        // other cursor must lie inside the window of this epoch.
        let other_epoch = a.epoch.as_ref().is_some_and(|e| e != epoch);
        if other_epoch || (a.after != 0 && (a.after.saturating_add(1) < oldest || a.after > latest))
        {
            return Err(ErrorBody::new(
                ErrorCode::CursorExpired,
                format!(
                    "events after {} are no longer stored; rebuild with list, then read events from as_of_seq",
                    a.after
                ),
            )
            .with_details(json!({ "oldest_seq": oldest, "latest_seq": latest, "epoch": epoch })));
        }
        let limit = a
            .limit
            .unwrap_or(defaults::EVENTS_LIMIT)
            .min(defaults::EVENTS_LIMIT_MAX) as usize;
        let mut events = self.store.events_after(a.after, limit)?;
        events.truncate(fitting(&events));
        to_value(&EventsResult {
            events,
            oldest_seq: oldest,
            latest_seq: latest,
            epoch: epoch.to_string(),
        })
    }

    pub(super) fn heartbeat(&mut self, now: u64, a: HeartbeatArgs) -> Reply<Value> {
        check_bytes("project", &a.project, defaults::PROJECT_MAX_BYTES)?;
        if let Some(engine) = &a.engine {
            check_bytes("engine", engine, defaults::ENGINE_MAX_BYTES)?;
        }
        check_interval(a.interval_s)?;
        if self.store.engine(&a.project)?.is_none()
            && self.store.engines()?.len() >= defaults::ENGINES_MAX
        {
            return Err(invalid(
                format!(
                    "project: {} heartbeat records are kept already",
                    defaults::ENGINES_MAX
                ),
                "project",
            ));
        }
        let row = EngineRow {
            project: a.project,
            engine: a.engine,
            interval_s: a.interval_s,
            last_ms: now,
            ready: a.ready,
            running: a.running,
            stopping: a.state == Some(EngineReport::Stopping),
        };
        self.store.atomic(|s| s.put_engine(&row))?;
        self.seen_project(now, &row.project)?;
        to_value(&HeartbeatResult {
            received_at: rfc3339(now),
        })
    }

    pub(super) fn session(&mut self, now: u64, mut a: SessionArgs) -> Reply<Value> {
        if a.status == SessionStatus::Lost {
            return Err(invalid("status lost is set by the daemon", "status"));
        }
        check_session(&a)?;
        self.note_claude(now, &a);
        let known = self.store.session(&a.session_id)?;
        let stop_failed = a.hook_event.as_deref() == Some("StopFailure");
        // `idle_prompt` after a failed turn is not the end of a turn: the error stays.
        if let Some(k) = &known
            && k.info.status == SessionStatus::Error
            && a.status == SessionStatus::Idle
            && a.hook_event.as_deref() == Some("Notification")
        {
            a.status = SessionStatus::Error;
            a.hook_event = k.info.hook_event.clone();
            a.message = k.info.message.clone();
        }
        let nudges = nudge::count_after(&a, known.as_ref(), now);
        let changed = (known.as_ref()).is_none_or(|s| s.lost || s.info.status != a.status);
        let prompt_ms = if a.hook_event.as_deref() == Some("UserPromptSubmit") {
            Some(now)
        } else {
            known.as_ref().and_then(|k| k.prompt_ms)
        };
        // `hook_event` is overwritten by the idle notification that follows: the moment is kept.
        let stopped_ms = match a.status {
            _ if a.hook_event.as_deref() == Some("Stop") => Some(now),
            SessionStatus::Idle => known.as_ref().and_then(|k| k.stopped_ms),
            _ => None,
        };
        let reported_ms = known.as_ref().and_then(|k| k.reported_ms);
        let done_ms = known.as_ref().and_then(|k| k.done_ms);
        // The wait for a limit lasts while the session stands stopped by it; another failed turn
        // after the line was typed is a new limit.
        let limited =
            a.status == SessionStatus::Error && a.message.as_deref() == Some("rate_limit");
        let limit = (known.as_ref().and_then(|k| k.limit.clone()))
            .filter(|l| limited && (!stop_failed || l.state == LimitState::Waiting));
        // A turn that ended well: the session works again.
        let limit_runs = if a.hook_event.as_deref() == Some("Stop") {
            0
        } else {
            known.as_ref().map_or(0, |k| k.limit_runs)
        };
        if let Some(pane) = a.pane.as_deref()
            && a.status != SessionStatus::Ended
        {
            self.expect_reported(pane, &a.session_id);
        }
        let project =
            (a.project.clone()).or_else(|| known.as_ref().and_then(|k| k.info.project.clone()));
        let new_worker = (known.is_none() && a.status != SessionStatus::Ended)
            .then(|| starts::watched(&a))
            .flatten();
        let idle_since_ms = match &known {
            Some(k) => k.idle_since_ms,
            None => new_worker
                .filter(|_| a.status == SessionStatus::Started)
                .map(|_| now),
        };
        let ended_well = a.hook_event.as_deref() == Some("Stop");
        let turn = ladder::Turn {
            prompt_ms,
            ended: ended_well || stop_failed,
            on: self.opts.ladder > 0,
        };
        let ladder = ladder::after_session(&a, known.as_ref(), turn, now);
        let was = known.as_ref().and_then(|k| k.ladder.as_ref());
        let reset = ladder::reset_of(was, ladder.as_ref());
        self.edit_holds(|h| {
            if let Some(project) = new_worker
                && let Some(title) = &a.title
            {
                let pane = a.pane.as_deref().or(a.terminal.as_deref());
                (h.storm).session_start(title, pane, &a.session_id, now, Some(project));
            }
            if stop_failed && limited {
                h.refusal(&a.session_id, now);
            } else if ended_well {
                h.turn_ended(&a.session_id, now);
            }
        })?;
        if let Some(name) = &a.project {
            self.note_project(now, name, &a.cwd)?;
        }
        self.store.atomic(|s| {
            if a.status == SessionStatus::Ended {
                s.remove_session(&a.session_id)?;
            } else {
                let updated_at = match &known {
                    Some(k) if !changed => k.info.updated_at.clone(),
                    _ => rfc3339(now),
                };
                s.put_session(&SessionRow {
                    info: SessionInfo {
                        session_id: a.session_id.clone(),
                        cwd: a.cwd.clone(),
                        project: a.project.clone(),
                        title: a
                            .title
                            .clone()
                            .or_else(|| known.as_ref()?.info.title.clone()),
                        // Not inherited: a session resumed elsewhere has left its pane.
                        pane: a.pane.clone().filter(|p| !p.is_empty()),
                        status: a.status,
                        hook_event: a.hook_event.clone(),
                        message: a.message.clone(),
                        updated_at,
                        last_seen: rfc3339(now),
                        nudged_at: known.as_ref().and_then(|k| k.info.nudged_at.clone()),
                        limit: None,
                        ladder: None,
                    },
                    last_ms: now,
                    nudges,
                    prompt_ms,
                    limit: limit.clone(),
                    limit_runs,
                    stopped_ms,
                    reported_ms,
                    done_ms,
                    terminal: a.terminal.clone().filter(|p| !p.is_empty()),
                    lost: false,
                    ladder,
                    idle_since_ms,
                })?;
                if let (Some(steps), Some(project)) = (reset, &a.project) {
                    let body = ladder::event(&a.session_id, project, steps, LadderAction::Reset);
                    s.emit(now, body)?;
                }
            }
            if changed {
                let body = EventBody::SessionStatus {
                    session_id: a.session_id.clone(),
                    status: a.status,
                    project,
                };
                s.emit(now, body)?;
            }
            Ok(())
        })?;
        to_value(&SessionResult {})
    }

    pub(super) fn hold(&mut self, now: u64, a: HoldArgs) -> Reply<Value> {
        if a.key.is_empty() || a.key.chars().count() > 128 {
            return Err(invalid("key must be 1-128 characters", "key"));
        }
        if a.label.is_empty() {
            return Err(invalid("label is empty", "label"));
        }
        check_bytes("label", &a.label, defaults::HOLD_LABEL_MAX_BYTES)?;
        let asked = a.priority.unwrap_or(priority::K3);
        if !(priority::K4..=priority::K0).contains(&asked) {
            let why = format!(
                "priority must be from {} to {}, not {asked}",
                priority::K4,
                priority::K0
            );
            return Err(invalid(why, "priority"));
        }
        if let Some(l) = self.store.lease(&a.key)? {
            // A repeat without `pid_created_at` means the time the daemon read at the first hold.
            let same = l.lease.class == a.class
                && l.lease.label == a.label
                && l.lease.pid == a.pid
                && l.lease.priority == asked
                && a.pid_created_at.is_none_or(|t| t == l.lease.pid_created_at);
            if !same {
                return Err(ErrorBody::new(
                    ErrorCode::Conflict,
                    format!("lease {} exists for another holder", clip(&a.key)),
                )
                .with_details(json!({ "key": a.key })));
            }
            // Same key, same holder: a poll.
            return to_value(&HoldResult { lease: l.lease });
        }
        if self.draining {
            return Err(self.draining_error()?);
        }
        // Without `pid_created_at` the daemon reads the creation time of `pid` itself; a
        // process it cannot read gets the request time (the lease ends at the next pass if
        // the wrapper is gone).
        let created = a
            .pid_created_at
            .or_else(|| self.host.creation_ms(a.pid))
            .unwrap_or(now);
        let key = a.key.clone();
        self.store.atomic(|s| {
            let order = s.next_order()?;
            s.put_lease(&LeaseRow {
                lease: Lease {
                    key: a.key,
                    class: a.class,
                    label: a.label,
                    pid: a.pid,
                    pid_created_at: created,
                    priority: asked,
                    state: LeaseState::Waiting,
                    wait_reason: None,
                    requested_at: rfc3339(now),
                    granted_at: None,
                },
                order,
            })
        })?;
        self.schedule(now)?;
        let lease = self
            .store
            .lease(&key)?
            .map(|l| l.lease)
            .ok_or_else(|| ErrorBody::new(ErrorCode::Internal, "lease was just added"))?;
        to_value(&HoldResult { lease })
    }

    pub(super) fn status(&self, now: u64) -> Reply<Value> {
        let states = [RunState::Starting, RunState::Running];
        let started = RunQuery {
            states: Some(&states),
            ..RunQuery::ALL
        };
        let started = self.store.query_runs(&started)?;
        let silent = started.iter().filter(|r| r.rec.silent).count() as u32;
        let mut holders: Vec<HeavyHolder> = (started.iter())
            .filter(|r| r.rec.slot == SlotClass::Heavy)
            .map(|r| HeavyHolder {
                project: Some(r.rec.project.clone()),
                run_id: Some(r.rec.run_id.clone()),
                label: None,
                key: None,
                pid: r.rec.pid.unwrap_or(0),
                since: r.rec.started_at.clone().unwrap_or_default(),
            })
            .collect();
        let (held, mut waiting): (Vec<_>, Vec<_>) =
            (self.store.leases()?.into_iter()).partition(|l| l.lease.state == LeaseState::Held);
        let rank = |l: &LeaseRow| {
            let since = parse_rfc3339(&l.lease.requested_at).unwrap_or(now);
            aged(l.lease.priority, now.saturating_sub(since))
        };
        waiting.sort_by_key(|l| (std::cmp::Reverse(rank(l)), l.order));
        let waiting: Vec<WaitingLease> = (waiting.into_iter())
            .map(|l| WaitingLease {
                rank: rank(&l),
                rank_class: priority::class(rank(&l)).to_string(),
                priority_class: priority::class(l.lease.priority).to_string(),
                key: l.lease.key,
                class: l.lease.class,
                label: l.lease.label,
                priority: l.lease.priority,
                wait_reason: l.lease.wait_reason,
                requested_at: l.lease.requested_at,
            })
            .collect();
        let used = (started.len() + held.len()) as u32;
        holders.extend(
            (held.into_iter())
                .filter(|l| l.lease.class == SlotClass::Heavy)
                .map(|l| HeavyHolder {
                    project: None,
                    run_id: None,
                    label: Some(l.lease.label),
                    key: Some(l.lease.key),
                    pid: l.lease.pid,
                    since: l.lease.granted_at.unwrap_or_default(),
                }),
        );
        let holds = self.store.holds()?;
        let limit = self.subscription(now)?.map(|l| SubscriptionInfo {
            until: rfc3339(l.until_ms),
            kind: SubscriptionKind::Subscription,
            source: l.source,
        });
        // Caps of section 4.4, the most recent first: the largest `status` fits into a frame.
        let (holders, cut_holders) = capped(holders, defaults::STATUS_HOLDERS_MAX);
        let (waiting, cut_waiting) = capped(waiting, defaults::STATUS_WAITING_MAX);
        let mut engines = self.store.engines()?;
        // All of them: no more than ENGINES_MAX are kept.
        engines.sort_by_key(|e| (std::cmp::Reverse(e.last_ms), e.project.clone()));
        let mut sessions = self.store.sessions()?;
        sessions.sort_by_key(|s| (std::cmp::Reverse(s.last_ms), s.info.session_id.clone()));
        let (sessions, cut_sessions) = capped(sessions, defaults::STATUS_SESSIONS_MAX);
        let (nudge_lines, cut_lines) = self.nudge_lines();
        let (reactions, cut_reactions) = self.reactions()?;
        let (orders, cut_orders) = self.order_infos(now, None)?;
        let cut =
            cut_holders || cut_waiting || cut_sessions || cut_lines || cut_reactions || cut_orders;
        let truncated = cut.then_some(true);
        let flow = self.flow_status()?;
        let watch = self.watch_view(None)?;
        let watch = (watch.last_pass_at.is_some()).then_some(watch);
        let gates_open = Some(self.gates_open()?).filter(|n| *n > 0);
        let mut status = StatusResult {
            daemon: DaemonInfo {
                version: crate::VERSION.to_string(),
                proto: self.opts.proto,
                pid: std::process::id(),
                started_at: rfc3339(self.started_ms),
                state: self.state(),
                restarts_24h: self.store.restarts_24h(now)?,
            },
            machine: None,
            slots: Slots {
                total: self.opts.slots,
                used,
                cpu_budget_percent: defaults::CPU_BUDGET_PERCENT,
                heavy: HeavySlot {
                    total: self.opts.heavy_slots,
                    holders,
                    waiting,
                },
            },
            runs: RunCounts {
                queued: self.store.count_runs(RunState::Queued)?,
                starting: self.store.count_runs(RunState::Starting)?,
                running: self.store.count_runs(RunState::Running)?,
                silent,
            },
            engines: engines
                .into_iter()
                .map(|e| EngineInfo {
                    project: e.project,
                    engine: e.engine,
                    state: if e.stopping {
                        EngineState::Stopping
                    } else if now.saturating_sub(e.last_ms)
                        <= e.interval_s
                            .saturating_mul(MISSED_PERIODS)
                            .saturating_mul(1000)
                    {
                        EngineState::Alive
                    } else {
                        EngineState::Missed
                    },
                    interval_s: e.interval_s,
                    last_heartbeat_at: rfc3339(e.last_ms),
                    ready: e.ready,
                    running: e.running,
                })
                .collect(),
            alerts: self.store.alerts()?,
            sessions: sessions
                .into_iter()
                .map(|s| {
                    let mut info = s.info;
                    info.limit = s.limit.as_ref().map(LimitRow::view);
                    info.ladder = s.ladder.as_ref().and_then(ladder::view);
                    if s.lost {
                        info.status = SessionStatus::Lost;
                    }
                    info
                })
                .collect(),
            latest_seq: self.store.latest_seq()?,
            epoch: self.store.epoch().to_string(),
            load: self.load(),
            nudge_lines,
            expects: self.expect_infos(now),
            reports: self.reports_status(now)?,
            reactions,
            limit,
            herdr: self.herdr_info(&holds.herdr),
            orders,
            episode: holds.episode.as_ref().map(|e| e.view(now)),
            flow,
            watch,
            gates_open,
            sweep: self.sweep_status(),
            truncated,
        };
        // The other parts at their caps leave a few KiB of the frame: the waiting leases, the
        // reactions and the rest below give way.
        while to_value(&status)?.to_string().len() > RESULT_BUDGET
            && (status.slots.heavy.waiting.pop().is_some()
                || status.reactions.pop().is_some()
                || status.orders.pop().is_some()
                || (status.watch.as_mut()).is_some_and(|w| w.projects.pop().is_some()))
        {
            status.truncated = Some(true);
        }
        to_value(&status)
    }

    pub(super) fn limits(&self) -> Reply<Value> {
        // Unreadable is as absent: the start has warned, and `set_limits` writes it anew.
        let saved = self.store.saved_limits().unwrap_or_default();
        let o = &self.opts;
        // Typed to `LIMITS`: a name without a value does not compile.
        let values: [u64; LIMITS.len()] = [
            u64::from(o.slots),
            u64::from(o.heavy_slots),
            u64::from(o.heavy_reserve),
            u64::from(o.project_limit),
            self.min_free_mib,
            o.max_processes,
            o.max_spawn_ms,
            o.orders,
            o.ladder,
            o.ladder_max,
            o.run_reports,
            o.flow,
            o.sweep,
        ];
        let limits = LIMITS.iter().zip(values).map(|(&name, value)| {
            let source = if o.pinned.contains(&name) {
                LimitSource::Flag
            } else if saved.get(name) == Some(&value) {
                LimitSource::Saved
            } else {
                LimitSource::Default
            };
            (name.to_string(), Limit { value, source })
        });
        let total = self.host.total_memory_mib();
        let half = total.is_some_and(|total| self.min_free_mib > total / 2);
        to_value(&LimitsResult {
            limits: limits.collect(),
            memory_total_mib: total,
            warning: half.then(|| "over half of the memory is kept free: tasks may wait".into()),
            screen: Some(self.screen.clone()),
        })
    }

    /// All or nothing, as `set_limits`.
    pub(super) fn set_screen(&mut self, asked: SetScreenArgs) -> Reply<Value> {
        let mut next = self.screen.clone();
        if let Some(roots) = asked.trust_roots {
            if roots.len() > TRUST_ROOTS_MAX {
                let why = format!("at most {TRUST_ROOTS_MAX} trust roots");
                return Err(invalid(why, "trust_roots"));
            }
            for root in &roots {
                check_bytes("trust_roots", root, TRUST_ROOT_BYTES)?;
                let dots = root.split(['/', '\\']).any(|p| p == "..");
                if !Path::new(root).is_absolute() || dots {
                    let why = format!("not an absolute path: {}", clip(root));
                    return Err(invalid(why, "trust_roots"));
                }
            }
            next.trust_roots = roots;
        }
        if let Some(versions) = asked.herdr_verified {
            let fits = |v: &String| !v.is_empty() && v.len() <= 32;
            if versions.len() > 16 || !versions.iter().all(fits) {
                let why = "at most 16 versions of 1 to 32 bytes";
                return Err(invalid(why, "herdr_verified"));
            }
            next.herdr_verified = versions;
        }
        next.screen_act = asked.screen_act.unwrap_or(next.screen_act);
        next.accept_bypass = asked.accept_bypass.unwrap_or(next.accept_bypass);
        self.store.atomic(|s| s.save_screen(&next))?;
        for (name, was, now) in screen_changes(&self.screen, &next) {
            self.lines
                .push(format!("set_screen: {name} {was} -> {now}"));
        }
        self.screen = next;
        self.limits()
    }

    /// All or nothing: every value is checked before one is written. Running attempts and held
    /// leases stay; the queue is walked at once under the new values.
    pub(super) fn set_limits(&mut self, now: u64, asked: SetLimitsArgs) -> Reply<Value> {
        for name in asked.keys() {
            if !LIMITS.contains(&name.as_str()) {
                let why = format!("unknown limit {}; known: {}", clip(name), LIMITS.join(", "));
                return Err(invalid(why, "args"));
            }
            if self.opts.pinned.contains(&name.as_str()) {
                let why = format!("{name} is set by a start flag of the service");
                return Err(invalid(why, name));
            }
        }
        let slots = asked
            .get("slots")
            .copied()
            .unwrap_or(u64::from(self.opts.slots));
        let memory = self.host.total_memory_mib().unwrap_or(u64::MAX);
        let current = [self.opts.heavy_slots, self.opts.project_limit].map(u64::from);
        // `heavy_reserve` above `heavy_slots - 1` is refused only when asked for: a kept one
        // counts up to that (`Core::block`).
        if let Some(&reserve) = asked.get("heavy_reserve") {
            let heavy = asked.get("heavy_slots").copied().unwrap_or(current[0]);
            let max = heavy.saturating_sub(1);
            if reserve > max {
                let why = format!("heavy_reserve must be from 0 to {max}, not {reserve}");
                return Err(ErrorBody::new(ErrorCode::InvalidRequest, why)
                    .with_details(json!({ "field": "heavy_reserve", "min": 0, "max": max })));
            }
        }
        let kept_of: [Option<u64>; LIMITS.len()] = [
            None,
            Some(current[0]),
            None,
            Some(current[1]),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        ];
        for (name, current) in LIMITS.into_iter().zip(kept_of) {
            // New `slots` bound the two other counts, also the ones left as they are.
            let kept = current.filter(|_| asked.contains_key("slots"));
            let Some(value) = asked.get(name).copied().or(kept) else {
                continue;
            };
            let (min, max) = limit_range(name, slots, memory);
            if value < min || value > max {
                let mut why = format!("{name} must be from {min} to {max}, not {value}");
                if !asked.contains_key(name) {
                    why += "; lower it in the same request";
                }
                return Err(ErrorBody::new(ErrorCode::InvalidRequest, why)
                    .with_details(json!({ "field": name, "min": min, "max": max })));
            }
        }
        let mut saved = self.store.saved_limits().unwrap_or_default();
        saved.extend(asked.clone());
        self.store.atomic(|s| s.save_limits(&saved))?;
        for (name, value) in &asked {
            self.opts.put_limit(name, *value);
        }
        // Any change of `sweep` starts mode 2 afresh: the next pass ends nothing (protocol 4.20).
        if asked.contains_key("sweep") {
            self.sweep.listed.clear();
        }
        // A new limit of processes is judged afresh, without the band of the old one.
        (self.crowded).set(self.crowded.get() && !asked.contains_key("max_processes"));
        if let Some(&threshold) = asked.get("min_free_memory_mib") {
            self.min_free_mib = threshold;
        }
        self.schedule(now)?;
        self.limits()
    }
}

/// The screen settings that differ, as `(name, was, now)` for the service log.
fn screen_changes(
    was: &ScreenSettings,
    now: &ScreenSettings,
) -> Vec<(&'static str, String, String)> {
    let values = |s: &ScreenSettings| {
        let roots = match s.trust_roots.join(";") {
            none if none.is_empty() => "none".to_string(),
            roots => roots,
        };
        [
            ("screen_act", u8::from(s.screen_act).to_string()),
            ("accept_bypass", u8::from(s.accept_bypass).to_string()),
            ("trust_roots", roots),
            ("herdr_verified", s.herdr_verified.join(",")),
        ]
    };
    (values(was).into_iter().zip(values(now)))
        .filter(|(a, b)| a != b)
        .map(|((name, a), (_, b))| (name, a, b))
        .collect()
}
