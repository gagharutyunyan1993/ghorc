//! `Host` of the real daemon: process times and free memory as Windows reports them.

use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

use super::core::Host;
use crate::run;

/// FILETIME (100 ns from 1601-01-01) of 1970-01-01.
const UNIX_EPOCH_FILETIME: u64 = 116_444_736_000_000_000;

/// `pid_created_at` of the protocol: Unix milliseconds, the remainder dropped (section 4.6).
pub fn filetime_to_unix_ms(filetime: u64) -> u64 {
    filetime.saturating_sub(UNIX_EPOCH_FILETIME) / 10_000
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
