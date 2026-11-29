'use strict';
// Tabs guard, worker clones (isolation.clone): a clone role (isolation.cloneRoles) starts only in its prepared clone (K-1, K-2, K-3),
// a worker in a clone counts as the project's worker, the lead runs nothing in or on a clone (K-4), SessionStart lists the clones and
// the tmp cleanup leaves clones-* alone. The clones are made by the real `clone.cjs prepare`; the start lines are built from the real
// output of `worker-profile.cjs --args` and the pre-start check runs against the fake claude (tests/fake-claude.cjs). With the key
// off the guard behaves as before and reads nothing of the clones (a preload that records every file system call on a path with
// `clones-` in it shows that). No test starts a real claude, herdr or hc.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runScript, isDeny, tmpProject, TEST_TMP } = require('./helpers.cjs');
process.env.GHORC_TMP = TEST_TMP; // the state files, the outbox and the clones of this process equal the ones of the hook processes
delete process.env.CLAUDE_PROJECT_DIR;
delete process.env.GHORC_ROLE;
for (const k of Object.keys(process.env)) if (/^GIT_/i.test(k) && !/^GIT_EXEC_PATH$/i.test(k)) delete process.env[k];
const tabs = require('../scripts/lib/tabs.cjs');
const profile = require('../scripts/lib/profile.cjs');
const clone = require('../scripts/lib/clone.cjs');
const tmp = require('../scripts/lib/tmp.cjs');

