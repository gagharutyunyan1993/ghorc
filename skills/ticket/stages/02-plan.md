# Stage 2: Plan

Goal: an approach that satisfies the acceptance ids, with the cost of choosing it. No code here.

## Steps
1. `ticket.cjs stage <slug> plan`.
2. One `ghorc:scout` (sonnet, medium) drafts `plan.md` to its facts path. The brief carries the spec text, the profile
   and the instruction to read only files the spec names plus their direct neighbours. It returns text; you save it.
3. Judge it against the checklist below. Do not patch its prose: send the specific gap back to the same agent once,
   then to a new agent once. After two redrafts, change the task statement yourself or ask the owner.
4. Save as `plan.md`, within 250 lines (light: half a page, no alternatives section).

## Contents of plan.md
- Approach: what changes and why this way, in steps small enough to become tasks.
- Rejected alternatives: one or two, each with the reason it lost. Full only.
- Files: the files or directories to change, create or delete, each with a one-line reason and `file:line` anchors.
- Invariants: for each invariant and prohibition of the profile, `affects` or `does not affect`, and when it affects,
  how the plan keeps it. A missing line is a gap.
- Tests: what proves each acceptance id; which existing tests must stay green; which checks of the config run.
- Risks: what could go wrong, how it would show, how to undo the change.

## Checklist before you accept
- Every acceptance id has a way to be proved.
- Nothing in the plan is outside the spec's scope; if something is needed, it goes back to the owner as a spec change.
- Every path named exists or is marked `new`; spot check three with `git ls-files`.
- Anything involving a critical path of `.claude/ghorc.json` is marked, so Review routes it to the critical reviewer.

No gate at this stage. If the plan needs a decision the owner has not made, record it in Open questions of the spec,
block the ticket and ask.
