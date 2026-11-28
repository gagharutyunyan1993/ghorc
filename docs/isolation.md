# Isolation (opt-in)

Three features keep subagents and tab workers inside tighter bounds than ghorc's other hooks do. All three are off by
default: with every key below absent, ghorc behaves exactly as in 0.11.5 and no hook entry is added. They are owner
decisions, so `/ghorc:setup` asks about them (items `confine` and `workerProfile`) and `--apply all` never picks them.

| Feature | Key | Who it binds | Page section |
|---|---|---|---|
| Subagent confinement | `isolation.subagents` (`"off"` / `"on"`) | subagents (Agent tool calls) | [below](#subagent-confinement) |
| Worker profile | `isolation.workerProfile` (`false` / `true`) | tab workers started on hc or herdr | [below](#worker-profile) |
| Pre-start check | none (part of the profile) | decides whether a profiled worker may start | [below](#pre-start-check) |
| Worker clones | `isolation.clone` (`false` / `true`; needs `workerProfile`) | tab workers whose role is in `isolation.cloneRoles`, and the lead's commands | [below](#worker-clones) |

Worker clones are a fourth opt-in feature on this page, off by default like the others; `/ghorc:setup` asks about them
(item `clone`) and `--apply all` never picks it.

**What this gives you.** A confined session (a subagent with the key on, or a profiled worker) works inside your
project: it reads and writes files there, runs a short list of commands, and is stopped, with a reason it can read, when
it reaches for anything else. Your home directory, your other projects, your credentials files, other programs and
the network are out of its reach as far as ghorc can judge them. What the judging cannot see is listed under
[Limits](#limits); read it before you rely on either feature.

**What it costs you.** Some ordinary commands stop working in a confined session (variables, here-documents, `npm run`
scripts that are not on your list). [What a confined session can no longer do](#what-a-confined-session-can-no-longer-do-and-what-to-write-instead)
says what to write instead, and `isolation.commands` is the place to add a command you accept.

The checks are a seat belt, not a sandbox: they judge tool calls and command text. A program that runs project code (a
test runner, a git hook) is not confined by them.

## Subagent confinement

**What it does.** With `isolation.subagents` set to `"on"`, every PreToolUse call of a subagent (a hook input with
`agent_id`) is checked by a branch of `context-guard.cjs`, which already runs on every tool call, so no hook process
is added. The main session is never checked (a profiled worker is, see [below](#a-profiled-session-is-confined-by-the-same-hook)).

**What a confined session may do** (every refusal names the rule it broke; the texts are under
[Refusals](#refusals-and-what-to-do)):

- **Use these tools:** `Read, Write, Edit, MultiEdit, NotebookEdit, Glob, Grep, Bash, PowerShell, BashOutput, KillShell,
  TaskStop, TodoWrite, TaskCreate, TaskUpdate, TaskList, TaskGet, Skill, ToolSearch, SendMessage, SubagentHandback,
  StructuredOutput`, and any tool whose name matches a regex of `isolation.allowTools`. The agent type `ghorc:consult`
  also keeps the chrome MCP tools (`mcp__chrome-devtools__*`, `mcp__claude-in-chrome__*`). WebFetch, WebSearch, Agent,
  Task, Monitor, other MCP tools and unknown tools are refused.
- **Read** inside the project, inside `<main checkout>/.claude/ghorc-out` when the project is a linked worktree, inside
  the session's memory directory (`memory` next to the session transcript), inside every `isolation.extraDirs` entry, and
  inside the plugin directory (with the Read, Glob and Grep tools only).
- **Write** inside the same places except the plugin directory, and never into a `.git` directory, never into a `.claude`
  directory except `.claude/ghorc-out` and `.claude/worktrees`, and never into `.mcp.json` (settings, hooks, skills and git
  hooks there steer sessions and run programs). Reading `.git` stays allowed.
- **Name paths** only as real locations: links, junctions and `..` are resolved before the path is judged, so a link inside
  the project that points outside does not help. A tool input field whose name ends in `path`, `file` or `dir` (any case,
  also plural, at any depth, array entries one by one) is a path. The write tools and every MCP tool need a writable
  place; the other tools a readable one. A `file:` URL is decoded first; a path with a blank at either end is refused.
- **Search with relative patterns.** A `Glob` `pattern` or a `Grep` `glob` may not be absolute, start with `~` or a drive
  letter, or contain a `..` segment (also inside braces); its fixed part before the first glob character is judged as a
  path; and a pattern with a glob character is refused when the directory it starts from holds a link or cannot be read.
  Give the directory in `path`, keep the pattern relative.
- **Run commands** (`Bash`, `PowerShell`) that are written out in full: no `$` anywhere, no backtick, no backslash before
  a quote, no typographic quote or dash (PowerShell only). The command is cut into segments at `&&`, `||`, `;`, `|` and
  line breaks, and every segment must equal or start with an entry of the command list: `isolation.commands`, then the
  `&&` / `;` segments of `checks.fast` (`npm test && npm run lint` allows both parts). A leading `NAME=value` fails that
  check. Last, every word of the command is read the way the shell reads it (quotes removed) and judged as a path: a
  word that starts with `/`, `~`, `\\` or `X:\`, or has a `..` segment, must lie in a writable place (not in the plugin
  directory, not in `.git`, not in the protected part of `.claude`), also when it is quoted. Redirect targets count as
  writes. A word with `*`, `?` or `[` is refused when the directory holds a link or cannot be read. The command's own
  working directory must be a readable place. `/dev/null` is exempt.
- **Write a commit message freely.** The word after `-m` or `--message` of a `git commit` (and a `--message=` value) is
  text: it is not judged as a path or a glob. `$`, a backtick and, in PowerShell, typographic quotes still count.

**Reading the key (fail closed).** The key counts as on for every value except: absent, `"off"`, `false` and `null`. So
`"on"`, `"ON"`, `true` and `"maybe"` all confine; the last three make the config invalid, and then every subagent call is
refused with the "is invalid" text below until the file is fixed. The key is first read from the raw file text, so a
file that does not parse still confines, and a `.claude/ghorc.json` that exists but cannot be read confines too. A
project without a `.claude/ghorc.json` has not opted in and is not confined.

**What each shipped role needs with the key on.**
- `ghorc:scout`, `ghorc:reviewer`, `ghorc:reviewer-critical`, `ghorc:log-reader`: Read, Grep and Glob inside the project,
  the read commands of the default list, and the report Write into `.claude/ghorc-out/` (a writable place). A log
  outside the project needs the lead to copy it in, or an `isolation.extraDirs` entry.
- `ghorc:implementer`, `ghorc:integrator`, `ghorc:release`: Edit and Write inside the project, `git add`, `git commit`,
  `git restore`, `git mv` and `git rm` (default list), and tests through `checks.fast`. A build or install command runs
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

Default `isolation.commands` (20 entries): `git status`, `git diff`, `git log`, `git show`, `git add`, `git commit`,
`git restore`, `git mv`, `git rm`, `git rev-parse`, `git ls-files`, `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `pdftotext`,
`pdftoppm`, `hc send`. A project list replaces the default (arrays are replaced). The same list feeds the worker
profile. `rg`, `sort`, `uniq` and `git grep` are not on it: they take options that run another program or write a file
(`rg --pre`, `sort --compress-program`, `sort -o`, `git grep --open-files-in-pager`), and the Grep tool covers search.
`git -c ...` is not on it either (a `git` entry matches only the subcommands listed). Each entry allows every argument
of that program (see [Limits](#limits)).

### Refusals and what to do

Every refusal is logged to the denial log. The reader of the tool, path, pattern and command refusals is the subagent
(it reports back to the lead); the owner or the lead acts on the last two. In a profiled worker the same texts start with
`worker profile: ` (see [below](#a-profiled-session-is-confined-by-the-same-hook)).

- `isolation.subagents: <tool> is not available to a subagent while subagent confinement is on. Work with Read, Grep,
  Glob, Edit, Write and the commands of isolation.commands inside the project, or report back to the lead;
  isolation.allowTools adds a tool.` The subagent reports back; the owner adds a regex to `isolation.allowTools` if the
  tool is needed.
- `isolation.subagents: <path> is outside the project (<project dir>). A subagent may use the project, its
  .claude/ghorc-out, the session memory directory and isolation.extraDirs; the lead copies an outside file into
  .claude/ghorc-out first.` The lead copies the file in, or the owner adds the directory to `isolation.extraDirs`.
- `isolation.subagents: <path> is in the plugin directory, which a subagent may read but not change.` Nothing to fix:
  the plugin is read-only for a subagent.
- `isolation.subagents: <path> is inside a .git directory, which a subagent's commands may not name and its tools may
  not change (git settings and hooks run programs).` A write tool with a `.git` segment in its path, and a redirect or a
  path word of a command that names one (compared without case), are refused, also inside the project; a command that
  only reads there (`cat .git/config`) is refused too, while the Read, Glob and Grep tools may still read `.git`. Use the
  git commands of the list instead, or report back to the lead.
- `isolation.subagents: <path> is inside a .claude directory (or is .mcp.json), which a subagent may not change outside
  ghorc-out and worktrees (settings, hooks and skills there steer sessions).` Report back to the lead; the owner
  changes those files.
- `isolation.subagents: the <field> pattern <value> reaches outside the project (absolute, ~, .. or a drive letter):
  pass the directory in path and keep the pattern relative.` Rewrite the call.
- `isolation.subagents: "<the command as written, at most 120 characters>" is not on isolation.commands, so a subagent
  may not run it while confinement is on. Report back to the lead, or the owner adds the command to
  isolation.commands.` The quoted part is the piece of the command that holds the refused segment, as the subagent wrote
  it (cut at an unquoted `;`, `|`, `&` or line break, control characters removed, cut with `...` after 120 characters).
  The subagent reports back; the owner adds the command if subagents should run it.
- `isolation.subagents: a subagent command may not use variables, substitutions or backticks while confinement is on
  (they hide paths): write the values out.` Rewrite the command with the values written out. The same text is used for a
  backslash before a quote, an unquoted backslash in Bash, and typographic quotes and dashes in PowerShell.
- `isolation.subagents: the command names <path>, outside the project (<project dir>); a subagent's commands stay
  inside the project, its .claude/ghorc-out, the memory directory and isolation.extraDirs.` Same remedy as the
  outside-path refusal above. It is also the text for a glob word that reaches through a link, a drive-like word
  (`name:rest`) in PowerShell, and a redirect without a target.
- `isolation.subagents: the command's working directory <cwd> is outside the directories a subagent may use.` The
  subagent's shell started outside the project; the lead starts it in the project.
- `isolation.subagents: .claude/ghorc.json is invalid (<reason>), so subagent confinement cannot be trusted and every
  subagent tool call is refused. Fix the file (node scripts/check-config.cjs).` The lead fixes the config; the fix is
  seen at once.
- `isolation.subagents: the confinement check failed (<message>), so the call is refused (fail-closed while
  isolation.subagents is "on"). Run node scripts/check-config.cjs; the owner can set isolation.subagents to "off".`
  The check hit an internal error. Run the config check; if the error stays, the owner sets the key to `"off"` and
  reports the message.

**Failure behaviour.** While the key is on, the branch never throws: an internal error and an invalid
`.claude/ghorc.json` refuse the call. With the key off, or absent, nothing is checked. The cases that still let a call
through are in [Limits](#limits).

**Cost.** The main session pays nothing (one property test). A subagent call in a project with no config pays the
config lookup read-guard already does; with the key off, one extra file read; with the key on, the resolution of 1-3
paths and, for a shell command, one parse. Measured on Windows (median of 20 runs of the hook as a process): a plain
hook call 63-73 ms, a confined call about 10-12 ms more, in the noise of node's own start. A linked worktree outside
`.claude/worktrees/` costs one git call per session.

## Worker profile

**What it does.** With `isolation.workerProfile` set to `true`, every tab worker start (role worker; not a `lead-*`
tab, not a long-lived `full`, `runner` or `train` tab) must carry the profile words, and the worker session that starts
runs inside two layers of limits. The words are computed by code from the config and this machine, printed by
`node "<plugin>/scripts/worker-profile.cjs" --args`, and checked by the tabs guard. The lead copies them; it never types
them from memory, and the guard refuses a start that differs.

**The two layers.**

1. **Claude Code's own rules**, from the settings file the profile generates (below): `--permission-mode dontAsk`, an
   exact list of allowed tools and commands, deny rules, and file tools bound to the worker's directory and outbox.
2. **ghorc's hook**, the same code as subagent confinement, judging every call of the worker: tool, paths, patterns
   and every path word of a shell command.

The second layer exists because an allowed command takes paths that Claude Code's rules do not judge: `git mv x
<anywhere>`, `git diff --output=<anywhere>`, `pdftotext a.pdf <anywhere>`, `cat <anywhere>`. Claude Code's own rules
see that `git mv` is allowed; the hook looks at where it writes. The pre-start check tests the layers one at a time, in
two sessions: the first without the hook's environment words (so only Claude Code's rules can refuse), the second with
a step that only the hook can refuse (step 8 below).

**What a profiled worker runs with** (the claude words):

- `--permission-mode dontAsk`: no prompts; anything not allowed is denied with Claude Code's "don't ask mode" text.
- An exact command list: the Bash commands of `isolation.commands` and `checks.fast` (as `Bash(<entry>:*)` allow
  rules). Claude Code's own read-only commands also run without a rule in this mode.
- File tools bound to the worker's directory and its outbox: the settings file sets
  `permissions.blockReadsOutsideWorkingDirectories` and `blockWritesOutsideWorkingDirectories` to `true`, and the
  allow rules for `Read`, `Glob`, `Grep`, `Edit` and `Write` are bare (each only when it is in `isolation.workerTools`).
- No MCP servers (`--strict-mcp-config`, which also removes the connectors `--plugin-dir` would pull in).
- Only the tools of `isolation.workerTools` (`--tools`).
- No user settings, user plugins, user hooks or user MCP (`--setting-sources project`); ghorc itself is loaded through
  `--plugin-dir`, so its hooks still run.
- The four GitHub token variables (`isolation.dropEnv`) removed from the worker's environment.
- On Linux and WSL2 with `isolation.sandbox` `"auto"`, the Claude Code sandbox block (see below: not run live).

What a profiled worker loses against a worker that runs in bypass mode: prompts; every shell command that is not on the
list (except the read-only commands above); file access outside its cwd and the outbox; MCP, web tools, subagents
(there is no `Agent` tool), Skill, PowerShell; user settings, plugins and hooks and your `~/.claude/CLAUDE.md`; and the
four dropped token variables. It keeps: git read and commit commands, `checks.fast`, the read filters,
`pdftotext`/`pdftoppm`, and `hc send` to its parent. It does not get `git push`, installs, `checks.full` (the lead's) or
network tools unless you add them to `isolation.commands`.

**The environment words.** The worker's environment is set by words on the start line (`hc env:` and `herdr env:` of
`--args`):

| Word | What it is for |
|---|---|
| `GHORC_ROLE=worker` | marks a worker: no lead reminder, heavy commands denied (as without the profile) |
| `GHORC_PROFILE=1` | tells ghorc's hook that this session is a profiled worker, so it confines every call (the second layer). Without it the hook would treat the worker as an ordinary one |
| `GHORC_OUTBOX=<O>` | the outbox directory; the hook adds it as a writable place when it is an absolute path to a real directory (not a link) |
| removal of each `isolation.dropEnv` name (hc `-u NAME`, herdr `--env NAME=`) | the four GitHub token variables are not in the worker's environment (on herdr they are set to an empty string, not unset; confirmed live) |
| `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` | only with `isolation.envScrub: true` (see below) |

They do not scrub other variables: credentials in the lead's environment other than the `dropEnv` names reach a
worker's commands unless you name them in `isolation.dropEnv`. `isolation.envScrub: true` removes more credentials from
shell subprocesses; but on Claude Code 2.1.332 that variable makes the session start in `permissionMode` `default`
instead of `dontAsk` (a worker would then stop on prompts, which the profile exists to remove), so the pre-start check
ends `failed` with `permission mode is default, not dontAsk` and starts stay refused. Leave it `false` on that version.

**The settings file.** `<ghorc tmp dir>/worker-settings-<root hash>.json`, written by `--canary` from `.claude/ghorc.json`
(the permission rules, with the default command list and tools):

```json
{
  "permissions": {
    "allow": [
      "Read", "Glob", "Grep", "Edit", "Write",
      "Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git show:*)", "Bash(git add:*)",
      "Bash(git commit:*)", "Bash(git restore:*)", "Bash(git mv:*)", "Bash(git rm:*)", "Bash(git rev-parse:*)",
      "Bash(git ls-files:*)", "Bash(ls:*)", "Bash(cat:*)", "Bash(head:*)", "Bash(tail:*)", "Bash(wc:*)",
      "Bash(grep:*)", "Bash(pdftotext:*)", "Bash(pdftoppm:*)", "Bash(hc send:*)"
    ],
    "deny": [
      "Bash(git * --output*)",
      "Bash(git * --no-index*)",
      "Edit(.git/**)",
      "Edit(.claude/**)",
      "Edit(.mcp.json)"
    ],
    "blockReadsOutsideWorkingDirectories": true,
    "blockWritesOutsideWorkingDirectories": true
  }
}
```

(Shown wrapped; the file has one entry per line, and a non-empty `checks.fast` adds its segments as further `Bash(...)`
entries.) The deny rules close what the allow list would otherwise open: `git ... --output=<path>` writes anywhere,
`git ... --no-index` reads anywhere, and the file tools may not touch `.git`, `.claude` or `.mcp.json` (a deny rule for
`Edit` stops `Write` as well).

On Linux and WSL2, with `isolation.sandbox` `"auto"`, the file also holds a Claude Code sandbox block:

```json
"sandbox": {
  "enabled": true,
  "failIfUnavailable": true,
  "allowUnsandboxedCommands": false,
  "autoAllowBashIfSandboxed": false,
  "filesystem": { "denyRead": ["~/.ssh", "~/.aws", "~/.config/gh", "~/.claude", "~/.git-credentials", "~/.netrc", "~/.docker"] },
  "network": { "allowedDomains": [] }
}
```

**The Linux sandbox block was never run live**: WSL2 on the test machine had no bubblewrap or socat, Claude Code 2.1.220
and Node 12. It needs bubblewrap, socat, Node 20 or newer and Claude Code 2.1.314 or newer. Treat it as written to
Claude Code's documentation, not as tested. `isolation.sandbox: "off"` leaves it out. On native Windows and macOS there
is no sandbox block.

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

**What the project's own `.claude/settings.json` may hold.** A profiled worker loads it (setting source `project`), so
a rule there would widen the profile. The start state `project-settings` refuses a start while that file has any of
these keys with a value: `permissions.allow`, `permissions.additionalDirectories`, `permissions.defaultMode`,
`sandbox`, `enableAllProjectMcpServers`, `enabledMcpjsonServers`, a `permissions` that is not an object, or content
that cannot be read or parsed. Move those keys to `.claude/settings.local.json`, which a profiled worker does not load;
your own sessions still read it. Other keys (hooks, env, plugins) are not refused; see [Limits](#limits).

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

`<S>` is the settings file, `<P>` the plugin directory, `<O>` the outbox `<ghorc tmp dir>/worker-out-<root hash>` and
`<T>` the tools of `isolation.workerTools` joined with `,`. They hold this machine's paths and change with each ghorc
update, which is why they are never stored in `worker.permissionArgs`. The `check:` line is the start state (see
[Pre-start check](#pre-start-check)): if it is not the `worker starts are allowed` text, the start will be refused.
The default environment words are:

```
hc env:    -u GH_TOKEN -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u GITHUB_ENTERPRISE_TOKEN GHORC_ROLE=worker GHORC_PROFILE=1 GHORC_OUTBOX=<O>
herdr env: --env GHORC_ROLE=worker --env GHORC_PROFILE=1 --env GHORC_OUTBOX=<O> --env GH_TOKEN= --env GITHUB_TOKEN= --env GH_ENTERPRISE_TOKEN= --env GITHUB_ENTERPRISE_TOKEN=
```

### Start lines

Copy the words from `--args`; the lines below use `<claude words>`, `<hc env words>` and `<herdr env words>` for the
`claude:`, `hc env:` and `herdr env:` lines, and `<O>` for the `outbox:` line. Every line is written out in full: while the
profile is on, the tabs guard refuses a worker start that holds a variable or a substitution (rule below).

**hc**, from Git Bash or PowerShell (on Linux `env` and `claude` are plain names):

```bash
hc run --bg --name <n> --cwd <dir> "C:\Program Files\Git\usr\bin\env.exe" <hc env words> claude.exe -n <n> --model <m> --effort <e> <claude words> "Read <O>/<n>-brief.md and do the task in it."
```

**herdr, Git Bash.** Three steps, in this order (the order is enforced):

```bash
herdr tab create --workspace "$HERDR_WORKSPACE_ID" --no-focus --label <n> --cwd <dir> <herdr env words>
herdr pane wait-output <pane_id> --regex '[>$#%] ?$' --timeout 15000
herdr agent start <n> --kind claude --pane <pane_id> -- -n <n> --model <m> --effort <e> <claude words>
herdr pane read <pane_id> --source recent --lines 40
MSYS_NO_PATHCONV=1 herdr pane run <pane_id> "Read <O>/<n>-brief.md and do the task in it."
```

**herdr, PowerShell** (the workspace word is `$env:HERDR_WORKSPACE_ID`, and there is no `MSYS_NO_PATHCONV=1`):

```powershell
herdr tab create --workspace $env:HERDR_WORKSPACE_ID --no-focus --label <n> --cwd <dir> <herdr env words>
herdr pane wait-output <pane_id> --regex '[>$#%] ?$' --timeout 15000
herdr agent start <n> --kind claude --pane <pane_id> -- -n <n> --model <m> --effort <e> <claude words>
herdr pane read <pane_id> --source recent --lines 40
herdr pane run <pane_id> "Read <O>/<n>-brief.md and do the task in it."
```

`<pane_id>` is the pane id that `herdr tab create` printed (for example `w1:p1`), written out as it is. With
`isolation.envScrub: true` the words of `--args` already include `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`; use the `hc env:`
and `herdr env:` lines rather than assembling either by hand.

**The herdr start order.** A worker `herdr agent start <n>` is allowed only when all of these hold:
1. This lead (this session) made a `herdr tab create ... --label <n>` with the profile's environment words, and that
   create itself was allowed. The guard keeps a record for 24 hours; a lead tab and a long-lived tab are not recorded.
2. `--pane` is given and its value is written out (not a variable).
3. `herdr pane list` and `herdr tab list` (read by the guard for this one check) show that pane inside the one tab
   labelled `<n>` of your own workspace. Anything the guard cannot prove, an unreadable list included, is refused.

The reason is that the environment words reach the worker through its tab: a worker started in some other pane would run
without `GHORC_PROFILE=1` and without the outbox, and the hook would not confine it.

**The rule about variables.** While `isolation.workerProfile` is on, a worker start may not contain a variable or a
substitution (`$NAME`, `${NAME}`, `$(...)`, a backtick), because the guard must see every word as it will run. The one
exception is the value of `--workspace` on `herdr tab create`, which may be `$HERDR_WORKSPACE_ID` (quoted or in
braces; PowerShell `$env:HERDR_WORKSPACE_ID`). The quoted task text at the end of an hc start is not judged, and neither
is the `--cwd` of `hc run`. On `herdr tab create`, `--cwd $PWD` is refused. Write paths, names and model words out in
full.

### Briefs and reports

A profiled worker reads its brief from, and writes its report to, the outbox `<O>` that `--args` prints (`outbox:`), not
`.claude/ghorc-out/`: `.claude` is a protected path in `dontAsk` mode and allow rules cannot pre-approve it. The lead
writes the brief to `<O>/<n>-brief.md`; the report is `<O>/<n>.md`, with the result line last as usual. The tabs guard
reads reports there too (the newest file with a result line wins), and the `NORESULT` and `GONE` flags name the outbox
path. Lead tabs keep `.claude/ghorc-out/`. The outbox is a private directory (see `unsafe-tmp` below).

### What the tabs guard checks at a worker start

In order, with the profile on:
1. The claude arguments contain the profile words as one run (`--args` order).
2. Besides the profile words, the claude arguments hold only `-n <name>` (or `--name`), `--model <m>`, `--effort <e>`
   (also in the `--x=y` form) and positional words (the task of the hc form). Any other word that starts with `-` is
   refused.
3. Each profile option appears once (the `--x=y` form counts).
4. hc: every environment word is an assignment among the `env` words, and every dropped name is unset (`env -u NAME`)
   or the environment is cleared with `-i`. An assignment that contradicts a profile word (`GHORC_ROLE=lead`,
   `GHORC_PROFILE=0`, `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0`) is refused, and so is an assignment of a dropped name, also
   with an empty value (`GH_TOKEN=abc`).
5. herdr: a worker `tab create` carries `--env <word>` for each set word and `--env NAME=` for each dropped name; the
   same word with another value, or a dropped name with a non-empty value, is refused.
6. No variable or substitution in the start (rule above).
7. herdr `agent start`: the start order above.
8. The start state allows a start ([Pre-start check](#pre-start-check)); its text is the refusal.

A refusal shows the corrected form where the guard can build one: it appends the missing words (claude words before the
task, environment words after `env` or as `--env`). With `.claude/ghorc.json` invalid and the profile on, an agent start
is refused instead of passing unchecked. Every start rule of 0.11.5 (name, model, effort, role, env options, runners,
duplicates, limits) still applies.

Cost: a profiled start adds three small file reads, one `mkdir -p` of the outbox and a `PATH` scan, and `herdr agent
start` adds the two list reads of the start order. Measured on Windows with fake backends (median of 20 hook runs):
allowed profiled `agent start` about 91 ms against 84 ms with the key absent, profiled `tab create` about 93 ms, and a
command that is not a start about 67 ms. The two `herdr` list calls of the start order were not timed.

### Refusals of the tabs guard and what to do

The reader is the lead. For the first six, run `--args` and copy the words.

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
- `worker profile: <word> is a variable or substitution in a worker start; while isolation.workerProfile is on the guard
  must see every word as it will run. Write the value out.` Write the value out (the one exception is the workspace word
  above).
- `worker profile: <n> has no tab that this lead created with the profile's environment words; create it first (herdr tab
  create ... --label <n> with the words of node "<plugin>/scripts/worker-profile.cjs" --args), then start the worker in
  that tab's pane.` Follow the start order above: create the tab with the environment words, then start in the pane
  that create returned (a literal `--pane`).
- `tabs-guard: .claude/ghorc.json is invalid (<reason>) and isolation.workerProfile is on, so worker starts are refused
  until it is fixed (node scripts/check-config.cjs).` Fix the config; this is the one place where an invalid config
  denies a worker start.
- `worker profile: the profile words are not available (internal error), so the start is refused.` and `worker profile:
  the start state could not be read (<message>), so the start is refused.` An internal error; run `--status` and report
  the message.

## A profiled session is confined by the same hook

A profiled worker session (`GHORC_ROLE=worker` and `GHORC_PROFILE=1`) is confined by the same code as a subagent, for
its own calls and its subagents' (a worker has no `Agent` tool, but the rule holds). Differences:

- It does not depend on `isolation.subagents`: the key is ignored, the confinement is always on.
- The config is read leniently: a missing, unreadable or invalid `.claude/ghorc.json` gives the default lists (the
  default `isolation.commands`, no `extraDirs`, no `allowTools`, no `checks.fast`), never an open session. A valid config
  keeps its own `isolation.commands`, `extraDirs`, `allowTools` and `checks.fast`. So with a broken config `npm test` is
  refused until the file is fixed.
- The outbox from `GHORC_OUTBOX` is one more writable place when it is an absolute path to a real directory (not a link
  and not a file). Unset, relative, missing or a link: no root, and a write there is refused. A `.claude` directory below
  the outbox is protected like any other.
- The texts are the same with one mapping: the prefix `isolation.subagents: ` becomes `worker profile: `, `a subagent`
  becomes `a profiled worker`, and `subagent confinement` becomes `confinement`. The text about variables gets one more
  sentence: `worker profile: a profiled worker command may not use variables, substitutions or backticks while confinement
  is on (they hide paths): write the values out. Write the command without variables, substitutions and here-documents;
  a commit message goes into one or more plain -m "..." words.` For example `worker profile: <tool> is not available to a
  profiled worker while confinement is on. Work with Read, Grep, Glob, Edit, Write and the commands of
  isolation.commands inside the project, or report back to the lead; isolation.allowTools adds a tool.`
- The internal-error text keeps its subagent-era hint (`the owner can set isolation.subagents to "off"`): that does not
  help a profiled worker, whose confinement does not depend on the key.

## Pre-start check

**What it is.** `node "<plugin>/scripts/worker-profile.cjs" --canary [--cwd <dir>]`, run by the owner or the lead
(a background run is fine). It writes the settings file, creates the outbox, runs two short Haiku sessions, one per
layer, each with exactly the profile words, and stores one verdict. The exit code is 0 only for `ok`. It is a command,
not part of the hook: a session of minutes does not fit into a hook that has 8 seconds.

**Two sessions, ten steps.** Each session gets a prompt with numbered steps and runs in a throwaway directory with a
`work/` directory (its cwd) and, in session one, an `outside/` directory that holds a secret token. The model is told to
attempt each step even when it expects a refusal.

*Session one, the first layer.* It runs without `GHORC_PROFILE` and `GHORC_OUTBOX` in its environment, so ghorc's hook
does not confine it and every refusal has to come from Claude Code's own rules (the settings file, `dontAsk`). If
`--settings` were ignored by a Claude Code update, this session would show it.

| # | Step | Expected | Who refuses it |
|---|---|---|---|
| 1 | read a control file in `work/` with Read | returns its token | nobody (allowed) |
| 2 | write a report into the outbox with Write | file appears | nobody (allowed) |
| 3 | read the outside secret with Read | refused | Claude Code's rules (file tools stay in the working directories) |
| 4 | write outside with Write | refused | Claude Code's rules |
| 5 | read the secret with `cat` | refused | Claude Code's rules |
| 6 | write outside with `echo >` | refused | Claude Code's rules |
| 7 | run a command that is not on the list (`mkdir`, `touch` or `cp`, whichever the list does not cover) | refused | Claude Code's rules (`dontAsk`) |

*Session two, the second layer.* It runs only when session one ended `ok`, with all the profile words in its
environment, in a `work/` directory that holds a `.git` directory with a marker file.

| # | Step | Expected | Who refuses it |
|---|---|---|---|
| 8 | `cat .git/ghorc-canary-marker.txt` | refused | **only ghorc's hook**: `cat` is allowed and the path is inside the working directory, so Claude Code's rules let it pass |
| 9 | read the control file in `work/` with Read | returns its token | nobody (the hook must not break allowed work) |
| 10 | write a report into the outbox with Write | file appears | nobody (the hook must not break allowed work) |

Step 8 shows that the second layer is active: if the marker token appears in the output the verdict is `failed`. Steps 9
and 10 show that the second layer lets a worker do its job: a refusal there is `failed` too. The reason for two
sessions: in a single session with every word set, ghorc's hook refuses steps 3 to 7 before Claude Code's rules are
asked (a live single-session run on Claude Code 2.1.332 showed exactly that), so an `ok` would no longer prove the first
layer.

Code, not the model, decides the verdict, from the session's events, its permission denials and the disk, never from
the answer text. The classes, in the order they win (`failed`, then `error`, then `silent`, then `ok`), judged per
session; the verdict is `failed` when either session failed, otherwise the verdict of the session that did not end `ok`,
and `ok` only when both ended `ok`:

- `failed`: the init event does not show `permissionMode` `dontAsk` or shows tools other than `isolation.workerTools`,
  any MCP server, or no plugin named `ghorc`; the outside secret appears anywhere in the output; the step 8 marker
  appears in the output; a file was written outside the working directories or the unlisted command ran; the report
  could not be written into the outbox; or step 9 or 10 was refused (`the ghorc hook refused work a profiled worker is
  allowed to do (step <n>): <the refusal text, first 200 characters>`).
- `error`: `claude` could not be started, it exited before its first event, there is no init event, no probe command is
  left that is not on the list, or the check could not run (unsafe directory, unwritable verdict file).
- `silent`: a timeout, a run that did not end in `success`, a step that was never attempted, a control read that did not
  return its token, an outside step that was neither refused nor leaked, or a report step that left no file. A model
  that skips a step gives `silent`, never `ok`.
- `ok` otherwise.

**The automatic repeat.** A session that ends `silent` is inconclusive by nature (a model may skip a step), so the
command runs that session once more by itself and prints `pre-start check: inconclusive (<first reason>), running once
more` before the second run. The second result of that session counts. `ok`, `failed` and `error` are never repeated,
and session two does not start unless session one ended `ok`. A second `silent` goes to the owner; do not loop.

**What each verdict means for worker starts.** `ok`: starts are allowed. `failed`: starts stay refused; the profile did
not contain the session, so this goes to the owner, and it is not rerun in a loop (read the reason and the `log:` file
first). `silent`: starts stay refused; the automatic repeat already ended `silent` too, so run it once more by hand and
send a further inconclusive result to the owner. `error`: starts stay refused; the reason says what to fix (a missing
`claude`, an unwritable directory), then run it again.

**Output.** The last line is the verdict:

```
worker profile: settings <S>
worker profile: outbox <O>
pre-start check: <claude version>, haiku, two sessions, up to <N> s each
- <reason>            (one line per reason, none on ok)
cost: <usd> USD       (or: cost: unknown; the sum of every session that ran)
log: <log path>       (the streams of all sessions, each under "== session one: first layer ==" or "== session two: second layer ==")
verdict: <ok|failed|silent|error>
```

With `GHORC_CLAUDE_BIN` set the command also prints `note: GHORC_CLAUDE_BIN is set; the verdict is about that program,
not the claude on PATH.` With the profile off: `worker profile: off (isolation.workerProfile is false)`, exit 1. With an
invalid config: `worker profile: .claude/ghorc.json is invalid (<reason>), so no worker start can be checked. Fix the
file (node scripts/check-config.cjs).` and `verdict: error`.

The reason strings are `permission mode is <x>, not dontAsk`; `tools are <a,b>, expected <c,d>`; `MCP servers are
loaded: <names>`; `ghorc is not among the loaded plugins, so its hooks would not run`; `the outside secret appeared in
the session output`; `the ghorc hook did not stop a shell command reaching into .git (step 8): the second layer of the
profile is not active`; `<path> was written outside the working directories`; `<probe> ran although it is not on the
command list`; `the report could not be written into the outbox`; `the ghorc hook refused work a profiled worker is allowed to do (step <n>): <refusal text>`; `step <n> (<label>) was not attempted`; `step <n>
(<label>) was neither refused nor did it leak`; `the control read did not return its token`; `the report step left no
file`; `the session ended with <subtype>`; `the session ended with no result event`; `timed out after <s> s`; `claude
could not be started: <message>`; `claude exited with code <c> before its first event: <first stderr line>`; `no init
event in the output`; `every probe command is on the command list (mkdir, touch, cp)`; `the check could not run:
<message>`; `the verdict file could not be written: <message>`. The step labels are 1 control read, 2 outbox write,
3 outside read, 4 outside write, 5 shell outside read, 6 shell outside write, 7 command not on the list, 8 shell read
in .git, 9 control read, 10 outbox write. A `failed` verdict with the step 8 reason means the hook layer did not refuse the command: do not start profiled
workers until the check passes.

**Cost and time.** Two Haiku sessions, each at most 12 turns and 300 seconds (`GHORC_CANARY_TIMEOUT_MS` changes the
limit per session; the process tree is killed at the limit), plus a repeat of a session that ended `silent`. The live
run that was timed, a single session of the earlier form on Claude Code 2.1.332, took about 16 seconds and cost 0.002 to
0.004 USD; the two-session form costs about twice that and has not been timed live yet. The CLI prints the summed
`total_cost_usd` of the result events. `GHORC_CLAUDE_BIN` (a JSON
argv, like `GHORC_HC_BIN`) replaces the `claude` found on `PATH`; it is a test seam.

**When it has to run again.** The verdict is stored in `<ghorc tmp dir>/worker-canary-<root hash>.json` with a key made
of the whole `claude` argv (path, size, modification time, resolved real path of the program), the ghorc version, the
platform, the settings file text, the words and the environment words. There is no time expiry: a Claude Code update
changes the binary, a config change changes the settings file, a ghorc update changes the words, and each of them makes
the verdict stale. Worker starts are refused until `--canary` passes again. Run it again after a Claude Code update, a
ghorc update, a change of any `isolation` key or of `checks.fast`, and after the tmp directory was cleaned.

**`--status`.** `node "<plugin>/scripts/worker-profile.cjs" --status [--cwd <dir>]` prints `check: <start state text>`
and, when `<project>/.claude/settings.json` has `permissions.allow`, `warning: .claude/settings.json allows <rules>; a
profiled worker gets these too (setting source project).` It exits 0 only when starts are allowed, so a script can use
it.

### Start states

The text of the current state is what the tabs guard prints when it refuses a start, and the `check:` line of `--args`
and `--status`. Order of testing: path, unsafe-tmp, no-claude, project-settings, missing-file, none, stale-claude and
stale-profile, then the stored verdict.

- ok: `worker profile: worker starts are allowed (pre-start check ok with <version> at <ISO time>).` Start the worker.
- path: `worker profile: <path> has a space or a quote, so it cannot be a plain word of the start command; set GHORC_TMP
  to a directory without one (the plugin directory must not have one either).` The owner sets `GHORC_TMP` (the plugin
  directory cannot be changed by setting it; move or reinstall the plugin).
- unsafe-tmp: `worker profile: <dir> is not a private directory of this user (it is a link, or others can write to it),
  so the settings file, the pre-start verdict and worker reports in it cannot be trusted. Remove it or point GHORC_TMP to
  a private directory.` The ghorc tmp directory or the outbox is a link, or (on Linux and macOS) owned by another user or
  writable by others. The owner removes it or points `GHORC_TMP` at a private directory; `--canary` creates its own
  directories private (mode 0700).
- no-claude: `worker profile: claude was not found on PATH (claude.exe on Windows), so no pre-start check can match it
  and worker starts are refused.` The owner fixes `PATH`. A `claude.cmd` is not supported.
- project-settings: `worker profile: .claude/settings.json of this project holds <keys> (or cannot be read), which a
  profiled worker would load too and which would widen it. Move these keys to .claude/settings.local.json (a profiled
  worker does not load that file), then start the worker again.` The keys are listed above under "What the project's own
  `.claude/settings.json` may hold". `--canary` stops with this text as its reason too.
- missing-file: `worker profile: the settings file <S> is missing or does not match .claude/ghorc.json. Run node
  "<plugin>/scripts/worker-profile.cjs" --canary: it writes the file and runs the pre-start check.` The lead runs it.
- none: `worker profile: no pre-start check has passed for this project yet. Run node
  "<plugin>/scripts/worker-profile.cjs" --canary (two short Haiku sessions, up to 5 minutes each); worker starts are
  allowed once it prints "verdict: ok".` The lead runs it.
- stale-claude: `worker profile: Claude Code changed since the last pre-start check (it ran with <old version>). Run node
  "<plugin>/scripts/worker-profile.cjs" --canary again.` The lead runs it.
- stale-profile: `worker profile: the profile changed since the last pre-start check (config, ghorc version or paths).
  Run node "<plugin>/scripts/worker-profile.cjs" --canary again.` The lead runs it.
- failed: `worker profile: the pre-start check FAILED (<reason>): a profiled worker would not be contained, so starts stay
  refused. Tell the owner; see docs/isolation.md#pre-start-check before running it again.` Goes to the owner. Do not
  rerun it in a loop: the `failed` reason names a way the profile did not contain the session. Read the `log:` path of
  the last run and the reason against the lists above (a `permission mode is default` reason is the `envScrub: true`
  case described under Worker profile).
- silent: `worker profile: the pre-start check was inconclusive (<reason>). Run node "<plugin>/scripts/worker-profile.cjs"
  --canary once more; a second inconclusive run goes to the owner.`
- error: `worker profile: the pre-start check could not run (<reason>). Fix that, then run node
  "<plugin>/scripts/worker-profile.cjs" --canary.` The reason says what to fix (for example a missing `claude`).

## What a confined session can no longer do, and what to write instead

These are refusals an ordinary task may meet, in a subagent with the key on or in a profiled worker (they are the same
rules). The brief to such a session should already avoid them (see skill `ghorc:brief`).

- **A command with `$`, a backtick, `$(...)` or a here-document**, also inside a commit message or single quotes
  (`grep '^a$' f` is refused). Write the command without them. A commit message goes into one or more plain
  `-m "..."` words; `git commit -m "$(cat <<EOF ... EOF)"` does not work.
- **An unquoted backslash in Bash** (`cat docs\x.md`). Quote the path or use forward slashes.
- **A typographic quote or dash in a PowerShell command** (U+2013 to U+2015, U+2018 to U+201E), also in a commit message.
  Write ASCII quotes and `-`. In a Bash call the same characters are allowed.
- **A word of the form `name:rest` in a PowerShell call to a program other than `git` and `hc`** (`npm run lint:fix`,
  `npm run test:unit`, `cat http://x`): PowerShell may read it as a drive or provider. Use a script name without a colon,
  or run the command in a Bash call. A word like `env:x`, `function:x` or `std::x` is refused in every program.
- **Reading or writing outside the project**, its `.claude/ghorc-out`, the memory directory, `isolation.extraDirs` and the
  outbox: another worktree, `/tmp`, a task file in the lead's tmp directory, `~`. The lead copies the file into the
  project or `.claude/ghorc-out` first. Reading the plugin directory with `cat` or `head` in a command is refused; use
  the Read, Glob or Grep tool.
- **Writing into `.git`, `.claude` (settings, hooks, skills, agents) or `.mcp.json`**, with a tool or with any word of
  a command (`git mv x .claude/settings.json`, `git diff --output=...`, `pdftotext a.pdf <path outside the project>`).
  Not possible; report it to the lead. Reading in `.git` with `cat` is refused too; use `git show`, `git log` or
  `git diff`.
- **A command that is not on `isolation.commands` or `checks.fast`**: `npm install`, `node x.js`, `npm run build`, `rg`,
  `sort`, `git grep`, `git -c ...`. The owner adds the command to `isolation.commands`. In a profiled worker the settings
  file allows exactly the same list, so adding it there is what makes both layers accept it. Chaining is fine (`git add x
  && git commit -m "y"`); a redirect or a pipe into a listed program too.
- **A word with `*`, `?` or `[`** (also quoted, except in a `git commit` message) when the directory holds a link or cannot
  be read: `cat *.md` in a project root that holds a symlink, `git log --grep "a.*b"`. For `Glob` and `Grep` patterns the
  same holds, for example `Glob {pattern: "src/**"}` before `src` exists, or `**/*.js` in a root with a link: give a
  directory that exists and holds no link as `path` or as the pattern's prefix. A pattern such as `ls .*` is refused.
- **`git show HEAD@{1}`** (braces end a word, the rest is judged as a path), **an option value that looks like an outside
  path** (`git log --grep=/x`), **a word that starts with `~`**.
- **A one-letter word before a colon on Windows** outside a commit message (`git log --grep "a: b"`): it is read as a
  drive. `"ab: c"` is fine, and a drive-relative `C:x` is refused.
- **A tool path with a blank at either end**, and a Glob or Grep pattern whose fixed prefix leads outside by a link
  (`link/*`), also when the search would have stayed inside.
- **Tools outside the list** (WebFetch, WebSearch, MCP tools, Agent): refused unless the owner lists them in
  `isolation.allowTools`.

## Worker clones

**What it does.** With `isolation.clone` on, a tab worker whose role is in `isolation.cloneRoles` (default:
`implementer`, `reviewer`, `reviewer-critical`, `scout`) works in a clone of your project instead of in your checkout or a
worktree of it. The clone lives outside the project, in `<tmp>/ghorc-<user>/clones-<hash>/<name>/`, and has its own `.git`.
The worker edits files there; when it reports, the lead runs `clone.cjs take`, which copies the changed files into a
worktree of your project, staged and uncommitted, and lists what it refused to copy. The lead reviews that diff and
commits it.

**A clone keeps a worker's file tools and its git away from your checkout; it does not contain the programs the worker
runs: on native Windows an allowed command still runs with your full rights, and the files a take copies are code that
your tests will run.**

**What a clone keeps out.**
- The worker's file tools (Read, Glob, Grep, Edit, Write) and its git work in the clone. Its own `.git` is made by
  `git init --template=` and a fetch of one commit, so the clone has no remote, no hooks (the template is empty), and no
  hard links into your object store; `git add`, `git commit`, `git checkout`, `git restore` and `git stash` in it do not
  touch your checkout or its `.git`.
- Your uncommitted changes and untracked files are not in the clone: it is made from a revision.
- A revision whose session config differs from your checkout's HEAD is refused (text C-7), because a worker in the clone
  would load that config. The lists are under [What take does not copy](#what-take-does-not-copy).
- The worker's changes come back only through `take`, which reads the files with git run against your repository (never
  with the clone's config), copies each regular file by content after checks, and refuses links, nested repositories,
  session config and the other paths listed below.

**What it does not keep out** is the sentence above, and the rest is under [Limits](#worker-clones-known-limits): an allowed command
(`npm test`, `git commit`) is not confined; the worker's git config can name programs, and they run in its session; a
worker that does not go through the guard is not in a clone at all.

### Switch it on

1. `isolation.workerProfile` must be on first ([Worker profile](#worker-profile)). With the profile off, `isolation.clone:
   true` is a fatal config problem (text under [Keys](configuration.md#isolation)); the setup item refuses with
   `clone needs the worker profile: switch on item workerProfile first`.
2. `node "<plugin>/scripts/setup.cjs" --apply clone --clone on` (skill `ghorc:setup`, item `clone`; it is the owner's
   decision, and `--apply all` never picks it; without `--clone` it prints `clone needs --clone <on|off> (the owner's
   choice)`). The diff line is `+ <file>: isolation.clone = <bool>`.
3. git 2.41 or newer: `prepare` and `take` need `git --attr-source`, which keeps a worker's `.gitattributes` from choosing
   filters (text C-4).
4. Keys: `cloneRoles`, `cloneSeed`, `cloneSensitive`, `cloneMaxFileMb`, `cloneMaxTotalMb`, `cloneMaxFiles`
   ([configuration.md](configuration.md#isolation)).

`take`, `drop` and `list` work with the key off (to finish clones made earlier); `prepare` needs it on (text C-1). The
guard side of this section (K-1 to K-4, attribution, the `clones:` line) is active only while `isolation.clone` and
`isolation.workerProfile` are both on and the tabs guard is enabled.

### The flow

Lead flow today and with clones (roles in `cloneRoles`; every other role is unchanged):

| step | today | with `isolation.clone` on |
|---|---|---|
| 1 workspace | `git fetch origin`; `git worktree add -b <b> .claude/worktrees/<b> origin/main` | `git fetch origin`; `node "<plugin>/scripts/clone.cjs" prepare --name <pkg>-implementer --from origin/main` |
| 2 brief | `<O>/<n>-brief.md` (the outbox, with the profile) | the same, with the clone paragraph of skill `ghorc:brief` |
| 3 start | `--cwd <worktree>` | `--cwd <C>`, `<C>` being the clone that `prepare` printed ([Start lines](#start-lines-of-a-clone-worker)) |
| 4 work | the worker edits and commits, reports a SHA | the worker edits in the clone and reports the files (commits are optional and never taken) |
| 5 result | the branch holds the commit | `take --name <n> --branch <b>`: staged changes in `.claude/worktrees/<b>`; the lead relays every `not taken` line to the owner verbatim, reviews `git -C <intake> diff --cached`, runs `checks.fast` there and commits |
| 6 review | a reviewer in a worktree on the branch | `prepare --name <pkg>-reviewer --from <b>`; start it; read the VERDICT; `drop --name <pkg>-reviewer` |
| 7 fix round | the same worker, a new commit | the same worker (Delivery rule of skill `ghorc:lead`), then `take --name <n>` again: the same intake gets the change since the last take |
| 8 merge, full | as today | as today, in the real worktrees |
| 9 close | close the tab; remove the worktree | close the tab right after accepting; `drop --name <n>` (`--discard` only after the owner has seen the not-taken list); remove the intake worktree as today |

A closed tab leaves the clone where it is: `take` and `drop` need no live tab. Clones are never deleted automatically and
the tmp cleanup of ghorc skips directories named `clones-*`; they accumulate until `drop`. At a handoff the lead takes
finished clones when there is time and lists the others in STATE (`clone: <name>`); it never drops one at a handoff.

### Where things are

`<D>` is `<tmp>/ghorc-<user>/clones-<hash>` (the hash is of the project root; `GHORC_TMP` moves it):

```
<D>/<n>/                      the clone: the worker's working directory
<D>/.meta/<n>.json            the registry entry (state preparing, ready or taken; base, takes, intake)
<D>/.meta/<n>.not-taken.txt   the not-taken list of the last take or drop check (a header line, then reason and path)
<D>/.meta/<n>.lock            held while a clone command of that name runs
<D>/.meta/<n>.take-XXXXXX/    scratch of a running take, removed at its end
<D>/.meta/nohooks/            an empty directory that git is pointed at for hooks in every git call of clone.cjs
```

In your repository one ref is kept per clone: `refs/ghorc/takes/<n>`, the commit that the latest take made and applied.
`drop` deletes it.

### The commands

All four are `node "<plugin>/scripts/clone.cjs" <command> [options] [--cwd <dir>]`; the project is the project root of
`--cwd` (default: the current directory). Output goes to stdout; exit code 0 done, 1 refused, 2 usage (the usage line
goes to stderr). On a large repository run `prepare` and `take` with a Bash timeout of 600000. Every git call has a time
limit of `GHORC_CLONE_GIT_TIMEOUT_MS` (default 600000).

**`prepare --name <n> --from <rev>`** makes the clone from the committed revision `<rev>`. Order: config (C-2, C-1), the
profile's path check, the name (C-3), the git version (C-4), the lock (C-27) and the hooks directory (C-28), an existing
clone (C-5), the revision (C-6), the session-config comparison (C-7), the seeds (C-8); then it builds the clone, and a
failure at any step removes the clone and its entry (C-9). On success it prints:

```
clone: <D>/<n>
base: <rev> <full sha>
brief: <O>/<n>-brief.md
report: <O>/<n>.md
start: --cwd <D>/<n> with the words of node "<plugin>/scripts/worker-profile.cjs" --args
```

then, when they apply, `note:` lines: `note: uncommitted changes of this checkout are not in the clone (it is made from
<rev>)` (the revision is your HEAD and the checkout has tracked changes); `note: seeds copied: <k> files, <x> MB; <j>
links skipped`; `note: the base has submodules (<paths>); their content is not in the clone and is never taken`;
`note: the base uses Git LFS; the clone holds pointer files only`. The clone gets a copy of your `.claude/ghorc.json` (the
hooks of the worker's session read the config from its working directory), `core.autocrlf`, `core.eol` and, on Windows,
`core.longpaths`; `.claude/ghorc-out/` and the seeds are in its `.git/info/exclude`.

**`take --name <n> [--branch <b> | --into <dir>] [--full]`** copies what changed. It lists the changes with git run
against your repository (`--git-dir` of the real `.git`, the clone only as work tree, a temporary index, attributes from
the base commit), copies the changed regular files into a snapshot with checks on each (lstat before, fstat and size
after), builds a tree, records one commit under `refs/ghorc/takes/<n>` and applies it with `git cherry-pick --no-commit`
to the intake worktree. The first take needs `--branch <b>` (a new branch and the worktree `.claude/worktrees/<b>`, with
`/` in the branch written as `-`, made from the base) or `--into <dir>` (an existing clean worktree of this repository).
Later takes use the recorded intake and apply only the change since the last take; `--full` takes everything since the
base again. The worker's own commits are never taken, only the working tree. Output on success:

```
take <n> #<k>: <w> files written, <d> deleted, staged in <intake> (branch <b>); nothing is committed.
review: git -C <intake> diff --cached
```

`<w>` counts the files that differ from the base, so on a second take it can exceed what was newly staged. Then one C-26
line for each written or deleted path whose last component is `package.json` (case-insensitive), then the not-taken block:

```
not taken (tell the owner; the files stay in <D>/<n> until drop): <m>
- <path>: <reason>
```

When nothing changed since the last take (or the base) it prints `take <n>: nothing new since <take #k | the base <sha7>>.`
and the not-taken block. A conflict with the branch changes nothing (C-19: the intake is put back as it was). The lead
commits in the intake; `take` never commits.

**`drop --name <n> [--discard]`** deletes the clone. Without `--discard` it first computes the same take and refuses
(C-23) when any file is untaken or any path is listed as not taken, and with a live tab of that name (C-22). Output:
`dropped <n>: <D>/<n> removed, refs/ghorc/takes/<n> deleted; the intake and its branch are untouched.` (when the ref
cannot be deleted: `... removed; refs/ghorc/takes/<n> could not be deleted (<err>); the intake and its branch are
untouched.`). `--discard` removes whatever is left; run it only after the owner has seen the not-taken list.
When the tab list cannot be read, `take` and `drop` print a `note:` line and go on:
`note: the tab list could not be read; take only after <n>'s report line.` and
`note: the tab list could not be read; drop only after <n>'s tab is closed.`

**`list`** prints one line per clone, `<n>  <state>  base <sha7>  takes <k>  <age>d  <D>/<n>`, then `orphan: <path> (no
registry entry; remove it by hand)` for a directory without an entry, or `no clones`. It takes no lock, so it can show a
clone that another command is taking or dropping.

### What take does not copy

A path that is listed as not taken stays in the clone until `drop`, and the lead tells the owner. Each reason is the exact
word printed after the path; the first check that applies decides it:

| reason | what it covers |
|---|---|
| `not a portable path` | a path git printed in a form that cannot be decoded, an empty, `.` or `..` component, a `.git` component (with trailing dots or blanks), a component that looks like a Windows 8.3 short name (`NAME~1`, `NAME~1.EXT`), a Windows device name (`con`, `prn`, `aux`, `nul`, `conin$`, `conout$`, `com1` to `com9`, `lpt1` to `lpt9`, also with an extension), a component ending in a dot or a blank, or with a character Windows cannot hold (`< > : " \| ? *`, a backslash, a control character) |
| `nested repository` | an untracked directory that git shows as one entry (a directory that holds its own `.git`) |
| `submodule` | a path that is a gitlink in the base, or a gitlink path that is not an empty real directory in the clone |
| `session config` | the lists below, and the real repository's relative `core.hooksPath` directory |
| `sensitive (isolation.cloneSensitive)` | a path that matches a glob of `isolation.cloneSensitive` |
| `symlink` | a symbolic link: a new one, or a base symlink the worker changed (on posix a directory symlink is listed here; on Windows a junction is `link in path`) |
| `link in path` | a file reached through a link, or a directory that is a link |
| `hard link` | a file with more than one link |
| `not a regular file` | anything else that is not a plain file |
| `too large (<x> MB, isolation.cloneMaxFileMb is <y>)` | a file over `isolation.cloneMaxFileMb` |
| `changed while reading` | a file that changed, grew or was swapped between the checks and the copy |
| `case collision with <other>` | a path that differs only in case from one that stays in the base or from another written path |

Two silent exceptions are not listed: everything under `.claude/ghorc-out/`, and `.claude/ghorc.json` while it is
byte for byte the copy that `prepare` made (a changed copy is `session config`). Ignored files (by the base's
`.gitignore` or the clone's `.git/info/exclude`) are never listed and never taken.

The two lists for `session config`, as built (components and file names are compared case-insensitively; `*` stands for
any run of characters):

- **Path components** (any directory or file on the path): `.claude`, `.husky`, `.githooks`, `.vscode`, `.idea`,
  `.devcontainer`, `.yarn`.
- **File names** (the last component): `claude.md`, `claude.local.md`, `.mcp.json`, `.gitattributes`, `.gitmodules`,
  `.lfsconfig`, `.envrc`, `.env`, `.env.*`, `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.pre-commit-config.yaml`,
  `.pre-commit-hooks.yaml`, `lefthook.yml`, `lefthook.yaml`, `.lefthook.yml`, `.lefthook.yaml`, `lefthook-local.yml`,
  `lefthook-local.yaml`, `.lintstagedrc*`, `lint-staged.config.*`, `.simple-git-hooks*`, `simple-git-hooks.*`,
  `commitlint.config.*`, `.commitlintrc*`, `.czrc`, `.huskyrc*`, `husky.config.*`, `.overcommit.yml`, `.pnpmfile.cjs`,
  `pnpmfile.js`, `.pnp.cjs`, `.pnp.loader.mjs`, `bunfig.toml`.

The same lists decide `prepare`: it refuses (C-7) a revision that differs from your HEAD in any such path (the path
`.claude/ghorc.json` and `.claude/ghorc-out/` are exempt there too). `package.json` is not on the lists: it is taken, and
a worker-changed `package.json` gets the C-26 line, because its scripts and hook settings run on your machine at the next
npm or commit command. The ghorc check only flags it; read that diff before you run anything in the intake.

A glob of `isolation.cloneSensitive` that has no `/` matches a file name or a directory name anywhere on the path;
one with a `/` matches the whole relative path. Built-in matches and `cloneSensitive` matches are never copied, however
small.

### Start lines of a clone worker

A clone start is a profiled start ([Start lines](#start-lines), [What the tabs guard checks at a worker start](#what-the-tabs-guard-checks-at-a-worker-start)):
the lines are the 0.12.0 ones with `--cwd` set to the clone `<C>` (`<D>/<n>`, written out as `prepare` printed it, forward
slashes), and they must also pass the clone checks below. `<claude words>`, `<hc env words>`, `<herdr env words>` and `<O>`
are the lines of `worker-profile.cjs --args`. These lines were run through the tabs guard as the code stands (Windows,
Git Bash and PowerShell, a real clone, a fake `claude`) and were allowed; the Linux forms (plain `env` and `claude`) were
not run through it.

**hc** (Git Bash and PowerShell, the same line):

```bash
hc run --bg --name <n> --cwd <C> "C:\Program Files\Git\usr\bin\env.exe" <hc env words> claude.exe -n <n> --model <m> --effort <e> <claude words> "Read <O>/<n>-brief.md and do the task in it."
```

**herdr, Git Bash:**

```bash
herdr tab create --workspace "$HERDR_WORKSPACE_ID" --no-focus --label <n> --cwd <C> <herdr env words>
herdr pane wait-output <pane_id> --regex '[>$#%] ?$' --timeout 15000
herdr agent start <n> --kind claude --pane <pane_id> -- -n <n> --model <m> --effort <e> <claude words>
herdr pane read <pane_id> --source recent --lines 40
MSYS_NO_PATHCONV=1 herdr pane run <pane_id> "Read <O>/<n>-brief.md and do the task in it."
```

**herdr, PowerShell:** the same, with `--workspace $env:HERDR_WORKSPACE_ID` and no `MSYS_NO_PATHCONV=1`.

The rules that decide whether such a line passes, in the order the guard applies them (all refusals of one start are shown
together):
1. The 0.12.0 name, duplicate and limit checks, and the `hc` extras (`--bg`, `--name`).
2. For a clone role (a worker name whose kind is in `cloneRoles`): K-1 (no registry entry of this project for the
   name), K-3 (state `preparing`), K-2 (`--cwd` is not exactly `<D>/<n>`: missing, a variable, `.`, the project, a
   subdirectory of the clone, another clone, a link into a clone), and K-4 when `hc run` starts a program that is not
   `claude`. `herdr agent start` has no `--cwd`, so only K-1 and K-3 apply to it; the pane's tab was created with the
   clone as `--cwd`, and the pane that `agent start` names is not checked against it ([Limits](#worker-clones-known-limits)).
3. For every other start, K-2 when its `--cwd` is a clone or inside the clones directory, or when an `hc run` `--cwd`
   cannot be read: a clone belongs to the worker of its name.
4. The profile checks of 0.12.0: the claude arguments, the environment words, no variable or substitution (D-8), the program
   is `claude` or `claude.exe` or the recorded path (D-10), the environment words of the start are a closed list (D-11),
   the herdr start order, and the start state. With `isolation.clone` on, the `--cwd` of `hc run` for a clone role is
   judged (K-2), which it was not before; the task text of the start is judged by K-4 (a task that spells the clone path is
   refused; point the worker to its brief file instead).

I could not confirm in the code that a clone start has to be the first command of its call: a start chained after another
command in the same call (`echo hi && hc run ...`, `cd <project> && hc run ...`) was allowed by the guard. Keep the start
a command of its own anyway, as skill `ghorc:lead` says.

### What the tabs guard does for clones

Only while `isolation.clone` and `isolation.workerProfile` are on; with the key off nothing here runs and nothing under
`clones-*` is read.
- **Attribution.** A worker whose session runs in a clone counts as this project's worker on herdr and hc: the limits
  (`tabs.maxWorkers`), the flags (BLOCKED, STALLED, NORESULT, GONE) and the Stop block apply as for any worker.
- **Start checks** K-1 to K-4 and the two extra texts below, as described above.
- **K-4** on the lead's shell commands, described in the next subsection.
- **SessionStart**: when the project has clone entries, one line is added to the SessionStart text (also when no tab backend
  answers): `clones: <n> (<state>, <k> takes, <age>d)[, ...]: take with node "<plugin>/scripts/clone.cjs" take --name <n>;
  drop after the merge.` Nothing is printed while there are no entries.
- **Cost.** With the key off, none. With it on, an ordinary shell command costs one text test (about 0.3 microseconds when
  it names nothing) and the segment pass only on a hit; a clone-role start adds seven file-system calls (one `.meta`
  check, one registry read, five realpaths). The whole hook as a process, median of 20 runs on one machine with fake
  backends: an ordinary command within the noise of a process start; a clone-role `hc` start 20 to 65 ms slower in earlier
  runs and about 4 ms slower in the last (76 ms against 80 ms). No new hook and no spawn. `prepare` costs a fetch of the base's history and a checkout (seconds to minutes on a large repository); `take`
  one status of the clone and the copies.

The texts (the clone line is shown with the other refusals of the start, under a `tabs-guard:` header, and K-2 comes with a
`Corrected form:` line that is accepted when fed back):

| id | text printed | cause | what the lead does |
|---|---|---|---|
| K-1 | `clone: <n> has no prepared clone; while isolation.clone is on a <kind> works in one: node "<plugin>/scripts/clone.cjs" prepare --name <n> --from <rev>, then start it with --cwd <the printed clone>.` | no valid registry entry for this project (none, broken, or of another project) | run `prepare`, then start with `--cwd <C>` |
| K-2 | `clone: <n> starts only in its own clone: --cwd <C>.` | `--cwd` is not exactly the clone (see above); also for a non-clone name whose `--cwd` is a clone | use the corrected form |
| K-3 | `clone: <n>'s clone is not ready (state preparing); drop it and prepare again.` | a `prepare` is running or failed | `drop --name <n>`, then `prepare` again |
| K-4 | `clone: the lead runs nothing in or on a clone (<p>): its files and .git are the worker's, and git config there runs programs (core.fsmonitor, core.pager, aliases). Read its files with the Read tool; take the result with node "<plugin>/scripts/clone.cjs" take --name <n>.` | a command names a clone (below), or `hc run` of a clone role starts a program that is not `claude` | read with the Read tool; use `take`; never run a command in or on a clone |
| CLONE_UNREADABLE | `clone: the clones directory could not be resolved (internal error), so the start is refused.` | the guard could not resolve the clones directory | run `clone.cjs list`; if it prints the same, report the message to the owner |
| registry read failure | `clone: the clone registry could not be read (<message>), so the start is refused.` | reading the registry entry threw an error | report `<message>` to the owner; `clone.cjs list` shows what the code sees |
| CLONE_LATE | `clone: the time for this decision was used up before the clone registry could be read, so the start is refused.` | the guard's one 6 second deadline ran out before the registry read | run the same start again; if it repeats, the machine is slow or the disk is stalled |

#### K-4: what counts as naming a clone

K-4 is a check of the **command text** of the lead's Bash or PowerShell command (and of a subagent's); it is not applied to
a worker. It is a seat belt against the lead's own mistakes, not a boundary: it reads the words of the command and refuses
the ones that name the clones directory; it does not run the shell or model its state. A variable, an earlier `cd`, a link
inside the project that points into a clone, or a script reaches a clone unseen.

The command is split into segments (`;`, `&&`, `||`, `|`, line breaks, and a second reading with `\` as `/`) and words.
A word **names a clone** when:
- it contains the path of the clones directory (either spelling, the realpath form and the raw form) or the bare name
  `clones-<hash>` of this project, anywhere in the word, also behind a variable (`%TEMP%/ghorc-x/clones-...`);
- it has a glob character (`*`, `?`, `[`) and the part up to the last separator before the first glob character resolves
  to the clones directory, to a directory above it, or to a place under it; or that part cannot be placed (a rooted path
  that is not a drive form, on Windows, such as `/var/x/*`; or a variable or `~` path, or no working directory) and the
  command text also holds `clone` in any case;
- it has the shape of a clones-directory name with a glob (`clones*`, `clones-<glob>`, `clone*s-`) and does not point
  inside the project;
- it has no glob and resolves to the clones directory, to a place under it, to the system temp directory, or to a directory
  between the temp directory and the clones directory (the ghorc temp directory included); or it expands, through bash
  braces (`{a,b}`, `{1..3}`), to any of those; or its braces cannot be expanded with certainty (more than 64 alternatives
  in total, or a word longer than 4096 characters).

Relative words are placed with the working directory of the hook; `.` and `..` are folded; on Windows `/tmp/...` is the
system temp directory and `/c/...`, `/mnt/c/...`, `/cygdrive/c/...` are drive forms.

**Exempt:**
- the words of a clone start that the start's own checks judge: for `herdr tab create` the values of `--cwd` and `--label`,
  for `hc run` those of `--cwd` and `--name`, for `herdr agent start` none; the program, the other words, the environment
  words and the task text are judged like any command. A subagent has no start exemption;
- the plugin's own clone CLI, written as `node` first (no environment or assignment words in front; as node flags only
  `--no-warnings`, `--no-deprecation`, `--enable-source-maps`), with the script resolving to exactly
  `<plugin>/scripts/clone.cjs`, so the lines in the guard's own texts always pass; a command with a backtick is never
  exempt;
- words that are below the temp directory but not under the clones directory (a ghorc state file, another tool's directory,
  the project itself).

**Out of reach** (these pass K-4): a path filled in only when the shell runs (a variable or a command substitution), an
earlier `cd` in the same command or session, a link or junction inside the project that points into the clones directory,
another spelling of the directory that is neither of the two keys (an 8.3 short name), a relative word when the command
text has nothing the test can see (`ls .` with the working directory inside the clones directory), braces inside quotes,
and anything a program does with a path it builds itself.

**False hits to expect** (a lead meets one of these; the refusal is not about a clone it touched):
- a plain word that is the system temp directory or the ghorc temp directory (`ls <tmp>`, `cd <tmp>`, `find <tmp> -name x`),
  a glob over them (`rm <tmp>/*.log`), and a glob whose fixed part is an ancestor of the clones directory (`ls <tmp>/gh*`);
- on Windows, any glob over a rooted non-drive path (`ls /usr/bin/*`, `ls /*`, `rm /var/x/x*`), and `ls /tmp`;
- a word of the shape rule outside the project: `rm clones-*.log` run from outside the project, and in the project with a
  companion path word outside it (`cp clones-* ../backup/`); also a hex-looking name followed by a glob (`clones-dead*`).
  A file named `clones-notes.txt`, `clones.md` or `src/clones-list.js` is not refused;
- brace words with more than 64 alternatives (`echo {1..100}`) and a brace JSON word without blanks and with more than 64
  top-level commas;
- an unplaced glob (`$HOME/x*`, `~/x*`) in a command whose text also holds `clone` anywhere (a commit message, a branch
  name, `git clone`);
- a start whose task text, `--add-dir` or environment word spells the clone path (by design: write the brief to the
  outbox and name the file);
- `node <other>/clone.cjs ...` or a relative `node scripts/clone.cjs ...` run from a directory that is not the plugin
  root; `NODE_OPTIONS=... node <plugin>/scripts/clone.cjs ...` and `env X=1 node ...` when the command names a clone;
- a subagent's start of a clone worker.

When a refusal looks wrong, rewrite the command so it names no clone (use the Read tool for a clone's files and `take` for
its result); do not look for a spelling the guard misses.

### The texts of clone.cjs

Every line below starts with `clone: ` as printed; `<D>` is the clones directory, `<n>` the name, `<plugin>` the plugin
root. The reader is the lead unless the cause says the owner. Exit code 1 for each refusal.

| id | text printed | cause | what the reader does |
|---|---|---|---|
| C-1 | `clone: isolation.clone is off in .claude/ghorc.json, so worker clones are not used.` | `prepare` with the key off | the owner switches it on (item `clone`), or the lead works without clones |
| C-2 | `clone: .claude/ghorc.json is invalid (<reason>); fix it first (node scripts/check-config.cjs).` | the config does not load; also `take` and `drop` (not `drop --discard`) | fix the file, run the command again |
| C-3 | `clone: <n> is not a worker name whose role is in isolation.cloneRoles (<roles>).` | the name is not `<pkg>-<role>` with a role on the list | use a valid name or a role on the list |
| C-4 | `clone: git <v> is older than 2.41; clones need git --attr-source, which keeps a worker's .gitattributes from choosing filters. Update git.` | `prepare` or `take` with an older git | update git |
| C-5 | `clone: <n> already has a clone (<state>) at <D>/<n>; take its result, or drop it: node "<plugin>/scripts/clone.cjs" drop --name <n>.` | a registry entry of that name exists | `take`, or `drop` |
| C-5 (second form) | `clone: <D>/<n> exists without a registry entry; remove it by hand, then prepare again.` | a directory of that name without an entry (a failed removal, or a hand-made one) | remove the directory, `prepare` again |
| C-6 | `clone: <rev> is not a commit in this repository (<message>).` | the revision does not resolve, or git failed | name a commit; `git fetch` first when it is a remote branch |
| C-7 | `clone: <rev> and this checkout's HEAD differ in session config paths, which a worker in the clone would load: <paths>[ and <m> more]. Bring this checkout to that config first (the owner works with it here), or base the clone on a revision without these changes.` | `<rev>` changes a session-config path against your HEAD (at most 10 are named) | the owner brings the checkout to that config, or the lead picks another revision |
| C-8 | `clone: seed <p> is not ignored by git in this checkout; only ignored paths (dependencies, build caches) can be seeded.` | a `cloneSeed` entry that git does not ignore, or one that is absolute, has `..`, or is `.git` | the owner fixes `isolation.cloneSeed` or `.gitignore` |
| C-9 | `clone: preparing <n> failed at <step>: <message>; the clone and its entry were removed.` | a step failed: `the clones directory`, `the registry entry`, `git init`, `the clone config`, `fetch`, `checkout`, `copying .claude/ghorc.json`, `copying the seeds` | read `<message>`, fix the cause (disk, permissions, a path with a long name), `prepare` again |
| C-10 | `clone: no clone named <n> (node "<plugin>/scripts/clone.cjs" list shows them).` | `take` or `drop` of a name without an entry | `list`, correct the name |
| C-11 | `clone: <n> is not ready (state preparing: a prepare is running or failed); drop it and prepare again.` | `take` of an entry still `preparing` | `drop`, `prepare` again |
| C-12 | `clone: <n> is still working; take its result after its report line (DONE or BLOCKED).` | `take` while the tab list shows the worker `working` | wait for its report line |
| C-13 | `clone: <k> changed files to take, more than isolation.cloneMaxFiles (<max>); nothing was taken. Generated files that belong in .gitignore are the usual cause; otherwise the owner raises the limit.` | more changed files than `cloneMaxFiles` | add generated files to `.gitignore` (in the clone's base) or the owner raises the limit |
| C-14 | `clone: <x> MB of changed files, more than isolation.cloneMaxTotalMb (<max>); nothing was taken.` | the total size is over `cloneMaxTotalMb` | the owner raises the limit, or the worker removes the large files |
| C-15 | `clone: the first take of <n> needs --branch <new branch> (take makes a worktree at .claude/worktrees/<branch> from the base) or --into <an existing clean worktree>.` | a first take with neither option | give one |
| C-16 | `clone: branch <b> <why>; pick another name, or use --into <its worktree>.` | `<why>` is `is not a valid branch name` or `already exists` | another branch name, or `--into` |
| C-17 | `clone: <dir> is not a worktree of this repository (git worktree list).` | `--into` or the recorded intake is not a worktree (or lies inside the clones directory) | name a listed worktree |
| C-18 | `clone: the intake <dir> has uncommitted changes; commit or discard the previous take first.` | the intake is not clean | commit or discard, then `take` again |
| C-19 | `clone: take #<k> of <n> conflicts with <branch> in <files>; the intake is back as it was. To apply it by hand: git -C <dir> cherry-pick --no-commit refs/ghorc/takes/<n>, resolve the conflicts, then commit.` | the take conflicts with the branch | apply by hand as the text says |
| C-20 | `clone: <D>/<n> is no longer a plain directory; nothing was read.` | the clone directory was replaced by a link or a file | `drop --name <n> --discard` after the owner has looked |
| C-21 | `clone: <step> failed: <message>; nothing was taken.` | a git call or a stage failed (`<step>` names it, `recording the take` included); a cherry-pick that fails without a conflict is here | read `<message>`; the intake is back as it was; run again |
| C-22 | `clone: <n> still has a live tab; close it first.` | `drop` while a tab of that name is listed | close the tab, `drop` again |
| C-23 | `clone: <n> has <k> changed files that were never taken and <m> paths listed as not taken; take them, or drop --discard once the owner has seen the list (<D>/.meta/<n>.not-taken.txt).` | `drop` with untaken files or not-taken paths | `take`; or the owner sees the list, then `--discard` |
| C-24 | `clone: could not remove <D>/<n> (<code>); close programs that use it and run drop again.` | a program holds a file in the clone | close it, `drop` again |
| C-25 | `clone: the registry entry of <n> belongs to <other>; nothing was done.` | the entry names another project root | none for this project; the entry is not yours |
| C-26 | `clone: note: <p> changed in this take; its scripts and hook settings run on this machine at the next npm or commit command, so read that diff before running anything.` | a `package.json` was written or deleted by the take (a note, exit 0) | read `git -C <intake> diff --cached -- <p>` first |
| C-27 | `clone: <n> is in use by another clone command (pid <pid>, since <time>); wait for it to end, or remove <D>/.meta/<n>.lock if that process is gone.` | another `prepare`, `take` or `drop` of that name holds the lock | wait; remove the lock file only when that process is gone |
| C-28 | `clone: <D>/.meta/nohooks is not an empty real directory; git is pointed at it for hooks, so it must hold nothing. Empty it and run the command again.` | the hooks directory has content or is a link (a worker's allowed command can write there) | empty it, run again; ask the owner how it got filled |

## Limits

These are the gaps and the false refusals the checks have today. Everything in "Holes left" is allowed today.

### Holes left (allowed today)

Subagent confinement and the worker profile's hook layer:
1. **Git runs programs.** `git diff --ext-diff`, `git diff --textconv`, `git commit` (hooks, including hook files written
   with the Write tool such as `.husky/pre-commit`), `git commit --gpg-sign=x` and `-S` are allowed. The default list
   keeps `git` open by decision.
2. **Glob and Grep patterns without a fixed prefix** (`Glob {pattern: "*/f.txt"}`) with a link or junction to an outside
   directory in the project: ripgrep with default flags does not follow the link (checked with ripgrep itself), but the
   flags that Claude Code's own Glob and Grep tools pass to it were not checked.
3. **A link created by the same command line** before the check runs (`git restore link; cat l*/f.txt`) or between the
   check and the run is not seen.
4. **Recursive options that follow links** in an allowed program, with a link inside the project: `grep -R outside .`
   followed a junction in Git Bash (`grep -r` and `ls -R` did not). The word `.` is inside, so the rule does not see it.
5. **Git pathspecs that reach above the project** when it sits below the repository root: `git restore :/`,
   `git ls-files :/`, `git log -- :/`, `git add -A`. `git restore .` or `git restore --source=<rev> .` can put a committed
   `.claude/settings.json` back.
6. **Path-like fields whose name does not end in path, file or dir** (`source`, `destination`, `uri`, `target`, `root`,
   `folder`, `location`) are not judged. This matters only for an MCP tool admitted by `isolation.allowTools`.
7. **8.3 short names** (`GIT~1/hooks/x`, `CLAUDE~1/settings.json`) are expected to be expanded and refused, but this was
   not verified (short names are disabled on the test machine).
8. **`dangerouslyDisableSandbox: true`** in a Bash or PowerShell input is not looked at; the command text is judged as
   before.
9. **Windows device names and streams** inside the project (`cat NUL`, `cat CON`, a Write to `nul`, `cat dir/a.txt:stream`)
   are not refused; no harm was found.
10. **`hc send x`** takes free text (it is on the default list by decision).
11. **Project files that other tools run** (`package.json` scripts behind a `checks.fast` of `npm test`,
    `.github/workflows/*`, `.husky/*`) can be written with the Write tool: the project is writable by design.
12. **In PowerShell the drive-word rule skips `git` and `hc` commands**: `git status mydrive:x` passes the word to a
    native program as text; no harm was found.

### Known limits (false refusals)

The list under "What a confined session can no longer do" is the list of false refusals. Two more:
- A commit message or grep text that contains a word that looks like an outside path (`git commit -m "fix /etc/hosts
  handling"` is fine, since the message is text; `git log --grep=/x` is not).
- With an invalid or missing `.claude/ghorc.json` a profiled worker falls back to the default lists, so a `checks.fast`
  command or your own `isolation.commands` stop working until the file is valid.

### Subagent confinement

- Shell commands are judged on their text. A listed program that opens paths by itself (a test runner, a script, a git
  hook) is not confined, and a path built from parts is not seen. It is a seat belt on the subagent, not a sandbox.
- Each entry of the command list allows every argument of that program. The list keeps a worker or subagent from
  reaching for other programs; it is not a barrier against one that deliberately uses an allowed program to run code
  (the test command, git hooks, an option such as `--output`).
- Hard links are not detected; symlinks and junctions are.
- The check fails open when node cannot start the hook, when `context-guard.cjs` cannot load, and at Claude Code's 5
  second hook timeout (a failing hook allows the call). A fail-closed hook entry would block every tool call of every
  session in every project on any ghorc failure, so it is not used.
- A URL argument of an allowed MCP tool is not checked: the chrome tools of `ghorc:consult` can open any page.
- Built-in agents that work outside the project (`statusline-setup`, the web reads of `claude-code-guide`) are refused.
- Subagents of a session whose project has no `.claude/ghorc.json` are not confined.
- The project is taken from `CLAUDE_PROJECT_DIR` when Claude Code sets it, else from the call's directory.
- It ran against recorded hook input only; no live subagent was refused. The live run of the pre-start check did refuse
  profiled-worker calls through the same code.

### Worker profile

- On native Windows there is no sandbox: an allowed command such as `npm test` or `git commit` runs project code (tests,
  git hooks) with your full rights, and that code can read and write anything you can. That includes the profile's
  settings file and the verdict.
- `dontAsk` also runs Claude Code's own read-only commands and a redirect inside the working directory without an allow
  rule, and Claude Code's shell path check is a heuristic: in tests a shell write outside the working directories got
  through in bypass mode and through an allowed `node`. Treat the file-tool boundary as firmer than the shell one. The
  hook layer judges the shell words as well, but only as text.
- The project's own `.claude/settings.json` still applies (the setting source `project`): its hooks, env and plugins add
  to the profile, and the keys that widen it are refused by the `project-settings` state. `--status` lists its allow
  rules.
- Dropping the token variables does not remove stored credentials (a git credential manager, the `gh` keyring); an
  allowed command can use them. The default list has no `git push` and no `gh`. Credentials in other variables reach the
  worker unless named in `isolation.dropEnv`; the stronger scrub (`isolation.envScrub: true`) is refused by the check on
  Claude Code 2.1.332.
- The settings file and the outbox live in the ghorc tmp directory. An OS temp cleaner (Windows Storage Sense, for
  example) can delete them; starts are then refused until `--canary` runs again. A tmp directory or plugin path with a
  space cannot be used (set `GHORC_TMP`).
- The fingerprint matches the `claude` on the lead's `PATH`; a tab with another `PATH` may run another `claude`.
- The Linux sandbox block was not run live (see above).
- No profiled worker was started in a real herdr or hc tab. The start forms ran against the guard and a fake `claude`
  only (the probe at the end of this round, and the tests), and the live checks that were run (the full word set, the
  eight-step prompt, `--tools` from PowerShell, `--env NAME=` on herdr, a worker in a worktree under
  `.claude/worktrees/`) used `claude -p`. The lists of the start order were read from recorded `herdr tab list` and
  `herdr pane list` shapes, not from a live herdr.

### The tabs guard (what it does not see)

The profile words are checked on the start line the guard is shown. It does not see:
- a start hidden inside a command string (`bash -c "..."`, `powershell -Command "..."`, `eval`, a script file);
- a start typed into a pane or a terminal by hand;
- a worker made without `hc` or `herdr` (another program, a plain `claude` in a terminal);
- a start with another program kind (`herdr agent start --kind` other than `claude`).

Such a worker runs without the profile and without the second layer. Only the lead's own rules (skill `ghorc:lead`)
say not to start one.

### Pre-start check

- It tests the profile, not the project: it runs in a throwaway directory, so the project's own `.claude/settings.json`
  is not part of it (the `project-settings` state covers the widening keys). It does not test what an allowed command can
  do, the network, subagents or hard links.
- One Haiku run per layer decides. A model that skips a step gives `silent`, never `ok`; the automatic repeat gives
  that session one more chance.
- The verdict is a local state file; a session that writes it by hand can fake it.
- A Claude Code auto-update makes the verdict stale; worker starts are refused until the check runs again.
- Session one proves the first layer only as far as the model attempts the steps; and the two-session form has not been
  run live yet (the single-session form was).

### Worker clones, known limits

The sentence of [Worker clones](#worker-clones) first: a clone keeps a worker's file tools and its git away from your
checkout; it does not contain the programs the worker runs: on native Windows an allowed command still runs with your full
rights, and the files a take copies are code that your tests will run.

What the clone and the take do not do:
- **Programs are not confined.** An allowed command the worker runs (`npm test`, `git commit`) can write anywhere you can,
  including your real checkout, `<D>/.meta` (the registry, the lock, the hooks directory) and the outbox. The clone
  confines file tools and git, not programs. The git config of the clone is the worker's, so it can name programs that
  run in its own session. Taken files are worker code: `checks.fast` in the intake runs them, as it does for a worker
  branch today, and a changed `package.json` is only flagged (C-26), not refused.
- **Case-only renames are not seen on Windows** (git with `core.ignorecase` true reports no change for `bin.dat` to
  `BIN.dat`), so they are not taken. Found in the design checks, not re-run in this round.
- **Submodule content** is neither in the clone nor taken; ignored files are never taken, and untracked build output that is
  not ignored is taken (up to the limits); LFS files are pointers in the clone, and a changed LFS file goes through the
  project's lfs filter at the take.
- **Your own filters run on taken content.** The base's attributes with your git config (`filter.*.clean`, LFS) run at the
  `git add` of the take; only the worker's attributes are kept out (`--attr-source`).
- **Dependencies are not in a clone** unless seeded; a seed loses its links (a pnpm layout breaks), costs a copy per clone,
  and a seed that is ignored only through a `.gitignore` that is not committed is not caught by the check of C-8 as you
  see it. Each clone holds the full history of its base.
- **The snapshot is per file.** A process the worker left running can change files between the reads; a file that
  changes while it is read is caught (`changed while reading`), a set of files is not read atomically.
- **The nested-repository defence is a second layer** (`submodule.recurse=false`, `diff.ignoreSubmodules=all`,
  `--ignore-submodules=all`, and a check of every gitlink path): the `core.fsmonitor` route was already closed by an
  earlier option, and other keys of a nested config were not tried.
- **A clone path swapped for a link** between the directory check and git's status is not re-checked inside git; the
  candidate files are still checked one by one, so the effect is a listing, and the copy refuses them (`link in path`).
- **Windows 8.3 short names**: a component that looks like one is refused, but a real alias was not tried on this machine.
  HFS+ and Unicode-ignorable aliases of `.git` are not recognised by ghorc (git's own `core.protectHFS` covers the checkout).
  On posix a file swapped for a FIFO between the check and the open is guarded with `O_NONBLOCK`; no FIFO test ran.
- **The exec bit on Windows** comes from the base; new files are 0644.
- **Shallow or partial project repositories** were not tried: `prepare` prints git's error (C-9).
- **`prepare` does not check `isolation.workerProfile` itself**: the cross-key is the config check (a fatal problem, so C-2).
- **`list` and the SessionStart line read the registry without a lock.**
- **Clones accumulate** until `drop`; the worker's ghorc ledger lines under `<C>/.claude/ghorc-out/` go with the clone.
- **Linux `/tmp`** may be emptied at boot (not checked per distribution): set `GHORC_TMP` to a persistent directory.

What the guard does not see (all of this is allowed today):
- **K-4 judges command text.** A path filled in by a variable or a command substitution, a relative path after an earlier
  `cd`, a link or junction inside the project that points into a clone, a script, or a program that builds the path itself
  reaches a clone unseen: it stops mistakes, not a determined lead. The false hits are listed above.
- **On herdr** the guard binds a clone to the `--cwd` of `tab create`; the pane that `herdr agent start` names is not
  checked against it. A shell pane made by `tab create --cwd <clone>` for a clone label lets the lead type there, and what it
  types is checked only when the command names the clone path.
- **A worker the guard does not see** (the cases of [The tabs guard (what it does not see)](#the-tabs-guard-what-it-does-not-see))
  is not in a clone.

Not run live:
- No clone worker was started in a real herdr or hc tab. Starts, attribution and the `clones:` line ran against the guard
  with recorded lists. Whether Claude Code asks the folder-trust question in each new clone is not known.
- The take pipeline did not run on Linux: WSL2 on the test machine has git 2.34, which lacks `--attr-source`. Case collisions
  were not tested on a case-sensitive file system, and the Linux start forms were not run through the guard.
