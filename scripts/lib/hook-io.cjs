'use strict';
// Shared hook helpers: reading stdin, the deny decision, per-session state in tmpdir.
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, atomicWrite, appendCapped } = require('./tmp.cjs');

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function parseInput(raw) {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

// Set by run(fn, hookName): who is denying, for the denial log.
let denyCtx = null;
const DENIAL_CAP = 1024 * 1024;

// Appends "<iso time> <session8> <hook> <reason>" to <tmp>/denials.log. Never throws.
function logDenial(sessionId, hook, reason) {
  try {
    const sid8 = safeId(sessionId).slice(0, 8);
    const text = String(reason).replace(/\s+/g, ' ').slice(0, 300);
    // only into a private tmp dir, never through a link (appendCapped); the file is kept under 1 MiB
    appendCapped('denials.log', `${new Date().toISOString()} ${sid8} ${hook} ${text}`, DENIAL_CAP);
  } catch {
    /* the log is optional */
  }
}

// The only output a hook may write to stdout is the decision JSON.
// opts.log: the text the denial log stores instead of the reason, for a reason that quotes the text it complains about.
function deny(reason, opts) {
  if (denyCtx) logDenial(denyCtx.sid, denyCtx.hook, opts && typeof opts.log === 'string' ? opts.log : reason);
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    }),
  );
}

// The stop decision of a Stop or SubagentStop hook: the agent goes on working with `reason` as its next instruction.
// Unlike deny() it is not written to the denial log: the reason may quote the text it complains about.
function block(reason) {
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
}

function safeId(s) {
  return String(s || 'nosession').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80);
}

function stateDir(sessionId) {
  return path.join(tmpDir(), safeId(sessionId));
}

function readState(sessionId, name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir(sessionId), name), 'utf8'));
  } catch {
    return {};
  }
}

function writeState(sessionId, name, data) {
  try {
    const dir = stateDir(sessionId);
    fs.mkdirSync(dir, { recursive: true });
    atomicWrite(path.join(dir, name), JSON.stringify(data));
  } catch {
    /* state is optional */
  }
}

// GHORC_HOOK_DUMP=<file>: appends the raw hook stdin JSON (one line per call). Off by default.
function dumpPayload(raw) {
  try {
    const f = process.env.GHORC_HOOK_DUMP;
    if (f && raw && raw.trim()) fs.appendFileSync(f, raw.replace(/\r?\n/g, ' ').trim() + '\n');
  } catch {
    /* the dump is optional */
  }
}

// The session of the hook this process runs ('' outside a hook): the proof a worker's pid map is judged by (workers.lookup).
let session = '';
const hookSession = () => session;

// Wrapper: any failure exits 0 silently (allow).
function run(fn, hookName) {
  try {
    const raw = readStdin();
    dumpPayload(raw);
    const input = parseInput(raw);
    if (input) {
      session = typeof input.session_id === 'string' ? input.session_id : '';
      if (hookName) denyCtx = { sid: input.session_id, hook: hookName };
      fn(input);
    }
  } catch {
    /* fail open */
  }
  process.exit(0);
}

module.exports = { readStdin, parseInput, deny, block, logDenial, safeId, stateDir, readState, writeState, run, hookSession };
