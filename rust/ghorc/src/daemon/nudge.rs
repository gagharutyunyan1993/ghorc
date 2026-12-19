//! The service wakes a lead that stopped (protocol 4.5): a handoff written and nobody typed
//! `/clear`, or a turn ended by a usage limit. `decide` is pure; `send` types into the herdr
//! pane of the session, and only while herdr shows that session idle in it.

use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use super::check::{now_ms, rfc3339};
use super::core::{Core, Executor};
pub use super::herdr::Herdr;
use super::herdr::{self, Trouble};
use super::limit;
use super::store::*;
use crate::proto::*;
use serde_json::Value;

/// No report of the session for this long before it is nudged.
const QUIET_MS: u64 = 10 * 60_000;
/// Between a handoff nudge and its repeat.
const AGAIN_MS: u64 = 30 * 60_000;
/// Nudges of one stop.
const MAX_NUDGES: u32 = 48;
/// `working` this soon after a nudge is the nudge itself being submitted.
const ECHO_MS: u64 = 60_000;
/// Between `/clear` and the next line, and between the looks at the pane after it.
pub const PAUSE: Duration = Duration::from_secs(3);
const HEADER_BYTES: u64 = 8192;
/// The lines typed into a lead, in Russian: the one after a rate limit, then the one after `/clear`.
const LINES: &str = include_str!("nudge.ru.txt");
/// Passes that try a second line which did not go at once.
const LINE_TRIES: u32 = 10;
/// Passes a line waits while the pane shows the old session: then `/clear` has not worked.
const OLD_PASSES: u32 = 10;
/// Why a waiting line was not tried: not a failure.
const OLD_SESSION: &str = "the pane still shows the old session";
/// Why a waiting line is dropped at once: herdr has no such pane any more.
pub(super) const PANE_GONE: &str = "the pane is gone";
/// Second lines the core remembers, and those `status` shows (protocol 4.7).
pub(super) const LINES_KEPT: usize = 16;
const LINES_SHOWN: usize = 4;
const ERROR_BYTES: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum What {
    Handoff,
    Limit,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Nudge {
    pub session_id: String,
    pub pane: String,
    pub what: What,
    /// Which nudge of this stop it is; after a limit, the count as it was.
    pub count: u32,
}

/// Named as a lead. A worker may have no name at all: the hook then sends its pane id.
fn is_lead(i: &SessionInfo) -> bool {
    i.title.as_deref().is_some_and(|t| t.starts_with("lead-"))
}

/// A session the service may type into, whatever its files say.
fn candidate(s: &SessionRow, now: u64) -> bool {
    let i = &s.info;
    is_lead(i)
        && i.pane.is_some()
        && matches!(i.status, SessionStatus::Idle | SessionStatus::Error)
        && now.saturating_sub(s.last_ms) >= QUIET_MS
}

/// The same folder or one inside the other, by the parts of the path, however it is written.
fn related_dirs(a: &str, b: &str) -> bool {
    let parts = |p: &str| -> Vec<String> {
        let parts = p.split(['/', '\\']).filter(|s| !s.is_empty());
        parts.map(str::to_lowercase).collect()
    };
    let (a, b) = (parts(a), parts(b));
    a.starts_with(&b) || b.starts_with(&a)
}

/// A `HANDOFF.md` that its session has sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Handoff {
    /// When the file was written.
    pub written: u64,
    /// The folder that holds it.
    pub dir: String,
}

/// `handoffs`: by session id, the `HANDOFF.md` that this session has sent.
pub fn decide(rows: &[SessionRow], handoffs: &BTreeMap<String, Handoff>, now: u64) -> Vec<Nudge> {
    let due = |s: &SessionRow| {
        let i = &s.info;
        // A later session of the same pane owns it: typing would reach that one.
        let taken = (rows.iter()).any(|o| o.info.pane == i.pane && o.last_ms > s.last_ms);
        if !candidate(s, now) || taken {
            return None;
        }
        let nudged = i.nudged_at.as_deref().and_then(parse_rfc3339);
        let again = s.nudges > 0
            && s.nudges < MAX_NUDGES
            && nudged.is_some_and(|n| now.saturating_sub(n) >= AGAIN_MS);
        // The file counts only if the last turn of this session wrote it, and no other lead, of
        // the folder of the file or of one inside or around it, has reported since.
        let handoff = handoffs.get(&i.session_id).filter(|h| {
            let in_last_turn = s.prompt_ms.is_some_and(|p| h.written > p);
            let succeeded = rows.iter().any(|o| {
                o.info.session_id != i.session_id
                    && is_lead(&o.info)
                    && related_dirs(&o.info.cwd, &h.dir)
                    && o.last_ms > h.written
            });
            in_last_turn && !succeeded
        });
        let written = handoff.map(|h| h.written);
        let limit = i.status == SessionStatus::Error && i.message.as_deref() == Some("rate_limit");
        // The record of the limit says whether there is still anything to wait for or type.
        let open = (s.limit.as_ref())
            .is_none_or(|l| matches!(l.state, LimitState::Waiting | LimitState::Resuming));
        let (what, count) = if written.is_some_and(|w| nudged.is_none_or(|n| w > n)) {
            (What::Handoff, 1)
        } else if limit && open {
            // Waiting for a limit costs no nudge: the count stays.
            (What::Limit, s.nudges)
        } else if written.is_some() && again {
            (What::Handoff, s.nudges + 1)
        } else {
            return None;
        };
        Some(Nudge {
            session_id: i.session_id.clone(),
            pane: i.pane.clone()?,
            what,
            count,
        })
    };
    rows.iter().filter_map(due).collect()
}

/// The nudges of the current stop after the report `a`: a turn that ended well, or work that is
/// not the echo of the nudge, starts the count over.
pub(super) fn count_after(a: &SessionArgs, known: Option<&SessionRow>, now: u64) -> u32 {
    let Some(k) = known else { return 0 };
    let nudged = k.info.nudged_at.as_deref().and_then(parse_rfc3339);
    let worked = a.status == SessionStatus::Working
        && nudged.is_none_or(|n| now >= n.saturating_add(ECHO_MS));
    if worked || a.hook_event.as_deref() == Some("Stop") {
        0
    } else {
        k.nudges
    }
}

/// The first value of `key` in the header (the fields may share a line).
fn field<'a>(text: &'a str, key: &str) -> Option<&'a str> {
    let mut words = text.split_whitespace();
    while let Some(word) = words.next() {
        if let Some(rest) = word.strip_prefix(key) {
            let value = if rest.is_empty() { words.next()? } else { rest };
            return Some(value.trim_end_matches([',', ';', '.']));
        }
    }
    None
}

/// `status: SENT` with this session as `old_session_id`, as `handoffSentBy` of the hooks reads it.
pub fn handoff_sent(text: &str, session_id: &str) -> bool {
    let text = text.trim_start_matches('\u{feff}').replace(['*', '`'], "");
    field(&text, "status:").is_some_and(|s| s.eq_ignore_ascii_case("SENT"))
        && field(&text, "old_session_id:") == Some(session_id)
}

/// The nearest `HANDOFF.md` from `cwd` up to the first folder with `.git` (a file or a folder),
/// that one included; with no `.git` above, only the one of `cwd` itself.
fn handoff_file(cwd: &Path) -> Option<PathBuf> {
    let root = cwd.ancestors().position(|d| d.join(".git").exists());
    (cwd.ancestors().take(root.map_or(1, |up| up + 1)))
        .map(|d| d.join("HANDOFF.md"))
        .find(|f| f.exists())
}

