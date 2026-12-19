'use strict';
// worker.cjs cancel / close / resume and the name rule of spawn (design 15: worker-cancel rows). In-process with a stub host
// adapter, a fake clock, a kill recorder and the real store.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-wkc-'));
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

// The system tool seam (W.processId, W.sameProcess): on Windows each identity read is a PowerShell CIM call, which took more
// than its timeout on a loaded CI runner. The tests answer it here instead: a live pid has a fixed image and start, a dead
// pid has no answer, so the identity rules (H6) are checked without timing. Other platforms read /proc or ps as before.
const fakeExec = (program, args) => {
  const m = /ProcessId=(\d+)/.exec(String(args[args.length - 1] || ''));
  if (!m) throw new Error(`unexpected system call in a test: ${program}`);
  const pid = Number(m[1]);
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (e) {
    alive = e.code === 'EPERM';
  }
  return alive ? `638000000${String(pid).padStart(9, '0')}|C:\\fake\\node.exe|node.exe\n` : '';
};
const EXEC = process.platform === 'win32' ? { exec: fakeExec } : {};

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
    spawned_at: Date.now() - 60000, last_send_at: 0, start_s: 90, fileModeEnd: 'exit', profile: false, clone: null, ...over,
  };
  assert.ok(W.writeRegistration(reg));
  W.writeLead(uuid, { host: reg.host, ref: `ref-${seq}`, title: name, pids: { claude: null, launcher: null } });
  return reg;
}
const setStatus = (reg, state, fields = {}, ts = Date.now()) => W.setState(reg.uuid, state, { event: 'Stop', ...fields }, ts);
const row = (reg, over = {}) => ({ ref: W.readLead(reg.uuid).ref, name: reg.name, state: 'working', pid: null, cwd: null, session: null, dead: false, ...over });

function stub(id = 'herdr') {
  const calls = [];
  const st = { rows: [] };
  const ad = {
    id, mode: c.HOST_MODE[id], sendSubmits: false,
    spawn(ctx, spec) { calls.push(['spawn', spec]); return { ref: 'r-new', title: spec.title, pane_pid: null }; },
    close(ctx, ref) { calls.push(['close', ref]); },
    list() { return st.rows; },
    read() { return ''; },
  };
  const hosts = { detect: () => ({ host: id, mode: c.HOST_MODE[id], verified: true, reason: '', caps: [], version: null }), get: () => ad, remote: () => null };
  return { calls, st, ad, hosts };
}

function run(args, o) {
  const out = [];
  const err = [];
  const k = o.clock || clock();
  const code = worker.run([...args, '--root', o.root, '--session', 's1'], {
    env: { ...process.env, CLAUDE_CODE_SESSION_ID: 's1', HERDR_PANE_ID: '', TMUX_PANE: '', WEZTERM_PANE: '', HC_TERMINAL_ID: '', ...(o.env || {}) },
    cwd: o.root, now: k.now, sleep: k.sleep, out: (s) => out.push(s), err: (s) => err.push(s), hosts: o.hosts, cfg: {}, leadPid: 4242,
    claudeArgv: { ...realArgv, resolve: () => ({ argv: ['claude'], via: 'env' }) }, ...EXEC, ...(o.deps || {}),
  });
  return { code, out, err, k };
}
const closes = (s) => s.calls.filter((x) => x[0] === 'close');
function livePid() {
  const k = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  k.unref();
  kids.push(k);
  return k.pid;
}

test('soft-first: cancel writes the stop file and touches nothing else', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  setStatus(reg, 'working', {}, Date.now());
  s.st.rows = [row(reg)];
  const r = run(['cancel', reg.name], { root, hosts: s.hosts });
  assert.equal(r.code, 0);
  assert.equal(r.out[0], `cancelled ${reg.name} soft`);
  assert.ok(W.readStop(reg.uuid));
  assert.equal(W.readStatus(reg.uuid).state, 'working');
  assert.equal(closes(s).length, 0);
});

test('soft-writes-blocked-line: the stop file carries the reason; the hooks deny every tool but the report write', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  setStatus(reg, 'working');
  const r = run(['cancel', reg.name, '--reason', 'owner changed the plan'], { root, hosts: s.hosts });
  assert.equal(r.code, 0);
  assert.equal(W.readStop(reg.uuid).reason, 'owner changed the plan');
  assert.equal(W.readStop(reg.uuid).v, 1);
});

