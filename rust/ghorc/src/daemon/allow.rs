//! The list of what the service may run out of the files of a project (protocol 4.14): the
//! commands of `orders` and `reactions.review_cmd` as `orders_approve` read them, word for word,
//! with the full path of each program and the hash of its file. The service runs the entry of the
//! list, never what the file or the `PATH` says at the moment of the start.

use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use windows_sys::Win32::Foundation::LocalFree;
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, GetNamedSecurityInfoW, SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::Cryptography::{BCRYPT_SHA256_ALG_HANDLE, BCryptHash};
use windows_sys::Win32::Security::{
    ACCESS_ALLOWED_ACE, ACL, DACL_SECURITY_INFORMATION, GetAce, OWNER_SECURITY_INFORMATION,
    PSECURITY_DESCRIPTOR, PSID,
};

use super::store::{AllowedRow, Result, StoreError};
use crate::run::{build_env, resolve_program};

/// The kind of the entry of `review_cmd`; an order has `order:<name>`.
pub(super) const REVIEW: &str = "review";

pub(super) fn order_kind(name: &str) -> String {
    format!("order:{name}")
}

/// SHA-256 in hex.
pub(super) fn sha256(data: &[u8]) -> Result<String> {
    let mut out = [0u8; 32];
    // SAFETY: both buffers live for the call and are given with their own lengths.
    let status = unsafe {
        BCryptHash(
            BCRYPT_SHA256_ALG_HANDLE,
            std::ptr::null(),
            0,
            data.as_ptr(),
            u32::try_from(data.len()).map_err(|_| StoreError("too large to hash".into()))?,
            out.as_mut_ptr(),
            out.len() as u32,
        )
    };
    if status != 0 {
        return Err(StoreError(format!("BCryptHash failed: {status:#x}")));
    }
    Ok(out.iter().map(|b| format!("{b:02x}")).collect())
}

/// Length and time of the last write (ns since 1970); `None`: no such file.
fn mark(path: &Path) -> Option<(u64, u64)> {
    let m = std::fs::metadata(path).ok().filter(|m| m.is_file())?;
    let at = m.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some((m.len(), u64::try_from(at.as_nanos()).unwrap_or(u64::MAX)))
}

/// The file of `program` as it is now: the full path resolved as a run resolves `cmd[0]`, but
/// now and once. `path` replaces the `PATH` of the service (tests).
pub(super) fn resolve(program: &str, path: Option<&str>) -> std::result::Result<PathBuf, String> {
    let mut daemon: Vec<(String, String)> = std::env::vars().collect();
    if let Some(path) = path {
        daemon.retain(|(k, _)| !k.eq_ignore_ascii_case("PATH"));
        daemon.push(("PATH".into(), path.to_string()));
    }
    let env = build_env(None, "ghorc", "approve", &daemon);
    resolve_program(program, &env).map_err(|e| format!("{program}: {e:?}"))
}

/// Writes the path, the hash, the length and the time of the program into `row`.
pub(super) fn pin(row: &mut AllowedRow, program: &Path) -> std::result::Result<(), String> {
    let text = program.display().to_string();
    let (len, mtime_ns) = mark(program).ok_or_else(|| format!("{text}: not a file"))?;
    let data = std::fs::read(program).map_err(|e| format!("{text}: {e}"))?;
    row.sha256 = sha256(&data).map_err(|e| e.0)?;
    (row.program, row.len, row.mtime_ns) = (text, len, mtime_ns);
    Ok(())
}

/// Whether the program of `row` is the file that was listed. The same length and time of the last
/// write are taken as the same file; else it is hashed.
pub(super) fn unchanged(row: &AllowedRow) -> bool {
    let program = Path::new(&row.program);
    let Some(now) = mark(program) else {
        return false;
    };
    now == (row.len, row.mtime_ns)
        || (std::fs::read(program).ok())
            .and_then(|data| sha256(&data).ok())
            .is_some_and(|hash| hash == row.sha256)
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
    out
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
    fn another_content_is_another_program_and_the_same_content_is_the_same() {
        let dir = std::env::temp_dir().join(format!("ghorc-pin-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("x.exe");
        std::fs::write(&file, b"one").unwrap();
        let mut row = AllowedRow::default();
        pin(&mut row, &file).unwrap();
        assert!(unchanged(&row));
        // Written again with the same bytes: another time, the same hash.
        row.mtime_ns += 1;
        assert!(unchanged(&row));
        std::fs::write(&file, b"two!").unwrap();
        assert!(!unchanged(&row));
        std::fs::remove_file(&file).unwrap();
        assert!(!unchanged(&row));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
