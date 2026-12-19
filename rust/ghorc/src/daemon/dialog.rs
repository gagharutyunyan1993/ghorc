//! The dialogs of a starting session (protocol 4.9): only in a pane that `expect` has named, only
//! the dialogs of `screens.txt`, and never an answer to a permission request. What is expected
//! lives in memory: after a restart the service presses nothing.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

use serde_json::Value;

use super::check::{Reply, check_bytes, invalid, now_ms, rfc3339, to_value};
use super::core::{Core, Executor};
use super::nudge::{self, Herdr};
use super::screen::{self, Act, Shot};
use super::store::Store;
use crate::proto::*;

/// Passes that see a blocked pane with no known dialog before the alarm: a screen may be half
/// drawn.
const UNKNOWN_PASSES: u32 = 2;
/// A dialog still shown this long after its answer is told.
const STILL_MS: u64 = 5_000;
/// Looks for the cursor after `down`.
const MOVE_TRIES: u32 = 3;
/// A finished record stays this long, for `status` and its alarm.
const KEPT_MS: u64 = 3_600_000;
const KEPT: usize = 32;
const TEXT_BYTES: usize = 128;
const CWD_BYTES: usize = 1024;

/// One pane in which a session is starting.
#[derive(Debug, Clone)]
pub struct Expect {
    args: ExpectArgs,
    created_ms: u64,
    until_ms: u64,
    state: ExpectState,
    /// The last dialog seen, by its name in `screens.txt`, or `unknown`.
    dialog: Option<String>,
    /// The keys it would press while `screen_act` is off.
    would: Option<String>,
    /// What the alarm `session_dialog` says, and since when.
    alert: Option<(String, u64)>,
    /// The dialogs answered, or tried: none is answered twice.
    pressed: BTreeMap<&'static str, u64>,
    unknown: u32,
    /// Since when nothing more is done.
    done_ms: Option<u64>,
}

impl Expect {
    fn raise(&mut self, why: impl Into<String>, now: u64) {
        let why = why.into();
        let since = (self.alert.as_ref())
            .filter(|(old, _)| *old == why)
            .map_or(now, |(_, since)| *since);
        self.alert = Some((why, since));
    }

    fn kept(&self, now: u64) -> bool {
        (self.done_ms).is_none_or(|done| now.saturating_sub(done) < KEPT_MS)
    }

    fn other_session(&self, id: &str) -> bool {
        self.args.session_id.as_deref().is_some_and(|w| w != id)
    }
}

fn parts(path: &str) -> Vec<String> {
    let parts = path.split(['/', '\\']).filter(|s| !s.is_empty());
    parts.map(str::to_lowercase).collect()
}

/// The whole path, whatever its case and separators.
fn same_folder(a: &str, b: &str) -> bool {
    let a = parts(a);
    !a.is_empty() && a == parts(b)
}

fn under_roots(cwd: &str, roots: &[String]) -> bool {
    let cwd = parts(cwd);
    if cwd.iter().any(|p| p == "." || p == "..") {
        return false;
    }
    roots.iter().map(|r| parts(r)).any(|root| {
        // A root of no parts would hold every folder.
        !root.is_empty() && cwd.starts_with(&root)
    })
}

/// Why this dialog gets no key.
fn refusal(shot: &Shot, args: &ExpectArgs, settings: &ScreenSettings) -> Option<&'static str> {
    match shot.act {
        Act::Alert => return Some("this dialog is never answered"),
        Act::Trust => {
            let shown = shot.folder.as_deref();
            if !shown.is_some_and(|f| same_folder(f, &args.cwd)) {
                return Some("the folder on the screen is not the expected one");
            }
            if !under_roots(&args.cwd, &settings.trust_roots) {
                return Some("the folder is under no trust root");
            }
        }
        Act::Bypass if !settings.accept_bypass => return Some("accept_bypass is off"),
        Act::Bypass | Act::Resume | Act::Limit => {}
    }
    (!shot.on_pick && !shot.on_from).then_some("the cursor is on another option")
}

