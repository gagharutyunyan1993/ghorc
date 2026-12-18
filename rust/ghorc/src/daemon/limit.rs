//! The wait for a usage limit (protocol 4.5): when it resets, the menu of the limit screen, and
//! the one line typed after the reset. The record stands in the session row, so that a restart of
//! the service neither forgets the wait nor types the line twice.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use windows_sys::Win32::Foundation::SYSTEMTIME;
use windows_sys::Win32::System::SystemInformation::{GetLocalTime, GetSystemTime};

use super::check::{now_ms, rfc3339};
use super::core::{Core, Executor};
use super::nudge::{self, Herdr, Nudge, Prompted};
use super::screen::{self, Act};
use super::store::*;
use crate::proto::*;

const MIN_MS: u64 = 60_000;
const HOUR_MS: u64 = 60 * MIN_MS;
const DAY_MS: u64 = 24 * HOUR_MS;
/// A reset is waited for this long at least.
const LEAST_MS: u64 = 15 * MIN_MS;
/// A later reset is only told: nothing is typed for it.
const MOST_MS: u64 = DAY_MS;
/// After the reset and before the line: clocks differ.
const GRACE_MS: u64 = 2 * MIN_MS;
/// A time of day this much before the limit is the one that has just passed.
const JUST_PASSED_MS: u64 = 30 * MIN_MS;
const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];

/// The limit that stopped a session, as the session row keeps it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LimitRow {
    /// When the turn ended.
    pub hit_ms: u64,
    /// When the limit resets.
    pub until_ms: u64,
    pub kind: LimitKind,
    pub source: ResetSource,
    pub state: LimitState,
    /// Enter went to the menu: never twice.
    #[serde(default)]
    pub pressed: bool,
    /// The keys it would press while `screen_act` is off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub would: Option<String>,
}

impl LimitRow {
    fn far(&self) -> bool {
        self.until_ms.saturating_sub(self.hit_ms) > MOST_MS
    }

    pub(super) fn view(&self) -> LimitInfo {
        LimitInfo {
            until: rfc3339(self.until_ms),
            kind: self.kind,
            source: self.source,
            state: self.state,
            would: self.would.clone(),
        }
    }

    /// What the alarm `session_limited` says; `None`: the session goes on.
    pub(super) fn alarm(&self) -> Option<String> {
        let until = rfc3339(self.until_ms);
        match self.state {
            LimitState::Resumed => None,
            LimitState::Unconfirmed => Some(
                "the line after the usage limit may not have gone: it is not typed again".into(),
            ),
            _ if self.far() => Some(format!(
                "the usage limit resets {until}, over 24 h away: nothing is typed"
            )),
            _ => Some(format!("a usage limit: the session waits until {until}")),
        }
    }
}

/// `8:40am`, `3pm` or `21:00`, as milliseconds after midnight.
fn time_of_day(word: &str) -> Option<u64> {
    let (digits, half) = match (word.strip_suffix("am"), word.strip_suffix("pm")) {
        (Some(d), _) => (d, Some(0)),
        (_, Some(d)) => (d, Some(12)),
        _ => (word, None),
    };
    let (hour, min) = match digits.split_once(':') {
        Some((h, m)) if m.len() == 2 => (h, Some(m)),
        Some(_) => return None,
        None => (digits, None),
    };
    // A bare number is the day of a month.
    if half.is_none() && min.is_none() {
        return None;
    }
    let hour: u64 = hour.parse().ok()?;
    let min: u64 = min.map_or(Some(0), |m| m.parse().ok())?;
    let hour = match half {
        Some(add) if (1..=12).contains(&hour) => hour % 12 + add,
        Some(_) => return None,
        None => hour,
    };
    (hour < 24 && min < 60).then(|| hour * HOUR_MS + min * MIN_MS)
}

