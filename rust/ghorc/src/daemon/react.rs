//! What follows from the facts (protocol 4.11): the line that sends a failed check back to the
//! session of the branch, and the run of the project's `review_cmd` once that session has said
//! `done`. The line goes the way of an alert line (`notice`); the run is an ordinary `submit`.

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::check::rfc3339;
use super::core::{Core, Executor};
use super::notice::{self, LINE_CHARS, Notice};
use super::report;
use super::store::*;
use crate::hook::config;
use crate::proto::*;

/// The first part of the key of a CI line; the id of the fact follows.
pub(super) const KEY: &str = "ci:";
/// The review starts when the session has said nothing for this long after its `done`.
const QUIET_MS: u64 = 60_000;
/// A line whose session is not there for this long after the fact goes to the lead instead.
const MISSING_MS: u64 = 10 * 60_000;
/// Failed runs of `review_cmd` for one head after which the lead is told.
const ATTEMPTS: u32 = 3;
const RETRY_MS: u64 = 60_000;
const REVIEW_TIMEOUT_S: u64 = 3600;

/// `[ghorc] CI failed on <branch>: ghorc fact show <id>`, at most `LINE_CHARS`.
fn ci_line(branch: &str, id: &str) -> String {
    let head = "[ghorc] CI failed on ";
    let tail = format!(": ghorc fact show {id}");
    let room = LINE_CHARS.saturating_sub(head.len() + tail.len());
    if branch.chars().count() <= room {
        return format!("{head}{branch}{tail}");
    }
    let cut: String = branch.chars().take(room.saturating_sub(1)).collect();
    format!("{head}{cut}\u{2026}{tail}")
}

/// `review:<branch>:<sha>`, `:2` and `:3` after failures; a long branch is cut to fit a run id.
fn run_id(branch: &str, sha: &str, failed: u32) -> String {
    let tail = match failed {
        0 => format!(":{sha}"),
        n => format!(":{sha}:{}", n + 1),
    };
    let mut end = branch
        .len()
        .min(defaults::RUN_ID_MAX_BYTES - "review:".len() - tail.len());
    while !branch.is_char_boundary(end) {
        end -= 1;
    }
    format!("review:{}{tail}", &branch[..end])
}

/// `reactions.review_cmd` of the project of `cwd`, and the root of that project.
fn review_cmd(cwd: &str) -> Option<(PathBuf, Vec<String>)> {
    let cwd = Path::new(cwd);
    let file = config::find_config(cwd.is_absolute().then_some(cwd)?, None).ok()??;
    let text = std::fs::read_to_string(&file).ok()?;
    let data: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    let cmd = data.pointer("/reactions/review_cmd")?.clone();
    let cmd: Vec<String> = serde_json::from_value(cmd).ok()?;
    let root = file.parent()?.parent()?.to_path_buf();
    (!cmd.is_empty()).then_some((root, cmd))
}

/// The sessions of the project with that title that have not ended.
fn titled<'a>(
    sessions: &'a [SessionRow],
    project: &'a str,
    title: &'a str,
) -> impl Iterator<Item = &'a SessionRow> {
    sessions.iter().filter(move |s| {
        s.info.project.as_deref() == Some(project)
            && s.info.title.as_deref() == Some(title)
            && !matches!(s.info.status, SessionStatus::Ended | SessionStatus::Lost)
    })
}

impl<S: Store, E: Executor> Core<S, E> {
    /// One round, before the lines are typed.
    pub(super) fn react(&mut self, now: u64) -> Result<()> {
        self.queue_ci(now)?;
        self.review(now)?;
        self.prune_facts(now)
    }

