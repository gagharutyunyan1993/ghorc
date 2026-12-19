# Configuration reference

The project config is `<project>/.claude/ghorc.json`. `/ghorc:setup` copies a short template
(`templates/ghorc.json`) there. Every key is optional: a missing key keeps the default listed below
(`scripts/lib/defaults.json`). Objects merge key by key; arrays and scalars replace the default. Keys that start with
`_comment` are ignored. `node scripts/check-config.cjs` validates the file (types, unknown keys, regex syntax).
Since 1.0.0 every key below is part of the stable surface ([stability.md](stability.md)), except the ones marked
**experimental**: their names stay, their behaviour may be refined in a minor release.

## Full annotated config

```json
{
  "checks": { "fast": "", "full": "" },
  "heavyCommands": [],
  "reactions": { "review_cmd": [] },
  "orders": [],
  "readGuard": {
    "maxRepeat": 3,
    "maxImageBytes": 2097152,
    "leadNoMedia": true,
    "mediaRoles": ["ghorc:media", "media"],
    "pdfPageBudget": 60,
    "mediaByteBudget": 8388608,
    "maxScreenshots": 60
  },
  "heavyGuard": { "requireLeadEnv": false, "agentsWhenFree": false },
  "heavySlots": { "slots": 0, "minFreeRamGb": 0 },
  "thresholds": { "ctxPrepare": 235000, "ctxHandoff": 265000 },
  "lead": { "model": "opus", "effort": "medium", "remind": true },
  "watchdog": {
    "autostart": false,
    "intervalSec": 30,
    "rateMiBPerMin": 10,
    "warnMiB": 100,
    "stopMiB": 250
  },
  "handoff": {
    "allowSendKeysExit": false,
    "candidatePermissionArgs": [],
    "readyTimeoutMin": 10,
    "statePath": "STATE.md",
    "handoffPath": "HANDOFF.md"
  },
  "review": { "maxFixRounds": 2, "enabled": true, "level": "", "verify": "each" },
  "project": {
    "host": "auto",
    "repo": "",
    "baseBranch": "",
    "mrTemplate": "",
    "branchPattern": "{author}/{id}-{slug}",
    "commitLanguage": "en"
  },
  "ticket": { "enabled": false, "dir": ".claude/ghorc-tickets", "small": false },
  "backend": { "prefer": "hc" },
  "host": { "prefer": "auto", "disabled": [], "warpChannel": "auto" },
  "worker": {
    "permissionArgs": [], "fileModeEnd": "exit", "startTimeoutS": 90, "window": ""
  },
  "isolation": {
    "subagents": "off",
    "extraDirs": [],
    "allowTools": [],
    "commands": ["git status", "git diff", "...see isolation below..."],
    "workerProfile": false,
    "workerTools": ["Read", "Glob", "Grep", "Edit", "Write", "Bash"],
    "envScrub": false,
    "dropEnv": ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"],
    "sandbox": "auto",
    "allowedDomains": [],
    "denyRead": ["~/.ssh", "~/.aws", "~/.config/gh", "~/.claude", "~/.git-credentials", "~/.netrc", "~/.docker"],
    "clone": false,
    "cloneRoles": ["implementer", "reviewer", "reviewer-critical", "scout"],
    "cloneSeed": [],
    "cloneSensitive": [],
    "cloneMaxFileMb": 10,
    "cloneMaxTotalMb": 200,
    "cloneMaxFiles": 2000
  },
  "unattended": {
    "enabled": false,
    "base": "HEAD",
    "implementerModel": "sonnet",
    "reviewerModel": "opus",
    "maxTasksPerRun": 5,
    "maxRunMinutes": 240,
    "sessionMinutes": 45,
    "reviewMinutes": 15,
    "checkMinutes": 15,
    "maxTurns": 80,
    "reviewMaxTurns": 40,
    "taskBudgetUsd": 10,
    "runBudgetUsd": 30,
    "fixRounds": 1,
    "reviewMaxDiffLines": 4000,
    "pauseMinutes": 60,
    "autoMerge": false,
    "mergeInto": ""
  },
  "tabs": { "enabled": true, "maxWorkers": 3, "idleMin": 10, "overtimeMin": 45, "stopBlock": true, "notify": true },
  "criticalPaths": [],
  "capacity": {
    "enabled": false,
    "agents": 3,
    "cpuStartPct": 60,
    "minFreeRamGb": 4,
    "weeklyCapPct": 0,
    "agentsOverPace": 0,
    "idleMarker": "Idle:",
    "leadNamePrefix": "lead-",
    "interlocutorNamePrefix": "talk-"
  },
  "git": { "guard": false, "protectedBranches": ["main", "master"] },
  "ciRetry": { "enabled": false, "freeRetries": 1, "hardCap": 3, "windowHours": 24 },
  "methods": { "enabled": true },
  "commentTone": { "enabled": false, "mode": "" }
}
```

## Keys

### checks
Project check commands. Agents run only `fast`; the lead runs `full` (one at a time, in the background).

### heavyCommands
Regex strings (case-insensitive) of commands that subagents and `GHORC_ROLE=worker` sessions may not run. Each is
matched at the start of a command segment (the command is split on `&&`, `||`, `;`, `|`, newlines and so on), after env
assignments, shell wrappers and an `npm run` or `npx` prefix. Write `"^npm\\s+run\\s+test:e2e\\b"`. An empty list means
the guard denies nothing. `/ghorc:setup` proposes a list from the `package.json` scripts (root and `app/`) and writes it
only after you confirm (`setup.cjs --apply heavy`). Every script whose name contains test, e2e, full, build, lint or
typecheck becomes `npm run <name>` (`npm test` for `test`), unless `checks.fast` already matches that pattern, so a
project with `test` and `test:full` gets `test:full` proposed even when `npm test` is its fast check. No new keys.

### reactions
- `review_cmd` ([]): the project's review command as an argument list, for example
  `["node", "scripts/review.cjs", "{branch}", "{sha}"]`. The ghorc service (protocol 4.11) runs it once per branch head
  after the branch's session has reported `done` and stayed quiet for a minute. `{branch}` and `{sha}` are replaced only
  as whole arguments; there is no shell, so `.cmd` and `.bat` do not start. It runs in the project root. In a linked
  worktree the service reads `reactions` only from the main checkout's `.claude/ghorc.json` and runs the command in the
  main checkout's root, so a branch cannot change the command. An empty list means no review. The verdict comes as a
  `ghorc fact --kind review` from the project's engine or the lead within 2 hours of exit code 0; the review run itself
  may not send it.

