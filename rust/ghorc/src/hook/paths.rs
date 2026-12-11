//! Paths as P1 and P2 read them: the port of the path part of `confine.cjs` (99-253) and of
//! `canonPath` (`root.cjs:62-81`). A path is a string, as in 1.1.x: the texts quote it as resolved,
//! and on Windows the canonical form is lower case with backslashes. Links, junctions, 8.3 names
//! and `\\?\` are resolved by the file system; `..` is read twice (lexically and from the real
//! directory, as the kernel does). A network path is read as text unless a root is one (`unc_fs`).

use std::io::ErrorKind;
use std::path::Path;

pub const WIN: bool = cfg!(windows);
/// A canonical path that is inside no root (a segment the OS reads differently from the text).
pub const INVALID: &str = "\0invalid";
const SEP: char = if WIN { '\\' } else { '/' };

/// A path the file system could not answer for (not "no such file"): P1 cannot judge it.
#[derive(Debug)]
pub struct CanonError(pub String);

pub fn lower(s: &str) -> String {
    if WIN { s.to_lowercase() } else { s.to_string() }
}

fn is_sep(c: char) -> bool {
    c == '/' || (WIN && c == '\\')
}

/// The root of an absolute (or rooted) path as `path.parse(p).root` gives it: `C:\`, `\\host\share\`,
/// `\`, `/`, or `C:` for a drive-relative one; empty for a relative path.
pub fn root_of(p: &str) -> &str {
    let b = p.as_bytes();
    if !WIN {
        return if p.starts_with('/') { "/" } else { "" };
    }
    let sep = |i: usize| b.get(i).is_some_and(|c| *c == b'\\' || *c == b'/');
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        return if sep(2) { &p[..3] } else { &p[..2] };
    }
    if sep(0) && sep(1) {
        // \\host\share\ (or \\?\X: and \\.\X: devices, read the same way)
        let mut seps = 0;
        let mut i = 2;
        while i < b.len() {
            if sep(i) {
                seps += 1;
                if seps == 2 {
                    return &p[..=i];
                }
                while sep(i + 1) {
                    i += 1;
                }
            }
            i += 1;
        }
        return p;
    }
    if sep(0) { &p[..1] } else { "" }
}

pub fn is_absolute(p: &str) -> bool {
    if WIN {
        let r = root_of(p);
        !r.is_empty() && (r.ends_with(['\\', '/']) || r.len() > 3)
    } else {
        p.starts_with('/')
    }
}

/// Folds `.` and `..` (never above the root) and doubled separators; Windows separators become `\`.
fn normalize(p: &str) -> String {
    let root = root_of(p);
    let mut root_s = root.to_string();
    if WIN {
        root_s = root_s.replace('/', "\\");
        if root_s.starts_with("\\\\") && !root_s.ends_with('\\') {
            root_s.push('\\');
        }
    }
    let mut parts: Vec<&str> = Vec::new();
    for seg in p[root.len()..].split(is_sep) {
        match seg {
            "" | "." => {}
            ".." => {
                if parts.pop().is_none() && root.is_empty() {
                    parts.push("..");
                }
            }
            s => parts.push(s),
        }
    }
    let body = parts.join(if WIN { "\\" } else { "/" });
    if root_s.is_empty() && body.is_empty() {
        ".".into()
    } else {
        root_s + &body
    }
}

/// `path.resolve(base, p)` of Node for the platform. `base` is absolute.
pub fn resolve(base: &str, p: &str) -> String {
    if p.is_empty() {
        return normalize(base);
    }
    if !WIN {
        return normalize(&if p.starts_with('/') {
            p.to_string()
        } else {
            format!("{base}/{p}")
        });
    }
    let r = root_of(p);
    if r.len() == 1 {
        // \x: the root of the working directory's drive
        let br = root_of(base).trim_end_matches(['\\', '/']);
        return normalize(&format!("{br}{p}"));
    }
    if is_absolute(p) {
        return normalize(p);
    }
    if r.len() == 2 {
        // drive-relative C:x: the working directory when it is on that drive, else the drive root
        let rest = &p[2..];
        return if base.len() >= 2 && base[..2].eq_ignore_ascii_case(r) {
            normalize(&format!("{base}\\{rest}"))
        } else {
            normalize(&format!("{r}\\{rest}"))
        };
    }
    if !r.is_empty() {
        // \x: the root of the working directory's drive
        let br = root_of(base).trim_end_matches(['\\', '/']);
        return normalize(&format!("{br}{p}"));
    }
    normalize(&format!("{base}\\{p}"))
}

