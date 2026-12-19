'use strict';
// Context guard for the lead: SessionStart (compact), UserPromptSubmit, PreToolUse (any tool) and Stop.
const fs = require('node:fs');

// A profiled worker session (GHORC_ROLE=worker and GHORC_PROFILE=1) has this hook as its second layer, so a hook that cannot load
// or cannot run must refuse the call, not leave it to the first layer alone. This block depends on node: modules only, on
// purpose: it has to work when a lib file is broken. Every other session is untouched (a failure there stays a fail-open exit).
// Read like lib/role.cjs and confine.profiled() read them (trimmed, the role lower case), written out here for the same reason.
const PROFILED_ENV = String(process.env.GHORC_ROLE || '').trim().toLowerCase() === 'worker' && String(process.env.GHORC_PROFILE || '').trim() === '1';
let decisionPrinted = false;
function refuseBrokenHook(e, input) {
  if (decisionPrinted) return;
  decisionPrinted = true;
  try {
    let event = input && input.hook_event_name;
    if (!event) event = JSON.parse(fs.readFileSync(0, 'utf8')).hook_event_name; // a load failure: stdin is still unread
    if (event && event !== 'PreToolUse') process.exit(0); // the other events have no decision to refuse
  } catch {
    /* an unreadable payload: refuse, like a PreToolUse */
  }
  const message = String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 120);
  const reason = `worker profile: the ghorc hook could not run (${message}), so the call is refused; repair the plugin installation.`;
  const json = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
  try {
    fs.writeSync(1, json);
  } catch {
    process.stdout.write(json);
  }
  process.exit(0);
}
if (PROFILED_ENV) {
  process.on('uncaughtException', (e) => refuseBrokenHook(e, null)); // a throw while the file loads (a missing or broken lib)
  const write = process.stdout.write;
  process.stdout.write = function (...a) {
    decisionPrinted = true; // something was printed: an error after that must not add a second answer
    return write.apply(this, a);
  };
}
const path = require('node:path');
const { run, deny, readState, writeState } = require('./lib/hook-io.cjs');
const { load, projectRoot, optedIn } = require('./lib/config.cjs');
const { sessionRoot, canonPath } = require('./lib/root.cjs');
const tmp = require('./lib/tmp.cjs');
const cg = require('./lib/ctxguard.cjs');
const { isWorker, provenLead } = require('./lib/role.cjs');
const { matches, AGENT_START, inWorkersDir } = require('./lib/cmd.cjs');
const { unpushed, pending, originDefaultBranch } = require('./lib/unpushed.cjs');
const confine = require('./lib/confine.cjs');
const { refuse, refuseStop } = require('./lib/guard.cjs');

