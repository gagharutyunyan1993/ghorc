//! The program file of a run (`docs/v2/protocol.md` 4.14, 5.1): only an `.exe` by the name the
//! file system gives it, and, for a command of the list of allowed ones, held against writes,
//! matched by hash and by identity with the image of the process.

use std::fs::{File, OpenOptions};
use std::io::{self, Read};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::Path;

use windows_sys::Win32::Foundation::{ERROR_CANT_ACCESS_FILE, HANDLE};
use windows_sys::Win32::Security::Cryptography::{
    BCRYPT_HASH_HANDLE, BCRYPT_SHA256_ALG_HANDLE, BCryptCreateHash, BCryptDestroyHash,
    BCryptFinishHash, BCryptHashData,
};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, FILE_SHARE_READ, GetFileInformationByHandle,
    GetFinalPathNameByHandleW, VOLUME_NAME_NONE,
};

/// `StartError::message` of a listed program that is not the listed file any more.
pub const NOT_LISTED: &str = "the program is not the file that was approved";

struct Hash(BCRYPT_HASH_HANDLE);

impl Drop for Hash {
    fn drop(&mut self) {
        // SAFETY: a hash object made by `BCryptCreateHash`, destroyed once.
        unsafe { BCryptDestroyHash(self.0) };
    }
}

fn ok(status: i32) -> io::Result<()> {
    match status {
        0 => Ok(()),
        s => Err(io::Error::other(format!("BCrypt failed: {s:#x}"))),
    }
}

/// SHA-256 in hex of everything `from` gives, read in pieces.
pub fn sha256(mut from: impl Read) -> io::Result<String> {
    let mut handle: BCRYPT_HASH_HANDLE = std::ptr::null_mut();
    // SAFETY: the out pointer lives; no hash object buffer and no secret are given.
    ok(unsafe {
        BCryptCreateHash(
            BCRYPT_SHA256_ALG_HANDLE,
            &mut handle,
            std::ptr::null_mut(),
            0,
            std::ptr::null(),
            0,
            0,
        )
    })?;
    let hash = Hash(handle);
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = match from.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        // SAFETY: `n` bytes of `buf` were just written; `n` fits in u32.
        ok(unsafe { BCryptHashData(hash.0, buf.as_ptr(), n as u32, 0) })?;
    }
    let mut out = [0u8; 32];
    // SAFETY: the output buffer is given with its own length.
    ok(unsafe { BCryptFinishHash(hash.0, out.as_mut_ptr(), out.len() as u32, 0) })?;
    Ok(out.iter().map(|b| format!("{b:02x}")).collect())
}

/// Whether `path` reads as the file it opens: no stream (`::$DATA`) and no dot or space at
/// the end, which Windows drops.
fn plain_name(path: &Path) -> bool {
    let path = path.to_string_lossy();
    let rest = path.strip_prefix(r"\\?\").unwrap_or(&path);
    let after_drive = match rest.as_bytes() {
        [d, b':', ..] if d.is_ascii_alphabetic() => &rest[2..],
        _ => rest,
    };
    !after_drive.contains(':') && !path.ends_with(['.', ' '])
}

fn is_exe(name: &Path) -> bool {
    name.extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
}

/// The name the file system gives the open file, without its volume.
fn final_name(file: &File) -> io::Result<String> {
    let mut buf = vec![0u16; 32 * 1024];
    // SAFETY: a valid handle and a buffer given with its own length.
    let n = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle() as HANDLE,
            buf.as_mut_ptr(),
            buf.len() as u32,
            VOLUME_NAME_NONE,
        )
    } as usize;
    match n {
        0 => Err(io::Error::last_os_error()),
        n if n >= buf.len() => Err(io::Error::other("the name of the file is too long")),
        n => Ok(String::from_utf16_lossy(&buf[..n])),
    }
}

fn named_exe(path: &Path, file: &File) -> bool {
    plain_name(path) && final_name(file).is_ok_and(|n| is_exe(Path::new(&n)))
}

/// Whether `path` is an `.exe`, as written and as the file system names it. A file that cannot
/// be opened at all (an app execution alias) is judged by its name as written.
pub(super) fn is_program(path: &Path) -> bool {
    // No access asked: only the name is read.
    match OpenOptions::new().access_mode(0).open(path) {
        Ok(file) => named_exe(path, &file),
        Err(e) if e.raw_os_error() == Some(ERROR_CANT_ACCESS_FILE as i32) => {
            plain_name(path) && is_exe(path)
        }
        Err(_) => false,
    }
}

