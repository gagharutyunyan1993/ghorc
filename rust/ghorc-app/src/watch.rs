//! The watchdog of the page (window-plan.md, section 2): the renderer of WebView2 may die and leave the
//! tray icon frozen. No `rpc` for 30 s means reload; after two reloads in vain, a new window.
use std::sync::Mutex;
use std::time::{Duration, Instant};

const SILENT: Duration = Duration::from_secs(30);
/// A longer gap between two checks is the machine asleep, not the page.
const ASLEEP: Duration = Duration::from_secs(10);
const RELOADS: u32 = 2;
/// From this many new windows in a row without an `rpc` on, the wait doubles, up to `SILENT_MAX`.
const BACK_OFF_AFTER: u32 = 3;
const SILENT_MAX: Duration = Duration::from_secs(300);

#[derive(Debug, PartialEq)]
pub enum Action {
    Wait,
    Reload,
    Recreate,
}

struct State {
    /// The last `rpc`, or the last action of the watchdog.
    since: Instant,
    checked: Instant,
    reloads: u32,
    /// New windows in a row without an `rpc`.
    replaced: u32,
    /// No `rpc` yet since the start or the last action.
    waiting: bool,
}

pub struct Watch(Mutex<State>);

impl Watch {
    pub fn new(now: Instant) -> Watch {
        Watch(Mutex::new(State {
            since: now,
            checked: now,
            reloads: 0,
            replaced: 0,
            waiting: true,
        }))
    }

    /// An `rpc` arrived. True for the first one of a fresh or reloaded page.
    pub fn seen(&self, now: Instant) -> bool {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.since = now;
        state.reloads = 0;
        state.replaced = 0;
        std::mem::replace(&mut state.waiting, false)
    }

    pub fn check(&self, now: Instant) -> Action {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if now.saturating_duration_since(state.checked) > ASLEEP {
            state.since = now;
        }
        state.checked = now;
        let doubled = (state.replaced + 1).saturating_sub(BACK_OFF_AFTER).min(4);
        if now.saturating_duration_since(state.since) <= SILENT_MAX.min(SILENT * (1 << doubled)) {
            return Action::Wait;
        }
        state.since = now;
        state.waiting = true;
        if state.reloads < RELOADS {
            state.reloads += 1;
            Action::Reload
        } else {
            state.reloads = 0;
            state.replaced = state.replaced.saturating_add(1);
            Action::Recreate
        }
    }
}
