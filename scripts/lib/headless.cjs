'use strict';
// Headless sessions of the unattended runner. `runSession` starts one `claude -p` session, streams its stream-json output line
// by line into <logBase>.jsonl (stderr into <logBase>.err) without holding the output in memory, keeps only the few fields the
// runner decides on, and kills the process tree at a timeout. `classify` decides, by code and from those fields only, how the
// session ended; a session that did not end cleanly is never `ok`. `runCommand` runs the project's fast check.
// Never rejects: every failure is a field of the answer.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const profile = require('./profile.cjs');

const CLASSES = ['ok', 'limit', 'api', 'timeout', 'turns', 'budget', 'schema', 'error'];

const MAX_LINE_BYTES = 32 * 1024 * 1024; // one stream line; a longer one is dropped and counted as noise
const MAX_READS = 5000; // Read calls kept; dropping some can only lower the coverage a reviewer shows
const MAX_TOOL_USES = 100000; // tool names kept; past this one marker is added, a name no tool list allows
const TOOL_NAME_CHARS = 200;
const TOOL_USES_CUT = '(more tool_use blocks than are listed)';
const GRACE_MS = 3000; // a grandchild may hold the pipes open after the process ended or was killed
const TAIL_LINES = 60;
const TAIL_LINE_CHARS = 4000;
const RESET_MARGIN_S = 120;
const WINDOW_MS = 8 * 24 * 3600 * 1000;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const positive = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0;

// A log file written with synchronous appends as the chunks arrive. A failing write ends the logging of that file and nothing
// else: the log is for the owner, the verdict never depends on it.
function openLog(file) {
  const fd = fs.openSync(file, 'w');
  let open = true;
  let closed = false;
  return {
    write(chunk) {
      if (!open) return;
      try {
        fs.writeSync(fd, chunk);
      } catch {
        open = false;
      }
    },
    close() {
      open = false;
      if (closed) return;
      closed = true;
      try {
        fs.closeSync(fd);
      } catch {
        /* closed */
      }
    },
  };
}