/// Midnight of a day of the local calendar, in the year that does not put it in the past.
fn date(base: u64, month: usize, day: u32) -> Option<u64> {
    let year: u32 = rfc3339(base).get(..4)?.parse().ok()?;
    let at = |y| parse_rfc3339(&format!("{y:04}-{month:02}-{day:02}T00:00:00.000Z"));
    let this = at(year)?;
    if this + 2 * DAY_MS < base {
        at(year + 1)
    } else {
        Some(this)
    }
}

/// The time a line names after `resets`, as Unix milliseconds. `offset_ms` is the local time of
/// the machine less UTC; a zone other than UTC is taken for the local one.
fn reset_time(line: &str, base_ms: u64, offset_ms: i64) -> Option<u64> {
    let low = line.to_lowercase();
    let (_, rest) = low.rsplit_once("resets ")?;
    let offset = if rest.contains("(utc)") { 0 } else { offset_ms };
    let base = base_ms.saturating_add_signed(offset);
    let (mut month, mut day, mut ahead) = (None, None, 0);
    for word in rest.split([' ', ',']).map(|w| w.trim_end_matches('.')) {
        if let Some(time) = time_of_day(word) {
            let at = match (month, day) {
                (Some(m), Some(d)) => date(base, m, d)? + time,
                _ => {
                    let at = base - base % DAY_MS + ahead + time;
                    let past = ahead == 0 && at + JUST_PASSED_MS < base;
                    if past { at + DAY_MS } else { at }
                }
            };
            return Some(at.saturating_add_signed(-offset));
        }
        match word {
            "" | "at" => {}
            "tomorrow" => ahead = DAY_MS,
            _ if month.is_none() => {
                month = Some(MONTHS.iter().position(|m| word.starts_with(m))? + 1);
            }
            _ => day = Some(word.parse().ok().filter(|d| (1..=31).contains(d))?),
        }
    }
    None
}

/// The line of the screen that names the reset, one about a limit before any other.
fn reset_line(screen: &str) -> Option<&str> {
    let named = |l: &&str| l.to_lowercase().contains("resets ");
    let about = |l: &&str| named(l) && l.to_lowercase().contains("limit");
    let lines = || screen.lines().rev();
    lines().find(about).or_else(|| lines().find(named))
}

/// The record of a limit that ended a turn at `hit_ms`; `menu`: the limit screen is shown.
pub(super) fn new_limit(screen: &str, menu: bool, hit_ms: u64, offset_ms: i64) -> LimitRow {
    let line = reset_line(screen);
    let about = line
        .unwrap_or(if menu { screen } else { "" })
        .to_lowercase();
    let kind = if about.contains("weekly") {
        LimitKind::Weekly
    } else if about.contains("session limit") || about.contains("5-hour") {
        LimitKind::FiveHour
    } else {
        LimitKind::Unknown
    };
    let (until_ms, source) = match line.and_then(|l| reset_time(l, hit_ms, offset_ms)) {
        Some(at) => (at.max(hit_ms + LEAST_MS), ResetSource::Screen),
        None => {
            let weekly = kind == LimitKind::Weekly;
            let wait = if weekly { 6 * HOUR_MS } else { HOUR_MS };
            let source = if menu {
                ResetSource::Guess
            } else {
                ResetSource::Hook
            };
            (hit_ms + wait, source)
        }
    };
    LimitRow {
        hit_ms,
        until_ms,
        kind,
        source,
        state: LimitState::Waiting,
        pressed: false,
        would: None,
    }
}

/// The local time of the machine less UTC.
pub(super) fn utc_offset_ms() -> i64 {
    let ms = |t: SYSTEMTIME| {
        parse_rfc3339(&format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:00.000Z",
            t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute
        ))
    };
    // SAFETY: an all-zero SYSTEMTIME is valid, and each call only fills the one it is given.
    let (local, utc) = unsafe {
        let mut local: SYSTEMTIME = std::mem::zeroed();
        let mut utc: SYSTEMTIME = std::mem::zeroed();
        GetLocalTime(&mut local);
        GetSystemTime(&mut utc);
        (local, utc)
    };
    let (Some(local), Some(utc)) = (ms(local), ms(utc)) else {
        return 0;
    };
    // The two calls may fall on both sides of a minute: zones are whole quarters.
    let quarter = 15 * MIN_MS as i64;
    (local as i64 - utc as i64 + quarter / 2).div_euclid(quarter) * quarter
}

