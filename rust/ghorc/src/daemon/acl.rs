//! Access to the state directory: the current account only (Q-D4-1). The database holds the
//! environments and input paths of the attempts until they finish.

use std::io;
use std::path::Path;
use std::ptr::null_mut;

use windows_sys::Win32::Foundation::LocalFree;
use windows_sys::Win32::Security::Authorization::{
    ConvertSecurityDescriptorToStringSecurityDescriptorW,
    ConvertStringSecurityDescriptorToSecurityDescriptorW, GetNamedSecurityInfoW, SDDL_REVISION_1,
    SE_FILE_OBJECT, SetNamedSecurityInfoW,
};
use windows_sys::Win32::Security::{
    ACL, DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl, OWNER_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
};

use crate::pipe::current_sid_text;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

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

/// The DACL part of `security_text` is the one `protect_dir` sets: protected, one entry, full
/// access for `sid`, inherited by files and folders.
fn is_protected(dacl: &str, sid: &str) -> bool {
    dacl.starts_with("D:P")
        && dacl.matches('(').count() == 1
        && dacl.ends_with(&format!("(A;OICI;FA;;;{sid})"))
}

/// What the service needs of its state directory before it goes on: owned by the current
/// account (or by Administrators, the default owner of an elevated process; nobody else can
/// make that so), else an `Err` with one line; and protected (`protect_dir`) when it was just
/// `created`, or when its own DACL is not the protected one. A protected directory is not walked
/// again: `runs\` may hold gigabytes of logs.
pub fn secure_dir(dir: &Path, created: bool) -> Result<(), String> {
    let me = current_sid_text().map_err(|e| format!("cannot read the account: {e}"))?;
    let text = security_text(dir)
        .map_err(|e| format!("cannot read the access of the state directory: {e}"))?;
    let at = text.find("D:").unwrap_or(text.len());
    let owner = text[..at].trim_start_matches("O:");
    if owner != me && owner != "BA" && owner != "S-1-5-32-544" {
        return Err("the state directory belongs to another account".into());
    }
    if created || !is_protected(&text[at..], &me) {
        protect_dir(dir).map_err(|e| format!("cannot protect the state directory: {e}"))?;
    }
    Ok(())
}

/// Gives `dir` and everything below it to the current account alone, nothing inherited.
fn protect_dir(dir: &Path) -> io::Result<()> {
    let sddl = wide(&format!("D:P(A;OICI;FA;;;{})", current_sid_text()?));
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
        let code = SetNamedSecurityInfoW(
            path.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            null_mut(),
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

    /// Q-D4-1: after `secure_dir` the directory and a file made before it have one entry, the
    /// current account's, and inherit nothing.
    #[test]
    fn the_state_directory_is_for_the_current_account_only() {
        let dir = fresh("one");
        std::fs::write(dir.join("ghorc.db"), b"x").unwrap();
        secure_dir(&dir, true).unwrap();
        let sid = current_sid_text().unwrap();
        for path in [dir.clone(), dir.join("ghorc.db")] {
            let text = dacl_text(&path).unwrap();
            assert_eq!(text.matches('(').count(), 1, "{text}");
            assert!(text.contains(&format!(";;;{sid})")), "{text}");
            assert!(text.contains(";FA;"), "{text}");
        }
        assert!(dacl_text(&dir).unwrap().starts_with("D:P"), "protected");
        // A file made afterwards inherits the same single entry.
        std::fs::write(dir.join("later.log"), b"x").unwrap();
        assert_eq!(
            dacl_text(&dir.join("later.log"))
                .unwrap()
                .matches('(')
                .count(),
            1
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An existing directory is protected only when its own DACL is not the protected one, and
    /// the check sees the difference.
    #[test]
    fn an_existing_directory_is_protected_once() {
        let dir = fresh("two");
        let sid = current_sid_text().unwrap();
        let before = dacl_text(&dir).unwrap();
        assert!(!is_protected(&before, &sid), "{before}");
        secure_dir(&dir, false).unwrap();
        assert!(is_protected(&dacl_text(&dir).unwrap(), &sid));
        // Nothing to do the second time, and nothing breaks.
        secure_dir(&dir, false).unwrap();
        assert!(is_protected(&dacl_text(&dir).unwrap(), &sid));
        assert!(!is_protected("D:P(A;OICI;FA;;;S-1-5-18)", &sid));
        assert!(!is_protected(
            &format!("D:P(A;OICI;FA;;;{sid})(A;;FA;;;WD)"),
            &sid
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