// Starts a process and streams its output to the callbacks. Resolves { code, signal, timedOut, spawnError } after the process
// ended and its pipes closed (or after the grace period when a grandchild holds them), never rejects.
//   o: file, args, shell, cwd, env, timeoutMs, onOut(Buffer), onErr(Buffer)
function launch(o) {
  return new Promise((resolve) => {
    let done = false;
    let timedOut = false;
    let exited = null;
    let child;
    let timer;
    let grace;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      process.removeListener('exit', onProcessExit);
      resolve({ code: null, signal: null, spawnError: null, ...r, timedOut });
    };
    const onProcessExit = () => {
      if (!done && child && child.pid) profile.killTree(child);
    };
    try {
      child = spawn(o.file, o.args || [], {
        cwd: o.cwd,
        env: o.env,
        shell: o.shell === true,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      finish({ spawnError: e.message });
      return;
    }
    process.on('exit', onProcessExit);
    child.stdout.on('data', (d) => o.onOut && o.onOut(d));
    child.stderr.on('data', (d) => o.onErr && o.onErr(d));
    child.stdout.on('error', () => {});
    child.stderr.on('error', () => {});
    // A spawn failure (no such program, a bad cwd) has no pid; an error after a start (a failed kill) is not a spawn error.
    child.on('error', (e) => {
      if (!child.pid) finish({ spawnError: e.message });
    });
    child.on('exit', (code, signal) => {
      exited = { code, signal };
      // the pipes normally close with the process; a grandchild that holds them must not hold this answer
      clearTimeout(grace);
      grace = setTimeout(() => {
        if (child.pid) profile.killTree(child);
        for (const s of [child.stdout, child.stderr]) {
          try {
            s.destroy();
          } catch {
            /* gone */
          }
        }
        finish(exited);
      }, GRACE_MS);
    });
    child.on('close', (code, signal) => finish(exited || { code, signal }));
    timer = setTimeout(() => {
      timedOut = true;
      profile.killTree(child);
      clearTimeout(grace);
      grace = setTimeout(() => finish(exited || {}), GRACE_MS);
    }, Math.min(o.timeoutMs, 2 ** 31 - 1));
  });
}

// What a session keeps from the stream: the init event, every distinct rate_limit_event info, the error fields of assistant
// events, their model ids, the Read calls with the is_error of their results, the last result event and how many there were,
// whether an assistant event arrived at all, the name of every tool_use block in order; a line that is not a JSON object is noise.
function newSession() {
  return {
    code: null,
    signal: null,
    timedOut: false,
    spawnError: null,
    init: null,
    result: null,
    rateLimits: [],
    apiErrors: [],
    reads: [],
    models: [],
    noise: 0,
    assistantSeen: false,
    resultCount: 0,
    toolUses: [],
  };
}

function makeReader(s, maxLine) {
  const seenLimits = new Set();
  const seenErrors = new Set();
  const readById = new Map();
  const pick = (ev, key) => (ev[key] !== undefined ? ev[key] : isObj(ev.message) ? ev.message[key] : undefined);

  function event(ev) {
    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init' && !s.init) s.init = ev;
        return;
      case 'rate_limit_event': {
        const info = ev.rate_limit_info;
        if (!isObj(info)) return;
        const key = JSON.stringify(info);
        if (!seenLimits.has(key)) {
          seenLimits.add(key);
          s.rateLimits.push(info);
        }
        return;
      }
      case 'assistant': {
        s.assistantSeen = true;
        const msg = isObj(ev.message) ? ev.message : {};
        if (typeof msg.model === 'string' && msg.model && !s.models.includes(msg.model)) s.models.push(msg.model);
        const entry = {};
        for (const k of ['error', 'api_error', 'api_error_status']) {
          const v = pick(ev, k);
          if (v !== undefined && v !== null) entry[k] = v;
        }
        const params = pick(ev, 'api_error_params');
        if (isObj(params) && isObj(params.rate_limit_info)) entry.rate_limit_info = params.rate_limit_info;
        if (Object.keys(entry).length) {
          const key = JSON.stringify(entry);
          if (!seenErrors.has(key)) {
            seenErrors.add(key);
            s.apiErrors.push(entry);
          }
        }
        for (const c of Array.isArray(msg.content) ? msg.content : []) {
          if (isObj(c) && c.type === 'tool_use') {
            if (s.toolUses.length < MAX_TOOL_USES) s.toolUses.push(typeof c.name === 'string' ? c.name.slice(0, TOOL_NAME_CHARS) : '');
            else if (s.toolUses[s.toolUses.length - 1] !== TOOL_USES_CUT) s.toolUses.push(TOOL_USES_CUT);
          }
          if (isObj(c) && c.type === 'tool_use' && c.name === 'Read' && typeof c.id === 'string' && s.reads.length < MAX_READS) {
            const r = { id: c.id, input: isObj(c.input) ? c.input : {}, isError: null };
            s.reads.push(r);
            readById.set(c.id, r);
          }
        }
        return;
      }
      case 'user': {
        const msg = isObj(ev.message) ? ev.message : {};
        for (const c of Array.isArray(msg.content) ? msg.content : []) {
          if (isObj(c) && c.type === 'tool_result' && readById.has(c.tool_use_id)) readById.get(c.tool_use_id).isError = c.is_error === true;
        }
        return;
      }
      case 'result':
        s.result = ev;
        s.resultCount += 1;
        return;
      default:
    }
  }

  function handle(raw) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line.trim()) return;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      s.noise += 1;
      return;
    }
    if (!isObj(ev)) {
      s.noise += 1;
      return;
    }
    event(ev);
  }

  const decoder = new StringDecoder('utf8');
  let pending = '';
  let skipping = false; // inside a line longer than maxLine: dropped up to its newline
  function feed(text) {
    let start = 0;
    for (;;) {
      const nl = text.indexOf('\n', start);
      if (nl < 0) break;
      if (skipping) skipping = false;
      else {
        const line = pending + text.slice(start, nl);
        if (line.length > maxLine) s.noise += 1; // a long line that arrives whole, with its newline, is dropped like one that arrives in pieces
        else handle(line);
      }
      pending = '';
      start = nl + 1;
    }
    if (!skipping) {
      pending += text.slice(start);
      if (pending.length > maxLine) {
        s.noise += 1;
        pending = '';
        skipping = true;
      }
    }
  }
  return {
    push: (chunk) => feed(decoder.write(chunk)),
    end() {
      feed(decoder.end());
      if (!skipping && pending) handle(pending);
      pending = '';
    },
  };
}

