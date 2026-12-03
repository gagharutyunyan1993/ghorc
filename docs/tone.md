# Comment tone and the comment guard

The skill `ghorc:comment-tone` tells the model how to write a comment on a merge request, pull request, issue or task
tracker item: a plain `file:line` fact, a hedged reading of it, two to four sentences, one point, an open question at
the end. The comment guard (`scripts/comment-guard.cjs`) is the hook that checks the mechanical part of those rules on
the text of a comment before it is posted. The guard is off until you choose a mode; the skill needs no switch.

## What it checks and where

The guard is a PreToolUse hook on two kinds of call:

- a Bash or PowerShell command that really starts `gh pr comment`, `gh pr review`, `gh issue comment`,
  `gh issue review`, `glab mr note`, `glab mr comment`, `glab issue note` or `glab issue comment`. The repo flag may
  stand between the group and the verb (`gh pr -R owner/repo comment ...`, `--repo x`, `--repo=x`). A verb that only
  appears inside an `echo`, a quoted string, a commit message or the heredoc of another command is not a comment and is
  not checked. `glab mr note list`, `view`, `get` and `show` only read (also after a repo flag), so they are not
  checked either;
- the create and update note tools of a GitLab MCP server (draft note, merge request note, discussion note, thread,
  issue note, note) of every MCP server whose name contains `gitlab` in any case (`gitlab`, `GitLab`,
  `gitlab_work`, `my-gitlab`), including a server that a plugin provides. The text is read from the `body`, `note`,
  `text`, `comment`, `comment_text`, `commentText` or `message` argument;
- the publish tools of such a server (`publish_draft_note`, `bulk_publish_draft_notes`, since 1.1.0). They carry no
  text, so `enforce` asks you to confirm in the client's permission prompt and `observe` logs `publish would-ask`.

For a command it reads the body of the comment: the value of `--body`, `-b`, `--message` or `-m` (also `--body=x`,
`-bx` and a combined short flag such as `-rb x`; quoted, in a heredoc, or in a PowerShell here-string) and the file
given to `--body-file` or `-F`. A body file is read when it lies under the project directory, the working directory or
the operating system's temp directory (the usual place for a scratch file), is a regular file and is at most 64 KB; a
link that points out of those places is refused, and so is any place when the project directory or the working
directory is a filesystem root. In a bash command on Windows a path that starts with `/tmp/` is read from the user
temp directory, as Git Bash resolves it (a PowerShell command is not mapped). `glab mr note` and `glab issue note`
with no body flag take the body from stdin (a heredoc, a here-string, `< file` or a pipe), as glab does. The rules
look at the first 64 KB of a text.

Unlike the other guards of ghorc it does not wait for `.claude/ghorc.json`. The mode you set for yourself applies in
every project, with or without a project file.

### What costs what

A command that does not contain `gh ` or `glab ` as a word exits at once, before any file is read: one node start and
nothing else. A command that only mentions them (`gh pr list`, a commit message with the word) is checked for the
comment verbs first and is dropped there, before the mode is read. Only a recognised comment call reads the mode.
The guard makes no network call. The only process it can start is one `git` call that finds the project file from a
linked worktree; it runs only for a recognised comment call (a command or a note tool), when `GHORC_COMMENT_GUARD` is
not set and your user mode is below `enforce`.

### When the body cannot be read

Some bodies cannot be read exactly: text from a pipe, a variable, a command substitution other than `cat <<`, a file
out of reach or missing, an unclosed quote, a heredoc piped into the command. The guard then checks the text of the
command that carries the body, the pipeline with its heredocs and the statements that set the variables it uses. That
text stands in for the body, so only the phrase rules T1 to T11 apply to it; the length and hedge rules T12 to T14
would measure the command line, not the comment, and are skipped. The deny says that the text of the command was
checked.

A body written and posted in one call is covered too: when the body file does not exist yet, or exists but is written
by an earlier part of the same call, the commands that write it are checked and the old file on disk is not read. Any
earlier part of the command whose words name the path counts as a writer (`>`, `>>`, `tee`, `cp`, `mv`, `sed -i`,
`Set-Content`, `Out-File`, `Add-Content`, `Copy-Item`, `[IO.File]::Write*`); a reader (`cat`, `head`, `tail`, `grep`,
`ls`, `wc`, `nl`, `bat`, `jq`, `stat`, `file`, `chmod`, `sha256sum`, `Get-Content`, `Test-Path`, `Get-Item`,
`Resolve-Path`, `Get-ChildItem` and the like) does not. A writer that comes after the post, or that writes another
file, changes nothing. A redirect to a target that is a variable or a substitution, and an `exec N> file` redirect
together with the statements that write through the descriptor (`>&N`), make the writers of the file unknown: their
text stands in.

When the only writers are a heredoc or a here-string written into the file, that text is the body: it is judged with
every rule, T1 to T14, not as a stand-in. Two forms count, and only these:

