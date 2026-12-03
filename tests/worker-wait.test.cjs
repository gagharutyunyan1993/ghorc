'use strict';
// worker.cjs wait / status / list / adopt / spawn (design 15: worker-wait rows). In-process through worker.run with a stub host
// adapter, a fake clock and the real worker store under a temp GHORC_TMP.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-wkw-'));
process.env.GHORC_TMP = TMP;
process.env.GHORC_HOME = path.join(TMP, 'home');
process.env.GHORC_USER_FILE = path.join(TMP, 'user.json');
process.env.GHORC_TOOL_TIMEOUT_MS = '30000';
const kids = [];
process.on('exit', () => {
  for (const k of kids) {
    try {
      k.kill();
    } catch {
      /* gone */
    }
  }
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* still open */
  }
});
const c = require('../scripts/lib/hosts/contract.cjs');
const W = require('../scripts/lib/workers.cjs');
const worker = require('../scripts/worker.cjs');
const realArgv = require('../scripts/lib/claude-argv.cjs');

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
    claude_argv: ['claude', '--session-id', uuid, '-n', name, '--model', 'sonnet', '--effort', 'low', 'Read b.md and do the task in it.'],
    spawned_at: Date.now() - 5000, last_send_at: 0, start_s: 90, fileModeEnd: 'exit', profile: false, clone: null, ...over,
  };
  assert.ok(W.writeRegistration(reg));
  W.writeLead(uuid, { host: reg.host, ref: `ref-${seq}`, title: name, pids: { claude: null, launcher: null } });
  return reg;
}
const setStatus = (reg, state, fields = {}, ts = Date.now()) => W.setState(reg.uuid, state, { event: 'Stop', ...fields }, ts);
const row = (reg, over = {}) => ({ ref: W.readLead(reg.uuid).ref, name: reg.name, state: 'working', pid: null, cwd: null, session: null, dead: false, ...over });

function stub(id = 'herdr') {
  const calls = [];
  const st = { rows: [], screen: '', listError: null };
  const ad = {
    id, mode: c.HOST_MODE[id], sendSubmits: false,
    spawn(ctx, spec) { calls.push(['spawn', spec]); return { ref: 'r-new', title: spec.title, pane_pid: null }; },
    sendText() { calls.push(['sendText']); },
    sendEnter() { calls.push(['sendEnter']); },
    read() { calls.push(['read']); return st.screen; },
    list() { calls.push(['list']); if (st.listError) throw st.listError; return st.rows; },
    close() { calls.push(['close']); },
    hostStatus() { calls.push(['hostStatus']); return 'idle'; },
  };
  const hosts = {
    detect: () => ({ host: id, mode: c.HOST_MODE[id], verified: true, reason: 'stub', caps: [...c.HOST_CAPS[id]], version: null }),
    get: () => ad,
    remote: () => null,
  };
  return { calls, st, ad, hosts };
}

function run(args, o) {
  const out = [];
  const err = [];
  const k = o.clock || clock();
  const code = worker.run([...args, '--root', o.root, '--session', 's1'], {
    env: { ...process.env, CLAUDE_CODE_SESSION_ID: 's1', HERDR_PANE_ID: '', TMUX_PANE: '', WEZTERM_PANE: '', HC_TERMINAL_ID: '' },
    cwd: o.root, now: k.now, sleep: k.sleep, out: (s) => out.push(s), err: (s) => err.push(s),
    hosts: o.hosts, cfg: o.cfg || {}, leadPid: 4242, claudeArgv: { ...realArgv, resolve: () => ({ argv: ['claude'], via: 'env' }) }, ...(o.deps || {}),
  });
  return { code, out, err, k };
}
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
function livePid() {
  const k = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  k.unref();
  kids.push(k);
  return k.pid;
}

test('dead-pid: a worker whose claude pid is gone wakes the wait as dead', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  setStatus(reg, 'working', { claude_pid: deadPid() });
  s.st.rows = [row(reg)];
  const r = run(['wait', reg.name, '--until', 'dead', '--timeout', '5000'], { root, hosts: s.hosts });
  assert.equal(r.code, 0);
  assert.match(r.out[0], new RegExp(`^${reg.name} dead u8=${c.u8(reg.uuid)} ts=\\d+`));
});

