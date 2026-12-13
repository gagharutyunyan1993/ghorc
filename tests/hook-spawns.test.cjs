'use strict';
// P0 13.12 (the machine stopped starting processes): a hot hook starts no child process in the steady state. Every command of
// hooks/hooks.json runs here with child_process replaced by a counter (tests/fakes/count-spawn.cjs), for three kinds of session
// and three terminal backends, twice in a row when the first run started something.
//   first run:  only the read-only terminal probes (hc ls, hc get, herdr agent list), cached for 30 s per session;
//   second run: nothing, except the listed command-specific checks (ALLOW), which run only when the command itself is a
//               terminal command.
// Never, in any run: powershell, wmic (WMI) or git. A new hook in hooks.json needs a case here.
// GHORC_SPAWN_TABLE=<file> writes the counted launches (the inventory of the release).
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const C = require('../scripts/lib/hosts/contract.cjs');

const REPO = path.join(__dirname, '..');
const HOOKS = require('../hooks/hooks.json').hooks;
const PRELOAD = path.join(__dirname, 'fakes', 'count-spawn.cjs');
const PROBE = /^(?:hc ls|hc get|herdr agent list)\b/;
const FORBIDDEN = /^(?:powershell|pwsh|wmic|git|cmd|ps|tasklist)\b/i;
// hooks that run once or very rarely in the life of a session
const COLD_EVENTS = new Set(['SessionStart', 'SessionEnd']);

const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
// [event, script, input, script args]
const CASES = [
  ['SessionStart', 'session-start', { source: 'startup' }],
  ['SessionStart', 'session-start', { source: 'clear' }],
  ['SessionStart', 'context-guard', { source: 'compact' }],
  ['SessionStart', 'tabs-guard', { source: 'resume' }],
  ['SessionEnd', 'ledger', { reason: 'clear' }, ['end']],
  ['PreToolUse', 'context-guard', bash('ls')],
  ['PreToolUse', 'context-guard', { tool_name: 'Agent', tool_input: {} }],
  ['PreToolUse', 'context-guard', { tool_name: 'Write', tool_input: { file_path: 'a.txt' } }],
  ['PreToolUse', 'agent-guard', { tool_name: 'Agent', tool_input: { subagent_type: 'ghorc:scout', model: 'sonnet' } }],
  ['PreToolUse', 'read-guard', { tool_name: 'Read', tool_input: { file_path: 'a.txt' } }],
  ['PreToolUse', 'heavy-check-guard', bash('ls')],
  ['PreToolUse', 'heavy-check-guard', bash('npm test')],
  ['PreToolUse', 'tabs-guard', bash('ls')],
  ['PreToolUse', 'tabs-guard', bash('npm run dev')],
  ['PreToolUse', 'git-guard', bash('git push -u origin feat/x')],
  ['PreToolUse', 'ci-retry-guard', bash('glab ci retry 1')],
  ['PreToolUse', 'ci-retry-guard', { tool_name: 'mcp__gitlab__retry_pipeline', tool_input: {} }],
  ['PreToolUse', 'comment-guard', bash('gh pr comment 1 -b "The check at a.js:1 looks off, is it intended?"')],
  ['PreToolUse', 'comment-guard', { tool_name: 'mcp__gitlab__create_merge_request_note', tool_input: { body: 'Is this intended?' } }],
  ['PreToolUse', 'report-check', { tool_name: 'SubagentHandback', tool_input: {}, agent_id: 'a1', agent_type: 'ghorc:evidence-scout' }],
  ['UserPromptSubmit', 'context-guard', { prompt: 'go' }],
  ['UserPromptSubmit', 'capacity-guard', { prompt: 'go' }],
  ['UserPromptSubmit', 'tabs-guard', { prompt: 'go' }],
  ['Stop', 'context-guard', { stop_hook_active: false, last_assistant_message: 'done' }],
  ['Stop', 'capacity-guard', { stop_hook_active: false, last_assistant_message: 'done' }],
  ['Stop', 'tabs-guard', { stop_hook_active: false, background_tasks: [] }],
  ['PermissionRequest', 'worker-status', { tool_name: 'Bash' }],
  ['Notification', 'worker-status', { notification_type: 'idle_prompt' }],
  ['StopFailure', 'worker-status', { error: 'x' }],
  ['PreCompact', 'worker-status', {}],
  ['SubagentStart', 'capacity-guard', { agent_id: 'a1' }],
  ['SubagentStop', 'capacity-guard', { agent_id: 'a1' }],
  ['SubagentStop', 'ledger', { agent_id: 'a1', agent_type: 'ghorc:scout' }, ['stop']],
  ['SubagentStop', 'report-check', { agent_id: 'a1', agent_type: 'ghorc:evidence-scout', last_assistant_message: 'x' }, ['stop']],
  ['PostToolUse', 'ledger', { tool_name: 'Agent', tool_input: {}, tool_response: {} }, ['hook']],
  ['PostToolUse', 'read-guard', { tool_name: 'Edit', tool_input: { file_path: 'a.txt' } }],
];

