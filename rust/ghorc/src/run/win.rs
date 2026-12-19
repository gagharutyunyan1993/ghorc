//! The Windows part of a run: the Job Object, process creation inside it, process identity.
//!
//! Invariants (`docs/v2/protocol.md` 5.4, `docs/v2/stage0-experiments.md`):
//! - the job is unnamed and its handle is not inheritable; with `KILL_ON_JOB_CLOSE` and no
//!   breakaway flag, closing the handle, or the end of the owning process by any path, kills
//!   the whole tree;
//! - the process enters the job at creation (`PROC_THREAD_ATTRIBUTE_JOB_LIST`) and is created
//!   suspended, so no code of it runs outside the job or before the owner resumes it;
//! - the process inherits only its three standard handles (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`).

use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use windows_sys::Win32::Foundation::{
    ERROR_INVALID_PARAMETER, ERROR_MORE_DATA, FILETIME, GetLastError, HANDLE, HANDLE_FLAG_INHERIT,
    INVALID_HANDLE_VALUE, SetHandleInformation, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::System::IO::{
    CreateIoCompletionPort, GetQueuedCompletionStatus, OVERLAPPED, PostQueuedCompletionStatus,
};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, IsProcessInJob, JOB_OBJECT_CPU_RATE_CONTROL_ENABLE,
    JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
    JOB_OBJECT_LIMIT_JOB_MEMORY, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOB_OBJECT_LIMIT_PRIORITY_CLASS, JOBOBJECT_ASSOCIATE_COMPLETION_PORT,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_BASIC_PROCESS_ID_LIST,
    JOBOBJECT_CPU_RATE_CONTROL_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectAssociateCompletionPortInformation, JobObjectBasicAccountingInformation,
    JobObjectBasicProcessIdList, JobObjectCpuRateControlInformation,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject,
};
use windows_sys::Win32::System::ProcessStatus::{
    K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX,
};
use windows_sys::Win32::System::Threading::{
    BELOW_NORMAL_PRIORITY_CLASS, CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT,
    CreateProcessW, DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT,
    GetActiveProcessorCount, GetExitCodeProcess, GetProcessTimes,
    InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST, NORMAL_PRIORITY_CLASS,
    OpenProcess, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_JOB_LIST,
    PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    QueryFullProcessImageNameW, ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOEXW,
    UpdateProcThreadAttribute, WaitForSingleObject,
};

/// Completion key of the job's own messages on its port.
const JOB_KEY: usize = 1;
/// Completion key of a wake-up posted by [`Job::wake`].
const WAKE_KEY: usize = 2;
/// `GetActiveProcessorCount` argument: all processor groups.
const ALL_GROUPS: u16 = 0xffff;

fn owned(h: HANDLE) -> io::Result<OwnedHandle> {
    if h.is_null() || h == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a valid handle just returned to us, owned by nobody else.
    Ok(unsafe { OwnedHandle::from_raw_handle(h as RawHandle) })
}

fn raw(h: &impl AsRawHandle) -> HANDLE {
    h.as_raw_handle() as HANDLE
}

