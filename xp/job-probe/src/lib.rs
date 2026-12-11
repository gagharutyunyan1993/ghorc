//! Stage-0 probe: run one command inside its own Windows Job Object and
//! account for every process of its tree.
//!
//! Invariants this module keeps (stage 1 builds on them):
//! - the process enters the job at creation (`PROC_THREAD_ATTRIBUTE_JOB_LIST`),
//!   so there is no window in which it runs outside the job;
//! - the job has `KILL_ON_JOB_CLOSE` and no breakaway flag; this process holds
//!   the only job handle (unnamed, not inheritable), so closing it, or the
//!   death of this process, kills the whole tree;
//! - the child inherits only its three stdio handles (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`);
//! - the environment is built from an empty base; `ANTHROPIC_*` is never passed.

#![cfg(windows)]

use std::collections::{BTreeMap, HashMap};
use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::path::{Path, PathBuf};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_MORE_DATA, GetLastError, HANDLE, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE,
    SetHandleInformation, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::System::IO::{
    CreateIoCompletionPort, GetQueuedCompletionStatus, OVERLAPPED,
};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, IsProcessInJob, JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_JOB_MEMORY,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_ASSOCIATE_COMPLETION_PORT,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_BASIC_PROCESS_ID_LIST,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectAssociateCompletionPortInformation,
    JobObjectBasicAccountingInformation, JobObjectBasicProcessIdList,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
};
use windows_sys::Win32::System::SystemServices::{
    JOB_OBJECT_MSG_ACTIVE_PROCESS_LIMIT, JOB_OBJECT_MSG_JOB_MEMORY_LIMIT,
    JOB_OBJECT_MSG_NEW_PROCESS,
};
use windows_sys::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, CreateProcessW, DeleteProcThreadAttributeList,
    EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess, InitializeProcThreadAttributeList,
    LPPROC_THREAD_ATTRIBUTE_LIST, OpenProcess, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, PROCESS_INFORMATION, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, QueryFullProcessImageNameW,
    STARTF_USESTDHANDLES, STARTUPINFOEXW, UpdateProcThreadAttribute, WaitForSingleObject,
};

/// Default accounting interval.
pub const SAMPLE_MS: u64 = 200;
/// Default delay between closing the job and checking that nothing survived.
pub const GRACE_MS: u64 = 2000;
/// Exit code given to processes when the probe terminates the job itself.
const KILL_EXIT_CODE: u32 = 0xC0DE_0001;
/// Completion key marking messages of our job on the port.
const JOB_KEY: usize = 1;

/// What to run and under which limits.
#[derive(Debug, Clone)]
pub struct Config {
    pub command: Vec<String>,
    pub cwd: Option<PathBuf>,
    /// Complete child environment (see [`build_env`]).
    pub env: EnvVars,
    pub stdin: Option<PathBuf>,
    pub stdout_path: PathBuf,
    pub stderr_path: PathBuf,
    pub job_memory_mb: Option<u64>,
    pub max_processes: Option<u32>,
    pub kill_after_ms: Option<u64>,
    pub sample_ms: u64,
    pub grace_ms: u64,
}

impl Config {
    pub fn new(command: Vec<String>, stdout_path: PathBuf, stderr_path: PathBuf) -> Self {
        Config {
            command,
            cwd: None,
            env: Vec::new(),
            stdin: None,
            stdout_path,
            stderr_path,
            job_memory_mb: None,
            max_processes: None,
            kill_after_ms: None,
            sample_ms: SAMPLE_MS,
            grace_ms: GRACE_MS,
        }
    }
}

/// How the attempt ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// The main process exited on its own; the rest of the tree was killed with the job.
    Exited,
    /// `kill_after_ms` elapsed; the job was closed.
    Cancelled,
    /// The job hit `JOB_OBJECT_LIMIT_JOB_MEMORY`; the job was terminated.
    MemoryLimit,
    /// The job hit `JOB_OBJECT_LIMIT_ACTIVE_PROCESS`; the job was terminated.
    ProcessLimit,
}

