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
const { segments, readHeredocs } = require('./cmd.cjs');
const { roleOf } = require('./role.cjs');
const { tmpDir, privateDir } = require('./tmp.cjs');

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
const T_B2T = (p) => `${P}${p} is in a review tree (the head under review, checked out by the lead), which a subagent may read but not change.`;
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
  'node scripts/check-config.cjs; the owner can set isolation.subagents to "off", which takes effect in a new session (a session that has seen it on keeps confining).';

const T_B9 = `${P}the command could not be judged in time, so it is refused; write it shorter and simpler.`;
const T_B10 = (w) =>
  `${P}${w} is a git path pattern or a directory that can reach .claude, .mcp.json or .git, which a subagent may not change; ` +
  'name the files one by one.';
const T_B11 = (sw, prog, form) => `${P}${sw} makes ${prog} follow links out of the project; use ${form} instead.`;
const T_B12 = (w) =>
  `${P}${w} reads the names of the files to read from a file, which can list files outside the project, so a subagent may not ` +
  'use it; name the files one by one.';
const T_B13 = (sub) =>
  `${P}git ${sub} changes files or settings that the command does not name (a patch, a mailbox, a configuration key), which a subagent may not do.`;
const T_B14 =
  `${P}find -delete removes every match below its start directories, which can reach .claude, .mcp.json or .git, so a subagent may not use it; ` +
  'delete named files with rm.';
const T_B15 = (chg, w) =>
  `${P}the command changes directory with "${chg}" and the directory it ends in cannot be told from the text, so ${w} cannot be judged ` +
  'against it; use a path from the project directory instead of changing directory.';
const T_B16 =
  `${P}the command has a comment (a # that starts a word) with a quote character or backtick after it on the same line, which can hide ` +
  'the next line from the check, so the command is refused; write the comment without quote characters and backticks, or leave it out.';
const T_B17 =
  `${P}the command uses the stop-parsing token --%, after which PowerShell reads the rest of the line as plain text, so the command cannot be judged; ` +
  'write the command without --%.';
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
// win32 only: a network or device path (\\host\share, //host/share, \\?\UNC\host\share). Resolving the links of one asks the network for
// the host, which takes seconds for a name that does not exist (the 3 s limit of the hook, T-B9, then refuses a call that is refused
// anyway). So such a path is read as text, with no file-system call, unless a root of this judgment (the project, the working
// directory, the transcript directory, an extra directory) is itself one: `uncFs`, set by rootsOf, keeps today's handling then.
const uncText = (p) => WIN && /^[\\/]{2}(?![?.][\\/][A-Za-z]:)/.test(String(p));
let uncFs = false;
// fs.statSync for the paths of the directory walks and the like: a network path is not looked up (it throws, which every caller reads as
// "not there", as the lookup of a host that does not exist ends); the verdict on the path is the one of the word rules.
const statLocal = (p) => {
  if (!uncFs && uncText(p)) throw new Error('network path');
  return fs.statSync(p);
};
// the same for the real path of a step of physicalCanon (every caller keeps the text when it throws, as a failed lookup does)
const realNative = (p) => {
  if (!uncFs && uncText(p)) throw new Error('network path');
  return fs.realpathSync.native(p);
};

function canonAny(p, cwd) {
  let s = String(p);
  if (WIN) s = s.replace(/^\\\\[?.]\\(?=[A-Za-z]:)/, ''); // \\?\C:\x and \\.\C:\x are C:\x
  const abs = path.resolve(cwd || process.cwd(), s);
  if (!uncFs && uncText(abs)) return lower(abs); // (the local device forms \\?\C:\ and \\.\C:\ are not network paths, as uncText says) // never inside a local root: refused as outside the project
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
    cur = realNative(cur);
  } catch {
    /* keep the text */
  }
  // A step that is not written as a network path but resolves to one (a link to a share) cannot be judged as text.
  if (!uncFs && uncText(cur)) return INVALID;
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
      cur = realNative(next);
    } catch {
      cur = next;
    }
    if (!uncFs && uncText(cur)) return INVALID;
  }
  return lower(cur);
}

// The canonical readings of a path: the lexical one, and the physical one when the text has a ".." segment.
function readings(p, cwd) {
  const out = [canonAny(p, cwd)];
  if (hasDotDot(p) && (uncFs || !uncText(p))) out.push(physicalCanon(p, cwd)); // a network path is not looked up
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
  const extraDirs = isoOf(cfg).extraDirs;
  // every root as configured, tested as text before any file-system call on it: the project, the working directory, the transcript
  // directory, the extra directories, the outbox of a profiled worker and the plugin root; the main checkout's root is tested below
  const given = [project, cwd, input.transcript_path, pluginRoot(), opts.profiled ? process.env.GHORC_OUTBOX : null, ...(Array.isArray(extraDirs) ? extraDirs : [])];
  uncFs = given.some((x) => typeof x === 'string' && uncText(x));
  const write = [canonAny(project)];
  const main = mainRootOf(input, project);
  if (main && uncText(main)) uncFs = true;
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
  // 1.1.0: the review trees of /ghorc:mr-review (detached worktrees of a head under review) may be read, never changed
  // only when the tmp root and the folder are private directories of this user: on a shared temp folder another user could
  // plant the folder (or a link to elsewhere), and it must then not become a readable root
  const treesRaw = path.join(tmpDir(), 'review-trees');
  const trees = privateDir(tmpDir()) && privateDir(treesRaw) ? canonAny(treesRaw) : null;
  const read = [...new Set([...writable, canonAny(pluginRoot()), ...(trees ? [trees] : [])])];
  // a root written as a local path whose real path is a network path (a link to a share) turns the lookups on as well
  if (!uncFs && [...read, canonAny(cwd)].some((x) => uncText(x))) uncFs = true;
  return { read, write: writable, project, trees };
}

// the refusal for a read-only root: the review trees have their own text, the rest is the plugin directory
const roText = (vars, shown, roots) => (roots.trees && within(vars, [roots.trees]) ? T_B2T(shown) : T_B2R(shown));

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
      return needWrite && within(vars, roots.read) ? roText(vars, shown, roots) : T_B2(shown, roots.project);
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