    /// Queues the lines that wait and drops those of a head the branch has left.
    fn queue_ci(&mut self, now: u64) -> Result<()> {
        let facts = self.store.facts()?;
        let sessions = self.store.sessions()?;
        let heads = self.store.heads()?;
        let head_of =
            |f: &FactArgs| (heads.iter()).find(|h| h.project == f.project && h.branch == f.branch);
        let current = |row: &FactRow| {
            head_of(&row.info.fact)
                .is_some_and(|h| !h.draft && Some(&h.sha) == row.info.fact.head_sha.as_ref())
        };
        // A line whose text is in the pane already stays: only its Enter is missing.
        self.notices.retain(|(key, _), n| {
            let Some(id) = key.strip_prefix(KEY) else {
                return true;
            };
            n.typed && n.shown.state == NudgeLineState::Waiting
                || facts.iter().any(|f| f.info.id == id && current(f))
        });
        for row in facts.iter().filter(|f| f.line == Some(CiLine::Waiting)) {
            let mut row = row.clone();
            if !current(&row) {
                row.line = Some(CiLine::Dropped);
                self.store.atomic(|s| s.put_fact(&row))?;
                continue;
            }
            let f = &row.info.fact;
            let owner = head_of(f).and_then(|h| h.owner_title.clone());
            let target = owner.as_deref().and_then(|title| {
                titled(&sessions, &f.project, title)
                    .filter_map(|s| Some((s, notice::live_pane(s, &sessions)?)))
                    .max_by_key(|(s, _)| s.last_ms)
            });
            let mut found = false;
            if let Some((s, pane)) = target {
                let key = (format!("{KEY}{}", row.info.id), s.info.session_id.clone());
                let n = self.notices.entry(key).or_insert_with(|| Notice {
                    shown: NudgeLine {
                        kind: NudgeLineKind::Ci,
                        pane: pane.to_string(),
                        state: NudgeLineState::Waiting,
                        tries: 0,
                        error: None,
                        at: rfc3339(now),
                    },
                    text: ci_line(&f.branch, &row.info.id),
                    count: 1,
                    queued_ms: now,
                    upto: String::new(),
                    typed: false,
                });
                if !n.typed {
                    n.shown.pane = pane.to_string();
                }
                // Given up: the pane shows another session, this one is not there.
                found = n.shown.state != NudgeLineState::GaveUp;
            }
            if found || owner.is_some() && now < row.at_ms.saturating_add(MISSING_MS) {
                continue;
            }
            let check = f.check.as_deref().unwrap_or("?");
            let info = ReportInfo {
                session_id: format!("fact:{}", row.info.id),
                title: owner,
                project: f.project.clone(),
                state: ReportState::Blocked,
                text: format!("CI failed on {} {check}", f.branch),
                at: rfc3339(now),
            };
            row.line = Some(CiLine::Reported);
            self.store.atomic(|s| {
                s.put_fact(&row)?;
                report::add(s, now, info)
            })?;
        }
        Ok(())
    }

    /// Written before the line is typed: a restarted service does not type it again.
    pub(super) fn ci_told(&mut self, key: &str) -> Result<()> {
        let Some(id) = key.strip_prefix(KEY) else {
            return Ok(());
        };
        let Some(mut row) = self.store.fact(id)? else {
            return Ok(());
        };
        row.line = Some(CiLine::Told);
        self.store.atomic(|s| s.put_fact(&row))
    }

    /// Judges the runs of `review_cmd` and starts those that are due.
    fn review(&mut self, now: u64) -> Result<()> {
        for was in self.store.heads()? {
            let mut head = was.clone();
            if let Some(run_id) = head.run_id.clone() {
                let run = self.store.run(&head.project, &run_id)?;
                match run.map(|r| (r.rec.state, r.rec.outcome)) {
                    Some((RunState::Finished, Some(Outcome::Succeeded))) => head.run_id = None,
                    Some((RunState::Finished, _)) | None => self.review_failed(now, &mut head)?,
                    Some(_) => {}
                }
            }
            self.start_review(now, &mut head)?;
            if head != was {
                self.store.atomic(|s| s.put_head(&head))?;
            }
        }
        Ok(())
    }

    fn review_failed(&mut self, now: u64, head: &mut HeadRow) -> Result<()> {
        head.run_id = None;
        head.review = ReviewState::NeedsReview;
        head.attempts += 1;
        head.retry_ms = now + RETRY_MS;
        if head.attempts != ATTEMPTS {
            return Ok(());
        }
        let info = ReportInfo {
            session_id: format!("review:{}", head.sha),
            title: head.owner_title.clone(),
            project: head.project.clone(),
            state: ReportState::Blocked,
            text: format!("review failed {ATTEMPTS} times on {}", head.branch),
            at: rfc3339(now),
        };
        self.store.atomic(|s| report::add(s, now, info))
    }