### orders
- `orders` ([]): commands the ghorc service runs for the project on a timer or after events, with no lead (protocol
  4.14), for example `[{"name":"tabs-sweep","cmd":["node","scripts/sweep.mjs"],"every_s":600}]`. Each entry has `name`
  (`[a-z0-9-]{1,40}`, unique), `cmd` (argument list, no shell) and exactly one of `every_s` (at least 60), `at`
  (`"HH:MM"`, local time, once a day) or `on` (a list of `alert_raised`, `session_status`, `report_received`,
  `fact_received`, `run_finished`); `cooldown_s` (60, at least 60) holds back `on`, `timeout_s` (60, at most 600)
  ends a run. Read only from the main checkout's `.claude/ghorc.json`. `ghorc config set orders 0` stops all orders.
  Nothing runs before the lead or the owner says `ghorc orders approve <project>`; an edit of the array or another
  folder for the project stops the orders again (alarm `orders_changed`); a mismatch keeps the command stopped until
  the next approval, even when the file says the approved line again or the service restarts. The service finds
  programs on the machine `PATH` (not the account's), so give a program installed in your profile by its full path. The approval fixes the command line, not
  the script it starts: whoever can edit that script changes what runs.

### flow
- `flow` (absent): the stages of the project's items and the moves between them, as a formula (protocol 4.16; how to
  write one: `docs/v2/engine-guide.md`, section 11). Read only from the main checkout's `.claude/ghorc.json`, strictly:
  an unknown field or word, or a number out of bounds, refuses the whole formula (`ghorc flow check <project>` says
  why); a file with a `flow` is at most 64 KiB. It is approved with the orders (`ghorc orders approve <project>
  --expect <list_hash>`); its commands run without a shell, from the approved list only. In 2.3.0 the flow is a shadow:
  the service starts only the `probes` and writes every decision to the journal (`ghorc flow journal <project>
  [--diff]`); a command with `paid: true` is never started.

### watch
- `watch` (absent): the watch of the flow (protocol 4.18). Every minute the ghorc service looks whether the `lead-*`
  and `talk-*` sessions of the project are there and whether the work moves, and raises alarms; without `watch` nothing
  new fires for the project. Fields, all optional, with their defaults: `grace_s` (180), `flow_stalled_s` (600),
  `main_red_s` (1800), `main_red_2_s` (7200), `merge_waiting_s` (2700), `order_missed_periods` (2), `repeat_s` (900),
  `slo` (`{"<metric>": {"min"?, "max"?, "for_s"?}}`). Read only from the main checkout's `.claude/ghorc.json` and
  counted only as `ghorc orders approve <project>` recorded it: an edit or a removal changes nothing until the next
  approval and raises `orders_changed`. `ghorc watch` shows each rule; `ghorc ack <alert id>` stops the repeats. How to
  write one: `docs/v2/engine-guide.md`, section 12.

### ladder, ladder_max
Not keys of `ghorc.json`: settings of the ghorc service on this machine, set with `ghorc config set NAME VALUE` and
shown by `ghorc config` (protocol 4.8).
- `ladder` (1, 0 to 2): the ladder of silent workers (protocol 4.15), for a worker whose turn ended with no report:
  90 s after the `Stop`, then 3, 6, 12, 24, 48, 60 and 60 minutes apart. 0 off; 1 events only (`ladder_step`, and
  "would type the line" in `service.log`, no key); 2 the service types a line into the worker's pane, and the lead gets
  `silent` when the 4th step is due (about 22 minutes) instead of after 10. With `screen_act 0` or a herdr that is not
  verified, 2 acts as 1.
- `ladder_max` (8, 1 to 24): steps of the ladder for one session; after the last one the alarm
  `ladder_exhausted:<session_id>` rings once (mode 2 only).

### run_reports
Not a key of `ghorc.json`: a setting of the service, as `ladder`.
- `run_reports` (1, 0 or 1): the service reports the end of an attempt with `uses: ["claude"]` or `submit --report` to
  the lead of the project (protocol 4.10). 0 off.

### flow (setting of the service)
Not a key of `ghorc.json`: a setting of the service, as `ladder`.
- `flow` (1, 0 or 1): the flow of the stages (protocol 4.16). 0 off (no probe, no decision); 1 the shadow. `act` comes
  later.

### Check receipts and heavy priority
Not keys of `ghorc.json`: commands of the ghorc service (protocol 4.17, engine guide 11). No setting switches them.
- `ghorc receipt put ... --tests-from-diff` records that a local check of a commit passed or failed;
  `ghorc receipt check ... --base REF [--repo DIR]` answers whether a receipt counts for the commit (exit 0 yes, 1 no,
  2 cannot be judged). `check` and `ghorc receipts` need neither administrator rights nor a running service; `check`
  needs `git` on `PATH`.
- `ghorc receipt policy set --project P --never GLOB ...` names the files a receipt never covers (money, contracts,
  CI, `wf-*`); it is kept by the service, not in the repository, and without it nothing counts.