const WIN = process.platform === 'win32';
const FAKE = path.join(__dirname, 'fake-claude.cjs');
const BIN = JSON.stringify([process.execPath, FAKE]);
const NONE = JSON.stringify({ result: { agents: [] } });
const hdr = (agents) => JSON.stringify({ result: { agents } });
const hcl = (terminals) => JSON.stringify({ terminals });
const NO_TABS = hcl([]);
const DROP = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];
const ISO = { workerProfile: true, clone: true, commands: ['git status', 'git log', 'hc send'], workerTools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'], envScrub: false, dropEnv: DROP, sandbox: 'auto', allowedDomains: [], denyRead: ['~/.ssh', '~/.aws'] };
const ENV = WIN ? String.raw`"C:\Program Files\Git\usr\bin\env.exe"` : 'env';
const CLAUDE = WIN ? 'claude.exe' : 'claude';
const fwd = (p) => String(p).replace(/\\/g, '/');
const PLUGIN = profile.pluginRoot();

const GIT_VERSION = (() => {
  const r = cp.spawnSync('git', ['--version'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
})();
const GIT_OK = clone.gitVersionOk(GIT_VERSION);
const SKIP = `git older than 2.41 (${GIT_VERSION || 'no git'}); worker clones need git --attr-source`;
const T = (name, fn) => test(name, GIT_OK ? {} : { skip: SKIP }, fn);

let seq = 0;
const sidOf = () => `${String(++seq).padStart(4, '0')}-clone-start-x`;
const git = (dir, args) => {
  const r = cp.spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} -> ${r.status}: ${r.stderr}`);
  return r.stdout.trim();
};
// A project with the pre-start check passed (the fake claude), a git repository with one commit (a clone is made from a commit) and
// the clone key on (iso overrides)
function project(iso = {}, extra = {}) {
  const cwd = fs.realpathSync.native(tmpProject({ tabs: {}, isolation: { ...ISO, ...iso }, checks: { fast: 'npm test' }, worker: { permissionArgs: [] }, handoff: { candidatePermissionArgs: [] }, ...extra }));
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'one\ntwo\nthree\n');
  git(cwd, ['init', '-q', '-b', 'main']);
  git(cwd, ['config', 'core.autocrlf', 'false']);
  git(cwd, ['config', 'user.name', 't']);
  git(cwd, ['config', 'user.email', 't@x']);
  git(cwd, ['add', '-A']);
  git(cwd, ['commit', '-q', '-m', 'base']);
  return { cwd, sid: sidOf(), bin: BIN };
}
function cli(p, script, mode, env = {}) {
  const r = runScript(script, '', { args: [...mode, '--cwd', p.cwd], env: { GHORC_TMP: TEST_TMP, GHORC_CLAUDE_BIN: p.bin, GHORC_CAPACITY_HC_JSON: NO_TABS, ...env } });
  return { ...r, lines: r.out.split(/\r?\n/).filter(Boolean) };
}
function ready(iso = {}, extra = {}, before = null) {
  const p = project(iso, extra);
  if (before) before(p); // e.g. the project's own .claude/settings.json, which the check records
  const c = cli(p, 'worker-profile.cjs', ['--canary'], { GHORC_FAKE_CLAUDE_MODE: 'ok' });
  assert.equal(c.lines[c.lines.length - 1], 'verdict: ok', c.out + c.err);
  const r = cli(p, 'worker-profile.cjs', ['--args']);
  assert.equal(r.code, 0, r.out + r.err);
  const get = (label) => {
    const l = r.lines.find((x) => x.startsWith(`${label}: `));
    assert.ok(l, `${label} line in ${r.out}`);
    return l.slice(label.length + 2);
  };
  p.w = { claude: get('claude'), hcEnv: get('hc env'), herdrEnv: get('herdr env'), outbox: get('outbox'), check: get('check') };
  assert.match(p.w.check, /worker starts are allowed/);
  p.D = fwd(clone.clonesDir(p.cwd));
  p.C = (name) => `${p.D}/${name}`;
  return p;
}
const prepare = (p, name, from = 'HEAD') => {
  const r = cli(p, 'clone.cjs', ['prepare', '--name', name, '--from', from]);
  assert.equal(r.code, 0, r.out + r.err);
  p.D = fwd(clone.clonesDir(p.cwd));
  return r;
};
const entryFile = (p, name) => path.join(clone.metaDir(p.cwd), `${name}.json`);
// an entry of another state or name, made from a real one (the schema is clone.cjs's)
function entryAs(p, from, name, patch = {}) {
  const e = { ...JSON.parse(fs.readFileSync(entryFile(p, from), 'utf8')), name, ...patch };
  fs.writeFileSync(entryFile(p, name), `${JSON.stringify(e, null, 2)}\n`);
}
const cfgOf = (p) => JSON.parse(fs.readFileSync(path.join(p.cwd, '.claude', 'ghorc.json'), 'utf8'));
const setCfg = (p, fn) => {
  const c = cfgOf(p);
  fn(c);
  fs.writeFileSync(path.join(p.cwd, '.claude', 'ghorc.json'), JSON.stringify(c));
};

// GHORC_DECISION_MS: the decision deadline of a hook run (6 s) is long enough alone, but not for a start whose state is read in a child
// process while the whole suite runs; the deadline tests below unset it. A value above 6000 counts only with GHORC_TEST set
// (d9, N-8), the seam that marks a test run, so it is set here too
const penv = (p, env = {}) => ({ CLAUDE_PROJECT_DIR: p.cwd, GHORC_CLAUDE_BIN: p.bin, GHORC_CAPACITY_HERDR_JSON: NONE, GHORC_CAPACITY_HC_JSON: NO_TABS, HERDR_WORKSPACE_ID: 'w1', GHORC_DECISION_MS: '60000', GHORC_TEST: '1', ...env });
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
const fixedOf = (why) => /Corrected form: (.*)/.exec(why)[1];
// the violation lines of a refusal, in order (`- text`)
const lines = (why) => why.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2));

const TASK = (p, name) => `"Read ${p.w.outbox}/${name}-brief.md and do the task in it."`;
// the printed hc start with `--cwd <cwd>` (null: no --cwd); each part can be replaced
function hc(p, name, cwd, o = {}) {
  const has = (k) => o[k] !== undefined;
  return [
    `hc run --bg --name ${name}`,
    cwd === null ? '' : `--cwd ${cwd}`,
    `${ENV} ${p.w.hcEnv}`,
    has('prog') ? o.prog : CLAUDE,
    has('prog') ? '' : `-n ${name} --model sonnet --effort medium`,
    has('prog') ? '' : p.w.claude,
    has('prompt') ? o.prompt : TASK(p, name),
  ]
    .filter((x) => x !== '')
    .join(' ');
}
const WS = '--workspace $HERDR_WORKSPACE_ID --no-focus';
const tabCreate = (p, label, cwd, env = p.w.herdrEnv) => `herdr tab create ${WS} --label ${label} --cwd ${cwd} ${env}`.trim();
const agentStart = (p, name) => `herdr agent start ${name} --kind claude --pane w1:p1 -- -n ${name} --model sonnet --effort medium ${p.w.claude}`;
const tabRow = (label, tab = 'w1:t1', ws = 'w1') => ({ agent_status: 'unknown', focused: false, label, number: 1, pane_count: 1, tab_id: tab, workspace_id: ws });
const paneRow = (pane = 'w1:p1', tab = 'w1:t1', ws = 'w1') => ({ agent_status: 'unknown', cwd: '/x', focused: false, pane_id: pane, revision: 0, tab_id: tab, terminal_id: 'term-1', workspace_id: ws });
const goodView = (name) => ({ GHORC_HERDR_TABS_JSON: JSON.stringify({ result: { tabs: [tabRow(name)] } }), GHORC_HERDR_PANES_JSON: JSON.stringify({ result: { panes: [paneRow()] } }) });

// the K texts, as the spec writes them
const K1 = (n, kind) => `clone: ${n} has no prepared clone; while isolation.clone is on a ${kind} works in one: node "${PLUGIN}/scripts/clone.cjs" prepare --name ${n} --from <rev>, then start it with --cwd <the printed clone>.`;
const K2 = (n, C) => `clone: ${n} starts only in its own clone: --cwd ${C}.`;
const K3 = (n) => `clone: ${n}'s clone is not ready (state preparing); drop it and prepare again.`;
const K4 = (where, n) => `clone: the lead runs nothing in or on a clone (${where}): its files and .git are the worker's, and git config there runs programs (core.fsmonitor, core.pager, aliases). Read its files with the Read tool; take the result with node "${PLUGIN}/scripts/clone.cjs" take --name ${n}.`;
const D9 = (n) => `worker profile: ${n} has no tab that this lead created with the profile's environment words; create it first (herdr tab create ... --label ${n} with the words of node "${PLUGIN}/scripts/worker-profile.cjs" --args), then start the worker in that tab's pane.`;

// a preload that records every file system call on a path with `clones-` in it, so "no registry is read" is observed
const SPY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-spy-'));
process.on('exit', () => fs.rmSync(SPY_DIR, { recursive: true, force: true }));
const SPY = path.join(SPY_DIR, 'spy.cjs');
fs.writeFileSync(
  SPY,
  `const fs = require('node:fs');
const log = process.env.GHORC_SPY_LOG;
const rec = (op, p) => { try { if (log && /clones-/i.test(String(p))) fs.appendFileSync(log, op + ' ' + p + '\\n'); } catch {} };
for (const fn of ['readFileSync', 'readdirSync', 'lstatSync', 'statSync', 'openSync', 'existsSync', 'accessSync', 'opendirSync']) {
  const o = fs[fn];
  if (typeof o === 'function') fs[fn] = function (p, ...r) { rec(fn, p); return o.call(this, p, ...r); };
}
const o = fs.realpathSync;
const n = o.native;
fs.realpathSync = function (p, ...r) { rec('realpathSync', p); return o.call(this, p, ...r); };
fs.realpathSync.native = function (p, ...r) { rec('realpathSync.native', p); return n.call(this, p, ...r); };
`,
);
let spySeq = 0;
// run `fn(env)` with the spy on; -> the recorded calls as lines
function spied(fn) {
  const log = path.join(SPY_DIR, `log-${++spySeq}.txt`);
  fn({ NODE_OPTIONS: `--require "${fwd(SPY)}"`, GHORC_SPY_LOG: log });
  try {
    return fs.readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

// ---- the shared project: clones a-implementer, b-scout (ready), c-reviewer (preparing) ----
let shared = null;
function fx() {
  if (shared) return shared;
  const p = ready();
  prepare(p, 'a-implementer');
  prepare(p, 'b-scout');
  entryAs(p, 'a-implementer', 'c-reviewer', { state: 'preparing' });
  shared = p;
  return p;
}

// ---- starts ----

T('clone on: an hc start in the prepared clone is allowed', () => {
  const p = fx();
  allowed(pre(p, hc(p, 'a-implementer', p.C('a-implementer'))));
  allowed(pre(p, hc(p, 'a-implementer', p.C('a-implementer')), { tool: 'PowerShell' }), 'PowerShell');
  allowed(pre(p, hc(p, 'b-scout', p.C('b-scout'))));
  allowed(pre(p, hc(p, 'a-implementer', p.C('a-implementer'), { prompt: '' })));
  // the = form, a trailing slash, and on Windows another letter case: all the same directory
  allowed(pre(p, hc(p, 'a-implementer', `${p.C('a-implementer')}/`).replace('--cwd ', '--cwd=').replace('--cwd= ', '--cwd=')), '--cwd=<C>/');
  if (WIN) allowed(pre(p, hc(p, 'a-implementer', p.C('a-implementer').toUpperCase())), 'upper case');
});

T('clone on: an hc start without --cwd, in the project, in a subdirectory or in another worker\'s clone is K-2 with the corrected form', () => {
  const p = fx();
  const C = p.C('a-implementer');
  const k2 = K2('a-implementer', C);
  const cases = {
    'no --cwd': hc(p, 'a-implementer', null),
    'the project': hc(p, 'a-implementer', '.'),
    'the project root as a path': hc(p, 'a-implementer', fwd(p.cwd)),
    'a subdirectory of its clone': hc(p, 'a-implementer', `${C}/src`),
    "another worker's clone": hc(p, 'a-implementer', p.C('b-scout')),
    'the clones directory': hc(p, 'a-implementer', p.D),
    '$PWD': hc(p, 'a-implementer', '$PWD'),
    'a variable': hc(p, 'a-implementer', '$SOMEWHERE'),
    '--cwd=<project>': hc(p, 'a-implementer', null).replace('--bg --name a-implementer', '--bg --name a-implementer --cwd=.'),
  };
  for (const [label, line] of Object.entries(cases)) {
    const r = pre(p, line);
    assert.ok(denied(r), label);
    const why = reasonOf(r);
    assert.ok(lines(why).includes(k2), `${label}: ${why}`);
    const fixed = fixedOf(why);
    assert.ok(fixed.includes(`--cwd ${C}`) || fixed.includes(`--cwd=${C}`), `${label}: ${fixed}`);
    if (label === 'no --cwd') assert.ok(fixed.includes(`--name a-implementer --cwd ${C} `), fixed); // inserted right after --name <n>
    allowed(pre(p, fixed), `${label}: the corrected form: ${fixed}`);
  }
});

T('clone on: no clone is K-1 and nothing about --cwd; a preparing entry is K-3; both come before the profile words', () => {
  const p = fx();
  // b-implementer has no entry: K-1, no K-2 whatever --cwd says
  for (const cwd of [null, '.', p.C('b-implementer')]) {
    const r = pre(p, hc(p, 'b-implementer', cwd));
    assert.ok(denied(r));
    assert.deepEqual(lines(reasonOf(r)), [K1('b-implementer', 'implementer')], String(cwd));
  }
  // with the profile words missing as well the first line is still the clone text
  const noWords = pre(p, hc(p, 'b-implementer', null, {}).replace(p.w.claude, ''));
  assert.ok(denied(noWords));
  const first = lines(reasonOf(noWords));
  assert.equal(first[0], K1('b-implementer', 'implementer'));
  assert.ok(first.some((l) => l.startsWith('worker profile: the profile words are missing')), first.join('\n'));
  // a preparing entry
  for (const cwd of [null, '.', p.C('c-reviewer')]) {
    const r = pre(p, hc(p, 'c-reviewer', cwd));
    assert.ok(denied(r));
    assert.deepEqual(lines(reasonOf(r)), [K3('c-reviewer')], String(cwd));
  }
  // an entry that is not valid JSON, one of another root and one that is a directory are no entry
  fs.writeFileSync(entryFile(p, 'd-scout'), '{ not json');
  assert.deepEqual(lines(reasonOf(pre(p, hc(p, 'd-scout', p.C('d-scout'))))), [K1('d-scout', 'scout')]);
  entryAs(p, 'a-implementer', 'e-scout', { root: path.join(os.tmpdir(), 'somewhere-else') });
  assert.deepEqual(lines(reasonOf(pre(p, hc(p, 'e-scout', p.C('e-scout'))))), [K1('e-scout', 'scout')]);
  fs.mkdirSync(entryFile(p, 'f-scout'));
  assert.deepEqual(lines(reasonOf(pre(p, hc(p, 'f-scout', p.C('f-scout'))))), [K1('f-scout', 'scout')]);
  // the shared project keeps only its three clones
  for (const n of ['d-scout', 'e-scout']) fs.rmSync(entryFile(p, n), { force: true });
  fs.rmSync(entryFile(p, 'f-scout'), { recursive: true, force: true });
});

T('clone on: herdr tab create and agent start', () => {
  const p = fx();
  const C = p.C('a-implementer');
  // the tab in its clone: allowed, no "outside the project"
  allowed(pre(p, tabCreate(p, 'a-implementer', C)));
  allowed(pre(p, tabCreate(p, 'b-scout', p.C('b-scout'))));
  // the project, a subdirectory, another clone: K-2
  for (const cwd of ['.', `${C}/src`, p.C('b-scout')]) {
    const r = pre(p, tabCreate(p, 'a-implementer', cwd));
    assert.ok(denied(r), cwd);
    assert.ok(lines(reasonOf(r)).includes(K2('a-implementer', C)), reasonOf(r));
    assert.ok(fixedOf(reasonOf(r)).includes(`--cwd ${C}`), reasonOf(r));
  }
  // no --cwd: K-2 and the generic missing line; the corrected form carries the clone
  const none = pre(p, `herdr tab create ${WS} --label a-implementer ${p.w.herdrEnv}`);
  assert.ok(denied(none));
  assert.ok(lines(reasonOf(none)).includes(K2('a-implementer', C)), reasonOf(none));
  assert.ok(fixedOf(reasonOf(none)).includes(`--cwd ${C}`) && !fixedOf(reasonOf(none)).includes('<dir>'), fixedOf(reasonOf(none)));
  // no clone / preparing
  assert.deepEqual(lines(reasonOf(pre(p, tabCreate(p, 'b-implementer', '.')))), [K1('b-implementer', 'implementer')]);
  assert.deepEqual(lines(reasonOf(pre(p, tabCreate(p, 'c-reviewer', p.C('c-reviewer'))))), [K3('c-reviewer')]);
  // any label may stand in a clone: a path under the clones directory is not "outside the project", but another name is K-2
  const other = pre(p, tabCreate(p, 'a-integrator', C));
  assert.ok(denied(other));
  assert.ok(lines(reasonOf(other)).includes(K2('a-integrator', p.C('a-integrator'))), reasonOf(other));
  assert.equal(reasonOf(other).includes('is outside the project'), false);
  // agent start: an entry for the name must exist and not be preparing; with a recorded profiled tab it is allowed
  const view = goodView('a-implementer');
  const noEntry = pre(p, agentStart(p, 'b-implementer'), { env: goodView('b-implementer') });
  assert.ok(denied(noEntry));
  assert.equal(lines(reasonOf(noEntry))[0], K1('b-implementer', 'implementer'));
  assert.deepEqual(lines(reasonOf(pre(p, agentStart(p, 'c-reviewer')))).slice(0, 1), [K3('c-reviewer')]);
  // the entry exists but the tab was not created by this lead (a session of its own): D-9, and only D-9
  p.sid = sidOf();
  const noTab = pre(p, agentStart(p, 'a-implementer'), { env: view });
  assert.ok(denied(noTab));
  assert.deepEqual(lines(reasonOf(noTab)), [D9('a-implementer')]);
  allowed(pre(p, tabCreate(p, 'a-implementer', C)));
  allowed(pre(p, agentStart(p, 'a-implementer'), { env: view }));
});

// ---- d8 M-3 (D-14) for a clone start: the effective start directory is the clone ----

const D14 = (cwd, root) => `worker profile: ${cwd}/.claude/settings.json is not the file the pre-start check ran with (${root}/.claude/settings.json); make the two the same, or start the worker in the project directory.`;

T('clone on + D-14: the clone\'s .claude/settings.json must be the file the pre-start check ran with', () => {
  const same = '{"model":"sonnet"}';
  const p = ready({}, {}, (q) => fs.writeFileSync(path.join(q.cwd, '.claude', 'settings.json'), same));
  for (const n of ['a-implementer', 'b-scout', 'a-reviewer']) prepare(p, n);
  const put = (n, content) => {
    const dir = path.join(clone.clonesDir(p.cwd), n, '.claude');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'settings.json');
    if (content === null) fs.rmSync(f, { force: true });
    else fs.writeFileSync(f, content);
  };
  const root = fwd(p.cwd);
  const refused14 = (r, n, msg) => {
    assert.ok(denied(r), msg);
    assert.ok(reasonOf(r).includes(D14(p.C(n), root)), `${msg}: ${reasonOf(r)}`);
  };
  // the same bytes as the root's: allowed, on hc run (both shells) and on herdr tab create
  put('a-implementer', same);
  allowed(pre(p, hc(p, 'a-implementer', p.C('a-implementer'))), 'hc run, same bytes');
  allowed(pre(p, hc(p, 'a-implementer', p.C('a-implementer')), { tool: 'PowerShell' }), 'ps hc run, same bytes');
  allowed(pre(p, tabCreate(p, 'a-implementer', p.C('a-implementer'))), 'tab create, same bytes');
  // another content: D-14 with the clone path
  put('a-implementer', '{"model":"opus"}');
  refused14(pre(p, hc(p, 'a-implementer', p.C('a-implementer'))), 'a-implementer', 'hc run, another content');
  refused14(pre(p, hc(p, 'a-implementer', p.C('a-implementer')), { tool: 'PowerShell' }), 'a-implementer', 'ps hc run, another content');
  refused14(pre(p, tabCreate(p, 'a-implementer', p.C('a-implementer'))), 'a-implementer', 'tab create, another content');
  // no file while the root has one
  put('b-scout', null);
  refused14(pre(p, hc(p, 'b-scout', p.C('b-scout'))), 'b-scout', 'hc run, no file');
  refused14(pre(p, tabCreate(p, 'b-scout', p.C('b-scout'))), 'b-scout', 'tab create, no file');
  // the clone rules still come first for another name: its clone is not the one named
  assert.deepEqual(lines(reasonOf(pre(p, hc(p, 'a-reviewer', p.C('a-implementer'))))).filter((l) => l.startsWith('clone:')), [K2('a-reviewer', p.C('a-reviewer'))]);
  // a root without a settings file: a clone without one is the same (no comparison fails), a clone with one differs
  const q = ready();
  prepare(q, 'a-implementer');
  allowed(pre(q, hc(q, 'a-implementer', q.C('a-implementer'))), 'neither has a file');
  const dir = path.join(clone.clonesDir(q.cwd), 'a-implementer', '.claude');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), same);
  const r = pre(q, hc(q, 'a-implementer', q.C('a-implementer')));
  assert.ok(denied(r) && reasonOf(r).includes(D14(q.C('a-implementer'), fwd(q.cwd))), reasonOf(r));
});

T('clone on: a clone worker start with a variable is D-8, and the other profile rules apply on top of the clone ones', () => {
  const p = fx();
  const C = p.C('a-implementer');
  const r = pre(p, hc(p, 'a-implementer', C).replace('--model sonnet', '--model $M'));
  assert.ok(denied(r));
  assert.ok(lines(reasonOf(r)).includes('worker profile: $M is a variable or substitution in a worker start; while isolation.workerProfile is on the guard must see every word as it will run. Write the value out.'), reasonOf(r));
  assert.equal(lines(reasonOf(r)).some((l) => l.startsWith('clone:')), false, reasonOf(r));
  // herdr tab create with a variable word
  const t = pre(p, tabCreate(p, 'a-implementer', C, `${p.w.herdrEnv} --env X=$Y`));
  assert.ok(denied(t));
  assert.ok(lines(reasonOf(t)).some((l) => l.startsWith('worker profile: --env X=$Y is a variable')) || /\$Y/.test(reasonOf(t)), reasonOf(t));
  // a missing environment word, a forbidden option and missing words are named next to the clone's text
  const wrong = pre(p, hc(p, 'a-implementer', null).replace(`${ENV} ${p.w.hcEnv}`, ENV).replace(p.w.claude, '--dangerously-skip-permissions'));
  assert.ok(denied(wrong));
  const ls = lines(reasonOf(wrong));
  assert.equal(ls[0], K2('a-implementer', C));
  assert.ok(ls.some((l) => /--dangerously-skip-permissions is not allowed/.test(l)), ls.join('\n'));
  assert.ok(ls.some((l) => /GHORC_ROLE=worker is missing/.test(l)), ls.join('\n'));
  assert.ok(ls.some((l) => /the profile words are missing or out of order/.test(l)), ls.join('\n'));
  // the start state (the pre-start check) still counts: a failed check refuses a start that is right in every other way
  const bad = project();
  bad.w = ready().w; // the words only; the project `bad` has no verdict
  entryAs(p, 'a-implementer', 'a-implementer'); // untouched
});

T('clone on: a clone role started with a program that is not claude, and a non-clone role in a clone', () => {
  const p = fx();
  const C = p.C('a-implementer');
  // a shell in its clone is the lead running something there
  const r = pre(p, hc(p, 'a-implementer', C, { prog: 'bash -c "git status"', prompt: '' }));
  assert.ok(denied(r));
  assert.ok(lines(reasonOf(r)).includes(K4(C, 'a-implementer')), reasonOf(r));
  // an integrator (not a clone role) starts as before in the project or a worktree, not in a clone
  allowed(pre(p, hc(p, 'a-integrator', '.')));
  allowed(pre(p, hc(p, 'a-integrator', `${fwd(p.cwd)}/.claude/worktrees/x`)));
  for (const cwd of [C, `${C}/src`, p.D, p.C('b-scout')]) {
    const k = pre(p, hc(p, 'a-integrator', cwd));
    assert.ok(denied(k), cwd);
    assert.ok(lines(reasonOf(k)).includes(K2('a-integrator', p.C('a-integrator'))), reasonOf(k));
  }
  // a lead name or a long-lived name in a clone is refused too
  assert.ok(lines(reasonOf(pre(p, hc(p, 'lead-x', C)))).includes(K2('lead-x', p.C('lead-x'))));
  // a --cwd the guard cannot read, on a worker that is not a clone role
  assert.ok(lines(reasonOf(pre(p, hc(p, 'a-integrator', '$SOMEWHERE')))).includes(K2('a-integrator', p.C('a-integrator'))));
});

T('clone on: a path that leads into a clone through a link is not the clone', () => {
  const p = fx();
  const C = p.C('a-implementer');
  const lnk = path.join(p.cwd, 'viaLink');
  try {
    fs.symlinkSync(clone.cloneDir(p.cwd, 'a-implementer'), lnk, WIN ? 'junction' : 'dir');
  } catch {
    return; // links cannot be made here
  }
  // for the clone role it is not exactly <D>/<n> as written; for another role it is a place under D
  assert.ok(lines(reasonOf(pre(p, hc(p, 'a-implementer', fwd(lnk))))).includes(K2('a-implementer', C)));
  assert.ok(lines(reasonOf(pre(p, hc(p, 'a-integrator', fwd(lnk))))).includes(K2('a-integrator', p.C('a-integrator'))));
  fs.rmSync(lnk, { recursive: true, force: true });
});

// ---- the registry is read at a start only ----

T('clone on: what is read per command (registry files only at a clone start)', () => {
  const p = fx();
  const C = p.C('a-implementer');
  const ordinary = spied((e) => allowed(pre(p, 'git status', { env: e })));
  assert.equal(ordinary.some((l) => /\.meta/i.test(l)), false, ordinary.join('\n'));
  const worker = spied((e) => allowed(pre(p, hc(p, 'a-implementer', C), { env: e })));
  const reads = worker.filter((l) => /\.meta/i.test(l));
  assert.ok(reads.some((l) => /readFileSync .*a-implementer\.json/i.test(l)), worker.join('\n'));
  assert.equal(reads.filter((l) => /readFileSync/.test(l)).length, 1, worker.join('\n')); // one small JSON read
  assert.equal(worker.some((l) => /readdirSync/.test(l)), false, worker.join('\n'));
  // a start that is not a clone role reads no entry
  const integrator = spied((e) => allowed(pre(p, hc(p, 'a-integrator', '.'), { env: e })));
  assert.equal(integrator.some((l) => /\.meta/i.test(l)), false, integrator.join('\n'));
});

// ---- the key off: as before, nothing read ----

T('clone off: no clone rule, no attribution, no SessionStart line, and no registry read', () => {
  const q = ready();
  prepare(q, 'a-implementer');
  setCfg(q, (c) => {
    c.isolation.clone = false;
  });
  const C = q.C('a-implementer');
  // the starts of 0.12.0 with the worker profile: an hc start in the project (the cwd rule of a profiled hc run, d8), a clone role without
  // a clone; a clone directory is outside the project here, as for tab create below
  const log = spied((e) => {
    allowed(pre(q, hc(q, 'a-implementer', null), { env: e }), 'no --cwd');
    allowed(pre(q, hc(q, 'a-implementer', '.'), { env: e }), 'the project');
    const inClone = pre(q, hc(q, 'a-implementer', C), { env: e });
    assert.ok(denied(inClone), 'in a clone directory');
    assert.match(reasonOf(inClone), /--cwd .* is outside the project/);
    assert.equal(reasonOf(inClone).includes('clone:'), false);
    allowed(pre(q, hc(q, 'b-implementer', '.'), { env: e }), 'no clone at all');
    allowed(pre(q, `git -C ${C} log`, { env: e }), 'the lead names a clone');
    allowed(pre(q, 'git status', { env: e }));
    const tab = pre(q, tabCreate(q, 'a-implementer', C), { env: e });
    assert.ok(denied(tab));
    assert.match(reasonOf(tab), /--cwd .* is outside the project/); // as in 0.12.0
    assert.equal(reasonOf(tab).includes('clone:'), false);
    // a worker of the clone directory is not counted (the cwd is outside the project)
    const row = { agent_status: 'working', cwd: C, name: 'a-implementer', pane_id: 'w1:p1', tab_id: 'w1:t1', workspace_id: 'w1' };
    const m = runScript('tabs-guard.cjs', { hook_event_name: 'UserPromptSubmit', session_id: q.sid, cwd: q.cwd }, { cwd: q.cwd, env: { CLAUDE_PROJECT_DIR: q.cwd, GHORC_CLAUDE_BIN: q.bin, GHORC_CAPACITY_HERDR_JSON: hdr([row]), ...e } });
    assert.equal(m.out, '');
    const s = runScript('tabs-guard.cjs', { hook_event_name: 'SessionStart', source: 'startup', session_id: q.sid, cwd: q.cwd }, { cwd: q.cwd, env: { CLAUDE_PROJECT_DIR: q.cwd, GHORC_CLAUDE_BIN: q.bin, GHORC_CAPACITY_HERDR_JSON: NONE, ...e } });
    assert.equal(s.out, '');
  });
  assert.deepEqual(log, [], log.join('\n'));
  // the settings: the key needs the profile
  assert.equal(tabs.settings({ isolation: { clone: true } }).clone, false);
  assert.equal(tabs.settings({ isolation: { workerProfile: true } }).clone, false);
  assert.equal(tabs.settings({ isolation: { workerProfile: true, clone: 'yes' } }).clone, false);
  assert.equal(tabs.settings({}).clone, false);
  assert.deepEqual(tabs.settings({ isolation: { workerProfile: true } }).cloneRoles, []);
  assert.deepEqual(tabs.settings({ isolation: { workerProfile: true, clone: true } }).cloneRoles, ['implementer', 'reviewer', 'reviewer-critical', 'scout']);
  assert.deepEqual(tabs.settings({ isolation: { workerProfile: true, clone: true, cloneRoles: ['scout', 'integrator', 'nope'] } }).cloneRoles, ['scout', 'integrator']);
  assert.deepEqual(tabs.settings({ isolation: { workerProfile: true, clone: true, cloneRoles: 'scout' } }).cloneRoles, ['implementer', 'reviewer', 'reviewer-critical', 'scout']);
  assert.deepEqual(tabs.clonesKey(q.cwd, tabs.settings(cfgOf(q))), []);
});

// ---- attribution ----

const NAME = 'a-implementer';
const ago = (min) => Date.now() - min * 60000;
const ctxOf = (r) => JSON.parse(r.out).hookSpecificOutput.additionalContext;
const monEnv = (p, env) => ({ CLAUDE_PROJECT_DIR: p.cwd, GHORC_CLAUDE_BIN: p.bin, GHORC_CAPACITY_HERDR_JSON: undefined, GHORC_CAPACITY_HC_JSON: undefined, HC_TERMINAL_ID: 'self1', ...env });
const mon = (p, event, env = {}, input = {}) => runScript('tabs-guard.cjs', { hook_event_name: event, session_id: p.sid, cwd: p.cwd, ...input }, { cwd: p.cwd, env: monEnv(p, env) });
const herdrRow = (name, status, cwd, extra = {}) => ({ name, agent_status: status, cwd, pane_id: 'w1:p1', tab_id: 'w1:t1', workspace_id: 'w1', ...extra });
const term = (name, status, extra = {}) => ({ address: `t-${name}`, name, parent: 'self1', state: 'live', status, agent: 'claude-code', ...extra });
const outboxFile = (p, name = NAME) => path.join(profile.outboxDir(p.cwd), `${name}.md`);
function put(file, lastLine) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `# report\n\ntext\n${lastLine}\n`);
}
const seed = (p, tasked = ago(8)) => fs.writeFileSync(tabs.stateFile(p.sid), JSON.stringify({ workers: { [NAME]: { firstSeen: ago(30), status: 'idle', statusSince: ago(5), notified: false, worked: true } }, tasked: { [NAME]: tasked } }));