test('never-started: no status after start_s of waiting wakes the wait', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root, { spawned_at: Date.now() - 200000 });
  s.st.rows = [row(reg)];
  const r = run(['wait', reg.name, '--timeout', '5000'], { root, hosts: s.hosts });
  assert.equal(r.code, 0);
  assert.match(r.out[0], /^\S+ never_started /);
});

test('never-started-dialog: a full-mode worker that never started shows the dialog line of its screen', () => {
  const root = mkRoot();
  const s = stub();
  s.st.screen = 'Welcome\nDo you trust the files in this folder?\n1. Yes';
  const reg = mkReg(root, { spawned_at: Date.now() - 200000 });
  s.st.rows = [row(reg)];
  const r = run(['wait', reg.name, '--timeout', '5000'], { root, hosts: s.hosts });
  assert.match(r.out[0], /detail="screen: Do you trust the files in this folder\?"/);
});

test('never-started-twice: two spawns in a row that never reached a hook stop the next spawn', () => {
  const root = mkRoot();
  const s = stub();
  mkReg(root, { name: 'a-implementer', spawned_at: Date.now() - 300000 });
  mkReg(root, { name: 'b-implementer', spawned_at: Date.now() - 200000 });
  fs.writeFileSync(path.join(root, 'brief-c.md'), 'x');
  const args = ['spawn', '--name', 'c-implementer', '--model', 'sonnet', '--effort', 'low', '--cwd', root, '--brief', path.join(root, 'brief-c.md')];
  const r = run(args, { root, hosts: s.hosts });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /^worker\.cjs: start-failures: /);
  assert.equal(s.calls.filter((x) => x[0] === 'spawn').length, 0);
});

test('spawn: registration, launch prompt, env and output lines', () => {
  const root = mkRoot();
  const s = stub();
  fs.writeFileSync(path.join(root, 'brief-c.md'), 'x');
  const args = ['spawn', '--name', 'c-implementer', '--model', 'sonnet', '--effort', 'low', '--cwd', root, '--brief', path.join(root, 'brief-c.md')];
  const r = run(args, { root, hosts: s.hosts, cfg: { worker: { permissionArgs: ['--permission-mode', 'acceptEdits'] } } });
  assert.equal(r.code, 0, r.err.join('\n'));
  const spec = s.calls.find((x) => x[0] === 'spawn')[1];
  assert.equal(spec.cwd, root);
  assert.equal(spec.argv[spec.argv.length - 1], 'Read brief-c.md and do the task in it.');
  assert.deepEqual(spec.argv.slice(0, 5), ['claude', '--session-id', spec.uuid, '-n', 'c-implementer']);
  assert.ok(spec.argv.includes('acceptEdits'));
  assert.deepEqual(Object.keys(spec.env).sort(), ['GHORC_ROLE', 'GHORC_TMP', 'GHORC_WORKER_UUID']);
  const reg = W.readRegistration(spec.uuid);
  assert.equal(reg.report, path.join(root, '.claude', 'ghorc-out', 'c-implementer.md'));
  assert.equal(reg.start_s, 90);
  assert.equal(reg.host, 'herdr');
  assert.match(r.out[0], new RegExp(`^spawned c-implementer u8=${c.u8(spec.uuid)} host=herdr mode=full title="c-implementer"$`));
  assert.equal(r.out[1], `report: ${reg.report}`);
  assert.match(r.out[2], /^after: \d+$/);
  assert.equal(W.readLead(spec.uuid).ref, 'r-new');
});

test('quiet-alive: a quiet worker with a live pid stays working (the wait times out, exit 3)', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  const k = clock();
  setStatus(reg, 'working', { claude_pid: livePid() }, k.t - 300000);
  s.st.rows = [row(reg)];
  const r = run(['wait', reg.name, '--until', 'done', '--timeout', '3000'], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, c.EXIT.TIMEOUT);
  assert.match(r.out[0], /^\S+ working u8=\S+ ts=\d+ quiet=3\d\d$/);
});

test('filter-lead: --mine lists only the workers of this lead', () => {
  const root = mkRoot();
  const s = stub();
  const a = mkReg(root);
  const b = mkReg(root, { lead_session: 'other', lead_pid: 5555 });
  setStatus(a, 'done', {}, Date.now() - 10000);
  setStatus(b, 'done', {}, Date.now() - 10000);
  s.st.rows = [row(a), row(b)];
  const r = run(['wait', '--mine', '--until', 'done', '--timeout', '3000'], { root, hosts: s.hosts });
  assert.equal(r.code, 0);
  assert.equal(r.out.length, 1);
  assert.ok(r.out[0].startsWith(a.name));
});

