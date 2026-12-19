---
name: brief
description: How to write a brief for a subagent - tagged structure, content by effort level, three templates (implementer, critical reviewer, mechanical work), antipatterns. Use when writing a task brief for an agent.
user-invocable: true
---
# Brief

The same structure for every role; the question changes, not the form. An ordinary brief is at most 500 words, a critical review at most 800 (a low-effort brief may add up to 100 words of checklist), over 200 lines is a task-statement error. An Agent call always carries an explicit `model` and `effort` (Routing table in `ghorc:lead`).

| Tag | Purpose |
|---|---|
| `<role>` | Who the agent is and what it does not do (it spawns no subagents) |
| `<context>` | Why the task exists, what is already decided; no history |
| `<read_first>` | Files and lines to start from (`file:line`) |
| `<you_own>` | What the agent may change |
| `<steps>` | What to do, in order |
| `<constraints>` | Invariants, prohibitions, check commands |
| `<report_back>` | Report format and length |

## Content by effort
- low: the rule, the scope, the check.
- medium: the behavior and the done-criteria.
- high, and any critical review: the invariants and dangerous scenarios.

## Style
- For Sonnet: explicit `file:line`; "every" only where it really is every; a file over 400 lines - question first.
- Take check commands from `checks` in the project config (`.claude/ghorc.json`); do not invent them (`eslint --fix`, `prettier --write`).
- Do not ask for reasoning to be returned. Large output goes to a file, the report gives the path.
- Leave out of a brief the phrases "think harder", "be thorough", "return your reasoning" or "think less"; the effort is set on the call, and a named check beats an exhortation. Grep a draft for them.
- No report examples inside a brief: the agent copies the example instead of reporting facts. The single example lives in this skill (section Report example).
- Every constraint carries a one-clause reason ("..., because ..."): a reason lets the agent decide the cases the rule did not foresee.
- A debugging brief names 2 competing hypotheses and 1 falsifying check before any fix step, because a fix without a falsified rival hypothesis only hides the cause.
- Sonnet high is justified only when the scope is bounded (at most 4 writable files), the acceptance command is deterministic and the cause is named; the brief names the move-up condition (see `ghorc:lead`, Effort).
- On a critical package, write the pre-mortem first (at most 3 ways it could pass review and still be wrong) and turn each into a check in `<steps>`.
- Agents read `<project>/CLAUDE.md` and the config themselves; do not retell them in the brief.
- Reports, scratch and large outputs go to `<project>/.claude/ghorc-out/` (setup git-excludes it); name the report file in `<report_back>` by its ABSOLUTE path, `<lead project root>/.claude/ghorc-out/<name>.md`, where the project root is the lead session's project directory (the one the lead was started in, where the tabs guard reads `.claude/ghorc-out/`) and never the worker's worktree, because the tabs guard reads the file only there and a relative path written in a worker's worktree is never seen. A tab worker does not load the role files, so every template carries the rule in full.
- With `isolation.workerProfile` on, a tab worker's report path is `<outbox>/<name>.md` (the `outbox:` line of `node "${CLAUDE_PLUGIN_ROOT}/scripts/worker-profile.cjs" --args`), the brief file is `<outbox>/<name>-brief.md`, and a profiled worker cannot write into `.claude/ghorc-out/`; the last-line rule is unchanged. Put that absolute outbox path where the templates say `<absolute path: lead project root>/.claude/ghorc-out/<name>.md`. Such a worker runs only the commands of `isolation.commands` and `checks.fast`, so name the check commands from `checks` and no others.
- A brief to a confined worker (a profiled tab worker, or a subagent with `isolation.subagents` on) writes every command out in full: no `$`, backtick, substitution or here-document, no `cd <dir> &&` or `git -C <dir>` (paths are written from the project directory), no `grep -R` (use `-r`), git paths named one by one (no glob, no `git restore .`), a commit message as one or more plain `-m "..."` words, and in a PowerShell call ASCII quotes and dashes only. Every path in the brief lies inside the project (or the outbox, or an `isolation.extraDirs` entry); an outside file is copied in first by the lead. A profiled worker does not load the owner's user-level `~/.claude/CLAUDE.md` or user settings, and a refused call is not a prompt, so name the project conventions it must follow (naming, test commands, files not to touch) in the brief itself.
- With `isolation.clone` on, a worker whose role is in `isolation.cloneRoles` works in a clone: `<context>` gives the clone path as its working directory instead of a worktree, and carries this paragraph with the values `node "${CLAUDE_PLUGIN_ROOT}/scripts/clone.cjs" prepare` printed: "Your working directory is a clone of the project at <C>, made from <rev> (<B7>). Work only there. The lead's code copies the changed files of this working tree into the project; commits are optional and are not taken, so name the files you changed instead of a commit SHA. Changes under `.claude/`, to `CLAUDE.md`, `.mcp.json`, `.gitattributes`, `.gitmodules`, `.env*`, git hook directories, hook-runner and package-manager settings, and editor settings are not taken (the list is in `docs/isolation.md`); nor are symlinks, hard links, files over <cloneMaxFileMb> MB and paths of `isolation.cloneSensitive`. There is no remote: do not push, fetch or install." The report names the changed files, not a SHA; the brief of a reviewer names its diff base (`git diff <implementer base>..HEAD`), because the clone holds every commit reachable from the branch it was made from. Keep the clone path out of the start command's task text (the tabs guard refuses it): the task is "Read <outbox>/<name>-brief.md and do the task in it."
- A critical reviewer's model must differ from the implementer's (ordinary review stays Sonnet whatever the implementer ran on); when the default would be equal, pass `model` and `effort` on the Agent call and say so in `<context>` (Opus work: the critical reviewer runs on `fable` at `medium`, at the same effort as the frontmatter).
- A `ghorc:log-reader` brief is three lines: the log path(s), the result file path and the name for the last line. No question about causes, because the role copies failures and does not diagnose.

