//! All text of the window lives in `ui/strings.{ru,en}.json`: Cyrillic outside the Russian one in `src/` or `ui/` fails,
//! and so does a missing key.

use std::path::Path;

const KEYS: [&str; 7] = [
    "bridge.refused",
    "log.panic",
    "app.title",
    "screen.empty",
    "tray.tooltip",
    "tray.open",
    "tray.quit",
];

fn scan(dir: &Path, seen: &mut usize, found: &mut Vec<String>) {
    for entry in std::fs::read_dir(dir).expect("read_dir") {
        let path = entry.expect("entry").path();
        if path.is_dir() {
            scan(&path, seen, found);
        } else if path.file_name().is_none_or(|n| n != "strings.ru.json") {
            *seen += 1;
            let bytes = std::fs::read(&path).expect("read");
            let text = String::from_utf8_lossy(&bytes);
            if text.chars().any(|c| ('\u{400}'..='\u{4ff}').contains(&c)) {
                found.push(path.display().to_string());
            }
        }
    }
}

#[test]
fn cyrillic_is_only_in_the_russian_table() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let (mut seen, mut found) = (0, Vec::new());
    for dir in ["src", "ui"] {
        scan(&root.join(dir), &mut seen, &mut found);
    }
    assert!(seen >= 4, "only {seen} files scanned");
    assert!(found.is_empty(), "{found:#?}");
}

#[test]
fn both_tables_have_every_key_the_window_needs() {
    for text in [
        include_str!("../ui/strings.ru.json"),
        include_str!("../ui/strings.en.json"),
    ] {
        let table: serde_json::Value = serde_json::from_str(text).expect("strings");
        for key in KEYS {
            assert!(table[key].is_string(), "no string for {key}");
        }
    }
}