test('hard: the host closes the re-validated ref, the state is cancelled, leftovers are listed and not killed', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  setStatus(reg, 'working');
  s.st.rows = [row(reg)];
  const r = run(['cancel', reg.name, '--hard'], { root, hosts: s.hosts, deps: { leftovers: () => [{ pid: 777, image: 'git' }] } });
  assert.equal(r.code, 0);
  assert.equal(r.out[0], `cancelled ${reg.name} hard`);
  assert.deepEqual(closes(s), [['close', W.readLead(reg.uuid).ref]]);
  assert.equal(W.readStatus(reg.uuid).state, 'cancelled');
  assert.match(r.out[1], /^leftover: pid=777 image="git"/);
});

test('leftovers: a hard cancel of a worker that is already gone from the host still ends as cancelled', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  setStatus(reg, 'working');
  s.st.rows = [];
  const r = run(['cancel', reg.name, '--hard'], { root, hosts: s.hosts, deps: { leftovers: () => [] } });
  assert.equal(r.code, 0);
  assert.equal(closes(s).length, 0);
  assert.equal(W.readStatus(reg.uuid).state, 'cancelled');
});

test('soft-first: a second cancel after 60 s escalates to hard', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  const k = clock();
  setStatus(reg, 'working', {}, k.t);
  s.st.rows = [row(reg)];
  assert.equal(run(['cancel', reg.name], { root, hosts: s.hosts, clock: k }).out[0], `cancelled ${reg.name} soft`);
  k.t += c.TIMING.hardCancelAfterMs;
  const r = run(['cancel', reg.name], { root, hosts: s.hosts, clock: k, deps: { leftovers: () => [] } });
  assert.equal(r.out[0], `cancelled ${reg.name} hard`);
  assert.equal(closes(s).length, 1);
});

test('forged-ref: a recorded ref that is the lead\'s own pane is never closed (B-18)', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  setStatus(reg, 'working');
  const ref = W.readLead(reg.uuid).ref;
  s.st.rows = [row(reg)];
  let r = run(['cancel', reg.name, '--hard'], { root, hosts: s.hosts, env: { HERDR_PANE_ID: ref } });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /^worker\.cjs: own-pane: /);
  s.st.rows = [row(reg, { pid: 4242 })];
  r = run(['close', reg.name], { root, hosts: s.hosts });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /own-pane/);
  assert.equal(closes(s).length, 0);
  assert.notEqual(W.readStatus(reg.uuid).state, 'cancelled');
});

function fileWorker(root, pids = {}) {
  const reg = mkReg(root, { host: 'wt' });
  const launcher = livePid();
  const claude = livePid();
  W.writeJson(W.paths(reg.uuid).launch, { launcher_pid: launcher, claude_child_pid: claude, started_ms: Date.now() - 50000 });
  setStatus(reg, 'working', { claude_pid: claude });
  const rec = {};
  if (pids.launcher) rec.launcher = pids.launcher === 'true' ? W.processId(launcher, EXEC) : { pid: launcher, image: 'not-this-image', start: '0' };
  if (pids.claude) rec.claude = pids.claude === 'true' ? W.processId(claude, EXEC) : { pid: claude, image: 'not-this-image', start: '0' };
  W.writeLead(reg.uuid, { pids: rec });
  return { reg, launcher, claude };
}
const killer = () => {
  const kills = [];
  return { kills, kill: (pid, sig) => { kills.push([pid, sig]); } };
};

test('pid-reuse: a pid whose image or start time differs from the record is not killed (H6)', () => {
  const root = mkRoot();
  const s = stub('wt');
  const { reg } = fileWorker(root, { launcher: 'false', claude: 'false' });
  const k = killer();
  const r = run(['cancel', reg.name, '--hard'], { root, hosts: s.hosts, deps: { kill: k.kill, leftovers: () => [] } });
  assert.equal(r.code, 0);
  assert.deepEqual(k.kills, []);
  assert.equal(W.readStatus(reg.uuid).state, 'cancelled');
});

