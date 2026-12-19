//! What holds the service back (protocol 4.12 and 4.13), kept in the store: the limit of the
//! subscription and its episode, the fuse of the watch pass, the trouble of herdr, the storms of
//! starts and the starts that took no work. A restart loses none of it and raises no alarm a
//! second time.

use std::hash::{BuildHasher, Hasher, RandomState};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::check::{Reply, invalid, rfc3339, to_value};
use super::core::{Core, Executor};
use super::core_watch::waits_limit;
use super::starts::IdleStarts;
use super::store::*;
use super::storm::Storm;
use crate::proto::*;

/// A run with `uses: claude` that ends sooner than this after its start is short.
const SHORT_MS: u64 = 10_000;
/// Two short runs further apart than this say nothing of each other.
const SHORT_APART_MS: u64 = 600_000;
/// How long a guessed limit stands.
const GUESS_MS: u64 = 3_600_000;
/// Failures of the link to herdr in a row that open the breaker: only a probe goes to herdr.
pub const FAILS: u32 = 3;
/// A probe comes no sooner than this after the last failure.
const PROBE_MS: u64 = 15_000;
/// The longest pause before a probe.
const PAUSE_MAX_MS: u64 = 60_000;
/// The first backoff; it doubles with each failed probe, up to `PAUSE_MAX_MS`.
const BACKOFF_MS: u64 = 1_000;
/// The alarm rings once the breaker has been open this long.
pub const OPEN_ALARM_MS: u64 = 120_000;
/// The version of a herdr that answered with an error or could not be read: never verified.
pub const UNKNOWN: &str = "unknown";
/// The version is asked again this long after it was.
const VERSION_EVERY_MS: u64 = 600_000;
/// Versions told of, and codes logged, that are remembered.
const VERSIONS_KEPT: usize = 8;
const CODES_KEPT: usize = 16;
/// While an episode is open: one continue line and one `expect` in this long.
const EPISODE_GAP_MS: u64 = 30 * 60_000;
/// An episode ends this long after the last refusal, if no limit stands.
const EPISODE_QUIET_MS: u64 = 70 * 60_000;
/// Refusals of two sessions this close open an episode.
const REFUSALS_APART_MS: u64 = 10 * 60_000;
/// A refusal is remembered for this long, unless a turn of its session ends well first.
const REFUSAL_KEPT_MS: u64 = 24 * 3_600_000;
const REFUSALS_KEPT: usize = 32;
/// Continue lines of one episode that were refused; then no more is typed.
const PROBES: u32 = 3;
/// For `RELEASE_MS` after an episode the waiting continue lines go one a look, this far apart.
const LINE_APART_MS: u64 = 30_000;
const RELEASE_MS: u64 = 3_600_000;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Holds {
    pub limit: Option<SubLimit>,
    /// The last run with `uses: claude` that was short: when it ended and its key.
    short: Option<(u64, String)>,
    pub fuse: Fuse,
    pub herdr: HerdrHold,
    pub storm: Storm,
    pub episode: Option<Episode>,
    /// The sessions refused by the limit with no turn that ended since: when and which.
    refused: Vec<(u64, String)>,
    /// A limit of the subscription was set: the next look opens its episode.
    limit_rose: bool,
    /// When the last episode ended, and when the last continue line went.
    released_ms: Option<u64>,
    line_ms: Option<u64>,
    /// By project: the worker starts that took no work (`starts`).
    pub idle_starts: std::collections::BTreeMap<String, IdleStarts>,
    /// The sessions of an older build have been looked at (`adopt_sessions`).
    adopted: bool,
    /// What the flow keeps between passes (protocol 4.16).
    pub flow: FlowHolds,
}

/// What the flow of the stages keeps in the holds: the events it has read and the red main
/// branches of the projects.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct FlowHolds {
    /// `seq` of the last event the flow has read; `None` before its first pass, which reads
    /// nothing of the past.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<u64>,
    /// By project: the main branch is red.
    pub main_red: std::collections::BTreeMap<String, MainRed>,
    /// By project: the moments the flow started an action, the last 10 minutes.
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub starts: std::collections::BTreeMap<String, Vec<u64>>,
    /// By project: paused by a storm of the flow since then, until `flow resume`.
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub paused: std::collections::BTreeMap<String, u64>,
}

