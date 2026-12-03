'use strict';
// Host detection (scripts/lib/hosts/index.cjs): the order with proofs, host.prefer / host.disabled, the file-mode refusals,
// the verdict cache and the registry. Adapters are stubs built here; no host program is ever started.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const C = require('../scripts/lib/hosts/contract.cjs');
const index = require('../scripts/lib/hosts/index.cjs');

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-detect-'));
process.env.GHORC_TMP = path.join(SCRATCH, 'tmp');
process.env.GHORC_HOME = path.join(SCRATCH, 'home');
process.env.GHORC_USER_FILE = path.join(SCRATCH, 'user.json');
test.after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

// A stub adapter. marker: the env variable that marks the host. verdict: what verify answers ({ ok, strength, reason }) or
// an Error to throw. calls counts verify calls.
function stub(id, marker, verdict, extra = {}) {
  const a = {
    id,
    mode: C.HOST_MODE[id],
    calls: 0,
    markers: (env) => (env[marker] ? `${marker}=${env[marker]}` : null),
    verify() {
      a.calls += 1;
      if (verdict instanceof Error) throw verdict;
      return verdict;
    },
    version: () => extra.version || null,
  };
  return a;
}
const proof = (reason = 'proof') => ({ ok: true, strength: 'proof', reason });
const weak = (reason = 'weak') => ({ ok: true, strength: 'weak', reason });
const no = (reason = 'no') => ({ ok: false, strength: 'weak', reason });
const MARKERS = { herdr: 'HERDR_ENV', hc: 'HC_TERMINAL_ID', tmux: 'TMUX', wezterm: 'WEZTERM_PANE', wtcli: 'WT_COM_CLSID', wt: 'WT_SESSION', warp: 'WARP_MARK' };
function adapters(verdicts, extra = {}) {
  const out = {};
  for (const id of Object.keys(MARKERS)) out[id] = stub(id, MARKERS[id], verdicts[id] || no('stub default'), extra[id]);
  return out;
}
const ALL_VERIFIED = Object.fromEntries(C.HOST_IDS.map((id) => [id, 'verified']));
let n = 0;
const run = (env, verdicts, opts = {}) => {
  const ad = adapters(verdicts || {}, opts.extra);
  const d = index.detect({ env, session: `s${(n += 1)}`, cfg: {}, adapters: ad, exists: () => false, platform: 'win32', ...opts });
  return { d, ad };
};

test('the answer has exactly the contract fields, caps and mode of the host', () => {
  const { d } = run({ HERDR_ENV: '1' }, { herdr: proof('herdr lists this session') }, { extra: { herdr: { version: '0.9.5' } } });
  assert.deepEqual(Object.keys(d).sort(), [...C.DETECT_FIELDS].sort());
  assert.deepEqual([d.host, d.mode, d.verified, d.version], ['herdr', 'full', true, '0.9.5']);
  assert.deepEqual(d.caps, C.HOST_CAPS.herdr);
  assert.match(d.reason, /herdr lists this session/);
});

test('verify gets platform, leadPid and node in its ctx; leadTty only when the caller knows it', () => {
  let seen = null;
  const ad = adapters({ herdr: proof() });
  ad.herdr.verify = (ctx) => ((seen = ctx), proof());
  index.detect({ env: { HERDR_ENV: '1' }, cfg: {}, session: '', adapters: ad, platform: 'linux' });
  assert.deepEqual([seen.platform, seen.leadPid, seen.node, 'leadTty' in seen], ['linux', process.ppid, process.execPath, false]);
  index.detect({ env: { HERDR_ENV: '1' }, cfg: {}, session: '', adapters: ad, leadPid: 42, leadTty: '/dev/pts/3' });
  assert.deepEqual([seen.leadPid, seen.leadTty], [42, '/dev/pts/3']);
});

test('none: no marker is an answer, verified, with no caps', () => {
  const { d, ad } = run({}, { herdr: proof() });
  assert.deepEqual([d.host, d.mode, d.verified, d.caps, d.version], ['none', 'none', true, [], null]);
  assert.equal(ad.herdr.calls, 0, 'a host without a marker is not asked');
});

test('hosts-detect: herdr-in-hc: both markers, herdr proves the session, so herdr wins whatever backend.prefer says', () => {
  const env = { HERDR_ENV: '1', HC_TERMINAL_ID: 't9' };
  for (const tie of ['hc', 'herdr']) {
    const { d } = run(env, { herdr: proof('session'), hc: weak('object') }, { cfg: { backend: { prefer: tie } } });
    assert.equal(d.host, 'herdr', tie);
    assert.equal(d.verified, true);
    assert.match(d.reason, /also verified: hc/);
  }
});

