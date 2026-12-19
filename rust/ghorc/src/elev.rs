//! The boundary of rights (2.2): the service runs with the highest rights of the account and
//! takes as an instruction only what lies where only an administrator writes. Here: whether a
//! process is elevated, the account from the token, the machine's own folders (by API, never
//! by an environment variable) and the machine's own `PATH`.

use std::io;
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
use windows_sys::Win32::Security::{
    GetTokenInformation, LookupAccountSidW, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation,
};
use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::System::Registry::{
    HKEY_LOCAL_MACHINE, RRF_NOEXPAND, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ, RegGetValueW,
};
use windows_sys::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::Shell::{
    FOLDERID_ProgramData, FOLDERID_ProgramFiles, SHGetKnownFolderPath,
};
use windows_sys::core::GUID;

use crate::pipe::{current_user, user_sid, wide};

/// The SID of the group Administrators.
pub const ADMINISTRATORS: &str = "S-1-5-32-544";
/// The pipe and the named mutexes of the service: owned by Administrators, open to SYSTEM and
/// Administrators only, high integrity with no write from below. A process of the same account
/// without elevation has Administrators for deny only and is refused.
pub const SERVICE_SDDL: &str = "O:BAG:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)S:(ML;;NW;;;HI)";
/// The state directory: SYSTEM and Administrators, inherited by everything below.
pub const HOME_DACL: &str = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
/// The whole descriptor a new `C:\ProgramData\ghorc` and state directory are made with: owned by
/// Administrators and protected from the first moment.
pub const HOME_SDDL: &str = "O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
/// What a refused command says.
pub const NEED_ADMIN: &str = "needs a terminal with administrator rights (Win+X, Terminal (Admin))";

#[cfg(test)]
thread_local! {
    static FORCE: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
}

/// Tests only: what `elevated` answers on this thread (`None`: the token).
#[cfg(test)]
pub(crate) fn force(value: Option<bool>) {
    FORCE.with(|f| f.set(value));
}

fn token_elevated(token: HANDLE) -> io::Result<bool> {
    let mut e = TOKEN_ELEVATION { TokenIsElevated: 0 };
    let mut len = 0u32;
    // SAFETY: a token handle with query access and a buffer of the size given.
    let ok = unsafe {
        GetTokenInformation(
            token,
            TokenElevation,
            (&mut e as *mut TOKEN_ELEVATION).cast(),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut len,
        )
    };
    match ok {
        0 => Err(io::Error::last_os_error()),
        _ => Ok(e.TokenIsElevated != 0),
    }
}

fn process_elevated(process: HANDLE) -> io::Result<bool> {
    let mut token: HANDLE = null_mut();
    // SAFETY: a process handle with query access; the token is closed here.
    unsafe {
        if OpenProcessToken(process, TOKEN_QUERY, &mut token) == 0 {
            return Err(io::Error::last_os_error());
        }
        let r = token_elevated(token);
        CloseHandle(token);
        r
    }
}

/// Whether this process runs elevated (`TokenElevation`). The one check of `install`,
/// `uninstall` and `update`; a token that cannot be read is no elevation.
pub fn elevated() -> bool {
    #[cfg(test)]
    if let Some(v) = FORCE.with(std::cell::Cell::get) {
        return v;
    }
    // SAFETY: the pseudo handle of this process needs no closing.
    process_elevated(unsafe { GetCurrentProcess() }).unwrap_or(false)
}

/// Makes Administrators the owner of what this process creates from now on (`TokenOwner`). A
/// terminal of Git Bash (MSYS) sets the account as the default owner even when elevated, and an
/// owner may rewrite the DACL of its file at any time. An elevated token holds Administrators
/// with `SE_GROUP_OWNER`; any other one fails here. The first step of `install`, `uninstall`,
/// `update` and of the service.
pub fn own_as_administrators() -> io::Result<()> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Authorization::ConvertStringSidToSidW;
    use windows_sys::Win32::Security::{
        SetTokenInformation, TOKEN_ADJUST_DEFAULT, TOKEN_OWNER, TokenOwner,
    };
    // A test that forces "not elevated" gets what such a token gets: ERROR_INVALID_OWNER.
    #[cfg(test)]
    if FORCE.with(std::cell::Cell::get) == Some(false) {
        return Err(io::Error::from_raw_os_error(1307));
    }
    let text = wide(ADMINISTRATORS);
    // SAFETY: the token and the SID are checked and freed here.
    unsafe {
        let mut token: HANDLE = null_mut();
        if OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ADJUST_DEFAULT | TOKEN_QUERY,
            &mut token,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let mut sid = null_mut();
        if ConvertStringSidToSidW(text.as_ptr(), &mut sid) == 0 {
            let e = io::Error::last_os_error();
            CloseHandle(token);
            return Err(e);
        }
        let owner = TOKEN_OWNER { Owner: sid };
        let ok = SetTokenInformation(
            token,
            TokenOwner,
            (&owner as *const TOKEN_OWNER).cast(),
            size_of::<TOKEN_OWNER>() as u32,
        );
        let e = io::Error::last_os_error();
        LocalFree(sid);
        CloseHandle(token);
        match ok {
            0 => Err(e),
            _ => Ok(()),
        }
    }
}