if (process.argv.includes('--help')) {
  console.log(
    'context-guard.cjs: hook for SessionStart (matcher compact), UserPromptSubmit, PreToolUse (every tool) and Stop; ' +
      'acts for the lead only (no agent_id, GHORC_ROLE is not worker). ' +
      'Context tokens come from the status line ctx file <tmp>/ghorc-<user>/ctx/<root hash>/ctx-<session_id>.json (see ctx.cjs). ' +
      'Stages: ctxPrepare - "update STATE"; ctxWarn (default ctxHandoff - 10000) - "prepare the handoff, take no new ' +
      'packages"; ctxHandoff - handoff mode. Handoff mode is kept by a flag file ' +
      '<tmp>/ghorc-<user>/handoff-<session_id>.json written at the first crossing of ctxHandoff. In handoff mode ' +
      'PreToolUse denies Agent/Task and Edit/Write/NotebookEdit outside handoff.statePath and handoff.handoffPath ' +
      '(Bash, Read, SendMessage, MCP tools stay allowed); with handoff.pushGuard true it also denies `herdr agent start` and `hc run ... claude` ' +
      'while a branch named in STATE in_flight is ahead of or missing on origin. Stop blocks the lead until ' +
      'handoff.statePath is newer than the flag, at most 2 times, never when stop_hook_active. STATE.md and HANDOFF.md are ' +
      'looked for at the root of the own git worktree of the session (a lead branch in a linked worktree uses that worktree, not the main checkout). ' +
      'handoff.stickyOnCompact (default false) switches on the sticky mode: any compaction (SessionStart with source ' +
      'compact) also writes the flag, the flag is cleared only when HANDOFF.md (handoff.handoffPath) has ' +
      '`status: SENT` and `old_session_id` equal to this session (token numbers never clear it), and Stop blocks once ' +
      'per turn until then (never when stop_hook_active, and a repeat block within 60 s for the session passes), with a ' +
      'reason that has no token numbers. A flag caused by a compaction denies and blocks only a session with ' +
      'GHORC_ROLE=lead, or a roleless session whose terminal proves it is a lead (hc: the terminal name starts with ' +
      'capacity.leadNamePrefix or it has no parent; herdr: the agent name starts with the prefix as configured; a failed ' +
      'or slow lookup proves nothing); GHORC_ROLE=worker never; any other session gets a reminder only; a flag from crossing ctxHandoff ' +
      'reaches every main session that is not a worker. The reminder also goes to the model through the ' +
      'additionalContext of UserPromptSubmit. Without a ctx file, or with one older than 10 minutes, and without a ' +
      'flag, it only warns (fail-open). The transcript size and unread watchdog alerts are secondary signals ' +
      '(watchdog.warnMiB); they never block. Any internal error allows the call. ' +
      'The handoff denies and Stop blocks follow guards.context.mode (off, observe, enforce; default enforce) and pass on the ' +
      'third identical try after two of them in a session; the confinement, the workers directory, the escape counters and the ' +
      'cancel of a worker ignore both. A write into <tmp>/ghorc-<user>/<session>/escape/ (Write, Edit, or a shell write ' +
      'command naming it) is denied to every session and agent. ' +
      'PreToolUse calls of a subagent (agent_id) are checked by subagent confinement when isolation.subagents is "on" ' +
      '(lib/confine.cjs; fail-closed). In a profiled worker session (GHORC_ROLE=worker and GHORC_PROFILE=1) every PreToolUse call, ' +
      'the session\'s own and its subagents\', is confined the same way whatever isolation.subagents says (texts with the prefix "worker profile: ").',
  );
  process.exit(0);
}

const MAX_STOP_BLOCKS = 2;
const STOP_BACKSTOP_MS = 60 * 1000; // sticky mode: a repeat Stop block within this time for the session passes
const REMIND_EVERY_MS = 5 * 60 * 1000; // PreToolUse: the same stage is repeated at most this often
const STALE_WARN_EVERY_MS = 30 * 60 * 1000;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit']);
const AGENT_TOOLS = new Set(['Agent', 'Task']);
const WORKER_LINE = 'Reminder: this session was compacted, so token numbers are unreliable. Finish the task, write the report and stop.';
const NEUTRAL_LINE = 'Reminder: this session was compacted, so token numbers are unreliable.';

const kTokens = (n) => (typeof n === 'number' ? `${Math.floor(n / 1000)}K` : '?K');
const mib = (input) => {
  try {
    return input.transcript_path ? fs.statSync(input.transcript_path).size / 1048576 : null;
  } catch {
    return null;
  }
};
const samePath = (a, b) => canonPath(a) === canonPath(b); // one spelling: links and 8.3 short names resolved

function out(obj) {
  process.stdout.write(JSON.stringify(obj));
}
function context(event, lines) {
  if (lines.length) out({ hookSpecificOutput: { hookEventName: event, additionalContext: lines.join('\n') } });
}

// handoff.pushGuard: in handoff mode `herdr agent start` is denied while a branch named in STATE `in_flight` is ahead of
// or missing on origin. Returns { deny } or { note } (STATE names no branch: nothing could be checked, say so), else null.
// Fail-open: no git, no origin remote, a fetch refspec that does not cover the branch, not a herdr agent start. The
// default branch is never required.
function pushGuardCheck(input, cwd, statePath) {
  try {
    const command = input.tool_input && input.tool_input.command;
    if (typeof command !== 'string') return null;
    if (!matches(command, AGENT_START, { powershell: input.tool_name === 'PowerShell' })) return null;
    const branches = cg.inFlightBranches(statePath);
    if (!branches || !branches.length) {
      return {
        note:
          'handoff.pushGuard is on, but STATE in_flight names no `branch: <name>` field, so no branch was checked: push the ' +
          'in-flight branches yourself (never main or a foreign branch) and check them with node scripts/unpushed.cjs --branches <list>.',
      };
    }
    const base = originDefaultBranch(cwd);
    const wanted = branches.filter((b) => b !== base);
    if (!wanted.length) return null;
    const { error, rows } = unpushed(cwd, wanted);
    if (error) return null;
    const list = pending(rows);
    if (!list.length) return null;
    return {
      deny:
        `handoff.pushGuard: push the in-flight branches before launching the candidate (${list.map((r) => r.branch).join(', ')} ` +
        'not on origin): git push origin <branch> for each, never main or a foreign branch, then check with ' +
        'node scripts/unpushed.cjs --branches <list>.',
    };
  } catch {
    return null;
  }
}