pub(super) fn handoff_written(cwd: &str, session_id: &str) -> Option<Handoff> {
    let path = handoff_file(Path::new(cwd))?;
    let file = std::fs::File::open(&path).ok()?;
    let written = file.metadata().ok()?.modified().ok()?;
    let mut header = Vec::new();
    file.take(HEADER_BYTES).read_to_end(&mut header).ok()?;
    let ms = written.duration_since(SystemTime::UNIX_EPOCH).ok()?;
    let sent = handoff_sent(&String::from_utf8_lossy(&header), session_id);
    sent.then_some(Handoff {
        written: ms.as_millis() as u64,
        dir: path.parent()?.display().to_string(),
    })
}

/// What `herdr pane get` shows of a pane with Claude.
pub(super) struct Seen {
    pub(super) session: Option<String>,
    terminal: Option<String>,
    status: Option<String>,
}

impl Seen {
    /// Claude waits for an answer.
    pub(super) fn blocked(&self) -> bool {
        self.status.as_deref() == Some("blocked")
    }

    /// `Ok` only for `idle` or `done`: nothing is typed into any other pane.
    pub(super) fn idle(&self) -> std::result::Result<(), String> {
        match self.status.as_deref() {
            Some("idle" | "done") => Ok(()),
            other => Err(format!("the pane is {}", other.unwrap_or("not known"))),
        }
    }
}

/// What `look` says of a pane where Claude has ended.
pub(super) const NOT_CLAUDE: &str = "the pane does not run claude";

pub(super) fn look(herdr: &dyn Herdr, pane: &str) -> std::result::Result<Seen, String> {
    let text = herdr.call(&["pane", "get", pane])?;
    let answer: Value = serde_json::from_str(&text).map_err(|e| format!("pane get: {e}"))?;
    let shown = &answer["result"]["pane"];
    if shown["agent"].as_str() != Some("claude") {
        return Err(NOT_CLAUDE.to_string());
    }
    let text_of = |v: &Value| v.as_str().map(str::to_string);
    Ok(Seen {
        session: text_of(&shown["agent_session"]["value"]),
        terminal: text_of(&shown["terminal_id"]),
        status: text_of(&shown["agent_status"]),
    })
}

pub(super) fn type_line(
    herdr: &dyn Herdr,
    pane: &str,
    text: &str,
    typed: &mut dyn FnMut(),
) -> std::result::Result<(), String> {
    herdr.call(&["pane", "send-text", pane, text])?;
    typed();
    herdr.call(&["pane", "send-keys", pane, "enter"]).map(drop)
}

/// The second line of a handoff, on its way to the terminal that got `/clear`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Follow {
    pub pane: String,
    terminal: String,
    /// The session that got `/clear`.
    old: String,
    /// The first other session seen in the pane: the line goes into no other.
    new: Option<String>,
    /// When `/clear` was typed.
    cleared_ms: u64,
    /// The text is in the pane and only Enter is missing.
    typed: bool,
}

/// What a try of the second line came to, when nothing failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Sent,
    /// The pane still shows the old session: not a try.
    Waits,
    /// The line is not to be typed any more.
    Dropped(&'static str),
}

/// When the service got the last `UserPromptSubmit` of a session; `None`: it knows of none.
pub type Prompted<'a> = dyn Fn(&str) -> std::result::Result<Option<u64>, String> + 'a;

/// The input line of Claude Code, the last `❯` line of the screen: its characters up to the
/// last visible one of normal intensity. What is dim after it is not in the input: the grey
/// prompt suggestion, so an input that shows only one is empty. A screen with no ANSI has
/// nothing dim. `None`: the screen has no input line.
fn input_line(screen: &str) -> Option<String> {
    screen.lines().rev().find_map(|line| {
        let cells = cells(line);
        let at = cells.iter().position(|(c, _)| !c.is_whitespace())?;
        let rest = (cells[at].0 == '❯').then(|| &cells[at + 1..])?;
        let end = rest
            .iter()
            .rposition(|&(c, dim)| !dim && !c.is_whitespace());
        let text: String = rest[..end.map_or(0, |i| i + 1)]
            .iter()
            .map(|&(c, _)| c)
            .collect();
        Some(text.trim().to_string())
    })
}

/// The characters of a line of the screen without its escape sequences, each with whether it is
/// dim (SGR 2).
fn cells(line: &str) -> Vec<(char, bool)> {
    let mut cells = Vec::new();
    let mut dim = false;
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            cells.push((c, dim));
            continue;
        }
        match chars.next() {
            // CSI: parameters up to a final byte of `@`..`~`; only `m` (SGR) matters.
            Some('[') => {
                let mut params = String::new();
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        if c == 'm' {
                            dim = dim_after(&params, dim);
                        }
                        break;
                    }
                    params.push(c);
                }
            }
            // OSC (a link): up to BEL or `ESC \`.
            Some(']') => {
                while let Some(c) = chars.next() {
                    if c == '\u{7}' || (c == '\u{1b}' && chars.next().is_some()) {
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    cells
}

/// Whether text is dim after the SGR `params`, from `dim` before them.
fn dim_after(params: &str, mut dim: bool) -> bool {
    let mut params = params.split(';');
    while let Some(param) = params.next() {
        match param {
            "" | "0" | "22" => dim = false,
            "2" => dim = true,
            // A colour, `5;n` or `2;r;g;b`: its numbers are not attributes.
            "38" | "48" | "58" => {
                let numbers = match params.next() {
                    Some("5") => 1,
                    Some("2") => 3,
                    _ => 0,
                };
                params.by_ref().take(numbers).for_each(drop);
            }
            _ => {}
        }
    }
    dim
}

/// The input line of `pane` (`input_line`). A herdr that does not read with ANSI is asked for
/// the plain text, where any text is a draft.
pub(super) fn read_input(
    herdr: &dyn Herdr,
    pane: &str,
) -> std::result::Result<Option<String>, String> {
    let plain = ["pane", "read", pane, "--source", "recent", "--lines", "15"];
    let screen = match herdr.call(&[plain.as_slice(), &["--format", "ansi"]].concat()) {
        Err(e) if herdr::classify(&e) != Trouble::Link => herdr.call(&plain)?,
        read => read?,
    };
    Ok(input_line(&screen))
}

/// One try of the second line. The terminal of the pane is the one that got `/clear`; its
/// session is a new one.
pub fn follow_up(
    herdr: &dyn Herdr,
    f: &mut Follow,
    prompted: &Prompted,
) -> std::result::Result<Step, String> {
    let seen = look(herdr, &f.pane)?;
    if seen.terminal.as_deref() != Some(f.terminal.as_str()) {
        return Err("the pane has another terminal".to_string());
    }
    let Some(session) = seen.session.as_deref() else {
        return Err("the pane shows no session".to_string());
    };
    match &f.new {
        Some(new) if new != session => {
            return Ok(Step::Dropped("the pane shows yet another session"));
        }
        Some(_) => {}
        None if session == f.old => return Ok(Step::Waits),
        None => f.new = Some(session.to_string()),
    }
    if prompted(session)?.is_some_and(|p| p > f.cleared_ms) {
        return Ok(Step::Dropped("the new session got a prompt after /clear"));
    }
    seen.idle()?;
    if !f.typed {
        type_line(herdr, &f.pane, next_line(), &mut || f.typed = true)?;
        return Ok(Step::Sent);
    }
    // Minutes may have passed: Enter would submit whatever is in the input by now.
    if read_input(herdr, &f.pane)?.as_deref() != Some(next_line()) {
        return Ok(Step::Dropped(
            "the input of the pane does not hold the line",
        ));
    }
    herdr.call(&["pane", "send-keys", &f.pane, "enter"])?;
    Ok(Step::Sent)
}

/// What became of a nudge whose first line went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum After {
    /// Nothing more to type.
    Done,
    /// `/clear` went and the second line did not yet, with the reason.
    Waits(Follow, String),
    /// `/clear` went and the second line is not to be typed.
    Dropped(&'static str),
}

/// `typed` is called as soon as text has reached the pane.
pub fn send(
    herdr: &dyn Herdr,
    n: &Nudge,
    prompted: &Prompted,
    pause: &dyn Fn(),
    screen_act: &dyn Fn() -> bool,
    typed: &mut dyn FnMut(),
) -> std::result::Result<After, String> {
    let pane = n.pane.as_str();
    // The pane id is an argument of herdr: it must not read as a flag.
    if pane.starts_with('-') {
        return Err("not a pane id".to_string());
    }
    let seen = look(herdr, pane)?;
    seen.idle()?;
    if seen.session.as_deref() != Some(n.session_id.as_str()) {
        return Err("the pane shows another session".to_string());
    }
    if n.what == What::Limit {
        return type_line(herdr, pane, limit_line(), typed).map(|()| After::Done);
    }
    // Without it the second line could not be checked: then `/clear` is not typed either.
    let Some(terminal) = seen.terminal else {
        return Err("pane get: no terminal_id".to_string());
    };
    type_line(herdr, pane, "/clear", typed)?;
    let mut line = Follow {
        pane: pane.to_string(),
        terminal,
        old: n.session_id.clone(),
        new: None,
        cleared_ms: now_ms(),
        typed: false,
    };
    let mut why = String::new();
    for _ in 0..5 {
        pause();
        // It may have gone off during the pause.
        if !screen_act() {
            why = OFF.to_string();
            break;
        }
        match follow_up(herdr, &mut line, prompted) {
            Ok(Step::Sent) => return Ok(After::Done),
            Ok(Step::Dropped(why)) => return Ok(After::Dropped(why)),
            Ok(Step::Waits) => why = OLD_SESSION.to_string(),
            Err(e) => why = e,
        }
        // Text in the pane: the later passes only press Enter.
        if line.typed {
            break;
        }
    }
    Ok(After::Waits(line, why))
}

/// A second line the core remembers: what is still to type, and what `status` shows of it.
#[derive(Debug, Clone)]
pub(super) struct Followup {
    line: Follow,
    shown: NudgeLine,
    /// Passes that found the old session in the pane.
    waits: u32,
}

fn limit_line() -> &'static str {
    LINES.lines().next().unwrap_or_default()
}

fn next_line() -> &'static str {
    LINES.lines().nth(1).unwrap_or_default()
}

