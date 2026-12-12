'use strict';
// ghorc 2, work H4 (docs/v2/hooks-plan.md, section 5): the message `session` of the hook, against the stand-in daemon
// (ghorc-mockd, next to the hook binary). Runs only with GHORC_HOOK_BIN set.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { tmpProject, bareProject, sid, HOOK_BIN } = require('../helpers.cjs');

const skip = HOOK_BIN ? false : 'GHORC_HOOK_BIN is not set';
const MOCKD = HOOK_BIN ? path.join(path.dirname(HOOK_BIN), 'ghorc-mockd.exe') : '';
let seq = 0;

function pipeName() {
  return `\\\\.\\pipe\\ghorc-h4-${process.pid}-${Date.now()}-${seq++}`;
}

// A stand-in daemon on a fresh pipe; resolves with { pipe, stop }.
async function mock() {
  const pipe = pipeName();
  const child = spawn(MOCKD, ['--pipe', pipe, '--lifetime-s', '120'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    child.once('error', reject);
    child.once('exit', () => reject(new Error('mockd exited')));
  });
  return { pipe, stop: () => child.kill() };
}

const env = (extra) => ({ ...process.env, CLAUDE_PROJECT_DIR: '', GHORC_RUN_ID: '', GHORC_HOOK_RULE_TAG: '', ...extra });

function hook(event, input, { pipe, tmp, ...more }) {
  const t0 = process.hrtime.bigint();
  const r = spawnSync(HOOK_BIN, ['hook', event], { input: typeof input === 'string' ? input : JSON.stringify({ hook_event_name: event, ...input }), encoding: 'utf8', env: env({ GHORC_PIPE: pipe, GHORC_TMP: tmp, ...more }) });
  r.ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.equal(r.status, 0, r.stderr);
  return r;
}

const sessions = (pipe) => JSON.parse(spawnSync(HOOK_BIN, ['status'], { encoding: 'utf8', env: env({ GHORC_PIPE: pipe }) }).stdout).sessions;
const one = (pipe, id) => sessions(pipe).find((s) => s.session_id === id);
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-h4-tmp-'));

async function withMock(fn) {
  const m = await mock();
  try {
    await fn(m.pipe, scratch());
  } finally {
    m.stop();
  }
}

test('SessionStart reports started with project, cwd and event', { skip }, () => withMock((pipe, tmp) => {
  const cwd = tmpProject({});
  const id = sid();
  hook('SessionStart', { session_id: id, cwd }, { pipe, tmp });
  const s = one(pipe, id);
  assert.equal(s.status, 'started');
  assert.equal(s.project, path.basename(cwd));
  assert.equal(s.cwd, cwd);
  assert.equal(s.hook_event, 'SessionStart');
  assert.equal(fs.readFileSync(path.join(tmp, id, 'status'), 'utf8'), 'started');
}));

test('Stop, PermissionRequest and Notification map to idle and waiting_permission', { skip }, () => withMock((pipe, tmp) => {
  const cwd = tmpProject({});
  const id = sid();
  const at = (event, extra = {}) => { hook(event, { session_id: id, cwd, ...extra }, { pipe, tmp }); return one(pipe, id)?.status; };
  assert.equal(at('Stop'), 'idle');
  assert.equal(at('PermissionRequest'), 'waiting_permission');
  assert.equal(at('Notification', { notification_type: 'idle_prompt' }), 'idle');
  assert.equal(at('Notification', { notification_type: 'permission_prompt' }), 'waiting_permission');
  assert.equal(at('Notification', { notification_type: 'auth_success' }), 'waiting_permission', 'another type sends nothing');
  assert.equal(at('Notification', { notification_type: 'elicitation_dialog' }), 'waiting_permission');
}));

test('StopFailure reports error with the error type as the message', { skip }, () => withMock((pipe, tmp) => {
  const cwd = tmpProject({});
  const [a, b] = [sid(), sid()];
  hook('StopFailure', { session_id: a, cwd, error: 'rate_limit' }, { pipe, tmp });
  hook('StopFailure', { session_id: b, cwd }, { pipe, tmp });
  assert.deepEqual([one(pipe, a).status, one(pipe, a).message], ['error', 'rate_limit']);
  assert.equal(one(pipe, b).message, 'unknown');
}));

test('SessionEnd reports ended and removes only the status file', { skip }, () => withMock((pipe, tmp) => {
  const cwd = tmpProject({});
  const id = sid();
  hook('SessionStart', { session_id: id, cwd }, { pipe, tmp });
  fs.writeFileSync(path.join(tmp, id, 'confine-on.json'), '{}');
  hook('SessionEnd', { session_id: id, cwd }, { pipe, tmp });
  assert.equal(one(pipe, id), undefined, 'an ended session leaves the board');
  assert.ok(!fs.existsSync(path.join(tmp, id, 'status')));
  assert.ok(fs.existsSync(path.join(tmp, id, 'confine-on.json')), 'the sticky confinement record stays for a resumed session');
}));

