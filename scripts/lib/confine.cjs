'use strict';
// Subagent confinement (isolation.subagents on): a PreToolUse call that carries agent_id must stay inside the project.
// Host: context-guard.cjs. Fail-closed while the key confines: guard() never throws, and every internal error and an invalid
// project config end in a deny. With the key absent, "off", false or null nothing here changes anything.
// What it checks: the tool name (CONFINED_TOOLS, the consult exemption, isolation.allowTools); every path argument of a tool
// call against the writable / readable roots (links resolved); Glob and Grep patterns; and, for Bash and PowerShell, the
// expansion rule, the command list (isolation.commands, then checks.fast) and the words of the command, built the way the
// shell builds them, against the roots. It is a seat belt on the subagent, not a sandbox: commands are judged on their text.
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { deny, readState, writeState } = require('./hook-io.cjs');
const { findConfig, load, gitCommonRoot } = require('./config.cjs');
const { canonPath, envProjectDir, projectRoot } = require('./root.cjs');
const { segments } = require('./cmd.cjs');
const { roleOf } = require('./role.cjs');

const WIN = process.platform === 'win32';
// Read from the raw file text: a file that does not parse still confines, unless the key is plainly off / false / null.
const RAW_KEY = /"subagents"\s*:\s*(?!\s|"off"|false|null)/;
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
  `${P}${p} is inside a .git directory, which a subagent's commands may not name and its tools may not change (git settings and hooks run programs).`;
const T_B2C = (p) =>
  `${P}${p} is inside a .claude directory (or is .mcp.json), which a subagent may not change outside ghorc-out and worktrees ` +
  '(settings, hooks and skills there steer sessions).';
const T_B3 = (field, value) =>
  `${P}the ${field} pattern ${value} reaches outside the project (absolute, ~, .. or a drive letter): pass the directory in ` +
  'path and keep the pattern relative.';
const T_B4 = (seg) =>
  `${P}"${seg}" is not on isolation.commands, so a subagent may not run it while confinement is on. Report back ` +
  'to the lead, or the owner adds the command to isolation.commands.';
const T_B5 =
  `${P}a subagent command may not use variables, substitutions or backticks while confinement is on (they hide paths): write ` +
  'the values out.';
const T_B6 = (p, project) =>
  `${P}the command names ${p}, outside the project (${project}); a subagent's commands stay inside the project, its ` +
  '.claude/ghorc-out, the memory directory and isolation.extraDirs.';
const T_B6C = (cwd) => `${P}the command's working directory ${cwd} is outside the directories a subagent may use.`;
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

// A path that starts with a single backslash or with ~ is never inside (the root of the current drive, the home directory); on
// win32 neither is a drive-relative path (C:x, C:), which depends on the per-drive working directory of the process.
const neverInside = (p) => /^\\(?!\\)/.test(p) || p.startsWith('~') || (WIN && /^[A-Za-z]:(?![\\/\s])/.test(p));

// Any segment equal to .git, any case: git settings and hooks run programs.
const inGitDir = (list) => list.some((x) => x.split(/[\\/]/).some((s) => s.toLowerCase() === '.git'));

// The protected part of .claude, judged relative to the longest root the path is inside (so the memory root and the ghorc-out
// root are roots of their own): the last .claude segment must be directly followed by ghorc-out or worktrees; .mcp.json anywhere.
function inProtectedClaude(p, rootList) {
  let best = null;
  for (const r of rootList) if (inside(p, r) && (best === null || r.length > best.length)) best = r;
  if (best === null) return false;
  const rel = p
    .slice(best.length)
    .split(/[\\/]/)
    .filter(Boolean)
    .map((s) => s.toLowerCase());
  if (rel.includes('.mcp.json')) return true;
  const i = rel.lastIndexOf('.claude');
  return i >= 0 && rel[i + 1] !== 'ghorc-out' && rel[i + 1] !== 'worktrees';
}

// ---- config ---------------------------------------------------------------------------------------------------------

