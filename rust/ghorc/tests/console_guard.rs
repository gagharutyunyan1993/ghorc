//! No code or test of this crate may leave a console or ask for a new one: a mistake there, or
//! a mutation in a test run, puts a terminal window on the screen of the machine's owner.

use std::path::Path;

const BANNED: [&str; 4] = [
    "FreeConsole",
    "CREATE_NEW_CONSOLE",
    "DETACHED_PROCESS",
    "AllocConsole",
];

fn scan(dir: &Path, seen: &mut usize, found: &mut Vec<String>) {
    for entry in std::fs::read_dir(dir).expect("read_dir") {
        let path = entry.expect("entry").path();
        if path.is_dir() {
            scan(&path, seen, found);
        } else if path.file_name().is_none_or(|n| n != "console_guard.rs") {
            *seen += 1;
            let bytes = std::fs::read(&path).expect("read");
            let text = String::from_utf8_lossy(&bytes);
            for word in BANNED.iter().filter(|w| text.contains(**w)) {
                found.push(format!("{}: {word}", path.display()));
            }
        }
    }
}

#[test]
fn nothing_leaves_or_creates_a_console() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let (mut seen, mut found) = (0, Vec::new());
    for dir in ["src", "tests"] {
        scan(&root.join(dir), &mut seen, &mut found);
    }
    assert!(seen > 10, "only {seen} files scanned");
    assert!(found.is_empty(), "{found:#?}");
}
