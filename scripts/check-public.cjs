#!/usr/bin/env node
'use strict';
// The ghorc leak guard: blocks a push to a public remote when the pushed text matches the owner's private denylist, and
// (with --ci) checks the tracked files for the shapes of personal data without any secret. ONE self-contained file on
// purpose: --install-hook copies it into .git/, so it must not require anything from ./lib. Node standard library only.
// It makes no network call of its own: it reads local refs, local objects and local files. In a partial clone git itself may
// download the objects a scan needs.
// Exit codes: 0 clean, 1 finding, 2 the guard cannot run (fail closed).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const EXIT_OK = 0;
const EXIT_FOUND = 1;
const EXIT_CANNOT = 2;
const HOOK_MARK = '# ghorc check-public hook';
const COPY_NAME = 'ghorc-check-public.cjs';
// File names that never belong in a public repository; matched by base name, case-sensitive. The two shipped templates
// are the only places where such a file is meant to be tracked (exact paths).
const PER_USER_FILES = new Set(['ghorc-profile.md', 'STATE.md', 'HANDOFF.md', 'STATE-lessons.md']);
const PER_USER_DIRS = ['ghorc-tickets'];
const PER_USER_EXEMPT = new Set(['templates/STATE.md', 'templates/HANDOFF.md']);
const GIT_MAX_BUFFER = 1024 * 1024 * 1024;
const ZERO = /^0+$/;
// User settings that change what git prints (merge diffs, signatures, relative paths, encodings, prefixes, colour) are
// overridden for every call, so that the parser sees one fixed format.
const GIT_BASE = [
  '-c', 'core.quotepath=off', '-c', 'log.diffMerges=separate', '-c', 'log.showSignature=false', '-c', 'diff.relative=false',
  '-c', 'i18n.logOutputEncoding=UTF-8', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'color.ui=false',
  '-c', 'core.pager=cat', '-c', 'log.showRoot=true', '-c', 'diff.interHunkContext=0',
];
// What a push has already made public is remembered here, per normalised push URL (see the state functions below).
const STATE_NAME = 'ghorc-check-public.seen';
const STATE_MAX = 200;

class Stop extends Error {}
const stop = (msg) => {
  throw new Stop(msg);
};

// ---------------------------------------------------------------------------------------------------------------- files
function homeDir() {
  return process.env.GHORC_HOME && process.env.GHORC_HOME.trim() ? process.env.GHORC_HOME : os.homedir();
}
const ghorcDir = () => path.join(homeDir(), '.ghorc');
const envPath = (name, fallback) => (process.env[name] && process.env[name].trim() ? process.env[name].trim() : fallback);
const userFilePath = () => envPath('GHORC_USER_FILE', path.join(ghorcDir(), 'user.json'));
const denylistPath = () => envPath('GHORC_DENYLIST_FILE', path.join(ghorcDir(), 'denylist.txt'));
// The local allowlist (false positives, allowed binaries, allowed identities, allowed per-user files) sits next to the
// denylist, so GHORC_DENYLIST_FILE moves it too.
const allowlistPath = () => path.join(path.dirname(denylistPath()), 'allowlist.txt');

