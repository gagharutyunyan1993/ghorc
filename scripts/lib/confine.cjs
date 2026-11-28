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
const T_B2N = (p) => `${P}${p} has a ":" inside a file name (an NTFS stream name), which a subagent may not use.`;
const T_B5 =
  `${P}a subagent command may not use variables, substitutions or backticks while confinement is on (they hide paths): write ` +
  'the values out. Write the command without variables, substitutions and here-documents; a commit message goes into one or more plain -m "..." words.';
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

const T_B9 = `${P}the command could not be judged in time, so it is refused; write it shorter and simpler.`;
const T_B10 = (w) =>
  `${P}${w} is a git path pattern or a directory that can reach .claude, .mcp.json or .git, which a subagent may not change; ` +
  'name the files one by one.';
const T_B11 = (sw, prog, form) => `${P}${sw} makes ${prog} follow links out of the project; use ${form} instead.`;
const T_B12 = (w) =>
  `${P}${w} reads the names of the files to count from a file, which can list files outside the project, so a subagent may not ` +
  'use it; name the files one by one.';
const HINT_DIR = ' Run the command from the project directory and name paths from there.';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isoOf = (cfg) => (cfg && isObj(cfg.isolation) ? cfg.isolation : {});
const lower = (s) => (WIN ? s.toLowerCase() : s);

// ---- paths ----------------------------------------------------------------------------------------------------------

// A Windows path segment as the OS reads it: trailing dots and spaces dropped. null when nothing sensible is left ("...",
// ".. " become "" or a dot segment), so such a path is never taken for an inside one.
function winSegment(seg) {
  let n = seg.length; // a loop, not /[. ]+$/: that one is quadratic on a long run of dots and blanks that ends in another character
  while (n > 0 && (seg[n - 1] === '.' || seg[n - 1] === ' ')) n--;
  const s = seg.slice(0, n);
  return s === '' || s === '.' || s === '..' ? null : s;
}

// win32 only: a ":" in a path after the drive (an NTFS alternate data stream: .mcp.json::$DATA names the file itself, a:b a stream of a).
function streamName(p) {
  if (!WIN) return false;
  return String(p).replace(/^\\\\[?.]\\/, '').replace(/^[A-Za-z]:/, '').includes(':');
}

// win32 only, for the words of a shell command, where a ":" alone is ordinary text (grep "TODO: ", npm run test:unit, pytest x::y):
// a stream type after a colon (x.txt::$DATA, d::$INDEX_ALLOCATION, any case).
function streamType(p) {
  return WIN && /:\$/.test(String(p).replace(/^\\\\[?.]\\/, '').replace(/^[A-Za-z]:/, ''));
}

