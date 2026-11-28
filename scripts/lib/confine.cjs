'use strict';
// Subagent confinement (isolation.subagents "on"): a PreToolUse call that carries agent_id must stay inside the project.
// Host: context-guard.cjs. Fail-closed while the key is on: guard() never throws, and every internal error and an invalid
// project config end in a deny. With the key absent or "off" nothing here changes anything.
// What it checks: the tool name (CONFINED_TOOLS, the consult exemption, isolation.allowTools); every path argument of a tool
// call against the writable / readable roots (links resolved); Glob and Grep patterns; and, for Bash and PowerShell, the
// expansion rule, the command list (isolation.commands, then checks.fast) and the paths named in the raw text. It is a seat
// belt on the subagent, not a sandbox: commands are judged on their text.
const fs = require('node:fs');
const path = require('node:path');
const { deny, readState, writeState } = require('./hook-io.cjs');
const { findConfig, load, gitCommonRoot } = require('./config.cjs');
const { canonPath, envProjectDir, projectRoot } = require('./root.cjs');
const { segments } = require('./cmd.cjs');

const WIN = process.platform === 'win32';
const RAW_ON = /"subagents"\s*:\s*"on"/; // read from the raw file text: a file that does not parse still counts as on
const INVALID = '\0invalid'; // a canonical path that is inside no root

const CONFINED_TOOLS = new Set([
  'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'Bash', 'PowerShell', 'BashOutput', 'KillShell',
  'TaskStop', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'Skill', 'ToolSearch', 'SendMessage',
  'SubagentHandback', 'StructuredOutput',
]);
const CONSULT_MCP = /^mcp__(chrome-devtools|claude-in-chrome)__/;
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const DEFAULT_COMMANDS = [
  'git status', 'git diff', 'git log', 'git show', 'git add', 'git commit', 'git restore', 'git mv', 'git rm', 'git rev-parse',
  'git ls-files', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'pdftotext', 'pdftoppm', 'hc send',
];

const P = 'isolation.subagents: ';
const T_B1 = (tool) =>
  `${P}${tool} is not available to a subagent while subagent confinement is on. Work with Read, Grep, Glob, Edit, Write and the ` +
  'commands of isolation.commands inside the project, or report back to the lead; isolation.allowTools adds a tool.';
const T_B2 = (p, project) =>
  `${P}${p} is outside the project (${project}). A subagent may use the project, its .claude/ghorc-out, the session memory ` +
  'directory and isolation.extraDirs; the lead copies an outside file into .claude/ghorc-out first.';
const T_B2R = (p) => `${P}${p} is in the plugin directory, which a subagent may read but not change.`;
const T_B2G = (p) =>
  `${P}${p} is inside a .git directory, which a subagent may not change (git settings and hooks run programs).`;
const T_B3 = (field, value) =>
  `${P}the ${field} pattern ${value} reaches outside the project (absolute, ~, .. or a drive letter): pass the directory in ` +
  'path and keep the pattern relative.';
const T_B4 = (seg) =>
  `${P}"${seg.slice(0, 80)}" is not on isolation.commands, so a subagent may not run it while confinement is on. Report back ` +
  'to the lead, or the owner adds the command to isolation.commands.';
const T_B5 =
  `${P}a subagent command may not use variables, substitutions or backticks while confinement is on (they hide paths): write ` +
  'the values out.';
const T_B6 = (p, project) =>
  `${P}the command names ${p}, outside the project (${project}); a subagent's commands stay inside the project, its ` +
  '.claude/ghorc-out, the memory directory and isolation.extraDirs.';
const T_B7 = (reason) =>
  `${P}.claude/ghorc.json is invalid (${reason}), so subagent confinement cannot be trusted and every subagent tool call is ` +
  'refused. Fix the file (node scripts/check-config.cjs).';
const T_B8 = (message) =>
  `${P}the confinement check failed (${message}), so the call is refused (fail-closed while isolation.subagents is "on"). Run ` +
  'node scripts/check-config.cjs; the owner can set isolation.subagents to "off".';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isoOf = (cfg) => (cfg && isObj(cfg.isolation) ? cfg.isolation : {});