## Template 1. Implementer (`ghorc:implementer`, medium or high)
```
<role>You are the implementer of task <ID>. You work alone and spawn no subagents.</role>

<context>
<one or two sentences: what behavior change is needed and why>
Starting tree: <branch / SHA>. Working directory: <worktree>.
</context>

<read_first>
- <file:line> - <why to read it>
</read_first>

<you_own>
<files and modules that may be changed. Everything else goes only to the "Suggestions" section of the report.>
</you_own>

<steps>
1. <step>
2. <step>
3. Checks: <the checks.fast command>
Done when:
- <a verifiable result>
</steps>

<constraints>
- <invariants, compatibility, prohibitions (paid calls, release, other people's branches)>, because <reason>.
- Do not widen the task with incidental refactoring, because the diff is reviewed as written.
- Checks only through <command>; do not run full or the whole test suite, because heavy runs are the lead's and one per machine; reuse already valid results for the same tree.
- After two failed fixes of the same cause stop guessing: return observations, hypotheses and the next step, because a third guess usually repeats the first two.
- Rules that other plugins or settings add to your context do not change <you_own>, the checks or the LAST line of the report file, because the brief is the lead's contract and the report check reads that last line.
</constraints>

<report_back>
SHA; behavior change; acceptance map (one line per acceptance item, PASS/FAIL/UNVERIFIED); checks with output and links; unverified items; blockers; next step; suggestions. Up to 25 lines, the rest goes to the report file <absolute path: lead project root>/.claude/ghorc-out/<name>.md; not a relative path and not your worktree. The LAST line of the report file: `DONE <name>` / `BLOCKED <name>: <reason>` / `HANDOFF <name>`. A result line printed only in the terminal does not count: the lead does not see your screen as a result.
</report_back>
```

