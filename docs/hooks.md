# Hooks, status line, watchdog and scripts

ghorc registers thirteen hook scripts (the call ledger has three entries and the comment guard two; the git, CI retry
and comment guards are opt-in) in `hooks/hooks.json`. They are plain Node.js, make no network calls and never
rewrite a command or a file: a PreToolUse hook either stays silent (the call proceeds) or prints a deny decision with a
reason. Every deny is also appended to the denial log (below), except the one of `report-check.cjs`: its reason would
copy a string of the report into a shared log.

**Only in projects that opted in** (two exceptions, `report-check.cjs` and `comment-guard.cjs`, see their sections).
ghorc is installed at user
scope, so its hooks run in every project. They act only
where `.claude/ghorc.json` exists (found from the cwd, its ancestors or the main repository root of a linked worktree;
an unreadable file still counts). Without one every hook is silent: nothing is denied, blocked, reminded or written
(no ledger, no watchdog, no ctx files), and the status line shows its line but writes no ctx file for it. `/ghorc:setup` (item `config`) opts a project in.

**Who is a subagent.** A hook input with `agent_id` is a subagent; a call without it counts as the main session.
`GHORC_ROLE=worker` (a worker session, or a registered worker) counts as a subagent for the heavy guard. `GHORC_ROLE` is
optional for the lead; `GHORC_ROLE=lead` only switches on the strict mode (`readGuard.leadNoMedia`,
`heavyGuard.requireLeadEnv`).

