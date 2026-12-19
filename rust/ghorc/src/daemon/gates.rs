//! Owner gates (protocol 4.19): `gate_ask` sends the owner one Telegram message with two buttons,
//! the poll of Telegram brings the answer, `gate_take` uses the grant once.
//!
//! The rule of this module: **no pipe command, CLI option, file, environment variable or config
//! key creates a grant or a refusal. Only the result of the poll does** (`Core::gate_answers`,
//! which the alarm calls with what `notify telegram --poll` read from the stored chat). It is a
//! rule of the paths of `ghorc`, not a boundary against an elevated process, which can read the
//! token and write the database.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use windows_sys::Win32::Security::Cryptography::{
    BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom,
};

use super::alarm::telegram_home;
use super::check::{Reply, invalid, rfc3339, to_value};
use super::core::{Core, Executor};
use super::limit::utc_offset_ms;
use super::store::*;
use crate::proto::*;

/// An ask lives this long without an answer.
pub const ASK_MS: u64 = 2 * HOUR_MS;
/// A grant is good this long from the tap, for one use.
pub const GRANT_MS: u64 = 30 * 60 * 1000;
/// Asks of one project in an hour; the next one is refused.
pub const ASKS_PER_HOUR: usize = 10;
/// Asks of all projects together in an hour.
pub const ASKS_PER_HOUR_ALL: usize = 20;
const HOUR_MS: u64 = 3600 * 1000;
/// Closed asks are shown and kept this long.
const KEEP_MS: u64 = 24 * HOUR_MS;
/// Records `gates` shows at most, the newest first.
const SHOWN_MAX: usize = 100;
const ID_LEN: usize = 10;
const ID_CHARS: &[u8; 36] = b"abcdefghijklmnopqrstuvwxyz0123456789";

/// One ask and what became of it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GateRow {
    pub id: String,
    pub project: String,
    pub gate: String,
    pub subject: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub state: GateState,
    pub asked_ms: u64,
    /// When the message was started on its way; no answer counts before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answered_ms: Option<u64>,
    /// The end of the grant.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_ms: Option<u64>,
    /// When the record stopped changing: refused, used, expired or not sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed_ms: Option<u64>,
}

impl GateRow {
    fn to_info(&self) -> GateInfo {
        GateInfo {
            id: self.id.clone(),
            project: self.project.clone(),
            gate: self.gate.clone(),
            subject: self.subject.clone(),
            reason: self.reason.clone(),
            state: self.state,
            asked_at: rfc3339(self.asked_ms),
            answered_at: self.answered_ms.map(rfc3339),
            until: self.until_ms.map(rfc3339),
            used_at: self.used_ms.map(rfc3339),
        }
    }

    fn is_of(&self, project: &str, gate: &str, subject: &str) -> bool {
        self.project == project && self.gate == gate && self.subject == subject
    }

    /// Whether the grant can be taken at `now`.
    fn live(&self, now: u64) -> bool {
        self.state == GateState::Granted && self.until_ms.is_some_and(|until| now < until)
    }
}

/// An `allow <id>` / `deny <id>` or a button of the stored chat, as the poll of Telegram read it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GateAnswer {
    pub id: String,
    pub allow: bool,
    /// The date of a typed message; a button has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at_ms: Option<u64>,
}

/// An id of an ask, as the service makes them.
pub(crate) fn is_id(text: &str) -> bool {
    text.len() == ID_LEN && text.bytes().all(|b| ID_CHARS.contains(&b))
}

fn new_id() -> std::result::Result<String, ErrorBody> {
    let mut id = String::new();
    while id.len() < ID_LEN {
        let mut bytes = [0u8; 16];
        // SAFETY: the buffer is of the length given; no algorithm handle with this flag.
        let status = unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                bytes.as_mut_ptr(),
                bytes.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status != 0 {
            let why = format!("no random bytes: {status:#x}");
            return Err(ErrorBody::new(ErrorCode::Internal, why));
        }
        // 252 is the last multiple of 36: every character is as likely as the others.
        let fair = bytes.iter().filter(|&&b| b < 252);
        let chars = fair.map(|&b| char::from(ID_CHARS[usize::from(b % 36)]));
        id.extend(chars.take(ID_LEN - id.len()));
    }
    Ok(id)
}

/// Text the owner reads as it is: no control, line or direction characters, nothing unseen.
fn printable(text: &str) -> bool {
    !text.chars().any(|c| {
        c.is_control()
            || matches!(c, '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{feff}'
                | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}'
                | '\u{fff9}'..='\u{fffb}' | '\u{e0000}'..='\u{e007f}')
    })
}

