//! The process table of the machine, as the Task Manager reads it, for the sweep of the processes
//! of dead sessions (protocol 4.20) and for the hook that names the `claude.exe` of its session.
//! No command line is ever read: it can hold tokens.

use std::ptr::null_mut;

use windows_sys::Wdk::System::SystemInformation::{
    NtQuerySystemInformation, SystemProcessInformation,
};
use windows_sys::Wdk::System::Threading::{NtQueryInformationProcess, PROCESSINFOCLASS};
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, LocalFree};
use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows_sys::Win32::Security::{GetTokenInformation, TOKEN_QUERY, TOKEN_USER, TokenUser};
use windows_sys::Win32::System::Threading::{
    OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
    TerminateProcess,
};
use windows_sys::Win32::System::WindowsProgramming::SYSTEM_PROCESS_INFORMATION;

/// The image of Claude Code on Windows.
pub const CLAUDE: &str = "claude.exe";
/// The image of the herdr multiplexer.
pub const HERDR: &str = "herdr.exe";
/// `ProcessSequenceNumber`: a number Windows gives each process at its creation, rising since
/// the boot and never reused; a clock step does not touch it. Not in `windows-sys`; read with
/// `PROCESS_QUERY_LIMITED_INFORMATION` (checked on Windows 11 26300: System 1, lsass 15).
const PROCESS_SEQUENCE_NUMBER: PROCESSINFOCLASS = 92;

/// One process of the table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Proc {
    pub pid: u32,
    /// The PID of the process that created it; that one may be gone and the PID reused.
    pub ppid: u32,
    /// Unix milliseconds, as `pid_created_at` (protocol 4.6).
    pub created_ms: u64,
    /// The file name of the image, as Windows keeps it (`node.exe`); no path.
    pub image: String,
    /// The Windows session (logon) the process runs in.
    pub win_session: u32,
}

impl Proc {
    pub fn is(&self, image: &str) -> bool {
        self.image.eq_ignore_ascii_case(image)
    }
}

/// The whole table; `None`: Windows did not give it.
pub fn snapshot() -> Option<Vec<Proc>> {
    let class = SystemProcessInformation;
    // `u64` for the alignment of the entries.
    let (mut need, mut list) = (0u32, Vec::<u64>::new());
    // Too short (`STATUS_INFO_LENGTH_MISMATCH`: the first time, and later if processes started
    // in between): grow and ask again, a few times.
    let read = (0..4).any(|_| {
        list.resize(need as usize / 8 + 8192, 0);
        let (at, size) = (list.as_mut_ptr().cast(), (list.len() * 8) as u32);
        // SAFETY: `at` is writable for `size` bytes.
        unsafe { NtQuerySystemInformation(class, at, size, &mut need) >= 0 }
    });
    read.then_some(())?;
    let mut out = Vec::new();
    let mut at = list.as_ptr().cast::<u8>();
    loop {
        // SAFETY: an entry of the list that Windows wrote into `list`.
        let p = unsafe { &*at.cast::<SYSTEM_PROCESS_INFORMATION>() };
        let name = &p.ImageName;
        let image = if name.Buffer.is_null() {
            String::new()
        } else {
            // SAFETY: Windows wrote `Length` bytes of UTF-16 at `Buffer`, inside `list`.
            let units =
                unsafe { std::slice::from_raw_parts(name.Buffer, usize::from(name.Length) / 2) };
            String::from_utf16_lossy(units)
        };
        // `Reserved2` is `InheritedFromUniqueProcessId`.
        out.push(Proc {
            pid: p.UniqueProcessId as usize as u32,
            ppid: p.Reserved2 as usize as u32,
            created_ms: create_time(p),
            image,
            win_session: p.SessionId,
        });
        if p.NextEntryOffset == 0 {
            return Some(out);
        }
        // SAFETY: the next entry lies this far on, inside `list`.
        at = unsafe { at.add(p.NextEntryOffset as usize) };
    }
}

/// `CreateTime` of an entry: bytes 24..32 of `Reserved1` (offset 32 of the entry, after
/// `WorkingSetPrivateSize`, `HardFaultCount`, `NumberOfThreadsHighWatermark` and `CycleTime`).
fn create_time(p: &SYSTEM_PROCESS_INFORMATION) -> u64 {
    let mut ft = [0u8; 8];
    ft.copy_from_slice(&p.Reserved1[24..32]);
    crate::daemon::host::filetime_to_unix_ms(i64::from_le_bytes(ft).max(0) as u64)
}

