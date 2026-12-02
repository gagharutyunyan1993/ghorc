# Stage 6: Review

Goal: one reviewed commit that the owner can trust, found by readers who did not write it.

## Steps
1. `ticket.cjs stage <slug> review`.
2. The work is committed (stage 5). Save the committed range against the base branch to a file
   (`git diff <base>...HEAD > <path>`) and note `git rev-parse HEAD`. Do not read it yourself; read
   `git diff --stat` and individual files only.
3. Pick the readers. Always `ghorc:reviewer` (sonnet, medium) with the spec and plan as context. Add
   `ghorc:reviewer-critical` (a model other than the implementers', per the lead's rules) when any changed file is
   under `criticalPaths`, when the ticket touches authentication, money, data or recovery, or when the size is `full`
   and the diff changes a public interface. A full diff of a large change may instead use the merge request engine in
   `skills/mr-review/references/engine.md` (lenses and a verifier); its report is `.claude/ghorc-out/review/<slug>.md`
   and ends with a `VERDICT` line.
4. Readers report everything they see with `file:line`; you filter. Take a finding when it has a reproduction or a
   precise reading of the code; keep a weaker one as a note. Record the fate of each: taken, queued with an id,
   rejected with a reason. Write `review.md` (within 150 lines) with the table and the verdict.
5. Fix rounds: turn taken findings into fix tasks, run them like Implement tasks (stage 5, same acceptance by facts),
   commit each round locally on the ticket branch, then ask the same reviewer to check the fix diff only. At most
   `review.maxFixRounds` rounds. If a P0 or P1 stays open, `ticket.cjs block <slug> "<reason>"` and
   narrow the task before anyone tries again.
6. A one-line fix a reviewer spelled out exactly may be applied by you; anything larger is a task for an implementer.
7. UI changes: have the change looked at in a running app by a worker when the project can run one; say plainly when
   it could not be checked.
8. On an accepted verdict record the reviewed commit: run
   `node "${CLAUDE_PLUGIN_ROOT}/scripts/ticket.cjs" reviewed <slug> <full sha of HEAD>` (see
   `references/state.md`); HEAD must be the commit the readers saw, or the last fix commit they checked.
   Run the final fast checks again on that SHA.

## Verdict words
`ACCEPT`, `ACCEPT_WITH_NOTES` or `CHANGES_REQUIRED`. A reader's verdict holds for the SHA it was given; a commit after
it that changes product files needs a check of its own. Never copy a verdict to a newer SHA by saying the change was
small.

Review comments you might post on a request are drafted only, in the tone of skill `ghorc:comment-tone`, and shown to
the owner; posting needs the owner's yes.
