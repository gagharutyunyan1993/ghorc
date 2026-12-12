'use strict';
// backend.prefer, worker.permissionArgs, the proven lead without GHORC_ROLE for the sticky handoff block, and the session
// root of HANDOFF.md. No real hc or herdr runs: the tools are a fake program (GHORC_HC_BIN / GHORC_HERDR_BIN) or an injected exec.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runScript, tmpProject, ctxPath, sid, TEST_TMP } = require('./helpers.cjs');

process.env.GHORC_TMP = TEST_TMP;
const backend = require('../scripts/lib/backend.cjs');
const role = require('../scripts/lib/role.cjs');
const validate = require('../scripts/lib/validate.cjs');
const defaults = require('../scripts/lib/defaults.json');
const cg = require('../scripts/lib/ctxguard.cjs');

// ---- a fake tool: prints FAKE_DIR/<args joined by _>.out, exit code from .code; appends the call to FAKE_LOG ------------
const FAKE = path.join(TEST_TMP, 'fake-role-tool.cjs');
fs.writeFileSync(
  FAKE,
  `const fs=require('fs'),path=require('path');
const key=process.argv.slice(2).join('_');
if(process.env.FAKE_LOG)fs.appendFileSync(process.env.FAKE_LOG,key+'\\n');
const f=(e)=>path.join(process.env.FAKE_DIR,key+'.'+e);
if(!fs.existsSync(f('out'))&&!fs.existsSync(f('code'))){console.error('unscripted: '+key);process.exit(3);}
if(fs.existsSync(f('out')))process.stdout.write(fs.readFileSync(f('out'),'utf8'));
process.exit(fs.existsSync(f('code'))?Number(fs.readFileSync(f('code'),'utf8')):0);
`,
);
const SPEC = JSON.stringify([process.execPath, FAKE]);
function fakeTool(files) {
  const dir = fs.mkdtempSync(path.join(TEST_TMP, 'fakerole-'));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  const log = path.join(dir, 'calls.log');
  return { dir, log, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []) };
}
const HERDR_LIST = (agents) => JSON.stringify({ result: { agents } });
const agent = (name, session) => ({ name, agent_status: 'working', agent_session: { value: session } });

// ---- step 1: backend.prefer ---------------------------------------------------------------------------------------------
test('prefer: both backends present: hc by default, herdr when asked; one present wins whatever the key says', () => {
  const both = { HC_TERMINAL_ID: 't9', HERDR_ENV: '1' };
  const calls = [];
  const exec = (...a) => (calls.push(a), HERDR_LIST([agent('x', 's')]));
  // default (no prefer, no config at this cwd): hc, herdr not asked
  const none = fs.mkdtempSync(path.join(TEST_TMP, 'nocfg-'));
  assert.equal(backend.detect({ env: both, exec, cwd: none }).backend, 'hc');
  assert.equal(backend.detect({ env: both, exec, prefer: 'hc' }).backend, 'hc');
  assert.equal(calls.length, 0, 'hc preferred: the herdr server is not asked');
  // herdr preferred and the server answers
  const h = backend.detect({ env: both, exec, prefer: 'herdr' });
  assert.equal(h.backend, 'herdr');
  assert.equal(h.raw, HERDR_LIST([agent('x', 's')]));
  // herdr preferred but down, missing or failing: hc stays
  const err = (props) => () => {
    throw Object.assign(new Error('boom'), props);
  };
  for (const props of [{ status: 1, stdout: '', stderr: '{"error":{"code":"server_not_running"}}' }, { code: 'ENOENT' }, { status: 2, stdout: '', stderr: 'weird' }, { code: 'ETIMEDOUT' }]) {
    const d = backend.detect({ env: both, exec: err(props), prefer: 'herdr' });
    assert.equal(d.backend, 'hc', JSON.stringify(props));
    assert.equal(d.terminal, 't9');
  }
  // one present: that one regardless of prefer
  calls.length = 0;
  assert.equal(backend.detect({ env: { HC_TERMINAL_ID: 't9' }, exec, prefer: 'herdr' }).backend, 'hc');
  assert.equal(calls.length, 0, 'hc alone: no herdr probe');
  assert.equal(backend.detect({ env: { HERDR_ENV: '1' }, exec, prefer: 'hc' }).backend, 'herdr');
  assert.equal(backend.detect({ env: { HERDR_ENV: '1' }, exec: err({ code: 'ENOENT' }), prefer: 'herdr' }).backend, 'none');
  // an unknown prefer value is the default
  assert.equal(backend.detect({ env: both, exec, prefer: 'bogus', cwd: none }).backend, 'hc');
});