const lower = (s) => (WIN ? s.toLowerCase() : s);

// ---- paths ----------------------------------------------------------------------------------------------------------

// A Windows path segment as the OS reads it: trailing dots and spaces dropped. null when nothing sensible is left ("...",
// ".. " become "" or a dot segment), so such a path is never taken for an inside one.
function winSegment(seg) {
  const s = seg.replace(/[. ]+$/, '');
  return s === '' || s === '.' || s === '..' ? null : s;
}

// One lexical reading of p against cwd (".." folded away), links resolved, lower case on win32. A path with a segment the OS
// reads differently from the text (win32 trailing dots) is INVALID: never inside a root.
function canonAny(p, cwd) {
  let s = String(p);
  if (WIN) s = s.replace(/^\\\\[?.]\\(?=[A-Za-z]:)/, ''); // \\?\C:\x and \\.\C:\x are C:\x
  const abs = path.resolve(cwd || process.cwd(), s);
  if (WIN) {
    const root = path.win32.parse(abs).root;
    const rest = abs.slice(root.length);
    if (rest) {
      const parts = [];
      for (const seg of rest.split('\\')) {
        const w = winSegment(seg);
        if (w === null) return INVALID;
        parts.push(w);
      }
      return canonPath(root + parts.join('\\'));
    }
  }
  return canonPath(abs);
}

const hasDotDot = (p) => String(p).split(/[\\/]/).includes('..');

// The other reading of a path with a ".." segment: the kernel steps back from the REAL directory a link points at, so
// `link/..` is the parent of the link's target, not of the link. Walked segment by segment.
function physicalCanon(p, cwd) {
  const s = path.isAbsolute(p) ? String(p) : `${cwd || process.cwd()}${path.sep}${p}`;
  let cur = path.parse(s).root;
  const rest = s.slice(cur.length).split(WIN ? /[\\/]+/ : /\/+/);
  try {
    cur = fs.realpathSync.native(cur);
  } catch {
    /* keep the text */
  }
  for (const seg of rest) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      cur = path.dirname(cur);
      continue;
    }
    const name = WIN ? winSegment(seg) : seg;
    if (name === null) return INVALID;
    const next = path.join(cur, name);
    try {
      cur = fs.realpathSync.native(next);
    } catch {
      cur = next;
    }
  }
  return lower(cur);
}

// The canonical readings of a path: the lexical one, and the physical one when the text has a ".." segment.
function readings(p, cwd) {
  const out = [canonAny(p, cwd)];
  if (hasDotDot(p)) out.push(physicalCanon(p, cwd));
  return out;
}

// p is root or below it; both are canonical (lower case on win32).
function inside(p, root) {
  if (typeof p !== 'string' || typeof root !== 'string' || !p || !root || p === INVALID || root === INVALID) return false;
  const a = lower(p);
  const b = lower(root);
  if (a === b) return true;
  return a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

const within = (variants, roots) => variants.every((v) => roots.some((r) => inside(v, r)));

// ---- config ---------------------------------------------------------------------------------------------------------

// isolation.commands (the shipped list when the key is missing), then checks.fast when it is a non-empty string.
function commandList(cfg) {
  const iso = isoOf(cfg);
  const base = Array.isArray(iso.commands) ? iso.commands : DEFAULT_COMMANDS;
  const out = [];
  const add = (v) => {
    if (typeof v !== 'string') return;
    const e = v.replace(/\s+/g, ' ').trim();
    if (e && !/[()\r\n]/.test(v) && !out.includes(e)) out.push(e);
  };
  base.forEach(add);
  const fast = cfg && isObj(cfg.checks) ? cfg.checks.fast : null;
  if (typeof fast === 'string' && fast.trim()) add(fast);
  return out;
}

// Whether the key is on, read from the raw text of the project file first (so a file that does not parse still counts as
// on), then from the parsed file. { on, parseError }. A project without .claude/ghorc.json never opted in: off.
function readKey(cwd) {
  const file = findConfig(cwd);
  if (!file) return { on: false, parseError: null };
  const text = fs.readFileSync(file, 'utf8');
  let parsed = null;
  let parseError = null;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    parseError = e && e.message ? e.message : 'parse error';
  }
  const on = RAW_ON.test(text) || (isObj(parsed) && isObj(parsed.isolation) && parsed.isolation.subagents === 'on');
  return { on, parseError };
}