pub(super) fn short(mut error: String) -> String {
    if error.len() > ERROR_BYTES {
        let mut end = ERROR_BYTES - '…'.len_utf8();
        while !error.is_char_boundary(end) {
            end -= 1;
        }
        error.truncate(end);
        error.push('…');
    }
    error
}

impl<S: Store, E: Executor> Core<S, E> {
    pub(super) fn nudged(&mut self, now: u64, session_id: &str, count: u32) -> Result<()> {
        // After `/clear` the old session is gone already: nothing to write.
        let Some(mut row) = self.store.session(session_id)? else {
            return Ok(());
        };
        row.info.nudged_at = Some(rfc3339(now));
        row.nudges = count;
        self.store.atomic(|s| s.put_session(&row))
    }

    fn waiting_lines(&self) -> Vec<Followup> {
        (self.followups.values())
            .filter(|f| f.shown.state == NudgeLineState::Waiting)
            .cloned()
            .collect()
    }

    pub(super) fn line_waits(&self, pane: &str) -> bool {
        (self.followups.get(pane)).is_some_and(|f| f.shown.state == NudgeLineState::Waiting)
    }

    /// Whether an alert line has its text in the pane and waits for Enter: a nudge would add its
    /// own text to it, and Enter would send both as one request.
    pub(super) fn notice_typed(&self, pane: &str) -> bool {
        self.ladder_typed.contains_key(pane) || self.notice_line_typed(pane)
    }

    /// Of `notice_typed`, the alert lines alone: the ladder finishes its own.
    pub(super) fn notice_line_typed(&self, pane: &str) -> bool {
        (self.notices.values())
            .any(|n| n.shown.pane == pane && n.shown.state == NudgeLineState::Waiting && n.typed)
    }

    fn keep_line(&mut self, now: u64, line: Follow, why: String) {
        let shown = NudgeLine {
            kind: NudgeLineKind::AfterClear,
            pane: line.pane.clone(),
            state: NudgeLineState::Waiting,
            tries: 0,
            error: Some(short(why)),
            at: rfc3339(now),
        };
        if self.followups.len() >= LINES_KEPT {
            let oldest = (self.followups.iter())
                .min_by_key(|(_, f)| f.shown.at.clone())
                .map(|(pane, _)| pane.clone());
            oldest.and_then(|pane| self.followups.remove(&pane));
        }
        let pane = line.pane.clone();
        let waits = 0;
        (self.followups).insert(pane, Followup { line, shown, waits });
    }

    /// Records what a waiting line came to.
    fn tried(&mut self, now: u64, mut f: Followup, done: std::result::Result<Step, String>) {
        let failed = match done {
            Ok(Step::Sent) => None,
            Ok(Step::Waits) => {
                f.shown.error = Some(OLD_SESSION.to_string());
                self.followups.insert(f.line.pane.clone(), f);
                return;
            }
            Ok(Step::Dropped(_)) => {
                self.followups.remove(&f.line.pane);
                return;
            }
            Err(e) => {
                // No answer of herdr costs no try: the line waits for it.
                if herdr::classify(&e) == Trouble::Link {
                    f.shown.error = Some(short(e));
                    self.followups.insert(f.line.pane.clone(), f);
                    return;
                }
                Some(short(e))
            }
        };
        f.shown.tries += 1;
        f.shown.at = rfc3339(now);
        f.shown.state = match &failed {
            None => NudgeLineState::Sent,
            Some(_) if f.shown.tries >= LINE_TRIES => NudgeLineState::GaveUp,
            Some(_) => NudgeLineState::Waiting,
        };
        f.shown.error = failed;
        self.followups.insert(f.line.pane.clone(), f);
    }

    /// The second lines and the alert lines for `status`: the waiting ones first, then the newest; `true`: more
    /// than are shown.
    pub(super) fn nudge_lines(&self) -> (Vec<NudgeLine>, bool) {
        let after_clear = self.followups.values().map(|f| &f.shown);
        let alerts = self.notices.values().map(|n| &n.shown);
        let mut all: Vec<NudgeLine> = after_clear.chain(alerts).cloned().collect();
        all.sort_by(|a, b| {
            let waits = |l: &NudgeLine| l.state == NudgeLineState::Waiting;
            (waits(b), &b.at).cmp(&(waits(a), &a.at))
        });
        let more = all.len() > LINES_SHOWN;
        all.truncate(LINES_SHOWN);
        (all, more)
    }
}

/// Said of what `screen_act` off holds back.
pub(super) const OFF: &str = "screen_act is off";

