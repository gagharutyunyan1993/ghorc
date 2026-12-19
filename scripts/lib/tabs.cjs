'use strict';
// Tab policy for the lead: what may be opened (names, role env, model/effort/permission args, limits) and what is reported
// about the worker tabs that are open (blocked, finished but not closed, stalled, overtime, over the limit).
// Used by scripts/tabs-guard.cjs. Pure functions where possible; the only I/O is the list call (hc ls / herdr agent list),
// the report file reads, the state file and the optional notification.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { segments, variants, matches, compile, stripHeredocs, stdinScripts, encodedScripts } = require('./cmd.cjs');
const backend = require('./backend.cjs');
const { tmpDir, atomicWrite, rootHash } = require('./tmp.cjs');
const { safeId } = require('./hook-io.cjs');

// ---------------------------------------------------------------------------------------------------------------------
// Names
const AGENT_KINDS = ['implementer', 'reviewer', 'reviewer-critical', 'scout', 'integrator', 'release', 'consult', 'media', 'log-reader', 'finding-verifier'];
const LONG_KINDS = ['full', 'runner', 'train'];
const MAX_NAME = 32; // herdr's agent-name rule: [a-z][a-z0-9_-]{0,31}; the policy is the stricter [a-z][a-z0-9-]{0,31}
const MODELS = ['opus', 'sonnet', 'haiku', 'fable'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const DEFAULT_CLONE_ROLES = ['implementer', 'reviewer', 'reviewer-critical', 'scout']; // the default of isolation.cloneRoles (defaults.json)
const KINDS_BY_LENGTH =[...AGENT_KINDS, ...LONG_KINDS].sort((a, b) => b.length - a.length);
const PKG = /^[a-z0-9][a-z0-9-]*$/;

const POLICY_TEXT =
  `a tab name starts with a lowercase letter, then [a-z0-9-], at most ${MAX_NAME} characters in all: a worker is <pkg>-<kind> (kind: ${AGENT_KINDS.join(', ')}; long-lived: ${LONG_KINDS.join(', ')}), a lead starts with the lead prefix, an interlocutor with the interlocutor prefix (capacity.interlocutorNamePrefix, default talk-; empty turns it off)`;

// parseName(name, leadPrefix, talkPrefix) -> { ok: true, role: 'lead'|'interlocutor'|'worker', kind, pkg, long } | { ok: false, why }
// The lead prefix is judged first, then the interlocutor prefix (capacity.interlocutorNamePrefix; '' turns it off). An omitted talkPrefix is the default.
function parseName(name, leadPrefix = 'lead-', talkPrefix = 'talk-') {
  const n = String(name == null ? '' : name);
  if (!n) return { ok: false, why: 'empty' };
  if (n.length > MAX_NAME) return { ok: false, why: `longer than ${MAX_NAME} characters` };
  if (!/^[a-z0-9-]+$/.test(n)) return { ok: false, why: 'only lowercase letters, digits and "-" are allowed' };
  if (!/^[a-z]/.test(n)) return { ok: false, why: 'must start with a letter' };
  const prefix = String(leadPrefix == null ? '' : leadPrefix).toLowerCase();
  if (prefix && n.startsWith(prefix)) {
    return n.length > prefix.length ? { ok: true, role: 'lead', kind: 'lead', pkg: n.slice(prefix.length), long: true } : { ok: false, why: `nothing after the lead prefix "${prefix}"` };
  }
  const talk = String(talkPrefix == null ? '' : talkPrefix).toLowerCase();
  if (talk && n.startsWith(talk)) {
    return n.length > talk.length ? { ok: true, role: 'interlocutor', kind: 'interlocutor', pkg: n.slice(talk.length), long: true } : { ok: false, why: `nothing after the interlocutor prefix "${talk}"` };
  }
  for (const kind of KINDS_BY_LENGTH) {
    if (n.endsWith(`-${kind}`)) {
      const pkg = n.slice(0, n.length - kind.length - 1);
      if (PKG.test(pkg)) return { ok: true, role: 'worker', kind, pkg, long: LONG_KINDS.includes(kind) };
    }
  }
  return { ok: false, why: `not <pkg>-<kind> with a kind from ${[...AGENT_KINDS, ...LONG_KINDS].join(', ')}` };
}

// Settings with safe fallbacks (the config is merged over defaults.json, but a wrong type must never break the hook).
function settings(cfg) {
  const t = (cfg && typeof cfg.tabs === 'object' && cfg.tabs) || {};
  const num = (v, d, lo, hi) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : d);
  const bool = (v, d) => (typeof v === 'boolean' ? v : d);
  const strs = (v, d) => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : d);
  const lead = (cfg && cfg.capacity && typeof cfg.capacity.leadNamePrefix === 'string' && cfg.capacity.leadNamePrefix) || 'lead-';
  // '' is a real value here (it turns the interlocutor tab off); only a wrong type falls back to the default
  const talk = cfg && cfg.capacity && typeof cfg.capacity.interlocutorNamePrefix === 'string' ? cfg.capacity.interlocutorNamePrefix : 'talk-';
  const iso = (cfg && cfg.isolation && typeof cfg.isolation === 'object' && !Array.isArray(cfg.isolation) && cfg.isolation) || {};
  // worker clones need the profile (same predicate as clone.cloneOn && profile.profileOn; lib/clone.cjs is loaded only for a start,
  // the SessionStart line and a lead command that names a clone)
  const clone = iso.workerProfile === true && iso.clone === true;
  return {
    enabled: bool(t.enabled, true),
    maxWorkers: num(t.maxWorkers, 3, 1, 20),
    idleMin: num(t.idleMin, 10, 1, 1440),
    overtimeMin: num(t.overtimeMin, 45, 1, 1440),
    stopBlock: bool(t.stopBlock, true),
    notify: bool(t.notify, true),
    devCommands: Array.isArray(t.devCommands) ? t.devCommands.filter((x) => typeof x === 'string' && x) : [],
    leadPrefix: lead.toLowerCase(),
    talkPrefix: talk.toLowerCase(),
    workerPerm: strs(cfg && cfg.worker && cfg.worker.permissionArgs, []),
    leadPerm: strs(cfg && cfg.handoff && cfg.handoff.candidatePermissionArgs, []),
    // isolation.workerProfile (same predicate as profile.profileOn; lib/profile.cjs is loaded only when this is true)
    profile: Boolean(cfg && cfg.isolation && typeof cfg.isolation === 'object' && !Array.isArray(cfg.isolation) && cfg.isolation.workerProfile === true),
    // isolation.clone (needs the profile) and isolation.cloneRoles (the worker kinds that work in a clone)
    clone,
    cloneRoles: clone ? strs(iso.cloneRoles, DEFAULT_CLONE_ROLES).filter((r) => AGENT_KINDS.includes(r)) : [],
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Report files
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const cleanLine = (l) => l.replace(/^[\s>*_`#-]+|[\s*_`]+$/g, '');

function resultRegex(name) {
  const n = esc(name);
  return new RegExp(`^(?:DONE ${n}(?:\\s.*)?|BLOCKED ${n}(?:[:\\s].*)?|HANDOFF ${n}(?:\\s.*)?|VERDICT (?:ACCEPT_WITH_NOTES|ACCEPT|CHANGES_REQUIRED|BLOCKED)(?:\\s.*)?)$`);
}

const reportFile = (root, name) => path.join(root, '.claude', 'ghorc-out', `${name}.md`);

// The report a worker's guard texts name: with the worker profile on (s.profile, s.outbox from profile.forGuard) the outbox file
// <O>/<name>.md, else .claude/ghorc-out/<name>.md.
const reportPath = (root, name, s) => path.resolve(s && s.profile && s.outbox ? path.join(s.outbox, `${name}.md`) : reportFile(root, name));

// The result line of a tab's report (its last non-empty line, when it has the result form): { line, mtimeMs } or null. With an
// outbox (the worker profile is on) the report is also read from <outbox>/<name>.md; of the files that have a result line the
// newer one wins. The freshness rule of the callers (written at or after the last task send) applies to whichever file is read.
function resultLine(root, name, outbox) {
  const a = readResultLine(reportFile(root, name), name);
  if (!outbox) return a;
  const b = readResultLine(path.join(outbox, `${name}.md`), name);
  return a && b ? (b.mtimeMs > a.mtimeMs ? b : a) : a || b;
}
function readResultLine(f, name) {
  try {
    const st = fs.statSync(f);
    const fd = fs.openSync(f, 'r');
    let text;
    try {
      const len = Math.min(st.size, 8192);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const lines = text.split(/\r?\n/).map(cleanLine).filter(Boolean);
    const last = lines[lines.length - 1];
    return last && resultRegex(name).test(last) ? { line: last, mtimeMs: st.mtimeMs } : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Command parsing
const PROGRAMS = { hc: /^(?:.*[\\/])?hc(?:\.exe)?$/i, herdr: /^(?:.*[\\/])?herdr(?:\.exe)?$/i };
const CLAUDE = /^(?:.*[\\/])?claude(?:\.exe|\.cmd|\.ps1)?$/i;
const ENV_BIN = /^(?:.*[\\/])?env(?:\.exe)?$/i;
// The prefilter for a command that may carry hc or herdr. No \b in front: env -Shc run ... holds hc inside a word of env's option
// (peelWrappers reads it); a word that only ends in hc costs one more parse, nothing else.
const HC_HERDR_WORD = /(?:hc|herdr)(?:\.exe)?\b/i;
// The options of env that parseHc models in front of the program: -i, a lone -, --ignore-environment, -u NAME, --unset=NAME and
// --unset NAME (and `--`, skipped in parseHc). -> the words the option takes, 0 for any other option (-S, -C, -v, -iu ...: not
// modelled, the command is denied)
const envOptWords = (t) => (t === '-i' || t === '-' || t === '--ignore-environment' || /^--unset=/.test(t) ? 1 : t === '-u' || t === '--unset' ? 2 : 0);
// Words that may stand in front of the program of a segment (env assignments, shells and their flags, small wrappers).
const LEADING = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*|&|call|start|cmd(?:\.exe)?|\/[ckr]|bash|sh|zsh|dash|-[A-Za-z]*c|sudo|env(?:\.exe)?|time|nohup|exec|command|powershell(?:\.exe)?|pwsh(?:\.exe)?|-command|-noprofile|-noninteractive|-nologo|"")$/i;
const HC_OTHER = new Set(['send', 'exec', 'keys', 'interrupt', 'ls', 'list', 'get', 'kill', 'rm', 'wait', 'read', 'ps', 'attach', 'logs']);
const HC_VALUE_OPTS = new Set(['--name', '-n', '--cwd', '--on', '--via', '--parent', '--session', '--env', '--title', '--cols', '--rows', '--timeout', '--machine']);
const HERDR_VALUE_OPTS = new Set(['--kind', '--pane', '--cwd', '--env', '--tab', '--workspace', '--label', '--session', '--title', '--name', '--focus-pane', '--direction', '--ratio', '--source', '--lines', '--timeout']);
// Other herdr commands the lead may only aim at its own workspace: creating, closing and starting (target in the first positional
// word or --pane / --tab). Operator actions (agent prompt, pane run / send-keys / send-text / read) are the owner's to ask for.
const HERDR_OTHER = {
  pane: new Set(['close', 'split', 'move']),
  tab: new Set(['close']),
  workspace: new Set(['create', 'close']),
  worktree: new Set(['create', 'open', 'remove']), // a worktree workspace is a new workspace
};
// Global flags that aim a command at another herdr session, machine or SSH host: never for the lead's own tabs.
const HERDR_FOREIGN = new Set(['--session', '--machine', '--remote']);
// $HERDR_WORKSPACE_ID in the forms of bash, PowerShell and cmd: the own workspace.
const WS_REF = /^(?:\$(?:env:)?HERDR_WORKSPACE_ID|%HERDR_WORKSPACE_ID%)$/i;
const wsOfPane = (pane) => (String(pane).includes(':') ? String(pane).split(':')[0].toLowerCase() : '');

const unknownValue = (v) => v === undefined || v === '' || /["'$%<>{}`]/.test(v);
const optStr = (t) => t.length > 1 && t[0] === '-' && t !== '--';

function scan(tokens, from, to, valueOpts) {
  const opts = [];
  const pos = [];
  for (let i = from; i < to; i++) {
    const t = tokens[i];
    if (optStr(t)) {
      const eq = t.indexOf('=');
      if (t.startsWith('--') && eq > 0) opts.push({ name: t.slice(0, eq).toLowerCase(), value: t.slice(eq + 1), i, inline: true });
      else if (valueOpts.has(t.toLowerCase()) && i + 1 < to) {
        opts.push({ name: t.toLowerCase(), value: tokens[i + 1], i, inline: false });
        i++;
      } else opts.push({ name: t.toLowerCase(), value: undefined, i, inline: false });
    } else pos.push({ t, i });
  }
  return { opts, pos };
}
const isHelp = (o) => o.name === '--help' || o.name === '-h';
const optVals = (opts, ...names) => opts.filter((o) => names.includes(o.name));

// A PowerShell assignment in front of the program ($t = herdr tab create ...) is skipped like the other leading words.
function cliTokens(segment) {
  const w = Array.isArray(segment) ? segment : String(segment).trim().split(/\s+/);
  for (let i = 0; i < w.length; i++) {
    if (/^\$[\w:]+$/.test(w[i]) && w[i + 1] === '=') {
      i++;
      continue;
    }
    for (const prog of ['hc', 'herdr']) if (PROGRAMS[prog].test(w[i])) return { prog, tokens: w.slice(i) };
    if (!LEADING.test(w[i])) return null;
  }
  return null;
}

// -> { type: 'tab-create' | 'agent-start' | 'hc-run', tokens, ... } or null
function parseSegment(segment) {
  const c = cliTokens(segment);
  if (!c) return null;
  const { tokens } = c;
  const low = tokens.map((t) => t.toLowerCase());
  if (c.prog === 'herdr') {
    // herdr takes --session in front of the noun and after the verb (`herdr tab list --session x` goes to session x): look at every
    // herdr token, up to the `--` that starts the agent's own argv
    const r = parseHerdr(tokens, low);
    if (r) {
      const end = r.type === 'agent-start' && r.dd >= 0 ? r.dd : low.length;
      r.foreign = low.slice(1, end).find((t) => HERDR_FOREIGN.has(t.split('=')[0])) || null;
    }
    return r;
  }
  return parseHc(tokens, low);
}

function parseHerdr(tokens, low) {
  {
    for (let i = 1; i + 1 < tokens.length; i++) {
      if (low[i] === 'tab' && low[i + 1] === 'create') {
        const { opts } = scan(tokens, i + 2, tokens.length, HERDR_VALUE_OPTS);
        if (opts.some(isHelp)) return null; // `--help` reads, it starts nothing
        return { type: 'tab-create', tokens, at: i + 2, opts };
      }
      if (low[i] === 'agent' && low[i + 1] === 'start') {
        const dd = tokens.indexOf('--', i + 2);
        const end = dd < 0 ? tokens.length : dd;
        const { opts, pos } = scan(tokens, i + 2, end, HERDR_VALUE_OPTS);
        if (opts.some(isHelp)) return null;
        return { type: 'agent-start', tokens, at: i + 2, opts, name: pos.length ? pos[0] : null, dd, args: dd < 0 ? [] : tokens.slice(dd + 1) };
      }
    }
    for (let i = 1; i + 1 < tokens.length; i++) {
      const set = HERDR_OTHER[low[i]];
      if (set && set.has(low[i + 1])) {
        const { opts, pos } = scan(tokens, i + 2, tokens.length, HERDR_VALUE_OPTS);
        if (opts.some(isHelp)) return null;
        return { type: 'herdr-other', noun: low[i], verb: low[i + 1], tokens, at: i + 2, opts, pos };
      }
    }
    return null;
  }
}

function parseHc(tokens, low) {
  let run = -1;
  for (let i = 1; i < tokens.length; i++) {
    if (low[i] === 'run') {
      run = i;
      break;
    }
    if (HC_OTHER.has(low[i])) return null;
  }
  if (run < 0) return null;
  const opts = [];
  let i = run + 1;
  let envIdx = -1;
  let envBad = null;
  const assigns = [];
  const allAssigns = []; // every NAME=value word of env, also those a later -u / -i removes from `assigns` (env applies -u first)
  const unsets = []; // the names of -u NAME / --unset NAME / --unset=NAME (the worker profile asks for them)
  let cleared = false; // -i, -, --ignore-environment seen
  for (; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--') continue;
    if (optStr(t) && envIdx < 0) {
      const eq = t.indexOf('=');
      if (t.startsWith('--') && eq > 0) opts.push({ name: t.slice(0, eq).toLowerCase(), value: t.slice(eq + 1), i, inline: true });
      else if (HC_VALUE_OPTS.has(t.toLowerCase()) && i + 1 < tokens.length) {
        opts.push({ name: t.toLowerCase(), value: tokens[i + 1], i, inline: false });
        i++;
      } else opts.push({ name: t.toLowerCase(), value: undefined, i, inline: false });
      continue;
    }
    if (ENV_BIN.test(t)) {
      // a second env behind the first is read like the first (env -i env GHORC_ROLE=worker claude)
      if (envIdx < 0) envIdx = i;
      continue;
    }
    if (envIdx >= 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      assigns.push({ t, i });
      allAssigns.push({ t, i });
      continue;
    }
    // an option of env in front of the program: skipped when modelled, else the program cannot be told (checkParsed denies)
    if (envIdx >= 0 && (t === '-' || optStr(t))) {
      const n = envOptWords(t);
      if (n) {
        // -i empties the environment, so a GHORC_ROLE set before it is gone; -u NAME / --unset=NAME drops that one name
        const unset = t === '-u' || t === '--unset' ? tokens[i + 1] : t.startsWith('--unset=') ? t.slice(8) : undefined;
        if (unset !== undefined) unsets.push(String(unset));
        else if (t === '-i' || t === '-' || t === '--ignore-environment') cleared = true;
        for (let k = assigns.length - 1; k >= 0; k--) {
          if (unset === undefined || assigns[k].t.slice(0, assigns[k].t.indexOf('=')).toLowerCase() === String(unset).toLowerCase()) assigns.splice(k, 1);
        }
        i += n - 1;
        continue;
      }
      envBad = t;
    }
    break;
  }
  if (opts.some(isHelp)) return null;
  const prog = i < tokens.length ? tokens[i] : null;
  return { type: 'hc-run', tokens, run, opts, envIdx, envBad, assigns, allAssigns, unsets, cleared, progIdx: i, claude: Boolean(prog && CLAUDE.test(prog)), args: tokens.slice(i + 1) };
}

// cmd.cjs blanks quoted text and cuts at braces, so the values this guard judges are made readable first: ${HERDR_WORKSPACE_ID}
// becomes $HERDR_WORKSPACE_ID, and a quoted word without spaces after --workspace, --label, --pane, --tab, --name or --kind is unquoted.
function readable(command) {
  return String(command)
    .replace(/(--workspace(?:=|\s+))'([^']*[$%][^']*)'/g, '$1__SQ__$2')
    .replace(/\$\{(env:)?HERDR_WORKSPACE_ID\}/gi, '$$$1HERDR_WORKSPACE_ID')
    .replace(/\$\(pwd\)|\$\{PWD\}/g, '$$PWD') // the session's directory; parentheses and braces would cut the segment
    .replace(/(--(?:workspace|label|pane|tab|name|kind)(?:=|\s+))(["'])([\w:.$%/-]*)\2/g, '$1$3');
}

// bash: a command substitution inside double quotes ("$(herdr tab create ... --cwd "$PWD" | jq .id)", "`...`") is taken out of
// the quotes ("a$(X)b" -> "a"$(X)"b"), so the quotes inside it are its own and the command is seen. Unchanged when a quote or
// a parenthesis does not close; nesting deeper than MAX_NEST throws (the caller denies).
const MAX_NEST = 32;
const tooDeep = (d) => {
  if (d > MAX_NEST) throw new Error('nesting too deep');
};
function closeSub(s, k, tick, d = 0) {
  tooDeep(d);
  let depth = 1;
  for (let i = k; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') i++;
    else if (tick) {
      if (c === '`') return i;
    } else if (c === "'" || c === '"') {
      const e = c === "'" ? s.indexOf("'", i + 1) : closeDq(s, i + 1, d + 1);
      if (e < 0) return -1;
      i = e;
    } else if (c === '(') tooDeep(++depth);
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}
function closeDq(s, k, d) {
  tooDeep(d);
  for (let i = k; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === '"') return i;
    else if (s[i] === '$' && s[i + 1] === '(') {
      const e = closeSub(s, i + 2, false, d + 1);
      if (e < 0) return -1;
      i = e;
    } else if (s[i] === '`') {
      const e = closeSub(s, i + 1, true, d + 1);
      if (e < 0) return -1;
      i = e;
    }
  }
  return -1;
}
function splitSubs(s, d = 0) {
  tooDeep(d);
  if (!/"[^"]*(?:\$\(|`)/.test(s)) return s;
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      out += s.slice(i, i + 2);
      i++;
    } else if (c === "'") {
      const e = s.indexOf("'", i + 1);
      if (e < 0) return s;
      out += s.slice(i, e + 1);
      i = e;
    } else if (c === '"') {
      out += '"';
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === '\\') {
          out += s.slice(j, j + 2);
          j++;
        } else if ((s[j] === '$' && s[j + 1] === '(') || s[j] === '`') {
          const tick = s[j] === '`';
          const e = closeSub(s, j + (tick ? 1 : 2), tick, d + 1);
          if (e < 0) return s;
          out += `"${tick ? s.slice(j, e + 1) : `$(${splitSubs(s.slice(j + 2, e), d + 1)})`}"`;
          j = e;
        } else out += s[j];
      }
      if (j >= s.length) return s;
      out += '"';
      i = j;
    } else out += c;
  }
  return out;
}

// Every tab command of a shell command line: [{ type, ... }]. Segments come from cmd.cjs (quotes blanked, wrappers inlined).
function parseCommand(command, powershell) {
  const out = [];
  const seen = new Set();
  const text = readable(command);
  const list = segments(powershell ? text : splitSubs(text), { powershell });
  for (let idx = 0; idx < list.length; idx++) {
    const seg = list[idx];
    if (!HC_HERDR_WORD.test(seg)) continue;
    // a wrapper cmd.cjs leaves in place (timeout 5, nice -n 5, env -u X ...) is peeled as in the send checks
    const p = parseSegment(seg) || parseSegment(peelWrappers(String(seg).trim().split(/\s+/)));
    if (!p) continue;
    const key = p.tokens.join(' ');
    if (seen.has(key)) continue;
    seen.add(key);
    p.front = frontSegment(list, idx, command, powershell);
    out.push(p);
  }
  return out;
}
// D-13 input: the first segment of the call that stands in front of the segment at idx (whitespace collapsed), or '' when the start is the
// first command. The only segment that does not count is the opener of a bash capture at the very start of the call (`T=$(` / `T="$(`
// become the segment `T=` / `T=""` in front of the command they capture).
function frontSegment(list, idx, command, powershell) {
  for (let k = 0; k < idx; k++) {
    const t = String(list[k]).trim().replace(/\s+/g, ' ');
    if (t === '') continue;
    if (k === 0 && !powershell && /^[A-Za-z_]\w*=(?:"")?$/.test(t) && new RegExp(`^\\s*${t.slice(0, t.indexOf('='))}=(?:\\$\\(|"\\$\\()`).test(String(command))) continue;
    return t;
  }
  return '';
}
// D-13: with the profile on, the segment that starts a worker is the first command of its call (any command in front of it could set an
// environment variable for the client in a way no list of shell forms covers); the commands after it are judged as before.
const D13 = (front) => `worker profile: a profiled worker start must be the first command of its call (in front of it: ${String(front).slice(0, 60)}); run the other command in a call of its own.`;
function frontViolation(p, v) {
  if (!p.front) return;
  const text = D13(p.front);
  if (!v.includes(text)) v.push(text);
}

// The words of a command line with their quotes decoded, for the send checks (cmd.cjs blanks quoted text, but the payload of
// `herdr pane run` is what is judged there). bash: '...' literal, "..." with \" \\ \$ \` escapes, $'...' with \n \t, a
// backslash outside quotes escapes. PowerShell: '...' with '' for ', "..." with `x escapes (`n is a newline) and "" for ", a
// backtick outside quotes escapes too. Cut into segments at unquoted ; | & ( ) and newlines (PowerShell: && only, a lone & is
// the call operator). A PowerShell here-string (@'/@" at the end of a line up to a line that starts with '@/"@) is one word and
// <# ... #> a comment. -> [[word, ...], ...]; .unclosed when a quote never closes
const PS_ESC = { 0: '\0', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
const C_ESC = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"' };
function rawSegments(command, powershell) {
  const s = String(command);
  const segs = [];
  let words = [];
  let cur = null;
  const endWord = () => {
    if (cur !== null) words.push(cur);
    cur = null;
  };
  const endSeg = () => {
    endWord();
    if (words.length) segs.push(words);
    words = [];
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === ' ' || c === '\t') {
      endWord();
      continue;
    }
    if (c === '\n' || c === '\r' || c === ';' || c === '|' || c === '(' || c === ')' || (c === '&' && (!powershell || s[i + 1] === '&'))) {
      endWord();
      if (words.length && c === '|' && s[i + 1] !== '|') words.pipe = true; // its output feeds the next segment
      endSeg();
      if ((c === '&' || c === '|') && s[i + 1] === c) i++;
      continue;
    }
    if (powershell && c === '<' && s[i + 1] === '#') {
      // a PowerShell block comment <# ... #> ends at its #>, not at the end of the line
      const e = s.indexOf('#>', i + 2);
      i = e < 0 ? s.length : e + 1;
      continue;
    }
    if (c === '#' && cur === null) {
      // a comment runs to the end of the line (its quotes are not quotes)
      while (i + 1 < s.length && s.charCodeAt(i + 1) !== 10 && s.charCodeAt(i + 1) !== 13) i++;
      continue;
    }
    if (cur === null) cur = '';
    if (powershell && c === '@' && (s[i + 1] === "'" || s[i + 1] === '"') && /^[ \t]*\r?\n/.test(s.slice(i + 2))) {
      const q = s[i + 1];
      const nl = s.indexOf('\n', i + 2);
      const e = s.indexOf(`\n${q}@`, nl);
      if (e < 0) {
        cur += s.slice(nl + 1);
        segs.unclosed = true;
        i = s.length;
      } else {
        cur += s.slice(nl + 1, e).replace(/\r$/, '');
        i = e + 2;
      }
      continue;
    }
    if (!powershell && c === '$' && s[i + 1] === "'") {
      for (i += 2; i < s.length && s[i] !== "'"; i++) {
        if (s[i] === '\\' && i + 1 < s.length) {
          const e = s[++i];
          cur += e in C_ESC ? C_ESC[e] : `\\${e}`;
        } else cur += s[i];
      }
      if (i >= s.length) segs.unclosed = true;
      continue;
    }
    if (c === "'") {
      for (i++; i < s.length; i++) {
        if (s[i] === "'") {
          if (powershell && s[i + 1] === "'") {
            cur += "'";
            i++;
            continue;
          }
          break;
        }
        cur += s[i];
      }
      if (i >= s.length) segs.unclosed = true;
      continue;
    }
    if (c === '"') {
      for (i++; i < s.length; i++) {
        const d = s[i];
        if (d === '"') {
          if (powershell && s[i + 1] === '"') {
            cur += '"';
            i++;
            continue;
          }
          break;
        }
        if (powershell && d === '`' && i + 1 < s.length) {
          const e = s[++i];
          cur += e in PS_ESC ? PS_ESC[e] : e;
        } else if (!powershell && d === '\\' && i + 1 < s.length && '"\\$`\n'.includes(s[i + 1])) {
          const e = s[++i];
          if (e !== '\n') cur += e;
        } else cur += d;
      }
      if (i >= s.length) segs.unclosed = true;
      continue;
    }
    if ((powershell ? c === '`' : c === '\\') && i + 1 < s.length) {
      const e = s[++i];
      if (e !== '\n') cur += powershell && e in PS_ESC ? PS_ESC[e] : e;
      continue;
    }
    cur += c;
  }
  endSeg();
  return segs;
}

// Wrappers in front of a decoded command that cliTokens does not know: timeout, nice, stdbuf, setsid, nohup, time, and env, command
// and exec with their options (env -u NAME, exec -a NAME). -> the words from the program on. A path in front of one is dropped.
const WRAP_VALUE = { timeout: ['-s', '--signal', '-k', '--kill-after'], nice: ['-n', '--adjustment'], stdbuf: ['-i', '-o', '-e', '--input', '--output', '--error'], ionice: ['-c', '-n', '-p', '-P', '-u', '--class', '--classdata', '--pid', '--pgid', '--uid'], chrt: [], setsid: [], nohup: [], time: [], env: [], command: [], exec: ['-a'] };
// Programs that run another program, for the "claude behind a program" rule (RUNNERS): the wrappers above and the ones cmd.cjs
// peels. Package runners (npx, pnpx, bunx) take arbitrary arguments, so only the program they run counts (PKG_RUNNERS).
const RUNNER_VALUE = {
  ...WRAP_VALUE,
  gtimeout: WRAP_VALUE.timeout,
  sudo: ['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-r', '-T', '-U', '--user', '--group', '--host', '--prompt', '--chdir', '--role', '--type'],
  doas: ['-u', '-C'],
  xargs: ['-I', '-n', '-P', '-s', '-E', '-d', '-a', '-L'],
  taskset: ['-c', '--cpu-list'],
  flock: ['-w', '-E', '--timeout', '--wait'],
  watch: ['-n', '--interval'],
  winpty: [],
  start: [],
  call: [],
  builtin: [],
  'cross-env': [],
  npx: ['-p', '--package', '-c', '--call'],
  pnpx: ['-p', '--package', '-c', '--call'],
  bunx: [],
};
const PKG_RUNNERS = new Set(['npx', 'pnpx', 'bunx']);
const RUNNERS = new Set(Object.keys(RUNNER_VALUE).filter((n) => !PKG_RUNNERS.has(n)));
// The words one option of env takes at ws[i]. u, C, S and a take a value: the rest of the word (-uNAME, -iuNAME, --unset=NAME), else
// the next word (-iu NAME, --unset NAME). The value of S is a string env splits into words: they stay in the command (ws is
// spliced), so `env -S "herdr pane run ..."` is still seen.
function envOptLen(ws, i) {
  const t = ws[i];
  const long = /^--(unset|chdir|split-string|argv0)(?:=([\s\S]*))?$/.exec(t);
  const k = long || !/^-[0-9A-Za-z]/.test(t) ? -1 : t.search(/[uCSa]/); // -S'hc run' is the word -Shc run: only its start is a cluster
  if (!long && k < 0) return 1;
  const own = long ? long[2] : k < t.length - 1 ? t.slice(k + 1) : undefined;
  const n = own === undefined ? 2 : 1;
  const val = own === undefined ? ws[i + 1] : own;
  if ((long ? long[1] === 'split-string' : t[k] === 'S') && val !== undefined) ws.splice(i + n, 0, ...String(val).split(/\s+/).filter(Boolean));
  return n;
}
function peelWrappers(words, table = WRAP_VALUE) {
  const ws = words.slice();
  let i = 0;
  for (let guard = 0; guard < 16 && i < ws.length; guard++) {
    const w = String(ws[i]).toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i])) {
      i++;
      continue;
    }
    if (!Object.hasOwn(table, w)) break;
    i++;
    while (i < ws.length && /^-/.test(ws[i]) && ws[i] !== '--') i += w === 'env' ? envOptLen(ws, i) : table[w].includes(ws[i]) ? 2 : 1;
    if (ws[i] === '--') i++;
    if ((w === 'timeout' || w === 'gtimeout' || w === 'chrt') && i < ws.length && /^\d/.test(ws[i])) i++; // the duration, the priority
  }
  return ws.slice(i);
}

// The lead's sends into a pane: `herdr pane run|send-text|send-keys <pane> <payload...>` -> [{ verb, target, payload }],
// payload decoded (rawSegments). The target is the first positional word, or --pane.
const SEND_VERBS = new Set(['run', 'send-text', 'send-keys']);
function sendCommands(command, powershell) {
  const out = [];
  for (const words of rawSegments(command, powershell)) {
    const c = cliTokens(words) || cliTokens(peelWrappers(words));
    if (!c || c.prog !== 'herdr') continue;
    const t = c.tokens;
    const low = t.map((x) => x.toLowerCase());
    for (let i = 1; i + 1 < t.length; i++) {
      if (low[i] !== 'pane' || !SEND_VERBS.has(low[i + 1])) continue;
      const { opts, pos } = scan(t, i + 2, t.length, HERDR_VALUE_OPTS);
      if (!opts.some(isHelp)) {
        const paneOpt = optVals(opts, '--pane')[0];
        out.push({ verb: low[i + 1], target: paneOpt ? paneOpt.value : pos.length ? pos[0].t : null, payload: (paneOpt ? pos : pos.slice(1)).map((x) => x.t) });
      }
      break;
    }
  }
  return out;
}

// d9 (N-3): the lead's `hc keys <name> <text...>` -> [{ verb: 'keys', target: name, text }] (the words after the name, as written).
function hcKeysCommands(command, powershell) {
  const out = [];
  for (const words of rawSegments(command, powershell)) {
    const c = cliTokens(words) || cliTokens(peelWrappers(words));
    if (!c || c.prog !== 'hc') continue;
    const t = c.tokens;
    const { pos } = scan(t, 1, t.length, HC_VALUE_OPTS);
    if (pos.length > 1 && pos[0].t.toLowerCase() === 'keys') out.push({ verb: 'keys', target: pos[1].t, text: t.slice(pos[1].i + 1).join(' '), words: t.slice(pos[1].i + 1) });
  }
  return out;
}
// d9 (N-3): does a text typed into a pane start a claude program? Its first command word, or the first command word after ; && || |, is
// claude, claude.exe, claude.cmd (also .bat, .ps1) or a path ending in one of these, with or without env words, options and assignments
// or the usual wrappers (peelWrappers) in front. A text that cannot be read counts as one (a doubt is a refusal).
// d10: also through something that runs text or another program: the wrappers and runners the start rules peel (RUNNER_VALUE, with their
// value options), a shell or interpreter with a command string (the string is judged by this same test), a package runner or `npm exec`
// style subcommand whose package is claude or @anthropic-ai/claude-code, eval and PowerShell's iex / Invoke-Expression, Start-Process.
// Not read (a limit): a variable or substitution as the program word, an encoded command, a script file.
const CLAUDE_TEXT_PROG = /^claude(?:\.exe|\.cmd|\.bat|\.ps1)?$/i;
const CLAUDE_PKG = /^@anthropic-ai\/claude-code(?:@[\w.-]+)?$/i;
const claudeProgWord = (x) => CLAUDE_TEXT_PROG.test(String(x).replace(/^.*[\\/]/, ''));
const claudeWord = (x) => claudeProgWord(x) || CLAUDE_PKG.test(String(x));
const PKG_SUBCOMMAND = { npm: /^(?:exec|x)$/i, pnpm: /^(?:dlx|exec|x)$/i, yarn: /^(?:dlx|exec)$/i, bun: /^x$/i };
const INTERP_STRING = /^(?:-[ecrpE]|--eval|--print|-command)$/i;
const RUNS_PROGRAM = new Set(['start-process', 'saps', 'invoke-command', 'icm', 'wsl']);
function claudeWords(words, powershell, depth) {
  if (depth > 4) return true; // a text nested deeper than that cannot be read: a doubt is a refusal
  let w = words[0] === '&' || /^call$/i.test(words[0] || '') ? words.slice(1) : words.slice();
  const skip = () => {
    while (w.length && (SHELL_KEYWORDS.has(w[0]) || /^[({]+$/.test(w[0]))) w = w.slice(1);
    if (w.length) w[0] = String(w[0]).replace(/^[({]+/, '');
  };
  skip();
  w = peelWrappers(w, RUNNER_VALUE);
  skip();
  if (!w.length) return false;
  if (claudeWord(w[0])) return true;
  const name = runName(w[0]);
  const rest = w.slice(1);
  const text = (s, ps) => textClaude(s, ps, depth + 1);
  if (name === 'eval' || name === 'iex' || name === 'invoke-expression') return text(rest.join(' '), powershell);
  if (SHELL_PROGS.has(name)) {
    const k = rest.findIndex((x) => SHELL_CMD.test(x));
    return k >= 0 && text(rest.slice(k + 1).join(' '), name === 'powershell' || name === 'pwsh');
  }
  if (name === 'busybox') return claudeWords(rest, powershell, depth + 1);
  if (RUNS_PROGRAM.has(name)) return rest.some(claudeProgWord);
  if (INTERPRETERS.test(name)) {
    const k = rest.findIndex((x) => INTERP_STRING.test(x));
    if (k < 0) return false;
    const str = rest.slice(k + 1).join(' ');
    return text(str, false) || /['"`]claude(?:\.exe|\.cmd)?['"`]/i.test(str);
  }
  if (Object.hasOwn(PKG_SUBCOMMAND, name) && PKG_SUBCOMMAND[name].test(rest[0] || '')) {
    return rest.slice(1).some((x) => claudeWord(x) || (x.startsWith('-') && x.includes('=') && claudeWord(x.slice(x.indexOf('=') + 1))));
  }
  return false;
}
function textClaude(text, powershell, depth) {
  const raw = rawSegments(String(text), powershell);
  return (powershell ? splitAmp(raw) : raw).some((words) => claudeWords(words, powershell, depth));
}
function startsClaudeText(text, powershell) {
  try {
    return textClaude(text, powershell, 0);
  } catch {
    return true;
  }
}
// d10 (V-3): the key words of one send-keys / hc keys call typed one after the other: `c l a u d e Enter` types claude and a line end.
// Two readings, each joined without separators: the words as written (a key name that is none of the three below stays as its letters),
// and with every word of more than one character that types no white space dropped (a key name the guard does not know between letters
// of a program name: Escape, Up, F5, C-c). Enter / Return / KPEnter type a line end, Space a space, Tab a tab (herdr documents esc as
// the canonical Escape name, so Escape and esc are dropped like any other key name). A doubt is a refusal: either reading counts.
function keyReadings(words) {
  const lit = [];
  const bare = [];
  for (const w of words) {
    const s = String(w);
    const typed = /^(?:enter|return|kpenter)$/i.test(s) ? '\n' : /^space$/i.test(s) ? ' ' : /^tab$/i.test(s) ? '\t' : null;
    if (typed !== null) {
      lit.push(typed);
      bare.push(typed);
    } else {
      lit.push(s);
      if ([...s].length === 1) bare.push(s);
    }
  }
  return [lit.join(''), bare.join('')];
}
const startsClaudeKeys = (words, powershell) => keyReadings(words).some((t) => startsClaudeText(t, powershell));

// A herdr tab create is allowed only in one shape: a one-line command of its own, `herdr tab create <plain flags>`, with an
// optional MSYS_NO_PATHCONV=1 in front (bash), an optional capture ($t = ... in PowerShell; VAR=$(...) or VAR="$(...)" in bash,
// with an optional `| jq ...` / `| ConvertFrom-Json` inside) and an optional trailing # comment. Fail-closed: a command whose
// text has herdr as a word and tab next to create must be that shape, unless the words sit only in the arguments of a text
// program (git commit/tag/log, gh, echo, grep and the like: a commit message, a search).
const TAB_FORM = 'herdr tab create --workspace "$HERDR_WORKSPACE_ID" --no-focus --label <name> --cwd <dir> --env GHORC_ROLE=worker (PowerShell: --workspace $env:HERDR_WORKSPACE_ID)';
const TAB_SHAPE = `herdr tab create is allowed only as a one-line command of its own: ${TAB_FORM}; optional: MSYS_NO_PATHCONV=1 in front (bash), a capture ($t = ... in PowerShell, VAR=$(...) or VAR="$(...)" in bash, with | jq ... or | ConvertFrom-Json inside) and a trailing # comment. No ;, &&, |, newline, redirect, block, loop, wrapper (sh -c, Start-Process, xargs, eval, heredoc) or cd around it; values are plain words or quoted text, and the only variables are $PWD after --cwd and $HERDR_WORKSPACE_ID after --workspace`;
const MENTION = /\bherdr(?:\.exe)?\b[\s\S]*?\btab\s+create\b/i;
const HERDR_WORD = /^(?:.*[`({\\/])?herdr(?:\.exe)?$/i;
// herdr as a word: not part of a longer name (herdr-fixes.test.cjs) or a directory (.../herdr/x); a path to it counts
const HERDR_RAW = /(?<![\w.-])herdr(?:\.exe)?(?![\w.\\/-])/i;
const TAB_NEXT_CREATE = /\btab['"\s,@()]*create\b/i;
const failClosed = (t) => HERDR_RAW.test(t) && TAB_NEXT_CREATE.test(t);
const TEXT_PROGS = new Set(['gh', 'glab', 'echo', 'printf', 'write-output', 'write-host', 'grep', 'egrep', 'fgrep', 'rg', 'select-string', 'sls', 'findstr']);
const progName = (w) => String(w || '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
// git options that run a program or read one from config (a pager, a diff driver, a remote helper) or write a file (--output)
const GIT_RUNS = /^(?:-c|-O|--open-files-in-pager|--ext-diff|--textconv|--exec|--upload-pack|--receive-pack|--config-env|--exec-path|--output)/;
// A segment of a text program: its arguments are text, not commands. Only a bare program: no VAR=value or wrapper in front;
// git only as `git commit|tag|log|grep|show|notes` with no global option before the subcommand and no option that runs a
// program; gh/glab not for alias, extension or --shell. A redirect or a pipe into a shell is judged in usesTabCreate.
function isTextSegment(words) {
  let w = words;
  while (w.length && /^(?:time|nohup)$/i.test(w[0])) w = w.slice(1);
  if (!w.length || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) return false;
  const prog = progName(w[0]);
  if (prog === 'gh' || prog === 'glab') return !/^(?:alias|extension|ext)$/.test(w[1] || '') && !w.some((x) => /^--shell\b/.test(x));
  if (prog !== 'git') return TEXT_PROGS.has(prog);
  return /^(?:commit|tag|log|grep|show|notes)$/.test(w[1] || '') && !w.some((x) => GIT_RUNS.test(x));
}
// Programs that run their text: shells, eval, xargs, PowerShell's Invoke-Expression and Start-Process, an interpreter with -e/-c.
const RUNS_TEXT = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'busybox', 'wsl', 'cmd', 'pwsh', 'powershell', 'eval', 'exec', 'source', '.', 'xargs', 'parallel', 'iex', 'invoke-expression', 'invoke-command', 'icm', 'start-process', 'saps', 'start']);
const INTERPRETERS = /^(?:node|deno|bun|python[\d.]*|py|perl|ruby|php|osascript)$/;
function runsText(words) {
  let w = words;
  while (w.length && (/^(?:time|nohup|&)$/i.test(w[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]))) w = w.slice(1);
  for (const p of [progName(w[0]), progName(peelWrappers(w)[0])]) {
    if (RUNS_TEXT.has(p)) return true;
    if (INTERPRETERS.test(p) && w.some((x) => /^(?:-[ecrpE]|--eval|--print|eval|-command)$/i.test(x))) return true;
  }
  return false;
}
// What a text program may pipe into without running the text or writing a file (no less: -o/--log-file write one; sort and
// uniq only without -o/--output and with at most one positional, uniq's second one is its output file).
const PIPE_SINKS = new Set(['head', 'tail', 'more', 'wc', 'sort', 'uniq', 'cat', 'cut', 'tr', 'column', 'nl', 'fold', 'jq', 'select-object', 'select', 'out-string', 'out-host', 'out-null', 'measure-object', 'format-table', 'format-list', 'ft', 'fl']);
function isSink(words) {
  const prog = progName(words[0]);
  if (!PIPE_SINKS.has(prog)) return false;
  if (prog !== 'sort' && prog !== 'uniq') return true;
  const args = words.slice(1);
  return !args.some((x) => /^(?:-[A-Za-z]*o|--output)/.test(x)) && args.filter((x) => x === '-' || !/^-/.test(x)).length <= 1;
}
// An unquoted output redirect to anything but the null device or another stream (> run.sh, >> x, 2> x, &> x); the target
// must be exactly that (> nul.ps1 and > /dev/null.sh write files); $null and nul are the null device only in PowerShell, and
// bash paths are case-sensitive.
const NULL_TARGET = { sh: /^>?\s*(?:&\d+|\/dev\/null)(?=\s|$|[;|&)])/, ps: /^>?\s*(?:&\d+|\/dev\/null|\$null|nul)(?=\s|$|[;|&)])/i };
function writesFile(t, ps) {
  let s = t;
  for (let guard = 0; guard < 10000 && s; guard++) {
    const sc = scanLine(s, ps);
    if (!sc) return false;
    for (const { i, c } of sc.specials) if (c === '>' && s[i + 1] !== '>' && !NULL_TARGET[ps ? 'ps' : 'sh'].test(s.slice(i + 1))) return true;
    if (sc.comment < 0) return false;
    const nl = s.indexOf('\n', sc.comment);
    if (nl < 0) return false;
    s = s.slice(nl + 1);
  }
  return true;
}
// PowerShell: the bodies of $( ) subexpressions, also inside "..." and @"..."@ (they run there too), nested ones included.
function psCloseParen(s, k, d) {
  tooDeep(d);
  let depth = 1;
  for (let i = k; i < s.length; i++) {
    const c = s[i];
    if (c === '`') i++;
    else if (c === "'") {
      for (i++; i < s.length && s[i] !== "'"; i++);
      if (i >= s.length) return -1;
    } else if (c === '"') {
      for (i++; i < s.length; i++) {
        if (s[i] === '`' || (s[i] === '"' && s[i + 1] === '"')) i++;
        else if (s[i] === '"') break;
        else if (s[i] === '$' && s[i + 1] === '(') {
          const e = psCloseParen(s, i + 2, d + 1);
          if (e < 0) return -1;
          i = e;
        }
      }
      if (i >= s.length) return -1;
    } else if (c === '(') tooDeep(++depth);
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}
function psSubs(s, d = 0) {
  tooDeep(d);
  const out = [];
  // -> the index after the subexpression at i, or -1 when it does not close
  const sub = (i) => {
    const e = psCloseParen(s, i + 2, d + 1);
    if (e < 0) return -1;
    const body = s.slice(i + 2, e);
    out.push(body, ...psSubs(body, d + 1));
    return e;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const here = s[i - 1] === '@' && /^[ \t]*\r?\n/.test(s.slice(i + 1));
    if (c === '`') i++;
    else if (c === "'") {
      const e = here ? s.indexOf("\n'@", i) : s.indexOf("'", i + 1);
      if (e < 0) break;
      i = here ? e + 2 : e;
    } else if (c === '"') {
      const end = here ? s.indexOf('\n"@', i) : -1;
      let j = i + 1;
      for (; j < s.length; j++) {
        if (here ? j === end : s[j] === '"' && s[j + 1] !== '"') break;
        if (s[j] === '`' || (!here && s[j] === '"')) j++;
        else if (s[j] === '$' && s[j + 1] === '(') {
          const e = sub(j);
          if (e < 0) return out;
          j = e;
        }
      }
      i = here ? j + 2 : j;
    } else if (c === '$' && s[i + 1] === '(') {
      const e = sub(i);
      if (e < 0) return out;
      i = e;
    }
  }
  return out;
}
// The texts the shell runs: bash with heredoc bodies dropped (they are data unless fed to a shell: those are added) and with a
// substitution inside double quotes taken out of them; PowerShell with its subexpressions; encoded PowerShell.
function commandTexts(command, ps) {
  const raw = String(command);
  const texts = (ps ? [raw, ...psSubs(raw)] : [splitSubs(stripHeredocs(raw)), ...stdinScripts(raw)]).map((t) => ({ t, ps }));
  for (const t of encodedScripts(raw)) texts.push({ t, ps: true });
  return texts;
}
// Does the command run a herdr tab create? herdr as a command word with tab create after it, or the fail-closed words outside
// the arguments of a text program. A quote that does not close next to a mention counts. Backstop when the fail-closed words
// are in the text at all: a program that runs text (sh, eval, xargs, iex, node -e), a text program piped into anything but a
// text program or a plain sink (head, jq, Select-Object), or an output redirect to a file count as running it.
function usesTabCreate(command, ps) {
  const fc = failClosed(String(command));
  const residual = [];
  for (const { t, ps: p } of commandTexts(command, ps)) {
    const segs = rawSegments(t, p);
    if (segs.unclosed && MENTION.test(t)) return true;
    if (fc && writesFile(t, p)) return true;
    for (let k = 0; k < segs.length; k++) {
      const words = segs[k];
      for (let j = 0; j < words.length; j++) if (HERDR_WORD.test(words[j]) && /\btab\s+create\b/i.test(words.slice(j + 1).join(' '))) return true;
      const text = isTextSegment(words);
      // also without a short option glued to its value (-O'herdr ...' is the word -Oherdr ...)
      if (!text) residual.push(words.join(' '), words.map((x) => x.replace(/^-[A-Za-z]/, '')).join(' '));
      if (!fc) continue;
      if (runsText(words)) return true;
      const next = segs[k + 1];
      if (text && words.pipe && next && !isTextSegment(next) && !isSink(next)) return true;
    }
  }
  return fc && failClosed(residual.join('\n'));
}
// Unquoted characters that make a command more than one plain command: -> { specials: [{ i, c }], comment } or null (a quote
// does not close). bash: \ escapes, '...' literal, "..." with \ escapes; PowerShell: ` escapes, '...' with '', "..." with ` and "".
// $( and backticks count also inside double quotes.
function scanLine(s, ps) {
  const specials = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === (ps ? '`' : '\\')) i++;
    else if (c === "'") {
      for (i++; i < s.length; i++) {
        if (ps && s[i] === "'" && s[i + 1] === "'") i++;
        else if (s[i] === "'") break;
      }
      if (i >= s.length) return null;
    } else if (c === '"') {
      for (i++; i < s.length; i++) {
        if (s[i] === (ps ? '`' : '\\')) i++;
        else if (ps && s[i] === '"' && s[i + 1] === '"') i++;
        else if (s[i] === '"') break;
        else if ((s[i] === '$' && s[i + 1] === '(') || (!ps && s[i] === '`')) specials.push({ i, c: '$(' });
      }
      if (i >= s.length) return null;
    } else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) return { specials, comment: i };
    else if (c === '$' && s[i + 1] === '(') specials.push({ i, c: '$(' });
    else if (';&|<>(){}`'.includes(c) || (ps && c === ',')) specials.push({ i, c });
  }
  return { specials, comment: -1 };
}
// Every word of the canonical line with a $ outside single quotes (or a PowerShell @ splat) must be $PWD after --cwd or
// $HERDR_WORKSPACE_ID after --workspace.
const RAW_TOKEN = /(?:[^\s"']+|"(?:[^"\\`]|[\\`][\s\S])*"|'[^']*')+/g;
function plainVariables(body, ps) {
  const toks = body.match(RAW_TOKEN) || [];
  const pwd = ps ? /^"?\$PWD(?:[\\/][^"$`]*)?"?$/i : /^"?\$PWD(?:[\\/][^"$`]*)?"?$/;
  const ws = ps ? /^"?\$(?:env:)?HERDR_WORKSPACE_ID"?$/i : /^"?\$(?:env:)?HERDR_WORKSPACE_ID"?$/;
  const unquoted = (t) => {
    let out = '';
    let dq = false;
    for (let i = 0; i < t.length; i++) {
      if (t[i] === '"') dq = !dq;
      if (!dq && t[i] === "'") {
        const e = t.indexOf("'", i + 1);
        i = e < 0 ? t.length : e;
      } else out += t[i];
    }
    return out;
  };
  return toks.every((t, k) => {
    if (!unquoted(t).includes('$') && !(ps && t.startsWith('@'))) return true;
    const m = /^(--cwd|--workspace)=(.*)$/.exec(t);
    const [opt, val] = m ? [m[1], m[2]] : [toks[k - 1], t];
    return (opt === '--cwd' && pwd.test(val)) || (opt === '--workspace' && ws.test(val));
  });
}
const PIPE_TAIL = { sh: /^jq(?:\s+(?:'[^']*'|"[^"$`\\]*"|[\w.[\]-]+))*$/, ps: /^ConvertFrom-Json$/i };
// -> { words, msys } of the canonical form, or null
function canonicalTabCreate(command, ps) {
  let s = String(command).trim();
  if (/[\r\n]/.test(s)) return null;
  s = s.replace(/\$\{((?:env:)?\w+)\}/gi, (_m, v) => `$${v}`).replace(/\$\(pwd\)/g, '$PWD');
  let sc = scanLine(s, ps);
  if (!sc) return null;
  if (sc.comment >= 0) s = s.slice(0, sc.comment).trimEnd();
  let body = s;
  let capture = false;
  const m = ps ? /^\$[A-Za-z_]\w*\s*=\s*([\s\S]+)$/.exec(s) : /^[A-Za-z_]\w*=(?:\$\(([\s\S]*)\)|"\$\(([\s\S]*)\)")$/.exec(s);
  if (m) {
    body = (m[1] !== undefined ? m[1] : m[2]).trim();
    capture = true;
  }
  sc = scanLine(body, ps);
  if (!sc || sc.comment >= 0) return null;
  if (capture && sc.specials.length === 1 && sc.specials[0].c === '|') {
    const at = sc.specials[0].i;
    if (!PIPE_TAIL[ps ? 'ps' : 'sh'].test(body.slice(at + 1).trim())) return null;
    body = body.slice(0, at).trim();
    sc = scanLine(body, ps);
  }
  if (!sc || sc.specials.length || !plainVariables(body, ps)) return null;
  const segs = rawSegments(body, ps);
  if (segs.unclosed || segs.length !== 1) return null;
  let w = segs[0];
  let msys = false;
  if (!ps && w[0] === 'MSYS_NO_PATHCONV=1') {
    msys = true;
    w = w.slice(1);
  }
  if (w.length < 3 || !PROGRAMS.herdr.test(w[0]) || w[1] !== 'tab' || w[2] !== 'create') return null;
  return { words: w, msys };
}

// The tab-create lines of a command: the shape deny, or the --cwd values of the canonical form judged by cwdProblem (a tab
// create without --cwd is reported unless the cmd.cjs check already did).
const CWD_ASK = 'pass a plain absolute or relative path inside the project, or $PWD (a worktree under .claude/worktrees counts)';
function tabCreateLines(command, ctx, missingShown) {
  if (!usesTabCreate(command, ctx.powershell)) return [];
  const c = canonicalTabCreate(command, ctx.powershell);
  if (!c) return [TAB_SHAPE];
  const t = c.words;
  const dd = t.indexOf('--');
  const end = dd < 0 ? t.length : dd;
  if (t.slice(3, end).some((x) => x === '--help' || x === '-h') || !ctx.root) return []; // --help creates nothing
  const vals = [];
  for (let i = 3; i < end; i++) {
    if (t[i] === '--cwd') vals.push(i + 1 < end ? t[++i] : null);
    else if (t[i].startsWith('--cwd=')) vals.push(t[i].slice(6));
  }
  const out = [];
  const add = (x) => {
    if (x && !out.includes(x)) out.push(x);
  };
  if (!vals.length && !missingShown) add(soft(`--cwd is missing: without it the tab starts in the herdr server's directory, outside the project; ${CWD_ASK}`));
  for (const v of vals) add(v === null ? soft(`--cwd has no value: ${CWD_ASK}`) : cwdProblem(v, ctx, c.msys));
  return out;
}
// The session's directory: bash $PWD, ${PWD} and $(pwd) (case matters there: $pwd is another, unset variable); PowerShell
// reads $PWD in any case. PowerShell's $env:PWD is not it: that is the environment the client was started with.
const PWD_REF = /^(?:\$PWD|\$\{PWD\}|\$\(pwd\))(?=$|[\\/])/;
const PWD_REF_PS = /^(?:\$PWD|\$\{PWD\}|\$\(pwd\))(?=$|[\\/])/i;
// -> { abs } the directory a --cwd value names (normalized), or { text } the deny line when the guard cannot tell where it points.
// msys: bash with MSYS_NO_PATHCONV=1 (no /d/x rewrite).
function cwdResolve(val, ctx, msys = false) {
  const ask = CWD_ASK;
  if (val === null || val === undefined || val === '') return { text: `--cwd ${val == null ? '(unreadable)' : '""'} cannot be read by the guard: ${ask}` };
  let rel = val;
  let base = /^(?:[A-Za-z]:)?[\\/]/.test(val) ? '' : ctx.cwd || ctx.root;
  const m = (ctx.powershell ? PWD_REF_PS : PWD_REF).exec(val);
  if (m) {
    rel = val.slice(m[0].length).replace(/^[\\/]+/, '') || '.';
    base = ctx.cwd || ctx.root;
    if (rel.split(/[\\/]/).includes('..')) return { text: `--cwd ${val} leaves the session's directory with "..": ${ask}` };
  }
  if (/^~/.test(rel) || /[$%<>{}`()*?|;&"']/.test(rel)) return { text: `--cwd ${val} is a variable, an expansion or ~, so the guard cannot tell where it points: ${ask}` };
  // an absolute value is normalized before the compare. Git Bash rewrites /d/x to d:/x (not with MSYS_NO_PATHCONV=1); otherwise
  // a rooted path without a drive is on the drive of the session's directory, as Windows reads it.
  let abs;
  if (base) abs = path.resolve(base, rel);
  else {
    let p = !ctx.powershell && !msys ? rel.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:') : rel;
    const drive = /^([a-z]:)/.exec(projectKey(ctx.cwd || ctx.root));
    if (/^[\\/](?![\\/])/.test(p) && (ctx.powershell || msys) && drive) p = drive[1] + p;
    abs = /^[A-Za-z]:/.test(p) ? path.win32.normalize(p) : path.posix.normalize(p.replace(/\\/g, '/'));
  }
  return { abs };
}
const outsideText = (val, root) => `--cwd ${val} is outside the project (${root}): the guard would neither count nor watch the tab; start it in the project or a worktree under .claude/worktrees`;
// D-15 (d9, N-1): the start directory is the project's .git or .claude (or inside one), which holds the settings and hooks that steer sessions.
const D15 = (val, which) => `worker profile: --cwd ${val} is inside ${which} of the project, which holds the settings and hooks that steer sessions; start the worker in the project directory or in a worktree under .claude/worktrees.`;
// The real directory of a start directory, read in a child under the deadline of the run (a link or junction to a share that does not
// answer would hold this process past the hook's timeout). argv: root, dir (dir is textually inside root). -> { realRoot, realDir, link }:
// the real path of the longest existing prefix with the rest appended (a directory that does not exist yet is judged by its existing
// parent), and whether any existing component from the root down to the directory is a link or junction (lstat).
const REAL_DIR_CODE = [
  "const fs = require('fs'), path = require('path');",
  'const real = (p) => { let cur = path.resolve(p); const rest = [];',
  '  for (;;) { try { return path.join(fs.realpathSync.native(cur), ...rest.reverse()); } catch { const up = path.dirname(cur); if (up === cur) return path.resolve(p); rest.push(path.basename(cur)); cur = up; } } };',
  'const root = path.resolve(process.argv[1]); const dir = path.resolve(process.argv[2]);',
  'let link = false; let cur = root;',
  "if (process.argv[3] === '1') { try { if (fs.lstatSync(root).isSymbolicLink()) link = true; } catch (e) { if (!e || e.code !== 'ENOENT') link = true; } }", // a clone root must itself be a real directory (one that is not there is the clone rules' to refuse: K-1, K-3)
  "for (const part of path.relative(root, dir).split(path.sep).filter(Boolean)) { cur = path.join(cur, part); let st; try { st = fs.lstatSync(cur); } catch { break; } if (st.isSymbolicLink()) { link = true; break; } }",
  'process.stdout.write(JSON.stringify({ realRoot: real(root), realDir: real(dir), link }));',
].join('\n');
// The directory rule behind cwdProblem (d9): -> a deny line, or ''. abs: the directory as the guard resolved it; shown: how the text names it.
// 1. textually inside the project (all profiles, as before). 2. With the worker profile on, the directory as it really is: its real path
// is inside the real path of the project and no component on the way is a link or junction (else the "outside the project" text), and it
// is not the project's .git or .claude or inside one (D-15), compared without regard to case on win32 and darwin, except a worktree
// .claude/worktrees/<name> and what lies inside it (inside it its own .git and .claude are refused again). The project root itself needs
// no read. A read that fails or has no time left refuses with the "outside the project" text.
// d10 (V-1, V-5): on win32 a component with trailing dots or spaces is the same directory as the name without them for process creation
// (`.claude.` is `.claude`), while fs.existsSync and realpath do not find it. So every component below the project root is judged after
// they are removed, and a component that Windows resolves in a way the guard cannot model is refused with the outside text: nothing left
// of it, or . / .. only, an 8.3 short name (~ and digits), an alternate data stream colon, a reserved device name (also with an
// extension), and the \\?\ and \\.\ prefixes. -> the directory with the normalised names, or null (refused).
const WIN_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)(?:\..*)?$/i;
function winDir(abs, shown, root) {
  if (/^[\\/]{2}[?.][\\/]/.test(String(shown)) || /^[\\/]{2}[?.][\\/]/.test(String(abs))) return null;
  const base = path.resolve(root);
  const norm = [];
  for (const c of path.relative(base, path.resolve(abs)).split(/[\\/]/).filter(Boolean)) {
    const n = c.replace(/[. ]+$/, '');
    if (n === '' || n === '.' || n === '..' || /~\d/.test(n) || n.includes(':') || WIN_DEVICE.test(n)) return null;
    norm.push(n);
  }
  return path.join(base, ...norm);
}
// g7: a registered clone directory is judged by the same steps relative to the CLONE (base = the clone root, clone = true): the clone root
// must itself be a real directory (no link or junction), the real path of the start directory must be inside the real path of the clone
// root, no link or junction on the way down from it, and the clone's own .git and .claude (and what lies inside them) are D-15; a clone
// has no worktree exemption. The project's own rules (root, worktrees) are not applied to it. The refusals use the same texts.
function realDirProblem(abs, shown, ctx, base, clone) {
  let dir = path.resolve(abs);
  if (process.platform === 'win32') {
    dir = winDir(abs, shown, base);
    if (dir === null) return outsideText(shown, ctx.root);
  }
  abs = dir;
  if (!clone && normPath(path.resolve(abs)) === normPath(path.resolve(base))) return '';
  let r = null;
  try {
    r = JSON.parse(inChild(REAL_DIR_CODE, [path.resolve(base), path.resolve(abs), clone ? '1' : '0']));
  } catch {
    /* refused below */
  }
  if (!r || r.link || typeof r.realRoot !== 'string' || typeof r.realDir !== 'string' || !inside(r.realDir, r.realRoot)) return outsideText(shown, ctx.root);
  const fold = process.platform === 'win32' || process.platform === 'darwin' ? (x) => x.toLowerCase() : (x) => x;
  const parts = (from, to) => path.relative(from, to).split(/[\\/]/).filter(Boolean).map(fold);
  for (const p of [parts(path.resolve(base), path.resolve(abs)), parts(r.realRoot, r.realDir)]) {
    if (p[0] === '.git') return D15(shown, '.git');
    if (p[0] !== '.claude') continue;
    if (!clone && p[1] === 'worktrees' && p.length >= 3) {
      if (p[3] === '.git' || p[3] === '.claude') return D15(shown, p[3]);
      continue;
    }
    return D15(shown, '.claude');
  }
  return '';
}
// The registered clone directory a start directory lies in: with isolation.clone, a place under <D>/<name> (D: ctx.clones, the keys of
// the clones directory) -> the clone root <D>/<name> as the path was written, else null. The clones directory itself names no clone
// (the clone rules judge it). The textual belongs() of g6 is the same test on keys; here the case of the path is kept for the reads.
function cloneRootOf(abs, ctx) {
  if (!Array.isArray(ctx.clones) || !ctx.clones.length) return null;
  const a = slashes(path.resolve(abs)).replace(/^\/\/[?.]\/(?:UNC\/)?/i, '').replace(/\/+$/, '');
  const low = a.toLowerCase();
  for (const d of ctx.clones) {
    if (low === d) return { dir: true };
    if (!low.startsWith(`${d}/`)) continue;
    const name = a.slice(d.length + 1).split('/')[0];
    return name ? { root: path.resolve(`${a.slice(0, d.length)}/${name}`) } : { dir: true };
  }
  return null;
}
function dirProblem(abs, shown, ctx) {
  const cl = cloneRootOf(abs, ctx);
  if (cl) return cl.dir || !(ctx.s && ctx.s.profile) ? '' : realDirProblem(abs, shown, ctx, cl.root, true);
  if (!inside(abs, ctx.root)) return ctx.s && ctx.s.profile ? outsideText(shown, ctx.root) : soft(outsideText(shown, ctx.root));
  if (!(ctx.s && ctx.s.profile)) return '';
  return realDirProblem(abs, shown, ctx, path.resolve(ctx.root), false);
}
// THE rule for a --cwd (step H-1 of d8, d9 N-1): inside the project, a worktree under .claude/worktrees included, and with isolation.clone
// also a place under the clones directory (the one exemption for a clone directory, see cloneRootOf; whether a given clone is the right
// one for the name is the clone rules, checkClone), judged as the directory it really is (dirProblem). Called from tabCreateLines
// (herdr tab create) and from hcCwdProblems (a profiled hc run), one place per start kind.
function cwdProblem(val, ctx, msys = false) {
  const r = cwdResolve(val, ctx, msys);
  if (r.text) return r.text;
  return dirProblem(r.abs, val, ctx);
}

// The names an hc close aims at: `hc kill <name>` and `hc rm <name>` (lowercase).
function hcCloseNames(command, powershell) {
  const out = [];
  if (!/\bhc(?:\.exe)?\b/i.test(String(command))) return out;
  for (const seg of segments(readable(command), { powershell })) {
    const c = cliTokens(seg);
    if (!c || c.prog !== 'hc') continue;
    const { pos } = scan(c.tokens, 1, c.tokens.length, HC_VALUE_OPTS);
    if (pos.length > 1 && /^(?:kill|rm)$/i.test(pos[0].t) && !unknownValue(pos[1].t) && !out.includes(pos[1].t.toLowerCase())) out.push(pos[1].t.toLowerCase());
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Lists (hc ls / herdr agent list) as entries { name, status, cwd, pane, tab, address, parent }
function parseHerdrList(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (j && j.error && j.error.code === 'server_not_running') return [];
  const list = j && j.result && j.result.agents;
  if (!Array.isArray(list)) return null;
  return list
    .filter((a) => a && typeof a === 'object')
    .map((a) => ({
      name: String(a.name == null ? '' : a.name),
      status: String(a.agent_status == null ? '' : a.agent_status).toLowerCase(),
      cwd: String(a.cwd == null ? '' : a.cwd),
      pane: String(a.pane_id == null ? '' : a.pane_id),
      tab: String(a.tab_id == null ? '' : a.tab_id),
      workspace: String(a.workspace_id == null ? '' : a.workspace_id).toLowerCase(),
      address: '',
      parent: '',
      session: a.agent_session && a.agent_session.value ? String(a.agent_session.value) : '',
    }));
}

function parseHcList(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  const list = j && j.terminals;
  if (!Array.isArray(list)) return null;
  return list
    .filter((t) => t && typeof t === 'object' && String(t.state == null ? '' : t.state).toLowerCase() === 'live')
    .map((t) => ({
      name: String(t.name == null ? '' : t.name),
      status: String(t.status == null ? '' : t.status).toLowerCase(),
      cwd: String(t.cwd == null ? '' : t.cwd),
      pane: '',
      tab: '',
      address: String(t.address == null ? '' : t.address),
      parent: String(t.parent == null ? '' : t.parent),
      agent: String(t.agent == null ? '' : t.agent),
      session: '',
    }));
}

// A directory in one comparable form: separators as "/", a \\?\ or //?/ prefix dropped, a Git-Bash /c/x as c:/x, no trailing "/",
// lower case, a worktree under <root>/.claude/worktrees read as <root>.
const projectKey = (d) =>
  String(d || '')
    .replace(/\\/g, '/')
    .replace(/^\/\/[?.]\/(?:UNC\/)?/i, '')
    .replace(/^\/([a-z])(?=\/|$)/i, '$1:')
    .replace(/\/+$/, '')
    .replace(/\/\.claude\/worktrees\/.*$/i, '')
    .toLowerCase();
function inside(cwd, root) {
  const c = projectKey(cwd);
  const r = projectKey(root);
  return Boolean(c) && Boolean(r) && (c === r || c.startsWith(`${r}/`));
}
// A directory counts as this project's when it is inside the root or, with isolation.clone, under the clones directory of the project
// (clones: the keys of clonesKey, [] when the key is off, so the result is `inside` alone then).
function belongs(cwd, root, clones) {
  if (inside(cwd, root)) return true;
  if (!Array.isArray(clones) || !clones.length) return false;
  const c = projectKey(cwd);
  return Boolean(c) && clones.some((d) => c === d || c.startsWith(`${d}/`));
}

// An entry of herdr's list belongs to its workspace_id, else to the workspace in front of the ":" of its pane id; unknown counts as inside.
const inWorkspace = (e, workspace) => {
  if (!workspace) return true;
  if (e.workspace) return e.workspace === workspace;
  return !e.pane || !String(e.pane).includes(':') || wsOfPane(e.pane) === workspace;
};

// The project's worker tabs: entries with a policy-valid worker name; herdr by workspace (when known) and cwd, hc by parent or cwd.
function inventory(entries, kind, { root, self, leadPrefix, talkPrefix, workspace, clones }) {
  return entries
    .filter((e) => kind !== 'herdr' || inWorkspace(e, workspace))
    .map((e) => ({ ...e, parsed: parseName(String(e.name).toLowerCase(), leadPrefix, talkPrefix) })) // names compare case-insensitively here; the policy is for new starts
    .filter((e) => e.parsed.ok && e.parsed.role === 'worker')
    .filter((e) => (kind === 'hc' ? Boolean(self && e.parent === self) || belongs(e.cwd, root, clones) : belongs(e.cwd, root, clones)));
}

// Live agents in this workspace and project whose names are not valid for the policy (this session's own tab is never one).
function badNames(entries, kind, { root, self, session, leadPrefix, talkPrefix, workspace, clones }) {
  return entries
    .filter((e) => (kind === 'hc' ? Boolean(e.agent) && e.address !== self && ((Boolean(self) && e.parent === self) || belongs(e.cwd, root, clones)) : inWorkspace(e, workspace) && belongs(e.cwd, root, clones) && !(session && e.session === session)))
    .filter((e) => !parseName(String(e.name).toLowerCase(), leadPrefix, talkPrefix).ok);
}

// The own herdr workspace. First the row of this session in the live list (entries, matched by session id): a pane the owner
// moved gets a new id in another workspace, while this process keeps the old ids in its env. Else the env: the prefix of
// HERDR_PANE_ID ("w4:p1" -> "w4"); HERDR_WORKSPACE_ID alone is taken as it is; when both are set and disagree, or neither
// is, it is unknown ('') and only the presence checks apply (herdr documents the ids as w1 and w1:p1).
function ownWorkspace(env = process.env, entries = null, session = '') {
  if (session && Array.isArray(entries)) {
    const me = entries.find((e) => e && e.session && e.session === session);
    const w = me ? me.workspace || wsOfPane(me.pane) : '';
    if (w) return String(w).toLowerCase();
  }
  const ws = String(env.HERDR_WORKSPACE_ID || '').trim().toLowerCase();
  const pane = wsOfPane(String(env.HERDR_PANE_ID || '').trim());
  if (pane) return ws && ws !== pane ? '' : pane;
  return ws;
}

// ---------------------------------------------------------------------------------------------------------------------
// PreToolUse: the rules
const ENV_EXAMPLE = process.platform === 'win32' ? '"C:\\Program Files\\Git\\usr\\bin\\env.exe"' : 'env';
// a blanked quoted value is shown as "...", the blanked prompt (the last word) as "<task>"
const show = (tokens) => tokens.map((t, i) => (t === '""' ? (i === tokens.length - 1 ? '"<task>"' : '"..."') : t)).join(' ');

function suggestName(label, role, talkPrefix = 'talk-') {
  const s = String(label == null ? '' : label).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, MAX_NAME);
  const talk = role === 'interlocutor' && talkPrefix ? talkPrefix : '';
  return s && parseName(s, role === 'lead' ? 'lead-' : '', talk).ok ? s : role === 'lead' ? 'lead-<name>' : talk ? `${talk}<name>` : '<pkg>-<kind>';
}

// Violations of the claude arguments (model alias, effort, -n equal to the tab name, permission args) and the fixed list.
// name: the tab name (a suggestion when it is not valid); cmp: whether -n is compared with it.
// The start row of the Routing table (skill ghorc:lead) by the role a tab name carries: the corrected form of a start
// that misses --model or --effort uses it, so a pasted fix never puts a Sonnet role on Opus.
const ROLE_ROW = {
  lead: ['opus', 'medium'],
  implementer: ['sonnet', 'medium'],
  reviewer: ['sonnet', 'medium'],
  'reviewer-critical': ['opus', 'medium'],
  scout: ['sonnet', 'medium'],
  integrator: ['sonnet', 'medium'],
  release: ['sonnet', 'medium'],
  consult: ['sonnet', 'low'],
  media: ['sonnet', 'medium'],
  'log-reader': ['haiku', 'medium'],
  'finding-verifier': ['opus', 'medium'],
};
// An interlocutor starts on the row of the lead (the owner talks to it like to a lead); its permission args are the worker's.
function roleRow(name, leadPrefix, talkPrefix) {
  const p = name ? parseName(String(name).toLowerCase(), leadPrefix, talkPrefix) : null;
  if (!p || !p.ok) return ['sonnet', 'medium'];
  return ROLE_ROW[p.role === 'lead' || p.role === 'interlocutor' ? 'lead' : p.kind] || ['sonnet', 'medium'];
}

// Refusals that guards.tabs.mode and the escape may let through (lib/guard.cjs). Each is marked where it is written; every
// other one is hard (a missing GHORC_ROLE, the worker profile and clones, an unreadable shape, a blocked dialog, a raw spawn),
// so a rule added later stays hard until someone marks it. Hardness belongs to each violation, never to its text: a soft one is
// {soft, text}, a hard one a plain string.
const soft = (text) => ({ soft: true, text });
// The last refusal that held soft violations only; cleared at the start of each check.
let softReason = null;
// Whether a refusal of checkCommand or checkWorkerCommand holds soft violations only.
const isSoft = (reason) => softReason !== null && reason === softReason;
// The "- " lines of one refusal. Every violation goes through line(); done() keeps the verdict for isSoft.
function refusal() {
  softReason = null;
  let hard = false;
  return {
    line(x) {
      if (typeof x !== 'string') return `- ${x.text}`;
      hard = true;
      return `- ${x}`;
    },
    done(reason) {
      softReason = hard ? null : reason;
      return reason;
    },
  };
}

function checkClaudeArgs(args, name, permArgs, v, leadPrefix = 'lead-', talkPrefix = 'talk-') {
  const fixed = args.slice();
  const [rowModel, rowEffort] = roleRow(name, leadPrefix, talkPrefix);
  const val = (names) => {
    for (let i = 0; i < args.length; i++) {
      const t = args[i];
      for (const n of names) {
        if (t === n) return { v: args[i + 1], at: i + 1, inline: false };
        if (t.startsWith(`${n}=`)) return { v: t.slice(n.length + 1), at: i, inline: true, n };
      }
    }
    return null;
  };
  const set = (hit, value) => {
    if (hit.inline) fixed[hit.at] = `${hit.n}=${value}`;
    else fixed[hit.at] = value;
  };

  const model = val(['--model']);
  if (!model) {
    v.push(soft('--model is missing: pass --model <opus|sonnet|haiku|fable> (an alias follows the newest model)'));
    fixed.unshift('--model', rowModel);
  }
  const effort = val(['--effort']);
  if (!effort) {
    v.push(soft('--effort is missing: pass --effort <low|medium|high|xhigh|max>'));
    fixed.push('--effort', rowEffort);
  } else if (!unknownValue(effort.v) && !EFFORTS.includes(effort.v.toLowerCase())) {
    v.push(soft(`--effort ${effort.v} is not one of ${EFFORTS.join(', ')}`));
    set(effort, rowEffort);
  }
  const have = new Set(args.flatMap((t) => (t.startsWith('--') && t.includes('=') ? [t.slice(0, t.indexOf('=')), t.slice(t.indexOf('=') + 1)] : [t])));
  const missing = permArgs.filter((a) => !have.has(a));
  if (missing.length) {
    v.push(soft(`permission arguments are missing: ${missing.join(' ')}`));
    fixed.push(...missing);
  }
  // a blanked prompt ("") stays last
  const prompt = fixed.filter((t) => t === '""');
  return [...fixed.filter((t) => t !== '""'), ...prompt];
}

function nameViolation(name, leadPrefix, what, talkPrefix) {
  const p = parseName(name, leadPrefix, talkPrefix);
  return p.ok ? null : `${what} "${name}" is not allowed (${p.why}); ${POLICY_TEXT} (${leadPrefix}<name>)`;
}

// A claude program word (claude, claude.exe, .cmd, .ps1, with or without a path) behind a program of an hc run that is not claude:
// nothing in front of it is checked (GHORC_ROLE, --model, --effort, -n, the permission args). It is judged only where claude can be
// the program of what runs: behind a program that runs another program (RUNNERS: nohup, timeout, sudo, xargs ... and a NAME=value
// word, which needs env in front), behind a package runner (npx claude: the program it runs), inside the command string of a shell
// (claude as the program of a command of the string), and as a substitution or variable whose text says claude. Behind any other
// program claude is an argument (grep claude x, node claude, docker run --name claude img).
const SHELL_PROGS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'cmd', 'pwsh', 'powershell']);
const SHELL_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', 'time', '!', '{']);
const SHELL_CMD =/^(?:-[A-Za-z]*c|\/[ckr]|-command)$/i; // the option that takes the command string; sh ./claude has none
const QUOTED_AFTER_ENV = 'a quoted word after env cannot be read (it may be an env option, a NAME=value word or the program): write the env options and NAME=value words unquoted';
const SPLIT_QUOTED = 'a quoted env -S string in front of hc or herdr cannot be read: write the hc or herdr command without env -S';
const TAIL = 'start claude directly or behind env with plain NAME=value words';
const runName = (w) => progName(w).replace(/\.(?:cmd|bat)$/, '');
// the words of a command string (decoded, after the -c / /c / -Command option): does claude run as the program of one of its commands?
function stringRunsClaude(words) {
  const k = words.findIndex((w) => SHELL_CMD.test(w));
  if (k < 0) return false;
  return words
    .slice(k + 1)
    .join(' ')
    .replace(/["']/g, '')
    .split(/[;&|()`\n]+/)
    .some((seg) => {
      let w = seg.trim().split(/\s+/);
      if (w[0] === '&') w = w.slice(1);
      // shell keywords and grouping words in front of the program (if, then, do, while, !, {, ...) are skipped, before and after the wrappers
      const skip = () => {
        while (w.length && SHELL_KEYWORDS.has(w[0])) w = w.slice(1);
      };
      skip();
      w = peelWrappers(w, RUNNER_VALUE);
      skip();
      return w.length > 0 && CLAUDE.test(w[0]);
    });
}
// An env -S string with a space in it in front of the program: the string was quoted, cmd.cjs blanked it, so the hc or herdr
// inside it is not seen as a start. The words up to the first hc / herdr word are looked at; the string has to say hc or herdr.
function envSplitQuoted(words) {
  for (let i = 0; i < words.length; i++) {
    if (PROGRAMS.hc.test(words[i]) || PROGRAMS.herdr.test(words[i])) return false;
    const m = /^(?:-[iv0]*S|--split-string=?)([\s\S]*)$/.exec(words[i]);
    const val = m ? (m[1] !== '' ? m[1] : words[i + 1]) : undefined;
    if (val !== undefined && /\s/.test(val) && HC_HERDR_WORD.test(val)) return true;
  }
  return false;
}
const hiddenSplit = (command, powershell) => rawSegments(command, powershell).some(envSplitQuoted);
// What the decoded words of an hc run show and the blanked segment does not: a quoted word that hides the start (env "-i" ...,
// env "GHORC_ROLE=worker" claude), a quoted env -S string, and a claude program behind a program (see above). Only when a blanked
// hc run was found at all (cmds), so text that merely contains the words (a heredoc) is not judged. -> reasons
const AMP_AFTER_RUN = '`&` ends the hc run there, so the program after it would run in the lead\'s own shell and not in the tab: write the program (env GHORC_ROLE=worker claude ...) directly after the hc run options';
// PowerShell: a mid-line `&` (a word `&`, or `&` glued to the next word) ends the statement, so the words after it are a command of
// their own (rawSegments keeps a lone & inside the segment: the call operator). A leading `&` stays the call operator.
function splitAmp(segs) {
  const out = [];
  for (const words of segs) {
    let cur = [];
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (i > 0 && /^&(?:[^\s&]+)?$/.test(w)) { // not a quoted string that starts with `& ` (powershell -Command "& claude ...")
        cur.ampNext = w.length > 1 ? w.slice(1) : words[i + 1] || ''; // the first word of what follows the `&`
        out.push(cur);
        cur = w.length > 1 ? [w.slice(1)] : [];
      } else cur.push(w);
    }
    out.push(cur);
    if (words.pipe) out[out.length - 1].pipe = true;
  }
  return out.filter((w) => w.length);
}
// A decoded token against a blanked one: the same word, the same word behind a quoted program path, or a blanked quoted word.
const sameWord = (d, b) => d === b || b.includes('""') || d.replace(/^.*[\\/]/, '').toLowerCase() === b.toLowerCase();
const sameRun = (d, b) => d.length === b.length && d.every((t, i) => i === 0 || sameWord(t, b[i]));
// The blanked hc run (hcs, parseCommand) that a decoded hc run is the same text as, or null when that cannot be told for certain.
// A run whose words are the same in both readings, or a command with one run in each reading, pairs at once; with more runs they are
// paired by position when both readings found the same number and every word agrees, else by the one blanked run whose words agree.
// Never by "some other run is a claude start": a correct start next to a hidden one must not switch the check off for it.
function blankedPartner(r, key, decoded, hcs) {
  const same = hcs.find((p) => p.tokens.join(' ') === key);
  if (same) return same;
  if (decoded.length === 1 && hcs.length === 1) return hcs[0];
  const at = decoded.indexOf(key);
  if (decoded.length === hcs.length && at >= 0 && sameRun(r.tokens, hcs[at].tokens)) return hcs[at];
  const cand = hcs.filter((p) => sameRun(r.tokens, p.tokens));
  return cand.length === 1 ? cand[0] : null;
}
function rawRunReasons(command, powershell, cmds) {
  const hcs = cmds.filter((p) => p.type === 'hc-run');
  const out = [];
  const raw = rawSegments(command, powershell);
  const segs = powershell ? splitAmp(raw) : raw;
  // the decoded hc runs, one per distinct text and in order, as parseCommand lists the blanked ones
  const decoded = [];
  if (hcs.length) {
    for (const words of segs) {
      const c = cliTokens(words) || cliTokens(peelWrappers(words));
      if (!c || c.prog !== 'hc') continue;
      const r = parseHc(c.tokens, c.tokens.map((t) => t.toLowerCase()));
      if (r && !decoded.includes(r.tokens.join(' '))) decoded.push(r.tokens.join(' '));
    }
  }
  for (let n = 0; n < segs.length; n++) {
    const words = segs[n];
    if (envSplitQuoted(words)) out.push(SPLIT_QUOTED);
    const c = cliTokens(words) || cliTokens(peelWrappers(words));
    if (!c) continue;
    if (c.prog !== 'hc' || !hcs.length) continue;
    const r = parseHc(c.tokens, c.tokens.map((t) => t.toLowerCase()));
    if (!r) continue;
    if (words.ampNext !== undefined && (ENV_BIN.test(words.ampNext) || CLAUDE.test(words.ampNext))) out.push(AMP_AFTER_RUN);
    const key = r.tokens.join(' ');
    if (r.claude || r.envBad) {
      const partner = blankedPartner(r, key, decoded, hcs);
      if ((r.claude && !(partner && partner.claude)) || (r.envBad && !(partner && partner.envBad))) out.push(QUOTED_AFTER_ENV);
      continue;
    }
    if (r.progIdx >= r.tokens.length) continue;
    let k = r.progIdx;
    if (r.tokens[k] === '&' && k + 1 < r.tokens.length) k++; // PowerShell call operator
    const prog = r.tokens[k];
    const rest = r.tokens.slice(k + 1);
    const name = runName(prog);
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(prog)) {
      if (rest.some((w) => CLAUDE.test(w))) out.push(`${prog} in front of claude needs env: write env ${prog} claude ...`);
    } else if (prog[0] === '$' || prog[0] === '`') {
      // a substitution (the segmenter cuts $( ... ) into the next segment) or a variable that says claude
      const text = prog === '$' ? (segs[n + 1] || []).join(' ') : prog[0] === '`' ? r.tokens.slice(k).join(' ') : prog;
      if (/claude/i.test(text)) out.push(`the program is a substitution or variable that says claude: ${TAIL}`);
    } else if (RUNNERS.has(name)) {
      if (rest.some((w) => CLAUDE.test(w))) out.push(`claude behind ${name} cannot be checked: ${TAIL}`);
    } else if (PKG_RUNNERS.has(name)) {
      const w = peelWrappers(r.tokens.slice(k), RUNNER_VALUE);
      if (w.length && CLAUDE.test(w[0])) out.push(`claude behind ${name} cannot be checked: ${TAIL}`);
    } else if (SHELL_PROGS.has(name) && stringRunsClaude(rest)) {
      out.push(`claude inside the command string of ${name} cannot be checked: ${TAIL}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Worker profile (isolation.workerProfile). lib/profile.cjs derives the words from the config and this machine (tabs-guard puts
// them into the settings as profileWords, profileEnv, outbox and state); this part only compares the command with them. It runs
// for a worker start (hc run of claude, herdr agent start) and for the herdr tab create of a worker tab, never for a lead
// (lead-*) or a long-lived tab. With the profile on a start that cannot be proven right is refused: the claude words as one run
// (D-1), no option outside the allow-list (D-2, AM-1), each profile option once (D-3), the environment words (D-4, D-5, D-6, AM-2),
// and last the start state (the pre-start check), whose text is the violation.
const profileLib = () => require('./profile.cjs');
const sameVar = (a, b) => (process.platform === 'win32' ? String(a).toUpperCase() === String(b).toUpperCase() : a === b);
const nameOfWord = (w) => (String(w).includes('=') ? String(w).slice(0, String(w).indexOf('=')) : String(w));
const optNameOf = (t) => (t.startsWith('--') && t.includes('=') ? t.slice(0, t.indexOf('=')) : t);
const isOptWord = (t) => t.length > 1 && t[0] === '-';

// The claude options of an argument list: [{ i, end, name, inline }], `end` the last word that belongs to the option. The profile
// options take what they take (--tools is variadic: words up to the next one that starts with -, the flag none, the rest one);
// -n, --name, --model, --effort take one; any other option takes one word when claudeHasPrompt knows it does, else none.
function walkClaudeOpts(args, lib) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (!isOptWord(t)) continue;
    const name = optNameOf(t);
    const inline = name !== t;
    let end = i;
    if (!inline) {
      if (name === '--strict-mcp-config') end = i;
      else if (name === '--tools') while (end + 1 < args.length && !args[end + 1].startsWith('-')) end++;
      else if (lib.ALLOWED_WITH_PROFILE.includes(name) || lib.SINGLE_WITH_PROFILE.includes(name) || CLAUDE_VALUE_OPTS.has(name) || CLAUDE_VARIADIC.has(name)) end = Math.min(i + 1, args.length - 1);
    }
    out.push({ i, end, name, inline });
    i = end;
  }
  return out;
}

// The arguments of the corrected form: every profile option and every option outside the allow-list is taken out, then the claude
// words go in before the first positional word (the task prompt), or at the end.
function withProfileWords(args, words, lib) {
  const entries = walkClaudeOpts(args, lib);
  const drop = new Set();
  const covered = new Set();
  for (const e of entries) {
    const bad = lib.SINGLE_WITH_PROFILE.includes(e.name) || !lib.ALLOWED_WITH_PROFILE.includes(e.name);
    for (let k = e.i; k <= e.end; k++) {
      covered.add(k);
      if (bad) drop.add(k);
    }
  }
  const kept = [];
  let at = -1;
  for (let i = 0; i < args.length; i++) {
    if (drop.has(i)) continue;
    if (at < 0 && !covered.has(i)) at = kept.length;
    kept.push(args[i]);
  }
  if (at < 0) at = kept.length;
  return [...kept.slice(0, at), ...words, ...kept.slice(at)];
}

// The decoded reading (quotes read, cmd.cjs blanks them) of the same start as p: a quoted word that is an option for claude
// ("--dangerously-skip-permissions") is a positional word in the blanked tokens. null when none pairs with p.
function decodedPartner(p, ctx) {
  if (!ctx.command) return null;
  try {
    const raw = rawSegments(ctx.command, ctx.powershell);
    for (const words of ctx.powershell ? splitAmp(raw) : raw) {
      const q = parseSegment(words) || parseSegment(peelWrappers(words));
      if (q && q.type === p.type && sameRun(q.tokens, p.tokens)) return q;
    }
  } catch {
    /* the blanked reading stands */
  }
  return null;
}

// D-8: a variable or a substitution among the words of a worker start (the guard cannot see what it becomes). maskSubst swaps each
// $(...), ${...}, backtick span (bash) and @(...) (PowerShell) outside single quotes for a plain placeholder word, so the word
// reading below sees it as one word; the table gives the original text back.
const SUB_MARK = '$__ghorc_sub';
function maskSubst(command, powershell) {
  const s = String(command);
  const subs = [];
  const close = (at, open, shut) => {
    let d = 0;
    for (let k = at; k < s.length; k++) {
      if (s[k] === open) d++;
      else if (s[k] === shut && --d === 0) return k;
    }
    return s.length - 1;
  };
  let out = '';
  let sq = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (sq) {
      out += c;
      if (c === "'") sq = false;
      continue;
    }
    if (c === "'") {
      sq = true;
      out += c;
      continue;
    }
    if (((c === '\\' && !powershell) || (c === '`' && powershell)) && i + 1 < s.length) {
      out += c + s[i + 1];
      i++;
      continue;
    }
    let end = -1;
    if (c === '$' && s[i + 1] === '(') end = close(i + 1, '(', ')');
    else if (c === '$' && s[i + 1] === '{') end = close(i + 1, '{', '}');
    else if (c === '`' && !powershell) end = s.indexOf('`', i + 1) < 0 ? s.length - 1 : s.indexOf('`', i + 1);
    else if (c === '@' && powershell && s[i + 1] === '(') end = close(i + 1, '(', ')');
    if (end >= 0) {
      out += `${SUB_MARK}${subs.length}__`;
      subs.push(s.slice(i, end + 1));
      i = end;
      continue;
    }
    out += c;
  }
  return { text: out, subs };
}
const VAR_WORD = /\$[A-Za-z_0-9{(@*#?!$^-]|`|%[A-Za-z_][A-Za-z0-9_]*%/;
const hasVar = (w, powershell) => VAR_WORD.test(w) || (powershell && /^@[A-Za-z_(]/.test(w));
const progBase = (w) => String(w).replace(/^.*[\\/]/, '').toLowerCase();
const takesValue = (o) => CLAUDE_VALUE_OPTS.has(o) || CLAUDE_VARIADIC.has(o) || ['-u', '--unset', '-S', '-C'].includes(o); // the option lists are defined further down
// the words of a claude start judged by D-8 (the environment words and the claude arguments, the quoted task prompt left out), or
// null when the segment is not a claude start of that kind. quotedLast: the last claude argument is a quoted word (blanked "").
const WS_EXEMPT = /^(?:\$(?:env:)?HERDR_WORKSPACE_ID|\$\{HERDR_WORKSPACE_ID\})$/i;
function judgedWords(words, quotedLast, kind) {
  const lc = words.map(progBase);
  const cut = (sl) => (quotedLast && sl.length && !sl[sl.length - 1].startsWith('-') && !(sl.length > 1 && takesValue(sl[sl.length - 2])) ? sl.slice(0, -1) : sl);
  if (kind === 'tab') {
    // herdr tab create: every word but the value of --workspace when that is the own-workspace variable
    const tb = lc.findIndex((b, k) => /^herdr(?:\.exe)?$/.test(b) && words[k + 1] === 'tab' && words[k + 2] === 'create');
    if (tb < 0) return null;
    const dd = words.indexOf('--', tb + 3);
    const out = [];
    for (let k = tb + 3; k < (dd < 0 ? words.length : dd); k++) {
      const w = words[k];
      if (w === '--workspace' && WS_EXEMPT.test(words[k + 1] || '')) k++;
      else if (!(/^--workspace=/.test(w) && WS_EXEMPT.test(w.slice(w.indexOf('=') + 1)))) out.push(w);
    }
    return out;
  }
  const hc = lc.findIndex((b, k) => /^hc(?:\.exe)?$/.test(b) && words[k + 1] === 'run');
  if (hc >= 0) {
    const j = lc.findIndex((b, k) => k > hc + 1 && /^claude(?:\.(?:exe|cmd|bat|ps1))?$/.test(b));
    if (j < 0) return null;
    const e = lc.findIndex((b, k) => k > hc + 1 && k < j && /^env(?:\.exe)?$/.test(b));
    // the value of --cwd (in front of the environment words) is judged like every word after it
    const cwd = [];
    for (let k = hc + 2; k < (e >= 0 ? e : j); k++) {
      if (words[k] === '--cwd' && k + 1 < words.length) cwd.push(words[k + 1]);
      else if (words[k].startsWith('--cwd=')) cwd.push(words[k].slice(6));
    }
    return [...cwd, ...cut(words.slice(e >= 0 ? e : j))];
  }
  const ag = lc.findIndex((b, k) => /^herdr(?:\.exe)?$/.test(b) && words[k + 1] === 'agent' && words[k + 2] === 'start');
  if (ag >= 0) {
    const kind = words.findIndex((w, k) => k > ag + 2 && (/^--kind=claude$/i.test(w) || (w === '--kind' && /^claude$/i.test(words[k + 1] || ''))));
    if (kind < 0) return null;
    const dd = words.indexOf('--', ag + 3);
    return dd < 0 ? [] : cut(words.slice(dd + 1));
  }
  return null;
}
function variableWords(command, powershell, quotedLast, kind) {
  const { text, subs } = maskSubst(command, powershell);
  const back = (w) => w.replace(/\$__ghorc_sub(\d+)__/g, (_m, n) => subs[Number(n)] || '');
  const bad = [];
  try {
    const raw = rawSegments(text, powershell);
    for (const words of powershell ? splitAmp(raw) : raw) {
      const sl = judgedWords(words.map(back), quotedLast, kind);
      for (const w of sl || []) if (hasVar(w, powershell) && !bad.includes(w)) bad.push(w);
    }
  } catch {
    /* the other checks stand */
  }
  return bad;
}
const D8 = (w) => `worker profile: ${w} is a variable or substitution in a worker start; while isolation.workerProfile is on the guard must see every word as it will run. Write the value out.`;

// D-10: the program of a profiled hc worker start. The pre-start verdict was earned by one claude program (its recorded id), so the
// start runs the bare word `claude` (`claude.exe` on win32, which is how the lead skill prints it) or exactly that path (compared as the
// file system does: slashes alike, case-insensitive on win32). Another directory, claude.cmd, claude.ps1 or a relative path is refused.
const normPath = (x) => (process.platform === 'win32' ? String(x).replace(/\\/g, '/').toLowerCase() : String(x).replace(/\\/g, '/'));
function recordedClaude(root, lib) {
  try {
    const v = lib.readVerdict(root);
    if (v && v.claude && typeof v.claude.id === 'string' && v.claude.id) return v.claude.id;
  } catch {
    /* the live lookup below */
  }
  try {
    // findClaude stats the directories of PATH (a UNC or drive path that does not answer would hold this process past the hook's
    // timeout, which lets the command through): it runs in a child that the one deadline of the run bounds
    const c = JSON.parse(inChild('process.stdout.write(JSON.stringify(require(process.argv[1]).findClaude(process.env)))', [require.resolve('./profile.cjs')]));
    if (c && typeof c.id === 'string') return c.id;
  } catch {
    /* none recorded (also: no time left, so the start is refused by D-10) */
  }
  return '';
}
const programOk = (prog, recorded) => (process.platform === 'win32' ? /^claude(?:\.exe)?$/i : /^claude$/).test(prog) || (recorded !== '' && normPath(prog) === normPath(recorded));
const D10 = (prog, recorded) => `worker profile: ${prog} is not the claude program the pre-start check ran (${recorded || 'none recorded'}); start the worker with the word claude or with that exact path.`;
// The --cwd values of a start the profile judges, as the guard reads them: { vals: [string | null], msys }. herdr tab create: the words
// of its canonical one-line shape (none when the shape does not hold, which is refused on its own); hc run: the decoded reading.
// msys: bash with MSYS_NO_PATHCONV=1 in front of the client (no /d/x rewrite).
function startCwdValues(p, ctx) {
  if (p.type === 'tab-create') {
    const c = canonicalTabCreate(ctx.command || '', ctx.powershell);
    if (!c) return { vals: [], msys: false };
    const t = c.words;
    const dd = t.indexOf('--');
    const end = dd < 0 ? t.length : dd;
    const vals = [];
    for (let i = 3; i < end; i++) {
      if (t[i] === '--cwd') vals.push(i + 1 < end ? t[++i] : null);
      else if (t[i].startsWith('--cwd=')) vals.push(t[i].slice(6));
    }
    return { vals, msys: c.msys };
  }
  const q = decodedPartner(p, ctx) || p;
  const msys = !ctx.powershell && clientAssignments(ctx.command || '', false).some((a) => a.front && !a.unset && a.w === 'MSYS_NO_PATHCONV=1');
  return { vals: optVals(q.opts, '--cwd').map((o) => (o.value === undefined ? null : o.value)), msys };
}
// d8 step 1 (H-1): the --cwd of a profiled hc run is judged by the rule of herdr tab create (cwdProblem: inside the project, a worktree
// under .claude/worktrees included), with its text. Called from checkProfile, once, for hc run (tabCreateLines calls cwdProblem for tab
// create). A run without --cwd starts in the directory the command runs in, the hook's cwd (the root only when there is none): d9 (N-7)
// judges that directory by the same rule (dirProblem, the body of cwdProblem), named in the text as the --cwd it stands for; the settings
// file of it is compared by startSettingsProblems.
function hcCwdProblems(p, ctx) {
  const out = [];
  if (!ctx.root) return out;
  const { vals, msys } = startCwdValues(p, ctx);
  for (const val of vals) {
    const t = cwdProblem(val, ctx, msys);
    if (t && !out.includes(t)) out.push(t);
  }
  if (!vals.length) {
    const dir = ctx.cwd || ctx.root;
    const t = dirProblem(path.resolve(dir), dir, ctx);
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}
const D9 = (shown, plugin) => `worker profile: ${shown} has no tab that this lead created with the profile's environment words; create it first (herdr tab create ... --label ${shown} with the words of node "${plugin}/scripts/worker-profile.cjs" --args), then start the worker in that tab's pane.`;
// D-14: the settings file the worker loads in its directory is not the file the pre-start check ran with.
const D14 = (cwd, root) => `worker profile: ${cwd}/.claude/settings.json is not the file the pre-start check ran with (${root}/.claude/settings.json); make the two the same, or start the worker in the project directory.`;
const slashes = (p) => String(p).replace(/\\/g, '/'); // `\` as `/` (also used by the clone rules below)
// d8 step 2 (M-3): when the --cwd of a profiled start is a directory other than the project root, the hash of its .claude/settings.json
// (profile.settingsSha) must be the one the verdict recorded for the root (projectSettingsSha). -> the D-14 texts. The read runs in a child
// under the deadline of the run; out of time, unreadable, or a verdict that records no hash is a refusal. A value that the cwd rule
// already refuses is not judged here; no verdict at all is the start state's refusal. Called from checkProfile, for tab create and hc run.
function startSettingsProblems(p, ctx, lib) {
  const out = [];
  if (!ctx.root) return out;
  const { vals, msys } = startCwdValues(p, ctx);
  // the directories the worker starts in: each --cwd; a hc run without --cwd starts where the command runs, the hook's cwd (the session may
  // sit in a worktree), the root only when there is none
  // (a clone directory the cwd rule accepts, belongs, is judged like a worktree: its settings file must be the checked one too)
  const targets = vals.map((val) => cwdResolve(val, ctx, msys)).filter((r) => r.abs && belongs(r.abs, ctx.root, ctx.clones));
  if (!vals.length && p.type === 'hc-run') targets.push({ abs: ctx.cwd || ctx.root });
  let stored;
  for (const r of targets) {
    if (normPath(path.resolve(r.abs)) === normPath(path.resolve(ctx.root))) continue;
    if (stored === undefined) {
      let v = null;
      try {
        v = lib.readVerdict(ctx.root);
      } catch {
        /* none */
      }
      stored = v === null ? null : typeof v.projectSettingsSha === 'string' ? v.projectSettingsSha : '';
    }
    if (stored === null) continue;
    let actual;
    try {
      actual = inChild('process.stdout.write(String(require(process.argv[1]).settingsSha(process.argv[2])))', [require.resolve('./profile.cjs'), path.resolve(r.abs)]).trim();
    } catch {
      actual = 'unreadable';
    }
    const text = D14(slashes(path.resolve(r.abs)).replace(/\/+$/, ''), slashes(ctx.root).replace(/\/+$/, ''));
    if ((actual !== stored || actual === 'unreadable') && !out.includes(text)) out.push(text);
  }
  return out;
}
// D-11: the environment words of a profiled worker start are a closed list: the profile's own set and unset names (a contradicting value
// of such a name has its own text, D-4 / D-5) and the names on this small allow-list. It is empty: every documented start (skills/lead,
// docs/isolation.md, docs/workflow.md, docs/with-herdr.md, worker-profile.cjs --args) carries the profile's words only.
const PROFILE_ENV_ALLOW = [];
const D11 = (name, plugin) => `worker profile: ${name} is an environment word the profile does not set; a profiled worker starts with the profile's words only (node "${plugin}/scripts/worker-profile.cjs" --args prints them).`;
// The NAME=value words that the shell puts into the environment of the hc / herdr client itself, which the guard cannot tell from the
// worker's own environment words: bash `FOO=1 hc run ...` (also behind `env`) and `export FOO=1`, PowerShell `$env:FOO = '1'` anywhere in
// the command. Values are read decoded (quotes removed). A word whose value cannot be read stays as `NAME=`.
const wrapName = (w) => String(w).toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
const CLIENT_PROG = /^(?:hc|herdr)(?:\.exe)?$/;
// a later word of the segment is hc or herdr with a start behind it: hc run, herdr tab create, herdr agent start (not a mention: echo herdr)
const startAhead = (words, from) => words.some((x, j) => j >= from && CLIENT_PROG.test(progBase(x)) && (/^run$/i.test(words[j + 1] || '') || (/^tab$/i.test(words[j + 1] || '') && /^create$/i.test(words[j + 2] || '')) || (/^agent$/i.test(words[j + 1] || '') && /^start$/i.test(words[j + 2] || ''))));
// words[i] is a wrapper of RUNNER_VALUE: the index after it and its options (with the words they take) and a timeout duration
function skipWrapper(words, i) {
  const name = wrapName(words[i]);
  const table = RUNNER_VALUE[name];
  i++;
  while (i < words.length && words[i].startsWith('-') && words[i] !== '--') i += table.includes(words[i]) ? 2 : 1;
  if (words[i] === '--') i++;
  if (/^(?:timeout|gtimeout|chrt)$/.test(name) && i < words.length && /^\d/.test(words[i])) i++;
  return i;
}
// d10 (V-4): a start of hc or herdr (hc run, herdr tab create, herdr agent start) with a word in front of it that the guard does not know as
// a wrapper (the peeling and LEADING know them): such a word may change what the client starts with, and the guard does not read the start
// behind it at all. -> the words, for D-11. Text programs (echo, grep, git log ...) that only mention the client are not wrappers.
function unknownWrapperWords(command, powershell) {
  const out = [];
  let segs = [];
  try {
    const raw = rawSegments(command, powershell);
    segs = powershell ? splitAmp(raw) : raw;
  } catch {
    return out;
  }
  const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
  for (const first of segs) {
    if (!startAhead(first, 1)) continue;
    const words = first.slice(); // envOptLen splices the words of an env -S string into it
    let i = 0;
    while (i < words.length) {
      const w = words[i];
      const name = wrapName(w);
      if (name === 'env') {
        i++;
        while (i < words.length && words[i].startsWith('-') && words[i] !== '--') i += envOptLen(words, i);
      } else if (ASSIGN.test(w) || LEADING.test(w) || w.startsWith('-') || /^\$[\w:]+$/.test(w) || w === '=') i++;
      else if (Object.hasOwn(RUNNER_VALUE, name) && !PKG_RUNNERS.has(name)) i = skipWrapper(words, i);
      else break;
    }
    if (i >= words.length || CLIENT_PROG.test(progBase(words[i])) || !startAhead(words, i + 1) || isTextSegment(words.slice(i))) continue;
    if (!out.includes(words[i])) out.push(words[i]);
  }
  return out;
}
function clientAssignments(command, powershell) {
  const out = [];
  let segs = [];
  try {
    const raw = rawSegments(command, powershell);
    segs = powershell ? splitAmp(raw) : raw;
  } catch {
    return out;
  }
  const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
  for (const words of segs) {
    if (powershell) {
      words.forEach((w, k) => {
        const m = /^\$env:([A-Za-z_]\w*)(=.*)?$/i.exec(w);
        if (!m) return;
        let rest = m[2];
        if (rest === undefined) {
          const nx = words[k + 1];
          if (nx === undefined || !nx.startsWith('=') || nx.startsWith('==')) return;
          rest = nx === '=' ? `=${words[k + 2] === undefined ? '' : words[k + 2]}` : nx;
        }
        out.push({ w: `${m[1]}${rest}`, front: false });
      });
      continue;
    }
    if (progBase(words[0] || '') === 'export') {
      for (const w of words.slice(1)) if (ASSIGN.test(w)) out.push({ w, front: false });
      continue;
    }
    // in front of the client: NAME=value words, `env`, and the options of env that parseHc models (-i, -, --ignore-environment, -u NAME,
    // --unset NAME, --unset=NAME): `env -i FOO=1 hc run ...` puts FOO into the client's environment all the same
    const got = [];
    let i = 0;
    let afterEnv = false;
    let bad = null; // d9 (N-5): a word of env's own that starts with - and is none of the forms above
    while (i < words.length) {
      const w = words[i];
      if (ASSIGN.test(w)) {
        got.push({ w, front: true });
        i++;
      } else if (/^env(?:\.exe)?$/.test(progBase(w))) {
        afterEnv = true;
        i++;
      } else if (afterEnv && envOptWords(w)) {
        const n = envOptWords(w);
        const unset = w === '-u' || w === '--unset' ? words[i + 1] : w.startsWith('--unset=') ? w.slice(8) : undefined;
        if (unset !== undefined) got.push({ w: String(unset), front: true, unset: true });
        i += n;
      } else if (Object.hasOwn(RUNNER_VALUE, wrapName(w)) && !PKG_RUNNERS.has(wrapName(w))) {
        // d10 (V-4): a wrapper the peeling knows (nice, command, nohup, time, timeout <n>, exec, builtin, ...) with its options: what stands
        // behind it is read as before, so an `env` after it has its options judged by the rule below
        i = skipWrapper(words, i);
      } else {
        // an abbreviation (--ignore-env), a bundle (-iv, -vu), -C, --chdir, -S, --split-string, --argv0, --debug, --block-signal, --: the
        // guard cannot say what the client starts with, so a segment that holds the client behind it is refused (D-11 names the word)
        if (afterEnv && w.startsWith('-') && HC_HERDR_WORD.test(words.slice(i).join(' '))) bad = w;
        break;
      }
    }
    if (bad !== null) out.push(...got, { w: bad, front: true, bad: true });
    else if (got.length && /^(?:hc|herdr)(?:\.exe)?$/.test(progBase(words[i] || ''))) out.push(...got);
  }
  return out;
}
// The one word allowed in front of the client, only in that position (not as `export`, not as a PowerShell `$env:` assignment, not as an
// environment word of the worker or a `--env` value): bash MSYS_NO_PATHCONV=1, the form the herdr tab create shape rule allows too.
const CLIENT_FRONT_ALLOW = ['MSYS_NO_PATHCONV=1'];
// D-11 for the assignments in front of the client: refused for each name unless the name and value are one of the profile's own set words
function clientEnvNames(command, powershell, e) {
  const out = [];
  for (const { w, front, unset, bad } of clientAssignments(command, powershell)) {
    if (bad) {
      if (!out.includes(w)) out.push(w); // d9 (N-5): the option word itself is the name D-11 shows
      continue;
    }
    if (unset) {
      // env -u NAME in front of the client: the profile's own dropped names are fine, any other name is an environment change
      if (!e.unset.some((u) => sameVar(u, w)) && !out.some((o) => sameVar(o, w))) out.push(w);
      continue;
    }
    const n = nameOfWord(w);
    const val = w.slice(n.length + 1);
    if (e.set.some((s) => sameVar(nameOfWord(s), n) && s.slice(nameOfWord(s).length + 1) === val)) continue;
    if (front && CLIENT_FRONT_ALLOW.some((a) => sameVar(nameOfWord(a), n) && a.slice(nameOfWord(a).length + 1) === val)) continue;
    if (!out.some((o) => sameVar(o, n))) out.push(n);
  }
  return out;
}
function foreignEnvNames(names, e) {
  const own = [...e.set.map(nameOfWord), ...e.unset, ...PROFILE_ENV_ALLOW];
  const out = [];
  for (const n of names) if (!own.some((a) => sameVar(a, n)) && !out.some((o) => sameVar(o, n))) out.push(n);
  return out;
}

// The text of `herdr pane list` or `herdr tab list` (noun 'pane' | 'tab'), or null when it cannot be had: a failed, timed-out or missing
// program. The seams GHORC_HERDR_PANES_JSON / GHORC_HERDR_TABS_JSON hold the answer (no process is started then). Bounded by listMs
// like the agent list read, HERDR_BIN_PATH tried as in lib/backend.cjs when herdr is not on PATH.
function readHerdrView(env, noun) {
  const seam = env[noun === 'pane' ? 'GHORC_HERDR_PANES_JSON' : 'GHORC_HERDR_TABS_JSON'];  if (seam !== undefined) return String(seam);
  try {
    let r = backend.runTool(backend.herdrSpec(env), [noun, 'list'], bounded(), listMs(env));
    const alt = String(env.HERDR_BIN_PATH || '').trim();
    if (r.missing && alt && !String(env.GHORC_HERDR_BIN || '').trim()) r = backend.runTool([alt], [noun, 'list'], bounded(), listMs(env));
    return r.missing || r.status !== 0 ? null : r.stdout;
  } catch {
    return null;
  }
}
// The rows under result[key] of an answer that is JSON with that array, else null.
function viewRows(text, key) {
  try {
    const j = JSON.parse(text);
    const rows = j && j.result && j.result[key];
    return Array.isArray(rows) ? rows.filter((r) => r && typeof r === 'object') : null;
  } catch {
    return null;
  }
}
// D-9, third condition: exactly one pane row has pane_id `pane`; exactly one tab row has label `label` (exact compare; among the own
// workspace's tabs when that is known, both lists hold every workspace, else among all); that tab's tab_id is the pane's tab_id and
// its workspace_id the own workspace (the point is skipped when the own workspace is not known). Any failure is false.
function paneInTabOf(label, pane, ownWs, env) {
  const tabsText = readHerdrView(env, 'tab');
  const panesText = tabsText === null ? null : readHerdrView(env, 'pane');
  if (tabsText === null || panesText === null) return false;
  const tabRows = viewRows(tabsText, 'tabs');
  const paneRows = viewRows(panesText, 'panes');
  if (!tabRows || !paneRows) return false;
  const panes = paneRows.filter((r) => r.pane_id === pane);
  const inWs = (r) => !ownWs || String(r.workspace_id == null ? '' : r.workspace_id).toLowerCase() === ownWs;
  const tabs = tabRows.filter((r) => String(r.label == null ? '' : r.label) === label && inWs(r));
  if (panes.length !== 1 || tabs.length !== 1) return false;
  return typeof tabs[0].tab_id === 'string' && tabs[0].tab_id !== '' && tabs[0].tab_id === panes[0].tab_id;
}

// d9 (N-3): a pane that belongs to a tab recorded for ANOTHER worker name takes only that worker. -> the D-9 text when the --pane of an
// agent start is the pane of the tab of a worker (a profiled tab create recorded for this session) other than `name`, else ''. Runs
// only while such a record exists (no record: no read), and a pane or tab that the two lists cannot place is refused then (a doubt is a
// refusal). `name` is the name as written, or null when the guard cannot read it.
function foreignWorkerPane(name, p, ctx) {
  const rec = readTabState(ctx.session || 'unknown').profTabs;
  const now = Date.now();
  const live = rec && typeof rec === 'object' ? Object.keys(rec).filter((k) => typeof rec[k] === 'number' && now - rec[k] < PROFTAB_KEEP_MS) : [];
  if (!live.length) return '';
  const pane = optVals((decodedPartner(p, ctx) || p).opts, '--pane')[0];
  const text = D9(name || (p.name && p.name.t) || '<name>', profileLib().pluginRoot());
  // d10: a --pane value the guard cannot read (a variable, a substitution) or no --pane at all (herdr takes only --kind, --pane and
  // --timeout, and its usage names --pane as required): it can land in a worker's pane, so it is refused while a record exists
  if (!pane || unknownValue(pane.value)) return text;
  const tabsText = readHerdrView(process.env, 'tab');
  const panesText = tabsText === null ? null : readHerdrView(process.env, 'pane');
  const tabRows = tabsText === null ? null : viewRows(tabsText, 'tabs');
  const paneRows = panesText === null ? null : viewRows(panesText, 'panes');
  if (!tabRows || !paneRows) return text;
  const panes = paneRows.filter((r) => r.pane_id === pane.value);
  const tabs = panes.length === 1 ? tabRows.filter((r) => r.tab_id === panes[0].tab_id) : [];
  if (tabs.length !== 1) return text;
  const label = String(tabs[0].label == null ? '' : tabs[0].label).toLowerCase();
  return live.includes(label) && label !== String(name || '').toLowerCase() ? text : '';
}

// -> { args: the corrected claude arguments or null, env: words for the corrected form (hc: after env), tail, drop: token indices of
// contradicting words to leave out of the corrected form }; the violations go to v.
function checkProfile(p, ctx, v, fixedArgs, name) {
  const s = ctx.s;
  const out = { args: null, env: [], tail: [], drop: new Set() };
  if (!Array.isArray(s.profileWords) || !s.profileEnv || typeof s.state !== 'function') {
    v.push('worker profile: the profile words are not available (internal error), so the start is refused.');
    return out;
  }
  const lib = profileLib();
  const e = s.profileEnv;
  frontViolation(p, v); // D-13
  if (p.type === 'tab-create') {
    // the values of --env, decoded when the command has the canonical one-line shape (else that shape is refused on its own)
    const blanked = optVals(p.opts, '--env');
    const c = canonicalTabCreate(ctx.command || '', ctx.powershell);
    let vals = blanked.map((o) => o.value);
    if (c) {
      const dd = c.words.indexOf('--');
      const dec = optVals(scan(c.words, 3, dd < 0 ? c.words.length : dd, HERDR_VALUE_OPTS).opts, '--env').map((o) => o.value);
      if (dec.length === blanked.length) vals = dec;
    }
    const check = (word, name) => {
      const contra = [];
      let present = false;
      vals.forEach((x, k) => {
        if (x === word) present = true;
        else if (x !== undefined && sameVar(nameOfWord(x), name)) contra.push(k);
      });
      if (!present || contra.length) v.push(`worker profile: a worker tab needs --env ${word} on herdr tab create.`);
      if (!present) out.tail.push('--env', word);
      for (const k of contra) {
        const o = blanked[k];
        if (o && vals.length === blanked.length) {
          out.drop.add(o.i);
          if (!o.inline) out.drop.add(o.i + 1);
        }
      }
    };
    for (const w of e.set) check(w, nameOfWord(w));
    for (const n of e.unset) check(`${n}=`, n);
    // D-11: no --env name but the profile's own (a variable value is judged by D-8)
    for (const n of foreignEnvNames(vals.filter((x) => typeof x === 'string' && !hasVar(x, ctx.powershell)).map(nameOfWord), e)) v.push(D11(n, lib.pluginRoot()));
    // D-8: every word but the value of --workspace when that is the own-workspace variable (the decoded words of the one-line shape)
    if (c) {
      const dd = c.words.indexOf('--');
      const end = dd < 0 ? c.words.length : dd;
      const seen = [];
      for (let k = 3; k < end; k++) {
        const w = c.words[k];
        if (w === '--workspace' && WS_EXEMPT.test(c.words[k + 1] || '')) {
          k++;
          continue;
        }
        if (/^--workspace=/.test(w) && WS_EXEMPT.test(w.slice(w.indexOf('=') + 1))) continue;
        if (hasVar(w, ctx.powershell) && !seen.includes(w)) seen.push(w);
      }
      for (const w of seen) v.push(D8(w));
    }
    // the same on the words as they stand when the one-line shape does not hold (that is refused on its own), deduplicated
    for (const w of variableWords(ctx.command || '', ctx.powershell, false, 'tab')) if (!v.includes(D8(w))) v.push(D8(w));
  } else {
    const q = decodedPartner(p, ctx);
    const args = q ? q.args : p.args;
    const words = s.profileWords;
    // D-1: the claude words as one run, in this order
    let found = false;
    for (let i = 0; i + words.length <= args.length && !found; i++) found = words.every((w, k) => args[i + k] === w);
    if (!found) v.push(`worker profile: the profile words are missing or out of order; they go after the other claude arguments as one run: ${words.join(' ')} (print them with node "${lib.pluginRoot()}/scripts/worker-profile.cjs" --args).`);
    // D-2: only -n, --name, --model, --effort and the profile words (AM-1); anything else that starts with - could widen the profile
    const seen = new Set();
    for (const o of walkClaudeOpts(args, lib)) {
      if (lib.ALLOWED_WITH_PROFILE.includes(o.name) || lib.SINGLE_WITH_PROFILE.includes(o.name) || seen.has(o.name)) continue;
      seen.add(o.name);
      v.push(`worker profile: ${o.name} is not allowed in a worker start while isolation.workerProfile is on: only -n, --model, --effort and the profile words are (anything else could widen or replace the profile).`);
    }
    // D-3: each profile option once, `--x=y` included
    for (const opt of lib.SINGLE_WITH_PROFILE) {
      if (args.filter((t) => t === opt || t.startsWith(`${opt}=`)).length > 1) v.push(`worker profile: ${opt} appears more than once; only the profile's own value is allowed.`);
    }
    out.args = withProfileWords(fixedArgs || p.args, words, lib);
    if (p.type === 'hc-run') {
      // D-4: each `set` word among the assignments, and no other value for its name (AM-2); D-5: each `unset` name removed by -u or
      // -i, and never assigned (env applies -u while it reads its options and the assignments after them: an assignment counts
      // wherever it stands)
      const add = [];
      for (const n of e.unset) {
        const assigned = p.allAssigns.filter((a) => sameVar(nameOfWord(a.t), n));
        if (assigned.length) assigned.forEach((a) => out.drop.add(a.i));
        if (assigned.length || !(p.cleared || p.unsets.some((u) => sameVar(u, n)))) {
          v.push(`worker profile: ${n} must be removed from the worker's environment: env -u ${n} ... claude (or env -i).`);
          if (!p.cleared && !p.unsets.some((u) => sameVar(u, n))) add.push('-u', n);
        }
      }
      for (const w of e.set) {
        const same = p.allAssigns.filter((a) => sameVar(nameOfWord(a.t), nameOfWord(w)));
        const exact = p.assigns.some((a) => a.t === w);
        if (!exact || same.some((a) => a.t !== w)) v.push(`worker profile: ${w} is missing in front of claude (env ${w} claude ...).`);
        same.filter((a) => a.t !== w).forEach((a) => out.drop.add(a.i));
        if (!exact) add.push(w);
      }
      out.env = add;
      // D-11: no environment word but the profile's own (-u names and NAME=value words; a variable is judged by D-8)
      const named = [...p.allAssigns.map((a) => a.t), ...p.unsets].filter((x) => !hasVar(x, ctx.powershell)).map(nameOfWord);
      for (const n of foreignEnvNames(named, e)) v.push(D11(n, lib.pluginRoot()));
      // D-10: the program is the bare word or the recorded path (the decoded reading, so a quoted path counts as written)
      const r = q || p;
      const prog = String(r.tokens[r.progIdx] || '');
      const recorded = recordedClaude(ctx.root, lib);
      if (!hasVar(prog, ctx.powershell) && !programOk(prog, recorded)) v.push(D10(prog, recorded));
      // d8 step 1 (H-1): the --cwd of the run is inside the project, as herdr tab create judges it (the one call of the rule for hc run)
      for (const t of hcCwdProblems(p, ctx)) if (!v.includes(t)) v.push(t);
    }
  }
  // d8 step 2 (M-3, D-14): the one call of the settings rule, for tab create and hc run (agent start has no --cwd: its tab was judged)
  if (p.type !== 'agent-start') for (const t of startSettingsProblems(p, ctx, lib)) if (!v.includes(t)) v.push(t);
  // D-11: an assignment in front of the client (FOO=1 hc run ..., PowerShell $env:FOO = ...) reaches the client's environment, which the
  // guard cannot tell from the worker's: refused for each name, unless it is one of the profile's own set words (name and value)
  for (const n of clientEnvNames(ctx.command || '', ctx.powershell, e)) {
    const text = D11(n, lib.pluginRoot());
    if (!v.includes(text)) v.push(text);
  }
  if (p.type !== 'tab-create') {
    // D-8: a variable or substitution among the environment words and the claude arguments (the quoted task prompt is not judged)
    for (const w of variableWords(ctx.command || '', ctx.powershell, p.args[p.args.length - 1] === '""', 'start')) v.push(D8(w));
    // D-9 (fails closed): herdr agent start of a worker only when ALL hold: a record of an allowed profiled tab create of this label,
    // --pane with a literal value, and `herdr pane list` + `herdr tab list` (read here, after the two cheap conditions, see
    // paneInTabOf) showing that pane in the one tab labelled with the name, in the own workspace. Anything else, an unreadable list or
    // a name the guard cannot resolve included, is D-9.
    if (p.type === 'agent-start') {
      let ok = false;
      if (name) {
        const low = String(name).toLowerCase();
        const rec = readTabState(ctx.session || 'unknown').profTabs;
        const q = decodedPartner(p, ctx);
        const pane = optVals((q || p).opts, '--pane')[0];
        // the cheap conditions first; only then the two reads (herdr pane list, herdr tab list)
        ok =
          Boolean(rec) &&
          typeof rec === 'object' &&
          typeof rec[low] === 'number' &&
          Date.now() - rec[low] < PROFTAB_KEEP_MS &&
          Boolean(pane) &&
          !unknownValue(pane.value) &&
          paneInTabOf(String(name), String(pane.value), String(ctx.workspace || '').toLowerCase(), process.env);
      }
      const shown = name || (p.name && p.name.t) || '<name>';
      if (!ok) v.push(D9(shown, lib.pluginRoot()));
    }
  }
  // the start state (the pre-start check) is the last check; its text is the violation
  try {
    const st = ctx.profState || (ctx.profState = s.state());
    if (!st.ok) v.push(st.text);
  } catch (err) {
    v.push(`worker profile: the start state could not be read (${err && err.message}), so the start is refused.`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Worker clones (isolation.clone with isolation.workerProfile: s.clone). A clone role (isolation.cloneRoles) starts only in its own
// prepared clone, <D>/<name> (D = <tmp>/clones-<root hash>, scripts/clone.cjs prepare makes it); a worker in a clone counts as the
// project's worker (belongs); the lead runs nothing in or on a clone (K-4). lib/clone.cjs is loaded only where it is needed.
const cloneLib = () => require('./clone.cjs');
const K1 = (n, kind, plugin) => `clone: ${n} has no prepared clone; while isolation.clone is on a ${kind} works in one: node "${plugin}/scripts/clone.cjs" prepare --name ${n} --from <rev>, then start it with --cwd <the printed clone>.`;
const K2 = (n, c) => `clone: ${n} starts only in its own clone: --cwd ${c}.`;
const K3 = (n) => `clone: ${n}'s clone is not ready (state preparing); drop it and prepare again.`;
const K4 = (p, n, plugin) => `clone: the lead runs nothing in or on a clone (${p}): its files and .git are the worker's, and git config there runs programs (core.fsmonitor, core.pager, aliases). Read its files with the Read tool; take the result with node "${plugin}/scripts/clone.cjs" take --name ${n}.`;
const CLONE_UNREADABLE = 'clone: the clones directory could not be resolved (internal error), so the start is refused.';
const CLONE_LATE = 'clone: the time for this decision was used up before the clone registry could be read, so the start is refused.';
// true when the hook run has set its deadline (setDeadline) and it has passed; false without a deadline (library use, tests)
const decisionLate = () => DEADLINE_AT !== null && Date.now() >= DEADLINE_AT;

// The clones directory of a project as comparable keys (see projectKey): its realpath form once it exists, and the spelling without
// realpath when that differs (a link or a short name in the tmp path). [] while the key is off. One realpath, no spawn.
function clonesKey(root, s) {
  if (!s || !s.clone || !root) return [];
  const raw = path.join(tmpDir(), `clones-${rootHash(root)}`);
  let real = raw;
  try {
    real = fs.realpathSync.native(raw);
  } catch {
    /* not made yet */
  }
  const keys = [];
  for (const d of [real, raw]) {
    const k = projectKey(d);
    if (k && !keys.includes(k)) keys.push(k);
  }
  // the system temp directory in the same forms (K-4 treats it and the directories down to the clones directory as naming it); one
  // more realpath, kept on the array so the hook run does it once
  const tmpKeys = [];
  const sys = os.tmpdir();
  let sysReal = sys;
  try {
    sysReal = fs.realpathSync.native(sys);
  } catch {
    /* the raw form stays */
  }
  for (const d of [sysReal, sys]) {
    const k = fsKey(d).toLowerCase();
    if (k && !tmpKeys.includes(k)) tmpKeys.push(k);
  }
  keys.tmp = tmpKeys;
  return keys;
}

// A command text in the form the keys are in: `\` as `/`, a Git Bash /c/x, Cygwin /cygdrive/c/x or WSL /mnt/c/x as c:/x, lower case.
const DRIVE_FORMS = /(^|[\s"'=(:,;&|<>])\/(?:(?:cygdrive|mnt)\/)?([a-z])(?=\/|$)/gi;
const lowSlash = (t) => slashes(t).replace(DRIVE_FORMS, '$1$2:').toLowerCase();

// A start of a tab (the start checks judge it) is exempt from K-4 only for the values the start checks really judge: --cwd and --label
// of `herdr tab create`, --cwd and --name of `hc run`, nothing of `herdr agent start`; every other word of it (the program, its
// arguments, the words after `--` of an agent start, the environment words, the task prompt) is tested like any command. Where the
// start checks do not run for the session (ctx.starts false: a subagent) nothing is exempt.
// The clone CLI is exempt as a whole: `node [flags] <the plugin's own scripts/clone.cjs>` with nothing in front of node.
const START_OPTS = { 'tab-create': new Set(['--cwd', '--label']), 'hc-run': new Set(['--cwd', '--name']), 'agent-start': new Set() };
const NODE_FLAGS = new Set(['--no-warnings', '--no-deprecation', '--enable-source-maps']);
// A file path as the file system compares it: `/` separators, a Git Bash, Cygwin or WSL drive as c:/, . and .. folded, no trailing /;
// lower case on Windows only (elsewhere a different case is a different file, which keeps the comparison strict).
const fsKey = (p) => {
  const t = path.posix.normalize(slashes(p).replace(DRIVE_FORMS, '$1$2:')).replace(/(.)\/+$/, '$1');
  return process.platform === 'win32' ? t.toLowerCase() : t;
};
// The program word of the clone CLI (g6): exactly `node` / `node.exe` (the one PATH finds), or a path to a node binary that lies neither
// in a clones directory (or the temp directories above it) nor in the project; a program that is only NAMED node somewhere else
// (./node, <clone>/node.cmd, node.bat, a path through a clone) is no exemption. A path the guard cannot place is none either.
function nodeProgram(word, ctx) {
  const t = String(word);
  const win = process.platform === 'win32';
  if (win ? /^node(?:\.exe)?$/i.test(t) : /^node(?:\.exe)?$/.test(t)) return true;
  if (!(win ? /^node\.exe$/i : /^node(?:\.exe)?$/).test(t.replace(/^.*[\\/]/, '')) || !/[\\/]/.test(t)) return false;
  const r = resolveWord(t, ctx.cwd);
  if (r.why) return false;
  const keys = Array.isArray(ctx.clones) ? ctx.clones : [];
  return !plainNames(r.key, keys) && !(ctx.root && inside(r.key, ctx.root));
}
// The clone CLI: `node [flags] <script>` with the program word of nodeProgram and the script word exactly <plugin>/scripts/clone.cjs
// (relative words resolve against the command's cwd). -> the set of word indexes the exemption covers, or null. Covered: the program
// word, the node flags, the script word, and the value of --cwd when it is exactly the project directory (the clone CLI's project
// argument). Every other word of the segment (a clone name, --into, a redirect target, a --cwd that is not the project) is tested like
// in any command, so a path inside a clones directory in it is K-4.
function cloneCli(words, ctx) {
  const at = words[0] === '&' ? 1 : 0;
  const w = words.slice(at);
  if (!w.length || !nodeProgram(w[0], ctx)) return null; // an assignment or a wrapper in front of node (NODE_OPTIONS=...) is no exemption
  let i = 1;
  while (i < w.length && NODE_FLAGS.has(w[i])) i++;
  const script = w[i];
  if (typeof script !== 'string' || /[$%~`*?[{]/.test(script)) return null;
  const absolute = /^(?:[A-Za-z]:|[\\/])/.test(script);
  if (!absolute && !ctx.cwd) return null;
  const abs = absolute ? script : `${slashes(ctx.cwd)}/${script}`;
  const want = path.join(profileLib().pluginRoot(), 'scripts', 'clone.cjs');
  const wants = [fsKey(want)];
  try {
    wants.push(fsKey(fs.realpathSync.native(want)));
  } catch {
    /* the plugin's own file is there; the raw form stays */
  }
  if (!wants.includes(fsKey(abs))) return null;
  const exempt = new Set();
  for (let k = 0; k <= i; k++) exempt.add(at + k);
  const rootKey = ctx.root ? projectKey(ctx.root) : '';
  for (let k = i + 1; k < w.length; k++) {
    const inline = w[k].startsWith('--cwd=');
    if (w[k] !== '--cwd' && !inline) continue;
    const val = inline ? w[k].slice(6) : w[k + 1];
    const r = typeof val === 'string' ? resolveWord(val, ctx.cwd) : { why: 'none' };
    if (!r.why && rootKey && r.key === rootKey) exempt.add(at + (inline ? k : k + 1));
  }
  return exempt;
}
// The words of a segment that K-4 still tests
function touchWords(words, ctx) {
  if (words.some((w) => String(w).includes('`'))) return words; // a backtick substitution runs another command inside this one
  const cli = cloneCli(words, ctx);
  if (cli) return words.filter((_, i) => !cli.has(i));
  if (!ctx.starts) return words;
  const p = parseSegment(words) || parseSegment(peelWrappers(words));
  const exempt = p && START_OPTS[p.type];
  if (!exempt) return words;
  const off = words.length - p.tokens.length; // the parsed tokens are a tail of the words
  if (off < 0 || p.tokens.some((t, i) => words[off + i] !== t)) return words;
  const skip = new Set();
  for (const o of p.opts) {
    if (!exempt.has(o.name)) continue;
    skip.add(off + o.i);
    if (!o.inline && o.value !== undefined) skip.add(off + o.i + 1);
  }
  return words.filter((_, i) => !skip.has(i));
}

const GLOB_CHAR = /[*?[{]/;
// The shape of a glob over the clones directory's name: `clones` and a glob character, `clone` + glob + `s-`, or a glob where the hash is
const CLONES_SHAPE = /clones[*?[{]|clone[*?[{]s?-|clones-[0-9a-f-]*[*?[{]/;
const BRACE_CAP = 64;
const UNSURE = Symbol('brace expansion not certain');

// The alternatives of a `{a..c}` / `{1..5}` / `{01..10..2}` range body, or null when the body is no range (then the braces are ordinary text)
function rangeAlts(body) {
  const out = [];
  let m = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(body);
  if (m) {
    // g6: an end or a step written with more than 15 digits, or not a safe integer (n += step would stop advancing past 2^53), is not
    // certain; so is a range that would make more than BRACE_CAP words. Nothing below loops or allocates before these tests.
    if (m.slice(1, 4).some((x) => x !== undefined && x.replace(/^-/, '').length > 15)) throw UNSURE;
    const a = Number(m[1]);
    const b = Number(m[2]);
    const step = Math.abs(Number(m[3] === undefined ? 1 : m[3])) || 1;
    if (![a, b, step].every(Number.isSafeInteger) || Math.floor(Math.abs(b - a) / step) + 1 > BRACE_CAP) throw UNSURE;
    const width = /^-?0\d/.test(m[1]) || /^-?0\d/.test(m[2]) ? Math.max(m[1].length, m[2].length) : 0;
    for (let n = a; a <= b ? n <= b : n >= b; n += a <= b ? step : -step) out.push(width ? String(n).padStart(width, '0') : String(n));
    return out;
  }
  m = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?$/.exec(body);
  if (m) {
    const a = m[1].charCodeAt(0);
    const b = m[2].charCodeAt(0);
    const step = Math.abs(Number(m[3] === undefined ? 1 : m[3])) || 1;
    for (let n = a; a <= b ? n <= b : n >= b; n += a <= b ? step : -step) out.push(String.fromCharCode(n));
    return out;
  }
  return null;
}
// A word the way bash expands its braces (nested too): `{a,b}` and ranges. -> the list of words, or null when the expansion is not
// certain (more than BRACE_CAP alternatives, an absurd length). A `{` without a top-level `,` and without a range stays ordinary text, and
// so does a word with white space (it was quoted, and bash expands no braces in a quoted word).
function braceAlts(word) {
  if (!word.includes('{') || /\s/.test(word)) return [word];
  if (word.length > 4096) return null;
  const walk = (s) => {
    for (let i = 0; i < s.length; i++) {
      if (s[i] !== '{') continue;
      let depth = 0;
      let j = i;
      const commas = [];
      for (; j < s.length; j++) {
        if (s[j] === '{') depth++;
        else if (s[j] === '}') {
          depth--;
          if (depth === 0) break;
        } else if (s[j] === ',' && depth === 1) commas.push(j);
      }
      if (j >= s.length) continue; // never closed: ordinary text
      let alts = null;
      if (commas.length) {
        alts = [];
        let from = i + 1;
        for (const c of commas) {
          alts.push(s.slice(from, c));
          from = c + 1;
        }
        alts.push(s.slice(from, j));
      } else alts = rangeAlts(s.slice(i + 1, j));
      if (!alts) continue; // ordinary braces: the ones inside are looked at on the next turns
      if (alts.length > BRACE_CAP) throw UNSURE;
      const out = [];
      for (const a of alts) {
        for (const r of walk(s.slice(0, i) + a + s.slice(j + 1))) {
          out.push(r);
          if (out.length > BRACE_CAP) throw UNSURE;
        }
      }
      return out;
    }
    return [s];
  };
  try {
    return walk(word);
  } catch (e) {
    if (e === UNSURE) return null;
    throw e;
  }
}

// A path word as a comparable key (the form of fsKey, lower case): a relative one against the command's cwd, with . and .. folded and the
// drive forms (c:/, /c/, /mnt/c/, /cygdrive/c/) normalised. On win32 /tmp is the system temp directory (the MSYS alias). -> { key } or
// { why }: 'variable' ($, %, ` or a ~ home), 'cwd' (relative and no cwd known), 'rooted' (win32: a rooted path that is no drive form and no
// /tmp: Git Bash's own tree, which this guard cannot place).
const VARIABLE = /[$%`]|(?:^|\/)~/;
const ROOTED_DRIVE = /^\/(?:(?:cygdrive|mnt)\/)?[A-Za-z](?:\/|$)/;
function resolveWord(w, cwd) {
  const win = process.platform === 'win32';
  if (VARIABLE.test(w)) return { why: 'variable' };
  let t = slashes(w);
  if (win && /^\/tmp(?:\/|$)/i.test(t)) t = slashes(os.tmpdir()) + t.slice(4);
  if (/^[A-Za-z]:/.test(t) || ROOTED_DRIVE.test(t)) return { key: fsKey(t).toLowerCase() };
  if (t.startsWith('/')) return win ? { why: 'rooted' } : { key: fsKey(t).toLowerCase() };
  if (!cwd) return { why: 'cwd' };
  return { key: fsKey(`${slashes(cwd)}/${t}`).toLowerCase() };
}
const underKey = (f, d) => f === d || f.startsWith(`${d}/`);
const aboveKey = (f, d) => d.startsWith(f.endsWith('/') ? f : `${f}/`); // f is a proper ancestor of d

// A plain word (no glob) names the clones directory when it resolves to it or to a place under it, or to the system temp directory or a
// directory between that and the clones directory (the ghorc temp directory included). A place below those that is not under the clones
// directory (a state file, another tool's directory) does not.
function plainNames(f, keys) {
  if (keys.some((d) => underKey(f, d))) return true;
  const tmp = keys.tmp || [];
  return keys.some((d) => aboveKey(f, d) && (f === d.slice(0, d.lastIndexOf('/')) || tmp.some((t) => underKey(f, t))));
}

// A word with a glob character names the clones directory by a path rule: its fixed part (the text before the first glob character, cut
// back to the last separator) is resolved like other path words, and the word names a clone when the clones directory is that
// directory, lies under it, or it lies under the clones directory. A fixed part that cannot be placed names a clone when it is a rooted
// win32 path, or (a variable, no cwd) when the text of the command also holds `clone`. And the shape rule next to it: a word of the g2
// shape (CLONES_SHAPE) names a clone wherever it points, unless its fixed part resolves inside the project and no other path word of the
// segment points outside the project (`ls clones-*` in the project is the project's own, `find <elsewhere> -name 'clones-*'` is not).
function globNames(w, at, ctx, seg, hasClone) {
  const keys = ctx.clones;
  const fixed = slashes(w.slice(0, at));
  const r = resolveWord(fixed.slice(0, fixed.lastIndexOf('/') + 1), ctx.cwd);
  const shape = CLONES_SHAPE.test(lowSlash(w));
  if (r.why) return r.why === 'rooted' || shape || hasClone;
  const f = r.key;
  if (keys.some((d) => d === f || aboveKey(f, d) || underKey(f, d))) return true;
  if (!shape) return false;
  if (!(ctx.root && inside(f, ctx.root))) return true;
  return seg.some((x) => {
    if (x === w) return false;
    const v = String(x).replace(/^--?[\w-]+=/, '');
    if (!/[\\/]|^[~$%]|^[A-Za-z]:/.test(v)) return false;
    const o = resolveWord(v, ctx.cwd);
    return Boolean(o.why) || !inside(o.key, ctx.root);
  });
}

// K-4: -> the deny reason, or null. The lead's command (not GHORC_ROLE=worker) whose text names the clones directory: one lower-case
// substring test (and one test for a glob character); the segments are split only on a hit. A word names it by the key of the directory
// (either spelling), by its bare name clones-<hash> (also behind a variable: %TEMP%/ghorc-x/clones-..), or by a glob that can match it
// (globNames), by a plain word that resolves to the clones directory or to the temp directories above it (plainNames), or by braces that
// expand to such words (braceAlts; more than BRACE_CAP alternatives or braces not expandable with certainty name a clone). A path reached
// through a variable, an earlier cd or a link inside the project is a stated limit; so is a relative word when the text has no name to
// judge (the pre-test is a text test).
// ctx: { clones: clonesKey, powershell, starts, cwd, root }.
function cloneTouch(command, ctx) {
  const keys = Array.isArray(ctx && ctx.clones) ? ctx.clones : [];
  if (!keys.length || typeof command !== 'string') return null;
  const needles = [...keys, keys[0].slice(keys[0].lastIndexOf('/') + 1)];
  const low = lowSlash(command);
  const win = process.platform === 'win32';
  // the cheap pre-test: the clones directory (key or bare name), the system temp directory, a glob or brace character, the MSYS /tmp
  if (!needles.some((k) => low.includes(k)) && !(keys.tmp || []).some((k) => low.includes(k)) && !GLOB_CHAR.test(command) && !(win && low.includes('/tmp'))) return null;
  const hasClone = /clone/i.test(command);
  const judgeOne = (a, seg) => {
    const l = lowSlash(a);
    if (needles.some((k) => l.includes(k))) return true;
    const at = a.search(GLOB_CHAR);
    if (at >= 0) return globNames(a, at, { clones: keys, cwd: ctx.cwd, root: ctx.root }, seg, hasClone);
    const r = resolveWord(a, ctx.cwd);
    return !r.why && plainNames(r.key, keys);
  };
  // a word is judged as every alternative of its braces; braces that cannot be expanded with certainty name a clone
  const named = (w, seg) => {
    const alts = braceAlts(w);
    return alts === null || alts.some((a) => judgeOne(a, seg));
  };
  const ps = Boolean(ctx.powershell);
  // two readings: the decoded words, and the words of the text with `\` as `/` (bash drops the backslashes of an unquoted path)
  for (const text of [command, command.replace(/\\/g, '/')]) {
    for (const words of rawSegments(text, ps)) {
      if (!words.some((w) => named(w, words))) continue;
      const hit = touchWords(words, ctx).find((w) => named(w, words));
      if (hit !== undefined) return touchReason(hit, needles);
    }
  }
  return null;
}
function touchReason(word, needles) {
  const low = lowSlash(word);
  const k = needles.find((x) => low.includes(x));
  const rest = k ? low.slice(low.indexOf(k) + k.length) : '';
  const m = /^\/([a-z0-9-]{1,32})(?=\/|$)/.exec(rest);
  return `tabs-guard: ${K4(slashes(word).slice(0, 200), m ? m[1] : '<n>', profileLib().pluginRoot())}`;
}

// A --cwd value against the clones directory: 'own' (it, and its realpath when it exists, is exactly <D>/<name>), 'under' (a place
// under D that is not that), 'elsewhere', 'unknown' (the guard cannot tell where it points).
function cloneCwdState(val, ctx, msys, name) {
  const r = cwdResolve(val, ctx, msys);
  if (r.text) return 'unknown';
  const places = [projectKey(r.abs)];
  try {
    places.push(projectKey(fs.realpathSync.native(r.abs)));
  } catch {
    /* the directory is not there (yet) */
  }
  const keys = ctx.clones;
  if (!places.some((k) => keys.some((d) => k === d || k.startsWith(`${d}/`)))) return 'elsewhere';
  return name && places.every((k) => keys.some((d) => k === `${d}/${name}`)) ? 'own' : 'under';
}

// The checks of a start against the clones (K-1, K-2, K-3, and K-4 for a clone role started with a program that is not claude); the
// violations go to v. name: the valid tab name or null; cwds: the --cwd values as the guard reads them (tab create, hc run; null for
// herdr agent start, whose pane cwd it cannot see). The order: this comes before the profile checks, so that the first line the lead
// reads is the one it acts on (no clone yet: K-1, never a --cwd text). -> { C: <D>/<name>, fix: K-2 on a clone role (the corrected
// form carries C) }. A registry that cannot be read is no entry: the start is refused.
function checkClone(p, ctx, v, name, cwds, msys = false) {
  const s = ctx.s;
  const out = { C: '', fix: false };
  try {
    if (!Array.isArray(ctx.clones) || !ctx.clones.length) {
      v.push(CLONE_UNREADABLE);
      return out;
    }
    // the reads below (the registry entry, the realpaths of the --cwd values) are file system reads that cannot be cut off: they start
    // only while the decision still has time (the one deadline of the hook run, setDeadline), and a start that finds none is refused
    if (decisionLate()) {
      v.push(CLONE_LATE);
      return out;
    }
    const lib = cloneLib();
    const plugin = profileLib().pluginRoot();
    const D = slashes(lib.clonesDir(ctx.root));
    const pn = name ? parseName(name, s.leadPrefix, s.talkPrefix) : null;
    const role = pn && pn.ok && pn.role === 'worker' && !pn.long && s.cloneRoles.includes(pn.kind);
    const C = `${D}/${name || '<n>'}`;
    out.C = C;
    if (role) {
      let e = lib.readEntry(ctx.root, name);
      if (e && e.root !== require('./root.cjs').canonPath(ctx.root)) e = null;
      if (!e) {
        v.push(K1(name, pn.kind, plugin));
        return out;
      }
      if (e.state === 'preparing') {
        v.push(K3(name));
        return out;
      }
      if (!cwds) return out;
      if (decisionLate()) {
        v.push(CLONE_LATE);
        return out;
      }
      const states = cwds.map((x) => cloneCwdState(x, ctx, msys, name));
      if (!states.length || states.some((x) => x !== 'own')) {
        v.push(K2(name, C));
        out.fix = true;
      } else if (p.type === 'hc-run' && !p.claude) {
        v.push(K4(C, name, plugin)); // a shell or any other program in the clone is the lead running something there
      }
      return out;
    }
    // any other start: not into a clone (a clone belongs to the worker of that name). An hc --cwd the guard cannot read could be one.
    if (cwds) {
      if (decisionLate()) {
        v.push(CLONE_LATE);
        return out;
      }
      const states = cwds.map((x) => cloneCwdState(x, ctx, msys, name));
      if (states.some((x) => x === 'own' || x === 'under' || (x === 'unknown' && p.type === 'hc-run'))) v.push(K2(name || '<n>', C));
    }
  } catch (err) {
    v.push(`clone: the clone registry could not be read (${err && err.message}), so the start is refused.`);
  }
  return out;
}

// The --env values of a tab create, quotes read: from the decoded one-line form when it has as many --env options as the blanked
// words (cmd.cjs blanks quoted text, so "GHORC_ROLE=interlocutor" is `""` there), else the blanked values.
function tabEnvVals(p, ctx) {
  const blanked = optVals(p.opts, '--env').map((o) => o.value);
  const c = canonicalTabCreate(ctx.command || '', ctx.powershell);
  if (c) {
    const dd = c.words.indexOf('--');
    const dec = optVals(scan(c.words, 3, dd < 0 ? c.words.length : dd, HERDR_VALUE_OPTS).opts, '--env').map((o) => o.value);
    if (dec.length === blanked.length) return dec;
  }
  return blanked;
}
// The role a NAME=value word sets, as lib/role.cjs reads it (case-insensitive name, simple quotes off, spaces trimmed):
// null when the word is not GHORC_ROLE, { value } the lower-case role word, { value: null } when the name or the value is a variable,
// a substitution or blanked quoted text (the word could be GHORC_ROLE=anything).
function roleWord(w) {
  const s = w === undefined ? null : String(w);
  if (s === null) return null;
  const eq = s.indexOf('=');
  const name = eq < 0 ? s : s.slice(0, eq);
  const hidden = /[$`%"'(){}\\]/;
  if (eq < 0 || hidden.test(name)) return eq < 0 && !hidden.test(name) ? null : { value: null };
  if (!/^GHORC_ROLE$/i.test(name)) return null;
  const rest = s.slice(eq + 1);
  if (/[$`%(){}\\]/.test(rest)) return { value: null };
  return { value: rest.replace(/["']/g, '').trim().toLowerCase() };
}

// The --cwd values of a start: tab create from the decoded one-line form (else the blanked words), hc run from the decoded
// reading of the same start. -> { vals, msys }
function startCwds(p, ctx) {
  if (p.type === 'tab-create') {
    const c = canonicalTabCreate(ctx.command || '', ctx.powershell);
    if (c) {
      const dd = c.words.indexOf('--');
      return { vals: optVals(scan(c.words, 3, dd < 0 ? c.words.length : dd, HERDR_VALUE_OPTS).opts, '--cwd').map((o) => o.value), msys: c.msys };
    }
  }
  const q = p.type === 'hc-run' ? decodedPartner(p, ctx) : null;
  return { vals: optVals((q || p).opts, '--cwd').map((o) => o.value), msys: false };
}

// The SessionStart line: every clone of this project with its state, takes and age. '' without entries.
function clonesLine(root, now = Date.now()) {
  try {
    const lib = cloneLib();
    const rows = [];
    for (const f of fs.readdirSync(lib.metaDir(root)).sort()) {
      const m = /^([a-z0-9-]{1,32})\.json$/.exec(f);
      const e = m ? lib.readEntry(root, m[1]) : null;
      if (!e) continue;
      const age = Math.max(0, Math.floor((now - Date.parse(e.created)) / (24 * 3600 * 1000))) || 0;
      rows.push(`${e.name} (${e.state}, ${e.takes.length} takes, ${age}d)`);
    }
    return rows.length ? `clones: ${rows.join(', ')}: take with node "${profileLib().pluginRoot()}/scripts/clone.cjs" take --name <n>; drop after the merge.` : '';
  } catch {
    return '';
  }
}

// ctx: { s: settings, list: (kind) => entries|null (memoised), root, self, session, workspace (own herdr workspace id or ''), powershell,
//        clones (clonesKey, [] when isolation.clone is off), devRe (compiled tabs.devCommands), pending: [{ name, agent }] }.
// -> { violations: string[], fixed: string|null }
function checkParsed(p, ctx) {
  const { s } = ctx;
  const v = [];
  let fixed = null;
  const kind = p.type === 'hc-run' ? 'hc' : 'herdr';
  const closeHint = kind === 'hc' ? 'hc kill <name>; hc rm <name>' : 'herdr tab close <tab_id> (tab_id from its herdr agent list row)';
  const roleOf = (name) => {
    const parsed = parseName(name, s.leadPrefix, s.talkPrefix);
    return parsed.ok ? parsed.role : 'worker';
  };
  const ownWs = String(ctx.workspace || '').toLowerCase();
  const wsToken = ctx.powershell ? '$env:HERDR_WORKSPACE_ID' : '"$HERDR_WORKSPACE_ID"';
  const otherWs = (what, w) => `${what} is in workspace ${w}, this pane is in ${ownWs}: the lead acts in its own workspace only (ask the owner)`;
  if (kind === 'herdr' && p.foreign) {
    v.push(soft(`${p.foreign.split('=')[0]} aims the command at another herdr session, machine or host: the lead starts and closes tabs only in its own session and workspace (ask the owner)`));
  }

  // a valid name: not used by a live tab, and room for one more agent worker
  const LIVE = require('./hosts/contract.cjs').LIVE_STATES;
  const dupAndLimit = (name) => {
    const parsed = parseName(name, s.leadPrefix, s.talkPrefix);
    // this session's own tab is neither a duplicate nor a worker (the second handoff of a lead named lead-next starts lead-next again)
    const own = (e) => (kind === 'hc' ? Boolean(ctx.self) && e.address === ctx.self : Boolean(ctx.session) && e.session === ctx.session);
    const all = ctx.list(kind);
    const scoped = (e) => (kind === 'hc' ? (Boolean(ctx.self) && e.parent === ctx.self) || belongs(e.cwd, ctx.root, ctx.clones) : inWorkspace(e, ownWs));
    const entries = all && all.filter((e) => !own(e) && scoped(e));
    const low = name.toLowerCase();
    const dup = entries && entries.find((e) => e.name.toLowerCase() === low);
    const regs = (ctx.registered || []).filter((r) => LIVE.includes(r.state));
    const regDup = regs.find((r) => r.key === low);
    if (ctx.pending.some((x) => x.name === name) || dup || regDup) {
      v.push(soft(`name ${name} is already used by a live tab: pick another name, or close the old tab first (${kind === 'hc' ? `hc kill ${name}; hc rm ${name}` : `herdr tab close ${(dup && dup.tab) || '<tab_id>'}`})`));
    } else if (parsed.role === 'worker' && !parsed.long && entries) {
      const regKeys = new Set((ctx.registered || []).map((r) => r.key));
      const inv = inventory(entries, kind, { root: ctx.root, self: ctx.self, leadPrefix: s.leadPrefix, talkPrefix: s.talkPrefix, workspace: ownWs, clones: ctx.clones }).filter((e) => !e.parsed.long && !regKeys.has(e.name.toLowerCase()));
      const held = regs.filter((r) => !r.long);
      const n = inv.length + held.length + ctx.pending.filter((x) => x.agent).length;
      if (n >= s.maxWorkers) {
        v.push(soft(`${n} agent workers are already live (tabs.maxWorkers is ${s.maxWorkers}${inv.length + held.length ? `: ${[...inv.map((e) => e.name), ...held.map((r) => r.name)].join(', ')}` : ''}): accept and close a finished one first (${closeHint}), or raise tabs.maxWorkers`));
      }
    }
    ctx.pending.push({ name, agent: parsed.role === 'worker' && !parsed.long });
  };

  if (p.type === 'tab-create') {
    const tk = p.tokens.slice();
    const tail = []; // appended to the corrected form
    const labels = optVals(p.opts, '--label');
    const label = labels.length ? labels[0] : null;
    const envs = optVals(p.opts, '--env');
    let valid = false;
    let roleReplaced = false; // a wrong GHORC_ROLE word of the corrected form was replaced in place, so no second one is added
    let cloneRes = null;
    const envVals = tabEnvVals(p, ctx); // quotes read: --env "GHORC_ROLE=interlocutor" is the same word as without them
    // A name rule is soft only while the tab still gets the role its hard rules hang on, and no clone check is skipped with it
    const roleGiven = (roles) => {
      const words = envVals.map(roleWord).filter(Boolean);
      return words.length > 0 && words.every((w) => roles.includes(w.value));
    };
    if (!label) {
      const text = '--label is missing: every tab is named, --label <pkg>-<kind> for a worker or --label <lead prefix><name> for a lead';
      v.push(!s.clone && !s.profile && roleGiven(['worker', 'lead']) ? soft(text) : text);
      tk.splice(p.at, 0, '--label', '<pkg>-<kind>');
      if (!envs.some((o) => /^GHORC_ROLE=/i.test(o.value || ''))) tail.push('--env', 'GHORC_ROLE=worker');
    } else if (!unknownValue(label.value)) {
      const bad = nameViolation(label.value, s.leadPrefix, '--label', s.talkPrefix);
      const role = roleOf(label.value);
      if (bad) {
        v.push(!s.clone && roleGiven([role]) ? soft(bad) : bad);
        const sug = suggestName(label.value, role, s.talkPrefix);
        if (label.inline) tk[label.i] = `--label=${sug}`;
        else tk[label.i + 1] = sug;
      }
      // a long-lived command tab (full, runner, train) runs a command, not a Claude session: it needs no role
      const pn = parseName(label.value, s.leadPrefix, s.talkPrefix);
      const needsRole = !(pn.ok && pn.role === 'worker' && pn.long);
      const hasRole = !needsRole || envs.some((o) => /^GHORC_ROLE=/i.test(o.value || '') && o.value.slice(11).toLowerCase() === role);
      if (!bad && !hasRole && !envs.some((o) => unknownValue(o.value))) {
        v.push(`${role === 'interlocutor' ? 'an' : 'a'} ${role} tab needs --env GHORC_ROLE=${role} on herdr tab create (a variable set in front of herdr agent start never reaches the session)`);
        // the corrected form of an interlocutor carries the role once: a wrong GHORC_ROLE value is replaced, not doubled
        if (role === 'interlocutor') {
          for (const o of envs) {
            if (!/^GHORC_ROLE=/i.test(o.value || '')) continue;
            tk[o.inline ? o.i : o.i + 1] = o.inline ? `--env=GHORC_ROLE=${role}` : `GHORC_ROLE=${role}`;
            roleReplaced = true;
          }
        }
      }
      // GHORC_ROLE=interlocutor belongs to the tab named with the interlocutor prefix alone (with the prefix off, to none); on any other
      // tab a GHORC_ROLE value that cannot be read (quoted text the guard cannot see, a variable, a substitution) could be it
      const roleBad = envs.map((o, k) => ({ o, w: roleWord(envVals[k]) })).filter((x) => x.w && (x.w.value === null || x.w.value === 'interlocutor'));
      if (!bad && role !== 'interlocutor' && roleBad.length) {
        const only = `${s.talkPrefix ? `${s.talkPrefix}<name>` : '(none: capacity.interlocutorNamePrefix is empty, so interlocutor tabs are off)'}`;
        if (roleBad.some((x) => x.w.value === 'interlocutor')) v.push(`GHORC_ROLE=interlocutor is only for a tab named ${only}; ${label.value} is a ${role} tab: use --env GHORC_ROLE=${role}`);
        if (roleBad.some((x) => x.w.value === null)) v.push(`the --env value of GHORC_ROLE cannot be read (a variable, a substitution or text the guard cannot see), and GHORC_ROLE=interlocutor is only for a tab named ${only}; ${label.value} is a ${role} tab: write --env GHORC_ROLE=${role} in plain text`);
        for (const { o } of roleBad) {
          tk[o.inline ? o.i : o.i + 1] = o.inline ? `--env=GHORC_ROLE=${role}` : `GHORC_ROLE=${role}`;
          roleReplaced = true;
        }
      }
      // the worker clone (isolation.clone): K-1..K-3 come before the profile words, they are the ones the lead acts on first
      if (s.clone && !bad) {
        const cw = startCwds(p, ctx);
        cloneRes = checkClone(p, ctx, v, label.value, cw.vals, cw.msys);
        if (cloneRes.fix) for (const o of optVals(p.opts, '--cwd')) tk[o.inline ? o.i : o.i + 1] = o.inline ? `--cwd=${cloneRes.C}` : cloneRes.C;
      }
      // the worker profile: the environment words of a worker tab (a lead or a long-lived tab gets no profile check)
      const prof = s.profile && role === 'worker' && !(pn.ok && pn.long) ? checkProfile(p, ctx, v) : null;
      if (prof) {
        tail.push(...prof.tail);
        if (prof.drop.size) tk.splice(0, tk.length, ...tk.filter((_, k) => !prof.drop.has(k)));
      }
      if (v.length && !hasRole && !roleReplaced && !(prof && prof.tail.includes(`GHORC_ROLE=${role}`))) tail.push('--env', `GHORC_ROLE=${role}`);
      valid = !bad;
    }
    // the own workspace and the owner's focus
    const wsOpt = optVals(p.opts, '--workspace')[0];
    if (!wsOpt) {
      v.push(soft('--workspace is missing: without it herdr creates the tab in the UI-focused workspace, which may belong to another project; pass --workspace ' + wsToken));
      tail.push('--workspace', wsToken);
    } else if (String(wsOpt.value || '').startsWith('__SQ__') || (/[$%]/.test(wsOpt.value || '') && !WS_REF.test(wsOpt.value || ''))) {
      // only the exact variable (bash $HERDR_WORKSPACE_ID, PowerShell $env:HERDR_WORKSPACE_ID, cmd %HERDR_WORKSPACE_ID%) expands to the own workspace
      v.push(soft(`--workspace ${String(wsOpt.value).replace('__SQ__', "'") + (String(wsOpt.value).startsWith('__SQ__') ? "'" : '')} does not name the own workspace: a single-quoted reference is not expanded and only the exact variable counts; pass --workspace ${wsToken}`));
      if (wsOpt.inline) tk[wsOpt.i] = `--workspace=${wsToken}`;
      else tk[wsOpt.i + 1] = wsToken;
    } else if (ownWs && ctx.envWorkspace && ctx.envWorkspace !== ownWs && WS_REF.test(wsOpt.value || '')) {
      // the pane was moved: its list row is in ownWs, while HERDR_WORKSPACE_ID of this process still holds the old workspace
      v.push(soft(`--workspace ${wsOpt.value} still expands to ${ctx.envWorkspace}, but this pane is now in ${ownWs} (its herdr agent list row; the pane was moved): pass --workspace ${ownWs}`));
      if (wsOpt.inline) tk[wsOpt.i] = `--workspace=${ownWs}`;
      else tk[wsOpt.i + 1] = ownWs;
    } else if (ownWs && !WS_REF.test(wsOpt.value || '') && !unknownValue(wsOpt.value) && wsOpt.value.toLowerCase() !== ownWs) {
      v.push(soft(`--workspace ${wsOpt.value} is not this pane's workspace (${ownWs}): the lead creates tabs in its own workspace only; pass --workspace ${wsToken}`));
      if (wsOpt.inline) tk[wsOpt.i] = `--workspace=${wsToken}`;
      else tk[wsOpt.i + 1] = wsToken;
    }
    if (!p.opts.some((o) => o.name === '--no-focus')) {
      v.push(soft("--no-focus is missing: without it the new tab takes the owner's focus"));
      tail.push('--no-focus');
    }
    // a tab outside the project is neither counted nor watched (the inventory needs its cwd inside the root)
    const cwdOpt = optVals(p.opts, '--cwd')[0];
    if (!cwdOpt) {
      v.push(soft("--cwd is missing: without it the tab starts in the herdr server's directory, outside the project, and the guard neither counts nor watches it; pass --cwd <dir> inside the project (a worktree under .claude/worktrees counts)"));
      tail.push('--cwd', cloneRes && cloneRes.fix ? cloneRes.C : '<dir>');
    }
    // the shape and the value are judged in tabCreateLines (checkCommand)
    if (v.length) fixed = [...tk, ...tail];
    if (valid) dupAndLimit(label.value);
  } else if (p.type === 'agent-start') {
    const tk = p.tokens.slice();
    const kinds = optVals(p.opts, '--kind');
    const isClaude = kinds.length > 0 && String(kinds[0].value).toLowerCase() === 'claude';
    let name = null;
    let known = false;
    if (!p.name) {
      const text = 'the agent name is missing: herdr agent start <pkg>-<kind> --kind claude --pane <pane> -- <claude args>';
      v.push(s.clone ? text : soft(text));
    }
    else if (!unknownValue(p.name.t)) {
      name = p.name.t;
      const bad = nameViolation(name, s.leadPrefix, 'agent name', s.talkPrefix);
      if (bad) {
        v.push(s.clone ? bad : soft(bad));
        name = suggestName(name, 'worker');
        tk[p.name.i] = name;
      } else known = true;
    }
    const paneOpt = optVals(p.opts, '--pane')[0];
    if (ownWs && paneOpt && !unknownValue(paneOpt.value)) {
      const w = wsOfPane(paneOpt.value);
      if (w && w !== ownWs) v.push(soft(otherWs(`--pane ${paneOpt.value}`, w)));
    }
    // the worker clone (isolation.clone): an entry for the name that is not preparing; the pane's cwd is not visible here
    if (s.clone && known) checkClone(p, ctx, v, name, null);
    // with the profile on, a worker name is a worker start whatever else the line says: without --kind claude (or with another kind)
    // herdr may still start claude from the words after `--`, and the guard cannot tell, so the line is judged as a claude start and
    // refused with D-9 (no recorded tab for the start as written: the nearest text); a missing --pane has D-9 anyway
    const workerStart = Boolean(s.profile) && roleOf(name) === 'worker' && !(known && parseName(name, s.leadPrefix, s.talkPrefix).long);
    if (isClaude || workerStart) {
      const before = v.length;
      let shift = 0; // tokens inserted in front of `--` in the corrected form
      let fixedArgs = checkClaudeArgs(p.args, name, known ? (roleOf(name) === 'lead' ? s.leadPerm : s.workerPerm) : s.workerPerm, v, s.leadPrefix, s.talkPrefix);
      if (workerStart) {
        const prof = checkProfile(p, ctx, v, fixedArgs, known ? name : null);
        if (prof.args) fixedArgs = prof.args;
        if (!isClaude) {
          const shown = name || (p.name && p.name.t) || '<name>';
          const text = D9(shown, profileLib().pluginRoot());
          if (!v.includes(text)) v.push(text);
          if (kinds.length === 0) {
            tk.splice(p.name ? p.name.i + 1 : p.at, 0, '--kind', 'claude');
            shift = 2;
          } else if (kinds[0].inline) tk[kinds[0].i] = '--kind=claude';
          else tk[kinds[0].i + 1] = 'claude';
        }
      }
      if (v.length > before || v.length) fixed = [...(p.dd >= 0 ? tk.slice(0, p.dd + shift + 1) : [...tk, '--']), ...fixedArgs];
    } else if (v.length) fixed = tk;
    // d9 (N-3): with the profile on, any other agent start (a lead name, a runner) into the pane of a worker's tab is D-9 (a worker start
    // gets the same from the tab check of checkProfile, which needs the pane to be in the tab labelled with the name)
    if (s.profile && !workerStart) {
      const text = foreignWorkerPane(known ? name : null, p, ctx);
      if (text && !v.includes(text)) v.push(text);
    }
  } else if (p.type === 'herdr-other') {
    if (p.noun === 'workspace') {
      v.push(soft(`herdr workspace ${p.verb} is the owner's: the lead works in its own workspace${ownWs ? ` (${ownWs})` : ''} and never creates or closes one`));
    } else if (p.noun === 'worktree') {
      v.push(soft(`herdr worktree ${p.verb} is the owner's: a worktree workspace is a separate workspace; the lead keeps its tabs in its own workspace${ownWs ? ` (${ownWs})` : ''} and makes git worktrees with git`));
    } else if (p.noun === 'pane' && p.verb === 'move') {
      v.push(soft(`herdr pane move is the owner's: a moved pane may leave this workspace${ownWs ? ` (${ownWs})` : ''} and gets a new pane id`));
    } else {
      if (p.noun === 'pane' && p.verb === 'split' && !p.opts.some((o) => o.name === '--no-focus')) {
        v.push(soft("herdr pane split needs --no-focus: without it the new pane takes the owner's focus"));
        fixed = [...p.tokens, '--no-focus'];
      }
      const tgt = optVals(p.opts, '--pane', '--tab')[0];
      const raw = tgt ? tgt.value : p.pos[0] && p.pos[0].t;
      if (ownWs && raw && !unknownValue(raw)) {
        const w = wsOfPane(raw); // the part of the id before ":" (an unqualified id is not judged)
        if (w && w !== ownWs) v.push(soft(otherWs(`herdr ${p.noun} ${p.verb} target ${raw}`, w)));
      }
    }
  } else {
    // hc run
    const tk = p.tokens.slice();
    const names = optVals(p.opts, '--name');
    const nm = names.length ? names[0] : null;
    const inserts = []; // right after `run`
    let name = null;
    let known = false;
    if (!nm) {
      v.push(soft('--name is missing: every tab is named, --name <pkg>-<kind> for a worker or --name <lead prefix><name> for a lead'));
      inserts.push('--name', '<pkg>-<kind>');
    } else if (!unknownValue(nm.value)) {
      name = nm.value;
      const bad = nameViolation(name, s.leadPrefix, '--name', s.talkPrefix);
      if (bad) {
        v.push(soft(bad));
        name = suggestName(name, 'worker');
        if (nm.inline) tk[nm.i] = `--name=${name}`;
        else tk[nm.i + 1] = name;
      } else known = true;
    }
    const parsed = known ? parseName(name, s.leadPrefix, s.talkPrefix) : null;
    const role = parsed ? parsed.role : 'worker';
    if (parsed && parsed.long && parsed.role === 'worker' && !p.opts.some((o) => o.name === '--outlive-parent')) {
      v.push(soft(`${name} is a long-lived tab (kind ${parsed.kind}): start it with --outlive-parent, otherwise closing the lead kills it`));
      inserts.push('--outlive-parent');
    }
    if (p.envBad) {
      v.push(`the env option ${p.envBad} cannot be checked: the guard cannot tell which program it starts, so a claude start could hide behind it (understood: -i, -, --ignore-environment, -u NAME, --unset NAME, --unset=NAME, --); pass plain NAME=value words after env instead`);
    }
    if (!p.claude && !p.envBad && known && parsed.kind !== 'runner' && ctx.devRe.length && p.progIdx < p.tokens.length) {
      const payload = p.tokens.slice(p.progIdx).join(' ');
      if (matches(payload, ctx.devRe, { powershell: ctx.powershell })) {
        v.push(soft(`"${payload}" is a long-running process (tabs.devCommands): it runs only in a runner tab, hc run --bg --outlive-parent --name <pkg>-runner --cwd <dir> <cmd>`));
      }
    }
    // the worker clone (isolation.clone): K-1..K-3 come before the claude and profile words; a wrong --cwd is replaced in the corrected form
    let cloneRes = null;
    if (s.clone) {
      const cw = startCwds(p, ctx);
      cloneRes = checkClone(p, ctx, v, known ? name : null, cw.vals, cw.msys);
      if (cloneRes.fix) for (const o of optVals(p.opts, '--cwd')) tk[o.inline ? o.i : o.i + 1] = o.inline ? `--cwd=${cloneRes.C}` : cloneRes.C;
    }
    let envRole = null;
    let fixedArgs = null;
    let prof = null;
    if (p.claude) {
      // also when the name is missing or invalid: the corrected form carries a worker name, so it must carry the worker role too
      if ((name !== null || !nm) && !p.assigns.some((a) => /^GHORC_ROLE=/i.test(a.t) && a.t.slice(11).toLowerCase() === role)) {
        v.push(`GHORC_ROLE=${role} is missing in front of claude (hc run has no --env): env GHORC_ROLE=${role} claude ...`);
        envRole = role;
        // the corrected form of an interlocutor carries the role once: a wrong GHORC_ROLE word is replaced, not put behind a second one
        if (role === 'interlocutor' && p.assigns.some((a) => /^GHORC_ROLE=/i.test(a.t))) {
          for (const a of p.assigns) if (/^GHORC_ROLE=/i.test(a.t)) tk[a.i] = `GHORC_ROLE=${role}`;
          envRole = null;
        }
      }
      // GHORC_ROLE=interlocutor belongs to the tab named with the interlocutor prefix alone (with the prefix off, to none)
      // (the words are read decoded, so GHORC_ROLE="interlocutor" behind a right GHORC_ROLE=worker is seen; one that cannot be read is refused)
      const dec = decodedPartner(p, ctx);
      const roleBad = p.assigns.map((a) => ({ a, w: roleWord(dec && dec.tokens[a.i] !== undefined ? dec.tokens[a.i] : a.t) })).filter((x) => x.w && (x.w.value === null || x.w.value === 'interlocutor'));
      if (role !== 'interlocutor' && roleBad.length) {
        const only = s.talkPrefix ? `${s.talkPrefix}<name>` : '(none: capacity.interlocutorNamePrefix is empty, so interlocutor tabs are off)';
        if (roleBad.some((x) => x.w.value === 'interlocutor')) v.push(`GHORC_ROLE=interlocutor is only for a tab named ${only}; use GHORC_ROLE=${role}`);
        if (roleBad.some((x) => x.w.value === null)) v.push(`the GHORC_ROLE value in front of claude cannot be read (a variable, a substitution or text the guard cannot see), and GHORC_ROLE=interlocutor is only for a tab named ${only}; write GHORC_ROLE=${role} in plain text`);
        for (const { a } of roleBad) tk[a.i] = `GHORC_ROLE=${role}`;
        envRole = null;
      }
      fixedArgs = checkClaudeArgs(p.args, name, role === 'lead' ? s.leadPerm : s.workerPerm, v, s.leadPrefix, s.talkPrefix);
      // the worker profile: claude words, environment words and the start state (a lead or a long-lived tab gets none of it)
      if (s.profile && role === 'worker' && !(parsed && parsed.long)) {
        prof = checkProfile(p, ctx, v, fixedArgs);
        if (prof.args) fixedArgs = prof.args;
      }
    } else if (s.profile && role === 'worker' && !(parsed && parsed.long)) {
      // env followed by a word that is no program (a variable could expand to NAME=value words or to claude itself): when claude stands
      // further on, the words in front of it are judged by D-8 all the same
      for (const w of variableWords(ctx.command || '', ctx.powershell, p.tokens[p.tokens.length - 1] === '""', 'start')) v.push(D8(w));
      // D-10 for every program under a worker name, whatever the word looks like (an 8.3 short name, a stream suffix, `claude.exe `
      // that Windows reads as claude.exe, a wrapper script, another program): only the bare word claude or the recorded path may run
      // there. A tool tab (a long-lived name such as <pkg>-runner) and a lead tab are not judged here.
      const prog = String(((decodedPartner(p, ctx) || p).tokens || [])[p.progIdx] || '');
      if (prog !== '' && !p.envBad) {
        const recorded = recordedClaude(ctx.root, profileLib());
        if (!programOk(prog, recorded)) v.push(D10(prog, recorded));
      }
      frontViolation(p, v); // D-13 (the claude starts get it in checkProfile)
    }
    if (v.length && !p.envBad) { // with an env option that cannot be read a corrected form would only echo it
      let head = tk.slice(0, p.progIdx);
      if (prof && prof.drop.size) head = head.filter((_, k) => !prof.drop.has(k)); // contradicting assignments: after env, so no index in front moves
      // the profile's own environment words include GHORC_ROLE=worker, so they replace the one the role check adds
      const envAdd = prof ? prof.env : envRole ? [`GHORC_ROLE=${envRole}`] : [];
      if (envAdd.length) {
        if (p.envIdx >= 0) head.splice(p.envIdx + 1, 0, ...envAdd);
        else head = [...head, ENV_EXAMPLE, ...envAdd];
      }
      head.splice(p.run + 1, 0, ...inserts);
      // a clone role started with no --cwd: `--cwd <D>/<n>` right after `--name <n>`
      if (cloneRes && cloneRes.fix && nm && !optVals(p.opts, '--cwd').length) head.splice(nm.i + (nm.inline ? 1 : 2) + inserts.length, 0, '--cwd', cloneRes.C);
      fixed = fixedArgs ? [...head, tk[p.progIdx], ...fixedArgs] : [...head, ...tk.slice(p.progIdx)];
    }
    if (known) dupAndLimit(name);
  }
  return { violations: v, fixed: fixed ? show(fixed) : null };
}


// Git Bash turns an argument that starts with "/" into a path; PowerShell converts nothing, so its forms carry no prefix.
const msys = (powershell) => (powershell ? '' : 'MSYS_NO_PATHCONV=1 ');

// A send into a pane by the lead: the payload is one line without " or a backtick (it may be cut or submitted early, and
// PowerShell drops quotes in a native argument), and nothing goes to a pane whose fresh list row is `blocked` (the text plus
// Enter would answer its dialog). `send-keys` of single keys only (a digit, a letter, enter, escape, an arrow) stays allowed to a
// blocked pane: that is how a dialog is answered when the owner says so. `unknown` is not denied: a freshly started session may
// show it before its first prompt.
const KEY_NAMES = /^(?:.|enter|return|escape|esc|tab|space|backspace|bspace|delete|del|up|down|left|right|home|end|pageup|pagedown|pgup|pgdn|(?:c|ctrl|m|alt|s|shift)[-+].|f\d{1,2})$/i;
const onlyKeys = (x) => x.verb === 'send-keys' && x.payload.length > 0 && x.payload.every((k) => KEY_NAMES.test(k));
function checkSend(x, ctx) {
  const v = [];
  const pfx = msys(ctx.powershell);
  if (x.verb !== 'send-keys') {
    const text = x.payload.join(' ');
    const bad = [/[\r\n]/.test(text) && 'a newline', text.includes('"') && 'a double quote', text.includes('`') && 'a backtick'].filter(Boolean);
    if (bad.length) {
      v.push(soft(`the text carries ${bad.join(', ')}: a pane send must be one line without " or backticks, or it may be cut, submitted early or lose its quotes. Write the text to a file and send one line that points to it: ${pfx}herdr pane run <pane_id> "Read <file> and follow it."`));
    }
  }
  const tgt = x.target;
  if (tgt && !unknownValue(tgt) && !onlyKeys(x)) {
    const all = ctx.list('herdr');
    const low = tgt.toLowerCase();
    const e = all && all.find((a) => (a.pane && a.pane.toLowerCase() === low) || (a.name && a.name.toLowerCase() === low));
    if (e && e.status === 'blocked') {
      v.push(`${tgt} is blocked on a dialog (herdr agent list): text sent now would answer it. Read its screen (herdr pane read ${e.pane || tgt} --source recent --lines 40) and tell the owner; never answer a permission prompt yourself. When the owner tells you the answer, send it as single keys: ${pfx}herdr pane send-keys ${e.pane || tgt} <key> enter (a digit, y/n, enter, escape or an arrow).`);
    }
  }
  return v;
}

// -> reason string, or null when the command is fine. Never throws: a command with an hc or herdr word that the guard cannot
// parse (an error, nesting deeper than MAX_NEST) is denied; any other command never gets here.
const UNREADABLE = 'the guard could not parse this command (nesting too deep or an internal error): write it as plain one-line commands';
// workspace: the own herdr workspace id, or a function that returns it (asked once, only when a herdr command is judged).
// registered: the registered worker rows (readRegistered): their live names count as used names and as held slots (B-13).
function checkCommand(command, { powershell = false, s, list, root, cwd, self, session, workspace = '', envWorkspace = '', clones = [], registered = [] }) {
  const { line, done } = refusal();
  try {
    // K-4: the lead's command that names a clone (the hook calls cloneTouch itself for every command; here for direct callers)
    const touched = clones.length ? cloneTouch(command, { clones, powershell, starts: true, cwd, root }) : null;
    if (touched) return touched;
    if (!HC_HERDR_WORD.test(command)) return null;
    const cmds = parseCommand(command, powershell);
    const sends = sendCommands(command, powershell);
    const keys = s.profile ? hcKeysCommands(command, powershell) : [];
    const strange = s.profile ? unknownWrapperWords(command, powershell) : []; // d10 (V-4)
    if (!cmds.length && !sends.length && !keys.length && !strange.length && !/\btab\b/i.test(command) && !hiddenSplit(command, powershell)) return null;
    const cache = {};
    const needWs = sends.length > 0 || cmds.some((p) => p.type !== 'hc-run');
    let ws = workspace;
    if (typeof workspace === 'function') {
      try {
        ws = needWs ? workspace() : '';
      } catch {
        ws = '';
      }
    }
    const ctx = { s, command, root, cwd, self, session, workspace: ws, envWorkspace: String(envWorkspace || '').toLowerCase(), powershell, clones, registered, devRe: compile(s.devCommands), pending: [], list: (kind) => (kind in cache ? cache[kind] : (cache[kind] = list(kind))) };
    const lines = [];
    for (const p of cmds) {
      let r;
      try {
        r = checkParsed(p, ctx);
      } catch {
        continue;
      }
      if (!r.violations.length) continue;
      const head = p.type === 'tab-create' ? 'herdr tab create' : p.type === 'agent-start' ? 'herdr agent start' : p.type === 'herdr-other' ? `herdr ${p.noun} ${p.verb}` : 'hc run';
      lines.push(`${head}:`);
      for (const x of r.violations) lines.push(line(x));
      if (r.fixed) lines.push(`Corrected form: ${r.fixed}`);
    }
    try {
      const before = new Set(lines);
      const extra = [...new Set(rawRunReasons(command, powershell, cmds).map(line))].filter((x) => !before.has(x));
      if (extra.length) lines.push('hc run:', ...extra);
    } catch {
      /* the blanked reading above stands */
    }
    // the shape of a tab create (see TAB_SHAPE) and the --cwd values of the canonical form
    if (/\btab\b/i.test(command)) {
      const v = tabCreateLines(command, ctx, lines.some((l) => l.startsWith('- --cwd is missing')));
      if (v.length) {
        lines.push('herdr tab create --cwd:');
        lines.push(...new Set(v.map(line)));
      }
    }
    for (const x of sends) {
      let v = [];
      try {
        v = checkSend(x, ctx);
      } catch {
        continue;
      }
      if (!v.length) continue;
      lines.push(`herdr pane ${x.verb}:`);
      for (const t of v) lines.push(line(t));
    }
    // d9 (N-3): with the profile on, a text that starts claude in a pane (herdr pane run|send-text|send-keys, hc keys) is a start that
    // no profile word and no recorded tab stands behind, whatever pane or name it addresses: D-9, the text that says how a worker starts
    if (s.profile) {
      const plugin = profileLib().pluginRoot();
      // d10 (V-4): a word in front of a start that is no wrapper the guard knows: D-11 names it (the start behind it is not read)
      if (strange.length) lines.push('hc run / herdr start:', ...strange.map((n) => line(D11(n, plugin))));
      const typed = [...sends.map((x) => ({ head: `herdr pane ${x.verb}`, target: x.target, text: x.payload.join(' '), words: x.verb === 'send-keys' ? x.payload : null })), ...keys.map((x) => ({ head: 'hc keys', target: x.target, text: x.text, words: x.words }))];
      for (const x of typed) {
        if (!startsClaudeText(x.text, powershell) && !(x.words && startsClaudeKeys(x.words, powershell))) continue;
        lines.push(`${x.head}:`, line(D9(x.target && !unknownValue(x.target) ? x.target : '<name>', plugin)));
      }
    }
    if (!lines.length) return null;
    return done(`tabs-guard: tab command refused (config tabs, docs/hooks.md#tabs-guardcjs; tabs.enabled=false turns the guard off).\n${lines.join('\n')}`);
  } catch {
    return `tabs-guard: tab command refused (config tabs, docs/hooks.md#tabs-guardcjs; tabs.enabled=false turns the guard off).\n- ${UNREADABLE}`;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 0.21.0: worker.cjs spawn, and the raw spawn forms of the other terminal hosts (tmux, WezTerm, Windows Terminal, Warp)
// A worker is started through `worker.cjs spawn`; its arguments are judged here like the claude arguments of a raw start (--model,
// --effort, --name). The permission arguments come from the config inside worker.cjs, so the command line does not carry them.
const WORKER_SPAWN = new RegExp(String.raw`^(?:node(?:\.exe)?\s+(?:-[\w-]+(?:=\S+)?\s+)*)?(?:\S*[\\/])?worker\.cjs(?:\s+--(?:session|root)(?:=|\s+)\S+)*\s+spawn(?=\s|$)(.*)$`, 'i');
const hostProg = (n) => String.raw`^\s*(?:\S*[\\/])?${n}(?:\.exe)?(?:\s+-[\w-]+(?:=\S+)?)*\s+`;
// the verbs that start a pane, tab or window; a send or a close is not a spawn
const RAW_SPAWN = [
  ['tmux', new RegExp(`${hostProg('tmux')}(?:new-window|neww|split-window|splitw|new-session|new)\\b`, 'i')],
  ['wezterm cli', new RegExp(`${hostProg('wezterm')}cli\\s+(?:spawn|split-pane)\\b`, 'i')],
  ['wtcli', new RegExp(`${hostProg('wtcli')}new-tab\\b`, 'i')],
  ['wt', new RegExp(`${hostProg('wt')}(?:new-tab|nt|split-pane|sp)\\b`, 'i')],
  ['warp', /^.*\bwarp(?:preview)?:\/\//i],
];
// a command that starts claude (the program word, with or without a path) or the launcher of worker.cjs
const STARTS_CLAUDE = /(?<![\w.-])claude(?:\.exe|\.cmd|\.ps1)?(?![\w.-])|(?:^|[\s"'\\/])(?:l-[0-9a-f]{8}|launch)\.cjs\b/i;
const WORKER_WORD = /worker\.cjs|tmux|wezterm|wtcli|\bwt(?:\.exe)?\b|warp(?:preview)?:\/\//i;
const WORKER_SPAWN_FORM = 'node "${CLAUDE_PLUGIN_ROOT}/scripts/worker.cjs" spawn --name <pkg>-<kind> --model <opus|sonnet|haiku|fable> --effort <low|medium|high|xhigh|max> --cwd <dir> --brief <file> (plus --profile when isolation.workerProfile is on)';

// The violations of the arguments of one `worker.cjs spawn`: words = the words after `spawn`.
function workerSpawnLines(words, s) {
  const v = [];
  const optv = (name) => {
    for (let i = 0; i < words.length; i++) {
      if (words[i] === name) return i + 1 < words.length ? words[i + 1] : '';
      if (words[i].startsWith(`${name}=`)) return words[i].slice(name.length + 1);
    }
    return undefined;
  };
  const name = optv('--name');
  const roleVal = optv('--role');
  let role = 'worker';
  if (roleVal !== undefined && !unknownValue(roleVal)) {
    if (roleVal !== 'worker' && roleVal !== 'lead') v.push(soft(`--role ${roleVal} is not worker or lead`));
    else role = roleVal;
  }
  const shownName = name !== undefined && !unknownValue(name) ? name : null;
  // --model and --effort are the ones of a raw start (checkClaudeArgs); the name rule follows below
  const args = [];
  const model = optv('--model');
  const effort = optv('--effort');
  if (model !== undefined) args.push('--model', model);
  if (effort !== undefined) args.push('--effort', effort);
  checkClaudeArgs(args, shownName, [], v, s.leadPrefix, s.talkPrefix);
  if (name === undefined) {
    v.push(soft(`--name is missing: pass --name <pkg>-<kind> for a worker, or --name ${s.leadPrefix}<name> with --role lead`));
  } else if (shownName !== null) {
    const bad = nameViolation(shownName, s.leadPrefix, '--name', s.talkPrefix);
    if (bad) v.push(soft(bad));
    else {
      const p = parseName(shownName, s.leadPrefix, s.talkPrefix);
      if (p.role !== role) v.push(soft(`--name ${shownName} is ${p.role === 'interlocutor' ? 'an' : 'a'} ${p.role} name but --role is ${role}`));
    }
  }
  return v;
}

// -> reason string, or null. Never throws (a parse problem is "no objection"): the hook only calls it for the lead.
function checkWorkerCommand(command, { powershell = false, s } = {}) {
  const { line, done } = refusal();
  try {
    if (!WORKER_WORD.test(command)) return null;
    const lines = [];
    for (const seg of segments(command, { powershell })) {
      for (const form of variants(seg)) {
        const m = WORKER_SPAWN.exec(form);
        if (!m) continue;
        const bad = workerSpawnLines(m[1].trim().split(/\s+/).filter(Boolean), s);
        for (const x of bad.map(line)) if (!lines.includes(x)) lines.push(x);
        break;
      }
    }
    const head = lines.length ? ['worker.cjs spawn:', ...lines] : [];
    const hit = RAW_SPAWN.find(([, re]) => matches(command, [re], { powershell }));
    if (hit && (hit[0] === 'warp' || STARTS_CLAUDE.test(command))) {
      head.push(`${hit[0]}:`, line(`a worker is started through worker.cjs, never by a raw ${hit[0]} command (the status files, the registration and the launcher come with it): ${WORKER_SPAWN_FORM}`));
    }
    if (!head.length) return null;
    return done(`tabs-guard: worker command refused (config tabs, docs/hooks.md#tabs-guardcjs; tabs.enabled=false turns the guard off).\n${head.join('\n')}`);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Long-running processes (tabs.devCommands): only in a runner tab
// The first segment of a command line that matches a pattern of tabs.devCommands, or null. A quoted payload (`herdr pane run <pane> "<cmd>"`)
// is blanked by cmd.cjs, so a launch in a tab does not match; the `hc run ... <cmd>` payload is judged in checkParsed.
// pnpm exec / pnpm dlx / yarn dlx|exec / bunx / bun x run a tool of the project: read as the tool itself (npx is peeled by cmd.cjs).
const TOOL_RUNNER = /^(?:(?:pnpm|yarn)\s+(?:exec|dlx)|pnpm\s+x|bunx|bun\s+x)\s+(?:--?[\w-]+(?:=\S+)?\s+)*/i;
function devMatch(command, patterns, powershell) {
  try {
    const res = compile(patterns); // a pattern that does not compile is dropped, the others stay
    if (!res.length) return null;
    for (const seg of segments(String(command), { powershell })) {
      if (matches(seg, res, { powershell })) return seg;
      if (TOOL_RUNNER.test(seg) && matches(seg.replace(TOOL_RUNNER, ''), res, { powershell })) return seg;
    }
  } catch {
    /* never throws: a parse problem is "no match" */
  }
  return null;
}

// The bound of a `herdr agent list` read of the guard: 2500 ms, or GHORC_TOOL_TIMEOUT_MS when it is a positive number (tests on a loaded machine).
const listMs = (env = process.env) => {
  const n = Number(env.GHORC_TOOL_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 2500;
};

// One deadline for every read of a hook run (herdr agent list, tab list, pane list, hc ls): the guard prints its decision no later than
// DECISION_MS after the hook process started, because a hook that Claude Code stops at its own timeout lets the command through. The hook
// script sets it (setDeadline); without it (library use, tests of single functions) nothing is clamped. A read that has no time left is
// not started and counts as failed, which the callers already treat as "unreadable" (a profiled agent start is then refused by D-9).
// GHORC_DECISION_MS (a positive number) replaces the 6000 for the tests of a loaded machine, as GHORC_TOOL_TIMEOUT_MS does for the lists.
// d9 (N-8): a value above 6000 counts only when GHORC_TEST is set (a test run); in a real environment it is read as 6000, so no value can
// carry the decision past the hook's own timeout. A smaller value always counts.
const DEFAULT_DECISION_MS = 6000;
const decisionMs = (env = process.env) => {
  const n = Number(env.GHORC_DECISION_MS);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_DECISION_MS;
  return n > DEFAULT_DECISION_MS && !String(env.GHORC_TEST || '').trim() ? DEFAULT_DECISION_MS : n;
};
let DEADLINE_AT = null;
function setDeadline(at = Date.now() - process.uptime() * 1000 + decisionMs()) {
  DEADLINE_AT = at;
}
const bounded = (run = execFileSync) => (file, args, o = {}) => {
  if (DEADLINE_AT === null) return run(file, args, o);
  const left = Math.floor(DEADLINE_AT - Date.now()); // execFileSync wants an unsigned integer
  if (left <= 0) throw new Error('the time for this decision is used up');
  return run(file, args, { ...o, timeout: Math.min(Number(o.timeout) > 0 ? Math.floor(Number(o.timeout)) : left, left) });
};
// A file-system read of a start decision that a path which does not answer (a UNC share, a dead drive) could hold past the hook's own
// timeout, run as `node -e <code> <args>` under the deadline of the run: -> stdout, or throws (no time left, timed out, failed).
// Without a deadline (library use) the child gets the decision time (6 s).
function inChild(code, args = []) {
  const out = bounded()(process.execPath, ['-e', code, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 20, timeout: decisionMs() });
  return String(out);
}
// profile.startState(root, cfg) in such a child: the fingerprint stats claude on PATH. -> { ok, state, text }; throws like inChild.
function boundedStartState(root, cfg) {
  const out = inChild(
    'const r = require(process.argv[1]).startState(process.argv[2], JSON.parse(process.argv[3])); process.stdout.write(JSON.stringify({ ok: r.ok, state: r.state, text: r.text }));',
    [require.resolve('./profile.cjs'), root, JSON.stringify(cfg)],
  );
  const r = JSON.parse(out);
  if (!r || typeof r.ok !== 'boolean' || typeof r.text !== 'string') throw new Error('the start state came back unreadable');
  return r;
}

// The terminal backend of this session, 'hc' | 'herdr' | 'none' (the test seams count as a backend); asked only after a match.
function backendKind(env = process.env, cwd, session) {
  try {
    if (env.GHORC_CAPACITY_HC_JSON !== undefined) return 'hc';
    if (env.GHORC_CAPACITY_HERDR_JSON !== undefined) return 'herdr';
    return backend.detect({ env, cwd, timeoutMs: listMs(env), session, verdictOnly: true, exec: backend.cachedExec(session, bounded()) }).backend;
  } catch {
    return 'none';
  }
}

// The deny reason for a dev command: the lead gets the runner form, a subagent or worker the instruction to report BLOCKED.
function devReason(seg, command, { kind, lead, background, powershell }) {
  const shown = seg.replace(/""/g, '"..."');
  const bg = background ? ' A background task (run_in_background) hides it just the same.' : '';
  const head = `tabs-guard: "${shown}" is a long-running process (matches tabs.devCommands): it runs only in a <pkg>-runner tab, never in a shell or a background task.${bg}`;
  if (!lead) {
    const exact = String(command).replace(/\s+/g, ' ').trim().slice(0, 300);
    return `${head} A subagent or worker does not start it: end your report with BLOCKED <name>: <why>, with the exact command \`${exact}\` and its directory, and the lead starts it in a runner tab.`;
  }
  const ws = powershell ? '$env:HERDR_WORKSPACE_ID' : '"$HERDR_WORKSPACE_ID"';
  const herdr = `herdr tab create --workspace ${ws} --no-focus --label <pkg>-runner --cwd <dir>, then ${msys(powershell)}herdr pane run <pane_id> "${shown}"`;
  const hc = `hc run --bg --outlive-parent --name <pkg>-runner --cwd <dir> ${shown}`;
  return `${head} Runner form (${kind}): ${kind === 'hc' ? hc : herdr}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Monitoring
const IDLE = new Set(['idle', 'done']);
const KNOWN_STATUS = new Set(['working', 'idle', 'done', 'blocked']);
const STATE_KEEP_MS = 7 * 24 * 3600 * 1000;
const stateFile = (session) => path.join(tmpDir(), `tabs-${safeId(session).slice(0, 16)}.json`);

function readTabState(session) {
  try {
    const j = JSON.parse(fs.readFileSync(stateFile(session), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) && j.workers && typeof j.workers === 'object' && !Array.isArray(j.workers) ? j : { workers: {} };
  } catch {
    return { workers: {} };
  }
}
// Writes the state and drops the state files of other sessions that are older than 7 days.
function writeTabState(session, state, now = Date.now()) {
  try {
    fs.mkdirSync(tmpDir(), { recursive: true, mode: 0o700 });
    atomicWrite(stateFile(session), JSON.stringify(state));
    for (const f of fs.readdirSync(tmpDir())) {
      if (!/^(?:tabs|backend)-.*\.json$/.test(f)) continue; // backend-*: the verdict cache of lib/backend.cjs
      try {
        const p = path.join(tmpDir(), f);
        if (p !== stateFile(session) && now - fs.statSync(p).mtimeMs > STATE_KEEP_MS) fs.rmSync(p, { force: true });
      } catch {
        /* a file that cannot be removed stays */
      }
    }
  } catch {
    /* the state is optional: without it the runtime restarts at every run */
  }
}

// The live list of the active backend, read once: { kind, entries, self } or null (no backend, tool missing, unreadable).
// prefer ('hc' | 'herdr'): which backend to take when both are present (the PreToolUse check passes the backend of the command; the
// caller compares kind). Seams like capacity.liveWorkers: GHORC_CAPACITY_HC_JSON and GHORC_CAPACITY_HERDR_JSON (prefer picks
// which is read first). Otherwise backend.detect decides, honouring GHORC_HC_BIN / GHORC_HERDR_BIN; its herdr probe is the list.
function readLive(env = process.env, cwd, prefer, session, run = bounded()) {
  try {
    const seams = {
      hc: () => (env.GHORC_CAPACITY_HC_JSON !== undefined ? { kind: 'hc', entries: parseHcList(env.GHORC_CAPACITY_HC_JSON), self: String(env.HC_TERMINAL_ID || '').trim() } : null),
      herdr: () => (env.GHORC_CAPACITY_HERDR_JSON !== undefined ? { kind: 'herdr', entries: parseHerdrList(env.GHORC_CAPACITY_HERDR_JSON), self: '' } : null),
    };
    for (const k of prefer === 'herdr' ? ['herdr', 'hc'] : ['hc', 'herdr']) {
      const r = seams[k]();
      if (r) return r.entries ? r : null;
    }
    // the verdict may come from the 30 s cache; the list is as fresh as `run` gives it (the tab rules: a new `herdr agent list`)
    const d = backend.detect({ env, cwd, prefer, timeoutMs: listMs(env), session, exec: run });
    if (d.backend === 'hc') {
      const raw = backend.hcText(env, run);
      const entries = raw === null ? null : parseHcList(raw);
      return entries ? { kind: 'hc', entries, self: d.terminal } : null;
    }
    if (d.backend === 'herdr' && !d.failed) {
      const entries = parseHerdrList(d.raw);
      return entries ? { kind: 'herdr', entries, self: '' } : null;
    }
  } catch {
    /* unreadable: no report */
  }
  return null;
}

const readCmd = (live, e) => (live.kind === 'hc' ? `hc read ${e.name}` : `herdr pane read ${e.pane || '<pane>'} --source recent --lines 40`);
const closeCmd = (live, e) => (live.kind === 'hc' ? `hc kill ${e.name}; hc rm ${e.name}` : `herdr tab close ${e.tab || '<tab_id>'}`);
const BLOCKED_RESULT = /^(?:BLOCKED\s|VERDICT BLOCKED(?:\s|$))/;

// evaluate(live, state, now, { root, s }) -> { live: n, lines: [], blocked: [names], finished: [names], stopNew: [{ key, flag }], state, toNotify: [names] }
// Does not touch the disk except for the report files; the caller saves state. A result line counts only when the report was written
// at or after the last recorded task send to that worker, else (no send recorded) at or after the first sighting of the tab (a name is
// reused across fix rounds, so an old report is normal; see freshSince). stopNew: the
// BLOCKED / FINISHED / NORESULT flags that have not yet blocked Stop (state `sb`); the caller records them with markStopped when it blocks.
// Whether the Stop input shows no live background wait: true only when background_tasks is a list and none of its in-flight
// entries is a shell or monitor task (the form a background `hc wait` / `herdr agent wait` takes). Unknown input: false.
const WAIT_TYPE = /^(shell|bash|local_bash|monitor|monitor_mcp)$/i;
const TASK_DONE = /^(completed|failed|killed)$/i;
function noLiveWait(tasks) {
  if (!Array.isArray(tasks)) return false;
  return !tasks.some((t) => t && WAIT_TYPE.test(String(t.type == null ? '' : t.type)) && !TASK_DONE.test(String(t.status == null ? '' : t.status)));
}
const NOWAIT_REPEAT_MS = 10 * 60 * 1000;
const CLOSE_CHECK_MS = 60 * 60 * 1000;
// NORESULT: a worker that was just sent a task turns `working` a moment later, so the flag waits this long after the send; a send
// whose tab has not shown up in the list yet is remembered this long
const NORESULT_GRACE_MS = 60 * 1000;
const TASK_KEEP_MS = 60 * 60 * 1000;
const PROFTAB_KEEP_MS = 24 * 60 * 60 * 1000; // a recorded profiled worker tab (isolation.workerProfile) is trusted for this long

// A text that only drives the session (/exit, /clear, /compact ...) is not a task: the closing sequence (result accepted, `/exit`)
// must not make the delivered result stale. Judged on the decoded text of the send, before quotes are blanked.
const SESSION_COMMAND = /^\/(?:exit|quit|clear|compact|resume|rewind|help|status|cost|context|usage|model|config|doctor|memory|login|logout)(?:\s.*)?$/i;
const isTaskText = (words) => {
  const t = words.join(' ').trim();
  return t !== '' && !SESSION_COMMAND.test(t);
};
const PROMPT_OPTS = new Set([...HERDR_VALUE_OPTS, '--until']);

// Whether the claude arguments of an hc run carry a prompt: a positional word (a quoted word is blanked to "" by cmd.cjs), not the
// value of an option. An option that takes exactly one value consumes the next word; a flag takes none; a variadic option (--allowedTools
// ...) or one this list does not know may take the next words, so a word after it is not taken for the prompt. Where it cannot tell
// it answers false: the start then records nothing (the seen-working signal still covers the worker).
const CLAUDE_VALUE_OPTS = new Set(['--model', '--effort', '-n', '--name', '--permission-mode', '--append-system-prompt', '--system-prompt', '--append-system-prompt-file', '--system-prompt-file', '--settings', '--session-id', '--agent', '--agents', '--fallback-model', '--output-format', '--input-format', '--max-turns', '--max-budget-usd', '--setting-sources', '--permission-prompt-tool', '--plugin-dir']);
// variadic: the words run up to the next word that starts with - (the worker profile ends its run with --permission-mode), so a word
// after one of these is not taken for the prompt
const CLAUDE_VARIADIC = new Set(['--tools', '--add-dir', '--mcp-config', '--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools']);
const CLAUDE_FLAGS = new Set(['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--verbose', '--continue', '-c', '--print', '-p', '--strict-mcp-config', '--fork-session', '--bare', '--include-partial-messages', '--no-session-persistence', '--chrome', '--no-chrome']);
function claudeHasPrompt(args) {
  let unsure = false; // after an option that may take several or unknown values: until the next option word
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === '--') return i + 1 < args.length; // everything after is positional
    if (t.startsWith('-') && t !== '-' && t !== '""') {
      unsure = false;
      if (t.includes('=') || CLAUDE_FLAGS.has(t)) continue;
      if (CLAUDE_VARIADIC.has(t)) unsure = true;
      else if (CLAUDE_VALUE_OPTS.has(t)) i++;
      else unsure = true;
      continue;
    }
    if (!unsure) return true; // a positional word that no option takes
  }
  return false;
}

// The workers a command hands a task to (lowercase names): `hc run ... claude ... "<task>"`, `hc send <name> "<text>"`, the text
// sends `herdr pane run|send-text <pane or name> "<text>"` and `herdr agent prompt <name or pane> "<text>"` (a pane id is resolved by
// the herdr list, read only when needed). A send whose decoded text is only a session command (SESSION_COMMAND) is not a task.
// Recorded by the PreToolUse check for NORESULT; what it cannot read records nothing. A herdr send counts only for a pane of this
// lead's own inventory (the workspace and project test of the worker list; ctx = { root, self, leadPrefix, workspace: () => id });
// a name that is not listed at all is taken as a tab that has not shown up yet.
function taskNames(command, powershell, list, ctx = {}) {
  const out = [];
  const add = (n) => {
    if (typeof n === 'string' && !unknownValue(n) && !out.includes(n.toLowerCase())) out.push(n.toLowerCase());
  };
  const herdrWorker = (target) => {
    if (!target || unknownValue(target)) return;
    const low = target.toLowerCase();
    const all = list('herdr');
    const same = (a) => (a.pane && a.pane.toLowerCase() === low) || (a.name && a.name.toLowerCase() === low);
    const ws = String(typeof ctx.workspace === 'function' ? ctx.workspace() : ctx.workspace || '').toLowerCase();
    const mine = all ? inventory(all, 'herdr', { root: ctx.root, self: ctx.self, leadPrefix: ctx.leadPrefix, talkPrefix: ctx.talkPrefix, workspace: ws, clones: ctx.clones }).find(same) : null;
    if (mine) add(mine.name);
    else if (!target.includes(':') && !(all && all.some(same))) add(target);
  };
  if (!HC_HERDR_WORD.test(String(command))) return out; // the prefilter of parseCommand: every form the start checks see is seen here
  for (const p of parseCommand(command, powershell)) {
    if (p.type !== 'hc-run' || !p.claude || !claudeHasPrompt(p.args)) continue;
    const nm = optVals(p.opts, '--name')[0];
    if (nm) add(nm.value);
  }
  for (const words of rawSegments(command, powershell)) {
    const c = cliTokens(words) || cliTokens(peelWrappers(words));
    if (!c) continue;
    const t = c.tokens;
    if (c.prog === 'hc') {
      const { pos } = scan(t, 1, t.length, HC_VALUE_OPTS);
      if (pos.length > 1 && pos[0].t.toLowerCase() === 'send' && isTaskText(t.slice(pos[1].i + 1))) add(pos[1].t);
      continue;
    }
    for (let i = 1; i + 1 < t.length; i++) {
      if (t[i].toLowerCase() !== 'agent' || t[i + 1].toLowerCase() !== 'prompt') continue;
      const { opts, pos } = scan(t, i + 2, t.length, PROMPT_OPTS);
      if (!opts.some(isHelp) && pos.length > 1 && isTaskText(pos.slice(1).map((x) => x.t))) herdrWorker(pos[0].t);
      break;
    }
  }
  for (const x of sendCommands(command, powershell)) {
    if (x.verb !== 'send-keys' && isTaskText(x.payload)) herdrWorker(x.target);
  }
  return out;
}

// One definition of "fresh" for FINISHED, NORESULT, STALLED and GONE: a result line counts when its report was written at or after the
// last recorded task send to that worker; only when no send is recorded (0) the tab's first sighting is the bound. A report written
// after the send is fresh whenever the guard first saw the tab (the lead often starts a worker and sees the tab only after it finished),
// and a second task in the same tab is not answered by the first task's line.
const freshSince = (firstSeen, taskAt) => (taskAt > 0 ? taskAt : firstSeen);
const clock = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
// " (its report still ends with a result line from 07:14, written before the task sent at 07:20)": the note of NORESULT and STALLED
// when the report has a result line that is not fresh; empty without one
const staleNote = (res, since, sent) => (res ? ` (its report still ends with a result line from ${clock(res.mtimeMs)}, written before ${sent ? 'the task sent' : 'this tab was first seen'} at ${clock(since)})` : '');

// Records in the state of this session that these workers were handed a task now, for the NORESULT flag.
function recordTasks(session, names, now = Date.now()) {
  if (!names.length) return;
  const st = readTabState(session);
  st.tasked = { ...(st.tasked && typeof st.tasked === 'object' && !Array.isArray(st.tasked) ? st.tasked : {}) };
  for (const n of names) st.tasked[n] = now;
  writeTabState(session, st, now);
}

// The worker labels of the allowed `herdr tab create` commands in a command (lowercase): a worker tab that the profile's environment
// words were checked on. Recorded after the whole command passed, read by the D-9 check of `herdr agent start`.
function profileTabNames(command, powershell, s) {
  const out = [];
  for (const p of parseCommand(command, powershell)) {
    if (p.type !== 'tab-create') continue;
    const l = optVals(p.opts, '--label')[0];
    if (!l || unknownValue(l.value) || nameViolation(l.value, s.leadPrefix, '--label', s.talkPrefix)) continue;
    const pn = parseName(l.value, s.leadPrefix, s.talkPrefix);
    if (pn.ok && pn.role === 'worker' && !pn.long && !out.includes(l.value.toLowerCase())) out.push(l.value.toLowerCase());
  }
  return out;
}
function recordProfileTabs(session, names, now = Date.now()) {
  if (!names.length) return;
  const st = readTabState(session);
  st.profTabs = { ...(st.profTabs && typeof st.profTabs === 'object' && !Array.isArray(st.profTabs) ? st.profTabs : {}) };
  for (const n of names) st.profTabs[n] = now;
  writeTabState(session, st, now);
}

// D-12: the state of this session keeps one more key, `profSeen` (the time the guard first saw isolation.workerProfile on in this
// session). markProfileSeen writes it once; profileWasSeen tells a later hook run that the profile has been on, so a config that is gone
// or unreadable now does not read as "never opted in".
function markProfileSeen(session, now = Date.now()) {
  const st = readTabState(session);
  if (typeof st.profSeen === 'number') return;
  st.profSeen = now;
  writeTabState(session, st, now);
}
const profileWasSeen = (session) => typeof readTabState(session).profSeen === 'number';
const D12 = 'worker profile: .claude/ghorc.json had isolation.workerProfile on earlier in this session and is now missing or unreadable; restore it before starting a worker.';

// Records the names of an hc close in the state of this session, for the CLOSE? check of the next report.
function recordClose(session, names, now = Date.now()) {
  if (!names.length) return;
  const st = readTabState(session);
  st.closing = { ...(st.closing && typeof st.closing === 'object' ? st.closing : {}) };
  for (const n of names) st.closing[n] = now;
  writeTabState(session, st, now);
}

// live: the host list ({ kind, entries, self }) or null when no host list can be read (a file-mode host has none, or the read failed);
// regs: the registered workers (readRegistered), judged from their registration and status file whatever the host says (G-d).
function evaluate(live, prevState, now, { root, s, workspace = '', session = '', clones = [], regs = [] }) {
  const hasHost = Boolean(live);
  if (!hasHost) live = { kind: 'none', entries: [], self: '' };
  const ws = String(workspace || '').toLowerCase();
  const regKeys = new Set(regs.map((r) => r.key));
  // a worker with a registration is judged by it alone: its tab in the host list would be a second, contradicting reading
  const inv = inventory(live.entries, live.kind, { root, self: live.self, leadPrefix: s.leadPrefix, talkPrefix: s.talkPrefix, workspace: ws, clones }).filter((e) => !regKeys.has(e.name.toLowerCase()));
  const state = { workers: {} };
  const rows = [];
  const toNotify = [];
  const stopNew = [];
  const goneLines = [];
  const taskedOld = prevState.tasked && typeof prevState.tasked === 'object' && !Array.isArray(prevState.tasked) ? prevState.tasked : {};
  for (const e of inv) {
    const key = e.name.toLowerCase();
    const prev = prevState.workers[key];
    const isNew = !(prev && typeof prev === 'object' && typeof prev.firstSeen === 'number');
    const w = isNew ? { firstSeen: now, status: e.status, statusSince: now, notified: false } : { ...prev };
    const taskAt = typeof taskedOld[key] === 'number' ? taskedOld[key] : 0; // the last recorded task send to this worker
    const res0 = isNew ? resultLine(root, key, s.outbox) : null;
    if (isNew && res0 && !taskAt && e.status !== 'working' && e.status !== 'blocked') w.rq = true; // first seen with a result line of an unplaced round (no recorded send): quiet until its status changes
    if (w.status !== e.status) {
      w.status = e.status;
      w.statusSince = now;
      delete w.rq;
    }
    if (e.status === 'working') {
      w.worked = true; // the guard saw it work: it was given a task
      w.wAt = now; // when: a sighting after a recorded send ends that send's grace period
    }
    if (e.status !== 'blocked') w.notified = false;
    else if (!w.notified) {
      toNotify.push(e.name);
      w.notified = true;
    }
    const long = e.parsed.long;
    const res = resultLine(root, key, s.outbox);
    const since = freshSince(w.firstSeen, taskAt);
    const fresh = res && res.mtimeMs >= since ? res : null;
    const stale = res && !fresh ? staleNote(res, since, taskAt > 0) : ''; // a result line that is there but not fresh, said in the NORESULT and STALLED texts
    const runMin = Math.max(0, Math.floor((now - w.firstSeen) / 60000));
    const idleMin = IDLE.has(e.status) ? Math.max(0, Math.floor((now - w.statusSince) / 60000)) : 0;
    const flags = [];
    const finished = Boolean(fresh) && (e.status === 'working' ? fresh.mtimeMs >= w.statusSince : e.status !== 'blocked');
    if (e.status === 'blocked') flags.push(['BLOCKED', `${e.name} waits on a dialog. Read its screen (${readCmd(live, e)}) and tell the owner; never answer a permission prompt yourself.`]);
    if (finished && BLOCKED_RESULT.test(fresh.line)) {
      flags.push(['FINISHED', `${e.name} reported ${JSON.stringify(fresh.line)}: BLOCKED by the worker. Bring it to the owner; close the tab (${closeCmd(live, e)}) after the owner decides.`]);
    } else if (finished) {
      flags.push(['FINISHED', `${e.name} wrote ${JSON.stringify(fresh.line)} but its tab is still open. Accept the report and close the tab now: ${closeCmd(live, e)}.`]);
    }
    // a result line already there at the first sighting (a worker that finished before this lead saw it, e.g. after a restart): a soft
    // question, never a Stop block; a tab that is working or blocked has not finished
    // (only when no send is recorded for the worker: with a recorded send the line is placed, fresh (FINISHED) or the previous task's
    // (NORESULT), so there is nothing to ask)
    const soft = isNew && res && !taskAt;
    if (soft && e.status !== 'working' && e.status !== 'blocked') {
      flags.push(['RESULT?', `${e.name} has a result line from ${clock(res.mtimeMs)}: if it is the current round, accept it and close the tab`]);
    }
    // NORESULT: a tasked worker (seen working, or sent a task by a command this guard recorded) is idle or done and its report has no
    // fresh result line, so its package is not delivered. Not within NORESULT_GRACE_MS of the send unless the guard has seen the worker
    // work since the send, and not for a tab that RESULT? asks about
    const grace = taskAt > 0 && now - taskAt < NORESULT_GRACE_MS && !(typeof w.wAt === 'number' && w.wAt > taskAt);
    const noResult = !long && !fresh && IDLE.has(e.status) && (w.worked === true || taskAt > 0) && !soft && !grace;
    if (noResult) {
      flags.push(['NORESULT', `${e.name} is ${e.status} and has no fresh result line${stale}, so its package is NOT delivered. Expected report: ${reportPath(root, key, s)}. Read its screen (${readCmd(live, e)}), ask the same worker once to write the file with the result line last, and do not continue without it.`]);
    }
    // a status that is none of the four herdr and hc are known to report is shown, so a renamed status cannot hide a dialog
    if (!KNOWN_STATUS.has(e.status)) flags.push(['UNKNOWN', `${e.name} reports status ${JSON.stringify(e.status)}: read its screen`]);
    // a tab without a fresh result line (a stale one from an earlier round does not count) is "stalled"; NORESULT already says it
    if (!long && !fresh && !noResult && idleMin >= s.idleMin) flags.push(['STALLED', `${e.name} has been idle ${idleMin}m without ${stale ? `a fresh result line${stale}` : 'a result line'}. Read its screen (${readCmd(live, e)}) and decide.`]);
    if (!long && !finished && !w.rq && runMin >= s.overtimeMin) flags.push(['OVERTIME', `${e.name} runs ${runMin}m (tabs.overtimeMin ${s.overtimeMin}). Read its screen (${readCmd(live, e)}) and decide.`]);
    const names = flags.map((f) => f[0]);
    w.sb = (Array.isArray(w.sb) ? w.sb : []).filter((f) => names.includes(f)); // a flag that went away may block Stop again later
    for (const f of ['BLOCKED', 'FINISHED', 'NORESULT']) if (names.includes(f) && !w.sb.includes(f)) stopNew.push({ key, flag: f });
    state.workers[key] = w;
    rows.push({ e, runMin, flags, long });
  }
  // the registered workers: states and flags from the registration and the status file (FLAG_RULES of hosts/contract.cjs)
  const regPrev = prevState.reg && typeof prevState.reg === 'object' && !Array.isArray(prevState.reg) ? prevState.reg : {};
  const regShownOld = prevState.regShown && typeof prevState.regShown === 'object' && !Array.isArray(prevState.regShown) ? prevState.regShown : {};
  const wr = (name, verb) => `worker.cjs ${verb} ${name}`;
  const NOT_FINISHED = ['exited', 'cancelled', 'closed', 'dead', 'never_started', 'gone'];
  const regLive = require('./hosts/contract.cjs').LIVE_STATES;
  for (const r of regs) {
    const { reg, name, key, fresh } = r;
    const prev = regPrev[key];
    const w = prev && typeof prev === 'object' ? { ...prev } : { notified: false, sb: [] };
    if (!Array.isArray(w.sb)) w.sb = [];
    const base = Math.max(Number(reg.spawned_at) || 0, Number(reg.last_send_at) || 0);
    const st = r.status || {};
    const flags = [];
    const finished = Boolean(fresh) && !NOT_FINISHED.includes(r.state);
    if (r.state === 'blocked') flags.push(['BLOCKED', `${name} waits on a dialog${/^[a-z-]{1,24}$/.test(String(st.waiting_for || '')) ? ` (${st.waiting_for})` : ''}. Read its screen (${wr(name, 'read')}) and tell the owner; never answer a permission prompt yourself.`]);
    if (finished && BLOCKED_RESULT.test(fresh.line)) {
      flags.push(['FINISHED', `${name} reported ${JSON.stringify(fresh.line)}: BLOCKED by the worker. Bring it to the owner; close it (${wr(name, 'close')}) after the owner decides.`]);
    } else if (finished) {
      flags.push(['FINISHED', `${name} wrote ${JSON.stringify(fresh.line)} but it is still open. Accept the report and close it now: ${wr(name, 'close')}.`]);
    }
    const noResult = !r.long && !fresh && (r.state === 'idle' || r.state === 'done') && Number(st.prompt_count) >= 1 && Number(st.ts) > base;
    if (noResult) {
      flags.push(['NORESULT', `${name} is ${r.state} and has no fresh result line, so its package is NOT delivered. Expected report: ${reg.report}. Read it (${wr(name, 'read')}), ask the same worker once (worker.cjs send) to write the file with the result line last, and do not continue without it.`]);
    }
    const quietMin = Math.floor(r.quiet / 60000);
    if (!r.long && !fresh && !noResult && r.state === 'idle' && quietMin >= s.idleMin) {
      flags.push(['STALLED', `${name} has been idle ${quietMin}m without a result line. Read it (${wr(name, 'read')}) and decide.`]);
    }
    const runMin = Math.max(0, Math.floor((now - (Number(reg.spawned_at) || now)) / 60000));
    if (!r.long && r.state === 'working' && now - base >= s.overtimeMin * 60000) {
      flags.push(['OVERTIME', `${name} runs ${Math.floor((now - base) / 60000)}m (tabs.overtimeMin ${s.overtimeMin}). Read it (${wr(name, 'read')}) and decide.`]);
    }
    if (REG_GONE.includes(r.state) && !fresh && regShownOld[key] !== r.state) {
      const why = r.state === 'never_started' ? 'never reached a hook (its tab did not start claude)' : r.state === 'host-gone' ? 'lost its terminal host' : r.state === 'gone' ? 'left the host list' : 'has no live claude process';
      flags.push(['GONE', `${name} ${why} and wrote no fresh result line. Read its report (${reg.report}) if there is one, then re-brief or drop the package.`]);
      state.regPending = { ...(state.regPending || {}), [key]: r.state };
    }
    if (r.state !== 'blocked') w.notified = false;
    else if (!w.notified) {
      toNotify.push(name);
      w.notified = true;
    }
    const names = flags.map((x) => x[0]);
    w.sb = w.sb.filter((x) => names.includes(x));
    for (const x of ['BLOCKED', 'FINISHED', 'NORESULT']) if (names.includes(x) && !w.sb.includes(x)) stopNew.push({ key, flag: x, reg: true });
    if (regLive.includes(r.state)) {
      state.reg = { ...(state.reg || {}), [key]: w };
      rows.push({ e: { name, status: r.state }, runMin, flags, long: r.long });
    } else {
      // a worker that is gone has no row, only its flag line
      for (const [f, text] of flags) goneLines.push(`tabs ${f}: ${text}`);
    }
  }
  // N2: no host list (the read failed): the raw workers seen before are neither judged nor forgotten against an empty list
  if (!hasHost) state.workers = { ...(prevState.workers || {}) };
  // a GONE already shown stays remembered while the registration is listed, so it is not said again
  for (const [key, v] of Object.entries(regShownOld)) if (regKeys.has(key) && regs.find((r) => r.key === key).state === v) state.regShown = { ...(state.regShown || {}), [key]: v };
  // a recorded send is kept while the worker is in the inventory, or while its tab has not shown up yet (never seen, not listed, under
  // TASK_KEEP_MS); a worker that left the inventory is forgotten, so a later tab of the same name starts clean
  const listedNames = new Set(live.entries.map((e) => String(e.name).toLowerCase()));
  for (const [key, at] of Object.entries(taskedOld)) {
    if (typeof at !== 'number') continue;
    if (state.workers[key] || (!prevState.workers[key] && !listedNames.has(key) && now - at < TASK_KEEP_MS)) state.tasked = { ...(state.tasked || {}), [key]: at };
  }
  // the profiled worker tabs recorded at herdr tab create: kept until the worker they made has come and gone, or for PROFTAB_KEEP_MS
  if (prevState.profTabs && typeof prevState.profTabs === 'object' && !Array.isArray(prevState.profTabs)) {
    for (const [key, at] of Object.entries(prevState.profTabs)) {
      if (typeof at !== 'number' || now - at >= PROFTAB_KEEP_MS || (prevState.workers[key] && !state.workers[key])) continue;
      state.profTabs = { ...(state.profTabs || {}), [key]: at };
    }
  }
  if (typeof prevState.profSeen === 'number') state.profSeen = prevState.profSeen; // D-12: the profile was seen on in this session
  const agentCount = rows.filter((r) => !r.long).length;
  const lines = [];
  const blocked = [];
  const finishedNames = [];
  if (rows.length) {
    const shown = rows.slice(0, 12).map((r) => `${r.e.name} ${r.e.status || '?'} ${r.runMin}m`);
    lines.push(`tabs: ${rows.length} live (${shown.join(', ')}${rows.length > 12 ? ', ...' : ''})`);
    for (const r of rows) for (const [f, text] of r.flags) lines.push(`tabs ${f}: ${text}`);
    if (agentCount > s.maxWorkers) lines.push(`tabs OVER_LIMIT: ${agentCount} agent workers are live, tabs.maxWorkers is ${s.maxWorkers}. Close finished ones before opening more.`);
    for (const r of rows) {
      if (r.flags.some((f) => f[0] === 'BLOCKED')) blocked.push(r.e.name);
      if (r.flags.some((f) => f[0] === 'FINISHED')) finishedNames.push(r.e.name);
    }
  }
  lines.push(...goneLines);
  // live agents of this workspace and project whose names break the policy are not workers to the guard; say so
  for (const e of badNames(live.entries, live.kind, { root, self: live.self, session, leadPrefix: s.leadPrefix, talkPrefix: s.talkPrefix, workspace: ws, clones })) {
    const why = parseName(String(e.name).toLowerCase(), s.leadPrefix, s.talkPrefix).why;
    lines.push(`tabs BADNAME: ${e.name ? JSON.stringify(e.name) : '(no name)'} (${e.status || '?'}) breaks the tab naming policy (${why}), so it is neither counted nor watched: rename it or close it`);
  }
  // a worker seen before that left the list without a fresh result line: its tab was closed or its session ended. Only a name
  // gone from the whole list counts (not one that merely left the inventory: another cwd, a workspace verdict that flipped), and
  // never a long-lived tab (a runner has no result line). Kept in state.gone until a run shows it (markShown): a Stop that does
  // not block shows nothing.
  const listed = new Set(live.entries.map((e) => String(e.name).toLowerCase()));
  const goneOld = prevState.gone && typeof prevState.gone === 'object' && !Array.isArray(prevState.gone) ? prevState.gone : {};
  if (!hasHost && Object.keys(goneOld).length) state.gone = { ...goneOld };
  for (const [key, w] of Object.entries(hasHost ? { ...goneOld, ...(prevState.workers || {}) } : {})) {
    if (listed.has(key) || !w || typeof w !== 'object' || typeof w.firstSeen !== 'number') continue;
    if (parseName(key, s.leadPrefix, s.talkPrefix).long) continue;
    const res = resultLine(root, key, s.outbox);
    if (res && res.mtimeMs >= freshSince(w.firstSeen, typeof taskedOld[key] === 'number' ? taskedOld[key] : 0)) continue;
    state.gone = { ...(state.gone || {}), [key]: w };
    lines.push(`tabs GONE: ${key} left ${live.kind === 'hc' ? 'hc ls' : 'herdr agent list'} without a result line: its tab was closed or its session ended. Read its report file (${reportPath(root, key, s)}) if there is one, then re-brief or drop the package.`);
  }
  // an hc close (hc kill / hc rm, recorded by the PreToolUse check) whose name is still listed: these hc forms are not verified
  // against a live hc, so the close is checked here once and reported, never repeated
  const closing = prevState.closing && typeof prevState.closing === 'object' ? prevState.closing : {};
  for (const [name, at] of Object.entries(closing)) {
    if (live.kind !== 'hc' || typeof at !== 'number' || now - at > CLOSE_CHECK_MS) continue;
    if (live.entries.some((e) => String(e.name).toLowerCase() === name)) {
      state.closing = { ...(state.closing || {}), [name]: at }; // kept until a run shows it (markShown)
      lines.push(`tabs CLOSE?: ${name} is still listed by hc ls after hc kill / hc rm: the close did not take (these hc forms are unverified). Close it by hand or tell the owner.`);
    }
  }
  const working = rows.filter((r) => !r.long && r.e.status === 'working').map((r) => r.e.name);
  return { live: rows.length, lines, blocked, finished: finishedNames, stopNew, state, toNotify, working };
}

// The lines of this run reached the lead (a prompt, a session start or a blocking Stop): GONE and CLOSE? are not repeated.
// A registered worker's GONE (regPending) is remembered per state in regShown, so the same death is said once.
function markShown(state) {
  delete state.gone;
  delete state.closing;
  if (state.regPending && typeof state.regPending === 'object') {
    state.regShown = { ...(state.regShown || {}), ...state.regPending };
    delete state.regPending;
  }
}

// Records in the state that these (name, flag) pairs have blocked Stop. A registered worker's entry lives in state.reg.
function markStopped(state, stopNew) {
  for (const { key, flag, reg } of stopNew) {
    const w = reg ? state.reg && state.reg[key] : state.workers[key];
    if (w && !w.sb.includes(flag)) w.sb.push(flag);
  }
}

// --- registered workers (0.21.0, G-d) ---------------------------------------------------------------------------------
// The workers this lead started through worker.cjs, from the registration and the status file (lib/workers.cjs), never from the screen
// or a host list: the states and flags of FLAG_RULES (hosts/contract.cjs) work on every host, file mode included. The state is judged
// without a host call: a recorded pid by process.kill only (a pid that is gone is a verdict, a pid that is there says nothing more),
// and the start deadline from the registration time (the guard has no waiter, so a hook run after a suspend may read it late).
// -> rows { reg, name, key, state, status, fresh, quiet, long }; the closed, exited and cancelled ones are not rows, and a dead one
// older than a day is dropped. Scope: this lead's session or pid (a /clear keeps the pid) in this root. Never throws.
const REG_GONE = ['dead', 'gone', 'host-gone', 'never_started'];
const REG_KEEP_MS = 24 * 3600 * 1000;
function readRegistered({ root, session = '', leadPid, now = Date.now(), env = process.env, leadPrefix = 'lead-', talkPrefix = 'talk-' } = {}) {
  try {
    const w = require('./workers.cjs');
    const c = require('./hosts/contract.cjs');
    const envPid = Number(env.CLAUDE_PID);
    const pid = leadPid !== undefined ? leadPid : Number.isInteger(envPid) && envPid > 0 ? envPid : undefined;
    if (!session && pid === undefined) return [];
    const out = [];
    for (const reg of w.listRegistrations({ root, leadSession: session || undefined, leadPid: pid })) {
      const status = w.readStatus(reg.uuid);
      const launch = w.readLaunch(reg.uuid);
      const ended = w.readEnded(reg.uuid);
      const alive = {
        claude: status && Number.isInteger(status.claude_pid) ? w.pidAlive(status.claude_pid) : null,
        launcher: launch && Number.isInteger(launch.launcher_pid) ? w.pidAlive(launch.launcher_pid) : null,
      };
      const state = w.effectiveState({ reg, status, launch, ended, now, waitedMs: now - (Number(reg.spawned_at) || 0), alive, inHostList: null, hostDown: false });
      if (!c.LIVE_STATES.includes(state) && !(REG_GONE.includes(state) && now - (Number(reg.spawned_at) || 0) < REG_KEEP_MS)) continue;
      const p = parseName(reg.name, leadPrefix, talkPrefix);
      out.push({ reg, name: reg.name, key: String(reg.name).toLowerCase(), state, status, fresh: w.freshResult(reg), quiet: w.quietFor(status, now), long: reg.role === 'lead' || (p.ok && p.long) });
    }
    return out;
  } catch {
    return [];
  }
}
// The names of the registered rows that hold a slot of tabs.maxWorkers (B-13): agent workers, not long-lived, in a live state.
function registeredLiveNames(regs) {
  const live = require('./hosts/contract.cjs').LIVE_STATES;
  return (regs || []).filter((r) => !r.long && live.includes(r.state)).map((r) => r.key);
}

// --- handoff in progress ---------------------------------------------------------------------------------------------
const CANDIDATE_WINDOW_MS = 2 * 3600 * 1000;
const plain = (text) => text.replace(/^﻿/, '').replace(/[*`]/g, '');

// Is this session a candidate lead that has not been activated yet? The candidate starts from a HANDOFF.md written by the old lead
// (skills/handoff/SKILL.md): its header names an old_session_id that is not this session, and the candidate must not change
// anything, STATE.md included, before ACTIVATE. After ACTIVATE the new lead rewrites STATE.md, whose first lines carry
// `Session: <session_id>` (templates/STATE.md). So: HANDOFF.md written within 2 hours with another old_session_id, and the `Session:`
// of STATE.md is not this session (a missing STATE.md or an unreadable file is "no"). Fail-open: false.
function candidateBeforeActivation(handoffPath, statePath, session, now = Date.now()) {
  try {
    const st = fs.statSync(handoffPath);
    if (now - st.mtimeMs > CANDIDATE_WINDOW_MS) return false;
    const head = plain(fs.readFileSync(handoffPath, 'utf8')).split(/\r?\n/).slice(0, 30).join('\n');
    const old = /(^|\s)old_session_id:\s*(\S+)/i.exec(head);
    if (!old || old[2].replace(/[,;.]+$/, '') === String(session)) return false;
    const stateHead = plain(fs.readFileSync(statePath, 'utf8')).split(/\r?\n/).slice(0, 10).join('\n');
    const me = /(^|\s)Session:\s*(\S+)/i.exec(stateHead);
    return !me || me[2].replace(/[,;.]+$/, '') !== String(session);
  } catch {
    return false;
  }
}

// herdr notification: GHORC_TABS_NOTIFY_LOG=<file> appends the argv (program included) as one JSON line instead of running it.
function notify(name, env = process.env) {
  const argv = [...backend.herdrSpec(env), 'notification', 'show', `ghorc: ${name} waits`, '--body', `${name} is blocked on a dialog: read its screen and tell the owner`, '--sound', 'request'];
  try {
    if (env.GHORC_TABS_NOTIFY_LOG) {
      fs.appendFileSync(env.GHORC_TABS_NOTIFY_LOG, `${JSON.stringify(argv)}\n`);
      return;
    }
    const c = spawn(argv[0], argv.slice(1), { detached: true, stdio: 'ignore', windowsHide: true });
    c.on('error', () => {});
    c.unref();
  } catch {
    /* a notification is a courtesy */
  }
}

module.exports = {
  noLiveWait,
  NOWAIT_REPEAT_MS,
  AGENT_KINDS,
  LONG_KINDS,
  MAX_NAME,
  MODELS,
  EFFORTS,
  POLICY_TEXT,
  parseName,
  settings,
  resultLine,
  reportFile,
  reportPath,
  parseCommand,
  parseSegment,
  rawSegments,
  sendCommands,
  hcCloseNames,
  recordClose,
  taskNames,
  recordTasks,
  profileTabNames,
  recordProfileTabs,
  readHerdrView,
  viewRows,
  paneInTabOf,
  setDeadline,
  decisionMs,
  inChild,
  boundedStartState,
  markProfileSeen,
  profileWasSeen,
  D12,
  NORESULT_GRACE_MS,
  parseHerdrList,
  parseHcList,
  inside,
  belongs,
  clonesKey,
  cloneTouch,
  clonesLine,
  cwdResolve,
  dirProblem,
  inventory,
  checkCommand,
  checkWorkerCommand,
  isSoft,
  readRegistered,
  registeredLiveNames,
  devMatch,
  ownWorkspace,
  devReason,
  backendKind,
  readLive,
  bounded,
  evaluate,
  markStopped,
  markShown,
  peelWrappers,
  candidateBeforeActivation,
  readTabState,
  writeTabState,
  stateFile,
  notify,
};
