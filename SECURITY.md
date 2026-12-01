# Security

ghorc installs Claude Code hooks, so here is exactly what they do and do not do. Everything below is visible in
`hooks/hooks.json` and `scripts/`.

## What the hooks can do

- `read-guard.cjs` (PreToolUse on `Read` and screenshot/snapshot MCP tools, PostToolUse on `Edit|Write|NotebookEdit`):
  denies a tool call when a read budget is exceeded (repeated reads, PDF pages, image bytes, screenshots).
- `heavy-check-guard.cjs` (PreToolUse on `Bash|PowerShell`): denies commands that match `heavyCommands` patterns, and
  a few built-in ones for subagents (`claude -p`, `herdr agent start|prompt|send-keys`,
  `herdr pane run|send-keys|send-text`, `hc run|exec|keys|interrupt`, `hc send` except to the own parent).
- `session-start.cjs` (SessionStart): prints a short reminder and may start the transcript watchdog in the background.
- `tabs-guard.cjs` (PreToolUse on `Bash|PowerShell`, UserPromptSubmit, Stop, SessionStart; lead only): denies a tab or
  worker start that breaks the naming, model, effort, permission or limit rules, lists the lead's worker tabs, blocks
  Stop while one waits on a dialog or is finished but open, and may show a herdr notification. It runs `herdr agent
  list` / `hc ls --json` (and `herdr notification show`) to do that.
- `report-check.cjs` (SubagentStop and PreToolUse on `SubagentHandback`): acts for the agents `ghorc:red-team-critic`
  and `ghorc:evidence-scout` only, in every project. It reads the final message of that one agent and logs only the
  time, the event, the agent, the attempt and error kinds (words from a fixed list in the code, never a string from
  the report). It asks for one correction at most, and only after its counter file was written in a private tmp
  directory; if that is not possible it leaves no counter, asks for nothing and fails open.
- Deny decisions are rule-based and carry a reason; the hooks never rewrite a command or a file.

## Permission mode of the sessions ghorc starts

Workers and candidate leads start with default permissions (`worker.permissionArgs` and
`handoff.candidatePermissionArgs` are `[]`) until the owner chooses otherwise: `/ghorc:setup` asks, and
`setup.cjs --apply permissions --mode <bypass|acceptEdits|prompts>` writes the answer into `.claude/ghorc.json`. Neither
`--apply all` nor any other item picks a mode. With `bypass` a worker can edit and run anything in its worktree without
asking. What still holds then: ghorc's PreToolUse hooks deny as usual (verified with a worker's heavy check under
bypass), your deny rules apply, critical-path removals and `AskUserQuestion` still stop the session, and an
organization's `disableBypassPermissionsMode` setting turns the mode off.

## Opt-in isolation

