//! The watch of the flow (protocol 4.18): every minute the service looks, for each project whose
//! `watch` `orders_approve` recorded, whether its lead and companion are there and whether the
//! work moves. A rule that holds past its threshold is an alert; `ack` stops the repeats of one
//! burn. The thresholds are those of the approval, never of the file as it is now: an agent that
//! edits the file changes nothing but raises `orders_changed`.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::check::{Reply, invalid, rfc3339, to_value};
use super::core::{Core, Executor};
use super::core_watch::kind_name;
use super::flow::{self, Formula};
use super::herdr::{self, Herdr, Trouble};
use super::notice::live_pane;
use super::nudge::look;
use super::store::*;
use crate::proto::*;

/// The time between two passes.
pub const EVERY_MS: u64 = 60_000;
/// How `ProjectRow::differs` and the alarm name `watch`.
pub(super) const DIFFERS: &str = "watch";
const PREFIXES: [(&str, AlertKind); 2] = [
    ("lead-", AlertKind::LeadMissing),
    ("talk-", AlertKind::TalkMissing),
];
/// The metrics of one result and the bounds of one config.
pub(super) const METRICS_MAX: usize = 16;
const METRIC_NAME_MAX: usize = 32;
const THRESHOLD_MAX_S: u64 = 7 * 24 * 3600;
const PERIODS_MAX: u64 = 100;
/// A shorter repeat would be told again before anybody could answer.
const REPEAT_MIN_S: u64 = 60;
const REPEAT_MAX_S: u64 = 24 * 3600;
/// The same reason is typed into the panes once in this time.
pub(super) const TOLD_EVERY_MS: u64 = 3_600_000;
const BY_MAX: usize = 64;
const ID_MAX: usize = 256;
const DAY_MS: u64 = 24 * 3600 * 1000;
/// Items the message of `flow_stalled` and `merge_waiting` names; the others are counted.
pub(super) const LISTED_MAX: usize = 5;

/// `watch` as `orders_approve` recorded it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Approved {
    pub config: WatchConfig,
    /// The stages of the approved flow whose action passes the gate of main (`merge_waiting`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub gates: Vec<String>,
}

/// What the watch keeps between passes and across restarts.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct WatchRow {
    pub last_pass_ms: u64,
    /// By rule id: since when its condition holds (sessions, `slo_`), or since when an order
    /// with no run has been seen.
    pub since: BTreeMap<String, u64>,
    /// The alerts the last pass found due, by id.
    pub firing: BTreeMap<String, Firing>,
    /// Every rule of every watched project as the last pass saw it.
    pub rules: Vec<ProjectWatch>,
    /// `<project>\n<name>`: the last value a probe brought.
    pub metrics: BTreeMap<String, Metric>,
    pub undelivered: Option<Undelivered>,
    /// By reason (the exit code): when the line about it was last queued for the panes.
    pub told: BTreeMap<String, u64>,
    /// The next update the poll of Telegram asks for.
    pub poll_offset: u64,
    /// When the last poll whose output parsed was started, whether it brought an answer or not
    /// (the owner gates, section 4.19).
    pub polled_from_ms: u64,
    /// By alert id: when the alarm command first told this burn. A Telegram `ack` sent before
    /// that is about something else.
    pub first_told: BTreeMap<String, u64>,
    /// By id of an alert that lists items (`flow_stalled`, `merge_waiting`).
    pub groups: BTreeMap<String, Group>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Group {
    pub items: BTreeSet<String>,
    /// When the newest of them joined.
    pub joined_ms: u64,
}

/// An item that waits, for the alert of its project.
struct Waiter {
    item: String,
    since: u64,
    /// How the message names it.
    label: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Firing {
    pub kind: AlertKind,
    pub project: String,
    pub since_ms: u64,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Metric {
    pub value: f64,
    pub at_ms: u64,
}

/// The last alarm command failed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Undelivered {
    pub code: i64,
    pub reason: String,
    pub since_ms: u64,
}

/// One `ack` the poll of Telegram found.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PolledAck {
    /// `None`: every alert that waits for an ack.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// When the message was sent.
    pub at_ms: u64,
}

