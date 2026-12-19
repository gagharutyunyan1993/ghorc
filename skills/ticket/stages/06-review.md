# Stage 6: Review

Goal: one reviewed commit that the owner can trust, found by readers who did not write it.

The implementers each saw one task; nobody has yet read the assembled change against every acceptance id. This
stage runs the review engine of `/ghorc:mr-review` (`skills/mr-review/references/engine.md`) on the ticket's range
by default, at every size: the three bundled review skills, the acceptance lens, the lenses the change triggers, a
verifier per report and the verdict map.

## Steps
1. `ticket.cjs stage <slug> review`.
2. The work is committed (stage 5). Pin the range: `<base>` is `git merge-base <base branch> HEAD`, `<head>` is
   `git rev-parse HEAD` (full SHAs). Do not read the diff yourself; read `git diff --stat <base>...<head>` and the
   changed file list only. Make the review tree of engine.md ("Review tree"):
   `node "${CLAUDE_PLUGIN_ROOT}/scripts/review-tree.cjs" add --repo <repo> --head <head> --slug <slug>`, a detached
   worktree of `<head>` outside the project, read by the skill runners and the verifiers; `<tree>` is the path after
   `tree:`. A fix round makes a new one at the new head. Record the report-only baseline (engine.md, "Report-only
   check"): `git status --porcelain` of the ticket worktree, of the user's own checkout when the ticket runs in a
   separate worktree, and of `<tree>`.
3. Depth: the `level` line of `node "${CLAUDE_PLUGIN_ROOT}/scripts/review-settings.cjs"` (run in the repository;
   `review.enabled` does not gate this stage, `ticket.enabled` already did). `light` tickets use it too.
4. Readers, all started in one response where they are Agent calls (engine.md, "Skill reports", "Lenses"):
   - the three skill runners (`ghorc:skill-reviewer`: `code-review` at the depth with `--max-findings all` on
     `<base>...<head>`, `security-review`, `simplify` report-only), always;
   - the acceptance lens `acc` (`ghorc:reviewer`, sonnet, medium), always: every acceptance id of `spec.md` and the
     project's rule files (`CLAUDE.md`, `AGENTS.md`, `.claude/rules/`, the rule files of the project profile), with a
     closing finding for each acceptance id the change does not satisfy;
   - the triggered lenses, decided from the file list and names-only searches, never from reading the diff: `sec`
     whenever the change touches authentication, sessions, cookies, security headers, secrets or input validation
     (never skipped, whatever `criticalPaths` says), `sil`, `typ`, `com` and `arc` by their triggers; unsure on a
     change of more than about 200 lines or 5 files means the lens runs;
   - the lenses of the depth table, and `ghorc:reviewer-critical` (a model other than the implementers', per the
     lead's rules) when a changed file is under `criticalPaths`, the ticket touches authentication, money, data or
     recovery, or the size is `full` and the change alters a public interface.
   Names use the ticket's package id as `<n>` (`t07-cr-skill-reviewer`, `t07-acc-reviewer`). Every brief carries the
   output of `ticket.cjs profile` and the report grammar of engine.md.
5. Verify and map as engine.md says: one `ghorc:finding-verifier` per report (opus, medium), also for an empty one and
   for `sr`; run the `git status --porcelain` commands of step 2 again and pass each changed path as `--changed`;
   then `scripts/review-map.cjs ... --mode ticket --expect-verifiers <the number of finder reports>`, with the
   `simplify` runner's report given as `--simplify <file>` and every other finder report as `--finder <file>`. The
   report is `.claude/ghorc-out/review/<slug>.md` and ends with a `VERDICT` line. A BLOCKED map is not a verdict:
   re-prompt an unusable report once, else `ticket.cjs block`.
6. Fate of each finding. Take a confirmed one for a fix; a confirmed P2 or P3 whose fix is small, certain and inside
   the ticket's own files is taken too (cheap deferred findings are the ones that never get done). Defer a finding
   only when it is uncertain, large or reaches outside the ticket's files, as a residual risk. Record the fate of
   each: taken, queued with an id, rejected with a reason. Write `review.md` (within 150 lines) with the table, the
   simplification suggestions apart, a `Residual risks` section and the verdict.
7. Fix rounds: turn taken findings into fix tasks, run them like Implement tasks (stage 5, same acceptance by facts;
   tasks on disjoint files in one batch), commit each round locally on the ticket branch, run the fast checks, then
   send the fix increment (`git diff <last reviewed sha>..HEAD`, the fix task list and the files touched) to the same
   `acc` reviewer (continue it by message when it was an Agent call, the same tab otherwise), and alongside it re-run
   `/code-review` (a skill runner, code `cr`) on the fix increment's range `<last reviewed sha>...HEAD` in a new
   review tree at HEAD, then one verifier per report (`acc` and `cr`, also when empty) and the map, with the
   report-only check of step 2. At most 3 rounds that change product code; `review.maxFixRounds` governs lead
   packages, not this stage. A P0 or P1 still open after round 3: `ticket.cjs block <slug> "<reason>"` and narrow the
   task. Findings of the last re-review that are not P0 or P1 go to residual risks.
8. A one-line fix a reviewer spelled out exactly may be applied by you; anything larger is a task for an implementer.
9. UI changes (markup, styles, anything a user looks at): a visual check is required. A worker drives the running
   app and captures what it shows when the project can run one. When it cannot (no environment, a gated flow, a
   missing backend), write `UI not verified: <why>` under `Residual risks` in `review.md`; never leave it out.
10. Remove each review tree with
   `node "${CLAUDE_PLUGIN_ROOT}/scripts/review-tree.cjs" remove --repo <repo> --tree <tree>`, also after a BLOCKED
   map; never remove one any other way. On an accepted verdict record the reviewed commit:
   `node "${CLAUDE_PLUGIN_ROOT}/scripts/ticket.cjs" reviewed <slug> <full sha of HEAD>` (see
   `references/state.md`); HEAD must be the commit the readers saw, or the last fix commit they checked.
   Run the final fast checks again on that SHA, and `full` once on the final tree.

## Verdict words
`ACCEPT`, `ACCEPT_WITH_NOTES` or `CHANGES_REQUIRED`, from the map. A reader's verdict holds for the SHA it was given;
a commit after it that changes product files needs a check of its own. Never copy a verdict to a newer SHA by saying
the change was small.

Review comments you might post on a request are drafted only, in the tone of skill `ghorc:comment-tone`, and shown to
the owner; posting needs the owner's yes.