/// One round: tries the waiting second lines, then decides over the sessions and types, all
/// with the core unlocked. `said` keeps the last failure of each session, so that one that lasts
/// is logged once. Returns the panes it has typed into.
pub fn pass<S: Store, E: Executor>(
    core: &Mutex<Core<S, E>>,
    herdr: &dyn Herdr,
    pause: &dyn Fn(),
    said: &mut BTreeMap<String, String>,
    log: &dyn Fn(&str),
) -> BTreeSet<String> {
    let mut taken = BTreeSet::new();
    let lock = || core.lock().unwrap_or_else(|e| e.into_inner());
    let prompted = |id: &str| -> std::result::Result<Option<u64>, String> {
        let row = lock().store.session(id).map_err(|e| e.to_string())?;
        Ok(row.and_then(|s| s.prompt_ms))
    };
    // Off: no key and no text goes into any pane; what would go is logged once.
    // Asked before each use: it may go off while a pass types.
    let screen_act = || lock().screen.screen_act;
    let waiting = lock().waiting_lines();
    for mut f in waiting {
        if !screen_act() {
            if f.shown.error.as_deref() != Some(OFF) {
                let pane = f.line.pane.clone();
                log(&format!(
                    "nudge pane {pane}: {OFF}, would type the second line"
                ));
                f.shown.error = Some(OFF.to_string());
                lock().followups.insert(pane, f);
            }
            continue;
        }
        let mut done = follow_up(herdr, &mut f.line, &prompted);
        if (done.as_ref().err()).is_some_and(|e| herdr::classify(e) == Trouble::Gone) {
            done = Ok(Step::Dropped(PANE_GONE));
        }
        if done == Ok(Step::Waits) {
            f.waits += 1;
            if f.waits >= OLD_PASSES {
                done = Ok(Step::Dropped(OLD_SESSION));
            }
        }
        if done != Ok(Step::Waits) {
            taken.insert(f.line.pane.clone());
        }
        let who = format!("nudge pane {}: second line", f.line.pane);
        match &done {
            Ok(Step::Sent) => log(&format!("{who} sent")),
            Ok(Step::Waits) => {}
            Ok(Step::Dropped(why)) => log(&format!("{who} dropped: {why}")),
            Err(e) => log(&format!(
                "{who} failed, try {} of {LINE_TRIES}: {e}",
                f.shown.tries + 1
            )),
        }
        lock().tried(now_ms(), f, done);
    }
    let rows = match lock().store.sessions() {
        Ok(rows) => rows,
        Err(e) => {
            log(&format!("nudge: {e}"));
            return taken;
        }
    };
    let now = now_ms();
    // The files are read without the lock: a slow disk must not stop the service.
    let handoffs: BTreeMap<String, Handoff> = (rows.iter())
        .filter(|s| candidate(s, now))
        .filter_map(|s| {
            let handoff = handoff_written(&s.info.cwd, &s.info.session_id)?;
            Some((s.info.session_id.clone(), handoff))
        })
        .collect();
    let offset = limit::utc_offset_ms();
    for n in decide(&rows, &handoffs, now) {
        let waits = {
            let core = lock();
            // A pane with a starting session is left to `dialog`.
            core.line_waits(&n.pane) || core.notice_typed(&n.pane) || core.expected(&n.pane)
        };
        if waits {
            continue;
        }
        if n.what == What::Limit {
            let io = limit::Io {
                herdr,
                prompted: &prompted,
                pause,
                log,
            };
            let done = limit::step(core, &io, &n, offset);
            if done.typed {
                taken.insert(n.pane.clone());
            }
            match done.why {
                Some(why) => {
                    if said.insert(n.session_id.clone(), why.clone()).as_ref() != Some(&why) {
                        log(&format!("limit of {} pane {}: {why}", n.session_id, n.pane));
                    }
                }
                None => {
                    said.remove(&n.session_id);
                }
            }
            continue;
        }
        if !screen_act() {
            if said
                .insert(n.session_id.clone(), OFF.to_string())
                .as_deref()
                != Some(OFF)
            {
                log(&format!(
                    "nudge {} pane {}: {OFF}, would type /clear and the next line",
                    n.session_id, n.pane
                ));
            }
            continue;
        }
        let mut sent = false;
        let done = send(herdr, &n, &prompted, pause, &screen_act, &mut || {
            sent = true;
            if let Err(e) = lock().nudged(now_ms(), &n.session_id, n.count) {
                log(&format!("nudge: {e}"));
            }
        });
        let who = format!("nudge {} pane {}: {:?}", n.session_id, n.pane, n.what);
        if sent {
            taken.insert(n.pane.clone());
            log(&format!("{who} #{}", n.count));
        }
        match done {
            Ok(After::Done) => {
                said.remove(&n.session_id);
                lock().followups.remove(&n.pane);
            }
            Ok(After::Dropped(why)) => {
                said.remove(&n.session_id);
                log(&format!("{who}: second line dropped: {why}"));
                lock().followups.remove(&n.pane);
            }
            Ok(After::Waits(line, why)) => {
                said.remove(&n.session_id);
                log(&format!("{who} failed after /clear: {why}"));
                if herdr::classify(&why) != Trouble::Gone {
                    lock().keep_line(now_ms(), line, why);
                }
            }
            Err(e) => {
                if said.insert(n.session_id.clone(), e.clone()).as_ref() != Some(&e) {
                    log(&format!("{who} failed: {e}"));
                }
            }
        }
    }
    taken
}

#[cfg(test)]
pub mod tests {
    use std::cell::RefCell;

    use super::*;
    use crate::daemon::core::{CoreOptions, Launched, NoHost, StartError};
    use crate::daemon::store_memory::MemoryStore;

    const NOW: u64 = 1_000_000_000_000;
    const MIN: u64 = 60_000;

    pub(crate) fn row(id: &str, status: SessionStatus, quiet_min: u64) -> SessionRow {
        SessionRow {
            info: SessionInfo {
                session_id: id.into(),
                cwd: "C:\\w".into(),
                project: None,
                title: Some("lead-n1".into()),
                pane: Some(format!("w1:{id}")),
                status,
                hook_event: None,
                message: None,
                updated_at: rfc3339(NOW),
                last_seen: rfc3339(NOW),
                nudged_at: None,
                limit: None,
                ladder: None,
            },
            last_ms: NOW - quiet_min * MIN,
            nudges: 0,
            prompt_ms: Some(NOW - 10_000 * MIN),
            limit: None,
            limit_runs: 0,
            stopped_ms: None,
            reported_ms: None,
            done_ms: None,
            terminal: None,
            lost: false,
            ladder: None,
            idle_since_ms: None,
        }
    }

    fn limited(quiet_min: u64) -> SessionRow {
        let mut r = row("s1", SessionStatus::Error, quiet_min);
        r.info.hook_event = Some("StopFailure".into());
        r.info.message = Some("rate_limit".into());
        r
    }

    fn nudged(mut r: SessionRow, ago_min: u64, count: u32) -> SessionRow {
        r.info.nudged_at = Some(rfc3339(NOW - ago_min * MIN));
        r.nudges = count;
        r
    }

    fn got(rows: &[SessionRow], written_ago_min: Option<u64>) -> Vec<(What, u32)> {
        let files = written_ago_min.map(|m| {
            let file = Handoff {
                written: NOW - m * MIN,
                dir: "C:\\w".into(),
            };
            ("s1".to_string(), file)
        });
        let nudges = decide(rows, &files.into_iter().collect(), NOW);
        nudges.into_iter().map(|n| (n.what, n.count)).collect()
    }

