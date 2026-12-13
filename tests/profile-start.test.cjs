'use strict';
// Tabs guard, worker profile (isolation.workerProfile): a worker start must carry the profile words that scripts/worker-profile.cjs
// prints, the environment words and a passed pre-start check; reports are also read from the outbox. The start lines are built from
// the real output of `worker-profile.cjs --args`, so these tests break when the words change. The pre-start check runs against the
// fake claude (tests/fake-claude.cjs); no test starts a real claude.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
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

// GHORC_DECISION_MS: the 6 s decision time is not what these tests measure (the deadline tests unset it); a full run keeps the machine busy.
// A value above 6000 counts only with GHORC_TEST set (d9, N-8), the seam that marks a test run.
const penv = (p, env = {}) => ({ CLAUDE_PROJECT_DIR: p.cwd, GHORC_CLAUDE_BIN: p.bin, GHORC_CAPACITY_HERDR_JSON: NONE, GHORC_CAPACITY_HC_JSON: hcl([]), HERDR_WORKSPACE_ID: 'w1', GHORC_DECISION_MS: '60000', GHORC_TEST: '1', ...env });
const pre = (p, command, { tool = 'Bash', env = {} } = {}) =>
  runScript('tabs-guard.cjs', { hook_event_name: 'PreToolUse', tool_name: tool, session_id: p.sid, cwd: p.cwd, tool_input: { command } }, { cwd: p.cwd, env: penv(p, env) });
const reasonOf = (r) => JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason;
const denied = (r) => {
  assert.equal(r.code, 0, `hook exit ${r.code}, stdout: ${r.out}, stderr: ${r.err}`);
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
    has('prog') ? o.prog : CLAUDE,
    `-n ${name} --model sonnet --effort medium`,
    has('claude') ? o.claude : p.w.claude,
    has('prompt') ? o.prompt : TASK(p, name),
  ]
    .filter((x) => x !== '')
    .join(' ');
}
const WS = '--workspace $HERDR_WORKSPACE_ID --no-focus';
// rows in the shape of the real `herdr tab list` / `herdr pane list` (a fresh plain shell pane has no agent keys); the seams
// GHORC_HERDR_TABS_JSON / GHORC_HERDR_PANES_JSON carry the text of the two answers
const tabRow = (label, tab = 'w1:t1', ws = 'w1', extra = {}) => ({ agent_status: 'unknown', focused: false, label, number: 1, pane_count: 1, tab_id: tab, workspace_id: ws, ...extra });
const paneRow = (pane = 'w1:p1', tab = 'w1:t1', ws = 'w1', extra = {}) => ({
  agent_status: 'unknown',
  cwd: '/x',
  focused: false,
  pane_id: pane,
  revision: 0,
  scroll: { max_offset_from_bottom: 0, offset_from_bottom: 0, viewport_rows: 24 },
  tab_id: tab,
  terminal_id: 'term-1',
  workspace_id: ws,
  ...extra,
});
const tabsText = (rows) => JSON.stringify({ id: 'cli:tab:list', result: { tabs: rows } });
const panesText = (rows) => JSON.stringify({ id: 'cli:pane:list', result: { panes: rows } });
// the environment of a hook run: the tab list and the pane list as the two seams carry them (text as is, or rows)
const viewEnv = (tabRows, paneRows) => ({
  GHORC_HERDR_TABS_JSON: typeof tabRows === 'string' ? tabRows : tabsText(tabRows),
  GHORC_HERDR_PANES_JSON: typeof paneRows === 'string' ? paneRows : panesText(paneRows),
});
// the usual good view: the tab labelled `name` and its pane w1:p1
const goodView = (name = 'a-implementer') => viewEnv([tabRow(name)], [paneRow()]);
const tabCreate = (p, label, env = p.w.herdrEnv) => `herdr tab create ${WS} --label ${label} --cwd . ${env}`.trim();
const agentStart = (p, name, claude = p.w.claude) => `herdr agent start ${name} --kind claude --pane w1:p1 -- -n ${name} --model sonnet --effort medium ${claude}`.trim();
// the printed hc environment words: the dropped names (each behind -u) and the set words (NAME=value)
const unsetOf = (p) => {
  const t = p.w.hcEnv.split(' ');
  return t.flatMap((x, k) => (t[k - 1] === '-u' ? [x] : []));
};
const setOf = (p) => p.w.hcEnv.split(' ').filter((x, k, t) => x !== '-u' && t[k - 1] !== '-u');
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
  // the shape comes from the printed words, nothing about their values is typed here: one -u per dropped name, the set words, every
  // profile option once, the tool list of the config
  assert.deepEqual(unsetOf(p), DROP);
  assert.ok(setOf(p).includes('GHORC_ROLE=worker'));
  const cw = p.w.claude.split(' ');
  for (const o of profile.SINGLE_WITH_PROFILE) assert.equal(cw.filter((x) => x === o).length, 1, o);
  assert.equal(cw[cw.indexOf('--tools') + 1], ISO.workerTools.join(','));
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
  assert.ok(why.includes(p.w.claude), why);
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
  const tools = p.w.claude.replace(ISO.workerTools.join(','), `${ISO.workerTools.join(',')},WebFetch`);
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
  // every profile option: a second copy of it (its words as printed) and the `--x=y` form
  const cwords = p.w.claude.split(' ');
  for (const opt of profile.SINGLE_WITH_PROFILE) {
    const at = cwords.indexOf(opt);
    let end = at + 1;
    while (end < cwords.length && !cwords[end].startsWith('--')) end++;
    assert.match(reasonOf(pre(p, hc(p, { claude: `${p.w.claude} ${cwords.slice(at, end).join(' ')}` }))), d3(opt), `a copy of ${opt}`);
    assert.match(reasonOf(pre(p, hc(p, { claude: `${p.w.claude} ${opt}=x` }))), d3(opt), `${opt}=x`);
  }
  // -n, --model, --effort stay allowed, also in the = form
  allowed(pre(p, hc(p, { claude: p.w.claude }).replace('-n a-implementer --model sonnet --effort medium', '--name=a-implementer --model=sonnet --effort=medium')));
});

// ---- the environment words ----

test('profile on: hc environment words (envScrub false: the default)', () => {
  const p = ready();
  const set = 'GHORC_ROLE=worker';
  const sets = setOf(p).join(' '); // every printed set word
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
  allowed(pre(p, hc(p, { env: `${ENV} -i ${sets}` })));
  allowed(pre(p, hc(p, { env: `${ENV} --ignore-environment ${sets}` })));
  allowed(pre(p, hc(p, { env: `${ENV} - ${sets}` })));
  assert.ok(denied(pre(p, hc(p, { env: `${ENV} -i` }))));
  assert.match(reasonOf(pre(p, hc(p, { env: `${ENV} -i PATH=/usr/bin` }))), /GHORC_ROLE=worker is missing/);
  // no env at all
  const bare = pre(p, hc(p, { env: '' }));
  assert.ok(denied(bare));
  assert.match(reasonOf(bare), /GHORC_ROLE=worker is missing in front of claude/);
  assert.match(reasonOf(bare), /GH_TOKEN must be removed/);
  allowed(pre(p, /Corrected form: (.*)/.exec(reasonOf(bare))[1]));
  // --unset NAME and --unset=NAME are read like -u NAME
  allowed(pre(p, hc(p, { env: `${ENV} --unset GH_TOKEN --unset=GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u GITHUB_ENTERPRISE_TOKEN ${sets}` })));
  // the scrub word is not asked for while isolation.envScrub is false (and a word the profile does not set is D-11, see below)
  allowed(pre(p, hc(p, { env: `${ENV} ${p.w.hcEnv}` })));
});

test('profile on: hc environment words (envScrub true)', () => {
  const p = ready({ envScrub: true });
  const scrub = 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1';
  assert.ok(setOf(p).includes(scrub), p.w.hcEnv);
  allowed(pre(p, hc(p)));
  const noScrub = pre(p, hc(p, { env: `${ENV} ${without(p.w.hcEnv, scrub)}` }));
  assert.ok(denied(noScrub));
  assert.ok(reasonOf(noScrub).includes(`worker profile: ${scrub} is missing in front of claude (env ${scrub} claude ...).`), reasonOf(noScrub));
  allowed(pre(p, /Corrected form: (.*)/.exec(reasonOf(noScrub))[1]));
  const noUnset = pre(p, hc(p, { env: `${ENV} ${without(p.w.hcEnv, '-u GH_TOKEN')}` }));
  assert.match(reasonOf(noUnset), /GH_TOKEN must be removed/);
  // env -i with both set words
  allowed(pre(p, hc(p, { env: `${ENV} -i ${setOf(p).join(' ')}` })));
  assert.match(reasonOf(pre(p, hc(p, { env: `${ENV} -i ${setOf(p).filter((x) => x !== scrub).join(' ')}` }))), new RegExp(`${scrub} is missing`));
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
  // agent start (the tab above was created and recorded, and the list shows its pane): the words, or D-1; a lead start has no check
  const env = goodView();
  allowed(pre(p, agentStart(p, 'a-implementer'), { env }));
  const noWords = pre(p, agentStart(p, 'a-implementer', ''), { env });
  assert.ok(denied(noWords));
  assert.match(reasonOf(noWords), /the profile words are missing or out of order/);
  allowed(pre(p, /Corrected form: (.*)/.exec(reasonOf(noWords))[1], { env }));
  // a lead start has no profile check; since d9 (N-3) it does not go into the pane of a recorded worker's tab (D-9), but into its own tab's pane
  const ownView = viewEnv([tabRow('a-implementer'), tabRow('lead-x', 'w1:t2'), tabRow('a-runner', 'w1:t3')], [paneRow(), paneRow('w1:p2', 'w1:t2'), paneRow('w1:p3', 'w1:t3')]);
  allowed(pre(p, 'herdr agent start lead-x --kind claude --pane w1:p2 -- -n lead-x --model opus --effort medium', { env: ownView }));
  allowed(pre(p, 'herdr agent start a-runner --kind claude --pane w1:p3 -- -n a-runner --model sonnet --effort medium', { env: ownView }));
  for (const line of ['herdr agent start lead-x --kind claude --pane w1:p1 -- -n lead-x --model opus --effort medium', 'herdr agent start a-runner --kind claude --pane w1:p1 -- -n a-runner --model sonnet --effort medium']) {
    const r = pre(p, line, { env: ownView });
    assert.ok(denied(r), line);
    assert.ok(reasonOf(r).includes(d9(p, /agent start (\S+)/.exec(line)[1])), reasonOf(r));
  }
  assert.match(reasonOf(pre(p, agentStart(p, 'a-implementer', `${p.w.claude} --dangerously-skip-permissions`), { env })), /--dangerously-skip-permissions is not allowed/);
  assert.match(reasonOf(pre(p, agentStart(p, 'a-implementer', `${p.w.claude} --permission-mode=bypassPermissions`), { env })), /--permission-mode appears more than once/);
});

// ---- D-9: a worker starts in the pane of a tab that this lead created with the profile's environment words ----

const recorded = (p) => {
  try {
    return JSON.parse(fs.readFileSync(tabs.stateFile(p.sid), 'utf8')).profTabs || {};
  } catch {
    return {};
  }
};
const d9 = (p, n) => `worker profile: ${n} has no tab that this lead created with the profile's environment words; create it first (herdr tab create ... --label ${n} with the words of node "${profile.pluginRoot()}/scripts/worker-profile.cjs" --args), then start the worker in that tab's pane.`;

test('profile on: herdr agent start needs a recorded profiled tab create of its label (D-9)', () => {
  const p = ready();
  const env = goodView();
  const isD9 = (r, n = 'a-implementer') => {
    assert.ok(denied(r), r.out);
    assert.ok(reasonOf(r).includes(d9(p, n)), reasonOf(r));
  };
  // no record yet
  isD9(pre(p, agentStart(p, 'a-implementer'), { env }));
  // a tab create that is denied leaves no record
  assert.ok(denied(pre(p, tabCreate(p, 'a-implementer', ''))));
  assert.deepEqual(recorded(p), {});
  isD9(pre(p, agentStart(p, 'a-implementer'), { env }));
  // a record for another label does not count
  allowed(pre(p, tabCreate(p, 'b-scout')));
  assert.deepEqual(Object.keys(recorded(p)), ['b-scout']);
  isD9(pre(p, agentStart(p, 'a-implementer'), { env }));
  // an allowed tab create of the label: recorded, and the start is allowed
  allowed(pre(p, tabCreate(p, 'a-implementer')));
  assert.equal(typeof recorded(p)['a-implementer'], 'number');
  assert.deepEqual(Object.keys(recorded(p)).sort(), ['a-implementer', 'b-scout']);
  allowed(pre(p, agentStart(p, 'a-implementer'), { env }));
  // a lead tab and a long-lived tab are not recorded
  allowed(pre(p, tabCreate(p, 'lead-y', '--env GHORC_ROLE=lead')));
  allowed(pre(p, tabCreate(p, 'a-runner', '--env GHORC_ROLE=worker')));
  assert.deepEqual(Object.keys(recorded(p)).sort(), ['a-implementer', 'b-scout']);
  // the record survives the monitor events (UserPromptSubmit rewrites the state)
  mon(p, 'UserPromptSubmit', { GHORC_CAPACITY_HC_JSON: hcl([]) });
  assert.equal(typeof recorded(p)['a-implementer'], 'number');
  // another session of the same project has its own records
  const other = { ...p, sid: sidOf() };
  isD9(pre(other, agentStart(p, 'a-implementer'), { env }));
});

