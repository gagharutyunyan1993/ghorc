//! The wait for a usage limit (protocol 4.5): when it resets, the menu of the limit screen, and
//! the one line typed after the reset. The record stands in the session row, so that a restart of
//! the service neither forgets the wait nor types the line twice.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use windows_sys::Win32::Foundation::SYSTEMTIME;
use windows_sys::Win32::System::SystemInformation::{GetLocalTime, GetSystemTime};

use super::check::{now_ms, rfc3339};
use super::core::{Core, Executor};
use super::dialog;
use super::nudge::{self, Herdr, Nudge, Prompted};
use super::screen::{self, Act};
use super::store::*;
use crate::proto::*;

const MIN_MS: u64 = 60_000;
const HOUR_MS: u64 = 60 * MIN_MS;
const DAY_MS: u64 = 24 * HOUR_MS;
/// A reset is waited for this long at least.
const LEAST_MS: u64 = 15 * MIN_MS;
/// Lines in a row after a reset the screen does not name; then the limit is only told.
const BLIND_RUNS: u32 = 3;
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
    /// `BLIND_RUNS` lines in a row have not ended the limit: nothing more is typed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub spent: bool,
    /// Its reading of the screen is the limit of the machine already (section 4.12): a row is
    /// read once, so that an old one does not undo a newer reading or a `clear`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub told: bool,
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
            _ if self.spent => Some(format!(
                "a usage limit again after {BLIND_RUNS} continuations in a row with no reset time on the screen: nothing is typed"
            )),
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
/// `runs`: the lines in a row already typed after a reset the screen did not name: each doubles
/// the next wait.
pub(super) fn new_limit(
    screen: &str,
    menu: bool,
    hit_ms: u64,
    offset_ms: i64,
    runs: u32,
) -> LimitRow {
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
            let first = if weekly { 6 * HOUR_MS } else { HOUR_MS };
            let wait = first << runs.min(BLIND_RUNS - 1);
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
        spent: source != ResetSource::Screen && runs >= BLIND_RUNS,
        told: false,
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

    /// One more line typed after a reset the screen did not name. Its own field of the session:
    /// the report of the new turn drops the record of the limit.
    fn limit_ran(&mut self, session_id: &str) -> Result<()> {
        let Ok(Some(mut row)) = self.store.session(session_id) else {
            return Ok(());
        };
        row.limit_runs += 1;
        self.store.atomic(|s| s.put_session(&row))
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
            let shown = menu.is_some();
            let limit = new_limit(&text, shown, row.last_ms, offset_ms, row.limit_runs);
            if !lock().limit_start(id, &limit) {
                return Done::default();
            }
            let until = rfc3339(limit.until_ms);
            (io.log)(&format!("limit of {id} pane {pane}: waits until {until}"));
            limit
        }
    };
    let hit = limit.hit_ms;
    // The limit of the subscription, for the runs that use it: read on the screen.
    if (menu.is_some() || limit.source == ResetSource::Screen) && !limit.told {
        let mut core = lock();
        // One whose reset has passed lifts no newer one.
        if limit.until_ms > now_ms()
            && let Err(e) = core.screen_limit(limit.until_ms)
        {
            (io.log)(&format!("limit of {id}: {e}"));
        } else {
            core.limit_set(id, hit, |l| l.told = true);
        }
    }
    if limit.far() || limit.spent {
        return Done::default();
    }
    // `screen_act` is off, or herdr is not verified: what it would do is logged once and stands
    // in `status`.
    let would = |what: &str| {
        if limit.would.as_deref() != Some(what) {
            lock().limit_set(id, hit, |l| l.would = Some(what.to_string()));
            let why = match lock().screen.screen_act {
                true => "herdr is not verified",
                false => "screen_act is off",
            };
            (io.log)(&format!("limit of {id} pane {pane}: {why}, would {what}"));
        }
        Done::default()
    };
    if let Some(menu) = menu {
        if limit.pressed || !menu.on_pick {
            return waits("the limit menu is on the screen");
        }
        if !lock().may_press() {
            return would("press enter");
        }
        if !dialog::settled(io.herdr, pane, io.pause, &menu) {
            return waits("the limit menu changed between two looks: nothing entered");
        }
        // It may have gone off during the two looks.
        if !lock().may_press() {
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
    match nudge::read_input(io.herdr, pane) {
        Ok(input) if input.as_deref() == Some("") => {}
        Ok(_) => return waits("the input of the pane is not empty"),
        Err(e) => return waits(e),
    }
    if let Err(e) = seen.idle() {
        return waits(e);
    }
    // It may have gone off since this look began.
    let screen_act = || lock().screen.screen_act;
    if !screen_act() {
        return would("type the continue line");
    }
    // A limit episode lets one line in 30 minutes through; the others wait at no cost.
    let line_held = || lock().store.holds().ok()?.line_held(now_ms());
    if let Some(why) = line_held() {
        return waits(why);
    }
    if !lock().limit_set(id, hit, |l| l.state = LimitState::Resuming) {
        return Done::default();
    }
    let mut typed = false;
    let sent = nudge::send(io.herdr, n, io.prompted, io.pause, &screen_act, &mut || {
        typed = true;
        let mut core = lock();
        if let Err(e) = core.nudged(now_ms(), id, n.count) {
            (io.log)(&format!("nudge: {e}"));
        }
        if let Err(e) = core.edit_holds(|h| h.line_went(id, now_ms())) {
            (io.log)(&format!("nudge: {e}"));
        }
        if limit.source != ResetSource::Screen
            && let Err(e) = core.limit_ran(id)
        {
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
    use crate::daemon::nudge::Herdr;
    use crate::daemon::nudge::tests::{Fake, Idle, row, shown};
    use crate::daemon::screen::tests::LIMIT;
    use crate::daemon::store_memory::MemoryStore;
    use crate::daemon::store_sqlite::SqliteStore;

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
        let limit = |screen: &str, menu| new_limit(screen, menu, base, 0, 0);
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
    fn in_an_episode_one_continue_line_goes_in_thirty_minutes() {
        let lead = Lead::new(EMPTY);
        let holds = |change: &dyn Fn(&mut crate::daemon::holds::Holds)| {
            let mut core = lead.core.lock().unwrap();
            core.edit_holds(|h| change(h)).unwrap();
        };
        holds(&|h| {
            h.refusal("a", now_ms());
            h.refusal("b", now_ms());
        });
        lead.round();
        lead.reset(EMPTY);
        lead.round();
        assert_eq!(lead.fake.typed().len(), 2, "{:?}", lead.fake.typed());
        // Refused again: the session waits for a line once more.
        {
            let mut core = lead.core.lock().unwrap();
            let mut row = core.store.session("s1").unwrap().unwrap();
            row.limit.as_mut().unwrap().state = LimitState::Waiting;
            core.store.atomic(|s| s.put_session(&row)).unwrap();
        }
        lead.round();
        assert_eq!(lead.fake.typed().len(), 2, "{:?}", lead.fake.typed());
        let logged = lead.logged.borrow().join("\n");
        assert!(logged.contains("next continue line"), "{logged}");
        holds(&|h| h.line_went("s1", now_ms() - 31 * MIN_MS));
        lead.round();
        assert_eq!(lead.fake.typed().len(), 4, "{:?}", lead.fake.typed());
    }

    /// The limit the lead has read is the limit of the machine (section 4.12).
    #[test]
    fn the_limit_screen_is_the_limit_of_the_machine() {
        let lead = Lead::new(LIMIT);
        lead.round();
        let holds = lead.core.lock().unwrap().store.holds().unwrap();
        let limit = holds.limit.expect("no limit of the machine");
        assert_eq!(
            (limit.source, limit.until_ms),
            (ResetSource::Screen, lead.limit().until_ms)
        );
    }

    /// Read once: an old row does not undo a newer reading or a `clear`.
    #[test]
    fn a_limit_that_was_cleared_is_not_read_again_from_the_same_row() {
        let lead = Lead::new(LIMIT);
        lead.round();
        (lead.core.lock().unwrap())
            .edit_holds(|h| h.limit = None)
            .unwrap();
        lead.round();
        let holds = lead.core.lock().unwrap().store.holds().unwrap();
        assert_eq!(holds.limit, None);
    }

    #[test]
    fn an_unverified_herdr_gets_no_key_at_the_limit() {
        let lead = Lead::new(LIMIT);
        (lead.core.lock().unwrap())
            .herdr_version(Some("0.9.6".into()))
            .unwrap();
        lead.round();
        lead.round();
        assert!(lead.fake.typed().is_empty());
        assert_eq!(lead.limit().would.as_deref(), Some("press enter"));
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

    /// The grey prompt suggestion of Claude Code is not a draft.
    #[test]
    fn the_line_is_typed_over_a_suggestion() {
        let lead = Lead::new(EMPTY);
        lead.round();
        lead.reset(nudge::tests::SUGGESTION);
        lead.round();
        assert!(!lead.fake.typed().is_empty());
    }

    #[test]
    fn nothing_is_typed_over_pasted_text() {
        let lead = Lead::new(EMPTY);
        lead.round();
        lead.reset(nudge::tests::PASTE);
        lead.round();
        assert!(lead.fake.typed().is_empty());
        assert_eq!(lead.limit().state, LimitState::Waiting);
    }

    #[test]
    fn a_reset_over_a_day_away_gets_no_key() {
        let lead = Lead::new(LIMIT);
        let hit = lead.row().last_ms;
        let mut far = new_limit(LIMIT, true, hit, 0, 0);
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
    fn screen_act_put_off_during_a_look_stops_the_key() {
        // The enter on the menu: off between the two looks.
        let lead = Lead::new(LIMIT);
        let off = || lead.core.lock().unwrap().screen.screen_act = false;
        nudge::pass(&lead.core, &lead.fake, &off, &mut BTreeMap::new(), &|_| {});
        assert!(lead.fake.typed().is_empty(), "{:?}", lead.fake.typed());
        assert_eq!(lead.limit().would.as_deref(), Some("press enter"));
        // The continue line: off while the pane is read.
        let lead = Lead::new(EMPTY);
        lead.round();
        lead.reset(EMPTY);
        let herdr = OffOnRead(&lead);
        nudge::pass(&lead.core, &herdr, &|| {}, &mut BTreeMap::new(), &|_| {});
        assert!(lead.fake.typed().is_empty(), "{:?}", lead.fake.typed());
        assert_eq!(lead.limit().state, LimitState::Waiting);
    }

    /// A pane whose read puts `screen_act` off.
    struct OffOnRead<'a>(&'a Lead);

    impl Herdr for OffOnRead<'_> {
        fn call(&self, args: &[&str]) -> std::result::Result<String, String> {
            if args[1] == "read" {
                self.0.core.lock().unwrap().screen.screen_act = false;
            }
            self.0.fake.call(args)
        }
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

    /// What the hooks report of the lead.
    fn report(lead: &Lead, status: SessionStatus, event: &str, message: Option<&str>) {
        let args = SessionArgs {
            session_id: "s1".into(),
            cwd: "C:\\w".into(),
            project: None,
            title: None,
            pane: Some("p".into()),
            terminal: None,
            status,
            hook_event: Some(event.into()),
            message: message.map(str::to_string),
            claude_pid: None,
            claude_created_at: None,
        };
        lead.core.lock().unwrap().session(now_ms(), args).unwrap();
    }

    fn fails(lead: &Lead) {
        let why = Some("rate_limit");
        report(lead, SessionStatus::Error, "StopFailure", why);
        // Quiet long enough to be looked at.
        let mut core = lead.core.lock().unwrap();
        let mut row = core.store.session("s1").unwrap().unwrap();
        row.last_ms = now_ms() - 11 * MIN_MS;
        core.store.atomic(|s| s.put_session(&row)).unwrap();
    }

    fn alarms(lead: &Lead) -> Vec<Alert> {
        let mut core = lead.core.lock().unwrap();
        core.watch_alerts(now_ms()).unwrap();
        let all = core.store.alerts().unwrap().into_iter();
        all.filter(|a| a.kind == AlertKind::SessionLimited)
            .collect()
    }

    #[test]
    fn a_report_keeps_or_drops_the_record_of_the_limit() {
        let lead = Lead::new(EMPTY);
        lead.round();
        let why = Some("rate_limit");
        fails(&lead);
        report(&lead, SessionStatus::Idle, "Notification", None);
        assert!(lead.row().limit.is_some(), "a waiting one stays");
        let hit = lead.limit().hit_ms;
        (lead.core.lock().unwrap()).limit_set("s1", hit, |l| l.state = LimitState::Resumed);
        report(&lead, SessionStatus::Idle, "Notification", None);
        assert!(lead.row().limit.is_some(), "no new turn has failed");
        report(&lead, SessionStatus::Error, "StopFailure", why);
        assert!(lead.row().limit.is_none(), "a new limit");
        for (status, event, message) in [
            (SessionStatus::Working, "UserPromptSubmit", None),
            (SessionStatus::Error, "StopFailure", Some("server_error")),
        ] {
            fails(&lead);
            lead.round();
            assert!(lead.row().limit.is_some());
            report(&lead, status, event, message);
            assert!(lead.row().limit.is_none(), "{event}");
        }
    }

    #[test]
    fn the_alarm_burns_while_the_limit_is_not_over() {
        let lead = Lead::new(EMPTY);
        assert!(alarms(&lead).is_empty());
        lead.round();
        let got = alarms(&lead);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].id, "session_limited:s1");
        assert!(got[0].message.contains("waits until"), "{}", got[0].message);
        let hit = lead.limit().hit_ms;
        (lead.core.lock().unwrap()).limit_set("s1", hit, |l| l.state = LimitState::Resumed);
        assert!(alarms(&lead).is_empty());
    }

    /// The limit comes back after each line: the wait doubles, and the fourth one gets no key.
    #[test]
    fn without_a_reset_time_three_lines_in_a_row_then_only_the_alarm() {
        let lead = Lead::new(EMPTY);
        for (i, hours) in [1, 2, 4].into_iter().enumerate() {
            lead.round();
            let limit = lead.limit();
            assert_eq!(limit.until_ms - limit.hit_ms, hours * HOUR_MS, "{i}");
            lead.reset(EMPTY);
            lead.round();
            assert_eq!(lead.fake.typed().len(), 2 * (i + 1), "{i}");
            report(&lead, SessionStatus::Working, "UserPromptSubmit", None);
            fails(&lead);
        }
        lead.round();
        lead.reset(LIMIT);
        lead.round();
        lead.reset(EMPTY);
        lead.round();
        assert_eq!(lead.fake.typed().len(), 6);
        let got = alarms(&lead);
        assert!(got[0].message.contains("3 continuations"), "{got:?}");
        // A turn that ends well: the count starts over.
        report(&lead, SessionStatus::Idle, "Stop", None);
        assert_eq!(lead.row().limit_runs, 0);
        fails(&lead);
        lead.round();
        let limit = lead.limit();
        assert!(!limit.spent);
        assert_eq!(limit.until_ms - limit.hit_ms, HOUR_MS);
    }

    #[test]
    fn a_menu_that_changes_between_two_looks_gets_no_enter() {
        let lead = Lead::new(LIMIT);
        let looks = std::cell::Cell::new(0);
        let pause = || {
            looks.set(looks.get() + 1);
            // Between the first and the second look of `settled`.
            if looks.get() == 2 {
                *lead.fake.screen.borrow_mut() = EMPTY.into();
            }
        };
        nudge::pass(
            &lead.core,
            &lead.fake,
            &pause,
            &mut lead.said.borrow_mut(),
            &|_| {},
        );
        assert!(lead.fake.typed().is_empty(), "{:?}", lead.fake.typed());
        assert!(!lead.limit().pressed);
    }

    /// The record and the count go through `sessions.data` of the database.
    #[test]
    fn a_restart_reads_the_limit_from_the_database() {
        let dir = std::env::temp_dir().join(format!("ghorc-limit-db-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let open = || {
            let store = SqliteStore::open(&dir.join("ghorc.db"), 64, now_ms()).unwrap();
            let opts = CoreOptions::default();
            Core::new(store, Idle, Box::new(NoHost), opts, now_ms()).unwrap()
        };
        let mut lead = row("s1", SessionStatus::Error, 0);
        lead.info.pane = Some("p".into());
        lead.info.hook_event = Some("StopFailure".into());
        lead.info.message = Some("rate_limit".into());
        lead.last_ms = now_ms() - 11 * MIN_MS;
        let mut limit = new_limit("", false, lead.last_ms, 0, 2);
        limit.state = LimitState::Resuming;
        limit.until_ms = now_ms() - GRACE_MS;
        (lead.limit, lead.limit_runs) = (Some(limit), 2);
        let mut core = open();
        core.store.atomic(|s| s.put_session(&lead)).unwrap();
        drop(core);
        let core = Mutex::new(open());
        let fake = Fake::of(vec![shown("idle")]);
        *fake.screen.borrow_mut() = EMPTY.into();
        for _ in 0..2 {
            nudge::pass(&core, &fake, &|| {}, &mut BTreeMap::new(), &|_| {});
        }
        assert!(fake.typed().is_empty(), "{:?}", fake.typed());
        let row = core.lock().unwrap().store.session("s1").unwrap().unwrap();
        assert_eq!(row.limit.unwrap().state, LimitState::Unconfirmed);
        assert_eq!(row.limit_runs, 2);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
