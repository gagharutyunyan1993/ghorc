'use strict';
// Worker status (0.21.0): the status step of the worker protocol (design 6b). It writes <tmp>/workers/<uuid>.json for a session
// that is a registered worker. As a hook process (this file run by node) it handles the four rare events PermissionRequest,
// Notification, StopFailure and PreCompact and prints nothing. The same step() is called, first thing and inside its own
// try/catch, by context-guard.cjs (UserPromptSubmit, PreToolUse, Stop), session-start.cjs (SessionStart) and
// ledger.cjs end (SessionEnd), so one event is written by one process only. workers.cjs is loaded lazily and any failure
// (a missing module, a throw) leaves the session untouched.
const fs = require('node:fs');
const path = require('node:path');

if (require.main === module && process.argv.includes('--help')) {
  console.log(
    'worker-status.cjs: hook for PermissionRequest, Notification, StopFailure and PreCompact. For a session that is a registered ' +
      'worker (lookup by session id, then the pid map, then GHORC_WORKER_UUID) it writes <tmp>/workers/<uuid>.json: blocked ' +
      '(PermissionRequest, permission_prompt, elicitation_*, agent_needs_input), idle (idle_prompt, only when nothing happened for ' +
      '55 s), failed (StopFailure), a compacting note (PreCompact); an unknown notification type goes to warnings. Prints nothing, ' +
      'exits 0 always. The other worker events are written by context-guard.cjs, session-start.cjs and ledger.cjs end through step().',
  );
  process.exit(0);
}

const NOTIFICATION_WAITING = { permission_prompt: 'permission', elicitation_dialog: 'elicitation', elicitation_request: 'elicitation', agent_needs_input: 'input' };
const KNOWN_QUIET_NOTIFICATIONS = ['auth_success', 'elicitation_complete', 'elicitation_response']; // no state change, not unknown
const EDIT_TOOLS = ['Write', 'Edit', 'MultiEdit'];
const IDLE_FROM = ['working', 'blocked', 'starting']; // idle_prompt moves only these

const posInt = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const nonEmpty = (v) => (Array.isArray(v) ? v.length > 0 : Boolean(v && typeof v === 'object' && Object.keys(v).length > 0));

function samePath(a, b, cwd) {
  try {
    const { canonPath } = require('./lib/root.cjs');
    return canonPath(path.resolve(cwd || process.cwd(), a)) === canonPath(b);
  } catch {
    return path.resolve(cwd || process.cwd(), a) === path.resolve(b);
  }
}

// The A-01 chain. The process ancestry is walked only where it is worth it (SessionStart, or a session that says it is a
// worker): a PreToolUse of an ordinary session must stay one existsSync.
function find(W, C, input, env, event) {
  const sessionId = typeof input.session_id === 'string' ? input.session_id : '';
  let hit = W.lookup({ sessionId, claudePid: posInt(env.CLAUDE_PID), env });
  // F5: only a session that says it is a worker walks (GHORC_ROLE=worker or GHORC_WORKER_UUID); SessionStart of an ordinary one does not
  if (!hit && (String(env[C.ENV.role] || '').trim().toLowerCase() === 'worker' || env[C.ENV.uuid])) {
    const pid = W.claudePid({ env });
    if (pid) hit = W.lookup({ sessionId, claudePid: pid, env });
  }
  return hit || null;
}

// step(input, opts) -> { deny: <reason> } | null. opts: { event (default input.hook_event_name), env, now, workers (test seam) }.
// Only a PreToolUse of a cancelled worker can answer with a deny; every other answer is null. Never throws.
function step(input, opts = {}) {
  try {
    return run(input, opts);
  } catch {
    return null;
  }
}

