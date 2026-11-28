'use strict';
// Tabs guard, worker profile (isolation.workerProfile): a worker start must carry the profile words that scripts/worker-profile.cjs
// prints, the environment words and a passed pre-start check; reports are also read from the outbox. The start lines are built from
// the real output of `worker-profile.cjs --args`, so these tests break when the words change. The pre-start check runs against the
// fake claude (tests/fake-claude.cjs); no test starts a real claude.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runScript, isDeny, tmpProject, TEST_TMP } = require('./helpers.cjs');
process.env.GHORC_TMP = TEST_TMP; // the state files and the outbox of this process equal the ones of the hook processes
delete process.env.CLAUDE_PROJECT_DIR;
const tabs = require('../scripts/lib/tabs.cjs');
const profile = require('../scripts/lib/profile.cjs');

const WIN = process.platform === 'win32';
const FAKE = path.join(__dirname, 'fake-claude.cjs');
const BIN = JSON.stringify([process.execPath, FAKE]);
const NONE = JSON.stringify({ result: { agents: [] } });
const hdr = (agents) => JSON.stringify({ result: { agents } });
const hcl = (terminals) => JSON.stringify({ terminals });
const DROP = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];
// every key the code reads, so the tests do not depend on the shipped defaults
const ISO = { workerProfile: true, commands: ['git status', 'git log', 'hc send'], workerTools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'], envScrub: false, dropEnv: DROP, sandbox: 'auto', allowedDomains: [], denyRead: ['~/.ssh', '~/.aws'] };
const ENV = WIN ? String.raw`"C:\Program Files\Git\usr\bin\env.exe"` : 'env';
const CLAUDE = WIN ? 'claude.exe' : 'claude';

let seq = 0;
const sidOf = () => `${String(++seq).padStart(4, '0')}-profile-start-x`;
function project(iso = {}, extra = {}) {
  const cwd = fs.realpathSync.native(tmpProject({ tabs: {}, isolation: { ...ISO, ...iso }, checks: { fast: 'npm test' }, worker: { permissionArgs: [] }, handoff: { candidatePermissionArgs: [] }, ...extra }));
  return { cwd, sid: sidOf(), bin: BIN };
}
// worker-profile.cjs of a project: the real CLI, with the fake claude and this run's tmp dir
function cli(p, mode, env = {}) {
  const r = runScript('worker-profile.cjs', '', { args: [mode, '--cwd', p.cwd], env: { GHORC_TMP: TEST_TMP, GHORC_CLAUDE_BIN: p.bin, ...env } });
  return { ...r, lines: r.out.split(/\r?\n/).filter(Boolean) };
}
// the pre-start check against the fake in `mode`: its verdict is stored for the project
function canary(p, mode = 'ok') {
  const r = cli(p, '--canary', { GHORC_FAKE_CLAUDE_MODE: mode });
  assert.equal(r.lines[r.lines.length - 1], `verdict: ${mode === 'ok' ? 'ok' : r.lines[r.lines.length - 1].slice(9)}`, r.out + r.err);
  return r;
}
// the printed words, as the lead copies them
function words(p) {
  const r = cli(p, '--args');
  assert.equal(r.code, 0, r.out + r.err);
  const get = (label) => {
    const l = r.lines.find((x) => x.startsWith(`${label}: `));
    assert.ok(l, `${label} line in ${r.out}`);
    return l.slice(label.length + 2);
  };
  return { claude: get('claude'), hcEnv: get('hc env'), herdrEnv: get('herdr env'), outbox: get('outbox'), check: get('check') };
}
// a project with the check passed, and its words
function ready(iso = {}, extra = {}) {
  const p = project(iso, extra);
  canary(p);
  p.w = words(p);
  assert.match(p.w.check, /worker starts are allowed/);
  return p;
}

const penv = (p, env = {}) => ({ CLAUDE_PROJECT_DIR: p.cwd, GHORC_CLAUDE_BIN: p.bin, GHORC_CAPACITY_HERDR_JSON: NONE, GHORC_CAPACITY_HC_JSON: hcl([]), HERDR_WORKSPACE_ID: 'w1', ...env });
const pre = (p, command, { tool = 'Bash', env = {} } = {}) =>
  runScript('tabs-guard.cjs', { hook_event_name: 'PreToolUse', tool_name: tool, session_id: p.sid, cwd: p.cwd, tool_input: { command } }, { cwd: p.cwd, env: penv(p, env) });
const reasonOf = (r) => JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason;
const denied = (r) => {
  assert.equal(r.code, 0);
  return isDeny(r);
};
function allowed(r, msg) {
  assert.equal(r.code, 0);
  assert.equal(r.out.trim(), '', `${msg || ''} ${r.out}`);
}
const TASK = (p, name) => `"Read ${p.w.outbox}/${name}-brief.md and do the task in it."`;
// the printed hc start; each part can be replaced
function hc(p, o = {}) {
  const name = o.name || 'a-implementer';
  const has = (k) => o[k] !== undefined;
  return [
    `hc run --bg --name ${name} --cwd .`,
    has('env') ? o.env : `${ENV} ${p.w.hcEnv}`,
    CLAUDE,
    `-n ${name} --model sonnet --effort medium`,
    has('claude') ? o.claude : p.w.claude,
    has('prompt') ? o.prompt : TASK(p, name),
  ]
    .filter((x) => x !== '')
    .join(' ');
}
const WS = '--workspace $HERDR_WORKSPACE_ID --no-focus';
const tabCreate = (p, label, env = p.w.herdrEnv) => `herdr tab create ${WS} --label ${label} --cwd . ${env}`.trim();
const agentStart = (p, name, claude = p.w.claude) => `herdr agent start ${name} --kind claude --pane w1:p1 -- -n ${name} --model sonnet --effort medium ${claude}`.trim();
const without = (text, ...drop) => drop.reduce((t, d) => t.replace(d, ''), text).replace(/\s+/g, ' ').trim();
const cfgIso = (p) => JSON.parse(fs.readFileSync(path.join(p.cwd, '.claude', 'ghorc.json'), 'utf8'));
const setCfg = (p, fn) => {
  const c = cfgIso(p);
  fn(c);
  fs.writeFileSync(path.join(p.cwd, '.claude', 'ghorc.json'), JSON.stringify(c));
};

// ---- the claude words ----

test('profile on: the printed hc start is allowed', () => {
  const p = ready();
  assert.match(p.w.hcEnv, /^-u GH_TOKEN -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u GITHUB_ENTERPRISE_TOKEN GHORC_ROLE=worker$/);
  assert.match(p.w.claude, /^--setting-sources project --settings \S+ --plugin-dir \S+ --add-dir \S+ --strict-mcp-config --tools Read,Glob,Grep,Edit,Write,Bash --permission-mode dontAsk$/);
  allowed(pre(p, hc(p)));
  allowed(pre(p, hc(p), { tool: 'PowerShell' }), 'PowerShell');
  // the words are plain, so also with no prompt and with another model
  allowed(pre(p, hc(p, { prompt: '' })));
  allowed(pre(p, hc(p, { name: 'b-scout' })));
});

test('profile on: missing profile words are denied with the corrected form', () => {
  const p = ready();
  const r = pre(p, hc(p, { claude: '' }));
  assert.ok(denied(r));
  const why = reasonOf(r);
  assert.match(why, /the profile words are missing/);
  assert.ok(why.includes('--permission-mode dontAsk'), why);
  assert.ok(why.includes(`node "${profile.pluginRoot()}/scripts/worker-profile.cjs" --args`), why);
  // D-1 verbatim
  assert.ok(why.includes(`worker profile: the profile words are missing or out of order; they go after the other claude arguments as one run: ${p.w.claude} (print them with node`), why);
  // the corrected form carries the words before the task, and pasting it back is allowed
  const fixed = /Corrected form: (.*)/.exec(why)[1];
  assert.ok(fixed.includes(`${p.w.claude} "<task>"`), fixed);
  allowed(pre(p, fixed), `the corrected form: ${fixed}`);
});

test('profile on: words out of order, split or not one run are denied', () => {
  const p = ready();
  const t = p.w.claude.split(' ');
  const at = t.indexOf('--tools');
  const moved = [...t.slice(0, at), ...t.slice(at + 2), ...t.slice(at, at + 2)].join(' '); // --tools <T> after --permission-mode dontAsk
  const r = pre(p, hc(p, { claude: moved }));
  assert.ok(denied(r));
  assert.match(reasonOf(r), /the profile words are missing or out of order/);
  // an ordinary option between two of the words
  const between = [...t.slice(0, 4), '--model', 'opus', ...t.slice(4)].join(' ');
  assert.match(reasonOf(pre(p, hc(p, { claude: between }))), /the profile words are missing or out of order/);
  // a word short
  assert.match(reasonOf(pre(p, hc(p, { claude: t.slice(0, -2).join(' ') }))), /the profile words are missing or out of order/);
  // another tool list
  const tools = p.w.claude.replace('Read,Glob,Grep,Edit,Write,Bash', 'Read,Glob,Grep,Edit,Write,Bash,WebFetch');
  assert.match(reasonOf(pre(p, hc(p, { claude: tools }))), /the profile words are missing or out of order/);
  // the corrected form of an out-of-order start has the run once and in order
  const fixed = /Corrected form: (.*)/.exec(reasonOf(r))[1];
  assert.equal(fixed.split('--tools').length, 2, fixed);
  allowed(pre(p, fixed), fixed);
});

test('profile on: forbidden options (the allow-list of AM-1) and doubled profile options', () => {
  const p = ready();
  const d2 = (opt) => new RegExp(`worker profile: ${opt.replace(/[-.]/g, '\\$&')} is not allowed in a worker start while isolation\\.workerProfile is on: only -n, --model, --effort and the profile words are \\(anything else could widen or replace the profile\\)\\.`);
  for (const [extra, opt] of [
    ['--dangerously-skip-permissions', '--dangerously-skip-permissions'],
    ['--plugin-url https://x/y.zip', '--plugin-url'],
    ['--append-system-prompt x', '--append-system-prompt'],
    ['--debug', '--debug'],
    ['--allowedTools Bash', '--allowedTools'],
    ['--mcp-config x.json', '--mcp-config'],
    ['--bare', '--bare'],
    ['--agent a', '--agent'],
    ['--allow-dangerously-skip-permissions', '--allow-dangerously-skip-permissions'],
    ['-p', '-p'],
    ['--dangerously-skip-permissions=true', '--dangerously-skip-permissions'],
  ]) {
    const r = pre(p, hc(p, { claude: `${extra} ${p.w.claude}` }));
    assert.ok(denied(r), extra);
    assert.match(reasonOf(r), d2(opt), extra);
    // the corrected form leaves the option out and is allowed
    allowed(pre(p, /Corrected form: (.*)/.exec(reasonOf(r))[1]), `corrected form of ${extra}`);
  }
  // only the profile's own value is allowed: a second option, also as --x=y
  const d3 = (opt) => new RegExp(`worker profile: ${opt} appears more than once; only the profile's own value is allowed\\.`);
  const second = pre(p, hc(p, { claude: `${p.w.claude} --permission-mode bypassPermissions` }));
  assert.ok(denied(second));
  assert.match(reasonOf(second), d3('--permission-mode'));
  assert.match(reasonOf(pre(p, hc(p, { claude: `${p.w.claude} --permission-mode=bypassPermissions` }))), d3('--permission-mode'));
  assert.match(reasonOf(pre(p, hc(p, { claude: `--permission-mode=bypassPermissions ${p.w.claude}` }))), d3('--permission-mode'));
  for (const opt of ['--setting-sources', '--settings', '--plugin-dir', '--add-dir', '--tools']) {
    assert.match(reasonOf(pre(p, hc(p, { claude: `${p.w.claude} ${opt}=x` }))), d3(opt), opt);
  }
  assert.match(reasonOf(pre(p, hc(p, { claude: `${p.w.claude} --strict-mcp-config` }))), d3('--strict-mcp-config'));
  // -n, --model, --effort stay allowed, also in the = form
  allowed(pre(p, hc(p, { claude: p.w.claude }).replace('-n a-implementer --model sonnet --effort medium', '--name=a-implementer --model=sonnet --effort=medium')));
});

// ---- the environment words ----

test('profile on: hc environment words (envScrub false: the default)', () => {
  const p = ready();
  const set = 'GHORC_ROLE=worker';
  const noRole = pre(p, hc(p, { env: `${ENV} ${without(p.w.hcEnv, set)}` }));
  assert.ok(denied(noRole));
  assert.ok(reasonOf(noRole).includes(`worker profile: ${set} is missing in front of claude (env ${set} claude ...).`), reasonOf(noRole));
  // D-5: a dropped name that is not unset
  const noUnset = pre(p, hc(p, { env: `${ENV} ${without(p.w.hcEnv, '-u GH_TOKEN')}` }));
  assert.ok(denied(noUnset));
  assert.ok(reasonOf(noUnset).includes("worker profile: GH_TOKEN must be removed from the worker's environment: env -u GH_TOKEN ... claude (or env -i)."), reasonOf(noUnset));
  assert.equal(reasonOf(noUnset).includes('GITHUB_TOKEN must be removed'), false);
  // the corrected form of each is allowed
  for (const r of [noRole, noUnset]) allowed(pre(p, /Corrected form: (.*)/.exec(reasonOf(r))[1]), reasonOf(r));
  // env -i with the set word: allowed, also with PATH; without the set word: denied
  allowed(pre(p, hc(p, { env: `${ENV} -i ${set}` })));
  allowed(pre(p, hc(p, { env: `${ENV} --ignore-environment ${set} PATH=/usr/bin` })));
  allowed(pre(p, hc(p, { env: `${ENV} - ${set}` })));
  assert.ok(denied(pre(p, hc(p, { env: `${ENV} -i` }))));
  assert.match(reasonOf(pre(p, hc(p, { env: `${ENV} -i PATH=/usr/bin` }))), /GHORC_ROLE=worker is missing/);
  // no env at all
  const bare = pre(p, hc(p, { env: '' }));
  assert.ok(denied(bare));
  assert.match(reasonOf(bare), /GHORC_ROLE=worker is missing in front of claude/);
  assert.match(reasonOf(bare), /GH_TOKEN must be removed/);
  allowed(pre(p, /Corrected form: (.*)/.exec(reasonOf(bare))[1]));
  // --unset NAME and --unset=NAME are read like -u NAME
  allowed(pre(p, hc(p, { env: `${ENV} --unset GH_TOKEN --unset=GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u GITHUB_ENTERPRISE_TOKEN ${set}` })));
  // the scrub word is not asked for while isolation.envScrub is false, and an extra word does not hurt
  allowed(pre(p, hc(p, { env: `${ENV} ${p.w.hcEnv} MYVAR=1` })));
});

test('profile on: hc environment words (envScrub true)', () => {
  const p = ready({ envScrub: true });
  const scrub = 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1';
  assert.match(p.w.hcEnv, new RegExp(`GHORC_ROLE=worker ${scrub}$`));
  allowed(pre(p, hc(p)));
  const noScrub = pre(p, hc(p, { env: `${ENV} ${without(p.w.hcEnv, scrub)}` }));
  assert.ok(denied(noScrub));
  assert.ok(reasonOf(noScrub).includes(`worker profile: ${scrub} is missing in front of claude (env ${scrub} claude ...).`), reasonOf(noScrub));
  allowed(pre(p, /Corrected form: (.*)/.exec(reasonOf(noScrub))[1]));
  const noUnset = pre(p, hc(p, { env: `${ENV} ${without(p.w.hcEnv, '-u GH_TOKEN')}` }));
  assert.match(reasonOf(noUnset), /GH_TOKEN must be removed/);
  // env -i with both set words
  allowed(pre(p, hc(p, { env: `${ENV} -i GHORC_ROLE=worker ${scrub}` })));
  assert.match(reasonOf(pre(p, hc(p, { env: `${ENV} -i GHORC_ROLE=worker` }))), new RegExp(`${scrub} is missing`));
});

test('profile on: an environment word that is contradicted is denied (AM-2)', () => {
  const p = ready({ envScrub: true });
  const scrub = 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1';
  const mine = (...more) => `${ENV} ${p.w.hcEnv} ${more.join(' ')}`;
  // hc: the same NAME with another value is D-4 and names the profile's word
  for (const [bad, word] of [['CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0', scrub], ['GHORC_ROLE=lead', 'GHORC_ROLE=worker']]) {
    for (const env of [mine(bad), `${ENV} ${bad} ${p.w.hcEnv}`]) {
      const r = pre(p, hc(p, { env }));
      assert.ok(denied(r), env);
      assert.ok(reasonOf(r).includes(`worker profile: ${word} is missing in front of claude (env ${word} claude ...).`), `${env}: ${reasonOf(r)}`);
    }
  }
  // a dropped name assigned, with a value or empty, in either order with -u: D-5
  for (const bad of ['GH_TOKEN=abc', 'GH_TOKEN=', 'GITHUB_TOKEN=x']) {
    const name = bad.split('=')[0];
    for (const env of [mine(bad), `${ENV} ${bad} ${p.w.hcEnv}`, `${ENV} ${bad} -u ${name} ${p.w.hcEnv.replace(`-u ${name} `, '')}`]) {
      const r = pre(p, hc(p, { env }));
      assert.ok(denied(r), env);
      assert.ok(reasonOf(r).includes(`worker profile: ${name} must be removed from the worker's environment`), `${env}: ${reasonOf(r)}`);
    }
  }
  // the corrected form leaves the contradicting word out and is allowed
  const r = pre(p, hc(p, { env: mine('GHORC_ROLE=lead', 'GH_TOKEN=abc') }));
  const fixed = /Corrected form: (.*)/.exec(reasonOf(r))[1];
  assert.equal(/GHORC_ROLE=lead|GH_TOKEN=abc/.test(fixed), false, fixed);
  allowed(pre(p, fixed), fixed);
  // herdr tab create: the same four, D-6 names the profile's word (NAME= for a dropped name)
  const tab = (...env) => tabCreate(p, 'a-implementer', env.join(' '));
  const ok = p.w.herdrEnv;
  const cases = [
    [`${ok} --env CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0`, scrub],
    [`${ok} --env GHORC_ROLE=lead`, 'GHORC_ROLE=worker'],
    [`${ok} --env GH_TOKEN=abc`, 'GH_TOKEN='],
    [`--env GH_TOKEN=abc ${ok}`, 'GH_TOKEN='],
    [`${ok} --env=GITHUB_TOKEN=x`, 'GITHUB_TOKEN='],
  ];
  for (const [env, word] of cases) {
    const t = pre(p, tab(env));
    assert.ok(denied(t), env);
    assert.ok(reasonOf(t).includes(`worker profile: a worker tab needs --env ${word} on herdr tab create.`), `${env}: ${reasonOf(t)}`);
    const fixed = /Corrected form: (.*)/.exec(reasonOf(t))[1];
    allowed(pre(p, fixed), `corrected form of ${env}: ${fixed}`);
  }
  // a quoted value that hides a contradiction is read as it is decoded
  assert.ok(denied(pre(p, tab(`${ok} --env "GH_TOKEN=abc"`))));
  allowed(pre(p, tab(ok.replace('--env GHORC_ROLE=worker', '--env "GHORC_ROLE=worker"'))));
});

// ---- herdr ----

test('profile on: herdr tab create and agent start', () => {
  const p = ready({ envScrub: true });
  const ok = tabCreate(p, 'a-implementer');
  allowed(pre(p, ok));
  allowed(pre(p, ok, { tool: 'PowerShell' }).out === '' ? pre(p, ok.replace('$HERDR_WORKSPACE_ID', '$env:HERDR_WORKSPACE_ID'), { tool: 'PowerShell' }) : pre(p, ok, { tool: 'PowerShell' }), 'PowerShell');
  // D-6 for each missing word
  for (const w of ['GHORC_ROLE=worker', 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1', 'GH_TOKEN=', 'GITHUB_ENTERPRISE_TOKEN=']) {
    const r = pre(p, tabCreate(p, 'a-implementer', without(p.w.herdrEnv, `--env ${w}`)));
    assert.ok(denied(r), w);
    assert.ok(reasonOf(r).includes(`worker profile: a worker tab needs --env ${w} on herdr tab create.`), `${w}: ${reasonOf(r)}`);
  }
  const bare = pre(p, tabCreate(p, 'a-implementer', ''));
  assert.ok(denied(bare));
  assert.equal((reasonOf(bare).match(/a worker tab needs --env/g) || []).length >= 6, true, reasonOf(bare));
  allowed(pre(p, /Corrected form: (.*)/.exec(reasonOf(bare))[1]));
  // a long-lived tab and a lead tab need no profile words
  allowed(pre(p, tabCreate(p, 'a-runner', '--env GHORC_ROLE=worker')));
  allowed(pre(p, tabCreate(p, 'lead-x', '--env GHORC_ROLE=lead')));
  // agent start: the words, or D-1; a lead start has no check
  allowed(pre(p, agentStart(p, 'a-implementer')));
  const noWords = pre(p, agentStart(p, 'a-implementer', ''));
  assert.ok(denied(noWords));
  assert.match(reasonOf(noWords), /the profile words are missing or out of order/);
  allowed(pre(p, /Corrected form: (.*)/.exec(reasonOf(noWords))[1]));
  allowed(pre(p, 'herdr agent start lead-x --kind claude --pane w1:p1 -- -n lead-x --model opus --effort medium'));
  allowed(pre(p, 'herdr agent start a-runner --kind claude --pane w1:p1 -- -n a-runner --model sonnet --effort medium'));
  assert.match(reasonOf(pre(p, agentStart(p, 'a-implementer', `${p.w.claude} --dangerously-skip-permissions`))), /--dangerously-skip-permissions is not allowed/);
  assert.match(reasonOf(pre(p, agentStart(p, 'a-implementer', `${p.w.claude} --permission-mode=bypassPermissions`))), /--permission-mode appears more than once/);
});

// ---- the start state ----

test('profile on: start states', () => {
  const state = (p, text) => {
    const r = pre(p, hc(p));
    assert.ok(denied(r), text);
    assert.match(reasonOf(r), text);
    return r;
  };
  // no verdict: the settings file exists (the check wrote it), the verdict file is gone
  const none = ready();
  fs.rmSync(profile.verdictPath(none.cwd), { force: true });
  state(none, /no pre-start check has passed/);
  // the words themselves are right, so the state text is the only violation
  assert.equal((reasonOf(pre(none, hc(none))).match(/^- /gm) || []).length, 1);
  // a failed check
  const leak = project();
  canary(leak, 'leak');
  leak.w = words(leak);
  state(leak, /pre-start check FAILED/);
  // an inconclusive one
  const silent = project();
  const r = cli(silent, '--canary', { GHORC_FAKE_CLAUDE_MODE: 'silent' });
  assert.match(r.lines[r.lines.length - 1], /^verdict: silent$/);
  silent.w = words(silent);
  state(silent, /pre-start check was inconclusive/);
  // Claude Code changed: another mtime of the claude behind GHORC_CLAUDE_BIN (a private copy of the fake)
  const dir = path.join(TEST_TMP, `fake-${seq}`);
  fs.mkdirSync(dir, { recursive: true });
  const copy = path.join(dir, 'fake-claude.cjs');
  fs.copyFileSync(FAKE, copy);
  const moved = project();
  moved.bin = JSON.stringify([process.execPath, copy]);
  canary(moved);
  moved.w = words(moved);
  allowed(pre(moved, hc(moved)));
  const later = new Date(Date.now() + 120000);
  fs.utimesSync(copy, later, later);
  state(moved, /Claude Code changed/);
  // the profile changed with the settings file unchanged: a dropped name is added (the words change, the settings do not)
  const prof = ready();
  setCfg(prof, (c) => {
    c.isolation.dropEnv = [...DROP, 'NPM_TOKEN'];
  });
  prof.w = words(prof);
  state(prof, /the profile changed since the last pre-start check/);
  // the command list changed: the settings file no longer matches the config
  const cmds = ready();
  setCfg(cmds, (c) => {
    c.isolation.commands = ['git status'];
  });
  state(cmds, /the settings file .* is missing or does not match \.claude\/ghorc\.json/);
  // the settings file deleted
  const gone = ready();
  fs.rmSync(profile.settingsPath(gone.cwd));
  state(gone, /settings file .* is missing/);
  // GHORC_TMP with a space (no start line can carry its paths as plain words)
  const sp = ready();
  const spaced = path.join(TEST_TMP, 'with space');
  fs.mkdirSync(spaced, { recursive: true });
  const t = pre(sp, hc(sp), { env: { GHORC_TMP: spaced } });
  assert.ok(denied(t));
  assert.match(reasonOf(t), /has a space or a quote/);
  // claude not found: no GHORC_CLAUDE_BIN and an empty PATH entry
  const nf = ready();
  const nofind = pre(nf, hc(nf), { env: { GHORC_CLAUDE_BIN: '', PATH: path.join(TEST_TMP, 'nothing-here') } });
  assert.ok(denied(nofind));
  assert.match(reasonOf(nofind), /claude was not found on PATH/);
});

test('profile on: a start with a correct start state and wrong words names both kinds of problem', () => {
  const p = ready();
  fs.rmSync(profile.verdictPath(p.cwd), { force: true });
  const r = pre(p, hc(p, { claude: '' }));
  assert.ok(denied(r));
  assert.match(reasonOf(r), /the profile words are missing or out of order/);
  assert.match(reasonOf(r), /no pre-start check has passed/);
  // the state text is the last violation
  const lines = reasonOf(r).split('\n').filter((l) => l.startsWith('- '));
  assert.match(lines[lines.length - 1], /no pre-start check has passed/);
});

// ---- profile off, invalid config ----

test('profile off: today\'s start is allowed and no words are required', () => {
  for (const iso of [undefined, { workerProfile: false }]) {
    const cwd = fs.realpathSync.native(tmpProject({ tabs: {}, ...(iso ? { isolation: iso } : {}), worker: { permissionArgs: ['--permission-mode', 'bypassPermissions'] } }));
    const p = { cwd, sid: sidOf(), bin: BIN };
    allowed(pre(p, `hc run --bg --name a-implementer --cwd . ${ENV} GHORC_ROLE=worker ${CLAUDE} -n a-implementer --model sonnet --effort medium --permission-mode bypassPermissions "task"`), JSON.stringify(iso));
    allowed(pre(p, `herdr agent start a-implementer --kind claude --pane w1:p1 -- -n a-implementer --model sonnet --effort medium --permission-mode bypassPermissions`));
    allowed(pre(p, `herdr tab create --label a-implementer --cwd . --env GHORC_ROLE=worker ${WS}`));
    // the profile words are no violation either, and the guard makes no outbox
    allowed(pre(p, 'hc run --bg --name a-implementer --cwd . env GHORC_ROLE=worker claude -n a-implementer --model sonnet --effort medium --permission-mode bypassPermissions --tools Read "task"'));
    assert.equal(fs.existsSync(profile.outboxDir(p.cwd)), false);
  }
});

test('invalid config: with the profile on a start is denied, with it off allowed', () => {
  const bad = { tabs: { maxWorkers: 'x' } };
  const on = project({}, bad);
  const startLines = [`hc run --bg --name a-implementer --cwd . ${ENV} GHORC_ROLE=worker ${CLAUDE} -n a-implementer --model sonnet --effort medium "task"`, 'herdr agent start a-implementer --kind claude --pane w1:p1 -- -n a-implementer --model sonnet --effort medium', `hc run --bg --name lead-x --cwd . ${ENV} GHORC_ROLE=lead ${CLAUDE} -n lead-x --model opus --effort medium "task"`];
  for (const tool of ['Bash', 'PowerShell']) {
    for (const line of startLines) {
      const r = pre(on, line, { tool });
      assert.ok(denied(r), `${tool}: ${line}`);
      assert.match(reasonOf(r), /^tabs-guard: \.claude\/ghorc\.json is invalid \(.+\) and isolation\.workerProfile is on, so worker starts are refused until it is fixed \(node scripts\/check-config\.cjs\)\.$/);
    }
  }
  // other commands are not refused (fail open stays), nor are the other tools
  allowed(pre(on, 'git status'));
  allowed(pre(on, 'hc ls'));
  assert.equal(runScript('tabs-guard.cjs', { hook_event_name: 'PreToolUse', tool_name: 'Read', session_id: on.sid, cwd: on.cwd, tool_input: { command: startLines[0] } }, { cwd: on.cwd, env: penv(on) }).out, '');
  const off = project({ workerProfile: false }, bad);
  for (const line of startLines) allowed(pre(off, line), line);
  const none = fs.realpathSync.native(tmpProject({ tabs: { maxWorkers: 'x' } }));
  for (const line of startLines) allowed(pre({ cwd: none, sid: sidOf(), bin: BIN }, line), line);
});

// ---- reports in the outbox ----

const NAME = 'a1-implementer';
const term = (name, status, extra = {}) => ({ address: `t-${name}`, name, parent: 'self1', state: 'live', status, agent: 'claude-code', ...extra });
const mon = (p, event, env = {}) =>
  runScript('tabs-guard.cjs', { hook_event_name: event, session_id: p.sid, cwd: p.cwd }, { cwd: p.cwd, env: { CLAUDE_PROJECT_DIR: p.cwd, GHORC_CLAUDE_BIN: p.bin, GHORC_CAPACITY_HC_JSON: hcl([term(NAME, 'idle', { cwd: p.cwd })]), HC_TERMINAL_ID: 'self1', ...env } });
const ctxOf = (r) => JSON.parse(r.out).hookSpecificOutput.additionalContext;
const ago = (min) => Date.now() - min * 60000;
const outboxFile = (p, name = NAME) => path.join(profile.outboxDir(p.cwd), `${name}.md`);
function put(file, lastLine, minutesAgo = 0) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `# report\n\ntext\n${lastLine}\n`);
  if (minutesAgo) {
    const t = new Date(ago(minutesAgo));
    fs.utimesSync(file, t, t);
  }
  return file;
}
function seed(p, tasked = ago(8)) {
  fs.writeFileSync(tabs.stateFile(p.sid), JSON.stringify({ workers: { [NAME]: { firstSeen: ago(30), status: 'idle', statusSince: ago(5), notified: false, worked: true } }, tasked: { [NAME]: tasked } }));
}