// Command-specific checks: the command starts hc itself, and the guard judges it against a fresh list of that moment.
const ALLOW = [
  ['PreToolUse', 'tabs-guard', bash('hc run -n a-impl claude')],
  ['PreToolUse', 'heavy-check-guard', bash('hc send p done')],
];

const UUID = '11111111-1111-4111-8111-111111111111';
const PID = 4242;
const made = [];
process.on('exit', () => {
  for (const d of made) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* a file still open */
    }
  }
});
const mk = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-spawns-'));
  made.push(d);
  return d;
};
const write = (file, obj) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj));
};

const CONFIG = {
  capacity: { enabled: true },
  git: { guard: true },
  ciRetry: { enabled: true },
  handoff: { stickyOnCompact: true, pushGuard: true },
  commentTone: { enabled: true, mode: 'observe' },
  heavyCommands: ['^npm test'],
  tabs: { devCommands: ['^npm run dev'] },
};

// A session in its own tmp dir. registered: a worker the session belongs to (status and pid map of this session id); stale:
// a pid map and registration left by another session whose pid this one got.
function world(kind, { compacted = true } = {}) {
  const tmp = mk();
  const proj = mk();
  write(path.join(proj, '.claude', 'ghorc.json'), CONFIG);
  fs.mkdirSync(path.join(proj, '.git'));
  const sid = 'spawns-session';
  if (compacted) write(path.join(tmp, `handoff-${sid}.json`), { ts: Date.now(), tokens: 0, compacted: true, compactedAt: Date.now() });
  if (kind === 'worker' || kind === 'stale') {
    const owner = kind === 'worker' ? sid : 'gone-session';
    const w = path.join(tmp, C.WORKERS_DIR);
    write(path.join(w, C.fileName('reg', UUID)), { v: C.V, uuid: UUID, name: 'a-impl', role: 'worker', root: proj, host: 'none', spawned_at: Date.now() });
    write(path.join(w, C.fileName('status', UUID)), { v: C.V, uuid: UUID, name: 'a-impl', state: 'working', session_id: owner, claude_pid: PID, ts: Date.now() });
    write(path.join(w, C.fileName('pidmap', PID)), { v: C.V, uuid: UUID, session_id: owner, claude_start: '1' });
  }
  return { tmp, proj, sid };
}

const BACKENDS = {
  none: {},
  hc: { HC_TERMINAL_ID: 't1' },
  herdr: { HERDR_ENV: '1', HERDR_PANE_ID: 'p1', HERDR_WORKSPACE_ID: 'w1' },
};
const ROLES = { roleless: {}, lead: { GHORC_ROLE: 'lead' }, worker: {}, stale: {} };

