//! Facts of the projects (protocol 4.11): what `fact` stores, which head of a branch it tells of
//! and which failed check owes a line. The service asks no server: the project brings them.

use serde_json::Value;

use super::check::{Reply, capped, check_bytes, invalid, rfc3339, to_value};
use super::core::{Core, Executor};
use super::store::*;
use crate::proto::{clip, *};

const CI_STATES: [&str; 5] = ["failed", "passed", "running", "canceled", "skipped"];
const REVIEW_STATES: [&str; 2] = ["approved", "changes_requested"];
const BRANCH_MAX_BYTES: usize = 200;
const NAME_MAX_BYTES: usize = 200;
const PATH_MAX_BYTES: usize = 1000;
/// Lines about failed checks one head may get.
const LINES_PER_HEAD: usize = 3;
/// A fact and a head are forgotten after this.
const KEPT_MS: u64 = 7 * 24 * 3600 * 1000;
/// And no more facts than this are kept: the oldest go first.
const KEPT: usize = 1000;
/// Branches `status` shows, the latest first.
const REACTIONS_MAX: usize = 16;

fn check(a: &mut FactArgs) -> Reply<()> {
    for field in [
        &mut a.head_sha,
        &mut a.check,
        &mut a.url,
        &mut a.log_file,
        &mut a.owner_title,
    ] {
        field.take_if(|v| v.is_empty());
    }
    if a.project.is_empty() {
        return Err(invalid("project is empty", "project"));
    }
    check_bytes("project", &a.project, defaults::PROJECT_MAX_BYTES)?;
    // A branch reaches a pane and the arguments of `review_cmd`, and a fork names its own.
    let good = |c: char| c.is_ascii_alphanumeric() || "._/+@-".contains(c);
    let b = &a.branch;
    if b.is_empty() || b.starts_with('-') || b.contains("..") || !b.chars().all(good) {
        return Err(invalid("branch is not a branch name", "branch"));
    }
    check_bytes("branch", &a.branch, BRANCH_MAX_BYTES)?;
    let hex = |s: &String| (7..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit());
    if a.head_sha.as_ref().is_some_and(|s| !hex(s)) {
        return Err(invalid(
            "head_sha is 7 to 64 hexadecimal digits",
            "head_sha",
        ));
    }
    let states: &[&str] = match a.kind {
        FactKind::Ci => &CI_STATES,
        FactKind::Review => &REVIEW_STATES,
    };
    if !states.contains(&a.state.as_str()) {
        let m = format!("state is one of {}", states.join(", "));
        return Err(invalid(m, "state"));
    }
    for (name, value, max) in [
        ("check", &a.check, NAME_MAX_BYTES),
        ("owner_title", &a.owner_title, NAME_MAX_BYTES),
        ("url", &a.url, PATH_MAX_BYTES),
        ("log_file", &a.log_file, PATH_MAX_BYTES),
    ] {
        check_bytes(name, value.as_deref().unwrap_or(""), max)?;
    }
    Ok(())
}

fn same_branch(a: &FactArgs, b: &FactArgs) -> bool {
    (&a.project, &a.branch) == (&b.project, &b.branch)
}

/// The signature of a fact: a second one with the same is the same fact.
fn same(a: &FactArgs, b: &FactArgs) -> bool {
    same_branch(a, b)
        && (a.kind, &a.head_sha, &a.check, &a.state) == (b.kind, &b.head_sha, &b.check, &b.state)
}

impl<S: Store, E: Executor> Core<S, E> {
    pub(super) fn fact(&mut self, now: u64, a: FactArgs) -> Reply<Value> {
        self.fact_from(now, a, None)
    }

    /// `fact`, brought by `source` (`probe:<name>` of a flow): such a fact owes no line to a
    /// pane, and keeps no address of the file it came from.
    pub(super) fn fact_from(
        &mut self,
        now: u64,
        mut a: FactArgs,
        source: Option<String>,
    ) -> Reply<Value> {
        check(&mut a)?;
        if source.is_some() {
            (a.url, a.log_file, a.owner_title) = (None, None, None);
        }
        let facts = self.store.facts()?;
        let had = facts.iter().find(|f| same(&f.info.fact, &a));
        let repeated = had.is_some();
        let head = self.head_after(now, &a, &facts, source.is_some())?;
        // A shorter repeat keeps what the first one told. After the head: an old fact's owner
        // must not take the branch back.
        if let Some(FactRow { info, .. }) = had {
            let kept = &info.fact;
            a.url = a.url.take().or_else(|| kept.url.clone());
            a.log_file = a.log_file.take().or_else(|| kept.log_file.clone());
            a.owner_title = a.owner_title.take().or_else(|| kept.owner_title.clone());
        }
        let mut line = had.and_then(|f| f.line);
        let failed = a.kind == FactKind::Ci && a.state == "failed" && !a.draft && source.is_none();
        if failed && head.is_some() && line.is_none() {
            let lines = facts.iter().filter(|f| {
                same_branch(&f.info.fact, &a)
                    && f.info.fact.head_sha == a.head_sha
                    && f.line.is_some_and(|l| l != CiLine::Dropped)
            });
            line = (lines.count() < LINES_PER_HEAD).then_some(CiLine::Waiting);
        }
        let old = had.map(|f| (f.info.id.clone(), f.info.at.clone(), f.at_ms));
        let id = self.store.atomic(|s| {
            let (id, at, at_ms) = match old {
                Some(old) => old,
                None => (s.next_order()?.to_string(), rfc3339(now), now),
            };
            let event = EventBody::FactReceived {
                id: id.clone(),
                project: a.project.clone(),
                branch: a.branch.clone(),
                fact_kind: a.kind,
                state: a.state.clone(),
            };
            s.put_fact(&FactRow {
                info: FactInfo {
                    id: id.clone(),
                    at,
                    fact: a,
                },
                at_ms,
                line,
                source,
            })?;
            if let Some(head) = &head {
                s.put_head(head)?;
            }
            s.emit(now, event)?;
            Ok(id)
        })?;
        to_value(&FactResult { id, repeated })
    }