test('prefer (c): scripts/backend.cjs reads backend.prefer from the project config; default stays hc', () => {
  const list = HERDR_LIST([agent('w1', 'x')]);
  const fake = fakeTool({ 'agent_list.out': list });
  const env = { HC_TERMINAL_ID: 't9', HERDR_ENV: '1', GHORC_HC_BIN: SPEC, GHORC_HERDR_BIN: SPEC, FAKE_DIR: fake.dir, FAKE_LOG: fake.log, GHORC_TOOL_TIMEOUT_MS: '30000' };
  const name = (cwd) => runScript('backend.cjs', '', { args: ['--name'], env, cwd }).out.trim();
  const herdrProject = tmpProject({ backend: { prefer: 'herdr' } });
  const hcProject = tmpProject({ backend: { prefer: 'hc' } });
  const plain = tmpProject({});
  assert.equal(name(herdrProject), 'herdr');
  assert.equal(name(hcProject), 'hc');
  assert.equal(name(plain), 'hc', 'default');
  assert.deepEqual(fake.calls(), ['agent_list'], 'herdr was probed only for the project that prefers it');
  // the same session with only HC_TERMINAL_ID: hc, whatever the key says
  const only = runScript('backend.cjs', '', { args: ['--name'], env: { ...env, HERDR_ENV: '' }, cwd: herdrProject });
  assert.equal(only.out.trim(), 'hc');
});

test('prefer: the key is validated and defaulted', () => {
  assert.deepEqual(defaults.backend, { prefer: 'hc' });
  const check = (cfg) => {
    const dir = tmpProject(cfg);
    return validate.checkFile(path.join(dir, '.claude', 'ghorc.json'));
  };
  assert.deepEqual(check({ backend: { prefer: 'herdr' } }).problems, []);
  assert.deepEqual(check({ backend: { prefer: 'hc' } }).problems, []);
  for (const bad of ['HC', 'both', '', 'none', 1, null]) {
    const r = check({ backend: { prefer: bad } });
    assert.ok(r.fatal.length > 0, `prefer ${JSON.stringify(bad)} is rejected`);
    assert.match(r.fatal[0], /backend\.prefer/);
  }
  assert.match(check({ backend: { prefr: 'hc' } }).problems[0], /unknown key: backend\.prefr/);
});

// ---- step 2: worker.permissionArgs --------------------------------------------------------------------------------------
test('worker.permissionArgs: default [] (the owner picks the mode at setup), strings only', () => {
  assert.deepEqual(defaults.worker.permissionArgs, []);
  assert.deepEqual(defaults.handoff.candidatePermissionArgs, []);
  const check = (cfg) => validate.checkFile(path.join(tmpProject(cfg), '.claude', 'ghorc.json'));
  assert.deepEqual(check({ worker: { permissionArgs: ['--permission-mode', 'acceptEdits'] } }).problems, []);
  assert.deepEqual(check({ worker: { permissionArgs: [] } }).problems, []);
  assert.ok(check({ worker: { permissionArgs: '--dangerously-skip-permissions' } }).fatal.length > 0, 'a string is not an array');
  const r = check({ worker: { permissionArgs: ['ok', 3] } });
  assert.match(r.fatal[0], /worker\.permissionArgs\[1\]: not a string/);
  assert.match(check({ worker: { permissionArg: [] } }).problems[0], /unknown key: worker\.permissionArg/);
});

