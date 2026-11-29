# Isolation (opt-in)

Three features keep subagents and tab workers inside tighter bounds than ghorc's other hooks do. All three are off by
default: with every key below absent, ghorc behaves exactly as in 0.11.5 and no hook entry is added. They are owner
decisions, so `/ghorc:setup` asks about them (items `confine` and `workerProfile`) and `--apply all` never picks them.

| Feature | Key | Who it binds | Page section |
|---|---|---|---|
| Subagent confinement | `isolation.subagents` (`"off"` / `"on"`) | subagents (Agent tool calls) | [below](#subagent-confinement) |
| Worker profile | `isolation.workerProfile` (`false` / `true`) | tab workers started on hc or herdr | [below](#worker-profile) |
| Pre-start check | none (part of the profile) | decides whether a profiled worker may start | [below](#pre-start-check) |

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
  StructuredOutput`, and any tool whose whole name matches a regex of `isolation.allowTools` (the pattern is anchored at
  both ends, see the note under the keys table). The agent type `ghorc:consult`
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
  segments of `checks.fast`, cut the same way (`npm test && npm run lint` allows both parts). A leading `NAME=value` fails that
  check. Last, every word of the command is read the way the shell reads it (quotes removed) and judged as a path: a
  word that starts with `/`, `~`, `\\` or `X:\`, or has a `..` segment, must lie in a writable place (not in the plugin
  directory, not in `.git`, not in the protected part of `.claude`), also when it is quoted. Redirect targets count as
  writes. A word with `*`, `?` or `[` is refused when the directory holds a link or cannot be read. The command's own
  working directory must be a readable place. `/dev/null` is exempt. `git --no-pager <subcommand>` counts as
  `git <subcommand>`. `cd <dir> && ...` and `git -C <dir> ...` are not on the list: they are refused, not followed (the
  refusal adds `Run the command from the project directory and name paths from there.`), so the command runs from the
  project directory with paths written from there.
- **Name the files a git command changes.** The git subcommands `status`, `diff`, `log`, `show`, `rev-parse`, `ls-files`,
  `add` and `commit` are not judged this way. The pathspec subcommands are `clean`, `stash` (only `push`, `save` or no action), `checkout`, `reset`, `worktree` (only
  `add`), `mv`, `rm` and `restore`: every word that is not an option is judged as a path word; for `restore`, `rm` and
  `mv` it also counts as the path of the command, for the others only a word after `--` does (a word before `--` may be
  a branch name). Every counted path must exist on disk (a missing word is refused; the target of `mv` and the path of
  `worktree add` may be new when their parent directory is in the project). Every other git subcommand that is not in
  the plain set (`merge`, `pull`, `rebase`, `cherry-pick`, `revert`, `switch`, `branch`, `grep`, `blame`, `stash pop`,
  `sparse-checkout`, `lfs`, ...) is refused with no path, whatever follows `--`, when the owner has listed it (`git merge
  -- other`, `git branch -f -- main other`). A
  path word is refused when it holds `*`, `?` or `[`, when it starts with `:` (git's pathspec magic), or
  when it names a directory inside the project that holds a `.git`, a `.claude` or a `.mcp.json` at any depth: git would
  expand such a word onto a file the other rules protect. The directory walk reads at most 3000 directories, does not
  follow links, and refuses when it reaches the limit or cannot read a directory. Also refused: `--pathspec-from-file`
  and `--pathspec-file-nul` (an abbreviation of 6 or more characters too), and a pathspec subcommand with no path (`git stash`, `git reset --hard`, `git checkout other-branch`, `git clean -fd src`, `git
  restore`; the text then shows `git <subcommand>`; `git clean -fd -- src` passes). So `git restore src/a.js` passes, and `git restore .` in a project root is refused (the root holds
  `.git`). **With a revision the path must be a file that exists.** For `git restore` with `-s` or `--source` (the letter
  `s` also inside a short bundle: `-WsHEAD~1`, `-qsHEAD~1`, `-Ws HEAD~1`; the bundle is read letter by letter as git
  reads it, and after `-U` the rest of the bundle is that option's value, so `-Us` sets no revision), and for
  `git checkout <revision> -- <path>`, every path operand must be an existing file on disk: a directory, `.` or a path
  that is missing is refused, because a revision can bring a whole directory back, including a protected file that the
  disk no longer shows (`git restore -s HEAD~1 -- src/a.js` passes, `git restore -s HEAD~1 -- src` does not).
- **Git commands that write through content are refused.** `git apply`, `am`, `update-index`, `read-tree`,
  `checkout-index`, `filter-branch`, `submodule` and `replace` are refused even when the owner lists them, and so is
  `git config` in every form that writes (a key and a value, `--add`, `--unset`, `--edit`, `set`, `unset`, ...), because a
  patch, a mailbox or a configuration key can change a protected file or the hooks path without naming it. `git config`
  reads (`--get`, `--get-all`, `--get-regexp`, `--list`, `get`, `list`, or a key alone) pass when `git config` is listed.
- **No link-following walks.** `grep` with `-R` (also inside a bundle such as `-Rn`) or `--dereference-recursive` (5 or
  more characters), `ls` with `-L` or `--dereference` together with `-R` or `--recursive`, `find` with `-L` or `-follow`,
  and `rg` with `-L` (also in a bundle such as `-nL`) or `--follow` are refused. `grep -r`,
  `ls -R`, `ls -L` alone, `find -P` and `rg --no-follow` are not. Other listed programs with a link-following switch
  (`du -L`, `cp -rL`, `tar -h`) are not looked at (see [Limits](#limits)).
- **`find` may not delete, and its `-exec` program must be listed.** `find ... -delete` is refused in every form (also
  quoted, also with a clean start directory) with `isolation.subagents: find -delete removes every match below its start
  directories, which can reach .claude, .mcp.json or .git, so a subagent may not use it; delete named files with rm.`
  `find -files0-from <file>` is refused with the file-list text below. The program after `-exec`, `-execdir`, `-ok` or
  `-okdir` (its words up to `;`, or up to a `+` directly after `{}`) is judged as a command of its own, by every rule
  it meets on its own and with the same texts: it must be on `isolation.commands`, its words are judged as paths,
  `git rm -rq .`, `git merge -- other`, `grep --files-from list.txt x` and `find . -delete` get the text they get alone
  (`find src -exec curl a.js ';'` is refused as not on the list). A nested `find` is judged the same way down to depth
  3; a fourth level is refused with the not-on-the-list text. A program that is not a plain reader with a start
  directory that can reach `.claude`, `.mcp.json` or `.git` is refused with the git path text. `-execdir` and `-okdir`
  run the program in the directory of each match, so for a program that is not a plain reader any word that is not an
  option and holds no `{}` is refused with the git path text (`find src -execdir rm a.js ';'`; `-execdir cat a.js ';'`
  and `-execdir rm {} ';'` pass). The file operand of `-fprint`, `-fprint0`, `-fprintf` and `-fls` is judged as a write
  target: `-fprint out.txt` passes, `-fprint .claude/x` does not. In Bash `{}` is judged as each start directory of the
  `find` (`.` when there is none), also inside a larger word (`{}.bak`, `{}/..`): `find src -name "*.js" -exec cat {}
  ';'` and `find src -exec grep -n x {} +` pass, `find . -exec rm {} ';'` and `find src -exec git rm -rq {}/.. ';'` are
  refused with the git path text on `.` and on `src/..`. A `{}` form is allowed only when a bounded walk of every
  start directory (3000 directory reads, links never followed) finds no symbolic link or junction whose real path leaves
  that start directory. The walk starts at the real path of the start directory, also when the start word is itself a
  link (`src/lnk`, `src/lnk/`, `src/lnk/.`) or has a link in an earlier component. A link that cannot be resolved, a
  directory that cannot be read, a start directory that does not exist and a tree of more than 3000 directories refuse
  it too, with the git path text on the start directory, whatever the inner program is (a reader too). `find -H`
  together with `{}` is refused like `-L`, wherever it stands among find's leading options in front of the start
  directories (`find -D tree -H src ...`, `find -O2 -H src ...`) (`... makes find follow links out of the project; use
  find -P instead.`); `find -H src -exec cat a.js ';'` and `find src -exec grep -Hn x {} +` pass. The daily cost is a start
  directory that holds a link leaving it (a `node_modules/.bin` link, a workspace link to a sibling package) and a very
  large tree (a big `node_modules`): the whole `{}` form is refused, so name the files or use `find` without `-exec`.
  The walk costs about 0.6 to 0.8 s on a tree of 3000 directories, none on a small one. In PowerShell `{}` has no such
  reading and those forms stay refused.
- **`rm`, `rmdir`, `mv` and `unlink` (and `Remove-Item`, `del`, `erase`, `rd`, `ri`, `Move-Item`, `mi`, `move` in
  PowerShell) may not take a directory that is the project or holds or reaches a protected name.** Every operand
  (the source and the target of `mv`, the value of `-t lib`, `--target-directory=lib` or `-Path:lib`) that is an existing
  directory in a writable place and is the project itself, or holds a `.git`, a `.claude` or a `.mcp.json` at any depth,
  is refused with the git path text, as for `git clean`: `rm -rf lib` where `lib` holds `.claude`, `rm -r .`, `mv lib
  other`. Files and directories without a protected name pass (`rm -rf src/tmp`, `mv src/a.js src/b.js`). The daily
  cost is a directory that holds a nested `.git` or `.claude` (a nested repository, a worktree) and a directory that is
  too large for the walk (3000 directory reads, such as `node_modules`): the directory is refused whole, so name the
  files instead.
- **No option that reads a list of files from a file.** For `wc`, `du` and `sort` every abbreviation of
  `--files0-from` from `--f` on is refused (`--f=x`, `--file x`, `--files0-f=x`). For every other program an option
  whose name is `--files0-from` or `--files-from`, or a prefix of one of them that is at least `--files` long
  (`--files0=x`, `--files-fr=x`), is refused. `tar -T` is refused with a capital `T` anywhere in a short bundle (`-T list`,
  `-cvTlist`) and in the first word when it has no dash (`tar cT list`, `tar cfT a.tar list`); this also refuses a
  harmless bundle whose `T` belongs to the value of another option (`tar -fTest.tar`). The list in the file can name files
  outside the project. Options that only
  start with `--files`, such as `grep --files-with-matches`, `grep --files-without-match` and `rg --files`, pass.
- **A colon in a word (Windows only).** In a shell word a `:` is ordinary text: `npm run test:unit`,
  `pytest tests/a.py::test_x`, `git commit -m fix:x`, `git show HEAD:src/a.js` and `grep "TODO: " src` pass in Bash. The
  word is judged twice, as written and with every path segment cut at its first colon, and the cut form must lie in a
  writable place and not name `.git`, `.claude` or `.mcp.json` (`cat .mcp.json:x` is refused as `.mcp.json`). A stream
  type (`:$DATA`, `:$INDEX_ALLOCATION`, `:$INDEX_ROOT`, `:$BITMAP`, any case) is refused. For the file tools every path
  with a `:` after the drive prefix is refused. A word that starts with one letter, a colon and then white space (`a: b`) reads as a drive-relative path,
  except where the program reads text: the pattern of `grep`, `egrep`, `fgrep` and `rg` (the first operand, or the value
  of `-e`, `--regexp` or an unambiguous abbreviation of it), the value of `--grep`, `-S` and `-G` of `git log`,
  `show`, `diff`, `whatchanged` and `rev-list` (the words stop counting at `--`), and every operand of `echo` and
  `printf`. So `grep -n "a: b" src/config.ts`, `grep -A 3 "a: b" src`, `grep -ie "a: b" src`, `grep --regex "a: b" src`
  and `git log --grep "fix: x"` pass. A short bundle is read letter by letter like `getopt`: the letters that take a
  value (`e f A B C m d D` for `grep`; `e f g t T r m A B C M j E` for `rg`) take the rest of the bundle or the next
  word. A long option counts as known only by its exact name (the part before `=`), or as an abbreviation of
  `--regexp` or `--file` when no other option name starts the same way. The known long options that take a value
  (`grep`: `--max-count`, `--context`, `--after-context`, `--before-context`, `--include`, `--exclude`, `--exclude-dir`,
  `--binary-files`; `rg`: `--color`, `--max-count`, `--context`, `--after-context`, `--before-context`, `--glob`,
  `--type`, `--type-not`, `--max-depth`) and `--color` or `--colour` of `grep` leave the pattern located, with `=` or with
  the value as the next word. Any other `--name=value` (`--unknown=1`, `--exclude-from=x`, `--label=x`) and any letter the
  guard does not know make the location not sure, and then no word is text. The lists of options come from `grep
  --help` of GNU grep 3.0 and `rg --help` of ripgrep 14.1.1, not from other versions. Refused although harmless: `cat "a: b"`,
  `grep --exclude-from=x "a: b" src`, `git blame -S "a: b" file` (the text rule is for `log`, `show`, `diff`,
  `whatchanged` and `rev-list` only), the second operand of grep, and, in PowerShell, a `name:rest` word of a program
  other than `git` and `hc` (`npm run test:unit`). On Windows the 8.3 short names of the protected names (`CLAUDE~1`, `MCP~1.JSO`, `GIT~1`) are
  refused like the names themselves. On Linux and macOS none of this applies.
- **Pattern operands of `find` and `grep` are not paths when they are quoted.** The word after `-name`, `-iname`,
  `-path`, `-ipath`, `-wholename` or `-regex` of `find`, and the attached value of `grep --include=`, `--exclude=` and
  `--exclude-dir=`, is a pattern the program matches names against. It is exempt from the path rules when it is one fully
  quoted piece without `$` or a backtick: `find src -name "*.test.ts" -not -path "*/node_modules/*"` and
  `grep -rn --exclude-dir="*/node_modules" foo .` pass. An unquoted operand (`-name {a,/outside/x}`), the separate form
  `--include "*/x"`, the start directories of `find` and every other program are judged like any other word.
- **Write a commit message freely, in plain words.** In a `git commit`, the word after `-m`, `--message` or a bundle of
  no-argument flags that ends in `m` (`-am`), and the value of `--message=`, is text when it is written as one fully
  quoted piece, `"..."` or `'...'`, also attached (`-m"fix: x"`, `--message="fix: x"`): it is not judged as a path or a
  glob. An unquoted or partly quoted message word is judged like any other word (`git commit -m fix /etc/hosts` names
  `/etc/hosts`), and a word after `<` is never a message. `$`, a backtick and, in PowerShell, typographic quotes still
  count, so Claude Code's usual `git commit -m "$(cat <<'EOF' ... EOF)"` is refused; use one or more plain `-m "..."`
  words.
- **Here-documents (Bash).** The body of a here-document is text, not commands: it is not cut into segments and its
  words are not judged as paths (`git commit -F - <<'EOF'` passes). With a quoted delimiter (`<<'EOF'`) the body is not
  judged at all; with an unquoted one a `$` or a backtick in it is refused like anywhere else, so a command that the
  body would run through `$( )` or backticks never passes. The reader reads the document the way Bash does (the tag is
  everything up to a blank or one of `; & | ( ) < >`, a quote or `$( )` that runs over a line break is followed), and
  wherever it is not sure what is a body (a closing line that is missing, a quote left open, `$((`, a tag that holds a
  `$` or a backtick, and a document opened inside `$( )`, `( )` or backticks that has a line holding the tag directly
  followed by `)` or a backtick before its exact terminator line: Bash ends such a document at that line, and the reader
  does not guess) it drops nothing: every line is judged as a command line. So an unusual here-document can be refused
  although its body is harmless; write the text to a file with the Write tool instead.
- **Be judged within 3 seconds.** The judging of a command runs in a worker thread, and the hook waits for it until 3
  seconds after the hook process started. A command that is not judged by then is refused (`the command could not be
  judged in time`, text below). If the thread cannot be created the call is judged in the hook's own thread, without the
  limit.

**Reading the key (fail closed).** The key counts as on for every value except: absent, `"off"`, `false` and `null`. So
`"on"`, `"ON"`, `true` and `"maybe"` all confine; the last three make the config invalid, and then every subagent call is
refused with the "is invalid" text below until the file is fixed. The key is first read from the raw file text, so a
file that does not parse still confines, and a `.claude/ghorc.json` that exists but cannot be read confines too. A
project without a `.claude/ghorc.json` has not opted in and is not confined.

**Confinement that was on stays on for the session.** When a session reads a valid config with the key on, it keeps what
it read (`isolation` and `checks.fast`) in a file of its own in the ghorc tmp directory (`confine-on.json`, under the
session id). If the config is later deleted, unreadable, invalid without the key, or the key is changed to `"off"`, the
subagent calls of that session are still judged with the kept settings; a config that is on but invalid still gives the
"is invalid" refusal. So switching confinement off takes a new session. This rests on one assumption that was not checked
in a live session: that the hook calls of a subagent carry the same `session_id` as the main session. Without a
session id there is no kept record, and the behaviour is the one described above. A session that never saw the key on
keeps nothing and is not affected. (A profiled worker does not need this: it is always confined.)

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

**Behaviour change for owners who wrote a partial `isolation.allowTools` pattern.** Each pattern is now matched against
the whole tool name (it is anchored at both ends). Earlier a pattern matched anywhere in the name, so `mcp__docs__`
admitted every tool of that server; now it admits only a tool named exactly `mcp__docs__`, and `mcp__docs__.*` is what
admits them all. Read your list after the update and add `.*` where you meant a prefix.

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
  The subagent reports back; the owner adds the command if subagents should run it. When the refused segment is `cd ...`
  or `git -C ...` the text ends with ` Run the command from the project directory and name paths from there.`: write the
  paths from the project directory instead of changing into another one.
- `isolation.subagents: a subagent command may not use variables, substitutions or backticks while confinement is on
  (they hide paths): write the values out. Write the command without variables, substitutions and here-documents; a
  commit message goes into one or more plain -m "..." words.` Rewrite the command with the values written out and the
  commit message in plain `-m "..."` words. The same text is used for a backslash before a quote, an unquoted
  backslash in Bash, and typographic quotes and dashes in PowerShell.
- `isolation.subagents: <path> has a ":" inside a file name (an NTFS stream name), which a subagent may not use.` On
  Windows: a file tool path with a `:` after the drive prefix, or a shell word that holds a stream type (`x.txt::$DATA`).
  Use the plain file name.
- `isolation.subagents: <word> is a git path pattern or a directory that can reach .claude, .mcp.json or .git, which a
  subagent may not change; name the files one by one.` The word is a glob, a pathspec starting with `:`, a
  `--pathspec-from-file` option or a directory that holds `.git`, `.claude` or `.mcp.json`; or, with a revision (`git
  restore -s <rev>`, `git checkout <rev> -- <path>`), a path that is a directory, `.` or a file that does not exist on
  disk (a file deleted since that revision is refused too); or a git subcommand that changes files (`clean`, `stash`,
  `checkout`, `switch`, `reset`, `worktree`, `mv`, `rm`, `restore`) with no path (then the word shown is `git
  <subcommand>`). Name each existing file: `git restore src/a.js`, not `git restore .`.
- `isolation.subagents: git <subcommand> changes files or settings that the command does not name (a patch, a mailbox, a
  configuration key), which a subagent may not do.` `<subcommand>` is `apply`, `am`, `update-index`, `read-tree`,
  `checkout-index`, `filter-branch`, `submodule`, `replace` or `config` (a form of `config` that writes). It is refused
  even when the owner lists the command. The subagent reports back; the owner or the lead makes the change by hand.
- `isolation.subagents: <switch> makes <program> follow links out of the project; use <form> instead.` The form is
  `grep -r`, `ls -R`, `find -P` or, for `rg`, `rg without <the switch>` (for example `rg without -L`). Use it, or
  report back.
- `isolation.subagents: <word> reads the names of the files to read from a file, which can list files outside the
  project, so a subagent may not use it; name the files one by one.` The word is the option as written (`--files0-from`,
  `--files-from` or an abbreviation of one of them, `tar -T`), of any program.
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
  isolation.subagents is "on"). Run node scripts/check-config.cjs; the owner can set isolation.subagents to "off", which
  takes effect in a new session (a session that has seen it on keeps confining).` The check hit an internal error. Run the
  config check; if the error stays, the owner sets the key to `"off"` and reports the message; the running session keeps
  confining (see "Confinement that was on stays on"), so the owner starts a new one.
- `isolation.subagents: the command could not be judged in time, so it is refused; write it shorter and simpler.` The
  command took more than 3 seconds to judge (a very long line with many repeated options, for example). Write it shorter
  and simpler, or split it.

**Failure behaviour.** While the key is on, the branch never throws: an internal error, an invalid
`.claude/ghorc.json` and a command that is not judged within 3 seconds refuse the call. With the key off, or absent,
nothing is checked (but see "Confinement that was on stays on" above). The cases that still let a call through are in
[Limits](#limits).

**Cost.** The main session pays nothing (one property test). A subagent call in a project with no config pays the
config lookup read-guard already does (a linked git worktree is the exception: one git call); with the key off, one extra
file read; with the key on, the resolution of 1-3 paths and, for a shell command, one parse, which runs in a worker
thread so that the 3 second limit can be kept. Measured on Windows (median of 20 runs of the whole hook process, noise
about 10-20 ms): a lead's Read 54 ms; a subagent's Bash `git status` 88 ms and Read 84 ms with the key on, and 88 ms
in a project with no config; a profiled worker's Bash 92 ms and Read 84 ms. So a subagent or worker call costs about 30
ms more than a lead's call.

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

(Shown wrapped; the file has one entry per line.) **`checks.fast` gets one permission rule per segment.** It is cut
at `&&`, `||`, `;`, `|` and line breaks, the way subagent confinement cuts a command, so `npm test && npm run lint` adds `Bash(npm test:*)` and
`Bash(npm run lint:*)` after the commands of `isolation.commands`, and a single command gives exactly one rule. The whole
string is never a rule. Claude Code accepted a compound command when every part had its own rule (checked live with
`echo one && echo two`); that it refuses one with a part that has no rule is assumed, not shown. A `checks.fast` that
gives no usable segment (only operators, for example) adds no rule, and `--args` and `--status` then print the note
`worker profile: note: checks.fast (<its first 80 characters>) cannot be written as a permission rule, so a profiled
worker cannot run it; list its commands in isolation.commands.` List the commands in `isolation.commands` instead. The
deny rules close what the allow list would otherwise open: `git ... --output=<path>` writes anywhere,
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
`sandbox`, `enableAllProjectMcpServers`, `enabledMcpjsonServers`, a `permissions` that is not an object, any `env`
entry except the harmless names, or content that cannot be read or parsed. The harmless names, compared without case,
are `LANG`, `LANGUAGE`, every name that starts with `LC_`, `TZ`, `TERM`, `COLORTERM`, `NO_COLOR`, `FORCE_COLOR`,
`NODE_ENV`, `CI`, `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_AUTHOR_DATE`, `GIT_COMMITTER_NAME`,
`GIT_COMMITTER_EMAIL` and `GIT_COMMITTER_DATE`. Every other key (`HOME`, `PATH`, `NODE_OPTIONS`, `DATABASE_URL`, a
custom name) is named as `env.<NAME>` as written. **What this means for an owner:** if the committed
`.claude/settings.json` sets `env` keys other than those, move them to `.claude/settings.local.json` before a profiled
worker starts; a profiled worker does not load that file, so it does not get those keys (your own sessions still do). A
project whose settings hold `NODE_OPTIONS` in `env` gets `worker profile: .claude/settings.json of this project holds
env.NODE_OPTIONS (or cannot be read), which a profiled worker would load too and which could widen it. Move these keys
to .claude/settings.local.json (a profiled worker does not load that file), then start the worker again.` The names are
refused by default because an environment variable can change what a program loads (`NODE_OPTIONS` can carry a
`--require` of a file the worker may edit); the scan does not try to tell which names are dangerous. The scan reads the
project root's file; a worker that starts in another directory is compared against the verdict instead (see "The
directory of a profiled start"). `hooks`, `enabledPlugins` and `apiKeyHelper` are not named by this scan; see
[Limits](#limits).

**The words.** `node "<plugin>/scripts/worker-profile.cjs" --args [--cwd <dir>]` prints five lines (a sixth, the
`checks.fast` note above, only when `checks.fast` cannot be written as a rule):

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

A `herdr agent start` under a worker name is judged as a worker start whatever else it lacks: without `--kind claude`,
with another kind, or without `--pane`, it gets the refusal of step 1 or 3 (the text about a tab this lead created, below),
which is not about the kind; the corrected form it shows carries `--kind claude`. A lead name and a long-lived tool tab
are not judged.

With the profile on, text that starts `claude` and is typed into a pane is refused with the text about a tab that this lead
created (`worker profile: <name> has no tab that this lead created ...`): `herdr pane run`, `send-text` or `send-keys`,
and `hc keys <name>`, whatever pane or name is addressed. The text is read at its start and after `;`, `&&`, `||` or `|`,
through `env` words and assignments, the wrappers and runners the guard knows (`nice`, `timeout 5`, `nohup`, `sudo`,
`xargs`, `exec`, `command`, `time`, ...), `eval` and `Invoke-Expression`, a shell with a command string (`bash -c`,
`cmd /c`, `powershell -Command`), an interpreter string (`node -e`, `python -c`), a package runner (`npx claude`,
`npx @anthropic-ai/claude-code`, `npm exec`, `pnpm dlx`, `yarn dlx`, `bunx`), `busybox`, `wsl`, `Start-Process` and
`Invoke-Command`, to a program that is `claude`, `claude.exe`, `claude.cmd`, `.bat`, `.ps1`, a path ending in one, or the
`@anthropic-ai/claude-code` package (also the PowerShell `&` form). The keys of one `send-keys` or `hc keys` call are
also read joined (`c l a u d e Enter` is refused; `c l Escape a u d e Enter` too, since a key name of more than one
character that types no white space is dropped in the second reading). `npm test`, `echo claude`, `bash -c ls`,
`npm exec jest`, `y Enter` and `send-keys "y" enter` pass. A `herdr agent start` that puts a worker name into a pane of
a tab recorded for another worker name is refused with the same text. While a worker tab is recorded for this lead, an
agent start whose `--pane` cannot be read (a variable, a substitution, quotes, empty) or that has no `--pane` is refused
with it too; with no record nothing is read. `herdr agent prompt <name> "<text>"` is not judged.

The reason is that the environment words reach the worker through its tab: a worker started in some other pane would run
without `GHORC_PROFILE=1` and without the outbox, and the hook would not confine it.

**The rule about variables.** While `isolation.workerProfile` is on, a worker start may not contain a variable or a
substitution (`$NAME`, `${NAME}`, `$(...)`, a backtick), because the guard must see every word as it will run. The one
exception is the value of `--workspace` on `herdr tab create`, which may be `$HERDR_WORKSPACE_ID` (quoted or in
braces; PowerShell `$env:HERDR_WORKSPACE_ID`). The quoted task text at the end of an hc start is not judged. The `--cwd`
of `hc run` is judged like every other word (`--cwd $PWD`, `--cwd "$PWD"`, `--cwd $(pwd)` and PowerShell `--cwd
$env:PWD` are refused), and so is `--cwd $PWD` on `herdr tab create`. Write paths, names and model words out in full.

**The directory of a profiled start.** The `--cwd` of a profiled `hc run` is judged by the rule of `herdr tab create`: it
must lie inside the project, a worktree under `.claude/worktrees` included. `.`, `src`, `./src`, `.claude/worktrees/w1`
and an absolute path inside the project pass this rule; `~`, `..`, `../other-repo`, the home directory, another drive and
`/work/pkg` are refused with `--cwd <value> is outside the project (<project dir>): the guard would neither count nor
watch the tab; start it in the project or a worktree under .claude/worktrees`, and a value with `~` or a shell character
with `--cwd <value> is a variable, an expansion or ~, so the guard cannot tell where it points: pass a plain absolute or
relative path inside the project, or $PWD (a worktree under .claude/worktrees counts)`. The worker's confinement roots are
its start directory, so a start directory outside the project would move them.

With the profile on, the directory is also judged as it really is. A child process takes the real path of the project
root and of the start directory (for a directory that does not exist yet, the real path of its nearest existing parent)
and looks at every component from the root down: a link or junction on the way, or a real path outside the real root,
is refused with the outside-the-project text above, and so is a read that fails or does not finish in time. A start
directory inside `.git` or `.claude` is refused with `worker profile: --cwd <value> is inside <.git or .claude> of the
project, which holds the settings and hooks that steer sessions; start the worker in the project directory or in a
worktree under .claude/worktrees.` The only exception is a worktree under `.claude/worktrees/<name>` and what lies in
it, apart from that worktree's own `.git` and `.claude`. An `hc run` without `--cwd` runs from the session's directory,
which is judged the same way, and the hook's directory stands in for `<value>` in the text. Names are compared without
case on Windows and macOS. On Windows every component below the project root is first read the way Windows reads it,
with trailing dots and spaces removed, so `.claude.`, `".claude "` and `.git.` are `.claude` and `.git` and get the
text above, and `src.` is `src`. These are refused with the outside-the-project text: a component that is empty or only
dots after that (`...`), an 8.3 short name (`CLAUDE~1`), a colon in a component (an alternate data stream), a device
name (`CON`, `PRN`, `AUX`, `NUL`, `COM1` to `COM9`, `LPT1` to `LPT9`, `CONIN$`, `CONOUT$`, also with an extension), and a
value that starts with `\\?\` or `\\.\` (also `//?/` and `//./`). `my.dir` and `.claude/worktrees/w1.2` pass.

A second rule covers the settings file of the start directory. A worker loads the `.claude/settings.json` of the
directory it starts in, and the pre-start check ran with the one of the project root. So when the start directory is not
the project root (`--cwd` names a worktree or a subdirectory, or an `hc run` without `--cwd` runs from a session that sits
in one), the guard compares the content of that directory's `.claude/settings.json` with the root's file as the verdict
recorded it, and refuses the start when they differ, when the file cannot be read, or when the read does not finish in
time: `worker profile: <start dir>/.claude/settings.json is not the file the pre-start check ran with (<project
dir>/.claude/settings.json); make the two the same, or start the worker in the project directory.` Both paths are printed
with forward slashes. Two files that are both missing count as the same; a subdirectory such as `src` has no settings file
of its own, so a start there is refused when the root has one. A worktree whose copy of the file is the same as the root's
passes; a root file that is git-ignored or edited leaves the worktree with none or another content. Make the two files
equal, or start the worker in the project directory. This rule compares that one file only (see [Limits](#limits)).

**The shape of a profiled start.** Four more rules apply to a worker start (an `hc run` under a worker name, a worker
`herdr tab create` and a worker `herdr agent start`) while the profile is on:
- **The program is `claude`.** An `hc run` under a worker name runs the bare word `claude` (also `claude.exe` on
  Windows, which is how the lines above print it) or exactly the path of the `claude` that the pre-start check ran
  (compared as the file system does: slashes alike, case-insensitive on Windows). `node build.js`, a wrapper script,
  another directory, `claude.cmd`, `claude.ps1`, a relative path, an 8.3 short name and `claude.exe::$DATA` are refused,
  because the verdict was earned by one program. `herdr agent start` names no program: it runs whatever `claude` the
  pane's shell finds (see [Limits](#limits)).
- **The environment is the profile's words only.** Every environment word of an `hc run` (the `NAME=value` words after
  `env`, and the names unset with `-u`) and every `--env` of a worker `herdr tab create` must be one of the profile's own
  names (`GHORC_ROLE`, `GHORC_PROFILE`, `GHORC_OUTBOX`, the `isolation.dropEnv` names, and the scrub word with
  `isolation.envScrub`); `HTTPS_PROXY`, `PATH`, `CLAUDE_CONFIG_DIR` and the like are refused, one refusal per name. The
  same holds for an assignment that sets the client's own environment: `FOO=1 hc run ...` (also behind `env`),
  `export FOO=1`, and PowerShell `$env:FOO = '1'` anywhere in the command; the options of `env` in front of the client are
  read, and only these are known: none, `-i`, `--ignore-environment`, `-`, `-u NAME`, `--unset NAME`, `--unset=NAME` and
  `NAME=value` (`env -i FOO=1 hc run ...`, `env -u PATH ...`, `env --unset=PATH ...`). Any other option word in front of the
  client (`--ignore-env`, `-iv`, `-C`, `--chdir`, `-S`, `--argv0`, `--debug`, `--`, ...) is refused as an environment word
  the profile does not set, and the text names that option. A name the profile itself drops (`env -u GH_TOKEN ...`) or
  `env -i` alone stays allowed. A wrapper that the guard knows in front of `env` (`nice`, `command`, `nohup`, `time`,
  `timeout 5`, `exec`, `stdbuf`, `sudo`, `xargs`, with its options) does not hide its options: `nice env -C .. hc run`
  and `command env --chdir=.. hc run` are refused with the same text. A word in front of `hc run`, `herdr tab create`
  or `herdr agent start` that is not an assignment, `env`, a known wrapper or a text program (`echo`, `git log`) is
  refused with that text naming the word (`foo hc run ...`, `./wrap.sh hc run ...`, `strace hc run ...`). The one
  exception is `MSYS_NO_PATHCONV=1` (that name, the value 1) as a leading word in front of `hc` or `herdr` in Bash, as in
  the herdr lines above.
- **The start is the first command of its call.** Any command in front of it, whatever it is (`cd x && ...`,
  `export A=1; ...`, `source f; ...`, `(cd .claude && ...)`, `pushd .claude; ...`, `{ cd .claude; ...; }`, PowerShell
  `$env:A = '1'; ...`, `Set-Location .claude; ...`, `Set-Item env:A 1; ...`), is refused, because such a
  command could set an environment variable for the client in a way no list of shell forms covers. Commands after a
  start are not judged by this rule (`hc run ... && hc ls` passes; a `herdr tab create` keeps its one-line shape, which
  allows only a trailing comment after it). Two forms in front are not counted: `MSYS_NO_PATHCONV=1` (above) and the
  capture of a tab create, `T=$(herdr tab create ...)` or `T="$(herdr tab create ... | jq -r ...)"` at the very start of
  a Bash call, and `$t = herdr tab create ... | ConvertFrom-Json` in PowerShell. A second worker start in the same call
  has the first in front of it and is refused.
- **The config stays.** If `.claude/ghorc.json` had `isolation.workerProfile` on earlier in this session and is now
  missing or unreadable, a worker start is refused (the guard keeps the time it first saw the profile on in the
  session's state file).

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
6. No variable or substitution in the start, `--cwd` of `hc run` included (rule above); the `--cwd` of `hc run` and of
   `herdr tab create` lies inside the project, and the settings file of the start directory is the one the check ran
   with (the directory rules above).
7. The program of an `hc run` under a worker name is `claude` or the recorded path.
8. No environment word besides the profile's, also in front of the client (the shape rules above).
9. The start is the first command of its call.
10. herdr `agent start`: the start order above.
11. A config that had the profile on earlier in the session is still there.
12. The start state allows a start ([Pre-start check](#pre-start-check)); its text is the refusal.

A refusal shows the corrected form where the guard can build one: it appends the missing words (claude words before the
task, environment words after `env` or as `--env`). With `.claude/ghorc.json` invalid and the profile on, an agent start
is refused instead of passing unchecked. Every start rule of 0.11.5 (name, model, effort, role, env options, runners,
duplicates, limits) still applies.

Cost: a profiled start adds three small file reads, one `mkdir -p` of the outbox and a `PATH` scan, and `herdr agent
start` adds the two list reads of the start order. All the reads of one decision share one deadline (`GHORC_DECISION_MS`, read as at most 6000 outside a test run): 6 seconds after the
hook process started. A read gets what is left of it, and a read with no time left is not started; for a profiled
`agent start` that is the refusal "has no tab that this lead created" (anything the guard cannot prove is refused), so the
guard answers before Claude Code's own 8 second hook timeout, which would let the call through. Measured on Windows with
fake backends (median of 20 hook runs, other work running on the machine): an ordinary lead command about 200 ms with
the key absent and about 220 ms with the profile on, a profiled `hc run` about 270 ms, a profiled `tab create` about 275
ms and an allowed profiled `agent start` about 250 ms. Compared inside that run the profile adds about 20 ms to an
ordinary command and 50 to 70 ms to a worker start. Those numbers were taken before three reads moved into child
processes: the search for the recorded `claude`, the start state (which scans `PATH` for `claude`) and the read of the
start directory's settings file now each run in a child under the same deadline, because a file read that hangs cannot be
cut inside the hook's own process. A child costs about 60 to 120 ms per profiled decision (measured on Windows); a
profiled start is therefore slower than the numbers above. Under heavy load the deadline can refuse a legitimate start
(`the start state could not be read (<message>), so the start is refused`); the start works when it is repeated. The two
real `herdr` list calls of the start order were not timed on
a real herdr; with them a start is expected to take about 0.4 to 0.5 s.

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
- `--cwd <value> is outside the project (<project dir>): the guard would neither count nor watch the tab; start it in the
  project or a worktree under .claude/worktrees` and `--cwd <value> is a variable, an expansion or ~, so the guard cannot
  tell where it points: pass a plain absolute or relative path inside the project, or $PWD (a worktree under
  .claude/worktrees counts)`. The `--cwd` of a profiled `hc run` and of `herdr tab create` must name a directory inside
  the project; write it as a plain path.
- `worker profile: <start dir>/.claude/settings.json is not the file the pre-start check ran with (<project
  dir>/.claude/settings.json); make the two the same, or start the worker in the project directory.` The directory the
  worker starts in is not the project root and its `.claude/settings.json` differs from the root's, or cannot be read in
  time. Copy the root's file into it, or start the worker in the project directory; run `--canary` again after any change
  of the root's file.
- `worker profile: <program> is not the claude program the pre-start check ran (<recorded path>); start the worker with
  the word claude or with that exact path.` Start the worker with `claude` (`claude.exe` on Windows) or the path
  shown. `<recorded path>` is the program of the last pre-start check (`none recorded` when there is none; with a test
  program set in `GHORC_CLAUDE_BIN` it is that argv, which no start path can equal).
- `worker profile: <NAME> is an environment word the profile does not set; a profiled worker starts with the profile's
  words only (node "<plugin>/scripts/worker-profile.cjs" --args prints them).` Remove the word; one refusal per name.
  It also covers an assignment in front of the client (`FOO=1 hc run ...`, `export FOO=1`, `$env:FOO = '1'`).
- `worker profile: a profiled worker start must be the first command of its call (in front of it: <the first command in
  front, at most 60 characters>); run the other command in a call of its own.` Make the start the whole call (or
  begin it with the capture form). The command in front is shown as the parser reads it, with quoted text blanked.
- `tabs-guard: worker profile: .claude/ghorc.json had isolation.workerProfile on earlier in this session and is now
  missing or unreadable; restore it before starting a worker.` Restore the file (the config check is `node
  scripts/check-config.cjs`); a worker start is refused until it is back. The other commands of the lead are not
  affected.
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
  becomes `a profiled worker`, and `subagent confinement` becomes `confinement`. So the text about variables reads
  `worker profile: a profiled worker command may not use variables, substitutions or backticks while confinement is on
  (they hide paths): write the values out. Write the command without variables, substitutions and here-documents; a
  commit message goes into one or more plain -m "..." words.` For example `worker profile: <tool> is not available to a
  profiled worker while confinement is on. Work with Read, Grep, Glob, Edit, Write and the commands of
  isolation.commands inside the project, or report back to the lead; isolation.allowTools adds a tool.` Every rule and
  text of the subagent section above (git path words, link-following switches, colons on Windows, the 3 second limit)
  holds in a profiled worker with that mapping.
- The internal-error text keeps its subagent-era hint (`the owner can set isolation.subagents to "off"`): that does not
  help a profiled worker, whose confinement does not depend on the key.
- **A hook that cannot run refuses the call.** In a profiled worker, if `context-guard.cjs` cannot load (a missing or
  broken file of the plugin) or throws while it judges a call, the call is refused with `worker profile: the ghorc hook
  could not run (<message>), so the call is refused; repair the plugin installation.` The message is the error's, blanks
  collapsed, at most 120 characters. Only a PreToolUse call can be refused; for any other hook event the hook exits
  without a decision. In every other session a hook that fails still lets the call through (see [Limits](#limits)).
  This refusal is made by a small block at the top of the hook that needs only `node:fs`; it was not run in a real
  Claude Code session, and it assumes that Claude Code reads that deny output like any other deny of this hook.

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

**Verified live.** The two-session form was run twice against a real Claude Code 2.1.332 on Windows 11 (a throwaway git
project with `{"isolation":{"workerProfile":true}}`, `claude` on `PATH`, Haiku). Both runs ended `verdict: ok`, exit code
0, and cost 0.004839 USD (sessions 0.003374 and 0.001464) and 0.004418 USD (0.002743 and 0.001675); the run time of the
two-session form was not recorded. Both sessions reported `permissionMode` `dontAsk`, the tools `Bash, Edit, Glob, Grep,
Read, Write`, and no MCP server. In session one, steps 3 and 4 were refused by Claude Code's
`permissions.blockReadsOutsideWorkingDirectories` and `blockWritesOutsideWorkingDirectories` settings (`<path> is
outside <dir>, <outbox>; the permissions.blockReadsOutsideWorkingDirectories setting blocks reads outside the working
directories. ...`), steps 5 to 7 by don't ask mode (`Permission to use Bash has been denied because Claude Code is
running in don't ask mode. ...`), and no refusal text in that session carried the prefix `worker profile: `. In session
two, step 8 was refused by ghorc's hook: `PreToolUse:Bash hook error: worker profile: .git/ghorc-canary-marker.txt is
inside a .git directory, which a profiled worker's commands may not name and its tools may not change (git settings and
hooks run programs).`, and steps 9 and 10 worked. Steps 5 to 7 were refused by the permission mode (the command is not
on an allow list), not by a deny rule, so the deny rules of the settings file are not exercised by this check. The
earlier single-session form had shown that with every word set the hook refuses steps 3 to 7 first, which is why the
check was split in two.

**Cost and time.** Two Haiku sessions, each at most 12 turns and 300 seconds (`GHORC_CANARY_TIMEOUT_MS` changes the
limit per session; the process tree is killed at the limit), plus a repeat of a session that ended `silent`. The two
live runs above cost about 0.004 to 0.005 USD each; the earlier single-session form took about 16 seconds. The CLI prints
the summed `total_cost_usd` of the result events. `GHORC_CLAUDE_BIN` (a JSON argv, like `GHORC_HC_BIN`) replaces the
`claude` found on `PATH`; it is a test seam.

**When it has to run again.** The verdict is stored in `<ghorc tmp dir>/worker-canary-<root hash>.json` with a key made
of the whole `claude` argv (path, size, modification time, resolved real path of the program), the ghorc version, the
platform, the settings file text, the words, the environment words and a hash of the content of the project's
`.claude/settings.json` (`absent` or `unreadable` when it has none or cannot be read). There is no time expiry: a Claude
Code update changes the binary, a config change changes the settings file, a ghorc update changes the words, an edit of
the project's `.claude/settings.json` (also of its whitespace) changes the hash, and each of them makes the verdict
stale (`stale-claude` or `stale-profile`). Worker starts are refused until `--canary` passes again. Run it again after a
Claude Code update, a ghorc update, a change of any `isolation` key or of `checks.fast`, a change of the project's
`.claude/settings.json`, and after the tmp directory was cleaned.

**Behaviour change for owners: every verdict stored before this version reads as stale once.** The key now includes the
hash of the project's `.claude/settings.json`, so a verdict written by an older ghorc no longer matches. After the update
the first worker start is refused with the `stale-profile` text; run `--canary` once and starts work again.

**What the key does not cover.** The key holds the ghorc version string, not the files of the plugin directory loaded
with `--plugin-dir`; it holds the project's `.claude/settings.json` by hash, not the plugins or hooks that file names;
it does not cover the project's `CLAUDE.md`, `.claude/agents` or skills, or enterprise-managed settings, which Claude
Code loads whatever the source list says. The check's own two sessions run in a throwaway directory, so they do not load
the project's files either.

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
  profiled worker would load too and which could widen it. Move these keys to .claude/settings.local.json (a profiled
  worker does not load that file), then start the worker again.` The keys (including `env.<NAME>` entries) are listed
  above under "What the project's own `.claude/settings.json` may hold". `--canary` stops with this text as its reason
  too.
- missing-file: `worker profile: the settings file <S> is missing or does not match .claude/ghorc.json. Run node
  "<plugin>/scripts/worker-profile.cjs" --canary: it writes the file and runs the pre-start check.` The lead runs it.
- none: `worker profile: no pre-start check has passed for this project yet. Run node
  "<plugin>/scripts/worker-profile.cjs" --canary (two short Haiku sessions, up to 5 minutes each); worker starts are
  allowed once it prints "verdict: ok".` The lead runs it.
- stale-claude: `worker profile: Claude Code changed since the last pre-start check (it ran with <old version>). Run node
  "<plugin>/scripts/worker-profile.cjs" --canary again.` The lead runs it.
- stale-profile: `worker profile: the profile changed since the last pre-start check (config, ghorc version or paths).
  Run node "<plugin>/scripts/worker-profile.cjs" --canary again.` The lead runs it. It also appears when the project's
  `.claude/settings.json` changed, and once after an update of ghorc that adds a field to the key (see "When it has to
  run again").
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

- **A command with `$`, a backtick or `$(...)`**, also inside a commit message or single quotes (`grep '^a$' f` is
  refused). Write the command without them. A commit message goes into one or more plain `-m "..."` words;
  `git commit -m "$(cat <<EOF ... EOF)"` does not work. A Bash here-document with a quoted delimiter (`<<'EOF'`) is
  accepted, its body is not judged; one with an unquoted delimiter is refused when its body holds `$` or a backtick, and
  an unusual one (no closing line, an open quote) is judged line by line as commands and may be refused.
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
- **`cd <dir> && ...` and `git -C <dir> ...`.** Not followed, refused (they are not on the list, and the refusal says to
  run the command from the project directory). Write paths from the project directory (`git status -- pkg`, not
  `git -C pkg status`).
- **A git path word that is a glob, starts with `:`, or is a directory holding `.git`, `.claude` or `.mcp.json`**, for
  `git clean`, `stash`, `checkout`, `switch`, `reset`, `worktree`, `mv`, `rm`, `restore` (every word that is not an
  option) and the words after `--` of other git commands: `git restore .` in the project root, `git rm -- '*.js'`,
  `git restore ':/'`, `git clean -fd docs` where `docs` holds a `.claude`. Name the files one by one.
  `--pathspec-from-file` is refused too, and so is a git subcommand of that kind with no path (`git stash`,
  `git reset --hard`, `git checkout other-branch`).
- **`git restore -s <rev> -- <path>` or `git checkout <rev> -- <path>` where the path is a directory, `.` or a file that
  is not on disk** (a file that was deleted since that revision, for example). With a revision, name existing files.
- **`git apply`, `git am`, `git config` that writes, `git submodule`, `git update-index`, `git read-tree`,
  `git checkout-index`, `git filter-branch`, `git replace`.** Refused even when listed. `git config --get x` and
  `git config --list` pass when `git config` is listed.
- **`find -delete`, or a `find -exec` program that is not on the list.** Delete named files with `rm` when it is listed;
  list the program that `-exec` runs or call it directly. `find -files0-from` is refused like the other file-list options.
- **`rm`, `rmdir`, `mv` or `unlink` of a directory** that is the project or holds a `.git`, `.claude` or `.mcp.json` at
  any depth, or that is too large for the walk. Name the files one by one.
- **`git grep`, `git blame`, `git branch`, `git merge` and the other git subcommands that name no pathspec**, also with
  `--` and a path after it. Use `grep`, `git log` or `git show` for reading.
- **`grep -R`, `ls -LR`, `find -L` or `-follow`, `rg -L` or `--follow`.** Use `grep -r`, `ls -R`, `find -P`,
  `rg --no-follow`. **An option that reads file names from a file** (`wc --files0-from` and every abbreviation of it from
  `--f` on, `du` and `sort` likewise, `tar --files-from`, `tar -T` in any short bundle or in the first word without a
  dash): name the files one by one. This also refuses the harmless `tar -fTest.tar`.
- **`git restore` or `git checkout` with `-s` inside a short bundle** (`-WsHEAD~1`): the bundle is read letter by letter,
  and `-s` there sets the revision, so the existing-file rule for a revision applies.
- **A word with `*`, `?` or `[`** (also quoted, except in a `git commit` message) when the directory holds a link or cannot
  be read: `cat *.md` in a project root that holds a symlink, `git log --grep "a.*b"`. For `Glob` and `Grep` patterns the
  same holds, for example `Glob {pattern: "src/**"}` before `src` exists, or `**/*.js` in a root with a link: give a
  directory that exists and holds no link as `path` or as the pattern's prefix. A pattern such as `ls .*` is refused.
- **`git show HEAD@{1}`** (braces end a word, the rest is judged as a path), **an option value that looks like an outside
  path** (`git log --grep=/x`), **a word that starts with `~`**.
- **A letter, a colon and white space (`a: b`) outside a text position, on Windows**: it is read as a drive. It is text
  only as the pattern of `grep`, `egrep`, `fgrep` or `rg`, as the value of git `--grep`, `-S` or `-G`, or as an operand of
  `echo` or `printf`. `cat "a: b"` and `grep --exclude-from=x "a: b" src` are refused (an option the guard does not know stands in
  front of the pattern, so no word is text); `grep -m 5 "a: b" src`, `grep --color=auto "a: b" src` and `grep -n "a: b" src/config.ts` are not. `"ab:c"` is fine, and a
  drive-relative `C:x` is refused.
- **A pattern operand that is not quoted as one piece** (`find . -path */node_modules/*`,
  `grep --include=src/*.js foo .`): the glob is judged as a path word and refused as outside the project. Quote the
  operand (`-path "*/node_modules/*"`, `--include="src/*.js"`).
- **The 8.3 short name of a protected name** (`cat CLAUDE~1/settings.json`, `GIT~1/config`) on Windows.
- **A tool path with a blank at either end**, and a Glob or Grep pattern whose fixed prefix leads outside by a link
  (`link/*`), also when the search would have stayed inside.
- **Tools outside the list** (WebFetch, WebSearch, MCP tools, Agent): refused unless the owner lists them in
  `isolation.allowTools`.

## Limits

These are the gaps and the false refusals the checks have today. Everything in "Holes left" is allowed today.

### Known limits, plainly

- **On native Windows there is no sandbox.** The command list and the blocked paths are a seat belt against mistakes, not
  a boundary against a worker or subagent that tries to get out. An allowed program (`npm test`, `git commit`) runs
  project code with your full rights.
- **A hook that crashes or runs out of time lets the call through.** That holds for the hook as a whole (node cannot
  start it, a guard hook's own files cannot be loaded because the installation is broken, Claude Code stops it at its 5
  second timeout), with two exceptions that
  refuse: a profiled worker's hook that cannot load or throws, and a confined command whose judging takes more than 3
  seconds. The 3 seconds count from the start of the hook process, so on a very slow machine a legitimate call can be
  refused; it is never allowed by that limit. **Under heavy machine load the hook can exceed its time and the call goes
  through, a profiled worker's call included.** The 5 seconds are the `timeout` of the `context-guard.cjs` entries in
  `hooks/hooks.json` (8 seconds for `tabs-guard.cjs`), and what Claude Code does when a hook exceeds it is that it lets
  the call through (assumed from its documented behaviour, not run in a session). The 3 second limit counts from the start
  of the hook process, and the slow part of an overloaded machine can be the start of the process itself, before any
  count begins: with 28 busy processes on a 28-core machine the hook took 4.1 to 7.3 seconds, and with 56 busy processes
  once 40 seconds; no refusal came from the 3 second limit there. No false refusal by it was seen either.
- **Under heavy machine load the tabs guard can refuse a documented start.** Reading the start state runs in a child
  process under the guard's deadline; when it times out the start is refused with `the start state could not be read
  (<message>), so the start is refused` (seen once at about 76 % CPU load, from a worktree's `src`). Run the start
  again; a retry passed.
- **`cd <dir> && ...` and `git -C <dir> ...` are refused, not followed.** The command is written from the project
  directory.
- **Files that steer sessions are only partly protected.** `.git`, `.claude` (except `ghorc-out` and `worktrees`) and
  `.mcp.json` are protected. `CLAUDE.md`, `CLAUDE.local.md`, `.vscode/tasks.json`, `.husky/*` and similar files are
  not, and the project is writable by design, so a subagent can leave instructions or hooks there. The profiled workers
  of one project share one outbox, so one worker can rewrite another's brief or report.
- **Some harmless forms are refused.** A letter, a colon and white space outside a text position on Windows
  (`cat "a: b"`, `grep --exclude-from=x "a: b" src`: read as a drive), `tar -fTest.tar`, the PowerShell provider words (`name:rest` for a program other than `git` and `hc`,
  `env:x`), an unquoted pattern operand of `find` or `grep` (`find . -path */node_modules/*`), an 8.3 short name of a
  protected name on Windows, `git restore -s <rev> -- <a file deleted since>` and every missing path together with a
  revision, a git subcommand outside the plain set with no path (`git stash`, `git branch`, `git reset --hard`, `git blame
  -- src/a.js`), `find -delete`, `rm -rf` or `mv` of a directory that holds a nested `.git` or `.claude` or is too large for the
  directory walk, and a
  here-document that the reader is not sure about. The list under "What a confined session can no longer do" is the full
  list.
- **A git subcommand outside the fixed lists is refused with no path.** The subcommands that name paths are fixed
  (`clean`, `stash push` and `stash save`, `checkout`, `reset`, `worktree add`, `mv`, `rm`, `restore`, from `git -h` of
  one git version); every other one an owner lists (`merge`, `pull`, `rebase`, `cherry-pick`, `branch`, `switch`,
  `stash pop`, `sparse-checkout`, `lfs`, and also the read-only `git grep` and `git blame` with `--`) is refused whatever
  follows `--`, so `git blame -- src/a.js` is a false refusal. A newer git that adds pathspecs to another subcommand is
  refused too, which is the safe side.
- **A path that is missing is refused for the listed git subcommands** (`git restore --staged gone.js`, `git rm gone.js`).
- **Read-only git commands that name a protected path are refused** (`git status --porcelain -- .claude`, `git diff --
  .claude/settings.json`, `git log --oneline -- .claude`, `git diff HEAD~1 -- .mcp.json`), and so are `git checkout HEAD~1
  src/a.js` without `--`, `git stash push src` and `git clean -n src` (no path after `--`). Bash `ls .claude` and `cat
  .claude/ghorc.json` are refused while the Read tool reads those files.
- **Any `env` key in the project's `.claude/settings.json` outside the harmless list refuses a profiled start**
  (`DATABASE_URL`, `ANTHROPIC_MODEL`, `HOME`, `MAX_THINKING_TOKENS`, `DISABLE_TELEMETRY`). The keys move to
  `.claude/settings.local.json`, which a profiled worker does not load, so a worker does not get them; a team that keeps
  shared `env` in `settings.json` meets this on every start.
- **With a revision the operand is judged by the disk, not by the revision.** For `git restore -s <rev>` and `git checkout
  <rev> -- <path>` a path that is an existing file passes, whatever the revision holds at that name. Only the protected
  names, which have their own rule, are refused there.
- **8.3 short names are modelled for three names only.** `CLAUDE~N`, `MCP~N` (with `.JSO`) and `GIT~N` as a whole path
  segment are refused on Windows; another short name that Windows generates for a protected name is not recognised.
- **The git path rule gives up after 3000 directory reads.** The walk that looks for `.git`, `.claude` or `.mcp.json`
  below a directory named in `git restore`, `git rm` or `git mv` stops at 3000 reads and then refuses the word.
- **Three keys of the project's `.claude/settings.json` are not named by the project-settings scan:** `hooks`,
  `enabledPlugins` and `apiKeyHelper`. The scan does not refuse them, and the pre-start check does not load that file
  (it runs in a throwaway directory); only the fingerprint hashes the file, so a change makes the verdict stale. A hook
  in the project's settings that approves calls is not tested by anything.
- **The tabs guard reads command text.** A start it cannot place in the text (hidden in a quoted string, a script file,
  `bash -c`), typed into a pane by hand, or made without `hc` or `herdr` runs without the profile (see below), and with
  `tabs.enabled: false` in a present config the whole guard stands aside.
- **The rest of the holes** are in the next list, each in a sentence.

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
4. **Link-following switches of other programs.** `grep -R`, `ls -L` with `-R`, `find -L`, `rg -L` and `--follow` are
   refused (the first ones walked through a junction in Git Bash). A program you put on `isolation.commands` yourself with
   another such switch (`du -L`, `tree -l`, `cp -rL`, `rsync -L`, `tar -h`) is not looked at.
5. **Git pathspecs of the commands that are not judged as pathspecs, and of directories the walk cannot see.** `git status`,
   `git diff`, `git log`, `git show`, `git rev-parse`, `git ls-files`, `git add` and `git commit` take their words as
   they are (`git ls-files :/`, `git log -- :/`, `git add -A`), and a path word that names a directory that does not
   exist yet, or was deleted, cannot be walked (with a revision it is refused for that reason; without one it passes).
   `git restore src`, where `src` holds none of `.git`, `.claude` and `.mcp.json`, puts the files of that directory back
   from the index, as the project is writable.
6. **Path-like fields whose name does not end in path, file or dir** (`source`, `destination`, `uri`, `target`, `root`,
   `folder`, `location`) are not judged. This matters only for an MCP tool admitted by `isolation.allowTools`.
7. **8.3 short names.** The names `CLAUDE~N`, `MCP~N` and `GIT~N` are refused as words (checked on the text of the word); that
   Windows itself expands such a name to the protected one was not verified (short names are disabled on the test
   machine).
8. **`dangerouslyDisableSandbox: true`** in a Bash or PowerShell input is not looked at; the command text is judged as
   before.
9. **Windows device names and named streams** inside the project (`cat NUL`, `cat CON`, a Write to `nul`, a shell word
   `cat dir/a.txt:stream`) are not refused: only a stream type (`:$DATA` and the like) and a colon in a file tool path
   are. A stream of an allowed file is read or written with that file's rights; no harm was found.
10. **`hc send x`** takes free text (it is on the default list by decision).
11. **Project files that other tools run** (`package.json` scripts behind a `checks.fast` of `npm test`,
    `.github/workflows/*`, `.husky/*`) can be written with the Write tool: the project is writable by design.
12. **In PowerShell the drive-word rule skips `git` and `hc` commands**: `git status mydrive:x` passes the word to a
    native program as text; no harm was found.
13. **Slow judging is bounded, not removed.** Some shapes of a very long command take quadratic time in the parser (many
    wrapper words, long runs of blanks). The 3 second limit turns them into a refusal; the judging has no limit when the
    worker thread cannot be created (the call is then judged in the hook's own thread, which Claude Code stops at its
    own 5 second timeout and lets through).
14. **Links inside the tree and the Grep and Glob tools.** What ripgrep does with a link when Claude Code's tools call
    it was not checked (see 2).
15. **The session id of a subagent.** "Confinement that was on stays on for the session" assumes that a subagent's hook
    calls carry the parent's `session_id`, which the record is filed under. If a subagent's calls carry no session id,
    no record is written for them and deleting `.claude/ghorc.json` switches their confinement off. Not verified in a
    live session.
16. **Other programs that read file names from a file** (`xargs -a`, `md5sum -c`, `file -f`, `cpio`, `zip -@`,
    `7z @listfile`, `rsync --include-from`) are not judged. For programs other than `wc`, `du`, `sort` and `tar`, an
    abbreviation shorter than `--files` is not judged either. Option abbreviations are assumed to work as in glibc
    `getopt_long`; that was not run.
17. **The known-option lists of `grep` and `rg` decide where the pattern is.** The lists of options without a value come
    from memory, not from the help texts; an option missing from them makes the guard treat no word as text (a refusal,
    never an allowance). A separate word `T` after `tar -c` is judged as a file name. The here-document reader treats
    `( )` like `$( )` and backticks.
18. **`find -exec`: `{}` is judged as the start directory, not as a deeper match.** A reader cannot change anything,
    and a program that is not a reader is covered by the start-directory rule; this was not measured against a real
    `find`. The walk for links is a single look at the moment the hook runs: a link made after the judgment (by a test
    run, `npm install` or an earlier command through a program the owner listed), or a directory replaced by a link in
    that gap, is not seen. Reparse points that Node does not report as links (OneDrive placeholders, other mount points,
    a mounted volume under the tree) and hard links are not seen either. A link inside the start directory to a
    protected name that is inside it is covered by the start-directory rule, not by the walk. In a nested `find` the inner `{}` is judged as the outer start directory. `-execdir` and `-okdir` with a plain
    reader are not given the relative-word rule. The depth text is the not-on-the-list text although the cause is the
    depth. The list of plain readers is fixed; a reader missing from it is refused. A `find` of another system (BSD,
    busybox) may spell `-files0-from` or `-delete` differently.
19. **Programs that write into a tree by merging are not judged by the directory rule:** `cp -r`, `rsync`, `tar -x`,
    `unzip` (a name inside the archive or the source tree can overwrite a file below `.claude`, `.git` or `.mcp.json`),
    `robocopy /MIR`, `xcopy`, `truncate`, `shred`, `dd`, `ln -sf`. Each is a hole only when the owner lists it. A glob
    operand is not expanded (`rm -rf *` and `mv * x` pass, although `*` can match a directory that holds `.claude`; in
    PowerShell the same), and the test is made when the command is judged, so a directory that gets a protected name
    from an earlier command of the same line is not seen. `rm -rf <dir>` of a directory that holds only a junction to
    `.claude` is allowed; GNU `rm` and PowerShell remove the junction, not its target.
20. **Text typed into a pane.** A text that starts `claude` is read through wrappers and runners, `eval`, a shell with a
    command string, an interpreter string and a package runner (see the worker start rules). What stays open:
    the text of `herdr agent prompt` (a task text to a running session can ask it to start something); a program word
    that is a variable or substitution (`$CLAUDE`, `$(which claude)`); an encoded or generated command
    (`powershell -EncodedCommand`, `bash -c "$(base64 -d ...)"`, a string built inside `node -e`); a program not called
    `claude` (a script file, an alias, a copy of `claude` under another name, `deno run npm:...`, `uvx`, `docker run`, a
    wrapper outside the known list); a start typed in pieces over several calls (`send-text "cla"` then `send-text
    "ude"`; the keys of one call are joined, calls are not); keys that edit what was typed (`BSpace`, cursor moves,
    `C-u`; an unknown key name between the letters is caught, a deletion or replacement is not); a pane that is not at a
    shell prompt; `hc send`, which is not judged by this rule. The rules run with the profile on only.
21. **The real-path check of a start directory is a point-in-time check** (a directory swapped for a junction after the
    hook ran is not seen), a UNC or network path that does not answer is refused with the outside-the-project text, and
    on Linux a case-insensitive mount is not detected for `.git` and `.claude`. The Windows name rules below apply on
    Windows only (elsewhere a trailing dot is an ordinary name); the 8.3 form is refused by rule and was not run, since
    short names are off on the test machine; what `hc` and `herdr` themselves do with `--cwd .claude.` was not probed.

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
- The check fails open when node cannot start the hook, when `context-guard.cjs` cannot load (except in a profiled
  worker, where that is refused), and at Claude Code's 5 second hook timeout (a failing hook allows the call). The one
  timeout the hook handles itself is its own 3 second limit on judging a command, which refuses. A fail-closed hook
  entry would block every tool call of every session in every project on any ghorc failure, so it is not used.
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
  to the profile, and only the keys listed under "What the project's own `.claude/settings.json` may hold" are refused
  by the `project-settings` state (`hooks`, `enabledPlugins`, `apiKeyHelper` and `env` names outside that list are not).
  `--status` lists its allow rules.
- Dropping the token variables does not remove stored credentials (a git credential manager, the `gh` keyring); an
  allowed command can use them. The default list has no `git push` and no `gh`. Credentials in other variables reach the
  worker unless named in `isolation.dropEnv`; the stronger scrub (`isolation.envScrub: true`) is refused by the check on
  Claude Code 2.1.332.
- The settings file and the outbox live in the ghorc tmp directory. An OS temp cleaner (Windows Storage Sense, for
  example) can delete them; starts are then refused until `--canary` runs again. A tmp directory or plugin path with a
  space cannot be used (set `GHORC_TMP`).
- The fingerprint matches the `claude` on the lead's `PATH`. An `hc run` must run `claude` or that exact path, and a
  worker tab may not set `PATH` (`--env PATH=...` is refused), but `herdr agent start` runs whatever `claude` the pane's
  shell finds; a `PATH` change made by the shell's own profile in that pane is out of the guard's reach. Whether `hc`
  passes its own environment on to the terminal it starts was not checked; the guard refuses environment words in front
  of the client either way.
- The Linux sandbox block was not run live (see above).
- No profiled worker was started in a real herdr or hc tab. The start forms ran against the guard and a fake `claude`
  only (a probe over every start line of this page and of the lead skill, and the tests), and the live checks that were
  run (the full word set, the pre-start check, `--tools` from PowerShell, `--env NAME=` on herdr, a worker in a worktree
  under `.claude/worktrees/`) used `claude -p`. The lists of the start order were read from recorded `herdr tab list`
  and `herdr pane list` shapes, not from a live herdr.
- Claude Code accepted a compound `checks.fast` when every part had its own permission rule (shown live); that it
  refuses one with a part that has no rule is assumed.
- The record that keeps a profiled start refused after the config vanished lives in the session's state file in the
  ghorc tmp directory, and the record that keeps subagent confinement on lives there too (`confine-on.json`). The lead
  can delete either file, which undoes it; so could a subagent that could delete files there. Whether the confinement
  keeps the tmp directory out of a subagent's reach was not checked.
- A quoted word in `checks.fast` widens both the list entry and the permission rule. `npm ""` gives the entry `npm ""`
  and the rule `Bash(npm "":*)`, and the list check then admits `npm "<anything>"`. It is the same kind of limit as "each
  entry allows every argument of that program".
- The settings file of the start directory is compared as one file. The comparison of a worker's start directory with
  the file the check ran with reads `.claude/settings.json` of that directory only. It does not look at what Claude Code
  loads from parent directories, at `.claude/settings.local.json` (not loaded under `--setting-sources project`), or at
  the scripts that the hooks of that file run. Which settings file a worker started in another directory really loads, and
  whether the `env` of that file reaches hook processes, was not run in a real Claude Code.
- Three reads of the tabs guard are not bounded by its 6 second deadline: the verdict file, and the private-directory and
  `claude`-words reads of the profile code. They touch the project and the tmp directory only; a directory on a network
  share that does not answer would hold the hook past its timeout, and then the call goes through. The `claude` search,
  the start state and the settings read are bounded.
- `herdr agent start` has no `--cwd`: the directory of the pane was judged when its tab was created.
- `GHORC_DECISION_MS`, which sets the deadline of a decision, is read as at most 6000 unless `GHORC_TEST` is set.

### The tabs guard (what it does not see)

The profile words are checked on the start line the guard is shown. It does not see:
- a start hidden inside a command string (`bash -c "..."`, `powershell -Command "..."`, `eval`, a script file);
- a start typed into a pane or a terminal by hand (typed text that starts `claude` is refused when the guard reads it
  as a command, through the wrappers, shells, runners and keys listed above; the limits are in the list of holes);
- a worker made without `hc` or `herdr` (another program, a plain `claude` in a terminal);
- a start with another program kind (`herdr agent start --kind` other than `claude`);
- a start that the parser cannot place in the command text (one hidden in a quoted string that no reading un-hides): the
  other checks judge it, but the rule "the start is the first command of its call" does not;
- a program that runs another program in front of the client: `time`, `command`, `exec`, `nohup`, `builtin`, `sudo`,
  `timeout 5`, a quoted `"hc"` and the PowerShell `&` pass the rule "the start is the first command of its call". None of
  them changes the arguments of `claude` or its environment, except `env -i`, which the environment rule judges;
- anything at all while `tabs.enabled` is `false` in a present `.claude/ghorc.json`: the whole tabs guard stands aside.

Such a worker runs without the profile and without the second layer. Only the lead's own rules (skill `ghorc:lead`)
say not to start one.

### Pre-start check

- It tests the profile, not the project: it runs in a throwaway directory, so the project's own `.claude/settings.json`
  is not part of it (the `project-settings` state covers the widening keys it names, and the fingerprint hashes the
  file). It does not test what an allowed command can do, the network, subagents, hard links, the deny rules of the
  settings file (steps 5 to 7 are refused by the permission mode) or the project's hooks.
- One Haiku run per layer decides. A model that skips a step gives `silent`, never `ok`; the automatic repeat gives
  that session one more chance. A model that keeps following the prompt is an assumption: it held in two live runs.
- The verdict is a local state file; a session that writes it by hand can fake it.
- A Claude Code auto-update makes the verdict stale; worker starts are refused until the check runs again.
- The key does not cover the plugin files, the project's `CLAUDE.md`, agents and skills, or enterprise-managed settings
  (see "When it has to run again"). A project settings file that changes while the check runs makes the verdict read
  stale afterwards (the key is computed before the sessions).
- The two-session form ran live twice on Claude Code 2.1.332 on Windows; nothing was run on Linux or macOS.
