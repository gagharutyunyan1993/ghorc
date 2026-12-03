'use strict';
// scripts/lib/hosts/contract.cjs: the frozen contract of the multi-terminal worker protocol. The constants cannot be changed
// at run time, the lists agree with each other, and the small helpers keep the rules they document.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const c = require('../scripts/lib/hosts/contract.cjs');

function frozenDeep(o, where = 'contract') {
  if (!o || typeof o !== 'object') return;
  assert.ok(Object.isFrozen(o), `${where} is frozen`);
  for (const k of Object.keys(o)) frozenDeep(o[k], `${where}.${k}`);
}

test('every exported object is frozen, deeply', () => {
  frozenDeep(c);
  assert.throws(() => {
    'use strict';
    c.STATES.push('x');
  }, TypeError);
  assert.throws(() => {
    'use strict';
    c.EXIT.OK = 5;
  }, TypeError);
  assert.equal(c.EXIT.OK, 0);
});

test('states: the spec list, partitioned by producer, subsets consistent', () => {
  assert.deepEqual(c.STATES, ['spawned', 'launched', 'starting', 'working', 'blocked', 'idle-bg', 'idle', 'done', 'failed', 'exited', 'cancelled', 'closed', 'dead', 'never_started', 'gone', 'host-gone']);
  const parts = [...c.HOOK_STATES, ...c.LEAD_STATES, ...c.DERIVED_STATES];
  assert.equal(new Set(parts).size, parts.length, 'no state has two producers');
  assert.deepEqual([...parts].sort(), [...c.STATES].sort());
  for (const list of ['STORED_TERMINAL', 'FINAL_STATES', 'LIVE_STATES', 'SETTLE_STATES', 'WAIT_DEFAULT_UNTIL', 'RESUME_TO_WORKING']) {
    for (const s of c[list]) assert.ok(c.STATES.includes(s), `${list}: ${s}`);
  }
  for (const s of c.LIVE_STATES) assert.ok(!c.FINAL_STATES.includes(s), `live and final: ${s}`);
  for (const s of c.STORED_TERMINAL) assert.ok(c.FINAL_STATES.includes(s));
  assert.ok(!c.FINAL_STATES.includes('host-gone'));
  assert.deepEqual(Object.keys(c.FLAG_RULES), ['BLOCKED', 'FINISHED', 'NORESULT', 'STALLED', 'GONE', 'OVERTIME']);
});

test('field lists: v first, no duplicates, the spec fields present', () => {
  for (const k of ['REG_FIELDS', 'LEAD_FIELDS', 'STATUS_FIELDS', 'LAUNCH_FIELDS', 'ENDED_FIELDS', 'STOP_FIELDS', 'PIDMAP_FIELDS']) {
    assert.equal(c[k][0], 'v', k);
    assert.equal(new Set(c[k]).size, c[k].length, k);
  }
  assert.equal(c.V, 1);
  for (const f of ['uuid', 'name', 'lead_session', 'lead_pid', 'root', 'cwd', 'report', 'brief', 'host', 'claude_argv', 'spawned_at', 'last_send_at', 'start_s', 'fileModeEnd', 'profile', 'clone']) {
    assert.ok(c.REG_FIELDS.includes(f), `reg ${f}`);
  }
  for (const f of ['uuid', 'name', 'state', 'ts', 'event', 'detail', 'waiting_for', 'claude_pid', 'session_id', 'transcript', 'prompt_count', 'last_prompt_hash', 'report_line', 'last_message', 'stop_hook_active', 'warnings']) {
    assert.ok(c.STATUS_FIELDS.includes(f), `status ${f}`);
  }
  for (const e of c.WORKER_STATUS_EVENTS) assert.ok(c.EVENTS.includes(e));
});