// runSession({ argv, args, cwd, env, timeoutMs, logBase, maxLineBytes }) -> Promise<session>
//   argv: the claude program and its leading words (profile.findClaude().argv); args: the words after them
//   session: { code, signal, timedOut, spawnError, init, result, rateLimits, apiErrors, reads, models, noise, assistantSeen,
//              resultCount, toolUses }
//     code / signal: how the process ended (null when it did not start or was killed by a signal / by the timer)
//     timedOut: the runner's timer killed it; spawnError: the message when it could not be started, else null
//     init: the system/init event (first one) or null; result: the last result event or null
//     rateLimits: the distinct rate_limit_info objects of rate_limit_event lines
//     apiErrors: [{ error, api_error, api_error_status, rate_limit_info }] of assistant events (only the keys present)
//     reads: [{ id, input, isError }] of assistant Read tool_use blocks; isError is false / true once the matching
//            tool_result arrived, null while no result did
//     models: the distinct assistant message.model values; noise: lines that were not a JSON object
//     assistantSeen: at least one assistant event arrived; resultCount: how many result events arrived (result is the last);
//     toolUses: the name of every assistant tool_use block, in order (names cut at 200 characters)
async function runSession(o) {
  const opts = o || {};
  const s = newSession();
  const argv = Array.isArray(opts.argv) ? opts.argv : [];
  if (!argv.length || typeof argv[0] !== 'string' || !argv[0]) {
    s.spawnError = 'no program to start (argv is empty)';
    return s;
  }
  if (!positive(opts.timeoutMs)) {
    s.spawnError = 'timeoutMs must be a positive number';
    return s;
  }
  let outLog = null;
  let errLog = null;
  if (opts.logBase) {
    try {
      fs.mkdirSync(path.dirname(opts.logBase), { recursive: true });
      outLog = openLog(`${opts.logBase}.jsonl`);
      errLog = openLog(`${opts.logBase}.err`);
    } catch (e) {
      if (outLog) outLog.close();
      s.spawnError = `the log files could not be opened: ${e.message}`;
      return s;
    }
  }
  const reader = makeReader(s, positive(opts.maxLineBytes) ? opts.maxLineBytes : MAX_LINE_BYTES);
  try {
    const r = await launch({
      file: argv[0],
      args: [...argv.slice(1), ...(Array.isArray(opts.args) ? opts.args : [])],
      cwd: opts.cwd,
      env: opts.env,
      timeoutMs: opts.timeoutMs,
      onOut: (d) => {
        if (outLog) outLog.write(d);
        reader.push(d);
      },
      onErr: (d) => {
        if (errLog) errLog.write(d);
      },
    });
    reader.end();
    s.code = typeof r.code === 'number' ? r.code : null;
    s.signal = typeof r.signal === 'string' ? r.signal : null;
    s.timedOut = r.timedOut === true;
    s.spawnError = r.spawnError || null;
  } finally {
    if (outLog) outLog.close();
    if (errLog) errLog.close();
  }
  return s;
}

// sessionFromLog(logBase) -> the session-shaped object of the stream log `<logBase>.jsonl` a session left on disk (for one whose
// runner died), or null when there is no readable log. code, signal, timedOut and spawnError are null: only a live process has
// them (so classify never calls such a session `ok`). Reads the file in chunks; never throws.
function sessionFromLog(logBase) {
  if (typeof logBase !== 'string' || !logBase) return null;
  let fd;
  try {
    fd = fs.openSync(`${logBase}.jsonl`, 'r');
  } catch {
    return null;
  }
  const s = newSession();
  s.timedOut = null;
  const reader = makeReader(s, MAX_LINE_BYTES);
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      reader.push(buf.subarray(0, n));
    }
    reader.end();
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* closed */
    }
  }
  return s;
}

// ---- classify ----

const toMs = (now) => (now instanceof Date ? now.getTime() : typeof now === 'number' && Number.isFinite(now) ? now : Date.now());

