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
    ACL, DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl, PROTECTED_DACL_SECURITY_INFORMATION,
    PSECURITY_DESCRIPTOR,
};

use crate::pipe::current_sid_text;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Gives `dir` and everything below it to the current account alone, nothing inherited.
pub fn protect_dir(dir: &Path) -> io::Result<()> {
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

/// The DACL of `path` as SDDL text (`D:PAI(A;OICI;FA;;;<sid>)`).
pub fn dacl_text(path: &Path) -> io::Result<String> {
    let path = wide(&path.to_string_lossy());
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: out-pointers are valid; both buffers are freed before returning.
    unsafe {
        let code = GetNamedSecurityInfoW(
            path.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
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
            DACL_SECURITY_INFORMATION,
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

#[cfg(test)]
mod tests {
    use super::*;

    /// Q-D4-1: after `protect_dir` the directory and a file made before it have one entry, the
    /// current account's, and inherit nothing.
    #[test]
    fn the_state_directory_is_for_the_current_account_only() {
        let dir = std::env::temp_dir().join(format!("ghorc-acl-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("ghorc.db"), b"x").unwrap();
        protect_dir(&dir).unwrap();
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
}