test('launcher-kill: the launcher is killed first, only after its identity matches; then KILL after the grace time (A-05, W-F23)', () => {
  const root = mkRoot();
  const s = stub('wt');
  const { reg, launcher } = fileWorker(root, { launcher: 'true', claude: 'true' });
  const k = killer();
  const r = run(['cancel', reg.name, '--hard'], { root, hosts: s.hosts, deps: { kill: k.kill, leftovers: () => [] } });
  assert.equal(r.code, 0);
  assert.deepEqual(k.kills[0], [launcher, 'SIGTERM']);
  if (process.platform !== 'win32') assert.deepEqual(k.kills[1], [launcher, 'SIGKILL']);
  assert.equal(new Set(k.kills.map((x) => x[0])).size, 1, 'one tree kill: the claude child goes with the launcher');
  assert.equal(W.readStatus(reg.uuid).state, 'cancelled');
});

test('tree: a pid that was never recorded with its start time is refused, nothing is killed (H6)', () => {
  const root = mkRoot();
  const s = stub('wt');
  const { reg } = fileWorker(root, {});
  const k = killer();
  const r = run(['cancel', reg.name, '--hard'], { root, hosts: s.hosts, deps: { kill: k.kill } });
  assert.equal(r.code, 1);
  assert.match(r.err[0], /^worker\.cjs: host-error: .*never recorded/);
  assert.deepEqual(k.kills, []);
  assert.notEqual(W.readStatus(reg.uuid).state, 'cancelled');
});

test('forged-ref: a launcher pid that is the lead itself is refused (B-18)', () => {
  const root = mkRoot();
  const s = stub('wt');
  const reg = mkReg(root, { host: 'wt' });
  W.writeJson(W.paths(reg.uuid).launch, { launcher_pid: process.pid, claude_child_pid: null, started_ms: Date.now() });
  setStatus(reg, 'working');
  const k = killer();
  const r = run(['cancel', reg.name, '--hard'], { root, hosts: s.hosts, deps: { kill: k.kill } });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /own-pane/);
  assert.deepEqual(k.kills, []);
});

test('resume: a finished worker is spawned again with --resume U through the same host', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  setStatus(reg, 'exited', {}, Date.now() - 1000);
  W.writeStop(reg.uuid, 'old');
  const before = reg.spawned_at;
  const r = run(['resume', reg.name], { root, hosts: s.hosts });
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.equal(r.out[0], `resumed ${reg.name} u8=${c.u8(reg.uuid)}`);
  assert.match(r.out[1], /^after: \d+$/);
  const spec = s.calls.find((x) => x[0] === 'spawn')[1];
  assert.ok(spec.argv.includes('--resume') && !spec.argv.includes('--session-id'));
  assert.equal(spec.argv[spec.argv.indexOf('--resume') + 1], reg.uuid);
  assert.equal(spec.argv[spec.argv.length - 1], 'Continue the task in b.md from where you stopped.');
  assert.equal(W.readStatus(reg.uuid), null);
  assert.equal(W.readStop(reg.uuid), null);
  const after = W.readRegistration(reg.uuid);
  assert.ok(after.spawned_at >= before && after.last_send_at === after.spawned_at);
  assert.equal(W.readLead(reg.uuid).ref, 'r-new');
});

test('resume: a worker whose process is alive is refused (live-pid)', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  setStatus(reg, 'working', { claude_pid: livePid() });
  const r = run(['resume', reg.name], { root, hosts: s.hosts });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /^worker\.cjs: live-pid: /);
  assert.equal(s.calls.length, 0);
});

test('name-clash: a name that is registered and not final is refused; after exit it may be used again (B-17)', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root, { name: 'pkg-implementer' });
  setStatus(reg, 'working', {}, Date.now());
  fs.writeFileSync(path.join(root, 'brief.md'), 'x');
  const args = ['spawn', '--name', 'pkg-implementer', '--model', 'sonnet', '--effort', 'low', '--cwd', root, '--brief', path.join(root, 'brief.md')];
  let r = run(args, { root, hosts: s.hosts });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /^worker\.cjs: name-taken: /);
  setStatus(reg, 'exited', {}, Date.now());
  r = run(args, { root, hosts: s.hosts });
  assert.equal(r.code, 0, r.err.join('\n'));
});

test('close-after-owner: close refuses a worker the owner typed into after done, unless --force (B-15)', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  setStatus(reg, 'working', { event: 'UserPromptSubmit', prompt_count: 2, last_prompt_hash: W.promptHash('typed by the owner') }, Date.now());
  s.st.rows = [row(reg)];
  let r = run(['close', reg.name], { root, hosts: s.hosts });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /^worker\.cjs: owner-prompt: /);
  assert.equal(closes(s).length, 0);
  r = run(['close', reg.name, '--force'], { root, hosts: s.hosts });
  assert.equal(r.code, 0);
  assert.equal(r.out[0], `closed ${reg.name}`);
  assert.equal(closes(s).length, 1);
  assert.equal(W.readStatus(reg.uuid).state, 'closed');
});