pub fn dirname(p: &str) -> String {
    let root = root_of(p);
    let rest = p[root.len()..].trim_end_matches(is_sep);
    match rest.rfind(is_sep) {
        Some(i) => format!("{root}{}", &rest[..i]),
        None if root.is_empty() => ".".into(),
        None => root.to_string(),
    }
}

pub fn join(a: &str, b: &str) -> String {
    normalize(&format!("{a}{SEP}{b}"))
}

/// A Windows path segment as the OS reads it: trailing dots and blanks dropped; `None` when nothing
/// sensible is left (`...`, `.. `), so such a path is never taken for an inside one.
pub fn win_segment(seg: &str) -> Option<&str> {
    let s = seg.trim_end_matches(['.', ' ']);
    (!matches!(s, "" | "." | "..")).then_some(s)
}

fn strip_device(p: &str) -> &str {
    let b = p.as_bytes();
    if b.len() >= 4
        && b[0] == b'\\'
        && b[1] == b'\\'
        && (b[2] == b'?' || b[2] == b'.')
        && b[3] == b'\\'
    {
        &p[4..]
    } else {
        p
    }
}

fn strip_drive(p: &str) -> &str {
    let b = p.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        &p[2..]
    } else {
        p
    }
}

/// Windows only: a `:` after the drive (an NTFS stream: `.mcp.json::$DATA` is the file itself).
pub fn stream_name(p: &str) -> bool {
    WIN && strip_drive(strip_device(p)).contains(':')
}

/// Windows only: a network or device path (`\\host\share`, `//host/share`, `\\?\UNC\...`), not the
/// local device forms `\\?\C:\` and `\\.\C:\`. Such a path is not looked up (the host lookup takes seconds).
pub fn unc_text(p: &str) -> bool {
    if !WIN {
        return false;
    }
    let b = p.as_bytes();
    let s = |i: usize| b.get(i).is_some_and(|c| *c == b'\\' || *c == b'/');
    if !(s(0) && s(1)) {
        return false;
    }
    let local = b.get(2).is_some_and(|c| *c == b'?' || *c == b'.')
        && s(3)
        && b.get(4).is_some_and(u8::is_ascii_alphabetic)
        && b.get(5) == Some(&b':');
    !local
}

/// The real path (`fs.realpathSync.native`): links and junctions followed, long names, no `\\?\`.
/// `Ok(None)` when it does not exist (or cannot, a bad name); `Err` for any other failure.
pub fn real(p: &str) -> Result<Option<String>, CanonError> {
    match std::fs::canonicalize(p) {
        Ok(r) => {
            let s = r.to_string_lossy().into_owned();
            Ok(Some(if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
                format!(r"\\{rest}")
            } else if let Some(rest) = s.strip_prefix(r"\\?\") {
                rest.to_string()
            } else {
                s
            }))
        }
        Err(e) if missing(&e) => Ok(None),
        Err(e) => Err(CanonError(format!("{p}: {e}"))),
    }
}

/// "Not there" for a walk up: no such file, a file in the place of a directory, a name the file
/// system cannot hold (Windows 123 ERROR_INVALID_NAME, 161 ERROR_BAD_PATHNAME, 67 bad network name).
fn missing(e: &std::io::Error) -> bool {
    matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
        || (WIN && matches!(e.raw_os_error(), Some(123 | 161 | 67 | 53 | 3)))
}

/// `canonPath`: the real path of the nearest existing ancestor with the rest appended; lower case on Windows.
pub fn canon_path(abs: &str) -> Result<String, CanonError> {
    let mut dir = abs.to_string();
    let mut tail: Vec<String> = Vec::new();
    let mut out = abs.to_string();
    for _ in 0..64 {
        if let Some(r) = real(&dir)? {
            out = tail.iter().fold(r, |acc, t| join(&acc, t));
            break;
        }
        let up = dirname(&dir);
        if up == dir {
            break;
        }
        let base = dir[up.len()..].trim_matches(is_sep).to_string();
        tail.insert(0, base);
        dir = up;
    }
    Ok(lower(&out))
}

/// Canonicalisation context of one judgment: `unc_fs` set when a root itself is a network path.
#[derive(Default, Clone, Copy)]
pub struct Canon {
    pub unc_fs: bool,
}

impl Canon {
    fn text_only(&self, p: &str) -> bool {
        !self.unc_fs && unc_text(p)
    }