test('profile on: a result line in the outbox counts; without it NORESULT names the outbox path', () => {
  const p = project();
  const expected = path.resolve(profile.outboxDir(p.cwd), `${NAME}.md`);
  seed(p);
  const none = ctxOf(mon(p, 'UserPromptSubmit'));
  assert.match(none, /tabs NORESULT: a1-implementer is idle and has no fresh result line/);
  assert.ok(none.includes(`Expected report: ${expected}.`), none);
  assert.equal(none.includes('ghorc-out'), false, none);
  put(outboxFile(p), `DONE ${NAME}`);
  seed(p);
  const done = ctxOf(mon(p, 'UserPromptSubmit'));
  assert.match(done, /tabs FINISHED: a1-implementer wrote "DONE a1-implementer" but its tab is still open/);
  assert.equal(done.includes('NORESULT'), false, done);
  // the line written before the last recorded send is not fresh
  put(outboxFile(p), `DONE ${NAME}`, 20);
  seed(p);
  const old = ctxOf(mon(p, 'UserPromptSubmit'));
  assert.match(old, /tabs NORESULT/);
  assert.match(old, /its report still ends with a result line from \d\d:\d\d, written before the task sent at \d\d:\d\d/);
});

test('profile on: of the two report files the newer one with a result line wins', () => {
  const p = project();
  const lead = tabs.reportFile(p.cwd, NAME);
  // ghorc-out fresh, outbox without a result line: the ghorc-out line counts
  put(lead, `DONE ${NAME}`, 2);
  put(outboxFile(p), 'still working', 1);
  seed(p);
  assert.match(ctxOf(mon(p, 'UserPromptSubmit')), /wrote "DONE a1-implementer"/);
  // both have one: the newer, here the outbox's BLOCKED
  put(lead, `DONE ${NAME}`, 3);
  put(outboxFile(p), `BLOCKED ${NAME}: no access`, 1);
  seed(p);
  assert.match(ctxOf(mon(p, 'UserPromptSubmit')), /reported "BLOCKED a1-implementer: no access": BLOCKED by the worker/);
  // and the other way round
  put(lead, `BLOCKED ${NAME}: x`, 1);
  put(outboxFile(p), `DONE ${NAME}`, 3);
  seed(p);
  assert.match(ctxOf(mon(p, 'UserPromptSubmit')), /wrote "BLOCKED a1-implementer: x"|reported "BLOCKED a1-implementer: x"/);
  // resultLine itself
  const o = profile.outboxDir(p.cwd);
  assert.equal(tabs.resultLine(p.cwd, NAME, o).line, `BLOCKED ${NAME}: x`);
  assert.equal(tabs.resultLine(p.cwd, NAME).line, `BLOCKED ${NAME}: x`);
  fs.rmSync(lead);
  assert.equal(tabs.resultLine(p.cwd, NAME, o).line, `DONE ${NAME}`);
  assert.equal(tabs.resultLine(p.cwd, NAME), null, 'without an outbox only .claude/ghorc-out is read');
});