T('clone on: inventory, flags and result lines of a worker in a clone (herdr)', () => {
  const p = fx();
  p.sid = sidOf();
  const C = p.C('a-implementer');
  const env = (rows) => ({ GHORC_CAPACITY_HERDR_JSON: hdr(rows), HERDR_WORKSPACE_ID: 'w1' });
  // listed: its tabs: line names it
  const live = ctxOf(mon(p, 'UserPromptSubmit', env([herdrRow(NAME, 'working', C)])));
  assert.match(live, /^tabs: 1 live \(a-implementer working \d+m\)/);
  // a worker of the project's own directory counts as before, a worker of another place does not
  assert.match(ctxOf(mon(p, 'UserPromptSubmit', env([herdrRow(NAME, 'working', p.cwd)]))), /tabs: 1 live/);
  assert.equal(mon(p, 'UserPromptSubmit', env([herdrRow(NAME, 'working', path.join(os.tmpdir(), 'elsewhere'))])).out, '');
  // a result line in the outbox after a recorded send: FINISHED
  put(outboxFile(p), `DONE ${NAME}`);
  seed(p);
  const done = ctxOf(mon(p, 'UserPromptSubmit', env([herdrRow(NAME, 'idle', C)])));
  assert.match(done, /tabs FINISHED: a-implementer wrote "DONE a-implementer" but its tab is still open/);
  // no result line: NORESULT names the outbox report
  fs.rmSync(outboxFile(p));
  seed(p);
  const none = ctxOf(mon(p, 'UserPromptSubmit', env([herdrRow(NAME, 'idle', C)])));
  assert.match(none, /tabs NORESULT: a-implementer is idle and has no fresh result line/);
  assert.ok(none.includes(`Expected report: ${path.resolve(profile.outboxDir(p.cwd), `${NAME}.md`)}.`), none);
  // BLOCKED
  assert.match(ctxOf(mon(p, 'UserPromptSubmit', env([herdrRow(NAME, 'blocked', C)]))), /tabs BLOCKED: a-implementer waits on a dialog/);
  // GONE: seen before, no longer listed, no result line
  seed(p);
  assert.match(ctxOf(mon(p, 'UserPromptSubmit', env([]))), /tabs GONE: a-implementer left herdr agent list without a result line/);
  // a name that breaks the policy in a clone is listed as BADNAME
  assert.match(ctxOf(mon(p, 'UserPromptSubmit', env([herdrRow('Bad_Name', 'idle', C)]))), /tabs BADNAME: "Bad_Name"/);
});

