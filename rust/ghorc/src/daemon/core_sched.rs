//! The scheduler of the core: one queue for attempts and leases, the slots and the reasons to
//! wait, the passage of time (expiry, ends of virtual-time attempts, leases of dead wrappers).
//!
//! A start is two writes around the process: `begin_start` writes `starting` first, then the
//! executor creates the process, then `mark_running` (or `finish_run` with `start_failed`).
//! Only a `queued` run is started, so a run is never started twice.

use std::cell::Cell;
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};

use super::check::rfc3339;
use super::core::{Core, Due, Executor};
use super::store::*;
use crate::proto::*;

/// One candidate of the shared queue.
enum Item {
    Run(QueuedRun),
    Lease(LeaseRow),
}

impl Item {
    fn class(&self) -> SlotClass {
        match self {
            Item::Run(r) => r.slot,
            Item::Lease(l) => l.lease.class,
        }
    }

    /// Memory the attempt may take (`limits.memory_mib`; a lease takes none of its own).
    fn limit_mib(&self) -> u64 {
        match self {
            Item::Run(r) => r.memory_mib,
            Item::Lease(_) => 0,
        }
    }

    /// Priority first (a lease has 0), then arrival.
    fn rank(&self) -> (Reverse<i32>, u64) {
        match self {
            Item::Run(r) => (Reverse(r.priority), r.order),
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

/// A start is not seen in the free memory right away: for this long the limit of an attempt
/// the core started is reserved (protocol: free memory "under the limit of the attempt").
const RESERVE_MS: u64 = 60_000;
/// New work waits from this busy share of the processors, and from this much kernel pool.
pub const MAX_CPU_PERCENT: u64 = 70;
pub const MAX_POOL_MIB: u64 = 14 * 1024;

fn slow_start(l: &Load) -> bool {
    l.max_spawn_ms > 0 && l.spawn_ms.max(l.held_ms) >= Some(l.max_spawn_ms)
}

/// Held from the limit on, let go only 5 % below it: the figure jitters. 0: not checked.
fn over(held: &Cell<bool>, value: u64, max: u64) -> bool {
    let floor = max - if held.get() { max / 20 } else { 0 };
    held.set(max > 0 && value >= floor);
    held.get()
}

/// Slots in use: runs `starting` or `running`, and held leases; and the memory the machine
/// does not show yet.
struct Usage {
    used: u32,
    heavy: u32,
    by_project: BTreeMap<String, u32>,
    /// Free memory as read now, less `reserved_mib`; `None`: unknown, nothing waits for it.
    free_mib: Option<u64>,
    /// Too many processes or slow starts (`Core::load`).
    pressed: bool,
    /// The subscription is at its limit: a run with `uses: claude` waits.
    limited: bool,
    /// The processor or the pools of the whole machine are full. This holds work only while
    /// some of the service's own is going, so that one run or lease can always start.
    busy: bool,
}

impl Usage {
    /// Takes the slot (and the reserve) of an attempt or lease that just started.
    fn take(&mut self, item: &Item) {
        self.used += 1;
        self.heavy += u32::from(item.class() == SlotClass::Heavy);
        if let Item::Run(r) = item {
            *self.by_project.entry(r.project.clone()).or_default() += 1;
        }
        if let Some(free) = &mut self.free_mib {
            *free = free.saturating_sub(item.limit_mib());
        }
    }
}

impl<S: Store, E: Executor> Core<S, E> {
    /// `past`: `now` is a moment already gone (an end or expiry found late). What the machine
    /// reports now says nothing about it, so nothing that needs free memory starts then.
    fn usage(&mut self, now: u64, past: bool) -> Result<Usage> {
        let states = [RunState::Starting, RunState::Running];
        let q = RunQuery {
            states: Some(&states),
            ..RunQuery::ALL
        };
        let load = self.load();
        let mut u = Usage {
            used: 0,
            heavy: 0,
            by_project: BTreeMap::new(),
            free_mib: None,
            pressed: load.is_some_and(|l| self.crowded.get() || slow_start(&l)),
            limited: self.subscription(now)?.is_some(),
            busy: load.is_some() && (self.busy.get() || self.swollen.get()),
        };
        let mut reserved = 0u64;
        let mut live = BTreeSet::new();
        for row in self.store.query_runs(&q)? {
            u.used += 1;
            u.heavy += u32::from(row.rec.slot == SlotClass::Heavy);
            let key = (row.rec.project.clone(), row.rec.run_id.clone());
            let at = self.started.get(&key).copied();
            if at.is_some_and(|at| now.saturating_sub(at) < RESERVE_MS) {
                reserved += row.rec.limits.memory_mib;
            }
            live.insert(key);
            *u.by_project.entry(row.rec.project).or_default() += 1;
        }
        // What is not started any more, or started long ago, is in the measurement.
        self.started
            .retain(|k, at| live.contains(k) && now.saturating_sub(*at) < RESERVE_MS);
        for l in self.store.leases()? {
            if l.lease.state == LeaseState::Held {
                u.used += 1;
                u.heavy += u32::from(l.lease.class == SlotClass::Heavy);
            }
        }
        if self.min_free_mib > 0 {
            let free = self.host.free_memory_mib();
            // Of a moment gone nothing is free.
            u.free_mib = free.map(|free| free.saturating_sub(if past { free } else { reserved }));
        }
        Ok(u)
    }

    /// Queued runs and waiting leases in start order.
    fn queue(&self, queued: Vec<QueuedRun>) -> Result<Vec<Item>> {
        let runs = queued.into_iter().map(Item::Run);
        let waiting = (self.store.leases()?.into_iter())
            .filter(|l| l.lease.state == LeaseState::Waiting)
            .map(Item::Lease);
        let mut all: Vec<Item> = runs.chain(waiting).collect();
        all.sort_by_key(Item::rank);
        Ok(all)
    }

    /// The load of the machine against the limits in force.
    pub(super) fn load(&self) -> Option<Load> {
        let mut l = self.host.load()?;
        l.max_processes = self.opts.max_processes;
        l.max_spawn_ms = self.opts.max_spawn_ms;
        (l.max_cpu_percent, l.max_pool_mib) = (MAX_CPU_PERCENT, MAX_POOL_MIB);
        let crowded = over(&self.crowded, l.processes, l.max_processes);
        let cpu = l.cpu_percent.unwrap_or(0);
        let busy = over(&self.busy, cpu, l.max_cpu_percent);
        let swollen = over(&self.swollen, l.pool_mib, l.max_pool_mib);
        l.pressure = crowded || busy || swollen || slow_start(&l);
        Some(l)
    }

    /// Why `item` cannot start now, in the order the reasons are reported: the limit of the
    /// subscription (a run that uses it), machine slots, the project's limit, the heavy slot, free
    /// memory (the larger of the threshold and the limit of the item), the pressure on the machine.
    fn block(&self, item: &Item, usage: &Usage) -> Option<WaitReason> {
        if usage.limited && matches!(item, Item::Run(r) if r.claude) {
            return Some(WaitReason::SubscriptionLimit);
        }
        if usage.used >= self.opts.slots {
            return Some(WaitReason::MachineSlots);
        }
        if let Item::Run(r) = item {
            let running = usage.by_project.get(&r.project).copied().unwrap_or(0);
            if running >= self.opts.project_limit {
                return Some(WaitReason::ProjectLimit);
            }
        }
        if item.class() == SlotClass::Heavy && usage.heavy >= self.opts.heavy_slots {
            return Some(WaitReason::HeavySlot);
        }
        let need = self.min_free_mib.max(item.limit_mib());
        if usage.free_mib.is_some_and(|free| free < need) {
            return Some(WaitReason::Memory);
        }
        let pressed = usage.pressed || (usage.busy && usage.used > 0);
        pressed.then_some(WaitReason::MachinePressure)
    }

    /// Starts queued work while slots allow, then records why the rest waits. The queue is read
    /// once: usage only grows during the pass, so one walk in start order finds what starts,
    /// and a reason is written only when it changed. `run_queued` goes out only for a run that
    /// is still queued after this pass.
    pub fn schedule(&mut self, now: u64) -> Result<()> {
        let queued = self.store.queued_runs()?;
        self.schedule_at(now, false, queued)
    }

    /// `schedule` over the queued runs `queued` as they are now.
    pub(super) fn schedule_at(
        &mut self,
        now: u64,
        past: bool,
        queued: Vec<QueuedRun>,
    ) -> Result<()> {
        let mut usage = self.usage(now, past)?;
        // A moment gone: only ends and expiries are brought up to date, nothing starts in it.
        let frozen = past && self.exec.real_time();
        for item in self.queue(queued)? {
            let reason = if self.draining {
                Some(WaitReason::Draining)
            } else if item.in_time(now) {
                self.block(&item, &usage)
            } else {
                // Past its `start_within_s`: it expires, it does not start.
                self.block(&item, &usage).or(Some(WaitReason::MachineSlots))
            };
            let Some(reason) = reason else {
                if frozen {
                    continue;
                }
                let started = match &item {
                    Item::Run(r) => self.start_run(r, now)?,
                    Item::Lease(l) => self.grant(l.clone(), now)?,
                };
                if started {
                    usage.take(&item);
                    // The start itself was measured: a slow one holds the rest back.
                    usage.pressed = self.load().is_some_and(|l| l.pressure);
                }
                continue;
            };
            match item {
                Item::Run(r) if r.wait_reason != Some(reason) => {
                    let (project, run_id) = (&r.project, &r.run_id);
                    self.store.set_wait_reason(project, run_id, reason, now)?;
                }
                Item::Lease(mut l) if l.lease.wait_reason != Some(reason) => {
                    l.lease.wait_reason = Some(reason);
                    self.store.atomic(|s| s.put_lease(&l))?;
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn grant(&mut self, mut l: LeaseRow, now: u64) -> Result<bool> {
        l.lease.state = LeaseState::Held;
        l.lease.wait_reason = None;
        l.lease.granted_at = Some(rfc3339(now));
        self.store.atomic(|s| s.put_lease(&l))?;
        Ok(true)
    }

    /// `queued` -> `starting` -> `running`; the process is created between the two writes.
    /// `true`: the attempt holds a slot now (a failed start does not).
    fn start_run(&mut self, queued: &QueuedRun, now: u64) -> Result<bool> {
        let (project, run_id) = (queued.project.clone(), queued.run_id.clone());
        if !self.store.begin_start(&project, &run_id)? {
            return Err(StoreError(format!("{project}/{run_id} is not queued")));
        }
        let row = (self.store.run(&project, &run_id)?)
            .ok_or_else(|| StoreError(format!("{project}/{run_id} is gone")))?;
        self.started.insert((project.clone(), run_id.clone()), now);
        match self.exec.start(&row, now) {
            Err((code, message)) => {
                let outcome = Outcome::StartFailed { code, message };
                self.store.finish_run(&project, &run_id, now, outcome)?;
                self.started.remove(&(project, run_id));
                Ok(false)
            }
            Ok(launched) => {
                let deadline = rfc3339(launched.deadline_ms);
                let pid = launched.pid;
                let at = launched.started_ms.unwrap_or(now);
                self.store
                    .mark_running(&project, &run_id, at, pid, &deadline)?;
                Ok(true)
            }
        }
    }

    /// Brings the state up to `now`: watches the sessions (`observe`), forgets heartbeat records past their keep
    /// time, drops the leases of dead wrappers, expires every queued run whose `start_within_s`
    /// passed and finishes every virtual-time attempt that is due, in time order.
    /// Each change is stamped with the moment it was due, and the queue is walked at that
    /// moment (slots only: the memory read now is not the memory of then, so a start that
    /// needs it waits for `tick`, which schedules at `now`, and never takes a past moment).
    pub fn advance(&mut self, now: u64) -> Result<()> {
        self.advance_view(now).map(drop)
    }

    /// `advance`, and the queued runs as it left them: `tick` schedules over the same read.
    pub(super) fn advance_view(&mut self, now: u64) -> Result<Vec<QueuedRun>> {
        self.observe(now, false)?;
        self.forget_stale(now)?;
        self.sweep_leases()?;
        loop {
            let queued = self.store.queued_runs()?;
            let end = self.exec.peek_due(now);
            let expiry = Self::next_expiry(now, &queued);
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
                    return Ok(queued);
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
                return Ok(queued);
            };
            let queued = self.store.queued_runs()?;
            self.schedule_at(at, at < now, queued)?;
        }
    }

    /// The queued run whose `start_within_s` ran out first.
    fn next_expiry(now: u64, queued: &[QueuedRun]) -> Option<Expiry> {
        (queued.iter())
            .filter_map(|r| {
                let at_ms = r.expire_at_ms.filter(|at| *at <= now)?;
                Some(Expiry {
                    at_ms,
                    order: r.order,
                    start_within_s: r.start_within_s.unwrap_or(0),
                    project: r.project.clone(),
                    run_id: r.run_id.clone(),
                })
            })
            .min_by_key(|x| (x.at_ms, x.order))
    }

    /// A heartbeat record with no heartbeat for ENGINE_FORGET_S is gone (section 4.3).
    fn forget_stale(&mut self, now: u64) -> Result<()> {
        let keep_ms = defaults::ENGINE_FORGET_S * 1000;
        for e in self.store.engines()? {
            if now.saturating_sub(e.last_ms) > keep_ms {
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
