//! Windows named pipe, synchronous API on top of overlapped I/O so that every wait has a deadline.
//!
//! The pipe is owned by Administrators and open to SYSTEM and Administrators only, at high
//! integrity (`elev::SERVICE_SDDL`): a process of the same account without elevation is refused.
//! It refuses remote clients; the first instance is created with `FILE_FLAG_FIRST_PIPE_INSTANCE`.
//! The client opens the pipe at identification level only and refuses a server whose pipe is not
//! owned by Administrators, which a process without elevation cannot make so (plan 2.2, section
//! 3). Nothing here knows about frames or JSON.

use std::io::{self, Read, Write};
use std::mem::zeroed;
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_ALREADY_EXISTS, ERROR_BROKEN_PIPE, ERROR_FILE_NOT_FOUND, ERROR_IO_PENDING,
    ERROR_NO_DATA, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, ERROR_PIPE_NOT_CONNECTED, GENERIC_READ,
    GENERIC_WRITE, GetLastError, HANDLE, INVALID_HANDLE_VALUE, LocalFree, WAIT_OBJECT_0,
    WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
    ConvertStringSidToSidW, GetSecurityInfo, SDDL_REVISION_1, SE_KERNEL_OBJECT,
};
use windows_sys::Win32::Security::{
    EqualSid, GetTokenInformation, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
    SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER, TokenUser,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, FILE_TYPE_PIPE, GetFileType,
    OPEN_EXISTING, ReadFile, SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT, WriteFile,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId, PIPE_READMODE_BYTE,
    PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
    WaitNamedPipeW,
};
use windows_sys::Win32::System::Threading::{
    CreateEventW, CreateMutexW, GetCurrentProcess, INFINITE, OpenProcessToken, ResetEvent,
    SetEvent, WaitForMultipleObjects, WaitForSingleObject,
};

const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
const BUFFER_BYTES: u32 = 64 * 1024;

pub(crate) fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn os_error(code: u32) -> io::Error {
    io::Error::from_raw_os_error(code as i32)
}

fn last_error() -> io::Error {
    io::Error::last_os_error()
}

/// One end of a connected pipe. Reads and writes stop with `TimedOut` at the deadline.
pub struct Pipe {
    handle: HANDLE,
    event: HANDLE,
    deadline: Option<Instant>,
    /// While waiting for a client: the event that cancels the wait (null: none).
    abort: HANDLE,
}

/// A manual-reset event that ends the wait for a client (`PipeListener::accept_until`).
pub struct Stop(HANDLE);

unsafe impl Send for Stop {}
unsafe impl Sync for Stop {}

impl Stop {
    pub fn new() -> io::Result<Stop> {
        let event = unsafe { CreateEventW(null(), 1, 0, null()) };
        if event.is_null() {
            return Err(last_error());
        }
        Ok(Stop(event))
    }

    pub fn set(&self) {
        unsafe { SetEvent(self.0) };
    }

    pub fn is_set(&self) -> bool {
        unsafe { WaitForSingleObject(self.0, 0) == WAIT_OBJECT_0 }
    }
}

impl Drop for Stop {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

/// What one wait of the listener ended with.
pub enum Accept {
    Client(Pipe),
    Stopped,
    /// `ConnectNamedPipe` failed for a cause that is not a client leaving: the instance is
    /// dropped, the caller decides how long to go on.
    Failed(io::Error),
}

// The handles are plain kernel objects; a `Pipe` is used by one thread at a time.
unsafe impl Send for Pipe {}

impl Pipe {
    /// The process that opened the client end of this server instance.
    pub fn client_pid(&self) -> io::Result<u32> {
        let mut pid = 0;
        // SAFETY: a pipe handle of our own and a valid out-pointer.
        match unsafe { GetNamedPipeClientProcessId(self.handle, &mut pid) } {
            0 => Err(last_error()),
            _ => Ok(pid),
        }
    }

    fn from_handle(handle: HANDLE) -> io::Result<Pipe> {
        // Manual-reset event, reused for every operation of this pipe.
        let event = unsafe { CreateEventW(null(), 1, 0, null()) };
        if event.is_null() {
            let err = last_error();
            unsafe { CloseHandle(handle) };
            return Err(err);
        }
        Ok(Pipe {
            handle,
            event,
            deadline: None,
            abort: null_mut(),
        })
    }

    /// Every following read and write must finish within `timeout` from now.
    pub fn set_timeout(&mut self, timeout: Duration) {
        self.deadline = Some(Instant::now() + timeout);
    }