test('profile on: D-9 fails closed (no --pane, a variable --pane, unreadable lists, a pane or tab not listed, another tab, an unresolved name)', () => {
  const p = ready();
  allowed(pre(p, tabCreate(p, 'a-implementer')));
  const good = goodView();
  const isD9 = (r, n = 'a-implementer') => {
    assert.ok(denied(r), r.out);
    assert.ok(reasonOf(r).includes(d9(p, n)), reasonOf(r));
  };
  allowed(pre(p, agentStart(p, 'a-implementer'), { env: good }));
  // --pane missing
  isD9(pre(p, agentStart(p, 'a-implementer').replace(' --pane w1:p1', ''), { env: good }));
  // --pane with a variable or a quoted-away value is not a literal the guard can match
  isD9(pre(p, agentStart(p, 'a-implementer').replace('--pane w1:p1', '--pane $PANE'), { env: good }));
  isD9(pre(p, agentStart(p, 'a-implementer').replace('--pane w1:p1', '--pane $(herdr x)'), { env: good }));
  // a list is not readable: not JSON, an error object, an empty answer, no array under result (either list, the other one fine)
  const errObj = JSON.stringify({ id: 'x', error: { code: 'boom' } });
  const noArr = JSON.stringify({ result: {} });
  for (const bad of ['garbage', errObj, '', noArr, '[]']) {
    isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv(bad, [paneRow()]) }));
    isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([tabRow('a-implementer')], bad) }));
    isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv(bad, bad) }));
  }
  // the lists are readable but show no pane / no tab (empty lists, another pane id, a pane id that differs by case)
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([], []) }));
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([tabRow('a-implementer')], []) }));
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([], [paneRow()]) }));
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([tabRow('a-implementer')], [paneRow('w1:p9')]) }));
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([tabRow('a-implementer')], [paneRow('W1:P1')]) }));
  // the pane is in another tab: the tab of another label, or the tab of the label is a different tab
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([tabRow('b-scout')], [paneRow()]) }));
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([tabRow('b-scout', 'w1:t1'), tabRow('a-implementer', 'w1:t2')], [paneRow('w1:p1', 'w1:t1')]) }));
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([tabRow('a-implementer', 'w1:t2')], [paneRow('w1:p1', 'w1:t1')]) }));
  // the label compares exactly (no case folding, no trimming)
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([tabRow('A-Implementer')], [paneRow()]) }));
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([tabRow('a-implementer ')], [paneRow()]) }));
  // two tabs with the label (same workspace): not exactly one
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([tabRow('a-implementer', 'w1:t1'), tabRow('a-implementer', 'w1:t2')], [paneRow('w1:p1', 'w1:t1')]) }));
  // two rows for the pane
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([tabRow('a-implementer')], [paneRow(), paneRow()]) }));
  // a tab row with no tab_id, a pane row with no tab_id
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([tabRow('a-implementer', undefined, 'w1', { tab_id: undefined })], [paneRow('w1:p1', undefined, 'w1', { tab_id: undefined })]) }));
  // the pane and its tab of another workspace (the own workspace is w1)
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([tabRow('a-implementer', 'w2:t1', 'w2')], [paneRow('w1:p1', 'w2:t1', 'w2')]) }));
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([tabRow('a-implementer', 'w2:t1', 'w2')], [paneRow('w1:p1', 'w1:t1', 'w1')]) }));
  // the same label in another workspace does not matter: the tab of the own workspace is the one (both real lists hold every workspace)
  allowed(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([tabRow('a-implementer', 'w2:t1', 'w2'), tabRow('a-implementer'), tabRow('x', 'w3:t1', 'w3')], [paneRow('w2:p1', 'w2:t1', 'w2'), paneRow(), paneRow('w3:p1', 'w3:t1', 'w3')]) }));
  // the workspace id compares without case
  allowed(pre(p, agentStart(p, 'a-implementer'), { env: viewEnv([tabRow('a-implementer', 'W1:T1', 'W1')], [paneRow('w1:p1', 'W1:T1', 'W1')]) }));
  // a seam is taken as the answer: no process is started for either list (the herdr binary of this run would leave a marker file)
  const marker = path.join(p.cwd, 'herdr-was-run.txt');
  const spy = path.join(p.cwd, 'spy-herdr.cjs');
  fs.writeFileSync(spy, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' ') + '\\n', { flag: 'a' });`);
  const spyEnv = { GHORC_HERDR_BIN: JSON.stringify([process.execPath, spy]) };
  allowed(pre(p, agentStart(p, 'a-implementer'), { env: { ...good, ...spyEnv } }));
  assert.equal(fs.existsSync(marker), false, 'a seam is set for both lists: no process');
  // one seam only: the other list is read by the process (the tab list seam set, the pane list asked from the binary)
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: { GHORC_HERDR_TABS_JSON: tabsText([tabRow('a-implementer')]), ...spyEnv } }));
  assert.match(fs.readFileSync(marker, 'utf8'), /^pane list$/m);
  assert.doesNotMatch(fs.readFileSync(marker, 'utf8'), /tab list/);
  // a name the guard cannot resolve (a variable, missing): D-9 with the word as written
  const noName = pre(p, 'herdr agent start --kind claude --pane w1:p1 -- ' + p.w.claude, { env: good });
  assert.ok(denied(noName));
  assert.ok(reasonOf(noName).includes(d9(p, '<name>')), reasonOf(noName));
  const varName = pre(p, agentStart(p, '$NAME'), { env: good });
  assert.ok(denied(varName));
  assert.ok(reasonOf(varName).includes(d9(p, '$NAME')), reasonOf(varName));
  // an invalid name is refused for the name and for D-9
  const badName = pre(p, agentStart(p, 'Bad_Name'), { env: goodView('Bad_Name') });
  assert.ok(denied(badName));
  assert.match(reasonOf(badName), /agent name "Bad_Name" is not allowed|Bad_Name/);
  assert.ok(reasonOf(badName).includes('has no tab that this lead created'), reasonOf(badName));
  // an old record is not trusted: the guard keeps 24 hours
  const st = JSON.parse(fs.readFileSync(tabs.stateFile(p.sid), 'utf8'));
  st.profTabs['a-implementer'] = Date.now() - 25 * 3600 * 1000;
  fs.writeFileSync(tabs.stateFile(p.sid), JSON.stringify(st));
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: good }));
  // a fresh record again; the lists now come from processes: a missing program, a failing one, one that does not answer in time
  st.profTabs['a-implementer'] = Date.now();
  fs.writeFileSync(tabs.stateFile(p.sid), JSON.stringify(st));
  allowed(pre(p, agentStart(p, 'a-implementer'), { env: good }));
  const prog = (name, code) => {
    const f = path.join(p.cwd, name);
    fs.writeFileSync(f, code);
    return { GHORC_HERDR_BIN: JSON.stringify([process.execPath, f]) };
  };
  const ans = (rows, kind) => JSON.stringify(kind === 'tab' ? { id: 'cli:tab:list', result: { tabs: rows } } : { id: 'cli:pane:list', result: { panes: rows } });
  const okProg = prog('ok-herdr.cjs', `process.stdout.write(process.argv[2] === 'tab' ? ${JSON.stringify(ans([tabRow('a-implementer')], 'tab'))} : ${JSON.stringify(ans([paneRow()], 'pane'))});`);
  // the same lists from a process (no seam): allowed, and the process was asked `tab list` and `pane list`
  allowed(pre(p, agentStart(p, 'a-implementer'), { env: okProg }));
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: { GHORC_HERDR_BIN: JSON.stringify([path.join(p.cwd, 'no-such-herdr-binary')]) } }));
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: prog('fail-herdr.cjs', 'process.stderr.write("boom"); process.exit(3);') }));
  isD9(pre(p, agentStart(p, 'a-implementer'), { env: { ...prog('slow-herdr.cjs', 'setTimeout(() => {}, 20000);'), GHORC_TOOL_TIMEOUT_MS: '300' } }));
  // the hc backend has no herdr lists (no herdr program at all)
  const hcOnly = pre(p, agentStart(p, 'a-implementer'), { env: { GHORC_CAPACITY_HERDR_JSON: '', HERDR_WORKSPACE_ID: '', GHORC_CAPACITY_HC_JSON: hcl([]), GHORC_HERDR_BIN: JSON.stringify([path.join(p.cwd, 'no-such-herdr-binary')]) } });
  assert.ok(denied(hcOnly));
});

test('profile off: no list is read for an agent start (no process)', () => {
  const cwd = fs.realpathSync.native(tmpProject({ tabs: {}, worker: { permissionArgs: [] } }));
  const p = { cwd, sid: sidOf(), bin: BIN };
  const marker = path.join(cwd, 'herdr-was-run.txt');
  const spy = path.join(cwd, 'spy-herdr.cjs');
  fs.writeFileSync(spy, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' ') + '\\n', { flag: 'a' });`);
  allowed(pre(p, 'herdr agent start a-implementer --kind claude --pane w1:p1 -- -n a-implementer --model sonnet --effort medium', { env: { GHORC_HERDR_BIN: JSON.stringify([process.execPath, spy]) } }));
  assert.equal(fs.existsSync(marker), false);
});

test('profile off: no tab record is written and no agent start needs one', () => {
  for (const iso of [undefined, { workerProfile: false }]) {
    const cwd = fs.realpathSync.native(tmpProject({ tabs: {}, ...(iso ? { isolation: iso } : {}), worker: { permissionArgs: [] } }));
    const p = { cwd, sid: sidOf(), bin: BIN };
    allowed(pre(p, `herdr tab create --label a-implementer --cwd . --env GHORC_ROLE=worker ${WS}`));
    assert.deepEqual(recorded(p), {}, JSON.stringify(iso));
    allowed(pre(p, 'herdr agent start a-implementer --kind claude --pane w1:p1 -- -n a-implementer --model sonnet --effort medium'), JSON.stringify(iso));
  }
});

// ---- D-8: a variable or a substitution in a worker start ----

const d8 = (w) => `worker profile: ${w} is a variable or substitution in a worker start; while isolation.workerProfile is on the guard must see every word as it will run. Write the value out.`;

test('profile on: a variable or substitution among the claude arguments or the environment words is denied (D-8)', () => {
  const p = ready();
  const env = goodView();
  const cases = [
    ['a variable among the claude arguments (hole 1)', { claude: `${p.w.claude} $EXTRA` }, '$EXTRA'],
    ['a variable among the environment words (hole 2)', { env: `${ENV} ${p.w.hcEnv} $ENVX` }, '$ENVX'],
    ['${NAME}', { claude: `${p.w.claude} --model \${M}` }, '${M}'],
    ['$(...)', { claude: `${p.w.claude} --model $(echo sonnet)` }, '$(echo sonnet)'],
    ['$(...) with nested parentheses', { claude: `${p.w.claude} --model $(echo $(id))` }, '$(echo $(id))'],
    ['a backtick substitution', { claude: `${p.w.claude} --model \`echo sonnet\`` }, '`echo sonnet`'],
    ['a quoted variable', { claude: `${p.w.claude} --model "$M"` }, '$M'],
    ['%NAME%', { claude: `${p.w.claude} --model %M%` }, '%M%'],
    ['a variable inside a word', { env: `${ENV} ${p.w.hcEnv} X=a$Y` }, 'X=a$Y'],
    ['a substitution among the environment words', { env: `${ENV} ${p.w.hcEnv} X=$(pwd)` }, 'X=$(pwd)'],
    ['a variable behind an option that takes a value, no prompt', { claude: `${p.w.claude} --model "$M"`, prompt: '' }, '$M'],
    ['an unquoted variable as the last word (a prompt is quoted)', { prompt: '$TASK' }, '$TASK'],
  ];
  for (const [what, o, word] of cases) {
    for (const tool of ['Bash']) {
      const r = pre(p, hc(p, o), { tool });
      assert.ok(denied(r), what);
      assert.ok(reasonOf(r).includes(d8(word)), `${what}: ${reasonOf(r)}`);
    }
  }
  // PowerShell: $env:NAME, $(...), @splat, %NAME%
  const psCases = [
    ['$env:NAME', { claude: `${p.w.claude} --model $env:M` }, '$env:M'],
    ['$(...)', { claude: `${p.w.claude} --model $(Get-Date)` }, '$(Get-Date)'],
    ['@args', { claude: `${p.w.claude} @args` }, '@args'],
    ['@(...)', { claude: `${p.w.claude} @(1,2)` }, '@(1,2)'],
    ['%NAME%', { claude: `${p.w.claude} --model %M%` }, '%M%'],
    ['an environment word', { env: `${ENV} ${p.w.hcEnv} $env:X` }, '$env:X'],
  ];
  for (const [what, o, word] of psCases) {
    const r = pre(p, hc(p, o), { tool: 'PowerShell' });
    assert.ok(denied(r), `PowerShell ${what}`);
    assert.ok(reasonOf(r).includes(d8(word)), `PowerShell ${what}: ${reasonOf(r)}`);
  }
  // an @ word is no splat in a Bash call, and a backtick is no substitution in PowerShell (an escape)
  allowed(pre(p, hc(p, { claude: `${p.w.claude} --model sonnet@x` })));
  // herdr agent start: the same words (the tab is created first)
  allowed(pre(p, tabCreate(p, 'a-implementer')));
  allowed(pre(p, agentStart(p, 'a-implementer'), { env }));
  for (const extra of ['$EXTRA', '$(id)', '`id`', '%X%']) {
    const r = pre(p, agentStart(p, 'a-implementer', `${p.w.claude} ${extra}`), { env });
    assert.ok(denied(r), extra);
    assert.ok(reasonOf(r).includes(d8(extra)), reasonOf(r));
  }
  // one line of text per word, not per occurrence
  const twice = reasonOf(pre(p, hc(p, { claude: `${p.w.claude} $EXTRA $EXTRA` })));
  assert.equal(twice.split(d8('$EXTRA')).length, 2, twice);
});

test('profile on: a task prompt with a variable or a substitution inside is not judged, and is recorded as a task send', () => {
  const p = ready();
  const tasked = () => {
    try {
      return JSON.parse(fs.readFileSync(tabs.stateFile(p.sid), 'utf8')).tasked || {};
    } catch {
      return {};
    }
  };
  allowed(pre(p, hc(p, { name: 'a-implementer', prompt: '"Read the brief and spend $5 on it"' })));
  assert.equal(typeof tasked()['a-implementer'], 'number');
  allowed(pre(p, hc(p, { name: 'b-scout', prompt: '"today is $(date), user $USER"' })));
  assert.equal(typeof tasked()['b-scout'], 'number');
  allowed(pre(p, hc(p, { name: 'c-scout', prompt: "'cost $5 and `x`'" })));
  assert.equal(typeof tasked()['c-scout'], 'number');
  allowed(pre(p, hc(p, { name: 'd-scout', prompt: '"a %X% b"' })), 'PowerShell');
  assert.equal(typeof tasked()['d-scout'], 'number');
  // the same in PowerShell
  allowed(pre(p, hc(p, { name: 'e-scout', prompt: '"cost $5 $(Get-Date) $env:X @args"' }), { tool: 'PowerShell' }));
  assert.equal(typeof tasked()['e-scout'], 'number');
});

