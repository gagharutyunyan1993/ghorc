//! P7, the read budget (port of `read-guard.cjs`): per path read counts, PDF pages and image
//! bytes, the image size, media for the roles of `readGuard.mediaRoles`, MCP captures. The counter
//! lives in `<tmp>/<session>/read-<agent>.json`; a file whose mtime or size changed since the last
//! counted read starts a new count (O10: no PostToolUse). `leadNoMedia` is not enforced (O11). A
//! counter that cannot be read or written is skipped: it is accounting, not protection.

use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use super::paths;
use super::rules::truthy;

const IMAGE_EXT: [&str; 6] = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"];

/// A file name part: letters, digits, `_`, `.` and `-` kept, the rest `_`; at most `max` characters.
pub(super) fn safe(s: &str, max: usize) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') {
                c
            } else {
                '_'
            }
        })
        .take(max)
        .collect()
}

/// `<tmp>/<session>`: the session id as a directory name. A name of dots only (or none) must never
/// reach the parent, so it is `_`.
pub(super) fn session_dir(tmp: &Path, sid: &str) -> PathBuf {
    let name = safe(sid, 80);
    tmp.join(if name.trim_matches('.').is_empty() {
        "_"
    } else {
        &name
    })
}

/// `mcp__…(screenshot|snapshot|read_page)`, any case, a heap snapshot not counted.
pub fn mcp_capture(tool: &str) -> bool {
    let t = tool.to_lowercase();
    let Some(rest) = t.strip_prefix("mcp__") else {
        return false;
    };
    if rest.contains("screenshot") || rest.contains("read_page") {
        return true;
    }
    rest.match_indices("snapshot")
        .any(|(i, _)| !rest[..i].ends_with("heap"))
}

/// "1-5" → 5, "3" → 1, "2,4-6" → 4; anything unreadable counts as 1.
pub fn count_pages(spec: &str) -> u64 {
    let mut n = 0u64;
    for part in spec.split(',') {
        let range = part.split_once('-').and_then(|(a, b)| {
            let (a, b) = (a.trim(), b.trim());
            let num = |s: &str| {
                (!s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()))
                    .then(|| s.parse::<u64>().ok())
                    .flatten()
            };
            Some((num(a)?, num(b)?))
        });
        n += match range {
            Some((a, b)) => b.saturating_sub(a).saturating_add(1).max(1),
            None => 1,
        };
    }
    n.max(1)
}

/// `path.extname` lower case.
fn ext_of(p: &str) -> String {
    let base = p.rsplit(['\\', '/']).next().unwrap_or("");
    match base.rfind('.') {
        Some(i) if i > 0 => base[i..].to_lowercase(),
        _ => String::new(),
    }
}

fn num(cfg: &Value, k: &str, def: f64) -> f64 {
    cfg.get(k)
        .and_then(Value::as_f64)
        .filter(|f| f.is_finite())
        .unwrap_or(def)
}

fn state_file(tmp: &Path, sid: &str, agent: &str) -> PathBuf {
    session_dir(tmp, sid).join(format!("read-{}.json", safe(agent, usize::MAX)))
}