impl<S: Store, E: Executor> Core<S, E> {
    pub(super) fn expect(&mut self, now: u64, a: ExpectArgs) -> Reply<Value> {
        if a.pane.is_empty() || a.pane.starts_with('-') {
            return Err(invalid("not a pane id", "pane"));
        }
        check_bytes("pane", &a.pane, TEXT_BYTES)?;
        check_bytes("title", &a.title, TEXT_BYTES)?;
        check_bytes("cwd", &a.cwd, CWD_BYTES)?;
        if !Path::new(&a.cwd).is_absolute() {
            return Err(invalid("cwd must be an absolute path", "cwd"));
        }
        if let Some(id) = &a.session_id {
            if id.is_empty() {
                return Err(invalid("session_id must not be empty", "session_id"));
            }
            check_bytes("session_id", id, TEXT_BYTES)?;
        }
        let ttl = a.ttl_s.unwrap_or(EXPECT_TTL_S);
        if ttl == 0 || ttl > EXPECT_TTL_MAX_S {
            let why = format!("ttl_s must be from 1 to {EXPECT_TTL_MAX_S}");
            return Err(invalid(why, "ttl_s"));
        }
        // A storm of starts of one title and the quarantine (section 4.13), then the limit
        // episode (section 4.12).
        let holds = self.store.holds()?;
        let conflict = |why: String| Err(ErrorBody::new(ErrorCode::Conflict, why));
        if holds.storm.blocked.contains_key(&a.title) {
            return conflict(format!(
                "a storm of starts of {}: refused until `ghorc clear --storm`",
                clip(&a.title)
            ));
        }
        let quarantine = |until: u64| {
            conflict(format!(
                "{} was started more than 5 times in an hour: quarantine until {} (`ghorc clear --storm`)",
                clip(&a.title),
                rfc3339(until)
            ))
        };
        if let Some(until) = holds.storm.quarantined(&a.title, now) {
            return quarantine(until);
        }
        if let Some(why) = (holds.episode.as_ref()).and_then(|e| e.expect_held(&a.pane, now)) {
            return conflict(why);
        }
        let project = self.project_of(&a.title, &a.cwd)?;
        let mut refused = None;
        self.edit_holds(|h| {
            let project = project.as_deref();
            if h.storm.expect_start(&a.title, &a.pane, now, project) {
                h.expect_passed(&a.pane, now);
            } else {
                refused = h.storm.quarantined(&a.title, now);
            }
        })?;
        if let Some(until) = refused {
            self.watch_alerts(now)?;
            return quarantine(until);
        }
        self.expects.retain(|_, e| e.kept(now));
        if self.expects.len() >= KEPT && !self.expects.contains_key(&a.pane) {
            let oldest = (self.expects.iter())
                .min_by_key(|(_, e)| e.created_ms)
                .map(|(pane, _)| pane.clone());
            oldest.and_then(|pane| self.expects.remove(&pane));
        }
        let until_ms = now + ttl * 1000;
        let expect = Expect {
            args: a,
            created_ms: now,
            until_ms,
            state: ExpectState::Watching,
            dialog: None,
            would: None,
            alert: None,
            pressed: BTreeMap::new(),
            unknown: 0,
            done_ms: None,
        };
        self.expects.insert(expect.args.pane.clone(), expect);
        // The alarm of a storm rings with this start, not with the next request.
        self.watch_alerts(now)?;
        to_value(&ExpectResult {
            until: rfc3339(until_ms),
        })
    }