// hook-io's run() swallows an error of the callback (fail open); in a profiled worker session that error is a refusal instead
const refusing = (fn) => {
  if (!PROFILED_ENV) return fn;
  return (input) => {
    try {
      fn(input);
    } catch (e) {
      refuseBrokenHook(e, input);
    }
  };
};

// The status step of a registered worker (0.21.0, design 6b). It is the first statement of the callback so that no early return
// below (subagent, confinement, worker, opt-in) skips it, it has its own try/catch and loads lib/workers.cjs lazily, so a broken
// or missing module never breaks this hook. The only answer it can give is the deny of a cancelled worker's tool call.
function workerStatus(input) {
  try {
    return require('./worker-status.cjs').step(input);
  } catch {
    return null;
  }
}

const WORKERS_WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];

// The escape counters of lib/guard.cjs live in <tmp>/ghorc-<user>/<session>/escape/: a session that writes one forges its own
// escape, so no session and no agent writes there (the hooks write it with node:fs, not with a tool). A Write/Edit path is
// compared in its canonical spelling; a shell command is read as text (a write verb or redirection, then a path into the
// directory), so, like any text pattern, it can be written around.
function writesEscapeCounter(input, cwd) {
  const ti = input.tool_input || {};
  if (WORKERS_WRITE_TOOLS.includes(input.tool_name)) {
    const target = ti.file_path || ti.notebook_path;
    if (typeof target !== 'string' || !target) return false;
    const rel = path.relative(canonPath(tmp.tmpDir()), canonPath(path.resolve(cwd, target)));
    const parts = rel.split(path.sep);
    return !path.isAbsolute(rel) && parts[0] !== '..' && parts.length > 1 && parts[1].toLowerCase() === 'escape';
  }
  if ((input.tool_name !== 'Bash' && input.tool_name !== 'PowerShell') || typeof ti.command !== 'string') return false;
  const base = path.basename(tmp.tmpDir()).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const write = String.raw`(?:\d*>>?\s*|\btee\b(?:\s+-\w+)*\s+|\b(?:cp|mv|rm|touch|ln|install|truncate|dd|Set-Content|Add-Content|Out-File|Clear-Content|Remove-Item|Copy-Item|Move-Item|New-Item)\b[^|;&\n]*?)`;
  const dir = String.raw`(?:${base}|\$\{?(?:env:)?GHORC_TMP\}?["']?)[\\/]+[^\\/\s"'|;&]+[\\/]+escape(?![\w.-])`;
  return new RegExp(`${write}["']?[^\\s"'|;&]*?${dir}`, 'i').test(ti.command);
}

