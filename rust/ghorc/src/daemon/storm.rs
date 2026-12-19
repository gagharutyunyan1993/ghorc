//! Starts of one name, one count for two holds (protocol 4.13). A storm: 3 starts in 10 minutes,
//! refused until `clear --storm`. The quarantine: more than 5 in an hour, refused until the hour
//! has room again. The name is the `title` of a session or of an `expect`, or
//! `<project>/review:<branch>` of the runs of `review_cmd` that could not start.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

/// Starts of one name within `WINDOW_MS` that make a storm.
const TRIES: usize = 3;
const WINDOW_MS: u64 = 10 * 60_000;
/// More starts of one name than this within `HOUR_MS` quarantine it.
const STARTS_MOST: usize = 5;
const HOUR_MS: u64 = 60 * 60_000;
/// Names refused at once; the oldest gives way.
const NAMES_KEPT: usize = 32;
/// Starts remembered for one name.
const PER_NAME: usize = 16;

/// By name: when it started, and which start it was.
type Starts = BTreeMap<String, Vec<(u64, String)>>;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Storm {
    /// The starts of the last hour that were asked for: an `expect` by its pane, a review by
    /// its run.
    tries: Starts,
    /// The names in a storm, with the moment it began.
    pub blocked: BTreeMap<String, u64>,
    /// The starts of the last hour that only the `session` of the worker told of, by its id.
    seen: Starts,
    /// The sessions counted within the hour: `/compact` and `--resume` start nothing.
    ids: BTreeMap<String, u64>,
    pub quarantine: BTreeMap<String, Quarantine>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Quarantine {
    pub since_ms: u64,
    pub until_ms: u64,
    /// Whose lead is told.
    pub project: Option<String>,
    /// Held until `clear --storm`, whatever room the hour has (an action of the flow).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub held: bool,
}

fn keep_hour(starts: &mut Starts, now: u64) {
    starts.retain(|_, list| {
        list.retain(|t| now.saturating_sub(t.0) < HOUR_MS);
        !list.is_empty()
    });
}

fn push(starts: &mut Starts, name: &str, at_ms: u64, once: &str) {
    let list = starts.entry(name.to_string()).or_default();
    if list.len() >= PER_NAME {
        list.remove(0);
    }
    list.push((at_ms, once.to_string()));
}

/// Makes room for `name` in a list of at most `NAMES_KEPT`.
fn make_room<T>(list: &mut BTreeMap<String, T>, name: &str, since: impl Fn(&T) -> u64) {
    if list.len() < NAMES_KEPT || list.contains_key(name) {
        return;
    }
    let oldest = (list.iter())
        .min_by_key(|(_, held)| since(held))
        .map(|(name, _)| name.clone());
    oldest.and_then(|name| list.remove(&name));
}

impl Storm {
    fn prune(&mut self, now: u64) {
        keep_hour(&mut self.tries, now);
        keep_hour(&mut self.seen, now);
        self.ids.retain(|_, at| now.saturating_sub(*at) < HOUR_MS);
    }

    /// The moment of each different start of `name` in the hour, the oldest first. A start that
    /// was repeated counts once, with its last moment.
    fn starts(&self, name: &str) -> Vec<u64> {
        let mut last = BTreeMap::new();
        for list in [&self.tries, &self.seen] {
            for (at, once) in list.get(name).into_iter().flatten() {
                let kept = last.entry(once.as_str()).or_insert(*at);
                *kept = (*kept).max(*at);
            }
        }
        let mut moments: Vec<u64> = last.into_values().collect();
        moments.sort_unstable();
        moments
    }

    /// Holds `name` until a start more would be no more than `STARTS_MOST` in the hour.
    fn hold(&mut self, name: &str, now: u64, project: Option<&str>) {
        let moments = self.starts(name);
        let Some(first) = moments.len().checked_sub(STARTS_MOST) else {
            return;
        };
        let until_ms = moments[first] + HOUR_MS;
        make_room(&mut self.quarantine, name, |q| q.since_ms);
        let q = (self.quarantine.entry(name.to_string())).or_insert_with(|| Quarantine {
            since_ms: now,
            ..Quarantine::default()
        });
        q.until_ms = until_ms;
        q.project = project.map(str::to_string).or(q.project.take());
    }

    /// A start of `name` at `at_ms` that may make a storm; `once` counts once (the pane of an
    /// `expect`, the run of a review), so that a repeat of the same request is no new start.
    pub fn hit(&mut self, name: &str, once: &str, at_ms: u64) {
        self.prune(at_ms);
        if self.blocked.contains_key(name) {
            return;
        }
        let recent = |t: &&(u64, String)| at_ms.saturating_sub(t.0) < WINDOW_MS;
        let list = self.tries.get(name).into_iter().flatten().filter(recent);
        let mut seen: BTreeSet<&str> = list.map(|t| t.1.as_str()).collect();
        if seen.insert(once) {
            let count = seen.len();
            push(&mut self.tries, name, at_ms, once);
            if count < TRIES {
                return;
            }
        } else if seen.len() < TRIES {
            return;
        }
        make_room(&mut self.blocked, name, |since| *since);
        self.blocked.insert(name.to_string(), at_ms);
    }

    /// An `expect` of `name` in `pane`. `false`: it would be the sixth start of the hour; the
    /// name is quarantined and nothing is counted.
    pub fn expect_start(
        &mut self,
        name: &str,
        pane: &str,
        now: u64,
        project: Option<&str>,
    ) -> bool {
        self.prune(now);
        let new = (self.tries.get(name).into_iter().flatten()).all(|(_, once)| once != pane);
        if new && self.starts(name).len() >= STARTS_MOST {
            self.hold(name, now, project);
            return false;
        }
        self.hit(name, pane, now);
        true
    }

    /// The first `session` of a worker. A session in a pane that an `expect` named is the start
    /// of that `expect`; it cannot be refused, so the sixth only quarantines the name.
    pub fn session_start(
        &mut self,
        name: &str,
        pane: Option<&str>,
        session_id: &str,
        now: u64,
        project: Option<&str>,
    ) {
        self.prune(now);
        if self.ids.insert(session_id.to_string(), now).is_some() {
            return;
        }
        let asked = (self.tries.get(name).into_iter().flatten())
            .any(|(_, once)| Some(once.as_str()) == pane);
        if asked {
            return;
        }
        push(&mut self.seen, name, now, session_id);
        if self.quarantine.contains_key(name) || self.starts(name).len() > STARTS_MOST {
            self.hold(name, now, project);
        }
    }

    /// A start of an action of the flow (`<project>/flow:<item>:<stage>`, protocol 4.16) by its
    /// run `run_id`. `false`: it would be the sixth start of the hour; the name is quarantined
    /// until `clear --storm` (never lifted by the clock) and nothing is counted. Only a start
    /// that failed counts for a storm (`hit`).
    pub fn flow_start(&mut self, name: &str, run_id: &str, now: u64, project: &str) -> bool {
        self.prune(now);
        if self.quarantined(name, now).is_some() {
            return false;
        }
        let known = |l: Option<&Vec<(u64, String)>>| {
            (l.into_iter().flatten()).any(|(_, once)| once == run_id)
        };
        let new = !known(self.tries.get(name)) && !known(self.seen.get(name));
        if new && self.starts(name).len() >= STARTS_MOST {
            self.hold(name, now, Some(project));
            if let Some(q) = self.quarantine.get_mut(name) {
                q.held = true;
            }
            return false;
        }
        if new {
            push(&mut self.seen, name, now, run_id);
        }
        true
    }

    /// Until when `name` is quarantined at `now` (one held until the word: as long as it is).
    pub fn quarantined(&self, name: &str, now: u64) -> Option<u64> {
        (self.quarantine.get(name))
            .filter(|q| q.held || now < q.until_ms)
            .map(|q| q.until_ms)
    }

    /// Drops the quarantines that have ended. A clock that went back stretches none.
    pub fn expire(&mut self, now: u64) {
        for list in [&mut self.tries, &mut self.seen] {
            for (at, _) in list.values_mut().flatten() {
                *at = (*at).min(now);
            }
        }
        self.ids.values_mut().for_each(|at| *at = (*at).min(now));
        for q in self.quarantine.values_mut() {
            q.until_ms = q.until_ms.min(now + HOUR_MS);
        }
        self.quarantine.retain(|_, q| q.held || now < q.until_ms);
    }

    /// `false`: there was neither a storm nor a quarantine of this name.
    pub fn clear(&mut self, name: &str) -> bool {
        self.tries.remove(name);
        self.seen.remove(name);
        let storm = self.blocked.remove(name).is_some();
        let held = self.quarantine.remove(name).is_some();
        storm || held
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: u64 = 60_000;

    #[test]
    fn the_sixth_start_of_a_flow_action_in_an_hour_is_quarantined() {
        let mut s = Storm::default();
        for n in 0..5 {
            let run = format!("flow:r{n}");
            assert!(s.flow_start("p/flow:a:x", &run, n * MIN, "p"), "{n}");
            // The same run again is no new start.
            assert!(s.flow_start("p/flow:a:x", &run, n * MIN, "p"));
        }
        // Five starts are no storm: only failed starts make one.
        assert!(s.blocked.is_empty());
        assert!(!s.flow_start("p/flow:a:x", "flow:r5", 6 * MIN, "p"));
        let until = s.quarantined("p/flow:a:x", 6 * MIN).unwrap();
        assert_eq!(until, HOUR_MS);
        assert_eq!(s.quarantine["p/flow:a:x"].project.as_deref(), Some("p"));
        // Held until the word: the hour that has room again lifts nothing.
        let later = 6 * MIN + 3 * HOUR_MS;
        s.expire(later);
        assert!(s.quarantined("p/flow:a:x", later).is_some());
        assert!(!s.flow_start("p/flow:a:x", "flow:r6", later, "p"));
        assert!(s.flow_start("p/flow:b:x", "flow:q", 6 * MIN, "p"));
        assert!(s.clear("p/flow:a:x"));
        assert!(s.flow_start("p/flow:a:x", "flow:r5", later + MIN, "p"));
    }

    #[test]
    fn three_in_ten_minutes_are_a_storm() {
        let mut s = Storm::default();
        s.hit("a", "1", 0);
        s.hit("a", "2", 1);
        // The first one is out of the window by now.
        s.hit("a", "3", WINDOW_MS);
        assert!(s.blocked.is_empty(), "{s:?}");
        s.hit("b", "1", WINDOW_MS);
        // A repeat is not counted.
        s.hit("a", "3", WINDOW_MS);
        assert!(s.blocked.is_empty(), "{s:?}");
        s.hit("a", "4", WINDOW_MS);
        assert_eq!(s.blocked.keys().collect::<Vec<_>>(), ["a"]);
        assert!(s.clear("a") && !s.clear("a"));
    }

    #[test]
    fn the_sixth_start_of_an_hour_is_refused_until_the_first_is_an_hour_old() {
        let mut s = Storm::default();
        for n in 0..5 {
            let pane = format!("p{n}");
            assert!(s.expect_start("a", &pane, n * 11 * MIN, Some("x")), "{n}");
        }
        assert!(s.quarantined("a", 44 * MIN).is_none() && s.blocked.is_empty());
        // The same pane again is no new start.
        assert!(s.expect_start("a", "p0", 45 * MIN, None));
        assert!(!s.expect_start("a", "p5", 55 * MIN, Some("x")));
        // p0 was repeated at minute 45, so p1 (minute 11) is the oldest now.
        assert_eq!(s.quarantined("a", 55 * MIN), Some(11 * MIN + HOUR_MS));
        s.expire(11 * MIN + HOUR_MS);
        assert!(s.quarantine.is_empty(), "{s:?}");
        assert!(s.expect_start("a", "p5", 11 * MIN + HOUR_MS, None));
    }

    #[test]
    fn a_session_counts_unless_its_pane_was_asked_for_or_its_id_was_counted() {
        let mut s = Storm::default();
        assert!(s.expect_start("a", "p1", 0, None));
        // The session of that expect, and after `/compact` the same one.
        s.session_start("a", Some("p1"), "s1", MIN, Some("x"));
        s.session_start("a", Some("p9"), "s1", MIN, Some("x"));
        assert_eq!(s.starts("a").len(), 1, "{s:?}");
        for n in 2..=5 {
            s.session_start("a", None, &format!("s{n}"), n * MIN, Some("x"));
        }
        assert!(s.quarantine.is_empty(), "{s:?}");
        // Sessions make no storm, only the quarantine.
        assert!(s.blocked.is_empty(), "{s:?}");
        s.session_start("a", Some("p2"), "s6", 6 * MIN, Some("x"));
        // Six are in: the second of them has to leave.
        assert_eq!(s.quarantined("a", 6 * MIN), Some(2 * MIN + HOUR_MS));
        assert!(s.clear("a") && s.quarantine.is_empty());
    }
}