    fn wait_ms(&self) -> u32 {
        match self.deadline {
            None => INFINITE,
            Some(d) => {
                let left = d.saturating_duration_since(Instant::now());
                // Round up so that a sub-millisecond remainder does not become "no wait".
                (left.as_micros().div_ceil(1000)).min((INFINITE - 1) as u128) as u32
            }
        }
    }

    fn overlapped(&self) -> OVERLAPPED {
        let mut ov: OVERLAPPED = unsafe { zeroed() };
        ov.hEvent = self.event;
        unsafe { ResetEvent(self.event) };
        ov
    }

    /// Completes an overlapped call that returned `started` (the BOOL of the call).
    fn finish(&self, started: i32, ov: &mut OVERLAPPED) -> io::Result<usize> {
        if started == 0 {
            let code = unsafe { GetLastError() };
            if code != ERROR_IO_PENDING {
                return Err(os_error(code));
            }
            let handles = [self.event, self.abort];
            let r = unsafe {
                if self.abort.is_null() {
                    WaitForSingleObject(self.event, self.wait_ms())
                } else {
                    WaitForMultipleObjects(2, handles.as_ptr(), 0, self.wait_ms())
                }
            };
            if r != WAIT_OBJECT_0 {
                // Timeout or a failed wait: the I/O is still pending on the caller's buffer and
                // `ov`. Cancel it and wait until it has landed before either goes away.
                let err = if r == WAIT_TIMEOUT {
                    io::Error::from(io::ErrorKind::TimedOut)
                } else if r == WAIT_OBJECT_0 + 1 {
                    io::Error::from(io::ErrorKind::Interrupted)
                } else {
                    last_error()
                };
                unsafe { CancelIoEx(self.handle, ov) };
                let mut n = 0u32;
                let done = unsafe { GetOverlappedResult(self.handle, ov, &mut n, 1) };
                if r == WAIT_TIMEOUT && done != 0 && n > 0 {
                    // Completed between the timeout and the cancel: the bytes are real.
                    return Ok(n as usize);
                }
                return Err(err);
            }
        }
        let mut n = 0u32;
        if unsafe { GetOverlappedResult(self.handle, ov, &mut n, 0) } == 0 {
            return Err(last_error());
        }
        Ok(n as usize)
    }
}

impl Read for Pipe {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let len = buf.len().min(BUFFER_BYTES as usize) as u32;
        let mut ov = self.overlapped();
        let started = unsafe { ReadFile(self.handle, buf.as_mut_ptr(), len, null_mut(), &mut ov) };
        match self.finish(started, &mut ov) {
            Err(e)
                if matches!(
                    e.raw_os_error().map(|c| c as u32),
                    Some(ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED)
                ) =>
            {
                Ok(0)
            }
            other => other,
        }
    }
}

impl Write for Pipe {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let len = buf.len().min(BUFFER_BYTES as usize) as u32;
        let mut ov = self.overlapped();
        let started = unsafe { WriteFile(self.handle, buf.as_ptr(), len, null_mut(), &mut ov) };
        match self.finish(started, &mut ov) {
            Err(e)
                if matches!(
                    e.raw_os_error().map(|c| c as u32),
                    Some(ERROR_BROKEN_PIPE | ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED)
                ) =>
            {
                Err(io::Error::from(io::ErrorKind::BrokenPipe))
            }
            other => other,
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Drop for Pipe {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.event);
            CloseHandle(self.handle);
        }
    }
}

/// Opens the client end. A busy pipe is waited for until `wait` has passed.
/// `NotFound` means there is no daemon on this name (also a name that is no pipe);
/// `PermissionDenied` with the OS code 5 means the pipe refused this client (not elevated);
/// `InvalidData` means the pipe is not owned by Administrators (somebody else took the name) and
/// was closed unused.
pub fn connect(name: &str, wait: Duration) -> io::Result<Pipe> {
    let name = wide(name);
    let deadline = Instant::now() + wait;
    loop {
        let handle = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                null(),
                OPEN_EXISTING,
                // The server may identify the client, never act as it.
                FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                null_mut(),
            )
        };
        if handle != INVALID_HANDLE_VALUE {
            // a name that is a file or a device (`GHORC_PIPE`) is no daemon: closed unused, nothing written
            if unsafe { GetFileType(handle) } != FILE_TYPE_PIPE {
                unsafe { CloseHandle(handle) };
                return Err(io::Error::from(io::ErrorKind::NotFound));
            }
            let pipe = Pipe::from_handle(handle)?;
            check_server_owner(&pipe)?;
            return Ok(pipe);
        }
        let code = unsafe { GetLastError() };
        if code == ERROR_FILE_NOT_FOUND {
            return Err(io::Error::from(io::ErrorKind::NotFound));
        }
        if code != ERROR_PIPE_BUSY {
            return Err(os_error(code));
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(io::Error::from(io::ErrorKind::TimedOut));
        }
        // Returns when an instance is free or after the remaining time; the loop then tries again.
        unsafe { WaitNamedPipeW(name.as_ptr(), left.as_millis().clamp(1, 60_000) as u32) };
    }
}