// The pause of a `limit` session: the largest resetsAt (Unix seconds) among the rejected infos and the infos of assistant error
// events, plus 120 s, when it lies between now and now + 8 days; otherwise now + pauseMinutes.
function limitUntil(s, now, pauseMinutes) {
  const infos = [];
  for (const i of Array.isArray(s.rateLimits) ? s.rateLimits : []) if (isObj(i) && i.status === 'rejected') infos.push(i);
  for (const e of Array.isArray(s.apiErrors) ? s.apiErrors : []) if (isObj(e) && isObj(e.rate_limit_info)) infos.push(e.rate_limit_info);
  if (isObj(s.result) && isObj(s.result.api_error_params) && isObj(s.result.api_error_params.rate_limit_info)) infos.push(s.result.api_error_params.rate_limit_info);
  let best = null;
  for (const i of infos) if (typeof i.resetsAt === 'number' && Number.isFinite(i.resetsAt) && (!best || i.resetsAt > best.resetsAt)) best = i;
  const typed = infos.find((i) => typeof i.rateLimitType === 'string' && i.rateLimitType);
  const rateLimitType = best && typeof best.rateLimitType === 'string' && best.rateLimitType ? best.rateLimitType : typed ? typed.rateLimitType : null;
  if (best && best.resetsAt * 1000 > now && best.resetsAt * 1000 <= now + WINDOW_MS) {
    return { until: Math.round(best.resetsAt * 1000 + RESET_MARGIN_S * 1000), source: 'resetsAt', rateLimitType };
  }
  const minutes = positive(pauseMinutes) ? pauseMinutes : 60;
  return { until: Math.round(now + minutes * 60000), source: 'pauseMinutes', rateLimitType };
}

// A short, code-made description of an ending that is not a success (no model text): used in pause and failure lines.
function describe(s) {
  const r = isObj(s.result) ? s.result : null;
  if (s.spawnError) return `could not be started: ${s.spawnError}`;
  if (s.timedOut) return 'stopped by the timeout';
  if (!r) return `no result event (exit code ${s.code === null || s.code === undefined ? 'none' : s.code}${s.signal ? `, signal ${s.signal}` : ''})`;
  const parts = [`subtype ${r.subtype === undefined ? 'none' : String(r.subtype)}`];
  if (typeof r.api_error_status === 'number') parts.push(`api status ${r.api_error_status}`);
  if (s.code !== 0) parts.push(`exit code ${s.code === null || s.code === undefined ? 'none' : s.code}`);
  return parts.join(', ');
}

// classify(session, { now, pauseMinutes }) -> { class, detail, ...}, first match wins:
//   ok       a result, subtype success, is_error false, exit code 0, not timed out
//   turns / budget   (first of all that follow ok) a result error_max_turns / error_max_budget_usd that does not itself say
//            usage limit (api_error usage_limit_reached, or is_error with api_error_status 429): a rate-limit event seen on
//            the way (the overage one, rejected while the plan has room) does not make it a usage limit
//   limit    a usage limit (see the rules in the code); adds until (ms since the epoch), untilIso, source ('resetsAt' |
//            'pauseMinutes') and rateLimitType (a string or null)
//   timeout  killed by the runner's timer
//   error    the process could not be started (before `api`: no events is not an interruption of a session that ran)
//   api      no result event; error_during_execution; is_error with a numeric api_error_status
//   turns / budget / schema   error_max_turns / error_max_budget_usd / error_max_structured_output_retries
//   error    anything else
// A session that is not `ok` is never a success, whatever its text says. `now`: ms since the epoch or a Date (default Date.now()).
function classify(session, o) {
  const s = isObj(session) ? session : {};
  const opts = o || {};
  const now = toMs(opts.now);
  const r = isObj(s.result) ? s.result : null;
  const done = (cls, extra) => ({ class: cls, detail: describe(s), ...extra });

  if (r && r.subtype === 'success' && r.is_error === false && s.code === 0 && s.timedOut !== true && !s.spawnError) return done('ok');

  const list = (v) => (Array.isArray(v) ? v.filter(isObj) : []);
  // A session that ended by its turn limit or its budget is that class: a rate-limit event seen on the way (the overage one that
  // is rejected while the plan still has room) is no reason to pause for days. The usage-limit class needs its evidence in the
  // result itself then.
  const ownLimit = r && (r.api_error === 'usage_limit_reached' || (r.is_error === true && r.api_error_status === 429));
  if (r && !ownLimit && r.subtype === 'error_max_turns' && s.timedOut !== true && !s.spawnError) return done('turns');
  if (r && !ownLimit && r.subtype === 'error_max_budget_usd' && s.timedOut !== true && !s.spawnError) return done('budget');
  if (
    (r && r.api_error === 'usage_limit_reached') ||
    list(s.apiErrors).some((e) => e.api_error === 'usage_limit_reached' || e.error === 'rate_limit') ||
    list(s.rateLimits).some((e) => e.status === 'rejected') ||
    (r && r.is_error === true && r.api_error_status === 429)
  ) {
    const p = limitUntil(s, now, opts.pauseMinutes);
    return done('limit', { until: p.until, untilIso: new Date(p.until).toISOString(), source: p.source, rateLimitType: p.rateLimitType });
  }
  if (s.timedOut === true) return done('timeout');
  if (s.spawnError) return done('error');
  if (!r || r.subtype === 'error_during_execution' || (r.is_error === true && typeof r.api_error_status === 'number')) return done('api');
  if (r.subtype === 'error_max_turns') return done('turns');
  if (r.subtype === 'error_max_budget_usd') return done('budget');
  if (r.subtype === 'error_max_structured_output_retries') return done('schema');
  return done('error');
}