    /// The head of the branch as this fact leaves it. `None`: the fact names no head, or one the
    /// branch has left already (a late result of an old pipeline). A head a probe moves keeps the
    /// owner of the branch but is marked as moved by a probe until a fact of the owner tells of
    /// it; a probe's `ci` is kept apart from the owner's; a probe does not change whether a head
    /// is a draft. In the shadow a probe is the only process the flow starts, so what it brings
    /// never starts `review_cmd`: it neither opens nor closes its gate.
    fn head_after(
        &self,
        now: u64,
        a: &FactArgs,
        facts: &[FactRow],
        by_probe: bool,
    ) -> Result<Option<HeadRow>> {
        let Some(sha) = &a.head_sha else {
            return Ok(None);
        };
        let old = self.store.head(&HeadRow::id(&a.project, &a.branch))?;
        let seen = || {
            (facts.iter())
                .any(|f| same_branch(&f.info.fact, a) && f.info.fact.head_sha.as_ref() == Some(sha))
        };
        let mut head = match old {
            Some(head) if head.sha == *sha => head,
            Some(_) if seen() => return Ok(None),
            // A new head: the review and its attempts start over.
            old => HeadRow {
                project: a.project.clone(),
                branch: a.branch.clone(),
                sha: sha.clone(),
                draft: false,
                owner_title: old.and_then(|h| h.owner_title),
                ci: None,
                moved_by_probe: by_probe,
                ci_by_probe: false,
                owner_ci: None,
                review: ReviewState::NeedsReview,
                attempts: 0,
                run_id: None,
                result_by_ms: None,
                retry_ms: 0,
                at_ms: now,
            },
        };
        if !by_probe {
            head.draft = a.draft;
            head.moved_by_probe = false;
        }
        head.at_ms = now;
        head.owner_title = a.owner_title.clone().or(head.owner_title);
        match a.kind {
            FactKind::Ci => head.set_ci(&a.state, by_probe),
            FactKind::Review if !a.draft => {
                head.run_id = None;
                head.review = match a.state.as_str() {
                    "approved" => ReviewState::UpToDate,
                    _ => ReviewState::ChangesRequested,
                };
            }
            FactKind::Review => {}
        }
        Ok(Some(head))
    }

    pub(super) fn fact_show(&self, id: &str) -> Reply<Value> {
        match self.store.fact(id)? {
            Some(FactRow { info, .. }) => to_value(&info),
            None => {
                let m = format!("no fact {}", clip(id));
                Err(ErrorBody::new(ErrorCode::NotFound, m))
            }
        }
    }

    /// `status.reactions`, and whether some were left out.
    pub(super) fn reactions(&self) -> Result<(Vec<ReactionInfo>, bool)> {
        let mut heads = self.store.heads()?;
        heads.sort_by_key(|h| std::cmp::Reverse(h.at_ms));
        let (heads, cut) = capped(heads, REACTIONS_MAX);
        let shown = heads.into_iter().map(|h| ReactionInfo {
            project: h.project,
            branch: h.branch,
            head_sha: h.sha,
            ci: h.ci,
            review: h.review,
            attempts: h.attempts,
        });
        Ok((shown.collect(), cut))
    }

    pub(super) fn prune_facts(&mut self, now: u64) -> Result<()> {
        let old = |at: u64| now.saturating_sub(at) >= KEPT_MS;
        let mut facts = self.store.facts()?;
        facts.sort_by_key(|f| f.at_ms);
        let over = facts.len().saturating_sub(KEPT);
        let facts: Vec<String> = (facts.into_iter().enumerate())
            .filter(|(i, f)| *i < over || old(f.at_ms))
            .map(|(_, f)| f.info.id)
            .collect();
        let mut heads = self.store.heads()?;
        heads.retain(|h| old(h.at_ms));
        if facts.is_empty() && heads.is_empty() {
            return Ok(());
        }
        self.store.atomic(|s| {
            for id in &facts {
                s.remove_fact(id)?;
            }
            for h in &heads {
                s.remove_head(&HeadRow::id(&h.project, &h.branch))?;
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use crate::daemon::react::tests::{ci, fact, memory};
    use crate::daemon::report::tests::T0;

    const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    #[test]
    fn a_shorter_repeat_keeps_the_link_and_the_log() {
        let core = memory();
        let mut full = ci(SHA, "failed", "unit");
        full.url = Some("https://ci/1".into());
        full.log_file = Some("C:/w/unit.log".into());
        let id = fact(&core, T0, full).id;
        let mut short = ci(SHA, "failed", "unit");
        short.owner_title = None;
        assert!(fact(&core, T0 + 1, short).repeated);
        let shown = core.lock().unwrap().fact_show(&id).unwrap();
        assert_eq!(
            (&shown["url"], &shown["log_file"], &shown["owner_title"]),
            (
                &"https://ci/1".into(),
                &"C:/w/unit.log".into(),
                &"a1".into()
            )
        );
        let mut moved = ci(SHA, "failed", "unit");
        moved.url = Some("https://ci/2".into());
        assert!(fact(&core, T0 + 2, moved).repeated);
        let shown = core.lock().unwrap().fact_show(&id).unwrap();
        assert_eq!(
            (&shown["url"], &shown["log_file"]),
            (&"https://ci/2".into(), &"C:/w/unit.log".into())
        );
    }
}
