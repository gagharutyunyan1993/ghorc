# STATE (at most 8192 bytes; details live in files, link them here)
Updated: <date, time>   Session: <session_id>   seq: <N, +1 on every write>   handoff_id: <id or none>

## Package, stage, next step
- Package: <ID>   Stage: <stage>
- Ticket: <slug> (<ticket.dir>/<slug>/status.json)
- Next step: <one action>

## Branch, worktree, SHA
- Branch: <name>   Worktree: <path>   Main branch HEAD: <SHA>

## head (mandatory)
- head: <git HEAD SHA at the last STATE write; the candidate refuses if it moved without a note>

## in_flight (mandatory)
- <agent/worker id, kind, branch: <name> (the package branch, when it has one), clone: <name>, intake: <dir> (a worker in a clone, with the worktree its result was taken into, if any), expected output path, how to collect; for a worker started with `worker.cjs`: `worker: <name>, host: <id>` (its registration holds the uuid, report and state; the new lead runs `worker.cjs list` and `adopt`); or "none">

## Decisions and links to them
- <decision, date, link>

## Open blockers
- <blocker or "none">

## Checks
| Tree (SHA) | Command | Result | Artifact |
|---|---|---|---|
| <SHA> | <command> | <green/red> | <path> |

## Authority
- <standing owner permissions: paid calls, merge, release, handoff.allowSendKeysExit>

## unanswered_owner_messages (mandatory)
- <HH:MM verbatim owner message not yet answered; or "none">

## Lessons
- Rules learned this shift: `STATE-lessons.md` next to STATE; read it before the next stage. HANDOFF never carries rules.

## Promised actions
- <list or "none">