// isolation.commands (the shipped list when the key is missing), then the segments of checks.fast when it is a non-empty
// string (`npm test && npm run lint` allows both parts).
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
  if (typeof fast === 'string' && fast.trim()) {
    for (const ps of [false, true]) for (const s of segments(fast, { powershell: ps })) add(s);
  }
  return out;
}

// Whether the key confines: unless it is absent, "off", false or null, every value does ("on", "ON", true, "maybe": the config
// is then invalid for check-config and every call is refused with T-B7). Read from the raw text of the project file first (a
// file that does not parse still confines), then from the parsed file. A file that exists and cannot be read confines too.
// { on, parseError }. A project without .claude/ghorc.json never opted in: off.
function readKey(cwd) {
  const file = findConfig(cwd);
  if (!file) return { on: false, parseError: null };
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { on: !(e && e.code === 'ENOENT'), parseError: null }; // gone between the lookup and the read: not opted in
  }
  let parsed = null;
  let parseError = null;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    parseError = e && e.message ? e.message : 'parse error';
  }
  let on = RAW_KEY.test(text);
  if (isObj(parsed)) {
    const v = isObj(parsed.isolation) ? parsed.isolation.subagents : undefined;
    on = v !== undefined && v !== 'off' && v !== false && v !== null;
  }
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

// A profiled worker session (GHORC_ROLE=worker and GHORC_PROFILE=1, set by the profile and not changeable from inside the session).
const profiled = () => roleOf() === 'worker' && String(process.env.GHORC_PROFILE || '').trim() === '1';

