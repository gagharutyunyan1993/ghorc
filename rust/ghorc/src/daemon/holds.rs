//! What holds the service back (protocol 4.12 and 4.13), kept in the store: the limit of the
//! subscription, the fuse of the watch pass, the trouble of herdr and the storms of starts. A
//! restart loses none of it and raises no alarm a second time.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::check::{Reply, invalid, rfc3339, to_value};
use super::core::{Core, Executor};
use super::store::*;
use super::storm::Storm;
use crate::proto::*;

/// A run with `uses: claude` that ends sooner than this after its start is short.
const SHORT_MS: u64 = 10_000;
/// How long a guessed limit stands.
const GUESS_MS: u64 = 3_600_000;
/// Failures of herdr in a row from which the service holds off and the alarm rings.
pub const FAILS: u32 = 5;
/// Versions told of, and codes logged, that are remembered.
const VERSIONS_KEPT: usize = 8;
const CODES_KEPT: usize = 16;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Holds {
    pub limit: Option<SubLimit>,
    /// The last run with `uses: claude` was short, and ended then.
    short_ms: Option<u64>,
    pub fuse: Fuse,
    pub herdr: HerdrHold,
    pub storm: Storm,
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
    /// Failures in a row, and the first of them.
    pub fails: u32,
    pub since_ms: Option<u64>,
    /// No call before this moment.
    pause_ms: u64,
    /// The version is to be asked again.
    recheck: bool,
    /// Unknown error codes that are in the log already.
    codes: Vec<String>,
}

fn keep(list: &mut Vec<String>, value: &str, kept: usize) {
    if list.len() >= kept {
        list.remove(0);
    }
    list.push(value.to_string());
}

impl Holds {
    /// A started run with `uses: claude` has ended. `exited`: by itself, with any code; only
    /// such a short one says anything about the subscription.
    pub fn claude_ran(&mut self, started_ms: u64, now: u64, exited: bool) {
        if now.saturating_sub(started_ms) >= SHORT_MS {
            self.short_ms = None;
            return;
        }
        if !exited || self.limit.is_some_and(|l| now < l.until_ms) {
            return;
        }
        if self.short_ms.take().is_none() {
            self.short_ms = Some(now);
            return;
        }
        self.limit = Some(SubLimit {
            until_ms: now + GUESS_MS,
            source: ResetSource::Guess,
        });
    }
}

impl<S: Store, E: Executor> Core<S, E> {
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

    /// A session shows the limit screen, or a reset time read on a screen.
    pub(super) fn screen_limit(&mut self, until_ms: u64) -> Result<()> {
        self.edit_holds(|h| {
            let later = (h.limit)
                .is_some_and(|l| l.source == ResetSource::Screen && l.until_ms >= until_ms);
            if !later {
                h.limit = Some(SubLimit {
                    until_ms,
                    source: ResetSource::Screen,
                });
            }
        })
    }

    /// `true`: the version of herdr is one the owner has verified, or none is known.
    fn verified(&self, herdr: &HerdrHold) -> bool {
        (herdr.version.as_ref()).is_none_or(|v| self.screen.herdr_verified.contains(v))
    }

    /// Whether G1 and G2 press keys: `screen_act`, and a herdr that was verified.
    pub(super) fn may_press(&self) -> bool {
        self.screen.screen_act && self.store.holds().is_ok_and(|h| self.verified(&h.herdr))
    }

    /// The failures in a row, while the service holds off at `now`.
    pub(super) fn herdr_paused(&self, now: u64) -> Option<u32> {
        let herdr = self.store.holds().ok()?.herdr;
        (now < herdr.pause_ms).then_some(herdr.fails)
    }

    /// What a call of herdr came to. `true`: an unknown error code, met for the first time.
    pub(super) fn herdr_called(
        &mut self,
        now: u64,
        failed: bool,
        code: Option<&str>,
    ) -> Result<bool> {
        let mut new = false;
        self.edit_holds(|h| {
            let herdr = &mut h.herdr;
            if failed {
                herdr.fails = herdr.fails.saturating_add(1);
                herdr.since_ms.get_or_insert(now);
                if herdr.fails >= FAILS {
                    // 1, 2, then 4 minutes.
                    herdr.pause_ms = now + (60_000 << (herdr.fails - FAILS).min(2));
                    herdr.recheck |= herdr.fails == FAILS;
                }
            } else if herdr.fails > 0 {
                herdr.recheck |= herdr.fails >= FAILS;
                (herdr.fails, herdr.since_ms, herdr.pause_ms) = (0, None, 0);
            }
            if let Some(code) = code
                && !herdr.codes.iter().any(|c| c == code)
            {
                keep(&mut herdr.codes, code, CODES_KEPT);
                new = true;
            }
        })?;
        Ok(new)
    }

    /// Takes the wish to ask for the version again.
    pub fn herdr_recheck(&mut self) -> bool {
        let wanted = self.store.holds().is_ok_and(|h| h.herdr.recheck);
        wanted && self.edit_holds(|h| h.herdr.recheck = false).is_ok()
    }

    /// Keeps what `herdr --version` said; the version, when it is another one. `None` leaves
    /// the last one.
    pub(super) fn herdr_version(&mut self, version: Option<String>) -> Result<Option<String>> {
        let Some(version) = version else {
            return Ok(None);
        };
        let new = self.store.holds()?.herdr.version.as_ref() != Some(&version);
        self.edit_holds(|h| h.herdr.version = Some(version.clone()))?;
        Ok(new.then_some(version))
    }

    pub(super) fn herdr_info(&self, herdr: &HerdrHold) -> Option<HerdrInfo> {
        let failing_since = (herdr.since_ms)
            .filter(|_| herdr.fails >= FAILS)
            .map(rfc3339);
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
        let mut done = ClearResult::default();
        if a.limit {
            let guess = (self.subscription(now)?).is_some_and(|l| l.source == ResetSource::Guess);
            self.edit_holds(|h| {
                h.short_ms = None;
                if guess {
                    h.limit = None;
                }
            })?;
            done.limit = guess;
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