T('clone on: an hc row of another parent in a clone counts (after a handoff), and the limits count it', () => {
  const p = fx();
  p.sid = sidOf();
  const C = p.C('a-implementer');
  const row = term(NAME, 'working', { cwd: C, parent: 'other-lead' });
  const hcEnv = (rows) => ({ GHORC_CAPACITY_HC_JSON: hcl(rows), HC_TERMINAL_ID: 'self1' });
  assert.match(ctxOf(mon(p, 'UserPromptSubmit', hcEnv([row]))), /^tabs: 1 live \(a-implementer working \d+m\)/);
  // the same row outside the project and the clones is not this lead's
  assert.equal(mon(p, 'UserPromptSubmit', hcEnv([{ ...row, cwd: path.join(os.tmpdir(), 'elsewhere') }])).out, '');
  // tabs.maxWorkers 1 with that row live: a second start gets the limit text, a start of a different kind of worker too
  setCfg(p, (c) => {
    c.tabs.maxWorkers = 1;
  });
  try {
    const r = pre(p, hc(p, 'b-scout', p.C('b-scout')), { env: hcEnv([row]) });
    assert.ok(denied(r));
    assert.deepEqual(lines(reasonOf(r)), ['1 agent workers are already live (tabs.maxWorkers is 1: a-implementer): accept and close a finished one first (hc kill <name>; hc rm <name>), or raise tabs.maxWorkers']);
    // the name of the live clone worker is a duplicate
    const dup = pre(p, hc(p, 'a-implementer', C), { env: hcEnv([row]) });
    assert.ok(denied(dup));
    assert.ok(lines(reasonOf(dup)).some((l) => l.startsWith('name a-implementer is already used by a live tab')), reasonOf(dup));
    // nobody live: allowed
    allowed(pre(p, hc(p, 'b-scout', p.C('b-scout')), { env: hcEnv([]) }));
  } finally {
    setCfg(p, (c) => {
      c.tabs.maxWorkers = 3;
    });
  }
});

T('clone on: herdr duplicate and limit scope count a worker in a clone', () => {
  const p = fx();
  const C = p.C('a-implementer');
  setCfg(p, (c) => {
    c.tabs.maxWorkers = 1;
  });
  try {
    const env = { GHORC_CAPACITY_HERDR_JSON: hdr([herdrRow(NAME, 'working', C)]), HERDR_WORKSPACE_ID: 'w1' };
    const r = pre(p, tabCreate(p, 'b-scout', p.C('b-scout')), { env });
    assert.ok(denied(r));
    assert.ok(lines(reasonOf(r)).some((l) => l.startsWith('1 agent workers are already live (tabs.maxWorkers is 1: a-implementer)')), reasonOf(r));
  } finally {
    setCfg(p, (c) => {
      c.tabs.maxWorkers = 3;
    });
  }
});

// ---- K-4: the lead's commands ----

T('K-4: the lead runs nothing in or on a clone; the clone CLI, a start and a worker are exempt', () => {
  const p = fx();
  const C = p.C('a-implementer');
  const r = pre(p, `git -C ${C} log`);
  assert.ok(denied(r));
  assert.ok(reasonOf(r).includes(K4(C, 'a-implementer')), reasonOf(r));
  const ps = pre(p, `Set-Location ${C}`, { tool: 'PowerShell' });
  assert.ok(denied(ps));
  assert.ok(reasonOf(ps).includes(K4(C, 'a-implementer')), reasonOf(ps));
  assert.ok(denied(pre(p, `git -C ${C} log`, { tool: 'PowerShell' })));
  // the clone CLI is the way in
  allowed(pre(p, `node "${PLUGIN}/scripts/clone.cjs" take --name a-implementer`));
  allowed(pre(p, `node "${PLUGIN}/scripts/clone.cjs" list --cwd ${fwd(p.cwd)}`), 'the CLI with the project directory');
  allowed(pre(p, `node ${PLUGIN}/scripts/clone.cjs drop --name a-implementer --cwd ${fwd(p.cwd)}`), 'the CLI, drop, the project directory');
  // g6: the exemption covers the program, the script and the project directory only; a path in a clone is K-4 in the CLI's line too
  for (const cmd of [`node "${PLUGIN}/scripts/clone.cjs" list --cwd ${C}`, `node ${PLUGIN}/scripts/clone.cjs drop --name a-implementer --cwd ${p.D}`, `node "${PLUGIN}/scripts/clone.cjs" take --name a-implementer --into ${C}/x`, `node "${PLUGIN}/scripts/clone.cjs" prepare --name z-implementer --from HEAD --cwd ${C}`, `node "${PLUGIN}/scripts/clone.cjs" list > ${C}/f`, `${C}/node.cmd "${PLUGIN}/scripts/clone.cjs" list`, `./node scripts/clone.cjs list ${C}`]) {
    const d = pre(p, cmd);
    assert.ok(denied(d), cmd);
    assert.ok(reasonOf(d).includes('clone: the lead runs nothing in or on a clone ('), reasonOf(d));
  }
  // a worker session judges no K-4
  allowed(pre(p, `git -C ${C} log`, { env: { GHORC_ROLE: 'worker' } }));
  allowed(pre(p, `git -C ${C} log`, { env: { GHORC_ROLE: 'Worker ' } }));
  // a start of a clone worker is exempt (its start checks apply)
  allowed(pre(p, hc(p, 'a-implementer', C)));
  // other commands are not touched
  allowed(pre(p, 'git status'));
  allowed(pre(p, `ls ${fwd(p.cwd)}/.claude`));
  allowed(pre(p, 'node scripts/other.cjs list'));
});

