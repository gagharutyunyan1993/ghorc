# Ticket state

`<ticket.dir>/<slug>/status.json`, schema id `ghorc-ticket/1`. Written only by `scripts/ticket.cjs`, called by the
lead. A subagent never opens it for writing; a hand edit may be rejected on the next call.

## Fields
| Field | Type | Meaning |
|---|---|---|
| `schema` | string | always `ghorc-ticket/1`; a file with another value is refused |
| `stage` | string | one of `spec plan tasks analyze implement review update deliver` |
| `size` | string | `small`, `light` or `full`, set by `new --size` (default `full`); `size <slug> full` raises it |
| `gates` | object | `spec` and `analyze`, each `{ "at": <iso time>, "by": <who> }` once approved; `{}` before |
| `tasks` | array | entries `{ "id": "T1", "state": "todo" }`, seeded from `tasks.md` when `gate analyze` is recorded |
| `reviewedSha` | string or null | full 40 or 64 hex commit id set by `ticket.cjs reviewed`; `null` until then |
| `reviewedBranch` | string | `small` only: the branch checked out where `reviewed` ran |
| `createdAt` | string | iso time of `new` |

Fields that appear only when set: `blocked` (`{ "at": <iso time>, "reason": <text> }`, set by `block`,
removed by the next `stage` call) and `authority` (a list of `{ "at": <iso time>, "text": <the owner's wording> }`
for Deliver, appended by `authority record`, newest last).

## Rules
- The stage moves forward through `ticket.cjs stage`; moving past `spec` needs `gates.spec`, past `analyze` needs
  `gates.analyze`. Moving back (a redraft) is allowed. `stage` only checks that the gates exist and never clears one: a
  recorded gate stays recorded after a move back, and `tasks` is not reset. Judge whether the owner must approve again.
- `node "${CLAUDE_PLUGIN_ROOT}/scripts/ticket.cjs" reviewed <slug> <sha>` writes `reviewedSha` (full commit id) when
  Review ends with an accepted verdict, and again after a fix round and its closure check.
- A write is a temp file plus a rename. Two tickets never share a slug.
- Resume reads this file first. The conversation may be new and the agent ids of the earlier session are dead.

## Small tickets
`small` needs `ticket.small: true`. It starts at `implement`, uses `implement review update deliver` only, keeps `gates`
and `tasks` empty, and needs `goal.md` (with `A1`...) for implement and review. Review and `reviewed` refuse an empty
change, more than 3 changed files or one under `criticalPaths` (before review, untracked files count too). The first
`reviewed` needs `goal.md` and the review stage. `reviewed` records the branch and refuses a detached HEAD. update and
deliver need `reviewedSha`; deliver also needs that branch checked out, its tip equal to `reviewedSha` (a status file
without `reviewedBranch`: run `reviewed` again). A second `reviewed` does not count the documentation files
(`.md .mdx .txt .rst .adoc`) the profile's `Docs` names, or those inside a directory it names; other files count, and
critical paths are never free. `size <slug> full` sets the stage to `spec` and clears
`gates`, `tasks`, `reviewedSha` and `reviewedBranch`; no command lowers a size.

## Artifacts beside it
`spec.md plan.md tasks.md analysis.md review.md`, and `goal.md` for a small ticket.
Budgets: spec 150 lines, plan 250, tasks 200, analysis 120, review
150. Acceptance ids in `spec.md` are `A1`, `A2`...; tasks are `## T1`, `## T2`...; a task cites the ids it satisfies.