run(refusing((input) => {
  const status = workerStatus(input);
  if (status && status.deny) return deny(status.deny); // the one JSON of this call
  if (process.env.GHORC_TEST_GUARD_THROW === '1') throw new Error('GHORC_TEST_GUARD_THROW is set'); // test seam
  // F6: a subagent or a worker never writes into <tmp>/workers/ (status, registration, stop files are the lead's and the hooks').
  // The path is tested first, so the role lookup is paid only by a write that already points there.
  if (input.hook_event_name === 'PreToolUse' && WORKERS_WRITE_TOOLS.includes(input.tool_name)) {
    const ti = input.tool_input || {};
    const target = ti.file_path || ti.notebook_path;
    if (typeof target === 'string' && inWorkersDir(target) && (input.agent_id || isWorker({ sessionId: input.session_id }))) {
      return deny('ghorc: the worker status directory (<tmp>/workers/) is written by the hooks and by worker.cjs only. Write your report to the report path from the brief instead.');
    }
  }
  if (input.hook_event_name === 'PreToolUse' && writesEscapeCounter(input, input.cwd || process.cwd())) {
    return deny('ghorc: the escape counters (<tmp>/<session>/escape/) are written by the hooks only.'); // hard: no mode, no escape
  }
  if (input.agent_id) {
    // guardWatched: a confined call is judged in a worker thread and refused when the decision is not ready 3 s after this process
    // started (T-B9); a call that is not confined (no key, no record) costs no worker
    if (input.hook_event_name === 'PreToolUse') confine.guardWatched(input);
    return;
  }
  // a profiled worker session (GHORC_ROLE=worker, GHORC_PROFILE=1): its own PreToolUse calls are confined too
  if (input.hook_event_name === 'PreToolUse' && confine.profiled() && confine.guardWatched(input)) return;
  const worker = isWorker(); // a non-lead session: reminder only, never a deny or a block
  const sid = input.session_id;
  const event = input.hook_event_name;
  if (!sid || !['UserPromptSubmit', 'PreToolUse', 'Stop', 'SessionStart'].includes(event)) return;
  if (worker && event !== 'SessionStart' && !cg.readFlag(sid)) return; // a worker without a flag costs one file read

  const cwd = input.cwd || process.cwd();
  if (!optedIn(cwd)) return; // a project without .claude/ghorc.json never opted in
  const cfg = load(cwd);
  const hand = cfg.handoff || {};
  // handoff.stickyOnCompact (default false). Off: the behaviour of v0.7.0 (no compaction flag, Stop blocks at most 2
  // times and lets go once STATE is newer than the flag). On: the sticky mode described in --help.
  const sticky = hand.stickyOnCompact === true;
  if (worker && !sticky) return;
  // A lead that may be blocked: GHORC_ROLE=lead, or (no role at all) a terminal that proves it. Asked lazily, once, and only
  // where the answer matters; the role variable is read before any lookup. See lib/role.cjs.
  let leadAnswer = null;
  const isLead = () => {
    if (leadAnswer === null) {
      leadAnswer = provenLead({
        session: sid,
        leadPrefix: (cfg.capacity || {}).leadNamePrefix,
        prefer: (cfg.backend || {}).prefer,
        cwd,
      });
    }
    return leadAnswer;
  };
  const root = projectRoot(cwd); // the ctx files and watchdog alerts live under the project root
  const own = sessionRoot(cwd); // STATE.md and HANDOFF.md live at the root of the session's own worktree
  const th = cg.thresholds(cfg);
  const now = Date.now();
  const statePath = path.resolve(own, hand.statePath || 'STATE.md');
  const handoffPath = path.resolve(own, hand.handoffPath || 'HANDOFF.md');
  const stateName = path.basename(statePath);
  const handoffName = path.basename(handoffPath);

  if (event === 'SessionStart') {
    if (!sticky || input.source !== 'compact' || cg.handoffSentBy(handoffPath, sid)) return;
    const lead = !worker && isLead();
    const flag = cg.markCompacted(sid, now, lead);
    const enforced = !worker && (lead || Boolean(flag.crossed));
    return context('SessionStart', [
      enforced
        ? 'This session was compacted, so token numbers are unreliable and the handoff is due: run ghorc:handoff ' +
          `(update ${stateName} and ${handoffName}, hand the shift over).`
        : worker
          ? WORKER_LINE
          : NEUTRAL_LINE,
    ]);
  }

  // The sticky flag: written at the first crossing of ctxHandoff or (sticky mode) by a compaction; in sticky mode it is
  // cleared only by HANDOFF.md `status: SENT` with this session as old_session_id. Token numbers never clear it.
  let flag = cg.readFlag(sid);
  if (!sticky && flag && cg.compactOnly(flag)) flag = null; // left by a run with the key on: with the key off it is no flag (0.7.0)
  if (sticky && flag && cg.handoffSentBy(handoffPath, sid)) {
    cg.deleteFlag(sid);
    flag = null;
  }
  const compacted = sticky && Boolean(flag && flag.compacted);

  // Reminder only: a worker, or a roleless session whose flag came from a compaction alone (a flag from a compaction
  // denies and blocks a session with GHORC_ROLE=lead only). A roleless session that then crosses ctxHandoff gets the
  // v0.7.0 behaviour of the crossing. A worker gets the reminder and nothing else; a roleless session gets the reminder
  // in addition to the stage lines and watchdog alerts of an unflagged session.
  let ctx = null;
  const readCtx = () => ctx || (ctx = cg.readCtx(root, sid, now));
  let reminder = null;
  if (sticky && flag && (worker || cg.compactOnly(flag)) && !isLead()) {
    let reminderOnly = true;
    if (!worker) {
      const c = readCtx();
      if (c.found && c.ageMs <= cg.STALE_MS && c.tokens !== null && c.tokens >= th.handoff) {
        flag = cg.writeFlag(sid, { ...flag, tokens: c.tokens, crossed: true });
        reminderOnly = false;
      }
    }
    if (reminderOnly) {
      reminder = worker ? WORKER_LINE : NEUTRAL_LINE;
      if (worker) {
        if (event === 'UserPromptSubmit') return context('UserPromptSubmit', [reminder]);
        if (event === 'Stop' && !input.stop_hook_active) return out({ systemMessage: reminder });
        return;
      }
    }
  }

  ctx = readCtx();
  const fresh = ctx.found && ctx.ageMs <= cg.STALE_MS && ctx.tokens !== null;
  if (!flag && fresh && ctx.tokens >= th.handoff && !(sticky && cg.handoffSentBy(handoffPath, sid))) {
    flag = cg.writeFlag(sid, sticky ? { ts: now, tokens: ctx.tokens, crossed: true } : { ts: now, tokens: ctx.tokens, stopBlocks: 0 });
  }
  const tokens = flag ? Math.max(flag.tokens || 0, fresh ? ctx.tokens : 0) : ctx.tokens; // for messages
  const stage = flag && !reminder ? 'drain' : fresh ? cg.stageOf(ctx.tokens, th) : 'unknown';
  const size = mib(input);
  const warnMiB = Number((cfg.watchdog || {}).warnMiB) || 100;
  const big = size !== null && size >= warnMiB;
  const sizeText = size === null ? '' : ` / file ${Math.round(size)} MB`;
  // after a compaction the numbers describe the new, shorter context: never quote them
  const where = compacted ? 'context compacted' : `context ${kTokens(tokens)}${sizeText}`;
  const denyWhere = compacted ? 'context compacted' : `context ${kTokens(tokens)}`;

  const stageLine = () => {
    if (stage === 'drain') {
      return (
        (compacted
          ? 'Handoff due: the context was compacted, so token numbers are unreliable. Run ghorc:handoff. '
          : `Handoff threshold (${where}): run ghorc:handoff. `) +
        `Handoff mode: no new agents, edits only to ${stateName} and ${handoffName}.`
      );
    }
    if (stage === 'warn') return `Context ${kTokens(ctx.tokens)}${sizeText}: prepare the handoff now (update STATE), take no new packages.`;
    if (stage === 'prepare' || big) return `Context ${kTokens(ctx.tokens)}${sizeText}: update STATE.`;
    return null;
  };

  if (event === 'UserPromptSubmit') {
    // additionalContext reaches the model (a Stop systemMessage reaches only the user), so the reminder lives here
    const lines = reminder ? [reminder] : [];
    const l = stageLine();
    if (l) lines.push(l);
    else if (stage === 'unknown') {
      const st = readState(sid, 'ctxguard.json');
      if (!(now - (st.staleWarnAt || 0) < STALE_WARN_EVERY_MS)) {
        const why = ctx.bad
          ? 'the ctx file was found, bad JSON (is the status line writing it?)'
          : ctx.found
            ? `the ctx file is ${Math.round(ctx.ageMs / 60000)} min old or empty`
            : 'no ctx file (is the ghorc status line set up?)';
        lines.push(`Context guard inactive: ${why}.`);
        writeState(sid, 'ctxguard.json', { ...st, staleWarnAt: now });
      }
    }
    const { lines: alerts, ends } = tmp.unreadAlerts(root, sid);
    if (alerts.length) {
      const n = Math.min(5, alerts.length);
      lines.push(`watchdog: ${alerts.length} unread alert(s):`, ...alerts.slice(0, n).map((a) => `  ${a.slice(0, 160)}`));
      tmp.markAlertsRead(root, sid, ends[n - 1]);
    }
    return context('UserPromptSubmit', lines);
  }

  if (event === 'PreToolUse') {
    const tool = String(input.tool_name || '');
    if (stage === 'drain') {
      // soft: true = refused (the decision is printed)
      const stop = (rule, reason) => refuse(input, { guard: 'context', rule, cfg, reason });
      if (AGENT_TOOLS.has(tool)) {
        const why =
          `Handoff mode (${denyWhere}): no new agents. Resume a running agent with SendMessage, ` +
          'or hand the shift over: ghorc:handoff, then /clear.';
        if (stop('handoff-agent', why)) return;
      }
      if (EDIT_TOOLS.has(tool)) {
        const ti = input.tool_input || {};
        const given = ti.file_path || ti.notebook_path;
        const abs = typeof given === 'string' && given ? path.resolve(cwd, given) : null;
        if (!abs || !(samePath(abs, statePath) || samePath(abs, handoffPath))) {
          stop(
            'handoff-edit',
            `Handoff mode (${denyWhere}): only ${stateName} and ${handoffName} ` +
              'may be edited; hand the work to the next shift (ghorc:handoff).',
          );
        }
        return;
      }
      if ((tool === 'Bash' || tool === 'PowerShell') && hand.pushGuard === true) {
        const g = pushGuardCheck(input, cwd, statePath);
        if (g && g.deny && stop('push-guard', g.deny)) return;
        if (g && g.note) return context('PreToolUse', [g.note]);
      }
    }
    // reminders: at once on a stage change, then at most every 5 minutes; unread alerts at the same pace
    const st = readState(sid, 'ctxguard.json');
    const lines = [];
    const l = stageLine();
    const changed = st.stage !== stage;
    if (l && (changed || now - (st.remindAt || 0) >= REMIND_EVERY_MS)) lines.push(l);
    let alertsAt = st.alertsAt || 0;
    if (now - alertsAt >= REMIND_EVERY_MS) {
      const { lines: alerts, ends } = tmp.unreadAlerts(root, sid);
      if (alerts.length) {
        const n = Math.min(3, alerts.length);
        lines.push(`watchdog: ${alerts.length} unread alert(s):`, ...alerts.slice(0, n).map((a) => `  ${a.slice(0, 160)}`));
        tmp.markAlertsRead(root, sid, ends[n - 1]);
        alertsAt = now;
      }
    }
    if (changed || lines.length) writeState(sid, 'ctxguard.json', { ...st, stage, remindAt: l && lines.includes(l) ? now : st.remindAt || 0, alertsAt });
    return context('PreToolUse', lines);
  }

  // Stop
  if (reminder) return input.stop_hook_active ? undefined : out({ systemMessage: reminder });
  if (!flag) return;

  if (sticky && isLead()) {
    // Blocked once per turn until HANDOFF.md says SENT for this session (which also removed the flag above). Never on
    // the second pass of a turn (stop_hook_active). Backstop: stop_hook_active may be missing, so a repeat block within
    // 60 s for the session passes. No token numbers in the reason.
    if (input.stop_hook_active) return;
    const st = readState(sid, 'ctxguard.json');
    if (now - (st.stopBlockAt || 0) < STOP_BACKSTOP_MS) return;
    writeState(sid, 'ctxguard.json', { ...st, stopBlockAt: now });
    return refuseStop(input, {
      guard: 'context',
      rule: 'handoff-stop',
      cfg,
      reason:
        `Handoff is due${compacted ? ' (the context was compacted, so token numbers are unreliable)' : ''}. Before stopping, ` +
        `update ${stateName} and ${handoffName} with the in-flight work and open owner messages: ghorc:handoff. ` +
        `The block lifts when the header of ${handoffName} has the lines \`status: SENT\` and \`old_session_id: ${sid}\` ` +
        '(exactly these, plain text). Then stop; the owner runs /clear.',
    });
  }

  // v0.7.0
  if (cg.handoffSentBy(handoffPath, sid)) return; // status SENT of this session: the old lead must go idle, say nothing
  let stateMtime = null;
  try {
    stateMtime = fs.statSync(statePath).mtimeMs;
  } catch {
    /* no state file yet */
  }
  if (stateMtime !== null && stateMtime > flag.ts) {
    return out({ systemMessage: `${stateName} is up to date (context ${kTokens(tokens)}): hand over now with /clear and let the new session read it.` });
  }
  if (input.stop_hook_active) return; // loop protection: this turn was already blocked once
  if ((flag.stopBlocks || 0) >= MAX_STOP_BLOCKS) {
    return out({ systemMessage: `the lead did not hand over the shift: context ${kTokens(tokens)}` });
  }
  cg.writeFlag(sid, { ...flag, stopBlocks: (flag.stopBlocks || 0) + 1 });
  refuseStop(input, {
    guard: 'context',
    rule: 'handoff-stop',
    cfg,
    reason:
      `Handoff threshold reached (context ${kTokens(tokens)}). Before stopping, update ${stateName} ` +
      `(and ${handoffName}) with the in-flight work and open owner messages: ghorc:handoff. Then stop; the owner runs /clear.`,
  });
}), 'context-guard');
