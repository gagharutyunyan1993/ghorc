//! Access to the state directory: SYSTEM and Administrators only, owned by Administrators (plan
//! 2.2, section 2). The database holds the environments and input paths of the attempts, the
//! trusted roots and the approvals; the service takes them as instructions, so a process without
//! elevation may not write there.

use std::io::{self, Read};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{INVALID_HANDLE_VALUE, LocalFree};
use windows_sys::Win32::Security::Authorization::{
    ConvertSecurityDescriptorToStringSecurityDescriptorW,
    ConvertStringSecurityDescriptorToSecurityDescriptorW, ConvertStringSidToSidW,
    GetNamedSecurityInfoW, GetSecurityInfo, SDDL_REVISION_1, SE_FILE_OBJECT, SetNamedSecurityInfoW,
};
use windows_sys::Win32::Security::{
    DACL_SECURITY_INFORMATION, EqualSid, GetSecurityDescriptorOwner, OBJECT_SECURITY_INFORMATION,
    OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
    SECURITY_ATTRIBUTES, SetKernelObjectSecurity,
};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, CreateDirectoryW, CreateFileW, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_GENERIC_READ, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    GetFileInformationByHandle, OPEN_EXISTING, READ_CONTROL, WRITE_DAC,
};

use crate::elev::{ADMINISTRATORS, HOME_DACL, HOME_SDDL};
use crate::pipe::wide;

/// The owner and the DACL of `path`, as SDDL text (`O:<sid>D:P(A;OICI;FA;;;<sid>)`). Follows a
/// reparse point: for the directory of programs, where its link leads is what runs.
fn security_text(path: &Path) -> io::Result<String> {
    let path = wide(&path.to_string_lossy());
    let info = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: out-pointers are valid; the descriptor is freed in `descriptor_text`.
    let code = unsafe {
        GetNamedSecurityInfoW(
            path.as_ptr(),
            SE_FILE_OBJECT,
            info,
            null_mut(),
            null_mut(),
            null_mut(),
            null_mut(),
            &mut descriptor,
        )
    };
    if code != 0 {
        return Err(io::Error::from_raw_os_error(code as i32));
    }
    descriptor_text(descriptor, info)
}

