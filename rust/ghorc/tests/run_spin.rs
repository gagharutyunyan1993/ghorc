//! Q-S1-2: while another thread records an outcome (its hook is slow) and the deadline has
//! passed, the monitor waits instead of spinning. Alone in its test binary because it
//! measures the CPU time of the whole process.

mod common;

use std::time::{Duration, Instant};

use common::*;
use ghorc::proto::Outcome;
use ghorc::run::{self, Hooks};
use windows_sys::Win32::Foundation::FILETIME;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};

/// User plus kernel time of this process.
fn cpu_time() -> Duration {
    let (mut c, mut e, mut k, mut u) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    // SAFETY: the pseudo handle of this process and valid out-pointers.
    unsafe { GetProcessTimes(GetCurrentProcess(), &mut c, &mut e, &mut k, &mut u) };
    let ticks = |f: FILETIME| (u64::from(f.dwHighDateTime) << 32) | u64::from(f.dwLowDateTime);
    Duration::from_nanos((ticks(k) + ticks(u)) * 100)
}

#[test]
fn a_slow_outcome_hook_does_not_make_the_monitor_spin() {
    let mut s = spec("spin", &["sleep", "--ms", "60000"]);
    s.timeout_s = 1;
    let hooks = Hooks {
        before_resume: None,
        // Decides `cancelled` and takes 4 s to record it; the deadline passes after 1 s.
        on_outcome: Some(Box::new(|_| {
            std::thread::sleep(Duration::from_secs(4));
            Ok(())
        })),
    };
    let r = run::start(&s, hooks).expect("start");
    let (t0, cpu0) = (Instant::now(), cpu_time());
    assert!(r.cancel(None));
    let used = cpu_time() - cpu0;
    let snap = r.wait_timeout(Duration::from_secs(30)).expect("finished");
    assert_eq!(snap.outcome, Some(Outcome::Cancelled { reason: None }));
    assert!(t0.elapsed() >= Duration::from_secs(4));
    // A spinning monitor would burn about 3 s of CPU in the 3 s after the deadline.
    assert!(
        used < Duration::from_millis(700),
        "CPU used while the hook ran: {used:?}"
    );
}