test('hosts-detect: hc-weak: hc alone verifies weakly, and the answer says weak', () => {
  const { d } = run({ HC_TERMINAL_ID: 't9' }, { hc: weak('hc get answered') });
  assert.deepEqual([d.host, d.mode, d.verified], ['hc', 'full', false]);
});

test('X1 tie: both markers, herdr without the session proof: backend.prefer decides, hc by default', () => {
  const env = { HERDR_ENV: '1', HC_TERMINAL_ID: 't9' };
  assert.equal(run(env, { herdr: weak('server answers'), hc: weak() }).d.host, 'hc');
  assert.equal(run(env, { herdr: weak('server answers'), hc: weak() }, { cfg: { backend: { prefer: 'herdr' } } }).d.host, 'herdr');
  assert.equal(run(env, { herdr: no('server down'), hc: weak() }, { cfg: { backend: { prefer: 'herdr' } } }).d.host, 'hc', 'a herdr that does not verify never wins');
});

test('hosts-detect: stale-tmux: a TMUX variable inherited into a herdr pane fails the tty proof and herdr stays', () => {
  const env = { HERDR_ENV: '1', TMUX: '/tmp/tmux-1/default,1,0', TMUX_PANE: '%3' };
  const { d, ad } = run(env, { herdr: proof('session'), tmux: no('pane_tty is not the tty of this claude') }, { liveCheck: ALL_VERIFIED });
  assert.equal(d.host, 'herdr');
  assert.equal(ad.tmux.calls, 1, 'tmux was asked, and failed');
  assert.match(d.reason, /tmux: pane_tty is not the tty/);
});

test('hosts-detect: prefer: an explicit host.prefer is tried first, even unverified, and a failure falls through with a note', () => {
  const env = { HERDR_ENV: '1', TMUX: 'x', TMUX_PANE: '%1' };
  const ok = run(env, { herdr: proof(), tmux: proof('tty matches') }, { cfg: { host: { prefer: 'tmux' } } });
  assert.deepEqual([ok.d.host, ok.d.verified], ['tmux', true], 'tmux is unverified in HOST_LIVE_CHECK, yet named');
  assert.match(ok.d.reason, /host\.prefer=tmux/);
  const bad = run(env, { herdr: proof(), tmux: no('tty differs') }, { cfg: { host: { prefer: 'tmux' } } });
  assert.equal(bad.d.host, 'herdr');
  assert.match(bad.d.reason, /host\.prefer tmux did not verify/);
  assert.equal(bad.ad.tmux.calls, 1, 'not asked a second time');
  const named = run({}, {}, { cfg: { host: { prefer: 'none' } } });
  assert.deepEqual([named.d.host, named.d.reason], ['none', 'host.prefer is none']);
});

test('hosts-detect: prefer works without a marker: the host verifies by itself', () => {
  const { d } = run({}, { wezterm: weak('pane and cwd') }, { cfg: { host: { prefer: 'wezterm' } } });
  assert.deepEqual([d.host, d.verified], ['wezterm', false]);
});

test('hosts-detect: disabled: a host in host.disabled is never asked, also when named by host.prefer', () => {
  const env = { HERDR_ENV: '1', HC_TERMINAL_ID: 't9' };
  const a = run(env, { herdr: proof(), hc: weak() }, { cfg: { host: { disabled: ['herdr'] } } });
  assert.deepEqual([a.d.host, a.ad.herdr.calls], ['hc', 0]);
  const b = run(env, { herdr: proof(), hc: weak() }, { cfg: { host: { prefer: 'herdr', disabled: ['herdr'] } } });
  assert.deepEqual([b.d.host, b.ad.herdr.calls], ['hc', 0]);
  assert.match(b.d.reason, /host\.prefer herdr is in host\.disabled/);
  const c = run({ WT_SESSION: 'a' }, { wt: weak() }, { cfg: { host: { disabled: ['wt', 'warp'] } }, liveCheck: ALL_VERIFIED });
  assert.equal(c.d.host, 'none');
});