/// `TOKEN_USER` of the current process, in a buffer whose u64 elements keep it aligned.
pub(crate) fn current_user() -> io::Result<Vec<u64>> {
    unsafe {
        let mut token: HANDLE = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(last_error());
        }
        let mut len = 0u32;
        GetTokenInformation(token, TokenUser, null_mut(), 0, &mut len);
        let mut buf = vec![0u64; (len as usize).div_ceil(8).max(1)];
        let ok = GetTokenInformation(token, TokenUser, buf.as_mut_ptr().cast(), len, &mut len);
        let err = last_error();
        CloseHandle(token);
        if ok == 0 {
            return Err(err);
        }
        Ok(buf)
    }
}

pub(crate) fn user_sid(token_user: &[u64]) -> PSID {
    unsafe { (*(token_user.as_ptr().cast::<TOKEN_USER>())).User.Sid }
}

/// The owner of the server end must be Administrators. The server sets the owner explicitly
/// (`O:BA` in its SDDL); a process without elevation cannot make its pipe owned by that group.
pub fn check_server_owner(pipe: &Pipe) -> io::Result<()> {
    let admins = sid_of(crate::elev::ADMINISTRATORS)?;
    unsafe {
        let mut owner: PSID = null_mut();
        let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
        let code = GetSecurityInfo(
            pipe.handle,
            SE_KERNEL_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            null_mut(),
            null_mut(),
            &mut descriptor,
        );
        if code != 0 {
            LocalFree(admins);
            return Err(os_error(code));
        }
        let same = !owner.is_null() && EqualSid(owner, admins) != 0;
        LocalFree(descriptor.cast());
        LocalFree(admins);
        if same {
            Ok(())
        } else {
            Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "pipe server is not owned by Administrators",
            ))
        }
    }
}

/// A SID from its text; freed with `LocalFree`.
fn sid_of(text: &str) -> io::Result<PSID> {
    let text = wide(text);
    let mut sid: PSID = null_mut();
    match unsafe { ConvertStringSidToSidW(text.as_ptr(), &mut sid) } {
        0 => Err(last_error()),
        _ => Ok(sid),
    }
}

/// A security descriptor made from SDDL, freed on drop.
pub struct Descriptor(PSECURITY_DESCRIPTOR);

unsafe impl Send for Descriptor {}
unsafe impl Sync for Descriptor {}

impl Descriptor {
    pub fn new(sddl: &str) -> io::Result<Descriptor> {
        let sddl = wide(sddl);
        let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                null_mut(),
            )
        } == 0
        {
            return Err(last_error());
        }
        Ok(Descriptor(descriptor))
    }

    /// Attributes that point at this descriptor; they live no longer than it.
    pub fn attributes(&self) -> SECURITY_ATTRIBUTES {
        SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: self.0,
            bInheritHandle: 0,
        }
    }
}

impl Drop for Descriptor {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { LocalFree(self.0) };
        }
    }
}

/// A named mutex with the descriptor of the service (`elev::SERVICE_SDDL`); `None` when the name
/// is taken (also by somebody who may not open it) or the mutex cannot be made.
pub fn service_mutex(name: &str) -> Option<HANDLE> {
    let descriptor = Descriptor::new(crate::elev::SERVICE_SDDL).ok()?;
    let attributes = descriptor.attributes();
    let name = wide(name);
    // SAFETY: a NUL-terminated name and attributes that outlive the call.
    unsafe {
        let made = CreateMutexW(&attributes, 0, name.as_ptr());
        if made.is_null() {
            return None;
        }
        if GetLastError() == ERROR_ALREADY_EXISTS {
            CloseHandle(made);
            return None;
        }
        Some(made)
    }
}

/// The SID of the current account, as text (`S-1-5-21-...`).
pub fn current_sid_text() -> io::Result<String> {
    let user = current_user()?;
    unsafe {
        let mut sid_text = null_mut();
        if ConvertSidToStringSidW(user_sid(&user), &mut sid_text) == 0 {
            return Err(last_error());
        }
        let mut n = 0;
        while *sid_text.add(n) != 0 {
            n += 1;
        }
        let sid = String::from_utf16_lossy(std::slice::from_raw_parts(sid_text, n));
        LocalFree(sid_text.cast());
        Ok(sid)
    }
}

/// Listening side: always holds a pipe instance ready for the next client.
pub struct PipeListener {
    name: Vec<u16>,
    descriptor: Descriptor,
    next: Option<Pipe>,
}