// The reserved words after which the shell reads a command word again, so a { after one of them opens a group.
const BRACE_AFTER = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', 'time']);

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
  // Bash: a { or } that is no group word of its own is part of a word (-I{}, {}, a{b,c}, echo { cd, echo } cd), the reader sees an
  // operator. A { is a group word only where the shell reads a command word, a } only after ; & or a line break.
  let braceWord = false;
  let afterReserved = false; // the last word was a reserved word (then do else ! time ...) in command position: a command word follows
  let redirected = false; // a redirect operator since the command began: the next word is not read as a command word
  let closed = false; // the last operator was a closing ) or }: a { behind it is not in command position
  let fresh = true; // the next word that is not a redirect target is the program of a command
  let prog = '';
  let pos = 0; // the place of a word in its command, 0 is the program
  let input = false; // the next word follows a < (a file read, a here-document delimiter or a here-string)
  let isInput = false;
  // how the word was written: `lead` is its unquoted start, `shape` has one letter per run: u unquoted, q a closed quoted part,
  // x a quoted part that is not closed (so "-m" 'x' is shape "qq" and -m"x" is "uq")
  let lead = null;
  let shape = '';
  let from = 0; // where the word began in the text
  let sepBuf = ''; // the operators (| ; ( ) & { } and line breaks) since the last command start: `sep` of the next command's first word
  const end = (at) => {
    if (cur !== null) {
      const start = fresh && !pending;
      if (start) {
        prog = cur;
        fresh = false;
        pos = 0;
      } else if (!pending) pos += 1;
      // fd: an unquoted run of digits straight in front of a redirect operator (2>x, 0<x) is a file descriptor number, no operand
      const fd = shape === 'u' && /^[0-9]+$/.test(cur) && (text[at] === '>' || text[at] === '<');
      words.push({ value: cur, target: pending, prog, start, pos, input: isInput, lead: lead === null ? '' : lead, shape, at: from, to: at, sep: start ? sepBuf : '', fd });
      if (start) sepBuf = '';
      if (!pending) afterReserved = (start || afterReserved) && !redirected && shape === 'u' && BRACE_AFTER.has(cur);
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
    if (cur === null && !/\s/.test(c) && !'<>|;(),&{}'.includes(c)) from = i;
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
      end(i);
      if (c === '\n') {
        fresh = true;
        redirected = false;
        sepBuf += c;
      }
    } else if ('<>|;(),&{}'.includes(c)) {
      if (!powershell && (c === '{' || c === '}')) {
        const alone = cur === null && (i + 1 >= text.length || /[\s;|&()<>]/.test(text[i + 1]));
        let j = i - 1;
        while (j >= 0 && (text[j] === ' ' || text[j] === '\t')) j--;
        const ends = j >= 0 && (text[j] === '\n' || (text[j] === ';' && text[j - 1] !== ';') || (text[j] === '&' && text[j - 1] !== '&'));
        if (!(alone && (c === '{' ? (fresh || afterReserved) && !redirected && !closed : ends))) braceWord = true;
      }
      end(i);
      afterReserved = false;
      closed = c === ')' || c === '}'; // what follows a closing ) or } is no command word: echo <(true) { cd src
      if ('|;()&{}'.includes(c)) {
        fresh = true;
        redirected = false;
        sepBuf += c;
      }
      if (c === '<' || c === '>') redirected = true;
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
  end(text.length);
  if (pending) bareRedirect = true;
  return { words, bs, bareRedirect, braceWord };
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
    // a short option with its value attached (-o.claude/x): the value as written comes first, so a refusal names it
    const short = /^-[A-Za-z]([^\s=].*[\\/].*)$/.exec(value);
    if (short) out.push(short[1]);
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
    const link = () => {
      try {
        return v === INVALID || fs.readdirSync(v, { withFileTypes: true }).some((e) => e.isSymbolicLink());
      } catch {
        return true;
      }
    };
    if (v === INVALID || once(`g|${v}`, link)) return T_B6(w, roots.project);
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
// win32 only: the 8.3 short names of the protected names (CLAUDE~1 for .claude, GIT~1 for .git, MCP~1.JSO for .mcp.json) reach them too.
const shortAlias = (w, shown) => {
  if (!WIN) return null;
  for (const seg of w.split(/[\\/]/)) {
    if (/^(?:claude|mcp)~\d+(?:\.jso)?$/i.test(seg)) return T_B2C(shown);
    if (/^git~\d+$/i.test(seg)) return T_B2G(shown);
  }
  return null;
};

function wordCore(w, shown, cwd, roots) {
  if (GLOB_CHARS.test(w)) {
    if (w.split(/[\\/]/).some((s) => s.startsWith('.') && GLOB_CHARS.test(s))) return T_B6(shown, roots.project);
    const g = globReason(w, cwd, roots);
    if (g) return g;
  }
  const p = wordPath(w);
  if (p === null) return T_B6(shown, roots.project);
  const vars = readings(p, cwd);
  if (!within(vars, roots.write)) return within(vars, roots.read) ? roText(vars, shown, roots) : T_B6(shown, roots.project);
  if (inGitDir([path.resolve(cwd, p), ...vars])) return T_B2G(shown);
  if (vars.some((x) => inProtectedClaude(x, roots.write))) return T_B2C(shown);
  return shortAlias(w, shown);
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
  if (!within(vars, roots.write)) return within(vars, roots.read) ? roText(vars, shown, roots) : T_B6(shown, roots.project);
  if (inGitDir([path.resolve(cwd, p), ...vars])) return T_B2G(shown);
  if (vars.some((x) => inProtectedClaude(x, roots.write))) return T_B2C(shown);
  return shortAlias(w, shown);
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

// Bash here-documents: { r1, words } = the command text for the expansion rule (the bodies of quoted-delimiter documents are
// literal and left out) and for the words (every body left out, with its terminator line). The documents are read by the ONE reader
// of cmd.cjs (readHeredocs, rules there), the same that cmd.segments uses for the command list, so the two never disagree; where it
// is not sure it drops nothing and the whole text is judged.
function heredocs(text) {
  const { all, quoted } = readHeredocs(text);
  if (!all.size) return { r1: text, words: text };
  const lines = text.split('\n');
  const keep = (drop) => lines.filter((_x, k) => !drop.has(k)).join('\n');
  return { r1: keep(quoted), words: keep(all) };
}

const baseName = (p) => String(p).split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();
const OPTION_BUNDLE = /^-[A-Za-z0-9]*$/;
const hasFlag = (v, letter) => OPTION_BUNDLE.test(v) && v.slice(1).includes(letter);
const prefixOf = (v, full, min) => v.length >= min && full.startsWith(v);

// The operands of find (-name -iname -path -ipath -wholename -regex) and the attached values of grep (--include= --exclude=
// --exclude-dir=) are patterns the program matches names against, not paths it opens: the path rules do not judge them (a glob in
// the directory part is the usual form: -path "*/node_modules/*"). Only when the operand is ONE fully quoted piece ("..." or '...',
// the shape test of the commit message) that holds no $ and no backtick: an unquoted operand can become several words in the shell
// (-name {a,/outside/x}, a glob, a variable) before the program sees it, so it is judged as any other word. `before` is the word
// in front of this one, `wd` the word record.
const FIND_PATTERN_OPTS = new Set(['-name', '-iname', '-path', '-ipath', '-wholename', '-regex']);
const GREP_PATTERN_LEAD = new Set(['--include=', '--exclude=', '--exclude-dir=']);
function patternOperand(prog, wd, before) {
  if (/[$`]/.test(wd.value)) return false;
  const name = baseName(prog);
  if (name === 'find') return wd.shape === 'q' && Boolean(before) && !before.target && FIND_PATTERN_OPTS.has(before.value);
  if (name === 'grep') return wd.shape === 'uq' && GREP_PATTERN_LEAD.has(wd.lead) && wd.value.startsWith(wd.lead);
  return false;
}

// The words of one command (`ws`, after the program) that sit where the program reads TEXT, never a path: the pattern operand of
// grep, egrep, fgrep and rg (the first operand, when no -e / --regexp / -f / --file is given), the value of -e / --regexp, git's
// --grep, -S and -G values, and every operand of echo and printf. They go into `out`. When it is not sure, a word is a path.
function markText(prog, ws, out) {
  const name = baseName(prog);
  if (name === 'echo' || name === 'printf') {
    for (const w of ws) out.add(w);
    return;
  }
  if (name === 'git') {
    // only the subcommands whose --grep, -S and -G take a pattern or a string to look for; `git blame -S <revs-file>` reads a file
    const k = gitLead(ws).subPos - 1;
    if (!ws[k] || !['log', 'show', 'diff', 'whatchanged', 'rev-list'].includes(ws[k].value)) return;
    for (let i = k + 1; i < ws.length; i++) {
      const v = ws[i].value;
      if (v === '--') break; // the words after it are paths
      if (v === '--grep' || v === '-S' || v === '-G') {
        if (ws[i + 1] && ws[i + 1].value !== '--') out.add(ws[i + 1]);
        i++;
      } else if (v.startsWith('--grep=') || /^-[SG]./.test(v)) out.add(ws[i]);
    }
    return;
  }
  if (!['grep', 'egrep', 'fgrep', 'rg'].includes(name)) return;
  // Only option words whose value is known are accepted: a short bundle is walked like getopt does (a letter that takes a value
  // takes the rest of the bundle, or the next word), a long option must be an exact name of the lists below (or an abbreviation of
  // --regexp or --file that no other known name shares). An option this reader does not know may take the NEXT word as its value
  // (--exclude-from FILE), and then it cannot tell which word is the pattern: no word is text (all are paths).
  const rg = name === 'rg';
  const flags = rg ? 'iSsnNFwxvcloqHIuUazLhV' : 'EFGPiIvwxcLlonqsHhbTUuazZrRyV'; // letters that take no value
  const valued = rg ? 'efgtTrmABCMjEd' : 'efABCmdD'; // letters that take a value
  const numeric = rg ? 'ABCmMjd' : 'ABCm'; // the value of these is a number; another one is not read as valid
  const longFlags = rg
    ? ['hidden', 'no-ignore', 'files-with-matches', 'files-without-match', 'line-number', 'no-line-number', 'ignore-case', 'smart-case', 'fixed-strings', 'word-regexp', 'line-regexp', 'count', 'only-matching', 'quiet', 'no-follow', 'no-messages', 'heading', 'no-heading', 'with-filename', 'no-filename', 'text', 'invert-match', 'unrestricted', 'multiline', 'pcre2']
    : ['recursive', 'dereference-recursive', 'line-number', 'ignore-case', 'no-ignore-case', 'invert-match', 'word-regexp', 'line-regexp', 'count', 'files-with-matches', 'files-without-match', 'only-matching', 'quiet', 'silent', 'no-messages', 'with-filename', 'no-filename', 'null', 'text', 'extended-regexp', 'fixed-strings', 'basic-regexp', 'perl-regexp', 'byte-offset', 'initial-tab', 'unix-byte-offsets', 'null-data', 'binary', 'line-buffered'];
  // Long options in daily use that take a value, checked against grep --help (GNU grep 3.0) and rg --help (ripgrep 14.1.1) of this
  // machine: a value written with = is part of the word, a value written as the next word is skipped (it is no operand). grep's
  // --color and --colour take an OPTIONAL value, which can only be attached with =: written alone they are no-value flags.
  const valuedLong = rg
    ? ['color', 'max-count', 'context', 'after-context', 'before-context', 'glob', 'type', 'type-not', 'max-depth']
    : ['max-count', 'context', 'after-context', 'before-context', 'include', 'exclude', 'exclude-dir', 'binary-files'];
  const optionalLong = rg ? [] : ['color', 'colour'];
  // names that exist but that this reader does not accept as known: they only make an abbreviation ambiguous
  const others = rg ? ['regex-size-limit', 'replace', 'files', 'field-context-separator'] : ['devices', 'directories', 'exclude-from', 'group-separator', 'label', 'no-group-separator'];
  const names = [...longFlags, ...valuedLong, ...optionalLong, 'regexp', 'file', ...others];
  let patternGiven = false;
  let sure = true;
  let dashes = false;
  const operands = [];
  const text = [];
  for (let i = 0; i < ws.length; i++) {
    const v = ws[i].value;
    if (!dashes && v === '--') {
      dashes = true;
    } else if (!dashes && v.startsWith('--')) {
      const eq = v.includes('=');
      const nm = v.slice(2).split('=')[0];
      let full = null; // the long option the word is: an exact known name, or an unambiguous abbreviation of --regexp or --file
      if (longFlags.includes(nm) || valuedLong.includes(nm) || optionalLong.includes(nm) || nm === 'regexp' || nm === 'file') full = nm;
      else {
        const c = names.filter((n) => n.startsWith(nm));
        if (c.length === 1 && (c[0] === 'regexp' || c[0] === 'file')) full = c[0];
      }
      if (full === 'regexp') {
        patternGiven = true;
        if (eq) text.push(ws[i]);
        else if (ws[i + 1]) {
          text.push(ws[i + 1]);
          i++;
        }
      } else if (full === 'file') {
        patternGiven = true;
        if (!eq) i++; // the next word is a file: a path
      } else if (full === null) sure = false;
      else if (valuedLong.includes(full) && !eq) i++; // the next word is its value
    } else if (!dashes && v.startsWith('-') && v !== '-') {
      for (let j = 1; j < v.length; j++) {
        const ch = v[j];
        if (flags.includes(ch)) continue;
        if (!valued.includes(ch)) {
          sure = false;
          break;
        }
        const rest = v.slice(j + 1);
        if (numeric.includes(ch) && !/^\d*$/.test(rest)) sure = false;
        if (ch === 'e' || ch === 'f') patternGiven = true;
        if (!rest) {
          // the next word is the value: the pattern for e (text), a file for f, any other value is no operand
          if (ch === 'e' && ws[i + 1]) text.push(ws[i + 1]);
          i++;
        }
        break;
      }
    } else operands.push(ws[i]);
  }
  if (!patternGiven && operands.length) text.push(operands[0]);
  if (sure) for (const w of text) out.add(w);
}

// The switches that make a listed program walk through links (finding 5), and the ones that read the names of the files to work on
// from a file (wc --files0-from, and the same switch of sort and du, --files-from of tar and rsync): null or the deny text. `ws` are
// the words of one command after its program, redirect targets left out.
function linkReason(prog, ws) {
  const name = baseName(prog);
  const vals = ws.map((w) => w.value);
  if (name === 'grep') {
    const sw = vals.find((v) => hasFlag(v, 'R') || prefixOf(v, '--dereference-recursive', 5));
    if (sw !== undefined) return T_B11(sw, 'grep', 'grep -r');
  } else if (name === 'rg') {
    const sw = vals.find((v) => hasFlag(v, 'L') || v === '--follow');
    if (sw !== undefined) return T_B11(sw, 'rg', `rg without ${sw}`);
  } else if (name === 'ls') {
    const deref = vals.find((v) => hasFlag(v, 'L') || v === '--dereference');
    if (deref !== undefined && vals.some((v) => hasFlag(v, 'R') || prefixOf(v, '--recursive', 5))) return T_B11(deref, 'ls', 'ls -R');
  } else if (name === 'find') {
    const sw = vals.find((v) => v === '-L' || v === '-follow');
    if (sw !== undefined) return T_B11(sw, 'find', 'find -P');
    // -delete removes every match below the start directories (find . -delete empties .claude and .git too); -files0-from FILE is
    // find's own spelling (one dash, a separate value: find --help and a run of GNU find 4.11.0 on this machine; -files0-from=x
    // is an unknown predicate there, refused here as well)
    if (vals.includes('-delete')) return T_B14;
    const list = vals.find((v) => v.split('=')[0] === '-files0-from');
    if (list !== undefined) return T_B12(list);
  }
  // Every program: an option whose name is --files0-from or --files-from, or a prefix of one of them that is at least --files long
  // (getopt takes any unambiguous abbreviation: sort --files0, du --files0-f, rsync --files-fr). --files-with-matches and the like are
  // no such prefix. rg --files is a complete option (it lists the files rg would search), the one exception. wc, du and sort also with
  // the shorter abbreviations their parser takes (--f and longer, a prefix of --files0-from). tar -T names a file list as well: a T
  // anywhere in a short bundle (-T list, -Tlist, -cvTlist) and in the first word when it has no dash (tar cT list, tar cfT a.tar list).
  const short3 = name === 'wc' || name === 'du' || name === 'sort';
  const from = vals.find((v, i) => {
    const k = v.split('=')[0];
    if (k.length >= 7 && ('--files0-from'.startsWith(k) || '--files-from'.startsWith(k))) return !(name === 'rg' && v === '--files');
    if (short3 && prefixOf(k, '--files0-from', 3)) return true;
    if (name !== 'tar') return false;
    if (/^-[^-]/.test(v)) return v.slice(1).includes('T');
    return i === 0 && /^[A-Za-z]+$/.test(v) && v.includes('T');
  });
  if (from !== undefined) return T_B12(from);
  return null;
}

// Pathspecs of git commands that change the work tree (findings 2 and 3). A glob or pathspec magic, or a directory that holds .git,
// .claude or .mcp.json (read with a bounded walk, links not followed), or no path at all, is refused: git would reach what the
// word rules never see. Read-only commands, add and commit are not judged here.
const GIT_PLAIN = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'add', 'commit']);
const GIT_PATH_CMDS = new Set(['restore', 'rm', 'mv']);
// Judged by the path rule on every word that is not an option (a branch name is judged too, but counts as no path): the commands that
// change the work tree AND take pathspecs after a `--` (git <cmd> -h of git 2.56.1: add, rm, mv, restore, checkout, reset, clean, commit,
// stash push / save, worktree add <path>; add and commit are in GIT_PLAIN). Every other subcommand that is not plain is pathless
// whatever follows `--` (merge, cherry-pick, rebase, revert, pull, switch, branch, stash pop, sparse-checkout, lfs ...): a word after
// `--` there is a branch, a stash index or a name, not a path the command changes. The ones that change files or settings through
// content the command does not name are refused outright.
const GIT_JUDGED = new Set(['clean', 'stash', 'checkout', 'reset', 'worktree', 'mv', 'rm', 'restore']);
const GIT_REFUSED = new Set(['apply', 'am', 'update-index', 'read-tree', 'checkout-index', 'filter-branch', 'submodule', 'replace']);
const CONFIG_WRITE_OPTS = ['--add', '--unset', '--unset-all', '--replace-all', '--edit', '--rename-section', '--remove-section'];
const CONFIG_READ_OPTS = ['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--get-color', '--get-colorbool', '--list'];
const WALK_LIMIT = 3000;
const PROTECTED_NAMES = new Set(['.git', '.claude', '.mcp.json']);

// What a walk found, kept for the one judgment that is running (see check): a walk whose answer does not depend on the directory a
// command can run in is made once, not once per possible directory.
let walked = null;
const once = (key, walk) => {
  if (!walked) return walk();
  if (!walked.has(key)) walked.set(key, walk());
  return walked.get(key);
};

function holdsProtected(dir) {
  return once(`p|${dir}`, () => walkProtected(dir));
}
function walkProtected(dir) {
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

// True when the raw text of a line holds anything that runs at the same time as another command or that the shell expands first: a |
// or |& (not ||), an & that is no && and no redirect (&>, &>>, >&, <&), a coproc, <( or >(, $( or a backtick, and in PowerShell @( and a
// ( after the first word of a command; in PowerShell an & is left alone only in command-start position (a call operator). Quotes are
// skipped ('...' and "..."); a quote that is not closed cannot be classified and counts. Read on the text, not on the parsed groups:
// the groups lose the nesting, the quoting and what stands between two commands.
function lineConcurrent(text, powershell) {
  let first = true; // the next word starts a command
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += c === '"' && text[j] === '\\' ? 2 : 1;
      if (j >= text.length) return true;
      i = j;
      inWord = true;
      first = false;
      continue;
    }
    if (c === '|') {
      if (n === '|') {
        i++;
        first = true;
        inWord = false;
        continue;
      }
      return true;
    }
    if (c === '&') {
      if (n === '&') {
        i++;
        first = true;
        inWord = false;
        continue;
      }
      if (!powershell && (n === '>' || text[i - 1] === '>' || text[i - 1] === '<')) continue;
      if (powershell && first && n !== '>') continue; // the call operator
      return true;
    }
    if ((c === '<' || c === '>') && n === '(') return true;
    if (c === '$' && n === '(') return true;
    if (c === '`') return true;
    if (powershell && c === '@' && n === '(') return true;
    if (c === ';' || c === '\n' || c === '{') {
      first = true;
      inWord = false;
      continue;
    }
    if (c === '(') {
      if (powershell && !first) return true; // an argument expression
      first = true;
      inWord = false;
      continue;
    }
    if (c === ')' || c === '}') {
      first = false;
      inWord = false;
      continue;
    }
    if (/\s/.test(c)) {
      inWord = false;
      continue;
    }
    if (!inWord) {
      if (/^coproc(?![^\s;|&(){}<>])/.test(text.slice(i))) return true;
      inWord = true;
    }
    first = false;
  }
  return false;
}

// A directory git is started in other than the one the hook reports (git -C <dir>, or git after a followed change): git takes the first
// repository it finds from there upwards, and its config can name a program to run. True when git would not find the project's own
// repository from `dir`: it is no directory, a directory on the way up to the project root (the root itself not counted) holds an
// entry named .git, HEAD, commondir or gitdir (any letter case; stricter than git, which takes HEAD with objects and refs, or HEAD with
// commondir), or a directory cannot be read. Judged on the path as written and on the real path.
function otherRepo(dir, project) {
  return once(`r|${dir}`, () => {
    if (!uncFs && uncText(dir)) return true; // a network path is not looked up
    let real;
    let top = null;
    try {
      real = fs.realpathSync.native(dir);
    } catch {
      return true;
    }
    try {
      top = fs.realpathSync.native(project);
    } catch {
      /* the written project root stays the only stop */
    }
    const stops = [project, top].filter(Boolean);
    for (const start of [dir, real]) {
      let cur = start;
      for (let n = 0; ; n++) {
        if (stops.some((s) => lower(path.resolve(cur)) === lower(path.resolve(s)))) break;
        let names;
        try {
          if (!statLocal(cur).isDirectory()) return true;
          names = fs.readdirSync(cur).map((e) => e.toLowerCase());
        } catch {
          return true;
        }
        if (['.git', 'head', 'commondir', 'gitdir'].some((n) => names.includes(n))) return true;
        const up = path.dirname(cur);
        if (up === cur || n > 255) return true; // the project root was never reached
        cur = up;
      }
    }
    return false;
  });
}

// git config: true when the words write (a key and a value, --add, --unset, --edit, set, ...); a read (--get, --list, get, list, or a
// key alone) is false. `vals` are the words after the subcommand. Abbreviations of the long options count as written ones.
function configWrites(vals) {
  let dashes = false;
  let words = 0;
  let read = false;
  for (const v of vals) {
    if (!dashes && v === '--') {
      dashes = true;
      continue;
    }
    if (!dashes && v.startsWith('-')) {
      const k = v.split('=')[0];
      if (v.startsWith('--')) {
        if (CONFIG_WRITE_OPTS.some((x) => prefixOf(k, x, 4))) return true;
        if (CONFIG_READ_OPTS.some((x) => prefixOf(k, x, 4))) read = true;
      } else {
        if (hasFlag(v, 'e')) return true;
        if (hasFlag(v, 'l')) read = true;
      }
      continue;
    }
    words++;
    if (words === 1 && !dashes) {
      if (/^(?:set|unset|edit|rename-section|remove-section)$/.test(v)) return true;
      if (v === 'get' || v === 'list') read = true;
    }
  }
  return read ? false : words > 1;
}

// A path operand that exists on disk as a file: with a revision (restore -s <rev>, checkout <rev> -- <path>) a directory, a missing
// path or . can stand for a whole tree of the revision, which the disk does not show. A word outside the project is left to the word rules.
function fileOperand(word, cwd, roots) {
  const p = wordPath(word);
  if (p === null) return true;
  let vars;
  try {
    vars = readings(p, cwd);
  } catch {
    return false;
  }
  if (!within(vars, roots.write)) return true;
  return vars.every((v) => {
    try {
      return statLocal(v).isFile();
    } catch {
      return false;
    }
  });
}

// A path word that exists on disk as a file or a directory; when `creating`, one whose parent directory exists is enough. A word
// outside the writable roots is true here: the word rules refuse it with their own text.
function pathExists(word, cwd, roots, creating) {
  const p = wordPath(word);
  if (p === null) return true;
  let vars;
  try {
    vars = readings(p, cwd);
  } catch {
    return false;
  }
  if (!within(vars, roots.write)) return true;
  const there = (x) => {
    try {
      statLocal(x);
      return true;
    } catch {
      return false;
    }
  };
  const dirThere = (x) => {
    try {
      return statLocal(x).isDirectory();
    } catch {
      return false;
    }
  };
  return vars.every((v) => there(v) || (creating && v !== INVALID && dirThere(path.dirname(v))));
}

// The options git reads before the subcommand that this guard follows: --no-pager (once) and -C <dir> (any number, each relative to the
// one before; git takes the directory as the next word only). `subPos` is the place of the subcommand, `dirs` the words of the -C
// directories. Every other option in front of the subcommand (--git-dir, --work-tree, -c, ...) is taken for the subcommand and refused.
function gitLead(ws) {
  let k = 1;
  let pager = false;
  const dirs = [];
  for (;;) {
    const w = ws.find((x) => x.pos === k);
    if (!w) break;
    const next = ws.find((x) => x.pos === k + 1);
    if (w.value === '--no-pager' && !pager) {
      pager = true;
      k += 1;
    } else if (w.value === '-C' && next) {
      dirs.push(next);
      k += 2;
    } else break;
  }
  return { subPos: k, dirs };
}

function gitReason(ws, cwd, roots) {
  const first = ws.find((w) => w.pos === 1);
  if (!first) return null;
  const subPos = gitLead(ws).subPos;
  const sub = ws.find((w) => w.pos === subPos);
  if (!sub || GIT_PLAIN.has(sub.value)) return null;
  if (GIT_REFUSED.has(sub.value)) return T_B13(sub.value);
  if (sub.value === 'config') return configWrites(ws.filter((w) => w.pos > subPos).map((w) => w.value)) ? T_B13('config') : null;
  if (!GIT_JUDGED.has(sub.value)) return T_B10(`git ${sub.value}`);
  // stash: only push and save (or none: git stash -- <pathspec> is push) take pathspecs; worktree: only add creates a path
  const action = ws.find((w) => w.pos > subPos && !w.value.startsWith('-'));
  const beforeDashes = ws.findIndex((w) => w.value === '--');
  const actionWord = action && (beforeDashes < 0 || ws.indexOf(action) < beforeDashes) ? action.value : undefined;
  if (sub.value === 'stash' && actionWord !== undefined && actionWord !== 'push' && actionWord !== 'save') return T_B10(`git stash ${actionWord}`);
  if (sub.value === 'worktree' && actionWord !== 'add') return T_B10(`git worktree${actionWord ? ` ${actionWord}` : ''}`);
  const creating = sub.value === 'mv' || sub.value === 'worktree'; // the target may not exist yet
  const pathCmd = GIT_PATH_CMDS.has(sub.value);
  const restore = sub.value === 'restore';
  let dashes = false;
  let paths = 0;
  let skipNext = false; // the value of -s / --source
  let source = false;
  let revision = false; // checkout: a word before -- (a revision)
  const operands = []; // the words a revision is applied to
  for (const w of ws) {
    if (w.pos <= subPos) continue;
    const v = w.value;
    if (GLOB_CHARS.test(v)) return T_B10(v);
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (!dashes && v === '--') {
      dashes = true;
      continue;
    }
    if (!dashes && v.startsWith('-')) {
      const k = v.split('=')[0];
      if (prefixOf(k, '--pathspec-from-file', 6) || prefixOf(k, '--pathspec-file-nul', 6)) return T_B10(v);
      if (restore) {
        if (prefixOf(k, '--source', 4)) {
          source = true;
          skipNext = !v.includes('=');
        } else if (/^-[^-]/.test(v)) {
          // a short bundle read like git's parser: the letters are walked; s takes the rest of the bundle as its value (the next
          // word when nothing follows), so -WsHEAD~1 and -qsHEAD~1 name a revision; U (the only other short option of git restore
          // with a value, git restore -h) takes the rest too, so an s inside its value is no revision
          for (let i = 1; i < v.length; i++) {
            if (v[i] !== 's' && v[i] !== 'U') continue;
            if (v[i] === 's') source = true;
            skipNext = i === v.length - 1;
            break;
          }
        }
      }
      continue;
    }
    const counts = pathCmd || dashes;
    if (counts) paths++;
    if (v.startsWith(':')) return T_B10(v);
    if (dirReason(v, cwd, roots)) return T_B10(v);
    // a path the command changes must exist in the project (a missing word may be a branch, a stash index, or a directory that is
    // gone from the disk and held a protected name in the index); mv and worktree add create their target below an existing directory
    if (counts && !pathExists(v, cwd, roots, creating)) return wordReason(v, cwd, roots) || T_B10(v); // a protected name keeps its own text
    if (restore || (sub.value === 'checkout' && dashes)) operands.push(v);
    if (sub.value === 'checkout' && !dashes) revision = true;
  }
  if ((restore && source) || (sub.value === 'checkout' && revision && dashes)) {
    for (const v of operands) {
      if (fileOperand(v, cwd, roots)) continue;
      return wordReason(v, cwd, roots) || T_B10(v); // a protected path keeps its own text
    }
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
      st = statLocal(v);
    } catch {
      continue;
    }
    if (st.isDirectory() && holdsProtected(v)) return true;
  }
  return false;
}

// Programs that delete or move whole directories get the rule of git clean and git rm: an operand that is an existing directory that is
// the project, or holds or can reach .claude, .git or .mcp.json (dirReason), is refused with T-B10 on that word, for mv the source and
// the target alike. The words are judged the same way in bash and in PowerShell (the groups of the word machinery; the PowerShell
// parameters -Path:x and -Destination:x are read through candidates). A glob operand is not expanded, and the programs that write into a
// tree by merging (cp -r, rsync, tar -x, unzip into the project) are not covered: limits, not fixed here.
const DIR_CHANGERS = new Set(['rm', 'rmdir', 'mv', 'unlink', 'remove-item', 'del', 'erase', 'rd', 'ri', 'move-item', 'mi', 'move']);
function dirOperands(ws, cwd, roots) {
  let dashes = false;
  for (const w of ws) {
    const v = w.value;
    if (!dashes && v === '--') {
      dashes = true;
      continue;
    }
    for (const x of !dashes && v.startsWith('-') ? candidates(v) : [v]) if (x && dirReason(x, cwd, roots)) return T_B10(x);
  }
  return null;
}

// find -exec, -execdir, -ok and -okdir run a program on every match. The command-list rule does not see that program (cmd.segments
// does not peel find), so findInner hands the words from the program to the terminator (; or {} +) to the same function that judges a
// command written on its own (shellReason, one level deeper): the list, the word rules, git, links, text positions, and a find inside
// is judged again, down to FIND_DEPTH levels. {} stands for a path below the start directories: the inner command is judged once per
// start directory (none: .) with that directory in the place of {}, also where {} is a part of a larger word. -execdir and -okdir run
// in the directory of the match, where a relative word does not mean what it means here: a program that is not a reader names none.
// The {} operands of a program that is not one that only reads (FIND_READERS) are also below the start directories: when one of them
// holds .git, .claude or .mcp.json (dirReason, the rule of git clean), the command is refused (findReason). `ws` are the words after
// find; the start directories are the words before the first expression word (none: the current directory). A doubt is refused.
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const FIND_READERS = new Set(['cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'ls', 'file', 'stat', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'pdftotext', 'pdftoppm', 'echo', 'printf']);
const FIND_MATCH = 'GHORC-FIND-MATCH-GHORC'; // the word {} is read as while a command with a find action is judged
const FIND_DEPTH = 3;
// find's own options in front of the start directories, in any order: -H, -L, -P, -O<n> and -D <flags> (which takes a value); `k` is
// the index of the first start directory or expression, `h` says whether -H was among them
function findLead(vals) {
  let k = 0;
  let h = false;
  for (;;) {
    if (/^-[HLP]$/.test(vals[k])) {
      h = h || vals[k] === '-H';
      k++;
    } else if (/^-O\d?$/.test(vals[k])) k++;
    else if (vals[k] === '-D') k += 2;
    else break;
  }
  return { k, h };
}
function findStarts(vals) {
  const starts = [];
  for (let k = findLead(vals).k; k < vals.length; k++) {
    if (/^[-!(\\]/.test(vals[k])) break;
    starts.push(vals[k]);
  }
  return starts;
}
// A match below a start directory can be a symbolic link or a junction, and the link rules a word gets on its own never see it. So when
// the inner command holds {}, a bounded walk (lstat, links not followed, WALK_LIMIT directory reads) of every start directory must
// find no link whose real path is not inside the real path of that start directory (the start itself is resolved once, links followed:
// find enters a start that is a link when the word ends in / or /. and with -H). A start or a link that cannot be resolved, a directory that cannot be read and
// a walk past the limit refuse the same way (a doubt), for a reader too. A link made after the judgment is not seen.
function linksLeave(word, cwd) {
  const p = wordPath(word);
  if (p === null) return false; // never inside: the word rules refuse it with their own text
  const start = path.resolve(cwd, p);
  let real;
  let top;
  try {
    if (!statLocal(start).isDirectory()) return false; // follows a link: find enters a start that is a link (a trailing / or /. , -H)
    real = fs.realpathSync(start); // the walk is made at the real path, so a link in an earlier component is not walked as written
    top = canonAny(real, cwd);
  } catch {
    return true; // a start that cannot be resolved: a doubt
  }
  return once(`l|${real}`, () => linkWalk(real, top, cwd));
}
function linkWalk(real, top, cwd) {
  const stack = [real];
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
      const full = path.join(cur, e.name);
      if (e.isSymbolicLink()) {
        try {
          if (!inside(canonAny(fs.realpathSync(full), cwd), top)) return true;
        } catch {
          return true;
        }
      } else if (e.isDirectory()) stack.push(full);
    }
  }
  return false;
}
function findInner(ws, wtext, judge, depth, cwd) {
  const vals = ws.map((w) => w.value);
  const starts = findStarts(vals);
  const lead = findLead(vals); // find -H follows the links named as start directories; with {} it is refused like -L
  for (let i = 0; i < vals.length; i++) {
    if (!FIND_EXEC.has(vals[i])) continue;
    let end = i + 1;
    while (end < vals.length && vals[end] !== ';' && !(vals[end] === '+' && vals[end - 1] === FIND_MATCH)) end++;
    if (end === i + 1) return T_B4(`find ${vals[i]}`);
    const inner = wtext.slice(ws[i + 1].at, ws[end - 1].to);
    if (depth >= FIND_DEPTH) return T_B4(inner);
    if ((vals[i] === '-execdir' || vals[i] === '-okdir') && !FIND_READERS.has(baseName(vals[i + 1]))) {
      const rest = vals.slice(i + 2, end);
      if (baseName(vals[i + 1]) === 'git') {
        const sub = rest.findIndex((v) => !v.startsWith('-')); // the subcommand is no path
        if (sub >= 0) rest.splice(sub, 1);
      }
      const rel = rest.find((v) => !v.startsWith('-') && !v.includes(FIND_MATCH));
      if (rel !== undefined) return T_B10(rel);
    }
    if (inner.includes(FIND_MATCH) && lead.h) return T_B11('-H', 'find', 'find -P');
    for (const s of inner.includes(FIND_MATCH) ? (starts.length ? starts : ['.']) : [null]) {
      if (s !== null && !/^[\w./-]+$/.test(s)) return T_B10(s);
      if (s !== null && linksLeave(s, cwd)) return T_B10(s);
      const r = judge(s === null ? inner : inner.split(FIND_MATCH).join(s));
      if (r) return r;
    }
  }
  return null;
}
function findReason(ws, cwd, roots) {
  const vals = ws.map((w) => w.value);
  const inner = [];
  vals.forEach((v, i) => {
    if (FIND_EXEC.has(v)) inner.push(vals[i + 1]);
  });
  if (!inner.length || inner.every((p) => p !== undefined && FIND_READERS.has(baseName(p)))) return null;
  const starts = findStarts(vals);
  for (const s of starts.length ? starts : ['.']) if (dirReason(s, cwd, roots)) return T_B10(s);
  return null;
}

// ---- directory changes inside one command line -----------------------------------------------------------------------------
// A directory change does not outlive its call (the hook's cwd is the truth at the start of every line), so only the line itself is
// followed. Every command of the line gets the list of directories it can run in ("worlds": a directory, or null when the text cannot
// tell, and the pushd stack), and every word of it is judged against each of them with the same rules and texts. A doubt is a
// possible directory, never an allowance: a cd that can fail leaves the old directory in the list, a cd after || or | or & may not have
// run, a subshell keeps its change to itself in Bash (in PowerShell a ( ) group, a ( ) argument and a script block do not), and a change
// whose target is not one literal word makes the directory unknown, where every later command of that shell context is refused (T-B15)
// but a command that only prints text. The same for a changer in a loop body (the body and all that follows), and for a line that holds
// a changer together with something that can run a change out of sight (eval, trap, source, a function, Invoke-Expression ...).
const SH_CHANGERS = { cd: 'cd', pushd: 'push', popd: 'pop' };
// cd.. is the function Set-Location ..; cd\ and cd/ go to the root of the drive and cd~ to the home directory (a target the text does not tell)
const PS_CHANGERS = { 'set-location': 'cd', sl: 'cd', cd: 'cd', chdir: 'cd', 'push-location': 'push', pushd: 'push', 'pop-location': 'pop', popd: 'pop', 'cd..': 'cd', 'cd\\': 'cd', 'cd/': 'cd', 'cd~': 'cd' };
// words that run the next word as a command (a reserved word, builtin cd, command cd)
const LEAD_WORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', 'time', 'builtin', 'command']);
// what can run a directory change out of sight of this reader: with a changer in the line the directory is unknown for all of it
const DYNAMIC_SH = new Set(['eval', 'trap', 'shopt', 'source', '.', 'alias', 'function', 'mapfile', 'readarray', 'enable']);
const DYNAMIC_PS = new Set(['invoke-expression', 'iex', 'invoke-command', 'icm', 'start-job', '.', 'function', 'filter']);
// PowerShell commands that run a script block: a changer inside a { } behind one of them is out of sight
const BLOCK_PS = new Set(['foreach-object', 'foreach', '%', 'where-object', 'where', '?']);
const LOOPS_SH = new Set(['for', 'while', 'until', 'select']);
const LOOPS_PS = new Set(['for', 'foreach', 'while', 'do']);
// commands that print text (a redirect makes them write a file): allowed where the directory is unknown
const PRINTERS_SH = new Set(['echo', 'printf', 'true', 'false', ':', 'exit']);
const PRINTERS_PS = new Set(['write-output', 'write-host', 'echo', 'exit']);
const MAX_WORLDS = 16; // more possible directories than this are one unknown directory
const MAX_NEST = 64;
const OPS = /&&|\|\||\|&|;;|[|;&\n(){}]/g;
const relativeWord = (w, program) => {
  const p = wordPath(w);
  return p !== null && !path.isAbsolute(p) && (!program || /[\\/]/.test(p));
};

// The command a group runs, behind the words that run the next word as a command: { name, ws, neg, names, opaque, builtin }. `neg`: a !
// on the way (the status of what follows is turned around); `names`: every word on the way. After `command` only -p and -- are skipped,
// after `time` one -p and --, after `builtin` only --; `command -v` and `command -V` (any bundle with v or V) describe and run nothing:
// the command is `command` itself. Any other option word there: what runs cannot be told (`opaque`). The shell itself runs the word
// only when it is a reserved word (! time and the words of the control structures: unquoted, at the start of a command or behind ! and
// time, not behind command or builtin) or a builtin (command, builtin, cd ...: not written as a path): `builtin` is false for a path
// and for the program a quoted or `command`-ed `time` is, whose arguments are then no command of the shell.
// A Bash assignment word (x=1, A+=b, a[0]=c) in front of the command word: the command runs with it set, and a directory change behind
// it (x=1 cd src) moves the shell, so it is a changer whose result this reader does not place (`opaque`). Reserved words are not read
// behind it (x=1 time cd src runs a program named time).
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const RESERVED_WORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', 'time']);
function effectiveOf(g, powershell) {
  const nameOf = (x) => (powershell && /^cd(?:\.\.|[\\/~])$/i.test(x) ? x.toLowerCase() : baseName(x));
  const isPath = (x) => /[\\/]/.test(x) && !(powershell && /^cd[\\/]$/i.test(x));
  let ws = [{ value: g.prog, shape: g.progShape, lead: g.progLead }, ...g.ws];
  let name = '';
  let shape;
  let byPath = false;
  let atStart = true; // where the shell reads reserved words: not behind command or builtin or an assignment
  let neg = false;
  let opaque = false;
  const names = [];
  // the next word is the command word, behind the assignment words the shell skips there
  const take = () => {
    const reads = atStart && !powershell;
    while (reads && ws.length && ASSIGNMENT.test(ws[0].lead || '')) {
      ws = ws.slice(1);
      opaque = true;
      atStart = false;
    }
    if (!ws.length) return false;
    name = nameOf(ws[0].value);
    shape = ws[0].shape;
    byPath = isPath(ws[0].value);
    // Bash names are case-sensitive: CD, TIME, COMMAND or cd.exe are programs, never the builtin or the reserved word, so what runs is not placed
    if (!powershell && !byPath && ws[0].value !== name && (Object.prototype.hasOwnProperty.call(SH_CHANGERS, name) || LEAD_WORDS.has(name))) opaque = true;
    names.push(name);
    ws = ws.slice(1);
    return true;
  };
  if (!take()) return { name, ws, neg, names, opaque, builtin: false, byPath: false };
  for (let i = 0; i < 4 && !byPath && LEAD_WORDS.has(name); i++) {
    if (RESERVED_WORDS.has(name) && !(atStart && shape === 'u')) break;
    if (name === '!') neg = true;
    if (name === 'command' || name === 'time' || name === 'builtin') {
      let describes = false;
      let timed = false;
      let strange = false;
      while (ws.length && ws[0].value.startsWith('-') && ws[0].value !== '-') {
        const v = ws[0].value;
        ws = ws.slice(1);
        if (v === '--') break;
        if (name === 'command' && /^-[pvV]+$/.test(v)) describes = describes || /[vV]/.test(v);
        else if (name === 'time' && v === '-p' && !timed) timed = true;
        else strange = true;
      }
      opaque = opaque || strange;
      if (describes && !strange) return { name, ws, neg, names, opaque, builtin: true, byPath: false };
    }
    if (!ws.length) break;
    if (name === 'command' || name === 'builtin') atStart = false;
    if (!take()) break;
  }
  // PowerShell has none of these lead words (command runs Get-Command, time and builtin are not found): a changer behind one is no change
  // this reader can place
  if (powershell && names.length > 1) opaque = true;
  return { name, ws, neg, names, opaque, builtin: !byPath && !(RESERVED_WORDS.has(name) && !(atStart && shape === 'u')), byPath };
}

// { kind: 'cd' | 'push' | 'pop', name, ws, neg, text } when the command is a directory change (also behind a reserved word), else null.
// A word written as a path whose last component is a changer (./cd, /usr/bin/cd, a module-qualified PowerShell cmdlet) is a change whose
// target this reader does not place (`opaque`): the shell may run a program or the cmdlet, so it is never read as no change.
function changerOf(g, powershell, cdpath) {
  const table = powershell ? PS_CHANGERS : SH_CHANGERS;
  const e = effectiveOf(g, powershell);
  if (!(e.builtin || e.byPath) || !Object.prototype.hasOwnProperty.call(table, e.name)) return null;
  const text = [g.prog, ...g.ws.map((w) => w.value)].join(' ');
  return { kind: table[e.name], name: e.name, ws: e.ws, neg: e.neg, opaque: e.opaque || e.byPath, cdpath: Boolean(cdpath), text: text.length > 60 ? `${text.slice(0, 60)}...` : text };
}

// The one literal target of cd or pushd, { value, physical, maybe }, or null when the text does not tell: no operand, more than one,
// `-`, ~, a glob, an option this reader does not know, a PowerShell provider path or a bare drive, a pushd stack position (+1, -1), and
// with CDPATH set in the environment or named anywhere in the line (Bash) a name that is not spelled from / ./ ../ or a drive. A file descriptor number of a redirect is no operand;
// PowerShell -ErrorAction <value>, -Verbose and -Debug change nothing; -WhatIf and -Confirm mean the change may not run (`maybe`).
function changeTarget(ch, powershell) {
  if (ch.opaque || (powershell && (ch.name === 'cd\\' || ch.name === 'cd/' || ch.name === 'cd~'))) return null;
  const operands = ch.name === 'cd..' ? ['..'] : [];
  let physical = false;
  let dashes = false;
  let maybe = false;
  const vals = ch.ws.filter((w) => !w.fd).map((w) => w.value);
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    if (powershell) {
      if (/^-path$/i.test(v) && i + 1 < vals.length) operands.push(vals[++i]);
      else if (/^-path:./i.test(v)) operands.push(v.slice(v.indexOf(':') + 1));
      else if (/^-passthru$/i.test(v)) continue;
      else if (/^-(?:verbose|debug|vb|db)$/i.test(v) || /^-(?:erroraction|ea):./i.test(v)) continue;
      else if (/^-(?:erroraction|ea)$/i.test(v)) {
        if (i + 1 >= vals.length) return null;
        i++;
      } else if (/^-(?:whatif|confirm|wi|cf)$/i.test(v)) maybe = true;
      else if (v.startsWith('-') && v !== '-') return null;
      else operands.push(v);
    } else if (!dashes && v === '--') dashes = true;
    else if (!dashes && /^-[LPe@]+$/.test(v)) physical = physical || v.includes('P');
    else if (!dashes && v.startsWith('-') && v !== '-') return null;
    else operands.push(v);
  }
  if (operands.length !== 1) return null;
  const t = operands[0];
  if (t === '' || t === '-' || t === '+' || t.startsWith('~') || GLOB_CHARS.test(t)) return null;
  if (ch.kind === 'push' && /^[+-]\d+$/.test(t)) return null;
  if (powershell && (PS_PROVIDER.test(t) || PS_DRIVE.test(t) || /^[^\\/:\s]+:$/.test(t))) return null;
  // CDPATH: the shell looks the name up in the CDPATH directories first, so it can land in a directory the text does not spell
  if (!powershell && (ch.cdpath || process.env.CDPATH) && !/^(?:\.{1,2}$|\.{1,2}\/|\/|\\|[A-Za-z]:)/.test(t)) return null;
  return { value: t, physical, maybe };
}

const worldKey = (w) => `${w.dir === null ? '?' : lower(w.dir)}|${w.stack === null ? '?' : w.stack.map(lower).join('|')}`;
function unite(...lists) {
  const seen = new Map();
  for (const l of lists) for (const w of l) if (!seen.has(worldKey(w))) seen.set(worldKey(w), w);
  const out = [...seen.values()];
  if (out.length <= MAX_WORLDS) return out;
  const first = out.find((w) => w.dir === null);
  return [{ dir: null, stack: null, why: first ? first.why : 'a series of directory changes with more than 16 possible results' }];
}

// The worlds after a directory change, from the worlds before it: { ok: where it succeeded, fail: where it failed and left the
// directory as it was }. A cd or pushd can always fail; a popd that takes a directory off a stack that is known cannot, and on a stack
// that is known to be empty it leaves the directory (Bash: it fails; PowerShell: it succeeds). A change with a literal absolute target
// tells the directory again where it was unknown (the failed change leaves it unknown); -WhatIf and -Confirm may not run the change,
// and a literal target that is no directory now (a profile cd, cdable_vars, a failure) leaves the directory it was as a possibility too.
function changeWorlds(ch, W, powershell) {
  const out = [];
  const isDirectory = (d) => {
    try {
      return statLocal(d).isDirectory();
    } catch {
      return false;
    }
  };
  const target = ch.kind === 'pop' ? null : changeTarget(ch, powershell);
  const bare = ch.kind === 'pop' && !ch.opaque && ch.ws.filter((x) => !x.fd).every((x) => powershell && /^-passthru$/i.test(x.value));
  const fail = [];
  for (const w of W) {
    const unknown = { dir: null, stack: null, why: ch.text };
    const popped = ch.kind === 'pop' && bare && w.dir !== null && w.stack && w.stack.length > 0;
    const emptied = ch.kind === 'pop' && bare && w.dir !== null && w.stack !== null && w.stack.length === 0;
    if (!popped) fail.push(w);
    if (emptied) {
      if (powershell) out.push(w);
      continue;
    }
    const p = target === null ? null : wordPath(target.value);
    if (w.dir === null) {
      if (p === null || !path.isAbsolute(p)) {
        out.push(w);
        continue;
      }
      out.push({ dir: path.resolve(p), stack: w.stack });
      if (!isDirectory(path.resolve(p))) out.push(w);
      if (target.physical || hasDotDot(p)) {
        const real = physicalCanon(p, path.parse(p).root);
        out.push(real === INVALID ? unknown : { dir: real, stack: w.stack });
      }
    } else if (ch.kind === 'pop') {
      out.push(popped ? { dir: w.stack[0], stack: w.stack.slice(1) } : unknown);
    } else {
      if (p === null) {
        out.push(unknown);
        continue;
      }
      const stack = ch.kind === 'push' ? (w.stack === null ? null : [w.dir, ...w.stack]) : w.stack;
      out.push({ dir: path.resolve(w.dir, p), stack });
      if (!isDirectory(path.resolve(w.dir, p))) out.push(w); // not there now: a profile cd, cdable_vars or a failure may leave the directory as it was
      // `..` after a link and cd -P: the shell may be in the real directory, which is not the one the text spells
      if (target.physical || hasDotDot(p)) {
        const real = physicalCanon(p, w.dir);
        out.push(real === INVALID ? unknown : { dir: real, stack });
      }
    }
    if (target && target.maybe) out.push(w);
  }
  return { ok: unite(out), fail };
}

// The directories every command of the line can run in: groups[i] gets a list of worlds. The line is read as the shell reads it
// (`sep` of a group holds the operators in front of its first word): lists joined by ; and line breaks, & (the list runs in a subshell),
// && and || (skipped commands pass their status on), | (Bash: every part is a subshell), ( ) (Bash: a subshell), { } (the same shell).
function walkDirs(groups, powershell, cwd) {
  const dirsFor = groups.map(() => []);
  // a line that names CDPATH (an assignment, export, declare, read, printf -v) may set it before a cd: as if it were set in the environment
  const cdpath = !powershell && groups.some((g) => [g.prog, ...g.ws.map((w) => w.value)].some((v) => v.includes('CDPATH')));
  const toks = [];
  groups.forEach((g, i) => {
    for (const m of (g.sep || '').matchAll(OPS)) toks.push(m[0]);
    toks.push(i);
  });
  let pos = 0;
  let last = -1; // the last command seen
  let nest = 0;
  const peek = () => toks[pos];
  function apply(i, W) {
    const here = W.length ? W : [{ dir: cwd, stack: [] }]; // no way to get here (the other branch of a popd that cannot fail): judged where the line started
    dirsFor[i] = unite(dirsFor[i], here);
    const ch = changerOf(groups[i], powershell, cdpath);
    if (!ch) return { ok: here, fail: here };
    const r = changeWorlds(ch, here, powershell);
    if (!ch.neg) return r;
    const both = unite(r.ok, r.fail); // a ! turns the status around: what follows && runs where the change failed, what follows || where it worked
    return { ok: both, fail: both };
  }
  function command(i, W) {
    last = i;
    return apply(i, W);
  }
  function unit(W) {
    const t = peek();
    if (typeof t === 'number') {
      pos++;
      let r = command(t, W);
      let cur = W;
      while (peek() === '(') {
        // a ( straight after a command: Bash reads a process substitution or a function body, a subshell whose changes stay inside;
        // PowerShell runs an argument or a subexpression in the same session, before the command: a change inside reaches the command
        pos++;
        if (++nest > MAX_NEST) throw new Error('the command nests parentheses or braces too deeply to judge');
        const inner = seq(cur, true);
        if (powershell) cur = unite(cur, inner);
        nest--;
        if (peek() === ')') pos++;
      }
      if (powershell && cur !== W) r = apply(t, cur);
      return r;
    }
    pos++;
    if (t === '(' || t === '{') {
      if (++nest > MAX_NEST) throw new Error('the command nests parentheses or braces too deeply to judge');
      const inner = seq(W, true);
      nest--;
      if (peek() === ')' || peek() === '}') pos++;
      return t === '(' && !powershell ? { ok: W, fail: W } : { ok: inner, fail: unite(inner, W) };
    }
    return { ok: W, fail: W }; // an operator with no command in front of it
  }
  function pipeline(W) {
    const first = last + 1;
    const r = unit(W);
    if (peek() !== '|' && peek() !== '|&') return r;
    if (!powershell) {
      while (peek() === '|' || peek() === '|&') {
        pos++;
        unit(W);
      }
      return { ok: W, fail: W };
    }
    // PowerShell runs the parts of a pipeline in one session, so a change may reach any part: all parts are judged in all directories
    let cur = unite(r.ok, r.fail);
    let all = unite(W, cur);
    while (peek() === '|' || peek() === '|&') {
      pos++;
      const r2 = unit(cur);
      cur = unite(r2.ok, r2.fail);
      all = unite(all, cur);
    }
    for (let i = first; i <= last; i++) dirsFor[i] = unite(dirsFor[i], all);
    return { ok: cur, fail: cur };
  }
  function list(W) {
    let r = pipeline(W);
    let S = r.ok;
    let F = r.fail;
    for (;;) {
      const t = peek();
      if (t === '&&') {
        pos++;
        r = pipeline(S);
        S = r.ok;
        F = unite(F, r.fail);
      } else if (t === '||') {
        pos++;
        r = pipeline(F);
        S = unite(S, r.ok);
        F = r.fail;
      } else break;
    }
    return unite(S, F);
  }
  function seq(W, nested) {
    let cur = W;
    for (;;) {
      const t = peek();
      if (t === undefined) break;
      if (t === ';' || t === ';;' || t === '\n' || t === '&') pos++;
      else if (t === ')' || t === '}') {
        if (nested) break;
        pos++; // a closer with no opener: ignored, so what came before it still reaches what follows
      } else {
        const after = list(cur);
        if (peek() === '&') cur = unite(cur, after); // a command in the background runs in a subshell: its change may not have happened
        else cur = after;
      }
    }
    return cur;
  }
  seq([{ dir: cwd, stack: [] }], false);
  // What the walk cannot follow: the directory is unknown from there on (T-B15 for the commands that come after).
  const changers = groups.map((g) => changerOf(g, powershell));
  const firstChanger = changers.find(Boolean);
  if (!firstChanger) return dirsFor;
  const unknownFrom = (from, why) => {
    for (let i = Math.max(from, 0); i < groups.length; i++) dirsFor[i] = unite(dirsFor[i], [{ dir: null, stack: null, why }]);
  };
  const effs = groups.map((g) => effectiveOf(g, powershell));
  // a changer together with a command that can run one out of sight (eval, trap, shopt, source, a function, Invoke-Expression, ...)
  const dynamic = powershell ? DYNAMIC_PS : DYNAMIC_SH;
  const depthAt = []; // PowerShell: the depth of { } at each command
  let depth = 0;
  groups.forEach((g, i) => {
    for (const c of g.sep || '') depth = c === '{' ? depth + 1 : c === '}' ? Math.max(depth - 1, 0) : depth;
    depthAt[i] = depth;
  });
  const hidden = groups.braceWord || groups.some((g, i) => effs[i].names.some((n) => dynamic.has(n)) || (g.sep || '').includes('()') || (powershell && effs[i].names.some((n) => BLOCK_PS.has(n)) && changers.some((c, j) => c && j > i && depthAt[j] > depthAt[i])));
  if (hidden) {
    unknownFrom(0, firstChanger.text);
    return dirsFor;
  }
  // a changer inside the body of a loop: the body repeats it, so the directory is unknown for the body and for all that follows
  const loops = powershell ? LOOPS_PS : LOOPS_SH;
  const open = [];
  groups.forEach((g, i) => {
    if (effs[i].names.some((n) => loops.has(n))) open.push(i);
    if (!powershell) {
      if (effs[i].name === 'done' && open.length) {
        const from = open.pop();
        const ch = changers.slice(from, i + 1).find(Boolean);
        if (ch) unknownFrom(from + 1, ch.text);
      }
      return;
    }
  });
  if (!powershell) {
    for (const from of open) {
      const ch = changers.slice(from).find(Boolean); // a loop that is not closed runs to the end of the line
      if (ch) unknownFrom(from + 1, ch.text);
    }
  } else {
    // the body of a PowerShell loop is the next { } block; a loop with no block runs to the end of the line
    for (const from of open) {
      let b = from + 1;
      while (b < groups.length && !(groups[b].sep || '').includes('{')) b++;
      let end = groups.length - 1;
      if (b < groups.length) {
        let d = depthAt[from];
        let opened = false;
        for (let k = b; k < groups.length; k++) {
          const sep = k === b ? (groups[k].sep || '').slice((groups[k].sep || '').indexOf('{')) : groups[k].sep || '';
          for (const c of sep) d = c === '{' ? d + 1 : c === '}' ? d - 1 : d;
          opened = opened || d > depthAt[from];
          if (opened && d <= depthAt[from]) {
            end = k - 1;
            break;
          }
        }
      }
      const ch = changers.slice(from, end + 1).find(Boolean);
      if (ch) unknownFrom(from + 1, ch.text);
    }
  }
  return dirsFor;
}

// null, or the deny text. A bash command with a find action (-exec, -execdir, -ok, -okdir) is read with {} as one plain word
// (FIND_MATCH), which the texts give back as {}; the inner commands of the action come back through here with `depth` + 1.
// `mode` is { plain, tracked }: plain judges every word from the directory the hook reports (no directory walk, a git -C directory is
// one more word); the pass sets tracked when the line holds a directory change or git -C that the walk followed.
function shellReason(command, powershell, roots, commands, cwd, depth = 0, mode = { plain: false, tracked: false }) {
  const text = String(command);
  const find = !powershell && depth === 0 && /-(?:exec|execdir|ok|okdir)(?![\w-])/.test(text);
  const r = shellWords(find ? text.split('{}').join(FIND_MATCH) : text, powershell, roots, commands, cwd, depth, mode);
  return find && r ? r.split(FIND_MATCH).join('{}') : r;
}

// A line that holds a listed directory change or a git -C is allowed only when two independent passes over it allow it: the pass that
// follows the changes (tracked directories, T-B15 for an unknown one), and the pass that judges every word from the directory the hook
// reports, as a line with no change is judged (a git -C <dir> is not refused there; <dir> is one more word and the rest of the git
// command is judged as git <subcommand> ... would be). Where the tracked directory differs from the real one, the second pass still
// judges every word from the real one, so nothing is allowed that a line without the change would not be. Shown when both refuse: the
// text of the tracked pass when it is T-B15, otherwise the text of the plain pass. A line with no change is judged once.
const TRACKED_UNKNOWN = /^isolation\.subagents: the command changes directory with ".*" and the directory it ends in cannot be told from the text/;

// A comment runs to the end of its line, so a quote in it opens nothing, but the quote scan of the words reads it as an opening quote
// that holds the next line (`ls #'` + line break + `cat ../x #'`). The parser is not taught comments: a line is refused (T_B16) when the
// FIRST # outside quotes that starts a word (Bash: the start, a blank, or one of ; & | ( ) { } < > and a backtick; PowerShell: every
// unquoted #, and <# for a block comment, whose rest of the text counts) has a ', a " or a backtick after it on its line. A comment with
// none cannot change the quote state and the scan goes on after the line break. Where the scan cannot tell what is quoted (a $' or $"
// string, a PowerShell here-string, a here-document operator the reader did not take, in a text that holds a #) the line is refused.
// In PowerShell an unquoted --% anywhere (whatever stands before or after it: --%,' and --%; and a--%b count) makes the rest of its
// line plain text, so a quote after it opens nothing for PowerShell and a string for the scan: that line is refused (T_B17), in the
// same scan, so neither the comment rule nor this one can hide the other.
// PowerShell reads U+2013, U+2014 and U+2015 as a hyphen, so any two of the four dashes followed by % is the token.
const DASHES = `-${String.fromCharCode(0x2013)}-${String.fromCharCode(0x2015)}`;
const STOP_DASH = new RegExp(`^[${DASHES}]$`);
const STOP_TOKEN = new RegExp(`[${DASHES}]{2}%`);
const COMMENT_START = /[\s;&|(){}<>`]/;
function commentReason(command, powershell) {
  const text = String(command).replace(LINE_BREAKS, '\n');
  const s = powershell ? text : heredocs(text).words;
  const noParse = powershell && STOP_TOKEN.test(s); // the stop-parsing token: the rest of its line is plain text to PowerShell (T_B17)
  if (!noParse && !s.includes('#')) return null;
  if (powershell ? /@['"]/.test(s) : /\$['"]/.test(s)) return noParse ? T_B17 : T_B16;
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === (powershell ? '`' : '\\') && quote === '"') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (noParse && STOP_DASH.test(c) && STOP_DASH.test(s[i + 1] || '') && s[i + 2] === '%') return T_B17;
    if (c === (powershell ? '`' : '\\')) {
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (!powershell && c === '<' && s[i + 1] === '<') {
      if (s[i + 2] !== '<' && !readHeredocs(text).all.size) return T_B16; // a here-document the reader did not take: its body is unread
      i += 2;
      continue;
    }
    if (powershell && c === '<' && s[i + 1] === '#') {
      if (/['"`]/.test(s.slice(i + 2))) return T_B16;
      const end = s.indexOf('#>', i + 2);
      i = end < 0 ? s.length : end + 1;
      continue;
    }
    if (c !== '#' || !(powershell || i === 0 || COMMENT_START.test(s[i - 1]))) continue;
    const e = s.indexOf('\n', i);
    const stop = e < 0 ? s.length : e;
    if (/['"`]/.test(s.slice(i, stop))) return T_B16;
    i = stop;
  }
  return null;
}

function lineReason(command, powershell, roots, commands, cwd, untracked) {
  const comment = commentReason(command, powershell);
  if (comment) return comment;
  if (untracked) return shellReason(command, powershell, roots, commands, cwd, 0, { plain: true, tracked: false, home: cwd });
  const mode = { plain: false, tracked: false, home: cwd };
  const followed = shellReason(command, powershell, roots, commands, cwd, 0, mode);
  if (!mode.tracked || (followed && TRACKED_UNKNOWN.test(followed))) return followed;
  return shellReason(command, powershell, roots, commands, cwd, 0, { plain: true, tracked: false, home: cwd }) || followed;
}

// null, or the deny text: expansion, the working directory, the command list, then the words.
function shellWords(command, powershell, roots, commands, cwd, depth, mode) {
  const plain = mode.plain;
  const home = mode.home === undefined ? cwd : mode.home; // the directory the hook reports (cwd is the tracked one in a find -exec command)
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
  const wtext = docs.words.replace(FD_REDIRECT, ' ');
  const { words, bs, bareRedirect, braceWord } = buildWords(wtext, powershell);
  if (bs) return T_B5;
  if (bareRedirect) return T_B6('a redirect without a target', roots.project);
  // the words of each command: the switches that follow links, the pathspecs of git commands
  const groups = [];
  groups.braceWord = braceWord;
  for (const w of words) {
    if (w.start) groups.push({ prog: w.prog, progShape: w.shape, progLead: w.lead, ws: [], sep: w.sep, lead: null });
    w.gi = groups.length - 1; // the command the word belongs to (-1: a redirect in front of the first command)
    if (!w.target && !w.start && groups.length) groups[groups.length - 1].ws.push(w);
  }
  for (const g of groups) if (g.prog === 'git') g.lead = gitLead(g.ws);
  // the directories each command can run in (directory changes inside the line), every word is judged against each of them. A line
  // with no directory changer and no git -C is judged where it started, as it always was: no walk.
  const dirsFor = !plain && groups.some((g) => changerOf(g, powershell) || (g.lead && g.lead.dirs.length)) ? walkDirs(groups, powershell, cwd) : null;
  if (dirsFor) mode.tracked = true;
  const worldsOf = (gi) => {
    const seen = new Set();
    return (gi >= 0 && dirsFor && dirsFor[gi].length ? dirsFor[gi] : [{ dir: cwd, stack: [] }]).filter((x) => {
      const k = x.dir === null ? '?' : lower(x.dir);
      return seen.has(k) ? false : seen.add(k);
    });
  };
  // git -C <dir> (each relative to the one before): the directories the words of the command are resolved against
  const chainDirs = (dir, dirWords) => {
    let cur = [dir];
    for (const d of dirWords) {
      const p = wordPath(d.value);
      const next = [];
      for (const b of cur) {
        next.push(path.resolve(b, p));
        if (hasDotDot(p)) next.push(physicalCanon(p, b));
      }
      cur = [...new Set(next)].filter((x) => x !== INVALID);
    }
    return cur;
  };
  const baseDirs = (wd, dir) => {
    const g = wd.gi >= 0 ? groups[wd.gi] : null;
    // the program name is no path inside the -C directory; a redirect target and an input word belong to the shell, which opens them
    // in the directory it is in, never in the one git is told to work in
    if (plain || wd.start || wd.target || wd.input || !g || !g.lead || !g.lead.dirs.length) return [dir];
    const j = g.lead.dirs.indexOf(wd); // a -C directory is relative to the -C directories in front of it, every other word to all of them
    return chainDirs(dir, j < 0 ? g.lead.dirs : g.lead.dirs.slice(0, j));
  };
  // anything in the line that runs beside or before a git command that starts in another directory (see lineConcurrent): it could
  // create a repository while git starts, so the whole line is refused, wherever it stands
  let concurrentLine = null;
  const concurrent = () => (concurrentLine === null ? (concurrentLine = lineConcurrent(wtext, powershell)) : concurrentLine);
  const redirected = new Set(); // the commands with a redirect target or an input word
  for (const w of words) if ((w.target || w.input) && w.gi >= 0) redirected.add(w.gi);
  const printer = (g, gi) => (powershell ? PRINTERS_PS : PRINTERS_SH).has(effectiveOf(g, powershell).name) && !redirected.has(gi);
  const textWords = new Set(); // the words in a position that holds text and never a path
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    const isFind = g.prog !== 'git' && baseName(g.prog) === 'find';
    const list = worldsOf(gi);
    const lost = list.find((x) => x.dir === null);
    const sub = g.lead ? g.ws.find((x) => x.pos === g.lead.subPos) : null;
    const gitText = `git${sub ? ` ${sub.value}` : ''}`;
    // a -C directory that is not one literal word: the directory the command works in is unknown
    for (const d of g.lead && !plain ? g.lead.dirs : []) {
      if (d.value === '' || d.value.startsWith('~') || GLOB_CHARS.test(d.value) || wordPath(d.value) === null) return T_B15(`git -C ${d.value}`, gitText);
    }
    if (lost) {
      // after a directory change that cannot be read from the text: every command works in the directory it is started in, so none
      // runs, but one that prints text and has no redirect, and a change to a literal absolute directory (the word rules judge it)
      const ch = changerOf(g, powershell);
      const target = ch && ch.kind !== 'pop' ? changeTarget(ch, powershell) : null;
      const absolute = target !== null && path.isAbsolute(wordPath(target.value) || '');
      if (!absolute && !printer(g, gi)) return T_B15(lost.why, g.prog === 'git' ? gitText : LEAD_WORDS.has(baseName(g.prog)) ? effectiveOf(g, powershell).name : g.prog);
    }
    const dotdot = powershell && /^cd\.\.$/i.test(g.prog); // cd.. is Set-Location .., a target the text does not spell as a word
    for (const x of list) {
      for (const dir of x.dir === null ? [cwd] : g.lead && !plain ? chainDirs(x.dir, g.lead.dirs) : [x.dir]) {
        if (dotdot) {
          const r0 = wordReason('..', dir, roots);
          if (r0) return r0;
        }
        // git started in another directory than the hook's (-C, or after a change) must find no repository but the project's own, and
        // no other command may have run before it in the line (it could have made one)
        if (g.prog === 'git' && lower(path.resolve(dir)) !== lower(path.resolve(home)) && (depth > 0 || groups.slice(0, gi).some((h) => !changerOf(h, powershell)) || concurrent() || otherRepo(dir, roots.project))) {
          return T_B10(g.lead && g.lead.dirs.length ? g.lead.dirs[g.lead.dirs.length - 1].value : dir);
        }
        const r = g.prog === 'git' ? gitReason(g.ws, dir, roots) : linkReason(g.prog, g.ws) || (isFind ? findInner(g.ws, wtext, (t) => shellReason(t, powershell, roots, commands, dir, depth + 1, mode), depth, dir) || findReason(g.ws, dir, roots) : null) || (DIR_CHANGERS.has(baseName(g.prog)) ? dirOperands(g.ws, dir, roots) : null);
        if (r) return r;
      }
    }
    markText(g.prog, g.ws, textWords);
  }
  // one word judged against every directory its command can run in; where the directory is unknown a word that is resolved against
  // it (a relative path, not a program name, not a position that holds text) is refused; a command that only prints text is not
  // resolved against anything (the first loop refused the others already)
  const judgeAt = (wd, w, judge) => {
    const abs = wordPath(w);
    if (abs !== null && path.isAbsolute(abs)) return judge(w, cwd); // an absolute word means the same from every directory: judged once
    for (const x of worldsOf(wd.gi)) {
      if (x.dir === null) {
        if (relativeWord(w, wd.start) && !textWords.has(wd) && !(wd.gi >= 0 && printer(groups[wd.gi], wd.gi))) return T_B15(x.why, w);
        const r = judge(w, cwd);
        if (r) return r;
        continue;
      }
      for (const b of baseDirs(wd, x.dir)) {
        const r = judge(w, b);
        if (r) return r;
      }
    }
    return null;
  };
  let commit = false; // the command is `git commit`
  let subPos = 1; // the place of the git subcommand: 2 after --no-pager, 3 after -C <dir>
  let prev = null;
  let prevText = false;
  for (const wd of words) {
    const { value, target, prog, start, pos } = wd;
    if (start) {
      commit = false;
      subPos = prog === 'git' && wd.gi >= 0 ? groups[wd.gi].lead.subPos : 1;
    } else if (!target) {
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
    const pattern = !start && !target && patternOperand(prog, wd, prev);
    prev = { value, target };
    prevText = text;
    if (target) {
      const r = judgeAt(wd, value, (w, base) => targetReason(w, base, roots));
      if (r) return r;
    }
    if (text || pattern) continue;
    const isText = WIN && textWords.has(wd);
    for (const w of value ? candidates(value) : []) {
      if (powershell && (PS_PROVIDER.test(w) || (prog !== 'git' && prog !== 'hc' && PS_DRIVE.test(w)))) return T_B6(w, roots.project);
      // one letter, a colon and white space is text ("a: b"), not a drive, in a position that holds text; anywhere else it is a
      // drive-relative path
      const r = judgeAt(wd, w, (x, base) => wordReason(isText ? x.replace(/^([A-Za-z]):(?=\s)/, '$1_') : x, base, roots));
      if (r) return r;
    }
  }
  return null;
}

// ---- entry points ---------------------------------------------------------------------------------------------------

// null (allowed) or the deny text. Throws on an internal error: guard() turns that into a deny.
// opts.untracked (the tests only, the hook never passes it): judge a shell line with no directory tracking, every word from the
// directory the hook reports.
function check(input, cfg, roots, opts = {}) {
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
    walked = new Map(); // the walks of this one judgment (a line judged in several directories walks the same tree once)
    try {
      return lineReason(ti.command, tool === 'PowerShell', roots, commandList(cfg), cwd, opts.untracked === true);
    } finally {
      walked = null;
    }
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

module.exports = { guard, guardWatched, plan, judge, check, rootsOf, shellReason, canonAny, inside, commandList, profiled, profileText, heredocs, CONFINED_TOOLS, CONSULT_MCP };
