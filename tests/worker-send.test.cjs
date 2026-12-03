'use strict';
// worker.cjs send (H8-H12, design 15: worker-send rows). In-process with a stub host adapter, a fake clock and the real store.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-wks-'));
process.env.GHORC_TMP = TMP;
process.env.GHORC_HOME = path.join(TMP, 'home');
process.env.GHORC_USER_FILE = path.join(TMP, 'user.json');
process.env.GHORC_TOOL_TIMEOUT_MS = '30000';
process.on('exit', () => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* still open */
  }
});
const c = require('../scripts/lib/hosts/contract.cjs');
const W = require('../scripts/lib/workers.cjs');
const worker = require('../scripts/worker.cjs');

const clock = (start = Date.now()) => {
  const k = { t: start, now: () => k.t, sleep: (ms) => { k.t += ms; } };
  return k;
};
let seq = 0;
const mkRoot = () => fs.mkdtempSync(path.join(TMP, 'p-'));
function mkReg(root, over = {}) {
  seq++;
  const uuid = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
  const name = over.name || `w${seq}-implementer`;
  const reg = {
    uuid, name, role: 'worker', lead_session: 's1', lead_pid: 4242, root, cwd: root,
    report: path.join(root, '.claude', 'ghorc-out', `${name}.md`), brief: path.join(root, 'b.md'), host: 'herdr',
    claude_argv: ['claude', '--session-id', uuid, 'Read b.md and do the task in it.'],
    spawned_at: Date.now() - 60000, last_send_at: 0, start_s: 90, fileModeEnd: 'exit', profile: false, clone: null, ...over,
  };
  assert.ok(W.writeRegistration(reg));
  W.writeLead(uuid, { host: reg.host, ref: `ref-${seq}`, title: name, pids: { claude: null, launcher: null } });
  return reg;
}
const setStatus = (reg, state, fields = {}, ts = Date.now()) => W.setState(reg.uuid, state, { event: 'Stop', ...fields }, ts);
const row = (reg) => ({ ref: W.readLead(reg.uuid).ref, name: reg.name, state: 'idle', pid: null, cwd: null, session: null, dead: false });

// The hooks of the worker, simulated: a submitted text becomes a UserPromptSubmit with its hash.
function submitted(reg, k, text) {
  const cur = W.readStatus(reg.uuid) || {};
  W.setState(reg.uuid, 'working', { event: 'UserPromptSubmit', prompt_count: (cur.prompt_count || 0) + 1, last_prompt_hash: W.promptHash(text) }, k.t);
}

function stub(id = 'herdr', over = {}) {
  const calls = [];
  const st = { rows: [], screen: 'output\n> ', onText: null, onEnter: null, hostStatus: 'idle' };
  const ad = {
    id, mode: 'full', sendSubmits: false,
    sendText(ctx, ref, t) { calls.push(['sendText', t]); if (st.onText) st.onText(t); },
    sendEnter() { calls.push(['sendEnter']); if (st.onEnter) st.onEnter(); },
    read() { calls.push(['read']); return st.screen; },
    list() { return st.rows; },
    close() { calls.push(['close']); },
    hostStatus() { return st.hostStatus; },
    ...over,
  };
  const hosts = { detect: () => ({ host: id, mode: 'full', verified: true, reason: '', caps: [], version: null }), get: () => ad, remote: () => null };
  return { calls, st, ad, hosts };
}

function run(args, o) {
  const out = [];
  const err = [];
  const k = o.clock || clock();
  const code = worker.run([...args, '--root', o.root, '--session', 's1'], {
    env: { ...process.env, CLAUDE_CODE_SESSION_ID: 's1', HERDR_PANE_ID: '', TMUX_PANE: '', WEZTERM_PANE: '', HC_TERMINAL_ID: '' },
    cwd: o.root, now: k.now, sleep: k.sleep, out: (s) => out.push(s), err: (s) => err.push(s), hosts: o.hosts, cfg: {}, leadPid: 4242,
  });
  return { code, out, err, k };
}
const sent = (s) => s.calls.filter((x) => x[0] === 'sendText').length;
const enters = (s) => s.calls.filter((x) => x[0] === 'sendEnter').length;

