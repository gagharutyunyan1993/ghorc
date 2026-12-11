//! The scheduler of the core: one queue for attempts and leases, the slots and the reasons to
//! wait, the passage of time (expiry, ends of virtual-time attempts, leases of dead wrappers).
//!
//! A start is two writes around the process: `begin_start` writes `starting` first, then the
//! executor creates the process, then `mark_running` (or `finish_run` with `start_failed`).
//! Only a `queued` run is started, so a run is never started twice.

use std::cmp::Reverse;
use std::collections::BTreeMap;

use super::check::rfc3339;
use super::core::{Core, Due, Executor};
use super::store::*;
use crate::proto::*;

/// One candidate of the shared queue.
enum Item {
    Run(Box<RunRow>),
    Lease(LeaseRow),
}

impl Item {
    fn class(&self) -> SlotClass {
        match self {
            Item::Run(r) => r.rec.slot,
            Item::Lease(l) => l.lease.class,
        }
    }

    /// Priority first (a lease has 0), then arrival.
    fn rank(&self) -> (Reverse<i32>, u64) {
        match self {
            Item::Run(r) => (Reverse(r.rec.priority), r.order),
            Item::Lease(l) => (Reverse(0), l.order),
        }
    }

    /// A queued run past its `start_within_s` does not start any more.
    fn in_time(&self, now: u64) -> bool {
        match self {
            Item::Run(r) => r.expire_at_ms.is_none_or(|at| now < at),
            Item::Lease(_) => true,
        }
    }
}

/// Slots in use: runs `starting` or `running`, and held leases.
struct Usage {
    used: u32,
    heavy: u32,
    by_project: BTreeMap<String, u32>,
}

impl<S: Store, E: Executor> Core<S, E> {
    fn usage(&self) -> Result<Usage> {
        let states = [RunState::Starting, RunState::Running];
        let q = RunQuery {
            states: Some(&states),
            ..RunQuery::ALL
        };
        let mut u = Usage {
            used: 0,
            heavy: 0,
            by_project: BTreeMap::new(),
        };
        for row in self.store.query_runs(&q)? {
            u.used += 1;
            u.heavy += u32::from(row.rec.slot == SlotClass::Heavy);
            *u.by_project.entry(row.rec.project).or_default() += 1;
        }
        for l in self.store.leases()? {
            if l.lease.state == LeaseState::Held {
                u.used += 1;
                u.heavy += u32::from(l.lease.class == SlotClass::Heavy);
            }
        }
        Ok(u)
    }

    /// Queued runs and waiting leases in start order.
    fn queue(&self) -> Result<Vec<Item>> {
        let states = [RunState::Queued];
        let q = RunQuery {
            states: Some(&states),
            ..RunQuery::ALL
        };
        let runs = self
            .store
            .query_runs(&q)?
            .into_iter()
            .map(|r| Item::Run(Box::new(r)));
        let waiting = (self.store.leases()?.into_iter())
            .filter(|l| l.lease.state == LeaseState::Waiting)
            .map(Item::Lease);
        let mut all: Vec<Item> = runs.chain(waiting).collect();
        all.sort_by_key(Item::rank);
        Ok(all)
    }

    fn low_memory(&self) -> bool {
        let floor = self.opts.min_free_memory_mib;
        floor > 0 && self.host.free_memory_mib().is_some_and(|free| free < floor)
    }

    /// Why `item` cannot start now, in the order the reasons are reported: machine slots, the
    /// project's limit, the heavy slot, free memory.
    fn block(&self, item: &Item, usage: &Usage, low_memory: bool) -> Option<WaitReason> {
        if usage.used >= self.opts.slots {
            return Some(WaitReason::MachineSlots);
        }
        if let Item::Run(r) = item {
            let running = usage.by_project.get(&r.rec.project).copied().unwrap_or(0);
            if running >= self.opts.project_limit {
                return Some(WaitReason::ProjectLimit);
            }
        }
        if item.class() == SlotClass::Heavy && usage.heavy >= self.opts.heavy_slots {
            return Some(WaitReason::HeavySlot);
        }
        low_memory.then_some(WaitReason::Memory)
    }

    /// Starts queued work while slots allow, then records why the rest waits. `run_queued`
    /// goes out only for a run that is still queued after this pass.
    pub fn schedule(&mut self, now: u64) -> Result<()> {
        let low_memory = self.low_memory();
        while !self.draining {
            let usage = self.usage()?;
            let pick = (self.queue()?.into_iter())
                .find(|i| i.in_time(now) && self.block(i, &usage, low_memory).is_none());
            match pick {
                Some(Item::Run(row)) => self.start_run(*row, now)?,
                Some(Item::Lease(l)) => self.grant(l, now)?,
                None => break,
            }
        }
        let usage = self.usage()?;
        for item in self.queue()? {
            let reason = if self.draining {
                WaitReason::Draining
            } else {
                (self.block(&item, &usage, low_memory)).unwrap_or(WaitReason::MachineSlots)
            };
            match item {
                Item::Run(r) => {
                    self.store
                        .set_wait_reason(&r.rec.project, &r.rec.run_id, reason, now)?;
                }
                Item::Lease(mut l) if l.lease.wait_reason != Some(reason) => {
                    l.lease.wait_reason = Some(reason);
                    self.store.atomic(|s| s.put_lease(&l))?;
                }
                Item::Lease(_) => {}
            }
        }
        Ok(())
    }