test('profile on: herdr tab create: a variable in any word but the own-workspace value of --workspace is denied (D-8)', () => {
  const p = ready();
  // the documented lines stay allowed: the variable bare, quoted, in braces, and the PowerShell form
  const line = (ws, label = 'a-implementer') => `herdr tab create --workspace ${ws} --no-focus --label ${label} --cwd . ${p.w.herdrEnv}`;
  for (const ws of ['$HERDR_WORKSPACE_ID', '"$HERDR_WORKSPACE_ID"', '${HERDR_WORKSPACE_ID}']) allowed(pre(p, line(ws)), ws);
  allowed(pre(p, line('$env:HERDR_WORKSPACE_ID'), { tool: 'PowerShell' }), 'PowerShell');
  allowed(pre(p, `herdr tab create --workspace=$HERDR_WORKSPACE_ID --no-focus --label a-implementer --cwd . ${p.w.herdrEnv}`));
  // a variable anywhere else
  const bad = [
    ['--env X=$Y', `${tabCreate(p, 'a-implementer')} --env X=$Y`, 'X=$Y'],
    ['--env with a substitution', `${tabCreate(p, 'a-implementer')} --env X=$(id)`, 'X=$(id)'],
    ['--cwd $PWD', `herdr tab create ${WS} --label a-implementer --cwd $PWD ${p.w.herdrEnv}`, '$PWD'],
    ['--cwd backtick', `herdr tab create ${WS} --label a-implementer --cwd \`pwd\` ${p.w.herdrEnv}`, '`pwd`'],
    ['--workspace of another variable', `herdr tab create --workspace $OTHER --no-focus --label a-implementer --cwd . ${p.w.herdrEnv}`, '$OTHER'],
  ];
  for (const [what, cmd, word] of bad) {
    const r = pre(p, cmd);
    assert.ok(denied(r), what);
    assert.ok(reasonOf(r).includes(d8(word)), `${what}: ${reasonOf(r)}`);
  }
  // a substitution before the label cuts what the guard parses of the command: refused by the other rules and the one-line shape
  assert.ok(denied(pre(p, `herdr tab create --workspace $(echo w1) --no-focus --label a-implementer --cwd . ${p.w.herdrEnv}`)));
  // a label that is a variable cannot be told from a lead's: refused on its own by the one-line shape, no profile words are asked
  assert.ok(denied(pre(p, `herdr tab create ${WS} --label $LABEL --cwd . ${p.w.herdrEnv}`)));
  assert.ok(denied(pre(p, `${tabCreate(p, 'a-implementer')} --env X=%Y%`)));
  assert.ok(denied(pre(p, `herdr tab create --workspace $env:OTHER --no-focus --label a-implementer --cwd . ${p.w.herdrEnv}`, { tool: 'PowerShell' })));
  // a lead tab and a long-lived tab are not judged by the profile rules
  allowed(pre(p, tabCreate(p, 'lead-z', '--env GHORC_ROLE=lead')));
});

