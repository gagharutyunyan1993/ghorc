//! Access to the state directory: SYSTEM and Administrators only, owned by Administrators (plan
//! 2.2, section 2). The database holds the environments and input paths of the attempts, the
//! trusted roots and the approvals; the service takes them as instructions, so a process without
//! elevation may not write there.

use std::io;
use std::path::Path;
use std::ptr::null_mut;

use windows_sys::Win32::Foundation::LocalFree;
use windows_sys::Win32::Security::Authorization::{
    ConvertSecurityDescriptorToStringSecurityDescriptorW,
    ConvertStringSecurityDescriptorToSecurityDescriptorW, ConvertStringSidToSidW,
    GetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT, SetNamedSecurityInfoW,
};
use windows_sys::Win32::Security::{
    ACL, DACL_SECURITY_INFORMATION, EqualSid, GetSecurityDescriptorDacl,
    GetSecurityDescriptorOwner, OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
    PSECURITY_DESCRIPTOR,
};

use crate::elev::{ADMINISTRATORS, HOME_DACL};
use crate::pipe::wide;

/// The owner and the DACL of `path`, as SDDL text (`O:<sid>D:P(A;OICI;FA;;;<sid>)`).
fn security_text(path: &Path) -> io::Result<String> {
    let path = wide(&path.to_string_lossy());
    let info = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: out-pointers are valid; both buffers are freed before returning.
    unsafe {
        let code = GetNamedSecurityInfoW(
            path.as_ptr(),
            SE_FILE_OBJECT,
            info,
            null_mut(),
            null_mut(),
            null_mut(),
            null_mut(),
            &mut descriptor,
        );
        if code != 0 {
            return Err(io::Error::from_raw_os_error(code as i32));
        }
        let mut text: *mut u16 = null_mut();
        let ok = ConvertSecurityDescriptorToStringSecurityDescriptorW(
            descriptor,
            SDDL_REVISION_1,
            info,
            &mut text,
            null_mut(),
        );
        LocalFree(descriptor.cast());
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut n = 0;
        while *text.add(n) != 0 {
            n += 1;
        }
        let out = String::from_utf16_lossy(std::slice::from_raw_parts(text, n));
        LocalFree(text.cast());
        Ok(out)
    }
}

/// Whether two SIDs are the same one, by value. SDDL writes a well-known account as an alias
/// (`LA`, the built-in Administrator of a runner; `BA`, `SY`), and either side may be a full
/// `S-1-...` text or an alias: comparing the texts would call the same account two.
fn same_sid(a: &str, b: &str) -> bool {
    let (a, b) = (wide(a), wide(b));
    let (mut x, mut y): (*mut core::ffi::c_void, *mut core::ffi::c_void) = (null_mut(), null_mut());
    // SAFETY: the texts end in NUL; both SIDs are freed before returning.
    unsafe {
        let ok = ConvertStringSidToSidW(a.as_ptr(), &mut x) != 0
            && ConvertStringSidToSidW(b.as_ptr(), &mut y) != 0;
        let same = ok && EqualSid(x, y) != 0;
        LocalFree(x);
        LocalFree(y);
        same
    }
}

/// The entries of a DACL in SDDL (`(A;OICI;FA;;;SY)` without the parentheses).
fn entries(dacl: &str) -> Vec<&str> {
    dacl.split('(')
        .skip(1)
        .map(|e| e.trim_end_matches(')'))
        .collect()
}

/// The DACL part of `security_text` is the one `protect_dir` sets: protected, two entries, full
/// access for SYSTEM and for Administrators, inherited by files and folders.
fn is_protected(dacl: &str) -> bool {
    const HEAD: &str = "A;OICI;FA;;;";
    let found = entries(dacl);
    let has = |sid: &str| {
        found
            .iter()
            .any(|e| e.strip_prefix(HEAD).is_some_and(|s| same_sid(s, sid)))
    };
    dacl.starts_with("D:P") && found.len() == 2 && has("SY") && has(ADMINISTRATORS)
}

/// The owner of the directory is Administrators or SYSTEM: an owner may always rewrite the DACL,
/// and a process without elevation can own a folder it made first in `C:\ProgramData`.
fn owner_ok(owner: &str) -> bool {
    same_sid(owner, ADMINISTRATORS) || same_sid(owner, "SY")
}