    fn grant(&mut self, mut l: LeaseRow, now: u64) -> Result<()> {
        l.lease.state = LeaseState::Held;
        l.lease.wait_reason = None;
        l.lease.granted_at = Some(rfc3339(now));
        self.store.atomic(|s| s.put_lease(&l))
    }

    /// `queued` -> `starting` -> `running`; the process is created between the two writes.
    fn start_run(&mut self, row: RunRow, now: u64) -> Result<()> {
        let (project, run_id) = (row.rec.project.clone(), row.rec.run_id.clone());
        if !self.store.begin_start(&project, &run_id)? {
            return Err(StoreError(format!("{project}/{run_id} is not queued")));
        }
        match self.exec.start(&row, now) {
            Err((code, message)) => {
                let outcome = Outcome::StartFailed { code, message };
                self.store.finish_run(&project, &run_id, now, outcome)?;
            }
            Ok(launched) => {
                let deadline = rfc3339(launched.deadline_ms);
                let pid = launched.pid;
                self.store
                    .mark_running(&project, &run_id, now, pid, &deadline)?;
            }
        }
        Ok(())
    }

    /// Brings the state up to `now`: forgets sessions and heartbeat records past their keep
    /// time, drops the leases of dead wrappers, expires every queued run whose `start_within_s`
    /// passed and finishes every virtual-time attempt that is due, in time order, starting
    /// queued work as slots free up. Each change is stamped with the moment it was due.
    pub fn advance(&mut self, now: u64) -> Result<()> {
        self.forget_stale(now)?;
        if self.sweep_leases()? > 0 {
            self.schedule(now)?;
        }
        loop {
            let end = self.exec.peek_due(now);
            let expiry = self.next_expiry(now)?;
            let ends_first = match (&end, &expiry) {
                (Some(d), Some(x)) => (d.at_ms, d.order) <= (x.at_ms, x.order),
                (Some(_), None) => true,
                _ => false,
            };
            let at = if ends_first {
                let Some(Due {
                    at_ms,
                    project,
                    run_id,
                    outcome,
                    ..
                }) = end
                else {
                    return Ok(());
                };
                self.store.finish_run(&project, &run_id, at_ms, outcome)?;
                self.exec.forget(&project, &run_id);
                at_ms
            } else if let Some(x) = expiry {
                let outcome = Outcome::Expired {
                    start_within_s: x.start_within_s,
                };
                self.store
                    .finish_run(&x.project, &x.run_id, x.at_ms, outcome)?;
                x.at_ms
            } else {
                return Ok(());
            };
            self.schedule(at)?;
        }
    }

    /// The queued run whose `start_within_s` ran out first.
    fn next_expiry(&self, now: u64) -> Result<Option<Expiry>> {
        let states = [RunState::Queued];
        let q = RunQuery {
            states: Some(&states),
            ..RunQuery::ALL
        };
        let due = (self.store.query_runs(&q)?.into_iter())
            .filter_map(|r| {
                let at_ms = r.expire_at_ms.filter(|at| *at <= now)?;
                Some(Expiry {
                    at_ms,
                    order: r.order,
                    start_within_s: r.rec.start_within_s.unwrap_or(0),
                    project: r.rec.project,
                    run_id: r.rec.run_id,
                })
            })
            .min_by_key(|x| (x.at_ms, x.order));
        Ok(due)
    }

    /// A session `lost` for SESSION_LOST_KEEP_S is gone (section 4.5), and so is a heartbeat
    /// record left in `stopping` (section 4.3).
    fn forget_stale(&mut self, now: u64) -> Result<()> {
        let keep_ms = (defaults::SESSION_TTL_S + defaults::SESSION_LOST_KEEP_S) * 1000;
        for s in self.store.sessions()? {
            if now.saturating_sub(s.last_ms) > keep_ms {
                self.store
                    .atomic(|st| st.remove_session(&s.info.session_id))?;
            }
        }
        let keep_ms = defaults::ENGINE_STOPPING_KEEP_S * 1000;
        for e in self.store.engines()? {
            if e.stopping && now.saturating_sub(e.last_ms) > keep_ms {
                self.store.atomic(|st| st.remove_engine(&e.project))?;
            }
        }
        Ok(())
    }

    /// A lease ends when its wrapper is gone: the process `pid` with the same creation time
    /// no longer exists (protocol, section 4.6). Returns how many were dropped.
    fn sweep_leases(&mut self) -> Result<usize> {
        let mut dropped = 0;
        for l in self.store.leases()? {
            if !self.host.is_alive(l.lease.pid, l.lease.pid_created_at) {
                self.store.atomic(|s| s.remove_lease(&l.lease.key))?;
                dropped += 1;
            }
        }
        Ok(dropped)
    }
}

struct Expiry {
    at_ms: u64,
    order: u64,
    start_within_s: u64,
    project: String,
    run_id: String,
}
