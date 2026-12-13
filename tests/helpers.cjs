'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
// Per-process temp area: keeps tests away from the real <tmp>/ghorc and from the real ~/.claude/projects.
const TEST_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-testtmp-'));
const TEST_ROOT = path.join(TEST_TMP, 'transcripts');
fs.mkdirSync(TEST_ROOT, { recursive: true });

// ghorc 2 (docs/v2/hooks-plan.md, section 6): with GHORC_HOOK_BIN set, the guard scripts run as `<bin> hook <Event>` (the event
// from hook_event_name, else opts.event, else PreToolUse) with GHORC_HOOK_RULE_TAG=1; the binary starts a deny reason with
// "[P<n>] ", which runScript strips and checks against the rules of the script (P0, "cannot decide", fits every script). A
// foreign tag gives an empty out and the error in err, so isDeny is false and the test fails. Without the variable nothing changes.
const HOOK_BIN = process.env.GHORC_HOOK_BIN || '';
const HOOK_RULES = {
  'context-guard.cjs': ['P1'],
  'heavy-check-guard.cjs': ['P3', 'P4'],
  'git-guard.cjs': ['P5'],
  'agent-guard.cjs': ['P6'],
  'read-guard.cjs': ['P7'],
};
// The rules the binary carries so far: H2 added P3-P5, H3 adds P1, P2 and P7. A test part that needs a missing rule is skipped
// in binary mode through binLacks(); the list shrinks to nothing when H3 is done.
const BIN_RULES = new Set(['P0', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7']);
// O16: a session that is not the lead and not a subagent. ghorc 2 does not read GHORC_ROLE; such a session is a daemon
// attempt (GHORC_RUN_ID). Without the binary it is the 1.1.x worker.
const AGENT_ENV = HOOK_BIN ? { GHORC_RUN_ID: 'r-test' } : { GHORC_ROLE: 'worker' };
const binLacks = (...rules) => (HOOK_BIN && rules.some((r) => !BIN_RULES.has(r)) ? `ghorc ${rules.join(', ')} not in the binary yet` : false);
// The test seams of 1.1.x (GHORC_TEST_CONFINE_DELAY_MS, GHORC_CONFINE_TEST_THROW, GHORC_TEST_GUARD_THROW) exist only in a debug build
// of the binary (plan section 4): a case that needs one is skipped unless GHORC_HOOK_BIN_DEBUG=1 says the binary is a debug build.
const binSeam = () => (HOOK_BIN && process.env.GHORC_HOOK_BIN_DEBUG !== '1' ? 'ghorc test seam: debug build only (GHORC_HOOK_BIN_DEBUG=1)' : false);

// ghorc 2 (O2): garbage on stdin of PreToolUse in a project with a config is a deny "[P0] ... cannot decide"; every other
// event stays empty with exit code 0.
function binGarbage(name) {
  const assert = require('node:assert');
  const cwd = tmpProject({});
  for (const raw of ['###', 'not json {{{', '[1]', '{}', '{"tool_name":"Bash","tool_input":null}']) {
    const r = runScript(name, raw, { cwd });
    assert.equal(r.code, 0);
    assert.ok(isDeny(r), `${raw}: ${r.out}${r.err}`);
    assert.match(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason, /^ghorc hook: cannot decide: /);
    for (const event of ['Stop', 'Notification', 'SessionStart']) {
      const s = runScript(name, raw, { cwd, event });
      assert.equal(s.code, 0);
      assert.equal(s.out, '', `${event} ${raw}`);
    }
  }
}

function untag(name, out) {
  if (!out.trim()) return { out, err: '' };
  let j;
  try {
    j = JSON.parse(out);
  } catch {
    return { out, err: '' };
  }
  const h = j && j.hookSpecificOutput;
  if (!h || typeof h.permissionDecisionReason !== 'string') return { out, err: '' };
  const m = /^\[(P\d)\] /.exec(h.permissionDecisionReason);
  if (!m) return { out: '', err: `ghorc hook: deny without a rule tag: ${h.permissionDecisionReason}` };
  if (m[1] !== 'P0' && !(HOOK_RULES[name] || []).includes(m[1])) {
    return { out: '', err: `ghorc hook: ${name} got a deny of rule ${m[1]}: ${h.permissionDecisionReason}` };
  }
  h.permissionDecisionReason = h.permissionDecisionReason.slice(m[0].length);
  return { out: JSON.stringify(j), err: '' };
}

function runScript(name, input, opts = {}) {
  const bin = HOOK_BIN && HOOK_RULES[name] && !(opts.args || []).length;
  let event = opts.event || 'PreToolUse';
  if (input && typeof input === 'object' && typeof input.hook_event_name === 'string') event = input.hook_event_name;
  const argv = bin ? [HOOK_BIN, ['hook', event]] : [process.execPath, [path.join(SCRIPTS, name), ...(opts.args || [])]];
  const r = spawnSync(argv[0], argv[1], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    // the herdr ids of a test run inside a herdr pane must not reach the hooks (own workspace, HERDR_BIN_PATH fallback)
    env: { ...process.env, CLAUDE_PROJECT_DIR: '', GHORC_ROLE: '', GHORC_RUN_ID: '', HC_TERMINAL_ID: '', HERDR_ENV: '', HERDR_PANE_ID: '', HERDR_WORKSPACE_ID: '', HERDR_TAB_ID: '', HERDR_BIN_PATH: '', GHORC_TMP: TEST_TMP, GHORC_HOME: path.join(TEST_TMP, 'home'), CLAUDE_CONFIG_DIR: '', GHORC_USER_FILE: '', GHORC_DENYLIST_FILE: '', GHORC_OWNER: '', GHORC_DENYLIST: '', GHORC_WATCHDOG_ROOT: TEST_ROOT, GHORC_NO_AUTOSTART: '1', GHORC_HOOK_GIT_TIMEOUT_MS: '15000', GHORC_TOOL_TIMEOUT_MS: '30000', ...(bin ? { GHORC_HOOK_RULE_TAG: '1' } : {}), ...(opts.env || {}) }, // root.cjs gives git 1000 ms, backend.cjs and the tabs guard give a fake hc or herdr 3 s or 2.5 s: too little under load
    cwd: opts.cwd,
  });
  if (!bin) return { code: r.status, out: r.stdout, err: r.stderr };
  // the binary must run and end with code 0 on every path: a missing exe or a crash is a failure, not an empty allow
  if (r.error) throw new Error(`ghorc hook did not run: ${HOOK_BIN}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`ghorc hook ${event} exited with ${r.status} (signal ${r.signal}): ${(r.stderr || '').slice(0, 300)}`);
  const t = untag(name, r.stdout || '');
  return { code: r.status, out: t.out, err: (r.stderr || '') + t.err };
}

function isDeny(r) {
  if (!r.out.trim()) return false;
  try {
    return JSON.parse(r.out).hookSpecificOutput.permissionDecision === 'deny';
  } catch {
    return false;
  }
}

// A project that opted in to ghorc: .claude/ghorc.json is always written ({} when no config is given), because every hook
// is silent in a project without one. bareProject() is a project that never opted in.
function tmpProject(config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-test-'));
  made.push(dir);
  if (config) {
    // The context-guard mechanics tests were written at the 0.10 thresholds (120K/150K); a project config without its own
    // thresholds keeps them, so a change of the shipped defaults does not move every fixture. Defaults are tested apart.
    const cfg = config.thresholds === undefined ? { ...config, thresholds: { ctxPrepare: 120000, ctxHandoff: 150000 } } : config;
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'ghorc.json'), JSON.stringify(cfg));
  }
  return dir;
}

// The status line's ctx file of session sid as a hook child process sees it: <TEST_TMP>/ctx/<root hash>/ctx-<sid>.json,
// with the root computed like the hooks do (CLAUDE_PROJECT_DIR = projectDir, else the git root of cwd). The directory
// is created. tmpDir overrides TEST_TMP for a test that gives its children another GHORC_TMP.
function ctxPath(cwd, sid, { projectDir = '', tmpDir = TEST_TMP } = {}) {
  const saved = process.env.CLAUDE_PROJECT_DIR;
  process.env.CLAUDE_PROJECT_DIR = projectDir;
  let root;
  try {
    root = require('../scripts/lib/root.cjs').projectRoot(cwd);
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = saved;
  }
  const dir = path.join(tmpDir, 'ctx', require('../scripts/lib/tmp.cjs').rootHash(root));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `ctx-${String(sid).replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);
}

function bareProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-test-'));
  made.push(dir);
  return dir;
}

// A pid from a file may have been given to another process since (Windows reuses pids fast): killing it would end a hook of a
// neighbour test file with exit code 1. Only the process created shortly before the file's startedAt is that watchdog.
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// { ok, seen }: ok only for a verified watchdog; seen says what the check got back. A powershell run without a number
// (slow or failed start) is repeated; a process that stays unverified is never killed.
function isWatchdog(pid, startedAt) {
  if (process.platform !== 'win32') return { ok: true };
  let seen = '';
  for (let i = 0; i < 3 && running(pid); i++) {
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `([DateTimeOffset](Get-Process -Id ${Number(pid)}).StartTime).ToUnixTimeMilliseconds()`], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const out = String(r.stdout || '').trim();
    seen = `status ${r.status}, stdout ${JSON.stringify(out)}, stderr ${JSON.stringify(String(r.stderr || '').trim().slice(0, 200))}${r.error ? `, ${r.error.message}` : ''}`;
    const created = Number(out);
    if (created > 0) return { ok: created > startedAt - 60000 && created < startedAt + 2000, seen };
  }
  return { ok: false, seen };
}