test('K-4: the forms of a path that names a clone (unit)', () => {
  const root = fs.realpathSync.native(tmpProject({ isolation: { workerProfile: true, clone: true }, tabs: {} }));
  const s = tabs.settings({ isolation: { workerProfile: true, clone: true } });
  const keys = tabs.clonesKey(root, s);
  assert.ok(keys.length >= 1);
  const D = fwd(path.join(tmp.tmpDir(), `clones-${tmp.rootHash(root)}`));
  const C = `${D}/a-implementer`;
  const hit = (cmd, ps = false, starts = true) => tabs.cloneTouch(cmd, { clones: keys, powershell: ps, starts, cwd: root });
  const bash = (cmd) => hit(cmd, false);
  const drive = /^([A-Za-z]):/.exec(C);
  const denyCases = [
    `git -C ${C} log`,
    `cd ${C} && git status`,
    `cd ${C.replace(/\//g, '\\')}`, // unquoted backslashes, which bash eats
    `ls "${C}/sub"`,
    `cat ${C}/.git/config`,
    `bash -c "git -C ${C} log"`,
    `echo $(git -C ${C} log)`,
    `node "${PLUGIN}/scripts/clone.cjs" list \`git -C ${C} log\``, // a substitution inside the exempt program
    `node ${C}/clone.cjs list`, // a clone.cjs inside a clone is the worker's
    `node --require x.js ${PLUGIN}/scripts/clone.cjs list --cwd ${C}`,
    `node -e "1" ${PLUGIN}/scripts/clone.cjs ${C}`,
    `herdr pane run w1:p1 "git -C ${C} log"`, // a send into a pane is the lead running it there
    `hc send a-implementer "cd ${C}"`,
    `hc exec a-implementer git -C ${C} log`,
    `cd %TEMP%/ghorc-x/clones-${tmp.rootHash(root)}/a-implementer`, // a variable in front of the directory
    `ls ${C.toUpperCase()}`,
    `sh -c 'cd ${C}; git status'`,
    `true; git -C ${C} log`,
  ];
  if (drive) denyCases.push(`cd /${drive[1].toLowerCase()}${C.slice(2)}`, `ls /mnt/${drive[1].toLowerCase()}${C.slice(2)}`, `ls /cygdrive/${drive[1].toLowerCase()}${C.slice(2)}`);
  for (const cmd of denyCases) {
    const why = bash(cmd);
    assert.ok(why && why.startsWith('tabs-guard: clone: the lead runs nothing in or on a clone ('), cmd);
  }
  // the clone's name is read from the path
  assert.ok(bash(`git -C ${C}/src log`).includes('take --name a-implementer.'));
  assert.ok(bash(`git -C ${D} log`).includes('take --name <n>.'));
  const allowCases = [
    'git status',
    `ls ${fwd(root)}`,
    `node "${PLUGIN}/scripts/clone.cjs" take --name a-implementer`,
    `node "${PLUGIN}/scripts/clone.cjs" list --cwd ${fwd(root)}`,
    `node --no-warnings ${PLUGIN}/scripts/clone.cjs list --cwd ${fwd(root)}`,
    `hc run --bg --name a-implementer --cwd ${C} env GHORC_ROLE=worker claude -n a-implementer`,
    `herdr tab create --workspace "$HERDR_WORKSPACE_ID" --no-focus --label a-implementer --cwd ${C}`,
    `herdr agent start a-implementer --kind claude --pane w1:p1 -- -n a-implementer`,
  ];
  for (const cmd of allowCases) assert.equal(bash(cmd), null, cmd);
  // PowerShell: a backslash path and a call operator
  const psC = C.replace(/\//g, '\\');
  assert.ok(hit(`Set-Location ${psC}`, true));
  assert.ok(hit(`& git -C '${psC}' log`, true));
  assert.ok(hit(`Get-ChildItem ${C}`, true));
  assert.equal(hit(`& node "${PLUGIN}/scripts/clone.cjs" list --cwd ${root}`, true), null);
  assert.ok(hit(`& node "${PLUGIN}/scripts/clone.cjs" list --cwd ${psC}`, true));
  // key off or no keys: nothing
  assert.equal(tabs.cloneTouch(`git -C ${C} log`, { clones: [] }), null);
  assert.equal(tabs.cloneTouch(`git -C ${C} log`, {}), null);
  assert.equal(tabs.checkCommand(`git -C ${C} log`, { s: { ...s, devCommands: [] }, root, cwd: root, list: () => null, clones: [] }), null);
  assert.ok(tabs.checkCommand(`git -C ${C} log`, { s: { ...s, devCommands: [] }, root, cwd: root, list: () => null, clones: keys }));
});

// K-4 hardening: the start exemption covers only the --cwd, --label and --name values; the clone CLI is the plugin's own file; the
// text match also sees the bare directory name and a glob of it
function k4Fixture() {
  const root = fs.realpathSync.native(tmpProject({ isolation: { workerProfile: true, clone: true }, tabs: {} }));
  const s = tabs.settings({ isolation: { workerProfile: true, clone: true } });
  const keys = tabs.clonesKey(root, s);
  const hash = tmp.rootHash(root);
  const D = fwd(path.join(tmp.tmpDir(), `clones-${hash}`));
  const C = `${D}/a-implementer`;
  const touch = (cmd, o = {}) => tabs.cloneTouch(cmd, { clones: keys, powershell: false, starts: true, cwd: root, root, ...o });
  return { root, keys, hash, D, C, touch };
}
const isK4 = (why) => Boolean(why && why.startsWith('tabs-guard: clone: the lead runs nothing in or on a clone ('));

test('K-4: a start is exempt only for the values its start checks judge (tab create: --cwd, --label; hc run: --cwd, --name; agent start: none)', () => {
  const { root, C, touch } = k4Fixture();
  const deny = (cmd, o) => assert.ok(isK4(touch(cmd, o)), cmd);
  const pass = (cmd, o) => assert.equal(touch(cmd, o), null, cmd);
  const words = '--model sonnet --effort medium --permission-mode default';
  pass(`hc run --bg --name a-implementer --cwd ${C} env GHORC_ROLE=worker claude -n a-implementer ${words} "Read brief.md and do it."`);
  pass(`hc run --bg --name=a-implementer --cwd=${C} env GHORC_ROLE=worker claude -n a-implementer`);
  pass(`herdr tab create --workspace "$HERDR_WORKSPACE_ID" --no-focus --label a-implementer --cwd ${C} --env GHORC_ROLE=worker`);
  pass(`herdr tab create --workspace "$HERDR_WORKSPACE_ID" --no-focus --label a-implementer --cwd=${C}`);
  pass(`herdr agent start a-implementer --kind claude --pane w1:p1 -- -n a-implementer ${words}`);
  pass(`herdr tab create --workspace "$HERDR_WORKSPACE_ID" --no-focus --label ${C} --cwd ${C}`);
  // per start kind: an agent start exempts nothing; --label is not an hc option; --name is not judged on a tab create
  deny(`herdr agent start n --pane w1:p1 --cwd ${C} -- -n n`);
  deny(`herdr agent start n --pane w1:p1 --label ${C} -- -n n`);
  deny(`herdr agent start n --pane w1:p1 --name ${C} -- -n n`);
  deny(`herdr agent start ${C} --pane w1:p1 -- -n n`);
  deny(`hc run --bg --name a-implementer --cwd ${C} --label ${C} env GHORC_ROLE=worker claude -n a-implementer`);
  deny(`herdr tab create --workspace "$HERDR_WORKSPACE_ID" --no-focus --label a-implementer --cwd ${fwd(root)} --name ${C}`);
  // every other word is tested: the program, its arguments, the words after `--`, environment words, the task prompt
  deny(`hc run --bg --name tool --cwd ${fwd(root)} node ${C}/x.js`);
  deny(`hc run --bg --name tool --cwd ${fwd(root)} node ${C}/x.js`, { starts: false });
  deny(`hc run --bg --name a-implementer --cwd ${C} env GHORC_ROLE=worker claude -n a-implementer --add-dir ${C}`);
  deny(`hc run --bg --name a-implementer --cwd ${C} env GHORC_ROLE=worker claude -n a-implementer ${words} --settings ${C}/.claude/settings.json`);
  deny(`hc run --bg --name a-implementer --cwd ${C} env GHORC_ROLE=worker FOO=${C} claude -n a-implementer`);
  deny(`hc run --bg --name a-implementer --cwd ${C} env GHORC_ROLE=worker claude -n a-implementer "Read ${C}/NOTES.md first."`);
  deny(`hc run --bg --name a-implementer --cwd ${fwd(root)} bash ${C}/run.sh`);
  deny(`herdr agent start n --pane w1:p1 -- --add-dir ${C}`);
  deny(`herdr agent start n --pane w1:p1 --cwd ${C} -- -n n --add-dir ${C}`);
  deny(`herdr tab create --workspace "$HERDR_WORKSPACE_ID" --no-focus --label a-implementer --cwd ${C} --env X=${C}/y`);
  deny(`herdr tab create --workspace "$HERDR_WORKSPACE_ID" --no-focus --label a-implementer --cwd ${fwd(root)} --pane ${C}`);
  // a word in front of the program (env wrapper, assignment) is tested too
  deny(`NODE_OPTIONS=--require=${C}/x.js hc run --bg --name a-implementer --cwd ${C} claude -n a-implementer`);
  // a chained command is its own segment
  deny(`hc run --bg --name a-implementer --cwd ${C} claude -n a-implementer && git -C ${C} log`);
  // no start exemption where the start checks do not run for the session (a subagent): its --cwd value names the clone
  deny(`hc run --bg --name a-implementer --cwd ${C} env GHORC_ROLE=worker claude -n a-implementer`, { starts: false });
  deny(`herdr tab create --workspace "$HERDR_WORKSPACE_ID" --no-focus --label a-implementer --cwd ${C}`, { starts: false });
  deny(`hc run --bg --name a-implementer --cwd ${C} claude`, { starts: undefined });
  // the PowerShell forms
  const psC = C.replace(/\//g, '\\');
  assert.equal(touch(`hc run --bg --name a-implementer --cwd ${psC} env GHORC_ROLE=worker claude -n a-implementer`, { powershell: true }), null);
  assert.ok(isK4(touch(`hc run --bg --name tool --cwd . node ${psC}\\x.js`, { powershell: true })));
});

test('K-4: only the plugin\'s own clone.cjs is the clone CLI, with nothing in front of node', () => {
  const { root, C, D, touch } = k4Fixture();
  const own = `${fwd(PLUGIN)}/scripts/clone.cjs`;
  const deny = (cmd, o) => assert.ok(isK4(touch(cmd, o)), cmd);
  const pass = (cmd, o) => assert.equal(touch(cmd, o), null, cmd);
  const P = fwd(root); // the project directory: the one --cwd the exemption covers
  pass(`node ${own} take --name a-implementer`);
  pass(`node "${own}" list --cwd ${P}`);
  pass(`node "${own}" list --cwd=${P}`);
  pass(`node --no-warnings --enable-source-maps ${own} drop --name a-implementer --cwd ${P}`);
  pass(`node "${PLUGIN.replace(/\//g, '\\')}\\scripts\\clone.cjs" list --cwd ${P}`); // backward slashes
  pass(`node ${own}`.replace('/scripts/', '/./scripts/') + ` list --cwd ${P}`); // a . segment folds
  pass(`node "${own.replace(/\/scripts\/clone\.cjs$/, '/scripts/../scripts/clone.cjs')}" list --cwd ${P}`);
  pass(`node scripts/clone.cjs list --cwd ${P}`, { cwd: PLUGIN }); // relative, resolved against the command's cwd
  pass(`node ./scripts/clone.cjs list --cwd ${P}`, { cwd: PLUGIN });
  pass(`& node "${own}" list --cwd ${P}`, { powershell: true });
  pass(`node.exe ${own} list --cwd ${P}`); // node.exe is the program word too
  if (WIN) pass(`node ${own.toUpperCase()} list --cwd ${P}`); // another case
  if (WIN) pass(`node ${own.replace(/^([A-Za-z]):/, (m, d) => `/${d.toLowerCase()}`)} list --cwd ${P}`); // Git Bash /c/..
  // g6: a path in a clone is no part of the exemption: a --cwd or --into value, a redirect target, any other word
  deny(`node "${own}" list --cwd ${C}`);
  deny(`node "${own}" list --cwd=${C}`);
  deny(`node "${own}" prepare --name z-implementer --from HEAD --cwd ${C}`);
  deny(`node "${own}" take --name a-implementer --into ${C}/x`);
  deny(`node "${own}" list > ${C}/f`);
  deny(`node "${own}" list >${C}/f`);
  deny(`node "${own}" list ${C}/evil.js`);
  deny(`node --no-warnings ${own} drop --name a-implementer --cwd ${D}`);
  deny(`& node "${own}" list --cwd ${C}`, { powershell: true });
  deny(`node "${own}" list --cwd ${P} --into ${C}/x`); // the project --cwd does not cover another word
  // g6: the program word is node / node.exe, or a path to a node binary outside the project and outside a clones directory
  const outside = process.platform === 'win32' ? 'C:/Program Files/nodejs/node.exe' : '/usr/bin/node';
  pass(`"${outside}" ${own} list --cwd ${P}`);
  deny(`${C}/node.exe ${own} list --cwd ${P}`); // a node binary inside a clone
  deny(`${C}/node ${own} list --cwd ${P}`);
  deny(`${C}/node.cmd ${own} list`);
  deny(`${D}/node.bat ${own} list`);
  deny(`./node ${own} list --cwd ${P} ${C}`); // inside the project (cwd is the root)
  pass(`./node ${own} list --cwd ${P}`); // no clone named: nothing for K-4 to refuse, with or without the exemption
  deny(`./node scripts/clone.cjs list ${C}`, { cwd: PLUGIN });
  deny(`${P}/node ${own} list --cwd ${P} ${C}`);
  deny(`./node.cmd ${own} list ${C}/x`);
  deny(`& '${C}/node.exe' "${own}" list`, { powershell: true });
  deny(`${outside}.cmd ${own} list ${C}/x`); // only node / node.exe is the program word
  deny(`$NODE ${own} list ${C}/x`);
  // any other clone.cjs is K-4 when it names a clone
  deny(`node ${fwd(root)}/clone.cjs take --name a-implementer --cwd ${C}`);
  deny(`node D:/x/clone.cjs take --name a --cwd ${C}`);
  deny(`node ${C}/clone.cjs list`);
  deny(`node scripts/clone.cjs list --cwd ${C}`, { cwd: root }); // relative to a directory that is not the plugin
  deny(`node scripts/clone.cjs list --cwd ${C}`, { cwd: undefined }); // relative, no cwd to resolve it against
  deny(`node $PLUGIN/scripts/clone.cjs list --cwd ${C}`);
  deny(`node ~/scripts/clone.cjs list --cwd ${C}`);
  deny(`node ${own.replace('clone.cjs', 'clone.cjs.js')} list --cwd ${C}`);
  deny(`node ${own.replace('clone.cjs', 'xclone.cjs')} list --cwd ${C}`);
  // something in front of node
  deny(`NODE_OPTIONS=--require=x node ${own} list --cwd ${C}`);
  deny(`env NODE_OPTIONS=--require=x node ${own} list --cwd ${C}`);
  deny(`env X=1 node ${own} list --cwd ${C}`);
  deny(`sudo node ${own} list --cwd ${C}`);
  deny(`NODE_OPTIONS=--require=x node ${own} list --cwd ${C}`, { powershell: true });
  // the closed list of node flags
  deny(`node --require x.js ${own} list --cwd ${C}`);
  deny(`node -r x.js ${own} list --cwd ${C}`);
  deny(`node --import x.mjs ${own} list --cwd ${C}`);
  // a substitution inside the CLI line
  deny(`node ${own} list --cwd \`git -C ${C} log\``);
  // the CLI line itself, joined to another command, is judged per segment
  deny(`node ${own} list && git -C ${C} log`);
});

test('K-4: the bare clones directory name and a glob of it name the clones directory', () => {
  const { root, D, hash, touch } = k4Fixture();
  const deny = (cmd, o) => assert.ok(isK4(touch(cmd, o)), cmd);
  const pass = (cmd, o) => assert.equal(touch(cmd, o), null, cmd);
  // the bare name, without a leading slash
  deny(`ls clones-${hash}`);
  deny(`cd clones-${hash}/a-implementer`);
  deny(`cd ../clones-${hash}`);
  deny(`git -C clones-${hash}/a-implementer log`);
  deny(`ls CLONES-${hash.toUpperCase()}`);
  deny(`ls clones-${hash}`, { powershell: true });
  assert.ok(touch(`cd clones-${hash}/a-implementer`).includes('take --name a-implementer.'));
  // a glob word: its fixed part (before the first glob character, cut back to a separator) is the clones directory, an ancestor of it
  // or lies under it; whatever the glob spells
  const T0 = fwd(path.dirname(D)); // the tmp directory that holds the clones directory
  const T1 = fwd(path.dirname(T0)); // its parent
  deny(`ls ${T0}/clones-*`);
  deny(`ls ${T0}/clones-?????????`);
  deny(`ls ${T0}/clones-[a-f]*`);
  deny(`ls ${T0}/clones-${hash.slice(0, 3)}*`);
  deny(`ls ${T0}/clones-${hash.slice(0, 3)}?${hash.slice(4)}`);
  deny(`ls ${T0}/clone?-${hash}`);
  deny(`ls ${T0}/clones*`);
  pass(`ls ${T0}/clones-{a,b}`); // bash expands it to clones-a and clones-b: neither is this project's directory
  deny(`ls ${T0}/clones-{a,${hash}}`);
  deny(`ls ${T0}/clones-{a,b}*`);
  deny(`rm -rf ${T0}/clones-[0-9]*`);
  deny(`ls ${T0}/cl*nes-*`);
  deny(`ls ${T0}/c[l]ones-*`);
  deny(`ls ${T0}/*/x-implementer`);
  deny(`ls ${T0}/*`);
  deny(`ls ${T1}/*/*`);
  deny(`ls ${T1}/*/clones-*`);
  deny(`cat ${T1}/*/clones-*/a-implementer/.git/config`);
  deny(`ls ${D}/*`);
  deny(`ls ${D}/a-implementer/*.js`);
  deny(`ls ${T0}/*`, { starts: false });
  deny(`ls ${T0}/*`, { powershell: true });
  // Git Bash drive form and backslashes
  if (/^[A-Za-z]:/.test(T0)) deny(`ls /${T0[0].toLowerCase()}${T0.slice(2)}/cl*nes-*`);
  deny(`ls ${T0.replace(/\//g, '\\')}\\*`);
  // a relative word resolves against the command's cwd
  deny('ls cl*nes-*', { cwd: T0 });
  deny('ls c[l]ones-*', { cwd: T0 });
  deny('ls */x-implementer', { cwd: T0 });
  deny('ls ./*', { cwd: T0 });
  deny('ls *', { cwd: T0 });
  deny('ls ../*/clones-*', { cwd: `${T0}/x` });
  deny('ls ../*', { cwd: D });
  deny('ls *', { cwd: D });
  deny('ls *.js', { cwd: `${D}/a-implementer` });
  deny(`ls *`, { cwd: T1 });
  // a fixed part that cannot be resolved: a variable, or no cwd; it names a clone when the command's text holds `clone`
  deny('ls $TMPDIR/clones-*');
  deny('ls ~/clones-*');
  deny('ls clones-*', { cwd: undefined });
  deny('ls %TEMP%/clone*');
  pass('ls $TMPDIR/*.js');
  pass('ls ~/*.js');
  pass('ls cl*nes-*', { cwd: undefined });
  pass('ls *.js', { cwd: undefined });
  // a start does not exempt a glob in a word that is not its --cwd, --label or --name value
  deny(`hc run --bg --name tool --cwd . ls ${T0}/clones-*`);
  // near misses stay allowed
  pass('ls clones-*'); // the project's own directory (cwd is the project)
  pass('ls ./clones-*');
  pass('ls src/*.js');
  pass('ls ../other-project/*');
  pass(`ls ${fwd(path.dirname(root))}/other-project/*`);
  pass('cat clones.md');
  pass('ls src/clones-list.js');
  pass('cat clones-notes.txt');
  pass('cat docs/clones-notes.md');
  pass('git log -- docs/clones-overview.md');
  pass('ls clone*');
  pass('ls scripts/clone.cjs scripts/clone*.cjs');
  pass('node scripts/clone.cjs list', { cwd: PLUGIN });
  pass('echo clone clones clone-x');
  pass('ls clones-zzzzzzzz');
  pass('git log --grep="a|b" -- "*.md"');
  pass('echo "{\\"a\\": [1, 2]}"');
});

test('K-4: braces are expanded the way bash does before a word is judged', () => {
  const { root, C, D, touch } = k4Fixture();
  const T0 = fwd(path.dirname(D));
  const deny = (cmd, o) => assert.ok(isK4(touch(cmd, o)), cmd);
  const pass = (cmd, o) => assert.equal(touch(cmd, o), null, cmd);
  const n = (k) => Array.from({ length: k }, (_, i) => `x${i}`).join(',');
  // every alternative is a word of its own (plain or glob)
  deny(`ls {src,${C}/x-implementer}/a.js`);
  deny(`ls {src,${C}}/a.js`);
  deny(`cat ${T0}/{ghorc,x}/clones-*/y`);
  deny(`ls {a,{src,${C}}}/z`); // nested
  deny(`ls {a,b{c,${C}}}/z`);
  deny(`ls {src,${T0}/*}`);
  deny(`ls {${C},x}`);
  deny(`ls {x,y}{a,${C}}`); // two groups
  deny(`ls ${T0}/clones-{a,b}*`);
  // more than 64 alternatives, or a range that long: not certain, so a clone
  deny(`echo {${n(65)}}`);
  deny('echo {1..65}');
  deny('echo {1..1000}');
  deny(`echo {a,b}{c,d}{${n(20)}}`); // the product (80) counts, not each group
  pass(`echo {a,b}{c,d}{${n(10)}}`);
  pass(`echo {${n(64)}}`);
  pass('echo {1..64}');
  pass('echo {a..c}/x {01..03}');
  pass('echo {10..1..3}');
  // g6: a range with huge ends, written with more than 15 digits, or past 2^53 is not certain, so a clone, and neither loops nor allocates
  for (const word of ['{1..99999999999}', '{0000000000000001..9}', '{9007199254740993..9007199254740999}', '{1..5..99999999999999999999}', '{-1..99999999999999999999}', `{${'9'.repeat(400)}..1}`, '{1..1000000000000000}', '{a..z..9999999999999999}x{1..99999999999}']) {
    const t0 = process.hrtime.bigint();
    const why = touch(`echo ${word}`);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(isK4(why), `${word} -> ${why}`);
    assert.ok(ms < 100, `${word}: ${ms} ms`);
  }
  // within 15 digits and the bound: still expanded
  pass('echo {000000000000001..9}');
  pass('echo {999999999999990..999999999999999}');
  // ordinary text: no comma or range inside, unclosed, a variable, JSON-like words
  pass('echo {a,b}');
  pass('echo {x}');
  pass('echo {');
  pass('echo {a,b');
  pass('echo ${HOME} ${X:-y}');
  pass('echo {foo..bar}');
  pass('echo {"a":1,"b":[1,2]}');
  pass('echo {"a":{"b":1}}');
  pass('echo "{a, b}" "{x,y z}"');
  pass(`ls ${fwd(root)}/{src,lib}/*.js`);
  pass('git log --format="%h {%s}"');
});

test('K-4: the MSYS /tmp alias, rooted paths that cannot be placed', () => {
  const { D, touch } = k4Fixture();
  const deny = (cmd, o) => assert.ok(isK4(touch(cmd, o)), cmd);
  const pass = (cmd, o) => assert.equal(touch(cmd, o), null, cmd);
  const sys = fwd(os.tmpdir());
  const below = D.toLowerCase().startsWith(`${sys.toLowerCase()}/`) ? D.slice(sys.length) : null; // the clones directory below the temp directory
  if (WIN) {
    // /tmp is the system temp directory: for plain words and the fixed part of globs
    deny('ls /tmp');
    deny('ls /tmp/');
    deny('ls /tmp/gh*/cl*/x-implementer/a.js');
    deny('ls /tmp/*');
    if (below) {
      deny(`cat /tmp${below}/x-implementer/a.js`);
      deny(`git -C /tmp${below} log`);
      deny(`ls /tmp${below.slice(0, below.lastIndexOf('/'))}`);
    }
    pass('cat /tmp/other-tool/x.txt');
    pass('ls /tmp/other-tool/*.log');
    // a rooted path that is no drive form cannot be placed: a glob over it names a clone
    deny('ls /var/x/*');
    deny('rm /usr/bin/x*');
    deny('ls /*');
    pass('ls /var/x/file.txt'); // a plain word of that kind is not judged
    pass('ls /c/Projects/other/*');
    pass('ls /mnt/c/Projects/other/*');
    pass('ls /cygdrive/c/Projects/other/*');
  } else {
    pass('ls /var/x/*'); // elsewhere a rooted path is a real path and is not above the clones directory
    pass('ls /c/Projects/other/*');
  }
  // the drive forms of the temp directory itself
  if (/^[A-Za-z]:/.test(sys)) {
    deny(`ls /${sys[0].toLowerCase()}${sys.slice(2)}`);
    deny(`ls /mnt/${sys[0].toLowerCase()}${sys.slice(2)}/*`);
  }
});

test('K-4: the shape of a glob over the clones directory name names a clone wherever it points, but not inside the project', () => {
  const { root, D, touch } = k4Fixture();
  const deny = (cmd, o) => assert.ok(isK4(touch(cmd, o)), cmd);
  const pass = (cmd, o) => assert.equal(touch(cmd, o), null, cmd);
  const R = fwd(root);
  const elsewhere = `${fwd(path.dirname(path.dirname(D)))}/zz-elsewhere`; // not the project and not above the clones directory
  const other = `${fwd(path.dirname(root))}/other-project`;
  // inside the project: the project's own files
  pass('ls clones-*');
  pass('ls ./clones-*');
  pass(`ls ${R}/clones-*`);
  pass(`ls ${R}/src/clones-*.js`);
  pass('ls clone?-x');
  pass('rm clones-*.log');
  pass('cp clones-*.txt src/');
  pass('find . -name "clones-*"');
  // anywhere else
  deny(`ls ${elsewhere}/clones-*`);
  deny(`ls ${other}/clones-*`);
  deny(`ls ${other}/clone?-x`);
  deny(`ls ${other}/clones[a-f]*`);
  deny('ls clones-*', { cwd: elsewhere });
  deny('rm clones-*.log', { cwd: elsewhere });
  deny('ls clone*-x', { cwd: elsewhere });
  deny('ls clones-*', { cwd: undefined });
  deny('ls $HOME/clones-*');
  deny('ls ~/clones-*');
  deny(`find ${elsewhere} -name 'clones-*'`);
  deny(`find ${other} -name clones-?`);
  deny('find ../x -name "clones-*"');
  deny('ls clones-* ../x');
  deny('ls clones-* $HOME');
  deny('ls clones-* ~/x');
  deny('ls --tmp=/zz/y clones-*'); // a companion path word outside the project
  // near misses stay allowed
  pass('ls src/*.js');
  pass('cat clones.md');
  pass('ls clone*');
  pass('ls clones-notes.txt');
});

test('K-4: a plain word above the clones directory, from the system temp directory down, names it', () => {
  const { root, D, touch } = k4Fixture();
  const deny = (cmd, o) => assert.ok(isK4(touch(cmd, o)), cmd);
  const pass = (cmd, o) => assert.equal(touch(cmd, o), null, cmd);
  const sys = fwd(os.tmpdir());
  const G = fwd(path.dirname(D)); // the ghorc temp directory
  if (!G.toLowerCase().startsWith(sys.toLowerCase())) return; // the clones directory is not below the system temp directory here
  // the chain from the temp directory down to the clones directory
  const chain = [];
  for (let x = G; x.length >= sys.length && x.toLowerCase().startsWith(sys.toLowerCase()); x = x.slice(0, x.lastIndexOf('/'))) chain.push(x);
  assert.ok(chain.includes(G));
  assert.equal(chain[chain.length - 1].toLowerCase(), sys.toLowerCase());
  for (const x of chain) {
    deny(`find ${x} -name x`);
    deny(`grep -r x ${x}`);
    deny(`ls ${x}`);
    deny(`ls ${x}/`);
    deny(`ls -la ${x}/.`);
    deny(`ls ${x}/../${x.slice(x.lastIndexOf('/') + 1)}`);
  }
  // relative words are placed by the cwd once the text has a reason to be judged (the pre-test is a text test: `ls .` alone is not looked at)
  deny(`ls . ${sys}/other-tool/x`, { cwd: G });
  deny(`ls .. ${sys}/other-tool/x`, { cwd: D });
  deny(`ls ../.. ${sys}/other-tool/x`, { cwd: `${D}/a-implementer` });
  pass(`ls x ${sys}/other-tool/x`, { cwd: G });
  // below those, not under the clones directory: not the clones
  pass(`cat ${G}/tabs-abc.json`);
  pass(`cat ${G}/worker-out-x/a-implementer-brief.md`);
  pass(`ls ${sys}/other-tool/x`);
  pass(`ls ${sys}/other-tool`);
  pass(`find ${sys}/scratch-lead -name x`);
  pass(`ls ${fwd(root)}`);
  // above the system temp directory is not judged
  pass(`ls ${fwd(path.dirname(sys))}`);
  pass(`ls . ${sys}/x`, { cwd: path.dirname(sys) });
  pass(`ls .. ${sys}/x`, { cwd: path.dirname(sys) });
});

T('K-4 hardening through the hook: a subagent has no start exemption, a glob and a bare name are denied', () => {
  const p = fx();
  const C = p.C('a-implementer');
  const base = (command, extra = {}, env = {}) => runScript('tabs-guard.cjs', { hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: p.sid, cwd: p.cwd, tool_input: { command }, ...extra }, { cwd: p.cwd, env: penv(p, env) });
  const hash = path.basename(clone.clonesDir(p.cwd)).slice('clones-'.length);
  // the lead: a start with a task prompt that names the clone is K-4, an ordinary one passes
  allowed(base(hc(p, 'a-implementer', C)));
  const named = base(hc(p, 'a-implementer', C, { prompt: `"Read ${C}/NOTES.md first."` }));
  assert.ok(denied(named));
  assert.ok(reasonOf(named).startsWith('tabs-guard: clone: the lead runs nothing in or on a clone ('), reasonOf(named));
  assert.ok(denied(base(`hc run --bg --name tool --cwd . node ${C}/x.js`)));
  assert.ok(denied(base(`herdr agent start n --pane w1:p1 -- --add-dir ${C}`)));
  // a subagent (agent_id): the same start, with its --cwd naming the clone, is K-4 (its start checks do not run)
  const sub = base(hc(p, 'a-implementer', C), { agent_id: 'sub-1' });
  assert.ok(denied(sub));
  assert.ok(reasonOf(sub).startsWith('tabs-guard: clone: the lead runs nothing in or on a clone ('), reasonOf(sub));
  // the CLI of the plugin passes, another clone.cjs naming a clone does not
  allowed(base(`node "${PLUGIN}/scripts/clone.cjs" take --name a-implementer`));
  assert.ok(denied(base(`node ${fwd(p.cwd)}/clone.cjs take --name a-implementer --cwd ${C}`)));
  assert.ok(denied(base(`NODE_OPTIONS=--require=x node "${PLUGIN}/scripts/clone.cjs" list --cwd ${C}`)));
  // text forms
  assert.ok(denied(base(`ls clones-${hash}`)));
  const T0 = fwd(path.dirname(clone.clonesDir(p.cwd)));
  assert.ok(denied(base(`ls ${T0}/clones-*`)));
  assert.ok(denied(base(`ls ${T0}/cl*nes-*`)));
  assert.ok(denied(base(`ls ${T0}/*/x-implementer`)));
  assert.ok(denied(base(`ls ${fwd(path.dirname(T0))}/*/clones-*`)));
  allowed(base('ls clones-*')); // the project's own directory
  allowed(base('ls src/*.js'));
  allowed(base('cat clones.md'));
  allowed(base('ls src/clones-list.js'));
  allowed(base('cat clones-notes.txt'));
  // an agent start exempts nothing: --cwd, --label and --name values naming a clone are K-4
  for (const o of ['--cwd', '--label', '--name']) assert.ok(denied(base(`herdr agent start n --pane w1:p1 ${o} ${C} -- -n n`)), o);
  assert.ok(denied(base(`hc run --bg --name a-implementer --cwd ${C} --label ${C} env GHORC_ROLE=worker claude -n a-implementer`)));
  // a worker session judges none of it
  allowed(base(`ls ${T0}/clones-*`, {}, { GHORC_ROLE: 'worker' }));
});

test('K-4 hardening: key off, no clones key, no behaviour change (unit)', () => {
  assert.equal(tabs.cloneTouch('ls clones-*', { clones: [], starts: true }), null);
  assert.equal(tabs.cloneTouch('ls clones-*', {}), null);
  assert.equal(tabs.cloneTouch('ls clones-*', undefined), null);
  assert.equal(tabs.cloneTouch(5, { clones: ['c:/x/clones-1a2b3c4d'] }), null);
});

// ---- the clone rules next to D-8, D-10, D-11, D-12 and the 6 s deadline (the two branches meet) ----

const D10TEXT = (prog) => new RegExp(`^worker profile: ${prog.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is not the claude program the pre-start check ran`);
const D11TEXT = (name) => `worker profile: ${name} is an environment word the profile does not set; a profiled worker starts with the profile's words only (node "${PLUGIN}/scripts/worker-profile.cjs" --args prints them).`;

T('clone on + D-10: a clone role started with another program gets the K text first and the D-10 text; no start passes on the other rule alone', () => {
  const p = fx();
  const C = p.C('a-implementer');
  // a shell in its own clone: K-4 (the lead runs it there), then D-10 and D-8's words
  const sh = pre(p, hc(p, 'a-implementer', C, { prog: 'bash -c "git status"', prompt: '' }));
  assert.ok(denied(sh));
  const ls = lines(reasonOf(sh));
  assert.equal(ls[0], K4(C, 'a-implementer'), ls.join('\n'));
  assert.ok(ls.some((l) => D10TEXT('bash').test(l)), ls.join('\n'));
  // the same program outside its clone: K-2 first, D-10 too
  const out = lines(reasonOf(pre(p, hc(p, 'a-implementer', '.', { prog: 'bash -c "git status"', prompt: '' }))));
  assert.equal(out[0], K2('a-implementer', C));
  assert.ok(out.some((l) => /^worker profile: bash is not the claude program/.test(l)), out.join('\n'));
  // a program that reads as claude to K-4 but is not the bare word or the recorded path: K-4 does not refuse it, D-10 does
  for (const prog of ['claude.cmd', `${fwd(os.tmpdir())}/elsewhere/${CLAUDE}`, './claude']) {
    const r = pre(p, hc(p, 'a-implementer', C, { prog, prompt: '' }));
    assert.ok(denied(r), prog);
    const l2 = lines(reasonOf(r));
    assert.equal(l2.some((l) => l.startsWith('clone:')), false, `${prog}: ${l2.join('\n')}`);
    assert.ok(l2.some((l) => D10TEXT(prog).test(l)), `${prog}: ${l2.join('\n')}`);
  }
  // the bare word claude in the clone is the start that passes both
  allowed(pre(p, hc(p, 'a-implementer', C)));
});

T('clone on + D-11: words in front of the client and the K-4 word test refuse each in turn', () => {
  const p = fx();
  const C = p.C('a-implementer');
  const start = hc(p, 'a-implementer', C);
  // an assignment in front of hc: D-11 names it; the clone is the right one, so no clone line
  const front = pre(p, `FOO=1 ${start}`);
  assert.ok(denied(front));
  assert.deepEqual(lines(reasonOf(front)), [D11TEXT('FOO')]);
  // the one allowed word in front (Git Bash) keeps the start accepted
  allowed(pre(p, `MSYS_NO_PATHCONV=1 ${start}`));
  // PowerShell: $env:FOO anywhere in the command
  const ps = pre(p, `$env:FOO = '1'; ${start}`, { tool: 'PowerShell' });
  assert.ok(denied(ps));
  assert.ok(lines(reasonOf(ps)).includes(D11TEXT('FOO')), reasonOf(ps));
  // a word in front of the client that names the clone is K-4 (the word test runs before the start checks); without it D-11 refuses
  const named = pre(p, `X=${C}/y ${start}`);
  assert.ok(denied(named));
  assert.ok(reasonOf(named).startsWith('tabs-guard: clone: the lead runs nothing in or on a clone ('), reasonOf(named));
  assert.ok(denied(pre(p, `NODE_OPTIONS=--require=${C}/x.js ${start}`)));
  // an environment word after env that the profile does not set: D-11 as before; K-4 is not involved
  const extra = pre(p, start.replace(`${ENV} `, `${ENV} BAR=2 `));
  assert.ok(denied(extra));
  assert.ok(lines(reasonOf(extra)).includes(D11TEXT('BAR')), reasonOf(extra));
  assert.equal(lines(reasonOf(extra)).some((l) => l.startsWith('clone:')), false);
  // a clone start in the wrong place carries both kinds of line in one refusal
  const both = pre(p, `FOO=1 ${hc(p, 'a-implementer', '.')}`);
  assert.ok(denied(both));
  const bl = lines(reasonOf(both));
  assert.equal(bl[0], K2('a-implementer', C));
  assert.ok(bl.includes(D11TEXT('FOO')), bl.join('\n'));
});

T('clone on + D-8: a variable in the --cwd value of a clone start is judged by D-8 as well as K-2, and the corrected form passes both', () => {
  const p = fx();
  const C = p.C('a-implementer');
  const r = pre(p, hc(p, 'a-implementer', '$SOMEWHERE'));
  assert.ok(denied(r));
  const ls = lines(reasonOf(r));
  assert.equal(ls[0], K2('a-implementer', C));
  assert.ok(ls.some((l) => /^worker profile: \$SOMEWHERE is a variable or substitution/.test(l)), ls.join('\n'));
  allowed(pre(p, fixedOf(reasonOf(r))), 'the corrected form');
});

T('clone on + the 6 s deadline: the registry and path reads of a clone start run only while the decision has time', () => {
  const p = fx();
  const C = p.C('a-implementer');
  const cfg = cfgOf(p);
  const s = { ...tabs.settings(cfg), ...profile.forGuard(p.cwd, cfg) };
  const clones = tabs.clonesKey(p.cwd, s);
  const check = (command, name) =>
    tabs.checkCommand(command, { powershell: false, s, list: () => [], root: p.cwd, cwd: p.cwd, session: p.sid, clones, workspace: () => 'w1', envWorkspace: 'w1', self: '' });
  const LATE = 'clone: the time for this decision was used up before the clone registry could be read, so the start is refused.';
  try {
    // time left: the start is judged as usual
    tabs.setDeadline(Date.now() + 60000);
    assert.equal((check(hc(p, 'a-implementer', C)) || '').includes(LATE), false);
    // no time left: the clone start, a worker that is no clone role started in a clone, and the herdr forms are refused with the clone text
    tabs.setDeadline(Date.now() - 1);
    for (const line of [hc(p, 'a-implementer', C), hc(p, 'a-integrator', C), tabCreate(p, 'a-implementer', C), agentStart(p, 'a-implementer')]) {
      const why = check(line) || '';
      assert.ok(why.includes(LATE), `${line}: ${why}`);
    }
    // any other start with a --cwd reads that path too (realpath), so it is refused the same way
    assert.ok((check(hc(p, 'a-integrator', '.')) || '').includes(LATE));
  } finally {
    tabs.setDeadline(null);
  }
  // without a deadline (library use) nothing is late
  assert.equal((check(hc(p, 'a-implementer', C)) || '').includes(LATE), false);
});

T('clone on + D-12: a clone start is refused when the config that had the profile on goes missing in the session', () => {
  const q = ready();
  prepare(q, 'a-implementer');
  const C = q.C('a-implementer');
  allowed(pre(q, hc(q, 'a-implementer', C))); // the profile is seen on: remembered for this session
  const cfgFile = path.join(q.cwd, '.claude', 'ghorc.json');
  fs.renameSync(cfgFile, `${cfgFile}.off`);
  const r = pre(q, hc(q, 'a-implementer', C));
  assert.ok(denied(r));
  assert.ok(reasonOf(r).includes(tabs.D12), reasonOf(r));
  // a command that is no worker start is not refused for it
  allowed(pre(q, 'git status'));
  // an unreadable config: the same refusal
  fs.writeFileSync(cfgFile, '{ not json');
  const bad = pre(q, hc(q, 'a-implementer', C));
  assert.ok(denied(bad));
  // a session that never saw the profile on gets no D-12
  const other = { ...q, sid: sidOf() };
  assert.equal(pre(other, hc(other, 'a-implementer', C)).out.includes('had isolation.workerProfile on earlier'), false);
});

test('belongs: inside the project or under the clones directory', () => {
  const keys = ['c:/tmp/ghorc-x/clones-1a2b3c4d'];
  assert.equal(tabs.belongs('C:\\proj\\sub', 'C:\\proj', keys), true);
  assert.equal(tabs.belongs('C:\\tmp\\ghorc-x\\clones-1a2b3c4d\\a-implementer', 'C:\\proj', keys), true);
  assert.equal(tabs.belongs('c:/tmp/ghorc-x/clones-1a2b3c4d', 'C:\\proj', keys), true);
  assert.equal(tabs.belongs('C:\\tmp\\ghorc-x\\clones-1a2b3c4d2\\a', 'C:\\proj', keys), false, 'a longer directory name is not under it');
  assert.equal(tabs.belongs('C:\\tmp\\ghorc-x\\other', 'C:\\proj', keys), false);
  assert.equal(tabs.belongs('C:\\tmp\\ghorc-x\\clones-1a2b3c4d\\a', 'C:\\proj', []), false);
  assert.equal(tabs.belongs('C:\\tmp\\ghorc-x\\clones-1a2b3c4d\\a', 'C:\\proj'), false);
  assert.equal(tabs.belongs('', 'C:\\proj', keys), false);
  assert.equal(tabs.belongs('C:\\proj\\.claude\\worktrees\\x', 'C:\\proj', []), true);
});

// ---- SessionStart ----

T('SessionStart lists the clones of the project (also without a tab list), and not with the key off', () => {
  const p = fx();
  p.sid = sidOf();
  // a take makes b-scout `taken` with one take
  fs.writeFileSync(path.join(clone.cloneDir(p.cwd, 'b-scout'), 'new.txt'), 'x\n');
  const t = cli(p, 'clone.cjs', ['take', '--name', 'b-scout', '--branch', 'bs']);
  assert.equal(t.code, 0, t.out + t.err);
  const expect = `clones: a-implementer (ready, 0 takes, 0d), b-scout (taken, 1 takes, 0d), c-reviewer (preparing, 0 takes, 0d): take with node "${PLUGIN}/scripts/clone.cjs" take --name <n>; drop after the merge.`;
  const start = (env) => mon(p, 'SessionStart', env, { source: 'startup' });
  const live = start({ GHORC_CAPACITY_HERDR_JSON: NONE, GHORC_CAPACITY_HC_JSON: NO_TABS });
  const text = ctxOf(live);
  assert.equal(JSON.parse(live.out).hookSpecificOutput.hookEventName, 'SessionStart');
  assert.equal(text.split('\n').filter((l) => l.startsWith('clones:')).join('\n'), expect);
  // the worker lines come first, the clones line last
  const withWorker = ctxOf(start({ GHORC_CAPACITY_HERDR_JSON: hdr([herdrRow(NAME, 'working', p.C(NAME))]), HERDR_WORKSPACE_ID: 'w1' }));
  const ls = withWorker.split('\n');
  assert.match(ls[0], /^tabs: 1 live/);
  assert.equal(ls[ls.length - 1], expect);
  // no backend at all: the line is still printed
  const none = start({ GHORC_HC_BIN: 'ghorc-no-such-hc', GHORC_HERDR_BIN: 'ghorc-no-such-herdr' });
  assert.equal(ctxOf(none), expect);
  // other events do not carry it (a session of its own: the one above saw a worker)
  p.sid = sidOf();
  assert.equal(mon(p, 'UserPromptSubmit', { GHORC_CAPACITY_HERDR_JSON: NONE }).out, '');
  // a worker session prints nothing
  assert.equal(mon(p, 'SessionStart', { GHORC_ROLE: 'worker', GHORC_CAPACITY_HERDR_JSON: NONE }, { source: 'startup' }).out, '');
  // no entries: nothing (a project whose key was never on)
  const bare = ready();
  assert.equal(mon(bare, 'SessionStart', { GHORC_CAPACITY_HERDR_JSON: NONE, GHORC_CAPACITY_HC_JSON: NO_TABS }, { source: 'startup' }).out, '');
  // the line itself, from the registry
  assert.equal(tabs.clonesLine(p.cwd), expect);
  assert.equal(tabs.clonesLine(bare.cwd), '');
});

// ---- tmp cleanup ----

test('tmp cleanup keeps clones-* and removes other old directories', () => {
  const saved = process.env.GHORC_TMP;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-cleanup-'));
  process.env.GHORC_TMP = dir;
  try {
    const old = new Date(Date.now() - 20 * 24 * 3600 * 1000);
    for (const d of ['clones-x', 'clones-1a2b3c4d', 'other', 'ctx-old']) {
      fs.mkdirSync(path.join(dir, d, 'inner'), { recursive: true });
      fs.writeFileSync(path.join(dir, d, 'inner', 'f.txt'), 'x');
      fs.utimesSync(path.join(dir, d), old, old);
    }
    fs.mkdirSync(path.join(dir, 'myclones-y'));
    fs.utimesSync(path.join(dir, 'myclones-y'), old, old);
    tmp.cleanup(os.tmpdir(), 7);
    assert.equal(fs.existsSync(path.join(dir, 'clones-x', 'inner', 'f.txt')), true);
    assert.equal(fs.existsSync(path.join(dir, 'clones-1a2b3c4d', 'inner', 'f.txt')), true);
    assert.equal(fs.existsSync(path.join(dir, 'other')), false);
    assert.equal(fs.existsSync(path.join(dir, 'ctx-old')), false);
    assert.equal(fs.existsSync(path.join(dir, 'myclones-y')), false, 'only a name that starts with clones- is kept');
  } finally {
    process.env.GHORC_TMP = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- g7: a clone start is judged as the directory it really is, relative to the clone (the merge of d9's dirProblem and the clone exemption) ----

const D15 = (val, which) => `worker profile: --cwd ${val} is inside ${which} of the project, which holds the settings and hooks that steer sessions; start the worker in the project directory or in a worktree under .claude/worktrees.`;
const outsideOf = (val, root) => `--cwd ${val} is outside the project (${root}): the guard would neither count nor watch the tab; start it in the project or a worktree under .claude/worktrees`;
// the clone a-implementer of the shared project with the pieces the g7 tests name, and junctions inside it (they point into the test's own temp area)
let g7fx = null;
function g7() {
  if (g7fx) return g7fx;
  const p = fx();
  const dir = path.join(clone.clonesDir(p.cwd), 'a-implementer');
  for (const rel of ['src', '.git/hooks', '.claude/ghorc-out']) fs.mkdirSync(path.join(dir, ...rel.split('/')), { recursive: true });
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-g7-out-'));
  process.on('exit', () => fs.rmSync(out, { recursive: true, force: true }));
  fs.mkdirSync(path.join(out, 'sub'));
  fs.symlinkSync(out, path.join(dir, 'jx'), 'junction'); // leads outside
  fs.symlinkSync(p.cwd, path.join(dir, 'jp'), 'junction'); // leads to the project
  g7fx = { p, dir, out };
  return g7fx;
}

T('g7: a start in the clone and in an ordinary directory of it is not refused by the start-directory rule; the clone\'s .git and .claude are D-15', () => {
  const { p } = g7();
  const C = p.C('a-implementer');
  const kinds = [
    ['hc run', (cwd, name = 'a-implementer') => pre(p, hc(p, name, cwd))],
    ['ps hc run', (cwd, name = 'a-implementer') => pre(p, hc(p, name, cwd), { tool: 'PowerShell' })],
    ['tab create', (cwd, name = 'a-implementer') => pre(p, tabCreate(p, name, cwd))],
  ];
  for (const [what, run] of kinds) allowed(run(C), `${what} --cwd <clone>`);
  // an ordinary directory of the clone: the clone rules (K-2: only the clone itself) answer, the start-directory rule says nothing
  for (const [what, run] of kinds) {
    for (const sub of ['src', 'newdir', 'src/new/deeper']) {
      const r = run(`${C}/${sub}`);
      assert.ok(denied(r), `${what} ${sub}`);
      const why = reasonOf(r);
      assert.ok(lines(why).includes(K2('a-implementer', C)), `${what} ${sub}: ${why}`);
      assert.ok(!why.includes('is outside the project') && !why.includes('is inside .git') && !why.includes('is inside .claude'), `${what} ${sub}: ${why}`);
    }
  }
  // the clone's own .git and .claude, and what lies inside them: D-15 (with K-2 beside it, they are not the clone itself)
  for (const [what, run] of kinds) {
    for (const [sub, which] of [['.git', '.git'], ['.git/hooks', '.git'], ['.git/newdir', '.git'], ['.claude', '.claude'], ['.claude/ghorc-out', '.claude'], ['.claude/worktrees', '.claude'], ['.claude/worktrees/w1', '.claude'], ['./.git/', '.git'], ['src/../.claude', '.claude']]) {
      const val = `${C}/${sub}`;
      const r = run(val);
      assert.ok(denied(r), `${what} ${val}`);
      assert.ok(lines(reasonOf(r)).includes(D15(val, which)), `${what} ${val}: ${reasonOf(r)}`);
    }
  }
  if (WIN || process.platform === 'darwin') {
    for (const [what, run] of kinds) assert.ok(lines(reasonOf(run(`${C}/.CLAUDE`))).includes(D15(`${C}/.CLAUDE`, '.claude')), `${what} .CLAUDE`);
  }
  if (WIN) {
    for (const [what, run] of kinds) {
      for (const [sub, which] of [['.claude.', '.claude'], ['.git.', '.git']]) assert.ok(lines(reasonOf(run(`${C}/${sub}`))).includes(D15(`${C}/${sub}`, which)), `${what} ${sub}`);
    }
  }
  // the project's own .claude is still D-15 for a start in the project (the d9 rule is unchanged)
  const proj = pre(p, tabCreate(p, 'a-implementer', '.claude'));
  assert.ok(lines(reasonOf(proj)).includes(D15('.claude', '.claude')), reasonOf(proj));
});

T('g7: a junction inside the clone that leads to the project or outside it is refused with the outside text; so is a clone path that is itself a link', () => {
  const { p } = g7();
  const C = p.C('a-implementer');
  const root = p.cwd; // the text shows the root as the guard holds it
  for (const sub of ['jx', 'jx/sub', 'jp', 'jp/src', 'jp/.claude']) {
    const val = `${C}/${sub}`;
    for (const line of [hc(p, 'a-implementer', val), tabCreate(p, 'a-implementer', val)]) {
      const r = pre(p, line);
      assert.ok(denied(r), val);
      assert.ok(lines(reasonOf(r)).includes(outsideOf(val, root)), `${val}: ${reasonOf(r)}`);
    }
  }
  // a registered clone whose directory is a link: refused, whatever it points at
  const D = clone.clonesDir(p.cwd);
  entryAs(p, 'a-implementer', 'e-scout');
  fs.symlinkSync(path.join(D, 'b-scout'), path.join(D, 'e-scout'), 'junction');
  try {
    const val = `${p.D}/e-scout`;
    for (const line of [hc(p, 'e-scout', val), tabCreate(p, 'e-scout', val), hc(p, 'e-scout', `${val}/src`)]) {
      const r = pre(p, line);
      assert.ok(denied(r), line);
      assert.ok(reasonOf(r).includes('is outside the project'), `${line}: ${reasonOf(r)}`);
    }
  } finally {
    fs.rmSync(path.join(D, 'e-scout'), { recursive: true, force: true });
    fs.rmSync(entryFile(p, 'e-scout'), { force: true });
  }
});

T('g7: a profiled hc run without --cwd judges the hook cwd by the same function: a clone directory is allowed by it, the clone\'s .claude and .git and a junction in it are not', () => {
  const { p, dir } = g7();
  const ctx = { root: p.cwd, cwd: dir, clones: tabs.clonesKey(p.cwd, { clone: true }), s: { profile: true } };
  const val = (d) => tabs.dirProblem(path.resolve(d), d, ctx); // the call hcCwdProblems makes for the hook cwd (no --cwd)
  assert.ok(ctx.clones.length > 0);
  assert.equal(val(dir), '');
  assert.equal(val(path.join(dir, 'src')), '');
  assert.equal(val(path.join(dir, 'newdir')), '');
  assert.equal(val(path.join(dir, '.claude')), D15(path.join(dir, '.claude'), '.claude'));
  assert.equal(val(path.join(dir, '.claude', 'ghorc-out')), D15(path.join(dir, '.claude', 'ghorc-out'), '.claude'));
  assert.equal(val(path.join(dir, '.git', 'hooks')), D15(path.join(dir, '.git', 'hooks'), '.git'));
  assert.equal(val(path.join(dir, 'jx')), outsideOf(path.join(dir, 'jx'), p.cwd));
  assert.equal(val(path.join(dir, 'jx', 'sub')), outsideOf(path.join(dir, 'jx', 'sub'), p.cwd));
  assert.equal(val(path.join(dir, 'jp')), outsideOf(path.join(dir, 'jp'), p.cwd));
  // the clones directory itself names no clone (the clone rules judge it); a place outside the project and the clones is outside
  assert.equal(val(clone.clonesDir(p.cwd)), '');
  assert.equal(val(os.tmpdir()), outsideOf(os.tmpdir(), p.cwd));
  // the project's rules are as d9 left them: its root and a subdirectory pass, its .claude is D-15
  assert.equal(tabs.dirProblem(p.cwd, p.cwd, ctx), '');
  assert.equal(tabs.dirProblem(path.join(p.cwd, '.claude'), '.claude', ctx), D15('.claude', '.claude'));
  // profile off: the textual rule only
  assert.equal(tabs.dirProblem(path.join(dir, '.claude'), 'x', { ...ctx, s: { profile: false } }), '');
  // through the hook: a lead whose own cwd is in a clone is K-4 (the lead runs nothing in or on a clone), before any directory text; a-integrator
  // is no clone role, so the clone rules ask nothing else of a start without --cwd
  const noCwd = hc(p, 'a-integrator', null);
  for (const where of [dir, path.join(dir, '.claude')]) {
    const r = runScript('tabs-guard.cjs', { hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: p.sid, cwd: where, tool_input: { command: noCwd } }, { cwd: where, env: penv(p) });
    assert.ok(denied(r), where);
    assert.ok(reasonOf(r).includes('the lead runs nothing in or on a clone'), `${where}: ${reasonOf(r)}`);
  }
});

T('g7 N-3: the tab of a clone worker is recorded like any profiled tab, so an agent start into another worker\'s pane is D-9; claude typed into a pane is D-9 too', () => {
  const p = ready();
  prepare(p, 'a-implementer');
  prepare(p, 'b-scout');
  const view = { GHORC_HERDR_TABS_JSON: JSON.stringify({ result: { tabs: [tabRow('a-implementer'), tabRow('b-scout', 'w1:t2')] } }), GHORC_HERDR_PANES_JSON: JSON.stringify({ result: { panes: [paneRow(), paneRow('w1:p2', 'w1:t2')] } }) };
  const run = (line) => pre(p, line, { env: view });
  allowed(run(tabCreate(p, 'a-implementer', p.C('a-implementer'))));
  allowed(run(tabCreate(p, 'b-scout', p.C('b-scout'))));
  const start = (name, pane) => agentStart(p, name).replace('--pane w1:p1', `--pane ${pane}`);
  allowed(run(start('a-implementer', 'w1:p1')));
  allowed(run(start('b-scout', 'w1:p2')));
  for (const [name, pane] of [['b-scout', 'w1:p1'], ['a-implementer', 'w1:p2']]) {
    const r = run(start(name, pane));
    assert.ok(denied(r), `${name} into ${pane}`);
    assert.ok(lines(reasonOf(r)).includes(D9(name)), `${name} into ${pane}: ${reasonOf(r)}`);
  }
  // an unreadable --pane while the records exist
  assert.ok(lines(reasonOf(run(start('a-implementer', '$PANE')))).includes(D9('a-implementer')));
  // claude typed into a pane, whatever the pane
  for (const line of ['herdr pane run w1:p1 "claude --model sonnet"', 'herdr pane run w1:p2 \'bash -c "claude -n x"\'', 'herdr pane send-keys w1:p1 c l a u d e Enter', 'hc keys a-implementer claude enter']) {
    const r = run(line);
    assert.ok(denied(r), line);
    assert.ok(reasonOf(r).includes('has no tab that this lead created with the profile\'s environment words'), `${line}: ${reasonOf(r)}`);
  }
  allowed(run('herdr pane run w1:p1 "npm test"'));
});