/// The main branch of a project is red since `since_ms`, on `sha`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MainRed {
    pub sha: String,
    pub since_ms: u64,
    /// `failed` facts on this head in a row.
    pub fails: u32,
    /// The last event already in `fails`: the pass level counts the facts stored before it ran,
    /// so their events, read later, do not count again (one failure counts once).
    #[serde(default)]
    pub seq: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_probe_waits_15_s_then_the_backoff_with_a_spread() {
        // 1, 2, 4, 8 s: under the floor whatever the spread.
        for failed in 0..4 {
            assert_eq!(probe_wait(failed, 400), PROBE_MS, "{failed}");
        }
        assert_eq!((probe_wait(5, 0), probe_wait(5, 400)), (25_600, 38_400));
        assert_eq!((probe_wait(6, 0), probe_wait(30, 0)), (48_000, 48_000));
        assert_eq!(probe_wait(30, 400), PAUSE_MAX_MS);
    }
}

/// The limit episode (protocol 4.12): one for the machine, as the subscription is.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Episode {
    pub since_ms: u64,
    pub source: EpisodeSource,
    last_refusal_ms: u64,
    /// The last `expect` it let pass: when and for which pane.
    #[serde(default)]
    fresh: Option<(u64, String)>,
    /// When the last continue line went, and whose it was while its turn has not ended.
    #[serde(default)]
    probe_ms: Option<u64>,
    #[serde(default)]
    probe_session: Option<String>,
    /// Continue lines that were refused.
    #[serde(default)]
    refused_probes: u32,
}

impl Episode {
    fn next_fresh(&self, now: u64) -> Option<u64> {
        let at = self.fresh.as_ref().map(|(at, _)| at + EPISODE_GAP_MS);
        at.filter(|at| now < *at)
    }

    pub(super) fn view(&self, now: u64) -> EpisodeInfo {
        EpisodeInfo {
            since: rfc3339(self.since_ms),
            source: self.source,
            next_fresh_at: self.next_fresh(now).map(rfc3339),
        }
    }

    fn probe_held(&self, now: u64) -> Option<String> {
        if self.refused_probes >= PROBES {
            return Some(format!(
                "limit episode: {PROBES} continue lines were refused"
            ));
        }
        let next = self.probe_ms.map(|at| at + EPISODE_GAP_MS);
        let next = next.filter(|at| now < *at)?;
        Some(format!(
            "limit episode: next continue line at {}",
            rfc3339(next)
        ))
    }

    /// Why an `expect` for `pane` is refused now; a repeat of the one that passed is not.
    pub(super) fn expect_held(&self, pane: &str, now: u64) -> Option<String> {
        let passed = self.fresh.as_ref().is_some_and(|(_, p)| p == pane);
        let next = self.next_fresh(now).filter(|_| !passed)?;
        Some(format!("limit episode, next start at {}", rfc3339(next)))
    }
}

