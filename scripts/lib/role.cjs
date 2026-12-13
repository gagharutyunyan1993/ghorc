'use strict';
// The one reader of the session role. A worker registered by worker.cjs (lib/workers.cjs) is found first (P-F18: a host that cannot
// pass env still has a worker, and a worker whose GHORC_ROLE got lost is still one); GHORC_ROLE decides when no registration is found.
// roleOf(env) is the plain env reading (trimmed and lowercased, so 'worker ', 'Worker' and 'WORKER' are all the worker role).
const roleOf = (env = process.env) => String(env.GHORC_ROLE || '').trim().toLowerCase();

// The role of the registration this session belongs to ('worker' | 'lead'), or ''. opts: { env, sessionId | session }. The lookup
// chain is workers.lookup (session id, then the claude pid map, then GHORC_WORKER_UUID); it costs one existsSync while no worker has
// ever been spawned. A missing workers.cjs or any error is "no registration".
function registeredRole(opts = {}) {
  try {
    const env = opts.env || process.env;
    const pid = Number(env.CLAUDE_PID);
    const W = require('./workers.cjs');
    const hit = W.lookup({
      sessionId: opts.sessionId || opts.session,
      mapSession: require('./hook-io.cjs').hookSession(),
      claudePid: Number.isInteger(pid) && pid > 0 ? pid : undefined,
      env,
    });
    // F3: a registration whose stored state is final (exited, cancelled, closed) no longer makes a session a worker or a lead
    const st = hit ? W.readStatus(hit.uuid) : null;
    const final = st && require('./hosts/contract.cjs').FINAL_STATES.includes(st.state);
    const r = hit && hit.reg && !final && String(hit.reg.role || '');
    return r === 'worker' || r === 'lead' ? r : '';
  } catch {
    return '';
  }
}

// role(opts?): the registration first, then the variable. A caller that has the hook's session id passes { sessionId } so the
// session link of the chain can match; without it the pid map and GHORC_WORKER_UUID still do.
const role = (opts) => registeredRole(opts) || roleOf((opts && opts.env) || process.env);

// The interlocutor role (GHORC_ROLE=interlocutor, set by the owner on a session of their own) is a worker for every hook; the one
// difference is the pane send exception of heavy-check-guard.cjs. A worker registration wins over the variable.
const NON_LEAD = ['worker', 'interlocutor'];

// Is this session a lead that may be blocked (the sticky handoff block)? Order: a registration or GHORC_ROLE=lead -> yes; worker
// or interlocutor -> never; no role -> only if the terminal proves it (lib/backend.cjs terminalIsLead: on hc the terminal name starts with
// capacity.leadNamePrefix or it has no parent; on herdr this session's agent name starts with the prefix as configured, dash included). A failed or
// timed-out lookup is "not proven": a false block on a worker is worse than a missed block. The lookup is asked only when
// the role variable does not answer. opts: { env, exec, session, leadPrefix, prefer, cwd }. Never throws.
function provenLead(opts = {}) {
  try {
    const r = role(opts);
    if (r === 'lead') return true;
    if (NON_LEAD.includes(r)) return false;
    return require('./backend.cjs').terminalIsLead(opts) === true;
  } catch {
    return false;
  }
}

module.exports = {
  role,
  roleOf,
  registeredRole,
  provenLead,
  isWorker: (opts) => NON_LEAD.includes(role(opts)),
  isInterlocutor: (opts) => role(opts) === 'interlocutor',
  isLead: (opts) => role(opts) === 'lead',
};