fn owner_and_dacl(dir: &Path) -> Result<(String, String), String> {
    let text = security_text(dir)
        .map_err(|e| format!("cannot read the access of {}: {e}", dir.display()))?;
    let at = text.find("D:").unwrap_or(text.len());
    Ok((
        text[..at].trim_start_matches("O:").to_string(),
        text[at..].to_string(),
    ))
}

/// An `Err` with one line when `dir` is not owned by Administrators or SYSTEM.
pub fn check_owner(dir: &Path) -> Result<(), String> {
    let (owner, _) = owner_and_dacl(dir)?;
    match owner_ok(&owner) {
        true => Ok(()),
        false => Err(format!(
            "{} belongs to another account ({owner}): delete the folder from a terminal with administrator rights",
            dir.display()
        )),
    }
}

/// What `doctor` says of the state directory: its owner and its DACL.
pub fn check_home(dir: &Path) -> Result<(), String> {
    check_owner(dir)?;
    let (_, dacl) = owner_and_dacl(dir)?;
    match is_protected(&dacl) {
        true => Ok(()),
        false => Err(format!("{} has another access: {dacl}", dir.display())),
    }
}

/// Well-known accounts that may write a directory of programs: SYSTEM, Administrators,
/// TrustedInstaller, and the creator owner on what is made below.
const WRITERS: [&str; 4] = [
    "SY",
    ADMINISTRATORS,
    "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
    "CO",
];

/// Whether an access mask of SDDL lets write, delete or change the access.
fn writes(rights: &str) -> bool {
    if let Some(hex) = rights.strip_prefix("0x") {
        // write data, append, write EA, delete child, write attributes, delete, DAC, owner
        return u32::from_str_radix(hex, 16).is_ok_and(|m| m & 0x000d_0156 != 0);
    }
    ["FA", "FW", "GA", "GW", "WD", "WO", "SD", "DC", "WP"]
        .iter()
        .any(|r| rights.contains(r))
}

/// What `doctor` says of the directory of programs: owned by Administrators, SYSTEM or
/// TrustedInstaller, and nobody else may write it.
pub fn check_programs(dir: &Path) -> Result<(), String> {
    let (owner, dacl) = owner_and_dacl(dir)?;
    if !WRITERS[..3].iter().any(|w| same_sid(&owner, w)) {
        return Err(format!("{} is owned by {owner}", dir.display()));
    }
    for entry in entries(&dacl) {
        let f: Vec<&str> = entry.split(';').collect();
        if f.len() < 6 || f[0] != "A" || !writes(f[2]) {
            continue;
        }
        if !WRITERS.iter().any(|w| same_sid(f[5], w)) {
            return Err(format!("{} may be written by {}", dir.display(), f[5]));
        }
    }
    Ok(())
}

/// Tests: makes Administrators the owner of `path` (the DACL stays). A test service refuses a
/// directory that the account itself owns, which is what an elevated token without a default
/// owner of Administrators makes.
#[doc(hidden)]
pub fn give_to_administrators(path: &Path) -> Result<(), String> {
    let sddl = wide("O:BA");
    let name = wide(&path.to_string_lossy());
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: out-pointers are valid; `descriptor` is freed here.
    unsafe {
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            null_mut(),
        ) == 0
        {
            return Err(io::Error::last_os_error().to_string());
        }
        let (mut owner, mut defaulted) = (null_mut(), 0);
        GetSecurityDescriptorOwner(descriptor, &mut owner, &mut defaulted);
        let code = SetNamedSecurityInfoW(
            name.as_ptr(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            owner,
            null_mut(),
            null_mut(),
            null_mut(),
        );
        LocalFree(descriptor.cast());
        match code {
            0 => Ok(()),
            c => Err(io::Error::from_raw_os_error(c as i32).to_string()),
        }
    }
}

/// What the service needs of its state directory before it goes on: owned by Administrators or
/// SYSTEM, else an `Err` with one line; and protected (`protect_dir`) when it was just `created`,
/// or when its own DACL is not the protected one. A protected directory is not walked again:
/// `runs\` may hold gigabytes of logs.
pub fn secure_dir(dir: &Path, created: bool) -> Result<(), String> {
    check_owner(dir)?;
    let (_, dacl) = owner_and_dacl(dir)?;
    if created || !is_protected(&dacl) {
        protect_dir(dir).map_err(|e| format!("cannot protect the state directory: {e}"))?;
    }
    Ok(())
}

