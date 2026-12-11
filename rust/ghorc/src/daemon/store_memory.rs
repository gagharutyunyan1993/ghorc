//! `Store` in memory: for the stand-in and the tests. `atomic` copies the whole state and puts
//! it back on failure or panic, which is fine for the sizes of a stand-in and no more.

use std::collections::BTreeMap;
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};

use super::store::*;
use crate::proto::*;

#[derive(Clone, Default)]
struct State {
    runs: BTreeMap<(String, String), RunRow>,
    keys: BTreeMap<(String, String), KeyRow>,
    events: BTreeMap<u64, Event>,
    docs: BTreeMap<(Doc, String), String>,
    counters: BTreeMap<Counter, u64>,
    /// `(number, at_ms)` of the starts still remembered.
    starts: Vec<(u64, u64)>,
}

pub struct MemoryStore {
    epoch: String,
    event_window: usize,
    state: State,
}

impl MemoryStore {
    pub fn new(epoch: impl Into<String>, event_window: usize) -> MemoryStore {
        MemoryStore {
            epoch: epoch.into(),
            event_window: event_window.max(1),
            state: State::default(),
        }
    }
}

impl Store for MemoryStore {
    fn epoch(&self) -> &str {
        &self.epoch
    }

    fn atomic<T>(&mut self, f: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        let saved = self.state.clone();
        match catch_unwind(AssertUnwindSafe(|| f(self))) {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(e)) => {
                self.state = saved;
                Err(e)
            }
            Err(panic) => {
                self.state = saved;
                resume_unwind(panic)
            }
        }
    }

    fn counter(&self, c: Counter) -> Result<u64> {
        Ok(self.state.counters.get(&c).copied().unwrap_or(0))
    }

    fn bump(&mut self, c: Counter) -> Result<u64> {
        let n = self.state.counters.entry(c).or_insert(0);
        *n += 1;
        Ok(*n)
    }

    fn run(&self, project: &str, run_id: &str) -> Result<Option<RunRow>> {
        Ok(self
            .state
            .runs
            .get(&(project.to_string(), run_id.to_string()))
            .cloned())
    }

    fn put_run(&mut self, row: &RunRow) -> Result<()> {
        let key = (row.rec.project.clone(), row.rec.run_id.clone());
        self.state.runs.insert(key, row.clone());
        Ok(())
    }

    fn delete_run(&mut self, project: &str, run_id: &str) -> Result<()> {
        self.state
            .runs
            .remove(&(project.to_string(), run_id.to_string()));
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

    fn runs_finished_before(&self, ms: u64) -> Result<Vec<(String, String)>> {
        Ok((self.state.runs.iter())
            .filter(|(_, r)| r.finished_ms.is_some_and(|t| t < ms))
            .map(|(k, _)| k.clone())
            .collect())
    }

    fn key(&self, project: &str, run_id: &str) -> Result<Option<KeyRow>> {
        Ok(self
            .state
            .keys
            .get(&(project.to_string(), run_id.to_string()))
            .cloned())
    }

    fn put_key(&mut self, project: &str, run_id: &str, key: &KeyRow) -> Result<()> {
        let id = (project.to_string(), run_id.to_string());
        self.state.keys.insert(id, key.clone());
        Ok(())
    }

    fn keys_closed_before(&self, ms: u64) -> Result<Vec<(String, String)>> {
        Ok((self.state.keys.iter())
            .filter(|(_, k)| k.closed_at_ms.is_some_and(|t| t < ms))
            .map(|(k, _)| k.clone())
            .collect())
    }

    fn write_event(&mut self, event: &Event) -> Result<()> {
        self.state.events.insert(event.seq, event.clone());
        while self.state.events.len() > self.event_window {
            self.state.events.pop_first();
        }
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
        self.state
            .docs
            .insert((doc, id.to_string()), text.to_string());
        Ok(())
    }

    fn doc_del(&mut self, doc: Doc, id: &str) -> Result<bool> {
        Ok(self.state.docs.remove(&(doc, id.to_string())).is_some())
    }

    fn write_start(&mut self, n: u64, at_ms: u64) -> Result<()> {
        let keep_from = at_ms.saturating_sub(START_KEEP_MS);
        self.state.starts.retain(|(_, at)| *at >= keep_from);
        self.state.starts.push((n, at_ms));
        Ok(())
    }

    fn starts_since(&self, ms: u64) -> Result<u32> {
        Ok(self.state.starts.iter().filter(|(_, at)| *at >= ms).count() as u32)
    }
}