// win32 only: the word with every path segment cut at its first ":" (after the drive prefix), which is the file the OS opens for
// .mcp.json:x or sub\.claude:x\settings.json; null when nothing is cut. A segment that starts with ":" stays as it is.
function colonCut(w) {
  if (!WIN) return null;
  const head = /^(?:\\\\[?.]\\)?(?:[A-Za-z]:)?/.exec(w)[0];
  const rest = w.slice(head.length);
  if (!rest.includes(':')) return null;
  const cut = rest
    .split(/([\\/])/)
    .map((s) => {
      const i = s.indexOf(':');
      return i > 0 ? s.slice(0, i) : s;
    })
    .join('');
  return cut === rest ? null : head + cut;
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
        if (new RegExp(`^(?:${re})$`).test(tool)) return true; // the whole tool name (mcp__docs does not admit mcp__docs_admin__write)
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
    if (streamName(value)) return T_B2N(shown);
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
// 2>&1: a descriptor redirect. The lookbehind keeps it linear: \d*>&\d+ alone is tried again from every digit of a long run of digits.
const FD_REDIRECT = /(?<![0-9])[0-9]*>&[0-9]+/g;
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
  let pos = 0; // the place of a word in its command, 0 is the program
  let input = false; // the next word follows a < (a file read, a here-document delimiter or a here-string)
  let isInput = false;
  // how the word was written: `lead` is its unquoted start, `shape` has one letter per run: u unquoted, q a closed quoted part,
  // x a quoted part that is not closed (so "-m" 'x' is shape "qq" and -m"x" is "uq")
  let lead = null;
  let shape = '';
  const end = () => {
    if (cur !== null) {
      const start = fresh && !pending;
      if (start) {
        prog = cur;
        fresh = false;
        pos = 0;
      } else if (!pending) pos += 1;
      words.push({ value: cur, target: pending, prog, start, pos, input: isInput, lead: lead === null ? '' : lead, shape });
      pending = false;
      cur = null;
      isInput = false;
      lead = null;
      shape = '';
    }
  };
  const add = (s, kind = 'u') => {
    if (kind === 'u') {
      if (!/[qx]/.test(shape)) lead = (lead === null ? '' : lead) + s;
      if (!shape.endsWith('u')) shape += 'u';
    } else shape += kind;
    if (input && cur === null) {
      isInput = true;
      input = false;
    }
    cur = (cur === null ? '' : cur) + s;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'") {
      const j = text.indexOf("'", i + 1);
      add(text.slice(i + 1, j < 0 ? text.length : j), j < 0 ? 'x' : 'q');
      i = j < 0 ? text.length : j;
    } else if (c === '"') {
      let part = '';
      i++;
      while (i < text.length && text[i] !== '"') {
        if (!powershell && text[i] === '\\' && text[i + 1] === '\\') i++; // \\ is one backslash, other backslashes are literal
        part += text[i];
        i++;
      }
      add(part, i < text.length ? 'q' : 'x');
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
      if (c === '<') input = true;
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
// On win32 a ":" in a word is judged twice (the shell words, unlike the file tools, are full of ordinary colons): as written, and
// cut at the first ":" of every segment (colonCut), the file the OS opens for .mcp.json:x. A stream type (:$) is refused at once.
function wordReason(w, cwd, roots) {
  if (w === '/dev/null') return null;
  if (streamType(w)) return T_B2N(w);
  const r = wordCore(w, w, cwd, roots);
  if (r) return r;
  const cut = colonCut(w);
  return cut ? wordCore(cut, w, cwd, roots) : null;
}

// `shown` is the word as written, for the texts.
function wordCore(w, shown, cwd, roots) {
  if (GLOB_CHARS.test(w)) {
    if (w.split(/[\\/]/).some((s) => s.startsWith('.') && GLOB_CHARS.test(s))) return T_B6(shown, roots.project);
    const g = globReason(w, cwd, roots);
    if (g) return g;
  }
  const p = wordPath(w);
  if (p === null) return T_B6(shown, roots.project);
  const vars = readings(p, cwd);
  if (!within(vars, roots.write)) return within(vars, roots.read) ? T_B2R(shown) : T_B6(shown, roots.project);
  if (inGitDir([path.resolve(cwd, p), ...vars])) return T_B2G(shown);
  if (vars.some((x) => inProtectedClaude(x, roots.write))) return T_B2C(shown);
  return null;
}

// A redirect target is a write: inside a writable root (the plugin directory is not one), not into .git or the protected part
// of .claude; a ":" is judged as in wordReason.
function targetReason(w, cwd, roots) {
  if (w === '/dev/null') return null;
  if (!w) return T_B6('a redirect without a target', roots.project);
  if (streamType(w)) return T_B2N(w);
  const r = targetCore(w, w, cwd, roots);
  if (r) return r;
  const cut = colonCut(w);
  return cut ? targetCore(cut, w, cwd, roots) : null;
}

function targetCore(w, shown, cwd, roots) {
  if (GLOB_CHARS.test(w)) {
    const g = globReason(w, cwd, roots);
    if (g) return g;
  }
  const p = wordPath(w);
  if (p === null) return T_B6(shown, roots.project);
  const vars = readings(p, cwd);
  if (!within(vars, roots.write)) return within(vars, roots.read) ? T_B2R(shown) : T_B6(shown, roots.project);
  if (inGitDir([path.resolve(cwd, p), ...vars])) return T_B2G(shown);
  if (vars.some((x) => inProtectedClaude(x, roots.write))) return T_B2C(shown);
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
    const blanked = piece.replace(FD_REDIRECT, ' ').replace(/&>/g, ' ');
    if (segments(blanked, { powershell }).some((s) => s.replace(/\s+/g, ' ').trim() === seg)) {
      shown = piece;
      break;
    }
  }
  const t = shown.replace(/\t/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim();
  return t.length > 120 ? `${t.slice(0, 120)}...` : t;
}

// Bash here-documents (<<TAG, <<-TAG, <<'TAG'): { r1, words } = the command text for the expansion rule (the bodies of quoted-
// delimiter documents are literal and left out) and for the words (every body left out, with its terminator line). Read with
// the quote state carried across lines, so a `<<'EOF'` inside a quoted string that runs over several lines is no document; a
// comment is skipped; anything that cannot be read with certainty (a quote open at the end of a line that opens a document,
// a missing terminator, a continued line) leaves the text whole, and the whole text is judged.
function heredocs(text) {
  const whole = { r1: text, words: text };
  if (!text.includes('<<')) return whole;
  const lines = text.split('\n');
  const dropAll = new Set();
  const dropQuoted = new Set();
  let quote = '';
  for (let l = 0; l < lines.length; l++) {
    const line = lines[l];
    const docs = [];
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quote) {
        if (c === '\\' && quote === '"') i++;
        else if (c === quote) quote = '';
      } else if (c === '\\') {
        if (i === line.length - 1) return whole; // a continued line
        i++;
      } else if (c === "'" || c === '"') {
        quote = c;
      } else if (c === '#' && (i === 0 || /[\s;&|(]/.test(line[i - 1]))) {
        break;
      } else if (c === '<' && line[i + 1] === '<') {
        if (line[i + 2] === '<') {
          i += 2; // a here-string
          continue;
        }
        let j = i + 2;
        const dash = line[j] === '-';
        if (dash) j++;
        while (line[j] === ' ' || line[j] === '\t') j++;
        let tag = '';
        let quoted = false;
        for (; j < line.length && !/[\s;&|()<>]/.test(line[j]); j++) {
          const d = line[j];
          if (d === "'" || d === '"') {
            const k = line.indexOf(d, j + 1);
            if (k < 0) return whole;
            tag += line.slice(j + 1, k);
            quoted = true;
            j = k;
          } else if (d === '\\') {
            if (j + 1 >= line.length) return whole;
            tag += line[++j];
            quoted = true;
          } else tag += d;
        }
        if (!tag) return whole;
        docs.push({ tag, dash, quoted });
        i = j - 1;
      }
    }
    if (!docs.length) continue;
    if (quote) return whole;
    let next = l + 1;
    for (const { tag, dash, quoted } of docs) {
      let at = -1;
      for (let k = next; k < lines.length; k++) {
        let t = lines[k].replace(/\r$/, '');
        if (dash) t = t.replace(/^\t+/, '');
        if (t === tag) {
          at = k;
          break;
        }
      }
      if (at < 0) return whole;
      for (let k = next; k <= at; k++) {
        dropAll.add(k);
        if (quoted) dropQuoted.add(k);
      }
      next = at + 1;
    }
    l = next - 1;
  }
  if (!dropAll.size) return whole;
  const keep = (drop) => lines.filter((_x, k) => !drop.has(k)).join('\n');
  return { r1: keep(dropQuoted), words: keep(dropAll) };
}

const baseName = (p) => String(p).split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();
const OPTION_BUNDLE = /^-[A-Za-z0-9]*$/;
const hasFlag = (v, letter) => OPTION_BUNDLE.test(v) && v.slice(1).includes(letter);
const prefixOf = (v, full, min) => v.length >= min && full.startsWith(v);

// The switches that make a listed program walk through links (finding 5), and wc --files0-from: null or the deny text. `ws` are the
// words of one command after its program, redirect targets left out.
function linkReason(prog, ws) {
  const name = baseName(prog);
  const vals = ws.map((w) => w.value);
  if (name === 'grep') {
    const sw = vals.find((v) => hasFlag(v, 'R') || prefixOf(v, '--dereference-recursive', 5));
    if (sw !== undefined) return T_B11(sw, 'grep', 'grep -r');
  } else if (name === 'ls') {
    const deref = vals.find((v) => hasFlag(v, 'L') || v === '--dereference');
    if (deref !== undefined && vals.some((v) => hasFlag(v, 'R') || prefixOf(v, '--recursive', 5))) return T_B11(deref, 'ls', 'ls -R');
  } else if (name === 'find') {
    const sw = vals.find((v) => v === '-L' || v === '-follow');
    if (sw !== undefined) return T_B11(sw, 'find', 'find -P');
  } else if (name === 'wc') {
    const sw = vals.find((v) => prefixOf(v.split('=')[0], '--files0-from', 3));
    if (sw !== undefined) return T_B12(sw);
  }
  return null;
}

// Pathspecs of git commands that change the work tree (findings 2 and 3). A glob or pathspec magic, or a directory that holds .git,
// .claude or .mcp.json (read with a bounded walk, links not followed), or no path at all, is refused: git would reach what the
// word rules never see. Read-only commands, add and commit are not judged here.
const GIT_PLAIN = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'add', 'commit']);
const GIT_PATH_CMDS = new Set(['restore', 'rm', 'mv']);
const WALK_LIMIT = 3000;
const PROTECTED_NAMES = new Set(['.git', '.claude', '.mcp.json']);

