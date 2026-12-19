//! `Store` in memory: for the stand-in and the tests. `atomic` keeps an undo log: every write
//! inside it remembers what it replaced, and a failure or panic plays the log back, so the
//! cost of a transaction is the size of its changes, not of the whole state.
//!
//! A write outside `atomic` is refused (`StoreError`): the domain methods of `Store` write only
//! inside it, and a primitive called bare would leave a change that no failure can undo.

use std::collections::BTreeMap;
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};

use super::store::*;
use crate::proto::*;

type Id = (String, String);

#[derive(Default)]
struct State {
    runs: BTreeMap<Id, RunRow>,
    keys: BTreeMap<Id, KeyRow>,
    events: BTreeMap<u64, Event>,
    docs: BTreeMap<(Doc, String), String>,
    counters: BTreeMap<Counter, u64>,
    /// `(number, at_ms)` of the starts still remembered.
    starts: Vec<(u64, u64)>,
    limits: BTreeMap<String, u64>,
    screen: Option<ScreenSettings>,
}

/// What a write replaced; applying it puts the old value back.
enum Undo {
    Run(Id, Option<Box<RunRow>>),
    Key(Id, Option<KeyRow>),
    /// A stored event, and the older ones that fell out of the window because of it.
    Event(u64, Vec<Event>),
    Doc((Doc, String), Option<String>),
    Counter(Counter, Option<u64>),
    Starts(Vec<(u64, u64)>),
    Limits(BTreeMap<String, u64>),
    Screen(Option<ScreenSettings>),
}

pub struct MemoryStore {
    epoch: String,
    event_window: usize,
    state: State,
    undo: Vec<Undo>,
    depth: u32,
}

fn restore<K: Ord, V>(map: &mut BTreeMap<K, V>, key: K, old: Option<V>) {
    match old {
        Some(v) => map.insert(key, v),
        None => map.remove(&key),
    };
}

impl MemoryStore {
    pub fn new(epoch: impl Into<String>, event_window: usize) -> MemoryStore {
        MemoryStore {
            epoch: epoch.into(),
            event_window: event_window.max(1),
            state: State::default(),
            undo: Vec::new(),
            depth: 0,
        }
    }

    /// Every write starts here: outside `atomic` it is refused.
    fn writing(&self, what: &str) -> Result<()> {
        if self.depth == 0 {
            return Err(StoreError(format!("{what} outside atomic")));
        }
        Ok(())
    }

    fn rollback_to(&mut self, mark: usize) {
        while self.undo.len() > mark {
            match self.undo.pop().expect("longer than the mark") {
                Undo::Run(id, old) => restore(&mut self.state.runs, id, old.map(|r| *r)),
                Undo::Key(id, old) => restore(&mut self.state.keys, id, old),
                Undo::Event(seq, dropped) => {
                    self.state.events.remove(&seq);
                    for e in dropped {
                        self.state.events.insert(e.seq, e);
                    }
                }
                Undo::Doc(id, old) => restore(&mut self.state.docs, id, old),
                Undo::Counter(c, old) => restore(&mut self.state.counters, c, old),
                Undo::Starts(old) => self.state.starts = old,
                Undo::Limits(old) => self.state.limits = old,
                Undo::Screen(old) => self.state.screen = old,
            }
        }
    }
}

fn id(project: &str, run_id: &str) -> Id {
    (project.to_string(), run_id.to_string())
}

impl Store for MemoryStore {
    fn epoch(&self) -> &str {
        &self.epoch
    }

    fn atomic<T>(&mut self, f: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        let mark = self.undo.len();
        self.depth += 1;
        let out = catch_unwind(AssertUnwindSafe(|| f(self)));
        self.depth -= 1;
        match out {
            Ok(Ok(v)) => {
                if self.depth == 0 {
                    self.undo.clear();
                }
                Ok(v)
            }
            Ok(Err(e)) => {
                self.rollback_to(mark);
                Err(e)
            }
            Err(panic) => {
                self.rollback_to(mark);
                resume_unwind(panic)
            }
        }
    }

    fn counter(&self, c: Counter) -> Result<u64> {
        Ok(self.state.counters.get(&c).copied().unwrap_or(0))
    }

    fn bump(&mut self, c: Counter) -> Result<u64> {
        self.writing("bump")?;
        let old = self.state.counters.get(&c).copied();
        self.undo.push(Undo::Counter(c, old));
        let n = old.unwrap_or(0) + 1;
        self.state.counters.insert(c, n);
        Ok(n)
    }

    fn run(&self, project: &str, run_id: &str) -> Result<Option<RunRow>> {
        Ok(self.state.runs.get(&id(project, run_id)).cloned())
    }

    fn put_run(&mut self, row: &RunRow) -> Result<()> {
        self.writing("put_run")?;
        let key = id(&row.rec.project, &row.rec.run_id);
        let old = self.state.runs.insert(key.clone(), row.clone());
        self.undo.push(Undo::Run(key, old.map(Box::new)));
        Ok(())
    }

    fn delete_run(&mut self, project: &str, run_id: &str) -> Result<()> {
        self.writing("delete_run")?;
        let key = id(project, run_id);
        let old = self.state.runs.remove(&key);
        self.undo.push(Undo::Run(key, old.map(Box::new)));
        Ok(())
    }