/// The kinds of the watch: told again every `repeat_s` until somebody acks them.
pub(super) fn waits_for_ack(kind: AlertKind) -> bool {
    use AlertKind::*;
    matches!(
        kind,
        LeadMissing | TalkMissing | FlowStalled | MainRed | MergeWaiting | OrderMissed | Slo
    )
}

pub(super) fn metric_name_ok(name: &str) -> bool {
    let ok = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_';
    !name.is_empty() && name.len() <= METRIC_NAME_MAX && name.bytes().all(ok)
}

fn check(c: &WatchConfig) -> std::result::Result<(), String> {
    let times = [
        ("grace_s", c.grace_s),
        ("flow_stalled_s", c.flow_stalled_s),
        ("main_red_s", c.main_red_s),
        ("main_red_2_s", c.main_red_2_s),
        ("merge_waiting_s", c.merge_waiting_s),
    ];
    for (name, s) in times {
        if !(1..=THRESHOLD_MAX_S).contains(&s) {
            return Err(format!("{name} must be from 1 to {THRESHOLD_MAX_S}"));
        }
    }
    if c.main_red_2_s < c.main_red_s {
        return Err("main_red_2_s is less than main_red_s".into());
    }
    if !(1..=PERIODS_MAX).contains(&c.order_missed_periods) {
        return Err(format!(
            "order_missed_periods must be from 1 to {PERIODS_MAX}"
        ));
    }
    if !(REPEAT_MIN_S..=REPEAT_MAX_S).contains(&c.repeat_s) {
        return Err(format!(
            "repeat_s must be from {REPEAT_MIN_S} to {REPEAT_MAX_S}"
        ));
    }
    if c.slo.len() > METRICS_MAX {
        return Err(format!("slo has more than {METRICS_MAX} metrics"));
    }
    for (name, b) in &c.slo {
        if !metric_name_ok(name) {
            return Err("a name of slo is 1-32 of a-z, 0-9 and _".into());
        }
        let finite = |v: Option<f64>| v.is_none_or(f64::is_finite);
        if b.min.is_none() && b.max.is_none() {
            return Err(format!("slo {name}: needs min or max"));
        }
        if !finite(b.min) || !finite(b.max) || b.min.zip(b.max).is_some_and(|(a, b)| a > b) {
            return Err(format!(
                "slo {name}: min and max are numbers, min not over max"
            ));
        }
        if b.for_s > THRESHOLD_MAX_S {
            return Err(format!("slo {name}: for_s is at most {THRESHOLD_MAX_S}"));
        }
    }
    Ok(())
}

/// `watch` of the text of `.claude/ghorc.json`; `None` when it has none.
pub(super) fn parse_text(text: &str) -> std::result::Result<Option<WatchConfig>, String> {
    let data: Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("watch: not JSON: {e}"))?;
    let Some(raw) = data.get("watch").filter(|w| !w.is_null()) else {
        return Ok(None);
    };
    let config: WatchConfig = serde_json::from_value(raw.clone())
        .map_err(|e| format!("watch: {}", clip(&e.to_string())))?;
    check(&config).map_err(|why| format!("watch: {why}"))?;
    Ok(Some(config))
}

pub(super) fn parse_file(file: &Path) -> std::result::Result<Option<WatchConfig>, String> {
    parse_text(&super::orders::read_config(file)?)
}

/// The stages of `f` whose action passes the gate of main.
pub(super) fn gates(f: &Formula) -> Vec<String> {
    let gated = |run: &str| f.command(run).is_some_and(|c| c.gate_main_green);
    (f.stages.iter())
        .filter(|s| s.run.as_deref().is_some_and(gated))
        .map(|s| s.name.clone())
        .collect()
}