Subagent confinement (`isolation.subagents`) and the worker profile (`isolation.workerProfile`, with a pre-start check)
are off by default and described in [docs/isolation.md](docs/isolation.md), limits included. A profiled worker runs
inside two layers: Claude Code's permission rules from a generated settings file, and ghorc's own hook judging every
path word of a command (an allowed command such as `git mv` or `pdftotext` takes paths the permission rules do not
judge). The pre-start check proves the second layer is active before a worker may start. Both are seat belts that judge
tool calls and command text; they are not a sandbox, and the page lists what they do not see (a start hidden in
`bash -c`, typed into a pane or made without `hc` or `herdr`; project code run by an allowed command; files such as
`CLAUDE.md`, `.vscode` and `.husky`, which are outside the protected set; the `hooks`, `enabledPlugins` and
`apiKeyHelper` keys of the project's settings). On native Windows there is no sandbox: the command list and the blocked
paths are a seat belt against mistakes, not a boundary against a worker that tries to get out, and an allowed command
such as `npm test` or `git commit` runs project code (tests, git hooks) with your full rights, and that code can read
and write anything you can. A hook that crashes or runs out of time lets a call through, except a profiled worker's
hook that cannot run and a confined command whose judging takes more than 3 seconds. The Linux sandbox block of the
profile was never run live.

Worker clones (`isolation.clone`, needs the worker profile, off by default) give a tab worker its own copy of the
project outside it, and `node scripts/clone.cjs take` copies the changed files back into a worktree for review. A
clone keeps a worker's file tools and its git away from your checkout; it does not contain the programs the worker
runs: on native Windows an allowed command still runs with your full rights, and the files a take copies are code that
your tests will run. `clone.cjs` is a command the lead runs, not a hook; it runs `git` against your repository (never
with the clone's config) and copies only regular files that pass its checks; it refuses a directory inside a clone as
the project (C-29), judges new files by the ignore rules of the base and never by a rule the worker wrote, and lists a
file that only a rule of the clone hides as not taken. The guard's refusal of a lead command that names a clone is a
check of the command text, a seat belt and not a boundary. What a take does not copy, what the guard does not see and
what was not run live: [docs/isolation.md](docs/isolation.md#worker-clones-known-limits).

## What the hooks cannot do

- They make no network calls: the scripts use no HTTP, socket or fetch API. (The agent `ghorc:evidence-scout` is not
  a hook: it uses Claude Code's WebSearch and WebFetch tools when a research task calls for sourced facts.)
- They do not send file contents, prompts or transcripts anywhere. The only child processes are `git` (project root
  lookup, status line), the watchdog itself, and the command you configure yourself as the watchdog `--notify` action.
- They read your project's `.claude/ghorc.json` and the Claude Code transcript directory (watchdog, size only); they
  do not read other projects. `/ghorc:setup` and the SessionStart reminder of a lead session also read the
  `enabledPlugins` of your user settings (in `CLAUDE_CONFIG_DIR`, else `~/.claude`), project settings and local
  settings, and `plugins/installed_plugins.json` in that directory. For an enabled plugin they only test whether
  `skills/methodology-driven-thinking/SKILL.md` exists in its install directory (existence, no contents; a network path
  is skipped).

## Leak guard and per-user files (0.16.0)

`scripts/check-public.cjs` checks what a push to a public remote would publish against a denylist you keep outside
every repository. It runs as a git pre-push hook (`--install-hook`) and reads local refs only; it makes no network
call of its own (in a partial clone git itself may download the objects a scan needs). It fails closed: with a
missing, empty or unparsable denylist a push to a public remote is blocked (exit code 2).
`--ci` prints neither a term nor file content. The hook is a file in one clone's `.git/`, so it does not cover a push
made by a worker clone, by the unattended runner (both run git with an empty hooks directory) or by a clone you did
not install it in. Flags and messages: [docs/features.md](docs/features.md#leak-guard).

A scan leaves out only what is already public: commits that the remote itself reports and tips the guard recorded for
the same push URL, spelled the same way, after a clean scan (`ghorc-check-public.seen` in the common git directory;
another spelling of the same repository costs a full scan). Remote-tracking refs are not trusted, so a re-pointed
remote is scanned from the root. In a shallow clone nothing is recorded and the hook says on stderr that the history
is truncated. For a remote that is already public the owner runs `check-public.cjs --baseline <remote>` once after
`--install-hook`; it exits 2 for a missing remote, a shallow clone and a remote whose URL is not among its push URLs.
Never run it after `git remote set-url`: the guard cannot tell a re-pointed remote from an unchanged one, and the old
history would count as public (run `git fetch --prune <remote>` first if in doubt).
A changed denylist, allowlist or guard text rescans everything. A ref that points to a tree or a blob is a finding.
A binary file is scanned as text too (about 0.4 s per MB). A foreign pre-push hook gets the guard block pasted at its
top; `--preflight` accepts it only with the exact printed lines (a call followed by `|| true`, `; exit 0` or `&` does
not count) and reports the hook as missing otherwise.

`~/.ghorc/` holds `denylist.txt` and `user.json` (`GHORC_HOME`, `GHORC_DENYLIST_FILE` and `GHORC_USER_FILE` move
them). No Claude Code hook of ghorc reads `denylist.txt`; only the pre-push guard does. The setup item `denylist`
checks only that the file exists.

Local-files mode (setup item `localFiles`) adds `.claude/ghorc.json` to `.git/info/exclude`, so a shared repository
does not get a file you do not own. It refuses "no" in a public repository and warns when the file is already tracked.

## Failure behavior

On an internal error (bad stdin, unreadable state, exception) the guard hooks fail open: the tool call proceeds. The
one exception is an invalid `.claude/ghorc.json` (bad JSON, wrong type, broken regex): then the heavy-command guard
denies heavy commands with the reason until the file is fixed. The opt-in isolation checks are the exception the other
way: while `isolation.subagents` is `"on"` an internal error or an invalid config refuses a subagent's call (the key
counts as on for every value except absent, `"off"`, `false` and `null`; a command not judged within 3 seconds is
refused too), a profiled worker session is confined the same way whatever that key says (and its call is refused when
the hook cannot run), and with `isolation.workerProfile` on a worker start is refused until the config is valid and the
pre-start check has passed, and also when the config that had the profile on has gone missing during the session.

## Where state lives

Per-session read counters, watchdog pid, state and log files, and the config validation cache live in
`<os tmp dir>/ghorc-<user>` (`GHORC_TMP` replaces that path). The status line writes
`<os tmp>/ghorc-<user>/ctx/<root hash>/ctx-<session_id>.json` there too, never into the project.
With `isolation.clone` on, worker clones and their registry live in `<os tmp>/ghorc-<user>/clones-<root hash>/`;
the cleanup never deletes them. `report-check.cjs` keeps `report-checks.jsonl` there (renamed to `.jsonl.1` at 1 MB)
and a counter file per agent run under `report-retries/` (files older than 7 days are removed when it writes). It sets
a tmp directory of yours that others can write to back to 0700, and does nothing when the directory is a link or
another user's, or when the log path is a link.
`GHORC_HOOK_DUMP=<file>`, if you set it, appends raw hook input to that file; it is off by default, so remove the dump
when you share it, because it contains tool arguments.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private vulnerability reporting on the
repository (Security tab, "Report a vulnerability"). Include the ghorc version, the hook involved and a minimal
reproduction. I aim to reply within a week.