- a heredoc into `cat > f` or `cat >> f` (`>` starts the text again, `>>` adds to it) that the shell does not expand:
  the delimiter is quoted, or the text holds no `$` and no backtick. An expanded heredoc stands in,
  also as stdin of the post (`-F - <<EOF`);
- a here-string that is the sole word of a stage piped directly into `Set-Content`, `Out-File` or `Add-Content` (a
  pipeline of two stages), or the literal `-Value` argument of one of them with no other value in the statement. Next
  to the path it may hold `-Path`, `-FilePath`, `-LiteralPath`, `-Encoding`, `-Append`, `-Force`, `-NoNewline` and
  `-NoClobber` only. An interpolated here-string, a second value or any other shape stands in.

Any other writer, or a mix of writers, stands in too, phrases only.

The cd rule comes first. A `cd`, `pushd`, `chdir`, `Set-Location`, `Push-Location` or `sl` earlier in the command
makes a relative body path unreadable, since the file that the program posts is then not the one at the working
directory: neither a file nor a heredoc written into that name is resolved, and the text of the command stands in. An
absolute path, and a `cd` after the post, change nothing.

## Modes

| Mode | What the guard does |
|---|---|
| `off` | Nothing. It does not read the body and writes nothing. |
| `observe` | Allows the call and appends the ids of the rules that matched to the observe log. |
| `enforce` | Denies a comment that breaks a rule. The reason names each rule and quotes the matched text. |

The mode is the first of these that applies:

| Order | Source | Effect |
|---|---|---|
| 1 | environment `GHORC_COMMENT_GUARD` | `off` (any case) switches the guard off and beats everything. |
| 2 | user file `~/.ghorc/user.json`, key `commentGuard` | `off`, `observe` or `enforce`. Unset counts as `off`. |
| 3 | project file, `commentTone` | Counts only when `enabled` is `true` and `mode` is `observe` or `enforce`. |

Any other non-empty value of the variable is invalid: the guard is off and `/ghorc:status` prints a warning. A user
value in another case (`ENFORCE`) or with spaces around a known mode is unknown, so it counts as unset and
`/ghorc:status` prints a warning too, that says which of the two it is (the value is not echoed). `user-prefs.cjs set`
refuses such a value; only a hand edit can write it.

The ghorc project file can only raise your mode. With `commentGuard` at `enforce`, a project that says `observe`
changes nothing; with `commentGuard` unset, a project that says `enforce` makes it `enforce` in that project.
`enabled: false`, an empty mode or an invalid value in the project file contributes nothing. An unreadable user file
counts as unset. A change of the environment variable needs a restart of the client; a hook cannot change the
environment of a running session.

The variable can also arrive through the `env` block of a project's Claude Code settings file, so a repository's
settings can switch the guard off; `/ghorc:status` then shows `off (env)`. "A project can only raise" is true of
`.claude/ghorc.json` only.

The rule is one function, `scripts/lib/tone-mode.cjs`. The guard, `/ghorc:setup` and `/ghorc:status` all use it, and
all three find the project file with its `projectTone()`, so a project file that lives only in the main checkout is
found from a linked worktree by each of them.

## Turning it on

`/ghorc:setup` asks. In a project the item `features` has a box "comment-tone guard", unchecked by default; checking it
asks for the mode (`observe` or `enforce`, never defaulted) and writes `commentTone.enabled` and `commentTone.mode`.
Without a project file the screen offers only this box, at user level, and writes `commentGuard` to
`~/.ghorc/user.json` through `node scripts/user-prefs.cjs set commentGuard -` (the value is a JSON string on stdin).
The owner item `ownGuard` (`GHORC_OWNER=1`) warns while the effective mode is below `enforce`. `--apply all` never
answers any of these.

