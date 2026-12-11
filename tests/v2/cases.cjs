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