// an idle worker, settled, whose composer is empty
function idle(over = {}) {
  const root = mkRoot();
  const k = clock();
  const s = stub(over.host || 'herdr', over.ad);
  const reg = mkReg(root, { host: over.host || 'herdr' });
  setStatus(reg, over.state || 'idle', { prompt_count: 1 }, k.t - 5000);
  s.st.rows = [row(reg)];
  return { root, k, s, reg };
}

test('send: text, Enter, confirmation by the prompt hash, last_send_at (H8-H11)', () => {
  const { root, k, s, reg } = idle();
  const text = 'Read notes/next.md and continue';
  s.st.onText = (t) => { s.st.screen = `output\n> ${t}`; };
  s.st.onEnter = () => submitted(reg, k, text);
  const r = run(['send', reg.name, text], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(r.out[0], new RegExp(`^sent ${reg.name} after=\\d+$`));
  assert.deepEqual(s.calls.filter((x) => x[0] !== 'read'), [['sendText', text], ['sendEnter']]);
  assert.ok(W.readRegistration(reg.uuid).last_send_at > 0);
  assert.equal(`${r.out[0]}`.endsWith(String(W.readRegistration(reg.uuid).last_send_at)), true);
});

test('not-ready: a worker that is working gets nothing', () => {
  const { root, k, s, reg } = idle({ state: 'working' });
  const r = run(['send', reg.name, 'hello'], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /^worker\.cjs: not-idle: /);
  assert.equal(sent(s), 0);
});

test('not-ready: an idle worker that changed less than 3 s ago is not settled', () => {
  const { root, k, s, reg } = idle();
  setStatus(reg, 'idle', { prompt_count: 1 }, k.t - 1000);
  const r = run(['send', reg.name, 'hello'], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /not-idle/);
  assert.equal(sent(s), 0);
});

test('blocked-refuse: no text and no Enter to a worker on a dialog (H12)', () => {
  const { root, k, s, reg } = idle({ state: 'blocked' });
  let r = run(['send', reg.name, 'hello'], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /^worker\.cjs: blocked: /);
  const b = idle();
  b.s.st.hostStatus = 'blocked';
  r = run(['send', b.reg.name, 'hello'], { root: b.root, hosts: b.s.hosts, clock: b.k });
  assert.match(r.err[0], /blocked/);
  const d = idle();
  d.s.st.hostStatus = 'unknown';
  d.s.st.screen = 'Do you want to proceed?\n 1. Yes\n 2. No';
  r = run(['send', d.reg.name, 'hello'], { root: d.root, hosts: d.s.hosts, clock: d.k });
  assert.match(r.err[0], /blocked/);
  assert.equal(sent(s) + sent(b.s) + sent(d.s), 0);
});

test('owner-draft: a composer that holds text is not overwritten (B-15)', () => {
  const { root, k, s, reg } = idle();
  s.st.screen = 'output\n> half typed by the owner';
  const r = run(['send', reg.name, 'hello'], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /composer/);
  assert.equal(sent(s), 0);
  s.st.screen = 'output\n> Try "fix the bug"';
  s.st.onText = () => { s.st.screen = 'output\n> hello'; };
  s.st.onEnter = () => submitted(reg, k, 'hello');
  assert.equal(run(['send', reg.name, 'hello'], { root, hosts: s.hosts, clock: k }).code, 0);
});

test('placeholder: "[Pasted text" on the screen counts as the text being there', () => {
  const { root, k, s, reg } = idle();
  const text = 'x'.repeat(300);
  s.st.onText = () => { s.st.screen = 'output\n> [Pasted text #1 +1 lines]'; };
  s.st.onEnter = () => submitted(reg, k, text);
  const t0 = k.t;
  const r = run(['send', reg.name, text], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, 0);
  assert.ok(k.t - t0 < c.TIMING.sendEchoMs, 'the echo wait ended at the placeholder, not at its limit');
});

test('wrap: the text is found on a screen that wrapped it', () => {
  const { root, k, s, reg } = idle();
  const text = 'Read /a/long/path/to/the/brief-file-name-with-many-chars.md and continue the task';
  s.st.onText = () => { s.st.screen = 'output\n> Read /a/long/path/to/the/brief-file-\nname-with-many-chars.md and continue\nthe task'; };
  s.st.onEnter = () => submitted(reg, k, text);
  const t0 = k.t;
  assert.equal(run(['send', reg.name, text], { root, hosts: s.hosts, clock: k }).code, 0);
  assert.ok(k.t - t0 < c.TIMING.sendEchoMs);
  assert.equal(worker.screenHolds('a b\nc d', 'a b c d'), true);
});

test('reread-before-enter: a worker that became blocked between text and Enter gets no Enter (A-08)', () => {
  const { root, k, s, reg } = idle();
  s.st.onText = () => setStatus(reg, 'blocked', { waiting_for: 'permission' }, k.t);
  const r = run(['send', reg.name, 'hello'], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /blocked/);
  assert.equal(enters(s), 0);
});

test('no-double: a text that never shows up as a prompt gets one Enter retry and is never resent (H11)', () => {
  const { root, k, s, reg } = idle();
  s.st.onText = (t) => { s.st.screen = `output\n> ${t}`; };
  const r = run(['send', reg.name, 'hello there'], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, 1);
  assert.match(r.err[0], /^worker\.cjs: submit-not-observed: /);
  assert.ok(r.err.some((l) => l.startsWith('| ')), 'a screen excerpt follows');
  assert.equal(sent(s), 1);
  assert.equal(enters(s), 2);
  assert.equal(W.readRegistration(reg.uuid).last_send_at, 0);
});

test('stale-lock: a send lock of a dead holder is taken over; a live holder means busy (B-31)', () => {
  const { root, k, s, reg } = idle();
  const lock = W.paths(reg.uuid).sendlock;
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(lock, JSON.stringify({ pid: dead, started_ms: Date.now(), ts: Date.now() }));
  s.st.onText = (t) => { s.st.screen = `output\n> ${t}`; };
  s.st.onEnter = () => submitted(reg, k, 'hello');
  assert.equal(run(['send', reg.name, 'hello'], { root, hosts: s.hosts, clock: k }).code, 0);
  assert.equal(fs.existsSync(lock), false, 'released');
  const b = idle();
  fs.writeFileSync(W.paths(b.reg.uuid).sendlock, JSON.stringify({ pid: process.pid, started_ms: Date.now(), ts: Date.now() }));
  const r = run(['send', b.reg.name, 'hello'], { root: b.root, hosts: b.s.hosts, clock: b.k });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /^worker\.cjs: busy: /);
  assert.equal(sent(b.s), 0);
  assert.equal(fs.existsSync(W.paths(b.reg.uuid).sendlock), true, 'a lock of another holder is not removed');
});

