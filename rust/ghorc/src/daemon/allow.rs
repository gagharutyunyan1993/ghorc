//! The list of what the service may run out of the files of a project (protocol 4.14): the
//! commands of `orders` and `reactions.review_cmd` as `orders_approve` read them, word for word,
//! with the full path of each program and the hash of its file. The service runs the entry of the
//! list, never what the file or the `PATH` says at the moment of the start.

use std::path::{Path, PathBuf};

use windows_sys::Win32::Foundation::LocalFree;
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, GetNamedSecurityInfoW, SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::{
    ACCESS_ALLOWED_ACE, ACL, DACL_SECURITY_INFORMATION, GetAce, OWNER_SECURITY_INFORMATION,
    PSECURITY_DESCRIPTOR, PSID,
};

use super::store::{AllowedRow, Result, StoreError};
use crate::proto::StartFailure;
use crate::run::{self, build_env, resolve_program};

/// The kind of the entry of `review_cmd`; an order has `order:<name>`.
pub(super) const REVIEW: &str = "review";

pub(super) fn order_kind(name: &str) -> String {
    format!("order:{name}")
}

/// SHA-256 in hex.
pub(super) fn sha256(data: &[u8]) -> Result<String> {
    run::sha256(data).map_err(|e| StoreError(e.to_string()))
}

/// SHA-256 of the file at `path`, read in pieces.
fn sha256_of(path: &Path) -> std::io::Result<String> {
    run::sha256(std::fs::File::open(path)?)
}

/// The file of `program` as it is now, found as a run of the service finds `cmd[0]`: the
/// `PATH` is the machine's plus the folder of ghorc (`elev::trusted_env`), never the account's.
/// `path` replaces it (tests).
pub(super) fn resolve(program: &str, path: Option<&str>) -> std::result::Result<PathBuf, String> {
    resolve_in(program, path, &std::env::vars().collect::<Vec<_>>())
}

/// [`resolve`] with `daemon` as the environment of the service.
fn resolve_in(
    program: &str,
    path: Option<&str>,
    daemon: &[(String, String)],
) -> std::result::Result<PathBuf, String> {
    let mut daemon = crate::elev::trusted_env(daemon);
    if let Some(path) = path {
        daemon.retain(|(k, _)| !k.eq_ignore_ascii_case("PATH"));
        daemon.push(("PATH".into(), path.to_string()));
    }
    let env = build_env(None, "ghorc", "approve", &daemon);
    resolve_program(program, &env).map_err(|e| match e {
        StartFailure::BatchFile => format!("{program}: not an .exe file"),
        StartFailure::ProgramNotFound if !program.contains(['\\', '/', ':']) => format!(
            "{program}: not in the PATH of the service (the machine's PATH and the folder of \
             ghorc, never the account's): write its full path in ghorc.json"
        ),
        e => format!("{program}: {e:?}"),
    })
}

/// Writes the path and the hash of the program into `row`.
pub(super) fn pin(row: &mut AllowedRow, program: &Path) -> std::result::Result<(), String> {
    let text = program.display().to_string();
    row.sha256 = sha256_of(program).map_err(|e| format!("{text}: {e}"))?;
    row.program = text;
    Ok(())
}

/// Whether the program of `row` is still the file that was listed: hashed every time. This is
/// the early look; the start itself checks again with the file held (`run::start_pinned`).
pub(super) fn unchanged(row: &AllowedRow) -> bool {
    sha256_of(Path::new(&row.program)).is_ok_and(|hash| hash == row.sha256)
}

/// Rights that let the holder change a file, or add to and take from a folder.
const WRITES: u32 = 0x0000_0002 // FILE_WRITE_DATA, FILE_ADD_FILE
    | 0x0000_0004 // FILE_APPEND_DATA, FILE_ADD_SUBDIRECTORY
    | 0x0000_0040 // FILE_DELETE_CHILD
    | 0x0001_0000 // DELETE
    | 0x0004_0000 // WRITE_DAC
    | 0x0008_0000 // WRITE_OWNER
    | 0x1000_0000 // GENERIC_ALL
    | 0x4000_0000; // GENERIC_WRITE