- Kept 14 days and at most 1000 commits per project, in `<home>\receipts\` (Users may read, only administrators
  write). The home of a reader: `--home`, else `GHORC_HOME`, else `C:\ProgramData\ghorc\<account>`; a CI runner
  under another account passes `--home`.
- Heavy places: `priority: 10` for a check before a merge (merge request, merge candidate), `0` for background work;
  `ghorc submit --wait` runs a check through that queue and exits with its code (engine guide 3).

### readGuard
- `maxRepeat` (3): reads of one file allowed between edits of it, per agent. A file changed by someone else starts a
  new count.
- `maxImageBytes` (2097152): largest image a media role may read.
- `leadNoMedia` (true): a main session started with `GHORC_ROLE=lead` may not read PDFs and images. A plain main session
  (no `GHORC_ROLE`) reads them freely.
- `mediaRoles` (`ghorc:media`, `media`): agent types that may read media. Other subagents are denied.
- `pdfPageBudget` (60): PDF pages per agent. `mediaByteBudget` (8 MiB): image bytes per agent.
- `maxScreenshots` (60): MCP screenshot, snapshot and read_page calls per agent.

### heavyGuard
`requireLeadEnv` (false): when true, heavy commands are also denied unless the process has `GHORC_ROLE=lead`.

`agentsWhenFree` (false): when true and `heavySlots.slots` is above 0, a subagent or worker may start a heavy command while
a slot is free and is denied only when all slots are taken ("heavy-check slots are full", with the holders). False keeps
the rule that only the lead runs heavy checks. With `slots` 0 the key does nothing.

### heavySlots
Limit on heavy checks running at once on the machine. Off by default.
- `slots` (0): 0 = off, 1 to 8. A value above 8 is clipped to 8 with a warning (`heavy-slot.cjs status`, and in the
  text of a hook deny); a negative or non-integer value switches slots off.
- `minFreeRamGb` (0): free RAM needed to take a slot above the first (0 = no check).

The lock is `scripts/heavy-slot.cjs run --label <text> -- <command>`; the heavy-check hook only denies early, when
every slot holds a live claim of another session ([hooks.md](hooks.md#heavy-check-slots-scriptsheavy-slotcjs)).
Call the wrapper from `checks.full`, from the project directory, for example
`"full": "node \"<plugin>/scripts/heavy-slot.cjs\" run --label full -- \"npm run test:full\""` (on Windows `npm` is a `.cmd`: write `npm.cmd` with separate arguments, or one string as here). The claim's session is
`--session`, else `$GHORC_SESSION`, else `$CLAUDE_CODE_SESSION_ID` (set by Claude Code in the shell tools' environment,
equal to the id the hook sees), else `pid-<parent pid>`, so with no setup the lead's own claim is its own.
`--minutes <n>` marks a claim that runs longer than announced in `status` (it is not removed).

### thresholds
Lead context in tokens, enforced by the context guard hook (`scripts/context-guard.cjs`, [hooks.md](hooks.md)).
`ctxPrepare` (235000): the guard adds an "update STATE" line. `ctxWarn` (0 = `ctxHandoff` - 10000): "prepare the
handoff, take no new packages". `ctxHandoff` (265000): handoff mode - no new agent, edits only to `handoff.statePath`
and `handoff.handoffPath`, Stop blocks until STATE is newer than the flag (at most 2 times; skill `ghorc:handoff`).
With `handoff.stickyOnCompact` a compaction starts the same mode too, whatever the token numbers say. Set
autocompact at `ctxHandoff` + 35K or a little above, never at or below `ctxHandoff` (`/ghorc:setup` item `pct`
recommends `ctxHandoff` + 35K as a share of the window, rounded up; 1M window: 30%; on a window smaller than `ctxHandoff` + 35K, for example 200K, set `ctxHandoff` lower by hand), otherwise a compaction
resets the counter before the guard reacts.

### lead
`model` (`opus`) and `effort` (`medium`): used by `/ghorc:handoff` for the candidate and by `/ghorc:setup`. `fable` is the lead model for a major refactor, a migration or many packages in parallel ([models.md](models.md)); the owner may also name it for one shift at a handoff. Effort precedence: env `CLAUDE_CODE_EFFORT_LEVEL` > per-call `effort` > role frontmatter > session; model precedence: `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` > per-call `model` > role frontmatter > `CLAUDE_CODE_SUBAGENT_MODEL`; keep the variables unset and pass `model` and `effort` on every Agent call. Global advice: no top-level `effortLevel` in `~/.claude/settings.json`; per-model medium for the lead model (setup finds its full id in the ctx file of the newest session, so no version is pinned).
`remind` (true): SessionStart reminds a main session to load skill `ghorc:lead`. Workers
(`GHORC_ROLE=worker`) and subagents get no reminder.

### watchdog
The transcript watchdog is off by default. `autostart` (false): when true, SessionStart starts one detached watchdog
per project root (pid file and heartbeat in `<tmp>/ghorc-<user>`). Opt in with `/ghorc:setup` (`--apply watchdog`);
stop it with `node scripts/watchdog.cjs --stop`. `intervalSec` (30): poll period. `rateMiBPerMin` (10): growth alarm.
`warnMiB` (100): size that asks you to check the content. `stopMiB` (250): size alarm if the file still grows.
Alerts go to `<tmp>/ghorc-<user>/alerts-<root hash>.log`; `scripts/ctx.cjs --session <id>` shows unread ones.

### handoff
Standing owner permissions for `/ghorc:handoff`. `allowSendKeysExit` (false): the new lead may close the old lead's
tab (herdr: `/exit` through `herdr pane run`, then `herdr pane close` of the leftover pane; hc: `hc kill` and `hc rm`); `/ghorc:setup` item `leadTabClose` sets it
(`--apply leadTabClose --closer <lead|owner>`). It is off by default because it is a standing permission for one session
to end another, and on hc closing the old lead also kills its children started without `--outlive-parent`.
`candidatePermissionArgs` (`[]`): permission-mode arguments for the candidate;
`[]` starts it with default permissions, `["--permission-mode", "acceptEdits"]` with edits only, `["--permission-mode",
"bypassPermissions"]` without prompts. `readyTimeoutMin` (10): minutes the old lead waits for READY (polled every
60 s). `statePath` and `handoffPath`: the STATE and HANDOFF files. `pushGuard` (false): in handoff mode the hook denies
`herdr agent start` from the lead while a branch named in STATE `in_flight` (`branch: <name>`) is ahead of or missing
on `origin` (`node scripts/unpushed.cjs [--branches a,b]` lists them: local refs, no network, exit 1 when any); no
`in_flight` branch field means nothing is checked (the hook adds a reminder), and neither does a repository without an
`origin` remote or a branch that origin's fetch refspec does not cover. The default branch is never required.
`stickyOnCompact` (false): sticky handoff. A compaction (SessionStart, source `compact`) writes the handoff flag; only
`HANDOFF.md` with `status: SENT` and `old_session_id` equal to the session clears it; Stop blocks the lead once per
turn until then (a repeat block within 60 s passes). A flag caused by a compaction denies and blocks only a session
with `GHORC_ROLE=lead`, or a session without `GHORC_ROLE` whose terminal proves it is a lead: on `hc`
(`hc get <own id>`) the terminal name starts with `capacity.leadNamePrefix` or the terminal has no parent; on `herdr`
(`herdr agent list`) the agent name (the `<name>` of `herdr agent start <name>`, not the tab label; a lead started by hand has none) starts with that prefix as configured (`lead-` matches `lead-next45`, not `leaderboard-ui`). `GHORC_ROLE=worker` is
never a lead, whatever the tab is called. A lookup that fails, is slow (about 1.5 s at most) or finds no backend proves
nothing and the session gets the reminder only; the lookup runs only when `GHORC_ROLE` does not answer. Every other
session (a worker, or one that is not proven) gets a reminder only. Leads started by the owner should still run with
`GHORC_ROLE=lead`. `statePath` and `handoffPath` are resolved from the root of the session's own git worktree (a lead
branch in a linked worktree keeps `HANDOFF.md` there, not in the main checkout); outside a linked worktree that is the
project root, as before. Off or absent: a compaction changes nothing and Stop
behaves as in 0.7.0.

The permission mode of the candidate and of every worker is the owner's choice, asked by `/ghorc:setup` (item
`permissions`, `--apply permissions --mode <bypass|acceptEdits|prompts>`, which writes this key and
`worker.permissionArgs`); until then both are `[]` and an unattended tab stops on each prompt. Under `bypass` the hooks
still deny (verified: a worker's heavy check is denied under `--permission-mode bypassPermissions`), deny rules still
apply, and critical-path removals and `AskUserQuestion` still stop the session. `/ghorc:setup` item `bypassPrompt`
(owner decision, applied only when named, never by `--apply all`) sets `skipDangerousModePermissionPrompt` so the first bypass start does not stop on the one-time
warning. `setup.cjs --check` prints an information line saying whether the project sets the key.

### backend
Kept for good: it acts only as the tie-break of `host.prefer = auto` (see `host` below).
`prefer` (`"hc"`): which terminal backend wins when both are present in a session (`HC_TERMINAL_ID` set and `HERDR_ENV=1`
with a herdr server that answers). `"hc"` is the 0.9.0 behaviour; `"herdr"` makes the `herdr` CLI win. With only one
backend present that one is used whatever the key says, and with `"herdr"` a herdr server that does not answer leaves
`hc`. Any other value fails `check-config.cjs`. `node scripts/backend.cjs` prints the answer.

### host
Experimental (every key of `host`). Which terminal host `worker.cjs` uses ([hosts.md](hosts.md)); none of these keys is fatal: an invalid value falls back
to its default.
- `prefer` (`"auto"`): `auto`, or one of `herdr`, `hc`, `tmux`, `wezterm`, `wtcli`, `wt`, `warp`, `none`. `auto` picks
  only a host whose live check ran (herdr, hc), by the proof that the lead runs inside it; a named host is used even
  when "not run against a live host", and an unusable one is reported, not replaced. `backend.prefer` is read only
  to break a tie between hc and herdr when both verify and this key is `auto`.
- `disabled` (`[]`, experimental): host ids that detection never picks.
- `warpChannel` (`"auto"`, experimental): `auto`, `stable` (`warp://`) or `preview` (`warppreview://`).