test('close: a finished worker is closed on its re-validated ref; file mode closes nothing and says so for stay', () => {
  const root = mkRoot();
  const s = stub();
  const reg = mkReg(root);
  setStatus(reg, 'done', { prompt_count: 1, last_prompt_hash: W.promptHash(reg.claude_argv[reg.claude_argv.length - 1]) }, Date.now() - 10000);
  s.st.rows = [row(reg, { ref: 'moved-ref', session: 'sess-1' })];
  W.setState(reg.uuid, 'done', { session_id: 'sess-1' }, Date.now() - 10000);
  let r = run(['close', reg.name], { root, hosts: s.hosts });
  assert.equal(r.code, 0);
  assert.deepEqual(closes(s), [['close', 'moved-ref']], 'a moved pane is found again by its session (A-02)');
  const f = stub('wt');
  const stay = mkReg(root, { host: 'wt', fileModeEnd: 'stay' });
  setStatus(stay, 'done', {}, Date.now() - 10000);
  r = run(['close', stay.name], { root, hosts: f.hosts });
  assert.equal(r.code, 0);
  assert.equal(r.out[0], `closed ${stay.name}`);
  assert.match(r.out[1], /^note: the tab ".*" stays open/);
  assert.equal(f.calls.length, 0);
});

test('scrub: tmux gets env -u for the lead\'s Claude variables on spawn and on resume (B-08); herdr and a launcher host get no prefix', () => {
  const root = mkRoot();
  fs.writeFileSync(path.join(root, 'brief.md'), 'x');
  const spawnArgs = (n) => ['spawn', '--name', n, '--model', 'sonnet', '--effort', 'low', '--cwd', root, '--brief', path.join(root, 'brief.md')];
  const t = stub('tmux');
  let r = run(spawnArgs('scr-implementer'), { root, hosts: t.hosts, deps: { platform: 'linux' } });
  assert.equal(r.code, 0, r.err.join('\n'));
  const spec = t.calls.find((x) => x[0] === 'spawn')[1];
  assert.equal(spec.argv[0], 'env');
  assert.ok(spec.argv.includes('CLAUDECODE') && spec.argv.includes('CLAUDE_PID'));
  assert.equal(spec.argv[spec.argv.indexOf('CLAUDE_PID') - 1], '-u');
  setStatus({ uuid: spec.uuid }, 'exited', {}, Date.now() - 1000);
  const t2 = stub('tmux');
  r = run(['resume', 'scr-implementer'], { root, hosts: t2.hosts, deps: { platform: 'linux' } });
  assert.equal(r.code, 0, r.err.join('\n'));
  const spec2 = t2.calls.find((x) => x[0] === 'spawn')[1];
  assert.equal(spec2.argv[0], 'env');
  assert.ok(spec2.argv.includes('CLAUDE_PID') && spec2.argv.includes('--resume'));
  const h = stub('herdr');
  r = run(spawnArgs('scr2-implementer'), { root, hosts: h.hosts, deps: { platform: 'linux' } });
  assert.equal(h.calls.find((x) => x[0] === 'spawn')[1].argv[0], 'claude');
  const w = stub('tmux');
  r = run(spawnArgs('scr3-implementer'), { root, hosts: w.hosts, deps: { platform: 'win32' } });
  assert.equal(w.calls.find((x) => x[0] === 'spawn')[1].argv[0], 'claude');
});

