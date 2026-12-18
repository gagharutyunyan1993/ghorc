//! A storm of starts (protocol 4.13): the same name started again and again. The name is the
//! `title` of an `expect`, or `<project>/review:<branch>` of the runs of `review_cmd` that could
//! not start. A name in a storm is refused until `clear --storm`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Starts of one name within `WINDOW_MS` that make a storm.
const TRIES: usize = 3;
const WINDOW_MS: u64 = 10 * 60_000;
/// Names refused at once; the oldest gives way.
const NAMES_KEPT: usize = 32;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Storm {
    /// The starts of the last `WINDOW_MS`, by name.
    tries: BTreeMap<String, Vec<u64>>,
    /// The names in a storm, with the moment it began.
    pub blocked: BTreeMap<String, u64>,
}

impl Storm {
    /// One more start of `name` at `at_ms`.
    pub fn hit(&mut self, name: &str, at_ms: u64) {
        let recent = |t: &u64| at_ms.saturating_sub(*t) < WINDOW_MS;
        self.tries.retain(|_, tries| {
            tries.retain(recent);
            !tries.is_empty()
        });
        if self.blocked.contains_key(name) {
            return;
        }
        let tries = self.tries.entry(name.to_string()).or_default();
        tries.push(at_ms);
        if tries.len() < TRIES {
            return;
        }
        self.tries.remove(name);
        if self.blocked.len() >= NAMES_KEPT {
            let oldest = (self.blocked.iter())
                .min_by_key(|(_, since)| **since)
                .map(|(name, _)| name.clone());
            oldest.and_then(|name| self.blocked.remove(&name));
        }
        self.blocked.insert(name.to_string(), at_ms);
    }

    /// `false`: there was no storm of this name.
    pub fn clear(&mut self, name: &str) -> bool {
        self.tries.remove(name);
        self.blocked.remove(name).is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn three_in_ten_minutes_are_a_storm() {
        let mut s = Storm::default();
        s.hit("a", 0);
        s.hit("a", 1);
        // The first one is out of the window by now.
        s.hit("a", WINDOW_MS);
        assert!(s.blocked.is_empty(), "{s:?}");
        s.hit("b", WINDOW_MS);
        s.hit("a", WINDOW_MS);
        assert_eq!(s.blocked.keys().collect::<Vec<_>>(), ["a"]);
        assert!(s.clear("a") && !s.clear("a"));
    }
}