/// The lines of this module that are not English, one `<key>=<text>` each.
const WORDS: &str = include_str!("watch.ru.txt");

pub(super) fn word(key: &str) -> &'static str {
    (WORDS.lines())
        .find_map(|l| l.strip_prefix(key)?.strip_prefix('='))
        .unwrap_or_default()
}

/// The words of the reason an alarm command failed with, as the line in a pane says them.
pub(super) fn reason_of(code: i64, telegram: bool) -> String {
    // -1 is any command that did not run to its end; the others are those of `ghorc notify`.
    let said = match code {
        -1 => word("-1"),
        _ if telegram => word(&code.to_string()),
        _ => "",
    };
    let form = word(if said.is_empty() { "other" } else { "said" });
    form.replace("{said}", said)
        .replace("{code}", &code.to_string())
}

/// The id of the alert about a failed alarm command.
fn undelivered_id(code: i64) -> String {
    format!("{}:{code}", kind_name(AlertKind::AlarmUndelivered))
}

/// What one pass collects for one project.
struct Rules<'a> {
    project: &'a str,
    now: u64,
    out: Vec<WatchRule>,
    firing: BTreeMap<String, Firing>,
}

impl Rules<'_> {
    /// A condition that has held since `since`: pending until `after_ms`, then firing.
    fn holds(
        &mut self,
        id: String,
        kind: AlertKind,
        since: u64,
        after_ms: u64,
        value: f64,
        message: String,
    ) {
        let fires = self.now.saturating_sub(since) >= after_ms;
        if fires {
            let firing = Firing {
                kind,
                project: self.project.to_string(),
                since_ms: since,
                message,
            };
            self.firing.insert(id.clone(), firing);
        }
        let state = if fires {
            RuleState::Firing
        } else {
            RuleState::Pending
        };
        self.out.push(WatchRule {
            id,
            state,
            since: Some(rfc3339(since)),
            value: Some(value),
            acked: None,
        });
    }

    fn quiet(&mut self, id: String, state: RuleState, value: Option<f64>) {
        self.out.push(WatchRule {
            id,
            state,
            since: None,
            value,
            acked: None,
        });
    }

    /// One rule and one alert for all the items of `kind`: the message names those that have
    /// waited `after_ms`, the longest first. Returns the id and the names of those.
    fn listed(
        &mut self,
        kind: AlertKind,
        mut items: Vec<Waiter>,
        after_ms: u64,
        what: &str,
    ) -> (String, BTreeSet<String>) {
        let id = format!("{}:{}", kind_name(kind), self.project);
        items.sort_by(|a, b| (a.since, &a.item).cmp(&(b.since, &b.item)));
        let Some(oldest) = items.first().map(|i| i.since) else {
            self.quiet(id.clone(), RuleState::Ok, None);
            return (id, BTreeSet::new());
        };
        items.retain(|i| self.now.saturating_sub(i.since) >= after_ms);
        let named: Vec<&str> = (items.iter().take(LISTED_MAX))
            .map(|i| i.label.as_str())
            .collect();
        let mut message = format!("{what}: {}", named.join(", "));
        let more = items.len() - named.len();
        if more > 0 {
            message = format!("{message} +{more}");
        }
        let secs = self.now.saturating_sub(oldest) / 1000;
        self.holds(id.clone(), kind, oldest, after_ms, secs as f64, message);
        (id, items.into_iter().map(|i| i.item).collect())
    }

    /// The rule of `kind` found nothing: one `ok` entry under the name of the project.
    fn calm(&mut self, kind: AlertKind, had: usize) {
        if self.out.len() == had {
            let id = format!("{}:{}", kind_name(kind), self.project);
            self.quiet(id, RuleState::Ok, None);
        }
    }
}