test('a subagent and a daemon attempt send nothing', { skip }, () => withMock((pipe, tmp) => {
  const cwd = tmpProject({});
  const [a, b] = [sid(), sid()];
  hook('Stop', { session_id: a, cwd, agent_id: 'agent-1' }, { pipe, tmp });
  hook('Stop', { session_id: b, cwd }, { pipe, tmp, GHORC_RUN_ID: 'run-1' });
  assert.deepEqual(sessions(pipe), []);
  assert.ok(!fs.existsSync(path.join(tmp, a)) && !fs.existsSync(path.join(tmp, b)), 'no status file either');
}));

test('PreToolUse sends working once after idle, not on every call', { skip }, async () => withMock(async (pipe, tmp) => {
  const cwd = tmpProject({});
  const id = sid();
  const call = () => hook('PreToolUse', { session_id: id, cwd, tool_name: 'Read', tool_input: { file_path: path.join(cwd, 'a.txt') } }, { pipe, tmp });
  hook('Stop', { session_id: id, cwd }, { pipe, tmp });
  assert.equal(one(pipe, id).status, 'idle');
  assert.equal(call().stdout, '');
  const first = one(pipe, id);
  assert.equal(first.status, 'working');
  await new Promise((r) => setTimeout(r, 40));
  call();
  assert.equal(one(pipe, id).last_seen, first.last_seen, 'the second call sent nothing');
  hook('PermissionRequest', { session_id: id, cwd }, { pipe, tmp });
  call();
  assert.equal(one(pipe, id).status, 'working', 'again after waiting_permission');
}));

test('a denied PreToolUse still prints the deny first, then reports working', { skip }, () => withMock((pipe, tmp) => {
  const cwd = tmpProject({});
  const id = sid();
  const r = hook('PreToolUse', { session_id: id, cwd, tool_name: 'Agent', tool_input: { subagent_type: 'Explore' } }, { pipe, tmp });
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(one(pipe, id).status, 'working');
}));

test('no daemon: the attempt is marked before the send, the next call does not retry', { skip }, async () => {
  const tmp = scratch();
  const pipe = pipeName();
  const cwd = tmpProject({});
  const id = sid();
  const call = () => hook('PreToolUse', { session_id: id, cwd, tool_name: 'Read', tool_input: { file_path: path.join(cwd, 'a.txt') } }, { pipe, tmp });
  const r = call();
  assert.equal(r.stdout, '');
  assert.equal(fs.readFileSync(path.join(tmp, id, 'status'), 'utf8'), 'working', 'marked with no daemon to hear it');
  const m = await mock();
  try {
    call();
    assert.equal(sessions(m.pipe).length, 0, 'a daemon that appears later is not told by the next call');
  } finally {
    m.stop();
  }
});

test('a long message and a long cwd are cut, the report is not refused', { skip }, () => withMock((pipe, tmp) => {
  const cwd = tmpProject({});
  const id = sid();
  const longCwd = path.join(cwd, 'é'.repeat(900));
  hook('StopFailure', { session_id: id, cwd: longCwd, error: '€'.repeat(2000) }, { pipe, tmp, CLAUDE_PROJECT_DIR: cwd });
  const s = one(pipe, id);
  assert.equal(s.status, 'error');
  assert.ok(Buffer.byteLength(s.message) <= 2048 && Buffer.byteLength(s.message) > 2040, String(Buffer.byteLength(s.message)));
  assert.ok(!s.message.includes('�') && /^€+$/.test(s.message), 'cut on a character boundary');
  assert.ok(Buffer.byteLength(s.cwd) <= 1024 && Buffer.byteLength(s.cwd) > 1020, String(Buffer.byteLength(s.cwd)));
  assert.ok(!s.cwd.includes('�'));
}));

test('a long cwd on ended: the session still leaves the board', { skip }, () => withMock((pipe, tmp) => {
  const cwd = tmpProject({});
  const id = sid();
  hook('SessionStart', { session_id: id, cwd }, { pipe, tmp });
  hook('SessionEnd', { session_id: id, cwd: path.join(cwd, 'x'.repeat(3000)) }, { pipe, tmp, CLAUDE_PROJECT_DIR: cwd });
  assert.equal(one(pipe, id), undefined);
}));

test('a session_id over 128 bytes is not sent, the call still ends 0', { skip }, () => withMock((pipe, tmp) => {
  const cwd = tmpProject({});
  hook('Stop', { session_id: 'x'.repeat(129), cwd }, { pipe, tmp });
  assert.deepEqual(sessions(pipe), []);
}));