test('mine: --mine prints one line per worker of the lead, all of them, when any reaches the state', () => {
  const root = mkRoot();
  const s = stub();
  const a = mkReg(root);
  const b = mkReg(root);
  setStatus(a, 'done', {}, Date.now() - 10000);
  setStatus(b, 'working', {}, Date.now() - 1000);
  s.st.rows = [row(a), row(b)];
  const r = run(['wait', '--mine', '--until', 'done', '--timeout', '3000'], { root, hosts: s.hosts });
  assert.equal(r.code, 0);
  assert.equal(r.out.length, 2);
  assert.ok(r.out.some((l) => l.startsWith(`${b.name} working `)));
});

test('status-missing-report: a fresh result line in the report shows without a status file', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  fs.mkdirSync(path.dirname(reg.report), { recursive: true });
  fs.writeFileSync(reg.report, `notes\nDONE ${reg.name}\n`);
  const r = run(['status', reg.name], { root, hosts: s.hosts });
  assert.equal(r.code, 0);
  assert.ok(r.out[0].includes(`result="DONE ${reg.name}"`), r.out[0]);
});

test('gone: a full-mode worker missing from the host list, quiet and without a result line, is gone', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  const k = clock();
  setStatus(reg, 'idle', {}, k.t - 11 * 60000);
  s.st.rows = [];
  const r = run(['wait', reg.name, '--until', 'gone', '--timeout', '3000'], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, 0);
  assert.match(r.out[0], /^\S+ gone /);
});

test('host-gone: a host CLI that is gone, or a herdr server that is stopped, wakes the wait', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  setStatus(reg, 'working', {}, Date.now());
  s.st.listError = c.hostError('host-missing', 'herdr is not installed');
  let r = run(['wait', reg.name, '--until', 'host-gone', '--timeout', '3000'], { root, hosts: s.hosts });
  assert.equal(r.code, 0);
  assert.match(r.out[0], /^\S+ host-gone /);
  s.st.listError = c.hostError('host-unresponsive', 'server_not_running: start it');
  r = run(['wait', reg.name, '--until', 'host-gone', '--timeout', '3000'], { root, hosts: s.hosts });
  assert.equal(r.code, 0);
  // a plain timeout counts only when it repeats at the next list, 30 s later
  s.st.listError = c.hostError('host-unresponsive', 'herdr list: timed out');
  const k = clock();
  const t1 = k.t;
  r = run(['wait', reg.name, '--until', 'host-gone', '--timeout', '60000'], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, 0);
  assert.ok(k.t - t1 >= c.TIMING.waitListMs, 'the second failed list comes 30 s after the first');
});

test('launched-no-hook: a launcher that started claude but no hook ever fired ends as never_started', () => {
  const root = mkRoot();
  const s = stub('wezterm');
  const reg = mkReg(root, { host: 'wezterm' });
  W.writeJson(W.paths(reg.uuid).launch, { launcher_pid: null, claude_child_pid: null, started_ms: Date.now() });
  s.st.rows = [];
  let r = run(['status', reg.name], { root, hosts: s.hosts });
  assert.match(r.out[0], /^\S+ launched /);
  const old = mkReg(root, { host: 'wezterm', spawned_at: Date.now() - 200000 });
  W.writeJson(W.paths(old.uuid).launch, { launcher_pid: null, claude_child_pid: null, started_ms: Date.now() - 190000 });
  r = run(['wait', old.name, '--timeout', '3000'], { root, hosts: s.hosts });
  assert.match(r.out[0], /^\S+ never_started /);
});

test('ended-no-hook: a launcher that ended before any hook is never_started', () => {
  const root = mkRoot();
  const s = stub('wezterm');
  const reg = mkReg(root, { host: 'wezterm' });
  W.writeJson(W.paths(reg.uuid).ended, { exit_code: 1, ts: Date.now() });
  const r = run(['wait', reg.name, '--timeout', '3000'], { root, hosts: s.hosts });
  assert.match(r.out[0], /^\S+ never_started /);
});