    /// The project of a session that is about to start: that of the last session of its name,
    /// else the project whose root holds its folder. For the lead that a quarantine tells.
    fn project_of(&self, title: &str, cwd: &str) -> super::store::Result<Option<String>> {
        let named = (self.store.sessions()?.into_iter())
            .filter(|s| s.info.title.as_deref() == Some(title))
            .max_by_key(|s| s.last_ms)
            .and_then(|s| s.info.project);
        if named.is_some() {
            return Ok(named);
        }
        let held = |root: &String| under_roots(cwd, std::slice::from_ref(root));
        Ok((self.store.projects()?.into_iter())
            .filter(|p| held(&p.root))
            .max_by_key(|p| p.root.len())
            .map(|p| p.project))
    }

    pub(super) fn has_expects(&self) -> bool {
        self.expects.values().any(|e| e.done_ms.is_none())
    }

    pub(super) fn expected(&self, pane: &str) -> bool {
        (self.expects.get(pane)).is_some_and(|e| e.done_ms.is_none())
    }

    pub(super) fn expect_infos(&self, now: u64) -> Vec<ExpectInfo> {
        (self.expects.values())
            .filter(|e| e.kept(now))
            .map(|e| ExpectInfo {
                pane: e.args.pane.clone(),
                title: e.args.title.clone(),
                state: e.state,
                dialog: e.dialog.clone(),
                would: e.would.clone(),
            })
            .collect()
    }

    /// For each alarm `session_dialog`: the pane, the message and since when.
    pub(super) fn dialog_alarms(&self, now: u64) -> Vec<(String, String, u64)> {
        (self.expects.values())
            .filter(|e| e.kept(now))
            .filter_map(|e| {
                let (why, since) = e.alert.as_ref()?;
                let message = format!("{} pane {}: {why}", e.args.title, e.args.pane);
                Some((e.args.pane.clone(), message, *since))
            })
            .collect()
    }

    /// A report of the expected session ends the alarm of its pane: the dialog is answered.
    pub(super) fn expect_reported(&mut self, pane: &str, session_id: &str) {
        if let Some(e) = self.expects.get_mut(pane)
            && !e.other_session(session_id)
        {
            e.alert = None;
        }
    }

    /// `false`: another `expect` has taken the pane, so nothing more is pressed for this one.
    fn put_expect(&mut self, e: &Expect) -> bool {
        match self.expects.get_mut(&e.args.pane) {
            Some(now) if now.created_ms == e.created_ms => {
                *now = e.clone();
                true
            }
            _ => false,
        }
    }
}

fn shot(herdr: &dyn Herdr, pane: &str) -> Option<Shot> {
    let screen = screen::read(herdr, pane).ok()?;
    screen::classify(&screen)
}

/// Two looks in a row with the cursor on the answer of the same dialog.
pub(super) fn settled(herdr: &dyn Herdr, pane: &str, pause: &dyn Fn(), first: &Shot) -> bool {
    let same = || {
        shot(herdr, pane)
            .is_some_and(|s| s.name == first.name && s.folder == first.folder && s.on_pick)
    };
    for _ in 0..MOVE_TRIES {
        pause();
        if same() {
            pause();
            return same();
        }
    }
    false
}

struct Look<'a, S: Store, E: Executor> {
    core: &'a Mutex<Core<S, E>>,
    herdr: &'a dyn Herdr,
    pause: &'a dyn Fn(),
    log: &'a dyn Fn(&str),
}