test('profile on: GONE names the outbox report; profile off reads and names .claude/ghorc-out only', () => {
  const on = project();
  const live = { GHORC_CAPACITY_HC_JSON: hcl([]) };
  fs.writeFileSync(tabs.stateFile(on.sid), JSON.stringify({ workers: { [NAME]: { firstSeen: ago(30), status: 'idle', statusSince: ago(5), notified: false, worked: true } } }));
  const gone = ctxOf(mon(on, 'UserPromptSubmit', live));
  assert.ok(gone.includes(`Read its report file (${path.resolve(profile.outboxDir(on.cwd), `${NAME}.md`)}) if there is one`), gone);
  // a delivered result in the outbox is not GONE
  put(outboxFile(on), `DONE ${NAME}`);
  fs.writeFileSync(tabs.stateFile(on.sid), JSON.stringify({ workers: { [NAME]: { firstSeen: ago(30), status: 'idle', statusSince: ago(5), notified: false, worked: true } } }));
  assert.equal(mon(on, 'UserPromptSubmit', live).out, '');
  // key absent: the outbox file is ignored, the text names ghorc-out
  const off = fs.realpathSync.native(tmpProject({ tabs: {} }));
  const q = { cwd: off, sid: sidOf(), bin: BIN };
  put(path.join(profile.outboxDir(q.cwd), `${NAME}.md`), `DONE ${NAME}`);
  seed(q);
  const text = ctxOf(mon(q, 'UserPromptSubmit'));
  assert.match(text, /tabs NORESULT/);
  assert.ok(text.includes(`Expected report: ${path.resolve(q.cwd, '.claude', 'ghorc-out', `${NAME}.md`)}.`), text);
});

