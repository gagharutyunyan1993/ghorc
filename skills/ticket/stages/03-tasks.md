# Stage 3: Tasks

Goal: a split of the plan into tasks that can be implemented without talking to each other, grouped in waves.

## Steps
1. `ticket.cjs stage <slug> tasks`.
2. One `ghorc:scout` drafts `tasks.md` from `spec.md` and `plan.md`; you save it within 200 lines. Judge and redraft
   as in the Plan stage (two redrafts).
3. `node "${CLAUDE_PLUGIN_ROOT}/scripts/ticket.cjs" check-plan <slug>`. It must pass before this stage ends; its
   one-line reason is what to fix. It checks the format below and nothing about quality: quality is your judgement.

## Format of tasks.md
Each task is a block headed `## T1`, `## T2`... with these lines:
- `Files:` every file the task may touch (comma separated); the task touches nothing else.
- `Do:` what to change, in up to five lines.
- `Acceptance:` the ids from `spec.md` it satisfies (`A1, A3`) and the command or test that shows it.
- `Depends on:` task ids, or `none`.
A block stays under 20 lines. After the blocks, a `## Waves` section lists the waves, for example `Wave 1: T1, T2` and
`Wave 2: T3`.

## Rules for the split
- Usually three to seven tasks; more than ten needs a stated reason. Light: one or two.
- A dependency exists only where one task needs the output of another. Groundwork used by several tasks is its own
  first task.
- No two tasks of one wave list the same file. If they must, make one depend on the other or merge them.
- A task a single implementer can finish in one context; if it needs reading a whole subsystem, split it.
- Each acceptance id is cited by at least one task; each task cites at least one id.
- Tests belong to the task whose code they cover, not to a last "tests" task.

No gate. After the check passes, move on to Analyze.