fn field(name: &str, value: &str, max: usize) -> std::result::Result<(), ErrorBody> {
    if value.is_empty() || value.len() > max || !printable(value) {
        let why = format!("{name} must be 1 to {max} bytes of printable text, no newlines");
        return Err(invalid(why, name));
    }
    Ok(())
}

/// The three names a grant is bound to.
fn check_triple(project: &str, gate: &str, subject: &str) -> std::result::Result<(), ErrorBody> {
    field("project", project, defaults::PROJECT_MAX_BYTES)?;
    let plain = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-';
    if gate.is_empty() || gate.len() > GATE_MAX_BYTES || !gate.bytes().all(plain) {
        return Err(invalid("gate must be 1 to 32 of a-z, 0-9 and -", "gate"));
    }
    field("subject", subject, GATE_SUBJECT_MAX_BYTES)
}

fn refused(reason: &str, message: String) -> ErrorBody {
    ErrorBody::new(ErrorCode::InvalidRequest, message)
        .with_details(serde_json::json!({ "reason": reason }))
}

/// `HH:MM` of the machine's own clock.
fn hhmm(ms: u64) -> String {
    let local = (ms as i64).saturating_add(utc_offset_ms()).max(0);
    let minute = local / 60_000 % (24 * 60);
    format!("{:02}:{:02}", minute / 60, minute % 60)
}