// ---- the task send of a profiled start ----

test('profile on: a profiled start whose last word is the prompt is recorded as a task send, one without is not', () => {
  const p = ready();
  const tasked = () => {
    try {
      return JSON.parse(fs.readFileSync(tabs.stateFile(p.sid), 'utf8')).tasked || {};
    } catch {
      return {};
    }
  };
  allowed(pre(p, hc(p, { prompt: '' })));
  assert.deepEqual(tasked(), {}, 'no prompt: no task send');
  allowed(pre(p, hc(p)));
  assert.equal(typeof tasked()['a-implementer'], 'number', 'a prompt: a task send');
  // the option lists of claudeHasPrompt (profile key absent): --tools, --add-dir, --mcp-config, --allowedTools are variadic and swallow what follows; --plugin-dir and --settings take one word
  const plain = fs.realpathSync.native(tmpProject({ tabs: {}, worker: { permissionArgs: ['--permission-mode', 'bypassPermissions'] } }));
  const r = { cwd: plain, sid: sidOf() };
  const send = (name, tail) => {
    runScript('tabs-guard.cjs', { hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: r.sid, cwd: r.cwd, tool_input: { command: `hc run --bg --name ${name} --cwd . ${ENV} GHORC_ROLE=worker ${CLAUDE} -n ${name} --model sonnet --effort medium --permission-mode bypassPermissions ${tail}` } }, { cwd: r.cwd, env: penv(r) });
    try {
      return typeof JSON.parse(fs.readFileSync(tabs.stateFile(r.sid), 'utf8')).tasked[name] === 'number';
    } catch {
      return false;
    }
  };
  assert.equal(send('a-implementer', '--plugin-dir /x "task"'), true);
  assert.equal(send('e-implementer', '--settings /x "task"'), true);
  assert.equal(send('f-implementer', '--add-dir /x "task"'), false, '--add-dir is variadic');
  assert.equal(send('g-implementer', '--add-dir /x --verbose "task"'), true);
  assert.equal(send('b-implementer', '--tools Read,Edit "task"'), false, '--tools is variadic: the word after it is not the prompt');
  assert.equal(send('c-implementer', '--tools Read,Edit --verbose "task"'), true);
  assert.equal(send('d-implementer', '--plugin-dir /x --mcp-config /y'), false);
});

