# Troubleshooting

Start with `/ghorc:status`: it shows the role, the guards, the heavy patterns, the watchdog state and the last denials.
Every deny is also in `<tmp>/ghorc-<user>/denials.log` ([hooks.md](hooks.md#denial-log)).

## Denials

- **"<file> was already read 3 times".** The per-path limit (`readGuard.maxRepeat`); ranges do not help. Use what was
  read, or edit the file first (an Edit of that path resets it).
- **"the lead (GHORC_ROLE=lead) does not read media".** The session was started with `GHORC_ROLE=lead` and
  `readGuard.leadNoMedia` is true. Give the path to `ghorc:media`, start the lead without `GHORC_ROLE`, or set
  `leadNoMedia: false`. A plain session without `GHORC_ROLE` is not affected.
- **"media is read by the media role".** A subagent that is not in `readGuard.mediaRoles` tried a PDF or image; hand
  the file to `ghorc:media`.
- **"Do not read a PDF without pages".** Every Read of a PDF needs `pages`, for the lead too. Convert it with
  `pdftotext`/`pdftoppm` or pass `pages`.
- **"only the lead runs heavy checks".** A subagent or worker ran a `heavyCommands` match. Intended: agents run
  `checks.fast`; the lead runs the full check. If the pattern is too broad, test it with `check-config.cjs --sample`.
- **"config invalid: ..." on a Bash call.** `.claude/ghorc.json` has an error; every heavy command is denied, for the
  lead too, until it is fixed. Run `node "<plugin>/scripts/check-config.cjs"`; the fix is seen at once.
- **The lead's Bash is denied: "GHORC_ROLE=lead is not set".** `heavyGuard.requireLeadEnv` is `true` and the session
  started without the marker. Restart the lead with `GHORC_ROLE=lead`, or set `requireLeadEnv` to false.
- **The heavy guard denies nothing.** `heavyCommands` is empty (the default). Run `/ghorc:setup`: it proposes
  patterns from your `package.json` scripts and writes them only after you confirm (`--apply heavy`).

## Isolation

Only with the opt-in keys of [isolation.md](isolation.md) set. Every text below starts with `isolation.subagents:` (a
subagent), `worker profile:` (a profiled worker or a worker start) or `tabs-guard:`; the full texts with the reader's
action are in that page. The beginning of each text is quoted here exactly as the code prints it.

**A subagent call or a profiled worker's call is refused.** In a profiled worker the same texts start with
`worker profile: ` and say "a profiled worker" and "confinement" instead of "a subagent" and "subagent confinement".

- `isolation.subagents: <tool> is not available to a subagent while subagent confinement is on.` A tool outside the list.
  The subagent reports back; the owner adds a regex to `isolation.allowTools` if the tool is needed (it must match the
  whole tool name: `mcp__docs__.*`, not `mcp__docs__`).
- `isolation.subagents: <path> is outside the project (<dir>). A subagent may use the project, its .claude/ghorc-out,...`
  A path outside the allowed places. The lead copies the file into the project or `.claude/ghorc-out/`, or the owner adds
  an `isolation.extraDirs` entry.
- `isolation.subagents: <path> is in the plugin directory, which a subagent may read but not change.` Nothing to fix; the
  plugin is read-only.
- `isolation.subagents: <path> is inside a .git directory, which a subagent's commands may not name and its tools may
  not change (git settings and hooks run programs).` A write tool, a redirect or a path word of a command into `.git`
  (a `cat .git/...` too). Use git commands, or report back to the lead.
- `isolation.subagents: <path> is inside a .claude directory (or is .mcp.json), which a subagent may not change outside
  ghorc-out and worktrees (settings, hooks and skills there steer sessions).` The owner changes those files.
- `isolation.subagents: the <field> pattern <value> reaches outside the project (absolute, ~, .. or a drive letter):...`
  Pass the directory in `path`, keep the pattern relative.
- `isolation.subagents: "<the command as written>" is not on isolation.commands, so a subagent may not run it while
  confinement is on.` The command is not on the list (the quoted text is cut after 120 characters). The owner adds it to
  `isolation.commands` (for a profiled worker this also changes the generated settings file, so run the pre-start check
  again). When the text ends with `Run the command from the project directory and name paths from there.` the command
  began with `cd ...` or `git -C ...`: write the paths from the project directory. The quoted text can also be the
  program after `find -exec`, `-execdir`, `-ok` or `-okdir`, or a fourth level of nested `find` (that text names the
  inner command although the cause is the depth).
- `isolation.subagents: a subagent command may not use variables, substitutions or backticks while confinement is on
  (they hide paths): write the values out. Write the command without variables, substitutions and here-documents; a
  commit message goes into one or more plain -m "..." words.` Write the command out in full: no `$`, no backtick, no
  `$(cat <<EOF ...)` commit message (use plain `-m "..."` words), in Bash no unquoted backslash, in PowerShell no
  typographic quote or dash.
- `isolation.subagents: <path> has a ":" inside a file name (an NTFS stream name), which a subagent may not use.` On
  Windows, a file tool path with a `:` after the drive, or a shell word with a stream type such as `x.txt::$DATA`. Use the
  plain name.
- `isolation.subagents: <word> is a git path pattern or a directory that can reach .claude, .mcp.json or .git, which a
  subagent may not change; name the files one by one.` A `git restore`, `git rm` or `git mv` word that is a glob, starts
  with `:` or names a directory holding `.git`, `.claude` or `.mcp.json` (`git restore .` in the project root), or one of
  them with no path (the word shown is `git <subcommand>`; every git subcommand outside the fixed list of `clean`,
  `stash push`, `checkout`, `reset`, `worktree add`, `mv`, `rm` and `restore` has no path, so `git merge -- x`, `git branch
  -f -- a b`, `git blame -- f` and `git grep x -- src` are refused too), or, with a revision (`git restore -s <rev>`, `-s` inside a
  short bundle too, `git checkout <rev> -- <path>`), a path that is not an existing file. Name the files:
  `git restore src/a.js`. The same text answers `rm`, `rmdir`, `mv` and `unlink` (and `Remove-Item`, `del`, `rd`,
  `Move-Item`) of a directory that is the project or holds or reaches a protected name (`rm -rf lib` where `lib` holds
  `.claude`), a directory too large for the walk (`node_modules`), `find -execdir rm a.js ';'` (a relative word of a
  program that is not a reader), and the inner command of a `find -exec` that is refused by this rule on its own
  (`find src -exec git rm -rq . ';'`); the word shown is the operand or the start directory of `find`. A `find ... -exec ... {}` whose start directory holds a
  symbolic link or junction that leaves it (a `node_modules/.bin` link, a workspace link), a link that cannot be
  resolved, or more than 3000 directories gets this text on the start directory. Name the files or use `find` without
  `-exec`. Name the files.
- `isolation.subagents: <switch> makes <program> follow links out of the project; use <form> instead.` `grep -R`,
  `ls -LR`, `find -L` and `-follow` (`find -H` with `{}` too), `rg -L` and `--follow` (the text then reads `rg without <switch>`): use `grep -r`,
  `ls -R`, `find -P`, or `rg` without the switch.
- `isolation.subagents: <word> reads the names of the files to read from a file, which can list files outside the
  project, so a subagent may not use it; name the files one by one.` `--files0-from` or `--files-from` (or an
  abbreviation) of any program, `tar -T`: name the files. This also refuses the harmless `tar -fTest.tar`.
- `isolation.subagents: git <subcommand> changes files or settings that the command does not name (a patch, a mailbox, a
  configuration key), which a subagent may not do.` `git apply`, `am`, `update-index`, `read-tree`, `checkout-index`,
  `filter-branch`, `submodule`, `replace`, or `git config` that writes: do it from the lead.
- `isolation.subagents: find -delete removes every match below its start directories, which can reach .claude, .mcp.json or
  .git, so a subagent may not use it; delete named files with rm.` Any `find ... -delete`. Name the files and use `rm`
  when it is listed. A `find -exec <program>` is refused as `"<program ...>" is not on isolation.commands ...` when the
  program is not listed.
- `isolation.subagents: the command could not be judged in time, so it is refused; write it shorter and simpler.` The
  command took more than 3 seconds to judge: write it shorter, or split it into several calls.
- `worker profile: the ghorc hook could not run (<message>), so the call is refused; repair the plugin installation.` In
  a profiled worker only: the hook script could not load or threw. Reinstall or repair the plugin (a lib file is missing
  or broken); the message is the error's first 120 characters.
- `isolation.subagents: the command names <path>, outside the project (<dir>); a subagent's commands stay inside the
  project,...` A path word outside, a glob word next to a link, a drive-like word in PowerShell. See the list "What a
  confined session can no longer do" in [isolation.md](isolation.md#what-a-confined-session-can-no-longer-do-and-what-to-write-instead).
- `isolation.subagents: the command's working directory <cwd> is outside the directories a subagent may use.` Start the
  shell in the project.
- `isolation.subagents: .claude/ghorc.json is invalid (<reason>), so subagent confinement cannot be trusted and every
  subagent tool call is refused.` With the key on (or in a profiled worker with the default lists), an invalid config.
  Run `node "<plugin>/scripts/check-config.cjs"` and fix the file; the fix is seen at once. In a profiled worker an
  invalid config also drops `checks.fast` and your own `isolation.commands`, so `npm test` is refused until it is fixed.
- `isolation.subagents: the confinement check failed (<message>), so the call is refused (fail-closed while
  isolation.subagents is "on").` An internal error. Run the config check; if it stays, the owner sets
  `isolation.subagents` to `"off"`, which takes effect in a new session (a session that has seen it on keeps confining;
  a profiled worker does not depend on the key), and reports the message.

**A worker start is refused.** The profile is on. For the texts about words, run
`node "<plugin>/scripts/worker-profile.cjs" --args` and copy the words; never type them from memory.

- `worker profile: the profile words are missing or out of order; they go after the other claude arguments as one run:`
  Copy the `claude:` line.
- `worker profile: <opt> is not allowed in a worker start while isolation.workerProfile is on:` Remove the option; only
  `-n`, `--model`, `--effort` and the profile words are allowed.
- `worker profile: <opt> appears more than once; only the profile's own value is allowed.` Remove the duplicate.
- `worker profile: <word> is missing in front of claude (env <word> claude ...).` An environment word is missing or
  contradicted (hc): copy the `hc env:` line.
- `worker profile: <NAME> must be removed from the worker's environment: env -u <NAME> ... claude (or env -i).` The hc
  start lacks `-u <NAME>`: copy the `hc env:` line.
- `worker profile: a worker tab needs --env <word> on herdr tab create.` The tab create lacks a word: copy the
  `herdr env:` line.
- `worker profile: <word> is a variable or substitution in a worker start; while isolation.workerProfile is on the guard
  must see every word as it will run. Write the value out.` Write the value out (`--cwd $PWD` on `herdr tab create` and
  on `hc run` too). Only `$HERDR_WORKSPACE_ID` as the `--workspace` value is allowed.
- `worker profile: <program> is not the claude program the pre-start check ran (<recorded path>); start the worker with
  the word claude or with that exact path.` An `hc run` under a worker name runs something other than `claude`
  (`claude.exe` on Windows) or the recorded path: `node`, a wrapper, `claude.cmd`, another directory.
- `worker profile: --cwd <val> is inside <.git or .claude> of the project, which holds the settings and hooks that steer
  sessions; start the worker in the project directory or in a worktree under .claude/worktrees.` The start directory
  (the `--cwd`, or for an `hc run` without `--cwd` the directory of the session, shown in place of the value) is inside
  `.git` or `.claude`; only a worktree under `.claude/worktrees/<name>` is allowed there. On Windows trailing dots and
  spaces are removed first, so `.claude.` and `".claude "` are `.claude`. A start directory with a link or junction on
  the way, whose real path leaves the project, or on Windows with an 8.3 short name, a colon in a component, a device
  name (`NUL`, `CON`) or a `\\?\` or `\\.\` prefix, gets the `is outside the project` text instead.
- `worker profile: <NAME> is an environment word the profile does not set; a profiled worker starts with the profile's
  words only (node "<plugin>/scripts/worker-profile.cjs" --args prints them).` Remove the word: an extra `env` word, or an option of `env` in front of `hc` other than `-i`, `--ignore-environment`, `-`,
  `-u NAME`, `--unset NAME` and `--unset=NAME` (the text then names the option, for example `-C` or `--debug`, also
  behind `nice` or `command`), a word in front of the client that the guard does not know as a wrapper (`foo hc run`,
  `./wrap.sh hc run`; the text names it), an
  extra `--env` on `herdr tab create`, `FOO=1` in front of `hc` or `herdr`, `export FOO=1`, `$env:FOO = ...`. Only
  `MSYS_NO_PATHCONV=1` directly in front of `hc` or `herdr` in Bash is accepted.
- `worker profile: a profiled worker start must be the first command of its call (in front of it: <command>); run the
  other command in a call of its own.` Put the `cd`, `export`, `$env:...` or other command in a call of its own, and make
  the start the whole call (a bash `T=$(herdr tab create ...)` capture at the very start is fine).
- `tabs-guard: worker profile: .claude/ghorc.json had isolation.workerProfile on earlier in this session and is now
  missing or unreadable; restore it before starting a worker.` The config was deleted or became unreadable after the
  profile was seen on in this session. Restore it; only worker starts are refused.
- `worker profile: <n> has no tab that this lead created with the profile's environment words; create it first (herdr tab
  create ... --label <n> ...), then start the worker in that tab's pane.` On herdr, create the tab with the `herdr env:`
  words first, then run `herdr agent start <n> ... --pane <pane_id>` with the id the create printed, written out. The same text answers text that starts `claude` and is typed into a pane (`herdr pane run`, `send-text`,
  `send-keys`, `hc keys <name>`), also through `bash -c`, `cmd /c`, `eval`, `npx` or as single keys of one call
  (`c l a u d e Enter`), an agent start into a pane of a tab recorded for another worker, and, while a worker tab is
  recorded, an agent start with a `--pane` the guard cannot read or with none. If the
  pane is in a tab with another label, or `herdr pane list` or `herdr tab list` cannot be read, the start is refused too.
- `tabs-guard: .claude/ghorc.json is invalid (<reason>) and isolation.workerProfile is on, so worker starts are refused
  until it is fixed (node scripts/check-config.cjs).` Fix the file.
- `worker profile: the profile words are not available (internal error), so the start is refused.` or `worker profile:
  the start state could not be read (<message>), so the start is refused.` Run `--status` and report the message to the
  owner. Under heavy machine load the read can time out (the message then names the timeout) and a documented start is
  refused: run the start again.

**A worker start is refused with a start-state text** (this is the pre-start check's state; `--status` prints it as
`check:`):

- `worker profile: no pre-start check has passed for this project yet.`, `worker profile: Claude Code changed since the
  last pre-start check`, `worker profile: the profile changed since the last pre-start check`, `worker profile: the
  settings file <S> is missing or does not match .claude/ghorc.json.` Run `node "<plugin>/scripts/worker-profile.cjs"
  --canary`; it prints `verdict: ok` when starts are allowed again. A Claude Code or ghorc update makes the verdict
  stale, and so does a config change or a change of the project's `.claude/settings.json`. Every verdict stored by an
  older ghorc reads as stale once after the update. An OS temp cleaner (Windows Storage Sense) may have removed the settings file or
  the outbox: run `--canary` again; to keep them, set `GHORC_TMP` to a directory the cleaner does not touch.
- `worker profile: <path> has a space or a quote, so it cannot be a plain word of the start command;` The ghorc tmp
  directory or the plugin directory has a space or a quote. Set `GHORC_TMP` to a path without one; a plugin directory
  with a space must be moved.
- `worker profile: <dir> is not a private directory of this user (it is a link, or others can write to it),...` The tmp
  directory or the outbox is a link, or on Linux and macOS owned by another user or writable by others. Remove it or
  point `GHORC_TMP` to a private directory.
- `worker profile: claude was not found on PATH (claude.exe on Windows), so no pre-start check can match it and worker
  starts are refused.` Fix `PATH`; `claude.cmd` is not supported.
- `worker profile: .claude/settings.json of this project holds <keys> (or cannot be read), which a profiled worker would
  load too and which could widen it.` Move the named keys (`permissions.allow`, `permissions.additionalDirectories`,
  `permissions.defaultMode`, `sandbox`, `enableAllProjectMcpServers`, `enabledMcpjsonServers`, and `env.<NAME>` for a
  name except the harmless ones (`LANG`, `LC_*`, `TZ`, `TERM`, `NODE_ENV`, `CI` and a few more; the list is in
  [isolation.md](isolation.md#worker-profile)); a profiled worker does not get the moved keys) from `.claude/settings.json` to
  `.claude/settings.local.json`, which a profiled worker does not load. A file that cannot be parsed counts too.
- `worker profile: the pre-start check FAILED (<reason>): a profiled worker would not be contained, so starts stay
  refused.` Tell the owner and do not rerun it in a loop; `log:` in the check's output is the session's event stream.
  `permission mode is default, not dontAsk` means `isolation.envScrub` is `true`, which Claude Code 2.1.332 does not
  allow with `dontAsk`; set it to `false`. `the ghorc hook did not stop a shell command reaching into .git (step 8): the
  second layer of the profile is not active` means the hook layer did not refuse the step-8 command: do not start
  profiled workers until the check passes. `the ghorc hook refused work a profiled worker is allowed to do (step 9 or
  10): <text>` means the hook refused the control read or the outbox write of session two (a broken config, an outbox
  that is not a real directory, or a hook bug): read the quoted text and the `log:` file, and tell the owner.
- `worker profile: the pre-start check was inconclusive (<reason>).` The command already repeats a session that ended
  `silent` once by itself. Run it once more by hand; a further inconclusive result goes to the owner.
- `worker profile: the pre-start check could not run (<reason>).` The reason says what to fix (`claude` not found, an
  unwritable directory, no init event).

**Other.**

- **A profiled worker's report is not found.** It is in the outbox (`outbox:` line of `--args`), not in
  `.claude/ghorc-out/`; `NORESULT` and `GONE` name the path.
- **A note about `checks.fast` in `--args` or `--status`.** `worker profile: note: checks.fast (<first 80 characters>)
  cannot be written as a permission rule, so a profiled worker cannot run it; list its commands in isolation.commands.`
  The string gives no usable command segment, so the settings file has no rule for it: put its commands in
  `isolation.commands`, then run `--canary` again.
- **Deleting `.claude/ghorc.json`, or setting `isolation.subagents` to `"off"`, did not switch confinement off.** A
  session that has seen the key on keeps confining; a new session reads the file again.
- **A profiled worker is refused a command.** Either the hook's `... is not on isolation.commands ...` text above or
  Claude Code's "don't ask mode" text: the command is not on `isolation.commands` or `checks.fast`. The worker reports
  `BLOCKED` with the command; the owner adds it to the list if workers should run it, and runs `--canary` again.
- **A start that bypassed the tabs guard** (typed into a pane, hidden in `bash -c`, made without `hc` or `herdr`) runs
  without the profile; the guard does not see it ([isolation.md](isolation.md#the-tabs-guard-what-it-does-not-see)).

## Status line and ctx

- **Status line empty.** `statusLine` is missing from settings, or `node` is not on `PATH`. Run `/ghorc:setup` and
  restart. Test the script: `echo '{}' | node "<plugin>/scripts/statusline.cjs"` prints a line starting
  `model? │ ctx --`.
- **Status line stops updating after `plugin update`.** Setup writes the path of the running copy, which under a
  plugin cache is a versioned directory. After an update the old path may be gone: `setup.cjs --check` reports
  `statusLineStale`; re-run `/ghorc:setup` (or `--apply statusLineStale`).
- **No `5h`/`7d` segments.** `rate_limits` is absent from the status line input (not every session provides it; its
  shape is undocumented). Inspect `<tmp>/ghorc-<user>/statusline-sample.json` (the first input, saved once) or set
  `GHORC_STATUSLINE_DUMP=<file>` to append every input.
- **`ctx.cjs` prints a usage line and exits 2.** It needs `--session <id>` (or `GHORC_SESSION`, or `--all`).
- **`ctx.cjs` says "no ctx-*.json files".** The status line is not configured, the project has no `.claude/ghorc.json`,
  or the status line wrote under another root (its files are in `<os tmp>/ghorc-<user>/ctx/<root hash>/ctx-<session_id>.json`): it uses
  the root rule (`CLAUDE_PROJECT_DIR`, else the git common root of `workspace.project_dir` or the cwd). Run
  `ctx.cjs --cwd <that root>`.

## Config

- **ghorc does nothing in a project** (no SessionStart line, no deny, `ctx` finds no file). The project has no
  `.claude/ghorc.json`, so it never opted in and every hook is silent there. Run `/ghorc:setup` and apply `config`.
- **"config not found" in a worktree.** No file in the worktree, its ancestors or the main repository root, or git is
  not on `PATH`. `check-config.cjs --cwd <worktree>` shows the expected path; put the file in the main repository's
  `.claude/`.
- **"config warning: ..." at session start.** An unknown key; nothing is denied. Check the spelling against
  [configuration.md](configuration.md).

## Watchdog

- **It does not run.** It is off by default: `/ghorc:setup` item `watchdog` turns it on. SessionStart restarts one
  that is dead, of another version or silent for two intervals. Check `<tmp>/ghorc-<user>/watchdog-<root hash>.pid`
  (JSON) and `.log`; `GHORC_NO_AUTOSTART=1` and worker sessions never start it.
- **I want it gone.** `node "<plugin>/scripts/watchdog.cjs" --stop` in the project directory, then set
  `watchdog.autostart` back to false.
- **Duplicate alerts.** Size alerts persist in `<tmp>/ghorc-<user>/watchdog-<root hash>.state.json`, so a restart
  repeats none for unchanged files; delete that file to reset.

## Handoff

- **The candidate never answers READY.** It waits on a permission prompt (`candidatePermissionArgs` empty), did not
  receive its settings, or the 10 minutes passed. Close it and its tab, void the `handoff_id`, fix, retry; after 2
  failures ask the owner. See [handoff.md](handoff.md).

## Workers and the shell (Windows and Git Bash)

- **A worker does not see new rules from `.claude/ghorc.json`.** The hooks read the config from the worker session's
  cwd, not from the command's. Start the worker in a worktree based on a fresh `origin/main`.
- **The lead waited and the result never showed up.** The wait (`herdr agent wait`, `hc wait`) returns on the worker's
  status; it does not read the report file. Only the tabs guard reads the file, from the lead's project root, at
  SessionStart, when the lead submits a prompt and when it stops. Two causes: the worker printed `DONE` to its terminal
  only, or it wrote the file at a relative path inside its own worktree, where the guard never looks. The brief must
  give the absolute report path and say the LAST line of that file is the result. The lead then follows the "Missing
  result" rule of skill `ghorc:lead`: the package is not delivered, the same worker gets one prompt to write the file,
  otherwise one re-brief, then BLOCKED to the owner. A result line counts only if the file was written after the lead
  last sent that worker a task (with no send the guard recorded, after the guard first saw the tab), so a line from an
  earlier round is stale, and so is the line of a worker that was sent a question after its result: the one prompt
  "write the report file again" is the whole remedy. The `NORESULT` flag marks this state. A Stop with working workers
  and no background wait is blocked once (`tabs NOWAIT`).
- **A brief or a multi-line file written with a Bash heredoc is empty or missing.** Quoting broke it; write it with the
  Write tool and check the file exists before the launch.
- **A check hangs and one core stays at 100%.** A `python -` (script on stdin) waits for input; use `python -I -c` or a
  script file.
- **A tool opened the wrong directory.** An unquoted `D:\x\y` in Git Bash becomes `D:xy`; use forward slashes in
  quotes.
- **An exact-string edit does not match in a `.md` or `.json` file.** The file has CRLF line ends; read it first and
  edit from what was read.
- **A push with a long pre-push hook breaks.** SSH drops during the hook: push with
  `GIT_SSH_COMMAND="ssh -o ServerAliveInterval=15 -o ServerAliveCountMax=40"`, write the output to a file and compare
  `git ls-remote` with the local SHA instead of trusting the exit code.

## Where files live

`<tmp>` is the OS temp directory (`%TEMP%` on Windows, usually `/tmp` on Linux); the plugin works in
`<tmp>/ghorc-<user>` (one directory per OS user) and `GHORC_TMP` replaces that whole path. Per project root (an
8-character hash) it keeps `watchdog-<hash>.log`, `.pid`, `.beat`, `.state.json` and `alerts-<hash>.log`; per session
an alert offset file and read counters; for everyone `denials.log` and `config-valid.json`. The status line writes
`<os tmp>/ghorc-<user>/ctx/<root hash>/ctx-<session_id>.json` (before 0.11 `<project>/.claude/ctx-*.json`; session start deletes those).

## Install scopes and updating

`claude plugin install ghorc@ghorc` takes `--scope`:

| Scope | Written to | Pick it when |
|---|---|---|
| `user` (default) | `~/.claude/settings.json` | you want ghorc available in every project on this machine (it acts only where `.claude/ghorc.json` exists) |
| `project` | `<project>/.claude/settings.json` | the team uses it (commit the file) |
| `local` | this project, not shared | you try it in one project without affecting teammates |

To update an installed copy (restart the session afterwards):

```
claude plugin marketplace update ghorc
claude plugin update ghorc@ghorc
```

Users of 0.4.x have the old marketplace name: remove `ghorc-local` and add `gagharutyunyan1993/ghorc` (see
[CHANGELOG.md](../CHANGELOG.md)).

## Removal

- **Put the previous status line back.** `node "<plugin>/scripts/setup.cjs" --restore statusline` restores the status
  line that `/ghorc:setup` replaced (or removes the `statusLine` key when there was none) and deletes
  `~/.claude/ghorc-statusline-backup.json`. Without that file it says so and changes nothing.
- **Stop the watchdog.** `node "<plugin>/scripts/watchdog.cjs" --stop`.
- **Uninstall.** `claude plugin uninstall ghorc@ghorc`; `.claude/ghorc.json` and the `<!-- ghorc -->` section of
  `CLAUDE.md` stay until you delete them.

## Debugging hooks and development

`GHORC_HOOK_DUMP=<file>` makes every hook append its raw stdin JSON, one line per call, to that file (off by default;
it contains tool arguments, so clean it before sharing). Use it to see which fields (`agent_type`, `agent_id`) Claude
Code really sends.

During development `claude --plugin-dir <path-to-ghorc>` loads the working tree; edits apply on the next start. The
checks are `npm test` (it runs only `tests/*.test.cjs`, so `examples/` never joins the run) and
`claude plugin validate .`. Tests set `GHORC_TMP` and `GHORC_WATCHDOG_ROOT` to temp directories and never touch the
real `~/.claude/projects`; one test fails on any Cyrillic character in the repository.

**Versioning.** Bump `version` in `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` and `package.json`
together and add a `CHANGELOG.md` entry; an installed copy sees no update without a version change. See also
[CONTRIBUTING.md](../CONTRIBUTING.md).