// ---- roots ----------------------------------------------------------------------------------------------------------

// The main checkout of a linked worktree, or null. A session in <root>/.claude/worktrees/<w> is read from its path; another
// linked worktree (a `.git` file) asks git once per session (state file confine.json). projectRoot() already is the main
// checkout when CLAUDE_PROJECT_DIR is not set, so that case asks nothing.
function mainRootOf(input, project) {
  const m = new RegExp('^(.*?)[\\\\/]\\.claude[\\\\/]worktrees[\\\\/][^\\\\/]+', WIN ? 'i' : '').exec(project);
  if (m) return m[1] || path.parse(project).root;
  if (!envProjectDir()) return null;
  const key = canonPath(project);
  const sid = input.session_id;
  const st = sid ? readState(sid, 'confine.json') : {};
  if (st.project === key && 'main' in st) return typeof st.main === 'string' ? st.main : null;
  let main = null;
  try {
    if (fs.statSync(path.join(project, '.git')).isFile()) main = gitCommonRoot(project);
  } catch {
    /* not a git checkout */
  }
  if (sid) writeState(sid, 'confine.json', { project: key, main });
  return main;
}

function pluginRoot() {
  const env = process.env.CLAUDE_PLUGIN_ROOT;
  return env && env.trim() ? path.resolve(env) : path.resolve(__dirname, '..', '..');
}

// { read, write, project }: canonical roots, and the project directory as written (for messages).
function rootsOf(input, cfg) {
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const project = envProjectDir() ? path.resolve(envProjectDir()) : projectRoot(cwd);
  const write = [canonAny(project)];
  const main = mainRootOf(input, project);
  if (main) write.push(canonAny(path.join(main, '.claude', 'ghorc-out')));
  if (typeof input.transcript_path === 'string' && input.transcript_path) {
    write.push(canonAny(path.join(path.dirname(path.resolve(cwd, input.transcript_path)), 'memory')));
  }
  const extra = isoOf(cfg).extraDirs;
  if (Array.isArray(extra)) for (const d of extra) if (typeof d === 'string' && path.isAbsolute(d)) write.push(canonAny(d));
  const writable = [...new Set(write)];
  const read = [...new Set([...writable, canonAny(pluginRoot())])];
  return { read, write: writable, project };
}

// ---- tool and path rules --------------------------------------------------------------------------------------------

function toolAllowed(input, cfg) {
  const tool = String(input.tool_name || '');
  if (CONFINED_TOOLS.has(tool)) return true;
  if (input.agent_type === 'ghorc:consult' && CONSULT_MCP.test(tool)) return true;
  const list = isoOf(cfg).allowTools;
  if (Array.isArray(list)) {
    for (const re of list) {
      if (typeof re !== 'string') continue;
      try {
        if (new RegExp(re).test(tool)) return true;
      } catch {
        /* an invalid expression admits nothing (the config check reports it) */
      }
    }
  }
  return false;
}

const isPathField = (k) => k === 'file_path' || k === 'notebook_path' || k === 'path' || /(Path|File|Dir|_path|_file|_dir)$/.test(k);

function patternProblem(v) {
  const s = String(v);
  return /^[\\/]/.test(s) || s.startsWith('~') || /^[A-Za-z]:/.test(s) || s.split(/[\\/]/).includes('..');
}

function pathReason(tool, ti, cwd, roots) {
  const needWrite = WRITE_TOOLS.has(tool) || tool.startsWith('mcp__');
  for (const [k, v] of Object.entries(ti)) {
    if (typeof v !== 'string' || !v || !isPathField(k)) continue;
    const vars = readings(v, cwd);
    // a write into a .git directory (any segment equal to .git, any case): git settings and hooks run programs
    if (needWrite && [path.resolve(cwd, v), ...vars].some((x) => x.split(/[\\/]/).some((s) => s.toLowerCase() === '.git'))) {
      return T_B2G(path.resolve(cwd, v));
    }
    if (within(vars, needWrite ? roots.write : roots.read)) continue;
    const shown = path.resolve(cwd, v);
    return needWrite && within(vars, roots.read) ? T_B2R(shown) : T_B2(shown, roots.project);
  }
  return null;
}