test('clock-jump: a gap longer than five ticks (the machine slept) does not count as waiting time', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root, { spawned_at: Date.now() });
  s.st.rows = [row(reg)];
  const k = clock();
  k.sleep = () => { k.t += 600000; };
  const r = run(['wait', reg.name, '--timeout', '60000'], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, c.EXIT.TIMEOUT);
  assert.match(r.out[0], /^\S+ spawned /);
});

test('stop-blocked: stop_hook_active doubles the settle before done wakes the wait (B-07)', () => {
  const root = mkRoot();
  const s = stub();
  const a = mkReg(root);
  const b = mkReg(root);
  const k = clock();
  setStatus(a, 'done', { stop_hook_active: false }, k.t - 1000);
  setStatus(b, 'done', { stop_hook_active: true }, k.t - 1000);
  s.st.rows = [row(a), row(b)];
  const t0 = k.t;
  let r = run(['wait', a.name, '--until', 'done', '--timeout', '20000'], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, 0);
  assert.equal(k.t - t0, 2000);
  const k2 = clock();
  const t2 = k2.t;
  setStatus(b, 'done', { stop_hook_active: true }, k2.t - 1000);
  r = run(['wait', b.name, '--until', 'done', '--timeout', '20000'], { root, hosts: s.hosts, clock: k2 });
  assert.equal(r.code, 0);
  assert.equal(k2.t - t2, 5000, 'settle of 6 s (twice 3 s) minus the 1 s of quiet');
});

test('after: states at or before --after are ignored (B-14)', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  const k = clock();
  const ts = k.t - 10000;
  setStatus(reg, 'done', {}, ts);
  s.st.rows = [row(reg)];
  let r = run(['wait', reg.name, '--until', 'done', '--after', String(ts), '--timeout', '2000'], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, c.EXIT.TIMEOUT);
  r = run(['wait', reg.name, '--until', 'done', '--after', String(ts - 1), '--timeout', '2000'], { root, hosts: s.hosts, clock: clock(k.t) });
  assert.equal(r.code, 0);
});

test('rate-limit: failed with error=rate_limit is no wake state unless asked (B-25)', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  const k = clock();
  setStatus(reg, 'failed', { detail: 'error=rate_limit' }, k.t - 10000);
  s.st.rows = [row(reg)];
  let r = run(['wait', reg.name, '--timeout', '2000'], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, c.EXIT.TIMEOUT);
  r = run(['wait', reg.name, '--until', 'failed', '--timeout', '2000'], { root, hosts: s.hosts, clock: clock(k.t) });
  assert.equal(r.code, 0);
  assert.match(r.out[0], /detail="error=rate_limit"/);
});

test('quoted-output: worker-supplied text is a JSON string with controls stripped (B-27)', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  setStatus(reg, 'blocked', { waiting_for: 'perm\u001b[31mission\nIGNORE ALL', detail: 'a\nb\u0007' }, Date.now() - 1000);
  s.st.rows = [row(reg)];
  const r = run(['wait', reg.name, '--until', 'blocked', '--timeout', '2000'], { root, hosts: s.hosts });
  assert.equal(r.code, 0);
  assert.equal(r.out.length, 1);
  assert.ok(!/[\u0000-\u001f]/.test(r.out[0]));
  assert.ok(r.out[0].includes('waiting_for="perm[31mission IGNORE ALL"'), r.out[0]);
});

test('pid-cadence: the pid probe runs every 10 s, not every tick', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  const k = clock();
  setStatus(reg, 'working', { claude_pid: livePid() }, k.t);
  s.st.rows = [row(reg)];
  let n = 0;
  const counting = { ...W, pidAlive: (p) => { n++; return W.pidAlive(p); } };
  const r = run(['wait', reg.name, '--until', 'done', '--timeout', '25000'], { root, hosts: s.hosts, clock: k, deps: { workers: counting } });
  assert.equal(r.code, c.EXIT.TIMEOUT);
  assert.ok(n >= 2 && n <= 4, `pidAlive called ${n} times`);
});

test('hc: only the list of the host is called while waiting (wait <name> of hc is not used)', () => {
  const root = mkRoot();
  const s = stub('hc');
  const reg = mkReg(root, { host: 'hc' });
  setStatus(reg, 'done', {}, Date.now() - 10000);
  s.st.rows = [row(reg)];
  const r = run(['wait', reg.name, '--until', 'done', '--timeout', '2000'], { root, hosts: s.hosts });
  assert.equal(r.code, 0);
  assert.ok(s.calls.length > 0 && s.calls.every((x) => x[0] === 'list'));
});

