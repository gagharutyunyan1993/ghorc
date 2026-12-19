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
  began with `cd ...` or `git -C ...` (the default list refuses these by name): write the paths from the project
  directory. A project that lists them can instead see `... the command changes directory with "<chg>" and the directory
  it ends in cannot be told from the text, so <w> cannot be judged against it; ...`: the line holds a directory change
  whose result cannot be told (`cd -`, `~`, a glob, a change in a loop, `CDPATH`) or a command after such a change,
  also one without a path word. Write the path from the project directory instead of changing directory, or run the
  program with a path or as a command line of its own. A `cd` into a directory that does not exist yet is judged from
  both directories (the one before it too), so a later `..` or `.` can be refused with an outside-the-project text:
  create the directory in one command line and use it in the next, or write the paths from the project directory.
  With `cd` or `git` listed a line is also read from the starting directory, so `cd src && cat ../README.md` or
  `git -C src restore a.js` is refused with an outside-the-project or git-path text: write the path from the project
  directory (`git restore src/a.js`, `cat src/a.js`).
- `isolation.subagents: the command has a comment (a # that starts a word) with a quote character or backtick after it
  on the same line, which can hide the next line from the check, so the command is refused; write the comment without
  quote characters and backticks, or leave it out.` The command holds a comment (`# don't use it`, `# see "x"`) with a
  `'`, a `"` or a backtick after the `#` on the same line; this is refused with every command list, the default one
  included. Write the comment without quote characters (`# do not use it`) or leave it out. A `#` inside quotes
  (`git commit -m "fix #12"`) or inside a word (`a#b`) is not a comment and is judged as before.