/// Volume and file index: one file on this machine.
fn identity(file: &File) -> io::Result<(u32, u64)> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: a valid handle and out-pointer.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    Ok((info.dwVolumeSerialNumber, index))
}

/// A program file that nobody can write, rename or delete while this lives.
pub(super) struct Held(File);

impl Held {
    /// The file at `path`, if it is an `.exe` whose SHA-256 is `hash`.
    pub(super) fn open(path: &Path, hash: &str) -> Option<Held> {
        let file = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(path)
            .ok()?;
        let listed = named_exe(path, &file) && sha256(&file).is_ok_and(|h| h == hash);
        listed.then_some(Held(file))
    }

    /// Whether the file at `image` is this very file.
    pub(super) fn is(&self, image: &Path) -> bool {
        let other = OpenOptions::new().access_mode(0).open(image);
        match (identity(&self.0), other.and_then(|f| identity(&f))) {
            (Ok(mine), Ok(theirs)) => mine == theirs,
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::proto::{EffectiveLimits, Outcome};
    use crate::run::{self, Hooks, Spec, build_env};

    /// A folder with a copy of `cmd.exe` as `tool.exe`, and the hash of it.
    fn tool(name: &str) -> (PathBuf, PathBuf, String) {
        let dir = std::env::temp_dir().join(format!("ghorc-held-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("tool.exe");
        let system = std::env::var("SystemRoot").unwrap();
        std::fs::copy(Path::new(&system).join(r"System32\cmd.exe"), &exe).unwrap();
        let hash = sha256(File::open(&exe).unwrap()).unwrap();
        (dir, exe, hash)
    }

    fn spec(dir: &Path, exe: &Path) -> Spec {
        let daemon: Vec<(String, String)> = std::env::vars().collect();
        Spec {
            cmd: vec![
                exe.display().to_string(),
                "/c".into(),
                "exit".into(),
                "0".into(),
            ],
            cwd: dir.to_path_buf(),
            stdin: None,
            env: build_env(None, "p", "held", &daemon),
            limits: EffectiveLimits {
                memory_mib: 256,
                cpu_max_percent: 50,
                processes_warn: 16,
                processes_max: 32,
                log_max_bytes: 4096,
            },
            timeout_s: 60,
            stdout_log: dir.join("out.log"),
            stderr_log: dir.join("err.log"),
        }
    }

    #[test]
    fn sha256_of_a_known_input() {
        let want = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert_eq!(sha256(&b"abc"[..]).unwrap(), want);
    }

    #[test]
    fn a_held_program_cannot_be_written_or_removed_and_is_that_one_file() {
        let (dir, exe, hash) = tool("write");
        let held = Held::open(&exe, &hash).expect("the listed file");
        let write = OpenOptions::new().write(true).open(&exe).unwrap_err();
        assert_eq!(write.raw_os_error(), Some(32), "sharing violation");
        assert!(std::fs::remove_file(&exe).is_err());
        assert!(std::fs::rename(&exe, dir.join("moved.exe")).is_err());
        assert!(held.is(&exe));
        let twin = dir.join("twin.exe");
        std::fs::copy(&exe, &twin).unwrap();
        assert!(!held.is(&twin), "the same bytes, another file");
        drop(held);
        OpenOptions::new().write(true).open(&exe).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_program_that_changed_after_it_was_listed_does_not_start() {
        let (dir, exe, hash) = tool("swap");
        let spec = spec(&dir, &exe);
        let run = run::start_pinned(&spec, &hash, Hooks::default()).expect("the listed file");
        assert_eq!(run.wait().outcome, Some(Outcome::Succeeded));
        // Swapped between the queue and the start: one byte more.
        let mut data = std::fs::read(&exe).unwrap();
        data.push(0);
        std::fs::write(&exe, &data).unwrap();
        let Err(e) = run::start_pinned(&spec, &hash, Hooks::default()) else {
            panic!("a changed program started");
        };
        assert_eq!(e.message, NOT_LISTED);
        std::fs::remove_file(&exe).unwrap();
        let Err(e) = run::start_pinned(&spec, &hash, Hooks::default()) else {
            panic!("a missing program started");
        };
        assert_eq!(e.message, NOT_LISTED);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