function readText(file) {
  try {
    return { text: fs.readFileSync(file, 'utf8') };
  } catch (e) {
    return { error: e && e.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
}

// ----------------------------------------------------------------------------------------------------- normalisation
// Text is compared in a canonical form: URL-decoded twice, NFKD with the combining marks and the default-ignorable and
// format characters (zero-width, soft hyphen, tag characters, joiners, fillers) removed, NFKC, lower case, look-alike
// letters folded to Latin. Views: `lower` (for re: and id:), `tokens` (the words: camelCase, letter-digit and separator
// boundaries split; for word:) and `squeezed` (letters and digits only; for sub:).
const CONFUSABLE = new Map(
  Object.entries({
    '\u0430': 'a', '\u0435': 'e', '\u043a': 'k', '\u043c': 'm', '\u043d': 'h', '\u043e': 'o', '\u0440': 'p', '\u0441': 'c',
    '\u0442': 't', '\u0443': 'y', '\u0445': 'x', '\u0455': 's', '\u0456': 'i', '\u0458': 'j', '\u0501': 'd', '\u051b': 'q',
    '\u051d': 'w', '\u0251': 'a', '\u03b1': 'a', '\u03b5': 'e', '\u03b9': 'i', '\u03ba': 'k', '\u03bd': 'v', '\u03bf': 'o',
    '\u03c1': 'p', '\u03c4': 't', '\u03c5': 'u', '\u03c7': 'x', '\u0585': 'o', '\u057d': 'u', '\u0570': 'h', '\u0578': 'n',
    '\u04bb': 'h', '\u04cf': 'l', '\u0131': 'i', '\u0261': 'g', '\u0475': 'v',
  }),
);
const CONFUSABLE_RE = new RegExp(`[${[...CONFUSABLE.keys()].join('')}]`, 'g');
const MARKS_AND_FORMAT = /[\p{M}\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;

function decodeOnce(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s.replace(/%([0-9a-f]{2})/gi, (m, h) => (parseInt(h, 16) < 128 ? String.fromCharCode(parseInt(h, 16)) : m));
  }
}

function canon(raw) {
  let s = decodeOnce(decodeOnce(String(raw)));
  if (/[^\x00-\x7f]/.test(s)) s = s.normalize('NFKD').replace(MARKS_AND_FORMAT, '').normalize('NFKC');
  const fold = (t) => t.toLowerCase().replace(CONFUSABLE_RE, (ch) => CONFUSABLE.get(ch));
  const lower = fold(s);
  const split = s
    .replace(/(\p{Ll}|\d)(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .replace(/(\p{L})(\p{N})/gu, '$1 $2')
    .replace(/(\p{N})(\p{L})/gu, '$1 $2');
  const words = fold(split).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return { lower, tokens: words ? words.split(' ') : [], squeezed: words.replace(/ /g, '') };
}

// True when the target is the concatenation of one or more consecutive tokens: "ZorBlax", "zor-blax", "z.o.r.b.l.a.x" and
// "zorblax2" are the term "zorblax"; "zorblaxes" (one longer word) is not.
function tokensHit(tokens, target) {
  for (let i = 0; i < tokens.length; i++) {
    let acc = '';
    for (let j = i; j < tokens.length; j++) {
      acc += tokens[j];
      if (acc.length >= target.length) {
        if (acc === target) return true;
        break;
      }
      if (!target.startsWith(acc)) break;
    }
  }
  return false;
}

// True when the wanted tokens appear one after the other among the tokens, each one whole.
function tokenRun(tokens, wanted) {
  if (!wanted.length) return false;
  for (let i = 0; i + wanted.length <= tokens.length; i++) {
    let j = 0;
    while (j < wanted.length && tokens[i + j] === wanted[j]) j++;
    if (j === wanted.length) return true;
  }
  return false;
}

// ----------------------------------------------------------------------------------------------------------- denylist
// One entry per line: word:<term> (whole words; camelCase, kebab, snake, dotted, spaced-letter and digit-suffixed
// spellings; a term of fewer than 5 characters matches whole tokens only), sub:<term> (substring, separators ignored), re:<pattern> (regular expression on the normalised lower-case
// text; run as written, so a pattern with nested repetition can hang a push), id:<digits> (a number on its own).
// Blank lines, lines that start with # and a comment after whitespace + # are ignored. A term of fewer than 4 characters
// is allowed only as word: or id:.
function compileEntry(n, line) {
  const m = /^(word|sub|re|id):(.*)$/s.exec(line);
  if (!m) return null;
  const kind = m[1];
  const value = m[2].trim();
  if (!value) return null;
  const c = canon(value);
  if (kind === 'word') {
    if (c.squeezed.length < 2) return null;
    // a short term (under 5 characters) matches whole tokens only: joining tokens would make "(a, b)" and "a.b" hit "ab"
    if (c.squeezed.length < 5) return { n, kind, term: value, test: (x) => tokenRun(x.tokens, c.tokens) };
    return { n, kind, term: value, test: (x) => tokensHit(x.tokens, c.squeezed) };
  }
  if (kind === 'sub') {
    if (c.squeezed.length < 4) return null;
    return { n, kind, term: value, test: (x) => x.squeezed.includes(c.squeezed) };
  }
  if (kind === 'id') {
    if (!/^\d{2,}$/.test(value)) return null;
    const re = new RegExp(`(?<![0-9])${value}(?![0-9])`);
    return { n, kind, term: value, test: (x) => re.test(x.lower) };
  }
  if (value.length < 4 || value.length > 300) return null;
  let re;
  try {
    re = new RegExp(value, 'iu');
  } catch {
    try {
      re = new RegExp(value, 'i');
    } catch {
      return null;
    }
  }
  if (re.test('')) return null;
  return { n, kind, term: value, test: (x) => re.test(x.lower) };
}

const stripComment = (raw) => raw.trim().replace(/\s+#.*$/, '').trim();

// state: present | empty | unparsable (the caller adds missing). bad: the numbers of the invalid entries.
function parseDenylist(text) {
  if (text.includes('\0')) return { state: 'unparsable', entries: [], bad: [0] };
  const entries = [];
  const bad = [];
  let n = 0;
  for (const raw of text.replace(/^\ufeff/, '').split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    n++;
    const e = compileEntry(n, stripComment(trimmed));
    if (e) entries.push(e);
    else bad.push(n);
  }
  if (bad.length) return { state: 'unparsable', entries, bad };
  return { state: entries.length ? 'present' : 'empty', entries, bad };
}

function loadDenylistFile() {
  const r = readText(denylistPath());
  if (r.error === 'missing') return { state: 'missing', entries: [], bad: [] };
  if (r.error) return { state: 'unparsable', entries: [], bad: [] };
  return parseDenylist(r.text);
}

// The local allowlist (next to the denylist; GHORC_DENYLIST_FILE moves it). One rule per line, # starts a comment:
//   binary <path|prefix/>     a binary file at that path may be pushed
//   allow <path|prefix/> <N>  denylist entry N is a false positive in that file
//   identity <email|@domain>  when any is given, every author and committer e-mail must match one
//   peruser <path>            this exact path may be a per-user file (STATE.md and the like)
function loadAllowlist() {
  const out = { binary: [], allow: [], identity: [], peruser: [] };
  const r = readText(allowlistPath());
  if (r.error) return out;
  for (const raw of r.text.split(/\r?\n/)) {
    const line = stripComment(raw);
    if (!line || line.startsWith('#')) continue;
    const m = /^(binary|allow|identity|peruser)\s+(\S+)(?:\s+(\d+))?$/.exec(line);
    if (!m) continue;
    if (m[1] === 'binary') out.binary.push(m[2]);
    else if (m[1] === 'identity') out.identity.push(m[2].toLowerCase());
    else if (m[1] === 'peruser') out.peruser.push(m[2]);
    else if (m[3]) out.allow.push({ path: m[2], n: Number(m[3]) });
  }
  return out;
}
const pathCovers = (rule, p) => (rule.endsWith('/') ? p.startsWith(rule) : p === rule);
const noAllow = () => ({ binary: [], allow: [], identity: [], peruser: [] });

// One rule for a remote URL and for a publicRemotes entry before the substring test: lower case; no scheme; no userinfo;
// the port of a URL with a scheme dropped; the scp-like host:path turned into host/path; no trailing / and no trailing
// .git. The setup script uses the same rule.
function normRemote(s) {
  let t = String(s === undefined || s === null ? '' : s).trim().toLowerCase();
  const hadScheme = /^[a-z][a-z0-9+.-]*:\/\//.test(t);
  t = t.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  const at = t.indexOf('@');
  const slash = t.indexOf('/');
  if (at >= 0 && (slash < 0 || at < slash)) t = t.slice(at + 1);
  if (hadScheme) t = t.replace(/^([^/:]+):\d+(?=\/|$)/, '$1');
  else t = t.replace(/^([^/:]+):/, '$1/');
  return t.replace(/\/+$/, '').replace(/\.git$/, '');
}

function loadUserFile() {
  const r = readText(userFilePath());
  if (r.error === 'missing') return { state: 'missing', publicRemotes: [] };
  if (r.error) return { state: 'unparsable', publicRemotes: [] };
  try {
    const j = JSON.parse(r.text.replace(/^\ufeff/, ''));
    if (!j || typeof j !== 'object' || Array.isArray(j)) return { state: 'unparsable', publicRemotes: [] };
    const list = j.publicRemotes === undefined ? [] : j.publicRemotes;
    if (!Array.isArray(list) || list.some((p) => typeof p !== 'string' || !normRemote(p))) return { state: 'unparsable', publicRemotes: [] };
    return { state: 'present', publicRemotes: list.map(normRemote) };
  } catch {
    return { state: 'unparsable', publicRemotes: [] };
  }
}

// ------------------------------------------------------------------------------------------------------------- findings
class Findings {
  constructor() {
    this.list = [];
    this.keys = new Set();
  }
  add(f) {
    const key = `${f.where}\0${f.cat}\0${f.n || ''}\0${f.reason || ''}`;
    if (this.keys.has(key)) return;
    this.keys.add(key);
    this.list.push(f);
  }
  get size() {
    return this.list.length;
  }
}

// A scanner holds the compiled denylist, the allowlist and the findings. A path or a ref name that itself holds a term is
// never named in a finding: it is called "changed path #N" or "ref #N" (the name shows only with --show).
class Scanner {
  constructor(entries, allow, findings) {
    this.entries = entries;
    this.allow = allow;
    this.findings = findings;
    this.names = new Map();
    this.counts = {};
  }
  hits(text, file) {
    if (!this.entries.length || !text || !text.trim()) return [];
    const c = canon(text);
    return this.entries.filter((e) => e.test(c) && !(file && this.allow.allow.some((a) => a.n === e.n && pathCovers(a.path, file))));
  }
  // The label of a name: itself when it holds no term, else "<kind> #N".
  name(kind, value) {
    const key = `${kind}\0${value}`;
    if (!this.names.has(key)) {
      const c = value && value.trim() ? canon(value) : null;
      if (c && this.entries.some((e) => e.test(c))) {
        this.counts[kind] = (this.counts[kind] || 0) + 1;
        this.names.set(key, `${kind} #${this.counts[kind]}`);
      } else this.names.set(key, value);
    }
    return this.names.get(key);
  }
  text(where, text, extra = {}) {
    for (const e of this.hits(text, extra.file)) this.findings.add({ where, cat: 'denylist', n: e.n, term: e.term, ...extra });
  }
  // Added lines of one file: every line on its own, and the consecutive lines joined into one paragraph.
  run(file, run, suffix) {
    const shown = this.name('changed path', file);
    const extra = shown === file ? {} : { secret: file };
    const seen = new Set();
    for (const l of run) {
      for (const e of this.hits(l.text, file)) {
        seen.add(e.n);
        this.findings.add({ where: `${shown}:${l.line}${suffix}`, cat: 'denylist', n: e.n, term: e.term, file, ...extra });
      }
    }
    if (run.length > 1) {
      for (const e of this.hits(run.map((l) => l.text).join(' '), file)) {
        if (!seen.has(e.n)) this.findings.add({ where: `${shown}:${run[0].line}${suffix}`, cat: 'denylist', n: e.n, term: e.term, file, ...extra });
      }
    }
  }
}

// Lines of a whole file, in chunks of at most 40 consecutive non-blank lines.
function scanLines(sc, file, lines, suffix) {
  let para = [];
  lines.forEach((t, i) => {
    if (t.trim()) para.push({ text: t, line: i + 1 });
    if (!t.trim() || para.length >= 40 || i === lines.length - 1) {
      if (para.length) sc.run(file, para, suffix);
      para = [];
    }
  });
}

// ------------------------------------------------------------------------------------------------------------------ git
// GIT_NO_REPLACE_OBJECTS switches replace refs off; it does NOT switch grafts off. A graft file changes what git log shows, not
// what a push sends, so GIT_GRAFT_FILE points to a path that can never exist (a child of this very file, which is a file, so
// the open fails with ENOTDIR) and every git call sees the real parents. No other user can create that path.
const NO_GRAFTS = path.join(__filename, 'no-grafts');
const gitEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: NO_GRAFTS });
function git(args, opts = {}) {
  const r = spawnSync('git', [...GIT_BASE, ...args], {
    cwd: opts.cwd,
    input: opts.input,
    encoding: opts.buffer ? 'buffer' : 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    env: gitEnv(),
  });
  if (r.error) return { status: 127, out: opts.buffer ? Buffer.alloc(0) : '', err: String(r.error.message || r.error) };
  return { status: r.status === null ? 1 : r.status, out: r.stdout || (opts.buffer ? Buffer.alloc(0) : ''), err: String(r.stderr || '') };
}
const gitOk = (args, opts) => {
  const r = git(args, opts);
  if (r.status !== 0) stop(`git ${args[0]} failed${r.err ? `: ${r.err.trim().split('\n')[0]}` : ''}`);
  return r.out;
};
const gitTry = (args, opts) => {
  const r = git(args, opts);
  return r.status === 0 ? r.out.trim() : '';
};

// Runs git and gives every output line to onLine; resolves with the exit status.
function gitLines(args, onLine) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...GIT_BASE, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv() });
    let rest = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const parts = (rest + chunk).split('\n');
      rest = parts.pop();
      for (const p of parts) onLine(p);
    });
    child.stderr.on('data', (c) => {
      err += c;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (rest) onLine(rest);
      resolve({ status: code === null ? 1 : code, err });
    });
  });
}