impl Outcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Outcome::Exited => "exited",
            Outcome::Cancelled => "cancelled",
            Outcome::MemoryLimit => "memory_limit",
            Outcome::ProcessLimit => "process_limit",
        }
    }
}

#[derive(Debug, Clone)]
pub struct Survivor {
    pub pid: u32,
    pub image: String,
}

#[derive(Debug, Clone)]
pub struct Report {
    pub command: Vec<String>,
    pub env_names: Vec<String>,
    pub outcome: Outcome,
    pub exit_code: Option<u32>,
    pub duration_ms: u64,
    /// Live processes in the job at the moment the attempt ended (before the job was closed).
    pub alive_at_end: u32,
    pub peak_active_processes: u32,
    pub total_processes: u32,
    pub peak_job_memory_bytes: u64,
    /// Image base name -> number of distinct processes seen with it.
    pub images: BTreeMap<String, u32>,
    pub pids_seen: Vec<u32>,
    /// Seen processes that were still alive `grace_ms` after the job was closed.
    pub survivors: Vec<Survivor>,
    /// PIDs seen only after they had exited (no handle, nothing to verify, nothing to leak).
    pub unverified_pids: Vec<u32>,
    pub stdout_path: PathBuf,
    pub stderr_path: PathBuf,
    pub stdout_bytes: u64,
    pub stderr_bytes: u64,
}

impl Report {
    pub fn limit_hit(&self) -> Option<&'static str> {
        match self.outcome {
            Outcome::MemoryLimit => Some("job_memory"),
            Outcome::ProcessLimit => Some("active_process"),
            _ => None,
        }
    }

    pub fn to_json(&self) -> String {
        let mut j = String::from("{\n");
        let strs = |v: &[String]| {
            let items: Vec<String> = v.iter().map(|s| json_str(s)).collect();
            format!("[{}]", items.join(", "))
        };
        let nums = |v: &[u32]| {
            let items: Vec<String> = v.iter().map(u32::to_string).collect();
            format!("[{}]", items.join(", "))
        };
        let opt = |v: Option<u32>| v.map_or("null".to_string(), |c| c.to_string());
        let mut field = |k: &str, v: String| j.push_str(&format!("  {}: {},\n", json_str(k), v));
        field("command", strs(&self.command));
        field("env_names", strs(&self.env_names));
        field("outcome", json_str(self.outcome.as_str()));
        field(
            "limit_hit",
            self.limit_hit().map_or("null".into(), json_str),
        );
        field("exit_code", opt(self.exit_code));
        field("duration_ms", self.duration_ms.to_string());
        field("alive_at_end", self.alive_at_end.to_string());
        field(
            "peak_active_processes",
            self.peak_active_processes.to_string(),
        );
        field("total_processes", self.total_processes.to_string());
        field(
            "peak_job_memory_bytes",
            self.peak_job_memory_bytes.to_string(),
        );
        let images: Vec<String> = self
            .images
            .iter()
            .map(|(k, v)| format!("{}: {}", json_str(k), v))
            .collect();
        field("images", format!("{{{}}}", images.join(", ")));
        field("pids_seen", nums(&self.pids_seen));
        let survivors: Vec<String> = self
            .survivors
            .iter()
            .map(|s| format!("{{\"pid\": {}, \"image\": {}}}", s.pid, json_str(&s.image)))
            .collect();
        field("survivors", format!("[{}]", survivors.join(", ")));
        field("unverified_pids", nums(&self.unverified_pids));
        field("stdout_path", json_str(&self.stdout_path.to_string_lossy()));
        field("stderr_path", json_str(&self.stderr_path.to_string_lossy()));
        field("stdout_bytes", self.stdout_bytes.to_string());
        j.push_str(&format!("  \"stderr_bytes\": {}\n}}\n", self.stderr_bytes));
        j
    }
}

fn json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Child environment as ordered name/value pairs.
pub type EnvVars = Vec<(String, String)>;