    /// `canonAny`: one lexical reading of `p` against `cwd` (`..` folded), links resolved, lower
    /// case on Windows; a segment the OS reads differently from the text makes it [`INVALID`].
    pub fn any(&self, p: &str, cwd: &str) -> Result<String, CanonError> {
        let mut s = p;
        if WIN {
            let d = strip_device(p);
            let b = d.as_bytes();
            if d.len() != p.len() && b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
                s = d;
            }
        }
        let abs = resolve(cwd, s);
        if self.text_only(&abs) {
            return Ok(lower(&abs));
        }
        if WIN {
            let root = root_of(&abs);
            let rest = &abs[root.len()..];
            if !rest.is_empty() {
                let mut parts = Vec::new();
                for seg in rest.split('\\') {
                    match win_segment(seg) {
                        Some(w) => parts.push(w),
                        None => return Ok(INVALID.into()),
                    }
                }
                return canon_path(&format!("{root}{}", parts.join("\\")));
            }
        }
        canon_path(&abs)
    }

    /// `physicalCanon`: the reading of a path with `..` where each `..` steps back from the REAL
    /// directory a link points at, walked segment by segment.
    pub fn physical(&self, p: &str, cwd: &str) -> Result<String, CanonError> {
        let s = if is_absolute(p) {
            p.to_string()
        } else {
            format!("{cwd}{SEP}{p}")
        };
        let root = root_of(&s).to_string();
        let rest = s[root.len()..].to_string();
        let step = |p: &str| -> Result<Option<String>, CanonError> {
            if self.text_only(p) { Ok(None) } else { real(p) }
        };
        let mut cur = step(&root)?.unwrap_or_else(|| normalize(&root));
        if self.text_only(&cur) {
            return Ok(INVALID.into());
        }
        for seg in rest.split(is_sep) {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." {
                cur = dirname(&cur);
                continue;
            }
            let name = if WIN {
                match win_segment(seg) {
                    Some(n) => n,
                    None => return Ok(INVALID.into()),
                }
            } else {
                seg
            };
            let next = join(&cur, name);
            cur = step(&next)?.unwrap_or(next);
            if self.text_only(&cur) {
                return Ok(INVALID.into());
            }
        }
        Ok(lower(&cur))
    }

    /// The canonical readings of a path: the lexical one, and the physical one when the text has
    /// a `..` segment.
    pub fn readings(&self, p: &str, cwd: &str) -> Result<Vec<String>, CanonError> {
        let mut out = vec![self.any(p, cwd)?];
        if p.split(['\\', '/']).any(|s| s == "..") && !self.text_only(p) {
            out.push(self.physical(p, cwd)?);
        }
        Ok(out)
    }
}

/// `p` is `root` or below it; both canonical.
pub fn inside(p: &str, root: &str) -> bool {
    if p.is_empty() || root.is_empty() || p == INVALID || root == INVALID {
        return false;
    }
    let (a, b) = (lower(p), lower(root));
    if a == b {
        return true;
    }
    if b.ends_with(SEP) {
        a.starts_with(&b)
    } else {
        a.len() > b.len() && a.starts_with(&b) && a[b.len()..].starts_with(SEP)
    }
}

pub fn within(vars: &[String], roots: &[String]) -> bool {
    vars.iter().all(|v| roots.iter().any(|r| inside(v, r)))
}

/// A path that starts with one backslash or `~`, or (Windows) a drive-relative `C:x`: never inside.
pub fn never_inside(p: &str) -> bool {
    let b = p.as_bytes();
    (b.first() == Some(&b'\\') && b.get(1) != Some(&b'\\'))
        || p.starts_with('~')
        || (WIN
            && b.len() >= 2
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && !p[2..].starts_with(|c: char| c == '\\' || c == '/' || c.is_whitespace()))
}

/// Any segment `.git`, any case.
pub fn in_git_dir(list: &[String]) -> bool {
    list.iter()
        .any(|x| x.split(['\\', '/']).any(|s| s.eq_ignore_ascii_case(".git")))
}

/// The protected part of `.claude`, relative to the longest root `p` is inside: the last `.claude`
/// segment must be followed by `ghorc-out` or `worktrees`; `.mcp.json` anywhere.
pub fn in_protected_claude(p: &str, roots: &[String]) -> bool {
    let Some(best) = roots
        .iter()
        .filter(|r| inside(p, r))
        .max_by_key(|r| r.len())
    else {
        return false;
    };
    let rel: Vec<String> = p
        .get(best.len()..)
        .unwrap_or("")
        .split(['\\', '/'])
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase)
        .collect();
    if rel.iter().any(|s| s == ".mcp.json") {
        return true;
    }
    match rel.iter().rposition(|s| s == ".claude") {
        Some(i) => !matches!(
            rel.get(i + 1).map(String::as_str),
            Some("ghorc-out" | "worktrees")
        ),
        None => false,
    }
}