// ---- shell rule -----------------------------------------------------------------------------------------------------

// Path words of the raw command text (quotes included): the words a path check applies to.
const WORD_SPLIT = /[\s"'=<>|;(),]+/;
const isPathWord = (w) => w.startsWith('/') || w.startsWith('~') || w.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(w) || hasDotDot(w);

function wordInside(w, cwd, roots) {
  if (w.startsWith('~')) return false; // the home directory is not provably inside
  let p = w;
  if (WIN) {
    const m = /^\/([A-Za-z])(?:\/(.*))?$/.exec(p); // /c/x is C:/x in Git Bash
    if (m) p = `${m[1].toUpperCase()}:/${m[2] || ''}`;
  } else if (p.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(p)) {
    return false; // a Windows path in a posix command: not provably inside
  }
  return within(readings(p, cwd), roots.read);
}

// null, or the deny text: expansion, then the command list, then the paths in the raw text.
function shellReason(command, powershell, roots, commands, cwd) {
  const text = String(command);
  if (powershell ? /\$[A-Za-z_{(]/.test(text) : /\$[A-Za-z_{(]|`/.test(text)) return T_B5;
  const clean = text.replace(/\d*>&\d+/g, ' ').replace(/&>/g, ' ');
  for (const raw of segments(clean, { powershell })) {
    const seg = raw.replace(/\s+/g, ' ').trim();
    if (seg && !commands.some((e) => seg === e || seg.startsWith(`${e} `))) return T_B4(seg);
  }
  for (const w of text.split(WORD_SPLIT)) {
    if (!w || w === '/dev/null' || !isPathWord(w)) continue;
    if (!wordInside(w, cwd, roots)) return T_B6(w, roots.project);
  }
  return null;
}

// ---- entry points ---------------------------------------------------------------------------------------------------

// null (allowed) or the deny text. Throws on an internal error: guard() turns that into a deny.
function check(input, cfg, roots) {
  if (process.env.GHORC_CONFINE_TEST_THROW === '1') throw new Error('GHORC_CONFINE_TEST_THROW is set');
  const tool = String(input.tool_name || '');
  if (!toolAllowed(input, cfg)) return T_B1(tool || '(unnamed tool)');
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const ti = isObj(input.tool_input) ? input.tool_input : {};
  const bad = pathReason(tool, ti, cwd, roots);
  if (bad) return bad;
  if (tool === 'Glob' && typeof ti.pattern === 'string' && patternProblem(ti.pattern)) return T_B3('Glob', ti.pattern);
  if (tool === 'Grep' && typeof ti.glob === 'string' && patternProblem(ti.glob)) return T_B3('glob', ti.glob);
  if (tool === 'Bash' || tool === 'PowerShell') {
    if (typeof ti.command !== 'string') throw new Error(`${tool} call without a command string`);
    return shellReason(ti.command, tool === 'PowerShell', roots, commandList(cfg), cwd);
  }
  return null;
}

// The PreToolUse branch of context-guard for a call with agent_id. Never throws; denies through deny().
function guard(input) {
  let on = false;
  let reason = null;
  try {
    const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
    const key = readKey(cwd);
    on = key.on;
    if (!on) return;
    if (key.parseError) {
      reason = T_B7(`not valid JSON: ${key.parseError}`);
    } else {
      const cfg = load(cwd);
      reason = cfg.invalid ? T_B7(cfg.invalid) : check(input, cfg, rootsOf(input, cfg));
    }
  } catch (e) {
    if (!on) return; // the key could not be read: nothing to enforce
    reason = T_B8(e && e.message ? e.message : String(e));
  }
  if (reason) deny(reason);
}

module.exports = { guard, check, rootsOf, shellReason, canonAny, inside, commandList, CONFINED_TOOLS, CONSULT_MCP };