/// True for names that must never reach the child (subscription must not turn into paid API).
pub fn is_forbidden_env(name: &str) -> bool {
    name.to_ascii_uppercase().starts_with("ANTHROPIC_")
}

/// Builds the child environment from an empty base: names from `inherit` looked up with
/// `lookup` (missing ones are skipped), then explicit `set` pairs. `ANTHROPIC_*` in `inherit`
/// is dropped and returned in the second element; in `set` it is an error.
pub fn build_env(
    inherit: &[String],
    set: &[(String, String)],
    lookup: impl Fn(&str) -> Option<String>,
) -> Result<(EnvVars, Vec<String>), String> {
    let mut env: BTreeMap<String, (String, String)> = BTreeMap::new();
    let mut dropped = Vec::new();
    for name in inherit {
        if is_forbidden_env(name) {
            dropped.push(name.clone());
            continue;
        }
        if let Some(v) = lookup(name) {
            env.insert(name.to_ascii_uppercase(), (name.clone(), v));
        }
    }
    for (k, v) in set {
        if k.is_empty() || k.contains('=') {
            return Err(format!("bad variable name {k:?}"));
        }
        if is_forbidden_env(k) {
            return Err(format!("{k} is never passed to the child"));
        }
        env.insert(k.to_ascii_uppercase(), (k.clone(), v.clone()));
    }
    Ok((env.into_values().collect(), dropped))
}

/// Joins argv into a Windows command line that `CommandLineToArgvW` splits back unchanged.
pub fn command_line(args: &[String]) -> String {
    let mut out = String::new();
    for (i, arg) in args.iter().enumerate() {
        if i > 0 {
            out.push(' ');
        }
        if !arg.is_empty() && !arg.contains([' ', '\t', '\n', '\x0b', '"']) {
            out.push_str(arg);
            continue;
        }
        out.push('"');
        let mut backslashes = 0usize;
        for c in arg.chars() {
            match c {
                '\\' => backslashes += 1,
                '"' => {
                    out.extend(std::iter::repeat_n('\\', backslashes * 2 + 1));
                    out.push('"');
                    backslashes = 0;
                }
                c => {
                    out.extend(std::iter::repeat_n('\\', backslashes));
                    out.push(c);
                    backslashes = 0;
                }
            }
        }
        out.extend(std::iter::repeat_n('\\', backslashes * 2));
        out.push('"');
    }
    out
}

fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(std::iter::once(0)).collect()
}