function holdsProtected(dir) {
  const stack = [dir];
  let reads = 0;
  while (stack.length) {
    if (++reads > WALK_LIMIT) return true;
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const e of entries) {
      if (PROTECTED_NAMES.has(e.name.toLowerCase())) return true;
      if (e.isDirectory() && !e.isSymbolicLink()) stack.push(path.join(cur, e.name));
    }
  }
  return false;
}

function gitReason(ws, cwd, roots) {
  const first = ws.find((w) => w.pos === 1);
  if (!first) return null;
  const subPos = first.value === '--no-pager' ? 2 : 1;
  const sub = ws.find((w) => w.pos === subPos);
  if (!sub || GIT_PLAIN.has(sub.value)) return null;
  const pathCmd = GIT_PATH_CMDS.has(sub.value);
  let dashes = false;
  let paths = 0;
  for (const w of ws) {
    if (w.pos <= subPos) continue;
    const v = w.value;
    if (GLOB_CHARS.test(v)) return T_B10(v);
    if (!dashes && v === '--') {
      dashes = true;
      continue;
    }
    if (!dashes && v.startsWith('-')) {
      if (prefixOf(v.split('=')[0], '--pathspec-from-file', 6) || prefixOf(v.split('=')[0], '--pathspec-file-nul', 6)) return T_B10(v);
      continue;
    }
    if (!pathCmd && !dashes) continue;
    paths++;
    if (v.startsWith(':')) return T_B10(v);
    if (dirReason(v, cwd, roots)) return T_B10(v);
  }
  return paths ? null : T_B10(`git ${sub.value}`);
}