impl<S: Store, E: Executor> Core<S, E> {
    /// Changes the limit record of a session while it is still the one of `hit_ms`. `false`: the
    /// session has moved on or the store failed, so no key may follow.
    pub(super) fn limit_set(
        &mut self,
        session_id: &str,
        hit_ms: u64,
        change: impl FnOnce(&mut LimitRow),
    ) -> bool {
        let Ok(Some(mut row)) = self.store.session(session_id) else {
            return false;
        };
        let Some(limit) = row.limit.as_mut().filter(|l| l.hit_ms == hit_ms) else {
            return false;
        };
        change(limit);
        self.store.atomic(|s| s.put_session(&row)).is_ok()
    }

    fn limit_start(&mut self, session_id: &str, limit: &LimitRow) -> bool {
        let Ok(Some(mut row)) = self.store.session(session_id) else {
            return false;
        };
        row.limit = Some(limit.clone());
        self.store.atomic(|s| s.put_session(&row)).is_ok()
    }
}

/// What a step works with.
pub(super) struct Io<'a> {
    pub herdr: &'a dyn Herdr,
    pub prompted: &'a Prompted<'a>,
    pub pause: &'a dyn Fn(),
    pub log: &'a dyn Fn(&str),
}

/// What a step came to.
#[derive(Debug, Default)]
pub(super) struct Done {
    /// A key or text went into the pane.
    pub typed: bool,
    /// Why nothing was done: logged once while it lasts.
    pub why: Option<String>,
}

fn waits(why: impl Into<String>) -> Done {
    Done {
        typed: false,
        why: Some(why.into()),
    }
}