// ---- step 3: the proven lead ---------------------------------------------------------------------------------------------
const hcGet = (obj) => JSON.stringify(obj);
function execHc(answer) {
  const calls = [];
  const exec = (prog, args) => {
    calls.push(args.join(' '));
    if (typeof answer === 'function') return answer(args);
    return answer;
  };
  exec.calls = calls;
  return exec;
}
const HC = { HC_TERMINAL_ID: 't5' };

test('provenLead: the role variable answers first and nothing is asked', () => {
  const exec = execHc(hcGet({ address: 't5', name: 'lead-x' }));
  assert.equal(role.provenLead({ env: { ...HC, GHORC_ROLE: 'lead' }, exec }), true);
  assert.equal(role.provenLead({ env: { ...HC, GHORC_ROLE: ' Lead ' }, exec }), true);
  // (a) a worker in a tab called lead-x is never a lead
  assert.equal(role.provenLead({ env: { ...HC, GHORC_ROLE: 'worker' }, exec }), false);
  assert.equal(role.provenLead({ env: { ...HC, GHORC_ROLE: 'WORKER' }, exec }), false);
  assert.equal(exec.calls.length, 0, 'no lookup when the role answers');
});

test('provenLead on hc: name with the lead prefix or no parent; everything else, and every failure, is not proven', () => {
  const lead = (obj, extra = {}) => role.provenLead({ env: HC, exec: execHc(hcGet(obj)), ...extra });
  assert.equal(lead({ address: 't5', name: 'lead-h12', parent: 't1' }), true, 'named lead-');
  assert.equal(lead({ address: 't5', name: 'LEAD-X', parent: 't1' }), true, 'case-insensitive');
  assert.equal(lead({ address: 't5', name: 'impl', parent: null }), true, 'no parent');
  assert.equal(lead({ address: 't5', parent: '' }), true, 'empty parent, no name');
  assert.equal(lead({ address: 't5', name: 'impl', parent: 't1' }), false, 'a worker');
  assert.equal(lead({ address: 't5', name: 'chief', parent: 't1' }, { leadPrefix: 'chief' }), true, 'configured prefix');
  assert.equal(lead({ address: 't5', name: 'lead-x', parent: 't1' }, { leadPrefix: '' }), false, 'empty prefix: only the parent counts');
  assert.equal(lead({ address: 't7', name: 'lead-x' }), false, 'the answer is about another terminal');
  assert.equal(lead({ jsonrpc: 'x' }), false, 'not a terminal object');
  assert.equal(lead([]), false);
  assert.equal(lead('lead-x'), false);
  // failures
  const ask = (exec, env = HC) => role.provenLead({ env, exec });
  assert.equal(ask(execHc('not json')), false, 'garbage');
  assert.equal(ask(execHc('')), false, 'empty');
  assert.equal(ask(() => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }), false, 'hc missing');
  assert.equal(ask(() => { throw Object.assign(new Error('x'), { code: 'ETIMEDOUT' }); }), false, 'timeout');
  assert.equal(ask(() => { throw Object.assign(new Error('x'), { status: 3, stdout: '{"name":"lead-x"}', stderr: '' }); }), false, 'non-zero exit');
  assert.equal(ask(execHc(hcGet({ address: 't5', name: 'lead-x' })), {}), false, 'no backend at all');
});

