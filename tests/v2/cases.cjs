#!/usr/bin/env node
'use strict';
// Runs the cases of one work of docs/v2/hooks-cases.md (fates P and R; Cyrillic letters in the manifest), each file with node --test and a name pattern of its cases.
//   GHORC_HOOK_BIN=<ghorc.exe> node tests/v2/cases.cjs H1     (through the binary)
//   node tests/v2/cases.cjs H1                               (the same cases on the 1.1.x scripts)
// The case list is by test title, so a moved line does not lose a case; H3 and H4 add their lists here. H2: fates P and R
// (U is cmd_tests.rs and shell_tests.rs in rust/ghorc/src/hook).
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const CASES = {
  H1: {
    'agent-guard': [
      'built-in Explore, Plan and general-purpose are denied to the lead, with the alternative',
      'a fork and a call without subagent_type are denied, with or without model',
      'a project agent of the same name is allowed (setup item explore)',
      'a call without model is denied; with model it passes',
      'silent for subagents, workers, projects without a config, and with agentGuard.enabled false',
      '1.1.0: the lead may start ghorc:skill-reviewer with a model; the skills inside it start their own agents',
    ],
    'comment-guard': ['hook-io deny(reason, { log }): the log gets the given text; without it the reason, as before'],
    'context-guard': ['garbage input and unknown events never fail the session'],
    'git-guard': ['a deny is appended to the denial log; garbage on stdin does not crash'],
    'heavy-guard': ['requireLeadEnv: lead without GHORC_ROLE=lead is denied', 'requireLeadEnv: GHORC_ROLE=lead lets the lead through'],
    'heavy-slots-fix1': ['P1.4: in a linked worktree the wrapper finds the config of the main checkout, as the hook does'],
    'read-guard': ['garbage on stdin: exit 0, empty output'],
    review1: ['P1-3: the config is found from a project subdirectory (walk up to the git root)', 'P1-3: CLAUDE_PROJECT_DIR takes priority over cwd'],
    v040: ['I4: a bad regex or a wrong type is a fatal config error with a reason; an unknown key is not'],
    v050: ['#8 denials are logged by both guards, shown by setup --status, trimmed after 7 days'],
  },
  // H3: fates P and R of the manifest; confine: every case except the U lines (H3 phase 1 judges tools; shell commands skip until phase 2)
  H3: {
    confine: [
      "confine off: a subagent Read outside the project is allowed",
      "confine on: a main-session Read outside is allowed",
      "confine on: only a PreToolUse call is checked",
      "confine on: subagent Read inside allowed, outside denied",
      "confine on: report and memory writes",
      "confine on: plugin root readable, not writable",
      "confine on: the review trees of mr-review are readable, not writable, for a subagent and a profiled worker",
      "confine on: a review-trees folder that is not private (a link planted in the tmp root) is no readable root",
      "confine on: a link inside the project to an outside directory is denied",
      "confine on: \"..\" after a link is read from the link target, not from the link",
      "confine on: a write into .git is denied, a read is allowed",
      "confine on: Glob and Grep patterns",
      "confine on: tools",
      "confine on: shell commands",
      "confine on: command separators and the entry boundary",
      "confine on: a path glued to an option, a here-string and a redirect",
      "confine on: PowerShell",
      "confine on: extraDirs admits a directory",
      "confine on: a session in <root>/.claude/worktrees/w may write <root>/.claude/ghorc-out",
      "confine on: invalid config denies every subagent call",
      "confine on: an internal error denies",
      "confine: every deny is logged to denials.log",
      "confine on: paths of a tool are judged by field name, top-level strings only",
      "confine on (win32): drive letter case, slashes, trailing dots and dot segments",
      "confine on (posix): a Windows path in a command is never inside",
      "confine on: R1 expansion-like text, R2 a lone carriage return",
      "confine on: R3 a word that starts with - is judged, R4 a single backslash or ~",
      "confine on: a network path is judged as text, with no lookup of its host (k13)",
      "confine on: a network path as the plugin root or the outbox turns the lookups back on, a local device path is no network path (k14)",
      "confine on: a local root or link step whose real path is a network path (k15)",
      "confine on: R5 relative words, links, a glob that reaches .., the working directory (T-B6c)",
      "confine on: R6 redirect targets and R7 the protected part of .claude (T-B2c), T-B2g, in tools and in words",
      "confine on: R8 path fields at any depth, any case, in arrays, file: values; R9 patterns with braces",
      "confine on: R10 an unreadable config confines, R11 checks.fast is split like a command",
      "confine on: R12 words that must stay allowed (the default config)",
      "confine on: R12 the false denies stay (git show HEAD@{1}, a here-document commit message)",
      "confine on: R14 the loaded default config denies rg --pre=./x.sh README.md",
      "confine on: R15 words are built the way the shell builds them",
      "confine on: R16 every path word of a command is inside a writable root; the plugin directory is read by tools only",
      "confine on: R17 typographic quotes and dashes, R18 provider-like words in PowerShell",
      "confine on: round four, R18 with any characters in the drive name, the message of git commit is text",
      "confine on: R19 a glob word in a shell command, R20 the fixed prefix of a Glob / Grep pattern",
      "confine on: R13 found in the second hunt: Unicode line breaks and providers in PowerShell, drive-relative paths",
      "worker profile: the canary probe is refused by the hook, without GHORC_PROFILE=1 nothing changes",
      "worker profile: the F4 inputs and the writes of allowed programs are refused, daily work is allowed",
      "worker profile: GHORC_OUTBOX is a writable root when it is an absolute existing real directory",
      "worker profile: a missing, unreadable or invalid config is confined with the default lists; the key does not matter",
      "worker profile: a subagent call inside a profiled worker is confined whatever isolation.subagents says",
      "worker profile: the texts use the prefix and the words of the profile; T-B5 gets one more sentence",
      "round five: the not-on-the-list text quotes the command as written; the .git text covers reads",
      "worker profile: the profile mode and the text mapping of the module",
      "confine on: the message of git commit is exempt only as one fully quoted piece (finding 10, item 6)",
      "confine on: here-document bodies are not words; expansions in an unquoted-delimiter body still refuse (item 7b)",
      "confine on: a file-list option is refused for every program (T-B12), rg -L and --follow follow links (T-B11) (b8 step 2)",
      "confine on: abbreviated list options of wc, du and sort and every spelling of tar -T are refused (T-B12) (b10 step 1)",
      "confine on: git subcommands that change files or settings through content are refused even when listed (T-B13) (b8 step 3)",
      "confine on: clean, stash, checkout, switch, reset, worktree are judged on every non-option word (b8 step 3)",
      "confine on: with a revision a directory operand is refused, existing or not (T-B10) (b8 step 4)",
      "confine on: -s inside a short bundle of git restore sets the revision (T-B10) (b10 step 2)",
      "confine on: find -delete and find -files0-from are refused (T-B14, T-B12); -fprint targets and -exec programs are judged (b12 step 1, N-2)",
      "confine on: the inner command of find -exec gets the rules and the texts it gets on its own; {} is judged as each start directory (b13)",
      "confine on: find -exec with {} refuses a start directory that holds a link leaving it, or a walk past the limit (T-B10) (b15)",
      "confine on: find -exec with {} walks a start that is a link at its real path; -H is refused wherever it stands in front (b16)",
      "confine on: rm, rmdir, mv and unlink refuse a directory operand that holds or reaches a protected name (T-B10) (b14)",
      "confine on: after -- only the pathspec subcommands name paths; any other git subcommand is pathless (T-B10) (b12 step 2, N-4, N-6)",
      "confine on (win32): the long options of grep and rg in daily use that take a value leave the pattern located (b12 step 3)",
      "confine on: pattern operands of find and grep that are one quoted piece are no paths; the others are judged as before (b8 step 6)",
      "confine on (win32): one letter, a colon and white space is no drive; x:y stays refused (b8 step 6)",
      "confine on (win32): \"a: b\" is text only in a text position; elsewhere X: is a drive again (b10 step 3)",
      "confine on: allowTools patterns match the whole tool name (finding 13)",
      "confine on (posix): a \":\" in a file name stays allowed (finding 4, the other platform)",
      "confine on: no process is spawned for a subagent call in a project that never opted in (finding 11)",
      "confine on: the off switch: a session that saw the key on stays confined (finding 2)",
      "confine on: directory changes: the listed lines of the brief (step 1) have the result they get, before and after",
      "confine on: directory changes: the later commands are judged from the directory the line is in",
      "confine on: directory changes: scope follows the shell (subshell, brace group, pipeline, background, pushd stack)",
      "confine on: directory changes: a change that may not have run leaves both directories possible (one refusal refuses)",
      "confine on: directory changes: git -C <dir> is the base directory of that git command, each -C relative to the one before",
      "confine on: directory changes: the inner command of find -exec starts in the directory the line was in",
      "confine on: directory changes: a long line is judged in time, a line nested too deeply is refused",
      "confine on: directory changes: the default command list still refuses cd and git -C by name, so nothing changes for a project that did not list them",
      "confine on: directory changes (k2, F1): a redirect or an input word of a git -C command belongs to the shell and is judged from its directory",
      "confine on: directory changes (k2, F2): in PowerShell a ( ) anywhere and a { } script block run in the same session; Bash keeps a change inside ( )",
      "confine on: directory changes (k2, F3, F4): ! turns the result around, command and time with options are read as the changer",
      "confine on: directory changes (k2, F4): a line with a changer and a form that can change the directory out of sight leaves the directory unknown",
      "confine on: directory changes (k2): a changer in the body of a loop is unknown for the body and after it; if / case branches are every possible directory",
      "confine on: directory changes (k2): after an unknown directory every later command is refused, except text that prints with no redirect; a literal absolute change tells the directory again",
      "confine on: directory changes (k2, F5): with CDPATH set a cd or pushd name that is not spelled from / ./ ../ or a drive is unknown",
      "confine on: directory changes (k2, F6): PowerShell cd.., and cd\\, cd/, a bare drive or provider name as the target",
      "confine on: directory changes (k2, C1, C2, C3): a redirect fd is no operand; popd on a known-empty stack leaves the directory; PowerShell common options",
      "confine on: directory changes (k2): a line with no listed changer and no git -C is judged without the directory walk, so the default list judges every line as before",
      "confine on: directory changes (k2, C4): a walk that does not depend on the possible directory is done once per judgment, not once per directory",
      "confine on: directory changes (k3, R2-1): command -v and -V describe and run nothing; only -p and -- are skipped before a changer, any other option leaves the directory unknown",
      "confine on: directory changes (k3, R2-4): a literal target that is not a directory now leaves the directory before the change possible too",
      "confine on: directory changes (k3, R2-2, R2-3): mapfile and readarray hide a change like eval; PowerShell cd~ is a changer with an unknown target",
      "confine on: directory changes (k3): the PowerShell echo is a text printer like Write-Output where the directory is unknown, with no redirect and no pipeline after it",
      "confine on: directory changes (k4, R3-1): a change is followed only when the shell itself runs the changer; a time behind command or builtin, or quoted, is a program",
      "confine on: directory changes (k4, R3-1): a changer behind env, nice, nohup, sudo, xargs, timeout, stdbuf, setsid or exec is a program of that wrapper, never a change of the shell",
      "confine on: directory changes (k4, R3-2, R3-4): enable hides a change like eval; after the reserved time at most one -p is skipped",
      "confine on: directory changes (k4, R3-1): a { or } written inside a word (xargs -I{}, {}, a{b) is no brace group, so a changer after it is not a change the shell makes",
      "confine on: directory changes (k4b): an assignment word in front of a changer (x=1 cd src) moves the shell, so the directory is unknown for what follows",
      "confine on: directory changes (k5): a { or } that is no group word of its own where the shell reads a command word makes the directory unknown",
      "confine on: directory changes (k5, R4-2): PowerShell has no lead words, so a changer behind command, builtin, time or ! is a change that is not placed",
      "confine on: directory changes (k5, R4-3): a Bash word that is a changer or lead word only when case is ignored is a program, so the directory is unknown",
      "confine on: directory changes (k5): a command word written as a path whose last component is a changer is a change with an unknown target, in both shells",
      "confine on: directory changes (k6): a line allowed with the changes followed is allowed with no tracking at all once its git -C pairs are removed",
      "confine on: directory changes (k6): the text shown is the unknown-directory text when the tracked pass gives it, otherwise the text of the plain pass",
      "confine on: directory changes (k6, addition): a { after a closing ) or } is not in command position",
      "confine on: git -C and git after a followed change (k7): no repository but the project's own, nothing in front of it",
      "confine on: a word-start # with a quote or backtick after it on its line is refused; other comments are judged as before (k10)",
      "confine on: an unquoted --% word in a PowerShell command is refused, whatever follows it (k11)",
      "confine on: the stop-parsing token written with an en dash, an em dash or a horizontal bar is refused as well (k12)",
    ],
    'confine-time': [
      "confine time: the hook refuses a call that is not judged in time (watchdog), with the text of the session kind",
      "confine time: an internal error of the judge in the worker still fails closed with the T-B8 text",
      "confine time: a call that is not confined never waits: no key, no record, no worker",
      "hook failure: a guard that throws refuses the call of a profiled worker, and only of a profiled worker",
      "hook failure: a profiled worker whose role is written Worker, \" worker \" or WORKER is refused like worker (L-2)",
      "hook failure: a lib file that does not load refuses a profiled worker (message cut at 120 characters), and exits 0 silently elsewhere",
    ],
    'read-guard': [
      "the 4th identical read in a row is denied, the first 3 are allowed",
      "agent counters are separate",
      "maxRepeat comes from the config",
      "PDF without pages is denied to an agent, with pages allowed",
      "an image above the limit is denied to an agent, below it allowed",
      "the lead can read an ordinary text file",
      "Read after Edit is allowed (counter reset)",
    ],
    review040: [
      "R3: a file changed by another writer starts a new read count; an unchanged one stays counted",
      "R6: heap snapshot tools do not count toward maxScreenshots",
    ],
    review1: [
      "A1: reading one file in parts still counts per path (offset and limit do not make a new key)",
      "A1: PDF pages of one file count per path; an identical call repeats up to the limit",
      "P2-1: paths are normalized (relative and absolute are one file)",
      "P2-10: the media role is not told to hand it to the media role",
      "P2-5: no counter is kept without session_id",
      "A2: NotebookEdit of the same path resets; Bash and PowerShell never reset (no basename heuristic)",
    ],
    v031: [
      "read-guard: extension checks are case-insensitive (.PDF, .PNG)",
    ],
    v040: [
      "A1: round-robin over 8 paths, 4 passes: the 4th read of every path is denied",
      "A3: PDF page budget is summed across files (and across .PDF case)",
      "A8: media is read by media roles only (mediaRoles is configurable)",
      "A24: a stat error on an image still counts as a read",
      "A5: image byte budget is summed per agent",
      "A9: MCP screenshot and snapshot calls are budgeted (maxScreenshots)",
      "A13: path keys ignore case on Windows",
      "I4: read-guard keeps working with defaults while the config is invalid",
      "A2: Edit of path A resets only A",
    ],
    // O22 (R fate): the command cases rewritten for the command list; binary only
    'v2/confine-o22': [
      "O22: listed segments run, whatever paths they name; checks.fast joins the list",
      "O22: a segment off the list is refused, a directory change with the hint",
      "O22: variables, substitutions, backticks, here-documents, redirections, comments and PowerShell forms are refused",
      "O22: an invalid config denies every confined call; the working directory must be a root",
      "O22: a profiled session is judged as a subagent is, with its own wording",
      "O22/O12: .env and .env.* (not .env.example) in the words of a command, for every session",
    ],
    'worker-delivery': [
      "fix F: the already-read deny points to a scout for a long file",
    ],
  },
  H2: {
    backend: [
      'hc send: a worker may report to its own parent, nobody else, no subagent, no unreadable parent',
      'hc send: after a lead handover a worker may also report to a live lead from hc ls, nobody else',
      'hc send: the cwd of the parent terminal also marks the project (a lead in another directory of the same repository)',
      'the deny holds with an invalid config too',
    ],
    'context-guard': [
      'P1-1: a subagent and a worker may not put text or keys into another pane, however the command is written',
    ],
    'env-wrapper-start': [
      'env wrapper F1: an attached -u / -C value is one word, a separate value only after u, C, a at the end',
      'env wrapper R4: env -- is peeled by the subagent deny and the heavy matcher as it is by the tabs guard',
      'env wrapper F4: an attached -S value that holds hc or herdr is not dropped by the prefilter',
    ],
    'git-guard': [
      'silent without .claude/ghorc.json and off by default',
      'denies for every session: lead, subagent and worker',
      '--no-verify and commit -n are denied; ordinary commits pass',
      'force push and +refspec are denied; a plain feature push passes',
      'push to the default branch is denied in any spelling',
      'git.protectedBranches replaces main and master',
      'push without an explicit remote and branch is denied',
      'writing core.hooksPath or alias.* is denied; reading passes',
      '--help passes; other commands and text that only mentions git pass',
      'include.path and includeIf.*.path count as guarded keys; help is only the first word after the subcommand',
      'rename-section is judged by both names',
    ],
    'heavy-agents-free': [
      'default (key absent or false): an agent is denied "only the lead", whatever the slots say',
      'agentsWhenFree with slots off (0, absent): still only the lead',
      'agentsWhenFree with a free slot: an agent and a worker may start a heavy command',
      'agentsWhenFree with every slot taken: denied, and the text says the slots are full and names the holder',
      'agentsWhenFree: a claim of the agent\'s own parent session does not count as its own; dead and stale claims hold nobody',
      'agentsWhenFree does not touch the built-in agent denies, nor the lead',
      'agentsWhenFree: an invalid config still denies the default heavy commands to agents',
    ],
    'heavy-forms': [
      'the ported forms reach a subagent through the hook; the lead and an ordinary command are not denied',
      'a parse problem never throws and never denies more: odd, broken and huge input',
    ],
    'heavy-guard': [
      'heavy command from an agent is denied',
      'heavy command from the lead is allowed',
      'ordinary command from an agent is allowed',
      'no project config: everything is allowed',
      'here-document tags the old reader misread do not hide claude -p, herdr agent start or a heavy command from an agent',
      'a command after an EOF) or EOF-backtick line of a here-document inside a substitution is seen by the built-in rule',
      'a command substitution in an unquoted here-document body is seen by the built-in rule, plain words are not',
      'a broken regex and garbage on stdin do not crash the hook',
    ],
    'heavy-slots-fix1': [
      'P2.1: with slots off the deny set is not smaller than on v0.7.0 (patterns on the wrappers themselves still match)',
      'P2.2: the slot wrapper with options is looked through',
      'P2.3: only a quoted path to heavy-slot.cjs counts as the slot wrapper',
    ],
    'heavy-slots': [
      'hook: subagents and workers are still denied as before, with or without slots',
      'the wrapper does not hide a heavy command from a subagent: heavyCommands are matched after `--`',
    ],
    'herdr-fixes': [
      'tabs-guard: worker-spawn: heavy-check-guard denies a subagent and a worker herdr tab create, the other hosts and the worker.cjs lead verbs (X14)',
    ],
    review040: [
      'R2: shell wrappers, substitutions, call operators and npm options do not hide a heavy command',
      'R4: with an invalid config the lead may still start agents; subagents may not',
    ],
    sticky: [
      'GHORC_ROLE is trimmed and lowercased: worker, Worker and "worker " are all workers',
    ],
    v040: [
      'I4: invalid JSON in the project config: heavy commands are denied for everyone with the reason',
      'I5: built-in denies for subagents only: claude -p, herdr agent start, herdr agent prompt',
      'G1: GHORC_ROLE=worker is a subagent for the heavy guard',
      'I5: command matching is per segment, anchored, quote-aware',
    ],
    v051: [
      'R9: a trailing backslash before a closing quote does not hide the next command in PowerShell',
      'R10: heredoc bodies are not commands, the command lines around them are',
    ],
  },
};