// ---- my own: forms in which a profiled start could slip through or a correct one be refused ----

test('profile on: the profile words inside the quoted task prompt are text, not arguments', () => {
  const p = ready();
  for (const quoted of [`"${p.w.claude}"`, `'${p.w.claude}'`, `"do it ${p.w.claude}"`]) {
    const r = pre(p, hc(p, { claude: '', prompt: quoted }));
    assert.ok(denied(r), quoted);
    assert.match(reasonOf(r), /the profile words are missing or out of order/, quoted);
  }
  // every profile word quoted on its own decodes to the same argv, so it is the run (the decoded reading is judged, see Deviations)
  const q = p.w.claude.split(' ').map((w) => `"${w}"`).join(' ');
  allowed(pre(p, hc(p, { claude: q })));
  // a quoted forbidden option is read as it is decoded, not blanked
  const hidden = pre(p, hc(p, { claude: `"--dangerously-skip-permissions" ${p.w.claude}` }));
  assert.ok(denied(hidden));
  assert.match(reasonOf(hidden), /--dangerously-skip-permissions is not allowed/);
});

test('profile on: the words after the prompt are still one run of arguments', () => {
  const p = ready();
  // claude reads options behind a positional word too: the run is there, nothing else is wrong
  allowed(pre(p, hc(p, { claude: '', prompt: `${TASK(p, 'a-implementer')} ${p.w.claude}` })));
  // but a prompt that eats the --tools words (a prompt word right behind --tools) is not the run
  const t = p.w.claude.split(' ');
  const at = t.indexOf('--tools');
  const eaten = [...t.slice(0, at + 2), '"x"', ...t.slice(at + 2)].join(' ');
  assert.ok(denied(pre(p, hc(p, { claude: eaten }))));
});