test('provenLead on herdr: the tab label of this session starts with the configured prefix, dash included', () => {
  const env = { HERDR_ENV: '1' };
  const mk = (agents) => () => HERDR_LIST(agents);
  const lead = (agents, extra = {}) => role.provenLead({ env, exec: mk(agents), session: 's1', ...extra });
  assert.equal(lead([agent('lead-h12', 's1')]), true);
  assert.equal(lead([agent('lead-next45', 's1')], { leadPrefix: 'lead-' }), true, 'next45');
  for (const name of ['leaderboard-ui', 'leads-export', 'leadtime', 'lead']) assert.equal(lead([agent(name, 's1')], { leadPrefix: 'lead-' }), false, `${name} is not a lead with the prefix lead-`);
  for (const name of ['lead1', 'leadtime', 'lead-x']) assert.equal(lead([agent(name, 's1')], { leadPrefix: 'lead' }), true, `${name} with the dashless prefix lead`);
  assert.equal(lead([agent('Lead-X', 's1')]), true, 'case-insensitive');
  assert.equal(lead([agent('impl', 's1'), agent('lead-x', 's2')]), false, 'another session is the lead');
  assert.equal(lead([agent('impl', 's1')]), false);
  assert.equal(lead([agent('lead-x', 's1')], { session: '' }), false, 'no session id: nothing to match');
  assert.equal(lead([agent('lead-x', 's1')], { leadPrefix: '' }), false);
  assert.equal(lead([agent('lead-x', 's1')], { leadPrefix: '-' }), false, 'a prefix that is only a dash matches no tab name');
  assert.equal(role.provenLead({ env, exec: () => 'not json', session: 's1' }), false);
  assert.equal(role.provenLead({ env, exec: () => { throw Object.assign(new Error('x'), { code: 'ETIMEDOUT' }); }, session: 's1' }), false);
  assert.equal(role.provenLead({ env: { ...env, GHORC_ROLE: 'worker' }, exec: mk([agent('lead-x', 's1')]), session: 's1' }), false);
});

test('provenLead: with both backends the preferred one is asked', () => {
  const env = { HC_TERMINAL_ID: 't5', HERDR_ENV: '1' };
  const exec = (prog, args) => (args[0] === 'agent' ? HERDR_LIST([agent('impl', 's1')]) : hcGet({ address: 't5', name: 'lead-x' }));
  assert.equal(role.provenLead({ env, exec, session: 's1', prefer: 'hc' }), true, 'hc says lead');
  assert.equal(role.provenLead({ env, exec, session: 's1', prefer: 'herdr' }), false, 'herdr says worker');
});

// ---- the hook: sticky block for a proven lead only ----------------------------------------------------------------------
const STICKY = { handoff: { stickyOnCompact: true } };
const SEC = 1000;
function writeCtx(cwd, s, tokens) {
  const p = ctxPath(cwd, s);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ used_percentage: 9, current_usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: tokens - 1000 }, context_window_size: 1000000 }));
}
const hook = (cwd, s, event, extra = {}) => ({ hook_event_name: event, session_id: s, cwd, ...extra });
const json = (r) => (r.out.trim() ? JSON.parse(r.out) : {});
const blocks = (r) => json(r).decision === 'block';
function session(config = STICKY, tokens = 12000) {
  const cwd = tmpProject(config);
  const s = sid();
  writeCtx(cwd, s, tokens);
  fs.writeFileSync(path.join(cwd, 'STATE.md'), 'state\n');
  return { cwd, s };
}
// env of a roleless session in an hc terminal whose `hc get` answer is `answer` (a string), or with no hc program at all
function hcEnv(answer, role = '') {
  const t = fakeTool(answer === null ? {} : { 'get_t5.out': answer });
  return { env: { GHORC_ROLE: role, HC_TERMINAL_ID: 't5', GHORC_HC_BIN: SPEC, FAKE_DIR: t.dir, FAKE_LOG: t.log, GHORC_TOOL_TIMEOUT_MS: '30000' }, tool: t };
}
const compactStop = (cwd, s, env) => {
  const c = runScript('context-guard.cjs', hook(cwd, s, 'SessionStart', { source: 'compact' }), { env });
  const st = runScript('context-guard.cjs', hook(cwd, s, 'Stop', { stop_hook_active: false }), { env });
  return { c, st };
};