**The interlocutor.** `GHORC_ROLE=interlocutor` marks a second session of the owner that talks to the lead through its
terminal pane. Every hook treats it as a worker (never a lead). The one difference is in the heavy guard
([below](#heavy-check-guardcjs)). The owner sets the variable when starting the session by hand, for example
`herdr tab create --env GHORC_ROLE=interlocutor ...`. A lead may also open the tab itself, but only in the form
the tabs guard allows ([below](#tabs-guardcjs)): a name that starts with `capacity.interlocutorNamePrefix` (default
`talk-`) and `GHORC_ROLE=interlocutor` on the tab. The tab is not a worker for the tabs guard: it is not counted in
`tabs.maxWorkers`, never flagged and never closed by a clean-up. A registered worker stays a worker whatever the
variable says. With `isolation.workerProfile` a `talk-*` tab starts without the worker profile, but every hook still
treats it as a worker. `herdr agent start` does not compare the agent name with the label of the tab's pane (a known
limit, as for `lead-*` names).

**Failure behavior.** A hook that fails internally (bad stdin, unreadable state, an exception) allows the call. The
only deliberate deny on an error is the "config invalid" one of the heavy guard, and the opt-in isolation checks
([isolation.md](isolation.md)): an invalid config or an internal error of subagent confinement while
`isolation.subagents` is `"on"` (any value of the key except absent, `"off"`, `false` and `null` counts as on, and an
unreadable config confines), the same confinement of every call of a profiled worker session (`GHORC_ROLE=worker` and
`GHORC_PROFILE=1`, whatever the key says), a confined command whose judging takes more than 3 s, a profiled worker's hook
that cannot load or throws, an invalid config with `isolation.workerProfile` on, a worker start while the config that had
the profile on has vanished, and the start states and start rules of the worker profile. The tabs guard and the heavy guard also deny on
purpose an `hc` or `herdr` command they cannot parse, a `herdr tab create` of the wrong shape, and an `hc send` whose
target cannot be read. Confinement still fails open when node cannot start the hook, when `context-guard.cjs` cannot load
(except in a profiled worker) and at Claude Code's 10 s hook timeout.

## Guard modes and the escape

Every refusal of a guard is hard or soft.

**Hard**: money and paid calls, secrets, force-push and pushing to main, skipping the git hooks, a worker changing hooks
or settings, a heavy command of a subagent or worker, and the rules that hold these up. A hard refusal is the same in every
mode and never escapes. **Soft**: everything else.

| Guard (mode name) | Hard | Soft |
|---|---|---|
| read-guard (`read`) | none | repeat reads, PDF, image and media budgets, who may read media |
| heavy-check-guard (`heavyCheck`) | agent starts and prompts by a subagent or worker (`claude -p`, pane run, `hc send` to another session, ...), a heavy command of a subagent or worker | all slots taken, lead env, the lead's heavy commands under an invalid config (its `mode` is ignored) |
| agent-guard (`agent`) | none | `fork`, a call without `model` |
| context-guard (`context`) | subagent and worker-profile confinement, writes into `<tmp>/workers/` and the escape counters, a cancelled worker | handoff mode (new agents, edits, push guard), the handoff Stop block |
| capacity-guard (`capacity`) | none | the Stop block |
| git-guard (`git`) | `--no-verify` and `git commit -n`, force push, push to a protected branch or without an explicit remote and branch, writing `core.hooksPath`, aliases or includes | none (`guards.git.mode` changes nothing) |
| ci-retry-guard (`ciRetry`) | `ciRetry.hardCap` (lifted for one restart only by the owner's permission) | a restart without a reason file |
| tabs-guard (`tabs`) | a worker start without its role, raw terminal spawns, the worker profile and clone rules, text sent to a tab on a dialog, commands the guard cannot read | names, limits, workspace, focus and `--cwd` rules, model, effort and permission arguments, dev commands, the Stop block |
| comment-guard (`comment`) | none | the tone rules |
| report-check (`reportCheck`) | none | the report contract (sent back once, so the escape is never reached) |

A call that breaks a hard and a soft rule at once is refused as hard.

**Modes.** `guards.<name>.mode` in `.claude/ghorc.json` ([configuration.md](configuration.md#guards)):
`off` (the soft rules of that guard do nothing), `observe` (the call passes and the denial log gets
`would-deny rule=<id> digest=<d> <reason>`), `enforce` (the default for the ten guards above; a guard added later starts
in `observe`). The older switches (`git.guard`, `tabs.enabled`, `agentGuard.enabled`, `isolation.*`, ...) still switch a
whole guard off.

**Escape.** In `enforce`, after two denials of the same attempt by the same guard in one session, the third identical
attempt and every later one passes, and the denial log gets `escape session=<id> rule=<id> digest=<d>`. Identical means
the same tool, the same calling agent and the same command (for `Bash` and `PowerShell` the command text, not its
description) or the same input without `description`; a Stop block counts per rule and the state it reports. The counters
are in `<tmp>/ghorc-<user>/<session>/escape/`; context-guard denies writes there to every session and agent. Without a session id there is no escape. This includes the sticky handoff
Stop block: the third stop passes.

## read-guard.cjs

**When it fires.** PreToolUse on `Read` and on MCP screenshot, snapshot and read_page tools (the matcher is in
`hooks/hooks.json`); PostToolUse on `Edit|Write|NotebookEdit`.

**What it checks (PreToolUse).** It counts reads per agent and per resolved path (lower-cased on Windows; `offset`,
`limit` and `pages` do not make a new key) and denies:

- more than `readGuard.maxRepeat` (3) reads of one path between edits of it; a changed mtime or size (an edit by
  anyone) also starts a new count, and a file that cannot be stat-ed still counts as a read;
- a PDF without `pages`;
- PDF pages above `pdfPageBudget` (60) per agent; image bytes above `mediaByteBudget` (8 MiB) per agent; an image
  above `maxImageBytes` (2 MiB);
- any PDF or image for a subagent whose `agent_type` is not in `mediaRoles` (default `ghorc:media`, `media`);
- any PDF or image for a main session started with `GHORC_ROLE=lead` while `leadNoMedia` is true (the default).
  A plain main session, without `GHORC_ROLE`, reads images and PDFs (a PDF still needs `pages`);
- more than `maxScreenshots` (60) MCP screenshot, snapshot or read_page calls per agent (heap snapshots excluded).

Images are `.png .jpg .jpeg .gif .webp .bmp`; extensions match case-insensitively. Counters live in
`<tmp>/ghorc-<user>/<session_id>/read-<agent>.json` (written atomically); without `session_id` none is kept.

**What it checks (PostToolUse).** Nothing is denied; an Edit, Write or NotebookEdit resets the counter of that path
only. Bash and PowerShell never reset a counter.

**What it prints** (the `permissionDecisionReason`), for example:

```
slugify.js was already read 3 times: do not re-read it, use what you have or edit it first. For a long file the lead sends a scout (ghorc:scout); any other role reports to its lead instead of re-reading.
media is read by the media role: hand this file to ghorc:media.
the lead (GHORC_ROLE=lead) does not read media: hand it to the media role.
Do not read a PDF without pages: run pdftotext/pdftoppm or set pages, or better hand it to the media role.
```

**How to disable or loosen.** Raise `readGuard.maxRepeat` or the budgets in `.claude/ghorc.json`; set
`readGuard.leadNoMedia: false`; add an agent type to `readGuard.mediaRoles`. To switch every hook off, disable the
plugin (`claude plugin disable ghorc@ghorc`).

## heavy-check-guard.cjs

**When it fires.** PreToolUse on `Bash|PowerShell`.

**What it checks.**

- Always, for subagents and workers: `claude -p`, `herdr agent start|prompt|send-keys`,
  `herdr pane run|send-keys|send-text` and `hc run|exec|keys|interrupt` are denied. `hc send` is denied too, except for
  a worker (not a subagent) sending to its own parent terminal (`hc get $HC_TERMINAL_ID`, field `parent`): that is how a
  worker reports; an unreadable parent or target means deny. The lead may use all of them (it sends prompts and the
  handoff ACTIVATE with `herdr pane run` or `hc send`). An env prefix, `env`, `bash -c`, a path to the binary and herdr's bare or `=` global options
  (`--no-color`, `--session=x`) do not get around the deny. For `heavyCommands` the same shell wrappers are looked
  through, and so is the command after `--` of `heavy-slot.cjs run`.
- `GHORC_ROLE=interlocutor` is a worker with one exception: a call that is one `herdr pane run|send-keys|send-text`
  command is allowed. The check is strict and reads the quoting of the tool's shell: outside quotes there is no
  `; & | < > ( ) { } #`, backtick or line break (a quoted message may hold them), and double quotes hold no command
  substitution. Nothing may stand in front of `herdr`, a path or an env assignment included. Its subagents get no
  exception, `hc send` is denied to it, and heavy commands are denied as to any worker. What is typed into the other
  pane is not judged.
- With `heavySlots.slots` above 0 ([configuration.md](configuration.md#heavyslots)): the lead too is denied a command
  matching `heavyCommands` while every slot holds a live claim of another session. The text names the holder, its
  label and age. A claim of the lead's own session does not block it. Claims that cannot be read fail open. This is an
  early hint; the lock itself is `scripts/heavy-slot.cjs` (below).
- A command matching `heavyCommands` is denied when a subagent or a `GHORC_ROLE=worker` session runs it, in every mode
  and with no escape. The lead
  runs it freely, unless `heavyGuard.requireLeadEnv` is true and the session lacks `GHORC_ROLE=lead`.
- `heavyGuard.agentsWhenFree` (default false): with `true` and `heavySlots.slots` above 0, a subagent or worker may start
  a heavy command while a slot is free, and is denied only when every slot holds a live claim (the text says
  "heavy-check slots are full" and names the holders). Unlike the lead, an agent is never exempted by a claim of its own
  parent session. With slots off the key does nothing: agents stay denied. `requireLeadEnv` does not apply to agents then.
  The lock is still `heavy-slot.cjs`: an agent should start its check through it.
- If `.claude/ghorc.json` is invalid (JSON error, wrong type, bad regex), it denies every heavy command for everyone,
  the lead too, using the valid configured patterns plus a built-in default list, and says why. A subagent or worker gets
  no escape; the lead does, and the `guards.heavyCheck.mode` of the invalid file is ignored.
- With no project config, or an empty `heavyCommands` (the default), it denies nothing except the agent starts above.

**What it prints**, for example:

```
only the lead runs heavy checks.
only the lead runs heavy checks (GHORC_ROLE=lead is not set).
subagents and workers may not start other agents (claude -p, herdr agent start/prompt/send-keys, herdr pane run/send-keys/send-text, hc run/exec/keys/interrupt/send): ask the lead.
config invalid: <reason>. Heavy-command rules cannot be trusted: fix .claude/ghorc.json (node scripts/check-config.cjs).
no free heavy-check slot (1 configured): slot 1: session 5f3a91c2, "full", 214s ago. Wait for a slot (node scripts/heavy-slot.cjs status).
```

**How to disable.** Leave `heavyCommands` empty, or remove the pattern. Fix an invalid config with `check-config.cjs`;
the fix is seen at once.

### The agent-start deny is a seat belt, not a sandbox

The built-in deny reads the command text. It stops honest mistakes and the usual ways of writing the command; it does
not stop a subagent that wants to get around it. Forms that stay open:

- another binary or alias for herdr or hc (herdr options with a value, `--session x`, `-s x`, are seen since 0.9.0);
- a command built at run time: a variable (`$H pane run`), `eval`, `base64 -d | sh`, a script file or `node -e` that
  runs herdr or `claude -p` inside, `python -c`, `ssh host herdr ...`;
- the path of a program in a variable (`& $path`, `$H pane run`) and any wrapper not listed below. Looked through since
  0.9.0, for `heavyCommands` as well: `timeout` (with its options, also combined such as `-vk 1`, and `inf`), `nice`
  (`-n N`, `-N`, `--N`), `stdbuf`, `sudo` (options are case-sensitive: `-H` and `-P` take no value, `-u U`, `-D dir` do),
  `doas`, `setsid`, `xargs`, `env`, `chroot DIR`, `watch [-n N]`, `parallel [-j N]`, `ionice -c N`, `chrt N`,
  `taskset MASK`, `flock FILE` (also `flock FILE -c "cmd"`), `script -c "cmd"`, `find ... -exec|-execdir|-ok cmd`,
  `cmd /c start ["title"]`, PowerShell `Start-Process` and `Invoke-Expression`/`iex "cmd"` (a quoted command only; `iex $x`
  is a run-time built command);
- `node` options that take a separate value before `heavy-slot.cjs` (`node -r x heavy-slot.cjs`; bare options such as
  `--no-warnings` and `--opt=value` are looked through), and the names of the wrappers in a path or an alias;
- writing into the herdr socket or the pane input by any means other than the herdr CLI.

For a hard boundary use the permission rules of Claude Code (`permissions.deny` for `Bash(herdr pane run:*)` and so on)
or run workers without a herdr socket. Treat this deny as a second line of defence.

### Heavy-check slots: scripts/heavy-slot.cjs

Off by default (`heavySlots.slots` 0). With slots on, the lock is the wrapper, not the hook:

```
node "<plugin>/scripts/heavy-slot.cjs" run --label full -- "npm run test:full"
node "<plugin>/scripts/heavy-slot.cjs" status
node "<plugin>/scripts/heavy-slot.cjs" release --session <id>
```

- `run [--label <text>] [--session <id>] [--minutes <n>] -- <command...>` takes the first free slot, runs the command
  with the terminal attached, refreshes the heartbeat every 15 s, passes the exit code and releases the slot when the
  command ends (also on a non-zero exit and a failed start). No free slot: the command does not run, the exit code is
  75 and stderr names each holder with its full session id, label and age, for example
  `no free heavy-check slot (1 configured): slot 1: session 5f3a91c2-..., "full", 214s ago`. With `slots` 0 the command
  just runs. Run it from the project directory: the config is looked up exactly as the hook does (project root, then
  the main checkout of a linked worktree). `--help` and `-h` count only before `--`.
- The command is one of two things. An argument list (no shell: `--` `git` `status` reaches `git` as written, `&&` is
  an argument), or one string with spaces (`-- "npm run a && npm run b"`), which the shell runs (`sh -c`, `cmd /c`). A
  single word that is an existing file (`"/opt/my dir/tool"`) is a program path, not a shell line. On Windows an
  argument list whose first word ends in `.cmd` or `.bat` (case does not matter) runs through
  `cmd.exe /d /s /v:off /c` with the arguments still separate: `run -- npm.cmd run test`, `run -- .\x.cmd "a b"`. Each
  argument made of `A-Z a-z 0-9 _ - . : \ / + @` is written as it is; any other argument is wrapped in double quotes, so
  `& | < > ^ ( ) ; , = !` and spaces are plain text and arrive as one argument, never as a second command. An argument
  that cannot be quoted safely is refused: exit 2, nothing runs, no slot taken, and the message names the argument and
  says to give the whole command as one string. Refused: a double quote and a percent sign (cmd.exe expands `%NAME%`
  inside quotes and has no escape for `"`), a line break, and an argument that needs quotes and ends in a backslash. A
  bare `npm` in an argument list is not found on Windows (exit 127): write `npm.cmd`. A command that cannot start ends
  with a message and a non-zero exit, and the slot is released. The hook blanks quoted text before it matches, so it does not read
  inside a quoted one-string command; the wrapper still takes the lock.
- The session of the claim is `--session`, else `$GHORC_SESSION`, else `$CLAUDE_CODE_SESSION_ID` (Claude Code sets it
  in the environment of the shell tools, and it equals the `session_id` the hook receives), else `pid-<parent pid>`.
  With the default, a check the lead starts counts as the lead's own: the hook does not block it.
- The claim is the file `<tmp>/ghorc-<user>/heavy-slots/slot-<n>.json` (under `GHORC_TMP` when set), created
  exclusively, with `{ session, pid, ts, heartbeat, minutes, label }` (and a `nonce`). Every change of a slot (take,
  remove a dead claim, heartbeat, release) happens under a per-slot lock file `slot-<n>.lock`, so of any number of
  processes racing for a slot one wins, and the removal of a dead claim cannot touch a live one. A claim is live
  while its pid is alive and the heartbeat is younger than 2 minutes; a dead one is removed by the next taker. The
  heartbeat stops only when the file holds another claim; a missing or unreadable file does not stop it.
- A claim the hook cannot parse (empty, cut in the middle) does not block the hook; the wrapper treats it as live for
  2 minutes by the age of the file.
- `--minutes <n>` announces how long the check should take. `status` and the "no free slot" text mark a live claim
  past it ("over its n min"); it is reported, never removed. `release --session <id>` (the id as `status` prints it)
  removes the claims of a session at once; a command that is still running then runs without a slot.
- The slots above the first need `heavySlots.minFreeRamGb` of free RAM (`os.freemem()`, which counts cache, so it is
  a weak signal). A claim of the lead's own session on any slot lets the hook pass whatever the RAM. `status` prints the
  slots, the holders and the free RAM.
- Signals: on POSIX SIGINT, SIGTERM and SIGHUP stop the command, release the slot and exit 130, 143 and 129. On Windows
  only Ctrl-C, Ctrl-Break and closing the console reach the handlers; `process.kill(pid, 'SIGTERM')` ends the wrapper
  at once, the command may keep running, and the claim goes stale and expires after 2 minutes.
- Known limits: the claim follows the wrapper process, not the command tree, so a command that outlives a killed
  wrapper is not counted; the pid check can be fooled by pid reuse until the heartbeat goes stale; a machine that sleeps
  longer than 2 minutes makes the live wrapper's claim stale, and the next taker may remove it on wake; a lock file left
  by a crash is broken after its owner is gone. That break is a check followed by a rename, so one case is not
  covered: a process killed while it holds the lock (a lock held for milliseconds), and then three racers at once (a
  breaker that read the old lock, a second one that broke it and entered, a third that took the lock name). The claim
  is then not guaranteed to be exclusive: the third racer can run without a claim, and a put-back can delay others for
  up to 10 s. Not seen in 40 rounds of 8 racers on a planted stale lock.

### heavyCommands semantics

Each string is a JavaScript regex compiled with flag `i` (case-insensitive). A command is cut into segments at `&&`,
`||`, `;`, `|`, `&`, newlines, `( ) { }`, `$(` and backticks; quoted text is blanked first, except the quoted argument
of a shell wrapper (`bash -c "..."`, `cmd /c "..."`, `powershell -Command "..."`) and `$(...)` or backticks inside
double quotes. The regex must match at the START of a segment, after optional env assignments (`FOO=1 `) and wrappers
(`cmd /c`, `bash -c`, `powershell -Command`, `call`, `time`, `exec`, `env`, `command`, `nohup`, and the command
after `--` of `heavy-slot.cjs run`; and, since 0.9.0, `timeout` with its options, `nice`, `stdbuf`, `sudo`, `doas`, `setsid`, `xargs`, `chroot`, `watch`, `parallel`, `ionice`, `chrt`, `taskset`, `flock`, `script -c`, `find -exec`, `iex`, `cmd /c start`, which are also tried peeled while a pattern on the wrapper itself (`^timeout`) keeps matching). npm global options (`--prefix app`, `-C app`, `-w x`,
`--silent`) are dropped, `run-script` reads as `run`, and a leading `npm run ` or `npx ` is also tried off, so
`^vitest` matches `npx vitest`. Hence `git commit -m "run npm test"` and `echo npm test` are ordinary, while
`cd app && npm test` is heavy. Write patterns for the segment start (`^npm\s+test\b`); backslashes are doubled in
JSON. An empty string matches everything; a pattern that does not compile makes the config invalid. Test patterns:

```
node "<plugin>/scripts/check-config.cjs" --sample "npm test | tail -5" --sample "npm run lint"
```

Bash heredoc bodies (`cat > x.md <<'EOF' ... EOF`, also `<<EOF` and `<<-EOF`) are not commands and are skipped; the line
that opens the heredoc and everything after the terminator are matched as usual, and an unterminated heredoc hides
nothing. For the PowerShell tool and `powershell`/`pwsh` wrappers the command is also read with PowerShell quoting
(a backtick escapes, a backslash is plain text, so `cd "D:\a\"; npm test` still exposes `npm test`); a segment found
either way counts.

Since this version the matcher also reads forms that the plain cut missed (ported from a project classifier; each only
adds matches). Text sent to a shell on stdin is a script: `bash <<EOF ... EOF`, `cat <<EOF | bash`, `echo 'npm test' | sh`;
`echo test | xargs npm` runs `npm test`. A program is read without its directory and `.cmd`/`.exe`/`.bat`/`.ps1`/`.com`
(`C:\x\npm.cmd test`, `./node_modules/.bin/vitest run`), also in quotes (`& "C:\Program Files\nodejs\npm.cmd" test`,
`"npm" test`) and with glued quotes or escapes (`np""m`, `npm "test"`, `n\pm`). A backslash or backtick at the end of a
line continues the command. Also peeled: shell keywords (`if`, `then`, `do`, `while`, `!`), a PowerShell assignment
(`$x = npm test`), a redirection in front (`> out npm test`), `@`, `wsl`, `corepack`, `cross-env`, `eval "..."`,
`env -S "..."`, `gtimeout`, `cmd /r`, `sh -ec`, `ksh`, a bare `powershell "npm test"` and `-EncodedCommand`;
`Start-Process`/`saps` with a quoted path or positional arguments; `npm t`/`tst`, `npm exec|x`, `npx -y|-p x|-c "..."`
and `node .../node_modules/vitest/vitest.mjs`. A command text that cannot be read is matched as before: this never
throws and never denies more because of a parse failure. Still open: a program in a variable (`& $npm test`), `iex $x`,
a script file or `node -e` that runs the check inside.

It prints `config: <path>`, any `ERROR:` lines (invalid JSON, unknown key, wrong type, bad regex) and, per sample,
`HEAVY (<pattern>)` or `ordinary`. On a config error SessionStart prints one `config invalid:` line and the heavy guard
denies as above; an unknown key alone prints `config warning:` and denies nothing. Validation results are cached by
file mtime and size in `<tmp>/ghorc-<user>/config-valid.json`.

## agent-guard.cjs

PreToolUse on `Agent|Task`, for the lead only (no `agent_id`, `GHORC_ROLE` not `worker`), in a project with
`.claude/ghorc.json`, while `agentGuard.enabled` is true (the default). It denies, both as soft rules
([modes and the escape](#guard-modes-and-the-escape)):

- `subagent_type` `fork`: a fork inherits the lead's whole context and always runs on the lead's model (a per-call
  `model` is ignored), so every turn costs the lead's rates.
- A call without `model`. A role without a model in its frontmatter (a project agent, an agent of another plugin)
  runs on the lead's model; the call's `model` outranks the frontmatter, so the lead passes it from the Routing table.

The built-in `Explore`, `Plan` and `general-purpose` agents, and a call without `subagent_type`, are no longer denied
(1.1.8): the lead skill still advises against them, and the `model` rule covers their cost.

A missing `effort` is not denied: every ghorc role has an effort in its frontmatter. Subagents, workers and projects
without a config are never judged.

## context-guard.cjs

**When it fires.** SessionStart (matcher `compact`), UserPromptSubmit, PreToolUse on every tool, and Stop; for the lead
only (no `agent_id`, not `GHORC_ROLE=worker`). A worker session gets a reminder only. The compaction entry is inert
unless `handoff.stickyOnCompact` is true.

**Proven lead.** "The lead" for a block is the proven lead (`provenLead` in `scripts/lib/role.cjs`): `GHORC_ROLE=lead`
is yes and `GHORC_ROLE=worker` is never (neither asks anything). With no role the terminal must prove it: on hc `hc get <id>`
shows a terminal named with `capacity.leadNamePrefix` (default `lead-`) or one without a parent; on herdr this session's agent
name starts with the prefix as configured (`lead-` matches `lead-next45`, not `leaderboard-ui`, `leads-export` or `leadtime`; a prefix configured without a dash matches `lead1`). The backend is chosen by `backend.prefer` when both are present. The lookup is
asked lazily, only where the answer matters (a compaction, a compaction-only flag, Stop with a flag), takes at most 1.5 s
(`GHORC_TOOL_TIMEOUT_MS`) and never throws; a missing tool, a timeout or an answer that does not look like this
terminal means "not proven", i.e. not blocked. A roleless lead on hc/herdr is therefore blocked in sticky mode now.
Known limits: on `hc` a terminal without a parent counts as a proven lead (an owner-opened helper session, or a `claude`
started inside the lead's terminal, is blocked as the lead), and the `hc get` output shape was not verified against a live
herdr-app. With both backends present and a dead preferred backend the lookup may exceed the hook timeout; then the guard
fails open (no block).

**Session root.** `STATE.md` and `HANDOFF.md` (`handoff.statePath` / `handoffPath`) are resolved against the root of the
session's own work tree (`sessionRoot` in `scripts/lib/root.cjs`): inside a linked git worktree that is the worktree's top
level, so a lead branch hands over from its own worktree. When `CLAUDE_PROJECT_DIR` is set it is that directory, whatever
the cwd has drifted into (a lead started in the main checkout that `cd`s into a linked worktree still edits and releases
`<main>/HANDOFF.md`); in a plain checkout or without git it is the project root. `capacity-guard.cjs` reads HANDOFF.md
through the same helper. The ctx files, flags and watchdog alerts stay under the project root.

**What it does.** See [handoff.md](handoff.md#the-context-guard): stage lines at `ctxPrepare` / `ctxWarn`; handoff mode
at `ctxHandoff` (flag; denies a new Agent and edits outside STATE/HANDOFF; Stop blocks until STATE is newer, at most 2
times). With `handoff.stickyOnCompact` also after any compaction (the flag is cleared only by HANDOFF `status: SENT`
of this session; Stop blocks once per turn until SENT; only a session with `GHORC_ROLE=lead` is denied or blocked for
a compaction, others get a reminder). With `handoff.pushGuard` also `herdr agent start` and `hc run ... claude` while in-flight branches are
unpushed. Secondary signals that never block: transcript size against `watchdog.warnMiB` and unread watchdog
alerts (PreToolUse at most every 5 minutes). Without a fresh ctx file (younger than 10 minutes) and without a flag it
only warns. The flag and its throttle state live in `<tmp>/ghorc-<user>`; a deny is logged to `denials.log`.

**How to disable or loosen.** Raise `thresholds.ctxHandoff`, or disable the plugin.

**Subagent confinement.** The same script checks the PreToolUse calls of a subagent (`agent_id`) when `isolation.subagents`
is on (`scripts/lib/confine.cjs`), and every call of a profiled worker session (`GHORC_ROLE=worker` and
`GHORC_PROFILE=1`, the second layer of the worker profile; the key is ignored there, a missing or invalid config means
the default lists, and `GHORC_OUTBOX` is one more writable place). Denied: tools outside a fixed list, path arguments
outside the project, its `.claude/ghorc-out`, the session memory directory and `isolation.extraDirs`, writes into a `.git`
directory, a `.claude` directory (except `ghorc-out` and `worktrees`) or `.mcp.json`, `Glob` and `Grep` patterns that
reach outside or through a link, and shell commands that are not on `isolation.commands` (then the segments of
`checks.fast`) or that use variables, substitutions, backticks, outside path words or glob words next to a link, a git
path word that is a glob, starts with `:` or names a directory holding `.git`, `.claude` or `.mcp.json`, `grep -R`,
`ls -LR`, `find -L`, `rg -L`, `find -delete`, a `find -exec` command that is refused on its own or whose `{}` start directory holds a link leaving it, `rm`, `rmdir`, `mv` or `unlink` of a directory that is the project or holds a protected name, an option that reads file names from a file (`--files0-from`, `--files-from`, `tar -T`),
a git subcommand that changes files the command does not name (`apply`, `am`, `config` that writes), and (Windows) an NTFS stream type or a colon name that cuts down to a protected
file. The judging of a shell command runs in a worker thread and is cut off at 3 s after the hook process started: the
call is then denied (`the command could not be judged in time`). Once a session has seen the key on, it keeps what it
read, so deleting or editing `.claude/ghorc.json` does not switch confinement off in that session. In a profiled worker
the texts start with `worker profile: `. The rules, texts and limits are in [isolation.md](isolation.md). *Cost:* the
main session pays one property test; a subagent call pays the config lookup, plus one file read with the key off. Measured
on Windows (median of 20 hook processes, whole process): a lead's Read 54 ms, a subagent's Bash 88 ms and Read 84 ms with
the key on, a profiled worker's Bash 92 ms and Read 84 ms, so about 30 ms more than a lead's call. *Failure behavior:*
while the key is on, and always in a profiled worker, an internal error, an invalid config and a judging that does not
end in 3 s deny the call (fail-closed); with the key off or absent, and outside a profiled worker, nothing is checked
(except the kept record above). In a profiled worker a hook that cannot load, or that throws, also denies the PreToolUse
call (`the ghorc hook could not run`). Everywhere else it still fails open when node cannot start the hook, when
`context-guard.cjs` cannot load and at Claude Code's 10 s timeout. Test seams: `GHORC_CONFINE_TEST_THROW=1`,
`GHORC_TEST_CONFINE_DELAY_MS`, `GHORC_TEST_GUARD_THROW=1`.

## capacity-guard.cjs

**When it fires.** Stop, UserPromptSubmit, SubagentStart and SubagentStop. Off by default: without
`capacity.enabled: true` ([configuration.md](configuration.md#capacity)) it prints nothing and writes nothing.
It acts for the lead only (no `agent_id`, not `GHORC_ROLE=worker`); SubagentStart/Stop only feed the ledger.
Stop is silent when the last answer has no text (the field is missing or not a string), when `HANDOFF.md` says
`status: SENT` for this session (the old lead goes idle) and while the handoff flag of the context guard is set. A compaction-only flag
(`handoff.stickyOnCompact`) silences Stop for the proven lead only (see context-guard.cjs); a flag set by the token
numbers silences it for every session.

**What it does.**
- Stop returns the turn once (never when `stop_hook_active`) when agents < `capacity.agents` AND average CPU <
  `cpuStartPct` AND free RAM >= `minFreeRamGb` AND the last answer has no line that starts with `idleMarker` (default
  `Idle:`) followed by a real reason: at least 4 letters or digits, at least 2 distinct, not the placeholder `<reason>`.
  The line may carry a list marker, a number, a quote or bold (`**Idle:** x`, `**Idle**: x`). The check order is
  cheap first; CPU is sampled last.
- Agents are the in-flight `subagent` and `teammate` entries of the Stop input `background_tasks`; when the field is
  missing, the SubagentStart/Stop ledger `<project>/.claude/ghorc-out/capacity-ledger.jsonl` (an entry older than
  3 hours is stale). The session's entries are cleared only when no in-flight task of any agent-bearing type is listed
  (a `workflow` or cloud session keeps them; `shell` and `monitor` carry no agent). While such a task runs, its agents
  are not listed in `background_tasks`, so the count is the larger of the listed subagents and teammates and the
  session's ledger entries. To that it adds the workers
  of the active terminal backend (`node scripts/backend.cjs`): with `hc` (`HC_TERMINAL_ID` set), the live terminals of
  `hc ls --json` with status `working` or `blocked`, a `parent` (a terminal started by the owner has none), a name not
  starting with `leadNamePrefix`, not this terminal; with `herdr` (`HERDR_ENV=1` and a server that answers), the
  entries of `herdr agent list` with status `working` or `blocked`, name not starting with `leadNamePrefix`, session
  not this one. Backend `none` (neither variable, herdr not installed or its server not running, error code
  `server_not_running`, hc not installed) means 0 workers; any other failure of the active backend makes the count
  unknown and the hook silent (logged). If both variables are set, `hc` wins. Only the backend verdict is cached (30 s
  per session, `<tmp>/ghorc-<user>/backend-<session>.json`): a `herdr agent list` that times out or exits oddly within
  30 s of a good answer keeps the backend `herdr` with an unknown count instead of flipping to `none`; the list itself is
  at most 30 s old (one program start per session in that time), and a stopped server or a missing herdr drops the cache. A verdict younger than 10 s is not rewritten, and
  cache files older than 7 days are removed with the old tabs state files. The reason of a failed probe carries up to
  200 characters of herdr's stderr. When `herdr` is not on PATH, `HERDR_BIN_PATH` (set by herdr in its panes) is tried.
- The worker count is machine-wide on purpose: the limit protects the machine, not one project. Workers of other
  projects and other leads whose name does not start with `leadNamePrefix` count as workers while they are `working`
  or `blocked`, so a busy neighbour keeps this lead silent. Name your leads with the prefix to keep them out.
- UserPromptSubmit adds the line `agents N/M machine-wide, CPU X%, free Y GB` to the context (CPU: one 400 ms sample); N counts agents of every
  project on the machine, so it is a load indicator, not the limit on one lead's workers (that is `tabs.maxWorkers`).
- CPU is the average of three `os.cpus()` intervals (400 ms each, one interval is capped at 500 ms: Stop waits 1.5 s at
  most); free RAM is `os.freemem()`. No child process for either.
- Weekly cap, when `weeklyCapPct` > 0: `rate_limits.seven_day` of the ctx file `<os tmp>/ghorc-<user>/ctx/<root hash>/ctx-<session_id>.json` (written
  by the status line; `resets_at` is epoch seconds, the file's `ts` is milliseconds). `f` = clamp((now - (resets_at -
  7 days)) / 7 days, 0, 1). `used >= weeklyCapPct`: Stop demands no agents and the prompt line says `WEEKLY CAP`.
  `used > weeklyCapPct * f` and `agentsOverPace` > 0: Stop demands agents only while there are fewer than
  `agentsOverPace`.
- Weekly steps (optional ladder below the cap, both 0 = off, `weeklyAgentsStepPct` <= `weeklyNoNewPct` <=
  `weeklyCapPct`; they also work when `weeklyCapPct` is 0): `used >= weeklyAgentsStepPct` and `agentsOverPace` > 0:
  the agent limit is at most `agentsOverPace`, as for the pace rule, and the prompt line says `Weekly step N%`.
  `used >= weeklyNoNewPct`: the prompt line says no new packages, only finish and merge what is in flight, and Stop
  raises no "machine underloaded" block (a lead with free capacity may end its turn). The cap, when reached, wins
  over both. The steps never act on stale data (see below) or when there is no data; the cap keeps acting on stale
  data as before. With both keys 0 the output is the same as before the keys existed.
  Data of a past or missing `resets_at`, or taken from the newest other session's ctx file, is marked `(stale)`; no data
  at all: the plain rules, a line in the prompt and in the log.

**Failure behavior.** Fails open: any error allows the turn and goes to `.claude/ghorc-out/capacity-guard.log`. The
ledger is append-only and takes no lock; only the compaction of a file over 256 KB takes a lock file, and a busy lock
skips the compaction (logged), it never fails the event. Compaction copies the events appended while it ran and removes
its temp file when it fails; `cleanup` removes old `capacity-ledger.jsonl.<pid>.tmp` leftovers. A start whose stop was
lost during a compaction stays a phantom agent for at most 3 hours; phantoms are possible under heavy concurrency
(about 25 in 15000 start/stop pairs from 10 processes) and rare in normal use.

**How to disable or loosen.** `capacity.enabled: false`, a lower `agents`, a higher `cpuStartPct`. Test seams, env:
`GHORC_CAPACITY_CPU_PCT`, `GHORC_CAPACITY_FREE_GB` (instead of measuring), `GHORC_CAPACITY_HC_JSON` (the output of `hc ls --json`), `GHORC_CAPACITY_HERDR_JSON` (the output of
`herdr agent list`), `GHORC_HC_BIN` / `GHORC_HERDR_BIN` (a program path or a JSON array `[program, ...args]` replacing `hc` / `herdr`), `GHORC_CAPACITY_LEDGER` (ledger path), `GHORC_CAPACITY_SAMPLE_MS` (one CPU interval).

## tabs-guard.cjs

**When it fires.** PreToolUse (`Bash|PowerShell`), UserPromptSubmit, Stop and SessionStart (`startup`, `resume`; not
`compact`). On by default (`tabs.enabled`), but only in a project that has `.claude/ghorc.json` (`config.found`): ghorc is installed at user
scope, so a project that never opted in is neither judged nor reported (the hook is silent there, for every rule and every session). The tab rules act for the lead only: a session with an `agent_id` or
`GHORC_ROLE=worker` is not checked against them, because `heavy-check-guard.cjs` already denies those every agent start. The one rule
that binds every session (lead, subagent, worker) is the dev-command rule below. Timeout
8 s: one list call per run (`hc ls --json` or `herdr agent list`, 3 s limit; `backend.detect` decides when both backends are present, `GHORC_HC_BIN` / `GHORC_HERDR_BIN` are honoured; a tab command of the other backend skips its list rules instead of reading a second list; with both backends the herdr probe is bounded to 2.5 s before `hc ls`; `GHORC_TOOL_TIMEOUT_MS`, when set to a positive number, replaces the 2.5 s of the guard's own list reads, for tests on a loaded machine).

**What PreToolUse denies.** Tab commands that break the policy. Every reason names the rule and ends with a
`Corrected form:` of the command.
- Names: a lowercase letter first, then `[a-z0-9-]`, at most 32 characters in all (herdr's agent-name rule is `[a-z][a-z0-9_-]{0,31}`; the policy is the stricter one). A lead is `capacity.leadNamePrefix` (default `lead-`) plus at least one
  character. An interlocutor is `capacity.interlocutorNamePrefix` (default `talk-`) plus at least one character; an empty value turns
  interlocutor tabs off, and the lead prefix is checked first. A worker is `<pkg>-<kind>`: kind `implementer`, `reviewer`, `reviewer-critical`, `scout`, `integrator`,
  `release`, `consult`, `media`, `log-reader`, `finding-verifier` (agent kinds)
  or `full`, `runner`, `train` (long-lived); `pkg` is `[a-z0-9][a-z0-9-]*`; the longest kind suffix wins
  (`a1-reviewer-critical` is pkg `a1`).
- `herdr tab create`: `--workspace` equal to the own workspace and `--no-focus` (see "Workspace" below); `--label` present and valid; `--env GHORC_ROLE=worker` for an agent-kind worker label, `=lead` for a lead label, `=interlocutor` for an interlocutor label (a long-lived `full`, `runner`, `train` tab runs a command, not a Claude session, and needs no role). `GHORC_ROLE=interlocutor` on any other name is refused, and so is a `talk-*` label without it or with another role; the corrected form carries the role once. An interlocutor tab is not counted in `tabs.maxWorkers`;
  the label is not the name of a live agent (this session's own tab is never a duplicate or a worker: a lead named `lead-next` may start `lead-next` again, and no hint closes it; names compare case-insensitively); an agent-kind worker label is refused when `tabs.maxWorkers` agent-kind workers of
  the project are already live (tabs created earlier in the same command count).
- `herdr agent start <NAME> --kind claude ... -- <claude args>` and `hc run ... claude[.exe] <args>`: NAME valid; the claude
  args hold `--model <model>` (an alias or an id), `--effort low|medium|high|xhigh|max` and every element
  of `worker.permissionArgs` (lead name: `handoff.candidatePermissionArgs`; an interlocutor name: `worker.permissionArgs` too, because every hook treats it as a worker, with the model and effort of the lead row, `opus` and `medium`). `hc run` also needs `GHORC_ROLE=worker`
  (`=lead` for a lead name, `=interlocutor` for an interlocutor name) in front of claude (`env GHORC_ROLE=worker claude ...`), `--name`, the duplicate-name and
  `maxWorkers` checks against `hc ls --json`, and `--outlive-parent` for kinds `full`, `runner`, `train`.
  An `hc run` of another program gets the name, duplicate, limit and `--outlive-parent` checks only.
  Behind `env` in an `hc run` the guard skips the options it understands (`-i`, a lone `-`, `--ignore-environment`, `-u NAME`,
  `--unset NAME`, `--unset=NAME`) to reach the `NAME=value` words and the program (`-i` clears the environment, so `GHORC_ROLE` must follow
  it; `-u NAME` drops that name); a second `env` behind the first is read the same way. Any other env option (`-S`, `-C`, `-v`, `-iu`, `-0`,
  `--chdir`, ...) is denied whatever the program is, and so is a quoted word between `env` and the program (`env "-i" ...`,
  `env "GHORC_ROLE=worker" claude`): the guard cannot tell which program it starts, and a `claude` start could hide behind it. Write the env
  options and `NAME=value` words unquoted (a quoted value inside an assignment word, `FOO="a b"`, is fine). A command with several
  `hc run` judges each one on its own text, and one the guard cannot match to its own reading is denied when it holds a claude
  start or an env option. A mid-line `&` between an `hc run` and an `env` or claude program (PowerShell tool) is denied: `&` ends the
  `hc run` there, so the program would run in the lead's own shell and not in the tab; write the program right after the options. A claude program word
  (`claude`, `claude.exe`, `.cmd`, `.ps1`, with or without a path) is denied, because nothing in front of it can be checked, in these
  places only: behind a program that runs another program (`nohup`, `timeout`, `setsid`, `time`, `command`, `exec`, `nice`, `ionice`,
  `chrt`, `stdbuf`, `sudo`, `doas`, `xargs`, `winpty`, `start`, ... ; every following word is looked at, quoted ones too, so
  `timeout "60m" claude` is denied; `env` directly in front of the program is not one of them: it is read as the wrapper it is, and the
  start checks apply to the program behind it), as the program a package runner (`npx`, `pnpx`, `bunx`) starts, as the program of a
  command inside the command string of a shell (`bash -c "exec claude"`, `bash -c "if true; then claude; fi"`, `cmd /c env -i ... claude`,
  `pwsh -Command`; shell keywords and grouping words such as `if`, `then`, `do`, `while`, `!`, `{` in front of the program are skipped), after a `NAME=value` word
  without `env` (write `env NAME=value claude ...`), and as a substitution or variable program whose text says claude (`$(which claude)`,
  the backtick form, `$CLAUDE_BIN`, `${CLAUDE}`, `$env:CLAUDE_EXE`). Behind any other program claude is an argument and the run is
  judged as before (`grep claude src`, `git log --author claude`, `node claude`, `sh ./claude`, `docker run --name claude img`,
  `bash -c "grep claude x.txt"`). Limits: a variable or substitution program whose text does not say claude (`$RUNNER`) is not judged,
  and neither is a claude word that a shell string builds up (`bash -c "c=cla; ${c}ude"`). `chrt`, `ionice` and `nice` in front of `hc` or
  `herdr` are skipped like `timeout` and `setsid`; a quoted `env -S` string in front of `hc` or `herdr` (`env -S'hc run' ...`) is
  denied. The send checks, the built-in deny for subagents and workers and the heavy-command matching look through the same env
  options, also with the string attached (`env -Shc run ...`) and with `env --`.
- **Worker profile (only with `isolation.workerProfile` on).** A worker start (`hc run ... claude`, `herdr agent start`,
  and the worker `herdr tab create`; not a lead name, not a long-lived tab) must carry the words that
  `node "<plugin>/scripts/worker-profile.cjs" --args` prints: the claude words as one run, with no other option than
  `-n`, `--model` and `--effort` and each profile option once; the `env` words and the removal of the `isolation.dropEnv`
  names (hc: `env -u NAME` or `-i`; herdr: `--env NAME=value` and `--env NAME=` on the tab); an assignment that contradicts
  a profile word is denied (the words include `GHORC_ROLE=worker`, `GHORC_PROFILE=1` and `GHORC_OUTBOX=<outbox>`). A
  variable or substitution in a worker start is denied, the `--cwd` of `hc run` included (the `$HERDR_WORKSPACE_ID` value
  of `--workspace` and the quoted task text are exempt). The `--cwd` of a profiled `hc run` must be inside the project,
  like that of `herdr tab create`, as a real path (a link or junction on the way, and a directory inside `.git` or
  `.claude` other than a worktree under `.claude/worktrees`, are denied; without `--cwd` the session's directory is
  judged the same way), and a start directory other than the project root must hold a `.claude/settings.json`
  with the same hash as the root's (the file the pre-start check ran with); a `herdr agent start` under a worker name is
  judged as a worker start whatever else it lacks, and so is one into a pane of another worker's tab. Text that starts
  `claude`, typed with `herdr pane run`, `send-text`, `send-keys` or `hc keys`, is denied, also through wrappers, a shell
  with a command string, `eval`, a package runner and as single keys of one call; an agent start with an unreadable or
  missing `--pane` is denied while a worker tab is recorded; the options of `env` in front of the client other than
  `-i`, `-u` and `--unset` are denied as environment words, also behind a known wrapper, and so is an unknown word in
  front of the client; on Windows the start directory is read with trailing dots and spaces removed, and short names,
  colons, device names and `\\?\` prefixes are denied as outside the project. The deadline of the guard's
  reads is `GHORC_DECISION_MS`, read as at most 6000 unless `GHORC_TEST` is set. An `hc run` under a worker name must run the word `claude`
  (`claude.exe` on Windows) or exactly the program the pre-start check ran. The environment words are a closed list: the
  profile's own names only, also in front of `hc` or `herdr` (`FOO=1 hc run`, `export`, PowerShell `$env:FOO = ...`);
  `MSYS_NO_PATHCONV=1` in front of the client in Bash is the one exception. The start must be the first command of its
  call (a bash capture of a tab create is exempt). If the config that had the profile on goes missing during the
  session, a worker start is denied. A herdr `agent start <n>` of a worker needs a `herdr tab create ... --label <n>` of this session
  that carried the profile words (kept 24 hours), a literal `--pane`, and the guard reads `herdr pane list` and
  `herdr tab list` to confirm that the pane is in the tab labelled `<n>`; anything it cannot prove is denied. The start
  state of the pre-start check must allow a start (`ok`); its text is the deny otherwise (states: path, unsafe-tmp,
  no-claude, project-settings, missing-file, none, stale-claude, stale-profile, failed, silent, error). With an invalid
  config an agent start is denied instead of passing unchecked. The guard also reads report files in the outbox of the
  profile (`<ghorc tmp dir>/worker-out-<root hash>/<name>.md`) besides `.claude/ghorc-out/`; `NORESULT` and `GONE` name
  that path. It does not see a start hidden in a command string (`bash -c`), typed into a pane, made without `hc` or
  `herdr`, or of another program kind. Texts, start lines and the check: [isolation.md](isolation.md#worker-profile).
  Cost for a start with the profile on: three small file reads, one `mkdir -p` of the outbox and a `PATH` scan, plus the
  two list reads of a herdr `agent start`; with the profile on, one small state-file read per lead command (the record
  for the vanished-config rule). All the guard's own reads of one decision share a deadline of 6 s after the hook
  process started, so a slow `herdr` or `hc` ends in a denial and never in Claude Code's 8 s timeout, which would let the
  call through. Measured on Windows with fake backends (median of 20 hook processes, other work running): an ordinary
  lead command 199 ms with the key absent and 219 ms with the profile on, an allowed profiled `hc run` 266 ms, a profiled
  `tab create` 275 ms, an allowed profiled `agent start` 250 ms; the two real `herdr` list calls were not timed.
  With the key absent nothing is added.
- **Worker clones (only with `isolation.clone` and `isolation.workerProfile` on).** A worker whose name has a kind in
  `isolation.cloneRoles` starts only in its own clone, the directory `clone.cjs prepare` printed (`<tmp>/ghorc-<user>/clones-<hash>/<name>`;
  it lies outside the project, and for these names the start's `--cwd` is judged against the clone instead of the project root).
  Checks of a clone start, before the profile checks above and shown together with them: `clone: <n> has no prepared clone; ...`
  (K-1: no valid registry entry of this project), `clone: <n>'s clone is not ready (state preparing); ...` (K-3),
  `clone: <n> starts only in its own clone: --cwd <C>.` (K-2: `--cwd` missing, a variable, the project, a subdirectory of the
  clone, another clone, a link into one; on `hc run` and on `herdr tab create` alike; K-2 also refuses any other name
  started in a clone), and K-4 when `hc run` starts a program that is not `claude` in the clone. `herdr agent start` has no
  `--cwd`, so only K-1 and K-3 apply to it. Where K-2 can build a corrected form it is shown and is accepted when fed back.
  The profile's own `--cwd` rule (inside the project, as a real path) has one exemption for a directory under the clones
  directory, in the one place that both start kinds call and a profiled `hc run` without `--cwd` too: such a directory is
  judged against its clone (its real path inside the clone's, no link or junction on the way, the clone's own `.git` and
  `.claude` denied with the `is inside <.git or .claude> of the project` text, no worktree exemption); a clone start also passes D-13 (first command of its call) and D-14 (the
  `.claude/settings.json` of the start directory is the file the pre-start check ran with).
  A registry that cannot be read refuses the start (`CLONE_UNREADABLE`, a registry read failure text, `CLONE_LATE` when the
  one 6 s deadline of the hook run is used up). **K-4** also acts on the lead's other commands: a Bash or PowerShell command
  whose words name a clone or the clones directory (a path, `clones-<hash>`, a glob or brace word that can expand to one, the
  system temp directory above it; a brace range with an end of more than 15 digits counts as not certain) is denied with
  `clone: the lead runs nothing in or on a clone (<p>): ...`. Exempt are only the words of a start that its own checks
  judge (`--cwd`, `--label` or `--name`) and, in the plugin's own `node "<plugin>/scripts/clone.cjs" ...` segment, the
  program, the node flags, the script and a `--cwd` that is the project directory; any other word of that segment that
  names a clone is refused. It is a check
  of the command text, a seat belt and not a boundary: a variable, an earlier `cd`, a link inside the project or a script
  reaches a clone unseen. A worker in a clone counts as this project's worker (limits, flags, NORESULT, GONE). SessionStart
  adds one line when clone entries exist: `clones: <n> (<state>, <k> takes, <age>d)[, ...]: take with node
  "<plugin>/scripts/clone.cjs" take --name <n>; drop after the merge.` Cost: with the key off nothing is read; with it on an
  ordinary command pays one text test, a clone-role start seven file-system calls and no spawn (the hook as a process:
  within the noise of a process start for an ordinary command, about 4 ms more for a clone start in the last of three
  measurements on one machine). All texts, what K-4 counts and exempts, its false hits and the start lines:
  [isolation.md](isolation.md#worker-clones).
- **Workspace (herdr).** The lead's own workspace is the `workspace_id` of this session's row in `herdr agent list` (matched by
  session id: a pane the owner moved gets a new id while the process keeps the old ones in its env); without that row it is the prefix of `HERDR_PANE_ID` (`w4:p1` is in `w4`); `HERDR_WORKSPACE_ID` alone is taken as
  it is, and when both are set and disagree, or neither is, the workspace is unknown and only presence checks apply. When the row
  names another workspace than `HERDR_WORKSPACE_ID` (the pane was moved), `--workspace "$HERDR_WORKSPACE_ID"` is denied, because the
  variable still holds the old id, and the deny shows the row's id (the id forms
  `w1` and `w1:p1` are herdr's documented public ids; `herdr api schema` lists `workspace_id` in every agent entry). `herdr tab create` needs `--workspace`, `--no-focus` and `--cwd` inside the project root (a worktree under `.claude/worktrees` counts; a relative path is read from the session's cwd; a space escaped with `\` in bash or a backtick in PowerShell is decoded; an absolute path is normalized first (`..`, separators, drive case; Git Bash rewrites `/d/x` to `d:/x` unless `MSYS_NO_PATHCONV=1`, and in PowerShell a rooted path without a drive is on the drive of the session's directory); besides plain paths only `$PWD`, `${PWD}` and
  `$(pwd)` (case-sensitive in bash), alone or with a relative subpath without `..`, pass, and any other variable (PowerShell's `$env:PWD` too: it is the
  client's environment, not the session's directory), expansion or `~` is denied). A `herdr tab create` is allowed only in one shape: a one-line
  command of its own, `herdr tab create` (any path to herdr) with plain flags and values, optionally `MSYS_NO_PATHCONV=1` in front (bash), a capture
  (`$t = ...` in PowerShell, `VAR=$(...)` or `VAR="$(...)"` in bash, with `| jq ...` or `| ConvertFrom-Json` inside) and a trailing `#` comment;
  any other command where herdr is a command word with `tab create` after it (`;`, `&&`, `|`, a newline, a redirect, a block, a loop, a wrapper such
  as `sh -c`, `Start-Process`, `xargs` or `eval`, a heredoc, a `cd`) is denied with that form, and so is a PowerShell `"$(...)"` subexpression or a `Start-Process` argument list; on the line the only variables are
  `$PWD` after `--cwd` and `$HERDR_WORKSPACE_ID` after `--workspace`. Fail-closed: a command whose text has herdr as a word and `tab` next to
  `create` must be that form, unless the words are only in the arguments of a text program (`git commit`/`tag`/`log`, `gh`, `echo`, `grep`, `rg`):
  a commit message or a search is not a command. A text program counts only bare (no `VAR=value` or wrapper in front; `git <subcommand>` with no global
  option and no option that runs a program, such as `-c`, `-O`, `--ext-diff`, `--textconv`; `gh` not for `alias`, `extension` or `--shell`), and with those
  words in the text a shell, `eval`, `xargs`, `iex`, `Start-Process` or `node -e`, a pipe from a text program into anything but a text program or a sink
  (`head`, `jq`, `Select-Object`) and a redirect into a file are denied. A command with an `hc` or `herdr` word that
  the guard cannot parse is denied: a tab without it starts in the herdr server's directory, and the inventory neither counts nor watches it. With the own workspace known
  the value is its id or a reference, and only the exact variable names count (`$HERDR_WORKSPACE_ID`, `${HERDR_WORKSPACE_ID}`,
  `$env:HERDR_WORKSPACE_ID`, `%HERDR_WORKSPACE_ID%`, quoted or not); a single-quoted reference (the shell does not expand it) or another
  variable name is denied, known workspace or not. Without `--workspace` herdr uses the UI-focused workspace, which can belong to another
  project's lead, and without `--no-focus` it moves the owner's focus. `herdr pane split` needs `--no-focus`. Creating, closing and starting
  in another workspace is denied for the lead: `herdr tab create` with a foreign `--workspace`, `herdr tab close`, `herdr pane close`,
  `herdr pane split --pane` and `herdr agent start --pane` on an id of another workspace (the part before `:`; an unqualified id is not
  judged), and always (the owner's): `herdr workspace create|close`, `herdr worktree create|open|remove` (a worktree workspace is a
  separate workspace), `herdr pane move`, and any herdr command above aimed at another session, machine or host with
  `--session`, `--machine` or `--remote` anywhere in the herdr part of the command, before or after the verb (reading there stays
  allowed). Operator actions - `agent prompt|send-keys`, `pane run|send-keys|send-text|read`
  - are not judged for their workspace: the owner may ask for them. Two send rules hold for the lead: a `herdr pane run|send-text`
  whose text (the argument after the pane, decoded with the quoting of bash or PowerShell) has a newline, a double quote or a
  backtick is denied, because the text may be cut or submitted early and PowerShell drops quotes in an argument (send one line
  that points to a file); and a text send (`herdr pane run|send-text`, or `send-keys` of anything but single keys) to a pane whose
  row in a fresh `herdr agent list` (matched by pane id or agent name) is `blocked` is denied, because the text would answer its
  dialog. Single keys (a character, `enter`, `escape`, `tab`, an arrow, `ctrl-x`, `f1`) stay allowed: that is how the lead gives an
  answer the owner told it. The send checks look through `timeout`, `nice`, `stdbuf`, `setsid`, `env`, `command` and `exec`, and a
  `#` comment ends the words. `unknown` is not
  denied (a session that just started may show it). The list is read for the check, never taken from a cache; an unreadable
  list allows the send. Inventory, duplicate-name and limit checks count only agents of the own workspace
  (their `workspace_id`, else the pane id prefix; when the own workspace is known), besides the cwd filter; on hc only terminals whose parent is this terminal or whose cwd is in the project.
- **Dev commands (every session in a project with a ghorc config).** `tabs.devCommands` (regexes, default list in `scripts/lib/defaults.json`)
  matches dev servers and watchers: `npm|pnpm|yarn|bun [options] [workspace <w>] [run [options]] dev|start|serve|watch|preview` (a script name
  ends at a space, so `dev:setup` and `start-check` are one-shot), `vite` (not `vite build`), `next dev|start`, `nuxt|nuxi|astro dev`, `nodemon`,
  `webpack serve`, `webpack-dev-server`, `http-server`, `live-server`, also through `npx`, `pnpm exec|dlx`, `yarn dlx|exec`, `bunx`; `tsc|webpack|rollup|esbuild`
  with `--watch` or `-w`; `jest` only with `--watch`/`--watchAll` (its `-w` is `--maxWorkers`); `vitest watch|dev` or `--watch`; `docker compose up` /
  `docker-compose up` unless `-d`, `--detach`, `--abort-on-container-exit`, `--exit-code-from` or `--wait`; `php artisan serve`, `rails s|server`,
  `python -m http.server`, `flask run`, `uvicorn`, `gunicorn`, `manage.py runserver`, `dotnet watch`. `--version`, `-v`, `--help`, `-h` on any of them only
  print and stay allowed, like the one-shot commands (`npm run build`, `npm test`, `vite build`, `docker compose up -d`, `tsc`, `git log`,
  `grep "npm run dev"`). A matching segment is denied on backend hc or herdr (backend `none`: allowed), foreground or with
  `run_in_background`, unless it is the payload of a tab launch: `herdr pane run <pane> "<cmd>"` (quoted text is not read as a command) or
  `hc run ... <cmd>` with a `<pkg>-runner` name (in another `hc` tab name it is denied, for the lead). The lead's reason gives the runner form
  (herdr: `herdr tab create --workspace "$HERDR_WORKSPACE_ID" --no-focus --label <pkg>-runner --cwd <dir>`, then `MSYS_NO_PATHCONV=1 herdr pane run <pane_id> "<cmd>"`, from PowerShell without the prefix;
  hc: `hc run --bg --outlive-parent --name <pkg>-runner --cwd <dir> <cmd>`); a subagent's or worker's reason tells it to end its report
  `BLOCKED <name>: ...` with the exact command, and the lead starts it in a runner tab. `[]` turns the rule off; a pattern that does not compile
  is dropped (`check-config.cjs` reports it, the config stays usable). Not covered by default (extend the list): `ng serve`, `gatsby develop`,
  `hugo server`, `npm run storybook`, `node --watch`.
- `--help` / `-h` of these commands is allowed. `hc run` reads `--name` only: nothing in the repo says that its `-n` is the same option, so `hc run -n x` is denied as "--name is missing" until that is confirmed.
- A value the hook cannot read (quoted, `$variable`, `<placeholder>`) is not judged. An unreadable list skips the duplicate
  and limit rules only. Any internal error, timeout or invalid project config allows the command (the one deny of an
  invalid config stays in `heavy-check-guard.cjs`). Denials go to the denial log under `tabs-guard`.

**What it reports.** The project's worker tabs: herdr agents with a valid worker name and a cwd inside the project root (or
`.claude/worktrees`); hc terminals that are live with a valid worker name and either `parent` equal to this terminal or a cwd
inside the project (directories compare in one form: separators, case, a Windows long-path prefix, Git-Bash `/c/x`; inventory names compare case-insensitively, the policy for new starts stays lowercase). UserPromptSubmit and SessionStart add, only while there are live workers, one line
`tabs: N live (<name> <status> <minutes>m, ...)` (minutes since the hook first saw the tab) and one line per flag:
- `BLOCKED`: status `blocked`; read its screen, tell the owner, never answer a permission prompt yourself.
- `FINISHED`: a result line counts only when it is fresh: the report file was written at or after the last task send to that worker that the guard recorded (see `NORESULT`), and only when no send is recorded at or after the first sighting of the tab, so a report written after the send counts as fresh whenever the guard first saw the tab; a name is reused across fix rounds, and a second task sent to a tab whose first task already ended in `DONE` makes that line stale. The same rule is used by `NORESULT`, `STALLED` and `GONE`. The last non-empty line of `<project root>/.claude/ghorc-out/<name>.md` is `DONE <name>`, `BLOCKED <name>: ...`,
  `HANDOFF <name>` or `VERDICT <ACCEPT|ACCEPT_WITH_NOTES|CHANGES_REQUIRED|BLOCKED>` while the tab is still open (a tab that is
  `working` counts only when the report is newer than its last status change, so the report of an earlier round is not read as a
  result). A report ending `BLOCKED <name>: ...` (or `VERDICT BLOCKED`) is shown as "BLOCKED by the worker: bring it to the owner; close the tab after the owner decides". Otherwise: accept the report and close the tab (hc: `hc kill <name>; hc rm <name>`; herdr: `herdr tab close <tab_id>` with the `tab_id` of its `herdr agent list` row).
- `NORESULT`: the worker was given its task, is now `idle` or `done` (not `working`, not `blocked`) and its report has no fresh result line (fresh as for
  `FINISHED`: written at or after the last recorded send, else at or after the first sighting, so a line of an earlier task of the same tab, or one left by
  an earlier worker of the same name, does not count; when the report does have such a stale line the flag says so with its time and the time of the send it predates): the package is not delivered, whatever the worker's screen says. The line names the worker and the absolute path of the
  expected report file, and says to read the screen, ask the same worker once to write the file with the result line last, and not to go on without
  it. It blocks Stop once per occurrence exactly like `FINISHED` and is shown wherever `FINISHED` is shown. It goes away when a fresh result line
  appears or the worker works again (a new idle period may block again); a tab that is closed falls under `GONE`. "Given its task" is one of two
  things the guard can observe: it saw the tab `working` (any run, both backends), or the PreToolUse check allowed a command that hands a task
  to it and recorded it: `hc run ... claude ... "<task>"` (the name of `--name`; the start carries a task only when the claude arguments hold a prompt, a positional word that is not the value of an option: `--allowedTools "Bash(git:*)"` or `--append-system-prompt "be terse"` is no task, and where the guard cannot tell it records nothing), `hc send <name> "<text>"`, `herdr pane run|send-text <pane or name>
  "<text>"` and `herdr agent prompt <name or pane> "<text>"` (a pane id is resolved by the herdr list, and only a pane of this lead's own workspace and project counts: a send to a pane of another workspace records nothing, even when its agent has the same name). The recording is needed because a worker may go
  `working` and `idle` between two hook runs, and it is also what makes a second task in the same tab count: the line of the first task is older than the send.
  The text is read as the command line shows it (quotes decoded): a text that is only a session command (`/exit`, `/clear`, `/compact`, `/resume`, `/help`,
  `/status`, `/cost`, `/context`, `/usage`, `/model`, `/config`, `/doctor`, `/memory`, `/rewind`, `/quit`, `/login`, `/logout`, with or without arguments) is
  not a task and is not recorded, so the closing sequence (result accepted, `/exit`, tab closed) neither makes a delivered result stale nor raises
  `NORESULT`. A worker that was only started, or whose task went another way (typed by the owner) and was never seen working, has no NORESULT; `STALLED` covers it. After a recorded send the flag waits 60 seconds (a worker turns `working` a moment after the send), and the wait ends as soon as the guard has seen the worker `working` after that send; the wait counts from
  the recorded send, so a worker with no recorded send has none. `NORESULT` is not raised for `full`, `runner`, `train`, nor for a tab that `RESULT?` asks about (a first sighting with a result line and no recorded send).
- `STALLED`: idle (`idle` or `done`) for `tabs.idleMin` minutes with no fresh result line (a result line older than the last recorded send, else older than the first sighting of the tab, from an earlier round or an earlier worker of the same name, no longer silences it; the text then names that line and the send or first sighting it predates). It is not raised for a worker that has `NORESULT`: one flag per worker,
  and `NORESULT` is the one that blocks Stop. `OVERTIME`: running `tabs.overtimeMin` minutes and not finished. Neither applies to `full`, `runner`, `train`.
- `OVER_LIMIT`: more than `tabs.maxWorkers` agent-kind workers are live (an interlocutor tab is not one of them).
- `RESULT?`: at the first sighting of a tab that is not `working` or `blocked`, its report already ends in a result line and no task send to the worker is recorded (a worker that
  finished before this lead saw it, e.g. after a lead restart; the line is older than the first sighting, so it is not "fresh" for `STALLED`; with a recorded send the line is placed: written after the send it is fresh and `FINISHED` applies, written before it it is the previous task's and `NORESULT` covers it): `tabs RESULT?: <name> has a result line from <HH:MM>: if it is the current
  round, accept it and close the tab`. Shown on that run only; it never blocks Stop, and the tab stays quiet (no OVERTIME) until its status changes.
- `UNKNOWN`: a status that is none of `working`, `idle`, `done`, `blocked`: `tabs UNKNOWN: <name> reports status "<x>": read its screen`, so a renamed
  status cannot hide a dialog (no Stop block).
- `GONE`: a worker seen by an earlier run left the list without a fresh result line (its tab was closed or its session
  ended): read its report file (the line shows its absolute path, built as in `NORESULT`) if there is one, then re-brief or drop the package. Only a name gone from the whole list counts,
  never a long-lived tab (runner, full, train). Kept until a report reaches the lead (a prompt, a session start or a blocking Stop;
  a Stop that does not block shows nothing), then forgotten.
- `CLOSE?` (hc): the lead ran `hc kill <name>` or `hc rm <name>` (recorded by the PreToolUse check) and the next report still
  finds the name live in `hc ls`. These hc forms are not verified against a live hc, so the close is checked and reported once a report reaches the lead (within 1 h).
- `BADNAME`: a live agent of this workspace (herdr) or a claude-code terminal of this terminal or project (hc) whose name breaks the policy
  (too long, uppercase, no `<pkg>-<kind>`): the guard neither counts nor watches it, so the line says so (this session's own tab is never listed).
Stop blocks once per occurrence (never with `stop_hook_active`) when a tab turns `BLOCKED`, `FINISHED` or `NORESULT` and `tabs.stopBlock` is true, with the same
lines as the reason; the state remembers which (tab, flag) already blocked, so a worker that stays blocked does not force an extra turn on every lead turn (the prompt line still shows it), and a flag that went away may block again later. Stop stays silent, and no notification is raised, once `HANDOFF.md` says `status: SENT` for this session (same helper as the context guard), and for a candidate lead before ACTIVATE: `HANDOFF.md` (at most 2 hours old) names an `old_session_id` other than this session and the `Session:` field of `STATE.md` is not this session either (the candidate changes nothing before ACTIVATE; the activated lead rewrites STATE with its own session). A held-back notification is raised by the first run that may speak. On herdr, when a worker turns `blocked` and `tabs.notify` is true, it runs
`herdr notification show "ghorc: <name> waits" --body "..." --sound request` once per transition.

**State.** `<tmp>/ghorc-<user>/tabs-<first 16 characters of the session id>.json` remembers per name `firstSeen`, `status`,
`statusSince`, `notified`, `sb` (the flags that already blocked Stop), `worked` (the tab was seen `working`) and `wAt` (when it was last seen `working`: a sighting after a recorded send ends that send's 60-second wait); a top-level `tasked` maps a name to the time of the last recorded task send, which is the lower bound of "fresh" for that worker (kept while the worker is in the inventory, or for 1 hour while its tab has not shown up in the list). It is what gives runtime and idle time across hook runs. A name that leaves the list is forgotten; `tabs-*.json` files of other sessions older than 7 days are removed when a state is written.

**Config** (`tabs`, [configuration.md](configuration.md)): `enabled` (true), `maxWorkers` (3, 1..20), `idleMin` (10, 1..1440),
`overtimeMin` (45, 1..1440), `stopBlock` (true), `notify` (true), `devCommands` (regex strings, see above; validated; `[]` off). The own workspace comes from the environment (`HERDR_WORKSPACE_ID`), not from the config. Test seams: `GHORC_CAPACITY_HC_JSON` and
`GHORC_CAPACITY_HERDR_JSON` (the text of the list; the PreToolUse checks read the list of the backend the command names, the
reports use `hc` when its text is set, else herdr), `GHORC_TABS_NOTIFY_LOG=<file>` (appends the argv of the notification,
program included, as one JSON line instead of running herdr), `GHORC_HC_BIN` / `GHORC_HERDR_BIN`.

**Limits.** `NORESULT` needs one of its two signals: a task send in a command form the guard reads (see above; a text typed by the owner, or sent through a form it cannot parse, is not recorded; a text held in a variable is read as text, so a `/exit` sent through a variable counts as a task send) or a run that saw the tab `working`. A send is recorded when the lead issues it, also if another hook or the owner then refuses the command: the effect is one extra `NORESULT` round after a result that was already delivered, never a missed one. The signals are the same on herdr and hc; the only backend difference is how a pane or name is resolved (herdr: the list row; hc: the name). With an unreadable state file the guard starts with no memory: no `NORESULT` until a new send is recorded or the tab is seen `working`, and `STALLED` counts from the first sighting; an invalid config turns the guard off, as before. The report is only as fresh as the last hook event: a lead that works for a long time without a prompt or a stop is
not told in between (the notification is raised at the next run too). herdr's `blocked` is read from the screen by herdr and may lag
a Claude Code update that changes its dialogs. The runtime counts from the first sighting, so a tab that was already open when the
lead started shows 0m. Identical repeated segments of one command line are read once, so a name opened twice in one command is
not caught. The `herdr tab close <tab_id>` form takes the `tab_id` of the worker's `herdr agent list` row; the flags print it when the list has it.

## git-guard.cjs

**When it fires.** PreToolUse on `Bash|PowerShell`. Off by default: without `git.guard: true`
([configuration.md](configuration.md#git)) it prints nothing. When on, it judges every session alike: the lead, terminal
workers and subagents (`agent_id` and `GHORC_ROLE` are not read).

**What it denies.** Each deny names the rule and the safe form. Every rule is hard: `guards.git.mode` changes nothing and
no repeat passes ([Guard modes and the escape](#guard-modes-and-the-escape)).
- `--no-verify` on `git commit`, `push`, `merge`, `rebase`, `pull` and `am` (an unambiguous abbreviation such as
  `--no-ver` counts), and `git commit -n` alone or in a bundle (`-anm`). The message of `-m`, `-F`, `-C`, `-c`, `-t`
  and `--message` is skipped, so a message that mentions `--no-verify` passes. Fix what the hook reports instead. Skipping
  the hooks also skips the pre-push leak guard, so this rule is hard like the ones below.
- Force push: `git push --force`, `-f` (also in a bundle such as `-uf`), `--force-with-lease`, `--force-if-includes`
  and a refspec that starts with `+`. Push a new commit on top instead.
- Push to a protected branch: `git.protectedBranches` (default `main`, `master`; `[]` protects none), in any
  spelling of the destination (`origin main`, `HEAD:main`, `refs/heads/main`, `HEAD:refs/heads/main`, `feat:main`,
  `:main`), compared without case; also `--all`, `--mirror` and `--branches`, which would push it too.
- Push without an explicit remote and branch: bare `git push`, `git push origin`, the refspecs `HEAD` and `@`, and a
  refspec with `$`, `*`, a backtick or braces (a variable, a glob or a substitution). `git push origin --tags` passes.
- Writing `core.hooksPath`, `alias.*`, `include.path` or `includeIf.<condition>.path` with `git config` (a value given, `set`, `unset`, `--unset`, `--add`,
  `--replace-all`, removing or renaming the `core`, `alias`, `include` or `includeIf` section) and the same keys in `git -c` (also
  `--config-env`) on any git command: a new hooks path switches the hooks off, an alias can hide `push --force` from
  this guard, and an included config file can set either.

**What passes.** Everything else: `git push origin feat/x`, `git push -u origin feat/x`, `git push origin HEAD:feat/x`,
reading config (`git config core.hooksPath`, `--get`, `--list`), `git -c user.name=x ...`, and a help request: `--help` or `-h` as the first word after the subcommand (`git push --help`, `git help push`); further on it
may be an option value (`git commit -m --help`) and does not count.

**How it reads a command.** The same segment cutter as the heavy-check guard (`scripts/lib/cmd.cjs`): segments split on
`&&`, `||`, `;`, `|`, `&`, newlines and substitutions; shell wrappers (`bash -c "..."`, `cmd /c`, `powershell -Command`,
`env`, `sudo`, `timeout`, ...) are looked into; a path or `.exe` on `git` is dropped; global options before the
subcommand (`-C dir`, `--git-dir`, `--no-pager`) are skipped; redirections (`2>&1`) are ignored. Quoted text is blank
except a quoted word of plain characters (`"main"`, `"HEAD:main"`), which is read as the word.

**Not covered.** Scripts and files that run git (`./push.sh`, `npm run release`, a Makefile), a command piped into a
shell from a file, a branch name inside a quoted variable (`"$BRANCH"` is not readable and passes), git aliases and
`core.hooksPath` set before the guard was on or outside a session, `GIT_CONFIG_*` environment variables, and other
git clients (an IDE, the GitLab or GitHub web UI, the REST API). It is a seat belt for a well-meaning session writing a
plain command; branch protection on the server is the real wall for the default branch.

**Failure behavior.** Any internal error allows the call. Every deny goes to the denial log.

## ci-retry-guard.cjs

**When it fires.** PreToolUse on `Bash|PowerShell` and on MCP tools matching
`mcp__.*((retry_pipeline|retry_job|play_job|play_pipeline_job|rerun|retry).*|(trigger_pipeline|create_pipeline|play_pipeline_schedule)$)`. Off by default: without `ciRetry.enabled: true`
([configuration.md](configuration.md#ciretry)) it prints nothing and writes nothing. It counts every session alike.

**What counts as a restart.** `glab ci|pipe|pipeline retry|run|trigger` (options such as `-R group/project` may stand
before or after `ci`), `gh run rerun`, `gh workflow run`, `glab api` / `gh api` calls to a
`.../pipelines|jobs|runs/<id>/retry|play|rerun|rerun-failed-jobs` endpoint, and every call of a matching MCP tool (a
`play_pipeline_jobs` call counts once, however many `job_ids` it holds; `trigger_pipeline`, `create_pipeline` and
`play_pipeline_schedule` start new CI and count, `create_pipeline_schedule` and `create_pipeline_trigger` do not). A
command with `--help` or `-h` right after the verb is not counted (further on it may be an option value). Segments are cut like for the heavy-check guard (`cd app && glab ci retry 1`
counts); one command line with several restarts counts once.

**Infrastructure failures are not counted.** A restart passes and is recorded with `infra: true` (also `kind: "infra"`,
the `signature`, the `target` and the `id`), outside `n`, even at the hard cap, when all of this holds:
- the reason file is fresh (modified within the last 30 minutes and after the last counted restart) and has one line
  `infra: <signature> job <id>` or `infra: <signature> pipeline <id>` per restart, so one note covers several; each id
  is exempt once, at most `ciRetry.infraMax` per window;
- the signature is a GitLab `failure_reason` (`runner_system_failure`, `scheduler_failure`, `stuck_or_timeout_failure`,
  `api_failure`, `data_integrity_failure`, `runner_unsupported`) or a quoted job log line holding
  `Cannot connect to the Docker daemon`, `error during connect`,
  `docker_engine: The system cannot find the file specified`, or both `failed to remove` and `Invalid argument`.
  `script_failure` is never one;
- the id is the one the call restarts: `glab ci retry <job id>`, `glab api` / `gh api` `.../jobs|pipelines|runs/<id>/...`,
  `gh run rerun <run id>` (noted as `pipeline`) or `--job <id>`, the MCP `job_id` (tools with `job` in the name), the
  only id of `job_ids`, or `pipeline_id`. The restart must be the only command on the line (a leading `cd <dir> &&`, a trailing `2>&1` and a pipe
  into `head`, `tail` or `cat` are allowed);
- no infra line for this id is in the window, and fewer than `ciRetry.infraMax` (6) infra lines are.
Otherwise the restart is judged as any other. The signature is the session's word: the guard does not ask GitLab or
GitHub what failed.

**What it does.** Every allowed restart appends one line `{ts, command, session, tool}` (plus `reason: true` when a
reason file let it through) to `<project root>/.claude/ghorc-out/ci-retry-ledger.jsonl`. The project root is the main
repository root (`CLAUDE_PROJECT_DIR`, else the parent of the git common dir), so worktrees, the lead and its workers
share one ledger. With `n` = ledger lines without `infra` in the last `ciRetry.windowHours` (24):
- `n < freeRetries` (1): allowed and recorded;
- `freeRetries <= n < hardCap` (3, never more): allowed and recorded only when `<project root>/.claude/ghorc-out/ci-retry-reason.md`
  was modified within the last 30 minutes and after the last recorded restart (so each extra restart needs a new
  write); otherwise denied with the instruction to write there what failed, the error signature (the failing log line,
  quoted) and why a retry and not a fix;
- `n >= hardCap`: denied even with a reason file, unless the owner gate below lets one restart through; the reason says
  to stop and report to the owner, and when the window frees the next restart.

**The owner gate at the hard cap.** Before it denies, the guard runs
`ghorc gate take --project <P> --gate ci-retry --subject <S>` (ghorc service 2.3.2 or later). Exit 0 means the owner
allowed this and it is now used: the restart passes and its ledger line carries `gate: "ci-retry"` and `subject` (it
counts). Any other result denies: exit 1 (not asked, open, refused, expired or used), exit 2 (the service could not
answer), no program, or no answer within 8 s (the hook's own timeout is 20 s). The deny prints the `ghorc gate ask`
command to run, with a `--reason` to fill in. The owner taps the allow-once button in Telegram, the session runs the
same restart again: one permission, one restart, 30 minutes. `guards.ciRetry.mode` and the escape do not apply.
- `<P>` is the folder name of the main git checkout (also from a worktree), the name the service knows the project by.
- `<S>` is `job <id>`, `pipeline <id>` or `run <id>` (a GitHub run) when the call names exactly one id, else `any` (always
  `any` for a tool that starts a new pipeline). A call that names a project (`-R`/`--repo`, the `projects/<id>` or
  `repos/<owner>/<repo>` path of an `api` call, an MCP `project_id` or `owner`/`repo`) adds ` in <project>`:
  `job 5 in grp/other`.
- The permission is used only for a restart that is the only command on the line and starts with `glab` or `gh`
  (a trailing `2>&1` and a pipe into `head`, `tail` or `cat` are allowed), or for an MCP call.
  A leading `cd`, a chain, loop, variable or wrapper, and a `play_pipeline_jobs` call without exactly one job id, is denied without a
  `gate take`.
- On Windows the program is `%ProgramW6432%\ghorc\ghorc.exe` (else under `%ProgramFiles%`) and `PATH` is not searched;
  elsewhere it is the first `ghorc` in an absolute `PATH` entry. No project key changes it. It needs an elevated terminal.

**Limits.** The count is of permissions given, not of runs: a restart the owner then rejects in a permission prompt,
or one that fails to start, still counts, and a permission of the owner it took is used up. The owner gate is not an
access control either: a session that can change the hook's environment (`ProgramW6432`, `PATH`) or the service's files,
or that sets `ciRetry.enabled` to `false` or shortens `ciRetry.windowHours` in `.claude/ghorc.json`, is not held by it. The ledger and the reason file are plain files: nothing protects them, so a
session can edit or delete the ledger to reset the count; the guard is a speed bump against blind retries, not an
access control. Scripts that restart CI, the web UI and other tools are not seen. `.claude/ghorc-out/` is in the git
exclude that `/ghorc:setup` (item `exclude`) writes.

**Failure behavior.** Any internal error allows the call; a ledger that cannot be read counts as empty, a line that
cannot be parsed is skipped, and a restart that cannot be recorded is still allowed. The exception is the owner gate at
the hard cap: whatever goes wrong with `gate take` denies. Every deny goes to the denial log.

## ledger.cjs

**When it fires.** PostToolUse on `Agent` (`ledger.cjs hook`), SubagentStop (`ledger.cjs stop`) and SessionEnd
(`ledger.cjs end`, timeout 30 s); `session-start.cjs` writes the session line. It never denies
and prints nothing; any error exits 0. It writes only inside an existing project directory.

**What it does.** Appends one line per subagent call to `<project>/.claude/ghorc-out/ledger.jsonl` (role, requested
and resolved model, requested effort, tokens, duration, tool count; never the prompt or the response). A background call
gets a `launch` line at once and a `done` line (transcript totals) from SubagentStop. The `done` line also carries an estimated USD `cost` at list prices (`scripts/lib/prices.cjs`, as of 2026-11-24), `unpriced`, `models` and `cacheTtlAssumed`; `report` prints it per role and as an `estimated cost` line. `ledger.cjs
verdict` and `ledger.cjs report` are the lead's commands, see `/ghorc:status` and [evidence.md](evidence.md#call-ledger).

**Main sessions.** SessionStart appends a `session` line for every main session in an opted-in project (the lead, a tab
worker, a candidate lead): the session id, `GHORC_ROLE`, the hook's `source` and the transcript path Claude Code gave
(never derived: `~/.claude/projects` may be a link). SessionEnd appends a `sessionEnd` totals snapshot of a transcript
up to 300 MB, so the report keeps the session after Claude Code deletes old transcripts.

## report-check.cjs

**When it fires.** SubagentStop (`report-check.cjs stop`) and PreToolUse on `SubagentHandback`, both with a 10 s timeout. The
SubagentStop matcher is `^ghorc:(red-team-critic|evidence-scout)$`: only those two agents are checked, by exact type.
It acts in every project, with or without `.claude/ghorc.json`; `comment-guard.cjs` is the other hook that does. A
project switches it off with `methods.enabled: false` in its project file, or with `guards.reportCheck.mode: "off"`;
with `"observe"` nothing is sent back and the denial log gets a `would-deny` line with the error kinds.

**What it does.** Reads the final message of the agent (`last_assistant_message`) and checks that it is one JSON report
of the shape the agent is told to return (fields, enums, types). A report that fails is sent back once with the list of
problems (`decision: block` at SubagentStop, a deny at the hand-back); the second failure passes through. The send-back
happens only after the counter file of that run was written (and read back) in a private tmp directory: when the tmp
directory or `report-retries/` is not a private directory of yours (one that is yours but open to group or others, as a
umask of 002 makes it, is first set to 0700), a link or a counter path is in the way, or any write
fails, the counter file is removed or never made and the report passes. It never rewrites the report. Manual check: `node scripts/report-check.cjs --file <path> --kind <red-team-critic|evidence-scout>`
(exit 0 valid, 1 invalid).

**What it stores.** `<os tmp>/ghorc-<user>/report-checks.jsonl`: time, event, agent, attempt, result and `kinds`, the
error kinds, each a word of a fixed list in the code (`no-final-report`, `not-json`, `not-object`, `missing-key`,
`unexpected-key`, `wrong-type`, `duplicate-id`, `missing-id`, `unknown-reference`, `empty-value`, `bad-value`), never a
string from the report. At 1 MB the file is renamed to `report-checks.jsonl.1` (an older one is replaced). It also keeps a
one-line counter file per agent run, and a marker file after a hand-back, under `report-retries/` there; report-check
removes those older than 7 days whenever it writes (the 7-day sweep of `tmp.cjs` removes the folder when nothing has
touched it for 7 days).

**Failure behavior.** Any internal error, an unreadable input or a missing `agent_id` passes the stop. It always exits 0
in hook mode.

## session-start.cjs

**When it fires.** SessionStart. It never denies anything.

**What it prints**, in this order: pending watchdog alerts (count and the last 2 lines),
`ghorc <version> session=<id> role=<role>`, the config status, `lead: load skill ghorc:lead` for the lead, a missing
`CLAUDE.md` section and a `run /ghorc:setup` hint when a setup item is missing. `role` is `GHORC_ROLE` if set, else
`lead` for a main session and `agent` for a subagent. Output is at most 299 characters and is built from whole
lines, never cut inside a line: when it does not fit, whole lines are dropped from the lowest priority up (`config: ok`,
the alert lines, the `CLAUDE.md` hint, the setup hint, the watchdog note, the config warning) and the output ends with
`+more: run ctx`. `lead: load skill ghorc:lead` is never dropped; the identity line and `config invalid` fall back to a
short form and go whole only as a last resort. A captured run in a plain session of `examples/demo`:

```
ghorc 0.5.0 session=a1b2c3d4-0000-4000-8000-000000000001 role=lead
config: ok
lead: load skill ghorc:lead
run /ghorc:setup
```

**What else it does.** It removes ctx files older than 7 days (and every legacy `<project>/.claude/ctx-*.json` of 0.10, whatever
its age), session state and alert offsets older than 7 days, and trims the
denial log to 7 days. When `watchdog.autostart` is true (default false) and the session is a main session with
`GHORC_ROLE` empty or `lead`, it starts or restarts the project's watchdog. It does not start one for a drive root,
`/`, the home directory or a missing transcript directory (it prints `watchdog: not started (<reason>)`).
The tmp cleanup that runs here leaves the directories `clones-*` of `<tmp>/ghorc-<user>` alone: a worker clone goes only
with `clone.cjs drop` ([isolation.md](isolation.md#worker-clones)).

**How to disable.** `lead.remind: false` drops the reminder for a plain main session; `GHORC_NO_AUTOSTART=1` never
starts the watchdog.

## worker-status.cjs

**When it fires.** PermissionRequest, Notification, StopFailure and PreCompact: four rare events, each with its own
`hooks.json` entry (no PostToolUse entry without a matcher). It prints nothing, exits 0 always and never denies. It acts
only for a session that is a registered worker (`worker.cjs spawn`): the lookup is the session id, then
`<tmp>/workers/pid-<PID>.json` (only for the session id written in it, or within 60 s after that session's `/clear`), then
`GHORC_WORKER_UUID`. It asks the system about no process. For any other session it does nothing.

**What it writes.** `<tmp>/workers/<uuid>.json` (mode 0700 directory, atomic write): `blocked` for a permission or
elicitation dialog and `agent_needs_input`, `idle` for `idle_prompt` only when nothing happened for 55 s, `failed`
for StopFailure (`error=<type>`), a `compacting` note for PreCompact. An unknown notification type goes to
`warnings`. The other events of the same file are written by the scripts that already run on them: `session-start.cjs`
(`starting`, `clear` to `idle`, the pid map), `context-guard.cjs` (UserPromptSubmit, a PreToolUse that moves the
worker back to `working`, the cancel deny, Stop with `done` or `idle` and the fresh result line) and `ledger.cjs end`
(`exited`). Each of them calls the status step first, in its own try/catch, so a failure there never changes their
own output. States and fields: [hosts.md](hosts.md). The lead reads the file through `worker.cjs`.

## comment-guard.cjs

**When it fires.** PreToolUse with a 10 s timeout, registered twice: on `Bash|PowerShell`, and on the create and
update note tools and the two publish tools of every MCP server whose name contains `gitlab` in any case (the
matcher is in `hooks/hooks.json`). Off by default. The setup box
"comment-tone guard" or the user key `commentGuard` turns it on; `GHORC_COMMENT_GUARD=off` turns it off again. Unlike
the guards above it does not wait for `.claude/ghorc.json`: the mode of the user file applies in every project, and the
project file can only raise it. `guards.comment.mode` `observe` or `off` lowers only what the project file asks for,
never the user file. The second hook that acts without a project file, after `report-check.cjs`.

**What it does.** For a call that posts a comment (`gh pr|issue comment|review`, `glab mr|issue note|comment`, or a
note tool) it reads the text of the comment and checks it against 14 phrase and length rules (T1 to T14). In
`observe` mode it allows the call and logs the ids; in `enforce` mode it denies with the rules found and the way out.
A command without `gh ` or `glab ` as a word exits at once. A command that only mentions them is dropped before the
mode is read. A body file in the project, the working directory or the temp directory is read; a body it cannot read,
or that the same command writes first, is judged by the text of the command, phrases only (T1 to T11). The exception
is a heredoc or here-string written into the body file, which is the body: a heredoc into `cat > f` or `cat >> f`
whose text the shell does not expand (a quoted delimiter, or no `$` or backtick in it), a here-string that is the
sole word piped into `Set-Content`, `Out-File` or `Add-Content`, or the literal `-Value` of one of them with no other
value. After an earlier `cd`, a redirect to a dynamic target or an `exec` descriptor, the command text stands in.
Every rule, the modes, the order of the sources and the gaps: [tone.md](tone.md).

When the GitLab MCP server's name contains `gitlab`, a draft note that `/ghorc:mr-review` creates passes through this
guard like any other comment, when the mode is not `off` ([review.md](review.md)). A publish call carries no text: in
`enforce` mode the guard answers `ask`, so the client asks you first. A server under another name, and `gh`, are not
matched; the skill then checks the tone itself.

**What it stores.** The observe log `<tmp>/ghorc-<user>/tone-observe.log` and, on a deny, a line in `denials.log`.
Both hold rule ids, a time, a session prefix and a surface word only, never a part of the comment. The observe log is
not written when the tmp directory is not private or the log is a link, and the cleanup leaves both logs alone then.

**Failure behavior.** Any internal error or unreadable input allows the call; an unreadable user or project file
contributes nothing. At Claude Code's 10 s timeout the call goes through. An internal error also writes one stderr line
without any comment text. No network call and no child process.

## Denial log

Every deny of the read, heavy-check, agent, context, tabs, git, CI retry and comment guards, every `would-deny` of
observe mode and every `escape` ([modes](#guard-modes-and-the-escape)) appends
`<iso time> <session8> <hook> <reason>` to
`<tmp>/ghorc-<user>/denials.log`; cleanup keeps 7 days. The append goes only into a private tmp directory and a regular
file, never through a link, and the file is capped at 1 MiB (the oldest half is dropped). `/ghorc:status` (through
`setup.cjs --check --status`) shows the denial counts per hook, the `would-deny` and `escape` totals and the last lines:

```
status: role=lead (GHORC_ROLE not set)
status: read-guard on (maxRepeat=3, media blocked for the lead: no), heavy-check-guard on (2 patterns)
status: watchdog autostart=off, not running (no pid file)
status: denials 2 total (read-guard=1, heavy-check-guard=1), last 2:
```

## Status line

`scripts/statusline.cjs` is not a hook: `/ghorc:setup` (item `statusLine`) adds it to `~/.claude/settings.json`.

```
model ·effort [⚡] │ ctx NN% (used/size) [→ac N%] │ 5h NN% (~Nh) │ 7d NN% (~Nh) │ role │ [⎇ ]branch │ session
```

A segment is omitted when its data is absent.

| Segment | Meaning |
|---|---|
| `model` (bold) | `model.display_name`, else `model.id`, else `model?` |
| `·effort` (dim) | the session effort level |
| `⚡` | fast mode is on |
| `ctx NN% (used/size)` | context fill; used = input + cache creation + cache read tokens; `ctx --` with no data |
| `→ac N%` (dim) | `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, only when set |
| `5h`, `7d` | rate limit use and time to reset (`~Nh`, `~Nm` under an hour, `~Nd` from 48 h for `7d`) |
| `role` | `GHORC_ROLE` and the agent name, if any |
| `#xxxxxxxx` | first 8 characters of `session_id`: the value for `ctx.cjs --session` |
| `branch` (cyan) | git branch, short SHA when detached; `⎇ ` prefix inside a git worktree |
| `session` | session name, first 24 characters |

Colors for `ctx`, `5h`, `7d`: green below 50%, yellow 50-69%, red 70-79%, bold red from 80%. `NO_COLOR` or
`GHORC_STATUSLINE_PLAIN=1` turn color off. On an internal error it prints `model │ ctx ?%`. Cost is not shown.
`GHORC_GIT_TIMEOUT_MS` raises the 300 ms git call timeout (tests use it). It writes
`<os tmp>/ghorc-<user>/ctx/<root hash>/ctx-<session_id>.json`, outside the project (the hash is the one of the project root, see the root rule), which `ctx.cjs` reads.

**Previous status line.** `setup.cjs --apply statusLine` saves the status line it replaces, once, in
`~/.claude/ghorc-statusline-backup.json` (next to `settings.json`); a ghorc line, even a stale one, is never saved as
"previous". `setup.cjs --restore statusline` puts the saved value back (the key is removed when there was none), keeps a
`settings.json.ghorc-<stamp>.bak` copy and deletes the backup. `setup.cjs --check` prints
`statusline: ghorc (previous saved)`, `ghorc`, `other` or `none`.

Verified against a live sample (Claude Code 2.1.300): `rate_limits.five_hour` and `.seven_day` are
`{used_percentage, resets_at}` with `resets_at` in epoch seconds; `effort` is `{level}`; `model` is
`{id, display_name}`. Other key spellings in the script are defensive fallbacks only.

## Reading ctx and watchdog alerts

```
node "<plugin>/scripts/ctx.cjs" --session <id from the #xxxxxxxx status segment or from SessionStart>
node "<plugin>/scripts/ctx.cjs" --all
```

Take the id from the `#xxxxxxxx` status line segment or the `session=` field of the SessionStart line; the lead never
guesses "the newest file". The output is a line like `ctx-<id>.json  Opus  ctx 62%  used=124000/200000  age=0m`. Then
`watchdog alerts (N unread):` and up to 10 lines, oldest first, marked read once shown (alerts of other sessions keep
their own offsets). The SessionStart line `N watchdog alerts pending, run ctx` means unread alerts exist.

## Watchdog

The transcript watchdog is off by default (`watchdog.autostart: false`). Turn it on with `/ghorc:setup` (item
`watchdog`, `--apply watchdog`); stop a running one with `node "<plugin>/scripts/watchdog.cjs" --stop` in the project
directory (or `--project-root <dir>`). It is a detached background process, one per project root, that watches only
that project's transcript directory (`~/.claude/projects/<encoded project root>`, `subagents/` included), reads file
sizes only and notifies only: it stops nothing.

- `growth above 10 MiB/min for longer than 120 s`: a transcript grows fast; look for a read or tool loop in it.
- `over 100 MiB, check what the content is`: large transcript; check for big Read results or media.
- `ALARM, over 250 MiB and growing`: a runaway session; stop it yourself.
- `ALARM, subagent file over 500 MiB`: a runaway subagent; stop it, then check its brief.

Each alert names the transcript path, its size and growth rate. Size alerts are remembered in
`<tmp>/ghorc-<user>/watchdog-<root hash>.state.json`: a restart does not repeat them; one repeats only after the file
grew by `warnMiB`/2 since its last alert or the level rose. A file already above `stopMiB` when first seen raises the
stop alarm at once. The growth streak drops by one on a slow poll instead of resetting. The pid file (JSON: pid,
version, root, start time) and a heartbeat file are touched every poll; SessionStart restarts a watchdog whose pid is
dead, whose version differs or whose heartbeat is older than two intervals. It kills nothing (a stale pid may be a
foreign process): it writes a new pid file, and an older watchdog that sees a pid other than its own there exits on
its next poll. It also exits when its project root no longer exists.

## The leak-guard git hook

`scripts/check-public.cjs --install-hook` writes `.git/hooks/pre-push`. It is a git hook, not a Claude Code hook: it is
not in `hooks/hooks.json` and the count of thirteen above does not change. It runs when you push from that clone, checks
the pushed range against the denylist in `~/.ghorc/` and exits 1 on a finding or 2 when it cannot run. A worker clone and
the unattended runner run git with an empty hooks directory, so they never trigger it ([features.md](features.md#leak-guard)).

## Scripts (`scripts/`, run with `node`, all accept `--help`)

- `statusline.cjs` (stdin): the status line; writes `<os tmp>/ghorc-<user>/ctx/<root hash>/ctx-<session_id>.json` (only in a project with `.claude/ghorc.json`).
- `ctx.cjs --session <id> [--max-age <minutes>] [--cwd <dir>]` or `ctx.cjs --all`: this session's ctx file, then up
  to 10 unread watchdog alerts of this session, oldest first; only the shown ones are marked read. `--session` takes
  the full id or the 8-character prefix from the status line; env `GHORC_SESSION` is the default. Without both it
  prints a usage line and exits 2. `--all` lists every session and marks nothing.
- `watchdog.cjs [--interval 30] [--rateMiBPerMin 10] [--streakSec 120] [--warnMiB 100] [--stopMiB 250]
  [--subagentsMiB 500] [--transcript-dir <dir>] [--project-root <dir>] [--version <v>] [--once]
  [--notify "<program and args>"] [--notify-file <path>] [--pid-file <path>] [--heartbeat-file <path>]`, or
  `watchdog.cjs --stop [--project-root <dir>]`. `--root` is the older name of `--transcript-dir`. `--notify` splits
  the string into an argv array (double quotes group words) and spawns it without a shell; the alert text is the last
  argument and is also in `GHORC_ALERT`; for a script use `--notify "cmd /c script.cmd"`. `--notify-file` appends
  `<ISO time> <text>` lines. `--once` scans once and exits.
- `setup.cjs --check [--status] | --apply <all|id,id,...> [--project] [--cwd <dir>]`: checks and applies the
  recommended setup ([workflow.md](workflow.md#setup-items)); `--status` adds the role, guard, watchdog and denial
  lines.
- `check-config.cjs [--cwd <dir>] [--sample "<command>"]...`: validates `ghorc.json`, shows which `heavyCommands`
  match each sample; exit code 1 on errors. `--get <section.key>` prints one merged value (or `no-project`).
- `report-check.cjs --file <path> --kind <red-team-critic|evidence-scout>`: checks a saved agent report by hand.
- `check-public.cjs [--range <a..b>] [--preflight] [--install-hook] [--ci] [--show]` and `user-prefs.cjs set|get <key>`:
  the leak guard and the per-user answers ([features.md](features.md#governance-0160)).
- `worker.cjs <host|spawn|wait|status|send|read|close|cancel|resume|adopt|list>`: the lead's command for workers
  on every terminal host ([hosts.md](hosts.md)); `launch.cjs` is the Node launcher the file-mode and launcher hosts
  run in the new tab (not a hook, not run by hand); `worker-status.cjs` is the hook above.
- `comment-guard.cjs` (stdin): the comment guard; `--help` describes it ([tone.md](tone.md)).
- `check-skills.cjs [root]`: the size caps of skill listings, agent descriptions and SKILL.md files, and the checks
  of the methods package (CI runs it).

## Project root and config lookup

Hooks look for `.claude/ghorc.json` in `CLAUDE_PROJECT_DIR`, then in each directory from the cwd up to the nearest
`.git`, then in the main repository root (the parent of the git common dir, read from the `.git` files, so a worktree finds the
main repository's config). With no file the defaults apply: the read guard works, `heavyCommands` is empty, nothing is
denied as heavy.

Hooks, the status line and `ctx.cjs` agree on one root (`scripts/lib/root.cjs`): `CLAUDE_PROJECT_DIR` if set, else
the main git root of the cwd (a worktree maps to the main repository), else the cwd. `setup.cjs`, `check-config.cjs`
and `watchdog.cjs --stop` use the git toplevel of the directory they run in (`--cwd` or `--project-root` overrides),
so a worktree is its own root for them; they ignore `CLAUDE_PROJECT_DIR`.

**Processes.** A hook that runs on every tool call, prompt or turn starts no child process once it has run: no WMI, no
`git`, no `powershell`. The exceptions are the checks of a command that starts a program itself (a tab command of `hc` or
`herdr`, a worker's `hc send`, the start of a lead candidate with `handoff.pushGuard`, a start of `claude` with the worker
profile), one notification per finished or blocked worker, and terminal questions (`hc ls`, `hc get`, `herdr agent list`),
asked at most once per 30 s per session. `tests/hook-spawns.test.cjs` holds this.

Every git call of these scripts goes through one helper (`git()` in `scripts/lib/root.cjs`): 1 s per call, 2.5 s for
all calls of one process, and after the first timeout no further git is started. A hanging git therefore costs
SessionStart about one second and it still prints its line.