unsafe impl Send for PipeListener {}

impl PipeListener {
    /// Creates the first instance. A second listener on the same name fails with `AddrInUse`
    /// (one daemon per account).
    pub fn bind(name: &str) -> io::Result<PipeListener> {
        Self::bind_sddl(name, crate::elev::SERVICE_SDDL)
    }

    /// `bind` with another descriptor: tests stand in for a server that took the name.
    #[doc(hidden)]
    pub fn bind_sddl(name: &str, sddl: &str) -> io::Result<PipeListener> {
        let mut listener = PipeListener {
            name: wide(name),
            descriptor: Descriptor::new(sddl)?,
            next: None,
        };
        listener.next = Some(listener.create(true)?);
        Ok(listener)
    }

    fn create(&self, first: bool) -> io::Result<Pipe> {
        let attributes = self.descriptor.attributes();
        let open_mode = PIPE_ACCESS_DUPLEX
            | FILE_FLAG_OVERLAPPED
            | if first {
                FILE_FLAG_FIRST_PIPE_INSTANCE
            } else {
                0
            };
        let handle = unsafe {
            CreateNamedPipeW(
                self.name.as_ptr(),
                open_mode,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                BUFFER_BYTES,
                BUFFER_BYTES,
                0,
                &attributes,
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            let err = last_error();
            // Access denied on the first instance: the name is taken by another daemon.
            return Err(if first && err.raw_os_error() == Some(5) {
                io::Error::new(io::ErrorKind::AddrInUse, "pipe name is already in use")
            } else {
                err
            });
        }
        Pipe::from_handle(handle)
    }

    /// Waits for the next client, or until `stop` is set. While a client is being served there is
    /// a replacement instance waiting, so the name never disappears (a client would see "no
    /// daemon") and a client never lands on an instance nobody waits on. `spare` is asked once a
    /// client is connected: if it says no, no replacement is made, the pipe is busy for everybody
    /// else until the next call (the caller holds this client until it can serve it).
    ///
    /// A client that connected and left before the server got to it (`ERROR_NO_DATA`,
    /// `ERROR_BROKEN_PIPE`, `ERROR_PIPE_NOT_CONNECTED`) only costs that instance: it is closed
    /// and the wait goes on. An unknown error is reported, not retried; `Err`: an instance
    /// cannot be created.
    pub fn accept_until(&mut self, stop: &Stop, spare: &dyn Fn() -> bool) -> io::Result<Accept> {
        loop {
            if self.next.is_none() {
                self.next = Some(self.create(false)?);
            }
            let pipe = self.next.as_mut().expect("listener has an instance");
            pipe.abort = stop.0;
            let connected = connect_instance(pipe);
            pipe.abort = null_mut();
            if matches!(&connected, Err(e) if e.kind() == io::ErrorKind::Interrupted) {
                return Ok(Accept::Stopped);
            }
            let pipe = self.next.take().expect("listener has an instance");
            // A client that did not make it takes no place.
            if connected.is_err() || spare() {
                self.next = Some(self.create(false)?);
            }
            match connected {
                Ok(()) => return Ok(Accept::Client(pipe)),
                Err(e) if client_gone(&e) => drop(pipe),
                Err(e) => return Ok(Accept::Failed(e)),
            }
        }
    }
}

/// The client went away before or while it was being served.
pub fn client_gone(e: &io::Error) -> bool {
    e.kind() == io::ErrorKind::BrokenPipe
        || matches!(
            e.raw_os_error().map(|c| c as u32),
            Some(ERROR_NO_DATA | ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED)
        )
}

/// Waits, without a deadline, until a client is connected to this server instance.
fn connect_instance(pipe: &mut Pipe) -> io::Result<()> {
    pipe.deadline = None;
    let mut ov = pipe.overlapped();
    let started = unsafe { ConnectNamedPipe(pipe.handle, &mut ov) };
    if started == 0 && unsafe { GetLastError() } == ERROR_PIPE_CONNECTED {
        // The client connected between create and connect: nothing to wait for.
        return Ok(());
    }
    pipe.finish(started, &mut ov).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `GHORC_PIPE` naming a file is no pipe: nothing is opened for writing.
    #[test]
    fn a_regular_file_is_no_pipe() {
        let file = std::env::temp_dir().join(format!("ghorc-pipe-file-{}", std::process::id()));
        std::fs::write(&file, "ORIGINAL").unwrap();
        let r = connect(&file.to_string_lossy(), Duration::from_millis(10));
        let _ = std::fs::remove_file(&file);
        assert_eq!(r.err().map(|e| e.kind()), Some(io::ErrorKind::NotFound));
    }
}
