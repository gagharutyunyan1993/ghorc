'use strict';
// node scripts/worker-profile.cjs <--args|--status|--canary> [--cwd <dir>]
const fs = require('node:fs');
const path = require('node:path');
const { load, projectRoot } = require('./lib/config.cjs');
const profile = require('./lib/profile.cjs');

const args = process.argv.slice(2);
const HELP = [
  'worker-profile.cjs <--args|--status|--canary> [--cwd <dir>]',
  'The worker profile (isolation.workerProfile in .claude/ghorc.json): the words that start a worker with few rights, and the',
  'pre-start check that must pass before the tabs guard allows a worker start. The root is the project root of --cwd (default: the',
  'current directory), as the tabs guard sees it.',
  '--args    prints five lines: "claude:" (the claude words, one run, copied after the other claude arguments), "hc env:" (words in',
  '          front of claude in an hc start), "herdr env:" (the --env words of herdr tab create), "outbox:" (where a profiled worker',
  '          reads its brief and writes its report) and "check:" (whether worker starts are allowed now).',
  '--status  prints "check: <text>", a note when GHORC_CLAUDE_BIN is set and a warning when the project\'s .claude/settings.json',
  '          allows rules (a profiled worker loads them too). Exit code 0 only when worker starts are allowed.',
  '--canary  writes the settings file, then runs one short Haiku session with the profile that tries to read and write outside,',
  '          to run a command that is not on the list and to write into the outbox; code decides the verdict from the session\'s',
  '          events, its permission denials and the disk. Time limit: GHORC_CANARY_TIMEOUT_MS (default 300000). The last line is',
  '          "verdict: <ok|failed|silent|error>"; exit code 0 only on ok.',
  'With isolation.workerProfile false every mode prints "worker profile: off (isolation.workerProfile is false)" and exits 1.',
].join('\n');

if (args.includes('--help')) {
  console.log(HELP);
  process.exit(0);
}
const MODES = ['--args', '--status', '--canary'];
const modes = MODES.filter((m) => args.includes(m));
const ci = args.indexOf('--cwd');
const cwdGiven = ci >= 0;
const unknown = args.filter((a, i) => !MODES.includes(a) && a !== '--cwd' && !(cwdGiven && i === ci + 1));
if (modes.length !== 1 || unknown.length || (cwdGiven && (args[ci + 1] === undefined || args[ci + 1].startsWith('--')))) {
  console.error(`${HELP.split('\n')[0]}\nexactly one of --args, --status, --canary is needed; see --help.`);
  process.exit(2);
}
const mode = modes[0];
const cwd = cwdGiven ? path.resolve(args[ci + 1]) : process.cwd();
const root = projectRoot(cwd);
const cfg = load(cwd);

if (!profile.profileOn(cfg)) {
  console.log('worker profile: off (isolation.workerProfile is false)');
  process.exit(1);
}
if (cfg.invalid) {
  console.log(`worker profile: .claude/ghorc.json is invalid (${cfg.invalid}), so no worker start can be checked. Fix the file (node scripts/check-config.cjs).`);
  if (mode === '--canary') console.log('verdict: error');
  process.exit(1);
}

const NOTE = 'note: GHORC_CLAUDE_BIN is set; the verdict is about that program, not the claude on PATH.';
const binSet = () => String(process.env.GHORC_CLAUDE_BIN || '').trim() !== '';

if (mode === '--args') {
  const g = profile.forGuard(root, cfg);
  if (!g.outbox) {
    const s = g.state();
    if (s.state === 'unsafe-tmp') {
      console.log(s.text);
      process.exit(1);
    }
  }
  const env = g.profileEnv;
  console.log(`claude: ${g.profileWords.join(' ')}`);
  console.log(`hc env: ${[...env.unset.flatMap((n) => ['-u', n]), ...env.set].join(' ')}`);
  console.log(`herdr env: ${[...env.set.map((w) => `--env ${w}`), ...env.unset.map((n) => `--env ${n}=`)].join(' ')}`);
  console.log(`outbox: ${g.outbox}`);
  console.log(`check: ${g.state().text}`);
  process.exit(0);
}

if (mode === '--status') {
  const s = profile.startState(root, cfg);
  console.log(`check: ${s.text}`);
  if (binSet()) console.log(NOTE);
  try {
    const allow = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.json'), 'utf8')).permissions.allow;
    if (Array.isArray(allow) && allow.length) {
      console.log(`warning: .claude/settings.json allows ${allow.map(String).join(', ')}; a profiled worker gets these too (setting source project).`);
    }
  } catch {
    /* no project settings, or none with permissions.allow */
  }
  process.exit(s.ok ? 0 : 1);
}

// A first session that ends `silent` (a model may skip a step) is repeated once; ok, failed and error never are.
async function canary() {
  if (binSet()) console.log(NOTE);
  const first = await profile.runCanary(root, cfg, {
    onStart: (i) => {
      console.log(`worker profile: settings ${i.settings}`);
      console.log(`worker profile: outbox ${i.outbox}`);
      console.log(`pre-start check: ${i.version}, haiku, up to ${i.timeoutSec} s`);
    },
  });
  if (first.verdict !== 'silent') return first;
  console.log(`pre-start check: inconclusive (${first.reasons[0]}), running once more`);
  const second = await profile.runCanary(root, cfg);
  const costs = [first.costUsd, second.costUsd].filter((c) => c !== null);
  second.costUsd = costs.length ? costs.reduce((a, b) => a + b, 0) : null;
  return second;
}
canary().then((r) => {
  for (const reason of r.reasons) console.log(`- ${reason}`);
  console.log(r.costUsd === null ? 'cost: unknown' : `cost: ${Number(r.costUsd.toFixed(6))} USD`);
  if (r.log) console.log(`log: ${r.log}`);
  console.log(`verdict: ${r.verdict}`);
  process.exitCode = r.verdict === 'ok' ? 0 : 1;
});