function unquoteGitPath(p) {
  if (!p.startsWith('"')) return p;
  const bytes = [];
  const body = p.slice(1, p.lastIndexOf('"'));
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const nx = body[++i];
    const oct = /^[0-7]{3}/.exec(body.slice(i, i + 3));
    if (oct) {
      bytes.push(parseInt(oct[0], 8));
      i += 2;
    } else bytes.push(...Buffer.from({ n: '\n', t: '\t', r: '\r' }[nx] || nx, 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}

function perUserFile(p) {
  if (PER_USER_EXEMPT.has(p)) return false;
  const segs = p.split('/');
  return PER_USER_FILES.has(segs[segs.length - 1]) || segs.slice(0, -1).some((s) => PER_USER_DIRS.includes(s));
}

const short = (sha) => sha.slice(0, 12);

// A blob that starts with a UTF-16 byte order mark is text: decoded here, so that the scan sees it.
function utf16Text(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  return null;
}

// What a push contains, as the guard sees it: the added lines, the message and the identities of every commit in revArgs,
// the changed paths, binary files and per-user files (deleted files count for none of the last three).
async function scanCommits(revArgs, sc, allow, cwd, finals = []) {
  const meta = git(['log', '-z', '--format=%H%n%an%n%ae%n%cn%n%ce%n%B', ...revArgs], { cwd });
  if (meta.status !== 0) stop(`git log failed: ${meta.err.trim().split('\n')[0]}`);
  let commits = 0;
  for (const rec of meta.out.split('\0')) {
    if (!rec.trim()) continue;
    commits++;
    const lines = rec.replace(/^\n+/, '').split('\n');
    const [sha, an, ae, cn, ce] = lines;
    const id = `commit ${short(sha)}`;
    sc.text(`${id} author name`, an);
    sc.text(`${id} author e-mail`, ae);
    sc.text(`${id} committer name`, cn);
    sc.text(`${id} committer e-mail`, ce);
    if (allow.identity.length) {
      for (const [what, mail] of [['author', ae], ['committer', ce]]) {
        const m = (mail || '').toLowerCase();
        if (!allow.identity.some((a) => (a.startsWith('@') ? m.endsWith(a) : m === a))) {
          sc.findings.add({ where: `${id} ${what} e-mail`, cat: 'identity', reason: 'not on the allowed identity list' });
        }
      }
    }
    scanMessage(`${id} message`, lines.slice(5).join('\n'), sc);
  }
  let sha = '';
  let file = '';
  let deleted = false;
  let checked = false;
  let binary = false;
  let inHunk = false;
  let next = 0;
  let run = [];
  const pending = [];
  const flush = () => {
    if (run.length) sc.run(file, run, ` (commit ${short(sha)})`);
    run = [];
  };
  // the path and the per-user checks wait for the first header line that is not a mode line, so that a deletion is known
  const checkFile = () => {
    if (checked || !file) return;
    checked = true;
    if (deleted) return;
    sc.text(`${sc.name('changed path', file)} (path, commit ${short(sha)})`, file, { file, secret: file });
    if (perUserFile(file) && !allow.peruser.includes(file)) {
      sc.findings.add({ where: `${sc.name('changed path', file)} (commit ${short(sha)})`, cat: 'per-user file', reason: 'a per-user file is part of the push' });
    }
  };
  const endFile = () => {
    flush();
    checkFile();
    if (file && binary && !deleted) pending.push({ sha, file });
    file = '';
    deleted = false;
    checked = false;
    binary = false;
    inHunk = false;
  };
  const res = await gitLines(
    [
      'log', '-m', '-p', '--text', '-U0', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/',
      '--format=%x01%H', ...revArgs,
    ],
    (line) => {
      if (line.startsWith('\u0001')) {
        endFile();
        sha = line.slice(1);
        return;
      }
      // a file is binary by its NEW content: a NUL in an added line (a change that removes NUL bytes makes it text)
      if (inHunk && line[0] === '+' && line.includes('\0')) binary = true;
      if (inHunk && line[0] === '+') {
        run.push({ text: line.slice(1), line: next++ });
        return;
      }
      flush();
      if (line.startsWith('diff --git ')) {
        endFile();
        const rest = line.slice(11);
        const quoted = /^"(?:[^"\\]|\\.)*"/.exec(rest);
        file = quoted ? unquoteGitPath(quoted[0]).slice(2) : rest.slice(2, 2 + (rest.length - 5) / 2);
        return;
      }
      if (!file) return;
      if (line.startsWith('deleted file mode')) deleted = true;
      if (/^(old mode|new mode|deleted file mode|new file mode)/.test(line)) return;
      checkFile();
      if (line.startsWith('@@')) {
        const m = /^@@ -\S+ \+(\d+)/.exec(line);
        inHunk = Boolean(m);
        next = m ? Number(m[1]) : 0;
      } else if (line.startsWith('Binary files ')) binary = true;
    },
  );
  endFile();
  if (res.status !== 0) stop(`git log failed: ${res.err.trim().split('\n')[0]}`);
  // a file that has NUL bytes in some commit but is plain text at the end of the pushed range is text (it was fixed on the way).
  // Only the pushed tips that contain the commit count: a text file on another branch does not vouch for this one.
  const textAtTips = new Map();
  const isTextAtTips = (sha, file) => {
    const key = `${sha}\0${file}`;
    if (!textAtTips.has(key)) {
      let found = false;
      let nul = false;
      for (const t of finals) {
        if (git(['merge-base', '--is-ancestor', sha, t], { cwd }).status !== 0) continue;
        const b = git(['show', `${t}:${file}`], { cwd, buffer: true });
        if (b.status !== 0) continue;
        found = true;
        if (b.out.includes(0)) nul = true;
      }
      textAtTips.set(key, found && !nul);
    }
    return textAtTips.get(key);
  };
  for (const p of pending) {
    const blob = git(['show', `${p.sha}:${p.file}`], { cwd, buffer: true });
    const text = blob.status === 0 ? utf16Text(blob.out) : null;
    if (text !== null) {
      scanLines(sc, p.file, text.replace(/^\ufeff/, '').split(/\r?\n/), ` (commit ${short(p.sha)}, UTF-16)`);
    } else if (!allow.binary.some((b) => pathCovers(b, p.file)) && !isTextAtTips(p.sha, p.file)) {
      sc.findings.add({ where: `${sc.name('changed path', p.file)} (commit ${short(p.sha)})`, cat: 'binary', reason: 'binary file, not on the allowlist' });
    }
  }
  return commits;
}

