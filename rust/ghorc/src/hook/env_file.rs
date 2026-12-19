//! At `SessionStart`: the directory of the running `ghorc` goes into the PATH of the session's Bash
//! commands through `CLAUDE_ENV_FILE`, so `ghorc report` works without the plugin's `bin/` there.

use std::io::Write;
use std::path::Path;

use crate::daemon::check::{now_ms, rfc3339};

/// The line for `dir` in Git Bash form (`C:\A` -> `/c/A`); `None` for a name that would not stay
/// plain text between double quotes, and for one that would not be one absolute entry of PATH.
/// `win`: a drive letter is one.
fn path_line(dir: &str, win: bool) -> Option<String> {
    let dir = match dir.strip_prefix(r"\\?\UNC\") {
        Some(share) => format!(r"\\{share}"),
        None => dir.strip_prefix(r"\\?\").unwrap_or(dir).to_string(),
    };
    if dir.contains(['"', '$', '`', '\n']) {
        return None;
    }
    let dir = dir.replace('\\', "/");
    let dir = match dir.as_bytes() {
        [drive, b':', ..] if win && drive.is_ascii_alphabetic() => {
            format!("/{}{}", drive.to_ascii_lowercase() as char, &dir[2..])
        }
        _ => dir,
    };
    // A relative entry, also one cut off by `:`, is looked up in the directory of the command.
    (dir.starts_with('/') && !dir.contains(':')).then(|| format!("export PATH=\"{dir}:$PATH\""))
}

/// Appends the line for the directory of `exe` to `env_file`, once. Never fails the hook: a name
/// that cannot be written goes to `<tmp>/hook.log`, a write error is dropped.
pub(super) fn add(env_file: &Path, exe: &Path, tmp: &Path) {
    let Some(dir) = exe.parent() else {
        return;
    };
    let Some(line) = dir.to_str().and_then(|d| path_line(d, super::paths::WIN)) else {
        let said = format!(
            "{} ghorc-path not added to PATH: {dir:?}\n",
            rfc3339(now_ms())
        );
        let _ = super::append_capped(&tmp.join("hook.log"), &said, super::DENIAL_CAP);
        return;
    };
    // other hooks write here too: their lines stay
    let old = std::fs::read(env_file).unwrap_or_default();
    let mut lines = old.split(|&b| b == b'\n');
    if lines.any(|l| l.strip_suffix(b"\r").unwrap_or(l) == line.as_bytes()) {
        return;
    }
    let gap = if old.is_empty() || old.ends_with(b"\n") {
        ""
    } else {
        "\n"
    };
    let opened = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(env_file);
    if let Ok(mut f) = opened {
        let _ = f.write_all(format!("{gap}{line}\n").as_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ghorc-envfile-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn a_windows_directory_in_git_bash_form() {
        assert_eq!(
            path_line(r"C:\Users\X Y\ghorc-app", true).as_deref(),
            Some("export PATH=\"/c/Users/X Y/ghorc-app:$PATH\"")
        );
        assert_eq!(
            path_line(r"\\?\D:\it's\bin", true).as_deref(),
            Some("export PATH=\"/d/it's/bin:$PATH\"")
        );
        assert_eq!(
            path_line(r"\\srv\share\bin", true).as_deref(),
            Some("export PATH=\"//srv/share/bin:$PATH\"")
        );
    }

    #[test]
    fn a_verbatim_share_is_a_share() {
        assert_eq!(
            path_line(r"\\?\UNC\srv\share\x", true).as_deref(),
            Some("export PATH=\"//srv/share/x:$PATH\"")
        );
    }

    #[test]
    fn a_relative_directory_is_not_written_but_logged() {
        let d = scratch("relative");
        let file = d.join("env.sh");
        for name in ["bin", r"a\bin", r"\\?\Volume{0}\bin", ""] {
            assert_eq!(path_line(name, true), None, "{name:?}");
        }
        add(&file, Path::new("rel/ghorc.exe"), &d);
        assert!(!file.exists());
        let log = std::fs::read_to_string(d.join("hook.log")).unwrap();
        assert!(log.contains("ghorc-path not added to PATH"), "{log}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_colon_that_would_split_path_is_not_written() {
        assert_eq!(path_line(r"C:\a:b", true), None);
        assert_eq!(path_line(r"\\srv\share\a:b", true), None);
        // no drive letters there
        assert_eq!(path_line("/opt/a:b", false), None);
        assert_eq!(path_line("C:/x", false), None);
        assert_eq!(
            path_line("/opt/ghorc", false).as_deref(),
            Some("export PATH=\"/opt/ghorc:$PATH\"")
        );
    }

    #[test]
    fn appended_once_and_other_lines_stay() {
        let d = scratch("once");
        let file = d.join("env.sh");
        let exe = Path::new("C:/Users/X Y/ghorc-app/ghorc.exe");
        let line = "export PATH=\"/c/Users/X Y/ghorc-app:$PATH\"";
        // another hook's line, without a newline at the end
        std::fs::write(&file, "export A=1").unwrap();
        add(&file, exe, &d);
        add(&file, exe, &d);
        let text = std::fs::read_to_string(&file).unwrap();
        assert_eq!(text, format!("export A=1\n{line}\n"));
        let crlf = format!("{line}\r\nexport B=2\r\n");
        std::fs::write(&file, &crlf).unwrap();
        add(&file, exe, &d);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), crlf);
        // no file yet
        let new = d.join("new.sh");
        add(&new, exe, &d);
        assert_eq!(std::fs::read_to_string(&new).unwrap(), format!("{line}\n"));
        // a file that cannot be written (a directory) is left alone, silently
        add(&d, exe, &d);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_dangerous_name_is_not_written_but_logged() {
        let d = scratch("danger");
        let file = d.join("env.sh");
        for name in ["a\"b", "a$b", "a`b", "a\nb"] {
            assert_eq!(path_line(&format!(r"C:\{name}"), true), None, "{name:?}");
            add(&file, &Path::new("C:/x").join(name).join("ghorc.exe"), &d);
            assert!(!file.exists(), "{name:?}");
        }
        let log = std::fs::read_to_string(d.join("hook.log")).unwrap();
        assert_eq!(log.lines().count(), 4, "{log}");
        assert!(log.contains("ghorc-path not added to PATH"), "{log}");
        let _ = std::fs::remove_dir_all(&d);
    }
}
