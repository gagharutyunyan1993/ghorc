# Ticket pipeline

`/ghorc:ticket [<id or title>] [--small|--light|--full] [--resume <slug>]` takes one piece of work from a written spec to a
reviewed branch and a request, in eight stages with two stops for the owner. It is for work that is too large or too
risky for a plain brief: a change across several modules, a migration, anything where the plan should be read before
code is written. For a one-file change use the lead's normal routing.

The pipeline is off until `ticket.enabled` is true (see [configuration](configuration.md#ticket)). The features screen
of `/ghorc:setup` offers a box for it, unchecked.

## Stages

| # | Stage | Result |
|---|---|---|
| 1 | Spec | `spec.md`: the problem, the scope and acceptance ids `A1`, `A2`, ... |
| 2 | Plan | `plan.md`: the approach, the files it touches, the risks |
| 3 | Tasks | `tasks.md`: blocks `## T1`, `## T2`, ... and a `## Waves` section |
| 4 | Analyze | `analysis.md`: spec, plan and tasks read against each other and against the code |
| 5 | Implement | the code, by `ghorc:implementer`, wave by wave |
| 6 | Review | `review.md` and the review report of the review engine; up to 3 fix rounds |
| 7 | Update | the docs the project profile names are brought in line with the change |
| 8 | Deliver | push, request; only after the owner's approval wording is recorded |

The stage names, in order, are `spec plan tasks analyze implement review update deliver`. The lead moves between them
and may not skip a gate.

## Owner gates

There are two gates, `spec` and `analyze`. The lead stops after Spec and after Analyze and shows the artifact; work
goes on only when you approve. The lead then records the approval with `ticket.cjs gate`, which refuses when the
artifact is missing or `check-plan` fails. A third approval, for Deliver, is separate: the lead records your wording
with `ticket.cjs authority record` and cites it before any push. Nothing is pushed or posted without it.

## Size

`--light` keeps the same stages with shorter artifacts and no profile requirement. `--full` is the default for work
that touches several modules or a protected area; it needs the project profile. Resume with `--resume <slug>`: the lead
reads `status.json` and continues at the recorded stage.

## Small tickets

Off by default. With `ticket.small: true` a change of at most 3 files, none under `criticalPaths`, takes a short path:
`goal.md` (goal, criteria `A1`..., files, checks), then implement, review, update, deliver. Spec, Plan, Tasks, Analyze
and both gates are left out, because for such changes they cost more than they find. Review and the approval before
any push stay as they are. The script, not the lead's judgement, holds the boundary: `stage <slug> review` and
`reviewed` diff the branch against its base and refuse a larger or critical change (paths are read from the project root,
also when the project is a subdirectory of the repository), `stage <slug> deliver` requires HEAD to be the reviewed commit, and `size <slug> full` then returns
the ticket to Spec. Turn the key off to get the old behaviour for new tickets; tickets already small stay small.

## Where the state lives

Each ticket is a directory `<ticket.dir>/<slug>/` (default `.claude/ghorc-tickets/<slug>/`) holding `spec.md`,
`plan.md`, `tasks.md`, `analysis.md`, `review.md` and `status.json`. The status file has the schema id
`ghorc-ticket/1`: the stage, the size, the gates (`{at, by}` each), the task list, `reviewedSha` and `createdAt`. Only
the lead writes these files; a confined subagent cannot. The directory is local: setup adds it to `.git/info/exclude`.
The lead's `STATE.md` carries one pointer line to the ticket, so a handoff keeps the place.

## The project profile

`.claude/ghorc-profile.md` is a local file with five headings: Invariants, Prohibitions, Rule files, Docs and Tracker.
It holds what is true of your project and not of ghorc: what must never change, which rule files a worker reads, which
docs the Update stage keeps current. `ticket.cjs profile` prints it for pasting into a brief. Worker clones copy only
`.claude/ghorc.json`, so with `isolation.clone` on the lead pastes the profile into every brief. The command exits 1
when the file is missing and the ticket is `full`. Setup adds the file to `.git/info/exclude`.

## The script

`node "<plugin>/scripts/ticket.cjs" <subcommand>`, run by the lead only. It is not a hook, uses no network and no
dependencies. Exit 0 is success, 1 a refusal with a one-line reason on stderr, 2 a usage error; `--json` prints JSON.

| Subcommand | What it does |
|---|---|
| `new <slug> [--size small\|light\|full]` | creates the ticket at stage `spec` (`small`: `implement`); refuses an existing slug |
| `size <slug> full` | raises a small or light ticket: stage `spec`, gates and reviewed commit cleared |
| `status [<slug>]` | stage, gates and task counts; without a slug, all tickets |
| `stage <slug> <name> [--repo <dir>]` | moves the stage; refuses to skip a gate. `small`: `review` checks the size limit, untracked files included; `deliver` requires the reviewed branch, checked out, at the reviewed commit |
| `gate <slug> spec\|analyze` | records the owner's approval of that gate |
| `check-plan <slug>` | checks the shape of `spec.md` and `tasks.md` (below) |
| `profile [<slug>]` | prints `.claude/ghorc-profile.md` |
| `branch <slug> [--id <x>]` | renders `project.branchPattern` and checks the name with git |
| `authority record <slug> <text>` | stores the owner's approval wording for Deliver |
| `docs-delta <slug>` | lists commits after `reviewedSha` that touch the docs the profile names |
| `reviewed <slug> <sha> [--repo <dir>]` | sets `reviewedSha` (full 40 or 64 hex commit id) once Review accepts. `small`: needs `goal.md`, the review stage and the size limit; after Update run it again for the docs commit, whose `Docs` documentation files do not count. It records the branch, so detached HEAD is refused |
| `block <slug> <reason>`, `list` | marks a ticket blocked; lists tickets |

`--repo` names the worktree where the ticket branch is checked out, when that is not the project directory. It must belong
to the same git repository; other subcommands do not take it.

`check-plan` requires acceptance ids `A1`, `A2`, ... in `spec.md`; in `tasks.md` a `## Tn` block per task, each with
`Files:`, `Acceptance:` and `Depends on:` lines, a `## Waves` section, an acceptance id cited by every task, and no
file in two tasks of one wave.

## Branch names

`project.branchPattern` defaults to `{author}/{id}-{slug}`. `{author}` comes from `authorPrefix` in
`~/.ghorc/user.json`, `{id}` from `--id`. A token that is empty drops its separator, so with no author prefix the
branch is `<id>-<slug>`. The base is `project.baseBranch`; empty means the default branch of the repository.

## Review and fixes

The Review stage runs the review engine of [review.md](review.md) on the ticket's range by default, at both sizes:

- the three bundled review skills (`/code-review` at the review depth with every finding kept, `/security-review`,
  `/simplify` report-only), each in a `ghorc:skill-reviewer`;
- an acceptance lens (`ghorc:reviewer`) against every acceptance id of `spec.md` and the project's rule files,
  always;
- lenses the change triggers, decided from the file list and names-only searches: security whenever authentication,
  sessions, cookies, security headers, secrets or input validation are touched (never skipped), silent failure, type
  design, comments and architecture by their triggers, plus the depth's own lenses and `ghorc:reviewer-critical` for
  critical paths;
- one `ghorc:finding-verifier` per report and the verdict map (`--mode ticket`).

The report is `.claude/ghorc-out/review/<slug>.md` and ends with a `VERDICT` line. Fix rounds: at most 3, each fix
increment re-reviewed by the same acceptance reviewer and by `/code-review` on the increment's range, each report
with its verifier; `review.maxFixRounds` (2) caps the lead's own packages, not
this stage. A change a user looks at needs a visual check in the running app; when that is not possible, `review.md`
records `UI not verified: <why>` under residual risks. A comment the lead drafts for a request passes the tone rules
of [tone.md](tone.md).

## Limits and notes

- Package ids for workers are short (`t07`), because tab names are capped at 32 characters; the long slug is only the
  directory name.
- With `isolation.clone` on, workers report files and the lead commits them on the ticket branch after each wave and
  fix round ([workflow.md](workflow.md)). Nothing is pushed before Deliver.
- The unattended runner does not run Deliver. With `unattended.enabled` set, Deliver is refused unless you opt in.
- The pipeline adds no hook and no network call of its own; see [SECURITY.md](../SECURITY.md#ticket-pipeline-0190).