/// `own_as_administrators` for a command: the line it ends with when that fails.
pub fn own_or_refuse(who: &str) -> Result<(), String> {
    own_as_administrators().map_err(|e| {
        format!(
            "{who}: cannot make Administrators the owner of new files ({e}); nothing was changed"
        )
    })
}

/// Whether the process `pid` runs elevated: the belt of the service behind the DACL of its pipe.
pub fn pid_elevated(pid: u32) -> io::Result<bool> {
    // SAFETY: the handle is checked and closed here.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return Err(io::Error::last_os_error());
        }
        let r = process_elevated(process);
        CloseHandle(process);
        r
    }
}

/// The name of the account of this process, from its token (never `%USERNAME%`).
pub fn account() -> io::Result<String> {
    Ok(names()?.1)
}

/// `DOMAIN\name` of the account of this process, from its token (for the tasks).
pub fn user_id() -> io::Result<String> {
    let (domain, name) = names()?;
    Ok(format!("{domain}\\{name}"))
}

fn names() -> io::Result<(String, String)> {
    let user = current_user()?;
    let (mut name, mut domain) = ([0u16; 256], [0u16; 256]);
    let (mut n, mut d, mut kind) = (name.len() as u32, domain.len() as u32, 0);
    // SAFETY: the SID of our own token and buffers of the sizes given.
    let ok = unsafe {
        LookupAccountSidW(
            null(),
            user_sid(&user),
            name.as_mut_ptr(),
            &mut n,
            domain.as_mut_ptr(),
            &mut d,
            &mut kind,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((
        String::from_utf16_lossy(&domain[..d as usize]),
        String::from_utf16_lossy(&name[..n as usize]),
    ))
}

fn known_folder(id: &GUID) -> io::Result<PathBuf> {
    let mut text: *mut u16 = null_mut();
    // SAFETY: a valid folder id and out-pointer; the text is freed with the task allocator.
    unsafe {
        let hr = SHGetKnownFolderPath(id, 0, null_mut(), &mut text);
        if hr != 0 || text.is_null() {
            CoTaskMemFree(text.cast());
            return Err(io::Error::other(format!("known folder: 0x{hr:08x}")));
        }
        let mut n = 0;
        while *text.add(n) != 0 {
            n += 1;
        }
        let path = String::from_utf16_lossy(std::slice::from_raw_parts(text, n));
        CoTaskMemFree(text.cast());
        Ok(PathBuf::from(path))
    }
}

/// `C:\Program Files`, by API.
pub fn program_files() -> io::Result<PathBuf> {
    known_folder(&FOLDERID_ProgramFiles)
}

/// `C:\Program Files\ghorc`: the programs of ghorc and the copy of herdr.
pub fn program_dir() -> io::Result<PathBuf> {
    Ok(program_files()?.join("ghorc"))
}

/// The copy of the herdr client that the service calls (`ghorc install --herdr`).
pub fn herdr_copy() -> io::Result<PathBuf> {
    Ok(program_dir()?.join("herdr").join("herdr.exe"))
}

/// `C:\ProgramData\ghorc`, by API.
pub fn data_root() -> io::Result<PathBuf> {
    Ok(known_folder(&FOLDERID_ProgramData)?.join("ghorc"))
}

/// The state directory of the service of this account: `C:\ProgramData\ghorc\<account>`.
pub fn default_home() -> io::Result<PathBuf> {
    Ok(data_root()?.join(account()?))
}

/// The parts of `p` in lower case, where a junction leads when it exists, without `\\?\`.
fn lower_parts(p: &Path) -> Vec<String> {
    let p = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    let text = p.to_string_lossy().to_lowercase();
    let text = text.strip_prefix(r"\\?\").unwrap_or(&text);
    Path::new(text)
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect()
}

/// Whether `path` lies under `C:\Program Files` (also where a junction leads).
pub fn under_program_files(path: &Path) -> bool {
    let Ok(root) = program_files() else {
        return false;
    };
    let (root, path) = (lower_parts(&root), lower_parts(path));
    path.len() > root.len() && path.starts_with(&root)
}

/// `C:\Windows`, by API (never `%SystemRoot%`).
pub fn system_root() -> PathBuf {
    let mut buf = [0u16; 260];
    // SAFETY: a buffer of the size given.
    let n = unsafe { GetSystemWindowsDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    match n {
        1..260 => PathBuf::from(String::from_utf16_lossy(&buf[..n])),
        _ => PathBuf::from(r"C:\Windows"),
    }
}

/// The raw `Path` of the machine (`HKLM\...\Session Manager\Environment`), not expanded.
fn machine_path_raw() -> String {
    let key = wide(r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment");
    let value = wide("Path");
    let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND;
    let mut len = 0u32;
    // SAFETY: NUL-terminated names; the second call gets a buffer of the size the first said.
    unsafe {
        let size = |buf: *mut core::ffi::c_void, len: &mut u32| {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                key.as_ptr(),
                value.as_ptr(),
                flags,
                null_mut(),
                buf,
                len,
            )
        };
        if size(null_mut(), &mut len) != 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len as usize).div_ceil(2) + 1];
        if size(buf.as_mut_ptr().cast(), &mut len) != 0 {
            return String::new();
        }
        let n = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..n])
    }
}

