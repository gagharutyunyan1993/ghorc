//! Check receipts (`docs/v2/engine-guide.md` §11; protocol 4.16): the record
//! of one local check of one commit. The service alone writes them (`receipt_put`, through the
//! pipe), below its state directory, readable by Users; `ghorc receipt check` and
//! `ghorc receipts` read the files themselves, without the pipe and without elevation.

pub mod cli;
pub mod git;
pub mod policy;
pub mod store;

use serde::{Deserialize, Serialize};

pub const PROJECT_MAX_BYTES: usize = 64;
pub const PROFILE_MAX_BYTES: usize = 32;
pub const AT_MAX_BYTES: usize = 40;
pub const LOG_MAX_BYTES: usize = 1024;
pub const SHA_LEN: usize = 40;
pub const TESTS_HASH_LEN: usize = 64;

/// `receipt_put.args`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReceiptPutArgs {
    pub project: String,
    /// The commit that was checked, 40 hex digits.
    pub sha: String,
    pub profile: String,
    /// What was run, as the project hashes it: 64 hex digits.
    pub tests_hash: String,
    /// `passed` or `failed`.
    pub result: String,
    /// When the check ended, by the caller's clock (RFC 3339).
    pub at: String,
    /// Where its log is: kept as text, never opened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log: Option<String>,
    /// The set of tests was chosen from the diff, not by whoever ran it: without this the
    /// receipt never counts in `check`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub tests_from_diff: bool,
}

/// `receipt_policy.args`: the whole list, in place of the one before.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReceiptPolicyArgs {
    pub project: String,
    /// Globs of the files a receipt never covers ([`policy`]).
    pub never: Vec<String>,
}

/// `receipt_policy.result`: the policy as it was stored.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReceiptPolicyResult {
    pub project: String,
    pub never: Vec<String>,
    pub received_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    Passed,
    Failed,
}

impl Verdict {
    pub fn word(self) -> &'static str {
        match self {
            Verdict::Passed => "passed",
            Verdict::Failed => "failed",
        }
    }
}

/// `receipt_put.result`: the record the key holds now; the one of the request, unless a newer
/// one was there already.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReceiptPutResult {
    pub project: String,
    pub sha: String,
    pub profile: String,
    pub tests_hash: String,
    pub result: Verdict,
    pub at: String,
    /// The clock of the service: what the age of the receipt is counted from.
    pub received_at: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub tests_from_diff: bool,
}

/// One stored receipt: the newest of its `(sha, profile, tests_hash)` by `at`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Receipt {
    pub profile: String,
    pub tests_hash: String,
    pub result: Verdict,
    pub at: String,
    pub received_ms: u64,
    /// The program that asked the service to write it, for an audit.
    pub client: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log: Option<String>,
    #[serde(default)]
    pub tests_from_diff: bool,
}

/// When the check of `r` ended, by its `at`, never later than the service got it (a clock ahead
/// must not make a record that nothing replaces); 0 for a time before 1970.
pub fn ended_ms(r: &Receipt) -> u64 {
    at_ms(&r.at).unwrap_or(0).min(r.received_ms)
}

/// The moment of a text that [`rfc3339_ok`] takes, ms since 1970.
fn at_ms(text: &str) -> Option<u64> {
    if !rfc3339_ok(text) {
        return None;
    }
    let (time, zone) = match text.find(['Z', 'z', '+']) {
        Some(at) => text.split_at(at),
        None => text.split_at(text.len() - 6),
    };
    let fraction = time.get(20..).unwrap_or_default();
    let ms = format!("{fraction}000");
    // A leap second is read as the one before it.
    let second = time[17..19].replace("60", "59");
    let plain = format!("{}T{}{second}.{}Z", &time[..10], &time[11..17], &ms[..3]);
    let local = crate::daemon::store::parse_rfc3339(&plain)?;
    let offset = match zone.as_bytes() {
        [sign @ (b'+' | b'-'), ..] => {
            let minutes: u64 =
                zone[1..3].parse::<u64>().ok()? * 60 + zone[4..].parse::<u64>().ok()?;
            (*sign, minutes * 60_000)
        }
        _ => (b'+', 0),
    };
    match offset {
        (b'+', ms) => Some(local.saturating_sub(ms)),
        (_, ms) => Some(local + ms),
    }
}