    #[test]
    fn only_a_quiet_lead_with_a_pane() {
        let base = limited(10);
        assert_eq!(got(std::slice::from_ref(&base), None), [(What::Limit, 0)]);
        assert!(got(&[limited(9)], None).is_empty());
        for change in [
            (|r| r.info.title = Some("a1-implementer".into())) as fn(&mut SessionRow),
            |r| r.info.title = None,
            |r| r.info.pane = None,
            |r| r.info.status = SessionStatus::Working,
            |r| r.info.status = SessionStatus::WaitingPermission,
            |r| r.info.message = Some("server_error".into()),
        ] {
            let mut r = base.clone();
            change(&mut r);
            assert!(got(&[r.clone()], None).is_empty(), "{:?}", r.info);
        }
        // A later session of the pane owns it, whatever the old one says.
        let mut later = row("s2", SessionStatus::Started, 1);
        later.info.pane = base.info.pane.clone();
        assert!(got(&[base, later], Some(20)).is_empty());
    }

    #[test]
    fn a_handoff_and_its_repeats() {
        let idle = row("s1", SessionStatus::Idle, 11);
        assert!(got(std::slice::from_ref(&idle), None).is_empty());
        let one = |r: SessionRow, written| got(&[r], Some(written));
        assert_eq!(one(idle.clone(), 15), [(What::Handoff, 1)]);
        // It goes before the limit.
        assert_eq!(one(limited(11), 15), [(What::Handoff, 1)]);
        // Nothing happened since the nudge: again after 30 min, 48 times in all.
        assert!(one(nudged(idle.clone(), 29, 1), 50).is_empty());
        assert_eq!(one(nudged(idle.clone(), 30, 1), 50), [(What::Handoff, 2)]);
        assert!(one(nudged(idle.clone(), 30, 48), 2000).is_empty());
        // The session has worked since: the same file is not acted on, a newer one is.
        assert!(one(nudged(idle.clone(), 40, 0), 50).is_empty());
        assert_eq!(one(nudged(idle, 40, 0), 20), [(What::Handoff, 1)]);
    }

    #[test]
    fn a_limit_is_waited_for_at_no_cost_of_a_nudge() {
        let one = |r: SessionRow| got(&[r], None);
        let record = |state| {
            let mut r = nudged(limited(11), 29, 3);
            r.limit = Some(limit::LimitRow {
                hit_ms: 0,
                until_ms: 0,
                kind: LimitKind::Unknown,
                source: ResetSource::Hook,
                state,
                pressed: false,
                spent: false,
                told: false,
                would: None,
            });
            r
        };
        // No repeat and no count: the record says when the line goes.
        assert_eq!(one(nudged(limited(11), 29, 48)), [(What::Limit, 48)]);
        for state in [LimitState::Waiting, LimitState::Resuming] {
            assert_eq!(one(record(state)), [(What::Limit, 3)], "{state:?}");
        }
        for state in [LimitState::Resumed, LimitState::Unconfirmed] {
            assert!(one(record(state)).is_empty(), "{state:?}");
        }
    }

    #[test]
    fn what_starts_the_count_over() {
        let known = nudged(limited(0), 0, 3);
        let report = |status, event: &str| SessionArgs {
            session_id: "s1".into(),
            cwd: "C:\\w".into(),
            project: None,
            title: None,
            pane: None,
            terminal: None,
            status,
            hook_event: Some(event.into()),
            message: None,
            claude_pid: None,
            claude_created_at: None,
        };
        let count = |a: &SessionArgs, after: u64| count_after(a, Some(&known), NOW + after);
        let working = report(SessionStatus::Working, "UserPromptSubmit");
        assert_eq!(count(&working, 5_000), 3, "the echo of the nudge");
        assert_eq!(count(&working, ECHO_MS), 0);
        assert_eq!(count(&report(SessionStatus::Error, "StopFailure"), MIN), 3);
        assert_eq!(count(&report(SessionStatus::Idle, "Stop"), 5_000), 0);
    }

    #[test]
    fn the_header_of_a_handoff() {
        let head =
            "# HANDOFF h1\nhandoff_id: h1   status: SENT   old_session_id: s1   created_at: x\n";
        assert!(handoff_sent(head, "s1"));
        assert!(handoff_sent(
            "\u{feff}**status:** SENT\nold_session_id: `s1`,\n",
            "s1"
        ));
        assert!(!handoff_sent(head, "s2"));
        assert!(!handoff_sent(&head.replace("SENT", "DRAFT"), "s1"));
        assert!(!handoff_sent(
            "status: DRAFT\nold_session_id: s1\nstatus: SENT",
            "s1"
        ));
    }

    /// The test starts no work.
    pub(crate) struct Idle;

    impl Executor for Idle {
        fn start(&mut self, _: &RunRow, _: u64) -> std::result::Result<Launched, StartError> {
            unreachable!()
        }
        fn cancel(&mut self, _: &str, _: &str, _: u64) {}
    }

    pub(crate) fn shown(state: &str) -> Value {
        serde_json::json!({
            "agent": "claude",
            "agent_status": state,
            "agent_session": {"value": "s1"},
            "terminal_id": "t1",
        })
    }

    /// The pane after `/clear`: another session.
    fn fresh(state: &str) -> Value {
        in_session("s2", state)
    }

    fn in_session(id: &str, state: &str) -> Value {
        let mut pane = shown(state);
        pane["agent_session"]["value"] = id.into();
        pane
    }

    /// Answers `pane get` from a list (the last one stays) and records every call.
    #[derive(Default)]
    pub(crate) struct Fake {
        states: RefCell<Vec<Value>>,
        calls: RefCell<Vec<String>>,
        /// What `pane read` shows.
        pub(crate) screen: RefCell<String>,
        /// A call starting with this fails.
        pub(crate) broken: RefCell<Option<&'static str>>,
        /// What `pane read` shows once `down` has gone to the pane.
        pub(crate) after_down: RefCell<Option<String>>,
    }

    impl Fake {
        pub(crate) fn of(states: Vec<Value>) -> Fake {
            Fake {
                states: RefCell::new(states),
                ..Fake::default()
            }
        }

        /// What the next `pane get` calls answer, one after another.
        pub(crate) fn play(&self, states: Vec<Value>) {
            *self.states.borrow_mut() = states;
        }

        pub(crate) fn show(&self, state: Value) {
            *self.states.borrow_mut() = vec![state];
        }

        pub(crate) fn calls(&self) -> Vec<String> {
            self.calls.borrow().clone()
        }

        pub(crate) fn typed(&self) -> Vec<String> {
            let calls = self.calls.borrow();
            let typed = calls.iter().filter(|c| c.starts_with("pane send"));
            typed.cloned().collect()
        }
    }

    impl Herdr for Fake {
        fn call(&self, args: &[&str]) -> std::result::Result<String, String> {
            let call = args.join(" ");
            if self.broken.borrow().is_some_and(|b| call.starts_with(b)) {
                return Err("herdr failed: broken".into());
            }
            if args[1] == "send-keys"
                && args.last() == Some(&"down")
                && let Some(after) = self.after_down.borrow().clone()
            {
                *self.screen.borrow_mut() = after;
            }
            self.calls.borrow_mut().push(call);
            if args[1] == "read" {
                return Ok(self.screen.borrow().clone());
            }
            if args[1] != "get" {
                return Ok(String::new());
            }
            let mut states = self.states.borrow_mut();
            let state = if states.len() > 1 {
                states.remove(0)
            } else {
                states[0].clone()
            };
            Ok(serde_json::json!({"result": {"pane": state}}).to_string())
        }
    }

    fn nudge(what: What) -> Nudge {
        Nudge {
            session_id: "s1".into(),
            pane: "p".into(),
            what,
            count: 1,
        }
    }

    /// Whether everything went, and what was typed.
    fn sent(what: What, states: Vec<Value>) -> (bool, Vec<String>) {
        let fake = Fake::of(states);
        let done = send(
            &fake,
            &nudge(what),
            &|_| Ok(None),
            &|| {},
            &|| true,
            &mut || {},
        );
        (matches!(done, Ok(After::Done)), fake.typed())
    }