const ALLOW_ACE: u8 = 0;
const INHERIT_ONLY: u8 = 0x08;
/// SYSTEM, Administrators, TrustedInstaller: who holds them needs no other way in.
const TRUSTED: [&str; 3] = [
    "S-1-5-18",
    "S-1-5-32-544",
    "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
];

fn trusted(sid: PSID) -> bool {
    let mut text: *mut u16 = std::ptr::null_mut();
    // SAFETY: `sid` points into a descriptor that lives; `text` is freed below.
    if sid.is_null() || unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
        return false;
    }
    // SAFETY: a NUL-terminated string made by the call above.
    let said = unsafe {
        let len = (0..).take_while(|&i| *text.add(i) != 0).count();
        String::from_utf16_lossy(std::slice::from_raw_parts(text, len))
    };
    // SAFETY: allocated by `ConvertSidToStringSidW`.
    unsafe { LocalFree(text.cast()) };
    TRUSTED.contains(&said.as_str())
}

/// Whether somebody who is not SYSTEM, Administrators or TrustedInstaller may change `path`, by
/// its owner and its DACL. What cannot be read counts as writable.
pub(super) fn writable_by_others(path: &Path) -> bool {
    let wide: Vec<u16> = (path.as_os_str().to_string_lossy().encode_utf16())
        .chain([0])
        .collect();
    let (mut owner, mut dacl): (PSID, *mut ACL) = (std::ptr::null_mut(), std::ptr::null_mut());
    let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    // SAFETY: the name is NUL-terminated, the out pointers live, `sd` is freed below.
    let status = unsafe {
        GetNamedSecurityInfoW(
            wide.as_ptr(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            std::ptr::null_mut(),
            &mut dacl,
            std::ptr::null_mut(),
            &mut sd,
        )
    };
    if status != 0 {
        return true;
    }
    // No DACL: everyone may do anything.
    let mut open = dacl.is_null() || !trusted(owner);
    if !dacl.is_null() {
        // SAFETY: `dacl` is inside `sd`, which lives until the end of the function.
        for i in 0..u32::from(unsafe { (*dacl).AceCount }) {
            let mut ace: *mut core::ffi::c_void = std::ptr::null_mut();
            // SAFETY: the index is below the count.
            if unsafe { GetAce(dacl, i, &mut ace) } == 0 {
                open = true;
                continue;
            }
            // SAFETY: every ACE starts with a header; an allow ACE has a mask and a SID.
            let ace = unsafe { &*ace.cast::<ACCESS_ALLOWED_ACE>() };
            let header = &ace.Header;
            if header.AceType == ALLOW_ACE
                && header.AceFlags & INHERIT_ONLY == 0
                && ace.Mask & WRITES != 0
            {
                let sid = std::ptr::from_ref(&ace.SidStart).cast_mut().cast();
                open |= !trusted(sid);
            }
        }
    }
    // SAFETY: allocated by `GetNamedSecurityInfoW`.
    unsafe { LocalFree(sd.cast()) };
    open
}

/// What `orders_approve` says of an entry whose program, or a file it is given as an argument,
/// can be changed without rights of an administrator: the list then pins less than it looks.
pub(super) fn warnings(row: &AllowedRow) -> Vec<String> {
    let open = |p: &Path| writable_by_others(p) || p.parent().is_some_and(writable_by_others);
    let mut out = Vec::new();
    if open(Path::new(&row.program)) {
        out.push(format!(
            "the program {} can be changed without administrator rights",
            row.program
        ));
    }
    for arg in row.argv.iter().skip(1) {
        let file = Path::new(&row.root).join(arg);
        if !arg.is_empty() && file.is_file() && open(&file) {
            out.push(format!(
                "the file {} can be changed without administrator rights",
                file.display()
            ));
        }
    }
    if runs_project_config(Path::new(&row.program)) {
        out.push(format!(
            "the program {} runs settings and scripts from the project folder, which a process \
             without rights can write; the allowed list does not cover them",
            row.program
        ));
    }
    out
}

/// Whether `program` is one that takes commands from the files of the folder it runs in.
fn runs_project_config(program: &Path) -> bool {
    const NAMES: [&str; 13] = [
        "claude",
        "git",
        "node",
        "npm",
        "npx",
        "cargo",
        "python",
        "python3",
        "py",
        "pwsh",
        "powershell",
        "bash",
        "sh",
    ];
    let stem = program.file_stem().map(|s| s.to_string_lossy());
    stem.is_some_and(|s| NAMES.iter().any(|n| s.eq_ignore_ascii_case(n)))
}

/// A folder with the programs the tests name, for the `PATH` of an approval.
#[cfg(test)]
pub(super) fn tools() -> String {
    static DIR: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let make = || {
        let dir = std::env::temp_dir().join(format!("ghorc-tools-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for name in ["x.exe", "node.exe", "another.exe", "echo.exe"] {
            std::fs::write(dir.join(name), name).unwrap();
        }
        let dir = dir.display().to_string();
        crate::hook::paths::real(&dir).unwrap().unwrap()
    };
    DIR.get_or_init(make).clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_of_the_user_is_writable_and_one_of_the_system_is_not() {
        let dir = std::env::temp_dir().join(format!("ghorc-acl-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("x.exe");
        std::fs::write(&file, b"x").unwrap();
        assert!(writable_by_others(&file) && writable_by_others(&dir));
        let system = PathBuf::from(std::env::var("SystemRoot").unwrap()).join("System32");
        assert!(!writable_by_others(&system.join("cmd.exe")));
        assert!(!writable_by_others(&system));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_program_that_runs_the_config_of_a_project_is_named_in_the_warnings() {
        let said = |program: &str| {
            let row = AllowedRow {
                program: program.into(),
                ..AllowedRow::default()
            };
            warnings(&row)
                .iter()
                .any(|w| w.contains("allowed list does not cover"))
        };
        assert!(said(r"C:\p\git.exe") && said(r"C:\p\Claude.EXE") && said(r"C:\p\python3.exe"));
        assert!(!said(r"C:\p\gitk.exe") && !said(r"C:\p\sweep.exe"));
    }

    /// A name that only the `PATH` of the account has is not found: the full path is asked for.
    #[test]
    fn a_name_of_the_path_of_the_account_alone_is_refused() {
        let dir = std::env::temp_dir().join(format!("ghorc-own-path-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("ghorc-only-mine.exe");
        std::fs::write(&file, b"x").unwrap();
        let daemon = [("Path".to_string(), dir.display().to_string())];
        let why = resolve_in("ghorc-only-mine", None, &daemon).unwrap_err();
        assert!(why.contains("full path in ghorc.json"), "{why}");
        let full = file.display().to_string();
        assert_eq!(resolve_in(&full, None, &daemon), Ok(file));
        assert!(resolve_in("cmd", None, &daemon).is_ok(), "of the machine");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn another_content_is_another_program_and_the_same_content_is_the_same() {
        let dir = std::env::temp_dir().join(format!("ghorc-pin-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("x.exe");
        std::fs::write(&file, b"one").unwrap();
        let mut row = AllowedRow::default();
        pin(&mut row, &file).unwrap();
        assert!(unchanged(&row));
        // The same length and the same time of the last write: still another program.
        let was = std::fs::metadata(&file).unwrap().modified().unwrap();
        std::fs::write(&file, b"two").unwrap();
        let written = std::fs::File::options().write(true).open(&file).unwrap();
        written.set_modified(was).unwrap();
        drop(written);
        assert!(!unchanged(&row));
        std::fs::remove_file(&file).unwrap();
        assert!(!unchanged(&row));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