function run([event, script, input, args = []], w, env, cwd = w.proj) {
  const log = path.join(w.tmp, 'spawns.log');
  fs.rmSync(log, { force: true });
  const clean = { ...process.env };
  for (const k of Object.keys(clean)) if (/^(GHORC_|HERDR_|HC_|CLAUDE)/.test(k)) delete clean[k];
  const r = spawnSync(process.execPath, ['-r', PRELOAD, path.join(REPO, 'scripts', `${script}.cjs`), ...args], {
    input: JSON.stringify({ hook_event_name: event, session_id: w.sid, cwd, ...input }),
    encoding: 'utf8',
    cwd,
    env: {
      ...clean,
      CLAUDE_PROJECT_DIR: w.proj,
      CLAUDE_PID: String(PID),
      GHORC_TMP: w.tmp,
      GHORC_HOME: path.join(w.tmp, 'home'),
      GHORC_SPAWN_LOG: log,
      GHORC_NO_AUTOSTART: '1',
      GHORC_CAPACITY_CPU_PCT: '10',
      GHORC_CAPACITY_FREE_GB: '64',
      ...env,
    },
  });
  assert.equal(r.status, 0, `${event} ${script}: ${r.stderr}`);
  try {
    return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

const rows = [];
function measure(c, w, env, label, cwd) {
  const first = run(c, w, env, cwd);
  const second = first.length ? run(c, w, env, cwd) : [];
  rows.push({ hook: `${c[0]} ${c[1]}`, what: (c[2].tool_input && c[2].tool_input.command) || c[2].tool_name || c[2].source || '', label, first, second });
  return { first, second };
}

function judge({ first, second }, where, cold) {
  for (const l of [...first, ...second]) assert.ok(!FORBIDDEN.test(l), `${where}: started ${l}`);
  for (const l of first) assert.ok(PROBE.test(l), `${where}: started ${l}`);
  if (!cold) assert.deepEqual(second, [], `${where}: the second run started ${second.join(', ')}`);
}

test.after(() => {
  if (process.env.GHORC_SPAWN_TABLE) fs.writeFileSync(process.env.GHORC_SPAWN_TABLE, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
});

test('every command of hooks.json has a case', () => {
  for (const [event, groups] of Object.entries(HOOKS)) {
    for (const g of groups) {
      for (const h of g.hooks) {
        const script = /scripts\/([\w-]+)\.cjs/.exec(h.command)[1];
        assert.ok(CASES.some((c) => c[0] === event && c[1] === script), `no case for ${event} ${script}`);
      }
    }
  }
});

for (const role of Object.keys(ROLES)) {
  for (const backend of Object.keys(BACKENDS)) {
    test(`hooks start no process in the steady state: ${role} session, backend ${backend}`, () => {
      const bad = [];
      const w = world(role);
      for (const c of CASES) {
        const r = measure(c, w, { ...ROLES[role], ...BACKENDS[backend] }, `${role}/${backend}`);
        try {
          judge(r, `${c[0]} ${c[1]} ${JSON.stringify(c[2])}`, COLD_EVENTS.has(c[0]));
        } catch (e) {
          bad.push(e.message);
        }
      }
      assert.deepEqual(bad, []);
    });
  }
}

test('command-specific checks: only hc itself, at most twice, only for an hc command', () => {
  const w = world('lead', { compacted: false });
  for (const c of ALLOW) {
    const env = c[1] === 'heavy-check-guard' ? { GHORC_ROLE: 'worker', ...BACKENDS.hc } : { GHORC_ROLE: 'lead', ...BACKENDS.hc };
    const { first, second } = measure(c, w, env, 'command/hc');
    for (const l of [...first, ...second]) assert.ok(PROBE.test(l), `${c[1]}: started ${l}`);
    assert.ok(first.length <= 2 && second.length <= 2, `${c[1]}: ${first.join(', ')} / ${second.join(', ')}`);
  }
});

test('a linked worktree without a config starts no git', () => {
  const main = mk();
  const linked = mk();
  fs.mkdirSync(path.join(main, '.git', 'worktrees', 'l'), { recursive: true });
  fs.writeFileSync(path.join(main, '.git', 'worktrees', 'l', 'commondir'), '../..\n');
  fs.writeFileSync(path.join(linked, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'l')}\n`);
  const bad = [];
  const w = world('roleless', { compacted: false });
  for (const c of CASES.filter((x) => x[0] === 'PreToolUse' || x[0] === 'Stop')) {
    try {
      judge(measure(c, w, { CLAUDE_PROJECT_DIR: '' }, 'linked', linked), `${c[0]} ${c[1]}`, false);
    } catch (e) {
      bad.push(e.message);
    }
  }
  assert.deepEqual(bad, []);
});

test('a worker session without CLAUDE_PID does not walk the process tree', () => {
  const w = world('roleless');
  const env = { CLAUDE_PID: '', GHORC_ROLE: 'worker', GHORC_WORKER_UUID: UUID };
  for (const c of CASES.filter((x) => x[1] === 'context-guard' || x[1] === 'worker-status' || x[1] === 'session-start')) {
    judge(measure(c, w, env, 'worker/no-pid'), `${c[0]} ${c[1]}`, false);
  }
});
