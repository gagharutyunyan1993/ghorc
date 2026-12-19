//! What holds the service back (protocol 4.12 and 4.13), kept in the store: the limit of the
//! subscription, the fuse of the watch pass, the trouble of herdr and the storms of starts. A
//! restart loses none of it and raises no alarm a second time.

use std::hash::{BuildHasher, Hasher, RandomState};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::check::{Reply, invalid, rfc3339, to_value};
use super::core::{Core, Executor};
use super::core_watch::waits_limit;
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
/// The version probes an open breaker only when no call has gone to herdr this long after the
/// probe was due. Longer than the minute of the nudge pass: while there is work, its own call is
/// the probe, so a server that is stopped, where `--version` still answers, keeps the alarm.
pub const QUIET_MS: u64 = 65_000;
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

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Holds {
    pub limit: Option<SubLimit>,
    /// The last run with `uses: claude` that was short: when it ended and its key.
    short: Option<(u64, String)>,
    pub fuse: Fuse,
    pub herdr: HerdrHold,
    pub storm: Storm,
    /// The sessions of an older build have been looked at (`adopt_sessions`).
    adopted: bool,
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
    /// What `herdr --version` said last.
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

/// How the version is asked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VersionAsk {
    /// A call that says nothing of the server.
    Plain,
    /// The probe of an open breaker: its answer counts as that of any call.
    Probe,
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

    /// Whether the version of herdr is to be asked now, and how: at the start and every 10
    /// minutes. While the breaker is open, only as its probe after `QUIET_MS` with no other call.
    /// While no version is known and herdr did not answer: on the next cycles, then, after
    /// `FAILS` misses, every `PROBE_MS`.
    pub(super) fn version_due(&mut self, now: u64) -> Option<VersionAsk> {
        let herdr = self.store.holds().ok()?.herdr;
        let open = herdr.fails >= FAILS;
        let ask = if open && now >= herdr.pause_ms.saturating_add(QUIET_MS) {
            VersionAsk::Probe
        } else if let Some(at) = self.version_asked {
            let every = match self.version_misses {
                0 => VERSION_EVERY_MS,
                n if n < FAILS => 0,
                _ => PROBE_MS,
            };
            if open || (now >= at && now - at < every) {
                return None;
            }
            VersionAsk::Plain
        } else {
            VersionAsk::Plain
        };
        self.version_asked = Some(now);
        Some(ask)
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
        })
    }

    /// Keeps what `herdr --version` said; the version, when it is another one. `None` leaves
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
