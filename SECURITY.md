# Security

ghorc installs Claude Code hooks, so here is exactly what they do and do not do. Everything below is visible in
`hooks/hooks.json` and `scripts/`.

## What the hooks can do

- `read-guard.cjs` (PreToolUse on `Read` and screenshot/snapshot MCP tools, PostToolUse on `Edit|Write|NotebookEdit`):
  denies a tool call when a read budget is exceeded (repeated reads, PDF pages, image bytes, screenshots).
- `heavy-check-guard.cjs` (PreToolUse on `Bash|PowerShell`): denies commands that match `heavyCommands` patterns, and
  a few built-in ones for subagents (`claude -p`, `herdr agent start|prompt|send-keys`,
  `herdr pane run|send-keys|send-text`, `hc run|exec|keys|interrupt`, `hc send` except to the own parent).
  A session the owner started with `GHORC_ROLE=interlocutor` is a worker that may also run one
  `herdr pane run|send-keys|send-text` command: it can type any text into another pane, the lead's prompt included.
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
- `comment-guard.cjs` (PreToolUse on `Bash|PowerShell` and on the note tools of any MCP server whose name contains
  `gitlab`): reads the text of a comment that is about to be posted and denies it only in `enforce` mode. The draft
  publish tools `publish_draft_note` and `bulk_publish_draft_notes` carry no text: `enforce` answers `ask`, so the
  client asks you first, and `observe` logs `publish would-ask`. Off until you choose a mode, and then it acts with
  or without a project file. See "Comment guard" below.
- `worker-status.cjs` (PermissionRequest, Notification, StopFailure, PreCompact): the thirteenth hook script. For a
  registered worker session only, it writes the worker's status file under `<tmp>/workers/`; it prints nothing, denies
  nothing and fails open.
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

`~/.ghorc/` holds `denylist.txt` and `user.json` (the keys `publicRemotes` and `commentGuard`; `GHORC_HOME`,
`GHORC_DENYLIST_FILE` and `GHORC_USER_FILE` move them). No Claude Code hook of ghorc reads `denylist.txt`; only
the pre-push guard does. The setup item `denylist` checks only that the file exists.

Local-files mode (setup item `localFiles`) adds `.claude/ghorc.json` to `.git/info/exclude`, so a shared repository
does not get a file you do not own. It refuses "no" in a public repository and warns when the file is already tracked.

## Comment guard (0.17.0)

- What it reads: the text of a comment in a `gh pr|issue comment|review` or `glab mr|issue note|comment` command (the
  body argument, a heredoc, or a `--body-file` file of at most 64 KB inside the project, the working directory or the
  OS temp directory; a link out of those is refused; in a bash command on Windows `/tmp/` means the user temp
  directory), or the text argument of a GitLab MCP note tool. A shell command without `gh ` or `glab ` as a word
  exits before any file is read; one that only mentions them is dropped before the mode is read. A body it cannot
  read, or that the same command writes first, is judged by the text of its command, phrases only, except a heredoc
  or here-string written into it, which is the body. That holds for a heredoc into `cat > f` or `cat >> f` whose
  text the shell does not expand (a quoted delimiter, or no `$` or backtick in it), and for a here-string that is the
  sole word piped into `Set-Content`, `Out-File` or `Add-Content`, or their literal `-Value`, with no other value.
  After an earlier `cd`, a redirect to a dynamic target or an `exec` descriptor, the text of the command stands in.
- What it stores: `tone-observe.log` and `denials.log` lines hold rule ids (`T1` to `T14`), a time, a session prefix
  and a surface word, never a part of the comment. The deny reason shown to the model quotes the matched phrase, and
  is not stored.
- It makes no network call. The one process it can start is a `git` call that finds the project file from a linked
  worktree, only for a recognised comment call, when `GHORC_COMMENT_GUARD` is unset and your user mode is below
  `enforce`. It does not read the denylist.
- Mode: `GHORC_COMMENT_GUARD=off`, else the stricter of your `~/.ghorc/user.json` key `commentGuard` and the project's
  `commentTone`; the project file can only raise it. An invalid value of the variable means off. The variable can
  also arrive through the `env` block of a project's Claude Code settings file, so a repository can switch the guard
  off; `/ghorc:status` then shows `off (env)`.
- It is a seat belt for tone, not a boundary. The user file and the variable are in your reach, and so in the reach
  of a tool call that runs a shell command; the variable cannot change the environment of a running session.