// GHORC_OUTBOX as a writable root: an absolute path of an existing real directory (a link, a relative value or a missing
// directory is no root and no error).
function outboxRoot() {
  const raw = process.env.GHORC_OUTBOX;
  if (!raw || !(WIN ? /^(?:[A-Za-z]:[\\/]|\\\\)/ : /^\//).test(raw)) return null;
  try {
    const st = fs.lstatSync(raw);
    return st.isDirectory() && !st.isSymbolicLink() ? canonAny(raw) : null;
  } catch {
    return null;
  }
}

// { read, write, project }: canonical roots, and the project directory as written (for messages).
function rootsOf(input, cfg, opts = {}) {
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const project = envProjectDir() ? path.resolve(envProjectDir()) : projectRoot(cwd);
  const write = [canonAny(project)];
  const main = mainRootOf(input, project);
  if (main) write.push(canonAny(path.join(main, '.claude', 'ghorc-out')));
  if (opts.profiled) {
    const outbox = outboxRoot();
    if (outbox) write.push(outbox);
  }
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

// A tool-input field holds a path when its name ends in path, file or dir, any case (file_path, notebook_path, path, filePath,
// outputDir, in_file, paths, files ...), at any depth; the strings of an array under such a name count one by one.
const PATH_KEY = /(path|file|dir)s?$/i;
function pathValues(v, key, depth, out) {
  if (depth > 16) throw new Error('the tool input is nested too deeply to judge');
  if (typeof v === 'string') {
    if (v && PATH_KEY.test(key)) out.push(v);
  } else if (Array.isArray(v)) {
    for (const e of v) pathValues(e, key, depth + 1, out);
  } else if (isObj(v)) {
    for (const [k, e] of Object.entries(v)) pathValues(e, k, depth + 1, out);
  }
  return out;
}

// A Glob / Grep pattern that reaches outside: absolute, ~, a drive letter, a ".." piece (also inside braces or a group), or a
// brace / group alternative that starts like that.
function patternProblem(v) {
  const s = String(v);
  return (
    /^[\\/]/.test(s) ||
    s.startsWith('~') ||
    /^[A-Za-z]:/.test(s) ||
    s.split(/[\\/{},()|]/).includes('..') ||
    /[{,(|](?:[\\/~]|[A-Za-z]:)/.test(s)
  );
}

// The fixed prefix of a Glob / Grep pattern (the segments before the first one that holds a glob character or a brace), when it
// is not empty, is a path under the tool's path argument (or the cwd): link/* is judged as link, with links followed. A pattern
// without a glob character is only that path. Otherwise the directory before the glob segment (the path argument or the cwd plus
// the prefix, also when the prefix is empty) is read once with file types: an entry that is a symbolic link or a junction, or a
// directory that cannot be read, denies (the glob could reach through the link, as in R19).
function prefixReason(pattern, base, cwd, roots) {
  const fixed = [];
  let glob = false;
  for (const s of String(pattern).split(/[\\/]/)) {
    if (/[*?[\]{}(),|]/.test(s)) {
      glob = true;
      break;
    }
    fixed.push(s);
  }
  const prefix = fixed.filter(Boolean).join('/');
  const dir = prefix ? `${path.resolve(cwd, base)}${path.sep}${prefix}` : path.resolve(cwd, base);
  const vars = readings(dir, cwd);
  if (!within(vars, roots.read)) return T_B2(dir, roots.project);
  if (!glob) return null;
  for (const v of vars) {
    try {
      if (v === INVALID || fs.readdirSync(v, { withFileTypes: true }).some((e) => e.isSymbolicLink())) return T_B2(dir, roots.project);
    } catch {
      return T_B2(dir, roots.project);
    }
  }
  return null;
}

function pathReason(tool, ti, cwd, roots) {
  const needWrite = WRITE_TOOLS.has(tool) || tool.startsWith('mcp__');
  for (const given of pathValues(ti, '', 0, [])) {
    let value = given;
    if (/^file:/i.test(value)) {
      try {
        value = fileURLToPath(value);
      } catch {
        return T_B2(given, roots.project); // a file: URL that cannot be decoded to a path
      }
    }
    const shown = path.resolve(cwd, value);
    // a path with a blank at either end may be trimmed by the tool (" C:\x" would then be C:\x): never inside
    if (neverInside(value) || value !== value.trim()) return T_B2(shown, roots.project);
    const vars = readings(value, cwd);
    if (needWrite && inGitDir([shown, ...vars])) return T_B2G(shown);
    if (!within(vars, needWrite ? roots.write : roots.read)) {
      return needWrite && within(vars, roots.read) ? T_B2R(shown) : T_B2(shown, roots.project);
    }
    if (needWrite && vars.some((x) => inProtectedClaude(x, roots.write))) return T_B2C(shown);
  }
  return null;
}

// ---- shell rule -----------------------------------------------------------------------------------------------------

const GLOB_CHARS = /[*?[]/;
const LINE_BREAKS = new RegExp(`\\r(?!\\n)|[${String.fromCharCode(0x85, 0x2028, 0x2029)}]`, 'g');
// PowerShell reads U+2018-U+201B as ', U+201C-U+201E as " and U+2013-U+2015 as -; the word builder does not, so they are refused.
const TYPOGRAPHIC = new RegExp(`[${String.fromCharCode(0x2013)}-${String.fromCharCode(0x2015)}${String.fromCharCode(0x2018)}-${String.fromCharCode(0x201e)}]`);
// A word like name:rest can be a drive of a provider, also one the user defined (PowerShell, programs other than git and hc).
const PS_DRIVE = /^[^\\/:\s]{2,}:(?=\S)/;
// PowerShell providers read more than files (environment, variables, registry, certificates): a word on one is never inside.
const PS_PROVIDER = /^(?:env|variable|function|alias|hk(?:lm|cu|cr|u|cc)|cert|wsman):(?=\S|$)|::/i;

// The words of a command, built the way the shell builds them: a word is a maximal run of unquoted characters and quoted
// parts with no blank between them, and its value is that run with the quotes removed ( a"b"'c' is abc, ""/etc/x is /etc/x ).
// Operators (< > | ; ( ) & { } and a comma) end a word. Bash: an unquoted backslash is refused (bs), inside double quotes \\ is
// one backslash and any other backslash is literal, inside single quotes everything is literal. PowerShell: a backslash is
// literal everywhere. The word after a > (>> >| &>) is marked as a redirect target; a redirect without one is bareRedirect.
function buildWords(text, powershell) {
  const words = [];
  let cur = null;
  let pending = false;
  let bs = false;
  let bareRedirect = false;
  let fresh = true; // the next word that is not a redirect target is the program of a command
  let prog = '';
  const end = () => {
    if (cur !== null) {
      const start = fresh && !pending;
      if (start) {
        prog = cur;
        fresh = false;
      }
      words.push({ value: cur, target: pending, prog, start });
      pending = false;
      cur = null;
    }
  };
  const add = (s) => {
    cur = (cur === null ? '' : cur) + s;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'") {
      const j = text.indexOf("'", i + 1);
      add(text.slice(i + 1, j < 0 ? text.length : j));
      i = j < 0 ? text.length : j;
    } else if (c === '"') {
      let part = '';
      i++;
      while (i < text.length && text[i] !== '"') {
        if (!powershell && text[i] === '\\' && text[i + 1] === '\\') i++; // \\ is one backslash, other backslashes are literal
        part += text[i];
        i++;
      }
      add(part);
      if (cur === null) cur = '';
    } else if (c === '\\' && !powershell) {
      bs = true;
      add(c);
    } else if (/\s/.test(c)) {
      end();
      if (c === '\n') fresh = true;
    } else if ('<>|;(),&{}'.includes(c)) {
      end();
      if ('|;()&{}'.includes(c)) fresh = true;
      if (c === '>') {
        pending = true;
        while (text[i + 1] === '>' || text[i + 1] === '|') i++;
      } else if (pending) {
        bareRedirect = true;
        pending = false;
      }
    } else {
      add(c);
    }
  }
  end();
  if (pending) bareRedirect = true;
  return { words, bs, bareRedirect };
}

// The path words one word value holds (R3): a word that starts with - is judged by what follows an =, by what follows the
// first : of -Name:value, and by the text from the first / \ ~ or drive letter on; any other word is judged by its parts
// between = signs.
function candidates(value) {
  const out = [];
  if (value.startsWith('-')) {
    const eq = value.indexOf('=');
    if (eq >= 0 && value.length > eq + 1) out.push(value.slice(eq + 1));
    const m = /^-+[A-Za-z][\w-]*:(.+)$/.exec(value);
    if (m) out.push(m[1]);
    if (/[\\/]/.test(value)) {
      const i = value.search(/[\\/~]|[A-Za-z]:/);
      if (i >= 0) out.push(value.slice(i));
    }
  } else {
    for (const part of value.split('=')) if (part) out.push(part);
  }
  return out;
}

// A shell word as a path to resolve: /c/x is C:/x on win32 (Git Bash); null when it can never be inside (a Windows path in a
// posix command, a path that starts with a single backslash or ~).
function wordPath(w) {
  if (neverInside(w)) return null;
  if (WIN) {
    const m = /^\/([A-Za-z])(?:\/(.*))?$/.exec(w);
    return m ? `${m[1].toUpperCase()}:/${m[2] || ''}` : w;
  }
  return w.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(w) ? null : w;
}

// A word with a glob character reaches through links the canonical check never sees (l*/f.txt, link a junction). It is allowed
// only when its last segment alone holds the glob characters, the directory before it passes the path rules, and that directory
// (read once, with file types) holds no symbolic link and no junction. A directory that cannot be read denies.
function globReason(w, cwd, roots) {
  const cut = Math.max(w.lastIndexOf('/'), w.lastIndexOf('\\'));
  const dir = w.slice(0, cut + 1);
  if (GLOB_CHARS.test(dir)) return T_B6(w, roots.project);
  const where = dir || '.';
  const r = wordReason(where, cwd, roots);
  if (r) return r;
  const p = wordPath(where);
  if (p === null) return T_B6(w, roots.project);
  for (const v of readings(p, cwd)) {
    try {
      if (v === INVALID || fs.readdirSync(v, { withFileTypes: true }).some((e) => e.isSymbolicLink())) return T_B6(w, roots.project);
    } catch {
      return T_B6(w, roots.project);
    }
  }
  return null;
}

// A path word of a command: inside a WRITABLE root (a word can be an output target without a redirect, and the plugin directory
// is readable only through the Read, Glob and Grep tools), not a glob that can reach the parent (.*) or a link (globReason), not
// into .git or the protected part of .claude, whatever the program is.
function wordReason(w, cwd, roots) {
  if (w === '/dev/null') return null;
  if (GLOB_CHARS.test(w)) {
    if (w.split(/[\\/]/).some((s) => s.startsWith('.') && GLOB_CHARS.test(s))) return T_B6(w, roots.project);
    const g = globReason(w, cwd, roots);
    if (g) return g;
  }
  const p = wordPath(w);
  if (p === null) return T_B6(w, roots.project);
  const vars = readings(p, cwd);
  if (!within(vars, roots.write)) return within(vars, roots.read) ? T_B2R(w) : T_B6(w, roots.project);
  if (inGitDir([path.resolve(cwd, p), ...vars])) return T_B2G(w);
  if (vars.some((x) => inProtectedClaude(x, roots.write))) return T_B2C(w);
  return null;
}

// A redirect target is a write: inside a writable root (the plugin directory is not one), not into .git or the protected part
// of .claude.
function targetReason(w, cwd, roots) {
  if (w === '/dev/null') return null;
  if (!w) return T_B6('a redirect without a target', roots.project);
  if (GLOB_CHARS.test(w)) {
    const g = globReason(w, cwd, roots);
    if (g) return g;
  }
  const p = wordPath(w);
  if (p === null) return T_B6(w, roots.project);
  const vars = readings(p, cwd);
  if (!within(vars, roots.write)) return within(vars, roots.read) ? T_B2R(w) : T_B6(w, roots.project);
  if (inGitDir([path.resolve(cwd, p), ...vars])) return T_B2G(w);
  if (vars.some((x) => inProtectedClaude(x, roots.write))) return T_B2C(w);
  return null;
}

// The segments are read from a text with the quoted parts blanked, which is not what the worker wrote. For the not-on-the-list
// text: the piece of the original command that holds the segment (cut at the unquoted ; | & and line breaks, an & next to a >
// is a redirect), else the whole command; trimmed, control characters removed (a tab becomes a blank), cut to 120 characters
// with "..." when longer. Only runs on the deny path.
function writtenSegment(text, seg, powershell) {
  const pieces = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === ';' || c === '|' || c === '\n' || (c === '&' && text[i - 1] !== '>' && text[i + 1] !== '>')) {
      pieces.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  pieces.push(cur);
  let shown = text;
  for (const piece of pieces) {
    const blanked = piece.replace(/\d*>&\d+/g, ' ').replace(/&>/g, ' ');
    if (segments(blanked, { powershell }).some((s) => s.replace(/\s+/g, ' ').trim() === seg)) {
      shown = piece;
      break;
    }
  }
  const t = shown.replace(/\t/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim();
  return t.length > 120 ? `${t.slice(0, 120)}...` : t;
}

// null, or the deny text: expansion, the working directory, the command list, then the words.
function shellReason(command, powershell, roots, commands, cwd) {
  const text = String(command).replace(LINE_BREAKS, '\n'); // a lone CR and the Unicode line breaks end a line in PowerShell
  if (/[$`]|\\['"]/.test(text) || (powershell && TYPOGRAPHIC.test(text))) return T_B5; // bash reads the typographic characters as plain bytes
  if (!within([canonAny(cwd)], roots.read)) return T_B6C(cwd);
  const noFd = text.replace(/\d*>&\d+/g, ' ');
  for (const raw of segments(noFd.replace(/&>/g, ' '), { powershell })) {
    const seg = raw.replace(/\s+/g, ' ').trim();
    if (seg && !commands.some((e) => seg === e || seg.startsWith(`${e} `))) return T_B4(writtenSegment(text, seg, powershell));
  }
  const { words, bs, bareRedirect } = buildWords(noFd, powershell);
  if (bs) return T_B5;
  if (bareRedirect) return T_B6('a redirect without a target', roots.project);
  let pos = 0; // the place of a word in its command, 0 is the program
  let commit = false; // the command is `git commit`
  let prev = null;
  let prevText = false;
  for (const { value, target, prog, start } of words) {
    if (start) {
      pos = 0;
      commit = false;
    } else if (!target) {
      pos += 1;
      if (pos === 1) commit = prog === 'git' && value === 'commit';
    }
    // The message of `git commit` is text: the word directly after -m, --message or a bundle of no-argument flags ending in m
    // (-am), and the value of --message=. R1 and R17 above still judged it; no path, option-value, glob or drive rule does.
    const text =
      commit && !target && pos >= 2 && ((!prevText && prev && !prev.target && (prev.value === '--message' || /^-[aeinoqsv]*m$/.test(prev.value))) || value.startsWith('--message='));
    prev = { value, target };
    prevText = text;
    if (target) {
      const r = targetReason(value, cwd, roots);
      if (r) return r;
    }
    if (text) continue;
    for (const w of value ? candidates(value) : []) {
      if (powershell && (PS_PROVIDER.test(w) || (prog !== 'git' && prog !== 'hc' && PS_DRIVE.test(w)))) return T_B6(w, roots.project);
      const r = wordReason(w, cwd, roots);
      if (r) return r;
    }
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
  for (const [name, field] of [['Glob', 'pattern'], ['Grep', 'glob']]) {
    if (tool !== name || typeof ti[field] !== 'string') continue;
    if (patternProblem(ti[field])) return T_B3(field === 'glob' ? 'glob' : 'Glob', ti[field]);
    const bad2 = prefixReason(ti[field], typeof ti.path === 'string' && ti.path ? ti.path : '.', cwd, roots);
    if (bad2) return bad2;
  }
  if (tool === 'Bash' || tool === 'PowerShell') {
    if (typeof ti.command !== 'string') throw new Error(`${tool} call without a command string`);
    return shellReason(ti.command, tool === 'PowerShell', roots, commandList(cfg), cwd);
  }
  return null;
}

// The texts of a profiled worker session: the one mapping. The prefix and the words "a subagent" change; T-B5 gets one more sentence.
const T_B5_PROFILE = ' Write the command without variables, substitutions and here-documents; a commit message goes into one or more plain -m "..." words.';
function profileText(t) {
  const s = (t.startsWith(P) ? `worker profile: ${t.slice(P.length)}` : t)
    .replace(/\b([Aa]) subagent/g, '$1 profiled worker')
    .replace(/subagent confinement/g, 'confinement');
  return t === T_B5 ? s + T_B5_PROFILE : s;
}

// The PreToolUse branch of context-guard: a call with agent_id (a subagent, confined when isolation.subagents is on), and every
// call of a profiled worker session, its own and its subagents' (always confined; a missing, unreadable or invalid config means
// the default lists). Never throws; denies through deny(). Returns true when it denied.
function guard(input) {
  const profile = profiled();
  let on = profile;
  let reason = null;
  try {
    const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
    if (profile) {
      let cfg = {};
      try {
        cfg = load(cwd);
        if (cfg.invalid) cfg = {};
      } catch {
        cfg = {};
      }
      reason = check(input, cfg, rootsOf(input, cfg, { profiled: true }));
    } else {
      const key = readKey(cwd);
      on = key.on;
      if (!on) return false;
      if (key.parseError) {
        reason = T_B7(`not valid JSON: ${key.parseError}`);
      } else {
        const cfg = load(cwd);
        reason = cfg.invalid ? T_B7(cfg.invalid) : check(input, cfg, rootsOf(input, cfg));
      }
    }
  } catch (e) {
    if (!on) return false; // the key could not be read: nothing to enforce
    reason = T_B8(e && e.message ? e.message : String(e));
  }
  if (!reason) return false;
  deny(profile ? profileText(reason) : reason);
  return true;
}

module.exports = { guard, check, rootsOf, shellReason, canonAny, inside, commandList, profiled, profileText, CONFINED_TOOLS, CONSULT_MCP };
