'use strict';
// Guard modes and the escape (1.1.7). A refusal of a guard is either hard or soft.
//   hard: money and paid calls, secrets, force-push and pushing to main, a worker changing hooks or settings. The guard calls
//         hook-io deny() itself (or passes hard: true here); no mode and no escape touches it.
//   soft: everything else. guards.<name>.mode in .claude/ghorc.json: off (nothing), observe (a would-deny line in the denial
//         log, the call passes), enforce. In enforce, after ESCAPE_AFTER denials of the same attempt by the same guard in one
//         session the next identical attempt passes, with an escape line in the denial log.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { deny, block, logDenial, safeId, stateDir } = require('./hook-io.cjs');
const tmp = require('./tmp.cjs');

const MODES = ['off', 'observe', 'enforce'];
const ESCAPE_AFTER = 2;
// The guards that existed before modes, by mode name -> the name in the denial log. Without a config value they enforce; a
// guard that is not in this list is new and starts in observe.
const LEGACY = {
  agent: 'agent-guard',
  capacity: 'capacity-guard',
  ciRetry: 'ci-retry-guard',
  comment: 'comment-guard',
  context: 'context-guard',
  git: 'git-guard',
  heavyCheck: 'heavy-check-guard',
  read: 'read-guard',
  reportCheck: 'report-check',
  tabs: 'tabs-guard',
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const known = (name) => Object.prototype.hasOwnProperty.call(LEGACY, name);
const hookName = (name) => (known(name) ? LEGACY[name] : name);

function modeOf(cfg, name) {
  const g = isObj(cfg) && isObj(cfg.guards) ? cfg.guards[name] : undefined;
  if (isObj(g) && MODES.includes(g.mode)) return g.mode;
  return known(name) ? 'enforce' : 'observe';
}

// What makes two attempts identical: the tool, the agent that calls it and what it is asked to do. A shell call is its command
// (the description the model writes next to it changes from try to try); any other tool is its input without `description`.
// `key` replaces that for a refusal with no tool call (a Stop block).
function digestOf(input, key) {
  const ti = isObj(input.tool_input) ? input.tool_input : {};
  let what = key;
  if (what === undefined) {
    if (typeof ti.command === 'string') what = ti.command.trim();
    else {
      const { description, ...rest } = ti;
      what = rest;
    }
  }
  const parts = [input.tool_name || input.hook_event_name || '', input.agent_id || '', what];
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

// One byte per denial, appended: parallel hooks cannot lose each other's count by rewriting a file. The count lives under
// <tmp>/ghorc-<user>/<session>/escape/. A count that cannot be read or written is 0, so the refusal stands.
const counterFile = (sid, name, digest) => path.join(stateDir(sid), 'escape', `${safeId(name)}-${digest}`);

function denialsSoFar(file) {
  try {
    const st = fs.lstatSync(file);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function countDenial(file) {
  try {
    if (!tmp.privateReady(tmp.tmpDir())) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (tmp.plainOrMissing(file)) fs.appendFileSync(file, '.');
  } catch {
    /* without a count there is no escape */
  }
}

// The verdict on one broken rule -> 'deny' | 'off' | 'observe' | 'escape' (the last three let the call pass).
// o: { guard, rule, cfg, hard, key, reason, log }. `log` replaces the reason in the log line, for a reason that quotes text.
function judge(input, o) {
  if (o.hard) return 'deny';
  const mode = modeOf(o.cfg, o.guard);
  if (mode === 'off') return 'off';
  const sid = typeof input.session_id === 'string' ? input.session_id : '';
  const digest = digestOf(input, o.key);
  if (mode === 'observe') {
    logDenial(sid, hookName(o.guard), `would-deny rule=${o.rule} digest=${digest} ${typeof o.log === 'string' ? o.log : o.reason}`);
    return 'observe';
  }
  if (!sid) return 'deny';
  const file = counterFile(sid, o.guard, digest);
  if (denialsSoFar(file) >= ESCAPE_AFTER) {
    logDenial(sid, hookName(o.guard), `escape session=${safeId(sid)} rule=${o.rule} digest=${digest}`);
    return 'escape';
  }
  countDenial(file);
  return 'deny';
}

// PreToolUse: true when the call was refused (the decision is printed); false lets the caller go on as for an allowed call.
function refuse(input, o) {
  if (judge(input, o) !== 'deny') return false;
  deny(o.reason, typeof o.log === 'string' ? { log: o.log } : undefined);
  return true;
}

// The same for a Stop hook.
function refuseStop(input, o) {
  if (judge(input, { key: o.rule, ...o }) !== 'deny') return false;
  block(o.reason);
  return true;
}

module.exports = { MODES, ESCAPE_AFTER, LEGACY, modeOf, digestOf, judge, refuse, refuseStop };
