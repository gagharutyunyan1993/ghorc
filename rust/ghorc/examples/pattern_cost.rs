//! Cost of compiling the `heavyCommands` patterns of a config (H1 round 2): `regex` with Unicode,
//! `regex` without Unicode, `regex-lite`; lookaround patterns go to `fancy-regex` in every variant.
//!   cargo run --release --example pattern_cost -- <ghorc.json> [rounds]

use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let text = std::fs::read_to_string(&args[1]).expect("config");
    let rounds: u32 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(200);
    let v: serde_json::Value = serde_json::from_str(&text).expect("json");
    let pats: Vec<String> = v["heavyCommands"]
        .as_array()
        .expect("heavyCommands")
        .iter()
        .map(|p| p.as_str().unwrap().to_string())
        .collect();
    let fancy = |p: &str| {
        fancy_regex::RegexBuilder::new(&format!("(?i){p}"))
            .backtrack_limit(100_000)
            .build()
            .is_ok()
    };
    type Variant<'a> = (&'a str, &'a dyn Fn(&str) -> bool);
    let variants: [Variant; 4] = [
        ("regex unicode", &|p| {
            regex::RegexBuilder::new(p)
                .case_insensitive(true)
                .build()
                .is_ok()
        }),
        ("regex no-unicode", &|p| {
            regex::RegexBuilder::new(p)
                .case_insensitive(true)
                .unicode(false)
                .build()
                .is_ok()
        }),
        ("regex-lite", &|p| {
            regex_lite::RegexBuilder::new(p)
                .case_insensitive(true)
                .build()
                .is_ok()
        }),
        ("fancy-regex only", &|_| false),
    ];
    let t0 = Instant::now();
    for _ in 0..rounds {
        for p in &pats {
            let _ = ghorc::hook::config::Pattern::compile(p, true);
        }
    }
    println!(
        "Pattern::compile (with js_classes inside): {:.2} ms",
        t0.elapsed().as_secs_f64() * 1000.0 / f64::from(rounds)
    );
    for (name, plain) in variants {
        let mut n_fancy = 0;
        let mut failed = 0;
        let t0 = Instant::now();
        for r in 0..rounds {
            for p in &pats {
                if !plain(p) {
                    if r == 0 {
                        n_fancy += 1;
                    }
                    if !fancy(p) && r == 0 {
                        failed += 1;
                    }
                }
            }
        }
        let per = t0.elapsed().as_secs_f64() * 1000.0 / f64::from(rounds);
        println!(
            "{name}: {per:.2} ms for {} patterns ({n_fancy} via fancy-regex, {failed} refused)",
            pats.len()
        );
    }
    // the fancy-regex part alone
    let t0 = Instant::now();
    for _ in 0..rounds {
        for p in &pats {
            if regex::Regex::new(p).is_err() {
                fancy(p);
            }
        }
    }
    println!(
        "fancy part only: {:.2} ms",
        t0.elapsed().as_secs_f64() * 1000.0 / f64::from(rounds)
    );
    // each lookaround pattern, with and without the i flag
    for (i, p) in pats.iter().enumerate() {
        if regex::Regex::new(p).is_ok() {
            continue;
        }
        let time = |src: &str| {
            let t0 = Instant::now();
            for _ in 0..rounds {
                let _ = fancy_regex::RegexBuilder::new(src)
                    .backtrack_limit(100_000)
                    .build();
            }
            t0.elapsed().as_secs_f64() * 1000.0 / f64::from(rounds)
        };
        println!(
            "  [{i}] i {:.2} ms, no i {:.2} ms: {p}",
            time(&format!("(?i){p}")),
            time(p)
        );
    }
}