/// Whether a session of `project` whose name starts with `prefix` is there. `alive` is what
/// herdr said of the panes; a session it said nothing of counts by its record: not one marked
/// lost. One without a pane has nothing more to ask: an idle session sends no hooks.
fn live(
    sessions: &[SessionRow],
    alive: &BTreeMap<String, bool>,
    project: &str,
    prefix: &str,
) -> bool {
    sessions.iter().any(|s| {
        let i = &s.info;
        let ours = i.project.as_deref() == Some(project)
            && i.title.as_deref().is_some_and(|t| t.starts_with(prefix));
        ours && match alive.get(&i.session_id) {
            Some(alive) => *alive,
            None => {
                !s.lost
                    && !matches!(i.status, SessionStatus::Ended | SessionStatus::Lost)
                    && match i.pane {
                        Some(_) => live_pane(s, sessions).is_some(),
                        None => true,
                    }
            }
        }
    })
}

impl<S: Store, E: Executor> Core<S, E> {
    /// The panes of the `lead-*` and `talk-*` sessions of the watched projects: what the pass
    /// asks herdr about, `(session, pane)`.
    pub(super) fn watch_panes(&self) -> Result<Vec<(String, String)>> {
        let watched: BTreeSet<String> = (self.store.projects()?.into_iter())
            .filter(|p| p.watch.is_some())
            .map(|p| p.project)
            .collect();
        Ok((self.store.sessions()?.into_iter())
            .filter(|s| {
                let i = &s.info;
                let ours = i.project.as_ref().is_some_and(|p| watched.contains(p));
                let named = i
                    .title
                    .as_deref()
                    .is_some_and(|t| PREFIXES.iter().any(|(p, _)| t.starts_with(p)));
                ours && named && i.status != SessionStatus::Ended
            })
            .filter_map(|s| Some((s.info.session_id, s.info.pane?)))
            // A pane id is an argument of herdr: it must not read as a flag.
            .filter(|(_, pane)| !pane.starts_with('-'))
            .collect())
    }