impl<S: Store, E: Executor> Look<'_, S, E> {
    fn core(&self) -> std::sync::MutexGuard<'_, Core<S, E>> {
        self.core.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// One look at an expected pane.
    fn step(&self, e: &mut Expect) {
        let now = now_ms();
        let pane = e.args.pane.clone();
        let seen = nudge::look(self.herdr, &pane);
        let blocked = seen.as_ref().is_ok_and(|s| s.blocked());
        let reported = self.core().store.sessions().ok().and_then(|all| {
            let new = |s: &&super::store::SessionRow| {
                s.info.pane.as_deref() == Some(pane.as_str()) && s.last_ms >= e.created_ms
            };
            all.iter().find(new).map(|s| s.info.session_id.clone())
        });
        let session = reported.or_else(|| seen.as_ref().ok()?.session.clone());
        if let Some(id) = &session {
            if e.other_session(id) {
                e.raise("another session has started in the pane", now);
                e.state = ExpectState::GaveUp;
                e.done_ms = Some(now);
                return;
            }
            if !blocked {
                e.state = ExpectState::Answered;
                e.alert = None;
                e.done_ms = Some(now);
                return;
            }
        }
        if now >= e.until_ms {
            if e.state == ExpectState::Watching {
                e.state = ExpectState::GaveUp;
            }
            e.done_ms = Some(now);
            return;
        }
        if !blocked {
            e.unknown = 0;
            if seen.is_ok() {
                e.alert = None;
            }
            return;
        }
        let Ok(text) = screen::read(self.herdr, &pane) else {
            return;
        };
        let Some(shot) = screen::classify(&text) else {
            e.unknown += 1;
            if e.unknown >= UNKNOWN_PASSES {
                e.dialog = Some("unknown".into());
                e.raise("dialog unknown: it waits for an answer", now);
            }
            return;
        };
        e.unknown = 0;
        e.dialog = Some(shot.name.to_string());
        let name = shot.name;
        if let Some(&at) = e.pressed.get(name) {
            if now.saturating_sub(at) >= STILL_MS {
                e.raise(format!("dialog {name}: still shown after the answer"), now);
            }
            return;
        }
        let (refused, may_press, screen_act) = {
            let core = self.core();
            (
                refusal(&shot, &e.args, &core.screen),
                core.may_press(),
                core.screen.screen_act,
            )
        };
        if let Some(why) = refused {
            e.raise(format!("dialog {name}: {why}"), now);
            return;
        }
        let down = !shot.on_pick;
        if !may_press {
            let what = if down {
                "press down, enter"
            } else {
                "press enter"
            };
            if e.would.as_deref() != Some(what) {
                e.would = Some(what.into());
                let why = match screen_act {
                    true => "herdr is not verified",
                    false => "screen_act is off",
                };
                (self.log)(&format!("dialog {name} pane {pane}: {why}, would {what}"));
            }
            return;
        }
        (e.alert, e.would) = (None, None);
        e.pressed.insert(name, now);
        // Written before the first key: nothing is pressed twice.
        if !self.core().put_expect(e) {
            return;
        }
        let key = |k: &str| self.herdr.call(&["pane", "send-keys", &pane, k]);
        if down && let Err(why) = key("down") {
            e.raise(format!("dialog {name}: {why}"), now);
            return;
        }
        if !settled(self.herdr, &pane, self.pause, &shot) {
            e.raise(
                format!("dialog {name}: the cursor is not on the answer, nothing entered"),
                now,
            );
            return;
        }
        let same_pane = nudge::look(self.herdr, &pane).is_ok_and(|s| {
            s.blocked() && s.session.as_deref().is_none_or(|id| !e.other_session(id))
        });
        if !same_pane {
            e.raise(
                format!("dialog {name}: the pane changed, nothing entered"),
                now,
            );
            return;
        }
        if let Err(why) = key("enter") {
            e.raise(format!("dialog {name}: {why}"), now);
            return;
        }
        e.state = ExpectState::Answered;
        (self.log)(&format!("dialog {name} pane {pane}: answered"));
    }
}