fn check(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn set_job_info<T>(job: HANDLE, class: i32, info: &T) -> io::Result<()> {
    // SAFETY: `info` is a live structure of the size passed, of the type `class` expects.
    check(unsafe {
        SetInformationJobObject(
            job,
            class,
            info as *const T as *const _,
            size_of::<T>() as u32,
        )
    })
}

fn query_job<T: Default>(job: HANDLE, class: i32) -> Option<T> {
    let mut info = T::default();
    // SAFETY: output buffer of the size passed, of the type `class` writes.
    let ok = unsafe {
        QueryInformationJobObject(
            job,
            class,
            &mut info as *mut T as *mut _,
            size_of::<T>() as u32,
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(info)
}

/// A message read from the job's completion port.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Message {
    /// `JOB_OBJECT_MSG_*` with its value (a PID for process messages).
    Job(u32, usize),
    /// A [`Job::wake`] call.
    Wake,
}

/// Accounting of the whole tree.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct Accounting {
    pub active: u32,
    /// User plus kernel time of all processes, ever, in 100 ns units.
    pub cpu_100ns: u64,
}

/// One unnamed job with its completion port.
pub(super) struct Job {
    // Field order: the job handle closes before the port it posts to.
    handle: OwnedHandle,
    port: OwnedHandle,
    /// The priority class of every process of the tree.
    priority: u32,
}

impl Job {
    /// `cpu_percent` `None`: an urgent run, at normal priority and with no CPU ceiling; else
    /// below normal under that ceiling.
    pub fn create(
        memory_mib: u64,
        processes_max: u32,
        cpu_percent: Option<u32>,
    ) -> io::Result<Job> {
        let priority = match cpu_percent {
            Some(_) => BELOW_NORMAL_PRIORITY_CLASS,
            // Said, not inherited: the task of the service runs below normal.
            None => NORMAL_PRIORITY_CLASS,
        };
        // SAFETY: null attributes and name: unnamed, non-inheritable job.
        let handle = owned(unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) })?;
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            | JOB_OBJECT_LIMIT_JOB_MEMORY
            | JOB_OBJECT_LIMIT_ACTIVE_PROCESS
            // The whole tree stays at its class (an attempt below the programs of the user),
            // whatever a child asks for.
            | JOB_OBJECT_LIMIT_PRIORITY_CLASS;
        info.BasicLimitInformation.PriorityClass = priority;
        info.JobMemoryLimit =
            usize::try_from(memory_mib.saturating_mul(1 << 20)).unwrap_or(usize::MAX);
        info.BasicLimitInformation.ActiveProcessLimit = processes_max;
        set_job_info(raw(&handle), JobObjectExtendedLimitInformation, &info)?;
        // SAFETY: a fresh port, no file handle.
        let port = owned(unsafe {
            CreateIoCompletionPort(INVALID_HANDLE_VALUE, std::ptr::null_mut(), 0, 1)
        })?;
        let assoc = JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
            CompletionKey: JOB_KEY as *mut _,
            CompletionPort: raw(&port),
        };
        set_job_info(
            raw(&handle),
            JobObjectAssociateCompletionPortInformation,
            &assoc,
        )?;
        let job = Job {
            handle,
            port,
            priority,
        };
        if let Some(percent) = cpu_percent {
            job.set_cpu_percent(percent)?;
        }
        Ok(job)
    }

    pub fn cpu_capped(&self) -> bool {
        query_job::<JOBOBJECT_CPU_RATE_CONTROL_INFORMATION>(
            raw(&self.handle),
            JobObjectCpuRateControlInformation,
        )
        .is_some_and(|i| i.ControlFlags & JOB_OBJECT_CPU_RATE_CONTROL_ENABLE != 0)
    }

    /// Hard CPU ceiling of the tree in percent of the machine, 1-100; may change while running.
    pub fn set_cpu_percent(&self, percent: u32) -> io::Result<()> {
        let mut info = JOBOBJECT_CPU_RATE_CONTROL_INFORMATION {
            ControlFlags: JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP,
            ..Default::default()
        };
        info.Anonymous.CpuRate = percent.clamp(1, 100) * 100;
        set_job_info(raw(&self.handle), JobObjectCpuRateControlInformation, &info)
    }

    pub fn accounting(&self) -> Accounting {
        self.query_accounting().unwrap_or_default()
    }

    /// Processes of the tree still alive; `None` if the job cannot be queried.
    pub fn active(&self) -> Option<u32> {
        self.query_accounting().map(|a| a.active)
    }

    fn query_accounting(&self) -> Option<Accounting> {
        query_job::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>(
            raw(&self.handle),
            JobObjectBasicAccountingInformation,
        )
        .map(|a| Accounting {
            active: a.ActiveProcesses,
            cpu_100ns: (a.TotalUserTime + a.TotalKernelTime).max(0) as u64,
        })
    }

    /// Peak committed memory of the tree, bytes, as the system counts it for the limit.
    pub fn peak_memory(&self) -> u64 {
        query_job::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>(
            raw(&self.handle),
            JobObjectExtendedLimitInformation,
        )
        .map_or(0, |i| i.PeakJobMemoryUsed as u64)
    }

    /// Current committed memory of the tree, bytes: the sum over its processes.
    pub fn memory(&self) -> u64 {
        self.pids()
            .into_iter()
            .filter_map(|pid| open_in_job(pid, self))
            .map(|h| {
                let mut c = PROCESS_MEMORY_COUNTERS_EX {
                    cb: size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
                    ..Default::default()
                };
                // SAFETY: valid process handle; the buffer is the size given in `cb`.
                let ok =
                    unsafe { K32GetProcessMemoryInfo(raw(&h), &mut c as *mut _ as *mut _, c.cb) };
                if ok == 0 { 0 } else { c.PrivateUsage as u64 }
            })
            .sum()
    }

    fn pids(&self) -> Vec<u32> {
        const CAP: usize = 1024;
        let header = std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList)
            / size_of::<usize>();
        let mut buf = vec![0usize; header + CAP];
        // SAFETY: usize-aligned buffer large enough for the header and CAP ids.
        let ok = unsafe {
            QueryInformationJobObject(
                raw(&self.handle),
                JobObjectBasicProcessIdList,
                buf.as_mut_ptr() as *mut _,
                (buf.len() * size_of::<usize>()) as u32,
                std::ptr::null_mut(),
            )
        };
        // SAFETY: GetLastError right after the failed call.
        if ok == 0 && unsafe { GetLastError() } != ERROR_MORE_DATA {
            return Vec::new();
        }
        // SAFETY: the header was written by the call above.
        let list = unsafe { &*(buf.as_ptr() as *const JOBOBJECT_BASIC_PROCESS_ID_LIST) };
        let n = (list.NumberOfProcessIdsInList as usize).min(CAP);
        buf[header..header + n].iter().map(|&p| p as u32).collect()
    }

    /// Whether `process` is in this job or in a job nested in it.
    pub fn contains(&self, process: &OwnedHandle) -> io::Result<bool> {
        let mut in_job = 0;
        // SAFETY: both handles are valid.
        match unsafe { IsProcessInJob(raw(process), raw(&self.handle), &mut in_job) } {
            0 => Err(io::Error::last_os_error()),
            _ => Ok(in_job != 0),
        }
    }

    /// Kills every process of the tree; they exit with `code`.
    pub fn terminate(&self, code: u32) {
        // SAFETY: valid job handle.
        unsafe { TerminateJobObject(raw(&self.handle), code) };
    }

    /// Waits up to `timeout_ms` for the next message.
    pub fn next_message(&self, timeout_ms: u32) -> Option<Message> {
        let (mut msg, mut key, mut ov) = (0u32, 0usize, std::ptr::null_mut::<OVERLAPPED>());
        // SAFETY: valid port and out-pointers.
        let ok = unsafe {
            GetQueuedCompletionStatus(raw(&self.port), &mut msg, &mut key, &mut ov, timeout_ms)
        };
        match (ok, key) {
            (0, _) => None,
            (_, WAKE_KEY) => Some(Message::Wake),
            _ => Some(Message::Job(msg, ov as usize)),
        }
    }

    /// Wakes a thread waiting in [`Job::next_message`].
    pub fn wake(&self) {
        // SAFETY: valid port; the packet carries no buffer.
        unsafe { PostQueuedCompletionStatus(raw(&self.port), 0, WAKE_KEY, std::ptr::null()) };
    }
}