impl<S: Store, E: Executor> Core<S, E> {
    /// Whether a question could be asked and answered: the alarm command is `notify telegram`,
    /// its token is there and the stored chat is a private one (a button counts only when the
    /// user who taps is the chat).
    fn telegram_ready(&self) -> std::result::Result<(), &'static str> {
        let Some(home) = telegram_home(&self.alarm_cmd, std::path::Path::new(&self.opts.home))
        else {
            return Err("the alarm command is not ghorc notify telegram");
        };
        if !home.is_absolute() {
            return Err("there is no state directory");
        }
        let token = home.join("telegram-token.txt").metadata();
        if !token.is_ok_and(|m| m.is_file() && m.len() > 0) {
            return Err("there is no Telegram token");
        }
        let chat = std::fs::read_to_string(home.join("telegram-chat-id.txt")).unwrap_or_default();
        if !chat.trim().parse::<i64>().is_ok_and(|id| id > 0) {
            return Err("there is no chat id of a private chat");
        }
        Ok(())
    }

    pub(super) fn gate_ask(&mut self, now: u64, a: GateAskArgs) -> Reply<Value> {
        check_triple(&a.project, &a.gate, &a.subject)?;
        let reason = a.reason.filter(|r| !r.is_empty());
        if let Some(reason) = &reason {
            field("reason", reason, GATE_REASON_MAX_BYTES)?;
        }
        // A made-up name must not reach the owner's phone: only a project that a session or a
        // `submit` has shown to the service may ask.
        if self.store.project(&a.project)?.is_none() {
            let why = format!("no project {} is known to the service", a.project);
            return Err(ErrorBody::new(ErrorCode::NotFound, why));
        }
        let rows = self.store.gates()?;
        // One open ask per gate and subject; a grant that is not used yet answers it too.
        let standing = rows.iter().find(|r| {
            r.is_of(&a.project, &a.gate, &a.subject) && (r.state == GateState::Open || r.live(now))
        });
        if let Some(row) = standing {
            return to_value(&GateAskResult {
                ask: row.to_info(),
                created: false,
            });
        }
        if let Err(why) = self.telegram_ready() {
            return Err(refused(
                "telegram_missing",
                format!("telegram_missing: {why}"),
            ));
        }
        let lately: Vec<&GateRow> = (rows.iter())
            .filter(|r| now < r.asked_ms.saturating_add(HOUR_MS))
            .collect();
        let why = if lately.iter().filter(|r| r.project == a.project).count() >= ASKS_PER_HOUR {
            Some(format!(
                "over {ASKS_PER_HOUR} asks of this project in an hour"
            ))
        } else {
            (lately.len() >= ASKS_PER_HOUR_ALL)
                .then(|| format!("over {ASKS_PER_HOUR_ALL} asks of all projects in an hour"))
        };
        if let Some(why) = why {
            self.lines
                .push(format!("gate ask of {} refused: {why}", a.project));
            return Err(refused("ask_limit", why));
        }
        let row = GateRow {
            id: new_id()?,
            project: a.project,
            gate: a.gate,
            subject: a.subject,
            reason,
            state: GateState::Open,
            asked_ms: now,
            sent_ms: None,
            answered_ms: None,
            until_ms: None,
            used_ms: None,
            closed_ms: None,
        };
        let event = EventBody::GateAsked {
            id: row.id.clone(),
            project: row.project.clone(),
            gate: row.gate.clone(),
            subject: row.subject.clone(),
        };
        self.store.atomic(|s| {
            s.put_gate(&row)?;
            s.emit(now, event)
        })?;
        to_value(&GateAskResult {
            ask: row.to_info(),
            created: true,
        })
    }

    /// Uses a grant of exactly this project, gate and subject. The core is held for the whole
    /// call, so of two takes at once one finds it used.
    pub(super) fn gate_take(&mut self, now: u64, a: GateTakeArgs) -> Reply<Value> {
        check_triple(&a.project, &a.gate, &a.subject)?;
        let mut rows = self.store.gates()?;
        rows.retain(|r| r.is_of(&a.project, &a.gate, &a.subject));
        if let Some(mut row) = rows.iter().find(|r| r.live(now)).cloned() {
            row.state = GateState::Used;
            (row.used_ms, row.closed_ms) = (Some(now), Some(now));
            let event = EventBody::GateUsed {
                id: row.id.clone(),
                project: row.project.clone(),
                gate: row.gate.clone(),
                subject: row.subject.clone(),
            };
            self.store.atomic(|s| {
                s.put_gate(&row)?;
                s.emit(now, event)
            })?;
            return to_value(&GateTakeResult {
                taken: true,
                ask: Some(row.to_info()),
            });
        }
        // Why not: the open ask, else the record that changed last.
        let why = rows
            .iter()
            .max_by_key(|r| {
                (
                    r.state == GateState::Open,
                    r.closed_ms.or(r.answered_ms).unwrap_or(r.asked_ms),
                )
            })
            .map(GateRow::to_info);
        to_value(&GateTakeResult {
            taken: false,
            ask: why,
        })
    }

    pub(super) fn gates_cmd(&self, a: GatesArgs) -> Reply<Value> {
        let mut rows = self.store.gates()?;
        rows.retain(|r| a.project.as_ref().is_none_or(|p| *p == r.project));
        // The open ones first, then the newest.
        rows.sort_by_key(|r| {
            std::cmp::Reverse((r.state == GateState::Open, r.asked_ms, r.id.clone()))
        });
        let truncated = (rows.len() > SHOWN_MAX).then_some(true);
        rows.truncate(SHOWN_MAX);
        to_value(&GatesResult {
            gates: rows.iter().map(GateRow::to_info).collect(),
            truncated,
        })
    }

    pub(super) fn gates_open(&self) -> Result<u32> {
        let rows = self.store.gates()?;
        Ok(rows.iter().filter(|r| r.state == GateState::Open).count() as u32)
    }

    /// Ends the asks and grants whose time is over and drops the records older than a day.
    pub(super) fn expire_gates(&mut self, now: u64) -> Result<()> {
        for mut row in self.store.gates()? {
            let over = match row.state {
                GateState::Open => now >= row.asked_ms.saturating_add(ASK_MS),
                GateState::Granted => !row.live(now),
                _ => {
                    let closed = row.closed_ms.unwrap_or(row.asked_ms);
                    if now >= closed.saturating_add(KEEP_MS) {
                        self.store.atomic(|s| s.remove_gate(&row.id))?;
                    }
                    false
                }
            };
            if !over {
                continue;
            }
            row.state = GateState::Expired;
            row.closed_ms = Some(now);
            let event = EventBody::GateExpired {
                id: row.id.clone(),
                project: row.project.clone(),
                gate: row.gate.clone(),
                subject: row.subject.clone(),
            };
            self.store.atomic(|s| {
                s.put_gate(&row)?;
                s.emit(now, event)
            })?;
        }
        Ok(())
    }

    /// Open asks whose message has not been started.
    pub(super) fn gates_unsent(&self) -> Result<Vec<GateRow>> {
        let mut rows = self.store.gates()?;
        rows.retain(|r| r.state == GateState::Open && r.sent_ms.is_none());
        Ok(rows)
    }

    /// The message of the ask `id` is on its way since `now`.
    pub(super) fn gate_sent(&mut self, id: &str, now: u64) -> Result<()> {
        let Some(mut row) = self.store.gate(id)? else {
            return Ok(());
        };
        row.sent_ms = Some(now);
        self.store.atomic(|s| s.put_gate(&row))
    }

    /// The message of the ask `id` did not go: the ask is over, so the same one may be made
    /// again. It still counts in the asks of the hour.
    pub(super) fn gate_unsent(&mut self, id: &str, now: u64) -> Result<()> {
        let Some(mut row) = self.store.gate(id)? else {
            return Ok(());
        };
        if row.state != GateState::Open {
            return Ok(());
        }
        row.state = GateState::Unsent;
        row.closed_ms = Some(now);
        self.lines.push(format!("gate ask {id}: not sent"));
        self.store.atomic(|s| s.put_gate(&row))
    }

    /// An ask is out and not answered: the poll of Telegram is worth a call.
    pub(super) fn awaits_answer(&self) -> Result<bool> {
        let rows = self.store.gates()?;
        Ok((rows.iter()).any(|r| r.state == GateState::Open && r.sent_ms.is_some()))
    }

    /// What a poll that was started at `from_ms` brought; `dropped` answers were over the
    /// most of one poll and are lost. **The only way to a grant or a
    /// refusal**: the alarm calls it with the output of `notify telegram --poll`, nothing else
    /// does, and no command of the pipe reaches `decide_gate`.
    pub(super) fn gate_answers(
        &mut self,
        now: u64,
        from_ms: u64,
        answers: &[GateAnswer],
        dropped: u32,
    ) -> Result<()> {
        if dropped > 0 {
            let line = format!("gate answers over the most of one poll, dropped: {dropped}");
            self.lines.push(line);
        }
        self.expire_gates(now)?;
        let mut watch = self.store.watch()?;
        let before = watch.polled_from_ms;
        watch.polled_from_ms = from_ms;
        self.store.atomic(|s| s.put_watch(&watch))?;
        for answer in answers {
            // An unknown id, an ask that is over and a second tap change nothing.
            let Some(row) = self.store.gate(&answer.id)? else {
                continue;
            };
            let Some(sent) = row.sent_ms.filter(|_| row.state == GateState::Open) else {
                continue;
            };
            let tapped = match answer.at_ms {
                // Telegram counts whole seconds.
                Some(at) if at.saturating_add(999) < sent => continue,
                Some(at) if at >= row.asked_ms.saturating_add(ASK_MS) => continue,
                Some(at) => at.min(now),
                // A button carries no time. It was tapped after the message was sent and
                // after the last poll that did not bring it was started: the earliest of the
                // possible moments is taken.
                None => sent.max(before).min(now),
            };
            self.decide_gate(now, row, answer.allow, tapped)?;
        }
        Ok(())
    }

    /// The store function of a grant and of a refusal. **No pipe command, CLI option, file,
    /// environment variable or config key leads here; only `gate_answers` with a poll result
    /// does.** Keep it private and keep it so.
    fn decide_gate(&mut self, now: u64, mut row: GateRow, allow: bool, tapped: u64) -> Result<()> {
        let until = tapped.saturating_add(GRANT_MS);
        let name = format!("gate {} \"{}\"", row.gate, row.subject);
        let (id, project, gate, subject) = (
            row.id.clone(),
            row.project.clone(),
            row.gate.clone(),
            row.subject.clone(),
        );
        let (said, event) = if !allow {
            row.state = GateState::Refused;
            (row.answered_ms, row.closed_ms) = (Some(now), Some(now));
            let event = EventBody::GateRefused {
                id,
                project,
                gate,
                subject,
            };
            (format!("{name}: refused"), Some(event))
        } else if now < until {
            row.state = GateState::Granted;
            (row.answered_ms, row.until_ms) = (Some(now), Some(until));
            let event = EventBody::GateGranted {
                id,
                project,
                gate,
                subject,
            };
            let said = format!("{name}: granted until {}", hhmm(until));
            (said, Some(event))
        } else {
            // The service did not hear Telegram for as long as a grant lasts.
            let said = format!("{name}: the answer came too late to count, answer again");
            (said, None)
        };
        self.outbox.push(serde_json::json!(
            {"kind": "tell", "project": row.project, "message": said}
        ));
        let Some(event) = event else {
            return Ok(());
        };
        self.lines.push(format!(
            "gate ask {}: {} by telegram",
            row.id,
            if allow { "allowed" } else { "refused" }
        ));
        self.store.atomic(|s| {
            s.put_gate(&row)?;
            s.emit(now, event)
        })?;
        Ok(())
    }
}

#[cfg(test)]
#[path = "gates_tests.rs"]
mod tests;