// ---- runCommand ----

// runCommand({ command, cwd, env, timeoutMs, logFile, keepLines }) -> Promise<{ code, signal, timedOut, spawnError, tail }>
// Runs `command` through the shell (cmd.exe on Windows), stdin ignored, stdout and stderr into logFile as they arrive, the last
// keepLines (60) lines kept in `tail` (each cut at 4000 characters). The tree is killed at the timeout. A pass is
// code === 0 with no timedOut and no spawnError. Never rejects.
async function runCommand(o) {
  const opts = o || {};
  const res = { code: null, signal: null, timedOut: false, spawnError: null, tail: [] };
  if (typeof opts.command !== 'string' || !opts.command.trim()) {
    res.spawnError = 'no command to run';
    return res;
  }
  if (!positive(opts.timeoutMs)) {
    res.spawnError = 'timeoutMs must be a positive number';
    return res;
  }
  let log = null;
  if (opts.logFile) {
    try {
      fs.mkdirSync(path.dirname(opts.logFile), { recursive: true });
      log = openLog(opts.logFile);
    } catch (e) {
      res.spawnError = `the log file could not be opened: ${e.message}`;
      return res;
    }
  }
  const keep = Number.isInteger(opts.keepLines) && opts.keepLines > 0 ? opts.keepLines : TAIL_LINES;
  const decoder = new StringDecoder('utf8');
  const tail = [];
  let partial = '';
  const add = (line) => {
    const l = line.endsWith('\r') ? line.slice(0, -1) : line;
    tail.push(l.length > TAIL_LINE_CHARS ? `${l.slice(0, TAIL_LINE_CHARS)}...` : l);
    if (tail.length > keep) tail.shift();
  };
  const feed = (text) => {
    const parts = (partial + text).split('\n');
    partial = parts.pop();
    if (partial.length > TAIL_LINE_CHARS * 2) partial = partial.slice(-TAIL_LINE_CHARS * 2); // an endless line holds no memory
    for (const p of parts) add(p);
  };
  const onData = (d) => {
    if (log) log.write(d);
    feed(decoder.write(d));
  };
  try {
    const r = await launch({ file: opts.command, args: [], shell: true, cwd: opts.cwd, env: opts.env, timeoutMs: opts.timeoutMs, onOut: onData, onErr: onData });
    feed(decoder.end());
    if (partial) add(partial);
    res.code = typeof r.code === 'number' ? r.code : null;
    res.signal = typeof r.signal === 'string' ? r.signal : null;
    res.timedOut = r.timedOut === true;
    res.spawnError = r.spawnError || null;
  } finally {
    if (log) log.close();
  }
  res.tail = tail;
  return res;
}

module.exports = { runSession, sessionFromLog, classify, runCommand, CLASSES };