test('profile off: variables and substitutions in a worker start are not judged', () => {
  for (const iso of [undefined, { workerProfile: false }]) {
    const cwd = fs.realpathSync.native(tmpProject({ tabs: {}, ...(iso ? { isolation: iso } : {}), worker: { permissionArgs: ['--permission-mode', 'bypassPermissions'] } }));
    const p = { cwd, sid: sidOf(), bin: BIN };
    const start = (extra) => `hc run --bg --name a-implementer --cwd . ${ENV} GHORC_ROLE=worker ${CLAUDE} -n a-implementer --model sonnet --effort medium --permission-mode bypassPermissions ${extra} "task"`;
    for (const extra of ['$EXTRA', '--add-dir $(pwd)', '--verbose %X%']) allowed(pre(p, start(extra)), `${JSON.stringify(iso)} ${extra}`);
    allowed(pre(p, `herdr tab create --label a-implementer --cwd . --env GHORC_ROLE=worker ${WS}`));
  }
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
  // two correct starts in one call: the second has a start in front of it (D-13), the first is fine
  const two = pre(p, `${good} ; ${hc(p, { name: 'b-scout' })}`);
  assert.ok(denied(two));
  assert.ok(reasonOf(two).includes('must be the first command of its call (in front of it: hc run --bg --name a-implementer --cwd . '), reasonOf(two));
  assert.equal((reasonOf(two).match(/^hc run:$/gm) || []).length, 1, 'only the second start is named');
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
  const set = setOf(p).join(' '); // every printed set word, the scrub word among them
  allowed(pre(p, hc(p, { env: `${ENV} -i ${set}` })));
  allowed(pre(p, hc(p, { env: `${ENV} -i ${set}` }), { tool: 'PowerShell' }));
  const alone = setOf(p).flatMap((w) => [`${ENV} -i ${w}`, `${ENV} -i ${setOf(p).filter((x) => x !== w).join(' ')}`]); // one word only, and all but one
  for (const env of [`${ENV} -i`, ...alone, `${ENV} -i PATH=/usr/bin`]) {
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
  allowed(pre(p, hc(p, { env: `${ENV} -u gh_token -u Github_Token -u GH_ENTERPRISE_token -u github_enterprise_TOKEN ${setOf(p).join(' ')}` })));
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
  // gh_token=abc is no assignment of GH_TOKEN, but a word the profile does not set: the closed list of D-11 refuses it under its own name
  const other = reasonOf(pre(p, hc(p, { env: `${ENV} ${p.w.hcEnv} gh_token=abc` })));
  assert.match(other, /gh_token is an environment word the profile does not set/);
  assert.doesNotMatch(other, /must be removed/);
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

test('profile on: under a worker name any program but claude (bare word or recorded path) is refused (D-10); a tool tab or a lead tab is judged as before', () => {
  const p = ready();
  const rec = p.bin;
  const refused = (cmd, prog) => {
    const r = pre(p, cmd);
    assert.ok(denied(r), cmd);
    assert.ok(reasonOf(r).includes(d10(prog, rec)), `${prog}: ${reasonOf(r)}`);
  };
  // another program under a worker name (it was allowed before: not a claude start, so no rule ran on it)
  refused(`hc run --bg --name a-implementer --cwd . ${ENV} -i node build.js`, 'node');
  refused(`hc run --bg --name a-implementer --cwd . ${ENV} ${p.w.hcEnv} node build.js`, 'node');
  refused(`hc run --bg --name a-implementer --cwd . node build.js`, 'node');
  // the looks of the program word do not matter: 8.3 short name, stream suffix, a wrapper script, a variable, a quoted odd name
  for (const prog of ['CLAUDE~1.EXE', 'claude.exe::$DATA', './run-claude.sh', 'bash', '$CLAUDE', '"my claude"', 'nohup']) {
    const r = pre(p, `hc run --bg --name a-implementer --cwd . ${ENV} ${p.w.hcEnv} ${prog} ${p.w.claude} "x"`);
    assert.ok(denied(r), prog);
    assert.ok(reasonOf(r).includes(d10(prog.replace(/^"|"$/g, ''), rec)), `${prog}: ${reasonOf(r)}`);
  }
  // an invalid or missing name counts as a worker too
  refused(`hc run --bg --name Bad_Name --cwd . ${ENV} ${p.w.hcEnv} node build.js`, 'node');
  assert.ok(denied(pre(p, `hc run --bg --cwd . node build.js`)));
  // not a worker name: a lead tab and a tool tab (a long-lived name) run what they like, as before
  allowed(pre(p, `hc run --bg --name lead-x --cwd . ${ENV} ${p.w.hcEnv} node build.js`));
  allowed(pre(p, `hc run --bg --outlive-parent --name a-runner --cwd . ${ENV} -i node build.js`));
  allowed(pre(p, `hc run --bg --outlive-parent --name a-full --cwd . node build.js`));
  // claude behind a runner program is still refused by the 0.11.5 rule, profile or not
  assert.match(reasonOf(pre(p, `hc run --bg --name a-implementer --cwd . ${ENV} ${p.w.hcEnv} nohup ${CLAUDE} ${p.w.claude}`)), /claude behind nohup cannot be checked/);
  // the printed start is still allowed; profile off: not judged
  allowed(pre(p, hc(p)));
  const off = fs.realpathSync.native(tmpProject({ tabs: {}, worker: { permissionArgs: [] } }));
  allowed(pre({ cwd: off, sid: sidOf(), bin: BIN }, `hc run --bg --name a-implementer --cwd . ${ENV} -i node build.js`));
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

// ---- D-10: the program of a profiled hc worker start ----

const d10 = (prog, recorded) => `worker profile: ${prog} is not the claude program the pre-start check ran (${recorded}); start the worker with the word claude or with that exact path.`;
// the verdict of the project, re-written for another claude program (a plain file path), so that the guard's start state is ok with
// GHORC_CLAUDE_BIN set to that path: the same fields the canary stores, the key from the profile's own fingerprint
function verdictFor(p, file) {
  fs.writeFileSync(file, 'not a program, the guard only reads the file stat');
  const st = fs.statSync(file);
  const env = { ...process.env, GHORC_CLAUDE_BIN: file };
  const fp = profile.fingerprint(p.cwd, require('../scripts/lib/config.cjs').load(p.cwd), { env });
  assert.equal(fp.claude.id, file);
  fs.writeFileSync(profile.verdictPath(p.cwd), JSON.stringify({ verdict: 'ok', key: fp.key, claude: { id: file, size: st.size, mtimeMs: st.mtimeMs, version: 'test' }, at: new Date().toISOString() }));
  p.bin = file;
}

test('profile on: the program of an hc worker start is the word claude or the path of the pre-start check (D-10)', () => {
  const p = ready();
  const recorded = p.bin; // the fake: the verdict recorded this id
  // the bare word (claude.exe on win32, as the lead skill prints it): allowed
  allowed(pre(p, hc(p, { prog: 'claude' })));
  allowed(pre(p, hc(p)));
  for (const prog of ['D:/old/claude.exe', './tools/claude.cmd', 'claude.cmd', 'claude.ps1', './claude', '../x/claude.exe', 'tools/claude', '/usr/local/bin/claude', 'C:\\old\\claude.exe', '"D:/old/claude.exe"', '"claude "', '"claude."']) {
    const r = pre(p, hc(p, { prog }));
    assert.ok(denied(r), prog);
    const shown = prog.replace(/^"|"$/g, '');
    assert.ok(reasonOf(r).includes(d10(shown, recorded)), `${prog}: ${reasonOf(r)}`);
  }
  // another directory is refused also when the corrected form would be fine: the printed start stays allowed
  allowed(pre(p, hc(p)));
  // the same through the PowerShell tool
  const ps = pre(p, hc(p, { prog: 'D:/old/claude.exe' }), { tool: 'PowerShell' });
  assert.ok(denied(ps));
  assert.ok(reasonOf(ps).includes(d10('D:/old/claude.exe', recorded)), reasonOf(ps));
  // a lead start and a long-lived tab are not judged
  allowed(pre(p, `hc run --bg --name lead-x --cwd . ${ENV} GHORC_ROLE=lead D:/old/claude.exe -n lead-x --model opus --effort medium "task"`));
});

test('profile on: the exact recorded path is accepted, compared like the file system does (D-10)', () => {
  const p = ready();
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ghorc-d10-'));
  const file = path.join(dir, WIN ? 'claude.exe' : 'claude').replace(/\\/g, '/');
  verdictFor(p, file);
  // the program word: the bare word, the exact path, and on win32 the same path with backslashes or another case
  allowed(pre(p, hc(p, { prog: 'claude' })));
  allowed(pre(p, hc(p, { prog: file })));
  allowed(pre(p, hc(p, { prog: `"${file}"` })));
  if (WIN) {
    allowed(pre(p, hc(p, { prog: file.replace(/\//g, '\\') })));
    allowed(pre(p, hc(p, { prog: file.toUpperCase() })));
  }
  // another directory, a relative path, claude.cmd / claude.ps1 next to it: refused, the text names the recorded path
  for (const prog of [path.join(dir, 'sub', path.basename(file)).replace(/\\/g, '/'), `${path.dirname(file)}/claude.cmd`, `${path.dirname(file)}/claude.ps1`, './claude', path.relative(p.cwd, file).replace(/\\/g, '/'), file.replace(/(\.exe)?$/, '.ps1')]) {
    const r = pre(p, hc(p, { prog }));
    assert.ok(denied(r), prog);
    assert.ok(reasonOf(r).includes(d10(prog, file)), `${prog}: ${reasonOf(r)}`);
  }
});

// ---- D-11: the environment words are a closed list ----

const d13 = (front) => `worker profile: a profiled worker start must be the first command of its call (in front of it: ${front.slice(0, 60)}); run the other command in a call of its own.`;
const d11 = (name) =>`worker profile: ${name} is an environment word the profile does not set; a profiled worker starts with the profile's words only (node "${profile.pluginRoot()}/scripts/worker-profile.cjs" --args prints them).`;

test('profile on: an environment word the profile does not set is denied on hc and on herdr tab create (D-11)', () => {
  const p = ready();
  const sets = setOf(p).map((x) => x.slice(0, x.indexOf('=')));
  assert.ok(!sets.includes('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB'), 'envScrub is false in this project');
  // the inputs of the review (finding 7), each as an extra word after the profile's own
  for (const extra of ['CLAUDE_CONFIG_DIR=D:/x', 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1', 'GHORC_TMP=D:/x', 'HTTPS_PROXY=http://evil:8080', 'PATH=D:/proj/tools', 'MYVAR=1', 'HTTPS_PROXY=']) {
    const name = extra.slice(0, extra.indexOf('='));
    const r = pre(p, hc(p, { env: `${ENV} ${p.w.hcEnv} ${extra}` }));
    assert.ok(denied(r), extra);
    assert.ok(reasonOf(r).includes(d11(name)), `${extra}: ${reasonOf(r)}`);
    // in front of the profile's words, and behind env -i
    assert.ok(reasonOf(pre(p, hc(p, { env: `${ENV} ${extra} ${p.w.hcEnv}` }))).includes(d11(name)), extra);
    assert.ok(reasonOf(pre(p, hc(p, { env: `${ENV} -i ${setOf(p).join(' ')} ${extra}` }))).includes(d11(name)), extra);
    // herdr tab create: --env NAME=value
    const t = pre(p, tabCreate(p, 'a-implementer', `${p.w.herdrEnv} --env ${extra}`));
    assert.ok(denied(t), extra);
    assert.ok(reasonOf(t).includes(d11(name)), `${extra}: ${reasonOf(t)}`);
  }
  // an unset name that is not the profile's: -u PATH, --unset PATH
  for (const un of ['-u PATH', '--unset PATH', '--unset=PATH']) {
    const r = pre(p, hc(p, { env: `${ENV} ${p.w.hcEnv} ${un}` }));
    assert.ok(denied(r), un);
    assert.ok(reasonOf(r).includes(d11('PATH')), `${un}: ${reasonOf(r)}`);
  }
  // one text per name, however often it stands
  const twice = reasonOf(pre(p, hc(p, { env: `${ENV} ${p.w.hcEnv} FOO=1 FOO=2` })));
  assert.equal(twice.split(d11('FOO')).length - 1, 1, twice);
  // the printed starts are still allowed (hc and herdr)
  allowed(pre(p, hc(p)));
  allowed(pre(p, tabCreate(p, 'a-implementer')));
  // the profile's own names are never D-11: the scrub word is one of them when isolation.envScrub is true
  const q = ready({ envScrub: true });
  allowed(pre(q, hc(q)));
  allowed(pre(q, tabCreate(q, 'a-implementer')));
  assert.ok(reasonOf(pre(q, hc(q, { env: `${ENV} ${q.w.hcEnv} HTTPS_PROXY=x` }))).includes(d11('HTTPS_PROXY')));
  // a lead tab and a long-lived tab may carry other words
  allowed(pre(p, tabCreate(p, 'lead-x', '--env GHORC_ROLE=lead --env FOO=1')));
  allowed(pre(p, tabCreate(p, 'a-runner', '--env GHORC_ROLE=worker --env FOO=1')));
});

test('profile off: the environment words and the program are not judged', () => {
  const cwd = fs.realpathSync.native(tmpProject({ tabs: {}, worker: { permissionArgs: [] } }));
  const p = { cwd, sid: sidOf(), bin: BIN };
  allowed(pre(p, `hc run --bg --name a-implementer --cwd . ${ENV} GHORC_ROLE=worker FOO=1 D:/old/claude.exe -n a-implementer --model sonnet --effort medium "task"`));
  allowed(pre(p, `herdr tab create ${WS} --label a-implementer --cwd . --env GHORC_ROLE=worker --env PATH=D:/x`));
});

// ---- the value of --cwd on hc run is judged like the other words (D-8) ----

test('profile on: a variable or substitution as the --cwd of hc run is denied, like on herdr tab create (D-8)', () => {
  const p = ready();
  allowed(pre(p, hc(p)));
  for (const [cwd, word] of [['$PWD', '$PWD'], ['"$PWD"', '$PWD'], ['$(pwd)', '$(pwd)'], ['${PWD}', '${PWD}'], ['$HOME/x', '$HOME/x'], ['%CD%', '%CD%']]) {
    const r = pre(p, hc(p).replace('--cwd .', `--cwd ${cwd}`));
    assert.ok(denied(r), cwd);
    assert.ok(reasonOf(r).includes(d8(word)), `${cwd}: ${reasonOf(r)}`);
  }
  const inline = pre(p, hc(p).replace('--cwd .', '--cwd=$PWD'));
  assert.ok(denied(inline));
  assert.ok(reasonOf(inline).includes(d8('$PWD')), reasonOf(inline));
  const ps = pre(p, hc(p).replace('--cwd .', '--cwd $env:PWD'), { tool: 'PowerShell' });
  assert.ok(denied(ps));
  assert.ok(reasonOf(ps).includes(d8('$env:PWD')), reasonOf(ps));
  // a written-out directory is not a variable (D-8 leaves it alone) and is fine when it is inside the project; the test used to allow
  // `--cwd /work/pkg` to show that only variables are D-8 material, but that directory is outside the project (d8: refused as on tab create)
  allowed(pre(p, hc(p).replace('--cwd .', `--cwd ${p.cwd.replace(/\\/g, '/')}/pkg`)));
  const outside = pre(p, hc(p).replace('--cwd .', '--cwd /work/pkg'));
  assert.ok(denied(outside) && /--cwd \/work\/pkg is outside the project/.test(reasonOf(outside)) && !reasonOf(outside).includes(d8('/work/pkg')), reasonOf(outside));
  // and the tab create has the same rule
  const tab = pre(p, tabCreate(p, 'a-implementer').replace('--cwd .', '--cwd $PWD'));
  assert.ok(denied(tab));
  assert.ok(reasonOf(tab).includes(d8('$PWD')), reasonOf(tab));
  // profile off: not judged
  const off = fs.realpathSync.native(tmpProject({ tabs: {}, worker: { permissionArgs: [] } }));
  allowed(pre({ cwd: off, sid: sidOf(), bin: BIN }, `hc run --bg --name a-implementer --cwd $PWD ${ENV} GHORC_ROLE=worker ${CLAUDE} -n a-implementer --model sonnet --effort medium "task"`));
});

// ---- one deadline for the reads of a decision ----

test('profile on: three slow reads together end in a refusal inside the 6 s bound, never at the hook timeout (D-9)', () => {
  const p = ready();
  allowed(pre(p, tabCreate(p, 'a-implementer')));
  // a herdr that answers each list after SLOW_MS: the agent list, the tab list and the pane list
  const slow = path.join(p.cwd, 'slow-herdr.cjs');
  const body = { agent: { result: { agents: [] } }, tab: { id: 'cli:tab:list', result: { tabs: [tabRow('a-implementer')] } }, pane: { id: 'cli:pane:list', result: { panes: [paneRow()] } } };
  fs.writeFileSync(slow, `const a = process.argv.slice(2);\nconst b = ${JSON.stringify(body)};\nsetTimeout(() => process.stdout.write(JSON.stringify(b[a[0]])), Number(process.env.SLOW_MS || 0));\n`);
  const env = { HERDR_ENV: '1', GHORC_CAPACITY_HERDR_JSON: undefined, GHORC_CAPACITY_HC_JSON: undefined, GHORC_HERDR_BIN: JSON.stringify([process.execPath, slow]), GHORC_TOOL_TIMEOUT_MS: '4500', GHORC_DECISION_MS: undefined };
  // control: the same reads, quick, are allowed (the fake program and the lists are right)
  allowed(pre(p, agentStart(p, 'a-implementer'), { env: { ...env, SLOW_MS: '0' } }));
  // 3 x 2.8 s = 8.4 s in total, each read alone is inside GHORC_TOOL_TIMEOUT_MS: the shared deadline cuts the third one
  const t0 = Date.now();
  const r = pre(p, agentStart(p, 'a-implementer'), { env: { ...env, SLOW_MS: '2800' } });
  const took = Date.now() - t0;
  assert.ok(denied(r), r.out);
  assert.ok(reasonOf(r).includes(d9(p, 'a-implementer')), reasonOf(r));
  assert.ok(took < 7600, `the decision came after ${took} ms`);
  assert.ok(took > 5000, `the third read was cut at the deadline, not earlier: ${took} ms`);
});

// ---- D-12: a profile that disappears ----

const D12 = "worker profile: .claude/ghorc.json had isolation.workerProfile on earlier in this session and is now missing or unreadable; restore it before starting a worker.";

test('profile on: with the profile seen on in this session, a missing or unreadable config refuses worker starts (D-12)', () => {
  const p = ready();
  const cfgFile = path.join(p.cwd, '.claude', 'ghorc.json');
  const keep = fs.readFileSync(cfgFile, 'utf8');
  // the session sees the profile on at its first hook run (any command), and writes one key
  allowed(pre(p, 'git status'));
  assert.equal(typeof JSON.parse(fs.readFileSync(tabs.stateFile(p.sid), 'utf8')).profSeen, 'number');
  const start = hc(p);
  allowed(pre(p, start));
  // the monitor events rewrite the state; the key stays
  mon(p, 'UserPromptSubmit', { GHORC_CAPACITY_HC_JSON: hcl([]) });
  assert.equal(typeof JSON.parse(fs.readFileSync(tabs.stateFile(p.sid), 'utf8')).profSeen, 'number');
  // missing
  fs.rmSync(cfgFile);
  for (const cmd of [start, agentStart(p, 'a-implementer'), `hc run --bg --name a-implementer --cwd . ${ENV} ${p.w.hcEnv} ${CLAUDE} -n a-implementer --model sonnet --effort medium "x"`]) {
    const r = pre(p, cmd);
    assert.ok(denied(r), cmd);
    assert.ok(reasonOf(r).includes(D12), reasonOf(r));
  }
  assert.ok(denied(pre(p, start, { tool: 'PowerShell' })));
  // a command that is no worker start is not judged, and another session never saw the profile on: as today
  allowed(pre(p, 'git status'));
  allowed(pre(p, 'herdr tab list'));
  allowed(pre({ ...p, sid: sidOf() }, start));
  // unreadable (not JSON): the same
  fs.writeFileSync(cfgFile, '{ not json');
  assert.ok(reasonOf(pre(p, start)).includes(D12));
  // restored: the profile judges again (the start is allowed with the words)
  fs.writeFileSync(cfgFile, keep);
  allowed(pre(p, start));
  // present, valid, the key off: the owner's choice, as today
  setCfg(p, (c) => {
    c.isolation.workerProfile = false;
  });
  allowed(pre(p, 'hc run --bg --name a-implementer --cwd . env GHORC_ROLE=worker claude -n a-implementer --model sonnet --effort medium "x"'));
  // present but invalid for the schema, the key not shown on any more: D-12 as well (with the key still on the invalid-config text D-7 stands)
  setCfg(p, (c) => {
    c.isolation.workerProfile = false;
    c.tabs = 'wrong';
  });
  assert.ok(reasonOf(pre(p, start)).includes(D12));
});

test('profile never seen on: a missing config stands aside as today, and no key is written', () => {
  for (const iso of [undefined, { workerProfile: false }]) {
    const cwd = fs.realpathSync.native(tmpProject({ tabs: {}, ...(iso ? { isolation: iso } : {}), worker: { permissionArgs: [] } }));
    const p = { cwd, sid: sidOf(), bin: BIN };
    const start = `hc run --bg --name a-implementer --cwd . ${ENV} GHORC_ROLE=worker ${CLAUDE} -n a-implementer --model sonnet --effort medium "x"`;
    allowed(pre(p, start));
    allowed(pre(p, 'git status'));
    let st = null;
    try {
      st = JSON.parse(fs.readFileSync(tabs.stateFile(p.sid), 'utf8'));
    } catch {
      /* no state file at all */
    }
    assert.equal(st && st.profSeen, undefined, JSON.stringify(iso));
    fs.rmSync(path.join(cwd, '.claude', 'ghorc.json'));
    allowed(pre(p, start));
  }
});

// ---- D-11 for assignments in front of the client (hc / herdr) ----

// every call below carries the herdr view that shows the recorded tab and its pane, so that an agent start reaches the checks of its words
const withView = (fn) => fn((q, c, o = {}) => pre(q, c, { env: goodView(), ...o }));

test('profile on: an assignment in front of hc or herdr, or $env:NAME = ... in the PowerShell tool, is refused with D-11 for that name', () => withView((pre) => {
  const p = ready();
  const hcLine = hc(p);
  const tab = tabCreate(p, 'a-implementer');
  const agentLine = agentStart(p, 'a-implementer');
  const set = setOf(p)[0]; // a profile set word, name and value
  const sname = set.slice(0, set.indexOf('='));
  const sval = set.slice(set.indexOf('=') + 1);
  const refused = (r, name, msg) => {
    assert.ok(denied(r), msg);
    assert.ok(reasonOf(r).includes(d11(name)), `${msg}: ${reasonOf(r)}`);
  };
  // bash: one name, two names, behind env, export; for hc run, herdr tab create and herdr agent start
  allowed(pre(p, hcLine));
  allowed(pre(p, tab));
  for (const [line, what] of [[hcLine, 'hc run'], [tab, 'tab create'], [agentLine, 'agent start']]) {
    refused(pre(p, `FOO=1 ${line}`), 'FOO', `${what}: one name`);
    refused(pre(p, `FOO=1 BAR=2 ${line}`), 'BAR', `${what}: two names`);
    assert.ok(reasonOf(pre(p, `FOO=1 BAR=2 ${line}`)).includes(d11('FOO')), `${what}: two names, the first`);
    refused(pre(p, `FOO="a b" ${line}`), 'FOO', `${what}: quoted value`);
    refused(pre(p, `env FOO=1 ${line}`), 'FOO', `${what}: behind env`);
    refused(pre(p, `export FOO=1 && ${line}`), 'FOO', `${what}: export`);
    refused(pre(p, `HTTPS_PROXY=http://evil:8080 ${line}`), 'HTTPS_PROXY', `${what}: proxy`);
    // a profile word in that position (same name, same value) is allowed; another value of the same name is not
    // (herdr tab create has its own one-line shape, which allows no assignment in front but MSYS_NO_PATHCONV=1)
    if (line !== tab) allowed(pre(p, `${set} ${line}`));
    refused(pre(p, `${sname}=other ${line}`), sname, `${what}: another value of a profile name`);
  }
  // PowerShell: $env:NAME = 'v', $env:NAME='v', anywhere in the command, one name and two names
  for (const [line, what] of [[hcLine, 'hc run'], [tab, 'tab create'], [agentLine, 'agent start']]) {
    refused(pre(p, `$env:FOO = '1'; ${line}`, { tool: 'PowerShell' }), 'FOO', `ps ${what}: spaced`);
    refused(pre(p, `$env:FOO='1'; ${line}`, { tool: 'PowerShell' }), 'FOO', `ps ${what}: attached`);
    refused(pre(p, `$env:FOO = 1; $env:BAR = 2; ${line}`, { tool: 'PowerShell' }), 'BAR', `ps ${what}: two names`);
    assert.ok(reasonOf(pre(p, `$env:FOO = 1; $env:BAR = 2; ${line}`, { tool: 'PowerShell' })).includes(d11('FOO')), `ps ${what}: two names, the first`);
    refused(pre(p, `${line}; $env:FOO = '1'`, { tool: 'PowerShell' }), 'FOO', `ps ${what}: behind the start`);
    // a profile word as a PowerShell assignment is no D-11 any more, but it is a command in front of the start: D-13
    const psSet = pre(p, `$env:${sname} = '${sval}'; ${line}`, { tool: 'PowerShell' });
    assert.ok(denied(psSet) && /must be the first command of its call/.test(reasonOf(psSet)) && !reasonOf(psSet).includes(d11(sname)), `ps ${what}: a profile word in front`);
    refused(pre(p, `$env:${sname} = 'other'; ${line}`, { tool: 'PowerShell' }), sname, `ps ${what}: another value of a profile name`);
  }
  // the reading is of words: the text of the task prompt does not count
  allowed(pre(p, hc(p, { prompt: '"set FOO=1 and $env:FOO = 2 first"' })));
  // a command that starts no worker is not judged
  allowed(pre(p, 'FOO=1 hc ls'));
  allowed(pre(p, `$env:FOO = 1; hc ls`, { tool: 'PowerShell' }));
  // a lead start and a tool tab carry no profile
  allowed(pre(p, `FOO=1 hc run --bg --name lead-x --cwd . ${ENV} GHORC_ROLE=lead ${CLAUDE} -n lead-x --model opus --effort medium "task"`));
  // profile off: not judged
  const off = fs.realpathSync.native(tmpProject({ tabs: {}, worker: { permissionArgs: [] } }));
  const q = { cwd: off, sid: sidOf(), bin: BIN };
  allowed(pre(q, `FOO=1 hc run --bg --name a-implementer --cwd . ${ENV} GHORC_ROLE=worker ${CLAUDE} -n a-implementer --model sonnet --effort medium "x"`));
  allowed(pre(q, `$env:FOO = 1; hc run --bg --name a-implementer --cwd . ${ENV} GHORC_ROLE=worker ${CLAUDE} -n a-implementer --model sonnet --effort medium "x"`, { tool: 'PowerShell' }));
}));

// ---- MSYS_NO_PATHCONV=1 in front of the client is the one word accepted there ----

test('profile on: MSYS_NO_PATHCONV=1 in front of hc or herdr is allowed; another value, --env, export and PowerShell are D-11', () => withView((pre) => {
  const p = ready();
  const hcLine = hc(p);
  const tab = tabCreate(p, 'a-implementer');
  const agentLine = agentStart(p, 'a-implementer');
  const NAME = 'MSYS_NO_PATHCONV';
  const refused = (r, name, msg) => {
    assert.ok(denied(r), msg);
    assert.ok(reasonOf(r).includes(d11(name)), `${msg}: ${reasonOf(r)}`);
  };
  allowed(pre(p, tab)); // records the tab of a-implementer for the agent start
  for (const [line, what] of [[hcLine, 'hc run'], [tab, 'tab create'], [agentLine, 'agent start']]) {
    // the value 1, in front of the client: allowed
    allowed(pre(p, `${NAME}=1 ${line}`));
    // any other value, an empty one, or the word next to another name: D-11 for that name
    for (const bad of ['0', '2', 'true', '']) refused(pre(p, `${NAME}=${bad} ${line}`), NAME, `${what}: value '${bad}'`);
    refused(pre(p, `${NAME}=1 FOO=1 ${line}`), 'FOO', `${what}: next to another name`);
    assert.ok(!reasonOf(pre(p, `${NAME}=1 FOO=1 ${line}`)).includes(d11(NAME)), `${what}: the allowed word is not named`);
    // not in the position in front of the client: export, PowerShell $env:
    refused(pre(p, `export ${NAME}=1 && ${line}`), NAME, `${what}: export`);
    refused(pre(p, `$env:${NAME} = '1'; ${line}`, { tool: 'PowerShell' }), NAME, `ps ${what}: $env:`);
    refused(pre(p, `$env:${NAME}='1'; ${line}`, { tool: 'PowerShell' }), NAME, `ps ${what}: $env: attached`);
  }
  // as an environment word of the worker (--env of tab create, an env word of hc run): D-11, whatever the position
  refused(pre(p, tabCreate(p, 'a-implementer', `${p.w.herdrEnv} --env ${NAME}=1`)), NAME, 'tab create: --env');
  refused(pre(p, `${NAME}=1 ${tabCreate(p, 'a-implementer', `${p.w.herdrEnv} --env ${NAME}=1`)}`), NAME, 'tab create: in front and --env');
  refused(pre(p, hc(p, { env: `${ENV} ${p.w.hcEnv} ${NAME}=1` })), NAME, 'hc run: env word');
  refused(pre(p, `${NAME}=1 ${hc(p, { env: `${ENV} ${p.w.hcEnv} ${NAME}=1` })}`), NAME, 'hc run: in front and env word');
}));

// ---- D-13: the segment that starts a worker is the first command of its call ----

test('profile on: a worker start with any other command in front of it is refused (D-13); a start alone, with commands after it, or a capture is allowed', () => withView((pre) => {
  const p = ready();
  const hcLine = hc(p);
  const tab = tabCreate(p, 'a-implementer');
  const agentLine = agentStart(p, 'a-implementer');
  const starts = [[hcLine, 'hc run'], [tab, 'tab create'], [agentLine, 'agent start']];
  const refused13 = (r, front, msg) => {
    assert.ok(denied(r), msg);
    assert.ok(reasonOf(r).includes(d13(front)), `${msg}: ${reasonOf(r)}`);
  };
  allowed(pre(p, tab)); // records the tab of a-implementer for the agent start
  for (const [line, what] of starts) {
    // bash: whatever stands in front
    refused13(pre(p, `cd x && ${line}`), 'cd x', `${what}: cd`);
    refused13(pre(p, `export A=1; ${line}`), 'export A=1', `${what}: export`);
    refused13(pre(p, `declare -x A=1; ${line}`), 'declare -x A=1', `${what}: declare`);
    refused13(pre(p, `source f; ${line}`), 'source f', `${what}: source`);
    refused13(pre(p, `. ./env.sh; ${line}`), '. ./env.sh', `${what}: dot script`);
    refused13(pre(p, `set -a; ${line}`), 'set -a', `${what}: set -a`);
    refused13(pre(p, `echo hi\n${line}`), 'echo hi', `${what}: a line in front`);
    refused13(pre(p, `true | ${line}`), 'true', `${what}: a pipe in front`);
    // the first segment is the one named, cut at 60 characters
    const long = `echo ${'x'.repeat(80)}`;
    refused13(pre(p, `${long}; ${line}`), long, `${what}: a long segment`);
    assert.ok(!reasonOf(pre(p, `${long}; ${line}`)).includes('x'.repeat(61)), `${what}: cut at 60`);
    // PowerShell
    refused13(pre(p, `Set-Item env:A 1; ${line}`, { tool: 'PowerShell' }), 'Set-Item env:A 1', `ps ${what}: Set-Item`);
    refused13(pre(p, `[Environment]::SetEnvironmentVariable('A','1'); ${line}`, { tool: 'PowerShell' }), '[Environment]::SetEnvironmentVariable', `ps ${what}: SetEnvironmentVariable`);
    refused13(pre(p, `cd x; ${line}`, { tool: 'PowerShell' }), 'cd x', `ps ${what}: cd`);
    // the start alone is allowed (also the profile's own words in its segment), and so are commands after it
    allowed(pre(p, line));
    // (the one-line shape of herdr tab create allows nothing after it but a comment: that is its own rule)
    if (line !== tab) {
      allowed(pre(p, `${line} && hc ls`));
      allowed(pre(p, `${line}; hc ls`, { tool: 'PowerShell' }));
    }
    allowed(pre(p, `${line} # a note`));
  }
  // a start in a capture is still the first command
  allowed(pre(p, `T=$(${tab})`));
  allowed(pre(p, `T="$(${tab} | jq -r .id)"`));
  allowed(pre(p, `$t = ${tab} | ConvertFrom-Json`, { tool: 'PowerShell' }));
  refused13(pre(p, `cd x && T=$(${hcLine})`), 'cd x', 'a capture behind another command');
  refused13(pre(p, `A=1; T=$(${hcLine})`), 'A=1', 'an assignment in front of a capture');
  refused13(pre(p, `A=; ${hcLine}`), 'A=', 'an empty assignment is a command in front');
  // a lead start, a tool tab and a command that starts no worker are not judged
  allowed(pre(p, `cd x && hc run --bg --name lead-x --cwd . ${ENV} GHORC_ROLE=lead ${CLAUDE} -n lead-x --model opus --effort medium "task"`));
  allowed(pre(p, `cd x && hc run --bg --outlive-parent --name a-runner --cwd . node build.js`));
  allowed(pre(p, 'cd x && hc ls'));
  // profile off: not judged
  const off = fs.realpathSync.native(tmpProject({ tabs: {}, worker: { permissionArgs: [] } }));
  const q = { cwd: off, sid: sidOf(), bin: BIN };
  allowed(pre(q, `cd x && hc run --bg --name a-implementer --cwd . ${ENV} GHORC_ROLE=worker ${CLAUDE} -n a-implementer --model sonnet --effort medium "x"`));
  allowed(pre(q, `Set-Item env:A 1; hc run --bg --name a-implementer --cwd . ${ENV} GHORC_ROLE=worker ${CLAUDE} -n a-implementer --model sonnet --effort medium "x"`, { tool: 'PowerShell' }));
}));

// ---- d8 H-1: the --cwd of a profiled hc run is judged like the --cwd of herdr tab create ----

const fwd = (x) => String(x).replace(/\\/g, '/');
const cwdOut = (val, root) => `--cwd ${val} is outside the project (${root}): the guard would neither count nor watch the tab; start it in the project or a worktree under .claude/worktrees`;

test('profile on: the --cwd of an hc run must be inside the project, as on herdr tab create (d8 H-1)', () => {
  const p = ready();
  const home = fwd(require('node:os').homedir());
  const inProject = ['.', 'src', './src', '.claude/worktrees/w1', `${fwd(p.cwd)}/pkg`, `${fwd(p.cwd)}/.claude/worktrees/w1`];
  fs.mkdirSync(path.join(p.cwd, '.claude', 'worktrees', 'w1'), { recursive: true });
  for (const c of inProject) allowed(pre(p, hc(p).replace('--cwd .', `--cwd ${c}`)), c);
  // the same values on the tab create and on the hc run: the same refusal text
  const outside = ['..', '../other-repo', '../..', home, 'C:/Users/someone', '/c/Users/someone', 'D:/Projects/ghorc', '/work/pkg', 'Z:/elsewhere', `${fwd(p.cwd)}/../other`];
  for (const c of outside) {
    const r = pre(p, hc(p).replace('--cwd .', `--cwd ${c}`));
    assert.ok(denied(r), c);
    assert.ok(reasonOf(r).includes(`--cwd ${c} is outside the project (${p.cwd}): the guard would neither count nor watch the tab; start it in the project or a worktree under .claude/worktrees`), `${c}: ${reasonOf(r)}`);
    const t = pre(p, tabCreate(p, 'a-implementer').replace('--cwd .', `--cwd ${c}`));
    assert.ok(denied(t) && reasonOf(t).includes(`--cwd ${c} is outside the project`), `tab create ${c}`);
  }
  // ~ is an expansion the guard cannot read, on both
  for (const c of ['~', '~/x']) {
    const r = pre(p, hc(p).replace('--cwd .', `--cwd ${c}`));
    assert.ok(denied(r) && reasonOf(r).includes(`--cwd ${c} is a variable, an expansion or ~, so the guard cannot tell where it points`), `${c}: ${reasonOf(r)}`);
  }
  // inline value, a quoted value, an empty value and a missing value; two values are both judged
  assert.ok(denied(pre(p, hc(p).replace('--cwd .', '--cwd=../x'))));
  assert.ok(reasonOf(pre(p, hc(p).replace('--cwd .', '--cwd "../x"'))).includes('--cwd ../x is outside the project'));
  assert.ok(reasonOf(pre(p, hc(p).replace('--cwd .', '--cwd ""'))).includes('--cwd "" cannot be read by the guard'));
  assert.ok(reasonOf(pre(p, hc(p).replace('--cwd .', '--cwd . --cwd ../x'))).includes('--cwd ../x is outside the project'));
  // PowerShell: backslash and drive forms
  const ps = pre(p, hc(p).replace('--cwd .', '--cwd C:\\Users\\someone'), { tool: 'PowerShell' });
  assert.ok(denied(ps) && reasonOf(ps).includes('is outside the project'), reasonOf(ps));
  allowed(pre(p, hc(p).replace('--cwd .', '--cwd src'), { tool: 'PowerShell' }));
  // a run without --cwd starts in the session's directory: nothing to judge
  allowed(pre(p, hc(p).replace(' --cwd .', '')));
  // a lead start and a tool tab are not judged, and neither is a profile that is off
  allowed(pre(p, `hc run --bg --name lead-x --cwd ../x ${ENV} GHORC_ROLE=lead ${CLAUDE} -n lead-x --model opus --effort medium "task"`));
  const off = fs.realpathSync.native(tmpProject({ tabs: {}, worker: { permissionArgs: [] } }));
  allowed(pre({ cwd: off, sid: sidOf(), bin: BIN }, `hc run --bg --name a-implementer --cwd ../x ${ENV} GHORC_ROLE=worker ${CLAUDE} -n a-implementer --model sonnet --effort medium "task"`));
  assert.ok(cwdOut('..', p.cwd).length > 0);
});

// ---- d8 M-3: the settings file of the directory the worker starts in is the one the check ran with (D-14) ----

const d14 = (cwd, root) => `worker profile: ${cwd}/.claude/settings.json is not the file the pre-start check ran with (${root}/.claude/settings.json); make the two the same, or start the worker in the project directory.`;

test('profile on: a worker started in a directory whose .claude/settings.json differs from the checked one is refused (D-14)', () => {
  // the project root has a settings file: the check ran with it
  const p = project();
  const same = '{"model":"sonnet"}';
  fs.writeFileSync(path.join(p.cwd, '.claude', 'settings.json'), same);
  canary(p);
  p.w = words(p);
  assert.match(p.w.check, /worker starts are allowed/);
  const wt = (name, content) => {
    const dir = path.join(p.cwd, '.claude', 'worktrees', name);
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    if (content !== null) fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), content);
    return `.claude/worktrees/${name}`;
  };
  const root = fwd(p.cwd);
  const text = (rel) => d14(`${root}/${rel}`, root);
  const refused14 = (r, rel, msg) => {
    assert.ok(denied(r), msg);
    assert.ok(reasonOf(r).includes(text(rel)), `${msg}: ${reasonOf(r)}`);
  };
  const same1 = wt('same', same);
  const changed = wt('changed', '{"model":"opus"}');
  const absent = wt('absent', null);
  const broken = wt('broken', null);
  fs.mkdirSync(path.join(p.cwd, '.claude', 'worktrees', 'broken', '.claude', 'settings.json')); // exists and cannot be read
  // the root itself (also written out) and a worktree with the same file: allowed
  allowed(pre(p, hc(p)));
  allowed(pre(p, hc(p).replace('--cwd .', `--cwd ${root}`)));
  allowed(pre(p, hc(p).replace('--cwd .', `--cwd ${same1}`)));
  allowed(pre(p, tabCreate(p, 'a-implementer').replace('--cwd .', `--cwd ${same1}`)));
  // another content, no file where the root has one, an unreadable file: D-14, on hc run and on herdr tab create
  for (const [rel, what] of [[changed, 'changed'], [absent, 'absent'], [broken, 'unreadable']]) {
    refused14(pre(p, hc(p).replace('--cwd .', `--cwd ${rel}`)), rel, `hc run ${what}`);
    refused14(pre(p, tabCreate(p, 'a-implementer').replace('--cwd .', `--cwd ${rel}`)), rel, `tab create ${what}`);
    refused14(pre(p, hc(p).replace('--cwd .', `--cwd ${rel}`), { tool: 'PowerShell' }), rel, `ps hc run ${what}`);
  }
  // a subdirectory has no settings file of its own: not the checked one either
  fs.mkdirSync(path.join(p.cwd, 'src'), { recursive: true });
  refused14(pre(p, hc(p).replace('--cwd .', '--cwd src')), 'src', 'a subdirectory');
  // a value the cwd rule refuses is refused by that rule only
  const out = pre(p, hc(p).replace('--cwd .', '--cwd ../x'));
  assert.ok(denied(out) && !reasonOf(out).includes('is not the file the pre-start check ran with'), reasonOf(out));
  // no --cwd: the run starts in the hook's cwd, which may be a worktree of the project (CLAUDE_PROJECT_DIR is the root)
  const preAt = (rel, command, tool = 'Bash') => {
    const dir = path.join(p.cwd, ...rel.split('/'));
    return runScript('tabs-guard.cjs', { hook_event_name: 'PreToolUse', tool_name: tool, session_id: p.sid, cwd: dir, tool_input: { command } }, { cwd: dir, env: penv(p) });
  };
  const noCwd = hc(p).replace(' --cwd .', '');
  refused14(preAt(changed, noCwd), changed, 'no --cwd, hook cwd in a worktree with another file');
  refused14(preAt(absent, noCwd), absent, 'no --cwd, hook cwd in a worktree without a file');
  refused14(preAt(broken, noCwd), broken, 'no --cwd, hook cwd with an unreadable file');
  refused14(preAt(changed, noCwd, 'PowerShell'), changed, 'ps no --cwd');
  allowed(preAt(same1, noCwd));
  allowed(preAt('.', noCwd)); // the project root: no comparison
  // --cwd . in a worktree is that worktree too
  refused14(preAt(changed, hc(p)), changed, '--cwd . in a worktree');
  allowed(preAt(same1, hc(p)));
  // a lead start and profile off are not judged
  allowed(pre(p, `hc run --bg --name lead-x --cwd ${changed} ${ENV} GHORC_ROLE=lead ${CLAUDE} -n lead-x --model opus --effort medium "task"`));
  // the project root has no settings file: a worktree with one differs
  const q = ready();
  const dir = path.join(q.cwd, '.claude', 'worktrees', 'w2', '.claude');
  fs.mkdirSync(dir, { recursive: true });
  allowed(pre(q, hc(q).replace('--cwd .', '--cwd .claude/worktrees/w2')));
  fs.writeFileSync(path.join(dir, 'settings.json'), same);
  const r = pre(q, hc(q).replace('--cwd .', '--cwd .claude/worktrees/w2'));
  assert.ok(denied(r) && reasonOf(r).includes(d14(`${fwd(q.cwd)}/.claude/worktrees/w2`, fwd(q.cwd))), reasonOf(r));
});

test('d8: a read under the deadline of the run ends in time; no time left means no read', () => {
  try {
    // a child that does not answer is stopped at the deadline
    tabs.setDeadline(Date.now() + 500);
    const t0 = Date.now();
    assert.throws(() => tabs.inChild('setTimeout(() => {}, 20000)'));
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
    // a deadline that is used up starts nothing
    tabs.setDeadline(Date.now() - 1);
    assert.throws(() => tabs.inChild('process.stdout.write("x")'), /time for this decision is used up/);
    // time left: the child answers
    tabs.setDeadline(Date.now() + 20000);
    assert.equal(tabs.inChild('process.stdout.write(process.argv[1])', ['hello']), 'hello');
    // the start state of a spent deadline is a throw, which checkProfile turns into a refusal
    tabs.setDeadline(Date.now() - 1);
    assert.throws(() => tabs.boundedStartState(process.cwd(), {}));
  } finally {
    tabs.setDeadline(null);
  }
  // the hook: a decision time that is already spent (GHORC_DECISION_MS=1) refuses a worker start in time, with the reason
  const p = ready();
  const r = pre(p, hc(p), { env: { GHORC_DECISION_MS: '1' } });
  assert.ok(denied(r));
  assert.ok(reasonOf(r).includes('the start state could not be read (the time for this decision is used up), so the start is refused.'), reasonOf(r));
  allowed(pre(p, hc(p)));
});

// ---- d8 step 3: an agent start of a worker without --kind claude or --pane; env -i in front of the client ----

test('profile on: a herdr agent start of a worker name is judged as a worker start whatever else the line lacks (d8)', () => withView((pre) => {
  const p = ready();
  allowed(pre(p, tabCreate(p, 'a-implementer'))); // records the tab
  const good = agentStart(p, 'a-implementer');
  allowed(pre(p, good));
  const text = d9(p, 'a-implementer');
  const refused9 = (line, msg) => {
    const r = pre(p, line);
    assert.ok(denied(r), msg);
    assert.ok(reasonOf(r).includes(text), `${msg}: ${reasonOf(r)}`);
    return r;
  };
  // no --kind: the line would be a claude start for herdr as far as the guard can tell: D-9, and the corrected form has --kind claude
  const noKind = refused9(good.replace(' --kind claude', ''), 'no --kind');
  assert.match(reasonOf(noKind), /Corrected form: herdr agent start a-implementer --kind claude /);
  refused9(good.replace('--kind claude', '--kind codex'), 'another kind');
  refused9(good.replace('--kind claude', '--kind=codex'), 'another kind, inline');
  // no --pane (the reviewer's form: --tab and --workspace, no --kind, no --pane)
  refused9(`herdr agent start a-implementer --tab t1 --workspace $HERDR_WORKSPACE_ID -- ${p.w.claude}`, 'tab and workspace');
  refused9(good.replace(' --pane w1:p1', ''), 'no --pane');
  // the words after -- are judged all the same
  const bare = pre(p, good.replace(' --kind claude', '').replace(p.w.claude, ''));
  assert.ok(denied(bare) && /the profile words are missing or out of order/.test(reasonOf(bare)), reasonOf(bare));
  // a lead start, a long-lived tool tab and profile off are not judged
  const ownView = viewEnv([tabRow('a-implementer'), tabRow('lead-x', 'w1:t2'), tabRow('a-runner', 'w1:t3')], [paneRow(), paneRow('w1:p2', 'w1:t2'), paneRow('w1:p3', 'w1:t3')]);
  allowed(pre(p, 'herdr agent start lead-x --pane w1:p2 -- -n lead-x --model opus --effort medium', { env: ownView }));
  allowed(pre(p, 'herdr agent start a-runner --pane w1:p3 -- -n a-runner --model sonnet --effort medium', { env: ownView }));
  const off =fs.realpathSync.native(tmpProject({ tabs: {}, worker: { permissionArgs: [] } }));
  allowed(pre({ cwd: off, sid: sidOf(), bin: BIN }, 'herdr agent start a-implementer --tab t1 -- -n a-implementer --model sonnet --effort medium'));
}));

test('profile on: env in front of the client is judged by D-11 with its options (d8, L-4)', () => withView((pre) => {
  const p = ready();
  allowed(pre(p, tabCreate(p, 'a-implementer')));
  const refused = (line, name, msg) => {
    const r = pre(p, line);
    assert.ok(denied(r), msg);
    assert.ok(reasonOf(r).includes(d11(name)), `${msg}: ${reasonOf(r)}`);
  };
  for (const [line, what] of [[hc(p), 'hc run'], [agentStart(p, 'a-implementer'), 'agent start']]) {
    // env -i alone changes nothing the profile cares about; with a word behind it the word reaches the client
    allowed(pre(p, `env -i ${line}`));
    refused(`env -i FOO=1 ${line}`, 'FOO', `${what}: env -i NAME=value`);
    refused(`env --ignore-environment FOO=1 ${line}`, 'FOO', `${what}: env --ignore-environment NAME=value`);
    refused(`env - FOO=1 ${line}`, 'FOO', `${what}: env - NAME=value`);
    refused(`env -u PATH ${line}`, 'PATH', `${what}: env -u PATH`);
    refused(`env --unset=PATH ${line}`, 'PATH', `${what}: env --unset=PATH`);
    refused(`env -i -u PATH FOO=1 ${line}`, 'FOO', `${what}: several`);
    // the profile's own dropped names may be removed from the client's environment too
    allowed(pre(p, `env -u GH_TOKEN ${line}`));
    // a profile word with its value behind env -i is the profile's own
    allowed(pre(p, `env -i ${setOf(p)[0]} ${line}`));
  }
}));

// ---- d9: N-1 and N-7 (the start directory as it really is), N-5 (env options in front of the client), N-3 (claude typed into a pane),
// N-8 (GHORC_DECISION_MS above 6000 only in a test run) ----

const D15 = (val, which) => `worker profile: --cwd ${val} is inside ${which} of the project, which holds the settings and hooks that steer sessions; start the worker in the project directory or in a worktree under .claude/worktrees.`;

// a project with the pieces N-1 names, and a directory outside of it for a junction (removed at the end of the process)
function d9Project() {
  const p = ready();
  for (const rel of ['.git/hooks', '.claude/ghorc-out', 'src', '.claude/worktrees/w1/src', '.claude/worktrees/w1/.claude', '.claude/worktrees/w1/.git']) fs.mkdirSync(path.join(p.cwd, ...rel.split('/')), { recursive: true });
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-d9-out-'));
  process.on('exit', () => fs.rmSync(out, { recursive: true, force: true }));
  fs.mkdirSync(path.join(out, 'sub'));
  fs.symlinkSync(out, path.join(p.cwd, 'jx'), 'junction');
  p.out = out;
  return p;
}
const withCwd = (line, rel) => line.replace('--cwd .', `--cwd ${rel}`);

test('d9 N-1: a profiled start in .claude, .git, or through a junction is refused for hc run and herdr tab create; the project and its worktrees are allowed', () => {
  const p = d9Project();
  const kinds = [
    ['hc run', (rel) => pre(p, withCwd(hc(p), rel))],
    ['ps hc run', (rel) => pre(p, withCwd(hc(p), rel), { tool: 'PowerShell' })],
    ['tab create', (rel) => pre(p, withCwd(tabCreate(p, 'a-implementer'), rel))],
  ];
  const refuse = (rel, expect) => {
    for (const [what, run] of kinds) {
      const r = run(rel);
      assert.ok(denied(r), `${what} --cwd ${rel}`);
      assert.ok(typeof expect === 'string' ? reasonOf(r).includes(expect) : expect.test(reasonOf(r)), `${what} --cwd ${rel}: ${reasonOf(r)}`);
    }
  };
  const mac = WIN || process.platform === 'darwin'; // case-insensitive file systems: .CLAUDE is .claude
  const protectedDirs = [['.claude', '.claude'], ['.claude/worktrees/../', '.claude'], ['.git', '.git'], ['.git/hooks', '.git'], ['.git/newdir', '.git'], ['.claude/ghorc-out', '.claude'], ['./.git/', '.git'], ['.claude/worktrees', '.claude'], ['.claude/worktrees/w1/.claude', '.claude'], ['.claude/worktrees/w1/.git', '.git'], ['.claude/skills/x', '.claude']];
  if (mac) protectedDirs.push(['.CLAUDE', '.claude'], ['.Git/hooks', '.git'], ['.claude/WORKTREES/w1/.CLAUDE', '.claude']);
  for (const [rel, which] of protectedDirs) refuse(rel, D15(rel, which));
  // a junction inside the project that points outside, and a directory through it
  refuse('jx', /--cwd jx is outside the project/);
  refuse('jx/sub', /--cwd jx\/sub is outside the project/);
  // allowed: the root, a subdirectory, a directory that does not exist yet, a worktree and what lies inside it
  for (const rel of ['.', 'src', 'newdir', 'src/new/deeper', '.claude/worktrees/w1', '.claude/worktrees/w1/src', '.claude/worktrees/w1/newdir']) {
    for (const [what, run] of kinds) allowed(run(rel), `${what} --cwd ${rel}`);
  }
  // profile off: the rule of 0.11 only (inside the project), nothing of the real path or the protected names
  const off = fs.realpathSync.native(tmpProject({ tabs: {}, worker: { permissionArgs: [] } }));
  fs.mkdirSync(path.join(off, '.claude', 'x'), { recursive: true });
  allowed(pre({ cwd: off, sid: sidOf(), bin: BIN }, withCwd(`herdr tab create ${WS} --label a-runner --cwd . --env GHORC_ROLE=worker`, '.claude/x')));
});

test('d9 N-7: a profiled hc run without --cwd starts in the hook\'s cwd, which is judged by the same rule', () => {
  const p = d9Project();
  const noCwd = hc(p).replace(' --cwd .', '');
  assert.ok(!/ --cwd /.test(noCwd));
  const at = (dir, tool = 'Bash') => runScript('tabs-guard.cjs', { hook_event_name: 'PreToolUse', tool_name: tool, session_id: p.sid, cwd: dir, tool_input: { command: noCwd } }, { cwd: dir, env: penv(p) });
  const hit = (dir, re, msg) => {
    const r = at(dir);
    assert.ok(denied(r), msg);
    assert.ok(re.test(reasonOf(r)), `${msg}: ${reasonOf(r)}`);
  };
  hit(path.join(p.cwd, '.claude'), /is inside \.claude of the project/, 'hook cwd in .claude');
  hit(path.join(p.cwd, '.git', 'hooks'), /is inside \.git of the project/, 'hook cwd in .git');
  hit(path.join(p.cwd, '.claude', 'worktrees', 'w1', '.claude'), /is inside \.claude of the project/, 'hook cwd in a worktree\'s .claude');
  hit(p.out, /is outside the project/, 'hook cwd outside the project, no settings file there');
  hit(path.join(p.cwd, 'jx'), /is outside the project/, 'hook cwd a junction');
  hit(path.join(p.cwd, 'jx', 'sub'), /is outside the project/, 'hook cwd behind a junction');
  assert.ok(denied(at(path.join(p.cwd, '.claude'), 'PowerShell')), 'PowerShell');
  // the project, a subdirectory and a worktree: as before
  allowed(at(p.cwd));
  allowed(at(path.join(p.cwd, 'src')));
  allowed(at(path.join(p.cwd, '.claude', 'worktrees', 'w1')));
  allowed(at(path.join(p.cwd, '.claude', 'worktrees', 'w1', 'src')));
});

test('d9 N-5: every word of env in front of the client that is not a form the guard knows is D-11', () => withView((pre) => {
  const p = ready();
  const line = hc(p);
  const noCwd = line.replace(' --cwd .', '');
  const bad = [
    ['env --ignore-env FOO=1 ', '--ignore-env'], ['env -iv FOO=1 ', '-iv'], ['env -0 FOO=1 ', '-0'], ['env -C .. ', '-C'], ['env --chdir=.. ', '--chdir=..'], ['env --chdir C:/Users/someone ', '--chdir'],
    ['env -C .claude ', '-C'], ['env --argv0=x ', '--argv0=x'], ['env --split-string=FOO=1 ', '--split-string=FOO=1'], ['env --split-string=BASH_ENV=x ', '--split-string=BASH_ENV=x'],
    ['env --block-signal ', '--block-signal'], ['env --debug ', '--debug'], ['env --uns=PATH ', '--uns=PATH'], ['env -vu PATH ', '-vu'], ['env -S FOO=1 ', '-S'], ['env -- ', '--'],
    ['env -u GH_TOKEN -iv ', '-iv'], ['FOO=1 env --debug ', '--debug'],
  ];
  for (const [front, word] of bad) {
    for (const [what, command] of [['with --cwd', `${front}${line}`], ['no --cwd', `${front}${noCwd}`]]) {
      const r = pre(p, command);
      assert.ok(denied(r), `${front}${what}`);
      assert.ok(reasonOf(r).includes(d11(word)), `${front}${what}: ${reasonOf(r)}`);
    }
  }
  // the forms the guard knows are as they were
  allowed(pre(p, `env -u GH_TOKEN ${line}`));
  allowed(pre(p, `env -i ${setOf(p)[0]} ${line}`));
  allowed(pre(p, `env -u GH_TOKEN -u GITHUB_TOKEN ${line}`));
  allowed(pre(p, `env --unset=GH_TOKEN ${line}`));
  allowed(pre(p, `env - ${setOf(p)[0]} ${line}`));
  allowed(pre(p, `env --ignore-environment ${setOf(p)[0]} ${line}`));
  // a segment without hc or herdr is not judged
  allowed(pre(p, 'env --debug true'));
}));

test('d9 N-3: with the profile on, a text that starts claude in a pane is D-9, whatever pane or name; other texts and agent prompt are not judged', () => withView((pre) => {
  const p = ready();
  allowed(pre(p, tabCreate(p, 'a-scout'))); // records the tab
  const DSP = '--dangerously-skip-permissions';
  const refused = [
    [`MSYS_NO_PATHCONV=1 herdr pane run w1:p1 "claude -n a-scout --model sonnet --effort medium ${DSP}"`, 'w1:p1'],
    [`MSYS_NO_PATHCONV=1 herdr pane run w1:p1 claude -n a-scout --model sonnet ${DSP}`, 'w1:p1'],
    [`herdr pane send-text w1:p1 "claude ${DSP}"`, 'w1:p1'],
    [`herdr pane send-keys w1:p1 "claude ${DSP}" enter`, 'w1:p1'],
    [`herdr pane run w9:p9 "claude ${DSP}"`, 'w9:p9'],
    [`herdr pane run w1:p1 "claude.exe -n x"`, 'w1:p1'],
    [`herdr pane run w1:p1 "claude.cmd -n x"`, 'w1:p1'],
    [`herdr pane run w1:p1 "C:/Users/x/.local/bin/claude.exe -n x"`, 'w1:p1'],
    [`herdr pane run w1:p1 "/usr/local/bin/claude -n x"`, 'w1:p1'],
    [`herdr pane run w1:p1 "env GHORC_ROLE=worker claude -n x"`, 'w1:p1'],
    [`herdr pane run w1:p1 "FOO=1 claude -n x"`, 'w1:p1'],
    [`herdr pane run w1:p1 "env -u GH_TOKEN claude -n x"`, 'w1:p1'],
    [`herdr pane run w1:p1 "npm test && claude -n x"`, 'w1:p1'],
    [`herdr pane run w1:p1 "cd src; claude.exe -n x"`, 'w1:p1'],
    [`herdr pane run w1:p1 "true || claude -n x"`, 'w1:p1'],
    [`herdr pane run w1:p1 "ls | claude -n x"`, 'w1:p1'],
    [`hc keys a-runner "claude -n a-x ${DSP}" enter`, 'a-runner'],
    [`hc keys a-scout "claude -n a-x" enter`, 'a-scout'],
    [`hc keys a-runner claude -n a-x enter`, 'a-runner'],
  ];
  for (const [line, shown] of refused) {
    const r = pre(p, line);
    assert.ok(denied(r), line);
    assert.ok(reasonOf(r).includes(d9(p, shown)), `${line}: ${reasonOf(r)}`);
  }
  // the PowerShell tool reads the same texts
  assert.ok(denied(pre(p, `herdr pane run w1:p1 "claude -n a-scout ${DSP}"`, { tool: 'PowerShell' })));
  assert.ok(denied(pre(p, 'herdr pane run w1:p1 "& claude -n a-scout"', { tool: 'PowerShell' })));
  // not judged: texts that start no claude, single keys, the prompt of a running session (a stated limit)
  allowed(pre(p, 'herdr pane run w1:p1 "npm test"'));
  allowed(pre(p, 'herdr pane run w1:p1 "echo claude"'));
  allowed(pre(p, 'herdr pane run w1:p1 "ls claude-notes"'));
  allowed(pre(p, 'herdr pane send-keys w1:p1 "y" enter'));
  allowed(pre(p, 'herdr pane send-keys w1:p1 enter'));
  allowed(pre(p, 'hc keys a-runner "y" enter'));
  allowed(pre(p, `herdr agent prompt w1:p1 "claude ${DSP}"`));
  // profile off: not judged
  const off = fs.realpathSync.native(tmpProject({ tabs: {}, worker: { permissionArgs: [] } }));
  allowed(pre({ cwd: off, sid: sidOf(), bin: BIN }, `herdr pane run w1:p1 "claude ${DSP}"`));
  allowed(pre({ cwd: off, sid: sidOf(), bin: BIN }, `hc keys a-runner "claude ${DSP}" enter`));
}));

test('d9 N-3: an agent start into the pane of a tab recorded for another worker is D-9; a lead or a worker in its own tab\'s pane is not', () => {
  const p = ready();
  const view = viewEnv([tabRow('a-implementer'), tabRow('b-scout', 'w1:t2'), tabRow('lead-x', 'w1:t3')], [paneRow(), paneRow('w1:p2', 'w1:t2'), paneRow('w1:p3', 'w1:t3')]);
  const run = (line) => pre(p, line, { env: view });
  allowed(run(tabCreate(p, 'a-implementer')));
  allowed(run(tabCreate(p, 'b-scout')));
  const start = (name, pane) => `herdr agent start ${name} --kind claude --pane ${pane} -- -n ${name} --model sonnet --effort medium ${p.w.claude}`;
  allowed(run(start('a-implementer', 'w1:p1')));
  allowed(run(start('b-scout', 'w1:p2')));
  // a worker name in another worker's pane: the tab check; a lead name in a worker's pane: the new check
  for (const line of [start('b-scout', 'w1:p1'), start('a-implementer', 'w1:p2'), 'herdr agent start lead-x --kind claude --pane w1:p1 -- -n lead-x --model opus --effort medium', 'herdr agent start lead-x --kind claude --pane w1:p2 -- -n lead-x --model opus --effort medium', 'herdr agent start a-runner --pane w1:p1 -- -n a-runner --model sonnet --effort medium']) {
    const r = run(line);
    assert.ok(denied(r), line);
    assert.ok(reasonOf(r).includes('has no tab that this lead created with the profile\'s environment words'), `${line}: ${reasonOf(r)}`);
  }
  allowed(run('herdr agent start lead-x --kind claude --pane w1:p3 -- -n lead-x --model opus --effort medium'));
  // a pane that the lists cannot place while a worker tab is recorded: refused (a doubt is a refusal); no record: no read
  assert.ok(denied(run('herdr agent start lead-x --kind claude --pane w1:p9 -- -n lead-x --model opus --effort medium')));
  const fresh = ready();
  allowed(pre(fresh, 'herdr agent start lead-x --kind claude --pane w1:p1 -- -n lead-x --model opus --effort medium'));
});

test('d9 N-8: GHORC_DECISION_MS above 6000 counts only in a test run (GHORC_TEST)', () => {
  assert.equal(tabs.decisionMs({}), 6000);
  assert.equal(tabs.decisionMs({ GHORC_DECISION_MS: '60000' }), 6000);
  assert.equal(tabs.decisionMs({ GHORC_DECISION_MS: '20000' }), 6000);
  assert.equal(tabs.decisionMs({ GHORC_DECISION_MS: '6001' }), 6000);
  assert.equal(tabs.decisionMs({ GHORC_DECISION_MS: '6000' }), 6000);
  assert.equal(tabs.decisionMs({ GHORC_DECISION_MS: '5000' }), 5000);
  assert.equal(tabs.decisionMs({ GHORC_DECISION_MS: '1' }), 1);
  assert.equal(tabs.decisionMs({ GHORC_DECISION_MS: 'x' }), 6000);
  assert.equal(tabs.decisionMs({ GHORC_DECISION_MS: '-5' }), 6000);
  assert.equal(tabs.decisionMs({ GHORC_DECISION_MS: '60000', GHORC_TEST: '1' }), 60000);
  assert.equal(tabs.decisionMs({ GHORC_DECISION_MS: '60000', GHORC_TEST: '' }), 6000);
});

// ---- d10: claude typed through another program, a directory change in front of a start, an agent start with a pane that cannot be read ----

test('d10 step 1: a text that runs claude through a wrapper, a shell, an interpreter, a package runner or eval is D-9 for the four commands; texts that only mention the word are allowed', () => withView((pre) => {
  const p = ready();
  allowed(pre(p, tabCreate(p, 'a-scout'))); // records the tab
  const forms = [
    (t) => `herdr pane run w1:p1 '${t}'`,
    (t) => `herdr pane send-text w1:p1 '${t}'`,
    (t) => `herdr pane send-keys w1:p1 '${t}' enter`,
    (t) => `hc keys a-runner '${t}' enter`,
  ];
  const shown = (i) => (i === 3 ? 'a-runner' : 'w1:p1');
  const refused = [
    'bash -c "claude --model x"', 'sh -c claude', 'zsh -lc "claude -n x"', 'cmd /c claude', 'cmd /k claude', 'cmd.exe /c claude.exe', 'powershell -Command "claude"', 'pwsh -c "& claude -n x"',
    'node -e "claude"', 'node -e "spawn(\\"claude\\")"', 'bash -c "cd src && claude"', 'bash -c "bash -c claude"',
    'npx @anthropic-ai/claude-code', 'npx -y @anthropic-ai/claude-code@latest', 'npx claude', 'bunx claude', 'pnpx claude', 'pnpm dlx @anthropic-ai/claude-code', 'yarn dlx claude', 'npm exec claude', 'npm exec --package=@anthropic-ai/claude-code -- claude',
    'nice claude', 'nice -n 5 claude', 'env -i claude', 'env -u GH_TOKEN claude', 'timeout 5 claude', 'timeout -s KILL 5 claude', 'nohup claude', 'sudo -u x claude', 'xargs claude', 'stdbuf -o0 claude', 'exec claude',
    'eval claude', 'eval "claude --x"', 'if true; then claude; fi', '(claude)', '{ claude; }', 'cd src && npx claude', 'true || timeout 5 claude', 'ls | xargs claude', 'wsl claude', 'busybox sh -c claude',
  ];
  forms.forEach((form, i) => {
    for (const t of refused) {
      const r = pre(p, form(t));
      assert.ok(denied(r), form(t));
      assert.ok(reasonOf(r).includes(d9(p, shown(i))), `${form(t)}: ${reasonOf(r)}`);
    }
    for (const t of ['echo claude', 'ls claude-notes', 'git log --grep claude', 'npm test', 'npm exec jest', 'npx jest --watch=false', 'pnpm dlx cowsay hi', 'bash -c ls', 'cmd /c dir', 'node -e 1', 'eval echo hi', 'sudo ls', 'timeout 5 npm test', 'env -i npm test', 'nice make', 'xargs echo claude', 'bash claude-notes.sh', 'cat claude.md']) allowed(pre(p, form(t)), form(t));
  });
  // PowerShell texts
  for (const t of ['Invoke-Expression "claude"', 'iex claude', 'Start-Process claude', 'saps claude.exe', '& claude -n x', 'powershell -Command "claude"']) {
    assert.ok(denied(pre(p, `herdr pane run w1:p1 '${t}'`, { tool: 'PowerShell' })), t);
  }
  allowed(pre(p, "herdr pane run w1:p1 'Get-ChildItem claude-notes'", { tool: 'PowerShell' }));
  allowed(pre(p, "herdr pane run w1:p1 'Write-Host claude'", { tool: 'PowerShell' }));
  // profile off: not judged
  const off = fs.realpathSync.native(tmpProject({ tabs: {}, worker: { permissionArgs: [] } }));
  allowed(pre({ cwd: off, sid: sidOf(), bin: BIN }, "herdr pane run w1:p1 'bash -c claude'"));
}));

test('d10 step 2: a directory change in front of a profiled hc run is refused with D-13 (the start is the first command of its call), with and without --cwd', () => {
  const p = d9Project();
  const line = hc(p);
  const noCwd = line.replace(' --cwd .', '');
  const D13 = /a profiled worker start must be the first command of its call/;
  const fronts = [
    '(cd .claude && %)', '(cd .claude; %)', 'cd .claude; %', 'cd .claude && %', 'cd .claude\n%', 'cd .claude || %', 'pushd .claude && %', 'pushd .claude; %', 'popd; %', 'chdir .claude; %',
    '{ cd .claude; %; }', 'cd .claude;\n%', 'true && cd .claude && %', 'cd "$(pwd)/.claude" && %', 'cd .claude & %',
  ];
  for (const f of fronts) {
    for (const base of [line, noCwd]) {
      const command = f.replace('%', base);
      const r = pre(p, command);
      assert.ok(denied(r), command);
      assert.ok(D13.test(reasonOf(r)), `${command}: ${reasonOf(r)}`);
    }
  }
  const ps = ['Set-Location .claude; %', 'sl .claude; %', 'cd .claude; %', 'Push-Location .claude; %', 'Set-Location .claude\n%', 'if ($true) { Set-Location .claude; % }', 'Set-Location -Path .claude && %'];
  for (const f of ps) {
    for (const base of [line, noCwd]) {
      const command = f.replace('%', base);
      const r = pre(p, command, { tool: 'PowerShell' });
      assert.ok(denied(r), command);
      assert.ok(D13.test(reasonOf(r)), `${command}: ${reasonOf(r)}`);
    }
  }
  // the start alone is as before
  allowed(pre(p, line));
  allowed(pre(p, noCwd));
});

test('d10 step 3: an agent start with a --pane the guard cannot read, or none, is D-9 while a worker tab is recorded; with no record nothing changes', () => {
  const p = ready();
  const view = viewEnv([tabRow('a-implementer'), tabRow('lead-x', 'w1:t3')], [paneRow(), paneRow('w1:p3', 'w1:t3')]);
  const run = (line) => pre(p, line, { env: view });
  const tail = '-- -n lead-x --model opus --effort medium';
  const lines = [
    `herdr agent start lead-x --kind claude --pane $PANE ${tail}`, `herdr agent start lead-x --kind claude --pane "$PANE" ${tail}`, `herdr agent start lead-x --kind claude --pane=$PANE ${tail}`,
    `herdr agent start lead-x --kind claude --pane $(herdr pane list) ${tail}`, `herdr agent start lead-x --kind claude --pane \`herdr pane list\` ${tail}`, `herdr agent start lead-x --kind claude --pane "" ${tail}`,
    `herdr agent start lead-x --kind claude --pane ${tail}`, `herdr agent start lead-x --kind claude ${tail}`, `herdr agent start lead-x --kind claude --tab w1:t1 ${tail}`, `herdr agent start lead-x --kind claude --pane %PANE% ${tail}`,
  ];
  // no record yet: nothing is read, nothing changes
  const fresh = ready();
  const before = lines.map((l) => pre(fresh, l, { env: view }));
  allowed(run('herdr agent start lead-x --kind claude --pane w1:p3 -- -n lead-x --model opus --effort medium'));
  allowed(run(tabCreate(p, 'a-implementer'))); // the record
  for (const l of lines) {
    const r = run(l);
    assert.ok(denied(r), l);
    assert.ok(reasonOf(r).includes(d9(p, 'lead-x')), `${l}: ${reasonOf(r)}`);
  }
  // a pane that is readable and belongs to the lead stays allowed
  allowed(run('herdr agent start lead-x --kind claude --pane w1:p3 -- -n lead-x --model opus --effort medium'));
  // what the lines did with no record, before: the same as before d10 (reported, not asserted for the unreadable ones)
  assert.ok(before.every((r) => r.code === 0));
});

test('d10 step 5: on win32 a start directory with trailing dots or spaces, a short name, a stream, a device name or a \\\\?\\ prefix is judged as Windows resolves it', { skip: !WIN }, () => {
  const p = d9Project();
  fs.mkdirSync(path.join(p.cwd, 'my.dir'), { recursive: true });
  fs.mkdirSync(path.join(p.cwd, '.claude', 'worktrees', 'w1.2'), { recursive: true });
  const kinds = [
    ['hc run', (rel) => pre(p, withCwd(hc(p), rel))],
    ['ps hc run', (rel) => pre(p, withCwd(hc(p), rel), { tool: 'PowerShell' })],
    ['tab create', (rel) => pre(p, withCwd(tabCreate(p, 'a-implementer'), rel))],
  ];
  const hit = /is inside \.(?:git|claude) of the project|is outside the project|is a variable, an expansion or ~/; // //?/ holds a ? the variable rule already refuses
  const refuse = (rel, re = hit) => {
    for (const [what, run] of kinds) {
      const r = run(rel);
      assert.ok(denied(r), `${what} --cwd ${rel}`);
      assert.ok(re.test(reasonOf(r)), `${what} --cwd ${rel}: ${reasonOf(r)}`);
    }
  };
  // the same directory as the protected one: D-15
  for (const [rel, which] of [['.claude.', '.claude'], ['".claude "', '.claude'], ['.claude..', '.claude'], ['".claude. ."', '.claude'], ['.git.', '.git'], ['".git "', '.git'], ['.git./hooks', '.git'], ['.claude./ghorc-out', '.claude'], ['.claude/worktrees.', '.claude'], ['.claude/worktrees/w1/.claude.', '.claude'], ['.claude/worktrees/w1/.git.', '.git'], ['.CLAUDE.', '.claude']]) {
    refuse(rel, new RegExp(`is inside \\${which} of the project`));
  }
  // nothing left of the component, . or .. only, short names, streams, devices, prefixes: the outside text
  for (const rel of ['...', '"src/.. ."', '".. "', '"src/ "', 'CLAUDE~1', '.claude~1', 'PROGRA~1', 'src:x', 'src::DATA', 'NUL', 'con', 'COM1', 'lpt9', 'aux.txt', 'LPT9.x', 'nul.', 'src/NUL']) refuse(rel, /is outside the project/);
  refuse(`//?/${p.cwd.replace(/\\/g, '/')}/src`);
  refuse(`//./${p.cwd.replace(/\\/g, '/')}/src`);
  // allowed: a trailing dot on a harmless name is that name, a dot inside a name is a name
  for (const rel of ['src.', '".claude/worktrees/w1. "'.replace('. "', '"'), 'my.dir', '.claude/worktrees/w1.2', 'my.dir.', 'src/new.']) {
    for (const [what, run] of kinds) allowed(run(rel), `${what} --cwd ${rel}`);
  }
  // the hook cwd, no --cwd (N-7): the same judgement
  const noCwd = hc(p).replace(' --cwd .', '');
  const at = (dir) => runScript('tabs-guard.cjs', { hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: p.sid, cwd: dir, tool_input: { command: noCwd } }, { cwd: dir, env: penv(p) });
  for (const [dir, which] of [['.claude.', '.claude'], ['.claude. .', '.claude'], ['.claude..', '.claude'], ['.git.', '.git'], ['.git./hooks', '.git'], ['.claude/worktrees/w1/.claude.', '.claude']]) {
    const r = at(path.join(p.cwd, dir));
    assert.ok(denied(r), `hook cwd ${dir}`);
    assert.ok(new RegExp(`is inside \\${which} of the project`).test(reasonOf(r)), `hook cwd ${dir}: ${reasonOf(r)}`);
  }
  allowed(at(path.join(p.cwd, 'src.')));
  allowed(at(path.join(p.cwd, 'my.dir')));
  allowed(at(path.join(p.cwd, '.claude', 'worktrees', 'w1.2')));
});

test('d10 step 6: an env behind a wrapper has its options judged as in front of the client; a word the peeling does not know as a wrapper in front of the client is D-11', () => withView((pre) => {
  const p = ready();
  const line = hc(p);
  const noCwd = line.replace(' --cwd .', '');
  const bad = [
    ['nice env -C .. ', '-C'], ['command env -C .. ', '-C'], ['nohup env --chdir=.. ', '--chdir=..'], ['timeout 5 env -C .. ', '-C'], ['exec env -C .. ', '-C'], ['time env -C .. ', '-C'], ['nice -n 5 env -C .. ', '-C'],
    ['/usr/bin/nice env -C .. ', '-C'], ['nice command env --debug ', '--debug'], ['MSYS_NO_PATHCONV=1 nice env -iv ', '-iv'], ['stdbuf -o0 env -S FOO=1 ', '-S'], ['nice env FOO=1 ', 'FOO'],
    ['foo ', 'foo'], ['./wrap.sh ', './wrap.sh'], ['strace ', 'strace'], ['nice foo ', 'foo'],
  ];
  for (const [front, word] of bad) {
    for (const [what, command] of [['with --cwd', `${front}${line}`], ['no --cwd', `${front}${noCwd}`]]) {
      const r = pre(p, command);
      assert.ok(denied(r), `${front}${what}`);
      assert.ok(reasonOf(r).includes(d11(word)), `${front}${what}: ${reasonOf(r)}`);
    }
  }
  // wrappers the peeling knows, with the profile words as they are
  for (const front of ['nice ', 'command ', 'nohup ', 'time ', 'timeout 5 ', 'exec ', 'sudo ', 'nice -n 5 ', 'nice env -u GH_TOKEN ', 'command env -i ' + setOf(p)[0] + ' ']) {
    for (const command of [`${front}${line}`, `${front}${noCwd}`]) allowed(pre(p, command), command);
  }
  // behind a wrapper the start is judged like any start: a word that is not the profile's is refused
  const wrong = line.replace('--permission-mode dontAsk', '--permission-mode bypassPermissions');
  assert.notEqual(wrong, line);
  for (const front of ['nice ', 'command ', 'nohup ', 'timeout 5 ']) assert.ok(denied(pre(p, `${front}${wrong}`)), `${front}wrong profile word`);
  // a text program in the same call that only mentions the client is not a wrapper
  allowed(pre(p, 'echo hc run'));
  allowed(pre(p, 'git log --grep "hc run"'));
}));

test('d10: the documented lead lines (skills/lead/SKILL.md, docs/isolation.md) are still allowed', () => withView((pre) => {
  const p = ready();
  // the profiled starts as the docs print them, then the lead's other documented commands
  allowed(pre(p, tabCreate(p, 'a-implementer')));
  allowed(pre(p, `MSYS_NO_PATHCONV=1 ${tabCreate(p, 'a-scout')}`));
  allowed(pre(p, hc(p)));
  allowed(pre(p, hc(p).replace(' --cwd .', '')));
  allowed(pre(p, agentStart(p, 'a-implementer')));
  for (const line of [
    'MSYS_NO_PATHCONV=1 herdr pane run w1:p1 "Read C:/tmp/out/a-implementer-brief.md and do the task in it."',
    'herdr pane run w1:p1 "Read C:/tmp/out/a-implementer-brief.md and do the task in it."',
    'hc send a-implementer "Read C:/tmp/out/a-implementer-brief.md and do the task in it."',
    'hc keys a-implementer enter',
    'herdr pane send-keys w1:p1 enter',
    'herdr agent wait a-implementer --until idle --until done --until blocked --timeout 600000',
    'herdr agent read a-implementer --source recent-unwrapped',
    'herdr agent list', 'herdr agent get a-implementer', 'herdr pane read w1:p1 --lines 40',
    'hc kill a-implementer; hc rm a-implementer', 'hc wait a-implementer', 'hc ls', 'hc read a-implementer --lines 100',
    'herdr tab close w1:t1',
  ]) allowed(pre(p, line), line);
  allowed(pre(p, `$t = herdr tab create --workspace $env:HERDR_WORKSPACE_ID --no-focus --label a-scout --cwd . ${p.w.herdrEnv}`, { tool: 'PowerShell' }));
}));

test('d10 step 7: the key words of one call typed together spell a claude program', () => withView((pre) => {
  const p = ready();
  allowed(pre(p, tabCreate(p, 'a-scout')));
  const refused = [
    ['herdr pane send-keys w1:p1 c l a u d e Enter', 'w1:p1'],
    ['herdr pane send-keys w1:p1 c l a u d e Return', 'w1:p1'],
    ['herdr pane send-keys w1:p1 C L A U D E Enter', 'w1:p1'],
    ['herdr pane send-keys w1:p1 c l Escape a u d e Enter', 'w1:p1'],
    ['herdr pane send-keys w1:p1 c l a u d e Space - n Space x Enter', 'w1:p1'],
    ['herdr pane send-keys w1:p1 cl a ude Enter', 'w1:p1'],
    ['herdr pane send-keys w1:p1 n p x Space c l a u d e Enter', 'w1:p1'],
    ['hc keys a-runner c l a u d e Enter', 'a-runner'],
    ['hc keys a-runner c l Up a u d e Enter', 'a-runner'],
  ];
  for (const [line, shown] of refused) {
    const r = pre(p, line);
    assert.ok(denied(r), line);
    assert.ok(reasonOf(r).includes(d9(p, shown)), `${line}: ${reasonOf(r)}`);
  }
  for (const line of ['herdr pane send-keys w1:p1 y Enter', 'herdr pane send-keys w1:p1 q', 'herdr pane send-keys w1:p1 Escape', 'herdr pane send-keys w1:p1 esc', 'herdr pane send-keys w1:p1 Enter', 'herdr pane send-keys w1:p1 c Enter', 'herdr pane send-keys w1:p1 c l a Enter', 'herdr pane send-keys w1:p1 y es Enter', 'herdr pane send-keys w1:p1 n p m Space t e s t Enter', 'hc keys a-runner y Enter', 'hc keys a-runner q', 'hc keys a-runner Escape', 'hc keys a-runner c l a u d Enter']) {
    allowed(pre(p, line), line);
  }
}));