### worker
`permissionArgs` (`[]`, stable; the other keys of `worker` are experimental): permission arguments for terminal workers the lead starts; `[]` for default
permissions, `["--permission-mode", "acceptEdits"]` for edits only, `["--permission-mode", "bypassPermissions"]` for no
prompts; an array of strings, validated by `check-config.cjs`. Same notes as `handoff.candidatePermissionArgs`; only
`setup.cjs --apply permissions --mode <m>` writes it (both keys, the owner's answer). The tabs guard checks that every
worker start carries it. With `isolation.workerProfile` on it must be `[]` (the profile sets the permission mode and
the start carries the profile words instead; [isolation.md](isolation.md#worker-profile)).

- `fileModeEnd` (`"exit"`, experimental): what a worker on a file-mode host (`wt`, Warp) does after it finished: `exit` ends its
  session and the tab closes; `stay` leaves the tab open and `worker.cjs close` tells you to close it.
- `startTimeoutS` (`90`, 30 to 600, experimental): seconds after which a worker that sent no hook is `never_started` (Warp adds 60).
- `window` (`""`, experimental): the Windows Terminal window name for `wt`; empty means `ghorc-<hash>`; a `;` is refused.

### isolation
Opt-in limits for subagents and tab workers; every key is optional and the shipped behaviour is that of 0.11.5. Full
description, start lines and refusal texts: [isolation.md](isolation.md). `/ghorc:setup` items `confine`
(`--apply confine --confine <on|off>`) and `workerProfile` (`--apply workerProfile --profile <on|off>`) write
`subagents` and `workerProfile`; they are owner decisions that `--apply all` never picks. A problem in this object is
a fatal config error.
- `subagents` (`"off"`): `"on"` confines a subagent's tool calls to the project ([isolation.md](isolation.md#subagent-confinement)).
  Fail-closed while on: an internal error or an invalid config refuses the call, and every value except absent,
  `"off"`, `false` and `null` counts as on (so `true` or `"maybe"` confine, and are fatal config errors). A config that
  exists but cannot be read confines too. A session that has seen the key on keeps confining when the file is later
  deleted or the key set to `"off"` (a new session reads the file again). A profiled worker session is confined whatever
  this key says. Fatal: `isolation.subagents: expected "off" or "on", got <v>`.
- `extraDirs` (`[]`): absolute directories a confined subagent may also read and write. Fatal:
  `isolation.extraDirs[<i>]: not an absolute path`.
- `allowTools` (`[]`): regexes of tool names a confined subagent may use besides the built-in list. Each pattern is
  anchored: it must match the whole tool name, so `mcp__docs__` admits only a tool of exactly that name and
  `mcp__docs__.*` admits every tool of the server (a behaviour change for a partial pattern written earlier). Fatal:
  `isolation.allowTools[<i>]: <RegExp error message>`.
- `commands`: the commands a confined subagent and a profiled worker may run. Default: `git status`, `git diff`,
  `git log`, `git show`, `git add`, `git commit`, `git restore`, `git mv`, `git rm`, `git rev-parse`, `git ls-files`,
  `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `pdftotext`, `pdftoppm`, `hc send` (20 entries; `rg`, `sort`, `uniq`,
  `git grep` and `git -c` are not on it). A project list replaces the default; `checks.fast`, when it is a non-empty
  string, is added split into its segments at `&&`, `||`, `;`, `|` and line breaks (`npm test && npm run lint` adds
  both), and the same list is the allow list of a profiled worker's settings file, one `Bash(<entry>:*)` rule per entry
  (a `checks.fast` that gives no usable segment adds no rule, and `worker-profile.cjs --args` and `--status` print a
  note; list its commands here). Each entry allows every argument of that program.
  The list keeps
  a worker or subagent from reaching for other programs; it is not a barrier against one that deliberately uses an
  allowed program to run code (the test command, git hooks, an option such as `--output`). Fatal:
  `isolation.commands[<i>]: must be a non-empty command without ( ) or a line break`.
- `workerProfile` (`false`): `true` makes every worker tab start carry the profile words that
  `node "<plugin>/scripts/worker-profile.cjs" --args` prints, and refuses starts until the pre-start check
  (`--canary`: two Haiku sessions, one per layer; two live runs cost 0.004839 and 0.004418 USD) has passed
  ([isolation.md](isolation.md#pre-start-check)); the verdict also depends on the content of the project's
  `.claude/settings.json`, and a verdict stored by an older ghorc reads as stale once. A worker start must run `claude`
  (or the checked path), carry the profile's environment words only, be the first command of its call and start in a
  directory inside the project (the `--cwd` of `hc run` is judged like that of `herdr tab create`; a start directory other
  than the project root must hold a `.claude/settings.json` with the same content as the root's). It also
  refuses starts while the project's `.claude/settings.json` holds keys that widen the profile (`permissions.allow`, an
  any `env` entry except a short list of harmless names (`LANG`, `LC_*`, `TZ`, `TERM`, `NODE_ENV`, `CI` and the like; the
  list is in [isolation.md](isolation.md#worker-profile)); move those keys to `.claude/settings.local.json` before a
  profiled worker starts, and know that the worker does not get them). Costs on the hooks
  (measured, Windows): [hooks.md](hooks.md). Fatal while `worker.permissionArgs` is not
  `[]`: `isolation.workerProfile: worker.permissionArgs must be [] while the worker profile is on (the profile sets the
  permission mode)`.
- `workerTools` (`["Read","Glob","Grep","Edit","Write","Bash"]`): the tools of a profiled worker (`--tools`). Fatal:
  `isolation.workerTools: must name at least one tool`; `isolation.workerTools[<i>]: not a tool name (letters only)`.
- `envScrub` (`false`): `true` adds `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` to the worker's environment words. On Claude
  Code 2.1.332 that variable makes the session start in `default` mode instead of `dontAsk`, so the pre-start check
  refuses it (`permission mode is default, not dontAsk`). With `false` the profile removes only the `dropEnv` names;
  other credentials in the lead's environment reach a worker's commands unless named there.
- `dropEnv` (the four GitHub token names `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`):
  variables removed from a profiled worker's environment. Fatal: `isolation.dropEnv[<i>]: not an environment variable name`.
- `sandbox` (`"auto"`): `"auto"` adds the Claude Code sandbox block to a profiled worker's settings on Linux and WSL2,
  `"off"` never. Fatal: `isolation.sandbox: expected "auto" or "off", got <v>`.
- `allowedDomains` (`[]`): domains the sandbox may reach (none by default). Fatal:
  `isolation.allowedDomains[<i>]: not a domain name`.
- `denyRead` (`~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.claude`, `~/.git-credentials`, `~/.netrc`, `~/.docker`): paths the
  sandbox hides. Fatal: `isolation.denyRead[<i>]: must be a non-empty path`.

Worker clones ([isolation.md](isolation.md#worker-clones)): seven more keys. `/ghorc:setup` item `clone`
(`--apply clone --clone <on|off>`) writes `clone`; it is an owner decision that `--apply all` never picks, and
it needs the profile on first (`clone needs the worker profile: switch on item workerProfile first`).
- `clone` (`false`): `true` makes a worker whose role is in `cloneRoles` work in a clone of the project that
  `node "<plugin>/scripts/clone.cjs" prepare` makes, and switches on the clone side of the tabs guard. Only the value
  `true` counts as on. Fatal: `isolation.clone: needs isolation.workerProfile true (without the profile a worker in a
  clone can still read and write the real checkout)`.
- `cloneRoles` (`["implementer", "reviewer", "reviewer-critical", "scout"]`): the worker kinds that work in a clone;
  the allowed names are `implementer`, `reviewer`, `reviewer-critical`, `scout`, `consult`, `media`, `log-reader`
  (`integrator` and `release` are not on the list of allowed names). Fatal:
  `isolation.cloneRoles[<i>]: <v> cannot work in a clone (allowed: implementer, reviewer, reviewer-critical, scout, consult, media, log-reader)`.
- `cloneSeed` (`[]`): relative paths inside the project that `prepare` copies into a new clone when git ignores them
  (dependencies, build caches); links inside a seed are skipped. A seed that git does not ignore in the checkout is
  refused (`clone: seed <p> is not ignored by git in this checkout; ...`), and so is a seed that is a link or passes
  through one (`clone: seed <s> is refused: <why>.`, text C-30 in [isolation.md](isolation.md#the-texts-of-clonecjs)).
  Fatal:
  `isolation.cloneSeed[<i>]: must be a relative path inside the project without ".." or ".git"`, and, for a form that
  `prepare` would always refuse (`.`, an empty component as in `a//b`, a leading `./` or a trailing `/` with nothing else,
  a name that cannot be checked out everywhere such as `GIT~1`, `con`, `x.` or `a:b`, a name that is `.git` with
  trailing dots), `isolation.cloneSeed[<i>]: prepare would refuse this seed: <why>`, where `<why>` is the reason of C-30
  (for example `it has the component .`).
- `cloneSensitive` (`[]`): globs (relative, `/` or `\` separated) of paths that `take` never copies, besides the
  built-in lists of [isolation.md](isolation.md#what-take-does-not-copy); a match is listed as
  `sensitive (isolation.cloneSensitive)`. An entry is normalised first: a leading `/` or `./` and a trailing `/` are
  dropped, so `secrets`, `secrets/`, `/secrets/**` and `./secrets` all cover the directory `secrets` and everything under
  it. An entry without `*` or `?` also matches every path under what it names; an entry without `/` matches a file or
  directory name anywhere. Fatal:
  `isolation.cloneSensitive[<i>]: must be a non-empty relative glob without ".."`, and, for an entry that is nothing but
  slashes (`/`, `./`), `isolation.cloneSensitive[<i>]: matches nothing: it is empty once a leading "/" or "./" and a
  trailing "/" are dropped`.
- `cloneMaxFileMb` (`10`, 1 to 1024), `cloneMaxTotalMb` (`200`, 1 to 10240), `cloneMaxFiles` (`2000`, a whole number
  from 1 to 100000): per file, in total and in count, for what one `take` copies. A file over the first is listed as
  not taken (`too large (...)`); the other two refuse the whole take. Fatal: `isolation.<key>: expected a [whole ]number
  from 1 to <hi>, got <v>`. A value that is not a number is not flagged by the check, and the default applies.

### unattended
Opt-in unattended runner (`node scripts/unattended.cjs run`); off by default, and with the object absent nothing runs and
no hook reads it. What it does, what it never does and what you trust when you switch it on: [unattended.md](unattended.md).
There is no setup item: you switch it on in the file. A wrong type is reported as `unattended.<key>: expected <type>,
got <type>`; every problem below is fatal (the runner refuses with `unattended: .claude/ghorc.json is invalid (...)`).
`<v>` is the value as given (a string is printed in quotes).

| key | default | allowed | problem for a wrong value |
|---|---|---|---|
| `enabled` | `false` | boolean. `true` needs `isolation.workerProfile` and `isolation.clone` true and `implementer` in `isolation.cloneRoles` (the default list has it) | `unattended.enabled: needs isolation.workerProfile and isolation.clone true and implementer in isolation.cloneRoles (an unattended worker runs only with the worker profile and in a clone)` |
| `base` | `"HEAD"` | a revision name: not empty, no white space, not starting with `-`. The start of a task without `from` | `unattended.base: expected a revision name without spaces, not starting with "-", got <v>` |
| `implementerModel` | `"sonnet"` | a model name: letters, digits, `.`, `-`, `[`, `]`; not starting with `-` | `unattended.implementerModel: expected a model name (letters, digits, ".", "-", "[", "]"), got <v>` |
| `reviewerModel` | `"opus"` | the same; must not be the same model as `implementerModel`, over the merged values. Same model means equal after the case, a bracket suffix (`[1m]`), a provider prefix (`anthropic.`, `us.anthropic.`), `-v1:0`, a date (`-20261001`, `@20261001`) and `-latest` are removed and `5.5` is read as `5-5`; a resource path or ARN is first cut to its last segment; an alias (`sonnet`, `opus`, `opusplan`) is the same as an id that holds its word (`claude-sonnet-<version>`); when in doubt the two count as the same | `unattended.reviewerModel: expected a model name (letters, digits, ".", "-", "[", "]"), got <v>` and `unattended.reviewerModel: must differ from unattended.implementerModel (the reviewer runs on another model)` |
| `maxTasksPerRun` | `5` | whole number 1 to 50 | `unattended.maxTasksPerRun: expected a whole number from 1 to 50, got <v>` |
| `maxRunMinutes` | `240` | whole number 10 to 1440 | `unattended.maxRunMinutes: expected a whole number from 10 to 1440, got <v>` |
| `sessionMinutes` | `45` | whole number 5 to 240 (one implementer session) | `unattended.sessionMinutes: expected a whole number from 5 to 240, got <v>` |
| `reviewMinutes` | `15` | whole number 2 to 120 | `unattended.reviewMinutes: expected a whole number from 2 to 120, got <v>` |
| `checkMinutes` | `15` | whole number 1 to 120 (the fast check) | `unattended.checkMinutes: expected a whole number from 1 to 120, got <v>` |
| `maxTurns` | `80` | whole number 5 to 500 (implementer) | `unattended.maxTurns: expected a whole number from 5 to 500, got <v>` |
| `reviewMaxTurns` | `40` | whole number 3 to 200 | `unattended.reviewMaxTurns: expected a whole number from 3 to 200, got <v>` |
| `taskBudgetUsd` | `10` | number 0.1 to 1000 (all sessions of one task) | `unattended.taskBudgetUsd: expected a number from 0.1 to 1000, got <v>` |
| `runBudgetUsd` | `30` | number 0.1 to 10000 (the whole run, the pre-start rerun included) | `unattended.runBudgetUsd: expected a number from 0.1 to 10000, got <v>` |
| `fixRounds` | `1` | whole number 0 to 2 (`0` sends every finding to you) | `unattended.fixRounds: expected a whole number from 0 to 2, got <v>` |
| `reviewMaxDiffLines` | `4000` | whole number 100 to 50000 (a larger diff ends the task `waiting`) | `unattended.reviewMaxDiffLines: expected a whole number from 100 to 50000, got <v>` |
| `pauseMinutes` | `60` | whole number 5 to 1440 (the pause when no reset time is known, and after a session without a result) | `unattended.pauseMinutes: expected a whole number from 5 to 1440, got <v>` |
| `autoMerge` | `false` | boolean. `true` needs `mergeInto` | `unattended.autoMerge: needs unattended.mergeInto (the local branch to merge into)` |
| `mergeInto` | `""` | a local branch name: no white space, not starting with `-`, not `HEAD`, no `..`, and none of the other shapes git refuses in a branch name. At merge time it must also be spelled exactly like an existing branch and not be a symbolic ref (otherwise G-1 skips the merge, see [unattended.md](unattended.md#the-merge-gate-and-the-automatic-merge)) | `unattended.mergeInto: expected a local branch name (no spaces, not starting with "-", not HEAD, no ".."), got <v>` |

The budgets and bounds are applied as [unattended.md](unattended.md#limits-and-cost) describes. `check-config.cjs` prints an
unknown key (for example a typo) as `unknown key: unattended.<name>`; that one is not fatal.

### tabs
The tabs guard (`scripts/tabs-guard.cjs`, [hooks.md](hooks.md)) for the lead's terminal tabs on hc or herdr.
`enabled` (true): off, the guard neither denies nor reports. `maxWorkers` (3, 1..20): agent tabs allowed at once
(long-lived `full`, `runner`, `train` tabs do not count); a start beyond it is denied. `idleMin` (10): minutes idle
without a result line before a worker is reported STALLED. `overtimeMin` (45): minutes of runtime before it is reported
OVERTIME (the stop-loss of an agent). `stopBlock` (true): Stop is blocked once while a worker is BLOCKED or FINISHED but
still open. `notify` (true): on herdr, a worker turning BLOCKED shows a herdr notification once. `devCommands` (array of regex
strings; default list in `scripts/lib/defaults.json`; each must compile, `[]` turns the rule off): dev servers and watchers
(`npm run dev|start|serve|watch`, `vite`, `next dev`, `docker compose up` without `-d`, `tsc --watch`, `flask run`, ...) are denied in
every session on hc and herdr unless started in a `<pkg>-runner` tab; one-shot commands (`npm run build`, `npm test`, `vite build`,
`docker compose up -d`) are not matched; a pattern that does not compile is dropped and reported by `check-config.cjs`. On herdr the
lead's tab commands stay in its own workspace (the prefix of `HERDR_PANE_ID`): `herdr tab create` needs `--workspace` of the own workspace
(the exact `$HERDR_WORKSPACE_ID` or its id) and `--no-focus`, and the lead may not create, close or start in another workspace. The whole guard
acts only in a project that has `.claude/ghorc.json`. The naming, model,
effort and permission rules it enforces are in skill `ghorc:lead`, section "Tabs".

### review
Experimental until `/ghorc:mr-review` has run against a real code host.
`maxFixRounds` (2): fix rounds per package before the lead stops resending the implementer. After that comes a cheap
closure check (closed or not closed with evidence per finding, plus a scan of the fix diff for new P0/P1), not a full
re-review. P0/P1 still open after the last round: the package is blocked and the lead narrows the task.

`enabled` (true): `/ghorc:mr-review` may run in this project ([review.md](review.md)); only an explicit `false` stops
it (an unset key means on since 1.1.0), and without a project file it is always available. `level` (`""`): the review
depth, one of `low`, `medium`, `high`, `xhigh`, `max`; empty falls through to the next source. The depth is an
argument to the finders and never a tab's `--effort`. Precedence, first match wins: the `[level]` argument of the
command; `review.level`; the user key `repos.<origin>`; the plugin option `reviewLevel`; then `medium`. The review skill
reads all of them with one call of `scripts/review-settings.cjs`. An unknown word at any layer is ignored with one
warning. `verify` (`each`): how `/ghorc:mr-review` checks findings; `each` runs one verifier per finder report,
`p0p1` runs one verifier for all P0 and P1 findings together, or none without such findings, which costs less
([review.md](review.md)). Any other value is a warning and works as `each`. A wrong `enabled`, `level` or `verify` is reported by `check-config.cjs` but is not
fatal; a wrong `maxFixRounds` still is. `/ghorc:status` shows `review: <enabled|disabled> (level <word|none>, <source>)`
with the source `project`, `user` or `default`. Status cannot read plugin options, so its line leaves out the
`userConfig` layer (a depth set only there shows as `default`); it never shows `argument`. The review skill reads it.

### project
Experimental (every key of `project`). `host` (`auto`): `auto`, `gitlab` or `github`; `auto` reads the `origin` remote. `repo` (`""`): the repository path
when `origin` does not identify it. A wrong `host` or `repo`, or a `project` that is not an object, is reported
but is not fatal. The keys below belong to the ticket pipeline ([ticket.md](ticket.md)); a wrong value of any
of them is fatal, like a wrong `ticket` key.
- `baseBranch` (`""`): the branch a ticket branch starts from and its request targets. Empty means the default branch
  of the repository is detected.
- `mrTemplate` (`""`): a path, relative to the project, of the description template for the request. Empty means none.
- `branchPattern` (`{author}/{id}-{slug}`): the branch name of a ticket. It must contain `{slug}`. An empty token
  drops its separator, so with no `author` the name is `<id>-<slug>`. The name must pass
  `git check-ref-format --branch`.
- `commitLanguage` (`en`): two letters, the language of commit messages.

The per-user prefix for `{author}` is the key `authorPrefix` in `~/.ghorc/user.json`. It is never read from the project
file, so a shared repository does not carry one person's name.

The user key `repos.<origin>` in `~/.ghorc/user.json` gives a depth to a repository without a project file.
`<origin>` is the `origin` URL lower-cased, without scheme, credentials and `.git`, in the form `host/path`.
The review skill writes it when it asks for the depth and you answer. A secret-shaped origin is refused and never
echoed.

### ticket
Experimental until it has run against a real tracker.
The ticket pipeline `/ghorc:ticket` ([ticket.md](ticket.md)). `enabled` (false): the skill and `scripts/ticket.cjs`
work in this project only when it is true; the features screen of `/ghorc:setup` offers the box, unchecked. `dir`
(`.claude/ghorc-tickets`): where each ticket keeps `spec.md`, `plan.md`, `tasks.md`, `analysis.md`, `review.md` and
`status.json`. It must be relative, contain no `..` and not lie under `.claude/ghorc-out`. A wrong `enabled` or `dir`
is fatal. `small` (false): allows `--size small`, the short path without written spec and gates for up to 3 changed
files outside `criticalPaths` ([ticket.md](ticket.md#small-tickets)); the script checks that boundary before Review.
Setup adds `dir` and `.claude/ghorc-profile.md` to `.git/info/exclude`.

### criticalPaths
Critical areas of the project (money, contracts, policy, hooks). Edits there go to `ghorc:reviewer-critical`.
Example: `["src/billing/**", "POLICY.md"]`. The unattended merge gate ([unattended.md](unattended.md#the-merge-gate-and-the-automatic-merge))
reads the entries as follows: backslashes become `/`, a leading `./` or `/` is dropped, and an entry with a trailing `/` or
without `*` and `?` covers everything under it (`src/auth`, `src/auth/` and `/src/auth/**` are the same). A changed path
is critical when an entry matches the path itself or any directory above it, so `src/auth/*`, `src/auth*` and `**/auth`
all stop a change of `src/auth/sub/login.js`, while `src/*/login.js` does not. An entry that is empty after that, is `.`,
holds a `..`, `.` or empty component, has a drive letter, starts with `//`, holds one of the characters
`[ ] { } ( ) | , # " '`, or starts with `!` or `~` is reported by `check-config.cjs` as
`criticalPaths[<i>]: <entry as JSON> can match no path (it is empty after cleaning, holds "..", "." or an empty path component, is an absolute path or has a drive letter, holds one of the characters [ ] { } ( ) | , # " ', or starts with "!" or "~"); write a path or a glob below the project`
and is fatal. A file whose real name holds one of these characters, such as `src/pages/[id].js`, is written with `?` in
place of each: `src/pages/?id?.js`.

Project roles: if the project has `.claude/agents/*.md`, `setup --check` lists them on the `claudemd` item and
`--apply claudemd` appends a table of them (name, model / effort from the frontmatter, first sentence of the
description) under the roles table of the CLAUDE.md section. Those roles take precedence over the `ghorc:*` roles for
the same purpose; the lead launches them by name with explicit `model` and `effort`, and the critical reviewer may be
the project's own role at opus / medium (fable / medium on work implemented by Opus). Without `.claude/agents/` nothing changes.

### agentGuard
`enabled` (true): the agent guard ([hooks.md](hooks.md#agent-guardcjs)) denies the lead the built-in `Explore`, `Plan` and
`general-purpose` agents and any Agent call without `model`. `false` turns it off.

### agentGuard
`enabled` (true): the agent guard ([hooks.md](hooks.md#agent-guardcjs)) denies the lead the built-in `Explore`, `Plan` and
`general-purpose` agents and any Agent call without `model`. `false` turns it off.

### capacity
The capacity guard (`scripts/capacity-guard.cjs`, [hooks.md](hooks.md#capacity-guardcjs)) keeps an idle lead working.
Off by default. `enabled` (false): switch the hook on. `agents` (3): the ceiling; Stop demands more work while the
lead has fewer running agents (subagents, teammates and terminal workers of `hc` or `herdr`). `cpuStartPct` (60): demand work only while
the average CPU is below it. `minFreeRamGb` (4): and free RAM is at least this. `weeklyCapPct` (0 = off): at this
share of the weekly limit no new agents are demanded. `agentsOverPace` (0 = off): while the weekly use is above
`weeklyCapPct` times the elapsed share of the week, demand work only below this many agents. `weeklyAgentsStepPct`
(0 = off): from this share of the weekly limit the agent limit is at most `agentsOverPace` (needs `agentsOverPace` > 0).
`weeklyNoNewPct` (0 = off): from this share the prompt line says to start no new packages and only finish and merge
what is in flight, and Stop no longer raises the "machine underloaded" block. Both steps act only on fresh data (not
on a stale value, see [hooks.md](hooks.md#capacity-guardcjs)). Each is 0..100 and, when non-zero, they must climb:
`weeklyAgentsStepPct` <= `weeklyNoNewPct` <= `weeklyCapPct`; a violation is a config error. `idleMarker` (`Idle:`):
a line starting with it and a reason lets the turn end. `leadNamePrefix` (`lead-`): herdr panes and hc terminals with this name
prefix are lead sessions and are not counted as workers (empty: none excluded). `interlocutorNamePrefix` (`talk-`): the name prefix of
the tab of a second session of the owner (`GHORC_ROLE=interlocutor`). The tabs guard lets a lead open such a tab (`herdr tab create --label talk-<x>
--env GHORC_ROLE=interlocutor ...`), and neither the tabs guard nor the capacity count treats it as a worker: it takes no slot of
`tabs.maxWorkers` or `capacity.agents` and is never flagged. An empty value turns it off: no interlocutor tab can be opened, and a `talk-*` tab is a bad name like any other.

### git
The git guard (`scripts/git-guard.cjs`, [hooks.md](hooks.md#git-guardcjs)). Off by default; `/ghorc:setup` item
`gitGuard` switches it on. `guard` (false): deny, in every session, `--no-verify` (and `git commit -n`), force push and
`+refspec`, push to a protected branch, push without an explicit remote and branch, and writing `core.hooksPath` or
`alias.*` (`git config`, `git -c`). `protectedBranches` (`["main", "master"]`): the branch names no push may land on,
compared without case; each a non-empty string; `[]` protects none (the other rules stay).

### ciRetry
The CI retry guard (`scripts/ci-retry-guard.cjs`, [hooks.md](hooks.md#ci-retry-guardcjs)). Off by default;
`/ghorc:setup` item `ciRetry` switches it on. `enabled` (false): count CI restarts (`glab ci retry|run|trigger`,
`gh run rerun`, `gh workflow run`, the REST retry endpoints and MCP retry tools) in
`<project root>/.claude/ghorc-out/ci-retry-ledger.jsonl`. `freeRetries` (1, 0..100): restarts in the window allowed
without a reason. `hardCap` (3, 1..100, not below `freeRetries`): from this many restarts in the window every restart
is denied (report to the owner). `windowHours` (24, above 0 and at most 720): the rolling window. Between the two a
restart needs `<project root>/.claude/ghorc-out/ci-retry-reason.md` written within 30 minutes and after the last
restart. The ledger is not protected from edits.

### methods
The decision methods and the red-team critic that ship with ghorc: the skill `ghorc:methodology-driven-thinking`, `/ghorc:method`,
and the agents `ghorc:red-team-critic` and `ghorc:evidence-scout` with their report check
([hooks.md](hooks.md#report-checkcjs)). `enabled` (true): they are on. `false`: the skill stops at its first step (it reads `.claude/ghorc.json` in the project root with the Read tool, no
shell command, stops on `false` and points to `/ghorc:setup`; a missing or unreadable file, or any other value, means it
goes on) and the report check does nothing in this project. A `/ghorc:method` call is an explicit request and runs
anyway. The two agents stay callable, and the skill listing still shows the skill; to remove them altogether disable the
plugin. `node scripts/check-config.cjs --get methods.enabled` prints the merged value (`true`, `false` or `no-project`)
for scripts. Without a `.claude/ghorc.json` the methods are on and `--get` prints `no-project`. `/ghorc:setup` item `features`
asks the question once and writes the key (`setup.cjs --interview features`); `--apply all` never does. A wrong type under
`methods` is reported by `check-config.cjs` but is not fatal. In a linked worktree without its own
`.claude/ghorc.json` the hook uses the main checkout's file, while the skill reads the file of the directory it runs in.

### commentTone
The comment guard (`scripts/comment-guard.cjs`, [hooks.md](hooks.md#comment-guardcjs), [tone.md](tone.md)). Off by
default; the box "comment-tone guard" of the `/ghorc:setup` item `features` writes both keys. `enabled` (false):
this project asks for the guard. `mode` (`""`): `observe` (allow and log the rule ids) or `enforce` (deny a comment
that breaks a rule); nothing else is valid, and `off` is not (a project cannot switch the guard off, it can only
raise). `mode` counts only while `enabled` is `true`; `enabled: true` with an empty mode contributes nothing. A
project can only raise the mode of the user: the guard acts on the stricter of the project mode and the user key
`commentGuard`, in the order `off` < `observe` < `enforce`. "Only raise" is true of the ghorc project file: the
environment variable can also come from the `env` block of a project's Claude Code settings file, which can switch the
guard off (`/ghorc:status` then shows `off (env)`). A wrong value under `commentTone` is reported by
`check-config.cjs` but is not fatal.

The user key `commentGuard` lives in `~/.ghorc/user.json` (`off`, `observe` or `enforce`, a JSON string; unset counts
as `off`; a value in another case, or with spaces around it, is unknown and status warns):
`echo '"enforce"' | node scripts/user-prefs.cjs set commentGuard -`. It applies in every project, with or without a
`.claude/ghorc.json`. The environment variable `GHORC_COMMENT_GUARD=off` beats both.

## Environment variables
The ghorc Windows service reads no environment variable for its state directory or pipe (only `--home` and `--pipe` of
its task); `GHORC_PIPE` is read by clients of the service only. `ghorc receipt check` and `ghorc receipts` also read
`GHORC_HOME` as the state directory of the service (without `--home`). The variables below are for the plugin's hooks
and scripts.

- `GHORC_ROLE`: optional. Empty on a main session means `lead` for most hooks; the sticky handoff block treats a roleless session as a lead only when its terminal proves it (see `stickyOnCompact`). `worker` marks a terminal worker (no lead reminder, heavy
  commands denied, reminder-only context guard). For a herdr tab set it with `herdr tab create --env GHORC_ROLE=worker`,
  not before `herdr agent start` (it would not reach the session); with `hc run` (no `--env`) put `env GHORC_ROLE=worker`
  in front of the program. `lead` switches on the strict mode (`leadNoMedia`, `heavyGuard.requireLeadEnv`) and is the sure way to make a session a lead for
  `handoff.stickyOnCompact`. `interlocutor` marks a second session of the owner: a worker for every hook, except that
  one `herdr pane run|send-keys|send-text` command is allowed to it ([hooks.md](hooks.md#heavy-check-guardcjs)). A lead opens its tab with a name that starts with `capacity.interlocutorNamePrefix` (see [with-herdr.md](with-herdr.md)). The
  value is trimmed and lowercased (`Worker` is `worker`).
- `GHORC_ROLE`, `GHORC_WORKER_UUID`, `GHORC_TMP`: `worker.cjs spawn` sets them for the worker (role, its
  registration, the lead's tmp directory so its hooks write into the same `<tmp>/workers/`); not set by hand.
- `GHORC_HERDR_BIN`, `GHORC_HC_BIN`, `GHORC_TMUX_BIN`, `GHORC_WEZTERM_BIN`, `GHORC_WTCLI_BIN`, `GHORC_WT_BIN`,
  `GHORC_WARP_OPEN_BIN`: a program, or a JSON array `[program, args...]`, used instead of the host CLI (tests use
  fakes).
  `GHORC_TOOL_TIMEOUT_MS` replaces every host-call timeout.
- `GHORC_TMP`: overrides the state directory `<tmp>/ghorc-<user>`. With the worker profile its path (and the plugin's)
  must have no space or quote. A group-writable directory of yours is set to 0700; one that is a link or belongs to
  another user gets no logs.
- `GHORC_CLONE_GIT_TIMEOUT_MS` (default 600000): the time limit of every git call of `clone.cjs`, in milliseconds
  ([isolation.md](isolation.md#worker-clones)). Worker clones live in `<tmp>/ghorc-<user>/clones-<hash>/`, so
  `GHORC_TMP` moves them too; on Linux set it to a persistent directory when `/tmp` is emptied at boot.
- `GHORC_CLAUDE_BIN`, `GHORC_CANARY_TIMEOUT_MS` (default 300000): seams of the pre-start check
  ([isolation.md](isolation.md#pre-start-check)); with `GHORC_CLAUDE_BIN` set the verdict is about that program.
- `GHORC_PROFILE=1` and `GHORC_OUTBOX=<outbox>`: set by the profile's start words (`hc env:` / `herdr env:` of
  `worker-profile.cjs --args`), not by hand. With `GHORC_ROLE=worker` they make the context hook confine every call of
  that session and add the outbox as a writable place ([isolation.md](isolation.md#worker-profile)).
- `GHORC_NO_AUTOSTART=1`: SessionStart never starts the watchdog.
- `GHORC_OWNER=1`: marks the owner of the machine; only then does the setup item `denylist` ask for `~/.ghorc/denylist.txt`
  and `userPrefs` warn about a missing `publicRemotes` ([features.md](features.md#governance-0160)).
- `GHORC_COMMENT_GUARD=off`: switches the comment guard off, whatever the user file and the project file say (any
  case). Any other non-empty value is invalid: the guard is off and `/ghorc:status` warns. It is read when the client
  starts ([tone.md](tone.md#modes)).
- `GHORC_DENYLIST_FILE=<path>`: replaces `~/.ghorc/denylist.txt` for `check-public.cjs` and the setup item `denylist`.
- `GHORC_USER_FILE=<path>`: replaces `~/.ghorc/user.json` for `user-prefs.cjs`, the setup items and the comment guard.
- `GHORC_CHECK_VERBOSE=1`: the pre-push hook of `check-public.cjs` prints how many commits a push held (default: silent).
- `GHORC_DENYLIST=<text>`: the denylist as text, for CI only. `check-public.cjs --ci` uses it when it is set (it then
  also scans the tracked files for the terms); the workflow does not set it yet.
- `GHORC_HOME=<dir>`: replaces the home directory, as it does for setup (tests set it to a temporary directory). For
  `ghorc receipt check` it names the state directory of the service instead: with it set for the scripts, pass `--home`.
- `GHORC_CAPACITY_CPU_PCT`, `GHORC_CAPACITY_FREE_GB`, `GHORC_CAPACITY_HERDR_JSON`, `GHORC_CAPACITY_HC_JSON`, `GHORC_HC_BIN`, `GHORC_HERDR_BIN`, `GHORC_CAPACITY_LEDGER`,
  `GHORC_CAPACITY_SAMPLE_MS`: test seams of the capacity guard ([hooks.md](hooks.md#capacity-guardcjs)).
- `GHORC_SESSION`: the session id `heavy-slot.cjs run` writes into its claim (also read by `ctx.cjs`); without it
  `CLAUDE_CODE_SESSION_ID` is used.
- `GHORC_SLOT_STALE_MS` (120000), `GHORC_SLOT_HEARTBEAT_MS` (15000), `GHORC_SLOT_LOCK_WAIT_MS` (2000),
  `GHORC_TEST_FREE_RAM_GB`: for tests of the slots.

## Denial log
Every deny from the read, heavy-check, tabs, git, CI retry and comment guards appends
`<iso time> <session8> <hook> <reason>` to
`<tmp>/ghorc-<user>/denials.log` (7 days are kept). `/ghorc:status` shows the last 5 lines and the counts per hook.