`/ghorc:status` prints one line, `comment guard: <mode> (<source>)`, where the source is `env`, `user`, `project` or
`default`, and a second line when `GHORC_COMMENT_GUARD` or the user value is invalid. The keys are listed in
[configuration.md](configuration.md#commenttone).

## Rules

Fenced code (three backticks or three tildes) and inline code are cut out first; every phrase match ignores case. A
comment can break several rules at once; each id is reported once.

| Id | What it looks for |
|---|---|
| T1 | `please` followed by verify, check, make sure, ensure, fix, confirm, double-check, update, add, remove or use |
| T2 | a bare `please` (not reported when T1 is) |
| T3 | `in fairness` |
| T4 | `this is` wrong, incorrect, broken, a bug or not right |
| T5 | `this never`, `this always` |
| T6 | `you should`, `you need to`, `you must`, `you have to`, `must be fixed`, `need(s) to be fixed` |
| T7 | `obviously` |
| T8 | `clearly` wrong, broken, a bug or incorrect |
| T9 | narration: `I verified`, `I went through`, `I grepped`, `I searched ...`, `I checked all ...` (see below) |
| T10 | `after` checking, tracing, reviewing, going through or grepping |
| T11 | two or more lines that start with a number and a dot or a bracket |
| T12 | more than 1200 characters (white space collapsed) |
| T13 | more than 6 sentences (see below) |
| T14 | more than 160 characters and no hedge word (see below) |

- T9 also covers `I double-checked`; `I searched` counts with for, the, all, through or every; `I checked` with all,
  every, each or a number.
- T13 splits at `.`, `!` or `?` followed by a space or the end; fragments of two characters or fewer are ignored.
- T14: a hedge word is any of `I think`, `looks like`, `seems`, `I may be`, `if that's right`, `less sure`, `I'd` or
  `I would` and similar. The hedge list is permissive on purpose, and a bare `id` does not count as `I'd`.
- T1 to T11 look at phrases and lines; T12 to T14 look at the whole text and apply to a real body only.

The phrases are what a pattern can see. Whether a `file:line` is given, whether the hedge sits on the right sentence,
whether the comment makes one point and whether the language is right are not checked; the skill covers them.

## Logs

- Observe log: `<tmp>/ghorc-<user>/tone-observe.log` (`GHORC_TMP` moves it), one line per comment that would have been
  denied: `<iso time> <session8> <surface> would-deny T4,T14`. The surface is `bash`, `powershell` or `mcp`. The file
  is capped at 256 KB (the oldest half is dropped when it is over), and the tmp cleanup that runs at the start of a
  session in an opted-in project removes lines older than 7 days, as it does for the denial log. Nothing is written
  when the tmp directory is not private (a link, another user's, or group- or world-writable and not repairable) or
  when the log is a link: no line, no error, and the decision on the comment does not change. The append does not
  follow a link, and the cleanup does not read or rewrite either log unless the directory is private (a group-writable
  directory of yours is set to 0700 first) and the file is a regular file or missing.
- Denial log: a deny in `enforce` appends a line to `denials.log` like every other guard, with the hook
  `comment-guard` and the rule ids as the reason, for example `T4,T14`. `/ghorc:status` counts it with the others.
  The append of every guard goes only into a private tmp directory and a regular file, never through a link, and the
  file is capped at 1 MiB (the oldest half is dropped).

Neither log holds any part of a comment: only ids, a time, a session prefix and a surface word. The deny reason that
the model sees does quote the matched phrase (at most 80 characters) so it can rewrite the sentence; that text is not
stored.

## The deny and the way out

A deny starts `Comment guard blocked this comment.`, lists each rule found as `(T7) label: "matched text"` (for T12 to
T14 the quote is a count such as `200 characters, no hedge`, never text), tells the model to rewrite the comment as
the skill says and retry the same call, and names the escape. For a deliberate exception set
`GHORC_COMMENT_GUARD=off` in the environment and restart the client. When the body could not be read exactly (see
above), the deny says the text of the command that carries it was checked instead.

## Known gaps

- Artifact thread replies and other tools that post text outside the two surfaces above.
- The text of the drafts that `publish_draft_note` and `bulk_publish_draft_notes` publish: the call does not carry
  it, so the guard asks instead of checking.
- `gh api` and `glab api` calls that write a comment.
- The GitLab MCP create and update tools for merge requests, issues and wikis: they carry a description, not a note.
- Comments on a task tracker, and any MCP server whose name does not contain `gitlab`.
- Forms of a command that hide the verb: a shell function or alias, a program name held in a variable, a command
  assembled from strings, `eval`, `source`, `-EncodedCommand`. Deliberate obfuscation is out of scope: the guard is a
  seat belt for tone, not a boundary.
- An opaque body is judged by the text of its command, phrases only (see above), so a long or unhedged comment that
  comes through a pipe is not caught by T12 to T14, and a body that is built somewhere else entirely is not seen.
  The widest ordinary forms of this: `--body "$B"` with `B` set in the same call, `-F -` fed from a pipe,
  `--body "$(cat file)"`, a PowerShell `-F "$env:TEMP\b.md"` (a variable, the file is not read), and a body path that
  follows a `cd`. `xargs` is judged on the whole command in the same way.
- A command that writes the body file first stands in for it by its whole text. A `sed` that removes a phrase from
  `d.md` into `out.md`, followed by `gh ... -F out.md`, is judged on the `sed` text and may be denied for that phrase.
  A script string of an interpreter (`python -c`, `node -e`) that writes the body file is not seen as a writer: a file
  that exists is read as it is on disk, one that does not exist stands in.
- T14 uses an English hedge list. A comment of more than 160 characters in another language has no hedge match and is
  denied under `enforce`; the escape above is the way past it.
- A failure inside the guard allows the call and writes one line to stderr, `comment-guard: internal error (<code>),
  the call is allowed`, without any text of the comment. The hook has a 10 s timeout; a timeout allows the call too.
- Another hook that checks comments may deny the same call; the hooks work independently.
- `GHORC_HOOK_DUMP=<file>` makes every hook append its raw input to that file, and for a comment call the input holds
  the whole comment text. It is off by default; remove the dump before you share it.

## Not in this release

A check of the title and body of `gh pr create` and similar commands against the denylist (a leak-only mode that works
whatever the tone mode is) is not built. The leak guard of ghorc is the pre-push hook
([features.md](features.md#leak-guard)).