// A path word that names a directory inside a writable root and holds a protected name (at any depth, or the walk is too long).
function dirReason(word, cwd, roots) {
  const p = wordPath(word);
  if (p === null) return false;
  let vars;
  try {
    vars = readings(p, cwd);
  } catch {
    return true;
  }
  if (!within(vars, roots.write)) return false; // outside: the word rules refuse it with their own text
  for (const v of vars) {
    let st;
    try {
      st = fs.statSync(v);
    } catch {
      continue;
    }
    if (st.isDirectory() && holdsProtected(v)) return true;
  }
  return false;
}

// null, or the deny text: expansion, the working directory, the command list, then the words.
function shellReason(command, powershell, roots, commands, cwd) {
  const text = String(command).replace(LINE_BREAKS, '\n'); // a lone CR and the Unicode line breaks end a line in PowerShell
  const docs = powershell ? { r1: text, words: text } : heredocs(text);
  // the usual stream types (x.txt::$DATA) hold a $, which the next rule refuses as a variable: name them for what they are
  const at = WIN ? docs.words.search(/:\$(?:DATA|INDEX_ALLOCATION|INDEX_ROOT|BITMAP)/i) : -1; // no \S* in front: linear
  if (at >= 0) {
    let from = at;
    while (from > 0 && !/\s/.test(docs.words[from - 1])) from--;
    let to = at;
    while (to < docs.words.length && !/\s/.test(docs.words[to])) to++;
    return T_B2N(docs.words.slice(from, to)); // the word that holds it
  }
  if (/[$`]|\\['"]/.test(docs.r1) || (powershell && TYPOGRAPHIC.test(text))) return T_B5; // bash reads the typographic characters as plain bytes
  if (!within([canonAny(cwd)], roots.read)) return T_B6C(cwd);
  const noFd = text.replace(FD_REDIRECT, ' ');
  const listed = (s) => commands.some((e) => s === e || s.startsWith(`${e} `));
  for (const raw of segments(noFd.replace(/&>/g, ' '), { powershell })) {
    const seg = raw.replace(/\s+/g, ' ').trim();
    // git --no-pager <subcommand> is that subcommand
    if (seg && !listed(seg) && !listed(seg.replace(/^git --no-pager /, 'git '))) {
      const hint = /^cd(?:\s|$)/.test(seg) || /^git\s+-C(?:\s|$)/.test(seg) ? HINT_DIR : '';
      return T_B4(writtenSegment(text, seg, powershell)) + hint;
    }
  }
  const { words, bs, bareRedirect } = buildWords(docs.words.replace(FD_REDIRECT, ' '), powershell);
  if (bs) return T_B5;
  if (bareRedirect) return T_B6('a redirect without a target', roots.project);
  // the words of each command: the switches that follow links, the pathspecs of git commands
  const groups = [];
  for (const w of words) {
    if (w.start) groups.push({ prog: w.prog, ws: [] });
    if (!w.target && !w.start && groups.length) groups[groups.length - 1].ws.push(w);
  }
  for (const g of groups) {
    const r = g.prog === 'git' ? gitReason(g.ws, cwd, roots) : linkReason(g.prog, g.ws);
    if (r) return r;
  }
  let commit = false; // the command is `git commit`
  let subPos = 1; // the place of the git subcommand: 2 after --no-pager
  let prev = null;
  let prevText = false;
  for (const wd of words) {
    const { value, target, prog, start, pos } = wd;
    if (start) {
      commit = false;
      subPos = 1;
    } else if (!target) {
      if (pos === 1) subPos = prog === 'git' && value === '--no-pager' ? 2 : 1;
      if (pos === subPos) commit = prog === 'git' && value === 'commit';
    }
    // The message of `git commit` is text: the word directly after -m, --message or a bundle of no-argument flags ending in m
    // (-am), and the value of --message=, when it was written as one fully quoted piece ("..." or '...'), also attached (-m"...",
    // --message="..."). A word after a < is a file, never a message. R1 and R17 above still judged it; no path, option-value, glob or
    // drive rule does. An unquoted or partly quoted message word is judged like any other word.
    const flagBefore = prev && !prev.target && (prev.value === '--message' || /^-[aeinoqsv]*m$/.test(prev.value));
    const text =
      commit &&
      !target &&
      !wd.input &&
      pos > subPos &&
      ((wd.shape === 'q' && !prevText && flagBefore) || (wd.shape === 'uq' && (/^-[aeinoqsv]*m$/.test(wd.lead) || wd.lead === '--message=')));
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

// The texts of a profiled worker session: the one mapping. The prefix and the words "a subagent" change.
function profileText(t) {
  return (t.startsWith(P) ? `worker profile: ${t.slice(P.length)}` : t)
    .replace(/\b([Aa]) subagent/g, '$1 profiled worker')
    .replace(/subagent confinement/g, 'confinement');
}

// ---- the off switch -------------------------------------------------------------------------------------------------------

// Once a session has seen isolation.subagents on (a valid config), the configuration it saw is kept in the ghorc tmp dir, under the
// session id of the hook input (<tmp>/<session id>/confine-on.json, the place of the other per-session state; a subagent cannot
// write there, and the tmp cleanup removes the directory with the other state of a session after 7 days). A later call that finds
// the file gone, unreadable, invalid or the key off keeps confining with that record. A session that never saw it on has no
// record, and nothing is written for it. The record holds what check() reads: isolation and checks.fast.
const RECORD = 'confine-on.json';
const recordOf = (cfg) => ({ isolation: isoOf(cfg), checks: { fast: cfg && isObj(cfg.checks) ? cfg.checks.fast : undefined } });

function readRecord(sid) {
  if (!sid) return null;
  const rec = readState(sid, RECORD);
  return isObj(rec) && isObj(rec.isolation) ? rec : null;
}

function keepRecord(sid, cfg) {
  if (!sid) return;
  const rec = recordOf(cfg);
  const old = readRecord(sid);
  if (!old || JSON.stringify(old) !== JSON.stringify(rec)) writeState(sid, RECORD, rec);
}

// What a call is judged with: { profile, on, early, cfg }. `on` false: the call is not confined (nothing more happens). `early`: a
// deny decided without judging (an invalid config). Cheap: reads the config, no judging, no worker.
function plan(input) {
  const profile = profiled();
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const sid = typeof input.session_id === 'string' && input.session_id ? input.session_id : null;
  try {
    if (profile) {
      let cfg = {};
      try {
        cfg = load(cwd);
        if (cfg.invalid) cfg = {};
      } catch {
        cfg = {};
      }
      return { profile, on: true, cfg };
    }
    const key = readKey(cwd);
    if (!key.on) {
      const rec = readRecord(sid);
      return rec ? { profile, on: true, cfg: rec } : { profile, on: false };
    }
    if (key.parseError) return { profile, on: true, early: T_B7(`not valid JSON: ${key.parseError}`) };
    const cfg = load(cwd);
    if (cfg.invalid) return { profile, on: true, early: T_B7(cfg.invalid) };
    keepRecord(sid, cfg);
    return { profile, on: true, cfg };
  } catch (e) {
    if (!profile) return { profile, on: false }; // the key could not be read: nothing to enforce
    return { profile, on: true, early: T_B8(e && e.message ? e.message : String(e)) };
  }
}

// null (allowed) or the deny text; throws on an internal error. The judging proper: runs in guard() itself or in the watchdog's worker.
function judge(input, work) {
  // test seam: a judge that is slow (a stand-in for a regular expression that never ends); the variable does nothing else
  const delay = Number(process.env.GHORC_TEST_CONFINE_DELAY_MS);
  if (delay > 0) for (const t0 = Date.now(); Date.now() - t0 < delay; );
  return check(input, work.cfg, rootsOf(input, work.cfg, work.profile ? { profiled: true } : {}));
}

// The common end of the two guards: plan, judge with `run`, deny. `run(input, work)` returns the deny text or null, or throws.
function settle(input, run) {
  const work = plan(input);
  if (!work.on) return false;
  let reason = work.early || null;
  if (!reason) {
    try {
      reason = run(input, work);
    } catch (e) {
      reason = T_B8(e && e.message ? e.message : String(e));
    }
  }
  if (!reason) return false;
  deny(work.profile ? profileText(reason) : reason);
  return true;
}

// ---- the watchdog ---------------------------------------------------------------------------------------------------------

// The judging runs in a worker thread while the hook thread waits on a shared flag with a timeout: a regular expression that never
// ends cannot be interrupted, but it does not stop this thread from giving up. 3 s after the hook process started the call is
// refused (T-B9); the hook then exits, which ends the worker. Without worker threads the judging runs here, as guard() does.
const WATCHDOG_MS = 3000;
const WORKER_CODE =
  "const { workerData: d } = require('node:worker_threads');\n" +
  'const flag = new Int32Array(d.flag);\n' +
  'let out;\n' +
  'try { out = { reason: require(d.file).judge(d.input, d.work) }; } catch (e) { out = { error: e && e.message ? e.message : String(e) }; }\n' +
  'd.port.postMessage(out);\n' +
  'Atomics.store(flag, 0, 1);\n' +
  'Atomics.notify(flag, 0);\n';

function judgeInWorker(input, work) {
  let wt;
  try {
    wt = require('node:worker_threads');
  } catch {
    return judge(input, work);
  }
  const flag = new SharedArrayBuffer(4);
  const { port1, port2 } = new wt.MessageChannel();
  try {
    new wt.Worker(WORKER_CODE, { eval: true, workerData: { flag, port: port2, file: __filename, input, work }, transferList: [port2] });
  } catch {
    return judge(input, work);
  }
  const left = Math.max(200, WATCHDOG_MS - Math.round(process.uptime() * 1000));
  if (Atomics.wait(new Int32Array(flag), 0, 0, left) === 'timed-out') return T_B9;
  const got = wt.receiveMessageOnPort(port1);
  if (!got) return T_B9;
  if (got.message.error !== undefined) throw new Error(got.message.error);
  return got.message.reason;
}

// The PreToolUse branch of context-guard: a call with agent_id (a subagent, confined when isolation.subagents is on), and every
// call of a profiled worker session, its own and its subagents' (always confined; a missing, unreadable or invalid config means
// the default lists). Never throws; denies through deny(). Returns true when it denied.
function guard(input) {
  return settle(input, judge);
}

// The same with the watchdog: what context-guard runs. A call that is not confined costs no worker.
function guardWatched(input) {
  return settle(input, judgeInWorker);
}

module.exports = { guard, guardWatched, plan, judge, check, rootsOf, shellReason, canonAny, inside, commandList, profiled, profileText, CONFINED_TOOLS, CONSULT_MCP };