/// The limit of the subscription: one for the machine.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct SubLimit {
    pub until_ms: u64,
    /// `screen`: a session showed the limit screen; `guess`: short runs in a row.
    pub source: ResetSource,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Fuse {
    /// Why the last watch pass changed nothing.
    pub suspect: Option<String>,
    /// When the alarm was last raised.
    pub alarmed_ms: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct HerdrHold {
    /// The version of the server of herdr, as it said last.
    pub version: Option<String>,
    /// The versions the alarm has rung for.
    pub alarmed: Vec<String>,
    /// Failures of the link in a row.
    pub fails: u32,
    /// Since when the breaker is open.
    pub since_ms: Option<u64>,
    /// While it is open: no probe before this moment.
    pause_ms: u64,
    /// Unknown error codes that are in the log already.
    codes: Vec<String>,
}

/// What a call of herdr changed.
#[derive(Debug, Default, Clone, Copy)]
pub struct Called {
    /// An open breaker closed.
    pub closed: bool,
    /// An unknown error code, met for the first time.
    pub new_code: bool,
}

/// The wait before the next probe after `failed` probes: the backoff with a spread of 20 % either
/// way (`dice`), at least `PROBE_MS` and at most `PAUSE_MAX_MS`.
fn probe_wait(failed: u32, dice: u64) -> u64 {
    let backoff = (BACKOFF_MS << failed.min(6)).min(PAUSE_MAX_MS);
    (backoff * (800 + dice % 401) / 1000).clamp(PROBE_MS, PAUSE_MAX_MS)
}

fn keep(list: &mut Vec<String>, value: &str, kept: usize) {
    if list.len() >= kept {
        list.remove(0);
    }
    list.push(value.to_string());
}

impl Holds {
    /// A started run with `uses: claude` has ended. `exited`: by itself, with any code; only
    /// such a short one says anything about the subscription. `key`: what a retry of the same
    /// work shares; none for a review of the service, whose broken command is no limit.
    pub fn claude_ran(&mut self, key: Option<&str>, started_ms: u64, now: u64, exited: bool) {
        if now.saturating_sub(started_ms) >= SHORT_MS {
            self.short = None;
            return;
        }
        let Some(key) = key else {
            return;
        };
        if !exited || self.limit.is_some_and(|l| now < l.until_ms) {
            return;
        }
        let second = (self.short.as_ref())
            .is_some_and(|(at, one)| now.saturating_sub(*at) < SHORT_APART_MS && one != key);
        if !second {
            self.short = Some((now, key.to_string()));
            return;
        }
        self.short = None;
        self.limit = Some(SubLimit {
            until_ms: now + GUESS_MS,
            source: ResetSource::Guess,
        });
        self.limit_rose = true;
    }

    /// Opens the episode, or takes `now` for its last refusal.
    fn open_episode(&mut self, source: EpisodeSource, now: u64) {
        match &mut self.episode {
            Some(e) => e.last_refusal_ms = now,
            None => {
                self.episode = Some(Episode {
                    since_ms: now,
                    source,
                    last_refusal_ms: now,
                    fresh: None,
                    probe_ms: None,
                    probe_session: None,
                    refused_probes: 0,
                });
            }
        }
    }

    /// A turn of `session` was refused by the limit (`StopFailure` with `rate_limit`).
    pub(super) fn refusal(&mut self, session: &str, now: u64) {
        (self.refused).retain(|(at, _)| now.saturating_sub(*at) < REFUSAL_KEPT_MS);
        let again = self.refused.iter().any(|(_, s)| s == session);
        let other = (self.refused.iter())
            .any(|(at, s)| s != session && now.saturating_sub(*at) <= REFUSALS_APART_MS);
        self.refused.retain(|(_, s)| s != session);
        if self.refused.len() >= REFUSALS_KEPT {
            self.refused.remove(0);
        }
        self.refused.push((now, session.to_string()));
        if let Some(e) = &mut self.episode {
            e.last_refusal_ms = now;
            if e.probe_session.as_deref() == Some(session) {
                e.probe_session = None;
                e.refused_probes += 1;
            }
        } else if other {
            self.open_episode(EpisodeSource::Sessions, now);
        } else if again {
            self.open_episode(EpisodeSource::Again, now);
        }
    }

    /// Why no continue line goes now: the episode, or the queue that waited for its end.
    pub(super) fn line_held(&self, now: u64) -> Option<String> {
        if let Some(e) = &self.episode {
            return e.probe_held(now);
        }
        let recent = |at: Option<u64>, ms| at.is_some_and(|at| now.saturating_sub(at) < ms);
        (recent(self.released_ms, RELEASE_MS) && recent(self.line_ms, LINE_APART_MS))
            .then(|| "after the limit episode the continue lines go one at a time".to_string())
    }

    /// A turn of `session` ended well. That of the continue line says the subscription serves.
    pub(super) fn turn_ended(&mut self, session: &str, now: u64) {
        self.refused.retain(|(_, s)| s != session);
        let probe = (self.episode.as_ref()).and_then(|e| e.probe_session.as_deref());
        if probe == Some(session) {
            self.close_episode(now);
        }
    }

    /// The continue line of `session` has gone.
    pub(super) fn line_went(&mut self, session: &str, now: u64) {
        self.line_ms = Some(now);
        if let Some(e) = &mut self.episode {
            (e.probe_ms, e.probe_session) = (Some(now), Some(session.to_string()));
        }
    }

    /// An `expect` for `pane` has passed.
    pub(super) fn expect_passed(&mut self, pane: &str, now: u64) {
        if let Some(e) = &mut self.episode
            && e.fresh.as_ref().is_none_or(|(_, p)| p != pane)
        {
            e.fresh = Some((now, pane.to_string()));
        }
    }

    /// `false`: none was open.
    fn close_episode(&mut self, now: u64) -> bool {
        self.refused.clear();
        self.limit_rose = false;
        let open = self.episode.take().is_some();
        if open {
            self.released_ms = Some(now);
        }
        open
    }

    /// What the passing of time does to the episode: a limit that was set opens it, a quiet one
    /// ends it. The quiet of the episode of a limit starts no sooner than its reset, so that its
    /// continue line goes after it.
    pub(super) fn pass_episode(&mut self, now: u64) {
        let limited = self.limit.is_some_and(|l| now < l.until_ms);
        if std::mem::take(&mut self.limit_rose) && limited {
            self.open_episode(EpisodeSource::Limit, now);
        }
        let quiet = self.episode.as_ref().is_some_and(|e| {
            let reset = (self.limit)
                .filter(|_| e.source == EpisodeSource::Limit)
                .map_or(0, |l| l.until_ms);
            now.saturating_sub(e.last_refusal_ms.max(reset)) >= EPISODE_QUIET_MS
        });
        if quiet && !limited {
            self.close_episode(now);
        }
    }

    /// Why the ladder stands (protocol 4.15): the cause rings on its own.
    pub(super) fn frozen(&self, now: u64) -> bool {
        self.herdr.since_ms.is_some()
            || self.limit.is_some_and(|l| now < l.until_ms)
            || self.episode.is_some()
    }

    /// Why no start is counted as empty (protocol 4.15). Unlike `frozen` it leaves herdr out:
    /// the starts are watched without it.
    pub(super) fn limited(&self, now: u64) -> bool {
        self.limit.is_some_and(|l| now < l.until_ms) || self.episode.is_some()
    }

    /// A clock that went back stretches no hold of the episode.
    fn clamp_episode(&mut self, now: u64) {
        self.refused.iter_mut().for_each(|r| r.0 = r.0.min(now));
        self.released_ms = self.released_ms.map(|at| at.min(now));
        self.line_ms = self.line_ms.map(|at| at.min(now));
        if let Some(e) = &mut self.episode {
            e.since_ms = e.since_ms.min(now);
            e.last_refusal_ms = e.last_refusal_ms.min(now);
            e.probe_ms = e.probe_ms.map(|at| at.min(now));
            if let Some((at, _)) = &mut e.fresh {
                *at = (*at).min(now);
            }
        }
    }
}

impl<S: Store, E: Executor> Core<S, E> {
    /// The first start over a base of 2.0.14, which showed a quiet session as `lost` and marked
    /// none: they are marked now, with no event and no report, so the fuse does not count them.
    pub(super) fn adopt_sessions(&mut self, now: u64) -> Result<()> {
        if self.store.holds()?.adopted {
            return Ok(());
        }
        let ttl_ms = defaults::SESSION_TTL_S * 1000;
        self.store.atomic(|s| {
            for mut row in s.sessions()? {
                if now.saturating_sub(row.last_ms) > ttl_ms && !waits_limit(&row, now, false) {
                    (row.lost, row.reported_ms) = (true, Some(now));
                    s.put_session(&row)?;
                }
            }
            let mut holds = s.holds()?;
            holds.adopted = true;
            s.put_holds(&holds)
        })
    }

    pub(super) fn edit_holds(&mut self, change: impl FnOnce(&mut Holds)) -> Result<()> {
        self.store.atomic(|s| {
            let was = s.holds()?;
            let mut holds = was.clone();
            change(&mut holds);
            if holds != was {
                s.put_holds(&holds)?;
            }
            Ok(())
        })
    }

    /// The limit of the subscription that stands at `now`.
    pub(super) fn subscription(&self, now: u64) -> Result<Option<SubLimit>> {
        Ok((self.store.holds()?.limit).filter(|l| now < l.until_ms))
    }

    /// A new reading of a limit screen. It replaces what stood, also with an earlier reset.
    pub(super) fn screen_limit(&mut self, until_ms: u64) -> Result<()> {
        self.edit_holds(|h| {
            h.limit = Some(SubLimit {
                until_ms,
                source: ResetSource::Screen,
            });
            h.limit_rose = true;
        })
    }

    /// `true`: the version of herdr is one the owner has verified, or none was ever asked for.
    /// A version that was asked for and not answered is not verified.
    fn verified(&self, herdr: &HerdrHold) -> bool {
        let known = |v: &String| v != UNKNOWN && self.screen.herdr_verified.contains(v);
        self.version_misses == 0 && herdr.version.as_ref().is_none_or(known)
    }

    /// Whether G1 and G2 press keys: `screen_act`, and a herdr that was verified.
    pub(super) fn may_press(&self) -> bool {
        self.screen.screen_act && self.store.holds().is_ok_and(|h| self.verified(&h.herdr))
    }

    /// The failures in a row, while the breaker lets no probe through at `now`.
    pub(super) fn herdr_paused(&self, now: u64) -> Option<u32> {
        let herdr = self.store.holds().ok()?.herdr;
        (now < herdr.pause_ms).then_some(herdr.fails)
    }

    /// What a call of herdr came to. `failed`: the link to it broke; any answer closes the
    /// breaker.
    pub(super) fn herdr_called(
        &mut self,
        now: u64,
        failed: bool,
        code: Option<&str>,
    ) -> Result<Called> {
        let mut said = Called::default();
        self.edit_holds(|h| {
            let herdr = &mut h.herdr;
            if failed {
                herdr.fails = herdr.fails.saturating_add(1);
                if herdr.fails >= FAILS {
                    herdr.since_ms.get_or_insert(now);
                    let dice = RandomState::new().build_hasher().finish();
                    herdr.pause_ms = now + probe_wait(herdr.fails - FAILS, dice);
                }
            } else if herdr.fails > 0 {
                said.closed = herdr.fails >= FAILS;
                (herdr.fails, herdr.since_ms, herdr.pause_ms) = (0, None, 0);
            }
            if let Some(code) = code
                && !herdr.codes.iter().any(|c| c == code)
            {
                keep(&mut herdr.codes, code, CODES_KEPT);
                said.new_code = true;
            }
        })?;
        Ok(said)
    }

    /// Whether the version of herdr is to be asked now: at the start and every 10 minutes. While
    /// the breaker is open, only and as soon as its probe is due. While no version is known and
    /// herdr did not answer: on the next cycles until the breaker opens.
    pub(super) fn version_due(&mut self, now: u64) -> bool {
        let Ok(holds) = self.store.holds() else {
            return false;
        };
        let herdr = holds.herdr;
        let open = herdr.fails >= FAILS;
        let due = if open && now >= herdr.pause_ms {
            true
        } else if let Some(at) = self.version_asked {
            let every = match self.version_misses {
                0 => VERSION_EVERY_MS,
                n if n < FAILS => 0,
                _ => PROBE_MS,
            };
            !open && (now < at || now - at >= every)
        } else {
            true
        };
        if due {
            self.version_asked = Some(now);
        }
        due
    }

    /// A clock that went back: a guessed limit and the pause of herdr reach no further from `now`
    /// than they did when they were set.
    pub(super) fn clamp_holds(&mut self, now: u64) -> Result<()> {
        self.edit_holds(|h| {
            if let Some(limit) = &mut h.limit
                && limit.source == ResetSource::Guess
            {
                limit.until_ms = limit.until_ms.min(now + GUESS_MS);
            }
            h.herdr.pause_ms = h.herdr.pause_ms.min(now + PAUSE_MAX_MS);
            h.herdr.since_ms = h.herdr.since_ms.map(|at| at.min(now));
            h.clamp_episode(now);
            h.storm.expire(now);
        })
    }

    /// Keeps what the server of herdr said of its version; the version, when it is another one. `None` leaves
    /// the last one.
    pub(super) fn herdr_version(&mut self, version: Option<String>) -> Result<Option<String>> {
        let Some(version) = version else {
            if self.store.holds()?.herdr.version.is_none() {
                self.version_misses = self.version_misses.saturating_add(1);
            }
            return Ok(None);
        };
        self.version_misses = 0;
        let new = self.store.holds()?.herdr.version.as_ref() != Some(&version);
        self.edit_holds(|h| h.herdr.version = Some(version.clone()))?;
        Ok(new.then_some(version))
    }

    pub(super) fn herdr_info(&self, herdr: &HerdrHold) -> Option<HerdrInfo> {
        let failing_since = herdr.since_ms.map(rfc3339);
        (herdr.version.is_some() || failing_since.is_some()).then(|| HerdrInfo {
            version: herdr.version.clone(),
            verified: self.verified(herdr),
            failing_since,
        })
    }

    /// The alarm of an unverified version, once for each version.
    pub(super) fn unverified<'a>(&self, herdr: &'a HerdrHold, burning: bool) -> Option<&'a str> {
        let version = herdr.version.as_deref()?;
        let told = herdr.alarmed.iter().any(|v| v == version);
        (!self.verified(herdr) && (burning || !told)).then_some(version)
    }

    /// Notes that the alarm of `version` has rung.
    pub(super) fn told_version(&mut self, version: &str) -> Result<()> {
        self.edit_holds(|h| {
            if !h.herdr.alarmed.iter().any(|v| v == version) {
                keep(&mut h.herdr.alarmed, version, VERSIONS_KEPT);
            }
        })
    }

    /// `clear` (protocol 4.12): for the lead and the console of the owner.
    pub(super) fn clear(&mut self, now: u64, a: ClearArgs) -> Reply<Value> {
        self.lead_only(a.pane.as_deref())?;
        if !a.limit && !a.probe && a.storm.is_none() {
            return Err(invalid("clear needs limit, probe or storm", "args"));
        }
        if a.screen && !a.limit {
            return Err(invalid("screen goes with limit", "screen"));
        }
        let mut done = ClearResult::default();
        if a.limit {
            let taken = (self.subscription(now)?)
                .is_some_and(|l| a.screen || l.source == ResetSource::Guess);
            self.edit_holds(|h| {
                h.short = None;
                if taken {
                    h.limit = None;
                }
                // Also while a screen limit stays: only a new refusal opens it again.
                done.episode = h.close_episode(now);
            })?;
            done.limit = taken;
        }
        if a.probe {
            done.probe = self.store.holds()?.fuse.suspect.is_some();
            self.observe(now, true)?;
        }
        if let Some(name) = &a.storm {
            self.edit_holds(|h| done.storm = h.storm.clear(name))?;
        }
        self.tick(now)?;
        to_value(&done)
    }
}