/// A process that runs now, opened for [`Job::contains`]; `Err`: it cannot be opened or has exited.
pub fn open_running(pid: u32) -> io::Result<OwnedHandle> {
    let h = open_checked(pid)?;
    // SAFETY: valid process handle with SYNCHRONIZE.
    match unsafe { WaitForSingleObject(raw(&h), 0) } {
        WAIT_TIMEOUT => Ok(h),
        WAIT_OBJECT_0 => Err(io::Error::other("the process has exited")),
        _ => Err(io::Error::last_os_error()),
    }
}

/// Opens `pid` if it is a process of `job` (guards against a PID reused by a foreign process).
fn open_in_job(pid: u32, job: &Job) -> Option<OwnedHandle> {
    let h = open(pid)?;
    let mut in_job = 0;
    // SAFETY: both handles are valid.
    let ok = unsafe { IsProcessInJob(raw(&h), raw(&job.handle), &mut in_job) };
    (ok != 0 && in_job != 0).then_some(h)
}

fn open(pid: u32) -> Option<OwnedHandle> {
    open_checked(pid).ok()
}

fn open_checked(pid: u32) -> io::Result<OwnedHandle> {
    // SAFETY: plain OpenProcess; the error says why the process cannot be opened.
    owned(unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        )
    })
}