/// One round over the expected panes.
pub fn pass<S: Store, E: Executor>(
    core: &Mutex<Core<S, E>>,
    herdr: &dyn Herdr,
    pause: &dyn Fn(),
    log: &dyn Fn(&str),
) {
    let look = Look {
        core,
        herdr,
        pause,
        log,
    };
    let open: Vec<Expect> = (look.core().expects.values())
        .filter(|e| e.done_ms.is_none())
        .cloned()
        .collect();
    for mut e in open {
        let told = e.alert.as_ref().map(|(why, _)| why.clone());
        look.step(&mut e);
        if let Some((why, _)) = &e.alert
            && told.as_ref() != Some(why)
        {
            log(&format!("expect pane {}: {why}", e.args.pane));
        }
        look.core().put_expect(&e);
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;
    use crate::daemon::core::{CoreOptions, NoHost};
    use crate::daemon::nudge::tests::{Fake, Idle, row, shown};
    use crate::daemon::screen::tests::{BYPASS, RESUME, TRUST, TRUST_FOLDER, trust_on_yes};
    use crate::daemon::store_memory::MemoryStore;

    const DOWN: &str = "pane send-keys p down";
    const ENTER: &str = "pane send-keys p enter";

    /// The pane of a session that waits at a dialog: herdr shows no session yet.
    fn asking() -> Value {
        let mut pane = shown("blocked");
        pane["agent_session"] = Value::Null;
        pane
    }

    struct Start {
        core: Mutex<Core<MemoryStore, Idle>>,
        fake: Fake,
        logged: RefCell<Vec<String>>,
    }

    impl Start {
        /// `expect` for the folder of the real trust screen, which is under a trust root.
        fn new(screen: &str) -> Start {
            let host = Box::new(NoHost);
            let opts = CoreOptions::default();
            let mut core =
                Core::new(MemoryStore::new("e", 64), Idle, host, opts, now_ms()).unwrap();
            core.screen.trust_roots = vec![r"C:\Users\Developer\AppData\Local\Temp".into()];
            let args = ExpectArgs {
                pane: "p".into(),
                cwd: TRUST_FOLDER.to_lowercase().replace('\\', "/"),
                title: "a1-implementer".into(),
                session_id: Some("s1".into()),
                ttl_s: None,
            };
            core.expect(now_ms(), args).unwrap();
            let fake = Fake::of(vec![asking()]);
            *fake.screen.borrow_mut() = screen.to_string();
            Start {
                core: Mutex::new(core),
                fake,
                logged: RefCell::default(),
            }
        }

        fn trust() -> Start {
            let start = Start::new(TRUST);
            *start.fake.after_down.borrow_mut() = Some(trust_on_yes());
            start
        }

        fn round(&self) {
            pass(&self.core, &self.fake, &|| {}, &|m| {
                self.logged.borrow_mut().push(m.into())
            });
        }

        fn rounds(&self) {
            for _ in 0..3 {
                self.round();
            }
        }

        fn with(&self, change: impl FnOnce(&mut Core<MemoryStore, Idle>)) {
            change(&mut self.core.lock().unwrap());
        }

        fn shown(&self) -> ExpectInfo {
            self.core.lock().unwrap().expect_infos(now_ms()).remove(0)
        }

        fn alarm(&self) -> Option<String> {
            let alarms = self.core.lock().unwrap().dialog_alarms(now_ms());
            alarms.into_iter().next().map(|(_, message, _)| message)
        }
    }

    #[test]
    fn an_unverified_herdr_gets_no_key_at_a_dialog() {
        let start = Start::trust();
        start.with(|c| {
            c.herdr_version(Some("0.9.6".into())).unwrap();
        });
        start.rounds();
        assert!(start.fake.typed().is_empty(), "{:?}", start.fake.typed());
    }

    #[test]
    fn the_real_trust_screen_down_two_looks_then_enter() {
        let start = Start::trust();
        start.rounds();
        assert_eq!(start.fake.typed(), [DOWN, ENTER]);
        let calls = start.fake.calls();
        let at = |call: &str| calls.iter().position(|c| c == call).unwrap();
        let between = &calls[at(DOWN)..at(ENTER)];
        let reads = between.iter().filter(|c| c.starts_with("pane read"));
        assert_eq!(reads.count(), 2, "{between:?}");
        assert_eq!(start.shown().state, ExpectState::Answered);
        assert_eq!(start.shown().dialog.as_deref(), Some("trust"));
        assert_eq!(start.alarm(), None);
    }

    #[test]
    fn a_session_at_a_dialog_is_no_empty_start() {
        let start = Start::new("Do you want to proceed?\n\u{276f} 1. Yes\n  2. No\n");
        let now = now_ms();
        start.with(|c| {
            let mut new = row("s1", SessionStatus::Started, 0);
            new.info.project = Some("p".into());
            new.info.pane = Some("p".into());
            (new.prompt_ms, new.idle_since_ms) = (None, Some(now));
            c.store.atomic(|s| s.put_session(&new)).unwrap();
        });
        start.rounds();
        assert!(start.alarm().is_some());
        let since =
            |c: &Core<MemoryStore, Idle>| c.store.session("s1").unwrap().unwrap().idle_since_ms;
        start.with(|c| {
            c.watch_starts(now + 360_000).unwrap();
            assert_eq!(since(c), Some(now + 360_000));
            assert!(c.store.holds().unwrap().idle_starts.is_empty());
            // The dialog is gone: the 5 minutes run out.
            c.expects.clear();
            c.watch_starts(now + 660_000).unwrap();
            assert_eq!(since(c), None);
            assert_eq!(c.store.holds().unwrap().idle_starts["p"].starts.len(), 1);
        });
    }

    #[test]
    fn a_cursor_that_stays_on_no_gets_no_enter() {
        let start = Start::new(TRUST);
        start.rounds();
        assert_eq!(start.fake.typed(), [DOWN]);
        let alarm = start.alarm().unwrap();
        assert!(alarm.contains("dialog trust: the cursor"), "{alarm}");
    }

    #[test]
    fn trust_only_for_the_expected_folder_under_a_root() {
        let other = Start::new(&TRUST.replace("trustsnap", "trustsnap2"));
        other.rounds();
        assert!(other.fake.typed().is_empty());
        assert!(other.alarm().unwrap().contains("not the expected one"));
        for roots in [
            vec![],
            vec![r"D:\Projects".to_string()],
            vec!["\\".to_string()],
        ] {
            let start = Start::trust();
            start.with(|c| c.screen.trust_roots = roots.clone());
            start.rounds();
            assert!(start.fake.typed().is_empty(), "{roots:?}");
            assert!(start.alarm().unwrap().contains("no trust root"));
        }
    }

    #[test]
    fn with_screen_act_off_it_only_says_what_it_would_do() {
        let start = Start::trust();
        start.with(|c| c.screen.screen_act = false);
        start.rounds();
        assert!(start.fake.typed().is_empty());
        assert_eq!(start.shown().would.as_deref(), Some("press down, enter"));
        let logged = start.logged.borrow();
        let would = logged.iter().filter(|m| m.contains("would press down"));
        assert_eq!(would.count(), 1, "{logged:?}");
    }

    #[test]
    fn nothing_without_expect_or_outside_a_blocked_claude() {
        let start = Start::trust();
        start.with(|c| c.expects.clear());
        start.rounds();
        assert!(start.fake.calls().is_empty());
        for (field, value) in [("agent_status", "working"), ("agent", "codex")] {
            let start = Start::trust();
            let mut pane = asking();
            pane[field] = value.into();
            start.fake.show(pane);
            start.rounds();
            assert!(start.fake.typed().is_empty(), "{field}");
        }
    }

    #[test]
    fn a_permission_request_and_an_unknown_screen_are_only_told() {
        let permission = Start::new("Do you want to proceed?\n\u{276f} 1. Yes\n  2. No\n");
        permission.rounds();
        assert!(permission.fake.typed().is_empty());
        assert!(permission.alarm().unwrap().contains("dialog permission"));
        let unknown = Start::new("Something new?\n\u{276f} Sure\n");
        unknown.round();
        assert_eq!(unknown.alarm(), None, "one look may see half a screen");
        unknown.round();
        assert!(unknown.fake.typed().is_empty());
        assert!(unknown.alarm().unwrap().contains("dialog unknown"));
    }

    #[test]
    fn bypass_only_when_allowed_and_resume_by_enter() {
        let yes = BYPASS
            .replace("\u{276f} 1. No", "  1. No")
            .replace("  2. Yes", "\u{276f} 2. Yes");
        for allowed in [false, true] {
            let start = Start::new(BYPASS);
            *start.fake.after_down.borrow_mut() = Some(yes.clone());
            start.with(|c| c.screen.accept_bypass = allowed);
            start.rounds();
            let want: &[&str] = if allowed { &[DOWN, ENTER] } else { &[] };
            assert_eq!(start.fake.typed(), want, "{allowed}");
        }
        let resume = Start::new(RESUME);
        resume.rounds();
        assert_eq!(resume.fake.typed(), [ENTER]);
    }

    #[test]
    fn the_session_that_appears_ends_it() {
        for (id, alarm) in [("s1", false), ("s9", true)] {
            let start = Start::new("Something new?\n");
            start.rounds();
            assert!(start.alarm().is_some());
            let mut pane = shown("idle");
            pane["agent_session"]["value"] = id.into();
            start.fake.show(pane);
            start.round();
            assert_eq!(start.alarm().is_some(), alarm, "{id}");
            assert!(!start.core.lock().unwrap().has_expects());
        }
        // By the report of the hook, before herdr shows it.
        let start = Start::new("Something new?\n");
        start.rounds();
        start.fake.show(shown("working"));
        start.with(|c| {
            let mut new = row("s1", SessionStatus::Started, 0);
            new.info.pane = Some("p".into());
            new.last_ms = now_ms();
            c.store.atomic(|s| s.put_session(&new)).unwrap();
        });
        start.round();
        assert_eq!(start.shown().state, ExpectState::Answered);
        assert_eq!(start.alarm(), None);
    }

    #[test]
    fn past_its_time_it_presses_nothing() {
        let start = Start::trust();
        start.with(|c| c.expects.get_mut("p").unwrap().until_ms = now_ms());
        start.rounds();
        assert!(start.fake.typed().is_empty());
        assert_eq!(start.shown().state, ExpectState::GaveUp);
    }

    #[test]
    fn a_bad_expect_is_refused() {
        let start = Start::trust();
        let good = ExpectArgs {
            pane: "p2".into(),
            cwd: r"D:\w".into(),
            title: "t".into(),
            session_id: None,
            ttl_s: Some(120),
        };
        for change in [
            (|a| a.pane = String::new()) as fn(&mut ExpectArgs),
            |a| a.pane = "--help".into(),
            |a| a.cwd = "w".into(),
            |a| a.ttl_s = Some(121),
            |a| a.ttl_s = Some(0),
            |a| a.session_id = Some(String::new()),
        ] {
            let mut bad = good.clone();
            change(&mut bad);
            start.with(|c| assert!(c.expect(now_ms(), bad.clone()).is_err(), "{bad:?}"));
        }
        start.with(|c| assert!(c.expect(now_ms(), good.clone()).is_ok()));
    }

    #[test]
    fn a_pane_that_changes_before_enter_gets_none() {
        let start = Start::trust();
        // The first look finds it asking, the one before Enter does not.
        start.fake.play(vec![asking(), shown("working")]);
        start.round();
        assert_eq!(start.fake.typed(), [DOWN]);
        let alarm = start.alarm().unwrap();
        assert!(alarm.contains("the pane changed"), "{alarm}");
    }

    #[test]
    fn the_alarm_of_a_dialog_reaches_the_alerts() {
        let start = Start::new("Something new?\n");
        start.rounds();
        start.with(|c| {
            c.watch_alerts(now_ms()).unwrap();
            let alerts = c.store.alerts().unwrap();
            let got = alerts.iter().find(|a| a.kind == AlertKind::SessionDialog);
            let got = got.expect("session_dialog");
            assert_eq!(got.id, "session_dialog:p");
            assert!(got.message.contains("dialog unknown"), "{}", got.message);
        });
    }
}
