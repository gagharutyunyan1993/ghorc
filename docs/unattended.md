# Unattended work (opt-in)

`node scripts/unattended.cjs run` works through a queue of tasks while you are away. It is a Node program, not a model
session: no lead decides what happens next. For each task it prepares a clone of the project, has a headless worker
session do the task there, copies the result into a branch, runs your fast check, has a read-only reviewer session on
another model judge the change, and decides the outcome by code. Then it stops and writes a report. Optionally, behind
its own key, it fast-forwards one local branch to an approved change. It is off by default: with the keys below absent,
ghorc behaves as before and nothing here runs.

Read this page before you switch it on. It says exactly what the runner does and never does, every line it prints, what
each ending asks of you, what it costs, and what you are trusting. [What you trust](#what-you-trust) is not optional
reading.

Words used on this page:

- **runner**: the program `scripts/unattended.cjs run`. **Task**: one entry of the queue file. **Run**: one start of the
  runner; its id is its start in UTC as `YYYYMMDDTHHMMSSZ`.
- **Implementer**: the headless Claude Code session that does the task. **Reviewer**: a second, read-only session on
  another model that judges the change.
- **Clone**: a copy of the committed project in the ghorc tmp directory where the implementer works, so it never
  touches your checkout (see [isolation.md](isolation.md)). **Take**: code copies the clone's changed files into the
  **intake worktree** `<project>/.claude/worktrees/ghorc-q-<id>`, which is a git worktree on the branch `ghorc/q-<id>`.
- **Fast check**: the command in `checks.fast` of `.claude/ghorc.json`.
- **Fix round**: a second implementer session on the same task, started when the review or the fast check found
  something.
- **Pre-start check**: the worker profile's check that the profile is intact and was tested with the installed Claude
  Code (`node scripts/worker-profile.cjs --canary`, see [isolation.md](isolation.md#pre-start-check)).

## What it does and does not do

It does, per task and in this order: prepare a clone, run the implementer in it, take the result into the branch
`ghorc/q-<id>` and commit it (the commit is made by code), run the fast check on exactly that commit (Windows only), run
the reviewer, decide.
Every step is written to the queue file before the next one starts, so a usage limit, a crash or a reboot resumes at the
step. The files it reads and writes are under `<project>/.claude/unattended/` and in the ghorc tmp directory.

It does not, ever, in this version:

- use a model lead. Every decision between steps is a rule in code; a task that needs judgment ends `waiting` for you.
- push, fetch, pull, tag or run any command that touches a remote. A test searches the runner's files for these
  commands. ghorc's code starts only `claude` sessions (which talk to the Anthropic API as any session does), git
  commands on the local repository, and your `checks.fast`.
- merge, unless you turn on `unattended.autoMerge` (off by default); then it does one local fast-forward, by code, under
  the rules in [The merge gate](#the-merge-gate-and-the-automatic-merge). `--help` says the same: nothing is pushed,
  fetched or tagged, and a merge happens only with `unattended.autoMerge`, by one local fast-forward.
- install dependencies in the clone (seed them with `isolation.cloneSeed`) or write anything into a scheduler.
- run tasks in parallel. One task at a time, one run at a time (a lock enforces it).
- start any session when nothing is runnable. An empty queue, a paused queue and a missing queue file end the command
  before any session.

## Switching it on

All of these, in `.claude/ghorc.json`, then the pre-start check:

```json
{
  "isolation": { "workerProfile": true, "clone": true },
  "unattended": { "enabled": true },
  "checks": { "fast": "npm test" }
}
```

1. `isolation.workerProfile: true` and `isolation.clone: true`, and `implementer` in `isolation.cloneRoles` (the default
   list has it). The config check refuses `unattended.enabled: true` otherwise. Worker clones need git 2.41 or newer.
2. A passed pre-start check: run `node "<plugin>/scripts/worker-profile.cjs" --canary` in the project once. The runner
   reads the verdict at start and before every task. A stale verdict (Claude Code updated, profile changed) is run again
   by the runner itself (one short Haiku session; its cost counts toward `unattended.runBudgetUsd`); any other state
   stops the run with [U-3](#run-level-refusals-and-stops).
3. `checks.fast`: a command that tests the project and exits non-zero on failure. On Windows the runner runs it after
   every take, in a fresh tree made from the committed result (see [What happens to one task](#what-happens-to-one-task)),
   so it must pass on the committed files alone. Without it the check is `not run`, and with `autoMerge` nothing is merged.
4. `unattended.enabled: true`. There is no setup item: this is a decision you make in the file after reading this page.
5. Optional: tune the keys in [configuration.md](configuration.md#unattended) (models, bounds, budgets). The defaults
   are: implementer `sonnet`, reviewer `opus`, 5 tasks, 240 minutes, 45 minutes and 80 turns per implementer session,
   10 USD per task, 30 USD per run, one fix round.

Check the file with `node scripts/check-config.cjs`. `status` and `add` work with the key off; `run` refuses with U-1.
Started with a clone of a worker as the project (the working directory, `CLAUDE_PROJECT_DIR` or `--cwd`), `run`, `add`
and `schedule-line` refuse with C-29 (`clone: <dir> is inside a worker clone, which is not a project; run the command
for the project (--cwd <project directory>).`) and write nothing; `status` stays readable. The refusal recognises a
worker clone only under the clones directory of the `GHORC_TMP` in force; started with another `GHORC_TMP` value, `add`
and `run` inside a clone are not refused and treat the clone as a project (a queue, a branch and a worktree are then
left inside the clone; the real project is not touched), so use one `GHORC_TMP` value for a project.

## The queue

The queue is one JSON file, `<project>/.claude/unattended/queue.json`. `add` writes it for you:

```
node "<plugin>/scripts/unattended.cjs" add --id fix-timeout --title "Fix the login timeout" --text "..." [--from <rev>]
node "<plugin>/scripts/unattended.cjs" add --id fix-timeout --title "Fix the login timeout" --file task.md
```

`--file` is read as UTF-8 and trimmed. The command refuses while a run is active (U-11), takes the queue lock around its
read-modify-write (so several `add` commands started together lose no task; if the lock is not free within 5 seconds it
prints [the busy text](#queue-file-refusals-u-5-carries-these) and exits 1), creates the directory with a
`.gitignore` of `*` (so nothing under it shows in `git status`), and prints `added <id> to <queue file> (queued; <k>
tasks queued)`, plus a note when the key is off. If you edit the file by hand, do it between runs, save it as UTF-8 (one
leading byte order mark is skipped), and run `status` to check it.

```json
{"v": 1, "tasks": [
  {"id": "fix-timeout", "title": "Fix the login timeout", "text": "Raise the session timeout in src/auth.js from 15 to 30 minutes and update its test.", "from": "main", "state": "queued"}
]}
```

### Fields you write

| field | rule |
|---|---|
| `id` | 1-18 characters `a-z`, `0-9`, `-`, starting with a letter or digit; unique. It names the clone (`q-<id>-implementer`) and the branch (`ghorc/q-<id>`), so do not reuse the id of a finished task: copy the task under a new id to run it again. |
| `title` | one line, 1-120 characters |
| `text` | 1-20000 characters. The only instruction the worker gets besides ghorc's fixed frame. |
| `from` | optional revision to start from. Default `unattended.base` (`HEAD`), or `unattended.mergeInto` when `autoMerge` is on. |
| `state` | you set only `queued` or `hold` |

No other key is accepted. A task with `hold` is never run; `queued` on a held task that has unfinished runner data
resumes it at its step. A task that already ended (`runner.step` is `end`) cannot be set back to `queued` (Q-10).

### States and who writes what

| state | meaning | who sets it |
|---|---|---|
| `queued` | waits to run | you (`add`, by hand) |
| `hold` | will not run | you; the runner for a task added, changed, removed or forged during a run (H-1, H-2) |
| `running` | a run is working on it (or crashed while doing so) | runner |
| `paused` | stopped before the end; the next run resumes it at its step | runner |
| `done` | committed on `ghorc/q-<id>`, approved by the reviewer; waiting for you | runner |
| `merged` | `done`, and fast-forwarded into `unattended.mergeInto` by the runner | runner |
| `waiting` | the runner needs a decision from you | runner |
| `failed` | something broke; look at the reason and the logs | runner |

The runner writes only `state` and `runner` of the tasks it works on. Before every write it re-reads and re-validates the
file, takes the queue lock for the whole read-modify-write, and applies [the hold rule](#the-hold-rule-and-the-undo-rule)
to everything it did not write itself. `runner` is the runner's data (step, round, base, branch, head, check and
review results, models, cost, reason, ...) and is there to resume; you read the reason, you do not edit it. A finished
task from a real run (paths shortened to `<project>`):

```json
{
  "id": "fix-timeout",
  "title": "Fix the login timeout",
  "text": "Change fake.txt.",
  "state": "done",
  "runner": {
    "v": 1,
    "step": "end",
    "round": 2,
    "models": { "implementer": [ "claude-sonnet-fake" ] },
    "cost": 0.03,
    "sessions": 3,
    "interrupts": 0,
    "notTaken": 0,
    "runs": [ "20261128T195401Z" ],
    "clone": "q-fix-timeout-implementer",
    "branch": "ghorc/q-fix-timeout",
    "reason": "committed on ghorc/q-fix-timeout (880c47e) in <project>/.claude/worktrees/ghorc-q-fix-timeout; review approve; check pass; waiting for the owner",
    "updated": "2026-11-28T19:54:04.720Z",
    "base": "4455b6336438175784e98dcfbea1c800645d5e6b",
    "intake": "<project>/.claude/worktrees/ghorc-q-fix-timeout",
    "head": "880c47ef4b79721029e8177df5c24c669dfbf760",
    "check": { "head": "880c47ef4b79721029e8177df5c24c669dfbf760", "result": "pass", "why": null,
               "log": "<project>/.claude/unattended/runs/20261128T195401Z/fix-timeout/check-2.log" },
    "review": { "head": "880c47ef4b79721029e8177df5c24c669dfbf760", "verdict": "approve", "why": null,
                "models": [ "claude-opus-fake" ] }
  }
}
```

(That run used ghorc's fake `claude` from the tests, never a real session; `round` is 2 because the first round failed
the project's fast check on purpose and went through a fix round. `sessions` and `cost` count every session of the task,
the reviewer's too.)

### The hold rule and the undo rule

While a run is active the runner is the only writer of `state` and `runner` in the queue file, and it keeps the lock
`run.lock`. Anything else that writes the queue file in that time is either you or code a worker got run (the worker's own
commands, or `checks.fast`, which runs code the worker wrote). The runner cannot tell them apart, so it treats both the
same way. At every write of the run, under the queue lock, it compares every task it is not writing with what it knew
after its last write:

- **A task that is new**, or whose `title`, `text` or `from` changed, or whose `state` you moved between `queued` and `hold`:
  the change is kept (your title, text and `from` stay as written), the task is set to `hold` with the reason H-1 and is not
  run. A new task gets a fresh `runner`. If it is the task the run is working on, its work stops there (`task <id>: hold -
  added or changed while a run was active; check it and set state to queued`).
- **A change of `state` into a runner state** (`running`, `paused`, `done`, `merged`, `waiting`, `failed`), or any change
  of `runner`: undone. `state` and `runner` come back from what the run knew and the task is set to `hold` with H-1, so a
  forged `done` is never read as a finished task and a forged step is never resumed.
- **A task that was removed**: put back at its old position with the data the run knew. A task the run knew in an end
  state (`done`, `merged`, `failed` or `waiting`) is put back exactly as the run knew it (state, reason and runner data),
  not on hold. A task in any other state is put back on `hold` with H-2.
- A change to the task the run itself is writing is replaced by the run's own value in the parts the run writes; the
  parts it does not write follow the rules above.

Every task this holds, undoes or puts back (a restored end-state task included) is printed once as `task <id>: held - <why>`, is listed under the task in the run
report as `held: <why>` (a task the run did not touch gets its own `## <id>` section), and is counted in `held` in the final
line. The `<why>` values, joined with `; ` when several apply, are `added during the run`, `removed from the queue file
during the run`, `runner data changed`, `state changed to <state> (this run knew <state>)` and `title, text or from
changed`. From a real run in which the fast check removed `t2` from the queue and set `t3` to `done`:

```
task t2: held - removed from the queue file during the run
task t3: held - state changed to done (this run knew queued)
task t1: done - committed on ghorc/q-t1 (785d5e9) in <project>/.claude/worktrees/ghorc-q-t1; review approve; check pass; waiting for the owner
run 20261128T212802Z: 1 done, 0 merged, 0 waiting, 0 failed, 0 paused, 2 held; 0.02 USD; 0.1 min; stop: queue done
```

and `status` afterwards showed `t2  hold  Task t2  (removed while a run was active (2026-11-28T21:28:05.963Z); put back on
hold from what the run knew; check it and set state to queued)` and `t3  hold  Task t3  (added or changed while a run was
active (2026-11-28T21:28:05.963Z); check it and set state to queued)`.

The queue file is checked after every implementer session, after the fast check, after every reviewer session, at the
start of the merge step, and once more at the end of the run, after the last task's end state is written. A change made
after that last write is not seen by this run; the next run reads it as it reads your own edits (see
[What you trust](#what-you-trust)). To release a held task: check it, then set `state` to `queued` after the run has
ended; a `queued` you write during a run is held again.

The order of work in one run: tasks left `running` by a crashed run, then `paused`, then `queued`, each in file order.

## A first run by hand

Do the first run in front of the screen, on a small task, not from a scheduler. This transcript is from a scratch
project with the fake `claude` of the test suite; the project path is shortened to `<project>`. The numbers, models and
branch contents are the fake's. The text format is what the code prints.

```
$ node "<plugin>/scripts/unattended.cjs" status
unattended: on; <project>\.claude\unattended\queue.json: none
pause: none
lock: free
last report: none

$ node "<plugin>/scripts/unattended.cjs" run
unattended: no queue file at <project>\.claude\unattended\queue.json; nothing to do, no session started.

$ node "<plugin>/scripts/unattended.cjs" add --id fix-timeout --title "Fix the login timeout" --text "Change fake.txt."
added fix-timeout to <project>\.claude\unattended\queue.json (queued; 1 tasks queued)

$ node "<plugin>/scripts/unattended.cjs" add --id second --title "Second task" --text "Change fake.txt again." --from main
added second to <project>\.claude\unattended\queue.json (queued; 2 tasks queued)

$ node "<plugin>/scripts/unattended.cjs" run
run 20261128T195401Z: 2 tasks to run (2 in the queue); report <project>\.claude\unattended\reports\20261128T195401Z.md
task fix-timeout: done - committed on ghorc/q-fix-timeout (880c47e) in <project>/.claude/worktrees/ghorc-q-fix-timeout; review approve; check pass; waiting for the owner
task second: done - committed on ghorc/q-second (6ea7ef1) in <project>/.claude/worktrees/ghorc-q-second; review approve; check pass; waiting for the owner
run 20261128T195401Z: 2 done, 0 merged, 0 waiting, 0 failed, 0 paused, 0 held; 0.06 USD; 0.1 min; stop: queue done
```

Before the first `run` the pre-start check must be ok (here it was: `node "<plugin>/scripts/worker-profile.cjs" --canary`
printed `verdict: ok`). Without it the run prints U-3 and exits 1; the first line of that text is, as printed, `unattended:
the worker profile's pre-start check is not ok (missing-file: worker profile: the settings file <tmp>/worker-settings-<hash>.json
is missing or does not match .claude/ghorc.json. Run node "<plugin>/scripts/worker-profile.cjs" --canary: it writes the
file and runs the pre-start check.); run node "<plugin>/scripts/worker-profile.cjs" --canary in the project, then start again.`

`status` after it:

```
unattended: on; <project>\.claude\unattended\queue.json: 2 tasks (0 queued, 0 paused, 0 running, 0 hold, 2 done, 0 merged, 0 waiting, 0 failed)
pause: none
lock: free
last report: <project>\.claude\unattended\reports\20261128T195401Z.md
- fix-timeout  done  Fix the login timeout  (committed on ghorc/q-fix-timeout (880c47e) in <project>/.claude/worktrees/ghorc-q-fix-timeout; review approve; check pass; waiting for the owner)
- second  done  Second task  (committed on ghorc/q-second (6ea7ef1) in <project>/.claude/worktrees/ghorc-q-second; review approve; check pass; waiting for the owner)
```

Exit codes of the command: 0 done (also "nothing to do" and "paused"), 1 refused or stopped by a problem, 2 wrong usage
(the usage line is printed), 3 the run stopped at a usage limit or an interrupted session. A run that ended with failed
tasks still exits 0; read the final line and the report.

### The run report

Every run writes `<project>/.claude/unattended/reports/<run>.md`, updated after each task. Reports stay; the log
directories (below) are cut to the newest 30 at the start of a run. One task's block, from the run above (a fix round
happened, so there are two takes):

````
# ghorc unattended run 20261128T195401Z
started 2026-11-28T19:54:01.612Z, ended 2026-11-28T19:54:08.511Z, 0.1 min, 0.06 USD (from total_cost_usd), ghorc 0.11.5, claude 2.1.332 (Claude Code)
stop: queue done

## fix-timeout: Fix the login timeout
state: done - committed on ghorc/q-fix-timeout (880c47e) in <project>/.claude/worktrees/ghorc-q-fix-timeout; review approve; check pass; waiting for the owner
base 4455b63 (HEAD); branch ghorc/q-fix-timeout at 880c47e in <project>/.claude/worktrees/ghorc-q-fix-timeout; see: git -C <project>/.claude/worktrees/ghorc-q-fix-timeout log -p 4455b63..ghorc/q-fix-timeout
implementer: claude-sonnet-fake, 3 sessions, 0.03 USD; result line:
```
DONE q-fix-timeout-implementer
```
take #1: 1 written, 0 deleted; not taken: 0
take #2: 1 written, 0 deleted; not taken: 0
check: pass
review: approve by claude-opus-fake; summary and findings:
```
summary: Does the task.
```
clone: dropped
logs: <project>\.claude\unattended\runs\20261128T195401Z\fix-timeout
````

Reading it: the `implementer:` line counts every session of the task (the reviewer's included) and its cost; `take`
lines say how many files were copied, deleted and not taken (paths that ghorc refuses to copy, listed under the line);
`check:` is `pass`, `fail (exit <c>), log <path>` or `not run (<why>)`; `review:` is the verdict and the model; a
`merge:` line appears only with `autoMerge`; `clone:` says whether the clone was dropped or where it stays and the
command to drop it; a `held:` line says why the task was held, undone or put back (see
[the hold rule](#the-hold-rule-and-the-undo-rule)); a `note:` line can say that a session of a run that is gone was settled
(see [Limits and cost](#limits-and-cost)). Text that a worker or the reviewer wrote (the result line, the not-taken list,
the review summary and findings) appears inside code fences. Other text that came from a worker, the reviewer, the queue
or git (titles, reasons, notes, model names, the merge text) stands outside a fence with the characters `\` `` ` `` `*`
`_` `[` `]` `<` `>` `&` `~` escaped by a backslash. Control characters, the bidirectional controls U+202A to U+202E,
U+2066 to U+2069, U+200E, U+200F and U+061C, and the line separators U+2028 and U+2029 are removed everywhere the runner
prints. The characters `!`, `#`, `(`, `-` and `|` are not escaped; every such text follows a `label:` on its line, so it
cannot start a heading or a list item, but a viewer can still show a `!` or `|` as written.

Where things are:

| what | where |
|---|---|
| queue | `<project>/.claude/unattended/queue.json` |
| lock of the active run | `<project>/.claude/unattended/run.lock` |
| lock of one queue write | `<project>/.claude/unattended/queue.lock` (exists only for the moment of a read-modify-write) |
| money booked before a session | `<project>/.claude/unattended/booking/<id>.json` (exists while a session runs, or after a crash until the next run settles it) |
| pause | `<project>/.claude/unattended/pause.json` |
| run reports | `<project>/.claude/unattended/reports/<run>.md` |
| logs of one task in one run | `<project>/.claude/unattended/runs/<run>/<id>/`: `implementer-<k>.jsonl` and `.err` (the session stream), `brief-<k>.md`, `take-<k>.txt`, `check-<k>.log`, `review-<k>.jsonl`, `review-<k>.json` (the answer and the code's judgment), `review-input-<k>/` (the diff and brief the reviewer read), `fix-<k>.txt`, `report-<k>-<time>.txt` (an earlier implementer report) |
| the branch | `ghorc/q-<id>` in your repository |
| the intake worktree | `<project>/.claude/worktrees/ghorc-q-<id>` |
| the clone | the ghorc tmp directory, `clones-<hash>/q-<id>-implementer` (the report prints the path) |
| the check tree | the ghorc tmp directory, `clones-<hash>/qc<12 hex digits>-implementer` (a random name made for each check); exists only while the fast check runs (or after a crash, until the next run starts) |
| the runner's record of a check tree | `<project>/.claude/unattended/checktrees/<name>.json`, and a marker file `.git/ghorc-check-tree` inside the tree |

The `.claude/unattended` directory is outside the clone and the outbox (the directories a profiled worker's file tools
may write to) and under `.claude`, which the worker profile denies for `Edit` and `Write` (`Edit(.claude/**)`), so the
worker's file tools cannot edit the queue. Commands the worker runs are another matter: see [What you trust](#what-you-trust).

## What happens to one task

1. **prepare.** A clone of the base (`from`, else `unattended.base`) is made. A clone left half-made by a crash is
   dropped and made again.
2. **implement.** The runner writes a brief (a fixed frame, then your title and text, then in a fix round the reviewer's
   findings and the check output, fenced as data) and starts `claude -p` with the worker profile's words, `dontAsk`, the
   clone as the working directory, `--model unattended.implementerModel`, `--max-turns`, `--max-budget-usd` and a
   timeout. The frame tells the worker it works alone, must not ask questions, must run the fast check, and must end
   its report with a result line as plain text on a line of its own, exactly as written, with no formatting around it:
   `DONE q-<id>-implementer` or, when the task cannot be done safely as written, `BLOCKED q-<id>-implementer: <reason>`.
   A session that does not end as a
   clean success is never treated as one, whatever its text says. Before a second session in the same clone, code
   checks that the worker did not change session config (settings, hooks, plugins) there. Before each session (the
   implementer in the clone, the reviewer in the intake worktree) the runner also compares `.claude/settings.json` of
   the start directory with the one of the project; a difference, also a file that exists only in the working copy or
   only in the commit, starts no session (F-12). A settings file the pre-start check ran with has to be committed for
   unattended work.
3. **take.** Code copies the clone's changed files into the intake worktree (never `.claude/`, `CLAUDE.md`, `.mcp.json`,
   git hook directories, editor settings, `.env*`, symlinks, hard links or files over `isolation.cloneMaxFileMb`; the
   rest of the rules are in [isolation.md](isolation.md)) and commits them on `ghorc/q-<id>` with `-c core.hooksPath`
   pointing at an empty directory, no signing and the identity `ghorc <ghorc@localhost>`. These commits are unsigned and
   run no hooks. Any path that was not taken ends the task `waiting`. A take that changes build, editor or CI
   configuration files prints one note about changed tool configuration (C-26); the runner writes it into the run's
   `take-<k>.txt` and does not repeat it in the run report. With `autoMerge` on, protect such files with
   `criticalPaths`.
4. **check.** On Windows, `checks.fast` runs through `cmd.exe` with the worker's scrubbed environment and a timeout of
   `unattended.checkMinutes`, not in the worker's clone but in a check tree: a fresh clone that code makes from exactly
   the commit recorded for the task (the one the reviewer will read and a merge would move), outside your checkout and
   outside the worker's clone, with git hooks off and with only the `isolation.cloneSeed` seeds added (they must be
   git-ignored, as for any clone). The tree has a random name (`qc` and 12 hex digits, `-implementer`), made when the tree
   is prepared; before the tree is prepared the runner writes a record of it under `.claude/unattended/checktrees/`, and
   after it a marker with the record's token inside the tree. The runner removes a clone of that name form only when the
   marker inside it holds the record's token (and the record and the clone's registry entry agree), so it never removes
   a clone you made. A tree whose preparation a crash cut short has no marker yet: it stays, with the note below, until
   you drop it with `clone.cjs drop --name <name> --discard`; the task then makes a new tree under a new name. The tree
   is dropped when the check ends (a failure to drop it is a report note). So
   the check sees committed files and seeds and nothing else: a file the worker left behind in its clone and git
   ignores, an untracked file, a dependency the worker installed there, does not exist in the check tree. A check that
   passes only because of such a file now fails, and the task goes the way of any failed check: a fix round while one is
   left, then `waiting`. Making and dropping the tree costs about one second per check on a small project (measured on
   Windows: about 1.1 s to make, 0.07 s to drop, for a project of one file); a large project costs what a clone of it
   costs. Exit 0 is `pass`. A failure starts a fix round while one is left. Immediately before the check command starts the
   tree is compared with what the runner made: the checked-out commit must be the recorded one, no tracked file may
   differ, no untracked or git-ignored file may exist outside the seeds, and `.claude/ghorc.json` must be unchanged. A
   difference ends the task `failed` with F-11, which names the first three files, and the check does not run; nothing is
   merged. If the tree cannot be made the task ends
   `waiting` when the cause is yours (session config that differs between your `HEAD` and the base, a seed git does not
   ignore; W-3 with `the check tree`) and `failed` otherwise (F-6). On Linux the result is `not run (Linux: the worker's
   commands run in a sandbox the runner does not have)` and nothing is merged automatically there. With `checks.fast`
   empty it is `not run (checks.fast is empty)`.
5. **review.** The runner writes the diff of the branch against its base to a private temporary directory and starts a
   second session on `unattended.reviewerModel` with only `Read`, `Glob` and `Grep`, no MCP servers, `dontAsk`, and a
   structured answer (`verdict`, `summary`, `findings`, `injection`). Code, not the reviewer, decides what counts: the
   session must have started read-only, must be on a model other than the implementer's, must have given exactly one
   valid answer, must have used no tool outside its list (`Read`, `Glob`, `Grep` and the answer tool) and must have read
   the whole diff file with successful `Read` calls. "Another model" is judged on the ids the sessions report: the two
   ids are the same model when they are equal after the case, a bracket suffix such as `[1m]`, a provider prefix
   (`anthropic.`, `us.anthropic.`), a `-v1:0` suffix, a date (`-20261001`, `@20261001`) or `-latest` are removed and `5.5`
   is read as `5-5`; a model written as a resource path or ARN (a Bedrock ARN, a Vertex `projects/.../models/...` path)
   is first cut to its last segment, after the last `/` and then after the last `:` unless what stands before that colon
   ends in a version suffix such as `-v1`; and an alias (a word of letters only: `sonnet`, `opus`, `opusplan`) is the same
   model as any id that holds a word of three or more letters that the alias starts with (`opusplan` holds `opus`;
   `claude-sonnet-<version>` holds `sonnet`). When the code cannot tell, it counts the two as the same. an id and the same id
   with a `-fast` suffix still count as different. The config check applies the same comparison to `implementerModel` and `reviewerModel` and
   refuses a pair that is the same model (for example `sonnet` and `sonnet[1m]`). Two names for one model that this
   comparison does not link are not caught. A diff over `unattended.reviewMaxDiffLines`
   lines, or with a line over 2000 characters, is not sent: the task ends `waiting`. `approve` with a `blocker` or
   `major` finding counts as `changes`; `injection: true` ends the task `waiting` whatever the verdict.
6. **fix round.** On `changes` (or a failed check) and while `unattended.fixRounds` allows, a new implementer session
   runs in the same clone with the findings in its brief, then take, check and review again. Otherwise the task ends
   `waiting`.
7. **end.** `done` or `merged`: the clone is dropped (never with `--discard`; a refusal is a report note and the clone
   stays). `waiting` and `failed`: the clone, the intake worktree and the branch stay for you.

## When a task ends: what you do

Every task prints `task <id>: <state> - <reason>`. The reason texts are in [Everything it prints](#everything-it-prints).

| state | what it means | what you do |
|---|---|---|
| `done` | The change is committed on `ghorc/q-<id>`, the reviewer approved it, the fast check passed or was `not run`. Nothing is merged. | Read it: `git -C <intake> log -p <base7>..ghorc/q-<id>` (the report prints the line). Merge it yourself from your checkout, for example `git merge ghorc/q-<id>`, so your hooks and signing run. Then clean up (below). A reviewer is a model: approval is not proof. |
| `merged` | `unattended.autoMerge` fast-forwarded `unattended.mergeInto` to the approved commit. The branch `ghorc/q-<id>` is kept, the intake worktree is removed. | Review what landed (`git log -p <old7>..<new7> <mergeInto>`) and push or release by hand when you are satisfied. Delete the branch when you no longer need it. |
| `waiting` | The runner needs your decision. The reason says which: a worker that reported BLOCKED, no change, paths not taken, a failing check or review with no fix round left, a change too large for the reviewer, an unusable review. The clone, the intake worktree and the branch stay. | Read the reason and the logs. Finish by hand in the intake worktree or the clone, or rewrite the task and `add` it under a new id. Then clean up. |
| `failed` | Something broke: the session did not start with the profile, ran out of turns, time or money, ended with an error, the brief changed, session config changed in the clone, the commit failed, a step was interrupted three times. The clone, the intake worktree and the branch stay. | Read the reason and the logs. Fix the cause (a limit key, the task text, the environment), then add the task under a new id. |
| `paused` | Not finished, nothing lost. A usage limit, an interrupted session or a bound of the run stopped it. The next run resumes it at its step. | Nothing, if a scheduler starts runs. Otherwise start `run` again after the time in `pause.json`. You may delete `pause.json` to resume earlier. |
| `hold` | The runner held a task that was added or changed during a run (H-1), or you set it. It never runs. | Check it. Set `state` to `queued` to release it. |

### Cleaning up

Nothing is deleted for you except the clone of a `done` or `merged` task and the intake worktree of a `merged` one.
For the rest, in your project:

```
git worktree remove <project>/.claude/worktrees/ghorc-q-<id>      (add --force only after reading what is staged there)
git branch -D ghorc/q-<id>                                        (or -d after you merged it)
node "<plugin>/scripts/clone.cjs" drop --name q-<id>-implementer   (refuses while untaken changes are in the clone; --discard after reading)
node "<plugin>/scripts/clone.cjs" list
```

You may delete finished entries from `queue.json` between runs. Log directories of all but the newest 30 runs are
removed at the start of a run; reports are not.

If a crash or a power cut cut a cleanup short (the end state of a `done` or `merged` task was written, its clone or, for `merged`, intake worktree was not removed
yet), a run that finds nothing to do repeats the cleanup and prints one line for each part, from the code:

- `note: <id>: the clone q-<id>-implementer was dropped (the end state was written before the cleanup)`, or
  `note: <id>: the clone was not dropped: <text>` (read the text; drop the clone yourself as above)
- `note: <id>: the intake worktree was removed (the end state was written before the cleanup)`
- `note: the lock of a run that is gone was removed (pid <pid>, since <ISO>)`: the same run also removes a stale
  `run.lock` (the rules are below); a live run's lock is left alone and then nothing is touched.

Check trees a crash left behind are removed by every run, at its start (under the run lock, before the first task), and by
an idle run that has a queue file, whatever their task's state is. It prints, for each tree:

- `note: the check tree <name> (task <id>) of a run that is gone was removed`
- `note: the check tree <name> (task <id>) was not removed: <text>` (drop it with `clone.cjs drop --name <name> --discard`)
- `note: <name> has the name of a check tree, but the runner cannot show that it made it; the clone was left alone`: a
  clone of the reserved name form without the runner's record and marker, or one whose preparation a crash cut short
  (record, no marker yet). The runner never removes it; look at it yourself and, if it is a leftover check tree, drop it
  with `clone.cjs drop --name <name> --discard`.

When no queue file exists the run prints U-4 and sweeps nothing; a tree left by a crash stays until a run that has a
queue file.

## Pause, resume, crash, reboot

- A usage limit, or a session that ends without a result, writes `pause.json`, sets the task `paused`, stops the run
  and exits 3. For a usage limit the time is the largest reset time the session reported plus 120 seconds when that lies
  within the next 8 days; otherwise now plus `unattended.pauseMinutes`. For a session that ended without a result it is
  now plus `unattended.pauseMinutes`. Runs before that time print U-7 and exit 0. A session that ended by its own turn
  limit or budget limit (a result of `error_max_turns` or `error_max_budget_usd`) is F-2 or F-3 and not a pause, even
  when a rejected rate-limit notice was among its events, unless the result itself says usage limit (`api_error` is
  `usage_limit_reached`, or `is_error` with api status 429). A usage limit that comes back at every run (the reset time
  is long, or the limit is hit again at once) is not handled specially: each run pauses again and exits 3.
- Resume is at the recorded step. A session step starts a fresh session in the same clone (the implementer gets a note
  that an earlier session stopped and its changes are still there) or from scratch (the reviewer). Finished steps are not
  redone. The third interruption of one task ends it `failed` (F-7).
- A crash or a power cut leaves the task `running` and the lock behind. The next run sees the lock is stale (see
  below), treats the task as interrupted and resumes it first. If the crash came while a session was running, the money
  booked for it is settled first (see [Limits and cost](#limits-and-cost)); a check tree the crash left is removed by the
  next run's sweep.
- A reboot: the queue and the reports live in the project. Clones live in the ghorc tmp directory: on Windows `%TEMP%`
  survives a reboot; on Linux set `GHORC_TMP` to a persistent directory.
- The run lock `run.lock` records the process id, the start, the host and the run. A new run takes it over only when it is
  stale. On this host it is stale when its process is gone or it started before the last boot; **never by age alone while
  its process is alive**. A live lock older than `unattended.maxRunMinutes + 30` minutes is not taken over; `run`
  prints U-8 with one more sentence and `status` shows `lock: ... (alive, older than a run can last)`, because a reused
  process id can keep a dead run's lock alive: delete the file yourself after you have checked that no run is active.
  On another host the process cannot be probed, so the lock is stale when the file's time is older than
  `unattended.maxRunMinutes + 30` minutes (270 by default) and live before that. A lock file that cannot be parsed
  (empty, wrong shape, not JSON) counts as live for 10 minutes of file age and as stale after that. A read error other
  than "no such file" counts as live. File times are compared with the real clock.
- **Taking over a stale lock** (both locks) goes through a gate. One taker at a time creates `<lock>.takeover` (exclusive
  create); under it the lock is read again and removed only when it is still exactly the text that was judged stale; then
  the taker creates the new lock with the exclusive flag. A taker that does not get the gate waits a few milliseconds and
  reads the lock again. A gate file older than 10 seconds belongs to a taker that was killed inside it and is removed,
  also when it is a directory. While a gate stands that is not old, a run that finds a stale run lock refuses with U-12
  and the queue lock is reported busy at its deadline; neither claims that a run is active.
  With three processes taking over one stale lock at once, 100 trials in the tests and 600 in a probe ended with exactly one
  holder every time. What stays open: a live holder that was judged stale by file age or boot time (not by a dead process
  id) and releases the lock within microseconds between the second reading and the removal can lose a fresh lock to a
  mistaken removal.
- The queue lock `queue.lock` is taken by every queue write of the runner and by `add` for the length of one
  read-modify-write (a moment). A command that finds it taken waits up to 5 seconds. The lock is taken over at once when
  its process is gone on this host, and otherwise when the file is older than 30 seconds. If it cannot be had in time,
  nothing is written: `add` prints the busy text and exits 1; the runner stops the run with its own line (exit 1), loses
  nothing and the next run resumes where this one stopped. A lock file older than 30 seconds is replaced even if its
  process is alive, so a command suspended for longer than that inside a write can lose its lock.

## Limits and cost

| bound | key | what happens at it |
|---|---|---|
| tasks per run | `maxTasksPerRun` | no new task starts; stop reason `unattended.maxTasksPerRun (<n>) reached` |
| run time | `maxRunMinutes` | the run ends; a session's timeout is the smaller of its own and the minutes left; with under 5 minutes left nothing starts and the task is paused (P-3) |
| one implementer session | `sessionMinutes`, `maxTurns` | stopped: F-4 or F-2 |
| one review session | `reviewMinutes`, `reviewMaxTurns` | an unusable review (W-10) |
| the fast check | `checkMinutes` | counts as a failed check |
| money per task | `taskBudgetUsd` | F-3 when what is left is under 0.05 USD |
| money per run | `runBudgetUsd` | P-3 and the run stops |
| fix rounds | `fixRounds` | 0 sends every finding to you |

How the code applies the budgets, stated plainly:

- Each session gets `--max-budget-usd` equal to the smaller of what the task has left and what the run has left, to two
  decimals. Under 0.05 USD left nothing starts.
- **The money is booked before the session starts.** The whole budget of the session is added to the task's cost in the
  queue file (and to the run's total, and so to the ledger) and the queue is written; a marker file
  `.claude/unattended/booking/<id>.json` names the booking until the settled cost is in the queue. A crash, a kill or a
  power cut in the middle of a session therefore cannot make it free.
- **When the session returns, the booking is settled:**
  1. exactly one result event with a finite `total_cost_usd` from 0 up to twice the session's budget: the reported
     cost is what counts. A modest overshoot of `--max-budget-usd` (Claude Code checks it after a model turn) is
     believed. A reported cost above twice the budget is settled at twice the budget, the highest amount the rule
     believes; it is never settled below what was reported up to that cap;
  2. no result event and no assistant event at all (the session died before it did anything, or `claude` was not found):
     0, and the task is retried at the next run;
  3. anything else keeps the whole booked budget as spent: a negative or non-numeric cost, a result without a cost, more
     than one result event, or a session that sent an assistant event but ended without a result.
  The settled cost is written to the queue at once and the marker is removed.
- **After a crash** the next run finds the marker. The marker is believed only when all of this holds: it parses; its
  `task` is the task id and its `role` is `implementer` or `reviewer`; `budget` is a finite number above 0 and not above
  `unattended.taskBudgetUsd`; `costBefore` is a finite number of at least 0; `sessionsBefore` is a whole number of at least
  0; its `log` is exactly the path the runner itself gives that task, role and session
  (`runs/<run>/<id>/implementer-<k>` or `review-<k>` for the task's latest run, with `-2`, `-3` and so on only after
  the earlier ones exist); and the queue agrees (the task's cost is its cost before plus the budget,
  within 0.00001, and its session count is `sessionsBefore`). Then the dead session is settled by the same rule from its
  stream log under `runs/<run>/<id>/`; with no log the whole booking stays. A marker that fails any of these tests is
  removed, the booking stays as the queue has it (the cost is never lowered and the run does not stop) and the report
  gets the note `a booking marker that does not match the queue was removed (<why>); the booking in the queue stays at
  <x.xx> USD`, with `<why>` one of `it cannot be read`, `a field is missing or out of range` and `its figures differ from
  the queue`. The settlement writes absolute values, so
  repeating it after another crash changes nothing. The report gets a note: `the <role> session of a run that is gone was
  settled at <x.xx> of <y.yy> USD booked` (with ` (no log was left)` added when there was no log) and the ledger gets a
  line of class `crash`.
- **What this means with the default budgets (10 USD per task, 30 USD per run).** A session that dies before its first
  assistant event is booked 10 USD and settled to 0: the task is paused (P-2) and the next run retries it. A session that
  dies after at least one assistant event without a result line (an API error, a killed process) keeps its whole 10 USD:
  one such session uses the whole task budget, so the retry ends `failed` with F-3 and not in a second try. Run with the
  fake `claude`, the first case:

  ```
  task case-b: paused - the implementer session ended without a result (no result event (exit code 1)); retried after 2026-11-28T22:24:59.029Z (interruption 1 of 3)
  run 20261128T212455Z: stopped: the implementer session ended without a result (no result event (exit code 1)); paused until 2026-11-28T22:24:59.029Z.
  ```

  and, after `pause.json` was deleted, the next run: `task case-b: done - committed on ghorc/q-case-b (3a6fdb9) in
  <project>/.claude/worktrees/ghorc-q-case-b; review approve; check pass; waiting for the owner`. The second case, the
  first session printed one assistant event and ended with exit 1 and no result:

  ```
  task case-c: paused - the implementer session ended without a result (no result event (exit code 1)); retried after 2026-11-28T22:26:15.149Z (interruption 1 of 3)
  run 20261128T212555Z: stopped: the implementer session ended without a result (no result event (exit code 1)); paused until 2026-11-28T22:26:15.149Z.
  ```

  and after `pause.json` was deleted:

  ```
  task case-c: failed - the task's budget is spent (10.00 of unattended.taskBudgetUsd 10 USD)
  run 20261128T212615Z: 0 done, 0 merged, 0 waiting, 1 failed, 0 paused, 0 held; 0.00 USD; 0.0 min; stop: queue done
  ```

  To let such a task be retried, raise `taskBudgetUsd` and `runBudgetUsd` well above one session's budget. A usage-limit
  result is settled by the same rule: with a reported cost, that cost; without one, the whole booking.
- `total_cost_usd` is an estimate (on a subscription it is the API-equivalent price, not what you are charged). The
  session's budget is checked by Claude Code, not by this runner.
- A run can overshoot `maxRunMinutes` by the length of one git step (`GHORC_CLONE_GIT_TIMEOUT_MS`, 10 minutes by
  default).
- The costs of all sessions, the pre-start check included, are appended to the ghorc ledger as lines of kind
  `unattended`; the lead's own report ignores them. A figure printed is never negative or not a number (it prints 0.00).

The ceiling of one run is `runBudgetUsd` plus at most the budget of the last session, which happens when that session
reports up to twice its budget (a higher figure is settled at twice the budget); the defaults are 30 USD and 240 minutes. There is no figure for a typical task: it
depends on the task and the repository.

## The merge gate and the automatic merge

Off by default. Two keys, both needed together: `unattended.autoMerge: true` and `unattended.mergeInto: "<local
branch>"`. Use a dedicated branch (for example `unattended`) that no checkout holds, and treat it as a place to read,
not as a release branch.

Switch it on only when:

- the tasks and the content of the repository are input you trust (a reviewer is a model, and text in the repository can
  steer it);
- `checks.fast` is set and the run is on Windows (on Linux there is no check, so no merge);
- `mergeInto` is a dedicated branch that no checkout holds;
- every `criticalPaths` entry is a plain path, `dir/` or a glob made only of `*`, `**` and `?`;
- tool-configuration files such as `package.json`, CI workflows and build configuration are covered by `criticalPaths`
  (the note about them stays in the run's `take-<k>.txt`, not in the report);
- you read every `merged` line and its diff before you use the branch.

With `autoMerge` on, tasks without `from` start from the head of `mergeInto`, so tasks of one run chain as
fast-forwards. After an approved review the gate checks these rules in this order. The first failure, and any git error
or doubt, skips the merge: the task stays `done`, the reason gets `; <the text>` appended and the report prints `merge:
skipped: <text without "merge skipped: ">`.

| # | rule | skipped with |
|---|---|---|
| G-1 | `mergeInto` is a local branch under exactly this spelling and is not a symbolic ref (see below) | G-1 |
| G-2 | no worktree of the repository (your checkout, a linked worktree, the intake) has it checked out; on Windows and macOS the comparison ignores letter case | G-2 |
| G-3 | the review, the recorded head and the branch tip are the same commit | G-3 |
| G-4 | a passing fast check ran on exactly that commit, in a check tree made from it: so never on Linux, never with an empty `checks.fast` | G-4 |
| G-5 | no path was left untaken in this task | G-5 |
| G-6 | no changed path is session config or sensitive: a path in `.claude`, `.husky`, `.githooks`, `.vscode`, `.idea`, `.devcontainer` or `.yarn`; files such as `CLAUDE.md`, `.mcp.json`, `.gitattributes`, `.gitmodules`, `.env*`, `.npmrc`, `.yarnrc*`, hook-runner and package-manager config; the repository's own `core.hooksPath` directory; anything matching `isolation.cloneSensitive` | G-6 |
| G-7 | no changed path matches `criticalPaths` (forms below), and no entry is one that can match no path | G-7; G-11 for such an entry |
| G-8 | no changed file is binary (the reviewer could not read it) | G-8 |
| G-9 | `mergeInto` is exactly the task's base (the commit the review judged the change against) and an ancestor of the reviewed head, so the update is a pure fast-forward of what was reviewed | G-9 |
| - | `git update-ref refs/heads/<mergeInto> <head> <old value>`; git refuses it when the branch moved meanwhile | G-10; G-11 for any other git failure |

How the gate reads names and paths:

- **Branch name.** `mergeInto` must be one of the names `git for-each-ref refs/heads` lists, spelled exactly. A name
  that differs from an existing branch only by letter case (`MAIN` for `main`), a name that is not a branch, and a branch
  that is a symbolic ref all give G-1. G-2 compares the checked-out branches with `mergeInto` without regard to letter
  case on Windows and macOS, where the file system does not tell `main` from `Main`, and exactly on Linux.
- **`criticalPaths` forms.** Each entry is cleaned before it is compared: backslashes become `/`, a leading `./` or `/`
  is dropped, a trailing `/` marks a directory. A changed path is critical when the entry matches the path itself or any
  directory above it. So `src/auth`, `src/auth/`, `/src/auth/**`, `./src/auth`, `src\auth`, `src/auth/*`, `src/auth*`,
  `src/au*`, `**/auth` and `src/auth/**` all stop a change of `src/auth/sub/login.js`, and `src/auth` and `src/auth/**` do
  not stop `src/authors/x.js`. `src/*/login.js` does not stop `src/auth/sub/login.js` (neither the path nor a directory
  above it matches), and `docs/*.md` does not stop `docs/sub/x.md`. An entry that can match nothing is a config problem
  and the gate skips every merge with G-11 while it is there; that is an entry that is empty after the cleaning, is
  `.`, holds a `..`, `.` or empty component (`src//auth`), has a drive letter (`C:/x`), starts with `//` (a UNC path,
  `\\server`), holds one of the characters `[ ] { } ( ) | , # " '`, or starts with `!` or `~` (forms of other tools'
  patterns, which this glob does not read that way). A file whose real name holds one of these characters, such as
  `src/pages/[id].js`, is written with `?` in place of each: `src/pages/?id?.js`. The config check
  reports a dead entry. A glob with a `/` is matched against the whole path, as `isolation.cloneSensitive` is (see
  [isolation.md](isolation.md)).

What "merged" means: one local `git update-ref` of a branch that no checkout holds, from the sha the gate read to the
reviewed head, run by code with git hooks switched off. Nothing is pushed, fetched or tagged. `git worktree remove` takes
the intake worktree away; the branch `ghorc/q-<id>` is kept. A task whose `from` is not the head of `mergeInto` is
merged only if `mergeInto` points at that very commit (G-9 is stricter than "an ancestor"): otherwise it stays `done` and
you merge by hand. The update is one `git update-ref --no-deref` of `refs/heads/<mergeInto>`, and git refuses it when
the branch moved between the gate's read and the update.

What a skipped merge leaves behind: the task `done` exactly as without `autoMerge`, the branch, the intake worktree, and
the reason. A crash in the middle of a merge is resolved on the next run: a recorded intent plus a branch already at the
recorded commit is `merged` without a second update; anything else runs the gate again.

The gate narrows what an approval can reach. It does not judge the change: see [What you trust](#what-you-trust).

## Scheduling

`schedule-line [--at HH:MM | --every <hours>]` prints the line for the host's scheduler (default `--at 02:00`;
`--every` takes 1 to 12). It writes nothing into a scheduler and starts no scheduler command; you run the printed line
yourself. It works with the key off. On Windows (this was run on Windows; the paths are the scratch project's):

```
$ node "<plugin>/scripts/unattended.cjs" schedule-line
Windows Task Scheduler: run this line once in cmd.exe (ghorc writes nothing into the scheduler):
schtasks /Create /F /TN "ghorc-unattended-4e88fee1" /SC DAILY /ST 02:00 /TR "\"C:\Program Files\nodejs\node.exe\" \"<plugin>\scripts\unattended.cjs\" run --cwd \"<project>\""
remove it: schtasks /Delete /F /TN "ghorc-unattended-4e88fee1"
note: the task runs while you are signed in (the schtasks default) and does not wake the computer.
note: <plugin> holds the plugin version; print this line again after a plugin update.
```

With `--every 6` the part `/SC DAILY /ST 02:00` becomes `/SC HOURLY /MO 6`. When the `/TR` text is longer than 261
characters a last line says `note: the /TR text is <n> characters; schtasks takes at most 261: put the command into a
.cmd file and point /TR at it.` (from a run with a 300-character project path: `note: the /TR text is 386 characters;
schtasks takes at most 261: put the command into a .cmd file and point /TR at it.`). Bad options print the usage line
and the problem and exit 2 (`--at expects HH:MM (24 hours)`, `--every expects a whole number of hours from 1 to 12`,
`give --at or --every, not both`).

On Linux the function was run with the platform set to Linux (the CLI picks the host's platform), and the lines were
printed, not executed:

```
cron: add this line with crontab -e (ghorc writes nothing into the scheduler):
0 2 * * * PATH='/home/me/.local/bin:/usr/bin:/usr/local/bin:/usr/bin:/bin' GHORC_TMP='/var/lib/ghorc-tmp' '/usr/bin/node' '/home/me/.claude/plugins/ghorc/1.2.3/scripts/unattended.cjs' run --cwd '/home/me/proj' >> '/home/me/proj/.claude/unattended/cron.log' 2>&1
note: /home/me/.claude/plugins/ghorc/1.2.3 holds the plugin version; print this line again after a plugin update.
```

With `--every 4` the time part is `0 */4 * * *`. Further notes, when they apply: `note: claude was not found here; put
its directory into PATH= by hand.` and `note: GHORC_TMP is under /tmp, which may be emptied at boot; point it at a
persistent directory.` A `%` in a path is written `\%` and a `'` as `'\''`. On Linux the runner runs no fast check, so
no automatic merge happens there; clones need `GHORC_TMP` on a persistent directory, and cron starts with a minimal
environment (the line sets `PATH` and `GHORC_TMP`).

On Windows, when the project root, the node path or the plugin path holds any of the characters `&` `|` `<` `>` `^` `%`
`!` `"`, no schtasks line is printed, because cmd.exe acts on them outside quotes (the `\"` in the `/TR` text is an
escape for schtasks, not for cmd.exe) and the pasted line would split into other commands or change the path. One note
is printed for each such path instead, and the exit code is 0. Run on a scratch project in a directory named `a&b`:

```
$ node "<plugin>/scripts/unattended.cjs" schedule-line --cwd "<scratch>\a&b"
note: the project root <scratch>\a&b holds '&', which cmd.exe acts on outside quotes; no schtasks line is printed. Put the command into a .cmd file by hand and point schtasks at that file.
```

The text is `note: <label> <path> holds '<c>' ['<c2>' ...], which cmd.exe acts on outside quotes; no schtasks line is printed. Put the
command into a .cmd file by hand and point schtasks at that file.`, where `<label>` is `the project root`, `the node
path` or `the plugin path`. A path with spaces, `'`, parentheses or non-ASCII letters is fine. The cron line (Linux) is
text only and is not affected; it quotes each path with `'`.

Overlapping starts are harmless: a second run prints U-8 and exits 1. The Task Scheduler line runs only while you are
signed in and does not wake the computer. The plugin path in the line holds the plugin version, so print the line again
after an update.

## Everything it prints

Every text below is copied from the code. `<...>` is filled in at run time. The ids (U-1, W-3, ...) are only anchors for
this page; the program does not print them. Text that comes from a worker, the reviewer or git is shown as one line with
control characters removed and cut to a limit.

### Run-level refusals and stops

| id | text | cause and what you do |
|---|---|---|
| U-1 | `unattended: off (unattended.enabled is not true in .claude/ghorc.json); nothing was started.` (exit 1) | The key is off. Switch it on only after reading this page. |
| U-2 | `unattended: .claude/ghorc.json is invalid (<reason>); fix it first (node scripts/check-config.cjs).` (exit 1) | The config has a fatal problem; the first one is printed. `check-config.cjs` lists all. |
| U-3 | `unattended: the worker profile's pre-start check is not ok (<state>: <text>); run node "<plugin>/scripts/worker-profile.cjs" --canary in the project, then start again.` (exit 1) | The pre-start check is missing, failed or still not ok after the automatic rerun. Run `--canary` and read its verdict. |
| U-4 | `unattended: no queue file at <Q>; nothing to do, no session started.` (exit 0) | No queue file yet. `add` a task. |
| U-5 | `unattended: the queue file is invalid: <Q text>; no session started.` (exit 1) | See the Q texts. Nothing runs and nothing is written until the file is valid. |
| U-6 | `unattended: no task to run in <Q> (<n> tasks, none queued or paused); no session started.` (exit 0) | Nothing is queued, paused or interrupted. |
| U-7 | `unattended: paused until <ISO> (<reason>); no session started.` (exit 0) | A pause is active. Wait, or delete `pause.json`. An unreadable `pause.json` prints `?` as the time and `the pause file cannot be read or parsed; delete it to resume`. |
| U-8 | `unattended: another run is active (pid <p>, started <ISO>); this run starts nothing.` (exit 1), and for a live lock older than `maxRunMinutes + 30` minutes the same text followed by one space and `The lock file <project>/.claude/unattended/run.lock is older than a run can last; if no run is active (a reused process id can keep it alive), delete it.` | A run holds the lock. If no run is active, see the lock rules above; delete `run.lock` only after checking the pid. The second sentence appears only when the lock's process is alive and the lock is older than a run can last: then either the run is stuck, or a reused process id keeps a dead run's lock alive. Check with the task manager or `ps`, then delete the file. |
| U-9 | `unattended: the queue file became invalid during the run (<Q text>); the run stops and writes nothing more to it.` (exit 1) | Something broke the file mid-run (a worker, or your editor), or the queue lock could not be created for a reason other than being busy (`<Q>: the queue lock <U>/queue.lock could not be created (<message>); nothing was written`). Tasks keep the state last written. Fix the file or the cause and run again. |
| U-10 | `unattended: the pre-start check changed during the run (<state>: <text>); the run stops.` (exit 1) | Checked again before every task: for example Claude Code updated overnight. Run `--canary`, then start again. |
| U-11 | `unattended: a run is active (pid <p>, started <ISO>); add the task after it ends.` (`add`, exit 1) | `add` refuses while a run holds the lock. |
| U-12 | `unattended: the lock of a run that is gone cannot be taken over while the gate file <project>/.claude/unattended/run.lock.takeover stands; if no run is active, delete it; this run starts nothing.` (exit 1) | The run lock is stale, but the gate file that a taker leaves while it takes the lock over is there and is not yet 10 seconds old (another run is taking the lock over right now), or it cannot be removed. It claims no live run. Wait ten seconds and start again; if the same text comes back and no run is active, delete the gate file named in the text. |

Other lines of a run:

| text | meaning |
|---|---|
| `pre-start check: <state> (<text>), running it again` then `verdict: <verdict>` (and `- <reason>` lines when it is not `ok`) | A stale check (`stale-claude` or `stale-profile`) is rerun once by the runner: one short Haiku session. |
| `run <R>: <k> tasks to run (<n> in the queue); report <path>` | The run started; the report file exists from here on. |
| `task <id>: <state> - <reason>` | One task ended or paused. `task <id>: hold - added or changed while a run was active; check it and set state to queued` when the task being worked on had its own fields changed. |
| `task <id>: held - <why>` | A write of the run held, undid or put back this task (the task may be one the run is not working on). Once per task and reason. `<why>` is one of the values in [the hold rule](#the-hold-rule-and-the-undo-rule). Read the task in the queue file; the report has a `held: <why>` line. |
| `unattended: the queue lock is held by another command (<problem text>); the run stops here, nothing was lost, and the next run resumes where this one stopped.` | Exit 1, stop reason `the queue lock could not be taken`. Another command (an `add`, or a second tool) held `queue.lock` for more than 5 seconds at one of the run's writes. `<problem text>` is `<Q>: the queue lock <U>/queue.lock could not be taken within 5 seconds; nothing was written`. Start the run again; if the file stays, see the queue lock rules above. |
| `node scripts/unattended.cjs --help` | Its text says: `Nothing is pushed, fetched or tagged. With unattended.autoMerge (off by default) a task that passes the merge gate is merged by one local fast-forward of unattended.mergeInto; without it nothing is merged.` |
| `run <R>: <a> done, <m> merged, <w> waiting, <f> failed, <p> paused, <h> held; <c> USD; <min> min; stop: <why>` | The end. `<why>` is `queue done`, `unattended.maxTasksPerRun (<n>) reached`, `unattended.maxRunMinutes (<n>) reached`, `unattended.runBudgetUsd (<x>) reached`, or `an internal error in task <id>` (then the exit code is 1). Exit 0 otherwise. The report's `stop:` line can also say `usage limit`, `an interrupted session`, `the pre-start check changed`, `the queue file became invalid`, `the queue lock could not be taken` or `an internal error`: those runs print the stop line below instead of this one. |
| `run <R>: stopped at a usage limit; paused until <ISO>; <id> resumes then.` | Exit 3. |
| `run <R>: stopped: the <role> session ended without a result (<detail>); paused until <ISO>.` | Exit 3. `<role>` is `implementer` or `reviewer`. |
| `unattended: internal error: <message>` | A bug or an unexpected failure. Exit 1. Keep the log directory and the report. |
| `task <id>: the runner failed and could not write the end state (<message>)` | As above, for one task. |
| `note: the report could not be written: <message>` | The report file could not be written; the run goes on. |

### Queue file refusals (U-5 carries these)

`<Q>` is the path of `queue.json`, `<i>` is the position in `tasks`, starting at 0. The first failure refuses the whole
file; checks run in the order Q-2, Q-11, then per task Q-3 to Q-10 and Q-12.

| id | text | cause |
|---|---|---|
| Q-1 | `<Q>: not JSON (<message>)` | Invalid JSON, invalid UTF-8, or two byte order marks. |
| Q-2 | `<Q>: expected {"v": 1, "tasks": [...]}` | Wrong top level, or other top-level keys. |
| Q-3 | `tasks[<i>].id: expected 1-18 characters a-z, 0-9 and "-", starting with a letter or digit, got <v>` | A bad `id`, or an entry that is not an object. |
| Q-4 | `tasks[<i>].id: <id> is used twice` | Ids must be unique. |
| Q-5 | `tasks[<i>].title: expected one line of 1-120 characters` | Empty, blank, too long or multi-line title. |
| Q-6 | `tasks[<i>].text: expected 1-20000 characters` | Empty, blank or too long text. |
| Q-7 | `tasks[<i>].from: expected a revision name without spaces, not starting with "-"` | A bad `from`. |
| Q-8 | `tasks[<i>].state: expected one of queued, hold, running, paused, done, merged, waiting, failed, got <v>` | An unknown state. |
| Q-9 | `tasks[<i>].<key>: unknown key` | Only `id`, `title`, `text`, `from`, `state`, `runner` are allowed. |
| Q-10 | `tasks[<i>]: state queued for a task that already ended (<id>, runner.step end); to run it again, copy it under a new id` | You set a finished task back to `queued`. Copy it under a new id. |
| Q-11 | `tasks: more than 500 entries` | Cut finished entries. |
| Q-12 | `tasks[<i>].runner: not in the runner's format (<what>)` | The runner's data was edited or damaged. Restore the file from a copy, or copy the task's owner fields under a new id; do not edit `runner` by hand. |

`add` also prints the Q-3 to Q-7 text of the new entry (and `tasks[<k>].id: <id> is used twice` for a used id) and exits
1; it prints `unattended: <file> could not be read (<message>)` when `--file` cannot be read. Two more texts of `add`
(both exit 1, nothing written), from the queue lock:

| text | when and what you do |
|---|---|
| `unattended: the queue lock <U>/queue.lock could not be taken within 5 seconds; nothing was written; try again.` | Another command held the lock for more than 5 seconds. Run `add` again. A lock file left by a dead command is replaced by itself (same host, process gone: at once; otherwise after 30 seconds). |
| `unattended: the queue lock <U>/queue.lock could not be created (<message>); nothing was written; try again.` | The lock file could not be created for another reason (permissions, a full disk). Read the message. |

In the queue-lock texts `<U>` is `<project>/.claude/unattended`.

### Waiting (you decide)

| id | text | cause and what you do |
|---|---|---|
| W-1 | `the implementer reported BLOCKED: <reason>` | The worker judged the task cannot be done safely as written. Rewrite it. |
| W-2 | `the implementer's report has no result line (<O>/q-<id>-implementer.md)` | The report does not end with `DONE` or `BLOCKED`. Read the report and the session log. |
| W-3 | `<prepare or the take> was refused: <clone text>` | An owner-side cause: the clone's base differs from the project in session config paths; a seed is not git-ignored; too many files or too many MB to take; the branch `ghorc/q-<id>` already exists; the intake has uncommitted changes; the take conflicts with earlier work in the intake. The clone text says which. The same text with `the check tree was refused: <line>` when the check tree (see step 4 above) could not be made for such a cause; the task ends `waiting`. |
| W-4 | `<m> paths were not taken (listed in the report); the take is staged in <intake>; the files stay in <D>/<n>` | The worker produced files that ghorc refuses to copy (config, symlinks, large files). No check, no review. Read the list; take what you want by hand. |
| W-5 | `no file changed` | The worker finished and changed nothing. |
| W-6 | `fix round <k-1> changed nothing` | A fix round produced no new change. |
| W-7 | `the fast check failed (<exit <c> or timeout>) and no fix round is left; log <L>/check-<k>.log` | The fast check still fails. Read the log. |
| W-8 | `review <changes or reject> (<n> findings)<; no fix round is left>` | The reviewer asks for changes or rejects. Read the findings in the report. |
| W-9 | `the reviewer flagged text in the change that tries to steer the review` | The change contains text addressed to a reviewer. Read the diff with suspicion. |
| W-10 | `review not usable: <why>` | The review does not count. See the `<why>` texts below. |
| W-11 | `the change is too large for the unattended reviewer (<L> diff lines, unattended.reviewMaxDiffLines is <max>)` or `... (a changed line is longer than 2000 characters)` | Review it yourself, or raise `reviewMaxDiffLines`, or split the task. |

`review not usable` reasons: `the session ended with <class>` (class is `timeout`, `turns`, `budget`, `schema` or
`error`); `the session did not start read-only (<what>)`; `the implementer's model is not known`; `the reviewer's model
is not known`; `the reviewer ran on the implementer's model (<id>)`; `the answer is not valid (<problem>)`; `the diff
was not read in full (<a> of <L> lines)`; `git diff failed: <message>`; `the change has no diff text`;
`<dir> is not a private directory of this user`; `the session reported <n> result events` (a reviewer session that
printed more than one result event; the review is not trusted); `the session used a tool outside the reviewer's list
(<names>)` (at most 5 names, 60 characters each, comma-separated; the reviewer called a tool other than `Read`, `Glob`,
`Grep` and the answer tool). For both, read `review-<k>.jsonl` in the log directory. A reviewer that approved with a `blocker` or `major` finding is `changes`
with the reason `the reviewer approved but reported a blocker or major finding` in the stored review.

### Failed (something broke)

| id | text | cause and what you do |
|---|---|---|
| F-1 | `the implementer session did not start with the worker profile (<problems joined by "; ">)` | The session's init event does not match the profile. Run `--canary`. |
| F-2 | `the implementer session reached unattended.maxTurns (<n>)` | Raise `maxTurns` or split the task. |
| F-3 | `the task's budget is spent (<spent> of unattended.taskBudgetUsd <x> USD)` | See the budget rules above. |
| F-4 | `the implementer session ran longer than unattended.sessionMinutes (<n>) and was stopped` | Raise `sessionMinutes` or split the task. |
| F-5 | `the implementer session ended with an error (<subtype>[, api status <s>]): <first error or result text>` | Read `implementer-<k>.jsonl` in the log directory. |
| F-6 | `<prepare or the take> failed: <clone text>` | Any other refusal of the clone commands. The clone text says what. The same form for the check tree: `the check tree failed: <line>`, when it could not be made for another cause (the task fails). |
| F-7 | `step <step> was interrupted 3 times` | Three crashes or API interruptions of the task. The third API interruption also writes `pause.json` and ends the run with exit 3. |
| F-8 | `the brief changed during the session` | The brief file in the shared outbox was edited by something else. |
| F-9 | `the worker changed session config in its clone (<paths>); a new session there would load it` | The worker edited settings, hooks or plugins in the clone. Look at what it wrote. |
| F-10 | `committing the take in the intake failed: <git message>` | A git failure in the intake. |
| F-12 | `the settings file of the start directory (<start>) is not the one of the project (<proj>) that the pre-start check judged (<why>); no session was started; commit the settings file the check ran with (or bring the working copy back to the committed one), run node "<plugin>/scripts/worker-profile.cjs" --canary in the project, then queue the task again` | Before a session the runner compared `.claude/settings.json` of the start directory (the clone for the implementer, the intake worktree for the reviewer) with the one of the project, as bytes with line endings made equal. `<why>` is `the project has none`, `the start directory has none`, `the content differs` or `a file cannot be read`. The pre-start check judged the project's working copy, while the clone carries the committed file, so a worker would have run with settings the check never saw. No session was started and nothing was booked. Commit the settings file the check ran with (or bring the working copy back to the committed one), run the canary, then queue the task again. A difference that does not change the meaning (key order, spaces, a BOM) is refused too. |
| F-11 | `the check tree differs from the commit it was made from (<files>[ and <n> more]); the check did not run` | Immediately before the fast check the check tree held something other than the recorded commit and the seeds: a changed tracked file, or an untracked or git-ignored file outside `isolation.cloneSeed` (`<files>` are the first three, comma-separated; ` and <n> more` follows when there are more). Something wrote into the tree between its making and the check, most likely a process the worker left behind. Nothing is merged. Read the files named, and the worker's session log. A git failure during this comparison ends the task with F-6 (`the check tree comparison failed: <line>`). |

Extra reasons the code gives that are not in the groups above:

| text | cause |
|---|---|
| `the clone's session config could not be checked: <problem>` | The drift check could not run. |
| `the check tree was not removed: <text>` | A report note: the check tree could not be dropped after the check. Drop it with `clone.cjs drop --name <the tree's name> --discard`; the next run's sweep tries again. |
| `the clone <name> has the name of a check tree, but the runner cannot show that it made it; it was left alone and the check did not run` | The task's check met a clone of the reserved name form (`qc` and 12 hex digits) that the runner has no proof of owning (no record and marker that agree). The task ends `failed`; the clone is untouched. As a report note the same text can follow a drop that left such a clone alone. |
| `a booking marker that does not match the queue was removed (<why>); the booking in the queue stays at <x.xx> USD` | A report note, `<why>` is `it cannot be read`, `a field is missing or out of range` or `its figures differ from the queue`. The run goes on; the cost in the queue is not lowered (see [Limits and cost](#limits-and-cost)). |
| `the intake branch is at <a7>, not at the recorded <b7>; the recorded step cannot be trusted` | The branch moved since the runner recorded it (task fails). |
| `the task has no recorded intake or head at step <step>` | Runner data is incomplete. |
| `the task is at step end but not in a final state` | Inconsistent runner data. |
| `the notes for fix round <k-1> are not available any more (their run directory was removed)` | Ends `waiting`. |
| `the review approved <a7>, but the intake branch is at <b7>` | Ends `waiting`: the branch moved after the approval. |
| `the runner failed on this task: <message>` | An exception; the task fails. |
| `the task was not marked done: <why>` | The last check before `done` found something missing (no commit or intake, a check for another commit, a check result that is not `pass` or `not run`, no approving review of this commit, paths not taken). |

### Paused

| id | text | cause and what you do |
|---|---|---|
| P-1 | `usage limit (<type or "type unknown">) until <ISO>; resumes at step <step>` | A usage limit was recognised. The next run after the time resumes. |
| P-2 | `the <role> session ended without a result (<detail>); retried after <ISO> (interruption <i> of 3)` | The session produced no result event or ended in an execution error (`<detail>` is, for example, `no result event (exit code 1)` or `subtype error_during_execution`). Counts toward the three interruptions of F-7. Counts its whole budget as spent, unless it died before its first assistant event, which counts 0 (see [Limits and cost](#limits-and-cost)). |
| P-3 | `the run's bound (<key>) ended before step <step>; the next run resumes it` | `maxRunMinutes` or `runBudgetUsd` ended the run before this step. |

Hold:

- H-1: `added or changed while a run was active (<ISO>); check it and set state to queued`. A task was added, edited,
  moved between `queued` and `hold`, or had its `state` or `runner` changed by something other than the run. Check the
  task, then set `state` to `queued` after the run.
- H-2: `removed while a run was active (<ISO>); put back on hold from what the run knew; check it and set state to
  queued`. A task of the queue that the run knew as `queued`, `running` or `paused` was deleted from the file during the
  run; the runner put it back on hold at its old position with the data it knew. If you meant to delete it, delete it
  again after the run. A removed task that the run knew as `done`, `merged`, `failed` or `waiting` is put back as it was,
  not on hold, and only the line `task <id>: held - removed from the queue file during the run` and the `held` count
  show it.

### Done and merged

- `committed on ghorc/q-<id> (<head7>) in <intake>; review approve; check <pass or not run (<why>)>; waiting for the owner`
  with `; merge skipped: <G text>` appended when `autoMerge` is on and the gate failed. Check `not run` reasons:
  `Linux: the worker's commands run in a sandbox the runner does not have`, `checks.fast is empty`.
- `<into> fast-forwarded <old7>..<new7>; branch ghorc/q-<id> kept` (merged).

### Merge gate

| id | text |
|---|---|
| G-1 | `merge skipped: <into> is not a local branch` |
| G-2 | `merge skipped: <into> is checked out in <dir>; updating it would leave that checkout behind (merge there by hand)` |
| G-3 | `merge skipped: the review approved <a7>, but ghorc/q-<id> is at <b7>` |
| G-4 | `merge skipped: no passing fast check for <head7> (<result>)` (`<result>` is `not run`, `fail`, `no check result` or `the check ran on <c7>`) |
| G-5 | `merge skipped: paths were not taken in this task` |
| G-6 | `merge skipped: <path> is session config or sensitive (<reason>)` |
| G-7 | `merge skipped: <path> matches criticalPaths (<glob>)` |
| G-8 | `merge skipped: <path> is a binary file the reviewer could not read` |
| G-9 | `merge skipped: <into> moved since the task's base (<base7> -> <now7>); merge by hand` |
| G-10 | `merge skipped: git update-ref refused (<message>)` |
| G-11 | `merge skipped: <step> failed (<message>)` (a git failure, or a doubt such as a missing sha or an unusable `criticalPaths`) |
| G-11, dead entry | `merge skipped: the gate failed (criticalPaths holds an entry that can match no path: "<entry>")` (the entry quoted as JSON, at most 100 characters). It appears while `criticalPaths` holds an entry that is empty after cleaning, is `.`, has a `..`, `.` or empty component, has a drive letter, starts with `//`, holds one of the characters `[ ] { } ( ) | , # " '`, or starts with `!` or `~`. Fix the entry (the config check names it, see below); until then no task is merged. |

Example, from a run with `mergeInto: "main"` while `main` is checked out:

```
task three: done - committed on ghorc/q-three (385a172) in <project>/.claude/worktrees/ghorc-q-three; review approve; check pass; waiting for the owner; merge skipped: main is checked out in <project>; updating it would leave that checkout behind (merge there by hand)
```

and from a run with `mergeInto: "unattended"` that no checkout holds:

```
task one: merged - unattended fast-forwarded 38960b3..684ffe8; branch ghorc/q-one kept
```

### Status and add

```
unattended: <on or off>; <Q>: <n> tasks (<q> queued, <p> paused, <r> running, <h> hold, <d> done, <m> merged, <w> waiting, <f> failed)
pause: until <ISO> (<reason>)            or: pause: none      or: pause: unreadable (<problem>); it counts as a pause until it is deleted
lock: free                               or: lock: pid <p> since <ISO> (alive, stale, or alive, older than a run can last)
last report: <path>                      or: last report: none
- <id>  <state>  <title>  (<reason>)
```

An expired pause is shown with `(expired)`. With no queue file the first line is `unattended: <on or off>; <Q>: none`.
An invalid queue prints U-5 and exits 1. `status` reads files only: no lock, no git, no session.

### Config problems the runner depends on

`node scripts/check-config.cjs` (and U-2) report these two among the others in [configuration.md](configuration.md#unattended).
Both are fatal:

| text | when |
|---|---|
| `unattended.reviewerModel: must differ from unattended.implementerModel (the reviewer runs on another model)` | The two models are the same model by the rule in step 5 of [What happens to one task](#what-happens-to-one-task): equal after normalising the id, or a family word (`sonnet`) next to an id that holds it (`claude-sonnet-<version>`). Every review would end `not usable`, so the file is refused now. |
| `criticalPaths[<i>]: <entry as JSON> can match no path (it is empty after cleaning, holds "..", "." or an empty path component, is an absolute path or has a drive letter, holds one of the characters [ ] { } ( ) | , # " ', or starts with "!" or "~"); write a path or a glob below the project` | A `criticalPaths` entry that protects nothing. A file whose real name holds one of these characters is written with `?` in place of each (`src/pages/?id?.js`). See [The merge gate](#the-merge-gate-and-the-automatic-merge). |

## What you trust

Switching this on, you trust the following. Each point is a limit of the code as built.

- **Native Windows has no sandbox.** The implementer's allowed commands (the worker profile's list plus `checks.fast`)
  run with your rights, and `checks.fast` (for example `npm test`) runs code the worker wrote; the runner's own check
  runs the same code in a check tree made from the committed result. The check tree is a separate directory, not a
  sandbox: the check can read and write anything you can. Right before the check command starts, the runner compares the
  tree with the commit it was made from (F-11 when they differ), but it does not look again while the check runs: a
  process the worker left running (one that got out of the session's process tree) that finds the tree by its name
  pattern can write a file into it during the check. In a probe such a process made a check that fails on the commit pass
  and the task merge with `autoMerge` on. A second comparison after the check would fail ordinary checks that write files
  (test output, caches), so the code has none. You trust that the model, given your task and your
  repository's content, writes no hostile code. Repository text, including dependency files the worker reads, can carry
  instructions. Only the review stands between such code and the intake branch, and with `autoMerge` between it and your
  local branch. The check guards against honest mistakes, not against a hostile worker. A check that passes is as strong
  as your `checks.fast`, and the worker may weaken the tests it is checked by; the reviewer sees that only if it is in the
  diff.
- **The queue, the run files and the settings are protected from Claude Code's file tools** (outside the worker's
  directories, a protected path, deny rules). Code the worker gets run through `checks.fast` or its own commands can
  write anywhere you can, including the queue, ghorc's settings, the booking markers and the scheduler. The runner undoes
  what it can see at its own writes and after every session (see [the hold rule](#the-hold-rule-and-the-undo-rule)). It
  cannot see a change made after the run's last write: the next run sees it, and reads it as your own edit. Between runs
  the queue file is yours, and anything that can write it can forge it: a `done` written then is read as a finished
  task, and a task added then by a process the worker left running runs like any other task. A planted process that acts
  later is not caught. The review input is in the ghorc tmp directory; a process the
  worker got run could replace the diff file before the reviewer reads it.
- **The reviewer is a model.** Injected text can sway it. Code checks its tools, its model, its single answer, its full
  read of the diff and the shape of its answer, not its judgment. It does not check the content of what `Read`
  returned, nor the order of the reads and the answer. By default every task still ends with you; with `autoMerge` an
  approval of a bad change can be merged when every other rule holds. The model identity is what the CLI reports; two
  names for one model are caught only when the normalising rule links them (case, bracket suffix, provider prefix, date,
  `-latest`, the last segment of a resource path or ARN, an alias next to an id that holds its word); a pair it does not
  link counts as two models, for example an id and the same id with a `-fast` suffix.
- **Usage-limit recognition is unverified against a real limit.** The code follows Claude Code 2.1.332's own schema and
  strings and the fake `claude` of the tests. A form it does not recognise (for example an `api_error_status` that is a
  string, or a status written in another case) lands as a session that ended without a result or with an error: the
  task is paused and retried, or failed with F-5, never accepted as a success. A usage limit that is recognised but comes
  back at every run is not handled specially: each run pauses again.
- **Money.** `total_cost_usd` is an estimate. The whole budget of a session is booked before it starts and settled
  after (see [Limits and cost](#limits-and-cost)); a reported cost above twice the budget is settled at twice the budget,
  which can be less than what was really spent. A session that ends without a result after the model answered is charged
  its whole budget; with the default budgets one such session uses the whole task budget, so the next run ends the task
  F-3, and the money shown is what was booked, not what was spent. The booking marker file under `booking/` can be forged
  by whatever can write under `.claude/unattended` (the same trust as the queue); a marker that fails the tests listed in
  [Limits and cost](#limits-and-cost) is removed and never lowers the cost; its log must be the path the runner itself
  gives the session, so a marker cannot point the settlement at another file. What stays open: the session's own log
  is a file under `.claude/unattended` that worker code can rewrite to a cheaper result, and the runner keeps no copy
  of what the stream said that such code cannot reach; a marker and the queue rewritten together with a small budget
  agree with each other, so nothing looks wrong; and a queue edited by hand between runs (the cost lowered, the marker deleted) is
  taken as written, because between runs the queue is yours; and a second log file `<base>-2.jsonl` made beside the real
  `<base>.jsonl` (the runner accepts the `-2` name once the first exists) settles a crashed session at the figure in
  the forged file. The worst effect is a wrong settlement of one session.
- **Linux:** the runner runs no fast check (the worker's commands run in a sandbox the runner does not have), so there is
  no automatic merge there; clones need `GHORC_TMP` on a persistent directory; cron starts with a minimal environment.
  Linux was not run (see below); no posix behaviour of this runner was run.
- **One task at a time; no dependency installs** (seed them with `isolation.cloneSeed`); a task that needs judgment ends
  `waiting`.
- **Commits made by code are unsigned and run no hooks.** Your hooks run when you commit or merge yourself.
- **The brief lives in the shared outbox.** Another worker of an interactive lead running at the same time could change it;
  that is detected after the session (F-8), not prevented.
- **The coverage rule assumes the Read tool's 2000-line pages.** Lines over 2000 characters end the task `waiting`.
- **A merged branch is only as good as one window of milliseconds allows:** between the gate's check that nobody has the
  branch checked out and the update, a checkout you start at that instant would be one change behind. The update itself
  is refused by git if the branch moved.
- **A check that is `not run` still ends `done`.** That is the Linux case and the `checks.fast` empty case; the reason line
  says so. `done` means waiting for you, nothing is merged.
- **A session that finishes with a clean success is `ok` even when a rate-limit notice of status `rejected` was among its
  events.** A rejected notice can be about something other than the plan limit.
- **The run lock and the queue lock have limits.** A process id that another program reused after a crash keeps the run
  lock alive until you delete the file (the runner tells you after `maxRunMinutes + 30` minutes, with U-8). The lock of a
  run on another host (a project folder shared between machines) is judged by file time only, so a run that slept
  longer than `maxRunMinutes + 30` minutes can lose its lock to this host. A lock file that cannot be parsed is replaced
  after 10 minutes. The queue lock is replaced after 30 seconds of file age even if its process is alive. Takeover goes
  through a gate, so two commands that judge the same stale lock at the same time do not both get it; what stays open is a
  live holder judged stale by age or boot time that releases within microseconds of the second reading, whose fresh lock
  can then be removed by mistake. A gate file left by a killed taker (a directory included) blocks takeovers for 10
  seconds, and a run that meets it stops with U-12; a local process that keeps the gate file fresh (it rewrites it
  every few seconds) stops every run while it lives, and the text names the gate file. A clock set back makes a young
  lock look old, or the reverse.
- **A check tree left by a crash stays until a run that has a queue file.** A missing queue file ends a run with U-4
  before the sweep, so a tree the crash left stays until then. The runner removes a clone of a reserved check tree name
  (`qc` and 12 hex digits) only when it can show it made it: a record under `.claude/unattended/checktrees/`, a marker
  in the clone's `.git` that holds the record's token, and the clone's registry entry with the same commit as base. A
  tree whose preparation a crash cut short has no marker and stays until you drop it. Someone who can write both a
  record and a marker inside a clone that the owner named in that reserved form can get it removed (tried: the clone
  and its files were gone); an owner has no
  reason to name a clone that way, and such a writer could delete the clone directly.
- **The settings comparison is strict.** F-12 compares the two `.claude/settings.json` files as bytes with line endings
  made equal. A difference that does not change their meaning (key order, spaces, a byte order mark) is refused too,
  The comparison covers that one file; other session config of a clone stays under the drift check and the rules of
  `prepare`. A settings file that is a symbolic link was not tried.
- **Held tasks are not exact in two small ways.** A task put back after a removal (on hold, or as it was for a finished
  task) returns to its old position, limited to the length of the file, so its place among other new tasks may differ. A harmless hold you set yourself during a run
  is rewritten to the H-1 reason. A forgery of a part of the run's own task that the run then replaces with its own
  value is replaced silently and not reported.
- **Markdown characters that are not escaped.** In the report and the printed lines `!`, `#`, `(`, `-` and `|` are not
  escaped; only `\` `` ` `` `*` `_` `[` `]` `<` `>` `&` `~` are. Every text sits after a `label:` prefix on its line, so
  it cannot start a heading or a list item; a viewer can still show such a character as written.
- **Task Scheduler** runs the task only while you are signed in (the schtasks default) and does not wake the computer; the
  plugin path in the line holds its version, so print the line again after an update. No schtasks line is printed for a
  path that holds a character cmd.exe acts on; you write the `.cmd` file by hand.

What a worker-written file can and cannot influence. A worker writes the clone's files (which are taken, read by the
reviewer and run by the check), its report, the clone's git config and the text inside its own session. It cannot change:
the task text and the queue (anything it writes there is undone or held at the runner's next write, see above), the frame,
which tools, model, limits and settings the next session gets, the reviewer's tools, model, schema and settings, the
verdict rule, the merge gate and the merge target. Code reads only structured fields of the session's events and never
decides on model text, except the last line of the worker's report, which can only choose between "take" and "waiting".
It can influence, as data: the reviewer's judgment, the check result (only through the committed files, since the check
tree holds nothing else), the fix brief (reviewer findings and check output, fenced) and the report text (fenced or
escaped).

## Not verified live

Verified by running, on Windows 11 with the fake `claude` of the test suite and real git: every transcript on this page;
the queue and run locks under 24 `add` commands started at once (no task lost) and `add` racing the runner's writes; the
undo rule for a removed task, a forged `done` and a forged runner during an implementer session, a check and a review;
the fast check in a tree made from the recorded commit (a check that passes only through a git-ignored file fails; a
seeded directory still passes; a run killed during the check leaves one tree and the resume drops it); the settlement of
a session from a log left by a dead run; the budget cases in [Limits and cost](#limits-and-cost); the packed-ref case of
G-2; `schedule-line` for a path with `&`; the comparison of the check tree before the check (a planted file ends the task
F-11); three processes taking over one stale lock at once (600 trials in a probe, exactly one holder each time); a
process that writes into the check tree during the check, which made a failing check pass (the open limit named under
[What you trust](#what-you-trust)).

Not verified against the real thing:

- Usage-limit recognition against a real usage limit, and the stream of a real implementer or reviewer session: every
  session on this page is the fake `claude`.
- A real process kill in the middle of a session: the crash tests stop the run at the same points and leave the lock and
  the queue as a kill would, but the `claude` process is not killed, and the cut log is simulated.
- The Task Scheduler line (`schtasks`) and the cron line were printed, never run. The 261-character limit of `/TR` is the
  documented value of `schtasks`, not measured here.
- Linux and macOS: the cron line, the `not run` check, `GHORC_TMP`, the posix tree kill and the posix process checks
  were not run; the case-insensitive branch comparison of G-2 was exercised only through the platform option.
- A reused process id and a lock from another host: the rules are code and were tried on made-up lock files only.
- That no other process holds the queue lock during a long check: the run does not hold it.
- That `git status --ignored=traditional`, which the comparison of the check tree uses, lists the same files on other git
  versions: it was tried with the installed git only. A removal of a lock file that another process holds open on
  Windows is treated as "not removed, read again"; it was not provoked.
- That an owner never names a clone `qc` plus 12 hex digits plus `-implementer`: the runner relies on it only together
  with the ownership proof described under [What you trust](#what-you-trust).