/// `raw` with `%SystemRoot%` and `%windir%` put in; an entry that names any other variable is
/// left out: its value would come from the account.
pub fn expand_machine_path(raw: &str, root: &Path) -> String {
    let root = root.to_string_lossy();
    let mut out: Vec<String> = Vec::new();
    for entry in raw.split(';').filter(|e| !e.trim().is_empty()) {
        let mut text = entry.to_string();
        for var in ["%systemroot%", "%windir%"] {
            while let Some(at) = text.to_lowercase().find(var) {
                text.replace_range(at..at + var.len(), &root);
            }
        }
        if !text.contains('%') {
            out.push(text);
        }
    }
    out.join(";")
}

/// The machine's `PATH` with the directory of ghorc (`dir`) at its end.
pub fn machine_path(dir: Option<&Path>) -> String {
    let mut path = expand_machine_path(&machine_path_raw(), &system_root());
    if let Some(dir) = dir {
        path.push(';');
        path.push_str(&dir.to_string_lossy());
    }
    path
}

/// The environment of the service as its attempts and alarm commands get it: `PATH` and
/// `SystemRoot` are the machine's (plus the directory of this program), never the account's.
pub fn trusted_env(daemon: &[(String, String)]) -> Vec<(String, String)> {
    let own = std::env::current_exe().ok();
    let dir = own.as_deref().and_then(Path::parent);
    let mut env: Vec<(String, String)> = daemon
        .iter()
        .filter(|(k, _)| {
            !["PATH", "SystemRoot", "windir"]
                .iter()
                .any(|n| k.eq_ignore_ascii_case(n))
        })
        .cloned()
        .collect();
    env.push(("SystemRoot".into(), system_root().to_string_lossy().into()));
    env.push(("PATH".into(), machine_path(dir)));
    env
}

/// Tests: a primary token of this process with Administrators for deny only, at medium
/// integrity, which is what the same account has without elevation. Closed by the caller.
#[doc(hidden)]
pub fn restricted_token() -> io::Result<HANDLE> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Authorization::ConvertStringSidToSidW;
    use windows_sys::Win32::Security::{
        CreateRestrictedToken, GetLengthSid, SID_AND_ATTRIBUTES, SetTokenInformation,
        TOKEN_ADJUST_DEFAULT, TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE, TOKEN_MANDATORY_LABEL,
        TokenIntegrityLevel,
    };
    use windows_sys::Win32::System::SystemServices::SE_GROUP_INTEGRITY;
    let sid = |text: &str| {
        let text = wide(text);
        let mut sid = null_mut();
        // SAFETY: a NUL-terminated text and an out-pointer; freed by the caller.
        match unsafe { ConvertStringSidToSidW(text.as_ptr(), &mut sid) } {
            0 => Err(io::Error::last_os_error()),
            _ => Ok(sid),
        }
    };
    // SAFETY: handles and SIDs are checked and freed here; the new token goes to the caller.
    unsafe {
        let mut token: HANDLE = null_mut();
        let access = TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT;
        if OpenProcessToken(GetCurrentProcess(), access, &mut token) == 0 {
            return Err(io::Error::last_os_error());
        }
        let admins = sid(ADMINISTRATORS)?;
        let disable = SID_AND_ATTRIBUTES {
            Sid: admins,
            Attributes: 0,
        };
        let mut restricted: HANDLE = null_mut();
        let ok =
            CreateRestrictedToken(token, 0, 1, &disable, 0, null(), 0, null(), &mut restricted);
        CloseHandle(token);
        LocalFree(admins);
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        let medium = sid("S-1-16-8192")?;
        let label = TOKEN_MANDATORY_LABEL {
            Label: SID_AND_ATTRIBUTES {
                Sid: medium,
                Attributes: SE_GROUP_INTEGRITY as u32,
            },
        };
        let size = size_of::<TOKEN_MANDATORY_LABEL>() as u32 + GetLengthSid(medium);
        let ok = SetTokenInformation(
            restricted,
            TokenIntegrityLevel,
            (&label as *const TOKEN_MANDATORY_LABEL).cast(),
            size,
        );
        LocalFree(medium);
        if ok == 0 {
            let e = io::Error::last_os_error();
            CloseHandle(restricted);
            return Err(e);
        }
        Ok(restricted)
    }
}