test('hc-no-enter: a host whose send submits by itself gets no separate Enter, and is still confirmed by hash (Hc-4)', () => {
  const { root, k, s, reg } = idle({ host: 'hc', ad: { sendSubmits: true, sendEnter() { throw c.hostError('unsupported', 'no Enter form'); } } });
  s.st.onText = (t) => submitted(reg, k, t);
  const r = run(['send', reg.name, 'hello'], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.equal(enters(s), 0);
  const b = idle({ host: 'hc', ad: { sendSubmits: true } });
  const r2 = run(['send', b.reg.name, 'hello'], { root: b.root, hosts: b.s.hosts, clock: b.k });
  assert.equal(r2.code, 1);
  assert.match(r2.err[0], /submit-not-observed/);
});

test('send: file mode, too long and multi-line texts are refused', () => {
  const { root, k, s, reg } = idle();
  let r = run(['send', reg.name, 'x'.repeat(501)], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /too-long/);
  r = run(['send', reg.name, 'one\ntwo'], { root, hosts: s.hosts, clock: k });
  assert.match(r.err[0], /too-long/);
  const f = idle({ host: 'wt' });
  r = run(['send', f.reg.name, 'hello'], { root: f.root, hosts: f.s.hosts, clock: f.k });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /unsupported/);
  assert.equal(sent(s) + sent(f.s), 0);
  const o = idle();
  W.updateRegistration(o.reg.uuid, { lead_session: 'someone', lead_pid: process.pid });
  r = run(['send', o.reg.name, 'hello'], { root: o.root, hosts: o.s.hosts, clock: o.k });
  assert.match(r.err[0], /not-mine/);
});