// ---- step 4: the root of HANDOFF.md is the session's own worktree --------------------------------------------------------
const GIT_ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
function git(cwd, ...args) {
  const r = spawnSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// a main checkout with a linked worktree; the ctx file is written under the main root
function mainWithWorktree(name) {
  const main = tmpProject({ handoff: { stickyOnCompact: true } });
  git(main, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(main, 'a.txt'), 'a\n');
  git(main, 'add', 'a.txt');
  git(main, 'commit', '-q', '-m', 'init');
  const wt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-wt-')), name);
  process.on('exit', () => fs.rmSync(path.dirname(wt), { recursive: true, force: true }));
  git(main, 'worktree', 'add', '-q', '-b', name, wt);
  return { main, wt };
}
const rewindStop = (s) => {
  const file = path.join(TEST_TMP, s, 'ctxguard.json');
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  st.stopBlockAt -= 61 * SEC;
  fs.writeFileSync(file, JSON.stringify(st));
};

test('step 4: outside a linked worktree the root is the project root as before (a subdirectory, CLAUDE_PROJECT_DIR)', () => {
  const { sessionRoot } = require('../scripts/lib/root.cjs');
  const main = tmpProject();
  git(main, 'init', '-q', '-b', 'main');
  const sub = path.join(main, 'pkg', 'inner');
  fs.mkdirSync(sub, { recursive: true });
  const real = (p) => fs.realpathSync.native(p).toLowerCase(); // native: 8.3 short names expanded, as git prints them
  assert.equal(real(sessionRoot(main)), real(main));
  assert.equal(real(sessionRoot(sub)), real(main));
  const plain = fs.mkdtempSync(path.join(TEST_TMP, 'nogit-'));
  assert.equal(real(sessionRoot(plain)), real(plain), 'no git: cwd');
});

// ---- 0.21.0: the registration is read before GHORC_ROLE (P-F18) ----
test('worker-status: no-env-role: a registered worker is a worker without GHORC_ROLE; the registration beats the variable', () => {
  const workersLib = require('../scripts/lib/workers.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-role-'));
  const saved = process.env.GHORC_TMP;
  process.env.GHORC_TMP = dir;
  try {
    const uuid = '00000000-0000-4000-8000-000000000301';
    const root = path.join(dir, 'proj');
    const reg = { v: 1, uuid, name: 'a1-implementer', role: 'worker', lead_session: 'lead-s', lead_pid: null, root, cwd: root, report: path.join(root, 'r.md'), brief: path.join(root, 'b.md'), host: 'tmux', claude_argv: ['claude'], spawned_at: Date.now(), last_send_at: 0, start_s: 60, fileModeEnd: 'stay', profile: false, clone: null };
    // no registration yet: the variable decides, as before
    assert.equal(role.role({ env: {}, sessionId: 'worker-s' }), '');
    assert.equal(role.isWorker({ env: { GHORC_ROLE: 'worker' }, sessionId: 'worker-s' }), true);
    assert.ok(workersLib.writeRegistration(reg));
    const st = { v: 1, uuid, name: reg.name, state: 'idle', ts: Date.now(), event: 'SessionStart', detail: '', waiting_for: '', claude_pid: null, session_id: 'worker-s', transcript: '', prompt_count: 0, last_prompt_hash: '', report_line: '', last_message: '', stop_hook_active: false, warnings: [] };
    assert.ok(workersLib.writeJson(workersLib.paths(uuid).status, st));
    // found by its session id, with no GHORC_ROLE at all
    assert.equal(role.role({ env: {}, sessionId: 'worker-s' }), 'worker');
    assert.equal(role.isWorker({ env: {}, sessionId: 'worker-s' }), true);
    assert.equal(role.isLead({ env: {}, sessionId: 'worker-s' }), false);
    assert.equal(role.provenLead({ env: {}, sessionId: 'worker-s' }), false);
    // a lost or wrong GHORC_ROLE does not make a registered worker a lead
    assert.equal(role.role({ env: { GHORC_ROLE: 'lead' }, sessionId: 'worker-s' }), 'worker');
    // found by GHORC_WORKER_UUID when the session id is not known
    assert.equal(role.role({ env: { GHORC_WORKER_UUID: uuid } }), 'worker');
    // another session with no registration keeps the plain reading
    assert.equal(role.role({ env: { GHORC_ROLE: ' Lead ' }, sessionId: 'other-s' }), 'lead');
    assert.equal(role.roleOf({ GHORC_ROLE: ' Worker ' }), 'worker');
  } finally {
    if (saved === undefined) delete process.env.GHORC_TMP;
    else process.env.GHORC_TMP = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