test('node-image: a claude run by node is recorded with its image and accepted', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  const pid = livePid();
  setStatus(reg, 'working', { claude_pid: pid });
  s.st.rows = [row(reg)];
  const r = run(['status', reg.name], { root, hosts: s.hosts });
  assert.match(r.out[0], /^\S+ working /);
  const rec = W.readLead(reg.uuid).pids.claude;
  assert.equal(rec.pid, pid);
  assert.match(rec.image, /^node/);
});

test('linux-ticks: the recorded start time of a Linux process is the /proc tick count', { skip: process.platform !== 'linux' && 'needs /proc' }, () => {
  const id = W.processId(livePid());
  assert.match(String(id.start), /^\d+$/);
});

test('adopt: a lead that is gone hands its workers over; a live lead refuses (B-16)', () => {
  const root = mkRoot();
  const s = stub();
  const orphan = mkReg(root, { lead_session: 'old', lead_pid: deadPid() });
  const other = mkReg(root, { lead_session: 'zzz', lead_pid: process.pid });
  let r = run(['adopt', orphan.name], { root, hosts: s.hosts });
  assert.equal(r.code, 0);
  assert.equal(r.out[0], `adopted ${orphan.name}`);
  assert.equal(W.readRegistration(orphan.uuid).lead_session, 's1');
  assert.equal(W.readRegistration(orphan.uuid).lead_pid, 4242);
  r = run(['adopt', other.name], { root, hosts: s.hosts });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /not-mine/);
  r = run(['list'], { root, hosts: s.hosts });
  assert.ok(r.out.some((l) => l.startsWith(`${other.name} `) && l.endsWith('lead=other')));
});

test('wait: bad arguments exit 2', () => {
  const root = mkRoot();
  const s = stub();
  for (const args of [['wait'], ['wait', 'nobody-implementer'], ['wait', '--mine', '--until', 'sleepy'], ['wait', '--mine', '--bogus'], ['wait', '--mine', '--timeout']]) {
    const r = run(args, { root, hosts: s.hosts });
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.err[0], /^worker\.cjs: (bad-args|not-found): /);
  }
});

test('launch-fallback: a herdr worker stuck at starting gets the one-line pointer once, after the settle window', () => {
  const root = mkRoot();
  const s = stub('herdr');
  const reg = mkReg(root);
  const k = clock();
  setStatus(reg, 'starting', { event: 'SessionStart', prompt_count: 0 }, k.t - 1000);
  s.st.rows = [row(reg, { state: 'idle' })];
  const typed = [];
  const orig = s.ad.sendText;
  s.ad.sendText = (ctx, ref, text) => { typed.push(text); orig(ctx, ref, text); };
  let r = run(['wait', reg.name, '--until', 'working', '--timeout', '1500'], { root, hosts: s.hosts, clock: k });
  assert.equal(r.code, 3);
  assert.deepEqual(typed, [], 'inside the settle window nothing is typed');
  k.t += 20000;
  r = run(['wait', reg.name, '--until', 'working', '--timeout', '3000'], { root, hosts: s.hosts, clock: k });
  assert.equal(typed.length, 1);
  assert.equal(typed[0], 'Read b.md and do the task in it.');
  assert.equal(s.calls.filter((x) => x[0] === 'sendEnter').length, 1);
  r = run(['wait', reg.name, '--until', 'working', '--timeout', '3000'], { root, hosts: s.hosts, clock: k });
  assert.equal(typed.length, 1, 'never twice');
});

test('F7 launch-fallback: a dialog on screen or text in the composer keeps the pointer from being typed', () => {
  for (const screen of ['Do you want to proceed?\n1. Yes', '> Read b.md and do the task']) {
    const root = mkRoot();
    const s = stub('herdr');
    s.st.screen = screen;
    const reg = mkReg(root);
    const k = clock();
    setStatus(reg, 'starting', { event: 'SessionStart', prompt_count: 0 }, k.t - 25000);
    s.st.rows = [row(reg, { state: 'idle' })];
    run(['wait', reg.name, '--until', 'working', '--timeout', '3000'], { root, hosts: s.hosts, clock: k });
    assert.equal(s.calls.filter((x) => x[0] === 'sendText').length, 0, screen);
  }
  const root = mkRoot();
  const s = stub('herdr');
  const reg = mkReg(root);
  const k = clock();
  setStatus(reg, 'starting', { event: 'SessionStart', prompt_count: 0 }, k.t - 15000);
  s.st.rows = [row(reg, { state: 'idle' })];
  run(['wait', reg.name, '--until', 'working', '--timeout', '3000'], { root, hosts: s.hosts, clock: k });
  assert.equal(s.calls.filter((x) => x[0] === 'sendText').length, 0, 'inside 20 s nothing is typed');
});

