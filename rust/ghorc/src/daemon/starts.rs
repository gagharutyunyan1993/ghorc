//! Sessions that start and take no work (protocol 4.15): a new worker that in 5 minutes has had
//! no prompt, no tool and no report. Three of one project in half an hour ring `starts_idle`;
//! the first new session that takes work ends it. The service only tells.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use super::core::{Core, Executor};
use super::report::worker_name;
use super::store::*;
use crate::proto::*;

/// A new worker has this long to take work.
const IDLE_MS: u64 = 5 * 60_000;
/// The 5 minutes of a session that waits for something known start over, written this rarely.
const DEFER_MS: u64 = 30_000;
/// Starts older than this are forgotten.
const WINDOW_MS: u64 = 30 * 60_000;
/// Empty starts closer than this count as one.
const APART_MS: u64 = 2 * 60_000;
const MANY: usize = 3;
const KEPT: usize = 16;

/// The empty starts of one project.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct IdleStarts {
    /// When each began, and whose it is.
    pub starts: Vec<(u64, String)>,
    /// Since when `starts_idle` burns.
    pub since_ms: Option<u64>,
}

impl IdleStarts {
    /// The starts that are apart enough to be counted.
    pub(super) fn apart(&self) -> usize {
        let mut moments: Vec<u64> = self.starts.iter().map(|s| s.0).collect();
        moments.sort_unstable();
        let mut last = None;
        moments.retain(|&at| {
            let counted = last.is_none_or(|l| at >= l + APART_MS);
            if counted {
                last = Some(at);
            }
            counted
        });
        moments.len()
    }
}

/// The project of a new worker session that is to be watched.
pub(super) fn watched(a: &SessionArgs) -> Option<&str> {
    let title = a.title.as_deref();
    worker_name(title, a.pane.as_deref(), a.terminal.as_deref())?;
    a.project.as_deref()
}

fn took_work(row: &SessionRow) -> bool {
    row.prompt_ms.is_some()
        || row.reported_ms.is_some()
        || row.info.status == SessionStatus::Working
}

impl<S: Store, E: Executor> Core<S, E> {
    /// One look at the sessions that have not taken work yet.
    pub(super) fn watch_starts(&mut self, now: u64) -> Result<()> {
        let holds = self.store.holds()?;
        let sessions = self.store.sessions()?;
        let held = holds.limited(now);
        let dialogs: BTreeSet<String> = (self.dialog_alarms(now).into_iter())
            .map(|(pane, _, _)| pane)
            .collect();
        let mut taken = BTreeSet::new();
        let mut empty = Vec::new();
        let mut changed = Vec::new();
        for row in &sessions {
            let Some(project) = row.info.project.as_deref() else {
                continue;
            };
            let id = &row.info.session_id;
            let listed = (holds.idle_starts.get(project))
                .is_some_and(|p| p.starts.iter().any(|s| s.1 == *id));
            let Some(at) = row.idle_since_ms else {
                if listed && took_work(row) {
                    taken.insert(project.to_string());
                }
                continue;
            };
            let mut row = row.clone();
            if took_work(&row) {
                taken.insert(project.to_string());
                row.idle_since_ms = None;
            } else if row.lost {
                row.idle_since_ms = None;
            } else if held
                || row.info.status == SessionStatus::WaitingPermission
                || row.info.pane.as_ref().is_some_and(|p| dialogs.contains(p))
            {
                if now.saturating_sub(at) < DEFER_MS {
                    continue;
                }
                row.idle_since_ms = Some(now);
            } else if now.saturating_sub(at) >= IDLE_MS {
                empty.push((project.to_string(), at, id.clone()));
                row.idle_since_ms = None;
            } else {
                continue;
            }
            changed.push(row);
        }
        let mut next: BTreeMap<String, IdleStarts> = holds.idle_starts.clone();
        next.retain(|project, _| !taken.contains(project));
        for (project, at, id) in empty {
            let list = &mut next.entry(project).or_default().starts;
            if list.len() >= KEPT {
                list.remove(0);
            }
            list.push((at, id));
        }
        next.retain(|_, p| {
            p.starts.iter_mut().for_each(|s| s.0 = s.0.min(now));
            p.starts.retain(|s| now.saturating_sub(s.0) < WINDOW_MS);
            if p.since_ms.is_none() && !held && p.apart() >= MANY {
                p.since_ms = Some(now);
            }
            !p.starts.is_empty()
        });
        if changed.is_empty() && next == holds.idle_starts {
            return Ok(());
        }
        self.store.atomic(|s| {
            for row in &changed {
                s.put_session(row)?;
            }
            let mut holds = s.holds()?;
            holds.idle_starts = next;
            s.put_holds(&holds)
        })
    }
}