    fn query_runs(&self, q: &RunQuery<'_>) -> Result<Vec<RunRow>> {
        let mut rows: Vec<&RunRow> = (self.state.runs.values())
            .filter(|r| q.project.is_none_or(|p| r.rec.project == p))
            .filter(|r| q.states.is_none_or(|s| s.contains(&r.rec.state)))
            .collect();
        rows.sort_by_key(|r| r.order);
        if q.newest_first {
            rows.reverse();
        }
        Ok(rows.into_iter().take(q.limit).cloned().collect())
    }

    fn queued_runs(&self) -> Result<Vec<QueuedRun>> {
        let mut rows: Vec<QueuedRun> = (self.state.runs.values())
            .filter(|r| r.rec.state == RunState::Queued)
            .map(QueuedRun::of)
            .collect();
        rows.sort_by_key(|r| r.order);
        Ok(rows)
    }

    fn runs_finished_before(&self, ms: u64) -> Result<Vec<(String, String)>> {
        Ok((self.state.runs.iter())
            .filter(|(_, r)| r.finished_ms.is_some_and(|t| t < ms))
            .map(|(k, _)| k.clone())
            .collect())
    }

    fn key(&self, project: &str, run_id: &str) -> Result<Option<KeyRow>> {
        Ok(self.state.keys.get(&id(project, run_id)).cloned())
    }

    fn put_key(&mut self, project: &str, run_id: &str, key: &KeyRow) -> Result<()> {
        self.writing("put_key")?;
        let at = id(project, run_id);
        let old = self.state.keys.insert(at.clone(), key.clone());
        self.undo.push(Undo::Key(at, old));
        Ok(())
    }

    fn delete_key(&mut self, project: &str, run_id: &str) -> Result<()> {
        self.writing("delete_key")?;
        let at = id(project, run_id);
        let old = self.state.keys.remove(&at);
        self.undo.push(Undo::Key(at, old));
        Ok(())
    }

    fn keys_closed_before(&self, ms: u64) -> Result<Vec<(String, String)>> {
        Ok((self.state.keys.iter())
            .filter(|(_, k)| k.closed_at_ms.is_some_and(|t| t < ms))
            .map(|(k, _)| k.clone())
            .collect())
    }

    fn write_event(&mut self, event: &Event) -> Result<()> {
        self.writing("write_event")?;
        let mut dropped = Vec::new();
        self.state.events.insert(event.seq, event.clone());
        while self.state.events.len() > self.event_window {
            if let Some((_, e)) = self.state.events.pop_first() {
                dropped.push(e);
            }
        }
        self.undo.push(Undo::Event(event.seq, dropped));
        Ok(())
    }

    fn events_after(&self, after: u64, limit: usize) -> Result<Vec<Event>> {
        let from = after.saturating_add(1);
        Ok((self.state.events.range(from..))
            .take(limit)
            .map(|(_, e)| e.clone())
            .collect())
    }

    fn oldest_seq(&self) -> Result<u64> {
        let latest = self.counter(Counter::Seq)?;
        Ok(self
            .state
            .events
            .keys()
            .next()
            .copied()
            .unwrap_or(latest + 1))
    }

    fn doc_get(&self, doc: Doc, id: &str) -> Result<Option<String>> {
        Ok(self.state.docs.get(&(doc, id.to_string())).cloned())
    }

    fn doc_all(&self, doc: Doc) -> Result<Vec<String>> {
        Ok((self.state.docs.iter())
            .filter(|((d, _), _)| *d == doc)
            .map(|(_, text)| text.clone())
            .collect())
    }

    fn doc_put(&mut self, doc: Doc, id: &str, text: &str) -> Result<()> {
        self.writing("doc_put")?;
        let key = (doc, id.to_string());
        let old = self.state.docs.insert(key.clone(), text.to_string());
        self.undo.push(Undo::Doc(key, old));
        Ok(())
    }

    fn doc_del(&mut self, doc: Doc, id: &str) -> Result<bool> {
        self.writing("doc_del")?;
        let key = (doc, id.to_string());
        let old = self.state.docs.remove(&key);
        let existed = old.is_some();
        self.undo.push(Undo::Doc(key, old));
        Ok(existed)
    }

    fn write_start(&mut self, n: u64, at_ms: u64) -> Result<()> {
        self.writing("write_start")?;
        self.undo.push(Undo::Starts(self.state.starts.clone()));
        let keep_from = at_ms.saturating_sub(START_KEEP_MS);
        self.state.starts.retain(|(_, at)| *at >= keep_from);
        self.state.starts.push((n, at_ms));
        Ok(())
    }

    fn last_start(&self) -> Result<Option<u64>> {
        Ok(self.state.starts.iter().map(|(_, at)| *at).max())
    }

    fn saved_screen(&self) -> Result<Option<ScreenSettings>> {
        Ok(self.state.screen.clone())
    }

    fn save_screen(&mut self, screen: &ScreenSettings) -> Result<()> {
        let old = self.state.screen.replace(screen.clone());
        self.undo.push(Undo::Screen(old));
        Ok(())
    }

    fn saved_limits(&self) -> Result<BTreeMap<String, u64>> {
        Ok(self.state.limits.clone())
    }

    fn save_limits(&mut self, limits: &BTreeMap<String, u64>) -> Result<()> {
        let old = std::mem::replace(&mut self.state.limits, limits.clone());
        self.undo.push(Undo::Limits(old));
        Ok(())
    }
}