/// The line `receipt check` and `receipts` print.
pub fn line(sha: &str, r: &Receipt) -> String {
    format!(
        "receipt {sha} {} {} {} {}",
        r.profile,
        r.result.word(),
        r.at,
        r.tests_hash
    )
}

/// A project as the name of a folder, in lower case (names of receipts do not tell case apart).
pub fn project_name(text: &str) -> Option<String> {
    let name = text.to_ascii_lowercase();
    let plain = name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    let stem = name.split('.').next().unwrap_or_default();
    let device = matches!(stem, "con" | "prn" | "aux" | "nul")
        || (stem.len() == 4
            && (stem.starts_with("com") || stem.starts_with("lpt"))
            && stem.ends_with(|c: char| c.is_ascii_digit()));
    let ok = (1..=PROJECT_MAX_BYTES).contains(&name.len())
        && plain
        && !name.starts_with('.')
        && !name.ends_with('.')
        && !device;
    ok.then_some(name)
}

/// `len` hex digits, in lower case.
pub fn hex(text: &str, len: usize) -> Option<String> {
    (text.len() == len && text.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| text.to_ascii_lowercase())
}

pub fn profile_ok(text: &str) -> bool {
    (1..=PROFILE_MAX_BYTES).contains(&text.len())
        && text
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
}

/// `date-time` of RFC 3339 with a `T`: the line of `check` is split at spaces.
pub fn rfc3339_ok(text: &str) -> bool {
    let b = text.as_bytes();
    if !(20..=AT_MAX_BYTES).contains(&b.len()) || !text.is_ascii() {
        return false;
    }
    // `0`: a digit; anything else stands for itself.
    let like = |part: &[u8], shape: &str| {
        part.len() == shape.len()
            && part.iter().zip(shape.bytes()).all(|(c, s)| match s {
                b'0' => c.is_ascii_digit(),
                s => c.eq_ignore_ascii_case(&s),
            })
    };
    if !like(&b[..19], "0000-00-00T00:00:00") {
        return false;
    }
    let num = |from: usize, to: usize| text[from..to].parse::<u32>().unwrap_or(u32::MAX);
    let (year, month, day) = (num(0, 4), num(5, 7), num(8, 10));
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => 28 + u32::from(leap),
        _ => return false,
    };
    if !(1..=days).contains(&day) || num(11, 13) > 23 || num(14, 16) > 59 || num(17, 19) > 60 {
        return false;
    }
    let mut zone = &b[19..];
    if let Some(fraction) = zone.strip_prefix(b".") {
        let digits = fraction.iter().take_while(|c| c.is_ascii_digit()).count();
        if digits == 0 {
            return false;
        }
        zone = &fraction[digits..];
    }
    match zone {
        [b'Z' | b'z'] => true,
        [b'+' | b'-', rest @ ..] => {
            like(rest, "00:00") && num(b.len() - 5, b.len() - 3) <= 23 && rest[3] <= b'5'
        }
        _ => false,
    }
}

/// The arguments with every field judged; `project`, `sha` and `tests_hash` in lower case.
#[derive(Debug, PartialEq)]
pub struct Checked {
    pub project: String,
    pub sha: String,
    pub tests_hash: String,
    pub result: Verdict,
}

