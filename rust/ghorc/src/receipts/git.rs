//! The two sets of changed files `receipt check` judges, asked of git: what the commit changes
//! since it left the base, and what the base changed since then. Git is run directly, with no
//! shell, with plumbing commands only, and nothing of the checkout runs or is read as config:
//! hooks, the file-system monitor, replace refs, external diffs, textconv and transports are off,
//! and a `git.exe` that lies inside the checkout is refused.

use std::collections::BTreeSet;
use std::io::Read;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

/// The time one git command has; a loaded machine starts a process in seconds.
const TIMEOUT: Duration = Duration::from_secs(60);
/// The most one git command may print: about a hundred thousand paths.
const OUTPUT_MAX: usize = 8 << 20;
/// A history with more merge bases than this is not judged.
const BASES_MAX: usize = 8;
/// The mode of a gitlink in a tree.
const GITLINK: &str = "160000";

/// Paths relative to the root of the repository, in the order of their names.
#[derive(Debug, PartialEq)]
pub struct Changes {
    /// Changed between a merge base and the commit; empty: the commit is in the base.
    pub own: Vec<String>,
    /// Those of `own` that are a submodule (a gitlink) before or after: what changed inside one
    /// is not listed here.
    pub submodules: Vec<String>,
    /// Changed between a merge base and the base.
    pub base: Vec<String>,
}

/// The parts of `p` in lower case, as written (nothing is followed).
fn parts(p: &Path) -> Vec<String> {
    let text = p.to_string_lossy().to_lowercase();
    let text = text.strip_prefix(r"\\?\").unwrap_or(&text);
    Path::new(text)
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect()
}

/// Whether `file` lies below `dir`, as written or where the links of either lead.
fn inside(file: &Path, dir: &Path) -> bool {
    let real = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    let under = |f: &Path, d: &Path| parts(f).starts_with(&parts(d));
    under(file, dir) || under(&real(file), &real(dir))
}

/// The work tree `dir` is in: the nearest folder upwards that holds `.git`, else `dir`.
fn work_tree(dir: &Path) -> PathBuf {
    let top = dir.ancestors().find(|a| a.join(".git").exists());
    top.unwrap_or(dir).to_path_buf()
}

/// `git.exe` of `path_var` (the `PATH` of this process); never one of the checkout.
fn find_git(repo: &Path, path_var: &std::ffi::OsStr) -> Result<PathBuf, String> {
    let tree = work_tree(repo);
    let found = std::env::split_paths(path_var)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("git.exe"))
        .find(|file| file.is_file())
        .ok_or("git.exe is not on PATH")?;
    if inside(&found, &tree) {
        return Err(format!(
            "{} lies inside the checkout: it is not run",
            found.display()
        ));
    }
    Ok(found)
}

/// The first `OUTPUT_MAX + 1` bytes of `from`, on a thread: a command that hangs, or a child of
/// it that keeps the pipe, holds nobody.
fn reader(from: impl Read + Send + 'static) -> mpsc::Receiver<std::io::Result<Vec<u8>>> {
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let read = from.take(OUTPUT_MAX as u64 + 1).read_to_end(&mut bytes);
        let _ = send.send(read.map(|_| bytes));
    });
    receive
}

struct Git {
    program: PathBuf,
    repo: PathBuf,
}

/// The exit code and the output of one command.
struct Said {
    code: i32,
    out: Vec<u8>,
    err: String,
}

impl Git {
    fn command(&self, args: &[&str]) -> Command {
        let mut c = Command::new(&self.program);
        // Not the checkout as the current directory: `-C` moves there once git is loaded.
        c.current_dir(crate::elev::system_root().join("System32"));
        c.args(["--no-replace-objects"]);
        for setting in [
            "core.fsmonitor=false",
            "core.hooksPath=NUL",
            // A partial clone would fetch a missing object, by a command of its config.
            "protocol.allow=never",
        ] {
            c.args(["-c", setting]);
        }
        c.arg("-C").arg(&self.repo).args(args);
        for (name, _) in std::env::vars_os() {
            if name
                .to_string_lossy()
                .to_ascii_uppercase()
                .starts_with("GIT_")
            {
                c.env_remove(name);
            }
        }
        c.env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0");
        c.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW);
        c
    }

    fn run(&self, args: &[&str]) -> Result<Said, String> {
        let mut child = (self.command(args).spawn())
            .map_err(|e| format!("{} cannot be started: {e}", self.program.display()))?;
        let said = finish(&mut child);
        if said.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        said.map_err(|why| format!("git {}: {why}", args[0]))
    }

    /// The commit `name` stands for.
    fn commit(&self, name: &str) -> Result<String, String> {
        let spec = format!("{name}^{{commit}}");
        let args = [
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            &spec,
        ];
        let said = self.run(&args)?;
        let hex = String::from_utf8_lossy(&said.out).trim().to_string();
        if said.code != 0 || hex.is_empty() {
            let why = if said.err.is_empty() {
                "no such commit here".to_string()
            } else {
                said.err
            };
            return Err(format!("{name}: {why}"));
        }
        Ok(hex)
    }

    /// The files that differ between two commits; a rename is both of its names. Those that are
    /// a gitlink on either side go into `links` too.
    fn changed(
        &self,
        from: &str,
        to: &str,
        into: &mut BTreeSet<String>,
        links: &mut BTreeSet<String>,
    ) -> Result<(), String> {
        let args = [
            "diff-tree",
            "-r",
            "-z",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--ignore-submodules=none",
            from,
            to,
            "--",
        ];
        let said = self.run(&args)?;
        if said.code != 0 {
            return Err(format!("git diff-tree: {}", said.err));
        }
        // `:<mode> <mode> <object> <object> <status>` and the name, each ended by a zero.
        let mut fields = said.out.split(|&b| b == 0).filter(|n| !n.is_empty());
        while let Some(meta) = fields.next() {
            let meta = std::str::from_utf8(meta).ok();
            let modes = meta.and_then(|m| m.strip_prefix(':'));
            let (Some(modes), Some(name)) = (modes, fields.next()) else {
                return Err("git diff-tree: an answer that cannot be read".into());
            };
            let name = std::str::from_utf8(name).map_err(|_| "a file name that is not UTF-8")?;
            if modes.split(' ').take(2).any(|mode| mode == GITLINK) {
                links.insert(name.to_string());
            }
            into.insert(name.to_string());
        }
        Ok(())
    }
}

