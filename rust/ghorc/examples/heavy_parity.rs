//! Compares `HeavySet` with JS `new RegExp(p, 'i')` on the table of `tests/v2/heavy-parity.cjs`:
//! `test` against `is_match`, and `exec` at index 0 against `at_start` (P4).
//!   cargo run --release --example heavy_parity -- <table.json>

fn main() {
    let path = std::env::args().nth(1).expect("table.json");
    let t: serde_json::Value =
        serde_json::from_slice(&std::fs::read(path).expect("read")).expect("json");
    let strs = |k: &str| -> Vec<String> {
        t[k].as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect()
    };
    let (pats, texts, expect, at0) = (strs("patterns"), strs("texts"), strs("expect"), strs("at0"));
    let set = ghorc::hook::config::HeavySet::new(&serde_json::json!({ "heavyCommands": pats }));
    let (mut diff, mut errors, mut refused) = (0, 0, 0);
    for (i, p) in pats.iter().enumerate() {
        if ghorc::hook::config::Pattern::compile(p, true).is_err() {
            refused += 1;
            println!("refused: {p}");
            continue;
        }
        for (j, text) in texts.iter().enumerate() {
            let checks = [
                (
                    "test",
                    expect[i].as_bytes()[j] == b'1',
                    set.is_match(i, text),
                ),
                ("at0", at0[i].as_bytes()[j] == b'1', set.at_start(i, text)),
            ];
            for (what, js, got) in checks {
                match got {
                    Ok(m) if m == js => {}
                    Ok(m) => {
                        diff += 1;
                        if diff <= 20 {
                            println!("DIFF {what} js={js} rust={m}: /{p}/i on {text:?}");
                        }
                    }
                    Err(e) => {
                        errors += 1;
                        println!("ERR {what} {e}: /{p}/i on {text:?}");
                    }
                }
            }
        }
    }
    println!(
        "{} patterns x {} texts: {diff} differ, {errors} errors, {refused} refused",
        pats.len(),
        texts.len()
    );
    std::process::exit(i32::from(diff + errors + refused > 0));
}