test('spawn on herdr tells ghorc expect between tab create and agent start, so agent start does not meet the dialog; other hosts do not', () => {
  const herdr = require('../scripts/lib/hosts/herdr.cjs').adapters.herdr;
  const log = [];
  let notReady = false;
  // herdr itself is never run: its answers come from here.
  const exec = (program, args, opts) => {
    if (!/herdr/.test(program)) return fakeExec(program, args, opts);
    const verb = args.slice(0, 2).join(' ');
    log.push(verb);
    if (verb === 'agent list') return JSON.stringify({ result: { agents: [{ agent_session: { value: 's1' }, workspace_id: 'w1', pane_id: 'w1:p1' }] } });
    if (verb === 'tab create') return JSON.stringify({ result: { root_pane: { pane_id: 'w1:p7', tab_id: 'w1:t2' } } });
    if (verb === 'agent start' && notReady) throw Object.assign(new Error('x'), { status: 1, stderr: 'agent_not_ready' });
    return '';
  };
  const said = [];
  const expect = (exe, args) => {
    log.push('expect');
    said.push({ exe, args });
  };
  const hosts = { detect: () => ({ host: 'herdr', mode: c.HOST_MODE.herdr, verified: true, reason: '', caps: [], version: null }), get: () => herdr, remote: () => null };
  // One root each: tabs.maxWorkers counts the live workers of a project.
  const spawnIn = (n, h, deps) => {
    const root = mkRoot();
    fs.writeFileSync(path.join(root, 'brief.md'), 'x');
    log.length = 0;
    const r = run(['spawn', '--name', n, '--model', 'sonnet', '--effort', 'low', '--cwd', root, '--brief', path.join(root, 'brief.md')], { root, hosts: h, deps: { expect, exec, ...deps } });
    return { ...r, root };
  };
  let r = spawnIn('exp-implementer', hosts);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.deepEqual(log.filter((v) => v !== 'agent list'), ['tab create', 'pane wait-output', 'expect', 'agent start']);
  assert.equal(path.basename(said[0].exe), 'ghorc.exe');
  const uuid = W.findByName(r.root, 'exp-implementer').uuid;
  assert.deepEqual(said[0].args, ['expect', '--pane', 'w1:p7', '--cwd', path.resolve(r.root), '--title', 'exp-implementer', '--session-id', uuid, '--ttl', '120', '--json']);
  // herdr gives up all the same: the service has been told once, and only once.
  notReady = true;
  r = spawnIn('nr-implementer', hosts);
  assert.notEqual(r.code, 0);
  assert.equal(said.length, 2);
  notReady = false;
  // No service: the spawn goes on.
  r = spawnIn('gone-implementer', hosts, { expect: () => { throw new Error('no service'); } });
  assert.equal(r.code, 0, r.err.join('\n'));
  const t = stub('tmux');
  r = spawnIn('mux-implementer', t.hosts, { platform: 'linux' });
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.equal(said.length, 2);
});

test('spawn on herdr: a `conflict` of ghorc expect holds the start and closes the tab; any other answer does not (protocol 4.9)', () => {
  const herdr = require('../scripts/lib/hosts/herdr.cjs').adapters.herdr;
  const log = [];
  const exec = (program, args, opts) => {
    if (!/herdr/.test(program)) return fakeExec(program, args, opts);
    const verb = args.slice(0, 2).join(' ');
    log.push(args[0] === 'tab' && args[1] === 'close' ? `tab close ${args[2]}` : verb);
    if (verb === 'agent list') return JSON.stringify({ result: { agents: [{ agent_session: { value: 's1' }, workspace_id: 'w1', pane_id: 'w1:p1' }] } });
    if (verb === 'tab create') return JSON.stringify({ result: { root_pane: { pane_id: 'w1:p7', tab_id: 'w1:t2' } } });
    return '';
  };
  const hosts = { detect: () => ({ host: 'herdr', mode: c.HOST_MODE.herdr, verified: true, reason: '', caps: [], version: null }), get: () => herdr, remote: () => null };
  // What `ghorc expect --json` prints.
  const said = (code) => () => ({ stdout: `${JSON.stringify({ proto: 1, id: 'cli-1-0', ok: false, error: { code, message: 'limit episode, next start at X', retry: 'never' } })}\n`, status: 1 });
  const spawnIn = (n, expect) => {
    const root = mkRoot();
    fs.writeFileSync(path.join(root, 'brief.md'), 'x');
    log.length = 0;
    const r = run(['spawn', '--name', n, '--model', 'sonnet', '--effort', 'low', '--cwd', root, '--brief', path.join(root, 'brief.md')], { root, hosts, deps: { expect, exec } });
    return { ...r, root };
  };
  let r = spawnIn('held-implementer', said('conflict'));
  assert.equal(r.code, c.EXIT.REFUSED, r.err.join('\n'));
  assert.equal(r.err[0], 'worker.cjs: held: limit episode, next start at X');
  assert.deepEqual(log.filter((v) => v !== 'agent list'), ['tab create', 'pane wait-output', 'tab close w1:t2']);
  assert.equal(W.findByName(r.root, 'held-implementer'), null, 'nothing stays registered');
  // An old service without `expect`, a service that is not there, a time out: the spawn goes on.
  for (const [n, expect] of [['old', said('invalid_request')], ['gone', said('daemon_unavailable')], ['slow', () => ({ stdout: '', status: null })]]) {
    r = spawnIn(`${n}-implementer`, expect);
    assert.equal(r.code, 0, r.err.join('\n'));
    assert.ok(log.includes('agent start'), n);
  }
});

