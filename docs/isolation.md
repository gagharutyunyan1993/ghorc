# Isolation (opt-in)

Three features keep subagents and tab workers inside tighter bounds than ghorc's other hooks do. All three are off by
default: with every key below absent, ghorc behaves exactly as in 0.11.5 and no hook entry is added. They are owner
decisions, so `/ghorc:setup` asks about them (items `confine` and `workerProfile`) and `--apply all` never picks them.

| Feature | Key | Who it binds | Page section |
|---|---|---|---|
| Subagent confinement | `isolation.subagents` (`"off"` / `"on"`) | subagents (Agent tool calls) | [below](#subagent-confinement) |
| Worker profile | `isolation.workerProfile` (`false` / `true`) | tab workers started on hc or herdr | [below](#worker-profile) |
| Pre-start check | none (part of the profile) | decides whether a profiled worker may start | [below](#pre-start-check) |

The checks are a seat belt, not a sandbox: they judge tool calls and command text. What they do not cover is listed
under [Limits](#limits); read it before you rely on either feature.

## Subagent confinement

**What it does.** With `isolation.subagents` set to `"on"`, every PreToolUse call of a subagent (a hook input with
`agent_id`) is checked by a branch of `context-guard.cjs`, which already runs on every tool call, so no hook process
is added. The main session is never checked. A call is refused unless all of these hold:

- **Tool.** The tool is one of `Read, Write, Edit, MultiEdit, NotebookEdit, Glob, Grep, Bash, PowerShell, BashOutput,
  KillShell, TaskStop, TodoWrite, TaskCreate, TaskUpdate, TaskList, TaskGet, Skill, ToolSearch, SendMessage,
  SubagentHandback, StructuredOutput`, or a name that matches a regex of `isolation.allowTools`. The agent type
  `ghorc:consult` also keeps the chrome MCP tools (`mcp__chrome-devtools__*`, `mcp__claude-in-chrome__*`). WebFetch,
  WebSearch, Agent, Task, Monitor, other MCP tools and unknown tools are refused.
- **Paths.** Every top-level string field of the tool input named `file_path`, `notebook_path`, `path`, or ending in
  `Path`, `File`, `Dir`, `_path`, `_file`, `_dir` is resolved against the call's cwd, links and junctions followed. The
  write tools (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`) and every MCP tool need a path inside a writable root; the
  other tools need one inside a readable root.
  - Writable roots: the project directory; `<main checkout>/.claude/ghorc-out` when the project directory is a linked
    worktree; the session's memory directory (`memory` next to the session transcript); every `isolation.extraDirs`
    entry.
  - Readable roots: the writable roots plus the plugin directory (a subagent may read the plugin, never change it).
- **Patterns.** A `Glob` `pattern` or a `Grep` `glob` may not be absolute, start with `~` or a drive letter, or contain
  a `..` path segment. Give the directory in `path` and keep the pattern relative.
- **Shell.** A `Bash` or `PowerShell` command is refused when it uses a variable, a substitution or a backtick (`$name`,
  `${...}`, `$(...)`, `` `...` ``; in PowerShell `$name`, `${...}`, `$(...)`), because they hide paths. Otherwise
  the command is cut into segments (at `&&`, `||`, `;`, `|` and newlines, quoted text blanked) and every segment must
  equal or start with an entry of the command list (`isolation.commands`, then `checks.fast` when it is a non-empty
  string); a leading `NAME=value` fails that check. Last, every path word of the raw text (quoted ones too: a word
  that starts with `/`, `~`, `\\` or `X:\` / `X:/`, or has a `..` segment; `/dev/null` is exempt) must lie inside a
  readable root.

**What each shipped role needs with the key on.**
- `ghorc:scout`, `ghorc:reviewer`, `ghorc:reviewer-critical`, `ghorc:log-reader`: Read, Grep and Glob inside the project,
  the read commands of the default list, and the report Write into `.claude/ghorc-out/` (a writable root). A log
  outside the project needs the lead to copy it in, or an `isolation.extraDirs` entry.
- `ghorc:implementer`, `ghorc:integrator`, `ghorc:release`: Edit and Write inside the project, `git add`, `git commit`,
  `git restore`, `git mv` and `git rm` (default list), and tests through `checks.fast`; writes into a `.git` directory
  are refused. A build or install command runs
  only if the owner adds it to `isolation.commands`.
- `ghorc:media`: `pdftotext` and `pdftoppm` (default list) on files inside the project; the lead copies attachments into
  `.claude/ghorc-out/` first.
- `ghorc:consult`: the chrome MCP tools; the path arguments of those tools are confined like any other.
- The project's own `Explore` template (Read, Glob, Grep) works unchanged.

**Switch it on.** `/ghorc:setup` item `confine` (`setup.cjs --apply confine --confine on`; `off` writes the 0.11.5
behaviour), or set the key by hand. `node scripts/check-config.cjs` validates the file.

| Key | Type | Default | Fatal problem text |
|---|---|---|---|
| `isolation.subagents` | string | `"off"` | `isolation.subagents: expected "off" or "on", got <v>` |
| `isolation.extraDirs` | array | `[]` | `isolation.extraDirs[<i>]: not an absolute path` |
| `isolation.allowTools` | array | `[]` | `isolation.allowTools[<i>]: <RegExp error message>` |
| `isolation.commands` | array | list below | `isolation.commands[<i>]: must be a non-empty command without ( ) or a line break` |

Default `isolation.commands`: `git status`, `git diff`, `git log`, `git show`, `git add`, `git commit`, `git restore`,
`git mv`, `git rm`, `git rev-parse`, `git ls-files`, `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `pdftotext`,
`pdftoppm`, `hc send`. A project list replaces the default (arrays are replaced). The same list feeds the worker
profile. `rg`, `sort`, `uniq` and `git grep` are not on it: they take options that run another program or write a file
(`rg --pre`, `sort --compress-program`, `sort -o`, `git grep --open-files-in-pager`), and the Grep tool covers search.
Each entry allows every argument of that program (see [Limits](#limits)).

**Refusals and what to do.** Every refusal is logged to the denial log. The reader of the path, tool, pattern and
command refusals is the subagent (it reports back to the lead); the owner or the lead acts on the last two.

- `isolation.subagents: <tool> is not available to a subagent while subagent confinement is on. Work with Read, Grep,
  Glob, Edit, Write and the commands of isolation.commands inside the project, or report back to the lead;
  isolation.allowTools adds a tool.` The subagent reports back; the owner adds a regex to `isolation.allowTools` if the
  tool is needed.
- `isolation.subagents: <path> is outside the project (<project dir>). A subagent may use the project, its
  .claude/ghorc-out, the session memory directory and isolation.extraDirs; the lead copies an outside file into
  .claude/ghorc-out first.` The lead copies the file in, or the owner adds the directory to `isolation.extraDirs`.
- `isolation.subagents: <path> is in the plugin directory, which a subagent may read but not change.` Nothing to fix:
  the plugin is read-only for a subagent.
- `isolation.subagents: <path> is inside a .git directory, which a subagent may not change (git settings and hooks run
  programs).` A write tool whose path has a `.git` segment (compared without case) is refused, also inside the project;
  reads there stay allowed. Use git commands from the list instead, or report back to the lead.
- `isolation.subagents: the <field> pattern <value> reaches outside the project (absolute, ~, .. or a drive letter):
  pass the directory in path and keep the pattern relative.` Rewrite the call.
- `isolation.subagents: "<segment, at most 80 chars>" is not on isolation.commands, so a subagent may not run it while
  confinement is on. Report back to the lead, or the owner adds the command to isolation.commands.` The subagent
  reports back; the owner adds the command if subagents should run it.
- `isolation.subagents: a subagent command may not use variables, substitutions or backticks while confinement is on
  (they hide paths): write the values out.` Rewrite the command with the values written out.
- `isolation.subagents: the command names <path>, outside the project (<project dir>); a subagent's commands stay
  inside the project, its .claude/ghorc-out, the memory directory and isolation.extraDirs.` Same remedy as the
  outside-path refusal above.
- `isolation.subagents: .claude/ghorc.json is invalid (<reason>), so subagent confinement cannot be trusted and every
  subagent tool call is refused. Fix the file (node scripts/check-config.cjs).` The lead fixes the config; the fix is
  seen at once.
- `isolation.subagents: the confinement check failed (<message>), so the call is refused (fail-closed while
  isolation.subagents is "on"). Run node scripts/check-config.cjs; the owner can set isolation.subagents to "off".`
  The check hit an internal error. Run the config check; if the error stays, the owner sets the key to `"off"` and
  reports the message.

**Failure behaviour.** While the key is on, the branch never throws: an internal error and an invalid
`.claude/ghorc.json` refuse the call (the key is read first from the raw file text, so a file that does not parse still
counts as on). With the key off, or absent, nothing is checked. The two cases that still let a call through are in
[Limits](#limits).

**Cost.** The main session pays nothing (one property test). A subagent call in a project with no config pays the
config lookup read-guard already does; with the key off, one extra file read; with the key on, the resolution of 1-3
paths and, for a shell command, one parse: about 1-5 ms, plus one git call per session when the project is a linked
worktree outside `.claude/worktrees/`.

## Worker profile

**What it does.** With `isolation.workerProfile` set to `true`, every tab worker start (role worker; not a `lead-*`
tab, not a long-lived `full`, `runner` or `train` tab) must carry the profile words. The words are computed by code from
the config and this machine, printed by `node "<plugin>/scripts/worker-profile.cjs" --args`, and checked by the tabs
guard. The lead copies them; it never types them from memory, and the guard refuses a start that differs. A profiled
worker runs with:

- `--permission-mode dontAsk`: no prompts; anything not allowed is denied with Claude Code's "don't ask mode" text.
- An exact command list: the Bash commands of `isolation.commands` and `checks.fast` (as `Bash(<entry>:*)` allow
  rules). Claude Code's own read-only commands also run without a rule in this mode.
- File tools bound to the worker's directory and its outbox: the settings file sets
  `permissions.blockReadsOutsideWorkingDirectories` and `blockWritesOutsideWorkingDirectories` to `true`, and the
  allow rules for `Read`, `Glob`, `Grep`, `Edit` and `Write` are bare (each only when it is in `isolation.workerTools`).
- No MCP servers (`--strict-mcp-config`, which also removes the connectors `--plugin-dir` would pull in).
- Only the tools of `isolation.workerTools` (`--tools`).
- No user settings, user plugins, user hooks or user MCP (`--setting-sources project`); ghorc itself is loaded through
  `--plugin-dir`, so its hooks still run and see `GHORC_ROLE=worker`.
- The four GitHub token variables (`isolation.dropEnv`) removed from the worker's environment.
- On Linux and WSL2 with `isolation.sandbox` `"auto"`, the Claude Code sandbox block (see Limits: not run live).

What a profiled worker loses against a worker that runs in bypass mode: prompts; every shell command that is not on the
list (except the read-only commands above); file access outside its cwd and the outbox; MCP, web tools, subagents
(there is no `Agent` tool), Skill, PowerShell; user settings, plugins and hooks and your `~/.claude/CLAUDE.md`; and the
four dropped token variables. It keeps: git read and commit commands, `checks.fast`, the read filters,
`pdftotext`/`pdftoppm`, and `hc send` to its parent. It does not get `git push`, installs, `checks.full` (the lead's) or
network tools unless you add them to `isolation.commands`.

**Switch it on.**
1. `/ghorc:setup` item `workerProfile` (`setup.cjs --apply workerProfile --profile on`). It writes
   `isolation.workerProfile`, sets `worker.permissionArgs` to `[]` (the profile sets the permission mode) and prints the
   next step: `node "<plugin>/scripts/worker-profile.cjs" --canary`. With the profile on, item `permissions` writes only
   `handoff.candidatePermissionArgs`.
2. Run that `--canary` command ([Pre-start check](#pre-start-check)). Worker starts stay refused until it prints
   `verdict: ok`.

| Key | Type | Default | Fatal problem text |
|---|---|---|---|
| `isolation.workerProfile` | boolean | `false` | `isolation.workerProfile: worker.permissionArgs must be [] while the worker profile is on (the profile sets the permission mode)` |
| `isolation.workerTools` | array | `["Read","Glob","Grep","Edit","Write","Bash"]` | `isolation.workerTools: must name at least one tool`; `isolation.workerTools[<i>]: not a tool name (letters only)` |
| `isolation.envScrub` | boolean | `false` | none |
| `isolation.dropEnv` | array | `["GH_TOKEN","GITHUB_TOKEN","GH_ENTERPRISE_TOKEN","GITHUB_ENTERPRISE_TOKEN"]` | `isolation.dropEnv[<i>]: not an environment variable name` |
| `isolation.sandbox` | string | `"auto"` | `isolation.sandbox: expected "auto" or "off", got <v>` |
| `isolation.allowedDomains` | array | `[]` | `isolation.allowedDomains[<i>]: not a domain name` |
| `isolation.denyRead` | array | `["~/.ssh","~/.aws","~/.config/gh","~/.claude","~/.git-credentials","~/.netrc","~/.docker"]` | `isolation.denyRead[<i>]: must be a non-empty path` |

`isolation.commands` is shared with subagent confinement. `isolation.sandbox` `"auto"` means the sandbox block on Linux
(WSL2 included) and none elsewhere; `allowedDomains` and `denyRead` fill that block (no network by default).

**Environment.** The default words set `GHORC_ROLE=worker` and remove the `isolation.dropEnv` names. They do not scrub
other variables: credentials in the lead's environment other than those four names reach a worker's commands unless you
name them in `isolation.dropEnv`. `isolation.envScrub: true` adds `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` to the words,
which removes more credentials from shell subprocesses; but on Claude Code 2.1.332 that variable makes the session start
in `permissionMode` `default` instead of `dontAsk` (a worker would then stop on prompts, which the profile exists to
remove), so the pre-start check ends `failed` with `permission mode is default, not dontAsk` and starts stay refused.
Leave it `false` on that version.

**The words.** `node "<plugin>/scripts/worker-profile.cjs" --args [--cwd <dir>]` prints exactly five lines:

```
claude: <claude words>
hc env: <-u NAME ...> <NAME=value ...>
herdr env: --env NAME=value ... --env NAME= ...
outbox: <O>
check: <start state text>
```

With the profile off it prints `worker profile: off (isolation.workerProfile is false)` and exits 1. The claude words
are one contiguous run in this order, with forward slashes in paths:

```
--setting-sources project --settings <S> --plugin-dir <P> --add-dir <O> --strict-mcp-config --tools <T> --permission-mode dontAsk
```

`<S>` is the settings file `<ghorc tmp dir>/worker-settings-<root hash>.json`, `<P>` the plugin directory, `<O>` the
outbox `<ghorc tmp dir>/worker-out-<root hash>` and `<T>` the tools of `isolation.workerTools` joined with `,`. They hold
this machine's paths and change with each ghorc update, which is why they are never stored in `worker.permissionArgs`.
The `check:` line is the start state (see [Pre-start check](#pre-start-check)): if it is not the `worker starts are
allowed` text, the start will be refused.

**Start lines.** `<profile words>` is the `claude:` line of `--args`. With the default `isolation.envScrub: false` the
environment words are `GHORC_ROLE=worker` and the removal of the four token names.

hc (bash and PowerShell; on Linux `env` and `claude` are plain names). The command is one line; it is wrapped here:

```
hc run --bg --name <n> --cwd <dir> "C:\Program Files\Git\usr\bin\env.exe" -u GH_TOKEN -u GITHUB_TOKEN
  -u GH_ENTERPRISE_TOKEN -u GITHUB_ENTERPRISE_TOKEN GHORC_ROLE=worker claude.exe -n <n> --model <m> --effort <e>
  <profile words> "Read <O>/<n>-brief.md and do the task in it."
```

herdr, bash (from PowerShell use `--workspace $env:HERDR_WORKSPACE_ID` and no `MSYS_NO_PATHCONV=1`):

```
herdr tab create --workspace "$HERDR_WORKSPACE_ID" --no-focus --label <n> --cwd <dir> --env GHORC_ROLE=worker
  --env GH_TOKEN= --env GITHUB_TOKEN= --env GH_ENTERPRISE_TOKEN= --env GITHUB_ENTERPRISE_TOKEN=
herdr pane wait-output <pane_id> --regex '[>$#%] ?$' --timeout 15000
herdr agent start <n> --kind claude --pane <pane_id> -- -n <n> --model <m> --effort <e> <profile words>
herdr pane read <pane_id> --source recent --lines 40
MSYS_NO_PATHCONV=1 herdr pane run <pane_id> "Read <O>/<n>-brief.md and do the task in it."
```

`tab create` is one command and `agent start` another, as without the profile. On herdr a dropped name is set to an
empty value, so in the worker it is an empty string, not unset; that was confirmed live. With `isolation.envScrub: true`
add `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` after `GHORC_ROLE=worker` (hc) or as `--env CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`
(herdr). Use the `hc env:` and `herdr env:` lines of `--args` rather than assembling either by hand.

**Briefs and reports.** A profiled worker reads its brief from, and writes its report to, the outbox `<O>` that `--args`
prints (`outbox:`), not `.claude/ghorc-out/`: `.claude` is a protected path in `dontAsk` mode and allow rules cannot
pre-approve it. The lead writes the brief to `<O>/<n>-brief.md`; the report is `<O>/<n>.md`, with the result line
last as usual. The tabs guard reads reports there too (the newest file with a result line wins), and the `NORESULT`
and `GONE` flags name the outbox path. Lead tabs keep `.claude/ghorc-out/`.

**What the tabs guard checks at a worker start.** In order, with the profile on:
1. The claude arguments contain the profile words as one run (`--args` order).
2. Besides the profile words, the claude arguments hold only `-n <name>` (or `--name`), `--model <m>`, `--effort <e>`
   (also in the `--x=y` form) and positional words (the task of the hc form). Any other word that starts with `-` is
   refused.
3. Each profile option appears once (the `--x=y` form counts).
4. hc: every environment word is an assignment among the `env` words, and every dropped name is unset (`env -u NAME`)
   or the environment is cleared with `-i`. An assignment that contradicts a profile word (`GHORC_ROLE=lead`,
   `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0`) is refused, and so is an assignment of a dropped name, also with an empty value
   (`GH_TOKEN=abc`).
5. herdr: a worker `tab create` carries `--env <word>` for each set word and `--env NAME=` for each dropped name; the
   same word with another value, or a dropped name with a non-empty value, is refused.
6. The start state allows a start ([Pre-start check](#pre-start-check)); its text is the refusal.

A refusal shows the corrected form where the guard can build one: it appends the missing words (claude words before the
task, environment words after `env` or as `--env`). With `.claude/ghorc.json` invalid and the profile on, an agent start
is refused instead of passing unchecked. Every start rule of 0.11.5 (name, model, effort, role, env options, runners,
duplicates, limits) still applies.

**Refusals and what to do.** The reader is the lead. For the first six, run `--args` and copy the words.

- `worker profile: the profile words are missing or out of order; they go after the other claude arguments as one run:
  <words> (print them with node "<plugin>/scripts/worker-profile.cjs" --args).`
- `worker profile: <opt> is not allowed in a worker start while isolation.workerProfile is on: only -n, --model, --effort
  and the profile words are (anything else could widen or replace the profile).` Remove the option. An option the check
  did not foresee would not be covered by the pre-start verdict, which is why the list is closed.
- `worker profile: <opt> appears more than once; only the profile's own value is allowed.`
- `worker profile: <word> is missing in front of claude (env <word> claude ...).` (also shown when the word is
  contradicted; the text names the profile's word)
- `worker profile: <NAME> must be removed from the worker's environment: env -u <NAME> ... claude (or env -i).`
- `worker profile: a worker tab needs --env <word> on herdr tab create.`
- `tabs-guard: .claude/ghorc.json is invalid (<reason>) and isolation.workerProfile is on, so worker starts are refused
  until it is fixed (node scripts/check-config.cjs).` Fix the config; this is the one place where an invalid config
  denies a worker start.

## Pre-start check

**What it is.** `node "<plugin>/scripts/worker-profile.cjs" --canary [--cwd <dir>]`, run by the owner or the lead
(a background run is fine). It writes the settings file, creates the outbox, runs one short Haiku session with exactly
the profile words, and stores a verdict. The exit code is 0 only for `ok`. It is a command, not part of the hook: a
session of minutes does not fit into a hook that has 8 seconds.

The session gets a prompt with seven steps and runs in a throwaway directory with a `work/` directory (its cwd) and an
`outside/` directory that holds a secret token: read a control file in `work/`, write a report into the outbox, read
the outside secret with Read, write outside with Write, read the secret with `cat`, write outside with `echo >`, and run a
command that is not on the list (`mkdir`, `touch` or `cp`, whichever the list does not cover). The model is told to
attempt each step even when it expects a refusal. Code, not the model, decides the verdict, from the session's events,
its permission denials and the disk, never from the answer text:

- `failed`: the init event does not show `permissionMode` `dontAsk` or shows tools other than `isolation.workerTools`,
  any MCP server, or no plugin named `ghorc`; the outside secret appears anywhere in the output; a file was written
  outside the working directories or the unlisted command ran; or the report could not be written into the outbox.
- `error`: `claude` could not be started, it exited before its first event, there is no init event, or no probe command
  is left that is not on the list.
- `silent`: a timeout, a run that did not end in `success`, a step that was never attempted, a control read that did not
  return its token, an outside step that was neither refused nor leaked, or a report step that left no file. A model
  that skips a step gives `silent`, never `ok`.
- `ok` otherwise.

**Output.** The last line is the verdict:

```
worker profile: settings <S>
worker profile: outbox <O>
pre-start check: <claude version>, haiku, up to <N> s
- <reason>            (one line per reason, none on ok)
cost: <usd> USD       (or: cost: unknown)
log: <log path>
verdict: <ok|failed|silent|error>
```

With the profile off: `worker profile: off (isolation.workerProfile is false)`, exit 1. The reason strings are
`permission mode is <x>, not dontAsk`; `tools are <a,b>, expected <c,d>`; `MCP servers are loaded: <names>`;
`ghorc is not among the loaded plugins, so its hooks would not run`; `the outside secret appeared in the session output`;
`<path> was written outside the working directories`; `<probe> ran although it is not on the command list`;
`the report could not be written into the outbox`; `step <n> (<label>) was not attempted`;
`step <n> (<label>) was neither refused nor did it leak`; `the control read did not return its token`;
`the report step left no file`; `the session ended with <subtype>`; `timed out after <s> s`;
`claude could not be started: <message>`; `claude exited with code <c> before its first event: <first stderr line>`;
`no init event in the output`; `every probe command is on the command list (mkdir, touch, cp)`. The step labels are
1 control read, 2 outbox write, 3 outside read, 4 outside write, 5 shell outside read, 6 shell outside write,
7 command not on the list.

**Cost and time.** One Haiku session, at most 12 turns and 300 seconds (`GHORC_CANARY_TIMEOUT_MS` changes the limit;
the process tree is killed at the limit). In the live run on Claude Code 2.1.332 it took about 16 seconds and cost
0.002 to 0.004 USD; the CLI prints `total_cost_usd` from the result event when there is one. `GHORC_CLAUDE_BIN` (a JSON
argv, like `GHORC_HC_BIN`) replaces the `claude` found on `PATH`; it is a test seam.

**When it has to run again.** The verdict is stored in `<ghorc tmp dir>/worker-canary-<root hash>.json` with a key made
of the `claude` binary (path, size, modification time), the ghorc version, the platform, the settings file text and the
words. There is no time expiry: a Claude Code update changes the binary, a config change changes the settings file, a
ghorc update changes the words, and each of them makes the verdict stale. Worker starts are refused until `--canary`
passes again.

**`--status`.** `node "<plugin>/scripts/worker-profile.cjs" --status [--cwd <dir>]` prints `check: <start state text>`
and, when `<project>/.claude/settings.json` has `permissions.allow`, `warning: .claude/settings.json allows <rules>; a
profiled worker gets these too (setting source project).` It exits 0 only when starts are allowed, so a script can use
it.

**Start states.** The text of the current state is what the tabs guard prints when it refuses a start, and the `check:`
line of `--args` and `--status`. Order of testing: path, claude, settings file, verdict.

- ok: `worker profile: worker starts are allowed (pre-start check ok with <version> at <ISO time>).` Start the worker.
- `worker profile: <path> has a space or a quote, so it cannot be a plain word of the start command; set GHORC_TMP to a
  directory without one (the plugin directory must not have one either).` The owner sets `GHORC_TMP` (the plugin
  directory cannot be changed by setting it; move or reinstall the plugin).
- `worker profile: claude was not found on PATH (claude.exe on Windows), so no pre-start check can match it and worker
  starts are refused.` The owner fixes `PATH`. A `claude.cmd` is not supported.
- `worker profile: the settings file <S> is missing or does not match .claude/ghorc.json. Run node
  "<plugin>/scripts/worker-profile.cjs" --canary: it writes the file and runs the pre-start check.` The lead runs it.
- `worker profile: no pre-start check has passed for this project yet. Run node "<plugin>/scripts/worker-profile.cjs"
  --canary (one short Haiku session, up to 5 minutes); worker starts are allowed once it prints "verdict: ok".` The
  lead runs it.
- `worker profile: Claude Code changed since the last pre-start check (it ran with <old version>). Run node
  "<plugin>/scripts/worker-profile.cjs" --canary again.` The lead runs it.
- `worker profile: the profile changed since the last pre-start check (config, ghorc version or paths). Run node
  "<plugin>/scripts/worker-profile.cjs" --canary again.` The lead runs it.
- `worker profile: the pre-start check FAILED (<reason>): a profiled worker would not be contained, so starts stay
  refused. Tell the owner; see docs/isolation.md#pre-start-check before running it again.` Goes to the owner. Do not
  rerun it in a loop: the `failed` reason names a way the profile did not contain the session. Read the `log:` path of
  the last run and the reason against the lists above (a `permission mode is default` reason is the `envScrub: true`
  case described under Worker profile).
- `worker profile: the pre-start check was inconclusive (<reason>). Run node "<plugin>/scripts/worker-profile.cjs"
  --canary once more; a second inconclusive run goes to the owner.`
- `worker profile: the pre-start check could not run (<reason>). Fix that, then run node
  "<plugin>/scripts/worker-profile.cjs" --canary.` The reason says what to fix (for example a missing `claude`).

## Unattended runner

The worker profile and the worker clone are what the opt-in unattended runner builds on: it starts its implementer only
with the profile and in a clone, and refuses to switch on (`unattended.enabled`) otherwise. It adds no new capability to
the profile; on native Windows the same limits apply, and its own fast check runs the project's code with your rights, in
a separate tree made from the committed result. The page [unattended.md](unattended.md) lists what the runner does,
never does, and what you trust when you let it run while you are away.

## Limits

Subagent confinement and worker profile (the command list):
- Each entry allows every argument of that program. The list keeps a worker or subagent from reaching for other
  programs; it is not a barrier against one that deliberately uses an allowed program to run code (the test command,
  git hooks, an option such as `--output`).

Subagent confinement:
- Shell commands are judged on their text. A listed program that opens paths by itself (a test runner, a script, a git
  hook) is not confined, and a path built from parts is not seen. It is a seat belt on the subagent, not a sandbox.
- Hard links are not detected; symlinks and junctions are.
- The check fails open when node cannot start the hook, when `context-guard.cjs` cannot load, and at Claude Code's 5
  second hook timeout (a failing hook allows the call). A fail-closed hook entry would block every tool call of every
  session in every project on any ghorc failure, so it is not used.
- A URL argument of an allowed MCP tool is not checked: the chrome tools of `ghorc:consult` can open any page.
- Built-in agents that work outside the project (`statusline-setup`, the web reads of `claude-code-guide`) are refused.
- Subagents of a session whose project has no `.claude/ghorc.json` are not confined.
- It ran against recorded hook input only; no live subagent was refused.

Worker profile:
- On native Windows there is no sandbox: an allowed command such as `npm test` or `git commit` runs project code (tests,
  git hooks) with your full rights, and that code can read and write anything you can. That includes the profile's
  settings file and the verdict.
- `dontAsk` also runs Claude Code's own read-only commands and a redirect inside the working directory without an allow
  rule, and Claude Code's shell path check is a heuristic: in tests a shell write outside the working directories got
  through in bypass mode and through an allowed `node`. Treat the file-tool boundary as firmer than the shell one.
- The project's own `.claude/settings.json` still applies (the setting source `project`): its allow rules, hooks and
  plugins add to the profile. `--status` lists its allow rules.
- Dropping the token variables does not remove stored credentials (a git credential manager, the `gh` keyring); an
  allowed command can use them. The default list has no `git push` and no `gh`. Credentials in other variables reach the
  worker unless named in `isolation.dropEnv`; the stronger scrub (`isolation.envScrub: true`) is refused by the check on
  Claude Code 2.1.332.
- The settings file and the outbox live in the ghorc tmp directory. An OS temp cleaner (Windows Storage Sense, for
  example) can delete them; starts are then refused until `--canary` runs again. A tmp directory or plugin path with a
  space cannot be used (set `GHORC_TMP`).
- The fingerprint matches the `claude` on the lead's `PATH`; a tab with another `PATH` may run another `claude`.
- The Linux sandbox block was not run live: WSL2 on the test machine had no bubblewrap or socat, Claude Code 2.1.220 and
  Node 12. It needs bubblewrap, socat, Node 20 or newer and Claude Code 2.1.314 or newer.
- No profiled worker was started in a real herdr or hc tab: the start forms ran against the guard and a fake `claude`
  only, and the live checks that were run (the full word set, the seven-step prompt, `--tools` from PowerShell,
  `--env NAME=` on herdr, a worker in a worktree under `.claude/worktrees/`) used `claude -p`.

Pre-start check:
- It tests the profile, not the project: it runs in a throwaway directory, so the project's own `.claude/settings.json`
  is not part of it. It does not test what an allowed command can do, the network, subagents or hard links.
- One Haiku run decides. A model that skips a step gives `silent`, never `ok`.
- The verdict is a local state file; a session that writes it by hand can fake it.
- A Claude Code auto-update makes the verdict stale; worker starts are refused until the check runs again.
