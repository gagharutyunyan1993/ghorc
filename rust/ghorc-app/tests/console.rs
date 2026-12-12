//! The window opens no console: the exe is a Windows-subsystem program and nothing in the crate asks for
//! a console or leaves one.

use std::path::Path;

#[test]
fn the_exe_is_a_windows_subsystem_program() {
    let b = std::fs::read(env!("CARGO_BIN_EXE_ghorc-app")).expect("read exe");
    let pe = u32::from_le_bytes(b[0x3c..0x40].try_into().unwrap()) as usize;
    // Optional header starts 24 bytes after the signature; `Subsystem` is 68 bytes into it.
    let subsystem = u16::from_le_bytes(b[pe + 24 + 68..pe + 24 + 70].try_into().unwrap());
    assert_eq!(subsystem, 2);
}

#[test]
fn no_source_creates_a_console() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    for entry in std::fs::read_dir(src).expect("read_dir") {
        let text = std::fs::read_to_string(entry.expect("entry").path()).expect("read");
        for word in [
            "FreeConsole",
            "CREATE_NEW_CONSOLE",
            "DETACHED_PROCESS",
            "AllocConsole",
        ] {
            assert!(!text.contains(word), "{word}");
        }
    }
}