    /// One pass over every watched project, then the alerts it asks for.
    pub(super) fn watch_pass(&mut self, now: u64, alive: &BTreeMap<String, bool>) -> Result<()> {
        let mut row = self.store.watch()?;
        // A condition first seen now started after the pass before, when that one was not long
        // ago: so a tab killed just after a pass does not wait a minute more.
        let before = row.last_pass_ms;
        let recent = before <= now && now.saturating_sub(before) <= 2 * EVERY_MS;
        let first = if recent && before > 0 { before } else { now };
        let mut since = BTreeMap::new();
        let mut rules = Vec::new();
        let mut firing = BTreeMap::new();
        let mut kept = BTreeSet::new();
        let mut groups = BTreeMap::new();
        // Off or draining: no order is started, so none is missed.
        let ordering = self.opts.orders > 0 && !self.draining;
        let sessions = self.store.sessions()?;
        let holds = self.store.holds()?;
        let items = self.store.flow_items()?;
        for p in self.store.projects()? {
            let Some(Approved { config: c, gates }) = &p.watch else {
                continue;
            };
            let name = p.project.as_str();
            let mut r = Rules {
                project: name,
                now,
                out: Vec::new(),
                firing: BTreeMap::new(),
            };
            for (prefix, kind) in PREFIXES {
                let id = format!("{}:{name}", kind_name(kind));
                if live(&sessions, alive, name, prefix) {
                    r.quiet(id, RuleState::Ok, None);
                    continue;
                }
                let from = row.since.get(&id).copied().unwrap_or(first);
                since.insert(id.clone(), from);
                let secs = now.saturating_sub(from) / 1000;
                let message = format!("no live {prefix}* session for {} min", secs / 60);
                r.holds(id, kind, from, c.grace_s * 1000, secs as f64, message);
            }
            match holds.flow.main_red.get(name) {
                Some(red) => {
                    let secs = now.saturating_sub(red.since_ms) / 1000;
                    let long = secs >= c.main_red_2_s;
                    // The second level is an alert of its own: an ack of the first does not
                    // cover it.
                    let (id, after) = if long {
                        ("main_red_long", c.main_red_2_s)
                    } else {
                        ("main_red", c.main_red_s)
                    };
                    let message = format!("main has been red for {} min", secs / 60);
                    let id = format!("{id}:{name}");
                    let kind = AlertKind::MainRed;
                    r.holds(id, kind, red.since_ms, after * 1000, secs as f64, message);
                }
                None => r.calm(AlertKind::MainRed, r.out.len()),
            }
            let mut stalled = Vec::new();
            for item in items.iter().filter(|i| i.project == name) {
                if item.state != flow::ACTIVE {
                    continue;
                }
                let step = self.store.flow_step(&flow::step_key(name, item))?;
                let Some(step) = step.filter(|s| s.state == flow::WOULD) else {
                    continue;
                };
                stalled.push(Waiter {
                    item: item.item.clone(),
                    since: step.at_ms,
                    label: format!("{} ({})", item.item, step.command),
                });
            }
            let at_gate = (items.iter())
                .filter(|i| i.project == name && gates.contains(&i.stage))
                .filter(|i| !matches!(i.state.as_str(), flow::DONE | flow::FAILED))
                .map(|i| Waiter {
                    item: i.item.clone(),
                    since: i.entered_at_ms,
                    label: i.item.clone(),
                })
                .collect();
            for (kind, waiting, after_s, what) in [
                (
                    AlertKind::FlowStalled,
                    stalled,
                    c.flow_stalled_s,
                    "waiting for a step",
                ),
                (
                    AlertKind::MergeWaiting,
                    at_gate,
                    c.merge_waiting_s,
                    "waiting for a merge",
                ),
            ] {
                let (id, listed) = r.listed(kind, waiting, after_s * 1000, what);
                if listed.is_empty() {
                    continue;
                }
                let joined_ms = (row.groups.get(&id))
                    .filter(|g| listed.is_subset(&g.items))
                    .map_or(now, |g| g.joined_ms);
                let group = Group {
                    items: listed,
                    joined_ms,
                };
                groups.insert(id, group);
            }
            let had = r.out.len();
            let allowed_rows = self.store.allowed_rows()?;
            for allowed in allowed_rows.into_iter().filter(|_| ordering) {
                let Some(order) = allowed.kind.strip_prefix("order:") else {
                    continue;
                };
                if allowed.project != name {
                    continue;
                }
                let Some(period) = allowed.trigger.as_deref().and_then(period_ms) else {
                    continue;
                };
                let kind = AlertKind::OrderMissed;
                let id = format!("{}:{name}:{order}", kind_name(kind));
                let ran = (self.store.order_row(&super::orders::row_id(name, order))?)
                    .and_then(|o| o.last_ms);
                // One that never ran counts from the first pass that saw it.
                let from = ran.unwrap_or_else(|| row.since.get(&id).copied().unwrap_or(now));
                since.insert(id.clone(), from);
                let age = now.saturating_sub(from);
                let after = period
                    .saturating_mul(c.order_missed_periods)
                    .saturating_add(1);
                if age < after {
                    continue;
                }
                let message = format!("order {order} has not run for {} min", age / 60_000);
                r.holds(id, kind, from, after, (age / 1000) as f64, message);
            }
            r.calm(AlertKind::OrderMissed, had);
            for (metric, bound) in &c.slo {
                let key = format!("{name}\n{metric}");
                kept.insert(key.clone());
                let id = format!("slo_{metric}:{name}");
                let Some(m) = row.metrics.get(&key).copied() else {
                    r.quiet(id, RuleState::NoData, None);
                    continue;
                };
                let under = bound.min.is_some_and(|min| m.value < min);
                let over = bound.max.is_some_and(|max| m.value > max);
                if !under && !over {
                    r.quiet(id, RuleState::Ok, Some(m.value));
                    continue;
                }
                let from = row.since.get(&id).copied().unwrap_or(m.at_ms);
                since.insert(id.clone(), from);
                let (side, limit) = match under {
                    true => ("under", bound.min),
                    false => ("over", bound.max),
                };
                let message = format!(
                    "{metric} is {} {side} {}",
                    m.value,
                    limit.unwrap_or_default()
                );
                let after = bound.for_s * 1000;
                r.holds(id, AlertKind::Slo, from, after, m.value, message);
            }
            firing.append(&mut r.firing);
            rules.push(ProjectWatch {
                project: name.to_string(),
                rules: r.out,
            });
        }
        row.last_pass_ms = now;
        row.since = since;
        row.firing = firing;
        row.rules = rules;
        // A burn that ended, or a list an item has joined, has not been told yet.
        row.first_told.retain(|id, _| {
            row.firing.contains_key(id) && groups.get(id).is_none_or(|g| g.joined_ms < now)
        });
        row.groups = groups;
        row.metrics.retain(|k, _| kept.contains(k));
        row.told
            .retain(|_, at| now < at.saturating_add(TOLD_EVERY_MS));
        self.store.atomic(|s| s.put_watch(&row))?;
        self.watch_alerts(now)?;
        self.relist(now, &row)
    }

