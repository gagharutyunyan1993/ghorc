//! What the visible screen of a pane shows, by the signs of `screens.txt`: never the scrollback,
//! and only a dialog that stands at the bottom of the screen.

use std::sync::OnceLock;

use super::check::{now_ms, rfc3339};
use super::limit;
use super::nudge::Herdr;

const SIGNS: &str = include_str!("screens.txt");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Act {
    Limit,
    Trust,
    Resume,
    Bypass,
    /// Never answered.
    Alert,
}

#[derive(Debug, Default)]
struct Sign {
    name: &'static str,
    act: &'static str,
    tail: usize,
    has: Vec<Vec<String>>,
    last: Vec<String>,
    pick: Vec<String>,
    from: Vec<String>,
    folder: Option<String>,
}

/// A screen the service knows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Shot {
    pub name: &'static str,
    pub act: Act,
    /// The option the cursor is on.
    pub cursor: Option<String>,
    /// The cursor is on the answer.
    pub on_pick: bool,
    /// The cursor is where the dialog puts it, one `down` above the answer.
    pub on_from: bool,
    /// The folder the dialog asks about.
    pub folder: Option<String>,
}

fn signs() -> &'static [Sign] {
    static PARSED: OnceLock<Vec<Sign>> = OnceLock::new();
    PARSED.get_or_init(|| {
        let mut all: Vec<Sign> = Vec::new();
        for line in SIGNS.lines().map(str::trim) {
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some(name) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
                all.push(Sign {
                    name,
                    ..Sign::default()
                });
                continue;
            }
            let (Some((key, value)), Some(sign)) = (line.split_once(' '), all.last_mut()) else {
                continue;
            };
            let words = || value.split('|').map(|w| w.trim().to_lowercase()).collect();
            match key {
                "act" => sign.act = value,
                "tail" => sign.tail = value.parse().unwrap_or(0),
                "has" => sign.has.push(words()),
                "last" => sign.last = words(),
                "pick" => sign.pick = words(),
                "from" => sign.from = words(),
                "folder" => sign.folder = Some(value.to_lowercase()),
                _ => {}
            }
        }
        all
    })
}

/// The screen of `pane` as it is now.
pub fn read(herdr: &dyn Herdr, pane: &str) -> Result<String, String> {
    herdr.call(&["pane", "read", pane, "--source", "visible"])
}

/// A line without the blanks and the side of a box around it.
fn bare(line: &str) -> &str {
    line.trim()
        .trim_matches(['\u{2502}', '\u{2503}', '|'])
        .trim()
}

/// The text of a menu row under the cursor, without its number.
fn option_of(row: &str) -> Option<&str> {
    let text = row.strip_prefix('\u{276f}')?.trim_start();
    let after = text.trim_start_matches(|c: char| c.is_ascii_digit());
    let numbered = after.len() < text.len();
    let text = match after.strip_prefix(['.', ')']) {
        Some(rest) if numbered => rest,
        _ => text,
    };
    Some(text.trim())
}

/// The lines that follow `anchor` up to a blank one: a path too long for the pane goes on.
fn under(lines: &[&str], anchor: &str) -> Option<String> {
    let at = (lines.iter()).rposition(|l| l.to_lowercase().contains(anchor))?;
    let part: Vec<&str> = (lines[at + 1..].iter())
        .skip_while(|l| l.is_empty())
        .take_while(|l| !l.is_empty())
        .copied()
        .collect();
    (!part.is_empty()).then(|| part.concat())
}

pub fn classify(screen: &str) -> Option<Shot> {
    let lines: Vec<&str> = screen.lines().map(bare).collect();
    let shown: Vec<&str> = lines.iter().copied().filter(|l| !l.is_empty()).collect();
    signs().iter().find_map(|sign| {
        let block = &shown[shown.len().saturating_sub(sign.tail)..];
        let low: Vec<String> = block.iter().map(|l| l.to_lowercase()).collect();
        let one_of = |line: &str, words: &[String]| words.iter().any(|w| line.contains(w));
        let all = (sign.has.iter()).all(|words| low.iter().any(|l| one_of(l, words)));
        let bottom = sign.last.is_empty() || low.last().is_some_and(|l| one_of(l, &sign.last));
        if !all || !bottom || sign.has.is_empty() {
            return None;
        }
        let cursor = block.iter().rev().find_map(|l| option_of(l));
        let at = |words: &[String]| {
            let cursor = cursor.map(str::to_lowercase);
            cursor.is_some_and(|c| words.iter().any(|w| c.starts_with(w.as_str())))
        };
        let act = match sign.act {
            "limit" => Act::Limit,
            "trust" => Act::Trust,
            "resume" => Act::Resume,
            "bypass" => Act::Bypass,
            _ => Act::Alert,
        };
        let folder = (sign.folder.as_deref())
            .filter(|a| low.iter().any(|l| l.contains(a)))
            .and_then(|a| under(&lines, a));
        Some(Shot {
            name: sign.name,
            act,
            cursor: cursor.map(str::to_string),
            on_pick: at(&sign.pick),
            on_from: at(&sign.from),
            folder,
        })
    })
}