test('M-D3: an unverified host is never chosen by auto; the note names the way to select it', () => {
  const env = { TMUX: 'x', TMUX_PANE: '%1' };
  const a = run(env, { tmux: proof() });
  assert.equal(a.d.host, 'none');
  assert.equal(a.ad.tmux.calls, 0);
  assert.match(a.d.reason, /tmux is unverified: only host\.prefer=tmux selects it/);
  assert.equal(run(env, { tmux: proof() }, { liveCheck: ALL_VERIFIED }).d.host, 'tmux', 'once its live check passed');
});

test('the full-mode order follows DETECT_FULL_ORDER; equal strength: the first, with a hint to run setup', () => {
  const env = { TMUX: 'x', WEZTERM_PANE: '1' };
  const { d } = run(env, { tmux: proof(), wezterm: proof() }, { liveCheck: ALL_VERIFIED });
  assert.equal(d.host, 'tmux');
  assert.match(d.reason, /also verified: wezterm; \/ghorc:setup host picks one/);
  const w = run(env, { tmux: weak(), wezterm: proof() }, { liveCheck: ALL_VERIFIED }).d;
  assert.equal(w.host, 'wezterm', 'a proof beats a weak host that comes earlier');
});

test('hosts-detect: it-first: Intelligent Terminal (wtcli, full) is asked before wt.exe, and wt.exe is not asked when it verifies', () => {
  const env = { WT_SESSION: 'a', WT_COM_CLSID: '{1}' };
  const { d, ad } = run(env, { wtcli: proof('connected'), wt: weak('on PATH') }, { liveCheck: ALL_VERIFIED });
  assert.deepEqual([d.host, d.mode], ['wtcli', 'full']);
  assert.equal(ad.wt.calls, 0);
});

test('file mode: wt.exe before Warp, only when no full host verified', () => {
  const env = { WT_SESSION: 'a', WARP_MARK: '1' };
  assert.equal(run(env, { wt: weak(), warp: weak() }, { liveCheck: ALL_VERIFIED }).d.host, 'wt');
  const full = run({ ...env, HERDR_ENV: '1' }, { herdr: proof(), wt: weak() }, { liveCheck: ALL_VERIFIED });
  assert.equal(full.d.host, 'herdr');
  assert.equal(full.ad.wt.calls, 0, 'file mode is not even asked');
  const w = run(env, { wt: no('not on PATH'), warp: weak('channel found') }, { liveCheck: ALL_VERIFIED }).d;
  assert.deepEqual([w.host, w.mode, w.verified], ['warp', 'file', false]);
});

test('hosts-detect: remote: SSH, a container and CODESPACES refuse file mode; full mode is untouched', () => {
  for (const env of [{ SSH_CONNECTION: '1 2 3 4' }, { SSH_TTY: '/dev/pts/1' }, { REMOTE_CONTAINERS: 'true' }, { CODESPACES: 'true' }]) {
    const e = { WT_SESSION: 'a', ...env };
    const { d, ad } = run(e, { wt: weak() }, { liveCheck: ALL_VERIFIED });
    assert.equal(d.host, 'none', JSON.stringify(env));
    assert.match(d.reason, /file mode refused/);
    assert.equal(ad.wt.calls, 0);
    assert.equal(run({ ...e, HERDR_ENV: '1' }, { herdr: proof() }, { liveCheck: ALL_VERIFIED }).d.host, 'herdr', 'herdr works over ssh');
  }
  const ex = (f) => f === '/.dockerenv';
  assert.match(index.remote({}, { exists: ex, platform: 'linux' }), /\/\.dockerenv/);
  assert.match(index.remote({}, { exists: (f) => f === '/run/.containerenv', platform: 'linux' }), /containerenv/);
  assert.equal(index.remote({}, { exists: () => false, platform: 'linux' }), null);
  assert.equal(index.remote({ SSH_TTY: '  ' }, { exists: () => false }), null, 'blank is not set');
  const refusedPrefer = run({ SSH_CONNECTION: 'x' }, { wt: weak() }, { cfg: { host: { prefer: 'wt' } } });
  assert.equal(refusedPrefer.d.host, 'none', 'an explicit file-mode prefer is refused in a remote session too');
  assert.match(refusedPrefer.d.reason, /host\.prefer wt refused/);
});