fn env_block(env: &[(String, String)]) -> Vec<u16> {
    let mut block = Vec::new();
    for (k, v) in env {
        block.extend(OsStr::new(&format!("{k}={v}")).encode_wide());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

fn last_error(what: &str) -> String {
    format!("{what}: {}", io::Error::last_os_error())
}

fn owned(h: HANDLE, what: &str) -> Result<OwnedHandle, String> {
    if h.is_null() || h == INVALID_HANDLE_VALUE {
        return Err(last_error(what));
    }
    // SAFETY: `h` is a valid handle we just received and nobody else owns.
    Ok(unsafe { OwnedHandle::from_raw_handle(h as RawHandle) })
}

fn raw(h: &impl AsRawHandle) -> HANDLE {
    h.as_raw_handle() as HANDLE
}

fn set_inheritable(h: &impl AsRawHandle) -> Result<(), String> {
    // SAFETY: valid handle owned by the caller.
    if unsafe { SetHandleInformation(raw(h), HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
        return Err(last_error("SetHandleInformation"));
    }
    Ok(())
}

/// One unnamed job with its completion port.
struct Job {
    handle: Option<OwnedHandle>,
    port: OwnedHandle,
}

impl Job {
    fn create(cfg: &Config) -> Result<Job, String> {
        // SAFETY: null attributes and name: unnamed, non-inheritable job.
        let handle = owned(
            unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) },
            "CreateJobObjectW",
        )?;
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if let Some(mb) = cfg.job_memory_mb {
            info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
            info.JobMemoryLimit = (mb as usize).saturating_mul(1024 * 1024);
        }
        if let Some(n) = cfg.max_processes {
            info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
            info.BasicLimitInformation.ActiveProcessLimit = n;
        }
        // SAFETY: `info` is a properly sized, initialised structure.
        let ok = unsafe {
            SetInformationJobObject(
                raw(&handle),
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            return Err(last_error("SetInformationJobObject(limits)"));
        }
        // SAFETY: creating a fresh port, no file handle.
        let port = owned(
            unsafe { CreateIoCompletionPort(INVALID_HANDLE_VALUE, std::ptr::null_mut(), 0, 1) },
            "CreateIoCompletionPort",
        )?;
        let assoc = JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
            CompletionKey: JOB_KEY as *mut _,
            CompletionPort: raw(&port),
        };
        // SAFETY: `assoc` is valid for the call; the port outlives the job handle (field order).
        let ok = unsafe {
            SetInformationJobObject(
                raw(&handle),
                JobObjectAssociateCompletionPortInformation,
                &assoc as *const _ as *const _,
                size_of::<JOBOBJECT_ASSOCIATE_COMPLETION_PORT>() as u32,
            )
        };
        if ok == 0 {
            return Err(last_error("SetInformationJobObject(port)"));
        }
        Ok(Job {
            handle: Some(handle),
            port,
        })
    }

    fn raw(&self) -> HANDLE {
        self.handle.as_ref().map_or(std::ptr::null_mut(), raw)
    }

    /// Closes the only handle: `KILL_ON_JOB_CLOSE` kills every process still in the job.
    fn close(&mut self) {
        self.handle.take();
    }

    fn accounting(&self) -> (u32, u32) {
        let mut acc = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        // SAFETY: output buffer of the right size.
        let ok = unsafe {
            QueryInformationJobObject(
                self.raw(),
                JobObjectBasicAccountingInformation,
                &mut acc as *mut _ as *mut _,
                size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            (0, 0)
        } else {
            (acc.ActiveProcesses, acc.TotalProcesses)
        }
    }

    fn peak_memory(&self) -> u64 {
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        // SAFETY: output buffer of the right size.
        let ok = unsafe {
            QueryInformationJobObject(
                self.raw(),
                JobObjectExtendedLimitInformation,
                &mut info as *mut _ as *mut _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            0
        } else {
            info.PeakJobMemoryUsed as u64
        }
    }

    fn pids(&self) -> Vec<u32> {
        const CAP: usize = 4096;
        let header = std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList)
            / size_of::<usize>();
        let mut buf = vec![0usize; header + CAP];
        // SAFETY: buffer is usize-aligned and large enough for the header plus CAP ids.
        let ok = unsafe {
            QueryInformationJobObject(
                self.raw(),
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

    /// Drains pending job messages: new PIDs and limit notifications.
    fn drain_messages(&self, new_pids: &mut Vec<u32>) -> Option<Outcome> {
        let mut limit = None;
        loop {
            let mut msg = 0u32;
            let mut key = 0usize;
            let mut ov: *mut OVERLAPPED = std::ptr::null_mut();
            // SAFETY: valid port and out-pointers; zero timeout.
            let ok = unsafe {
                GetQueuedCompletionStatus(raw(&self.port), &mut msg, &mut key, &mut ov, 0)
            };
            if ok == 0 {
                return limit;
            }
            if key != JOB_KEY {
                continue;
            }
            match msg {
                JOB_OBJECT_MSG_NEW_PROCESS => new_pids.push(ov as usize as u32),
                JOB_OBJECT_MSG_JOB_MEMORY_LIMIT => limit = limit.or(Some(Outcome::MemoryLimit)),
                JOB_OBJECT_MSG_ACTIVE_PROCESS_LIMIT => {
                    limit = limit.or(Some(Outcome::ProcessLimit))
                }
                _ => {}
            }
        }
    }
}

/// A process seen in the job; the handle pins the PID so the survivor check is exact.
struct Tracked {
    handle: Option<OwnedHandle>,
    image: String,
}

fn image_name(h: &OwnedHandle) -> String {
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    // SAFETY: buffer and length describe the same array.
    let ok = unsafe {
        QueryFullProcessImageNameW(raw(h), PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len)
    };
    if ok == 0 {
        return "?".into();
    }
    let path = String::from_utf16_lossy(&buf[..len as usize]);
    Path::new(&path)
        .file_name()
        .map_or(path.clone(), |n| n.to_string_lossy().into_owned())
}

fn track(seen: &mut HashMap<u32, Tracked>, order: &mut Vec<u32>, job: &Job, pid: u32) {
    if pid == 0 || seen.contains_key(&pid) {
        return;
    }
    // SAFETY: plain OpenProcess; a failure just means the process is already gone.
    let h = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        )
    };
    let mut handle = owned(h, "OpenProcess").ok();
    if let Some(h) = &handle {
        let mut in_job = 0;
        // SAFETY: both handles are valid. Guards against a PID reused by a foreign process.
        let ok = unsafe { IsProcessInJob(raw(h), job.raw(), &mut in_job) };
        if ok == 0 || in_job == 0 {
            handle = None;
        }
    }
    let image = handle.as_ref().map_or_else(|| "?".to_string(), image_name);
    seen.insert(pid, Tracked { handle, image });
    order.push(pid);
}

fn is_alive(h: &OwnedHandle) -> bool {
    // SAFETY: valid process handle with SYNCHRONIZE.
    unsafe { WaitForSingleObject(raw(h), 0) == WAIT_TIMEOUT }
}

fn spawn_reader(mut from: io::PipeReader, path: &Path) -> Result<JoinHandle<u64>, String> {
    let mut to = File::create(path).map_err(|e| format!("create {}: {e}", path.display()))?;
    Ok(std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut total = 0u64;
        loop {
            match from.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    total += n as u64;
                    if to.write_all(&buf[..n]).is_err() {
                        break;
                    }
                }
            }
        }
        let _ = to.flush();
        total
    }))
}