test('profile on: --settings=<S> is not the profile word --settings <S>', () => {
  const p = ready();
  const eq = p.w.claude.replace(/--settings (\S+)/, '--settings=$1');
  const r = pre(p, hc(p, { claude: eq }));
  assert.ok(denied(r));
  assert.match(reasonOf(r), /the profile words are missing or out of order/);
  assert.equal(/appears more than once/.test(reasonOf(r)), false);
  // the corrected form is the exact run, once
  const fixed = /Corrected form: (.*)/.exec(reasonOf(r))[1];
  assert.equal(fixed.split('--settings').length, 2, fixed);
  allowed(pre(p, fixed), fixed);
});

test('profile on: a second claude start in the same command is judged on its own', () => {
  const p = ready();
  const good = hc(p, { name: 'a-implementer' });
  const bare = hc(p, { name: 'b-scout', claude: '' });
  for (const sep of [' ; ', ' && ', '\n']) {
    const r = pre(p, `${good}${sep}${bare}`);
    assert.ok(denied(r), JSON.stringify(sep));
    assert.match(reasonOf(r), /the profile words are missing or out of order/);
    assert.equal((reasonOf(r).match(/^hc run:$/gm) || []).length, 1, 'only the second start is named');
  }
  allowed(pre(p, `${good} ; ${hc(p, { name: 'b-scout' })}`));
  // with another start in front the first one is still checked
  assert.ok(denied(pre(p, `${bare} ; ${good}`)));
});