/// Tests: `f` on this thread as the same account without elevation (`restricted_token`).
#[doc(hidden)]
pub fn as_restricted<T>(f: impl FnOnce() -> T) -> io::Result<T> {
    use windows_sys::Win32::Security::{ImpersonateLoggedOnUser, RevertToSelf};
    let token = restricted_token()?;
    // SAFETY: our own token; the thread reverts before the token is closed.
    unsafe {
        if ImpersonateLoggedOnUser(token) == 0 {
            let e = io::Error::last_os_error();
            CloseHandle(token);
            return Err(e);
        }
        let out = f();
        RevertToSelf();
        CloseHandle(token);
        Ok(out)
    }
}

/// Tests: runs the command line `line` in `cwd` as the same account without elevation and
/// waits for it; its exit code.
#[doc(hidden)]
pub fn run_restricted(line: &str, cwd: &Path) -> io::Result<u32> {
    use windows_sys::Win32::System::Threading::{
        CREATE_NO_WINDOW, CreateProcessAsUserW, GetExitCodeProcess, INFINITE, PROCESS_INFORMATION,
        STARTUPINFOW, WaitForSingleObject,
    };
    let token = restricted_token()?;
    let mut line = wide(line);
    let cwd = wide(&cwd.to_string_lossy());
    // SAFETY: a restricted copy of our own token (no privilege needed for it), valid buffers.
    unsafe {
        let mut si: STARTUPINFOW = std::mem::zeroed();
        si.cb = size_of::<STARTUPINFOW>() as u32;
        let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
        let ok = CreateProcessAsUserW(
            token,
            null(),
            line.as_mut_ptr(),
            null(),
            null(),
            0,
            CREATE_NO_WINDOW,
            null(),
            cwd.as_ptr(),
            &si,
            &mut pi,
        );
        CloseHandle(token);
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        WaitForSingleObject(pi.hProcess, INFINITE);
        let mut code = 0u32;
        GetExitCodeProcess(pi.hProcess, &mut code);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        Ok(code)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_machine_path_takes_only_the_machine_variables() {
        let root = Path::new(r"C:\Win");
        let raw = r"%SystemRoot%\system32;%WINDIR%;C:\Tools;%USERPROFILE%\bin;;%SystemRoot%\x";
        assert_eq!(
            expand_machine_path(raw, root),
            r"C:\Win\system32;C:\Win;C:\Tools;C:\Win\x"
        );
    }

    /// The account's `PATH` and `SystemRoot` do not reach an attempt or an alarm.
    #[test]
    fn false_path_and_system_root_are_not_used() {
        let daemon = [
            ("Path", r"C:\evil"),
            ("SYSTEMROOT", r"C:\evil-root"),
            ("windir", r"C:\evil-root"),
            ("TEMP", r"C:\t"),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()));
        let env = trusted_env(&daemon);
        let get = |n: &str| {
            env.iter()
                .filter(|(k, _)| k.eq_ignore_ascii_case(n))
                .count()
        };
        assert_eq!((get("PATH"), get("SystemRoot"), get("windir")), (1, 1, 0));
        assert!(env.iter().all(|(_, v)| !v.contains("evil")), "{env:?}");
        let path = &env.iter().find(|(k, _)| k == "PATH").unwrap().1;
        assert!(path.to_lowercase().contains(r"\system32"), "{path}");
        assert!(env.contains(&("TEMP".into(), r"C:\t".into())));
    }

    #[test]
    fn the_folders_come_from_the_api() {
        let home = default_home().unwrap();
        assert!(home.starts_with(data_root().unwrap()));
        assert_eq!(
            home.file_name().unwrap().to_string_lossy(),
            account().unwrap()
        );
        assert!(under_program_files(&program_dir().unwrap().join("x.exe")));
        assert!(!under_program_files(&std::env::temp_dir().join("x.exe")));
        assert!(herdr_copy().unwrap().ends_with(r"ghorc\herdr\herdr.exe"));
    }

    #[test]
    fn elevation_can_be_stood_in_for() {
        force(Some(false));
        assert!(!elevated());
        force(None);
        assert!(pid_elevated(std::process::id()).is_ok());
    }
}