/// Waits for `child` and takes what it printed, within `TIMEOUT` and `OUTPUT_MAX`.
fn finish(child: &mut Child) -> Result<Said, String> {
    let end = Instant::now() + TIMEOUT;
    let out = reader(child.stdout.take().ok_or("no stdout")?);
    let err = reader(child.stderr.take().ok_or("no stderr")?);
    let take = |from: mpsc::Receiver<std::io::Result<Vec<u8>>>| {
        from.recv_timeout(end.saturating_duration_since(Instant::now()))
            .map_err(|_| format!("no answer in {} s", TIMEOUT.as_secs()))?
            .map_err(|e| e.to_string())
    };
    let out = take(out)?;
    if out.len() > OUTPUT_MAX {
        return Err(format!("over {OUTPUT_MAX} bytes of output"));
    }
    let err = take(err)?;
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if Instant::now() >= end {
            return Err(format!("no end in {} s", TIMEOUT.as_secs()));
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    let err = String::from_utf8_lossy(&err);
    Ok(Said {
        code: status.code().unwrap_or(-1),
        out,
        err: err.lines().next().unwrap_or_default().to_string(),
    })
}

/// What `sha` and `base` changed since they parted, in the repository of `repo`.
pub fn changes(repo: &Path, sha: &str, base: &str) -> Result<Changes, String> {
    if !repo.is_dir() {
        return Err(format!("{} is not a directory", repo.display()));
    }
    let repo = std::path::absolute(repo).map_err(|e| e.to_string())?;
    let path = std::env::var_os("PATH").unwrap_or_default();
    let git = Git {
        program: find_git(&repo, &path)?,
        repo,
    };
    let (sha, base) = (git.commit(sha)?, git.commit(base)?);
    let said = git.run(&["merge-base", "--all", &sha, &base])?;
    let bases = String::from_utf8_lossy(&said.out);
    let bases: Vec<&str> = bases.split_whitespace().collect();
    if said.code != 0 || bases.is_empty() {
        return Err(format!(
            "no merge base of the commit and the base (a shallow clone?) {}",
            said.err
        ));
    }
    if bases.len() > BASES_MAX {
        return Err(format!("over {BASES_MAX} merge bases"));
    }
    let (mut own, mut of_base) = (BTreeSet::new(), BTreeSet::new());
    let (mut links, mut of_base_links) = (BTreeSet::new(), BTreeSet::new());
    for from in bases {
        git.changed(from, &sha, &mut own, &mut links)?;
        // A gitlink of the base is in `of_base` as every path is.
        git.changed(from, &base, &mut of_base, &mut of_base_links)?;
    }
    Ok(Changes {
        own: own.into_iter().collect(),
        submodules: links.into_iter().collect(),
        base: of_base.into_iter().collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_git_of_the_checkout_is_refused_and_a_relative_entry_is_not_searched() {
        let base = std::env::temp_dir().join(format!("ghorc-findgit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (repo, other) = (base.join("repo"), base.join("other"));
        for dir in [&repo.join(".git"), &repo.join("tools"), &other] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(repo.join("tools").join("git.exe"), b"MZ").unwrap();
        std::fs::write(other.join("git.exe"), b"MZ").unwrap();
        let path = |dirs: &[&Path]| std::env::join_paths(dirs).unwrap();
        let ask = |dirs: &[&Path]| find_git(&repo, &path(dirs));
        assert_eq!(ask(&[&other]), Ok(other.join("git.exe")));
        let e = ask(&[&repo.join("tools"), &other]).unwrap_err();
        assert!(e.contains("inside the checkout"), "{e}");
        // `--repo` a folder of the checkout: the whole work tree is the checkout.
        let e = find_git(&repo.join("tools"), &path(&[&repo.join("tools")])).unwrap_err();
        assert!(e.contains("inside the checkout"), "{e}");
        // Through a junction from outside into the checkout.
        let link = base.join("link");
        let cmd = crate::elev::system_root().join(r"System32\cmd.exe");
        let made = Command::new(cmd)
            .args(["/c", "mklink", "/J"])
            .arg(&link)
            .arg(repo.join("tools"))
            .output()
            .unwrap();
        assert!(made.status.success(), "{made:?}");
        assert!(ask(&[&link]).is_err());
        assert_eq!(
            ask(&[Path::new("tools"), &other]),
            Ok(other.join("git.exe"))
        );
        assert!(ask(&[]).is_err());
        let _ = std::fs::remove_dir(&link);
        let _ = std::fs::remove_dir_all(&base);
    }
}