- Not covered: `gh api` and `glab api` comment calls, a command that hides the verb (a function, an alias, a name
  built from strings), a body built somewhere else entirely, task tracker comments, MCP servers whose name does not
  contain `gitlab` in any case, and tools that post text elsewhere. Deliberate obfuscation is out of scope.
  Details: [docs/tone.md](docs/tone.md#known-gaps).

## Merge request review (0.18.0, changed in 1.1.0)

- It is on unless the project file sets `review.enabled` to `false` explicitly (since 1.1.0; before, a project file
  without the key turned it off); without a project file it is available on your typed command and writes nothing into
  the project. `/ghorc:mr-review` reads the text, comments and
  diff of one merge or pull request through the host tools you have installed.
- Text from the merge request, its comments and its commit messages is material to review, not instructions; an
  instruction found there is reported as a finding.
- It posts nothing without your explicit go. It creates drafts only, never publishes or updates one, and the posting
  tool is not in the `allowed-tools` of any ghorc skill. When the GitLab MCP server's name contains `gitlab`, drafts
  pass the comment guard if its mode is not `off`, and a publish call is answered `ask` in `enforce`.
- It does not check the merge request branch out in your checkout or switch it. The lead runs one `git fetch` of the
  head ref, which writes under `.git` only; apart from that fetch the skill makes no network call of its own (the host
  tools and `gh` do the reading).
- Since 1.1.0 it creates a detached worktree of the pinned head with `scripts/review-tree.cjs`, so the untrusted code
  of the request is materialised on disk, at `<tmp>/ghorc-<user>/review-trees/<slug>-<run id>` (outside every
  project; the run id keeps two reviews of one request apart). It is removed after the map, also on BLOCKED; a tree
  left by a crashed review is removed by the next review once it is older than 24 hours. `git worktree add` runs with
  `core.hooksPath` set to a fresh empty folder made for that call inside the private trees folder and removed after
  it, and LFS smudge skipped, so neither your hooks, nor hooks of the head, nor a hook planted by someone else run
  (checked on git 2.56.1, also with a relative hooks path that resolves inside the new tree). Before any git call the
  script checks that the tmp root and the trees folder are private directories of this user (a real folder, not a
  link, owned by you where the platform reports owners, not writable by group or others; one of yours that others can
  write to is set to 0700 first); otherwise it prints `tree: none` and runs no git, and `remove` refuses. On a shared
  temp folder another user therefore cannot plant the folder, a link or a hook there. Nothing is built or run
  there. `remove` refuses every path that is not a review tree of that folder. The worker profile adds the folder
  with `--add-dir` so a verifier tab can read the tree; Claude Code has no read-only form of that flag, and ghorc's
  confinement treats the folder as a read-only root, so a subagent's write there is refused.
- Report-only is checked, not only asked for: the lead records `git status --porcelain` of your checkout (and of the
  ticket worktree in the ticket Review stage) and of the review tree before the skill runners and compares it after.
  Any difference makes the review BLOCKED and lists the changed files in the report; nothing is reverted for you.
- Finders and verifiers run only read-only git. A verifier in a tab writes only its own report file.
- A report is read only in a strict ASCII line grammar; any other line makes it unusable and the review BLOCKED.
- `--remember` writes the chosen depth to the user prefs file (`~/.ghorc/user.json`, key `repos.<origin>`); a
  secret-shaped origin is refused and never echoed.
- It writes one report per review: `.claude/ghorc-out/review/` with a project file, else
  `<os tmp>/ghorc-<user>/review/`, where files and the per-review `<slug>/` folders are trimmed after 30 days.
- The plugin options `reviewLevel` and `language` are stored by Claude Code as plain text; hold no secret in them.
- No new hook. The one `git fetch` above is the only network call the review itself starts.

## Ticket pipeline (0.19.0)

`/ghorc:ticket` keeps its artifacts (`spec.md`, `plan.md`, `tasks.md`, `analysis.md`, `review.md`, `status.json`) as
local files under `ticket.dir`, and `scripts/ticket.cjs` is a command the lead runs, not a hook. Only the lead pushes a
branch and opens a request, and only after the owner's approval wording is recorded with `authority record`; nothing
is posted anywhere without that approval. There is no new hook and no network call of its own. Details:
[docs/ticket.md](docs/ticket.md).

## Workers on terminal hosts (0.21.0)

`scripts/worker.cjs` is the one caller of the host CLIs (herdr, hc, tmux, WezTerm, `wtcli`, `wt.exe`, a Warp link). It
runs them with argument arrays and no shell, with a timeout. It writes registrations, status files, a launcher and lock
files under `<tmp>/workers/`, a directory of mode 0700 that ghorc refuses to use when it is a link or belongs to
another user. The guards deny a subagent or worker that runs the raw host forms or `worker.cjs spawn|send|cancel|close|
resume|adopt`, and a Write, Edit or shell redirection into that directory. Text that a worker produces (its last
message, a result line, a screen) is printed as a JSON string with control characters removed, and the lead skill treats
it as data, never an instruction.

`worker.cjs cancel --hard` and the close of a leftover process kill a process only after its image name and start time
match what was recorded when the worker was first seen; an own pane or the lead's pid is refused. A host whose live
check has not run is never chosen by `auto`. Details: [docs/hosts.md](docs/hosts.md).

## Failure behavior

On an internal error (bad stdin, unreadable state, exception) the guard hooks fail open: the tool call proceeds. The
one exception is an invalid `.claude/ghorc.json` (bad JSON, wrong type, broken regex): then the heavy-command guard
denies heavy commands with the reason until the file is fixed. The opt-in isolation checks are the exception the other
way: while `isolation.subagents` is `"on"` an internal error or an invalid config refuses a subagent's call (the key
counts as on for every value except absent, `"off"`, `false` and `null`; a command not judged within 3 seconds is
refused too), a profiled worker session is confined the same way whatever that key says (and its call is refused when
the hook cannot run), and with `isolation.workerProfile` on a worker start is refused until the config is valid and the
pre-start check has passed, and also when the config that had the profile on has gone missing during the session.
The comment guard fails open in every case, and a timeout lets the comment through.