/// `Err`: the field that is refused and why.
pub fn validate(a: &ReceiptPutArgs) -> Result<Checked, (&'static str, &'static str)> {
    let project = project_name(&a.project).ok_or((
        "project",
        "project: 1-64 of A-Z a-z 0-9 . _ - , no dot at either end, no device name",
    ))?;
    let sha = hex(&a.sha, SHA_LEN).ok_or(("sha", "sha: 40 hex digits"))?;
    if !profile_ok(&a.profile) {
        return Err(("profile", "profile: 1-32 of a-z 0-9 _ -"));
    }
    let tests_hash =
        hex(&a.tests_hash, TESTS_HASH_LEN).ok_or(("tests_hash", "tests_hash: 64 hex digits"))?;
    let result = match a.result.as_str() {
        "passed" => Verdict::Passed,
        "failed" => Verdict::Failed,
        _ => return Err(("result", "result: passed or failed")),
    };
    if !rfc3339_ok(&a.at) {
        return Err(("at", "at: an RFC 3339 time, as 2026-12-19T16:47:00Z"));
    }
    if a.log.as_ref().is_some_and(|l| l.len() > LOG_MAX_BYTES) {
        return Err(("log", "log: at most 1024 bytes"));
    }
    Ok(Checked {
        project,
        sha,
        tests_hash,
        result,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args() -> ReceiptPutArgs {
        ReceiptPutArgs {
            project: "Vids".into(),
            sha: "AB".repeat(20),
            profile: "fast".into(),
            tests_hash: "Cd".repeat(32),
            result: "passed".into(),
            at: "2026-12-19T16:47:00Z".into(),
            log: None,
            tests_from_diff: false,
        }
    }

    #[test]
    fn the_moment_of_a_time_with_a_fraction_and_an_offset() {
        let base = at_ms("2026-12-19T16:47:00Z").unwrap();
        assert_eq!(at_ms("2026-12-19t20:47:00+04:00"), Some(base));
        assert_eq!(at_ms("2026-12-19T15:17:00-01:30"), Some(base));
        assert_eq!(at_ms("2026-12-19T16:47:00.5z"), Some(base + 500));
        assert_eq!(at_ms("2026-12-19T16:47:00.123456Z"), Some(base + 123));
        assert_eq!(at_ms("2026-12-19T16:47:60Z"), Some(base + 59_000));
        assert_eq!(at_ms("yesterday"), None);
    }

    #[test]
    fn every_field_is_judged_and_hex_and_project_are_lowered() {
        let ok = validate(&args()).unwrap();
        assert_eq!(
            (ok.project.as_str(), ok.sha, ok.tests_hash, ok.result),
            ("vids", "ab".repeat(20), "cd".repeat(32), Verdict::Passed)
        );
        let refused = |change: &dyn Fn(&mut ReceiptPutArgs)| {
            let mut a = args();
            change(&mut a);
            validate(&a).err().map(|(field, _)| field)
        };
        for name in [
            "", "..", ".a", "a.", "a/b", "a\\b", "a b", "con", "NUL.x", "com1",
        ] {
            let got = refused(&|a| a.project = name.into());
            assert_eq!(got, Some("project"), "{name}");
        }
        assert_eq!(refused(&|a| a.project = "a".repeat(65)), Some("project"));
        assert_eq!(refused(&|a| a.project = "ghorc-v2.x_1".into()), None);
        assert_eq!(refused(&|a| a.sha = "a".repeat(39)), Some("sha"));
        assert_eq!(refused(&|a| a.sha = "g".repeat(40)), Some("sha"));
        assert_eq!(refused(&|a| a.profile = "Fast".into()), Some("profile"));
        assert_eq!(refused(&|a| a.profile = "a".repeat(33)), Some("profile"));
        assert_eq!(refused(&|a| a.profile = String::new()), Some("profile"));
        assert_eq!(
            refused(&|a| a.tests_hash = "a".repeat(40)),
            Some("tests_hash")
        );
        assert_eq!(refused(&|a| a.result = "ok".into()), Some("result"));
        assert_eq!(refused(&|a| a.at = "yesterday".into()), Some("at"));
        assert_eq!(refused(&|a| a.log = Some("x".repeat(1025))), Some("log"));
        assert_eq!(refused(&|a| a.log = Some("x".repeat(1024))), None);
    }

    #[test]
    fn times_of_rfc_3339() {
        for good in [
            "2026-12-19T16:47:00Z",
            "2026-12-19t16:47:00.123456789z",
            "2028-02-29T23:59:60+04:00",
            "2026-01-01T00:00:00-23:59",
        ] {
            assert!(rfc3339_ok(good), "{good}");
        }
        for bad in [
            "2026-12-19 16:47:00Z",
            "2026-12-19T16:47:00",
            "2026-02-29T00:00:00Z",
            "2026-13-01T00:00:00Z",
            "2026-12-19T24:00:00Z",
            "2026-12-19T16:47:00.Z",
            "2026-12-19T16:47:00+0400",
            "2026-12-19T16:47:00+24:00",
            "2026-12-19T16:47Z",
        ] {
            assert!(!rfc3339_ok(bad), "{bad}");
        }
    }
}