    const CLEAR: [&str; 2] = ["pane send-text p /clear", "pane send-keys p enter"];

    fn limit() -> [String; 2] {
        [
            format!("pane send-text p {}", limit_line()),
            "pane send-keys p enter".into(),
        ]
    }

    fn second() -> [String; 2] {
        [
            format!("pane send-text p {}", next_line()),
            "pane send-keys p enter".into(),
        ]
    }

    #[test]
    fn typed_only_into_an_idle_pane() {
        for state in ["working", "blocked", "unknown"] {
            for what in [What::Limit, What::Handoff] {
                assert_eq!(sent(what, vec![shown(state)]), (false, vec![]), "{state}");
            }
        }
        assert_eq!(
            sent(What::Limit, vec![shown("done")]),
            (true, limit().to_vec())
        );
        let states = vec![shown("idle"), fresh("working"), fresh("idle")];
        let both = [CLEAR.map(String::from), second()].concat();
        assert_eq!(sent(What::Handoff, states), (true, both));
    }

    #[test]
    fn typed_only_where_herdr_shows_that_session() {
        for (field, value) in [
            ("agent", Value::Null),
            ("agent", "codex".into()),
            ("agent_session", serde_json::json!({"value": "s2"})),
            ("agent_session", Value::Null),
        ] {
            let mut other = shown("idle");
            other[field] = value;
            for what in [What::Limit, What::Handoff] {
                assert_eq!(sent(what, vec![other.clone()]), (false, vec![]), "{other}");
            }
        }
        // No terminal to know the pane by after `/clear`: not even `/clear`.
        let mut bare = shown("idle");
        bare["terminal_id"] = Value::Null;
        assert_eq!(sent(What::Handoff, vec![bare]), (false, vec![]));
        // After `/clear` the session is new; the terminal and the agent are not.
        let mut cleared = shown("idle");
        cleared["agent_session"]["value"] = "s2".into();
        let both = [CLEAR.map(String::from), second()].concat();
        assert_eq!(
            sent(What::Handoff, vec![shown("idle"), cleared.clone()]),
            (true, both)
        );
        for (field, value) in [("terminal_id", "t2"), ("agent", "codex")] {
            let mut other = cleared.clone();
            other[field] = value.into();
            let (ok, calls) = sent(What::Handoff, vec![shown("idle"), other]);
            assert_eq!((ok, calls), (false, CLEAR.map(String::from).to_vec()));
        }
    }

    /// A core with one quiet lead `s1` of pane `p` that has sent a handoff from `dir`.
    fn handed_over(dir: &Path) -> Mutex<Core<MemoryStore, Idle>> {
        std::fs::create_dir_all(dir).unwrap();
        let file = "status: SENT\nold_session_id: s1\n";
        std::fs::write(dir.join("HANDOFF.md"), file).unwrap();
        let host = Box::new(NoHost);
        let opts = CoreOptions::default();
        let mut core = Core::new(MemoryStore::new("e", 64), Idle, host, opts, now_ms()).unwrap();
        let mut lead = row("s1", SessionStatus::Idle, 0);
        lead.info.cwd = dir.display().to_string();
        lead.info.pane = Some("p".into());
        lead.last_ms = now_ms() - QUIET_MS;
        core.store.atomic(|s| s.put_session(&lead)).unwrap();
        Mutex::new(core)
    }

    fn switch(core: &Mutex<Core<MemoryStore, Idle>>, on: bool) {
        core.lock().unwrap().screen.screen_act = on;
    }

    /// One pass; returns the log.
    fn once(core: &Mutex<Core<MemoryStore, Idle>>, fake: &Fake) -> Vec<String> {
        let logged = RefCell::new(Vec::new());
        pass(core, fake, &|| {}, &mut BTreeMap::new(), &|m| {
            logged.borrow_mut().push(m.to_string())
        });
        logged.into_inner()
    }

