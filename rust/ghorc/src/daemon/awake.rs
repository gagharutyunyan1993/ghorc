//! No sleep while the daemon has work or a stall alarm burns (plan 1.4). The state of
//! `SetThreadExecutionState` belongs to the thread that set it, so one long-lived thread sets it
//! and takes it back; the rest of the daemon only says whether it is wanted.

use std::sync::mpsc::{Sender, channel};
use std::thread::JoinHandle;

use windows_sys::Win32::System::Power::{
    ES_CONTINUOUS, ES_SYSTEM_REQUIRED, SetThreadExecutionState,
};

/// Whether the machine must not sleep: an attempt is starting or running, or a stall alarm
/// burns and `keep_awake_on_alarm` is set.
pub fn keep_awake(attempts: u32, stall_alarm: bool, on_alarm: bool) -> bool {
    attempts > 0 || (on_alarm && stall_alarm)
}

/// The flags for `SetThreadExecutionState`; releasing is `ES_CONTINUOUS` alone.
pub fn flags(hold: bool) -> u32 {
    ES_CONTINUOUS | if hold { ES_SYSTEM_REQUIRED } else { 0 }
}

/// The real call.
pub fn system_call(flags: u32) {
    // SAFETY: a plain state change of the calling thread.
    unsafe { SetThreadExecutionState(flags) };
}

pub struct KeepAwake {
    tx: Option<Sender<bool>>,
    thread: Option<JoinHandle<()>>,
    held: bool,
}

impl KeepAwake {
    /// `apply` is called with the flags, on the thread that holds the state.
    pub fn new(apply: impl Fn(u32) + Send + 'static) -> KeepAwake {
        let (tx, rx) = channel::<bool>();
        let thread = std::thread::spawn(move || {
            while let Ok(hold) = rx.recv() {
                apply(flags(hold));
            }
            apply(flags(false));
        });
        KeepAwake {
            tx: Some(tx),
            thread: Some(thread),
            held: false,
        }
    }

    /// Holds or releases; calls only on a change.
    pub fn set(&mut self, hold: bool) {
        if hold != self.held
            && let Some(tx) = &self.tx
            && tx.send(hold).is_ok()
        {
            self.held = hold;
        }
    }
}

impl Drop for KeepAwake {
    fn drop(&mut self) {
        self.tx = None;
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;

    #[test]
    fn work_or_a_stall_alarm_keeps_the_machine_awake() {
        assert!(!keep_awake(0, false, true));
        assert!(keep_awake(1, false, false));
        assert!(keep_awake(0, true, true));
        // `keep_awake_on_alarm` off: a stall alarm alone does not.
        assert!(!keep_awake(0, true, false));
        assert!(keep_awake(3, true, false));
    }

    #[test]
    fn the_hold_is_always_given_back() {
        assert_eq!(flags(true), ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
        assert_eq!(flags(false), ES_CONTINUOUS);
        let calls = Arc::new(Mutex::new(Vec::new()));
        let mut awake = {
            let calls = calls.clone();
            KeepAwake::new(move |f| calls.lock().unwrap().push(f))
        };
        for hold in [false, true, true, false, true] {
            awake.set(hold);
        }
        // Leaving while held releases as well.
        drop(awake);
        let held = ES_CONTINUOUS | ES_SYSTEM_REQUIRED;
        let want = [held, ES_CONTINUOUS, held, ES_CONTINUOUS];
        assert_eq!(*calls.lock().unwrap(), want);
    }

    /// The real call returns the state the thread had before: so the kernel itself says that
    /// the holder thread held `ES_SYSTEM_REQUIRED` until the release took it back.
    #[test]
    fn the_kernel_sees_the_hold_and_the_release() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let mut awake = {
            let seen = seen.clone();
            // SAFETY: a plain state change of the calling thread.
            KeepAwake::new(move |f| {
                seen.lock()
                    .unwrap()
                    .push(unsafe { SetThreadExecutionState(f) })
            })
        };
        awake.set(true);
        awake.set(false);
        drop(awake);
        let before: Vec<u32> = seen.lock().unwrap().clone();
        // Hold: the thread had nothing. Release: it had the hold. The last release: it had only
        // `ES_CONTINUOUS`.
        assert_eq!(before.len(), 3, "{before:?}");
        assert_eq!(before[0] & ES_SYSTEM_REQUIRED, 0);
        assert_eq!(before[1], ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
        assert_eq!(before[2] & ES_SYSTEM_REQUIRED, 0);
    }
}