// Every watchdog-<hash>.pid in a tmp dir: JSON { pid } or a bare number. Waits for each killed watchdog to end and returns
// one line per process that may still be running.
function stopWatchdogs(dir) {
  const left = [];
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => /^watchdog-.*\.pid$/.test(f));
  } catch {
    return left;
  }
  for (const f of names) {
    let pid;
    let startedAt;
    try {
      const raw = fs.readFileSync(path.join(dir, f), 'utf8');
      const info = JSON.parse(raw);
      pid = Number(info.pid || info);
      startedAt = Number(info.startedAt) || fs.statSync(path.join(dir, f)).mtimeMs;
    } catch {
      continue; // gone
    }
    if (!pid || !running(pid)) continue;
    const check = isWatchdog(pid, startedAt);
    if (check.ok) {
      try {
        process.kill(pid);
      } catch {
        /* gone */
      }
      // kill only asks for the end: the process may still hold its log file for a moment
      for (const end = Date.now() + 10000; running(pid) && Date.now() < end; ) pause(50);
    }
    if (running(pid)) left.push(`watchdog pid ${pid}, startedAt ${startedAt}: ${check.ok ? 'still running 10 s after kill' : `not verified, not killed (${check.seen})`}`);
  }
  return left;
}

let n = 0;
const made = [];
process.on('exit', () => {
  // A session-start test may have autostarted the watchdog: stop it before removing its files.
  try {
    stopWatchdogs(TEST_TMP);
  } catch {
    /* none running */
  }
  for (const d of [...made, TEST_TMP]) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* a log file may still be open for a moment */
    }
  }
});
function sid() {
  const id = `test-${process.pid}-${Date.now()}-${n++}`;
  made.push(path.join(TEST_TMP, id));
  return id;
}

module.exports = { HOOK_BIN, AGENT_ENV, binLacks, binSeam, binGarbage, stopWatchdogs, runScript, isDeny, tmpProject, bareProject, ctxPath, sid, TEST_TMP, TEST_ROOT };