/// The nearest `claude.exe` above `pid` (its parent, or the parent of a shell between them), at
/// most `depth` steps up. Each step must be older than the step below: a parent PID that was
/// reused by a younger process is not a parent.
pub fn claude_above(procs: &[Proc], pid: u32, depth: usize) -> Option<&Proc> {
    let mut me = procs.iter().find(|p| p.pid == pid)?;
    for _ in 0..depth {
        let up = procs
            .iter()
            .find(|p| p.pid == me.ppid && p.pid != me.pid && p.created_ms <= me.created_ms)?;
        if up.is(CLAUDE) {
            return Some(up);
        }
        me = up;
    }
    None
}

/// Whether a `herdr.exe` stands above `pid` (a herdr pane runs a shell that runs claude), at most
/// `depth` steps up, each step older than the one below.
pub fn herdr_above(procs: &[Proc], pid: u32, depth: usize) -> bool {
    let Some(mut me) = procs.iter().find(|p| p.pid == pid) else {
        return false;
    };
    for _ in 0..depth {
        let Some(up) = procs
            .iter()
            .find(|p| p.pid == me.ppid && p.pid != me.pid && p.created_ms <= me.created_ms)
        else {
            return false;
        };
        if up.is(HERDR) {
            return true;
        }
        me = up;
    }
    false
}

struct Handle(HANDLE);

impl std::os::windows::io::AsRawHandle for Handle {
    fn as_raw_handle(&self) -> std::os::windows::io::RawHandle {
        self.0
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: a handle this module opened, closed once.
        unsafe { CloseHandle(self.0) };
    }
}

/// Opens `pid` only if it still is the process created at `created_ms`: the creation time is
/// read on the handle returned, so the PID cannot name another process in between.
fn open_same(pid: u32, created_ms: u64, access: u32) -> Option<Handle> {
    // SAFETY: plain OpenProcess.
    let h = unsafe { OpenProcess(access | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if h.is_null() {
        return None;
    }
    let h = Handle(h);
    let ft = crate::run::creation_of(&h)?;
    (crate::daemon::host::filetime_to_unix_ms(ft) == created_ms).then_some(h)
}

/// The sequence number of the process (`PROCESS_SEQUENCE_NUMBER`), read on a handle that is
/// shown to be the process created at `created_ms`; `None`: not readable.
pub fn sequence_of(pid: u32, created_ms: u64) -> Option<u64> {
    let h = open_same(pid, created_ms, 0)?;
    let (mut seq, mut len) = (0u64, 0u32);
    let at = (&mut seq as *mut u64).cast();
    // SAFETY: a valid process handle and an 8-byte out-buffer.
    let status =
        unsafe { NtQueryInformationProcess(h.0, PROCESS_SEQUENCE_NUMBER, at, 8, &mut len) };
    (status >= 0 && len == 8 && seq > 0).then_some(seq)
}

/// The account of the process (its SID as text); `None`: not readable.
pub fn user_of(pid: u32, created_ms: u64) -> Option<String> {
    let process = open_same(pid, created_ms, 0)?;
    let mut token: HANDLE = null_mut();
    // SAFETY: a valid process handle and an out-pointer.
    if unsafe { OpenProcessToken(process.0, TOKEN_QUERY, &mut token) } == 0 {
        return None;
    }
    let token = Handle(token);
    let mut len = 0u32;
    // SAFETY: the size query, then a buffer of that size (u64 for alignment).
    unsafe { GetTokenInformation(token.0, TokenUser, null_mut(), 0, &mut len) };
    let mut buf = vec![0u64; (len as usize).div_ceil(8).max(1)];
    let ok =
        unsafe { GetTokenInformation(token.0, TokenUser, buf.as_mut_ptr().cast(), len, &mut len) };
    if ok == 0 {
        return None;
    }
    // SAFETY: `buf` holds a `TOKEN_USER` written by Windows.
    let sid = unsafe { (*(buf.as_ptr().cast::<TOKEN_USER>())).User.Sid };
    let mut text = null_mut();
    // SAFETY: a valid SID; the text is freed below.
    if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
        return None;
    }
    let mut n = 0;
    // SAFETY: a NUL-terminated string of Windows.
    while unsafe { *text.add(n) } != 0 {
        n += 1;
    }
    let out = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, n) });
    unsafe { LocalFree(text.cast()) };
    Some(out)
}

