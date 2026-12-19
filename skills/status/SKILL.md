---
name: status
description: Show the ghorc state in one short block - role, active guards, heavy patterns, watchdog, context numbers and recent denials. Use for "ghorc status" or to check that the guards are working.
user-invocable: true
---
# ghorc status

Run steps 1 and 2 and report one block of at most 12 lines. Do not paste raw output. The ledger section below is the
exception: show its report in full.

1. `node "${CLAUDE_PLUGIN_ROOT}/scripts/setup.cjs" --check --status` (add `--cwd <project>` if the session is not in the project).
   It prints the role, the guards, the heavy patterns, the watchdog state, the feature block (`status: opted in: yes|no`, then one
   `status: feature <id>: on|off (project|default)` line per shipped feature: `methods`, `commentTone`, `ticket`; then
   `status: comment guard: <mode> (<source>)` with the source `env`, `user`, `project` or `default`, and a
   `status: comment guard warning: ...` line when `GHORC_COMMENT_GUARD` or the user value `commentGuard` is invalid;
   then one line `status: review: <enabled|disabled> (level <word|none>, <project|user|default>)`: without a project
   file it prints `enabled` (the review is always available there); the depth is the
   project's `review.level`, else the depth stored for this repository's origin in the user file, else `medium`
   (the install setting `reviewLevel` is not read by the script; the review skill applies it before the default);
   a `status: review warning: ...` line follows when a value is not one of the five words and was ignored;
   then one line `status: host: <id> (<mode>, verified|weak)`, the terminal host workers would start in;
   the project file is found from a linked worktree too) and the denial log (counts per hook, the would-deny and escape totals,
   the last 5 lines), plus one `status: guard modes: ...` line when a `guards.<name>.mode` is not `enforce`.
2. `node "${CLAUDE_PLUGIN_ROOT}/scripts/ctx.cjs" --session <id>`, where `<id>` is the `session=` value of the SessionStart
   line or the `#id` status line segment. It prints the context numbers and unread watchdog alerts.

Report: role (`lead` unless `GHORC_ROLE` says otherwise), guards active (read guard, heavy guard), heavy patterns
(count, or "none: the heavy guard denies nothing"), watchdog (on/off, running or not), features (opted in yes/no, then each
shipped feature with its value and source on one line, for example `opted in; methods on (default)`, and the ticket
pipeline as `ticket: on`; "not opted in: run
`/ghorc:setup`"), comment guard (`comment guard: enforce (user)`, and the warning when a value is invalid),
review (`review: enabled (level medium, default)`, and the warning when a value was ignored; put it on the same line as the features and the comment guard when the 12-line cap would break), host (`host: herdr (full, verified)`, on the line of the role or the guards when the cap needs the room),
context (tokens against
`thresholds.ctxPrepare`, `ctxWarn` and `ctxHandoff`; handoff mode is on when `<tmp>/ghorc-<user>/handoff-<session_id>.json` exists), denials (last 5, counts per hook). Name what is missing and the fix
(`/ghorc:setup`). Change nothing, except `--verdict` (see Ledger), which appends one ledger line.

## Ledger

The ledger is `<project>/.claude/ghorc-out/ledger.jsonl`: one line per subagent call (written by the PostToolUse hook on
`Agent`) and one line per verdict (written by you).

- `/ghorc:status` also runs `node "${CLAUDE_PLUGIN_ROOT}/scripts/ledger.cjs" report` (optional `--since <ISO>`, `--json`)
  and shows its output as is: per role calls, median and upper-quartile tokens and ms, mean tools, share of calls whose
  resolved model differs from the requested one; per package the rounds and the first-round verdict; the first-round
  ACCEPT rate and cause counts; then the main sessions (the lead, tab workers) per kind and model with their cost, and
  `estimated cost with sessions`. An empty ledger prints `no ledger yet`.
- `/ghorc:status --verdict E123 1 CHANGES_REQUIRED REASONING_FAILURE [--class critical]` runs
  `node "${CLAUDE_PLUGIN_ROOT}/scripts/ledger.cjs" verdict E123 1 CHANGES_REQUIRED REASONING_FAILURE`
  (`<pkg> <round 1-9> <ACCEPT|CHANGES_REQUIRED> [cause] [--class critical|ordinary]`, class defaults to ordinary; the
  cause is required for CHANGES_REQUIRED and absent for ACCEPT; exit 2 and a usage line on bad arguments). Record one
  verdict per review round. This is the only write of the skill.

Cause codes:

- `BRIEF_OMISSION`: the brief lacked the fact or the check the agent needed.
- `SKIPPED_CHECK`: the agent did not run a check it could have run.
- `REASONING_FAILURE`: the brief was complete and the agent reasoned wrong (the only cause that raises effort as a correction).
- `OTHER`: none of the above (network, out of memory, wrong command; never raises effort).
- `CASCADE`: a planned re-run of a package that failed its deterministic check at low effort in a cascade batch; it
  goes to high as a planned step, not a correction, and is left out of the first-round ACCEPT rate.
