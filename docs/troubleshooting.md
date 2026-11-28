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

Only with the opt-in keys of [isolation.md](isolation.md) set. Every text below starts with `isolation.subagents:` or
`worker profile:`; the full list with the reader's action is in that page.

- **A subagent call is refused with `isolation.subagents: ...`.** Confinement is on (`isolation.subagents: "on"`). The
  text names the cause: a tool outside the list, a path outside the project, a pattern that reaches outside, a write into
  `.git`, a command that is not on `isolation.commands`, or a variable, substitution or backtick in a command. The
  subagent reports back; the lead copies an outside file into `.claude/ghorc-out/`, or the owner adds an
  `isolation.extraDirs` entry, an `isolation.allowTools` regex or an `isolation.commands` entry.
- **Every subagent call is refused: ".claude/ghorc.json is invalid".** With the key on, an invalid config refuses all
  subagent calls. Run `node "<plugin>/scripts/check-config.cjs"` and fix the file.
- **"the confinement check failed (<message>)".** An internal error while the key is on. Run the config check; if it
  stays, the owner sets `isolation.subagents` to `"off"` and reports the message.
- **A worker start is refused with `worker profile: ...`.** The profile is on. For "the profile words are missing or out
  of order", an option that is not allowed, a doubled option or a missing environment word, run
  `node "<plugin>/scripts/worker-profile.cjs" --args` and copy the words; never type them from memory.
- **A worker start is refused with a start-state text** ("no pre-start check has passed", "Claude Code changed", "the
  profile changed", "the settings file ... is missing"). Run `node "<plugin>/scripts/worker-profile.cjs" --canary`; it
  prints `verdict: ok` when starts are allowed again. A Claude Code or ghorc update makes the verdict stale, and so does a
  config change.
- **The settings file or the outbox is gone.** An OS temp cleaner (Windows Storage Sense) removed it from the ghorc tmp
  directory. Run `--canary` again; it writes both. To keep them, set `GHORC_TMP` to a directory the cleaner does not
  touch.
- **"has a space or a quote".** The ghorc tmp directory or the plugin directory has a space or a quote, so the profile
  words cannot be plain words. Set `GHORC_TMP` to a path without one; a plugin directory with a space must be moved.
- **The pre-start check ended `failed`.** Tell the owner and do not rerun it in a loop. `log:` in its output is the
  session's event stream. `permission mode is default, not dontAsk` means `isolation.envScrub` is `true`, which Claude
  Code 2.1.332 does not allow with `dontAsk`; set it to `false`.
- **The pre-start check ended `silent` or `error`.** `silent`: run it once more; a second `silent` goes to the owner.
  `error`: the reason says what to fix (`claude` not found on `PATH`, a missing binary, no init event).
- **A profiled worker's report is not found.** It is in the outbox (`outbox:` line of `--args`), not in
  `.claude/ghorc-out/`; `NORESULT` and `GONE` name the path.
- **A profiled worker is refused a command.** Claude Code's "don't ask mode" text: the command is not on
  `isolation.commands` or `checks.fast`. The worker reports `BLOCKED` with the command; the owner adds it to the list if
  workers should run it.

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