    fn start_review(&mut self, now: u64, head: &mut HeadRow) -> Result<()> {
        if head.review != ReviewState::NeedsReview
            || head.draft
            || head.ci.as_deref() == Some("canceled")
            || head.attempts >= ATTEMPTS
            || now < head.retry_ms
            || self.draining
        {
            return Ok(());
        }
        let Some(title) = &head.owner_title else {
            return Ok(());
        };
        let sessions = self.store.sessions()?;
        let Some(s) = titled(&sessions, &head.project, title).max_by_key(|s| s.last_ms) else {
            return Ok(());
        };
        // A prompt after the `done` means the session is at work again.
        let done = s
            .done_ms
            .is_some_and(|at| at >= s.prompt_ms.unwrap_or(0) && now >= at.saturating_add(QUIET_MS));
        let Some((root, cmd)) = done.then(|| review_cmd(&s.info.cwd)).flatten() else {
            return Ok(());
        };
        // Whole arguments only, and no shell: a branch name is never read as a command.
        let cmd = cmd.into_iter().map(|a| match a.as_str() {
            "{branch}" => head.branch.clone(),
            "{sha}" => head.sha.clone(),
            _ => a,
        });
        let run_id = run_id(&head.branch, &head.sha, head.attempts);
        let req = RunRequest {
            project: head.project.clone(),
            run_id: run_id.clone(),
            task: Some("review".into()),
            cmd: cmd.collect(),
            cwd: root.display().to_string(),
            stdin: None,
            env: None,
            limits: None,
            timeout_s: REVIEW_TIMEOUT_S,
            start_within_s: None,
            silence_s: None,
            slot: None,
            priority: None,
        };
        let raw = serde_json::to_value(&req)?;
        match self.submit(now, req, &raw) {
            Ok(_) => (head.run_id, head.review) = (Some(run_id), ReviewState::Running),
            Err(e) => {
                self.lines.push(format!("{run_id}: {}", e.message));
                self.review_failed(now, head)?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::sync::Mutex;

    use super::*;
    use crate::daemon::nudge::tests::{Fake, Idle, shown};
    use crate::daemon::report::tests::{MIN, T0, core, report, session};
    use crate::daemon::store_memory::MemoryStore;
    use crate::daemon::store_sqlite::SqliteStore;
    use crate::daemon::wake;

    const SEC: u64 = 1_000;
    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    type Tested = Mutex<Core<MemoryStore, Idle>>;

    /// The worker `s1` of branch `t50` (the fake pane shows `s1`) and the lead of the project.
    fn sessions(cwd: &str) -> Vec<SessionRow> {
        let mut worker = session("s1", "a1", Some("p1"));
        worker.info.cwd = cwd.to_string();
        vec![worker, session("s2", "lead-x", Some("p2"))]
    }

    fn memory() -> Tested {
        Mutex::new(core(MemoryStore::new("e", 64), &sessions("C:/w")))
    }

    fn pane(state: &str) -> Fake {
        let fake = Fake::of(vec![shown(state)]);
        *fake.screen.borrow_mut() = "\u{25cf} done\n\u{276f}\u{a0}\n".into();
        fake
    }

    fn round<S: Store>(core: &Mutex<Core<S, Idle>>, fake: &Fake, now: u64) {
        wake::pass(core, fake, now, &mut BTreeSet::new(), &|_| {});
    }

    fn ci(sha: &str, state: &str, check: &str) -> FactArgs {
        FactArgs {
            project: "vids".into(),
            branch: "t50".into(),
            head_sha: Some(sha.into()),
            kind: FactKind::Ci,
            state: state.into(),
            check: Some(check.into()),
            url: None,
            log_file: None,
            owner_title: Some("a1".into()),
            draft: false,
        }
    }

    fn fact<S: Store>(c: &Mutex<Core<S, Idle>>, now: u64, a: FactArgs) -> FactResult {
        let said = c.lock().unwrap().fact(now, a).unwrap();
        serde_json::from_value(said).unwrap()
    }

    fn lines(fake: &Fake) -> Vec<String> {
        let typed = fake.typed().into_iter();
        typed.filter(|t| t.contains("send-text p1")).collect()
    }

    /// `(title, text)` of the reports the service wrote.
    fn told<S: Store>(c: &Mutex<Core<S, Idle>>) -> Vec<(Option<String>, String)> {
        let rows = c.lock().unwrap().store.reports().unwrap();
        (rows.into_iter())
            .filter(|r| r.info.state == ReportState::Blocked)
            .map(|r| (r.info.title, r.info.text))
            .collect()
    }

    fn head<S: Store>(c: &Mutex<Core<S, Idle>>) -> HeadRow {
        let c = c.lock().unwrap();
        c.store.head(&HeadRow::id("vids", "t50")).unwrap().unwrap()
    }

    #[test]
    fn one_line_for_a_fact_and_three_at_most_for_a_head() {
        let (core, fake) = (memory(), pane("idle"));
        let first = fact(&core, T0, ci(A, "failed", "unit"));
        let again = fact(&core, T0 + SEC, ci(A, "failed", "unit"));
        assert_eq!(
            (&first.id, first.repeated, again.repeated),
            (&again.id, false, true)
        );
        round(&core, &fake, T0 + 2 * SEC);
        round(&core, &fake, T0 + 2 * MIN);
        let want = format!(
            "pane send-text p1 [ghorc] CI failed on t50: ghorc fact show {}",
            first.id
        );
        assert_eq!(lines(&fake), [want]);
        for (n, check) in ["lint", "e2e", "build"].into_iter().enumerate() {
            let now = T0 + (3 + n as u64) * MIN;
            fact(&core, now, ci(A, "failed", check));
            round(&core, &fake, now);
        }
        // `unit`, `lint`, `e2e`; the fourth red check of this head gets none.
        assert_eq!(lines(&fake).len(), 3);
        assert!(told(&core).is_empty());
        let shown = core.lock().unwrap().fact_show(&first.id).unwrap();
        assert_eq!(
            (&shown["check"], &shown["id"]),
            (&"unit".into(), &first.id.into())
        );
    }

    #[test]
    fn a_head_that_has_moved_on_takes_the_line_away() {
        let (core, fake) = (memory(), pane("working"));
        fact(&core, T0, ci(A, "failed", "unit"));
        round(&core, &fake, T0 + SEC);
        fact(&core, T0 + 2 * SEC, ci(B, "running", "unit"));
        // A late result of the old pipeline moves no head back.
        fact(&core, T0 + 3 * SEC, ci(A, "failed", "lint"));
        assert_eq!(head(&core).sha, B);
        fake.show(shown("idle"));
        round(&core, &fake, T0 + 2 * MIN);
        round(&core, &fake, T0 + 20 * MIN);
        assert_eq!(lines(&fake), Vec::<String>::new());
        assert!(core.lock().unwrap().nudge_lines().0.is_empty());
        assert!(told(&core).is_empty());
    }

    #[test]
    fn no_session_for_the_line_is_a_blocked_report_to_the_lead() {
        let (core, fake) = (memory(), pane("idle"));
        let mut nobody = ci(A, "failed", "unit");
        nobody.owner_title = None;
        fact(&core, T0, nobody);
        round(&core, &fake, T0 + SEC);
        round(&core, &fake, T0 + 2 * SEC);
        assert_eq!(told(&core), [(None, "CI failed on t50 unit".to_string())]);

        let (core, fake) = (memory(), pane("idle"));
        let mut gone = ci(A, "failed", "unit");
        gone.owner_title = Some("a9".into());
        fact(&core, T0, gone);
        round(&core, &fake, T0 + 10 * MIN - 1);
        assert!(told(&core).is_empty());
        round(&core, &fake, T0 + 10 * MIN);
        round(&core, &fake, T0 + 11 * MIN);
        let want = (Some("a9".to_string()), "CI failed on t50 unit".to_string());
        assert_eq!(told(&core), [want]);
        assert!(lines(&fake).is_empty());
    }

    #[test]
    fn with_screen_act_off_no_key_goes_and_a_restart_does_not_repeat() {
        let dir = std::env::temp_dir().join(format!("ghorc-react-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("ghorc.db");
        let _ = std::fs::remove_file(&db);
        let open = || SqliteStore::open(&db, 64, T0).unwrap();
        let fake = pane("idle");
        {
            let core = Mutex::new(core(open(), &sessions("C:/w")));
            core.lock().unwrap().screen.screen_act = false;
            fact(&core, T0, ci(A, "failed", "unit"));
            round(&core, &fake, T0 + SEC);
            round(&core, &fake, T0 + 2 * MIN);
            assert!(fake.typed().is_empty());
            core.lock().unwrap().screen.screen_act = true;
            round(&core, &fake, T0 + 3 * MIN);
            assert_eq!(lines(&fake).len(), 1);
        }
        let core = Mutex::new(core(open(), &[]));
        round(&core, &fake, T0 + 4 * MIN);
        fact(&core, T0 + 5 * MIN, ci(A, "failed", "unit"));
        round(&core, &fake, T0 + 6 * MIN);
        assert_eq!(lines(&fake).len(), 1, "the line was typed twice");
        drop(core);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A project folder whose `ghorc.json` has a `review_cmd`, and a core whose worker is in it.
    fn project(name: &str) -> (PathBuf, Tested) {
        let dir = std::env::temp_dir().join(format!("ghorc-{name}-{}", std::process::id()));
        std::fs::create_dir_all(dir.join(".claude")).unwrap();
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let cfg = r#"{"reactions":{"review_cmd":["echo","{branch}","{sha}","x{sha}"]}}"#;
        std::fs::write(dir.join(".claude/ghorc.json"), cfg).unwrap();
        let cwd = dir.join("src").display().to_string();
        let core = Mutex::new(core(MemoryStore::new("e", 64), &sessions(&cwd)));
        (dir, core)
    }

    fn runs(c: &Tested) -> Vec<RunRecord> {
        let rows = c.lock().unwrap().store.query_runs(&RunQuery::ALL).unwrap();
        rows.into_iter().map(|r| r.rec).collect()
    }

    fn done(c: &Tested, now: u64, text: &str) {
        report(&mut c.lock().unwrap(), now, "s1", ReportState::Done, text).unwrap();
    }

    fn fail(c: &Tested, now: u64, run_id: &str) {
        let outcome = Outcome::Failed { exit_code: 1 };
        let mut c = c.lock().unwrap();
        c.finish("vids", run_id, now, outcome).unwrap();
    }

    #[test]
    fn done_and_a_quiet_minute_start_one_review_and_three_failures_end_it() {
        let (dir, core) = project("review");
        let fake = pane("working");
        fact(&core, T0, ci(A, "passed", "unit"));
        round(&core, &fake, T0 + 5 * MIN);
        assert!(runs(&core).is_empty(), "no done report yet");
        done(&core, T0 + 5 * MIN, "r.md");
        round(&core, &fake, T0 + 6 * MIN - 1);
        assert!(runs(&core).is_empty());
        round(&core, &fake, T0 + 6 * MIN);
        round(&core, &fake, T0 + 7 * MIN);
        let first = format!("review:t50:{A}");
        let got = runs(&core);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].run_id, first);
        assert_eq!(got[0].cmd, ["echo", "t50", A, "x{sha}"]);
        assert_eq!(got[0].cwd, dir.display().to_string());
        assert_eq!(head(&core).review, ReviewState::Running);

        let mut now = T0 + 8 * MIN;
        for (n, id) in [first.clone(), format!("{first}:2"), format!("{first}:3")]
            .into_iter()
            .enumerate()
        {
            assert!(told(&core).is_empty());
            fail(&core, now, &id);
            round(&core, &fake, now);
            assert_eq!(runs(&core).len(), n + 1, "no retry at once");
            now += 2 * MIN;
            round(&core, &fake, now);
        }
        round(&core, &fake, now + 10 * MIN);
        assert_eq!(runs(&core).len(), 3, "no fourth run");
        assert_eq!(head(&core).attempts, 3);
        let want = (
            Some("a1".to_string()),
            "review failed 3 times on t50".into(),
        );
        assert_eq!(told(&core), [want]);

        // A new head starts the count over.
        fact(&core, now + 11 * MIN, ci(B, "passed", "unit"));
        assert_eq!(head(&core).attempts, 0);
        round(&core, &fake, now + 11 * MIN);
        assert_eq!(runs(&core).len(), 4);
        let (status, cut) = core.lock().unwrap().reactions().unwrap();
        assert_eq!(
            (status[0].head_sha.as_str(), status[0].attempts, cut),
            (B, 0, false)
        );
        // The result comes as a fact.
        let mut verdict = ci(B, "changes_requested", "r");
        verdict.kind = FactKind::Review;
        fact(&core, now + 12 * MIN, verdict);
        assert_eq!(head(&core).review, ReviewState::ChangesRequested);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_draft_a_canceled_check_and_a_session_back_at_work_start_nothing() {
        let (dir, core) = project("quiet");
        let fake = pane("idle");
        let mut draft = ci(A, "failed", "unit");
        draft.draft = true;
        fact(&core, T0, draft);
        done(&core, T0, "r.md");
        round(&core, &fake, T0 + 2 * MIN);
        fact(&core, T0 + 3 * MIN, ci(A, "canceled", "unit"));
        round(&core, &fake, T0 + 3 * MIN);
        assert!(runs(&core).is_empty() && lines(&fake).is_empty());
        assert!(told(&core).is_empty());
        // A prompt after the `done`: the session works again.
        let mut worker = core.lock().unwrap().store.session("s1").unwrap().unwrap();
        worker.prompt_ms = Some(T0 + 4 * MIN);
        (core.lock().unwrap().store)
            .atomic(|s| s.put_session(&worker))
            .unwrap();
        fact(&core, T0 + 5 * MIN, ci(A, "passed", "unit"));
        round(&core, &fake, T0 + 8 * MIN);
        assert!(runs(&core).is_empty());
        done(&core, T0 + 9 * MIN, "again.md");
        round(&core, &fake, T0 + 10 * MIN);
        assert_eq!(runs(&core).len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_line_is_short_and_a_run_id_fits() {
        let branch = "feature/".to_string() + &"x".repeat(150);
        let line = ci_line(&branch, "123456");
        assert_eq!(line.chars().count(), LINE_CHARS);
        assert!(line.ends_with("\u{2026}: ghorc fact show 123456"), "{line}");
        let sha = "c".repeat(64);
        let id = run_id(&"\u{e9}".repeat(100), &sha, 2);
        assert!(id.len() <= defaults::RUN_ID_MAX_BYTES, "{id}");
        assert!(id.ends_with(&format!(":{sha}:3")));
    }

    #[test]
    fn a_fact_is_checked_and_one_without_a_head_only_stored() {
        let core = memory();
        for (change, field) in [
            (
                (|a: &mut FactArgs| a.branch = "-x".into()) as fn(&mut FactArgs),
                "branch",
            ),
            (|a| a.branch = "a&calc".into(), "branch"),
            (|a| a.head_sha = Some("HEAD".into()), "head_sha"),
            (|a| a.state = "approved".into(), "state"),
        ] {
            let mut a = ci(A, "failed", "unit");
            change(&mut a);
            let e = core.lock().unwrap().fact(T0, a).unwrap_err();
            assert_eq!(e.code, ErrorCode::InvalidRequest, "{field}");
        }
        let mut headless = ci(A, "failed", "unit");
        headless.head_sha = None;
        headless.owner_title = None;
        fact(&core, T0, headless);
        round(&core, &pane("idle"), T0 + SEC);
        assert!(told(&core).is_empty());
        assert!(core.lock().unwrap().reactions().unwrap().0.is_empty());
    }
}