/// `descriptor` (allocated by the system, freed here) as SDDL text.
fn descriptor_text(
    descriptor: PSECURITY_DESCRIPTOR,
    info: OBJECT_SECURITY_INFORMATION,
) -> io::Result<String> {
    // SAFETY: a descriptor from the system; both buffers are freed before returning.
    unsafe {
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

/// The owner and the DACL parts of SDDL text.
fn split_text(text: &str) -> (String, String) {
    let at = text.find("D:").unwrap_or(text.len());
    (
        text[..at].trim_start_matches("O:").to_string(),
        text[at..].to_string(),
    )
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

/// The DACL part of `security_text` is the one `HOME_SDDL` sets: protected, two entries, full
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
    Ok(split_text(&text))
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
    [
        "FA", "FW", "GA", "GW", "WD", "WO", "SD", "DC", "LC", "DT", "WP",
    ]
    .iter()
    .any(|r| rights.contains(r))
}

/// The first account of `dacl` that may write and is none of `WRITERS`. Strict: what this code
/// does not read counts as a foreign writer, namely a DACL with no entries (a NULL DACL lets
/// everybody write) and an entry other than a plain allow or deny (conditional, of an object).
fn foreign_writer(dacl: &str) -> Option<&str> {
    let found = entries(dacl);
    if found.is_empty() {
        return Some("everybody (a DACL with no entries)");
    }
    found.into_iter().find_map(|entry| {
        let f: Vec<&str> = entry.split(';').collect();
        match f[0] {
            "D" => None,
            "A" if f.len() >= 6 => {
                (writes(f[2]) && !WRITERS.iter().any(|w| same_sid(f[5], w))).then(|| f[5])
            }
            _ => Some("an entry of another kind"),
        }
    })
}

/// What `doctor` says of the directory of programs: owned by Administrators, SYSTEM or
/// TrustedInstaller, and nobody else may write it.
pub fn check_programs(dir: &Path) -> Result<(), String> {
    let (owner, dacl) = owner_and_dacl(dir)?;
    if !WRITERS[..3].iter().any(|w| same_sid(&owner, w)) {
        return Err(format!("{} is owned by {owner}", dir.display()));
    }
    match foreign_writer(&dacl) {
        Some(who) => Err(format!("{} may be written by {who}", dir.display())),
        None => Ok(()),
    }
}

/// Tests: makes `sid` (SDDL text: `BA`, `S-1-...`) the owner of `path` (the DACL stays).
#[doc(hidden)]
pub fn set_owner(path: &Path, sid: &str) -> Result<(), String> {
    let sddl = wide(&format!("O:{sid}"));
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

/// Tests: makes Administrators the owner of `path` (the DACL stays). A test service refuses a
/// directory that the account itself owns.
#[doc(hidden)]
pub fn give_to_administrators(path: &Path) -> Result<(), String> {
    set_owner(path, "BA")
}

/// What lies at a path, seen through a handle opened without following a reparse point.
#[derive(Debug)]
pub struct Seen {
    /// A junction, a symbolic link or another reparse point.
    pub reparse: bool,
    pub dir: bool,
    pub owner: String,
    pub dacl: String,
}

/// A handle of `path` itself (never where a reparse point leads); `None` when nothing is there.
fn open_raw(path: &Path, access: u32) -> io::Result<Option<OwnedHandle>> {
    let name = wide(&path.to_string_lossy());
    // SAFETY: a NUL-terminated name; the handle is owned by the result.
    unsafe {
        let h = CreateFileW(
            name.as_ptr(),
            access,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
            null_mut(),
        );
        if h == INVALID_HANDLE_VALUE {
            let e = io::Error::last_os_error();
            return match e.kind() {
                io::ErrorKind::NotFound => Ok(None),
                _ => Err(e),
            };
        }
        Ok(Some(OwnedHandle::from_raw_handle(h)))
    }
}

/// The owner and the DACL of an open object, as SDDL text.
fn handle_text(h: &OwnedHandle) -> io::Result<String> {
    let info = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: a valid handle with READ_CONTROL and out-pointers; freed in `descriptor_text`.
    let code = unsafe {
        GetSecurityInfo(
            h.as_raw_handle(),
            SE_FILE_OBJECT,
            info,
            null_mut(),
            null_mut(),
            null_mut(),
            null_mut(),
            &mut descriptor,
        )
    };
    if code != 0 {
        return Err(io::Error::from_raw_os_error(code as i32));
    }
    descriptor_text(descriptor, info)
}

fn seen_by(h: &OwnedHandle) -> io::Result<Seen> {
    // SAFETY: a valid handle and a zeroed structure of the size the call fills.
    let attrs = unsafe {
        let mut i: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
        if GetFileInformationByHandle(h.as_raw_handle(), &mut i) == 0 {
            return Err(io::Error::last_os_error());
        }
        i.dwFileAttributes
    };
    let (owner, dacl) = split_text(&handle_text(h)?);
    Ok(Seen {
        reparse: attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0,
        dir: attrs & FILE_ATTRIBUTE_DIRECTORY != 0,
        owner,
        dacl,
    })
}

/// What lies at `path` itself, without following a reparse point; `None` when nothing is there.
pub fn inspect(path: &Path) -> Result<Option<Seen>, String> {
    let err = |e: io::Error| format!("cannot read the access of {}: {e}", path.display());
    let Some(h) = open_raw(path, READ_CONTROL | FILE_READ_ATTRIBUTES).map_err(err)? else {
        return Ok(None);
    };
    seen_by(&h).map(Some).map_err(err)
}

/// What a refusal of a root or a state directory that is not ours tells the owner to do.
fn remove_root(root: &Path) -> String {
    format!(
        "remove {} from an administrator terminal and run install again",
        root.display()
    )
}

/// Ours: no reparse point, a directory, owned by Administrators or SYSTEM, the DACL that
/// `HOME_SDDL` sets.
fn ours(s: &Seen) -> bool {
    !s.reparse && s.dir && owner_ok(&s.owner) && is_protected(&s.dacl)
}

/// An `Err` with one line unless `dir` exists and is ours; nothing is repaired. `root` is
/// `C:\ProgramData\ghorc` (a test: a temporary root), named in the line.
fn check_ours(dir: &Path, root: &Path) -> Result<(), String> {
    match inspect(dir)? {
        None => Err(format!(
            "no state directory {}: run ghorc install from a terminal with administrator rights",
            dir.display()
        )),
        Some(s) if s.reparse => Err(format!(
            "{} is a link (reparse point): {}",
            dir.display(),
            remove_root(root)
        )),
        Some(s) if !ours(&s) => Err(format!(
            "{} is not the one install makes (owner {}, {}): {}",
            dir.display(),
            s.owner,
            s.dacl,
            remove_root(root)
        )),
        Some(_) => Ok(()),
    }
}

/// Makes `dir` with `sddl` at once: no moment with the access of its parent.
fn create_protected(dir: &Path, sddl: &str) -> io::Result<()> {
    let sddl = wide(sddl);
    let name = wide(&dir.to_string_lossy());
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: NUL-terminated texts; `descriptor` is freed once the directory is made.
    unsafe {
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            null_mut(),
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let sa = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor,
            bInheritHandle: 0,
        };
        let ok = CreateDirectoryW(name.as_ptr(), &sa);
        let e = io::Error::last_os_error();
        LocalFree(descriptor.cast());
        match ok {
            0 => Err(e),
            _ => Ok(()),
        }
    }
}

/// Makes `dir` protected when nothing is there (one that appears meanwhile is judged as found).
fn make_if_missing(dir: &Path) -> Result<(), String> {
    if inspect(dir)?.is_none() {
        match create_protected(dir, HOME_SDDL) {
            Err(e) if e.kind() != io::ErrorKind::AlreadyExists => {
                return Err(format!("cannot create {}: {e}", dir.display()));
            }
            _ => {}
        }
    }
    Ok(())
}

/// `install`, the default state directory: `root` (`C:\ProgramData\ghorc`; a test passes a
/// temporary one) and `home` below it are made owned by Administrators and protected at once, or
/// taken as they are when they are ours. A reparse point or one that is not ours is refused,
/// never repaired: its owner may have prepared files in it.
pub fn make_default_home(root: &Path, home: &Path) -> Result<(), String> {
    for dir in [root, home] {
        make_if_missing(dir)?;
        check_ours(dir, root)?;
    }
    Ok(())
}

/// The start of the service and `doctor`, the default state directory: `root` and `home` exist
/// and are ours; nothing is made or repaired.
pub fn check_default_home(root: &Path, home: &Path) -> Result<(), String> {
    check_ours(root, root)?;
    check_ours(home, root)
}

/// A state directory named by `--home` (a test or a choice of the administrator): made
/// protected when missing; an existing one must be no reparse point and owned by Administrators
/// or SYSTEM. With the protected DACL it is taken as it is, with what it holds (nothing below it
/// is walked: `runs\` may hold gigabytes of logs). With another one it must be empty, then it is
/// protected: what was made in it before keeps its own access.
pub fn make_named_home(home: &Path) -> Result<(), String> {
    if inspect(home)?.is_none() {
        if let Some(parent) = home.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
        }
        make_if_missing(home)?;
    }
    let err = |e: io::Error| format!("cannot protect {}: {e}", home.display());
    let access = READ_CONTROL | FILE_READ_ATTRIBUTES | WRITE_DAC;
    let h = open_raw(home, access)
        .map_err(err)?
        .ok_or_else(|| format!("{} is gone", home.display()))?;
    let s = seen_by(&h).map_err(err)?;
    if s.reparse || !s.dir {
        return Err(format!(
            "{} is a link (reparse point) or not a directory: delete it from a terminal with administrator rights",
            home.display()
        ));
    }
    if !owner_ok(&s.owner) {
        return Err(foreign(home, &s.owner));
    }
    if !is_protected(&s.dacl) {
        if std::fs::read_dir(home).map_err(err)?.next().is_some() {
            return Err(format!(
                "{} is not the one install makes (owner {}, {}) and not empty: delete it from a terminal with administrator rights or name an empty directory",
                home.display(),
                s.owner,
                s.dacl
            ));
        }
        protect_handle(&h).map_err(err)?;
    }
    Ok(())
}

/// What `doctor` says of the state directory: `root` is `Some` for the default one.
pub fn check_home(root: Option<&Path>, home: &Path) -> Result<(), String> {
    if let Some(root) = root {
        return check_default_home(root, home);
    }
    match inspect(home)? {
        None => Err(format!("no state directory {}", home.display())),
        Some(s) if s.reparse => Err(format!("{} is a link (reparse point)", home.display())),
        Some(s) if !owner_ok(&s.owner) => Err(foreign(home, &s.owner)),
        Some(s) if !is_protected(&s.dacl) => {
            Err(format!("{} has another access: {}", home.display(), s.dacl))
        }
        Some(_) => Ok(()),
    }
}

fn foreign(path: &Path, owner: &str) -> String {
    format!(
        "{} belongs to another account ({owner}): delete it from a terminal with administrator rights",
        path.display()
    )
}

/// An `Err` with one line when `file` exists and is a reparse point or is owned by another
/// than Administrators or SYSTEM: the service takes what it holds as an instruction.
pub fn check_file_owner(file: &Path) -> Result<(), String> {
    match inspect(file)? {
        Some(s) if s.reparse => Err(format!("{} is a link (reparse point)", file.display())),
        Some(s) if !owner_ok(&s.owner) => Err(foreign(file, &s.owner)),
        _ => Ok(()),
    }
}

/// The files of the state directory the service trusts: the database (and its journal) and
/// the Telegram token and chat id the alarm command reads.
pub const TRUSTED_FILES: [&str; 5] = [
    "ghorc.db",
    "ghorc.db-wal",
    "ghorc.db-shm",
    "telegram-token.txt",
    "telegram-chat-id.txt",
];

/// `check_file_owner` of each of `TRUSTED_FILES` in `home`: the first refusal.
pub fn check_trusted_files(home: &Path) -> Result<(), String> {
    TRUSTED_FILES
        .iter()
        .try_for_each(|f| check_file_owner(&home.join(f)))
}

/// A program the service runs (the copy of herdr), when it exists: owned by Administrators or
/// SYSTEM, written by administrators only, and so is its directory.
pub fn check_trusted_program(file: &Path) -> Result<(), String> {
    if inspect(file)?.is_none() {
        return Ok(());
    }
    check_file_owner(file)?;
    check_programs(file)?;
    file.parent().map_or(Ok(()), check_programs)
}

/// A folder of receipts: owned by Administrators, written by SYSTEM and Administrators alone,
/// read by Users (`BU`: read and traverse).
const READABLE_SDDL: &str = "O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)";

/// Makes `dir` with `READABLE_SDDL` when nothing is there; what is there must be a directory of
/// an administrator that no one else may write.
pub(crate) fn make_readable_dir(dir: &Path) -> Result<(), String> {
    if inspect(dir)?.is_none() {
        match create_protected(dir, READABLE_SDDL) {
            Err(e) if e.kind() != io::ErrorKind::AlreadyExists => {
                return Err(format!("cannot create {}: {e}", dir.display()));
            }
            _ => {}
        }
    }
    match inspect(dir)? {
        Some(s)
            if s.dir && !s.reparse && owner_ok(&s.owner) && foreign_writer(&s.dacl).is_none() =>
        {
            Ok(())
        }
        _ => Err(format!(
            "{} is not a directory that only administrators write",
            dir.display()
        )),
    }
}

/// The bytes of `file` when only an administrator can have written them: no reparse point, owned
/// by Administrators or SYSTEM, written by nobody else; judged and read on one handle. `None`:
/// no such file. Needs no more than the right to read it.
pub(crate) fn read_trusted(file: &Path, max_bytes: u64) -> Result<Option<Vec<u8>>, String> {
    let err = |e: io::Error| format!("cannot read {}: {e}", file.display());
    let Some(h) = open_raw(file, FILE_GENERIC_READ).map_err(err)? else {
        return Ok(None);
    };
    let s = seen_by(&h).map_err(err)?;
    if s.reparse || s.dir {
        return Err(format!("{} is not a plain file", file.display()));
    }
    if !owner_ok(&s.owner) {
        return Err(format!(
            "{} belongs to another account ({})",
            file.display(),
            s.owner
        ));
    }
    if let Some(who) = foreign_writer(&s.dacl) {
        return Err(format!("{} may be written by {who}", file.display()));
    }
    let mut bytes = Vec::new();
    (std::fs::File::from(h).take(max_bytes + 1))
        .read_to_end(&mut bytes)
        .map_err(err)?;
    if bytes.len() as u64 > max_bytes {
        return Err(format!("{} is over {max_bytes} bytes", file.display()));
    }
    Ok(Some(bytes))
}

/// Gives the open directory the protected DACL of SYSTEM and Administrators, on itself alone.
fn protect_handle(h: &OwnedHandle) -> io::Result<()> {
    let sddl = wide(HOME_DACL);
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: a handle with WRITE_DAC; `descriptor` is freed here.
    unsafe {
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            null_mut(),
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let ok = SetKernelObjectSecurity(
            h.as_raw_handle(),
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            descriptor,
        );
        let e = io::Error::last_os_error();
        LocalFree(descriptor.cast());
        match ok {
            0 => Err(e),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fresh(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ghorc-acl-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn owner_of(path: &Path) -> String {
        inspect(path).unwrap().unwrap().owner
    }

    /// A junction at `link` to `target`, made by `cmd /c mklink /J`.
    fn junction(link: &Path, target: &Path) {
        let cmd = crate::elev::system_root().join("System32").join("cmd.exe");
        let out = std::process::Command::new(cmd)
            .args(["/c", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
    }

    /// Plan 2.2: a fresh default state directory, made from this process as `install` makes it
    /// (Administrators made the default owner first, no `give_to_administrators`), is owned by
    /// Administrators with two entries from the first moment, and so is a file made in it,
    /// also when the process runs under Git Bash, whose default owner is the account.
    #[test]
    fn what_the_reader_does_not_know_is_a_foreign_writer() {
        let ours = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)";
        assert_eq!(foreign_writer(ours), None);
        assert_eq!(foreign_writer("D:P(D;;FA;;;BU)(A;;FA;;;BA)"), None);
        assert_eq!(foreign_writer("D:P(A;;FA;;;BA)(A;;FW;;;BU)"), Some("BU"));
        for dacl in [
            "D:NO_ACCESS_CONTROL",
            "D:P",
            "D:P(A;;FA;;;BA)(XA;;FW;;;BU;(Member_of {SID(BA)}))",
            "D:P(OA;;CC;bf967aba-0de6-11d0-a285-00aa003049e2;;BU)",
            "D:P(A;;FA)",
        ] {
            assert!(foreign_writer(dacl).is_some(), "{dacl}");
        }
    }

    #[test]
    fn a_fresh_default_home_and_its_files_belong_to_administrators() {
        crate::elev::own_as_administrators().unwrap();
        let root = std::env::temp_dir().join(format!("ghorc-acl-root-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let home = root.join("account");
        make_default_home(&root, &home).unwrap();
        std::fs::write(home.join("ghorc.db"), b"x").unwrap();
        for path in [root.clone(), home.clone(), home.join("ghorc.db")] {
            assert!(same_sid(&owner_of(&path), ADMINISTRATORS), "{path:?}");
            let dacl = inspect(&path).unwrap().unwrap().dacl;
            assert_eq!(dacl.matches('(').count(), 2, "{dacl}");
            assert!(
                dacl.contains("FA;;;SY)") && dacl.contains("FA;;;BA)"),
                "{dacl}"
            );
        }
        assert!(is_protected(&inspect(&home).unwrap().unwrap().dacl));
        check_default_home(&root, &home).unwrap();
        check_trusted_files(&home).unwrap();
        // Again: taken as it is.
        make_default_home(&root, &home).unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A junction in place of the root: refused by `install`, the service and `doctor`, and
    /// where it leads is not changed.
    #[test]
    fn a_junction_in_place_of_the_root_is_refused() {
        let target = fresh("target");
        let before = security_text(&target).unwrap();
        let link = std::env::temp_dir().join(format!("ghorc-acl-link-{}", std::process::id()));
        let _ = std::fs::remove_dir(&link);
        junction(&link, &target);
        let home = link.join("account");
        let e = make_default_home(&link, &home).unwrap_err();
        assert!(
            e.contains("reparse point") && e.contains("run install again"),
            "{e}"
        );
        assert!(check_default_home(&link, &home).is_err());
        assert!(check_home(Some(&link), &home).is_err());
        assert!(make_named_home(&link).is_err());
        assert!(!target.join("account").exists());
        assert_eq!(security_text(&target).unwrap(), before);
        std::fs::remove_dir(&link).unwrap();
        let _ = std::fs::remove_dir_all(&target);
    }

    /// A root made before `install` by the account, or one owned by Administrators with another
    /// access, is refused and not repaired.
    #[test]
    fn a_root_made_before_is_refused() {
        let me = crate::pipe::current_sid_text().unwrap();
        let root = fresh("before");
        set_owner(&root, &me).unwrap();
        let e = make_default_home(&root, &root.join("account")).unwrap_err();
        assert!(e.contains("run install again"), "{e}");
        assert!(!root.join("account").exists());
        set_owner(&root, "BA").unwrap();
        let before = security_text(&root).unwrap();
        assert!(make_default_home(&root, &root.join("account")).is_err());
        assert_eq!(security_text(&root).unwrap(), before);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// An existing home named by `--home` gets the protected DACL only while it is empty: one that
    /// holds something is refused and left as it is. A protected one is taken with what it holds.
    #[test]
    fn an_existing_named_home_must_be_empty_or_protected() {
        let dir = fresh("named");
        std::fs::write(dir.join("before.log"), b"x").unwrap();
        give_to_administrators(&dir).unwrap();
        let before = security_text(&dir).unwrap();
        let e = make_named_home(&dir).unwrap_err();
        assert!(
            e.contains("not the one install makes") && e.contains("not empty"),
            "{e}"
        );
        assert_eq!(security_text(&dir).unwrap(), before);
        std::fs::remove_file(dir.join("before.log")).unwrap();
        assert!(check_home(None, &dir).is_err());
        make_named_home(&dir).unwrap();
        check_home(None, &dir).unwrap();
        std::fs::write(dir.join("ghorc.db"), b"x").unwrap();
        make_named_home(&dir).unwrap();
        let fresh_home = dir.join("sub").join("home");
        make_named_home(&fresh_home).unwrap();
        assert!(same_sid(&owner_of(&fresh_home), ADMINISTRATORS));
        check_home(None, &fresh_home).unwrap();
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

    /// The database, the token of Telegram or a program the service runs, owned by the account,
    /// is refused.
    #[test]
    fn a_trusted_file_of_the_account_is_refused() {
        let me = crate::pipe::current_sid_text().unwrap();
        let dir = fresh("files");
        give_to_administrators(&dir).unwrap();
        make_named_home(&dir).unwrap();
        check_trusted_files(&dir).unwrap();
        for name in ["ghorc.db", "telegram-token.txt"] {
            let file = dir.join(name);
            std::fs::write(&file, b"x").unwrap();
            set_owner(&file, &me).unwrap();
            let e = check_trusted_files(&dir).unwrap_err();
            assert!(e.contains(name) && e.contains("another account"), "{e}");
            set_owner(&file, "BA").unwrap();
        }
        check_trusted_files(&dir).unwrap();
        let exe = dir.join("herdr.exe");
        check_trusted_program(&exe).unwrap();
        std::fs::write(&exe, b"x").unwrap();
        set_owner(&exe, &me).unwrap();
        assert!(
            check_trusted_program(&exe)
                .unwrap_err()
                .contains("another account")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Every right that changes a directory counts, by its mnemonic or in a mask.
    #[test]
    fn rights_that_write_are_named() {
        for rights in ["LC", "DT", "DC", "CCLCRPLO", "0x4", "0x40"] {
            assert!(writes(rights), "{rights}");
        }
        assert!(!writes("GXGR") && !writes("FRFX") && !writes("0x1200a9"));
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