// A stand-in for lib/profile.cjs: the real start check needs a passed canary on disk.
const profStub = (over = {}) => ({
  startState: () => ({ ok: true, state: 'ok', text: '' }),
  claudeWords: () => ['--strict-mcp-config', '--permission-mode', 'dontAsk'],
  envWords: () => ({ set: ['GHORC_ROLE=worker', 'GHORC_PROFILE=1', 'GHORC_OUTBOX=/x'], unset: ['SECRET_A', 'SECRET_B'] }),
  outboxDir: (root) => path.join(root, 'outbox'),
  ...over,
});
const PROF_CFG = { isolation: { workerProfile: true } };

test('resume-gates: profile-required for a worker without the profile; profile-refused when the start check says no; nothing starts', () => {
  const root = mkRoot();
  const s = stub();
  const plain = mkReg(root);
  setStatus(plain, 'exited', {}, Date.now() - 1000);
  let r = run(['resume', plain.name], { root, hosts: s.hosts, deps: { cfg: PROF_CFG, profile: profStub() } });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /^worker\.cjs: profile-required: /);
  const prof = mkReg(root, { profile: true });
  setStatus(prof, 'exited', {}, Date.now() - 1000);
  r = run(['resume', prof.name], { root, hosts: s.hosts, deps: { cfg: PROF_CFG, profile: profStub({ startState: () => ({ ok: false, state: 'none', text: 'no pre-start check has passed' }) }) } });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /^worker\.cjs: profile-refused: no pre-start check/);
  assert.equal(s.calls.length, 0);
  assert.equal(W.readStatus(prof.uuid).state, 'exited', 'the worker files are untouched');
});

test('resume-gates: the profile words are rebuilt from the profile code, not taken from the stored argv', () => {
  const root = mkRoot();
  const s = stub('tmux');
  const prof = mkReg(root, { host: 'tmux', profile: true });
  setStatus(prof, 'exited', {}, Date.now() - 1000);
  const r = run(['resume', prof.name], { root, hosts: s.hosts, deps: { cfg: PROF_CFG, profile: profStub(), platform: 'linux' } });
  assert.equal(r.code, 0, r.err.join('\n'));
  const spec = s.calls.find((x) => x[0] === 'spawn')[1];
  assert.ok(spec.argv.includes('--strict-mcp-config') && spec.argv.includes('dontAsk'));
  assert.ok(spec.argv.includes('--resume') && spec.argv.includes('--model') && spec.argv[spec.argv.indexOf('--model') + 1] === 'sonnet');
  assert.deepEqual(spec.unsetEnv, ['SECRET_A', 'SECRET_B']);
  assert.ok(spec.argv.includes('SECRET_A') && spec.argv[spec.argv.indexOf('SECRET_A') - 1] === '-u');
});