pub fn creation_of(h: &impl AsRawHandle) -> Option<u64> {
    let (mut c, mut e, mut k, mut u) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    // SAFETY: valid process handle and out-pointers.
    check(unsafe { GetProcessTimes(raw(h), &mut c, &mut e, &mut k, &mut u) }).ok()?;
    Some((u64::from(c.dwHighDateTime) << 32) | u64::from(c.dwLowDateTime))
}

/// Creation time of process `pid` (`FILETIME` units); with the PID it names one process for
/// good, a reused PID has another creation time.
pub fn creation_time(pid: u32) -> Option<u64> {
    creation_of(&open(pid)?)
}

/// Whether the process `pid` created at `created` (see [`creation_time`]) is alive.
///
/// `Ok(false)` only on proof that it is gone: no process has this PID
/// (`ERROR_INVALID_PARAMETER`), its handle is signalled, or the PID now names a process with
/// another creation time. Anything else (access denied, an unreadable creation time,
/// `created == 0`) is an error, never a "dead".
pub fn is_alive(pid: u32, created: u64) -> io::Result<bool> {
    if created == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "no creation time recorded",
        ));
    }
    let h = match open_checked(pid) {
        Ok(h) => h,
        Err(e) if e.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) => return Ok(false),
        Err(e) => return Err(e),
    };
    // SAFETY: valid process handle with SYNCHRONIZE.
    match unsafe { WaitForSingleObject(raw(&h), 0) } {
        WAIT_OBJECT_0 => return Ok(false),
        WAIT_TIMEOUT => {}
        _ => return Err(io::Error::last_os_error()),
    }
    match creation_of(&h) {
        Some(c) => Ok(c == created),
        None => Err(io::Error::last_os_error()),
    }
}

/// Logical processors of the machine, all groups.
pub(super) fn processors() -> u32 {
    // SAFETY: no pointers.
    unsafe { GetActiveProcessorCount(ALL_GROUPS) }.max(1)
}

/// The main process of a run, created suspended inside its job.
pub(super) struct Child {
    pub process: OwnedHandle,
    thread: OwnedHandle,
    pub pid: u32,
}

impl Child {
    /// The file the process was made of.
    pub fn image(&self) -> Option<PathBuf> {
        let mut buf = vec![0u16; 32 * 1024];
        let mut len = buf.len() as u32;
        // SAFETY: valid process handle; the buffer is given with its own length.
        let ok = unsafe {
            QueryFullProcessImageNameW(raw(&self.process), 0, buf.as_mut_ptr(), &mut len)
        };
        (ok != 0).then(|| PathBuf::from(OsString::from_wide(&buf[..len as usize])))
    }