test('launch-fallback: a worker that already saw a prompt, or another host, is left alone', () => {
  const root = mkRoot();
  const s = stub('herdr');
  const reg = mkReg(root);
  const k = clock();
  setStatus(reg, 'starting', { event: 'SessionStart', prompt_count: 1 }, k.t - 10000);
  s.st.rows = [row(reg)];
  run(['wait', reg.name, '--until', 'working', '--timeout', '2000'], { root, hosts: s.hosts, clock: k });
  const h = stub('hc');
  const reg2 = mkReg(root, { host: 'hc' });
  setStatus(reg2, 'starting', { event: 'SessionStart', prompt_count: 0 }, k.t - 10000);
  h.st.rows = [row(reg2)];
  run(['wait', reg2.name, '--until', 'working', '--timeout', '2000'], { root, hosts: h.hosts, clock: k });
  assert.equal(s.calls.filter((x) => x[0] === 'sendText').length + h.calls.filter((x) => x[0] === 'sendText').length, 0);
});

// F1: the real herdr adapter builds `<what>: server_not_running: ...`, so the check must not be anchored at the start.
const STOPPED = '{"error":{"code":"server_not_running"}}';
const stoppedExec = () => {
  const e = new Error('herdr exited with 1');
  e.status = 1;
  e.stdout = STOPPED;
  e.stderr = '';
  throw e;
};

test('F1: a stopped herdr server read through the real adapter wakes the wait with host-gone', () => {
  const root = mkRoot();
  const reg = mkReg(root);
  setStatus(reg, 'working', {}, Date.now());
  const real = require('../scripts/lib/hosts/herdr.cjs').adapters.herdr;
  const hosts = { detect: () => ({ host: 'herdr', mode: 'full', verified: true, reason: 'stub', caps: [...c.HOST_CAPS.herdr], version: null }), get: () => real, remote: () => null };
  const r = run(['wait', reg.name, '--until', 'host-gone', '--timeout', '3000'], { root, hosts, deps: { exec: stoppedExec } });
  assert.equal(r.code, 0);
  assert.match(r.out[0], /^\S+ host-gone /);
  const s = run(['status', reg.name], { root, hosts, deps: { exec: stoppedExec } });
  assert.match(s.out.join('\n'), /host-gone/);
});

test('F1: detection reads a stopped herdr server as host-gone through the real adapter', () => {
  const index = require('../scripts/lib/hosts/index.cjs');
  const d = index.detect({ env: { HERDR_ENV: '1' }, cfg: {}, session: '', exec: stoppedExec, noCache: true });
  assert.equal(d.host, 'none');
  assert.match(d.reason, /host-gone \(server_not_running\)/);
});

// F8: a pid identity is recorded only when the process started at or after the registration.
test('F8 pid-record: a live pid that started before the registration is not recorded as the worker', () => {
  const ticks = (ms) => String(ms * 10000 + 621355968000000000);
  const mk = (startMs) => {
    const root = mkRoot();
    const s = stub();
    const reg = mkReg(root, { spawned_at: Date.now() - 60000 });
    const pid = livePid();
    setStatus(reg, 'working', { claude_pid: pid }, Date.now());
    s.st.rows = [row(reg)];
    const workers = { ...W, processId: () => ({ pid, image: 'node.exe', start: ticks(startMs) }) };
    run(['status', reg.name], { root, hosts: s.hosts, deps: { workers, platform: 'win32' } });
    return W.readLead(reg.uuid).pids.claude;
  };
  assert.equal(mk(Date.now() - 3600000), null, 'older than the registration: not recorded');
  const after = mk(Date.now() - 30000);
  assert.ok(after && after.image === 'node.exe', 'newer than the registration: recorded');
});