#[cfg(test)]
mod episode_tests {
    use super::*;

    const MIN: u64 = 60_000;

    #[test]
    fn the_episode_of_a_far_reset_waits_for_it_and_lets_the_line_go() {
        let until = 300 * MIN;
        let mut h = Holds {
            limit: Some(SubLimit {
                until_ms: until,
                source: ResetSource::Screen,
            }),
            limit_rose: true,
            ..Holds::default()
        };
        h.pass_episode(0);
        h.pass_episode(until + MIN);
        assert!(h.episode.is_some(), "closed right after the reset");
        assert_eq!(h.line_held(until + MIN), None);
        h.pass_episode(until + EPISODE_QUIET_MS - 1);
        assert!(h.episode.is_some());
        h.pass_episode(until + EPISODE_QUIET_MS);
        assert!(h.episode.is_none());
    }

    #[test]
    fn three_refused_lines_stop_the_lines_and_the_queue_goes_one_at_a_time() {
        let mut h = Holds::default();
        h.refusal("a", 0);
        h.refusal("s1", MIN);
        let mut now = 2 * MIN;
        for n in 0..3 {
            assert_eq!(h.line_held(now), None, "{n}");
            h.line_went("s1", now);
            assert!(
                h.line_held(now + 29 * MIN)
                    .unwrap()
                    .contains("next continue")
            );
            h.refusal("s1", now + MIN);
            now += 30 * MIN;
        }
        assert!(h.line_held(now).unwrap().contains("were refused"));
        // The expect goes on as before.
        assert_eq!(h.episode.as_ref().unwrap().expect_held("p", now), None);
        h.pass_episode(now + EPISODE_QUIET_MS);
        let now = now + EPISODE_QUIET_MS;
        assert!(h.episode.is_none());
        assert_eq!(h.line_held(now), None, "the first of the queue");
        h.line_went("x", now);
        assert!(h.line_held(now + 29_000).unwrap().contains("one at a time"));
        assert_eq!(h.line_held(now + LINE_APART_MS), None);
    }
}