fn join_reader(h: JoinHandle<u64>, deadline: Instant) -> u64 {
    while !h.is_finished() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    if h.is_finished() {
        h.join().unwrap_or(0)
    } else {
        0
    }
}

struct AttrList {
    buf: Vec<usize>,
}

impl AttrList {
    fn new(count: u32) -> Result<AttrList, String> {
        let mut size = 0usize;
        // SAFETY: size query with a null list is the documented first call.
        unsafe { InitializeProcThreadAttributeList(std::ptr::null_mut(), count, 0, &mut size) };
        let mut buf = vec![0usize; size.div_ceil(size_of::<usize>())];
        // SAFETY: buffer is at least `size` bytes.
        if unsafe { InitializeProcThreadAttributeList(buf.as_mut_ptr() as _, count, 0, &mut size) }
            == 0
        {
            return Err(last_error("InitializeProcThreadAttributeList"));
        }
        Ok(AttrList { buf })
    }

    fn ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.buf.as_mut_ptr() as _
    }

    /// SAFETY: `values` must stay alive until the list is dropped.
    unsafe fn set(&mut self, attr: u32, values: &[HANDLE]) -> Result<(), String> {
        // SAFETY: caller keeps `values` alive; list was initialised.
        let ok = unsafe {
            UpdateProcThreadAttribute(
                self.ptr(),
                0,
                attr as usize,
                values.as_ptr() as *const _,
                size_of_val(values),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        if ok == 0 {
            Err(last_error("UpdateProcThreadAttribute"))
        } else {
            Ok(())
        }
    }
}

impl Drop for AttrList {
    fn drop(&mut self) {
        // SAFETY: list was initialised in `new`.
        unsafe { DeleteProcThreadAttributeList(self.ptr()) };
    }
}

/// Runs `cfg.command` inside a fresh job and returns the accounting report.
pub fn run(cfg: &Config) -> Result<Report, String> {
    if cfg.command.is_empty() {
        return Err("empty command".into());
    }
    if let Some((k, _)) = cfg.env.iter().find(|(k, _)| is_forbidden_env(k)) {
        return Err(format!("{k} is never passed to the child"));
    }
    let mut job = Job::create(cfg)?;

    let stdin = match &cfg.stdin {
        Some(p) => File::open(p).map_err(|e| format!("stdin {}: {e}", p.display()))?,
        None => File::open("NUL").map_err(|e| format!("open NUL: {e}"))?,
    };
    let (out_r, out_w) = io::pipe().map_err(|e| format!("pipe: {e}"))?;
    let (err_r, err_w) = io::pipe().map_err(|e| format!("pipe: {e}"))?;
    set_inheritable(&stdin)?;
    set_inheritable(&out_w)?;
    set_inheritable(&err_w)?;
    let out_reader = spawn_reader(out_r, &cfg.stdout_path)?;
    let err_reader = spawn_reader(err_r, &cfg.stderr_path)?;

    let job_list = [job.raw()];
    let inherit_list = [raw(&stdin), raw(&out_w), raw(&err_w)];
    let mut attrs = AttrList::new(2)?;
    // SAFETY: both arrays live until after CreateProcessW (end of this function).
    unsafe {
        attrs.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &job_list)?;
        attrs.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &inherit_list)?;
    }

    let mut si = STARTUPINFOEXW::default();
    si.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = inherit_list[0];
    si.StartupInfo.hStdOutput = inherit_list[1];
    si.StartupInfo.hStdError = inherit_list[2];
    si.lpAttributeList = attrs.ptr();

    let mut cmdline = wide(OsStr::new(&command_line(&cfg.command)));
    let env = env_block(&cfg.env);
    let cwd = cfg.cwd.as_ref().map(|p| wide(p.as_os_str()));
    let mut pi = PROCESS_INFORMATION::default();
    let start = Instant::now();
    // SAFETY: every pointer refers to a live, NUL-terminated buffer owned by this frame.
    let ok = unsafe {
        CreateProcessW(
            std::ptr::null(),
            cmdline.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
            CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
            env.as_ptr() as *const _,
            cwd.as_ref().map_or(std::ptr::null(), |c| c.as_ptr()),
            &si.StartupInfo,
            &mut pi,
        )
    };
    if ok == 0 {
        return Err(last_error(&format!("CreateProcessW {:?}", cfg.command[0])));
    }
    // SAFETY: the thread handle is ours and not needed.
    unsafe { CloseHandle(pi.hThread) };
    let main = owned(pi.hProcess, "process handle")?;
    // The child holds its own copies now; ours would keep the pipes open forever.
    drop((stdin, out_w, err_w, attrs));

    let mut seen: HashMap<u32, Tracked> = HashMap::new();
    let mut order: Vec<u32> = Vec::new();
    // A second handle for the survivor check, same as for every other tracked process.
    let main_dup = {
        // SAFETY: plain OpenProcess on the PID we just created and still hold.
        let h = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pi.dwProcessId,
            )
        };
        owned(h, "OpenProcess(main)").ok()
    };
    let main_image = main_dup
        .as_ref()
        .map_or_else(|| "?".to_string(), image_name);
    seen.insert(
        pi.dwProcessId,
        Tracked {
            handle: main_dup,
            image: main_image,
        },
    );
    order.push(pi.dwProcessId);

    let mut peak_active = 0u32;
    let mut total = 0u32;
    let mut alive_at_end;
    let outcome;
    loop {
        // SAFETY: valid process handle.
        let w = unsafe { WaitForSingleObject(raw(&main), cfg.sample_ms as u32) };
        let mut new_pids = Vec::new();
        let limit = job.drain_messages(&mut new_pids);
        for pid in new_pids.into_iter().chain(job.pids()) {
            track(&mut seen, &mut order, &job, pid);
        }
        let (active, tot) = job.accounting();
        peak_active = peak_active.max(active);
        total = total.max(tot);
        alive_at_end = active;
        if let Some(l) = limit {
            outcome = l;
            break;
        }
        if w == WAIT_OBJECT_0 {
            outcome = Outcome::Exited;
            break;
        }
        if cfg
            .kill_after_ms
            .is_some_and(|ms| start.elapsed() >= Duration::from_millis(ms))
        {
            outcome = Outcome::Cancelled;
            break;
        }
    }
    let duration_ms = start.elapsed().as_millis() as u64;
    let peak_mem = job.peak_memory();
    let env_names = cfg.env.iter().map(|(k, _)| k.clone()).collect();
    if matches!(outcome, Outcome::MemoryLimit | Outcome::ProcessLimit) {
        // SAFETY: valid job handle; explicit termination so the exit code is recognisable.
        unsafe {
            windows_sys::Win32::System::JobObjects::TerminateJobObject(job.raw(), KILL_EXIT_CODE)
        };
    }
    job.close();

    let grace_end = Instant::now() + Duration::from_millis(cfg.grace_ms);
    // SAFETY: valid process handle.
    unsafe { WaitForSingleObject(raw(&main), cfg.grace_ms as u32) };
    let mut code = 0u32;
    // SAFETY: valid process handle and out-pointer.
    let exit_code = (unsafe { GetExitCodeProcess(raw(&main), &mut code) } != 0 && code != 0x103)
        .then_some(code);
    let stdout_bytes = join_reader(out_reader, grace_end);
    let stderr_bytes = join_reader(err_reader, grace_end);
    if let Some(rest) = grace_end.checked_duration_since(Instant::now()) {
        std::thread::sleep(rest);
    }

    let mut images: BTreeMap<String, u32> = BTreeMap::new();
    let mut survivors = Vec::new();
    let mut unverified = Vec::new();
    for pid in &order {
        let t = &seen[pid];
        *images.entry(t.image.clone()).or_default() += 1;
        match &t.handle {
            Some(h) if is_alive(h) => survivors.push(Survivor {
                pid: *pid,
                image: t.image.clone(),
            }),
            Some(_) => {}
            None => unverified.push(*pid),
        }
    }

    Ok(Report {
        command: cfg.command.clone(),
        env_names,
        outcome,
        exit_code,
        duration_ms,
        alive_at_end,
        peak_active_processes: peak_active,
        total_processes: total.max(order.len() as u32),
        peak_job_memory_bytes: peak_mem,
        images,
        pids_seen: order,
        survivors,
        unverified_pids: unverified,
        stdout_path: cfg.stdout_path.clone(),
        stderr_path: cfg.stderr_path.clone(),
        stdout_bytes,
        stderr_bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_line_quotes_like_argv() {
        let args: Vec<String> = ["a", "b c", "", "x\"y", "end\\", "sp ace\\"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(command_line(&args), r#"a "b c" "" "x\"y" end\ "sp ace\\""#);
    }

    #[test]
    fn env_drops_anthropic_and_starts_empty() {
        let lookup = |k: &str| match k {
            "PATH" => Some("C:\\bin".to_string()),
            "ANTHROPIC_API_KEY" => Some("secret".to_string()),
            _ => None,
        };
        let inherit = vec![
            "PATH".to_string(),
            "ANTHROPIC_API_KEY".to_string(),
            "MISSING".to_string(),
        ];
        let set = vec![("FOO".to_string(), "bar".to_string())];
        let (env, dropped) = build_env(&inherit, &set, lookup).unwrap();
        assert_eq!(
            env,
            vec![
                ("FOO".into(), "bar".into()),
                ("PATH".into(), "C:\\bin".into())
            ]
        );
        assert_eq!(dropped, vec!["ANTHROPIC_API_KEY".to_string()]);
        let bad = vec![("anthropic_base_url".to_string(), "x".to_string())];
        assert!(build_env(&[], &bad, |_| None).is_err());
    }
}
