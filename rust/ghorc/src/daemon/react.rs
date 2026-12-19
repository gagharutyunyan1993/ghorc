//! What follows from the facts (protocol 4.11): the line that sends a failed check back to the
//! session of the branch, and the run of the project's `review_cmd` once that session has said
//! `done`. The line goes the way of an alert line (`notice`); the run is an ordinary `submit`.

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::check::rfc3339;
use super::core::{Core, Executor};
use super::notice::{self, LINE_CHARS, Notice};
use super::orders::{self, REVIEW_DIFFERS, not_listed};
use super::report;
use super::store::*;
use crate::hook::{config, paths};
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
/// After a run with exit code 0 the `review` fact is waited for this long, then the run failed.
const REVIEW_RESULT_TIMEOUT_S: u64 = 7200;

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

/// The name of the runs of `review_cmd` of a branch in a storm of starts (section 4.13).
fn storm_name(head: &HeadRow) -> String {
    format!("{}/review:{}", head.project, head.branch)
}

/// `reactions.review_cmd` of the project of `cwd`, and the root of that project. In a linked
/// worktree only the file of the main checkout counts: a branch does not choose its own review.
fn review_cmd(cwd: &str) -> Option<(PathBuf, Vec<String>)> {
    let cwd = Path::new(cwd);
    let cwd = cwd.is_absolute().then_some(cwd)?;
    let top = config::ancestors(cwd).pop()?;
    let dot_git = top.join(".git");
    let file = match dot_git.is_file() {
        true => (config::common_root(&dot_git)?.join(".claude")).join("ghorc.json"),
        false => config::find_config(cwd, None).ok()??,
    };
    let text = orders::read_config(&file).ok()?;
    let data: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    let root = file.parent()?.parent()?.to_path_buf();
    Some((root, orders::review_of(&data)?))
}

/// `argv` with the words `{branch}` and `{sha}` replaced by those of the head, whole arguments
/// only: a branch name is never read as a command, and one that starts with `-` would be read as
/// an option, so it is refused, as a `sha` that is not hex is.
fn filled(argv: &[String], head: &HeadRow) -> std::result::Result<Vec<String>, &'static str> {
    let sha_ok = !head.sha.is_empty() && head.sha.bytes().all(|c| c.is_ascii_hexdigit());
    (argv.iter())
        .map(|a| match a.as_str() {
            "{branch}" if head.branch.starts_with('-') => Err("the branch name starts with -"),
            "{branch}" => Ok(head.branch.clone()),
            "{sha}" if !sha_ok => Err("the head is not a hex sha"),
            "{sha}" => Ok(head.sha.clone()),
            _ => Ok(a.clone()),
        })
        .collect()
}