test('hosts: every table covers exactly the host ids', () => {
  assert.deepEqual(c.HOST_IDS, ['herdr', 'hc', 'tmux', 'wezterm', 'wtcli', 'wt', 'warp', 'none']);
  const ids = [...c.HOST_IDS].sort();
  for (const t of ['HOST_MODE', 'ADAPTER_MODULE', 'HOST_CAPS', 'HOST_LIVE_CHECK']) assert.deepEqual(Object.keys(c[t]).sort(), ids, t);
  for (const id of c.HOST_IDS) {
    assert.ok(c.MODES.includes(c.HOST_MODE[id]));
    for (const cap of c.HOST_CAPS[id]) assert.ok(c.CAPS.includes(cap), `${id} ${cap}`);
    assert.ok(['verified', 'weak', 'unverified'].includes(c.HOST_LIVE_CHECK[id]));
    if (c.HOST_MODE[id] === 'file') assert.ok(!c.HOST_CAPS[id].includes('send'), `${id}: no send in file mode`);
  }
  const placed = [...c.DETECT_FULL_ORDER, ...c.DETECT_FILE_ORDER, 'none'];
  assert.deepEqual([...placed].sort(), ids, 'detection places every host once');
  for (const id of c.DETECT_FULL_ORDER) assert.equal(c.HOST_MODE[id], 'full');
  for (const id of c.DETECT_FILE_ORDER) assert.equal(c.HOST_MODE[id], 'file');
  assert.deepEqual([...c.LAUNCHER_HOSTS, ...c.DIRECT_HOSTS, 'none'].sort(), ids);
  for (const id of c.SEND_SUBMITS) assert.ok(c.HOST_CAPS[id].includes('send'));
  assert.equal(c.ADAPTER_MODULE.wt, c.ADAPTER_MODULE.wtcli);
  for (const id of Object.keys(c.DEFAULT_BIN)) assert.ok(c.BIN_ENV[id], id);
  for (const v of Object.values(c.BIN_ENV)) assert.match(v, /^GHORC_[A-Z_]+_BIN$/);
  assert.deepEqual(c.DETECT_FIELDS, ['host', 'mode', 'verified', 'reason', 'caps', 'version']);
});

test('verbs, exit codes and error codes agree', () => {
  assert.deepEqual(c.VERBS, ['host', 'spawn', 'wait', 'status', 'send', 'read', 'close', 'cancel', 'resume', 'adopt', 'list']);
  for (const v of c.LEAD_ONLY_VERBS) assert.ok(c.VERBS.includes(v));
  assert.deepEqual(Object.keys(c.API.cli), c.VERBS, 'one API entry per verb, in order');
  assert.deepEqual(c.EXIT, { OK: 0, FAIL: 1, REFUSED: 2, TIMEOUT: 3 });
  for (const code of ['unsupported', 'host-unresponsive', 'submit-not-observed']) assert.ok(c.ERROR_CODES.includes(code));
  assert.deepEqual(Object.keys(c.EXIT_FOR_ERROR), c.ERROR_CODES);
  for (const v of Object.values(c.EXIT_FOR_ERROR)) assert.ok([c.EXIT.FAIL, c.EXIT.REFUSED].includes(v));
  assert.equal(c.EXIT_FOR_ERROR['host-unresponsive'], 1);
  assert.equal(c.EXIT_FOR_ERROR.unsupported, 2);
  for (const k of ['ids', 'get', 'detect']) assert.ok(c.API.hostsIndex[k]);
  for (const k of ['markers', 'verify', 'version', 'spawn', 'sendText', 'sendEnter', 'read', 'list', 'close', 'hostStatus']) assert.ok(c.API.adapter[k], k);
});

test('config keys: the spec names and defaults', () => {
  assert.deepEqual(c.CONFIG_KEYS, ['host.prefer', 'host.disabled', 'host.warpChannel', 'worker.fileModeEnd', 'worker.startTimeoutS', 'worker.window', 'backend.prefer']);
  assert.equal(c.CONFIG['host.prefer'].default, 'auto');
  assert.deepEqual(c.CONFIG['host.prefer'].enum, ['auto', ...c.HOST_IDS]);
  assert.equal(c.CONFIG['worker.fileModeEnd'].default, 'exit');
  assert.equal(c.CONFIG['worker.startTimeoutS'].default, 90);
  assert.equal(c.CONFIG['backend.prefer'].default, 'hc');
  assert.ok(!c.CONFIG_KEYS.some((k) => k.startsWith('workers.') || k.startsWith('warp.')), 'M-D1: no workers.* or warp.* keys');
});

test('names, uuids and file names', () => {
  assert.ok(c.isName('a'));
  assert.ok(c.isName(`a${'b'.repeat(31)}`));
  assert.ok(!c.isName(`a${'b'.repeat(32)}`), '33 characters');
  for (const bad of ['', '1a', 'A', 'a_b', 'a b', '-a', 'a.b']) assert.ok(!c.isName(bad), bad);
  const U = '0123abcd-4567-4890-a123-456789abcdef';
  assert.ok(c.isUuid(U));
  assert.equal(c.u8(U), '0123abcd');
  assert.equal(c.fileName('reg', U), `${U}.reg.json`);
  assert.equal(c.fileName('status', U), `${U}.json`);
  assert.equal(c.fileName('launcher', U), 'l-0123abcd.cjs');
  assert.equal(c.fileName('pidmap', 4321), 'pid-4321.json');
  assert.equal(c.fileName('spawnlock', 'deadbeef'), 'spawn-deadbeef.lock');
  assert.throws(() => c.fileName('nope', U));
});

test('report path rule (0.11.5): lead root, or the outbox when profiled', () => {
  const root = path.resolve('proj');
  assert.equal(c.reportPathFor(root, 'p1-implementer', null), path.join(root, '.claude', 'ghorc-out', 'p1-implementer.md'));
  const out = path.resolve('tmpdir', 'worker-out-12345678');
  assert.equal(c.reportPathFor(root, 'p1-implementer', out), path.join(out, 'p1-implementer.md'));
});