/// Gives `dir` and everything below it to SYSTEM and Administrators alone, nothing inherited,
/// and makes Administrators its owner.
fn protect_dir(dir: &Path) -> io::Result<()> {
    let sddl = wide(&format!("O:BA{HOME_DACL}"));
    let path = wide(&dir.to_string_lossy());
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: out-pointers are valid; `descriptor` is freed once the call that reads it is done.
    unsafe {
        let ok = ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            null_mut(),
        );
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        let (mut present, mut defaulted, mut dacl) = (0, 0, null_mut::<ACL>());
        GetSecurityDescriptorDacl(descriptor, &mut present, &mut dacl, &mut defaulted);
        let mut owner = null_mut();
        GetSecurityDescriptorOwner(descriptor, &mut owner, &mut defaulted);
        let code = SetNamedSecurityInfoW(
            path.as_ptr(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION
                | DACL_SECURITY_INFORMATION
                | PROTECTED_DACL_SECURITY_INFORMATION,
            owner,
            null_mut(),
            dacl,
            null_mut(),
        );
        LocalFree(descriptor.cast());
        if code != 0 {
            return Err(io::Error::from_raw_os_error(code as i32));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dacl_text(path: &Path) -> io::Result<String> {
        let text = security_text(path)?;
        Ok(text[text.find("D:").unwrap_or(0)..].to_string())
    }

    fn fresh(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ghorc-acl-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Plan 2.2: after `secure_dir` the directory and a file made before it are owned by
    /// Administrators and have two entries, SYSTEM and Administrators, inheriting nothing.
    /// Needs administrator rights (the owner is set to Administrators).
    #[test]
    fn the_state_directory_is_for_administrators_only() {
        let dir = fresh("one");
        std::fs::write(dir.join("ghorc.db"), b"x").unwrap();
        // Made by this test, it is owned by the account: refused until Administrators own it.
        assert!(secure_dir(&dir, true).is_err());
        give_to_administrators(&dir).unwrap();
        secure_dir(&dir, true).unwrap();
        for path in [dir.clone(), dir.join("ghorc.db")] {
            let text = dacl_text(&path).unwrap();
            assert_eq!(text.matches('(').count(), 2, "{text}");
            assert!(
                text.contains("FA;;;SY)") && text.contains("FA;;;BA)"),
                "{text}"
            );
        }
        assert!(is_protected(&dacl_text(&dir).unwrap()));
        let (owner, _) = owner_and_dacl(&dir).unwrap();
        assert!(same_sid(&owner, ADMINISTRATORS), "{owner}");
        check_home(&dir).unwrap();
        std::fs::write(dir.join("later.log"), b"x").unwrap();
        assert_eq!(
            dacl_text(&dir.join("later.log"))
                .unwrap()
                .matches('(')
                .count(),
            2
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An existing directory is protected only when its own DACL is not the protected one.
    #[test]
    fn an_existing_directory_is_protected_once() {
        let dir = fresh("two");
        give_to_administrators(&dir).unwrap();
        assert!(!is_protected(&dacl_text(&dir).unwrap()));
        secure_dir(&dir, false).unwrap();
        assert!(is_protected(&dacl_text(&dir).unwrap()));
        secure_dir(&dir, false).unwrap();
        assert!(is_protected("D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)"));
        assert!(is_protected(
            "D:P(A;OICI;FA;;;S-1-5-18)(A;OICI;FA;;;S-1-5-32-544)"
        ));
        assert!(!is_protected("D:P(A;OICI;FA;;;SY)"));
        assert!(!is_protected(
            "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;FA;;;WD)"
        ));
        assert!(!is_protected("D:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A folder owned by the account itself (made first by a process without elevation) is
    /// refused: its owner may rewrite the DACL at any time.
    #[test]
    fn a_foreign_owner_is_refused() {
        let me = crate::pipe::current_sid_text().unwrap();
        assert!(!owner_ok(&me));
        assert!(!owner_ok("LA") && !owner_ok("WD") && !owner_ok("not a sid"));
        assert!(owner_ok("BA") && owner_ok(ADMINISTRATORS) && owner_ok("SY"));
        assert!(owner_ok("S-1-5-18"));
    }

    #[test]
    fn a_directory_of_programs_is_written_by_administrators_only() {
        let pf = crate::elev::program_files().unwrap();
        check_programs(&pf).unwrap();
        assert!(writes("FA") && writes("0x1301bf") && !writes("0x1200a9") && !writes("GXGR"));
        let temp = fresh("programs");
        assert!(check_programs(&temp).is_err());
        let _ = std::fs::remove_dir_all(&temp);
    }
}
