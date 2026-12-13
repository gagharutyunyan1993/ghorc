# Stage 5: Implement

Goal: the tasks done, wave by wave, in the worktree, with checks green after each wave.

## Small ticket
There are no waves and no `tasks.md`: the whole change is one task described by `goal.md`. Run `ticket.cjs stage <slug>
implement`, create the branch as below, and give one implementer a brief with the goal, the criteria, the files of
`goal.md` as `you_own` and its checks. Accept by facts, commit, go to Review. A change that needs a fourth file or a
critical path is no longer small: `ticket.cjs size <slug> full`.

## Before the first wave
- `ticket.cjs stage <slug> implement` (it refuses without both gates).
- Work happens in a worktree or branch for this ticket, not on the base branch. Get the branch name from `node
  "${CLAUDE_PLUGIN_ROOT}/scripts/ticket.cjs" branch <slug> --id <ticket id>`, then create it from the base branch
  (`project.baseBranch`; empty means the default branch of the remote).
- The lead commits locally on the ticket branch at the end of each wave (and later of each fix round). A local commit
  is not a push; pushing waits for Deliver. With `isolation.clone` on, workers change a clone: tell each worker to
  report the changed files and not to commit, and paste `ticket.cjs profile` into the brief (a clone has only
  `.claude/ghorc.json`).

## Per wave
1. Read the wave from `tasks.md`. Check again that no two tasks of the wave share a file.
2. One brief per task (skill `ghorc:brief`, Template 1): the task block, the acceptance ids with their text, the
   profile, the paths of `spec.md` and `plan.md`, `you_own` = the task's `Files:`, and the check commands. Effort
   follows the lead's Routing table (`ghorc:implementer` sonnet medium; higher for a critical path).
3. Start all tasks of the wave in one message. With a terminal backend each is a tab named `t<NN>-impl-<n>`; without
   one, `Agent(subagent_type: "ghorc:implementer", model: "sonnet", effort: "medium", prompt: <brief>)`.
4. Accept by facts: the changed files stay inside `Files:`, each check the brief named ran with its output quoted.
   Then run the config `checks` fast command on the merged result, in the background if it is slow.
5. A failure in a task's own files: send the cause back to the same worker once; a second failure blocks the task. A
   failure that comes from two tasks together: a new agent with both diffs and the failing output. Record the task
   states.
6. When the wave is accepted and the checks are green, stage the files of the wave by name and commit them on the
   ticket branch (a short message in `project.commitLanguage`, no amend, no skipping hooks).

## Rules
- A task needing a change in another repository is blocked, not worked around. Say what the other team has to do.
- Implementers do not run `full`, do not run the build or a bare test runner, do not commit: the lead does, per wave.
- A bug with a reproduction: let the first task add the failing test or script, see it fail, then fix. Where the
  project has no test runner, the first task writes the shortest repeatable command that shows the failure and records
  its output.
- When a task turns out to need a file outside `Files:`, the worker stops and reports. You change the task or add a
  task and re-run `check-plan`; the worker does not widen its own scope.
- After the last wave, run `fast` plus lint on the final tree. `full` runs once, later, by the lead, only when the
  config requires it for this kind of change.

Stage ends when every task is done, the checks of the config are green on the committed tree, and the last wave is
committed. Draft the commit message and request text for Deliver now, while the work is fresh; nothing is sent yet.