    /// An alert that lists items says those of this pass. Its ack covered the ones listed then:
    /// with one more it is told again, with the next repeat.
    fn relist(&mut self, now: u64, row: &WatchRow) -> Result<()> {
        for (id, group) in &row.groups {
            let (Some(f), Some(had)) = (row.firing.get(id), self.store.alert(id)?) else {
                continue;
            };
            let mut a = had.clone();
            a.message.clone_from(&f.message);
            a.since = rfc3339(f.since_ms);
            if group.joined_ms == now {
                a.acked = None;
            }
            if a != had {
                self.store.atomic(|s| s.put_alert(&a))?;
            }
        }
        Ok(())
    }

    /// The alarm command started at `at` has told the alert `id`.
    pub(super) fn told(&mut self, id: &str, at: u64) -> Result<()> {
        let mut row = self.store.watch()?;
        // A command started before the newest item joined did not name it.
        let early = row.groups.get(id).is_some_and(|g| at < g.joined_ms);
        if early || row.first_told.contains_key(id) {
            return Ok(());
        }
        row.first_told.insert(id.to_string(), at);
        self.store.atomic(|s| s.put_watch(&row))
    }

    /// The numbers a probe of `project` brought; only those `watch.slo` asks for are kept.
    pub(super) fn take_metrics(
        &mut self,
        now: u64,
        project: &str,
        metrics: &[(String, f64)],
    ) -> Result<()> {
        if metrics.is_empty() {
            return Ok(());
        }
        let Some(watch) = self.store.project(project)?.and_then(|p| p.watch) else {
            return Ok(());
        };
        let mut row = self.store.watch()?;
        for (name, value) in metrics {
            if watch.config.slo.contains_key(name) {
                let metric = Metric {
                    value: *value,
                    at_ms: now,
                };
                row.metrics.insert(format!("{project}\n{name}"), metric);
            }
        }
        self.store.atomic(|s| s.put_watch(&row))
    }

    /// The alerts of the watch that burn, as the last pass and the last alarm command left them.
    pub(super) fn watch_wanted(&self) -> Result<Vec<Alert>> {
        let row = self.store.watch()?;
        let mut out: Vec<Alert> = (row.firing.into_iter())
            .map(|(id, f)| Alert {
                id,
                kind: f.kind,
                since: rfc3339(f.since_ms),
                project: Some(f.project),
                run_id: None,
                message: f.message,
                notified: None,
                acked: None,
            })
            .collect();
        if let Some(u) = row.undelivered {
            out.push(Alert {
                id: undelivered_id(u.code),
                kind: AlertKind::AlarmUndelivered,
                since: rfc3339(u.since_ms),
                project: None,
                run_id: None,
                message: format!("alarms are not delivered: {}", u.reason),
                notified: None,
                acked: None,
            });
        }
        Ok(out)
    }