test('scrub fail closed: a profiled start on a host that cannot drop env is refused, on spawn and on resume', () => {
  const root = mkRoot();
  fs.mkdirSync(path.join(root, 'outbox'), { recursive: true });
  const brief = path.join(root, 'outbox', 'fc-implementer-brief.md');
  fs.writeFileSync(brief, 'x');
  const args = ['spawn', '--name', 'fc-implementer', '--model', 'sonnet', '--effort', 'low', '--cwd', root, '--brief', brief, '--profile'];
  const d = (platform, extra = {}) => ({ cfg: PROF_CFG, profile: profStub(extra), platform });
  // herdr: never
  const h = stub('herdr');
  let r = run(args, { root, hosts: h.hosts, deps: d('linux') });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /^worker\.cjs: unsupported: herdr cannot drop the environment/);
  assert.equal(h.calls.length, 0);
  assert.equal(W.listRegistrations({ root }).filter((g) => g.name === 'fc-implementer').length, 0, 'the registration is undone');
  // tmux and hc on win32: never
  for (const id of ['tmux', 'hc']) {
    const w = stub(id);
    r = run(args, { root, hosts: w.hosts, deps: d('win32') });
    assert.equal(r.code, 2, id);
    assert.equal(w.calls.length, 0);
  }
  // tmux and hc on POSIX: env -u (hc: only the extra names)
  for (const id of ['tmux', 'hc']) {
    const w = stub(id);
    r = run(args, { root, hosts: w.hosts, deps: d('linux') });
    assert.equal(r.code, 0, r.err.join('\n'));
    const spec = w.calls.find((x) => x[0] === 'spawn')[1];
    assert.equal(spec.argv[0], 'env');
    assert.ok(spec.argv.includes('SECRET_B'));
    assert.equal(spec.argv.includes('CLAUDE_PID'), id === 'tmux');
    fs.rmSync(W.paths(spec.uuid).reg, { force: true });
  }
  // an adapter that consumes spec.unsetEnv itself: argv stays as built, on any platform
  const own = stub('hc');
  own.ad.appliesUnsetEnv = true;
  r = run(args, { root, hosts: own.hosts, deps: d('win32') });
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.equal(own.calls.find((x) => x[0] === 'spawn')[1].argv[0], 'claude');
  // nothing to drop: nothing to refuse
  const none = stub('herdr');
  fs.writeFileSync(path.join(root, 'outbox', 'fc2-implementer-brief.md'), 'x');
  r = run(args.map((a) => (a === 'fc-implementer' ? 'fc2-implementer' : a === brief ? path.join(root, 'outbox', 'fc2-implementer-brief.md') : a)), { root, hosts: none.hosts, deps: d('win32', { envWords: () => ({ set: ['GHORC_PROFILE=1'], unset: [] }) }) });
  assert.notEqual(r.code, 2, r.err.join('\n'));
  // resume
  const prof = mkReg(root, { host: 'herdr', profile: true });
  setStatus(prof, 'exited', {}, Date.now() - 1000);
  const hr = stub('herdr');
  r = run(['resume', prof.name], { root, hosts: hr.hosts, deps: d('linux') });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /unsupported/);
  assert.equal(hr.calls.length, 0);
  assert.equal(W.readStatus(prof.uuid).state, 'exited', 'refused before anything was touched');
});

// F4: the effective state, not the stored one, decides the name and the answer of cancel.
test('F4 dead-name: a worker whose claude pid is gone does not hold its name', () => {
  const root = mkRoot();
  const s = stub();
  const dead = require('node:child_process').spawnSync(process.execPath, ['-e', '']).pid;
  const reg = mkReg(root, { name: 'pkg-implementer' });
  setStatus(reg, 'working', { claude_pid: dead }, Date.now());
  fs.writeFileSync(path.join(root, 'brief.md'), 'x');
  const args = ['spawn', '--name', 'pkg-implementer', '--model', 'sonnet', '--effort', 'low', '--cwd', root, '--brief', path.join(root, 'brief.md')];
  const r = run(args, { root, hosts: s.hosts });
  assert.equal(r.code, 0, r.err.join('\n'));
});

test('F4 dead-cancel: cancel of a dead worker records cancelled', () => {
  const root = mkRoot();
  const s = stub('wt');
  const dead = require('node:child_process').spawnSync(process.execPath, ['-e', '']).pid;
  const reg = mkReg(root, { host: 'wt' });
  setStatus(reg, 'working', { claude_pid: dead }, Date.now());
  const r = run(['cancel', reg.name], { root, hosts: s.hosts, deps: { leftovers: () => [] } });
  assert.equal(r.code, 0);
  assert.equal(W.readStatus(reg.uuid).state, 'cancelled');
  assert.equal(W.readStop(reg.uuid), null, 'a dead worker needs no stop file');
});

// F3: close and cancel remove the pid map of the registration.
test('F3 close-pid-map: close removes the pid map of the worker', () => {
  const root = mkRoot();
  const s = stub('wt');
  const reg = mkReg(root, { host: 'wt' });
  const pid = livePid();
  setStatus(reg, 'idle', { claude_pid: pid }, Date.now());
  assert.ok(W.writePidMap(pid, { uuid: reg.uuid, session_id: 'x', start: '1' }));
  const r = run(['close', reg.name, '--force'], { root, hosts: s.hosts });
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.equal(W.readPidMap(pid), null);
});
