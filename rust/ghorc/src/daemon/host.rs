//! `Host` of the real daemon: process times, free memory and load as Windows reports them, and
//! how long a process start takes: that of an attempt, or else of a probe of our own.

use std::os::windows::io::AsRawHandle;
use std::path::Path;
use std::process::{Command, Stdio};
use std::ptr::null_mut;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
use windows_sys::Win32::System::ProcessStatus::{K32GetPerformanceInfo, PERFORMANCE_INFORMATION};
use windows_sys::Win32::System::RemoteDesktop::{
    WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTSFreeMemory, WTSINFOW,
    WTSQuerySessionInformationW, WTSSessionInfo,
};
use windows_sys::Win32::System::SystemInformation::{
    GetTickCount64, GlobalMemoryStatusEx, MEMORYSTATUSEX,
};
use windows_sys::Win32::System::Threading::WaitForSingleObject;

use super::core::Host;
use crate::proto::Load;
use crate::run;

/// A probe starts no sooner than this after the last measurement.
pub const PROBE_EVERY: Duration = Duration::from_secs(60);
/// A probe not over in this time counts as one that took it; the largest `max_spawn_ms`.
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// The measurements of process starts of this process.
pub struct Spawns {
    /// When the last one was taken, and how long the start took.
    last: Option<(Instant, Duration)>,
    /// A probe that is not over: its start may hang in the system.
    probing: Option<Instant>,
}

static SPAWNS: Mutex<Spawns> = Mutex::new(Spawns {
    last: None,
    probing: None,
});

fn spawns() -> MutexGuard<'static, Spawns> {
    SPAWNS.lock().unwrap_or_else(|e| e.into_inner())
}

impl Spawns {
    fn ms(&self) -> Option<u64> {
        // A measurement two periods old says nothing: no probe replaced it.
        let fresh = self.last.filter(|(at, _)| at.elapsed() < 2 * PROBE_EVERY);
        let last = fresh.map(|(_, took)| took);
        let slowest = last.max(self.probing.map(|at| at.elapsed()));
        slowest.map(|t| t.as_millis() as u64)
    }
}

/// The process of an attempt took `took` to start.
pub fn record_spawn(took: Duration) {
    spawns().last = Some((Instant::now(), took));
}

/// Starts a process of our own if nothing was measured for `PROBE_EVERY`. The answer is why it
/// could not be done: nothing is measured then.
pub fn probe_if_due() -> Option<std::io::Error> {
    {
        let mut s = spawns();
        if s.last.is_some_and(|(at, _)| at.elapsed() < PROBE_EVERY) {
            return None;
        }
        s.probing = Some(Instant::now());
    }
    let exe = std::env::current_exe().unwrap_or_default();
    let took = probe(&exe.with_file_name("ghorcd.exe"));
    spawns().probing = None;
    took.map(record_spawn).err()
}

/// `ghorcd.exe --probe`, from the start to the exit. It is a program of the Windows subsystem:
/// it takes no console, so no `conhost` is born with it. Not over in time: `PROBE_TIMEOUT`.
/// Not started or failed: an error, which says nothing about the machine.
pub fn probe(program: &Path) -> std::io::Result<Duration> {
    let (from, mut child) = {
        // An attempt is created with its stdio inheritable under this lock: not caught by us.
        let _spawning = run::SPAWN.lock().unwrap_or_else(|e| e.into_inner());
        let mut probe = Command::new(program);
        probe.arg("--probe").stdin(Stdio::null());
        probe.stdout(Stdio::null()).stderr(Stdio::null());
        (Instant::now(), probe.spawn()?)
    };
    let wait = PROBE_TIMEOUT.as_millis() as u32;
    // SAFETY: the handle of our own child, open while `child` lives.
    if unsafe { WaitForSingleObject(child.as_raw_handle(), wait) } != WAIT_OBJECT_0 {
        let _ = child.kill();
        return Ok(PROBE_TIMEOUT);
    }
    let status = child.wait()?;
    if !status.success() {
        let why = format!("{}: {status}", program.display());
        return Err(std::io::Error::other(why));
    }
    Ok(from.elapsed())
}

/// FILETIME (100 ns from 1601-01-01) of 1970-01-01.
const UNIX_EPOCH_FILETIME: u64 = 116_444_736_000_000_000;

/// `pid_created_at` of the protocol: Unix milliseconds, the remainder dropped (section 4.6).
pub fn filetime_to_unix_ms(filetime: u64) -> u64 {
    filetime.saturating_sub(UNIX_EPOCH_FILETIME) / 10_000
}

/// When this logon session began (Unix ms; `now_ms` is the present): a service that started
/// before it did not die in it. The logon is later than the boot, and it is new also after a
/// "shut down" with Fast Startup, which does not restart the tick count. When Windows does not
/// say: the boot.
pub fn session_start_ms(now_ms: u64) -> u64 {
    // SAFETY: no arguments, no preconditions.
    let boot = now_ms.saturating_sub(unsafe { GetTickCount64() });
    let (server, id) = (WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION);
    let (mut data, mut len) = (null_mut(), 0);
    // SAFETY: valid out-pointers; the buffer is freed below.
    if unsafe { WTSQuerySessionInformationW(server, id, WTSSessionInfo, &mut data, &mut len) } == 0
    {
        return boot;
    }
    // SAFETY: this class answers one `WTSINFOW`; the buffer is freed once, after the read.
    let logon = unsafe { data.cast::<WTSINFOW>().read_unaligned().LogonTime };
    unsafe { WTSFreeMemory(data.cast()) };
    boot.max(filetime_to_unix_ms(logon as u64))
}