test('hosts-detect: wsl: a WSL lead is refused file mode; VS Code remote too; a plain Linux lead is not', () => {
  const wsl = { WSL_DISTRO_NAME: 'Ubuntu' };
  assert.match(index.remote(wsl, { exists: () => false, platform: 'linux' }), /WSL/);
  assert.match(index.remote({ WSL_INTEROP: '/run/WSL/1_interop' }, { exists: () => false, platform: 'linux' }), /WSL/);
  assert.equal(index.remote(wsl, { exists: () => false, platform: 'win32' }), null, 'the variable means nothing on win32');
  assert.equal(index.remote({}, { exists: () => false, platform: 'linux' }), null);
  assert.match(
    index.remote({ VSCODE_IPC_HOOK_CLI: '/tmp/vscode-ipc-1.sock', VSCODE_GIT_ASKPASS_NODE: '/home/u/.vscode-server/bin/1/node' }, { exists: () => false }),
    /VS Code remote/,
  );
  assert.equal(index.remote({ VSCODE_IPC_HOOK_CLI: '/tmp/vscode-ipc-1.sock', VSCODE_GIT_ASKPASS_NODE: 'C:/Apps/Code/Code.exe' }, { exists: () => false }), null, 'a local VS Code');
  const { d, ad } = run({ WT_SESSION: 'a', WSL_DISTRO_NAME: 'Ubuntu' }, { wt: weak() }, { platform: 'linux', liveCheck: ALL_VERIFIED });
  assert.equal(d.host, 'none');
  assert.equal(ad.wt.calls, 0);
});

test('hosts-detect: self-test: the answer carries what the setup self-test needs: the host, its mode and a spawn cap', () => {
  const { d } = run({ HERDR_ENV: '1' }, { herdr: proof() });
  assert.ok(d.caps.includes('spawn'));
  assert.equal(d.mode, C.HOST_MODE[d.host]);
  assert.equal(C.HOST_LIVE_CHECK[d.host], 'verified');
});