// A message is scanned line by line and as paragraphs (lines between blank lines joined).
function scanMessage(label, body, sc) {
  const lines = body.split('\n');
  let para = [];
  const flushPara = () => {
    if (para.length > 1) sc.text(`${label}:${para[0].n}`, para.map((p) => p.t).join(' '));
    para = [];
  };
  lines.forEach((t, i) => {
    sc.text(`${label}:${i + 1}`, t);
    if (t.trim()) para.push({ t, n: i + 1 });
    else flushPara();
  });
  flushPara();
}

// ------------------------------------------------------------------------------------------------------------- reports
function printFindings(findings, { show, ci }, out) {
  for (const f of findings.list) {
    let line = `  ${f.where}: `;
    if (f.cat === 'denylist') {
      line += `denylist entry #${f.n}`;
      if (show && !ci) {
        line += ` (${f.term})`;
        if (f.secret) line += ` [${f.secret}]`;
      }
    } else line += f.reason || f.cat;
    out(line);
  }
}

// ---------------------------------------------------------------------------------------------------------- pattern pass
// The pattern pass needs no secret. It looks for shapes, not for words: a user name in a home path, a host that is not on
// the short allowlist, an e-mail address that is not the manifest author's or a reserved one, a tracker-like id.
const HOST_ALLOW = new Set([
  'github.com', // repository, homepage and clone URLs
  'claude.com', // product docs
  'code.claude.com', // Claude Code docs
  'claude.dev', // linked blog post in docs/models.md
  'img.shields.io', // README badges
  'star-history.com', // README chart link
  'api.star-history.com', // README chart image
  'registry.npmjs.org', // a fixture that names the npm registry
  'schemas.microsoft.com', // the XML namespace of a Task Scheduler task (rust/ghorc/src/autostart.rs)
  'www.w3.org', // the XML namespace of the icon SVGs (rust/ghorc-app/icons/src)
  'api.telegram.org', // the default Bot API of `ghorc notify telegram` (rust/ghorc/src/notify.rs)
]);
const RESERVED_HOST = /(^|\.)(example|invalid|test|localhost)$|(^|\.)example\.(com|net|org)$/;
const BARE_TLD = new Set('com net org info biz gov edu cloud corp internal intranet lan ai eu uk de fr ru am'.split(' '));
// The names the tracked files use in home paths (names of one or two characters are always fine), plus a few generic ones.
const HOME_PLACEHOLDER = new Set(['someone', 'env', 'runner', 'developer', 'user', 'username', 'you', 'me', 'name', 'example', 'test']);
const RE_HOME = /(?<![A-Za-z0-9._~-])(?:\\\\wsl(?:\$|\.localhost)\\[^\\/\s"'`]+\\home|[A-Za-z]:[\\/]+(?:Users|Documents and Settings)|(?:[\\/]mnt)?[\\/](?:[a-z][\\/])?Users|[\\/](?:var[\\/])?home)[\\/]+([^\\/\s"'`:*<>|]+)/gi;
const RE_URL = /(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/(?:[^\s/@"'`<>]*@)?([A-Za-z0-9.-]*)/gi;
const RE_TOKEN = /(?<![A-Za-z0-9.@_-])[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const RE_EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;
const RE_TRACKER = /(?<![A-Za-z0-9_-])(?:([A-Z]{2,10})-\d{2,6}|CU-(?=[a-z0-9]*\d)[a-z0-9]{6,12})(?![A-Za-z0-9_-])/g;
const TRACKER_STANDARD = new Set(['UTF', 'ISO', 'SHA', 'RFC', 'CVE', 'AES', 'TLS', 'ECMA', 'GPT', 'UCS', 'RSA', 'MD']);

function hostOk(raw) {
  const h = raw.replace(/^[^@]*@/, '').replace(/:\d*$/, '').replace(/\.+$/, '').toLowerCase();
  if (!h.includes('.')) return true; // a single-label host (localhost, a container name) is not an identity
  if (!/^[a-z0-9.-]+$/.test(h)) return true; // not a host name at all
  if (/^\d+(\.\d+){3}$/.test(h)) return true; // an IP literal carries no name
  if (RESERVED_HOST.test(h) || HOST_ALLOW.has(h)) return true;
  const labels = h.split('.');
  return labels.slice(0, -1).every((l) => l.length === 1); // x.com, a.b.internal: filler letters
}

function homeNameFlagged(raw) {
  if (/[%${}]/.test(raw)) return false; // a template: %USERNAME%, $USER, ${user}
  if (!/[\p{L}\p{N}]/u.test(raw)) return false; // "..." in a documented path
  const name = raw.toLowerCase();
  return name.length > 2 && !HOME_PLACEHOLDER.has(name);
}

function patternPass(file, lines, ctx, findings) {
  const add = (line, cat) => findings.add({ where: `${file}:${line}`, cat });
  const homes = (line, text) => {
    let m;
    RE_HOME.lastIndex = 0;
    while ((m = RE_HOME.exec(text))) if (homeNameFlagged(m[1])) add(line, 'home path');
  };
  const mails = (line, text) => {
    let m;
    RE_EMAIL.lastIndex = 0;
    while ((m = RE_EMAIL.exec(text))) {
      const domain = m[1].toLowerCase();
      const local = m[0].slice(0, m[0].length - m[1].length - 1).toLowerCase();
      if (!/^[a-z]{2,}$/.test(domain.split('.').pop())) continue; // pkg@1.2.3
      if (local === 'git') {
        if (!hostOk(domain)) add(line, 'host');
      } else if (!ctx.emails.has(m[0].toLowerCase()) && !RESERVED_HOST.test(domain)) add(line, 'e-mail');
    }
  };
  lines.forEach((text, i) => {
    const line = i + 1;
    if (text.length < 4) return;
    let m;
    if (text.includes('/') || text.includes('\\')) {
      homes(line, text);
      RE_URL.lastIndex = 0;
      while ((m = RE_URL.exec(text))) if (!hostOk(m[1])) add(line, 'host');
    }
    if (text.includes('%')) {
      const dec = decodeOnce(decodeOnce(text));
      if (dec !== text) {
        homes(line, dec);
        if (dec.includes('@')) mails(line, dec);
      }
    }
    if (text.includes('.')) {
      RE_TOKEN.lastIndex = 0;
      while ((m = RE_TOKEN.exec(text))) {
        const labels = m[0].toLowerCase().split('.');
        if (BARE_TLD.has(labels[labels.length - 1]) && !hostOk(m[0])) add(line, 'host');
      }
    }
    if (text.includes('@')) mails(line, text);
    if (/[A-Z]{2,10}-\d|CU-/.test(text)) {
      RE_TRACKER.lastIndex = 0;
      while ((m = RE_TRACKER.exec(text))) if (!m[1] || !TRACKER_STANDARD.has(m[1])) add(line, 'tracker id');
    }
  });
}

function manifestEmails(top) {
  const out = new Set();
  for (const [f, key] of [['.claude-plugin/plugin.json', 'author'], ['.claude-plugin/marketplace.json', 'owner']]) {
    const r = readText(path.join(top, f));
    if (r.error) continue;
    try {
      const e = JSON.parse(r.text)[key];
      if (e && typeof e.email === 'string') out.add(e.email.toLowerCase());
    } catch {
      /* an unreadable manifest only makes the pass stricter */
    }
  }
  return out;
}

// The ghorc plugin manifest makes the repository public. It is read from HEAD (also in a bare repository), and from the
// working tree when HEAD does not hold it; either one is enough.
function isGhorcRepo(top) {
  const named = (text) => {
    try {
      return JSON.parse(text).name === 'ghorc';
    } catch {
      return false;
    }
  };
  const head = git(['show', 'HEAD:.claude-plugin/plugin.json']);
  if (head.status === 0 && named(head.out)) return true;
  if (!top) return false;
  const r = readText(path.join(top, '.claude-plugin', 'plugin.json'));
  return !r.error && named(r.text);
}

function runCi(opts, say) {
  const top = gitTry(['rev-parse', '--show-toplevel']);
  if (!top) stop('not a git repository');
  const listed = gitOk(['ls-files', '-z'], { cwd: top }).split('\0').filter(Boolean);
  const findings = new Findings();
  const ctx = { emails: manifestEmails(top) };
  const text = process.env.GHORC_DENYLIST && process.env.GHORC_DENYLIST.trim() ? process.env.GHORC_DENYLIST : '';
  let sc = null;
  if (text) {
    const d = parseDenylist(text);
    if (d.state !== 'present') {
      say(`denylist: ${d.state}`);
      for (const n of d.bad) say(`entry #${n} invalid`);
      throw new Stop('the denylist given in the environment cannot be used');
    }
    sc = new Scanner(d.entries, noAllow(), findings);
  }
  let scanned = 0;
  for (const f of listed) {
    // a path that itself holds a term is never printed: it is named by its number in the file list
    const label = sc && sc.hits(f).length ? `tracked file #${listed.indexOf(f) + 1}` : f;
    if (perUserFile(f)) findings.add({ where: label, cat: 'per-user file', reason: 'a per-user file is tracked' });
    let buf;
    try {
      buf = fs.readFileSync(path.join(top, f));
    } catch {
      continue; // tracked but missing from the working tree
    }
    if (buf.subarray(0, 8000).includes(0)) continue;
    scanned++;
    const lines = buf.toString('utf8').split(/\r?\n/);
    patternPass(label, lines, ctx, findings);
    if (sc) {
      sc.text(`${label} (path)`, f);
      scanLines(sc, label, lines, '');
    }
  }
  return { findings, scanned, denylist: Boolean(sc) };
}

// ------------------------------------------------------------------------------------------------------ install, status
function repoPaths(cwd) {
  const top = gitTry(['rev-parse', '--show-toplevel'], { cwd });
  const common = gitTry(['rev-parse', '--git-common-dir'], { cwd });
  const hooks = gitTry(['rev-parse', '--git-path', 'hooks'], { cwd });
  if (!common || !hooks) stop('not a git repository');
  return {
    top: top ? path.resolve(cwd || process.cwd(), top) : '',
    copy: path.join(path.resolve(cwd || process.cwd(), common), COPY_NAME),
    hooksDir: path.resolve(cwd || process.cwd(), hooks),
    hooksPath: gitTry(['config', '--get', 'core.hooksPath'], { cwd }),
  };
}

const hookBody = () =>
  [
    '#!/bin/sh',
    HOOK_MARK + ' (written by scripts/check-public.cjs --install-hook; skipped by git push --no-verify, so CI is the backstop)',
    'copy="$(git rev-parse --git-common-dir)/' + COPY_NAME + '"',
    'if [ ! -f "$copy" ]; then',
    '  echo "check-public: the copy ' + COPY_NAME + ' is missing from the git directory; run node scripts/check-public.cjs --install-hook again" >&2',
    '  exit 2',
    'fi',
    'exec node "$copy" "$@"',
    '',
  ].join('\n');

const lf = (s) => s.replace(/\r\n/g, '\n');

// The lines pasted into a foreign pre-push hook: stdin is read ONCE, saved, given to the guard, and given back to the rest of
// the hook (exec < file), so that a hook that reads stdin itself (git lfs, say) still sees the ref lines.
const COPY_EXPR = '$(git rev-parse --git-common-dir)/' + COPY_NAME;
const CHAIN_SAVE = 'ghorc_in="$(mktemp)" && cat > "$ghorc_in" || exit 2';
const CHAIN_RUN = 'node "' + COPY_EXPR + '" "$@" < "$ghorc_in" || exit $?';
const CHAIN_FEED = 'exec < "$ghorc_in"; rm -f "$ghorc_in" 2>/dev/null';
const chainBlock = () => [`${HOOK_MARK} (chained)`, CHAIN_SAVE, CHAIN_RUN, CHAIN_FEED];
const WRAP_RUN = 'exec "$(dirname "$0")/pre-push.local" "$@" < "$ghorc_in"';

// A hook that calls the copy counts as installed only when the guard gets the whole of stdin and nothing before it can read
// stdin: the first command is the guard call (and nothing follows it, or it is an exec), or the save-and-feed lines.
function chainOk(text) {
  const cmds = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !/^set\s+[-+]/.test(l));
  if (!cmds.length) return false;
  // both call shapes end the line: nothing after the call may change its exit code or send it to the background
  const call = /^(exec\s+)?node\s+"[^"]*ghorc-check-public\.cjs"\s+"\$@"(\s*\|\|\s*exit\s+\$\?)?$/;
  const run = /^node\s+"[^"]*ghorc-check-public\.cjs"\s+"\$@"\s*<\s*"\$ghorc_in"\s*\|\|\s*exit\s+\$\?$/;
  const fed = /<\s*"\$ghorc_in"/;
  if (call.test(cmds[0])) return cmds.length === 1 || cmds[0].startsWith('exec ');
  if (!/^ghorc_in="\$\(mktemp\)" && cat > "\$ghorc_in" \|\| exit 2$/.test(cmds[0]) || !cmds[1] || !run.test(cmds[1])) return false;
  return cmds.length === 2 || fed.test(cmds[2]);
}

// installed: the pre-push hook is the one this script wrote, or it calls the installed copy in a way that chainOk accepts.
// marked: it is the one this script wrote (safe to rewrite). mentions: it names the copy or the mark, but not correctly.
function hookState(rp) {
  const file = path.join(rp.hooksDir, 'pre-push');
  const r = readText(file);
  if (r.error) return { file, state: 'missing', marked: false, mentions: false };
  const marked = r.text.includes(`${HOOK_MARK} (written by`);
  const mentions = r.text.includes(HOOK_MARK) || r.text.includes(COPY_NAME);
  return { file, state: marked || (mentions && chainOk(r.text)) ? 'installed' : 'foreign', marked, mentions };
}

function installHook(say, opts = {}) {
  const rp = repoPaths();
  const owner = 'node scripts/check-public.cjs --install-hook';
  const h = hookState(rp);
  try {
    // the copy first: whatever happens to the hook file, the lines that chain it have something to run
    if (path.resolve(__filename) !== path.resolve(rp.copy)) fs.writeFileSync(rp.copy, lf(fs.readFileSync(__filename, 'utf8')));
  } catch (e) {
    say(`hook: missing (${e.code || 'write failed'}); run this in a normal shell, outside a confined session:`);
    say(`  ${owner}`);
    return EXIT_CANNOT;
  }
  const refuse = (why) => {
    say('hook: missing');
    say(`${why} The copy ${COPY_NAME} is written in the git directory.`);
    say('Paste these lines at the TOP of that pre-push hook (a shell script), before any command that reads stdin. They save');
    say('stdin once, run the guard on it and hand it back, so the rest of the hook reads the ref lines as before:');
    for (const l of chainBlock()) say(`  ${l}`);
    say('If that hook is not a shell script, rename it to pre-push.local and make pre-push a shell script with these lines:');
    say('  #!/bin/sh');
    for (const l of chainBlock().slice(0, 3)) say(`  ${l}`);
    say(`  ${WRAP_RUN}`);
    return EXIT_FOUND;
  };
  if (rp.hooksPath) {
    if (h.state === 'installed') {
      say('hook: installed');
      return EXIT_OK;
    }
    return refuse(`core.hooksPath is set${opts.show ? ` (${rp.hooksPath})` : ''}; no hook was written there and nothing was overwritten.`);
  }
  if (h.state === 'foreign') {
    return refuse(h.mentions
      ? 'The pre-push hook calls the guard, but not as its first stdin reader; it was not overwritten.'
      : 'A pre-push hook that is not the ghorc one already exists; it was not overwritten.');
  }
  if (h.state === 'installed' && !h.marked) {
    say('hook: installed');
    say('the existing pre-push hook already calls the copy; the copy is up to date.');
    return EXIT_OK;
  }
  try {
    fs.mkdirSync(rp.hooksDir, { recursive: true });
    fs.writeFileSync(h.file, hookBody(), { mode: 0o755 });
    try {
      fs.chmodSync(h.file, 0o755);
    } catch {
      /* Windows has no execute bit; Git for Windows runs the hook through sh */
    }
  } catch (e) {
    say(`hook: missing (${e.code || 'write failed'}); run this in a normal shell, outside a confined session:`);
    say(`  ${owner}`);
    return EXIT_CANNOT;
  }
  say('hook: installed');
  say('git push --no-verify skips the hook; the CI pattern pass is the backstop.');
  if (loadDenylistFile().state !== 'present') say('note: the denylist is not usable yet; pushes to a public remote are blocked until it is (see --preflight).');
  return EXIT_OK;
}

function preflight(say, opts = {}) {
  const rp = repoPaths();
  const h = hookState(rp);
  const d = loadDenylistFile();
  const u = loadUserFile();
  let copy = 'missing';
  const have = readText(rp.copy);
  if (!have.error) {
    const tracked = readText(path.join(rp.top || '', 'scripts', 'check-public.cjs'));
    const ref = tracked.error ? readText(__filename) : tracked;
    copy = path.resolve(__filename) === path.resolve(rp.copy) && tracked.error ? 'unchecked' : !ref.error && lf(ref.text) === lf(have.text) ? 'current' : 'stale';
  }
  say(`hook: ${h.state === 'installed' ? 'installed' : 'missing'}`);
  if (h.state === 'foreign') {
    say(h.mentions
      ? '  the pre-push hook calls the guard, but not as its first stdin reader (see --install-hook for the lines to paste)'
      : '  a pre-push hook exists but it does not call the ghorc copy');
  }
  if (rp.hooksPath && h.state !== 'installed') say(`  core.hooksPath is set${opts.show ? ` (${rp.hooksPath})` : ''}; --install-hook does not write there`);
  say(`copy: ${copy}`);
  say(`denylist: ${d.state}`);
  for (const n of d.bad) say(n ? `entry #${n} invalid` : 'denylist holds a NUL byte');
  say(`user file: ${u.state === 'present' ? `present, ${u.publicRemotes.length} public remote pattern(s)` : u.state}`);
  if (d.state !== 'present') return EXIT_CANNOT;
  return h.state === 'installed' && (copy === 'current' || copy === 'unchecked') ? EXIT_OK : EXIT_FOUND;
}

// ------------------------------------------------------------------------------------------------------------ the push
function remoteIsPublic(url, user, top) {
  if (isGhorcRepo(top)) return true;
  if (user.state === 'unparsable') stop('the user file cannot be parsed, so the guard cannot tell whether this remote is public');
  const hay = normRemote(url);
  return user.publicRemotes.some((p) => hay.includes(p));
}

function loadDenylistOrStop(say) {
  const d = loadDenylistFile();
  if (d.state === 'present') return d;
  say(`check-public: push blocked: denylist ${d.state} (expected at ${process.env.GHORC_DENYLIST_FILE ? '$GHORC_DENYLIST_FILE' : '~/.ghorc/denylist.txt'})`);
  for (const n of d.bad) if (n) say(`entry #${n} invalid`);
  throw new Stop('the guard cannot run without a usable denylist');
}

const exists = (sha, cwd) => git(['cat-file', '-e', `${sha}^{commit}`], { cwd }).status === 0;

// The commit ids (peeled) among the given revisions that exist in this repository, in one git call.
function peelCommits(revs, cwd) {
  if (!revs.length) return [];
  const r = git(['cat-file', '--batch-check=%(objectname) %(objecttype)'], { cwd, input: `${revs.map((v) => `${v}^{commit}`).join('\n')}\n` });
  if (r.status !== 0) return [];
  const out = [];
  for (const l of r.out.split('\n')) {
    const p = l.trim().split(' ');
    if (p.length === 2 && p[1] === 'commit' && /^[0-9a-f]{40,64}$/.test(p[0])) out.push(p[0]);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------ what is public
// Remote-tracking refs are never taken as "already public": after a set-url, a second push URL or an insteadOf they describe
// some other repository. A commit is left out of a scan only when it is reachable from (a) a remote id git passed on stdin,
// or (b) a tip this guard recorded in its own state file for the SAME URL (as git passed it) after a clean hook scan of a
// repository that is not shallow (or that the owner recorded with --baseline). The state belongs to one denylist + allowlist
// content and one text of this guard; a change empties it. A missing,
// unreadable or malformed state file is "no state": a full scan.
// A shallow repository hides the ancestors of its boundary commits: a scan of it sees a truncated graph.
const isShallow = (cwd) => gitTry(['rev-parse', '--is-shallow-repository'], { cwd }) === 'true';
const gitCommonDir = (cwd) => {
  const c = gitTry(['rev-parse', '--git-common-dir'], { cwd });
  return c ? path.resolve(cwd || process.cwd(), c) : '';
};

// The record belongs to one denylist, one allowlist AND one text of this guard: a guard update (a new check, a fixed bug) must
// not trust tips that an older guard found clean.
function contentHash() {
  const h = crypto.createHash('sha256');
  for (const f of [denylistPath(), allowlistPath(), __filename]) {
    const r = readText(f);
    h.update(r.error ? '\0missing' : lf(r.text));
    h.update('\0\0');
  }
  return h.digest('hex');
}

function loadState(dir, hash) {
  const empty = { hash, urls: Object.create(null) };
  if (!dir) return empty;
  const r = readText(path.join(dir, STATE_NAME));
  if (r.error) return empty;
  try {
    const j = JSON.parse(r.text);
    if (!j || typeof j !== 'object' || j.hash !== hash || !j.urls || typeof j.urls !== 'object' || Array.isArray(j.urls)) return empty;
    const urls = Object.create(null);
    for (const [k, v] of Object.entries(j.urls)) {
      if (Array.isArray(v)) urls[k] = v.filter((s) => typeof s === 'string' && /^[0-9a-f]{40,64}$/.test(s)).slice(-STATE_MAX);
    }
    return { hash, urls };
  } catch {
    return empty;
  }
}

// Adds commit ids (newest last, no duplicates, at most STATE_MAX) under a normalised URL. Returns false when it cannot save.
function rememberPublic(dir, state, key, ids) {
  if (!dir || !key || !ids.length) return false;
  const list = (state.urls[key] || []).filter((s) => !ids.includes(s)).concat(ids).slice(-STATE_MAX);
  state.urls[key] = list;
  try {
    const file = path.join(dir, STATE_NAME);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, hash: state.hash, urls: state.urls }));
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

// The record is keyed by the URL as git passed it, trimmed and nothing else: two spellings (x.git and x, http and https, another
// port) never share a record, so a different spelling costs a full scan, never less. A local path or a relative URL is made
// absolute first (git passes the string as configured, and the same relative string names another repository from another
// checkout). The user part of a scheme URL (user:token@) is dropped, so a credential is never copied into the file; it names
// no other repository. normRemote is for matching publicRemotes only.
function stateKey(url) {
  const t = String(url === undefined || url === null ? '' : url).trim();
  if (!t) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return t.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, '$1');
  if (!/^[a-z]:[\\/]/i.test(t) && /^[^/\\]*:/.test(t)) return t; // host:path, user@host:path
  return path.resolve(gitTry(['rev-parse', '--show-toplevel']) || process.cwd(), t);
}

// A local path (also a file:// URL), as opposed to a host URL.
function isLocalUrl(url) {
  const t = String(url === undefined || url === null ? '' : url).trim();
  if (/^file:\/\//i.test(t)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return false;
  return /^[a-z]:[\\/]/i.test(t) || !/^[^/\\]*:/.test(t);
}

// The same repository, as far as two URL strings can tell: exactly for a local path (x and x.git are two repositories), by
// normRemote for host URLs (https and ssh spellings of one host and path agree).
function sameRepo(a, b) {
  if (isLocalUrl(a) || isLocalUrl(b)) return stateKey(a) === stateKey(b);
  return normRemote(a) === normRemote(b);
}

// --baseline <remote>: the owner says that what the remote-tracking refs of <remote> hold is already public.
function baseline(remote, say) {
  const dir = gitCommonDir();
  if (!dir) stop('not a git repository');
  if (isShallow()) stop('--baseline: this repository is shallow, so what the remote-tracking refs reach is only part of the history; deepen it to the full history first');
  const urls = git(['remote', 'get-url', '--push', '--all', remote]);
  if (urls.status !== 0) stop('--baseline: that remote does not exist in this repository');
  const pushUrls = urls.out.split('\n').map((u) => u.trim()).filter(Boolean);
  if (!pushUrls.length) stop('--baseline: that remote has no push URL');
  // the tracking refs come from the remote's read URL; they are recorded for the push URL(s), so the two have to name one repository
  const readUrl = git(['remote', 'get-url', remote]).out.trim();
  if (!pushUrls.every((u) => sameRepo(u, readUrl))) {
    stop('--baseline: a push URL of that remote differs from the URL it reads from, so its remote-tracking refs may describe another repository; nothing was recorded');
  }
  const keys = [...new Set(pushUrls.map(stateKey).filter(Boolean))];
  const refs = git(['for-each-ref', '--sort=committerdate', '--format=%(objectname)', `refs/remotes/${remote}/`]);
  const tips = [...new Set(peelCommits(refs.status === 0 ? refs.out.split('\n').map((s) => s.trim()).filter(Boolean) : []))];
  const state = loadState(dir, contentHash());
  if (tips.length) for (const k of keys) if (!rememberPublic(dir, state, k, tips)) stop(`cannot write ${STATE_NAME}`);
  say(`baseline: ${tips.length} tip(s) recorded as already public for ${keys.length} push URL(s)`);
  return EXIT_OK;
}

async function scanTips(tips, negatives, refs, d, allow) {
  const findings = new Findings();
  const sc = new Scanner(d.entries, allow, findings);
  for (const r of refs) sc.text(sc.name('ref', r.replace(/^refs\/(heads|tags)\//, '')), r, { secret: r });
  const revArgs = [...tips, ...(negatives.length ? ['--not', ...negatives] : [])];
  let commits = 0;
  if (tips.length) commits = await scanCommits(revArgs, sc, allow, undefined, tips);
  // a tag object: its name, its tagger and its annotation
  for (const t of tips) {
    let sha = t;
    for (let depth = 0; depth < 5 && gitTry(['cat-file', '-t', sha]) === 'tag'; depth++) {
      const body = gitOk(['cat-file', 'tag', sha]).split('\n');
      const cut = body.indexOf('');
      body.slice(0, cut < 0 ? body.length : cut).filter((l) => /^(tag|tagger) /.test(l)).forEach((l, i) => sc.text(`tag ${short(sha)} header:${i + 1}`, l.replace(/^tagger /, '')));
      scanMessage(`tag ${short(sha)} annotation`, cut < 0 ? '' : body.slice(cut + 1).join('\n'), sc);
      sha = (body.find((l) => l.startsWith('object ')) || '').slice(7);
      if (!sha) break;
    }
    // a tip that is not a commit once the marker chain is peeled holds no commit: git log reads 0 commits, so the content would
    // be pushed unseen. That is a tree, a blob, or a chain of more than 5 markers (the rest of the chain is not read either).
    const kind = sha ? gitTry(['cat-file', '-t', sha]) : '';
    if (kind === 'blob' || kind === 'tree') {
      findings.add({ where: `ref tip ${short(sha)} (${kind})`, cat: 'ref', reason: 'a ref on a tree or blob is not scanned' });
    } else if (kind === 'tag') {
      findings.add({ where: `ref tip ${short(t)} (tag chain)`, cat: 'ref', reason: 'a ref on more than 5 nested tags is not scanned' });
    }
  }
  return { findings, commits };
}

function report(result, opts, say) {
  if (!result.findings.size) return EXIT_OK;
  say(`check-public: ${result.findings.size} finding(s); the push is blocked.`);
  printFindings(result.findings, opts, say);
  say(opts.show ? '' : 'the matched terms and the names that hold them are not printed; add --show to see them locally.');
  return EXIT_FOUND;
}

// The installed copy warns (once, on stderr) when the tracked script has moved on; the scan still runs.
function warnStaleCopy(top, say) {
  if (path.basename(__filename) !== COPY_NAME || !top) return;
  const tracked = readText(path.join(top, 'scripts', 'check-public.cjs'));
  const me = readText(__filename);
  if (!tracked.error && !me.error && lf(tracked.text) !== lf(me.text)) {
    say('check-public: this installed copy differs from scripts/check-public.cjs; run node scripts/check-public.cjs --install-hook again.');
  }
}

async function runHook(name, url, stdinText, opts, say) {
  const top = gitTry(['rev-parse', '--show-toplevel']);
  const user = loadUserFile();
  if (!remoteIsPublic(url, user, top)) return EXIT_OK;
  warnStaleCopy(top, say);
  const d = loadDenylistOrStop(say);
  const allow = loadAllowlist();
  const tips = [];
  const refs = [];
  // already public: what the remote itself reported (the non-zero remote ids on stdin), and the tips this guard recorded
  // for this very URL under this very denylist and allowlist
  const dir = gitCommonDir();
  const shallow = isShallow();
  const key = stateKey(url);
  const state = loadState(dir, contentHash());
  const negatives = key ? peelCommits(state.urls[key] || []) : [];
  for (const line of stdinText.split('\n')) {
    const p = line.trim().split(/\s+/);
    if (p.length < 4) continue;
    const [localRef, localSha, remoteRef, remoteSha] = p;
    if (ZERO.test(localSha)) continue; // a deletion sends no text
    refs.push(localRef, remoteRef);
    tips.push(localSha);
    if (!ZERO.test(remoteSha) && exists(remoteSha)) negatives.push(remoteSha);
  }
  if (!tips.length) return EXIT_OK;
  const result = await scanTips(tips, negatives, refs, d, allow);
  const code = report(result, opts, say);
  if (process.env.GHORC_CHECK_VERBOSE) say(`check-public: ${result.commits} commit(s) scanned, ${code ? 'blocked' : 'clean'}`);
  // a scan of a truncated graph proves nothing about the ancestors it could not see: nothing is recorded
  if (shallow) say('check-public: this repository is shallow, so the history the guard can see is truncated; nothing is recorded as scanned.');
  else if (code === EXIT_OK) rememberPublic(dir, state, key, [...new Set(peelCommits(tips))]);
  return code;
}

async function runRange(range, opts, say) {
  const d = loadDenylistOrStop(say);
  const allow = loadAllowlist();
  const findings = new Findings();
  const scanner = new Scanner(d.entries, allow, findings);
  const revArgs = range ? [range] : ['HEAD', '--not', '--remotes'];
  const finals = range ? [range.includes('..') ? range.split('..').pop().replace(/^\./, '') || 'HEAD' : range] : ['HEAD'];
  const commits = await scanCommits(revArgs, scanner, allow, undefined, finals);
  say(`check-public: ${commits} commit(s) scanned`);
  return report({ findings, commits }, opts, say);
}

// stdin of the hook: git always gives a pipe. A terminal or a read error is "cannot run", not "nothing to push".
function readStdin() {
  if (process.stdin.isTTY) stop('stdin is a terminal; this entry point is the git pre-push hook (use --range to scan by hand)');
  const chunks = [];
  const buf = Buffer.alloc(65536);
  for (;;) {
    let n;
    try {
      n = fs.readSync(0, buf, 0, buf.length, null);
    } catch (e) {
      if (e && e.code === 'EAGAIN') {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        continue;
      }
      if (e && e.code === 'EOF') break;
      stop(`cannot read stdin (${(e && e.code) || 'error'})`);
    }
    if (!n) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

const HELP = [
  'check-public.cjs [--range <a..b>] [--baseline <remote>] [--preflight] [--install-hook] [--ci] [--show] [--help]',
  '  The ghorc leak guard. As a git pre-push hook (git passes the remote name and URL, and the refs on stdin) it scans what a push',
  '  would publish to a public remote: the added lines of every commit, commit messages, branch and tag names, tag annotations,',
  '  changed paths, author and committer identity, binary files. A remote is public when its URL contains one of the',
  '  publicRemotes patterns of ~/.ghorc/user.json (both sides: lower case, no scheme, no user name, the port of a scheme URL dropped, host:path as',
  '  host/path, no trailing / or .git), or when the repository root holds the ghorc plugin manifest.',
  '  The terms come from ~/.ghorc/denylist.txt (GHORC_DENYLIST_FILE overrides): word:<term>, sub:<term>, re:<pattern>, id:<digits>;',
  '  a term shorter than 4 characters only as word: or id:. word: also matches the camelCase, kebab, snake, dotted, spaced-letter',
  '  and digit-suffixed spellings of the term, not a longer word that contains it; a word: term of fewer than 5 characters matches whole',
  '  words only ("a.b" is not "ab"). Blank lines, lines that start with # and a',
  '  comment after whitespace + # are ignored. A re: entry is run as written: a pattern with nested repetition can hang a push.',
  '  A missing, empty or unparsable denylist blocks the push (fail closed).',
  '  Already public is only what the remote reported on stdin (its non-zero ids) and what this guard recorded for the SAME',
  '  push URL, spelled the same way, after a clean scan (or with --baseline). Remote-tracking refs are never taken as already',
  '  public; anything else, such as a remote that was re-pointed with git remote set-url, gets the whole history scanned.',
  '  State file $(git rev-parse --git-common-dir)/ghorc-check-public.seen: per push URL (the string git passes, trimmed; a local',
  '  path is made absolute), up to 200 commit ids that a hook scan found clean, so the next push to that URL scans only what is',
  '  new. A changed denylist, allowlist or guard text empties it; a missing or damaged file means a full scan, never a pass.',
  '  Nothing is recorded in a shallow repository (its history is truncated; the hook says so on stderr). Delete the file after a',
  '  history rewrite. GHORC_CHECK_VERBOSE=1 prints how many commits a push held.',
  '  A ref on a tree or a blob holds no commit and is a finding ("a ref on a tree or blob is not scanned").',
  '  A path or a ref name that holds a term is printed as "changed path #N" or "ref #N"; its name shows only with --show.',
  '  The local allowlist is allowlist.txt next to the denylist (GHORC_DENYLIST_FILE moves both). One rule per line, # comments:',
  '    binary <path|prefix/>      a binary file there may be pushed (new content with a NUL byte and no UTF-16 mark is binary,',
  '                               unless the file is plain text again at the end of the pushed range; a binary is scanned as',
  '                               text too, about 0.4 s per MB, also when it is on this list)',
  '    allow <path|prefix/> <N>   denylist entry N is a false positive in that file',
  '    identity <email|@domain>   when any is given, every author and committer e-mail has to match one',
  '    peruser <path>             this exact path may be a per-user file (STATE.md, HANDOFF.md, ghorc-profile.md ...)',
  '  --range <a..b>  scan that range now, as if it were pushed to a public remote (no range: commits not on any remote).',
  '                  --range=<a..b> works too; any other unknown option exits 2.',
  '  --baseline <remote>  run it once after --install-hook in a checkout whose <remote> is already public: the commits that its',
  '                  remote-tracking refs hold are recorded as already public for that remote\'s push URL(s), so the first push does',
  '                  not rescan them. Prints how many tips; no scan. Exit 2 when the remote does not exist, when the repository is',
  '                  shallow, or when a push URL differs from the read URL (compared exactly for a local path, normalised for a host',
  '                  URL). It cannot tell a remote re-pointed with git remote set-url from an unchanged one: never run it after',
  '                  git remote set-url; run git fetch --prune <remote> first if in doubt.',
  '  --preflight     print hook, copy, denylist and user-file state: "hook: installed|missing", "denylist: present|missing|empty|unparsable".',
  '  --install-hook  write .git/hooks/pre-push and the copy .git/' + COPY_NAME + ' (works from a linked worktree). With core.hooksPath',
  '                  or a foreign pre-push hook it writes the copy only and prints the lines to paste at the TOP of that hook (they save stdin',
  '                  once for the guard and for the rest of the hook), or a wrapper recipe for a hook that is not a shell script.',
  '  --ci            no secret: scan the tracked files for personal-data shapes (user names in home paths, unknown hosts, e-mail',
  '                  addresses, tracker ids, tracked per-user files); with GHORC_DENYLIST set also for the denylist. Prints neither',
  '                  terms nor content.',
  '  --show          print the matched denylist term and the name of a path or ref that holds it (never in CI).',
  '  Exit codes: 0 clean, 1 finding, 2 the guard cannot run. git push --no-verify skips the hook; the CI step is the backstop.',
  '  It makes no network call of its own; in a partial clone git itself may download the objects a scan needs.',
].join('\n');

const KNOWN_FLAGS = new Set(['--help', '-h', '--range', '--baseline', '--preflight', '--install-hook', '--ci', '--show']);

async function main(argv) {
  const say = (s) => process.stdout.write(`${s}\n`);
  const warn = (s) => process.stderr.write(`${s}\n`);
  if (argv.includes('--help') || argv.includes('-h')) {
    say(HELP);
    return EXIT_OK;
  }
  try {
    for (const a of argv) if (a.startsWith('-') && !KNOWN_FLAGS.has(a) && !a.startsWith('--range=') && !a.startsWith('--baseline=')) stop(`unknown option ${a.split('=')[0]} (see --help)`);
    const opts = { show: argv.includes('--show'), ci: argv.includes('--ci') };
    if (argv.includes('--install-hook')) return installHook(say, opts);
    if (argv.includes('--preflight')) return preflight(say, opts);
    const bl = argv.findIndex((a) => a === '--baseline' || a.startsWith('--baseline='));
    if (bl >= 0) {
      const remote = argv[bl].startsWith('--baseline=') ? argv[bl].slice(11) : argv[bl + 1];
      if (!remote || remote.startsWith('-')) stop('--baseline needs the name of a remote, such as origin');
      return baseline(remote, say);
    }
    if (opts.ci) {
      if (process.env.CI || process.env.GITHUB_ACTIONS) opts.show = false;
      const r = runCi(opts, say);
      if (!r.denylist) say('denylist pass: skipped (no denylist text in this run); pattern pass only.');
      if (r.findings.size) {
        say(`check-public --ci: ${r.findings.size} finding(s) in ${r.scanned} text files.`);
        printFindings(r.findings, opts, say);
        return EXIT_FOUND;
      }
      say(`check-public --ci: clean (${r.scanned} text files).`);
      return EXIT_OK;
    }
    const at = argv.findIndex((a) => a === '--range' || a.startsWith('--range='));
    if (at >= 0) {
      const value = argv[at].startsWith('--range=') ? argv[at].slice(8) : argv[at + 1];
      if (!value || value.startsWith('-')) stop('--range needs a value such as origin/main..HEAD');
      return await runRange(value, opts, warn);
    }
    const pos = argv.filter((a, i) => !a.startsWith('-') && !(i > 0 && argv[i - 1] === '--range'));
    if (pos.length) return await runHook(pos[0], pos[1], readStdin(), opts, warn);
    return await runRange('', opts, warn);
  } catch (e) {
    if (e instanceof Stop) {
      warn(`check-public: ${e.message}`);
      return EXIT_CANNOT;
    }
    warn(`check-public: cannot run: ${e && e.message ? e.message : e}`);
    return EXIT_CANNOT;
  }
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