test('launch prompt: one plain ASCII line, relative when inside the cwd', () => {
  const cwd = path.resolve('proj', '.claude', 'worktrees', 'p1');
  assert.equal(c.launchPrompt(path.join(cwd, 'b', 'p1.md'), cwd), 'Read b/p1.md and do the task in it.');
  const outside = path.resolve('proj', '.claude', 'ghorc-out', 'p1-brief.md');
  const p = c.launchPrompt(outside, cwd);
  assert.match(p, /^Read \S+ and do the task in it\.$/);
  assert.ok(!p.includes('\\'));
  // a project path with a space or Cyrillic letters works while the brief lies inside or under the worker's parent dirs
  const uroot = path.resolve('pr\u043e\u0435kt x');
  const ucwd = path.join(uroot, '.claude', 'worktrees', 'p1');
  const q = c.launchPrompt(path.join(uroot, '.claude', 'ghorc-out', 'p1-brief.md'), ucwd);
  assert.equal(q, 'Read ../../ghorc-out/p1-brief.md and do the task in it.');
  assert.equal(c.launchPrompt(path.join(ucwd, 'p1-brief.md'), ucwd), 'Read p1-brief.md and do the task in it.');
  // no clean pointer at all: refused
  assert.throws(() => c.launchPrompt(path.resolve('a b', 'p1.md'), path.resolve('\u0434')), (e) => c.isHostError(e) && e.code === 'bad-path');
});

test('cleanText strips controls and ESC, keeps LF and TAB unless one line', () => {
  assert.equal(c.cleanText('a\u001b[31mb\u0000c\rd\te\nf\u009bg'), 'a[31mbcd\te\nfg');
  assert.equal(c.cleanText('a\n\tb', Infinity, true), 'a b');
  assert.equal(c.cleanText('x'.repeat(600), 500).length, 500);
  assert.equal(c.cleanText(null), '');
});

test('hostError carries a known code; hostRun uses argv only and maps failures', () => {
  const e = c.hostError('unsupported');
  assert.equal(e.code, 'unsupported');
  assert.ok(c.isHostError(e));
  assert.ok(!c.isHostError(new Error('x')));
  assert.throws(() => c.hostError('made-up'));

  const calls = [];
  const ok = c.hostRun(['tmux', '-S', 's'], ['list-panes'], {
    exec: (prog, argv, opts) => {
      calls.push({ prog, argv, opts });
      return 'row\n';
    },
    env: {},
    timeoutMs: 1234,
    input: 'text',
  });
  assert.deepEqual(ok, { stdout: 'row\n', stderr: '', status: 0 });
  assert.equal(calls[0].prog, 'tmux');
  assert.deepEqual(calls[0].argv, ['-S', 's', 'list-panes']);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].opts.timeout, 1234);
  assert.equal(calls[0].opts.input, 'text');

  const bad = c.hostRun(['x'], ['y'], {
    env: {},
    exec: () => {
      throw Object.assign(new Error('exit 4'), { status: 4, stdout: 'o', stderr: 'e' });
    },
  });
  assert.deepEqual(bad, { stdout: 'o', stderr: 'e', status: 4 });
  const enoent = () => {
    throw Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' });
  };
  assert.throws(() => c.hostRun(['x'], [], { exec: enoent, env: {} }), (er) => er.code === 'host-missing');
  const tout = () => {
    throw Object.assign(new Error('spawnSync x ETIMEDOUT'), { code: 'ETIMEDOUT', signal: 'SIGTERM' });
  };
  assert.throws(() => c.hostRun(['x'], [], { exec: tout, env: {} }), (er) => er.code === 'host-unresponsive');
  let n = 0;
  const refuse = () => {
    n++;
    throw Object.assign(new Error('x'), { status: 1, stdout: '', stderr: 'failed to connect' });
  };
  assert.throws(() => c.hostRun(['x'], [], { exec: refuse, env: {}, connectError: /failed to connect/ }), (er) => er.code === 'host-unresponsive');
  assert.equal(n, 2, 'one retry after a connect error');
  const t = [];
  c.hostRun(['x'], [], { exec: (p, a, o) => t.push(o.timeout) && '', env: { GHORC_TOOL_TIMEOUT_MS: '9999' }, timeoutMs: 5 });
  assert.deepEqual(t, [9999], 'GHORC_TOOL_TIMEOUT_MS overrides');
});

test('the contract file is ASCII with LF line endings', () => {
  const text = require('node:fs').readFileSync(require.resolve('../scripts/lib/hosts/contract.cjs'), 'utf8');
  assert.ok(/^[\x0a\x20-\x7e]*$/.test(text), 'printable ASCII and LF only');
});