/// Ends the process `pid` if it still is the one created at `created_ms`.
pub fn terminate(pid: u32, created_ms: u64) -> Result<(), String> {
    let h = open_same(pid, created_ms, PROCESS_TERMINATE)
        .ok_or_else(|| format!("process {pid} is gone or is another process now"))?;
    // SAFETY: a valid handle with PROCESS_TERMINATE.
    if unsafe { TerminateProcess(h.0, 1) } == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pid: u32, ppid: u32, created_ms: u64, image: &str) -> Proc {
        Proc {
            pid,
            ppid,
            created_ms,
            image: image.into(),
            win_session: 1,
        }
    }

    #[test]
    fn the_table_holds_this_process_with_its_parent_and_birth() {
        let all = snapshot().expect("the process table");
        let me = all
            .iter()
            .find(|p| p.pid == std::process::id())
            .expect("this process");
        let born = crate::run::creation_time(me.pid).map(crate::daemon::host::filetime_to_unix_ms);
        assert_eq!(Some(me.created_ms), born, "{me:?}");
        assert!(me.image.to_ascii_lowercase().ends_with(".exe"), "{me:?}");
        assert!(all.iter().any(|p| p.pid == me.ppid), "{me:?}");
        assert!(user_of(me.pid, me.created_ms).is_some_and(|s| s.starts_with("S-1-")));
        assert!(
            user_of(me.pid, me.created_ms + 1).is_none(),
            "another birth: another process"
        );
    }

    #[test]
    fn the_claude_above_a_hook_is_found_through_a_shell_and_never_through_a_reused_pid() {
        let t = [
            p(10, 1, 100, "claude.exe"),
            p(20, 10, 200, "bash.exe"),
            p(30, 20, 300, "ghorc.exe"),
        ];
        assert_eq!(claude_above(&t, 30, 3).map(|c| c.pid), Some(10));
        assert_eq!(claude_above(&t, 30, 1), None, "one step: only the shell");
        // PID 10 now names a younger process: not the parent of 20.
        let reused = [p(10, 1, 250, "claude.exe"), t[1].clone(), t[2].clone()];
        assert_eq!(claude_above(&reused, 30, 3), None);
        assert_eq!(claude_above(&t, 99, 3), None);
    }

    #[test]
    fn herdr_is_seen_above_a_claude_only_through_older_parents() {
        // claude.exe <- powershell.exe <- herdr.exe <- herdr.exe, as on the owner's machine.
        let t = [
            p(1, 0, 10, "herdr.exe"),
            p(2, 1, 20, "herdr.exe"),
            p(3, 2, 30, "powershell.exe"),
            p(4, 3, 40, "claude.exe"),
        ];
        assert!(herdr_above(&t, 4, 4));
        assert!(!herdr_above(&t, 4, 1), "one step: only the shell");
        let reused = [p(2, 1, 35, "herdr.exe"), t[2].clone(), t[3].clone()];
        assert!(
            !herdr_above(&reused, 4, 4),
            "a younger herdr.exe is not a parent"
        );
        let none = [p(3, 9, 30, "explorer.exe"), t[3].clone()];
        assert!(!herdr_above(&none, 4, 4));
    }

    #[test]
    fn the_sequence_number_of_a_child_is_above_that_of_its_parent() {
        let me = std::process::id();
        let born = crate::run::creation_time(me)
            .map(crate::daemon::host::filetime_to_unix_ms)
            .unwrap();
        let mine = sequence_of(me, born).expect("the sequence number of this process");
        assert_eq!(
            sequence_of(me, born + 1),
            None,
            "another birth: another process"
        );
        let mut child = std::process::Command::new("cmd")
            .args(["/c", "ping", "-n", "2", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        let at = crate::run::creation_time(pid).map(crate::daemon::host::filetime_to_unix_ms);
        let seq = at.and_then(|at| sequence_of(pid, at));
        child.wait().unwrap();
        assert!(seq.is_some_and(|s| s > mine), "{seq:?} after {mine}");
    }

    #[test]
    fn a_process_of_another_birth_is_not_ended() {
        let me = std::process::id();
        let born = crate::run::creation_time(me)
            .map(crate::daemon::host::filetime_to_unix_ms)
            .unwrap();
        assert!(terminate(me, born + 1).is_err());
    }
}