/// `fileURLToPath` for the `file:` values of a path field: `None` when it cannot be decoded (no
/// path, a host other than localhost, a bad escape, an encoded separator).
pub fn file_url_path(url: &str) -> Option<String> {
    let rest = &url[5..];
    let rest = rest.strip_prefix("//")?;
    let (host, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    let path = path.split(['?', '#']).next().unwrap_or("");
    let mut bytes = Vec::new();
    let pb = path.as_bytes();
    let mut i = 0;
    while i < pb.len() {
        if pb[i] == b'%' {
            let h = std::str::from_utf8(pb.get(i + 1..i + 3)?).ok()?;
            let v = u8::from_str_radix(h, 16).ok()?;
            if v == b'/' || (WIN && v == b'\\') {
                return None;
            }
            bytes.push(v);
            i += 3;
        } else {
            bytes.push(pb[i]);
            i += 1;
        }
    }
    let decoded = String::from_utf8(bytes).ok()?;
    if WIN {
        if !host.is_empty() && !host.eq_ignore_ascii_case("localhost") {
            return Some(format!(r"\\{host}{}", decoded.replace('/', "\\")));
        }
        let d = decoded.strip_prefix('/')?;
        let b = d.as_bytes();
        if b.len() < 2 || !b[0].is_ascii_alphabetic() || b[1] != b':' {
            return None;
        }
        Some(d.replace('/', "\\"))
    } else {
        if !host.is_empty() && host != "localhost" {
            return None;
        }
        (!decoded.is_empty()).then_some(decoded)
    }
}

/// The project root without git (`projectRoot`, `root.cjs:101-109`): the main checkout of a linked
/// worktree (its `.git` a file), else the nearest ancestor holding `.git`, else `cwd`.
pub fn project_root(cwd: &str) -> String {
    let all = super::config::ancestors(Path::new(cwd));
    let Some(last) = all.last() else {
        return cwd.to_string();
    };
    let dot_git = last.join(".git");
    if dot_git.is_file()
        && let Some(main) = super::config::common_root(&dot_git)
    {
        return main.to_string_lossy().into_owned();
    }
    if dot_git.exists() {
        return last.to_string_lossy().into_owned();
    }
    cwd.to_string()
}

/// Windows only: the word with every segment cut at its first `:` after the drive (the file the
/// OS opens for `.mcp.json:x`); `None` when nothing is cut.
pub fn colon_cut(w: &str) -> Option<String> {
    if !WIN {
        return None;
    }
    let dev = w.len() - strip_device(w).len();
    let head = dev + (strip_device(w).len() - strip_drive(strip_device(w)).len());
    let rest = &w[head..];
    if !rest.contains(':') {
        return None;
    }
    let mut out = String::new();
    let mut seg = String::new();
    let flush = |seg: &mut String, out: &mut String| {
        match seg.find(':') {
            Some(i) if i > 0 => out.push_str(&seg[..i]),
            _ => out.push_str(seg),
        }
        seg.clear();
    };
    for c in rest.chars() {
        if c == '\\' || c == '/' {
            flush(&mut seg, &mut out);
            out.push(c);
        } else {
            seg.push(c);
        }
    }
    flush(&mut seg, &mut out);
    (out != rest).then(|| format!("{}{out}", &w[..head]))
}

/// A secret name once the stream part is cut (`.env::$DATA`, `.env:x`).
pub fn colon_cut_secret(w: &str) -> bool {
    colon_cut(w).is_some_and(|c| super::secret::secret_name(&c))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn resolve_like_node() {
        if WIN {
            assert_eq!(resolve(r"C:\p", "a/../b"), r"C:\p\b");
            assert_eq!(resolve(r"C:\p", r"..\..\..\x"), r"C:\x");
            assert_eq!(resolve(r"C:\p", "D:/x/"), r"D:\x");
            assert_eq!(resolve(r"C:\p", r"\x"), r"C:\x");
            assert_eq!(resolve(r"C:\p", "c:x"), r"C:\p\x");
            assert_eq!(resolve(r"C:\p", r"\\h\s\x\..\y"), r"\\h\s\y");
            assert_eq!(dirname(r"C:\a\b"), r"C:\a");
            assert_eq!(dirname(r"C:\a"), r"C:\");
            assert_eq!(dirname(r"C:\"), r"C:\");
            assert!(unc_text(r"\\h\s") && unc_text("//h/s") && unc_text(r"\\?\UNC\h\s"));
            assert!(!unc_text(r"\\?\C:\x") && !unc_text(r"\\.\c:\x") && !unc_text(r"C:\x"));
            assert!(stream_name(r"C:\p\.mcp.json::$DATA") && stream_name(r"\\?\C:\a:b"));
            assert!(!stream_name(r"C:\p\a"));
            assert!(never_inside("c:x") && never_inside("C:") && !never_inside("C:/x"));
            assert_eq!(
                file_url_path("file:///C:/a%20b/c").as_deref(),
                Some(r"C:\a b\c")
            );
            assert_eq!(
                file_url_path("file://server/share/x").as_deref(),
                Some(r"\\server\share\x")
            );
        } else {
            assert_eq!(resolve("/p", "a/../b"), "/p/b");
            assert_eq!(resolve("/p", "../../../x"), "/x");
            assert_eq!(file_url_path("file:///a%20b").as_deref(), Some("/a b"));
        }
        assert_eq!(file_url_path("file://"), None);
        assert!(never_inside("~/x") && never_inside(r"\x") && !never_inside(r"\\h\s"));
    }

    #[test]
    fn segments_inside_and_protected() {
        assert_eq!(win_segment("a. ."), Some("a"));
        assert_eq!(win_segment("..."), None);
        assert_eq!(win_segment(".. "), None);
        let root = if WIN { r"c:\p" } else { "/p" };
        let s = |x: &str| format!("{root}{SEP}{x}");
        assert!(inside(root, root) && inside(&s("a"), root));
        assert!(!inside(&format!("{root}x"), root) && !inside(INVALID, root));
        assert!(in_git_dir(&[s(".GIT/config")]) && !in_git_dir(&[s(".gitignore")]));
        let roots = vec![root.to_string()];
        assert!(in_protected_claude(&s(".claude/settings.json"), &roots));
        assert!(!in_protected_claude(&s(".claude/ghorc-out/x"), &roots));
        assert!(in_protected_claude(&s("sub/.mcp.json"), &roots));
        assert!(!in_protected_claude(&s(".claude/worktrees/w/a"), &roots));
        assert!(in_protected_claude(
            &s(".claude/worktrees/w/.claude/x"),
            &roots
        ));
    }

    /// U confine 417 (`canonAny`, `inside`): links and `..` read from the real directory.
    #[test]
    fn canon_follows_links_and_dot_dot() {
        let base = std::env::temp_dir().join(format!("ghorc-h3-canon-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (p, out) = (base.join("p"), base.join("out"));
        std::fs::create_dir_all(p.join("a")).unwrap();
        std::fs::create_dir_all(out.join("sub")).unwrap();
        let ps = p.to_string_lossy().into_owned();
        let c = Canon::default();
        let root = c.any(&ps, &ps).unwrap();
        assert!(inside(&c.any("a/x.txt", &ps).unwrap(), &root));
        assert!(!inside(&c.any("../out/x", &ps).unwrap(), &root));
        #[cfg(windows)]
        let linked = junction(&out.join("sub"), &p.join("link"));
        #[cfg(not(windows))]
        let linked = std::os::unix::fs::symlink(out.join("sub"), p.join("link")).is_ok();
        if linked {
            let r = c.readings("link/../secret.txt", &ps).unwrap();
            assert!(inside(&r[0], &root), "lexical reading is inside");
            assert!(!inside(&r[1], &root), "physical reading leaves: {r:?}");
            assert!(!inside(&c.any("link/f.txt", &ps).unwrap(), &root));
        }
        if WIN {
            assert_eq!(c.any("a/x. .", &ps).unwrap(), c.any("a/x", &ps).unwrap());
            assert_eq!(c.any("a/...", &ps).unwrap(), INVALID);
            let dev = format!(r"\\?\{ps}\a");
            assert_eq!(c.any(&dev, &ps).unwrap(), c.any("a", &ps).unwrap());
            assert_eq!(
                c.any(r"\\nohost-ghorc\s\x", &ps).unwrap(),
                r"\\nohost-ghorc\s\x"
            );
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(windows)]
    pub(crate) fn junction(target: &Path, link: &Path) -> bool {
        std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .is_ok_and(|o| o.status.success())
    }
}