- `isolation.subagents: the command uses the stop-parsing token --%, after which PowerShell reads the rest of the line
  as plain text, so the command cannot be judged; write the command without --%.` A PowerShell command holds `--%`
  outside quotes, glued to other characters or not, whatever follows it; this is refused with every command list, the default one included.
  Write the command without `--%` (the arguments written as usual). `'--%'` inside quotes and Bash are not affected.
  The quoted text can also be the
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
  `git restore src/a.js`. With `cd` or `git` listed the same text also answers a `git -C <dir>` (or a git after a
  directory change) whose `<dir>` does not exist, holds or lies below another repository (a nested repository, a
  submodule, `.claude/worktrees/x`), or that has another command in front of it, or a pipe, a background `&`, a
  `coproc` or a substitution anywhere in the line (`cat a.js && git -C src status`, `git -C src log -n 5 | head`,
  `git -C src status && ls | cat`, `git -C src log "$(cat x)"`), although the directory may be fine: the wording does
  not describe that cause. Run git from the project directory with paths (`git status -- src`), or put the git
  command first (`git -C src status && ls`) and write it without the pipe or substitution (`git -C src log -n 5`),
  the other command in its own call; `cd src && git status && git log -n 1` is refused, so run the two git commands
  as separate command lines.
  The same text answers `rm`, `rmdir`, `mv` and `unlink` (and `Remove-Item`, `del`, `rd`,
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
  The same text is given for a clone worker whose start directory is the clone's own `.git` or `.claude` or inside one
  (`<clone>/.git/hooks`, `<clone>/.claude/ghorc-out`), with `of the project` as printed; a clone has no worktree
  exemption. Start in the clone root or in an ordinary directory of the clone. A link or junction on the way inside the
  clone, or a clone directory that is itself a link, gets the `is outside the project` text. A lead whose own session
  directory is inside a clone is answered by the `clone: the lead runs nothing in or on a clone` text first.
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

### Worker clones

Only with `isolation.clone` on ([isolation.md](isolation.md#worker-clones); every text is listed there with its place in
the flow). `<D>` is `<tmp>/ghorc-<user>/clones-<hash>`. Texts printed by `node "<plugin>/scripts/clone.cjs"` (exit code 1
for a refusal):

| text printed | cause and what to do |
|---|---|
| `clone: isolation.clone is off in .claude/ghorc.json, so worker clones are not used.` | `prepare` with the key off. The owner switches it on (`/ghorc:setup`, item `clone`), or the lead works in a worktree. |
| `clone: .claude/ghorc.json is invalid (<reason>); fix it first (node scripts/check-config.cjs).` | The config does not load; `take` and `drop` need it too (`drop --discard` does not). Fix the file. |
| `clone: <n> is not a worker name whose role is in isolation.cloneRoles (<roles>).` | The name is not `<pkg>-<role>` with a listed role. |
| `clone: git <v> is older than 2.41; clones need git --attr-source, which keeps a worker's .gitattributes from choosing filters. Update git.` | `prepare` and `take` need git 2.41 or newer. Update git (the WSL2 of the test machine had 2.34). |
| `clone: <n> already has a clone (<state>) at <D>/<n>; take its result, or drop it: node "<plugin>/scripts/clone.cjs" drop --name <n>.` | An entry of that name exists. `take`, then `drop`. |
| `clone: <D>/<n> exists without a registry entry; remove it by hand, then prepare again.` | A directory without an entry (a failed removal or a hand-made one). Remove it. |
| `clone: <rev> is not a commit in this repository (<message>).` | The revision does not resolve; `git fetch` first when it is a remote branch. |
| `clone: <rev> and this checkout's HEAD differ in session config paths, which a worker in the clone would load: <paths>[ and <m> more]. Bring this checkout to that config first (the owner works with it here), or base the clone on a revision without these changes.` | The revision changes `.claude/`, `CLAUDE.md`, `.mcp.json`, hook or editor settings and similar paths against your HEAD. The owner brings the checkout to that config, or the lead picks another revision. |
| `clone: seed <p> is not ignored by git in this checkout; only ignored paths (dependencies, build caches) can be seeded.` | A `cloneSeed` entry git does not ignore in this checkout. The owner fixes `isolation.cloneSeed` or `.gitignore`. A seed that is refused for another reason gets the next text. |
| `clone: seed <s> is refused: <why>.` | `<why>` names the reason: a link in the seed path (`<first link> is a link in this checkout, and a seed path holds no links`), an absolute path, `.`, `..`, an empty component, `.git`, or a name that cannot be checked out everywhere. The owner fixes `isolation.cloneSeed` (the full list of reasons is C-30 in [isolation.md](isolation.md#the-texts-of-clonecjs)). |
| `clone: <dir> is inside a worker clone, which is not a project; run the command for the project (--cwd <project directory>).` | The working directory, `CLAUDE_PROJECT_DIR`, `--cwd` or the `--into` of `take` is inside a clone. Run the command with `--cwd <project directory>`. |
| `clone: preparing <n> failed at <step>: <message>; the clone and its entry were removed.` | A step failed (`the clones directory`, `the registry entry`, `git init`, `the clone config`, `fetch`, `checkout`, `copying .claude/ghorc.json`, `copying the seeds`). Read `<message>` (disk space, permissions, a long path), run `prepare` again. |
| `clone: no clone named <n> (node "<plugin>/scripts/clone.cjs" list shows them).` | `take` or `drop` of a name without an entry. Run `list`. |
| `clone: <n> is not ready (state preparing: a prepare is running or failed); drop it and prepare again.` | `take` of an entry still `preparing`. `drop`, then `prepare`. |
| `clone: <n> is still working; take its result after its report line (DONE or BLOCKED).` | `take` while the worker works. Wait for the report line. |
| `clone: <k> changed files to take, more than isolation.cloneMaxFiles (<max>); nothing was taken. Generated files that belong in .gitignore are the usual cause; otherwise the owner raises the limit.` | Too many changed files. Add the generated files to `.gitignore`, or the owner raises the limit. |
| `clone: <x> MB of changed files, more than isolation.cloneMaxTotalMb (<max>); nothing was taken.` | The total size is over the limit. The owner raises it, or the worker removes the large files. |
| `clone: the first take of <n> needs --branch <new branch> (take makes a worktree at .claude/worktrees/<branch> from the base) or --into <an existing clean worktree>.` | A first take without either option. Give one. |
| `clone: branch <b> <why>; pick another name, or use --into <its worktree>.` | `<why>` is `is not a valid branch name` or `already exists`. |
| `clone: <dir> is not a worktree of this repository (git worktree list).` | `--into` or the recorded intake is not a worktree of this repository. Name a listed one. |
| `clone: the intake <dir> has uncommitted changes; commit or discard the previous take first.` | The intake is not clean. Commit or discard, then `take` again. |
| `clone: take #<k> of <n> conflicts with <branch> in <files>; the intake is back as it was. To apply it by hand: git -C <dir> cherry-pick --no-commit refs/ghorc/takes/<n>, resolve the conflicts, then commit.` | The take conflicts with the branch; nothing changed. Apply it by hand as the text says. |
| `clone: <D>/<n> is no longer a plain directory; nothing was read.` | The clone directory was replaced by a link or a file. The owner looks at it; then `drop --name <n> --discard`. |
| `clone: <step> failed: <message>; nothing was taken.` | A git call or stage failed (a cherry-pick without a conflict, a registry write). The intake is back as it was; read `<message>` and run again. |
| `clone: <n> still has a live tab; close it first.` | `drop` while a tab of that name is listed. Close the tab. |
| `clone: <n> has <k> changed files that were never taken and <m> paths listed as not taken; take them, or drop --discard once the owner has seen the list (<D>/.meta/<n>.not-taken.txt).` | `drop` would lose work. The line is followed by `never taken (<K>):` and `listed as not taken (<M>):` with the first 20 names of each, then `- and <N> more` (the whole list is in the file the line names). `take`, or show the owner the list and then `--discard`; `--discard` prints `drop --discard: <K> files never taken and <M> paths listed as not taken are lost with <D>/<n>.` and the same names before it deletes. |
| `clone: could not remove <D>/<n> (<code>); close programs that use it and run drop again.` | A program holds a file in the clone (an editor, a test runner, a shell in it). Close it. |
| `clone: the registry entry of <n> belongs to <other>; nothing was done.` | The entry names another project root. Not this project's clone. |
| `clone: note: tool configuration changed in this take (<groups>); it runs or steers programs on this machine when you test or build, open the editor or push, so read that diff before running anything.` | A note, not a refusal: the take wrote or deleted files of the tool-config lists (`<groups>` is `test or build: <files>; editor: <files>; CI: <files>`, 20 names in all dealt over the groups that have files, then ` and <N> more`). Read `git -C <intake> diff --cached -- <file>` for each file named, first. |
| `clone: <n> is in use by another clone command (pid <pid>, since <time>); wait for it to end, or remove <D>/.meta/<n>.lock if that process is gone.` | Another `prepare`, `take` or `drop` of that name holds the lock. Wait; remove the lock file only when that process is gone. |
| `clone: <D>/.meta/nohooks is not an empty real directory; git is pointed at it for hooks, so it must hold nothing. Empty it and run the command again.` | The directory has content or is a link (a worker's allowed command can write there). Empty it and tell the owner. |

Lines of a take that are not refusals: `take <n>: nothing new since <take #k | the base <sha7>>.`; `not taken (tell the owner;
the files stay in <D>/<n> until drop): <m>` followed by `- <path>: <reason>` lines (the reasons are listed in
[isolation.md](isolation.md#what-take-does-not-copy); the lead tells the owner and does not drop with `--discard` before
the owner has seen them; the reason `ignored only by a rule written in the clone` means the worker's own `.gitignore` or
exclude rule hides the file, and the file is not taken); `note: the tab list could not be read; take only after <n>'s report line.` and `note: the tab
list could not be read; drop only after <n>'s tab is closed.` (the tab backend did not answer: check the worker's state
yourself).

Texts of the tabs guard (a worker start or a lead command is refused; they appear under a `tabs-guard:` header, with the
profile texts above when both apply):

| text printed | cause and what to do |
|---|---|
| `clone: <n> has no prepared clone; while isolation.clone is on a <kind> works in one: node "<plugin>/scripts/clone.cjs" prepare --name <n> --from <rev>, then start it with --cwd <the printed clone>.` | The start of a clone role without a registry entry of this project. Run `prepare`, then start with `--cwd <C>`. |
| `clone: <n> starts only in its own clone: --cwd <C>.` | `--cwd` is missing, a variable, the project, inside a clone or another clone's, or a link to one. Use the corrected form. |
| `clone: <n>'s clone is not ready (state preparing); drop it and prepare again.` | A `prepare` is running or failed. `drop --name <n>`, then `prepare`. |
| `clone: the lead runs nothing in or on a clone (<p>): its files and .git are the worker's, and git config there runs programs (core.fsmonitor, core.pager, aliases). Read its files with the Read tool; take the result with node "<plugin>/scripts/clone.cjs" take --name <n>.` | A command names a clone (or the clones directory, or the system temp directory above it). Use the Read tool, or `take`. For a false hit see [K-4](isolation.md#k-4-what-counts-as-naming-a-clone). |
| `clone: the clones directory could not be resolved (internal error), so the start is refused.` | The guard could not resolve the clones directory. Run `clone.cjs list`; report the message if it fails too. |
| `clone: the clone registry could not be read (<message>), so the start is refused.` | Reading the registry entry failed. Report `<message>`. |
| `clone: the time for this decision was used up before the clone registry could be read, so the start is refused.` | The hook's 6 s deadline ran out first. Run the same start again; if it repeats, the disk or the machine is slow. |

**The tab guard keeps refusing a command that does not touch a clone.** It is probably a false hit of K-4: a word that
looks like the system temp directory, the clones directory or a glob over them (`ls /tmp`, `rm clones-*.log` from outside the
project, `echo {1..100}`, an unplaced `~/x*` with `clone` anywhere in the command). The list is in
[isolation.md](isolation.md#k-4-what-counts-as-naming-a-clone). Write the command so it names none of them; a lead that
needs a clone's files uses the Read tool.

**Claude Code stops on a folder-trust question in a new clone.** Not known whether it asks (no clone worker was started in a
live tab yet). `herdr agent start` then returns `agent_not_ready`: read the screen with `herdr agent read <name> --source
recent-unwrapped` and tell the owner; do not start it again.

**Clones fill the disk or vanish.** Clones are never deleted automatically (the tmp cleanup skips `clones-*`); list them with
`clone.cjs list` and `drop` finished ones. On Linux `/tmp` may be emptied at boot: set `GHORC_TMP` to a persistent
directory, or a clone and its registry go with it.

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

## Workers started with worker.cjs

Every refusal is one stderr line `worker.cjs: <code>: <text>` and exit 2 (refused), 1 (the host or the disk failed) or 3
(wait timeout). Hosts and the protocol: [hosts.md](hosts.md).

- `never_started`: No hook of the worker arrived within `worker.startTimeoutS`. Read the tab (`worker.cjs read <n>`):
  a dialog (trust folder, bypass warning) or a wrong `claude` path. Two in a row make `spawn` answer `start-failures`.
- `dead`, `gone`, `host-gone`: The worker's process is gone, its tab left the host's list, or the host does not
  answer. Read the report file, then re-brief; `host-gone` may come back, `dead` does not.
- `blocked`: A dialog waits (`waiting_for` names the kind). `send` is refused with `blocked`; read the screen and tell
  the owner.
- `unsupported`: The host (or its mode) has no such verb: `send` does not exist on a file-mode host (`read` prints the
  last message only), nor does `spawn` on `none`. Write a new brief and start a new worker, or use the Agent tool.
- `remote`: File mode is refused in an SSH, container or Codespaces session. Use a full-mode host.
- `held`: The ghorc service refused the start (`ghorc expect` answered `conflict`): a storm, a quarantine or the limit
  episode; the text says which. No agent was started and the empty tab is closed. Wait for the time it names, or the
  lead lifts it: `ghorc clear --storm <name>` or `ghorc clear --limit`.
- `capacity`: `tabs.maxWorkers` or `capacity.agents` has no room: accept and close before opening.
- `not-idle`: The worker is not `idle` or `done` after the 3 s settle, or its input box holds text. Wait for the
  background `wait`.
- `submit-not-observed`: No prompt with the sent text reached the worker's hook within 10 s. Read the screen once
  before any new send: the text may have arrived.
- `owner-prompt`: The owner typed into the worker after it finished. `close` needs `--force`, only on the owner's
  word.
- `name-taken`: A registration of that name is not in a final state. `worker.cjs list`, then close or cancel it.
- `not-mine`: The registration belongs to another lead: `adopt` it when that lead is gone.
- `io`: A file under `<tmp>/workers/` could not be written. The directory must be a private directory of yours (not a
  link).
- `profile-required`, `profile-off`, `profile-refused`: The worker profile rules of [isolation.md](isolation.md):
  `--profile` is needed while `isolation.workerProfile` is on and refused while it is off.

A file-mode tab (`wt`, Warp) shows the tab title the lead printed; if `worker.fileModeEnd` is `stay` the owner closes
the
tab after `worker.cjs close`. Warp needs the app to be running and, for the `warp://` link, the channel of
`host.warpChannel`; a missing hook within the longer start window means the link opened nothing.
A raw `tmux`, `wezterm cli`, `wtcli`, `wt`, `warp://` or `worker.cjs spawn|send|cancel|close|resume|adopt` command
from a
subagent or a worker, and a Write, Edit or redirection into `<tmp>/workers/`, is denied by the guards.

## Where files live

`<tmp>` is the OS temp directory (`%TEMP%` on Windows, usually `/tmp` on Linux); the plugin works in
`<tmp>/ghorc-<user>` (one directory per OS user) and `GHORC_TMP` replaces that whole path. Per project root (an
8-character hash) it keeps `watchdog-<hash>.log`, `.pid`, `.beat`, `.state.json` and `alerts-<hash>.log`; per session
an alert offset file and read counters; for everyone `denials.log` and `config-valid.json`. The status line writes
`<os tmp>/ghorc-<user>/ctx/<root hash>/ctx-<session_id>.json` (before 0.11 `<project>/.claude/ctx-*.json`; session start deletes those).
With `isolation.clone` on, worker clones live in `<tmp>/ghorc-<user>/clones-<root hash>/<name>` with their registry in
`.meta/` next to them; the cleanup leaves `clones-*` alone ([isolation.md](isolation.md#worker-clones)).
The files of `worker.cjs` live in `<tmp>/ghorc-<user>/workers/` ([hosts.md](hosts.md#files)).

Per-user files that no project owns live in `~/.ghorc/`: `denylist.txt` for the leak guard and `user.json` with the
`publicRemotes` answer (`GHORC_DENYLIST_FILE` and `GHORC_USER_FILE` move one file each).
The installed leak-guard hook is `.git/hooks/pre-push` with a copy of the script at `.git/ghorc-check-public.cjs`, both in
the `.git` directory of the clone and never tracked. In the common git directory (the main clone's `.git`, also from a
linked worktree) the guard keeps `ghorc-check-public.seen`: the tips it scanned clean for each push URL
(spelled the same way), so that a later push does not scan them again (delete it to force a full scan; a changed
denylist, allowlist or guard text empties it).
`node scripts/check-public.cjs --preflight` reports the state of the hook and its copy. It says `hook: missing` for a
foreign pre-push hook until the block that `--install-hook` printed sits at the top of that hook.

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
real `~/.claude/projects`; one test fails on any Cyrillic character in the repository, except the copied trigger phrases (eval `prompt.md` files,
the `when_to_use` line of the methods skill, the `description` line of the two method agents).

**Versioning.** Bump `version` in `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` and `package.json`
together and add a `CHANGELOG.md` entry; an installed copy sees no update without a version change. See also
[CONTRIBUTING.md](../CONTRIBUTING.md).