/// The text without the escape sequences of a screen saved with its colors.
fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.trim_start_matches('\u{feff}').chars();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        match chars.next() {
            // `ESC [` ends with a letter or a sign, `ESC ]` with BEL or `ESC \`.
            Some('[') => drop(chars.find(|c| ('@'..='~').contains(c))),
            Some(']') => drop(chars.find(|c| matches!(c, '\u{7}' | '\\'))),
            _ => {}
        }
    }
    out
}

/// `ghorc screen classify`: what the service sees on a saved screen and what it would press.
pub fn report(saved: &str) -> String {
    let text = plain(saved);
    let Some(shot) = classify(&text) else {
        return "screen: no dialog the service knows\nwould press: nothing\n".into();
    };
    let mut out = format!("screen: {}\n", shot.name);
    let mut line = |name: &str, value: &str| out.push_str(&format!("{name}: {value}\n"));
    if let Some(cursor) = &shot.cursor {
        line("cursor", cursor);
    }
    if let Some(folder) = &shot.folder {
        line("folder", folder);
    }
    if shot.act == Act::Limit {
        let limit = limit::new_limit(&text, true, now_ms(), limit::utc_offset_ms(), 0);
        let view = limit.view();
        let of = serde_json::json!([view.kind, view.source]);
        line("resets", &format!("{} {of}", rfc3339(limit.until_ms)));
    }
    let keys = match shot.act {
        Act::Alert => None,
        _ if shot.on_pick => Some("enter"),
        _ if shot.on_from => Some("down, enter"),
        _ => None,
    };
    let when = match shot.act {
        Act::Alert => "this dialog is never answered",
        _ if keys.is_none() => "the cursor is on another option",
        Act::Limit => "in the pane of a lead that the limit has stopped",
        Act::Trust => "after expect for this folder, under a trust root",
        Act::Bypass => "after expect, with accept_bypass on",
        Act::Resume => "after expect",
    };
    line(
        "would press",
        &format!("{} ({when})", keys.unwrap_or("nothing")),
    );
    out
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// The trust question of Claude Code 2.1.352, as `pane read --source visible` gave it.
    pub(crate) const TRUST: &str = include_str!("testdata/trust-cc2.1.352.txt");
    pub(crate) const TRUST_FOLDER: &str =
        r"C:\Users\Developer\AppData\Local\Temp\claude\s\618692649760\scratchpad\trustsnap";

    /// The same question of Claude Code 2.1.353.
    const TRUST_353: &str = include_str!("testdata/trust-cc2.1.353.txt");
    const FOLDER_353: &str =
        r"C:\Users\Developer\AppData\Local\Temp\claude\s\618692649760\scratchpad\live2012\proj-a";

    pub(crate) fn trust_on_yes() -> String {
        TRUST
            .replace("\u{276f} No, exit", "  No, exit")
            .replace("  Yes, I trust", "\u{276f} Yes, I trust")
    }

    pub(crate) const LIMIT: &str = "You've hit your session limit \u{b7} resets 8:40am\n\
         \u{276f} 1. Stop and wait for limit to reset\n  2. Upgrade\n";
    pub(crate) const RESUME: &str = "Resume previous conversation?\n\u{276f} Resume from summary\n  \
         Resume full session as-is\nEnter to confirm \u{b7} Esc to cancel\n";
    pub(crate) const BYPASS: &str = "WARNING: Claude Code running in Bypass Permissions mode\n\n\
         \u{276f} 1. No, exit\n  2. Yes, I accept\n\nEnter to confirm \u{b7} Esc to cancel\n";

    fn name(screen: &str) -> Option<&'static str> {
        classify(screen).map(|s| s.name)
    }

    #[test]
    fn the_real_trust_screen() {
        let shot = classify(TRUST).unwrap();
        assert_eq!((shot.name, shot.act), ("trust", Act::Trust));
        assert_eq!(shot.cursor.as_deref(), Some("No, exit"));
        assert_eq!((shot.on_pick, shot.on_from), (false, true));
        assert_eq!(shot.folder.as_deref(), Some(TRUST_FOLDER));
        let yes = classify(&trust_on_yes()).unwrap();
        assert_eq!((yes.on_pick, yes.on_from), (true, false));
    }

    #[test]
    fn a_long_folder_goes_on_over_the_next_line() {
        let split = TRUST.replace(r"\scratchpad\trustsnap", "\\scratch\n pad\\trustsnap");
        assert_eq!(
            classify(&split).unwrap().folder.as_deref(),
            Some(TRUST_FOLDER)
        );
    }

    #[test]
    fn the_real_trust_screen_of_353() {
        let shot = classify(TRUST_353).unwrap();
        assert_eq!((shot.name, shot.act), ("trust", Act::Trust));
        assert_eq!(shot.cursor.as_deref(), Some("No, exit"));
        assert_eq!((shot.on_pick, shot.on_from), (false, true));
        assert_eq!(shot.folder.as_deref(), Some(FOLDER_353));
    }

    #[test]
    fn a_long_folder_of_353_goes_on_over_the_next_line() {
        let split = TRUST_353.replace(r"\live2012\proj-a", "\\live\n 2012\\proj-a");
        assert_ne!(split, TRUST_353);
        assert_eq!(
            classify(&split).unwrap().folder.as_deref(),
            Some(FOLDER_353)
        );
    }

    #[test]
    fn the_trust_screen_of_353_without_a_sign_is_not_one() {
        assert_eq!(name(TRUST_353), Some("trust"));
        for sign in ["Files here can run code", "enter to confirm"] {
            let cut = TRUST_353.replace(sign, "-");
            assert_ne!(cut, TRUST_353);
            assert_eq!(name(&cut), None, "{sign}");
        }
    }

    #[test]
    fn a_dialog_that_is_not_at_the_bottom_is_not_one() {
        for screen in [TRUST, LIMIT, RESUME, BYPASS] {
            assert!(name(screen).is_some(), "{screen}");
            let above = format!("{screen}\n\u{276f} \n  ? for shortcuts\n");
            assert_eq!(name(&above), None, "{above}");
        }
        // Words of a dialog in the middle of a long answer.
        let talk = format!(
            "You've hit your limit, Stop and wait, Upgrade\n{}",
            "a\n".repeat(20)
        );
        assert_eq!(name(&talk), None);
        assert_eq!(name(""), None);
    }

    #[test]
    fn the_report_of_a_saved_screen() {
        let ansi = format!("\u{feff}\u{1b}]0;title\u{7}\u{1b}[38;2;1;2;3m{TRUST}\u{1b}[0m");
        assert_eq!(
            report(&ansi),
            format!(
                "screen: trust\ncursor: No, exit\nfolder: {TRUST_FOLDER}\n\
                 would press: down, enter (after expect for this folder, under a trust root)\n"
            )
        );
        let limit = report(LIMIT);
        assert!(limit.contains("screen: limit\n"), "{limit}");
        assert!(limit.contains("[\"five_hour\",\"screen\"]"), "{limit}");
        assert!(limit.contains("would press: enter ("), "{limit}");
        assert!(report("Do you want to proceed?\n\u{276f} 1. Yes\n").contains("nothing (this"));
        assert!(report("hello").contains("no dialog"));
    }

    #[test]
    fn each_known_screen_by_its_name() {
        for (screen, want) in [
            (LIMIT, "limit"),
            (RESUME, "resume"),
            (BYPASS, "bypass"),
            (
                "Do you want to proceed?\n\u{276f} 1. Yes\n  2. No\n",
                "permission",
            ),
            (
                "New MCP server found in .mcp.json\n\u{276f} 1. Use it\n",
                "mcp_trust",
            ),
            (
                "Detected a custom API key in your environment\n\u{276f} No\n",
                "api_key",
            ),
            (
                "How is Claude doing this session?\n  1: Bad\n  0: Dismiss\n",
                "feedback",
            ),
        ] {
            assert_eq!(name(screen), Some(want), "{screen}");
        }
        assert!(classify(LIMIT).unwrap().on_pick);
        assert!(classify(RESUME).unwrap().on_pick);
        assert!(classify(BYPASS).unwrap().on_from);
        // A command of a permission request that quotes the trust question.
        let quoted = format!("Bash command\n{TRUST}\nDo you want to proceed?\n\u{276f} 1. Yes\n");
        assert_eq!(name(&quoted), Some("permission"));
        // Another option under the cursor is neither.
        let other = LIMIT
            .replace("\u{276f} 1. Stop", "  1. Stop")
            .replace("  2. Up", "\u{276f} 2. Up");
        assert!(!classify(&other).unwrap().on_pick);
    }
}