function run(input, opts) {
  if (!input || typeof input !== 'object') return null;
  const C = require('./lib/hosts/contract.cjs');
  const event = opts.event || input.hook_event_name;
  if (!C.EVENTS.includes(event)) return null;
  const env = opts.env || process.env;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  // the common case, an ordinary session or a lead without workers: one directory probe and out
  if (!fs.existsSync(path.join(require('./lib/tmp.cjs').tmpDir(), C.WORKERS_DIR))) return null;
  const W = opts.workers || require('./lib/workers.cjs');
  const hit = find(W, C, input, env, event);
  if (!hit) return null;
  const { uuid, reg } = hit;
  const status = W.readStatus(uuid);
  if (status && W.ignoreEvent(status, now)) return null; // B-28: an old exited/cancelled/closed registration is not revived
  const tool = String(input.tool_name || '');
  const isSub = Boolean(input.agent_id);

  // Soft cancel (6f): every tool is denied except Write/Edit of the registered report. Subagents too: they are part of the worker.
  if (event === 'PreToolUse' && W.readStop(uuid)) {
    const fi = (input.tool_input && (input.tool_input.file_path || input.tool_input.notebook_path)) || '';
    const isReport = EDIT_TOOLS.includes(tool) && typeof fi === 'string' && fi && reg && reg.report && samePath(fi, reg.report, input.cwd);
    if (!isReport) {
      return { deny: `cancelled by the lead: write \`BLOCKED ${reg.name}: cancelled\` as the last report line and stop` };
    }
  }

  // cancelled and closed are the lead's words: a last Stop of the worker must not turn them into done or idle
  if (status && C.LEAD_STATES.includes(status.state)) return null;

  const type = String(input.notification_type || '');
  const blockedEvent =
    event === 'PermissionRequest' ||
    (event === 'Notification' && C.BLOCKED_NOTIFICATIONS.includes(type)) ||
    (event === 'PreToolUse' && C.BLOCKING_TOOLS.includes(tool));
  if (isSub && !blockedEvent) return null; // P-F13: a subagent changes the state only to blocked

  const ids = {};
  if (!isSub) {
    if (typeof input.session_id === 'string' && input.session_id) ids.session_id = input.session_id;
    if (typeof input.transcript_path === 'string' && input.transcript_path) ids.transcript = input.transcript_path;
  }
  const put = (state, extra = {}) => W.setState(uuid, state, { event, ...ids, ...extra }, now);
  const blocked = (waiting) => {
    if (status && status.state === 'blocked' && status.waiting_for === waiting) return; // keep the first blocked ts (blocked -> working rule)
    put('blocked', { detail: '', waiting_for: waiting });
  };

  switch (event) {
    case 'SessionStart': {
      if (input.source === 'compact') return null; // a compaction is not a start
      const claudePid = posInt(env.CLAUDE_PID) || W.claudePid({ env }) || null;
      const extra = { claude_pid: claudePid, waiting_for: '' };
      if (input.source === 'clear') put('idle', { ...extra, detail: 'cleared' }); // B-37
      else put('starting', { ...extra, detail: '' });
      if (claudePid && input.session_id) W.writePidMap(claudePid, { uuid, session_id: String(input.session_id) });
      return null;
    }
    case 'UserPromptSubmit':
      put('working', {
        detail: '',
        waiting_for: '',
        prompt_count: ((status && status.prompt_count) || 0) + 1,
        last_prompt_hash: W.promptHash(typeof input.prompt === 'string' ? input.prompt : ''),
        stop_hook_active: false,
      });
      return null;
    case 'PreToolUse':
      if (C.BLOCKING_TOOLS.includes(tool)) {
        blocked(tool === 'ExitPlanMode' ? 'plan' : 'question'); // B-41: plan mode waits on the owner
      } else if (!status || C.RESUME_TO_WORKING.includes(status.state)) {
        put('working', { detail: '', waiting_for: '' }); // B-40, B-25; only on a change, so a tool call costs no write
      } else if (status.detail === 'compacting') {
        put(status.state, { detail: '' });
      }
      return null;
    case 'Stop': {
      const fresh = W.freshResult(reg);
      const extra = {
        detail: '',
        waiting_for: '',
        report_line: fresh ? C.cleanText(fresh.line, C.LIMITS.lastMessage, true) : '',
        last_message: C.cleanText(typeof input.last_assistant_message === 'string' ? input.last_assistant_message : '', C.LIMITS.lastMessage),
        stop_hook_active: input.stop_hook_active === true,
      };
      put(fresh ? 'done' : nonEmpty(input.background_tasks) ? 'idle-bg' : 'idle', extra);
      return null;
    }
    case 'SessionEnd':
      put('exited', { detail: '', waiting_for: '' });
      // F3: the pid map ends with the session (a later process with the same pid must not inherit it)
      // (not on /clear: the same process starts a new session at once and finds its worker through this map)
      if (input.reason !== 'clear' && typeof W.removePidMap === 'function') W.removePidMap((status && status.claude_pid) || posInt(env.CLAUDE_PID), uuid);
      return null;
    case 'PermissionRequest':
      blocked('permission');
      return null;
    case 'Notification':
      if (C.BLOCKED_NOTIFICATIONS.includes(type)) blocked(NOTIFICATION_WAITING[type] || 'input');
      else if (C.IDLE_NOTIFICATIONS.includes(type)) {
        // idle_prompt is a net for a dialog that ended without a Stop (deny, Esc): idle only when nothing happened for 55 s
        if (status && IDLE_FROM.includes(status.state) && W.quietFor(status, now) >= C.TIMING.idlePromptQuietMs) put('idle', { detail: '', waiting_for: '' });
      } else if (type && !KNOWN_QUIET_NOTIFICATIONS.includes(type) && status) {
        const w = `unknown notification_type ${C.cleanText(type, 40, true)}`; // B-26
        const list = Array.isArray(status.warnings) ? status.warnings : [];
        if (!list.includes(w)) put(status.state, { warnings: [...list, w].slice(-C.LIMITS.warnings) });
      }
      return null;
    case 'StopFailure': {
      const kind = C.cleanText(String(input.error || input.error_type || 'unknown'), 40, true).replace(/\s+/g, '_') || 'unknown';
      put('failed', { detail: `error=${kind}`, waiting_for: '' });
      return null;
    }
    case 'PreCompact':
      if (status) put(status.state, { detail: 'compacting' });
      return null;
    default:
      return null;
  }
}

module.exports = { step };

if (require.main === module) {
  try {
    const { run: hook } = require('./lib/hook-io.cjs');
    hook((input) => {
      const C = require('./lib/hosts/contract.cjs');
      if (C.WORKER_STATUS_EVENTS.includes(input.hook_event_name)) step(input);
    }, 'worker-status');
  } catch {
    process.exit(0);
  }
}
