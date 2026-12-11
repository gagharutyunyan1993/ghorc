#!/usr/bin/env node
'use strict';
// Runs the cases of one work of docs/v2/hooks-cases.md (fates P and R; Cyrillic letters in the manifest), each file with node --test and a name pattern of its cases.
//   GHORC_HOOK_BIN=<ghorc.exe> node tests/v2/cases.cjs H1     (through the binary)
//   node tests/v2/cases.cjs H1                               (the same cases on the 1.1.x scripts)
// The case list is by test title, so a moved line does not lose a case; H2-H4 add their lists here.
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