    #[test]
    fn with_screen_act_off_no_clear_goes() {
        let dir = std::env::temp_dir().join(format!("ghorc-nudge-off-{}", std::process::id()));
        let core = handed_over(&dir);
        switch(&core, false);
        let fake = Fake::of(vec![shown("idle"), fresh("idle")]);
        let logged = RefCell::new(Vec::<String>::new());
        let mut said = BTreeMap::new();
        for _ in 0..2 {
            pass(&core, &fake, &|| {}, &mut said, &|m| {
                logged.borrow_mut().push(m.into())
            });
        }
        assert!(fake.typed().is_empty(), "{:?}", fake.typed());
        let logged = logged.into_inner();
        let would = logged.iter().filter(|m| m.contains("would type /clear"));
        assert_eq!(would.count(), 1, "{logged:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The second line both ways: its text, and the Enter that is missing.
    #[test]
    fn with_screen_act_off_no_second_line_goes() {
        let dir = std::env::temp_dir().join(format!("ghorc-nudge-off2-{}", std::process::id()));
        for text_in_pane in [false, true] {
            let core = handed_over(&dir);
            let fake = Fake::of(vec![shown("idle"), fresh("working")]);
            once(&core, &fake);
            assert_eq!(fake.typed(), CLEAR);
            fake.show(fresh("idle"));
            if text_in_pane {
                *fake.broken.borrow_mut() = Some("pane send-keys p");
                once(&core, &fake);
                *fake.broken.borrow_mut() = None;
                *fake.screen.borrow_mut() = format!("\u{276f} {}\n", next_line());
            }
            let before = fake.typed();
            switch(&core, false);
            let logged = once(&core, &fake);
            let again = once(&core, &fake);
            assert_eq!(fake.typed(), before, "{text_in_pane}");
            assert!(
                logged
                    .iter()
                    .any(|m| m.contains("would type the second line")),
                "{logged:?}"
            );
            assert!(!again.iter().any(|m| m.contains("would")), "{again:?}");
            switch(&core, true);
            once(&core, &fake);
            assert!(fake.typed().len() > before.len(), "{text_in_pane}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn screen_act_put_off_after_clear_stops_the_second_line() {
        let dir = std::env::temp_dir().join(format!("ghorc-nudge-off3-{}", std::process::id()));
        let core = handed_over(&dir);
        let fake = Fake::of(vec![shown("idle"), fresh("idle")]);
        pass(
            &core,
            &fake,
            &|| switch(&core, false),
            &mut BTreeMap::new(),
            &|_| {},
        );
        assert_eq!(fake.typed(), CLEAR);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_second_line_waits_for_later_passes() {
        let dir = std::env::temp_dir().join(format!("ghorc-nudge-{}", std::process::id()));
        for comes_back in [true, false] {
            let core = handed_over(&dir);
            let fake = Fake::of(vec![shown("idle"), fresh("working")]);
            let logged = RefCell::new(Vec::<String>::new());
            let mut said = BTreeMap::new();
            let mut round = || {
                pass(&core, &fake, &|| {}, &mut said, &|m| {
                    logged.borrow_mut().push(m.into())
                })
            };
            let line = || core.lock().unwrap().nudge_lines().0.remove(0);
            round();
            assert_eq!(fake.typed(), CLEAR);
            assert_eq!(
                (line().state, line().tries, line().pane.as_str()),
                (NudgeLineState::Waiting, 0, "p")
            );
            // The old session is gone with `/clear`.
            (core.lock().unwrap().store)
                .atomic(|s| s.remove_session("s1"))
                .unwrap();
            round();
            assert_eq!((line().state, line().tries), (NudgeLineState::Waiting, 1));
            assert_eq!(line().error.as_deref(), Some("the pane is working"));
            if comes_back {
                // Enter fails once: the text is not typed a second time.
                fake.show(fresh("idle"));
                *fake.screen.borrow_mut() = format!("❯ {}\n", next_line());
                *fake.broken.borrow_mut() = Some("pane send-keys");
                round();
                *fake.broken.borrow_mut() = None;
                round();
                assert_eq!((line().state, line().tries), (NudgeLineState::Sent, 3));
                assert_eq!(fake.typed(), [CLEAR.map(String::from), second()].concat());
            } else {
                for _ in 0..12 {
                    round();
                }
                let line = line();
                assert_eq!((line.state, line.tries), (NudgeLineState::GaveUp, 10));
                assert_eq!(fake.typed(), CLEAR);
                let failed = (logged.borrow().iter())
                    .filter(|m| m.contains("second line failed"))
                    .count();
                assert_eq!(failed, 10, "{:?}", logged.borrow());
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// One pass over a handoff of its own folder, with the log kept.
    struct Passes {
        dir: std::path::PathBuf,
        core: Mutex<Core<MemoryStore, Idle>>,
        fake: Fake,
        logged: RefCell<Vec<String>>,
    }

    impl Passes {
        fn new(name: &str, states: Vec<Value>) -> Passes {
            let dir = format!("ghorc-nudge-{name}-{}", std::process::id());
            let dir = std::env::temp_dir().join(dir);
            Passes {
                core: handed_over(&dir),
                dir,
                fake: Fake::of(states),
                logged: RefCell::default(),
            }
        }

        fn round(&self) {
            pass(&self.core, &self.fake, &|| {}, &mut BTreeMap::new(), &|m| {
                self.logged.borrow_mut().push(m.into())
            });
        }

        /// The state and the tries of the line; `None`: there is none.
        fn line(&self) -> Option<(NudgeLineState, u32)> {
            let lines = self.core.lock().unwrap().nudge_lines().0;
            lines.first().map(|l| (l.state, l.tries))
        }

        fn dropped(&self, why: &str) -> bool {
            let logged = self.logged.borrow();
            let said = format!("second line dropped: {why}");
            logged.iter().any(|m| m.contains(&said))
        }

        fn prompt(&self, id: &str, prompt_ms: u64) {
            let mut new = row(id, SessionStatus::Working, 0);
            new.info.pane = None;
            new.prompt_ms = Some(prompt_ms);
            let mut core = self.core.lock().unwrap();
            core.store.atomic(|s| s.put_session(&new)).unwrap();
        }
    }

    impl Drop for Passes {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    const WAITING: (NudgeLineState, u32) = (NudgeLineState::Waiting, 0);
    const SENT: (NudgeLineState, u32) = (NudgeLineState::Sent, 1);

    #[test]
    fn the_old_session_is_waited_for_ten_passes_at_no_cost_of_a_try() {
        for comes in [true, false] {
            let p = Passes::new(&format!("old-{comes}"), vec![shown("idle")]);
            // The pass that types `/clear`, then all but the last of the waiting ones.
            for _ in 0..OLD_PASSES {
                p.round();
            }
            assert_eq!(p.line(), Some(WAITING));
            assert_eq!(p.fake.typed(), CLEAR);
            let error = p.core.lock().unwrap().nudge_lines().0.remove(0).error;
            assert_eq!(error.as_deref(), Some(OLD_SESSION));
            if comes {
                p.fake.show(fresh("idle"));
                p.round();
                assert_eq!(p.line(), Some(SENT));
                assert_eq!(p.fake.typed(), [CLEAR.map(String::from), second()].concat());
            } else {
                p.round();
                assert_eq!(p.line(), None);
                assert!(p.dropped(OLD_SESSION));
                // `/clear` is not repeated at once.
                p.round();
                assert_eq!(p.fake.typed(), CLEAR);
            }
        }
    }

    #[test]
    fn the_second_line_goes_into_one_session_only() {
        // A third session, or the old one again, after the first new one.
        for later in ["s3", "s1"] {
            let p = Passes::new(later, vec![shown("idle"), fresh("working")]);
            p.round();
            assert_eq!(p.line(), Some(WAITING));
            p.fake.show(in_session(later, "idle"));
            p.round();
            assert_eq!(p.line(), None);
            assert!(p.dropped("the pane shows yet another session"));
            assert_eq!(p.fake.typed(), CLEAR);
        }
        // The same within the pass that typed `/clear`.
        let states = vec![shown("idle"), fresh("working"), in_session("s3", "idle")];
        let p = Passes::new("at-once", states);
        p.round();
        assert_eq!(p.line(), None);
        assert!(p.dropped("the pane shows yet another session"));
        assert_eq!(p.fake.typed(), CLEAR);
    }

    #[test]
    fn the_second_line_is_dropped_when_the_owner_writes() {
        for owner in [true, false] {
            let name = format!("owner-{owner}");
            let p = Passes::new(&name, vec![shown("idle"), fresh("working")]);
            p.round();
            let prompt = if owner {
                now_ms() + MIN
            } else {
                now_ms() - MIN
            };
            p.prompt("s2", prompt);
            p.fake.show(fresh("idle"));
            p.round();
            if owner {
                assert_eq!(p.line(), None);
                assert!(p.dropped("the new session got a prompt after /clear"));
                assert_eq!(p.fake.typed(), CLEAR);
            } else {
                assert_eq!(p.line(), Some(SENT));
            }
        }
    }

    #[test]
    fn enter_alone_only_while_the_input_holds_the_line() {
        let screens = [
            (
                format!("───\n ❯\u{a0}{}  \n───\n  ? for help\n", next_line()),
                true,
            ),
            (format!("❯ {} and a draft\n", next_line()), false),
            // Submitted already: the input below it is empty.
            (format!("❯ {}\n● reading\n❯\u{a0}\n", next_line()), false),
            (String::new(), false),
        ];
        for (i, (screen, goes)) in screens.into_iter().enumerate() {
            let name = format!("enter-{i}");
            let p = Passes::new(&name, vec![shown("idle"), fresh("working")]);
            p.round();
            p.fake.show(fresh("idle"));
            *p.fake.broken.borrow_mut() = Some("pane send-keys p");
            p.round();
            *p.fake.broken.borrow_mut() = None;
            *p.fake.screen.borrow_mut() = screen.clone();
            p.round();
            let calls = p.fake.calls.borrow().clone();
            let read = "pane read p --source recent --lines 15 --format ansi".to_string();
            assert!(calls.contains(&read), "{calls:?}");
            let both = [CLEAR.map(String::from), second()].concat();
            if goes {
                assert_eq!(p.line(), Some((NudgeLineState::Sent, 2)), "{screen}");
                assert_eq!(p.fake.typed(), both);
            } else {
                assert_eq!(p.line(), None, "{screen}");
                assert!(p.dropped("the input of the pane does not hold the line"));
                assert_eq!(p.fake.typed(), both[..3]);
            }
        }
    }

    /// The end of a screen of Claude Code 2.1.353 with a prompt suggestion in the input, as
    /// `pane read --format ansi` gave it (the words of the suggestion are put into English).
    pub(crate) const SUGGESTION: &str = include_str!("testdata/suggestion-cc2.1.353.ansi");
    const DIM: &str = "\u{1b}[2m";

    #[test]
    fn a_suggestion_leaves_the_input_empty() {
        assert!(SUGGESTION.contains(DIM));
        assert_eq!(input_line(SUGGESTION).as_deref(), Some(""));
    }

    #[test]
    fn text_of_normal_intensity_is_a_draft() {
        let draft = SUGGESTION.replace(DIM, "");
        let words = "Should it go on with no task?";
        assert_eq!(input_line(&draft).as_deref(), Some(words));
        // The numbers of a colour are not `dim`; `22` ends it.
        for sgr in ["38;2;177;185;249", "38;5;2", "2m\u{1b}[22"] {
            let screen = format!("\u{276f}\u{a0}\u{1b}[{sgr}mdraft\u{1b}[0m\n");
            assert_eq!(input_line(&screen).as_deref(), Some("draft"), "{sgr}");
        }
    }

    /// The input of Claude Code 2.1.353 with pasted text: the placeholder is drawn as normal text.
    pub(crate) const PASTE: &str = include_str!("testdata/paste-cc2.1.353.ansi");

    #[test]
    fn a_pasted_text_placeholder_is_a_draft() {
        assert_eq!(
            input_line(PASTE).as_deref(),
            Some("[Pasted text #1 +14 lines]")
        );
    }

    #[test]
    fn our_line_in_the_input_matches() {
        let line = next_line();
        let dim = format!("{DIM}Should it go on with no task?");
        // Alone, and with something dim after it.
        for typed in [line.to_string(), format!("{line}{DIM} a hint")] {
            let screen = SUGGESTION.replace(&dim, &typed);
            assert_eq!(input_line(&screen).as_deref(), Some(line), "{screen}");
        }
    }

    #[test]
    fn a_screen_without_ansi_shows_a_draft_as_before() {
        assert_eq!(
            input_line("\u{276f}\u{a0}a suggestion?\n").as_deref(),
            Some("a suggestion?")
        );
        assert_eq!(input_line("no prompt\n"), None);
    }

    #[test]
    fn a_herdr_without_ansi_is_read_as_plain_text() {
        let fake = Fake::of(vec![shown("idle")]);
        *fake.screen.borrow_mut() = "\u{276f} draft\n".into();
        *fake.broken.borrow_mut() = Some("pane read p --source recent --lines 15 --format");
        let input = read_input(&fake, "p");
        assert_eq!(input, Ok(Some("draft".to_string())));
        assert_eq!(fake.calls(), ["pane read p --source recent --lines 15"]);
    }

    #[test]
    fn the_file_holds_the_lines() {
        // The third is the line of the ladder (`ladder`).
        assert_eq!(LINES.lines().count(), 3);
        assert!(!limit_line().is_empty() && !limit_line().contains("STATE.md"));
        assert!(next_line().contains("STATE.md") && next_line().contains("HANDOFF.md"));
    }

    #[test]
    fn a_long_error_is_cut() {
        let cut = short("é".repeat(200));
        assert!(cut.len() <= ERROR_BYTES && cut.ends_with('…'), "{cut}");
    }

    #[test]
    fn a_handoff_is_looked_for_up_to_the_folder_with_git() {
        let top = std::env::temp_dir().join(format!("ghorc-up-{}", std::process::id()));
        let (wt, app) = (top.join("wt"), top.join("wt").join("app"));
        std::fs::create_dir_all(&app).unwrap();
        std::fs::write(wt.join(".git"), "gitdir: elsewhere").unwrap();
        let file = "status: SENT\nold_session_id: s1\n";
        let found = || handoff_written(&app.display().to_string(), "s1").is_some();
        std::fs::write(top.join("HANDOFF.md"), file).unwrap();
        assert!(!found(), "above the folder with .git");
        std::fs::write(wt.join("HANDOFF.md"), file).unwrap();
        assert!(found());
        // The nearest file is the one, whatever it says.
        std::fs::write(app.join("HANDOFF.md"), "status: DRAFT").unwrap();
        assert!(!found());
        std::fs::remove_file(app.join("HANDOFF.md")).unwrap();
        // No `.git` up to the root of the disk: only `cwd` itself.
        std::fs::remove_file(wt.join(".git")).unwrap();
        assert!(!found());
        // `.git` may be a folder.
        std::fs::create_dir(wt.join(".git")).unwrap();
        assert!(found());
        let _ = std::fs::remove_dir_all(&top);
    }

    #[test]
    fn the_successor_is_matched_with_the_folder_of_the_file() {
        let top = std::env::temp_dir().join(format!("ghorc-heir-{}", std::process::id()));
        let wt = top.join("wt");
        std::fs::create_dir_all(wt.join("app")).unwrap();
        std::fs::write(wt.join(".git"), "gitdir: elsewhere").unwrap();
        let file = "status: SENT\nold_session_id: s1\n";
        std::fs::write(wt.join("HANDOFF.md"), file).unwrap();
        let mut old = row("s1", SessionStatus::Idle, 0);
        old.info.cwd = wt.join("app").display().to_string();
        let handoff = handoff_written(&old.info.cwd, "s1").unwrap();
        let now = handoff.written + QUIET_MS;
        old.last_ms = handoff.written;
        old.prompt_ms = Some(handoff.written - MIN);
        let handoffs = BTreeMap::from([("s1".to_string(), handoff)]);
        let nudged_beside = |cwd: PathBuf| {
            let mut new = row("s2", SessionStatus::Working, 0);
            new.info.cwd = cwd.display().to_string();
            new.last_ms = now;
            !decide(&[old.clone(), new], &handoffs, now).is_empty()
        };
        assert!(!nudged_beside(wt.join("web")), "a sibling of the old cwd");
        assert!(
            nudged_beside(top.join("else")),
            "beside the folder of the file"
        );
        let _ = std::fs::remove_dir_all(&top);
    }

    #[test]
    fn a_handoff_of_an_earlier_turn_is_left_alone() {
        let idle = row("s1", SessionStatus::Idle, 11);
        let after = |prompt: Option<u64>| {
            let mut r = idle.clone();
            r.prompt_ms = prompt.map(|m| NOW - m * MIN);
            got(&[r], Some(15))
        };
        assert_eq!(after(Some(16)), [(What::Handoff, 1)]);
        // The session was given a turn after the file, or none is known.
        assert!(after(Some(12)).is_empty());
        assert!(after(None).is_empty());
    }

    #[test]
    fn a_later_session_of_the_folder_is_the_new_lead() {
        let old = row("s1", SessionStatus::Idle, 11);
        let other = |quiet_min, cwd: &str| {
            let mut o = row("s2", SessionStatus::Working, quiet_min);
            o.info.cwd = cwd.into();
            got(&[old.clone(), o], Some(15))
        };
        // The same folder, one inside it, one around it.
        for cwd in ["c:/W/", "C:\\w\\rust", "c:/w/.claude/worktrees/a", "C:\\"] {
            assert!(other(1, cwd).is_empty(), "{cwd}");
        }
        // Only a lead by name: a worker has another one, or none, or the pane id.
        let named = |title: Option<&str>| {
            let mut o = row("s2", SessionStatus::Working, 1);
            o.info.title = title.map(str::to_string);
            got(&[old.clone(), o], Some(15))
        };
        assert!(named(Some("lead-x")).is_empty());
        for worker in [None, Some("w1:s2"), Some("a1-implementer")] {
            assert_eq!(named(worker), [(What::Handoff, 1)], "{worker:?}");
        }
        // It reported before the file was written, or it is of another folder.
        assert_eq!(other(20, "C:\\w"), [(What::Handoff, 1)]);
        assert_eq!(other(1, "C:\\else"), [(What::Handoff, 1)]);
        // By the parts of the path, not by the start of the text.
        assert_eq!(other(1, "C:\\w2"), [(What::Handoff, 1)]);
        assert!(!related_dirs("D:/x/proj", "D:/x/proj2"));
    }
}
