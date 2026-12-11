//! Compares `HeavySet` with JS `new RegExp(p, 'i')` on the table of `tests/v2/heavy-parity.cjs`.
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
    let (pats, texts, expect) = (strs("patterns"), strs("texts"), strs("expect"));
    let set = ghorc::hook::config::HeavySet::new(&serde_json::json!({ "heavyCommands": pats }));
    let (mut diff, mut errors, mut refused) = (0, 0, 0);
    for (i, p) in pats.iter().enumerate() {
        if ghorc::hook::config::Pattern::compile(p, true).is_err() {
            refused += 1;
            println!("refused: {p}");
            continue;
        }
        for (j, text) in texts.iter().enumerate() {
            let js = expect[i].as_bytes()[j] == b'1';
            match set.is_match(i, text) {
                Ok(m) if m == js => {}
                Ok(m) => {
                    diff += 1;
                    if diff <= 20 {
                        println!("DIFF js={js} rust={m}: /{p}/i on {text:?}");
                    }
                }
                Err(e) => {
                    errors += 1;
                    println!("ERR {e}: /{p}/i on {text:?}");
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