    /// How an alarm command ended: a failure is an alarm of its own, a success ends it.
    pub(super) fn delivery(&mut self, now: u64, code: i64, telegram: bool) -> Result<()> {
        let mut row = self.store.watch()?;
        let next = (code != 0).then(|| Undelivered {
            code,
            reason: reason_of(code, telegram),
            since_ms: (row.undelivered.as_ref())
                .filter(|u| u.code == code)
                .map_or(now, |u| u.since_ms),
        });
        if row.undelivered == next {
            return Ok(());
        }
        row.undelivered = next;
        self.store.atomic(|s| s.put_watch(&row))
    }

    /// The line about an undelivered alarm for the panes, when it is time for it: at most once
    /// an hour for a reason. The caller queues it then.
    pub(super) fn undelivered_line(&mut self, now: u64, id: &str) -> Result<Option<String>> {
        let mut row = self.store.watch()?;
        let Some(u) = row
            .undelivered
            .clone()
            .filter(|u| undelivered_id(u.code) == id)
        else {
            return Ok(None);
        };
        let key = u.code.to_string();
        let told = row.told.get(&key).copied();
        if told.is_some_and(|at| at <= now && now < at.saturating_add(TOLD_EVERY_MS)) {
            return Ok(None);
        }
        row.told.insert(key, now);
        self.store.atomic(|s| s.put_watch(&row))?;
        Ok(Some(word("undelivered").replace("{}", &u.reason)))
    }

    /// How often `a` is told again: the watch of its project says it for its own alerts.
    pub(super) fn repeat_of(&self, a: &Alert, default_ms: u64) -> Result<u64> {
        if !waits_for_ack(a.kind) {
            return Ok(default_ms);
        }
        let project = a.project.as_deref().unwrap_or_default();
        let watch = self.store.project(project)?.and_then(|p| p.watch);
        Ok(watch
            .map_or_else(WatchConfig::default, |w| w.config)
            .repeat_s
            * 1000)
    }

    /// The poll of Telegram is worth a call: an alert of the watch was told and nobody acked.
    pub(super) fn awaits_ack(&self) -> Result<bool> {
        Ok((self.store.alerts()?.iter())
            .any(|a| waits_for_ack(a.kind) && a.acked.is_none() && a.notified.is_some()))
    }

    pub(super) fn poll_offset(&self) -> Result<u64> {
        Ok(self.store.watch()?.poll_offset)
    }

    /// The `ack`s the poll found. A message acks only what had been told before it was sent.
    pub(super) fn polled(&mut self, now: u64, offset: u64, acks: &[PolledAck]) -> Result<()> {
        let mut row = self.store.watch()?;
        row.poll_offset = offset.max(row.poll_offset);
        self.store.atomic(|s| s.put_watch(&row))?;
        for ack in acks {
            for mut a in self.store.alerts()? {
                let named = ack.id.as_ref().is_none_or(|id| *id == a.id);
                if !named || a.acked.is_some() {
                    continue;
                }
                if !waits_for_ack(a.kind) {
                    if ack.id.is_some() {
                        let kind = kind_name(a.kind);
                        let why = format!("{kind} does not wait for an ack");
                        self.lines
                            .push(format!("ack {} by telegram refused: {why}", a.id));
                    }
                    continue;
                }
                // Telegram counts whole seconds.
                let told = row.first_told.get(&a.id);
                if told.is_some_and(|&at| at <= ack.at_ms + 999) {
                    a.acked = Some(Acked {
                        by: "telegram".into(),
                        at: rfc3339(now),
                    });
                    self.lines.push(format!("ack {} by telegram", a.id));
                    self.store.atomic(|s| s.put_alert(&a))?;
                }
            }
        }
        Ok(())
    }