test('profile on: the PowerShell tool judges the same hc line the same way', () => {
  const p = ready();
  const bare = hc(p, { claude: '' });
  const noUnset = hc(p, { env: `${ENV} GHORC_ROLE=worker` });
  for (const line of [bare, noUnset, hc(p, { claude: `--dangerously-skip-permissions ${p.w.claude}` })]) {
    const b = pre(p, line, { tool: 'Bash' });
    const w = pre(p, line, { tool: 'PowerShell' });
    assert.ok(denied(b) && denied(w), line);
    const text = (r) => reasonOf(r).replace(/Corrected form: .*/, '');
    assert.equal(text(b), text(w), line);
  }
  allowed(pre(p, hc(p), { tool: 'PowerShell' }));
});

test('profile on: env -i with and without the set words', () => {
  const p = ready({ envScrub: true });
  const set = 'GHORC_ROLE=worker CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1';
  allowed(pre(p, hc(p, { env: `${ENV} -i ${set}` })));
  allowed(pre(p, hc(p, { env: `${ENV} -i ${set}` }), { tool: 'PowerShell' }));
  for (const env of [`${ENV} -i`, `${ENV} -i GHORC_ROLE=worker`, `${ENV} -i CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, `${ENV} -i PATH=/usr/bin`]) {
    assert.ok(denied(pre(p, hc(p, { env }))), env);
  }
  // -i in front clears what stands before it, so a set word before -i does not count
  assert.ok(denied(pre(p, hc(p, { env: `${ENV} ${set} -i` }))));
  // -i does not excuse an assignment of a dropped name
  assert.match(reasonOf(pre(p, hc(p, { env: `${ENV} -i ${set} GH_TOKEN=abc` }))), /GH_TOKEN must be removed/);
});

test('profile on: on Windows the case of a variable name does not hide an assignment or an unset', { skip: !WIN }, () => {
  const p = ready();
  // a dropped name written in another case is the same variable on Windows: -u gh_token removes GH_TOKEN
  allowed(pre(p, hc(p, { env: `${ENV} -u gh_token -u Github_Token -u GH_ENTERPRISE_token -u github_enterprise_TOKEN GHORC_ROLE=worker` })));
  // and an assignment in another case is an assignment of it
  for (const env of [`${ENV} ${p.w.hcEnv} gh_token=abc`, `${ENV} ${p.w.hcEnv} Github_Token=`]) {
    assert.match(reasonOf(pre(p, hc(p, { env }))), /must be removed from the worker's environment/, env);
  }
  // a set word in another case is another word: D-4 names the profile's word
  assert.match(reasonOf(pre(p, hc(p, { env: `${ENV} ${without(p.w.hcEnv, 'GHORC_ROLE=worker')} ghorc_role=worker` }))), /GHORC_ROLE=worker is missing in front of claude/);
});

test('profile on: on Linux the case of a variable name matters', { skip: WIN }, () => {
  const p = ready();
  assert.match(reasonOf(pre(p, hc(p, { env: `${ENV} -u gh_token -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u GITHUB_ENTERPRISE_TOKEN GHORC_ROLE=worker` }))), /GH_TOKEN must be removed/);
  allowed(pre(p, hc(p, { env: `${ENV} ${p.w.hcEnv} gh_token=abc` })));
});

test('profile on: a start of the profile with a lead name, a long-lived name or a name that is no name', () => {
  const p = ready();
  // a lead start and a long-lived one carry no profile (the 0.11.5 rules judge them)
  allowed(pre(p, `hc run --bg --name lead-x --cwd . ${ENV} GHORC_ROLE=lead ${CLAUDE} -n lead-x --model opus --effort medium "task"`));
  allowed(pre(p, `hc run --bg --outlive-parent --name a-runner --cwd . ${ENV} GHORC_ROLE=worker ${CLAUDE} -n a-runner --model sonnet --effort medium "task"`));
  // an invalid name is denied for the name and still for the missing words
  const bad = pre(p, hc(p, { name: 'Bad_Name', claude: '' }));
  assert.ok(denied(bad));
  assert.match(reasonOf(bad), /--name "Bad_Name" is not allowed/);
  assert.match(reasonOf(bad), /the profile words are missing/);
  // a name that is a variable cannot be classified: worker rules apply
  assert.match(reasonOf(pre(p, hc(p, { name: '$NAME', claude: '' }))), /the profile words are missing/);
});

test('profile on: a start with --name left out is denied for the name and the words', () => {
  const p = ready();
  const r = pre(p, `hc run --bg --cwd . ${ENV} ${p.w.hcEnv} ${CLAUDE} --model sonnet --effort medium "task"`);
  assert.ok(denied(r));
  assert.match(reasonOf(r), /--name is missing/);
  assert.match(reasonOf(r), /the profile words are missing/);
});

test('profile on: another program behind env is not a claude start and stays as it is', () => {
  const p = ready();
  allowed(pre(p, `hc run --bg --name a-implementer --cwd . ${ENV} -i node build.js`));
  allowed(pre(p, `hc run --bg --name a-implementer --cwd . ${ENV} ${p.w.hcEnv} node build.js`));
  // claude behind a runner program is still refused by the 0.11.5 rule, profile or not
  assert.match(reasonOf(pre(p, `hc run --bg --name a-implementer --cwd . ${ENV} ${p.w.hcEnv} nohup ${CLAUDE} ${p.w.claude}`)), /claude behind nohup cannot be checked/);
});

test('parseHc records the unset names, -i and every assignment', () => {
  const p = tabs.parseSegment(`hc run --bg --name a-implementer --cwd . env GH_TOKEN=x -u A --unset=B --unset C -i D=1 claude --model sonnet`);
  assert.deepEqual(p.unsets, ['A', 'B', 'C']);
  assert.equal(p.cleared, true);
  assert.deepEqual(p.allAssigns.map((a) => a.t), ['GH_TOKEN=x', 'D=1']);
  assert.deepEqual(p.assigns.map((a) => a.t), ['D=1'], 'the assignments after -i and the unsets are the ones in force');
  const q = tabs.parseSegment('hc run --name a-implementer env -u A claude');
  assert.deepEqual(q.unsets, ['A']);
  assert.equal(q.cleared, false);
  for (const flag of ['-', '--ignore-environment']) assert.equal(tabs.parseSegment(`hc run --name x env ${flag} claude`).cleared, true, flag);
  assert.equal(tabs.settings({ isolation: { workerProfile: true } }).profile, true);
  assert.equal(tabs.settings({ isolation: { workerProfile: 'true' } }).profile, false);
  assert.equal(tabs.settings({}).profile, false);
});