test('cache-verdict-only: a second call within 30 s answers from the cache without asking the host; noCache and a changed env ask again', () => {
  const session = 'cache-session';
  const env = { HERDR_ENV: '1' };
  const ad = adapters({ herdr: proof() });
  const call = (extra = {}) => index.detect({ env, session, cfg: {}, adapters: ad, exists: () => false, now: 1000, ...extra });
  const first = call();
  const file = path.join(process.env.GHORC_TMP, C.HOST_CACHE_FILE.replace('<session>', session));
  assert.ok(fs.existsSync(file), 'the verdict file is host-<session>.json in the tmp dir');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).sort(), ['answer', 'at', 'fp', 'v'], 'only the verdict is kept');
  assert.deepEqual(call({ now: 1000 + 29000 }), first);
  assert.equal(ad.herdr.calls, 1);
  call({ now: 1000 + 31000 });
  assert.equal(ad.herdr.calls, 2, 'older than 30 s');
  call({ noCache: true, now: 1000 + 31500 });
  assert.equal(ad.herdr.calls, 3);
  call({ env: { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2' }, now: 1000 + 31600 });
  assert.equal(ad.herdr.calls, 4, 'a changed marker makes the verdict stale');
});

test('any adapter error drops the cache and is not cached', () => {
  const session = 'error-session';
  const file = path.join(process.env.GHORC_TMP, C.HOST_CACHE_FILE.replace('<session>', session));
  const good = adapters({ herdr: proof() });
  index.detect({ env: { HERDR_ENV: '1' }, session, cfg: {}, adapters: good, now: 5 });
  assert.ok(fs.existsSync(file));
  const bad = adapters({ herdr: new Error('socket closed') });
  const d = index.detect({ env: { HERDR_ENV: '1' }, session, cfg: {}, adapters: bad, noCache: true, now: 6 });
  assert.equal(d.host, 'none');
  assert.match(d.reason, /herdr: verify failed: socket closed/);
  assert.equal(fs.existsSync(file), false);
  index.clearCache(session);
});

test('a stopped herdr server (server_not_running) is host-gone: noted, not an adapter error, the cache is kept', () => {
  const session = 'gone-session';
  const file = path.join(process.env.GHORC_TMP, C.HOST_CACHE_FILE.replace('<session>', session));
  const err = C.hostError('host-unresponsive', 'server_not_running: no herdr server is running');
  const d = index.detect({ env: { HERDR_ENV: '1', HC_TERMINAL_ID: 't1' }, session, cfg: {}, adapters: adapters({ herdr: err, hc: weak('hc get') }), now: 9 });
  assert.equal(d.host, 'hc');
  assert.match(d.reason, /herdr: host-gone/);
  assert.ok(fs.existsSync(file));
  index.clearCache(session);
});

test('without a session nothing is cached; clearCache removes the file', () => {
  const env = { HERDR_ENV: '1' };
  const before = fs.readdirSync(fs.existsSync(process.env.GHORC_TMP) ? process.env.GHORC_TMP : SCRATCH).length;
  const ad = adapters({ herdr: proof() });
  index.detect({ env: { ...env, [C.ENV.leadSession]: '' }, session: '', cfg: {}, adapters: ad });
  index.detect({ env: { ...env, [C.ENV.leadSession]: '' }, session: '', cfg: {}, adapters: ad });
  assert.equal(ad.herdr.calls, 2);
  assert.equal(fs.readdirSync(fs.existsSync(process.env.GHORC_TMP) ? process.env.GHORC_TMP : SCRATCH).length, before);
  const viaEnv = index.detect({ env: { ...env, [C.ENV.leadSession]: 'env-session' }, cfg: {}, adapters: ad, now: 1 });
  assert.equal(viaEnv.host, 'herdr');
  const file = path.join(process.env.GHORC_TMP, C.HOST_CACHE_FILE.replace('<session>', 'env-session'));
  assert.ok(fs.existsSync(file), 'CLAUDE_CODE_SESSION_ID is the fallback session');
  index.clearCache('env-session');
  assert.equal(fs.existsSync(file), false);
  index.clearCache('');
});

test('detect never throws: a throwing marker, version or a broken config object gives an answer', () => {
  const ad = adapters({ herdr: proof() });
  ad.hc.markers = () => {
    throw new Error('boom');
  };
  ad.herdr.version = () => {
    throw new Error('boom');
  };
  const d = index.detect({ env: { HERDR_ENV: '1', HC_TERMINAL_ID: 't1' }, session: 'x-never', cfg: { host: 7, backend: [] }, adapters: ad, noCache: true });
  assert.deepEqual([d.host, d.version], ['herdr', null]);
  const out = index.detect({ env: {}, cfg: null, session: '', adapters: null });
  assert.equal(typeof out.host, 'string');
  index.clearCache('x-never');
});

test('reason is one line of at most 200 characters, controls stripped', () => {
  const long = `x\u001b[31m${'y'.repeat(400)}\nz`;
  const { d } = run({ HC_TERMINAL_ID: 't1' }, { hc: weak(long) });
  assert.ok(d.reason.length <= C.LIMITS.reasonChars);
  assert.doesNotMatch(d.reason, /[\u0000-\u001f]/);
});

test('prefer(cfg): host.prefer, host.disabled, and backend.prefer as the tie only; odd values fall back', () => {
  assert.deepEqual(index.prefer({}), { prefer: 'auto', disabled: [], tie: 'hc' });
  assert.deepEqual(index.prefer(undefined), { prefer: 'auto', disabled: [], tie: 'hc' });
  assert.deepEqual(index.prefer({ host: { prefer: 'tmux', disabled: ['wt', 'wt', 'bogus', 'warp'] }, backend: { prefer: 'herdr' } }), { prefer: 'tmux', disabled: ['wt', 'warp'], tie: 'herdr' });
  assert.deepEqual(index.prefer({ host: { prefer: 'emacs', disabled: 'wt' }, backend: { prefer: 'tmux' } }), { prefer: 'auto', disabled: [], tie: 'hc' });
  assert.equal(index.prefer({ backend: { prefer: 'herdr' } }).prefer, 'auto', 'backend.prefer never names the host by itself');
});

test('registry: ids are the contract ids; get() names the module, and throws unsupported for an unknown host', () => {
  assert.deepEqual([...index.ids], C.HOST_IDS);
  assert.throws(() => index.get('emacs'), (e) => C.isHostError(e) && e.code === 'unsupported');
  assert.throws(() => index.get(undefined), (e) => e.code === 'unsupported');
  for (const id of C.HOST_IDS) {
    try {
      const a = index.get(id);
      assert.equal(a.id, id);
    } catch (e) {
      assert.equal(e.code, 'unsupported', `${id}: only a missing module may fail (${e.message})`);
    }
  }
});

test('a missing adapter module only removes that host: detection goes on', () => {
  const d = index.detect({ env: { HERDR_ENV: '1' }, cfg: {}, session: '', adapters: { herdr: null } });
  assert.equal(d.host, 'none');
  const real = index.detect({ env: { SOMETHING: '1' }, cfg: {}, session: '', noCache: true });
  assert.equal(typeof real.host, 'string', 'the real modules (present or not) never make detect throw');
});