fn read_state(file: &Path) -> Map<String, Value> {
    super::read_private(file)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

fn write_state(file: &Path, st: Map<String, Value>) {
    let _ = super::write_private(file, Value::Object(st).to_string().as_bytes());
}

/// `Number(x) || 0` of a state field.
fn n(v: Option<&Value>) -> f64 {
    v.and_then(Value::as_f64)
        .filter(|f| f.is_finite())
        .unwrap_or(0.0)
}

fn show(f: f64) -> String {
    if f.fract() == 0.0 && f.abs() < 1e15 {
        format!("{}", f as i64)
    } else {
        format!("{f}")
    }
}

/// P7 for one PreToolUse call: the deny text or `None`.
pub fn p7(input: &Value, cfg: &Value, tmp: &Path, proc_cwd: &str) -> Option<String> {
    let rg = cfg
        .get("readGuard")
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or(json!({}));
    let sid = input
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let agent_id = truthy(input.get("agent_id"));
    let agent_key = match input.get("agent_id") {
        Some(Value::String(s)) if agent_id => s.clone(),
        Some(v) if agent_id => v.to_string(),
        _ => "main".into(),
    };
    let tool = input.get("tool_name").and_then(Value::as_str).unwrap_or("");
    if mcp_capture(tool) {
        let sid = sid?;
        let max = num(&rg, "maxScreenshots", 60.0);
        let file = state_file(tmp, sid, &agent_key);
        let mut st = read_state(&file);
        let k = n(st.get("screenshots")) + 1.0;
        if k > max {
            return Some(format!(
                "more than {} screenshot/snapshot calls in this session: stop capturing, work from what you have or ask the lead.",
                show(max)
            ));
        }
        st.insert("screenshots".into(), json!(k));
        write_state(&file, st);
        return None;
    }
    if tool != "Read" {
        return None;
    }
    let ti = input.get("tool_input")?;
    let file = ti
        .get("file_path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let max_repeat = num(&rg, "maxRepeat", 3.0);
    let max_image = num(&rg, "maxImageBytes", 2_097_152.0);
    let pdf_budget = num(&rg, "pdfPageBudget", 60.0);
    let media_budget = num(&rg, "mediaByteBudget", 8.0 * 1024.0 * 1024.0);
    let roles: Vec<String> = match rg.get("mediaRoles").and_then(Value::as_array) {
        Some(a) => a
            .iter()
            .map(|v| v.as_str().map_or_else(|| v.to_string(), str::to_string))
            .collect(),
        None => vec!["ghorc:media".into(), "media".into()],
    };
    let cwd = paths::cwd_of(input, proc_cwd);
    let resolved = paths::resolve(&cwd, file);
    let abs = paths::lower(&resolved);
    let ext = ext_of(&abs);
    let is_pdf = ext == ".pdf";
    let is_image = IMAGE_EXT.contains(&ext.as_str());
    let agent_type = match input.get("agent_type") {
        Some(Value::String(s)) => s.clone(),
        Some(v) if truthy(Some(v)) => v.to_string(),
        _ => String::new(),
    };
    let media_role = roles.contains(&agent_type);
    if (is_pdf || is_image) && agent_id && !media_role {
        return Some("media is read by the media role: hand this file to ghorc:media.".into());
    }
    if is_pdf && !truthy(ti.get("pages")) {
        return Some(if media_role {
            "Do not read a PDF without pages: run pdftotext or pdftoppm first, then read by page (pages).".into()
        } else {
            "Do not read a PDF without pages: run pdftotext/pdftoppm or set pages, or better hand it to the media role.".into()
        });
    }
    let (mut bytes, mut stamp) = (0f64, Value::Null);
    if let Ok(m) = std::fs::metadata(&resolved) {
        let t = m
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos());
        stamp = json!(format!("{t}:{}", m.len()));
        if is_image {
            bytes = m.len() as f64;
        }
    }
    if is_image && bytes > max_image {
        return Some(format!(
            "image of {} bytes exceeds the limit {}: shrink it (pdftoppm -r, resize){}",
            show(bytes),
            show(max_image),
            if media_role {
                "."
            } else {
                " or hand it to the media role."
            }
        ));
    }
    let sid = sid?;
    let state = state_file(tmp, sid, &agent_key);
    let mut st = read_state(&state);
    let mut by_path = st
        .get("byPath")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let e = by_path
        .get(&abs)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut reads = n(e.get("reads"));
    if !stamp.is_null() && truthy(e.get("stamp")) && e.get("stamp") != Some(&stamp) {
        reads = 0.0;
    }
    let pages = if is_pdf {
        count_pages(&match ti.get("pages") {
            Some(Value::String(s)) => s.clone(),
            Some(v) => v.to_string(),
            None => String::new(),
        }) as f64
    } else {
        0.0
    };
    let sum = |f: &str| by_path.values().map(|e| n(e.get(f))).sum::<f64>();
    if reads + 1.0 > max_repeat {
        let base = abs.rsplit(['\\', '/']).next().unwrap_or("");
        return Some(format!(
            "{base} was already read {} times: do not re-read it, use what you have or edit it first. For a long file the lead sends a scout (ghorc:scout); any other role reports to its lead instead of re-reading.",
            show(reads)
        ));
    }
    if is_pdf && sum("pages") + pages > pdf_budget {
        return Some(format!(
            "PDF page budget of {} pages is used up: stop reading PDFs, report what you have.",
            show(pdf_budget)
        ));
    }
    if is_image && sum("bytes") + bytes > media_budget {
        return Some(format!(
            "image byte budget of {} is used up: stop reading images, report what you have.",
            show(media_budget)
        ));
    }
    by_path.insert(
        abs,
        json!({"reads": reads + 1.0, "bytes": n(e.get("bytes")) + bytes, "pages": n(e.get("pages")) + pages, "stamp": stamp}),
    );
    st.insert("byPath".into(), Value::Object(by_path));
    write_state(&state, st);
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn captures_pages_ext() {
        assert!(mcp_capture("mcp__chrome-devtools__take_screenshot"));
        assert!(
            mcp_capture("mcp__x__take_snapshot") && mcp_capture("mcp__claude-in-chrome__read_page")
        );
        assert!(!mcp_capture("mcp__chrome-devtools__take_heapsnapshot"));
        assert!(mcp_capture("mcp__x__heapsnapshot_and_snapshot"));
        assert!(!mcp_capture("Read") && !mcp_capture("x_mcp__screenshot"));
        assert_eq!(count_pages("1-5"), 5);
        assert_eq!(count_pages("3"), 1);
        assert_eq!(count_pages("2,4-6"), 4);
        assert_eq!(count_pages("5-2"), 1);
        assert_eq!(count_pages("x"), 1);
        assert_eq!(ext_of("a/B.PDF"), ".pdf");
        assert_eq!(ext_of("a/.png"), "");
    }

    #[test]
    fn counts_and_resets_by_stamp() {
        let base = std::env::temp_dir().join(format!("ghorc-h3-p7-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (p, tmp) = (base.join("p"), base.join("tmp"));
        std::fs::create_dir_all(&p).unwrap();
        std::fs::write(p.join("a.txt"), "1").unwrap();
        let cwd = p.to_string_lossy().into_owned();
        let read = || {
            p7(
                &json!({"tool_name": "Read", "tool_input": {"file_path": "a.txt"}, "cwd": cwd, "session_id": "s1", "agent_id": "ag"}),
                &json!({}),
                &tmp,
                &cwd,
            )
        };
        for _ in 0..3 {
            assert_eq!(read(), None);
        }
        assert!(
            read()
                .unwrap()
                .starts_with("a.txt was already read 3 times")
        );
        std::fs::write(p.join("a.txt"), "22").unwrap();
        assert_eq!(read(), None, "a changed file starts a new count");
        let _ = std::fs::remove_dir_all(&base);
    }
}
