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
`ghorc/q-<id>` and commit it (the commit is made by code), run the fast check (Windows only), run the reviewer, decide.
Every step is written to the queue file before the next one starts, so a usage limit, a crash or a reboot resumes at the
step. The files it reads and writes are under `<project>/.claude/unattended/` and in the ghorc tmp directory.

It does not, ever, in this version:

- use a model lead. Every decision between steps is a rule in code; a task that needs judgment ends `waiting` for you.
- push, fetch, pull, tag or run any command that touches a remote. A test searches the runner's files for these
  commands. ghorc's code starts only `claude` sessions (which talk to the Anthropic API as any session does), git
  commands on the local repository, and your `checks.fast`.
- merge, unless you turn on `unattended.autoMerge` (off by default); then it does one local fast-forward, by code, under
  the rules in [The merge gate](#the-merge-gate-and-the-automatic-merge). `--help` of the command still says "It never
  pushes, tags or merges"; with `autoMerge` the last word is not true.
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
   every take. Without it the check is `not run`, and with `autoMerge` nothing is merged.
4. `unattended.enabled: true`. There is no setup item: this is a decision you make in the file after reading this page.
5. Optional: tune the keys in [configuration.md](configuration.md#unattended) (models, bounds, budgets). The defaults
   are: implementer `sonnet`, reviewer `opus`, 5 tasks, 240 minutes, 45 minutes and 80 turns per implementer session,
   10 USD per task, 30 USD per run, one fix round.

Check the file with `node scripts/check-config.cjs`. `status` and `add` work with the key off; `run` refuses with U-1.

## The queue

The queue is one JSON file, `<project>/.claude/unattended/queue.json`. `add` writes it for you:

```
node "<plugin>/scripts/unattended.cjs" add --id fix-timeout --title "Fix the login timeout" --text "..." [--from <rev>]
node "<plugin>/scripts/unattended.cjs" add --id fix-timeout --title "Fix the login timeout" --file task.md
```

`--file` is read as UTF-8 and trimmed. The command refuses while a run is active (U-11), creates the directory with a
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
| `hold` | will not run | you; the runner for a task added or changed during a run (H-1) |
| `running` | a run is working on it (or crashed while doing so) | runner |
| `paused` | stopped before the end; the next run resumes it at its step | runner |
| `done` | committed on `ghorc/q-<id>`, approved by the reviewer; waiting for you | runner |
| `merged` | `done`, and fast-forwarded into `unattended.mergeInto` by the runner | runner |
| `waiting` | the runner needs a decision from you | runner |
| `failed` | something broke; look at the reason and the logs | runner |

The runner writes only `state` and `runner` of the tasks it works on; it re-reads and re-validates the file before every
write and leaves everything else as it is. `runner` is the runner's data (step, round, base, branch, head, check and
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

### The hold rule

While a run holds the lock, a task that is new, or whose `title`, `text` or `from` changed, is set to `hold` with the
reason H-1 and is not run. This is meant for a worker (or code the worker got run, such as the fast check) that writes
the queue file; an edit of yours during a run is held the same way. A worker that changes the `state` or `runner` of
another task has that task held and its runner data dropped, so a forged step is never resumed. To release a held task:
check it, then set `state` to `queued`.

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
command to drop it. Text that a worker or the reviewer wrote (the result line, the summary, the findings, the not-taken
list) appears only inside code fences with control characters removed, so a Markdown viewer renders no link or image
from it.

Where things are:

| what | where |
|---|---|
| queue | `<project>/.claude/unattended/queue.json` |
| lock of the active run | `<project>/.claude/unattended/run.lock` |
| pause | `<project>/.claude/unattended/pause.json` |
| run reports | `<project>/.claude/unattended/reports/<run>.md` |
| logs of one task in one run | `<project>/.claude/unattended/runs/<run>/<id>/`: `implementer-<k>.jsonl` and `.err` (the session stream), `brief-<k>.md`, `take-<k>.txt`, `check-<k>.log`, `review-<k>.jsonl`, `review-<k>.json` (the answer and the code's judgment), `review-input-<k>/` (the diff and brief the reviewer read), `fix-<k>.txt`, `report-<k>-<time>.txt` (an earlier implementer report) |
| the branch | `ghorc/q-<id>` in your repository |
| the intake worktree | `<project>/.claude/worktrees/ghorc-q-<id>` |
| the clone | the ghorc tmp directory, `clones-<hash>/q-<id>-implementer` (the report prints the path) |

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
   its report with `DONE q-<id>-implementer` or `BLOCKED q-<id>-implementer: <reason>`. A session that does not end as a
   clean success is never treated as one, whatever its text says. Before a second session in the same clone, code
   checks that the worker did not change session config (settings, hooks, plugins) there.
3. **take.** Code copies the clone's changed files into the intake worktree (never `.claude/`, `CLAUDE.md`, `.mcp.json`,
   git hook directories, editor settings, `.env*`, symlinks, hard links or files over `isolation.cloneMaxFileMb`; the
   rest of the rules are in [isolation.md](isolation.md)) and commits them on `ghorc/q-<id>` with `-c core.hooksPath`
   pointing at an empty directory, no signing and the identity `ghorc <ghorc@localhost>`. These commits are unsigned and
   run no hooks. Any path that was not taken ends the task `waiting`.
4. **check.** On Windows, `checks.fast` runs in the clone through `cmd.exe` with the worker's scrubbed environment and a
   timeout of `unattended.checkMinutes`. Exit 0 is `pass`. A failure starts a fix round while one is left. On Linux the
   result is `not run (Linux: the worker's commands run in a sandbox the runner does not have)` and nothing is merged
   automatically there. With `checks.fast` empty it is `not run (checks.fast is empty)`.
5. **review.** The runner writes the diff of the branch against its base to a private temporary directory and starts a
   second session on `unattended.reviewerModel` with only `Read`, `Glob` and `Grep`, no MCP servers, `dontAsk`, and a
   structured answer (`verdict`, `summary`, `findings`, `injection`). Code, not the reviewer, decides what counts: the
   session must have started read-only, must be on a model other than the implementer's, must have given a valid answer
   and must have read the whole diff file with successful `Read` calls. A diff over `unattended.reviewMaxDiffLines`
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

## Pause, resume, crash, reboot

- A usage limit, or a session that ends without a result, writes `pause.json`, sets the task `paused`, stops the run
  and exits 3. For a usage limit the time is the largest reset time the session reported plus 120 seconds when that lies
  within the next 8 days; otherwise now plus `unattended.pauseMinutes`. For a session that ended without a result it is
  now plus `unattended.pauseMinutes`. Runs before that time print U-7 and exit 0.
- Resume is at the recorded step. A session step starts a fresh session in the same clone (the implementer gets a note
  that an earlier session stopped and its changes are still there) or from scratch (the reviewer). Finished steps are not
  redone. The third interruption of one task ends it `failed` (F-7).
- A crash or a power cut leaves the task `running` and the lock behind. The next run sees the lock is stale (see
  below), treats the task as interrupted and resumes it first.
- A reboot: the queue and the reports live in the project. Clones live in the ghorc tmp directory: on Windows `%TEMP%`
  survives a reboot; on Linux set `GHORC_TMP` to a persistent directory.
- The lock `run.lock` is stale when its process is gone, or it started before the last boot, or it is older than
  `unattended.maxRunMinutes + 30` minutes. A lock from another host is never stale. An unreadable lock counts as live.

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
- The amount spent is the sum of the `total_cost_usd` the sessions reported. A session that ends without a result line
  counts its whole budget as spent. With the default budgets (10 USD per task) one such session, for example one cut off
  by an API error, uses the whole task budget, so the retry after the pause ends `failed` with F-3 instead of being
  tried again. This was run with the fake `claude`: the first run printed P-2, the next run printed F-3. To allow
  retries, raise `taskBudgetUsd` and `runBudgetUsd` well above one session's budget. A usage-limit session that
  reports no cost counts the same way.
- A budget is checked by Claude Code after a model turn, so one turn can pass it. `total_cost_usd` is an estimate (on a
  subscription it is the API-equivalent price, not what you are charged).
- A run can overshoot `maxRunMinutes` by the length of one git step (`GHORC_CLONE_GIT_TIMEOUT_MS`, 10 minutes by
  default).
- The costs of all sessions, the pre-start check included, are appended to the ghorc ledger as lines of kind
  `unattended`; the lead's own report ignores them.

The ceiling of one run is `runBudgetUsd` plus at most one turn's overshoot; the defaults are 30 USD and 240 minutes.
There is no figure for a typical task: it depends on the task and the repository.

## The merge gate and the automatic merge

Off by default. Two keys, both needed together: `unattended.autoMerge: true` and `unattended.mergeInto: "<local
branch>"`. Use a dedicated branch (for example `unattended`) that no checkout holds, and treat it as a place to read,
not as a release branch.

With `autoMerge` on, tasks without `from` start from the head of `mergeInto`, so tasks of one run chain as
fast-forwards. After an approved review the gate checks these rules in this order. The first failure, and any git error
or doubt, skips the merge: the task stays `done`, the reason gets `; <the text>` appended and the report prints `merge:
skipped: <text without "merge skipped: ">`.

| # | rule | skipped with |
|---|---|---|
| G-1 | `mergeInto` names a local branch that exists | G-1 |
| G-2 | no worktree of the repository (your checkout, a linked worktree, the intake) has it checked out | G-2 |
| G-3 | the review, the recorded head and the branch tip are the same commit | G-3 |
| G-4 | a passing fast check ran on exactly that commit: so never on Linux, never with an empty `checks.fast` | G-4 |
| G-5 | no path was left untaken in this task | G-5 |
| G-6 | no changed path is session config or sensitive: a path in `.claude`, `.husky`, `.githooks`, `.vscode`, `.idea`, `.devcontainer` or `.yarn`; files such as `CLAUDE.md`, `.mcp.json`, `.gitattributes`, `.gitmodules`, `.env*`, `.npmrc`, `.yarnrc*`, hook-runner and package-manager config; the repository's own `core.hooksPath` directory; anything matching `isolation.cloneSensitive` | G-6 |
| G-7 | no changed path matches `criticalPaths` | G-7 |
| G-8 | no changed file is binary (the reviewer could not read it) | G-8 |
| G-9 | `mergeInto` is exactly the task's base, so the update is a pure fast-forward of what was reviewed | G-9 |
| - | `git update-ref refs/heads/<mergeInto> <head> <old value>`; git refuses it when the branch moved meanwhile | G-10; G-11 for any other git failure |

What "merged" means: one local `git update-ref` of a branch that no checkout holds, from the sha the gate read to the
reviewed head, run by code with git hooks switched off. Nothing is pushed, fetched or tagged. `git worktree remove` takes
the intake worktree away; the branch `ghorc/q-<id>` is kept. A task whose `from` is not the head of `mergeInto` is
merged only if `mergeInto` points at that very commit (G-9 is stricter than "an ancestor"): otherwise it stays `done` and
you merge by hand.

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
| U-8 | `unattended: another run is active (pid <p>, started <ISO>); this run starts nothing.` (exit 1) | A run holds the lock. If no run is active, see the lock rules above; delete `run.lock` only after checking the pid. |
| U-9 | `unattended: the queue file became invalid during the run (<Q text>); the run stops and writes nothing more to it.` (exit 1) | Something broke the file mid-run (a worker, or your editor). Tasks keep the state last written. Fix the file and run again. |
| U-10 | `unattended: the pre-start check changed during the run (<state>: <text>); the run stops.` (exit 1) | Checked again before every task: for example Claude Code updated overnight. Run `--canary`, then start again. |
| U-11 | `unattended: a run is active (pid <p>, started <ISO>); add the task after it ends.` (`add`, exit 1) | `add` refuses while a run holds the lock. |

Other lines of a run:

| text | meaning |
|---|---|
| `pre-start check: <state> (<text>), running it again` then `verdict: <verdict>` (and `- <reason>` lines when it is not `ok`) | A stale check (`stale-claude` or `stale-profile`) is rerun once by the runner: one short Haiku session. |
| `run <R>: <k> tasks to run (<n> in the queue); report <path>` | The run started; the report file exists from here on. |
| `task <id>: <state> - <reason>` | One task ended or paused. `task <id>: hold - added or changed while a run was active; check it and set state to queued` when the task being worked on had its own fields changed. |
| `run <R>: <a> done, <m> merged, <w> waiting, <f> failed, <p> paused, <h> held; <c> USD; <min> min; stop: <why>` | The end. `<why>` is `queue done`, `unattended.maxTasksPerRun (<n>) reached`, `unattended.maxRunMinutes (<n>) reached`, `unattended.runBudgetUsd (<x>) reached`, or `an internal error in task <id>` (then the exit code is 1). Exit 0 otherwise. The report's `stop:` line can also say `usage limit`, `an interrupted session`, `the pre-start check changed`, `the queue file became invalid` or `an internal error`: those runs print the stop line below instead of this one. |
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
1; it prints `unattended: <file> could not be read (<message>)` when `--file` cannot be read.

### Waiting (you decide)

| id | text | cause and what you do |
|---|---|---|
| W-1 | `the implementer reported BLOCKED: <reason>` | The worker judged the task cannot be done safely as written. Rewrite it. |
| W-2 | `the implementer's report has no result line (<O>/q-<id>-implementer.md)` | The report does not end with `DONE` or `BLOCKED`. Read the report and the session log. |
| W-3 | `<prepare or the take> was refused: <clone text>` | An owner-side cause: the clone's base differs from the project in session config paths; a seed is not git-ignored; too many files or too many MB to take; the branch `ghorc/q-<id>` already exists; the intake has uncommitted changes; the take conflicts with earlier work in the intake. The clone text says which. |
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
`<dir> is not a private directory of this user`. A reviewer that approved with a `blocker` or `major` finding is `changes`
with the reason `the reviewer approved but reported a blocker or major finding` in the stored review.

### Failed (something broke)

| id | text | cause and what you do |
|---|---|---|
| F-1 | `the implementer session did not start with the worker profile (<problems joined by "; ">)` | The session's init event does not match the profile. Run `--canary`. |
| F-2 | `the implementer session reached unattended.maxTurns (<n>)` | Raise `maxTurns` or split the task. |
| F-3 | `the task's budget is spent (<spent> of unattended.taskBudgetUsd <x> USD)` | See the budget rules above. |
| F-4 | `the implementer session ran longer than unattended.sessionMinutes (<n>) and was stopped` | Raise `sessionMinutes` or split the task. |
| F-5 | `the implementer session ended with an error (<subtype>[, api status <s>]): <first error or result text>` | Read `implementer-<k>.jsonl` in the log directory. |
| F-6 | `<prepare or the take> failed: <clone text>` | Any other refusal of the clone commands. The clone text says what. |
| F-7 | `step <step> was interrupted 3 times` | Three crashes or API interruptions of the task. The third API interruption also writes `pause.json` and ends the run with exit 3. |
| F-8 | `the brief changed during the session` | The brief file in the shared outbox was edited by something else. |
| F-9 | `the worker changed session config in its clone (<paths>); a new session there would load it` | The worker edited settings, hooks or plugins in the clone. Look at what it wrote. |
| F-10 | `committing the take in the intake failed: <git message>` | A git failure in the intake. |

Extra reasons the code gives that are not in the groups above:

| text | cause |
|---|---|
| `the clone's session config could not be checked: <problem>` | The drift check could not run. |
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
| P-2 | `the <role> session ended without a result (<detail>); retried after <ISO> (interruption <i> of 3)` | The session produced no result event or ended in an execution error (`<detail>` is, for example, `no result event (exit code 1)` or `subtype error_during_execution`). Counts toward the three interruptions of F-7, and counts its whole budget (see Limits). |
| P-3 | `the run's bound (<key>) ended before step <step>; the next run resumes it` | `maxRunMinutes` or `runBudgetUsd` ended the run before this step. |

Hold: `added or changed while a run was active (<ISO>); check it and set state to queued` (H-1).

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
lock: free                               or: lock: pid <p> since <ISO> (alive or stale)
last report: <path>                      or: last report: none
- <id>  <state>  <title>  (<reason>)
```

An expired pause is shown with `(expired)`. With no queue file the first line is `unattended: <on or off>; <Q>: none`.
An invalid queue prints U-5 and exits 1. `status` reads files only: no lock, no git, no session.

## What you trust

Switching this on, you trust the following. Each point is a limit of the code as built.

- **Native Windows has no sandbox.** The implementer's allowed commands (the worker profile's list plus `checks.fast`)
  run with your rights, and `checks.fast` (for example `npm test`) runs code the worker wrote; the runner's own check
  runs the same code in the clone. You trust that the model, given your task and your repository's content, writes no
  hostile code. Repository text, including dependency files the worker reads, can carry instructions. Only the review
  stands between such code and the intake branch, and with `autoMerge` between it and your local branch. The check guards
  against honest mistakes, not against a hostile worker. A check that passes is as strong as your `checks.fast`, and the
  worker may weaken the tests it is checked by; the reviewer sees that only if it is in the diff.
- **The queue, the run files and the settings are protected from Claude Code's file tools** (outside the worker's
  directories, a protected path, deny rules). Code the worker gets run through `checks.fast` can write anywhere you can,
  including the queue, ghorc's settings and the scheduler. The hold rule catches queue edits during a run, not a planted
  process that acts later. The review input is in the ghorc tmp directory; a process the worker got run could replace the
  diff file before the reviewer reads it.
- **The reviewer is a model.** Injected text can sway it. Code checks its tools, its model, its full read of the diff and
  the shape of its answer, not its judgment. It does not check the content of what `Read` returned, nor the order of the
  reads and the answer. By default every task still ends with you; with `autoMerge` an approval of a bad change can be
  merged when every other rule holds. The model identity is what the CLI reports; two different strings for one model are
  caught only for the same name or a family alias.
- **Usage-limit recognition is unverified against a real limit.** The code follows Claude Code 2.1.332's own schema and
  strings and the fake `claude` of the tests. A limit it does not recognise lands as a session without a result: the task
  is paused, retried, and failed after three interruptions, never accepted as a success, and costs at most one session per
  run. See also the budget rule: with the default budgets that retry ends in F-3 instead.
- **`total_cost_usd` is an estimate**, and a budget is checked after a model turn, so it can be passed by one turn. A
  session without a result counts its whole budget.
- **Linux:** the runner runs no fast check (the worker's commands run in a sandbox the runner does not have), so there is
  no automatic merge there; clones need `GHORC_TMP` on a persistent directory; cron starts with a minimal environment.
  Linux was not run (see below).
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
- **A lock file left by a power cut between its creation and its first write is empty and counts as live** until you delete
  it.
- **Task Scheduler** runs the task only while you are signed in (the schtasks default) and does not wake the computer; the
  plugin path in the line holds its version, so print the line again after an update.
- **The first line of `--help` says the runner never merges.** With `autoMerge` that is not true; this page is right.

What a worker-written file can and cannot influence. A worker writes the clone's files (which are taken, read by the
reviewer and run by the check), its report, the clone's git config and the text inside its own session. It cannot change:
the task text and the queue, the frame, which tools, model, limits and settings the next session gets, the reviewer's
tools, model, schema and settings, the verdict rule, the merge gate and the merge target. Code reads only structured
fields of the session's events and never decides on model text, except the last line of the worker's report, which can
only choose between "take" and "waiting". It can influence, as data: the reviewer's judgment, the check result, the fix
brief (reviewer findings and check output, fenced) and the report text (fenced).

## Not verified live

Run against the fake `claude` and real git in the test suite, and by hand on the scratch project of this page, but not
against the real thing:

- Usage-limit recognition against a real usage limit.
- The Task Scheduler line (`schtasks`) and the cron line were printed, never run. The 261-character limit of `/TR` is the
  documented value of `schtasks`, not measured here.
- Linux (the cron line, the `not run` check and `GHORC_TMP` on Linux).
- No real implementer or reviewer session was started for this page: every transcript above is the fake `claude`.