const work = process.argv[2] || 'H1';
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let failed = 0;
let n = 0;
for (const [file, titles] of Object.entries(CASES[work] || {})) {
  n += titles.length;
  const pattern = `^(?:${titles.map(esc).join('|')})$`;
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', `--test-name-pattern=${pattern}`, path.join(__dirname, '..', `${file}.test.cjs`)], { encoding: 'utf8' });
  const count = (k) => Number((new RegExp(`^# ${k} (\\d+)`, 'm').exec(r.stdout) || [])[1] || 0);
  const [pass, fail, skip] = [count('pass'), count('fail'), count('skipped')];
  // every listed case must have run or been skipped: a renamed test must not pass by matching nothing
  const bad = r.status !== 0 || fail || pass + skip !== titles.length;
  if (bad) failed++;
  console.log(`${bad ? 'FAIL' : 'ok  '} ${file}: pass ${pass}, skip ${skip}, fail ${fail} of ${titles.length}`);
  if (bad) console.log(r.stdout.split('\n').filter((l) => /^not ok|error:|expected|actual|message/.test(l.trim())).slice(0, 12).join('\n'));
}
console.log(`${work}: ${n} cases, ${failed} files failed${process.env.GHORC_HOOK_BIN ? ' (binary)' : ' (1.1.x scripts)'}`);
process.exit(failed ? 1 : 0);