test('a silent daemon costs at most the limit; the decision is already printed', { skip }, async () => {
  const pipe = pipeName();
  const server = net.createServer((sock) => sock.on('data', () => {}).on('error', () => {}));
  await new Promise((r) => server.listen(pipe, r));
  try {
    const tmp = scratch();
    const cwd = tmpProject({});
    const call = (event, input) => hook(event, { session_id: sid(), cwd, ...input }, { pipe, tmp });
    const deny = call('PreToolUse', { tool_name: 'Agent', tool_input: { subagent_type: 'Explore' } });
    assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(deny.ms < 600, `PreToolUse took ${deny.ms} ms`);
    const stop = call('Stop', {});
    assert.equal(stop.stdout, '');
    assert.ok(stop.ms < 800, `Stop took ${stop.ms} ms`);
  } finally {
    server.close();
  }
});

test('a project without a config sends nothing', { skip }, () => withMock((pipe, tmp) => {
  hook('SessionStart', { session_id: sid(), cwd: bareProject() }, { pipe, tmp });
  assert.deepEqual(sessions(pipe), []);
}));

test('garbage on stdin: empty, exit 0, nothing sent', { skip }, () => withMock((pipe, tmp) => {
  const cwd = tmpProject({});
  const r = hook('Stop', '###', { pipe, tmp, CLAUDE_PROJECT_DIR: cwd });
  assert.equal(r.stdout, '');
  assert.deepEqual(sessions(pipe), []);
}));

test('a session_id of dots never reaches the parent directory', { skip }, () => withMock((pipe, tmp) => {
  const inner = path.join(tmp, 'inner');
  fs.mkdirSync(inner);
  fs.writeFileSync(path.join(tmp, 'keep.txt'), 'x');
  const cwd = tmpProject({});
  hook('SessionEnd', { session_id: '..', cwd }, { pipe, tmp: inner });
  hook('Stop', { session_id: '..', cwd }, { pipe, tmp: inner });
  assert.ok(fs.existsSync(path.join(tmp, 'keep.txt')) && fs.existsSync(inner));
  assert.ok(!fs.existsSync(path.join(tmp, 'status')), 'nothing written beside the temporary directory');
}));

test('GHORC_PIPE naming a regular file: the file is left as it was', { skip }, () => {
  const tmp = scratch();
  const file = path.join(tmp, 'not-a-pipe.txt');
  const text = 'ORIGINAL CONTENT '.repeat(40);
  fs.writeFileSync(file, text);
  const cwd = tmpProject({});
  for (const event of ['SessionStart', 'Stop', 'PreToolUse']) {
    hook(event, { session_id: sid(), cwd, tool_name: 'Read', tool_input: { file_path: path.join(cwd, 'a.txt') } }, { pipe: file, tmp });
  }
  assert.equal(fs.readFileSync(file, 'utf8'), text);
});

test('SessionStart removes session directories older than 7 days: only those, and not through links (1.3)', { skip }, () => withMock((pipe, tmp) => {
  const crypto = require('node:crypto');
  const day = 86400e3;
  const age = (p, days) => { const t = new Date(Date.now() - days * day); fs.utimesSync(p, t, t); };
  const dir = (name, days, files = { status: 'idle' }) => {
    const d = path.join(tmp, name);
    fs.mkdirSync(d);
    for (const [f, c] of Object.entries(files)) { fs.writeFileSync(path.join(d, f), c); age(path.join(d, f), days); }
    age(d, days);
    return d;
  };
  const stale = dir(crypto.randomUUID(), 10);
  const fresh = dir(crypto.randomUUID(), 1);
  const active = dir(crypto.randomUUID(), 10, { status: 'idle', 'read-a.json': '{}' });
  fs.writeFileSync(path.join(active, 'read-a.json'), '{"n":2}'); // a record written today
  fs.utimesSync(active, new Date(Date.now() - 10 * day), new Date(Date.now() - 10 * day));
  const other = dir('ctx', 30);
  const aFile = path.join(tmp, crypto.randomUUID());
  fs.writeFileSync(aFile, 'x');
  age(aFile, 30);
  const outside = dir('outside', 30, { 'keep.txt': 'x' });
  const link = path.join(tmp, crypto.randomUUID());
  fs.symlinkSync(outside, link, 'junction');
  const cwd = tmpProject({});
  hook('SessionStart', { session_id: sid(), cwd }, { pipe, tmp });
  assert.ok(!fs.existsSync(stale), 'an old session directory goes');
  assert.ok(fs.existsSync(fresh), 'a young one stays');
  assert.ok(fs.existsSync(active), 'one with a file written today stays');
  assert.ok(fs.existsSync(other), 'a directory that is no session id stays');
  assert.ok(fs.existsSync(aFile), 'a file stays');
  assert.ok(fs.existsSync(path.join(outside, 'keep.txt')), 'a link is not followed');
  const many = Array.from({ length: 205 }, () => dir(crypto.randomUUID(), 9));
  const left = () => many.filter((d) => fs.existsSync(d)).length;
  hook('SessionStart', { session_id: sid(), cwd }, { pipe, tmp });
  assert.equal(left(), 5, 'at most 200 removals in one run');
  hook('SessionStart', { session_id: sid(), cwd }, { pipe, tmp });
  assert.equal(left(), 0);
}));