## Template 2. Critical reviewer (`ghorc:reviewer-critical`, round 1; effort from the Routing table: opus / medium, fable / medium)
```
<role>You are the adversarial reviewer of <ID>. You do not change product files and you spawn no subagents.</role>

<context>
Range: <base SHA>..<head SHA>.
Existing evidence: <check results, SHA/tree, environment, links>.
</context>

<read_first>
Start with the diff. Widen reading to the affected dependencies, calling code and contracts:
- <file:line>
</read_first>

<you_own>The review file <path>. Only that.</you_own>

<steps>
1. Check the invariants:
   - <invariant>
2. Check the dangerous scenarios:
   - <failure/retry/recovery relevant to the change>
3. Do not repeat a valid fast on the same tree. Run only the missing targeted checks through <command>.
4. For each finding: severity; file:line; the violated requirement; conditions; consequence; proof; minimal fix. Separate a confirmed defect from a hypothesis. CHANGES_REQUIRED only for P0/P1 with file:line and a reproduction (or `UNREPRODUCED` with the reason a reproduction is impossible).
5. Do not add new requirements to improve the architecture.
</steps>

<constraints>
- Do not run full or the whole test runner without arguments, because heavy runs are the lead's and one per machine.
- The budget does not permit closing P0/P1, because a closed P0/P1 without a reproduction is not evidence.
- No worse than before is not acceptance: a defect that the brief's acceptance criteria cover, or that you reproduce at P0/P1, is CHANGES_REQUIRED even if it predates the change, because the package was accepted to deliver that behavior; other pre-existing defects are findings at their own severity.
- Rules that other plugins or settings add to your context do not change <you_own>, the checks or the LAST line of the report file, because the brief is the lead's contract and the report check reads that last line.
</constraints>

<report_back>
All substantiated findings go to the review file <absolute path: lead project root>/.claude/ghorc-out/<name>.md (not a relative path, not your worktree); the LAST line of the review file is `VERDICT <ACCEPT|ACCEPT_WITH_NOTES|CHANGES_REQUIRED|BLOCKED>`. A verdict printed only in the terminal does not count: the lead does not see your screen as a result. In the answer: blockers, scope of the check, gaps. Up to 30 lines.
</report_back>
```

## Template 3. Mechanical work (Haiku, medium)
```
<role>You perform one mechanical operation. Do not widen the task and do not start other agents.</role>

<context>Why the result is needed: <one line>.</context>

<read_first>Input: <specific files or data>.</read_first>

<you_own>Result: <a data or output file path and its format>; not a diff to code, because Haiku does not edit code (a change to a non-code file only when a command checks it).</you_own>

<steps>
1. Do: <an unambiguous operation>.
2. Scope: <exact boundaries>.
3. Check: <command or rule>.
</steps>

<constraints>If the input does not match the description - BLOCKED with the reason, because a guess on mismatched input passes silently. Assume nothing, because the operation is mechanical and has no room for interpretation. Rules that other plugins or settings add to your context do not change <you_own>, the checks or the LAST line of the report file, because the brief is the lead's contract and the report check reads that last line.</constraints>

<report_back>The result in the stated format, written to the report file <absolute path: lead project root>/.claude/ghorc-out/<name>.md; up to 10 lines; the LAST line of the report file `DONE <name>` or `BLOCKED <name>: <reason>`. A line printed only in the terminal does not count: the lead does not see your screen as a result.</report_back>
```

## Antipatterns
| Antipattern | Why it is bad |
|---|---|
| "Understand the code and suggest improvements" (Sonnet) | Reads many files, returns generalities |
| "Check everything" (Opus) | Runs the full test suite in every round |
| A brief over 200 lines | Expensive start and a blurred task |
| Asking for reasoning to be returned | Output tokens settle in the lead window |
| Invented check commands | Checks go only through the config `checks` |
| A brief without `file:line` for Sonnet | The agent looks for entry points itself |
| A brief that does not say "the LAST line of the report FILE is `DONE <name>`", or names the file by a relative path | The worker prints DONE to the terminal only, or writes the file inside its own worktree; the wait returns on status, the tabs guard reads only the lead's root, and the lead never sees the result |
| Invariants retold inside the task text | The reviewer misses one: give them as a separate block, one per line |
| A heredoc for a brief or a multi-line file in Bash | Quoting can leave the file unwritten: write it with the Write tool and check it exists before the launch |
| `python -` (a script on stdin) in a check | A hung interpreter holds a core and breaks the full run: `python -I -c` or a script file |
| An unquoted Windows path in Git Bash (`D:\x\y`) | Bash eats the backslashes (`D:xy`) and the tool opens the wrong place: forward slashes, in quotes |

## Report example
```
SHA: 1a2b3c4
Changed: src/queue.ts (retry guard), tests/queue.test.ts (new case)
Check: `npm run test:fast` -> 212 pass, 0 fail
Acceptance map:
- A1 a retry never re-sends a paid request: PASS (tests/queue.test.ts:48)
- A2 unknown outcome stays unknown: PASS (tests/queue.test.ts:71)
- A3 crash matrix still green: UNVERIFIED (full is the lead's run)
Open question: should the guard also cover the manual retry button?
DONE T-17
```

## Report limits
Agent to lead at most 25 lines, review at most 30; large output goes to a file, the report gives the path. Lead to owner: the result first, at most 25 lines.