/// One look at a lead that a limit has stopped.
pub(super) fn step<S: Store, E: Executor>(
    core: &Mutex<Core<S, E>>,
    io: &Io,
    n: &Nudge,
    offset_ms: i64,
) -> Done {
    let lock = || core.lock().unwrap_or_else(|e| e.into_inner());
    let (id, pane) = (n.session_id.as_str(), n.pane.as_str());
    if pane.starts_with('-') {
        return waits("not a pane id");
    }
    let (row, screen_act) = {
        let core = lock();
        (core.store.session(id), core.screen.screen_act)
    };
    let Ok(Some(row)) = row else {
        return Done::default();
    };
    match &row.limit {
        // Only a step sets it and it ends it too: one found so is from before a restart.
        Some(l) if l.state == LimitState::Resuming => {
            lock().limit_set(id, l.hit_ms, |l| l.state = LimitState::Unconfirmed);
            return waits("the service stopped while it typed: the line is not typed again");
        }
        Some(l) if l.state != LimitState::Waiting => return Done::default(),
        _ => {}
    }
    let seen = match nudge::look(io.herdr, pane) {
        Ok(seen) => seen,
        Err(e) => return waits(e),
    };
    if seen.session.as_deref() != Some(id) {
        return waits("the pane shows another session");
    }
    let text = match screen::read(io.herdr, pane) {
        Ok(text) => text,
        Err(e) => return waits(e),
    };
    let menu = screen::classify(&text).filter(|s| s.act == Act::Limit);
    let limit = match row.limit {
        Some(limit) => limit,
        None => {
            let limit = new_limit(&text, menu.is_some(), row.last_ms, offset_ms);
            if !lock().limit_start(id, &limit) {
                return Done::default();
            }
            let until = rfc3339(limit.until_ms);
            (io.log)(&format!("limit of {id} pane {pane}: waits until {until}"));
            limit
        }
    };
    let hit = limit.hit_ms;
    if limit.far() {
        return Done::default();
    }
    // `screen_act` is off: what it would do is logged once and stands in `status`.
    let would = |what: &str| {
        if limit.would.as_deref() != Some(what) {
            lock().limit_set(id, hit, |l| l.would = Some(what.to_string()));
            (io.log)(&format!(
                "limit of {id} pane {pane}: screen_act is off, would {what}"
            ));
        }
        Done::default()
    };
    if let Some(menu) = menu {
        if limit.pressed || !menu.on_pick {
            return waits("the limit menu is on the screen");
        }
        if !screen_act {
            return would("press enter");
        }
        // Written before the key: a restart must not press again.
        if !lock().limit_set(id, hit, |l| l.pressed = true) {
            return Done::default();
        }
        return match io.herdr.call(&["pane", "send-keys", pane, "enter"]) {
            Ok(_) => {
                (io.log)(&format!(
                    "limit of {id} pane {pane}: pressed enter on the menu"
                ));
                Done {
                    typed: true,
                    why: None,
                }
            }
            Err(e) => waits(e),
        };
    }
    if now_ms() < limit.until_ms.saturating_add(GRACE_MS) {
        return Done::default();
    }
    if !screen_act {
        return would("type the continue line");
    }
    // A draft of the owner, or a menu nothing here knows.
    if nudge::input_line(&text) != Some("") {
        return waits("the input of the pane is not empty");
    }
    if let Err(e) = seen.idle() {
        return waits(e);
    }
    if !lock().limit_set(id, hit, |l| l.state = LimitState::Resuming) {
        return Done::default();
    }
    let mut typed = false;
    let sent = nudge::send(io.herdr, n, io.prompted, io.pause, &mut || {
        typed = true;
        if let Err(e) = lock().nudged(now_ms(), id, n.count) {
            (io.log)(&format!("nudge: {e}"));
        }
    });
    let state = match (&sent, typed) {
        (Ok(_), _) => LimitState::Resumed,
        (Err(_), true) => LimitState::Unconfirmed,
        (Err(_), false) => LimitState::Waiting,
    };
    // The report of the new turn may have cleared the record already.
    lock().limit_set(id, hit, |l| {
        l.state = state;
        l.would = None;
    });
    if typed {
        (io.log)(&format!("limit of {id} pane {pane}: {state:?}"));
    }
    Done {
        typed,
        why: sent.err(),
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::collections::BTreeMap;

    use super::*;
    use crate::daemon::core::{CoreOptions, NoHost};
    use crate::daemon::nudge::tests::{Fake, Idle, row, shown};
    use crate::daemon::screen::tests::LIMIT;
    use crate::daemon::store_memory::MemoryStore;

    fn at(text: &str) -> u64 {
        parse_rfc3339(&format!("{text}.000Z")).unwrap()
    }

    #[test]
    fn the_reset_time_of_a_line() {
        let base = at("2026-07-10T06:00:00");
        let got = |line: &str, offset_h: i64| {
            reset_time(line, base, offset_h * HOUR_MS as i64).map(rfc3339)
        };
        let utc = |text: &str| Some(format!("{text}.000Z"));
        let cases = [
            ("resets 8:40am", 0, utc("2026-07-10T08:40:00")),
            ("limit \u{b7} resets 12am.", 0, utc("2026-07-11T00:00:00")),
            ("resets 12pm", 0, utc("2026-07-10T12:00:00")),
            // Local time three hours ahead of UTC.
            ("resets 11am", 3, utc("2026-07-10T08:00:00")),
            ("resets 11am (UTC)", 3, utc("2026-07-10T11:00:00")),
            // Passed a little ago: today; long ago: tomorrow.
            ("resets 5:45am", 0, utc("2026-07-10T05:45:00")),
            ("resets 5am", 0, utc("2026-07-11T05:00:00")),
            ("resets tomorrow at 3pm", 0, utc("2026-07-11T15:00:00")),
            (
                "Resets Jul 12 at 11pm (America/Los_Angeles)",
                0,
                utc("2026-07-12T23:00:00"),
            ),
            ("resets Feb 22 at 9:30am", 0, utc("2027-02-22T09:30:00")),
            ("resets in 3 hours", 0, None),
            ("resets 13pm", 0, None),
            ("no time here", 0, None),
        ];
        for (line, offset, want) in cases {
            assert_eq!(got(line, offset), want, "{line}");
        }
    }

    #[test]
    fn the_wait_stays_within_its_bounds() {
        let base = at("2026-07-10T06:00:00");
        let limit = |screen: &str, menu| new_limit(screen, menu, base, 0);
        let soon = limit("You've hit your session limit \u{b7} resets 6:05am", true);
        assert_eq!(soon.until_ms, base + LEAST_MS);
        assert_eq!(
            (soon.kind, soon.source),
            (LimitKind::FiveHour, ResetSource::Screen)
        );
        assert!(!soon.far());
        let week = limit("weekly limit reached, resets Jul 13 at 9am", false);
        assert_eq!(week.kind, LimitKind::Weekly);
        assert!(week.far() && week.alarm().unwrap().contains("over 24 h"));
        let blind = limit("Stop and wait", true);
        assert_eq!(
            (blind.until_ms, blind.source),
            (base + HOUR_MS, ResetSource::Guess)
        );
        let none = limit("", false);
        assert_eq!(
            (none.until_ms, none.source),
            (base + HOUR_MS, ResetSource::Hook)
        );
        let offset = utc_offset_ms();
        assert!(offset.abs() <= 14 * HOUR_MS as i64 && offset % (15 * MIN_MS as i64) == 0);
    }

    /// A core with a lead `s1` of pane `p` that a limit stopped 11 minutes ago.
    struct Lead {
        core: Mutex<Core<MemoryStore, Idle>>,
        fake: Fake,
        said: RefCell<BTreeMap<String, String>>,
        logged: RefCell<Vec<String>>,
    }

    const CONTINUE_ENTER: &str = "pane send-keys p enter";

    impl Lead {
        fn new(screen: &str) -> Lead {
            let host = Box::new(NoHost);
            let opts = CoreOptions::default();
            let mut core =
                Core::new(MemoryStore::new("e", 64), Idle, host, opts, now_ms()).unwrap();
            let mut lead = row("s1", SessionStatus::Error, 0);
            lead.info.pane = Some("p".into());
            lead.info.hook_event = Some("StopFailure".into());
            lead.info.message = Some("rate_limit".into());
            lead.last_ms = now_ms() - 11 * MIN_MS;
            core.store.atomic(|s| s.put_session(&lead)).unwrap();
            let fake = Fake::of(vec![shown("idle")]);
            *fake.screen.borrow_mut() = screen.to_string();
            Lead {
                core: Mutex::new(core),
                fake,
                said: RefCell::default(),
                logged: RefCell::default(),
            }
        }

        fn round(&self) {
            nudge::pass(
                &self.core,
                &self.fake,
                &|| {},
                &mut self.said.borrow_mut(),
                &|m| self.logged.borrow_mut().push(m.into()),
            );
        }

        fn row(&self) -> SessionRow {
            let core = self.core.lock().unwrap();
            core.store.session("s1").unwrap().unwrap()
        }

        fn limit(&self) -> LimitRow {
            self.row().limit.unwrap()
        }

        /// The reset has come.
        fn reset(&self, screen: &str) {
            *self.fake.screen.borrow_mut() = screen.to_string();
            let mut core = self.core.lock().unwrap();
            let mut lead = core.store.session("s1").unwrap().unwrap();
            lead.limit.as_mut().unwrap().until_ms = now_ms() - GRACE_MS;
            core.store.atomic(|s| s.put_session(&lead)).unwrap();
        }
    }

    const EMPTY: &str = "You've hit your session limit\n\u{2500}\u{2500}\n\u{276f}\u{a0}\n";

    #[test]
    fn enter_once_on_the_menu_then_the_line_once_after_the_reset() {
        let lead = Lead::new(LIMIT);
        lead.round();
        lead.round();
        assert_eq!(lead.fake.typed(), [CONTINUE_ENTER]);
        let limit = lead.limit();
        assert_eq!(limit.state, LimitState::Waiting);
        assert!(limit.pressed);
        // The reset has not come: an empty input gets nothing.
        *lead.fake.screen.borrow_mut() = EMPTY.into();
        lead.round();
        assert_eq!(lead.fake.typed(), [CONTINUE_ENTER]);
        lead.reset(EMPTY);
        lead.round();
        lead.round();
        let typed = lead.fake.typed();
        assert_eq!(typed.len(), 3, "{typed:?}");
        assert!(typed[1].starts_with("pane send-text p "), "{typed:?}");
        assert_eq!(lead.limit().state, LimitState::Resumed);
        // Waiting for a limit costs no nudge.
        assert_eq!(lead.row().nudges, 0);
        assert!(lead.row().info.nudged_at.is_some());
    }

    #[test]
    fn nothing_is_typed_over_a_draft_or_a_menu() {
        for screen in [
            "\u{276f} half a thought\n",
            "Do you want to proceed?\n\u{276f} 1. Yes\n",
            "",
        ] {
            let lead = Lead::new(EMPTY);
            lead.round();
            lead.reset(screen);
            lead.round();
            assert!(lead.fake.typed().is_empty(), "{screen}");
            assert_eq!(lead.limit().state, LimitState::Waiting);
        }
    }

    #[test]
    fn a_reset_over_a_day_away_gets_no_key() {
        let lead = Lead::new(LIMIT);
        let hit = lead.row().last_ms;
        let mut far = new_limit(LIMIT, true, hit, 0);
        far.until_ms = hit + MOST_MS + 1;
        assert!(lead.core.lock().unwrap().limit_start("s1", &far));
        lead.round();
        lead.reset(EMPTY);
        // `reset` puts the time into the past: the far one again.
        (lead.core.lock().unwrap()).limit_set("s1", hit, |l| l.until_ms = far.until_ms);
        lead.round();
        assert!(lead.fake.typed().is_empty());
    }

    #[test]
    fn with_screen_act_off_it_only_says_what_it_would_do() {
        let lead = Lead::new(LIMIT);
        lead.core.lock().unwrap().screen.screen_act = false;
        lead.round();
        lead.round();
        assert!(lead.fake.typed().is_empty());
        assert_eq!(lead.limit().would.as_deref(), Some("press enter"));
        lead.reset(EMPTY);
        lead.round();
        assert!(lead.fake.typed().is_empty());
        assert_eq!(
            lead.limit().would.as_deref(),
            Some("type the continue line")
        );
        let logged = lead.logged.borrow();
        let would = logged.iter().filter(|m| m.contains("would press enter"));
        assert_eq!(would.count(), 1, "{logged:?}");
    }

    #[test]
    fn a_restart_while_it_typed_types_nothing_again() {
        let lead = Lead::new(EMPTY);
        lead.round();
        lead.reset(EMPTY);
        let hit = lead.limit().hit_ms;
        (lead.core.lock().unwrap()).limit_set("s1", hit, |l| l.state = LimitState::Resuming);
        lead.round();
        lead.round();
        assert!(lead.fake.typed().is_empty());
        assert_eq!(lead.limit().state, LimitState::Unconfirmed);
    }

    #[test]
    fn a_line_without_its_enter_is_unconfirmed() {
        let lead = Lead::new(EMPTY);
        lead.round();
        lead.reset(EMPTY);
        *lead.fake.broken.borrow_mut() = Some("pane send-keys");
        lead.round();
        *lead.fake.broken.borrow_mut() = None;
        lead.round();
        assert_eq!(lead.fake.typed().len(), 1, "the text only");
        assert_eq!(lead.limit().state, LimitState::Unconfirmed);
    }
}