/// Whether the branch is still at the head of this fact, and not a draft.
fn is_head(head: &HeadRow, f: &FactArgs) -> bool {
    !head.draft && Some(&head.sha) == f.head_sha.as_ref()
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
        let mut facts = self.store.facts()?;
        let sessions = self.store.sessions()?;
        let heads = self.store.heads()?;
        let head_of =
            |f: &FactArgs| (heads.iter()).find(|h| h.project == f.project && h.branch == f.branch);
        let current =
            |row: &FactRow| head_of(&row.info.fact).is_some_and(|h| is_head(h, &row.info.fact));
        for row in facts.iter_mut().filter(|f| f.line == Some(CiLine::Waiting)) {
            if !current(row) {
                row.line = Some(CiLine::Dropped);
                self.store.atomic(|s| s.put_fact(row))?;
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
                s.put_fact(row)?;
                report::add(s, now, info)
            })?;
        }
        // A line whose text is in the pane already stays: only its Enter is missing. Any other
        // stays while its head is the head and the lead was not told instead (`Told` is written
        // before the text goes, so such a line may still have to be tried again).
        self.notices.retain(|(key, _), n| {
            let Some(id) = key.strip_prefix(KEY) else {
                return true;
            };
            n.typed && n.shown.state == NudgeLineState::Waiting
                || facts.iter().any(|f| {
                    f.info.id == id
                        && matches!(f.line, Some(CiLine::Waiting | CiLine::Told))
                        && current(f)
                })
        });
        Ok(())
    }

    /// Written before the line is typed: a restarted service does not type it again. `false`:
    /// the branch has left the head since the line was queued, and it is not typed.
    pub(super) fn ci_told(&mut self, key: &str) -> Result<bool> {
        let Some(id) = key.strip_prefix(KEY) else {
            return Ok(true);
        };
        let Some(mut row) = self.store.fact(id)? else {
            return Ok(false);
        };
        let f = &row.info.fact;
        let head = self.store.head(&HeadRow::id(&f.project, &f.branch))?;
        let current = head.is_some_and(|h| is_head(&h, f));
        row.line = Some(if current {
            CiLine::Told
        } else {
            CiLine::Dropped
        });
        self.store.atomic(|s| s.put_fact(&row))?;
        Ok(current)
    }

    /// Judges the runs of `review_cmd` and starts those that are due.
    fn review(&mut self, now: u64) -> Result<()> {
        for was in self.store.heads()? {
            let mut head = was.clone();
            if let Some(run_id) = head.run_id.clone() {
                let run = self.store.run(&head.project, &run_id)?;
                // The program was swapped before the start: no attempt, no storm. The run goes,
                // so that the same id may start once the command is approved again.
                if let Some(run) = run.as_ref()
                    && run.rec.state == RunState::Finished
                    && run.rec.outcome.as_ref().is_some_and(not_listed)
                {
                    let project = head.project.clone();
                    self.mark_differs(&project, REVIEW_DIFFERS)?;
                    self.store.atomic(|s| {
                        s.delete_run(&project, &run_id)?;
                        s.delete_key(&project, &run_id)
                    })?;
                    self.exec.drop_logs(&project, &run_id);
                    (head.run_id, head.review) = (None, ReviewState::NeedsReview);
                    head.retry_ms = now + RETRY_MS;
                } else if let Some(run) = run.as_ref()
                    && matches!(run.rec.outcome, Some(Outcome::StartFailed { .. }))
                {
                    let (name, at) = (storm_name(&head), run.finished_ms.unwrap_or(now));
                    self.edit_holds(|h| h.storm.hit(&name, &run_id, at))?;
                }
                if head.run_id.is_some() {
                    match run.map(|r| (r.rec.state, r.rec.outcome)) {
                        Some((RunState::Finished, Some(Outcome::Succeeded))) => {
                            head.run_id = None;
                            head.result_by_ms = Some(now + REVIEW_RESULT_TIMEOUT_S * 1000);
                        }
                        Some((RunState::Finished, _)) | None => {
                            self.review_failed(now, &mut head)?
                        }
                        Some(_) => {}
                    }
                }
            } else if head.review == ReviewState::Running
                && head.result_by_ms.is_some_and(|by| now >= by)
            {
                self.review_failed(now, &mut head)?;
            }
            self.start_review(now, &mut head)?;
            if head != was {
                self.store.atomic(|s| s.put_head(&head))?;
            }
        }
        Ok(())
    }

    fn review_failed(&mut self, now: u64, head: &mut HeadRow) -> Result<()> {
        (head.run_id, head.result_by_ms) = (None, None);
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
            || head.moved_by_probe
            || head.owner_ci() == Some("canceled")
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
        let found = root.display().to_string();
        let found = paths::real(&found).ok().flatten().unwrap_or(found);
        // What runs is the entry of the list, never the line of the file. A difference is not a
        // failed run: it costs the head no attempt.
        let Some(allowed) = self.allowed_review(&head.project, &found, &cmd)? else {
            head.retry_ms = now + RETRY_MS;
            return self.mark_differs(&head.project, REVIEW_DIFFERS);
        };
        let mut cmd = match filled(&allowed.argv, head) {
            Ok(cmd) => cmd,
            Err(why) => {
                head.attempts = ATTEMPTS;
                let info = ReportInfo {
                    session_id: format!("review:{}", head.sha),
                    title: head.owner_title.clone(),
                    project: head.project.clone(),
                    state: ReportState::Blocked,
                    text: format!("review not started on {}: {why}", head.branch),
                    at: rfc3339(now),
                };
                return self.store.atomic(|s| report::add(s, now, info));
            }
        };
        if let Some(program) = cmd.first_mut() {
            *program = allowed.program;
        }
        let storm = self.store.holds()?.storm;
        if storm.blocked.contains_key(&storm_name(head)) {
            return Ok(());
        }
        let run_id = run_id(&head.branch, &head.sha, head.attempts);
        let req = RunRequest {
            project: head.project.clone(),
            run_id: run_id.clone(),
            task: Some("review".into()),
            cmd,
            cwd: allowed.root,
            stdin: None,
            env: None,
            limits: None,
            timeout_s: REVIEW_TIMEOUT_S,
            start_within_s: None,
            silence_s: None,
            slot: None,
            priority: None,
            // A review is a claude: it waits while the subscription is at its limit.
            uses: vec![USES_CLAUDE.to_string()],
            report: None,
        };
        let raw = serde_json::to_value(&req)?;
        match self.submit_pinned(now, req, &raw, Some(allowed.sha256)) {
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
pub(super) mod tests {
    use std::collections::BTreeSet;
    use std::sync::Mutex;

    use super::*;
    use crate::daemon::allow;
    use crate::daemon::check::RESULT_BUDGET;
    use crate::daemon::core::{CoreOptions, Launched, NoHost, StartError};
    use crate::daemon::nudge::Herdr;
    use crate::daemon::nudge::tests::{Fake, shown};
    use crate::daemon::report::tests::{MIN, T0, report, session};
    use crate::daemon::store_memory::MemoryStore;
    use crate::daemon::store_sqlite::SqliteStore;
    use crate::daemon::wake;

    const SEC: u64 = 1_000;
    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    /// An executor whose runs start and then last until the test ends them.
    pub(in crate::daemon) struct Starts;

    impl Executor for Starts {
        fn start(&mut self, _: &RunRow, now: u64) -> std::result::Result<Launched, StartError> {
            Ok(Launched {
                pid: 1,
                deadline_ms: now,
                started_ms: None,
            })
        }
        fn cancel(&mut self, _: &str, _: &str, _: u64) {}
    }

    fn core<S: Store>(store: S, sessions: &[SessionRow]) -> Core<S, Starts> {
        let opts = CoreOptions::default();
        let mut core = Core::new(store, Starts, Box::new(NoHost), opts, T0).unwrap();
        for s in sessions {
            core.store.atomic(|t| t.put_session(s)).unwrap();
        }
        core
    }

    pub(in crate::daemon) type Tested = Mutex<Core<MemoryStore, Starts>>;

    /// The worker `s1` of branch `t50` (the fake pane shows `s1`) and the lead of the project.
    fn sessions(cwd: &str) -> Vec<SessionRow> {
        let mut worker = session("s1", "a1", Some("p1"));
        worker.info.cwd = cwd.to_string();
        vec![worker, session("s2", "lead-x", Some("p2"))]
    }

    pub(in crate::daemon) fn memory() -> Tested {
        Mutex::new(core(MemoryStore::new("e", 64), &sessions("C:/w")))
    }

    fn pane(state: &str) -> Fake {
        let fake = Fake::of(vec![shown(state)]);
        *fake.screen.borrow_mut() = "\u{25cf} done\n\u{276f}\u{a0}\n".into();
        fake
    }

    fn round<S: Store>(core: &Mutex<Core<S, Starts>>, fake: &dyn Herdr, now: u64) {
        wake::pass(core, fake, now, &mut BTreeSet::new(), &|_| {});
    }

    pub(in crate::daemon) fn ci(sha: &str, state: &str, check: &str) -> FactArgs {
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

    pub(in crate::daemon) fn fact<S: Store>(
        c: &Mutex<Core<S, Starts>>,
        now: u64,
        a: FactArgs,
    ) -> FactResult {
        let said = c.lock().unwrap().fact(now, a).unwrap();
        serde_json::from_value(said).unwrap()
    }

    fn lines(fake: &Fake) -> Vec<String> {
        let typed = fake.typed().into_iter();
        typed.filter(|t| t.contains("send-text p1")).collect()
    }

    /// `(title, text)` of the reports the service wrote.
    fn told<S: Store>(c: &Mutex<Core<S, Starts>>) -> Vec<(Option<String>, String)> {
        let rows = c.lock().unwrap().store.reports().unwrap();
        (rows.into_iter())
            .filter(|r| r.info.state == ReportState::Blocked)
            .map(|r| (r.info.title, r.info.text))
            .collect()
    }

    fn head<S: Store>(c: &Mutex<Core<S, Starts>>) -> HeadRow {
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

    /// Keys are off for a herdr that nobody has verified; the lines still go.
    #[test]
    fn an_unverified_herdr_still_gets_the_line() {
        let (core, fake) = (memory(), pane("idle"));
        (core.lock().unwrap())
            .herdr_version(Some("0.9.6".into()))
            .unwrap();
        fact(&core, T0, ci(A, "failed", "unit"));
        round(&core, &fake, T0 + SEC);
        assert_eq!(lines(&fake).len(), 1);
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

    /// A pane in which a fact of a new head arrives while the line for the old one is on its way.
    struct Moves<'a> {
        fake: &'a Fake,
        core: &'a Tested,
    }

    impl Herdr for Moves<'_> {
        fn call(&self, args: &[&str]) -> std::result::Result<String, String> {
            if args.starts_with(&["pane", "read"]) {
                fact(self.core, T0 + SEC, ci(B, "running", "unit"));
            }
            self.fake.call(args)
        }
    }

    #[test]
    fn a_head_that_moves_between_the_queue_and_the_keys_stops_the_line() {
        let (core, fake) = (memory(), pane("idle"));
        let first = fact(&core, T0, ci(A, "failed", "unit"));
        let moves = Moves {
            fake: &fake,
            core: &core,
        };
        round(&core, &moves, T0 + SEC);
        assert_eq!(head(&core).sha, B);
        assert_eq!(lines(&fake), Vec::<String>::new());
        let row = core.lock().unwrap().store.fact(&first.id).unwrap().unwrap();
        assert_eq!(row.line, Some(CiLine::Dropped));
    }

    /// The session ends before its line could go, and comes back after the lead was told.
    #[test]
    fn a_reported_line_is_never_typed() {
        let (core, fake) = (memory(), pane("working"));
        let first = fact(&core, T0, ci(A, "failed", "unit"));
        round(&core, &fake, T0 + SEC);
        let status = |status| {
            let mut c = core.lock().unwrap();
            let mut s = c.store.session("s1").unwrap().unwrap();
            s.info.status = status;
            c.store.atomic(|t| t.put_session(&s)).unwrap();
        };
        status(SessionStatus::Ended);
        fake.show(shown("idle"));
        round(&core, &fake, T0 + 10 * MIN);
        assert_eq!(told(&core).len(), 1);
        status(SessionStatus::Idle);
        round(&core, &fake, T0 + 12 * MIN);
        assert_eq!(lines(&fake), Vec::<String>::new());
        let row = core.lock().unwrap().store.fact(&first.id).unwrap().unwrap();
        assert_eq!(row.line, Some(CiLine::Reported));
    }

    #[test]
    fn a_line_that_did_not_reach_the_pane_is_tried_again() {
        let (core, fake) = (memory(), pane("idle"));
        fact(&core, T0, ci(A, "failed", "unit"));
        *fake.broken.borrow_mut() = Some("pane send-text");
        round(&core, &fake, T0 + SEC);
        *fake.broken.borrow_mut() = None;
        round(&core, &fake, T0 + 5 * MIN);
        round(&core, &fake, T0 + 6 * MIN);
        assert_eq!(lines(&fake).len(), 1, "the second try did not go");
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
        let dir = PathBuf::from(paths::real(&dir.display().to_string()).unwrap().unwrap());
        let cwd = dir.join("src").display().to_string();
        let mut c = core(MemoryStore::new("e", 64), &sessions(&cwd));
        c.orders.path = Some(allow::tools());
        c.note_project(T0, "vids", &cwd).unwrap();
        approve(&mut c, T0);
        (dir, Mutex::new(c))
    }

    fn approve<S: Store, E: Executor>(c: &mut Core<S, E>, now: u64) {
        let project = "vids".to_string();
        c.orders_approve(
            now,
            OrdersApproveArgs {
                project,
                expect: None,
            },
        )
        .unwrap();
    }

    fn echo() -> String {
        PathBuf::from(allow::tools())
            .join("echo.exe")
            .display()
            .to_string()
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
        assert_eq!(got[0].cmd, [echo().as_str(), "t50", A, "x{sha}"]);
        assert_eq!(got[0].uses, [USES_CLAUDE]);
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

    /// Three starts that did not happen are a storm: the next head gets no run (section 4.13).
    #[test]
    fn a_review_that_cannot_start_three_times_is_a_storm() {
        let (dir, core) = project("storm");
        let fake = pane("working");
        fact(&core, T0, ci(A, "passed", "unit"));
        done(&core, T0, "r.md");
        let mut now = T0 + 2 * MIN;
        for _ in 0..3 {
            round(&core, &fake, now);
            let id = runs(&core).last().unwrap().run_id.clone();
            let outcome = Outcome::StartFailed {
                code: StartFailure::CreateFailed,
                message: "no".into(),
            };
            (core.lock().unwrap())
                .finish("vids", &id, now, outcome)
                .unwrap();
            round(&core, &fake, now);
            now += 2 * MIN;
        }
        assert_eq!(runs(&core).len(), 3);
        fact(&core, now, ci(B, "passed", "unit"));
        done(&core, now, "r2.md");
        round(&core, &fake, now + 2 * MIN);
        round(&core, &fake, now + 4 * MIN);
        assert_eq!(runs(&core).len(), 3, "a run of a storm");
        let alarms = core.lock().unwrap().store.alerts().unwrap();
        core.lock().unwrap().tick(now + 5 * MIN).unwrap();
        let alarms = [alarms, core.lock().unwrap().store.alerts().unwrap()].concat();
        let storm = "spawn_storm:vids/review:t50";
        assert!(alarms.iter().any(|a| a.id == storm), "{alarms:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// In the shadow of the flow a probe is the only process it starts: a head a probe's fact
    /// moved starts no `review_cmd`, though the head before it had an owner who is done.
    #[test]
    fn a_head_moved_by_a_probe_starts_no_review() {
        let (dir, core) = project("probehead");
        let fake = pane("working");
        let mut approved = ci(A, "approved", "r");
        approved.kind = FactKind::Review;
        fact(&core, T0, approved);
        assert_eq!(head(&core).owner_title.as_deref(), Some("a1"));
        done(&core, T0, "r.md");
        let mut moved = ci(B, "running", "unit");
        moved.owner_title = None;
        let probe = Some("probe:gitlab".to_string());
        (core.lock().unwrap())
            .fact_from(T0 + MIN, moved, probe)
            .unwrap();
        assert_eq!(head(&core).sha, B);
        round(&core, &fake, T0 + 3 * MIN);
        round(&core, &fake, T0 + 5 * MIN);
        assert!(runs(&core).is_empty(), "a probe's head started a review");
        // The same move told by `ghorc fact` is the 2.2 reaction: the owner's review starts.
        let c_sha = "cccccccccccccccccccccccccccccccccccccccc";
        fact(&core, T0 + 6 * MIN, ci(c_sha, "running", "unit"));
        round(&core, &fake, T0 + 8 * MIN);
        assert_eq!(runs(&core).len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A probe's `ci` on the owner's head neither opens nor closes the gate of `review_cmd`.
    #[test]
    fn a_probe_fact_on_a_canceled_head_starts_no_review() {
        let (dir, core) = project("probeci");
        let fake = pane("working");
        fact(&core, T0, ci(A, "canceled", "unit"));
        done(&core, T0, "r.md");
        round(&core, &fake, T0 + 2 * MIN);
        assert!(runs(&core).is_empty(), "a canceled head is not reviewed");
        let mut running = ci(A, "running", "unit");
        running.owner_title = None;
        let probe = Some("probe:gitlab".to_string());
        (core.lock().unwrap())
            .fact_from(T0 + 3 * MIN, running, probe)
            .unwrap();
        let h = head(&core);
        assert_eq!(
            (h.ci.as_deref(), h.owner_ci()),
            (Some("running"), Some("canceled"))
        );
        round(&core, &fake, T0 + 5 * MIN);
        round(&core, &fake, T0 + 7 * MIN);
        assert!(runs(&core).is_empty(), "a probe's ci opened the gate");
        // The owner's own fact on that head opens it.
        fact(&core, T0 + 8 * MIN, ci(A, "running", "unit"));
        round(&core, &fake, T0 + 10 * MIN);
        assert_eq!(runs(&core).len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A head a probe moved keeps the owner; the owner's own fact on it starts the review.
    #[test]
    fn the_owner_fact_on_a_head_a_probe_moved_starts_the_review() {
        let (dir, core) = project("probeowner");
        let fake = pane("working");
        fact(&core, T0, ci(A, "passed", "unit"));
        let mut moved = ci(B, "running", "unit");
        moved.owner_title = None;
        let probe = Some("probe:gitlab".to_string());
        (core.lock().unwrap())
            .fact_from(T0 + MIN, moved, probe)
            .unwrap();
        let h = head(&core);
        assert_eq!((h.sha.as_str(), h.moved_by_probe), (B, true));
        assert_eq!(h.owner_title.as_deref(), Some("a1"));
        done(&core, T0 + MIN, "r.md");
        round(&core, &fake, T0 + 3 * MIN);
        assert!(runs(&core).is_empty(), "a probe's head started a review");
        let mut own = ci(B, "running", "unit");
        own.owner_title = None;
        fact(&core, T0 + 4 * MIN, own);
        assert!(!head(&core).moved_by_probe);
        round(&core, &fake, T0 + 6 * MIN);
        let got = runs(&core);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].run_id, format!("review:t50:{B}"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn changed_alerts(c: &Tested) -> Vec<String> {
        c.lock().unwrap().tick(T0 + 20 * MIN).unwrap();
        let all = c.lock().unwrap().store.alerts().unwrap();
        all.into_iter()
            .filter(|a| a.kind == AlertKind::OrdersChanged)
            .map(|a| a.message)
            .collect()
    }

    /// A `review_cmd` that is not the listed one does not run, costs no attempt and rings.
    #[test]
    fn a_review_that_is_not_on_the_list_does_not_run_and_takes_no_attempt() {
        for cfg in [
            r#"{"reactions":{"review_cmd":["echo","{branch}","{sha}","x{sha}","more"]}}"#,
            r#"{"reactions":{"review_cmd":["x","{branch}"]}}"#,
        ] {
            let (dir, core) = project("unlisted");
            let fake = pane("working");
            std::fs::write(dir.join(".claude/ghorc.json"), cfg).unwrap();
            fact(&core, T0, ci(A, "passed", "unit"));
            done(&core, T0, "r.md");
            for n in 2..8 {
                round(&core, &fake, T0 + n * MIN);
            }
            assert!(runs(&core).is_empty(), "{cfg}");
            assert_eq!(head(&core).attempts, 0);
            assert!(told(&core).is_empty());
            let said = changed_alerts(&core);
            assert_eq!(said.len(), 1);
            assert!(said[0].contains("review_cmd of vids"), "{said:?}");
            approve(&mut core.lock().unwrap(), T0 + 9 * MIN);
            round(&core, &fake, T0 + 10 * MIN);
            assert_eq!(runs(&core).len(), 1, "{cfg}");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// The program was swapped before the start: no attempt, no storm, and the same head is
    /// reviewed once the command is approved again.
    #[test]
    fn a_review_whose_program_was_swapped_at_the_start_takes_no_attempt() {
        let (dir, core) = project("swapped");
        let fake = pane("working");
        fact(&core, T0, ci(A, "passed", "unit"));
        done(&core, T0, "r.md");
        round(&core, &fake, T0 + 2 * MIN);
        let first = runs(&core)[0].run_id.clone();
        let outcome = Outcome::StartFailed {
            code: StartFailure::CreateFailed,
            message: crate::run::NOT_LISTED.into(),
        };
        (core.lock().unwrap())
            .finish("vids", &first, T0 + 2 * MIN, outcome)
            .unwrap();
        round(&core, &fake, T0 + 3 * MIN);
        assert!(runs(&core).is_empty(), "the run goes");
        assert_eq!(head(&core).attempts, 0);
        assert!(told(&core).is_empty());
        let said = changed_alerts(&core);
        assert!(said[0].contains("review_cmd of vids"), "{said:?}");
        // The listed program still has its hash, and the file is read again: it still waits.
        let file = dir.join(".claude/ghorc.json");
        let text = std::fs::read_to_string(&file).unwrap();
        std::fs::write(&file, text + "\n").unwrap();
        for n in 4..30 {
            round(&core, &fake, T0 + n * MIN);
        }
        assert!(runs(&core).is_empty(), "no start without an approval");
        approve(&mut core.lock().unwrap(), T0 + 30 * MIN);
        round(&core, &fake, T0 + 31 * MIN);
        let again = runs(&core);
        assert_eq!(again.len(), 1);
        assert_eq!(
            (again[0].run_id.clone(), again[0].state),
            (first, RunState::Running)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_branch_that_reads_as_an_option_or_a_sha_that_is_not_hex_starts_no_review() {
        let head_with = |branch: &str, sha: &str| HeadRow {
            project: "vids".into(),
            branch: branch.into(),
            sha: sha.into(),
            draft: false,
            owner_title: None,
            ci: None,
            moved_by_probe: false,
            ci_by_probe: false,
            owner_ci: None,
            review: ReviewState::NeedsReview,
            attempts: 0,
            run_id: None,
            result_by_ms: None,
            retry_ms: 0,
            at_ms: 0,
        };
        let argv: Vec<String> = ["g", "{branch}", "{sha}"].map(String::from).to_vec();
        assert_eq!(
            filled(&argv, &head_with("fix", "ab12")),
            Ok(["g", "fix", "ab12"].map(String::from).to_vec())
        );
        assert!(filled(&argv, &head_with("--upload-pack=x", "ab12")).is_err());
        assert!(filled(&argv, &head_with("-x", "ab12")).is_err());
        assert!(filled(&argv, &head_with("fix", "ab12;x")).is_err());
        assert!(filled(&argv, &head_with("fix", "")).is_err());

        let (dir, core) = project("dash");
        let fake = pane("working");
        // `fact` refuses such a branch; a head already in the database is refused here.
        let row = HeadRow {
            owner_title: Some("a1".into()),
            ..head_with("--upload-pack=x", A)
        };
        (core.lock().unwrap().store)
            .atomic(|s| s.put_head(&row))
            .unwrap();
        done(&core, T0, "r.md");
        round(&core, &fake, T0 + 2 * MIN);
        assert!(runs(&core).is_empty());
        let report = told(&core);
        assert!(
            report.iter().any(|r| r.1.contains("starts with -")),
            "{report:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_linked_worktree_does_not_choose_the_review() {
        let base = std::env::temp_dir().join(format!("ghorc-linked-{}", std::process::id()));
        let (main, tree) = (base.join("main"), base.join("tree"));
        let gitdir = main.join(".git/worktrees/tree");
        for dir in [&gitdir, &main.join(".claude"), &tree.join(".claude")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(gitdir.join("commondir"), "../..\n").unwrap();
        let pointer = format!("gitdir: {}\n", gitdir.display());
        std::fs::write(tree.join(".git"), pointer).unwrap();
        let cfg = |name: &str| format!(r#"{{"reactions":{{"review_cmd":["{name}"]}}}}"#);
        std::fs::write(tree.join(".claude/ghorc.json"), cfg("branch")).unwrap();
        let cwd = tree.display().to_string();
        assert_eq!(review_cmd(&cwd), None, "the main checkout has no review");
        std::fs::write(main.join(".claude/ghorc.json"), cfg("main")).unwrap();
        let got = review_cmd(&cwd);
        let _ = std::fs::remove_dir_all(&base);
        assert_eq!(got, Some((main, vec!["main".to_string()])));
    }

    #[test]
    fn a_review_that_brings_no_verdict_in_two_hours_has_failed() {
        const WAIT: u64 = REVIEW_RESULT_TIMEOUT_S * SEC;
        assert_eq!(WAIT, 120 * MIN);
        let (dir, core) = project("verdict");
        let fake = pane("working");
        fact(&core, T0, ci(A, "passed", "unit"));
        done(&core, T0, "r.md");
        round(&core, &fake, T0 + MIN);
        let first = format!("review:t50:{A}");
        let ok = |now: u64, id: &str| {
            let outcome = Outcome::Succeeded;
            core.lock()
                .unwrap()
                .finish("vids", id, now, outcome)
                .unwrap();
        };
        let mut now = T0 + 2 * MIN;
        for (n, id) in [first.clone(), format!("{first}:2"), format!("{first}:3")]
            .into_iter()
            .enumerate()
        {
            ok(now, &id);
            round(&core, &fake, now);
            round(&core, &fake, now + WAIT - 1);
            let h = head(&core);
            assert_eq!((h.review, h.attempts), (ReviewState::Running, n as u32));
            round(&core, &fake, now + WAIT);
            let h = head(&core);
            let failed = (ReviewState::NeedsReview, n as u32 + 1);
            assert_eq!((h.review, h.attempts), failed);
            now += WAIT + 2 * MIN;
            round(&core, &fake, now);
        }
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(runs(&core).len(), 3, "no fourth run");
        let want = (
            Some("a1".to_string()),
            "review failed 3 times on t50".into(),
        );
        assert_eq!(told(&core), [want]);
    }

    #[test]
    fn status_shows_the_latest_sixteen_branches_and_fewer_in_a_full_frame() {
        let core = memory();
        for n in 0..20 {
            let mut a = ci(A, "passed", "unit");
            a.branch = format!("b{n}");
            fact(&core, T0 + n * SEC, a);
        }
        let status = || {
            let said = core.lock().unwrap().status(T0 + MIN).unwrap();
            let len = said.to_string().len();
            let s: StatusResult = serde_json::from_value(said).unwrap();
            (s, len)
        };
        let (s, _) = status();
        let names: Vec<&str> = s.reactions.iter().map(|r| r.branch.as_str()).collect();
        assert_eq!((names.len(), s.truncated), (16, Some(true)));
        assert_eq!((names[0], names[15]), ("b19", "b4"));
        // The rest of the status leaves no room for all of them.
        let mut big = session("s9", "a9", None);
        big.info.message = Some("x".repeat(RESULT_BUDGET - 3000));
        (core.lock().unwrap().store)
            .atomic(|t| t.put_session(&big))
            .unwrap();
        let (s, len) = status();
        assert!(len <= RESULT_BUDGET, "{len}");
        let shown = s.reactions.len();
        assert!(shown > 0 && shown < 16, "{shown}");
        assert_eq!(s.reactions[0].branch, "b19");
        assert_eq!(s.truncated, Some(true));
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
            (|a| a.branch = "a b".into(), "branch"),
            (|a| a.branch = "a\nb".into(), "branch"),
            (|a| a.branch = "a\u{202e}b".into(), "branch"),
            (|a| a.branch = "a\u{200b}b".into(), "branch"),
            (|a| a.branch = "$(x)".into(), "branch"),
            (|a| a.branch = "a`x`".into(), "branch"),
            (|a| a.branch = "a..b".into(), "branch"),
            (|a| a.head_sha = Some("HEAD".into()), "head_sha"),
            (|a| a.state = "approved".into(), "state"),
        ] {
            let mut a = ci(A, "failed", "unit");
            change(&mut a);
            let e = core.lock().unwrap().fact(T0, a).unwrap_err();
            assert_eq!(e.code, ErrorCode::InvalidRequest, "{field}");
        }
        let mut plain = ci(A, "passed", "unit");
        (plain.branch, plain.head_sha) = ("feature/a.b_c+d@1-2".into(), None);
        fact(&core, T0, plain);
        let mut headless = ci(A, "failed", "unit");
        headless.head_sha = None;
        headless.owner_title = None;
        fact(&core, T0, headless);
        round(&core, &pane("idle"), T0 + SEC);
        assert!(told(&core).is_empty());
        assert!(core.lock().unwrap().reactions().unwrap().0.is_empty());
    }
}