pub struct SystemHost;

impl Host for SystemHost {
    fn is_alive(&self, pid: u32, created_ms: u64) -> bool {
        match run::creation_time(pid) {
            // The PID names a process: it is ours if it was created at that millisecond, and
            // alive unless it has exited (`is_alive` waits on the handle).
            Some(ft) => {
                filetime_to_unix_ms(ft) == created_ms && run::is_alive(pid, ft).unwrap_or(true)
            }
            // No readable creation time: gone only on proof (no such PID); access denied and
            // the like leave the lease standing.
            None => run::is_alive(pid, 1).unwrap_or(true),
        }
    }

    fn creation_ms(&self, pid: u32) -> Option<u64> {
        run::creation_time(pid).map(filetime_to_unix_ms)
    }

    fn free_memory_mib(&self) -> Option<u64> {
        memory_status().map(|s| s.ullAvailPhys / (1024 * 1024))
    }

    fn total_memory_mib(&self) -> Option<u64> {
        memory_status().map(|s| s.ullTotalPhys / (1024 * 1024))
    }

    fn load(&self) -> Option<Load> {
        let size = size_of::<PERFORMANCE_INFORMATION>() as u32;
        let mut info = PERFORMANCE_INFORMATION::default();
        // SAFETY: a valid out-pointer of the size passed.
        if unsafe { K32GetPerformanceInfo(&mut info, size) } == 0 {
            return None;
        }
        Some(Load {
            processes: info.ProcessCount.into(),
            handles: info.HandleCount.into(),
            commit_percent: info.CommitTotal as u64 * 100 / (info.CommitLimit as u64).max(1),
            spawn_ms: spawns().ms(),
            ..Load::default()
        })
    }
}

fn memory_status() -> Option<MEMORYSTATUSEX> {
    let mut status = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..unsafe { std::mem::zeroed() }
    };
    // SAFETY: `status` is a valid out-pointer with `dwLength` set.
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
    (ok != 0).then_some(status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filetime_is_unix_milliseconds_without_the_remainder() {
        assert_eq!(filetime_to_unix_ms(UNIX_EPOCH_FILETIME), 0);
        assert_eq!(filetime_to_unix_ms(UNIX_EPOCH_FILETIME + 12_345), 1);
        assert_eq!(filetime_to_unix_ms(5), 0);
    }

    #[test]
    fn this_process_is_alive_only_with_its_own_creation_time() {
        let host = SystemHost;
        let pid = std::process::id();
        let created = host.creation_ms(pid).expect("own creation time");
        assert!(host.is_alive(pid, created));
        assert!(
            !host.is_alive(pid, created + 1),
            "another creation time: a reused PID"
        );
    }

    #[test]
    fn the_load_of_this_machine_is_read() {
        record_spawn(Duration::from_millis(5));
        let load = SystemHost.load().expect("the load of this machine");
        assert!(load.processes > 0 && load.handles > load.processes);
        assert!(load.commit_percent <= 100 && load.spawn_ms.is_some());
    }

    #[test]
    fn a_start_that_is_still_awaited_counts_as_that_slow() {
        let ago = Instant::now().checked_sub(Duration::from_secs(3)).unwrap();
        let mut s = Spawns {
            last: Some((ago, Duration::from_millis(12))),
            probing: None,
        };
        assert_eq!(s.ms(), Some(12));
        s.probing = Some(ago);
        assert!(s.ms().is_some_and(|ms| ms >= 3000));
    }

    /// Older than two periods: unknown, so a slow start long ago holds nothing back.
    #[test]
    fn an_old_measurement_is_unknown() {
        let ago = |s: u64| Instant::now().checked_sub(Duration::from_secs(s));
        // A machine that has not been up this long has no such moment.
        let (Some(young), Some(old)) = (ago(100), ago(121)) else {
            return;
        };
        let ms = |at| {
            let s = Spawns {
                last: Some((at, PROBE_TIMEOUT)),
                probing: None,
            };
            s.ms()
        };
        assert_eq!((ms(young), ms(old)), (Some(10_000), None));
    }

    /// The probe starts under the lock of the attempts, so it cannot catch the stdio that one
    /// of them holds inheritable (`run/win.rs`). The inheritance itself shows in no other way
    /// without racing the two.
    #[test]
    fn a_probe_waits_while_an_attempt_is_being_created() {
        let creating = run::SPAWN.lock().unwrap_or_else(|e| e.into_inner());
        let probing = std::thread::spawn(|| probe(Path::new("C:/no/such/ghorcd.exe")));
        std::thread::sleep(Duration::from_millis(300));
        assert!(!probing.is_finished());
        drop(creating);
        assert!(probing.join().unwrap().is_err());
    }

    #[test]
    fn the_session_began_between_the_boot_and_now() {
        let now = crate::daemon::check::now_ms();
        // SAFETY: no arguments, no preconditions.
        let boot = now - unsafe { GetTickCount64() };
        let since = session_start_ms(now);
        assert!((boot..=now).contains(&since), "{boot} {since} {now}");
    }

    #[test]
    fn a_pid_nobody_has_is_gone_and_memory_is_read() {
        let host = SystemHost;
        assert!(!host.is_alive(0xFFFF_FFF0, 1_000));
        assert!(host.free_memory_mib().is_some_and(|m| m > 0));
        let (free, total) = (
            host.free_memory_mib().unwrap(),
            host.total_memory_mib().unwrap(),
        );
        assert!(total >= free / 2 && total > 0);
    }
}