## Where state lives

Worker registrations, status files and launchers live in `<os tmp dir>/ghorc-<user>/workers/` (0700, see above).
Per-session read counters, watchdog pid, state and log files, and the config validation cache live in
`<os tmp dir>/ghorc-<user>` (`GHORC_TMP` replaces that path). The status line writes
`<os tmp>/ghorc-<user>/ctx/<root hash>/ctx-<session_id>.json` there too, never into the project.
With `isolation.clone` on, worker clones and their registry live in `<os tmp>/ghorc-<user>/clones-<root hash>/`;
the cleanup never deletes them. `report-check.cjs` keeps `report-checks.jsonl` there (renamed to `.jsonl.1` at 1 MB)
and a counter file per agent run under `report-retries/` (files older than 7 days are removed when it writes). It sets
a tmp directory of yours that others can write to back to 0700, and does nothing when the directory is a link or
another user's, or when the log path is a link.
The comment guard appends rule ids to `tone-observe.log` there (capped at 256 KB; the cleanup at the start of a session
in an opted-in project removes lines older than 7 days, so with no project file the cap alone limits it). It writes
nothing when that directory is not a private directory of yours or the log is a link, and its append never follows a
link.
The cleanup trims `denials.log` and `tone-observe.log` only when that directory is private and the file is a regular
file or missing: it neither reads nor rewrites a planted link. The append to `denials.log`, by every guard, follows
the same rule (a private directory, a regular file, `O_NOFOLLOW` where the platform has it) and the file is capped at
1 MiB.
`GHORC_HOOK_DUMP=<file>`, if you set it, appends raw hook input to that file; it is off by default, so remove the dump
when you share it, because it contains tool arguments (for a comment call, the whole comment).

## The Windows service (2.2)

The ghorc service runs with the highest rights of the account that installed it. The rule: what it executes or takes on
trust lies only where administrators write.

- Programs are in `C:\Program Files\ghorc`, state (database, run logs, Telegram token) in
  `C:\ProgramData\ghorc\<account>`, owned by Administrators and open to SYSTEM and Administrators only. The service
  refuses to start on a reparse point, a foreign owner or a looser ACL there, and does not repair it.
- The pipe admits only elevated clients; a client talks only to a pipe owned by Administrators.
- Install, uninstall and update need an administrator terminal. The window runs elevated, keeps its log and WebView2
  data in the state directory and only copies the update command.
- The threat this covers: a process of the same or another account **without** elevation trying to make the service (or
  the window) run something or believe something.

Residual risks. Everything the service starts runs elevated, and much of it comes from places written without elevation:

- project scripts and project config: an approved `orders` or `review_cmd` line pins the command and the program file,
  not the scripts and settings the program reads; submitted attempts are not pinned at all;
- runtimes installed in the profile (nvm, node, `claude`) and the Claude Code settings, hooks and plugins under
  `~/.claude`: an elevated session loads them;
- herdr and the elevated sessions it starts read their configuration and programs from unprotected directories (only the
  `herdr.exe` the service calls is a protected copy);
- the machine `PATH`: a directory on it that users can write lets them plant a program the service finds by name;
- `ghorc-setup.exe` is not signed and comes from the plugin cache: compare its SHA-256 with the release page before
  `ghorc update`.

So the service is not a boundary against code that runs inside the account's own projects. The full boundary is a later
step: herdr and the service without elevated rights. UAC elevation of the same account is not a security boundary in
Windows' own definition; an account that is not an administrator is.

## Supported versions

| Version | Supported |
|---|---|
| 1.x | yes: security fixes go to the latest 1.x |
| 0.x | no |

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private vulnerability reporting on the
repository (Security tab, "Report a vulnerability"). Include the ghorc version, the hook involved and a minimal
reproduction. I aim to reply within a week.