    pub(super) fn ack(&mut self, now: u64, a: AckArgs) -> Reply<Value> {
        if a.alert_id.is_empty() || a.alert_id.len() > ID_MAX {
            return Err(invalid("alert_id must be 1 to 256 bytes", "alert_id"));
        }
        let by = a.by.unwrap_or_else(|| "cli".into());
        if by.is_empty() || by.len() > BY_MAX || by.chars().any(char::is_control) {
            return Err(invalid("by must be 1 to 64 bytes of text", "by"));
        }
        let Some(mut alert) = self.store.alert(&a.alert_id)? else {
            let why = format!("no alert {}", clip(&a.alert_id));
            return Err(ErrorBody::new(ErrorCode::NotFound, why));
        };
        if !waits_for_ack(alert.kind) {
            let why = format!("{} does not wait for an ack", kind_name(alert.kind));
            return Err(invalid(why, "alert_id"));
        }
        if alert.acked.is_none() {
            self.lines.push(format!("ack {} by {by}", alert.id));
            alert.acked = Some(Acked {
                by,
                at: rfc3339(now),
            });
            self.store.atomic(|s| s.put_alert(&alert))?;
        }
        to_value(&AckResult { alert })
    }

    /// The watch as `watch` and `status` show it, of `project` only when named.
    pub(super) fn watch_view(&self, project: Option<&str>) -> Result<WatchResult> {
        let row = self.store.watch()?;
        let alerts = self.store.alerts()?;
        let mut projects = row.rules;
        projects.retain(|p| project.is_none_or(|name| name == p.project));
        for rule in projects.iter_mut().flat_map(|p| p.rules.iter_mut()) {
            rule.acked = (alerts.iter())
                .find(|a| a.id == rule.id)
                .and_then(|a| a.acked.clone());
        }
        Ok(WatchResult {
            last_pass_at: (row.last_pass_ms > 0).then(|| rfc3339(row.last_pass_ms)),
            projects,
        })
    }

    pub(super) fn watch_cmd(&self, a: WatchArgs) -> Reply<Value> {
        to_value(&self.watch_view(a.project.as_deref())?)
    }
}

/// The period of a trigger as the list writes it: `every 600s` or `at 10:00`. An order that
/// waits for events has none.
fn period_ms(trigger: &str) -> Option<u64> {
    if trigger.starts_with("at ") {
        return Some(DAY_MS);
    }
    let secs = trigger.strip_prefix("every ")?.strip_suffix('s')?;
    secs.parse::<u64>().ok().map(|s| s.saturating_mul(1000))
}

/// Whether the pane still holds the session: `None` when herdr did not say.
fn probe(herdr: &dyn Herdr, pane: &str, session: &str) -> Option<bool> {
    match look(herdr, pane) {
        Ok(seen) => Some(seen.session.as_deref().is_none_or(|s| s == session)),
        Err(e) if herdr::classify(&e) == Trouble::Gone => Some(false),
        Err(e) if e == super::nudge::NOT_CLAUDE => Some(false),
        Err(_) => None,
    }
}

/// One pass: herdr is asked about the panes with the core unlocked, then the rules run.
pub fn pass<S: Store, E: Executor>(
    core: &Mutex<Core<S, E>>,
    herdr: &dyn Herdr,
    now: u64,
    log: &dyn Fn(&str),
) {
    let lock = || core.lock().unwrap_or_else(|e| e.into_inner());
    let panes = lock().watch_panes().unwrap_or_else(|e| {
        log(&format!("watch: {e}"));
        Vec::new()
    });
    let alive: BTreeMap<String, bool> = (panes.into_iter())
        .filter_map(|(session, pane)| probe(herdr, &pane, &session).map(|alive| (session, alive)))
        .collect();
    let mut core = lock();
    if let Err(e) = core.watch_pass(now, &alive) {
        log(&format!("watch: {e}"));
    }
    core.lines.drain(..).for_each(|line| log(&line));
}

#[cfg(test)]
#[path = "watch_tests.rs"]
mod tests;