    pub fn resume(&self) -> io::Result<()> {
        // SAFETY: valid thread handle.
        if unsafe { ResumeThread(raw(&self.thread)) } == u32::MAX {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    /// The exit code once the process has ended, `None` while it runs.
    pub fn exit_code(&self) -> Option<u32> {
        // SAFETY: valid process handle.
        if unsafe { WaitForSingleObject(raw(&self.process), 0) } != WAIT_OBJECT_0 {
            return None;
        }
        let mut code = 0u32;
        // SAFETY: valid process handle and out-pointer.
        check(unsafe { GetExitCodeProcess(raw(&self.process), &mut code) }).ok()?;
        Some(code)
    }
}

struct AttrList(Vec<usize>);

impl AttrList {
    fn new(count: u32) -> io::Result<AttrList> {
        let mut size = 0usize;
        // SAFETY: the documented size query with a null list.
        unsafe { InitializeProcThreadAttributeList(std::ptr::null_mut(), count, 0, &mut size) };
        let mut list = AttrList(vec![0usize; size.div_ceil(size_of::<usize>())]);
        // SAFETY: the buffer holds at least `size` bytes.
        check(unsafe { InitializeProcThreadAttributeList(list.ptr(), count, 0, &mut size) })?;
        Ok(list)
    }

    fn ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.0.as_mut_ptr() as _
    }

    /// SAFETY: `values` must outlive every use of the list.
    unsafe fn set(&mut self, attr: usize, values: &[HANDLE]) -> io::Result<()> {
        // SAFETY: initialised list; the caller keeps `values` alive.
        check(unsafe {
            UpdateProcThreadAttribute(
                self.ptr(),
                0,
                attr,
                values.as_ptr() as *const _,
                size_of_val(values),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        })
    }
}

impl Drop for AttrList {
    fn drop(&mut self) {
        // SAFETY: initialised in `new`.
        unsafe { DeleteProcThreadAttributeList(self.ptr()) };
    }
}

/// Our process creations, so that the stdio handles one makes inheritable for a moment are
/// never caught by another one. Code that creates processes another way with inheritance
/// (`std::process::Command`) can still catch them in that moment; the daemon takes this lock
/// for the one start of that kind (`daemon::host::probe`).
pub(crate) static SPAWN: Mutex<()> = Mutex::new(());

fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(std::iter::once(0)).collect()
}

fn set_inherit(h: HANDLE, on: bool) -> io::Result<()> {
    // SAFETY: valid handle owned by the caller.
    check(unsafe {
        SetHandleInformation(
            h,
            HANDLE_FLAG_INHERIT,
            if on { HANDLE_FLAG_INHERIT } else { 0 },
        )
    })
}

/// Process creation inputs; `program` is the resolved file, `cmdline` the joined `cmd`.
pub(super) struct Create<'a> {
    pub program: &'a Path,
    pub cmdline: &'a str,
    pub env: &'a [(String, String)],
    pub cwd: &'a Path,
    pub stdio: [&'a dyn AsRawHandle; 3],
}

/// Creates the process suspended, inside `job`, without a console window.
pub(super) fn create(c: &Create, job: &Job) -> io::Result<Child> {
    let mut env: Vec<u16> = Vec::new();
    for (k, v) in c.env {
        env.extend(OsStr::new(&format!("{k}={v}")).encode_wide());
        env.push(0);
    }
    env.extend(if c.env.is_empty() {
        [0, 0].as_slice()
    } else {
        [0].as_slice()
    });
    let program = wide(c.program.as_os_str());
    let mut cmdline = wide(OsStr::new(c.cmdline));
    let cwd = wide(c.cwd.as_os_str());
    let job_list = [raw(&job.handle)];
    let stdio = c.stdio.map(|h| h.as_raw_handle() as HANDLE);
    let mut attrs = AttrList::new(2)?;
    // SAFETY: both arrays live to the end of this function, past CreateProcessW.
    unsafe {
        attrs.set(PROC_THREAD_ATTRIBUTE_JOB_LIST as usize, &job_list)?;
        attrs.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize, &stdio)?;
    }
    let mut si = STARTUPINFOEXW::default();
    si.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    [
        si.StartupInfo.hStdInput,
        si.StartupInfo.hStdOutput,
        si.StartupInfo.hStdError,
    ] = stdio;
    si.lpAttributeList = attrs.ptr();
    let mut pi = PROCESS_INFORMATION::default();
    let _guard = SPAWN.lock().unwrap_or_else(|e| e.into_inner());
    for h in stdio {
        set_inherit(h, true)?;
    }
    // SAFETY: every pointer refers to a live, NUL-terminated buffer of this frame.
    let ok = unsafe {
        CreateProcessW(
            program.as_ptr(),
            cmdline.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
            CREATE_SUSPENDED
                | CREATE_NO_WINDOW
                | job.priority
                | CREATE_UNICODE_ENVIRONMENT
                | EXTENDED_STARTUPINFO_PRESENT,
            env.as_ptr() as *const _,
            cwd.as_ptr(),
            &si.StartupInfo,
            &mut pi,
        )
    };
    let created = check(ok);
    for h in stdio {
        let _ = set_inherit(h, false);
    }
    created?;
    Ok(Child {
        process: owned(pi.hProcess)?,
        thread: owned(pi.hThread)?,
        pid: pi.dwProcessId,
    })
}

/// Opens `NUL` for reading: the stdin of a run without `stdin`.
pub(super) fn null_input() -> io::Result<File> {
    File::open("NUL")
}
