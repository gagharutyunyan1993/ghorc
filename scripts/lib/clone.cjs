'use strict';
// Worker clones (isolation.clone): `prepare` makes a clone of one commit of the project under <tmp>/clones-<root hash>/<name>
// (no remote, no hooks, own objects), `take` copies the clone's changed files into a worktree of the project (staged,
// uncommitted) and `drop` deletes the clone. The clone's content is written by an untrusted worker: git never runs with the
// clone's config (the trusted status uses the real .git with --work-tree <clone>), every copied file is checked with lstat and
// fstat, links and session-config paths are listed as not taken, and the intake is all-or-nothing.
// Each command returns { code, lines }: 0 done, 1 refused. tabs.cjs requires this file at load, so tabs.cjs and profile.cjs are
// required inside the functions that need them.
const crypto = require('node:crypto');
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, rootHash, atomicWrite, privateDir, isAlive } = require('./tmp.cjs');
const { canonPath } = require('./root.cjs');

const CLONE_ROLE_CHOICES = ['implementer', 'reviewer', 'reviewer-critical', 'scout', 'consult', 'media', 'log-reader'];
const DEFAULT_ROLES = ['implementer', 'reviewer', 'reviewer-critical', 'scout'];
const CONFIG_COMPONENTS = ['.claude', '.husky', '.githooks', '.vscode', '.idea', '.devcontainer', '.yarn'];
const CONFIG_BASENAMES = [
  'claude.md', 'claude.local.md', '.mcp.json', '.gitattributes', '.gitmodules', '.lfsconfig', '.envrc', '.env', '.env.*', '.npmrc',
  '.yarnrc', '.yarnrc.yml', '.pre-commit-config.yaml', '.pre-commit-hooks.yaml', 'lefthook.yml', 'lefthook.yaml', '.lefthook.yml',
  '.lefthook.yaml', 'lefthook-local.yml', 'lefthook-local.yaml',
  // programs that run at the next commit or install (hook runners and their config)
  '.lintstagedrc*', 'lint-staged.config.*', '.simple-git-hooks*', 'simple-git-hooks.*', 'commitlint.config.*', '.commitlintrc*', '.czrc',
  '.huskyrc*', 'husky.config.*', '.overcommit.yml',
  // package-manager files that steer the manager or run at install (.npmrc, .yarnrc and .yarnrc.yml are listed above)
  '.pnpmfile.cjs', 'pnpmfile.js', '.pnp.cjs', '.pnp.loader.mjs', 'bunfig.toml',
];
const TAKE_REF_PREFIX = 'refs/ghorc/takes/';
const SESSION_CONFIG = 'session config';
const SENSITIVE = 'sensitive (isolation.cloneSensitive)';
const MB = 1048576;
const NAME_RE = /^[a-z0-9-]{1,32}$/;
const HEX_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const STATES = ['preparing', 'ready', 'taken'];

// ---------------------------------------------------------------------------------------------------------------------
// Config, names and paths
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const iso = (cfg) => (cfg && isObj(cfg.isolation) ? cfg.isolation : {});
const strList = (v, d) => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : d);
const num = (v, d, lo, hi, whole) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi && (!whole || Number.isInteger(v)) ? v : d);
const fwd = (p) => String(p).replace(/\\/g, '/');

const cloneOn = (cfg) => iso(cfg).clone === true;
const cloneRoles = (cfg) => strList(iso(cfg).cloneRoles, DEFAULT_ROLES).filter((r) => CLONE_ROLE_CHOICES.includes(r));
const limits = (cfg) => ({
  fileMb: num(iso(cfg).cloneMaxFileMb, 10, 1, 1024),
  totalMb: num(iso(cfg).cloneMaxTotalMb, 200, 1, 10240),
  files: num(iso(cfg).cloneMaxFiles, 2000, 1, 100000, true),
});

// A worker name (not a lead) whose kind is in isolation.cloneRoles. Does not look at isolation.clone itself.
function isCloneWorker(cfg, name, leadPrefix) {
  const p = require('./tabs.cjs').parseName(name, leadPrefix === undefined ? 'lead-' : leadPrefix);
  return !!(p && p.ok && p.role === 'worker' && cloneRoles(cfg).includes(p.kind));
}

const leadPrefixOf = (cfg) => (cfg && isObj(cfg.capacity) && typeof cfg.capacity.leadNamePrefix === 'string' && cfg.capacity.leadNamePrefix) || 'lead-';

// D: used in its realpath form once it exists.
function clonesDir(root) {
  const d = path.join(tmpDir(), `clones-${rootHash(root)}`);
  try {
    return fs.realpathSync.native(d);
  } catch {
    return d;
  }
}
const metaDir = (root) => path.join(clonesDir(root), '.meta');
const cloneDir = (root, name) => path.join(clonesDir(root), String(name));
const entryPath = (root, name) => path.join(metaDir(root), `${name}.json`);
const notTakenPath = (root, name) => path.join(metaDir(root), `${name}.not-taken.txt`);
const nohooksDir = (root) => path.join(metaDir(root), 'nohooks');

const lstatOrNull = (p, o) => {
  try {
    return fs.lstatSync(p, o);
  } catch {
    return null;
  }
};
const sameDir = (a, b) => (process.platform === 'win32' ? fwd(a).toLowerCase() === fwd(b).toLowerCase() : fwd(a) === fwd(b));
const pluginRoot = () => fwd(path.resolve(__dirname, '..', '..'));
const sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');
// Names from the clone go to a terminal the lead reads: control characters are shown escaped, never raw.
const show = (s) => String(s).replace(/[\u0000-\u001f\u007f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
const mbText = (bytes) => (bytes / MB).toFixed(1);
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------------------------------------------------------------
// Registry
function validEntry(e, name) {
  if (!isObj(e) || e.v !== 1 || e.name !== name || !STATES.includes(e.state) || typeof e.root !== 'string') return false;
  if (typeof e.base !== 'string' || !HEX_RE.test(e.base) || typeof e.anchor !== 'string' || !HEX_RE.test(e.anchor)) return false;
  if (!Array.isArray(e.takes) || !Array.isArray(e.seeds)) return false;
  for (const t of e.takes) {
    if (!isObj(t) || !Number.isInteger(t.k) || !HEX_RE.test(String(t.commit)) || !HEX_RE.test(String(t.tree)) || !HEX_RE.test(String(t.parent))) return false;
  }
  if (e.intake !== null && !(isObj(e.intake) && typeof e.intake.dir === 'string' && typeof e.intake.branch === 'string')) return false;
  return true;
}

// The entry of <name>, or null (no such entry, unreadable, edited into something invalid, or .meta is not a real directory).
function readEntry(root, name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) return null;
  if (!privateDir(metaDir(root))) return null;
  try {
    const e = JSON.parse(fs.readFileSync(entryPath(root, name), 'utf8'));
    return validEntry(e, name) ? e : null;
  } catch {
    return null;
  }
}
const writeEntry = (root, e) => atomicWrite(entryPath(root, e.name), `${JSON.stringify(e, null, 2)}\n`);

function listEntries(root) {
  const entries = [];
  const orphans = [];
  const D = clonesDir(root);
  let names = [];
  try {
    names = fs.readdirSync(D, { withFileTypes: true });
  } catch {
    return { entries, orphans };
  }
  for (const d of names) {
    if (d.name === '.meta' || !d.isDirectory()) continue;
    if (!readEntry(root, d.name)) orphans.push(path.join(D, d.name));
  }
  try {
    for (const f of fs.readdirSync(metaDir(root))) {
      const m = /^([a-z0-9-]{1,32})\.json$/.exec(f);
      const e = m ? readEntry(root, m[1]) : null;
      if (e) entries.push(e);
    }
  } catch {
    /* no .meta */
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : 1));
  return { entries, orphans };
}

// ---------------------------------------------------------------------------------------------------------------------
// Paths: session config, sensitive globs, portable names
function globRe(glob) {
  let re = '';
  const g = String(glob);
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}
const globCache = new WeakMap();
function sensitiveGlobs(cfg) {
  const list = strList(iso(cfg).cloneSensitive, []);
  let c = globCache.get(list);
  if (!c) {
    c = list
      .map((s) => fwd(s.trim()).replace(/^\.\//, ''))
      .filter((s) => s && !s.split('/').includes('..'))
      .map((s) => ({ slash: s.includes('/'), re: globRe(s) }));
    globCache.set(list, c);
  }
  return c;
}
const baseMatch = (name, list) => list.some((b) => (b.includes('*') ? globRe(b).test(name) : b === name));

// One glob against one relative path with the rules of isolation.cloneSensitive (the same cleaning and matching as
// configPathReason): case-insensitive; a glob with "/" matches the whole path, one without matches any path component; a glob
// with a ".." component matches nothing. -> boolean
function globMatch(relPath, glob) {
  const g = fwd(String(glob).trim()).replace(/^\.\//, '');
  if (!g || g.split('/').includes('..')) return false;
  const rel = fwd(relPath);
  const re = globRe(g);
  return g.includes('/') ? re.test(rel) : rel.toLowerCase().split('/').some((c) => re.test(c));
}

// hooksRel: the real repository's core.hooksPath when it is a relative path inside the project, else null.
// -> 'session config' | 'sensitive (isolation.cloneSensitive)' | null
function configPathReason(p, cfg, hooksRel) {
  const rel = fwd(p);
  const comps = rel.toLowerCase().split('/');
  const base = comps[comps.length - 1];
  if (comps.some((c) => CONFIG_COMPONENTS.includes(c)) || baseMatch(base, CONFIG_BASENAMES)) return SESSION_CONFIG;
  if (typeof hooksRel === 'string' && hooksRel) {
    const h = hooksRel.toLowerCase();
    const l = rel.toLowerCase();
    if (l === h || l.startsWith(`${h}/`)) return SESSION_CONFIG;
  }
  for (const g of sensitiveGlobs(cfg)) {
    // a glob without "/" matches the basename anywhere (and, here, any directory name on the way: it refuses more)
    if (g.slash ? g.re.test(rel) : comps.some((c) => g.re.test(c))) return SENSITIVE;
  }
  return null;
}

const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i;
// True when the path cannot be checked out everywhere (applied on every platform). A component that looks like a Windows 8.3
// short name (NAME~1, NAME~2.EXT) is refused too: CLAUDE~1 may name the directory .claude, which the list of session config
// paths could not see (the spec names only git~<digits>; this refuses more).
function portableProblem(p) {
  const s = String(p);
  if (!s) return true;
  for (const c of s.split('/')) {
    if (!c || c === '.' || c === '..') return true;
    if (/^\.git[. ]*$/i.test(c) || /~\d+(?:\.|$)/.test(c)) return true;
    if (DEVICE.test(c.split('.')[0].replace(/ +$/, ''))) return true;
    if (/[. ]$/.test(c)) return true;
    if (/[<>:"|?*\\\u0000-\u001f]/.test(c)) return true;
  }
  return false;
}

function gitVersionOk(text) {
  const m = /(\d+)\.(\d+)/.exec(String(text || '').replace(/^\s*git version\s*/i, ''));
  if (!m) return false;
  const major = Number(m[1]);
  return major > 2 || (major === 2 && Number(m[2]) >= 41);
}

// ---------------------------------------------------------------------------------------------------------------------
// git: no shell, the environment without GIT_* (except GIT_EXEC_PATH), the empty hooks directory, a timeout
function gitEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^GIT_/i.test(k) && !/^GIT_EXEC_PATH$/i.test(k)) continue;
    env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  return Object.assign(env, extra || {});
}
const gitTimeout = () => Number(process.env.GHORC_CLONE_GIT_TIMEOUT_MS) || 600000;

// -> { code, out: Buffer, err: string }; code null when git did not run to the end (timeout, not found)
function runGit(args, o = {}) {
  const r = cp.spawnSync('git', args, {
    cwd: o.cwd,
    env: gitEnv(o.env),
    input: o.input,
    timeout: gitTimeout(),
    windowsHide: true,
    maxBuffer: 1 << 30,
  });
  const err = oneLine(r.stderr ? r.stderr.toString('utf8') : '') || (r.error ? oneLine(r.error.message) : '');
  return { code: r.status, out: r.stdout || Buffer.alloc(0), err };
}
const text = (r) => r.out.toString('utf8');
// git run for the project: `git -c core.hooksPath=<empty dir> [-C <root>] args`, working directory the project root
function g(root, args, o = {}) {
  const pre = o.hooks === false ? [] : ['-c', `core.hooksPath=${fwd(nohooksDir(root))}`];
  return runGit([...pre, '-C', root, ...args], { cwd: root, env: o.env, input: o.input });
}
// git against the real .git with the work tree elsewhere: never reads the work tree's own config. A path that is a gitlink in the
// base is never entered (a worker can put a .git there, and a nested repository's config can name programs): submodule.recurse
// and diff.ignoreSubmodules are fixed here for every call, and the status call adds --ignore-submodules=all.
function gTrusted(root, common, workTree, args, o = {}) {
  const pre = [
    '--git-dir', common, '-c', `core.hooksPath=${fwd(nohooksDir(root))}`, '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    '-c', 'submodule.recurse=false', '-c', 'diff.ignoreSubmodules=all',
    '-c', 'core.longpaths=true', ...(o.attrSource ? [`--attr-source=${o.attrSource}`] : []), ...(o.literal ? ['--literal-pathspecs'] : []),
    '--work-tree', workTree,
  ];
  return runGit([...pre, ...args], { cwd: root, env: o.env, input: o.input });
}

function gitVersion() {
  const r = runGit(['--version']);
  return r.code === 0 ? text(r).trim() : '';
}
const versionNumber = (v) => (/(\d+(?:\.\d+)+)/.exec(v) || [, v || 'unknown'])[1];

// ---------------------------------------------------------------------------------------------------------------------
// Texts
const C = {
  1: () => 'clone: isolation.clone is off in .claude/ghorc.json, so worker clones are not used.',
  2: (reason) => `clone: .claude/ghorc.json is invalid (${reason}); fix it first (node scripts/check-config.cjs).`,
  3: (n, roles) => `clone: ${n} is not a worker name whose role is in isolation.cloneRoles (${roles}).`,
  4: (v) => `clone: git ${v} is older than 2.41; clones need git --attr-source, which keeps a worker's .gitattributes from choosing filters. Update git.`,
  5: (n, state, D) => `clone: ${n} already has a clone (${state}) at ${D}/${n}; take its result, or drop it: node "${pluginRoot()}/scripts/clone.cjs" drop --name ${n}.`,
  '5b': (n, D) => `clone: ${D}/${n} exists without a registry entry; remove it by hand, then prepare again.`,
  6: (rev, msg) => `clone: ${rev} is not a commit in this repository (${msg}).`,
  7: (rev, paths, more) => `clone: ${rev} and this checkout's HEAD differ in session config paths, which a worker in the clone would load: ${paths}${more ? ` and ${more} more` : ''}. Bring this checkout to that config first (the owner works with it here), or base the clone on a revision without these changes.`,
  8: (p) => `clone: seed ${p} is not ignored by git in this checkout; only ignored paths (dependencies, build caches) can be seeded.`,
  9: (n, step, msg) => `clone: preparing ${n} failed at ${step}: ${msg}; the clone and its entry were removed.`,
  10: (n) => `clone: no clone named ${n} (node "${pluginRoot()}/scripts/clone.cjs" list shows them).`,
  11: (n) => `clone: ${n} is not ready (state preparing: a prepare is running or failed); drop it and prepare again.`,
  12: (n) => `clone: ${n} is still working; take its result after its report line (DONE or BLOCKED).`,
  13: (k, max) => `clone: ${k} changed files to take, more than isolation.cloneMaxFiles (${max}); nothing was taken. Generated files that belong in .gitignore are the usual cause; otherwise the owner raises the limit.`,
  14: (x, max) => `clone: ${x} MB of changed files, more than isolation.cloneMaxTotalMb (${max}); nothing was taken.`,
  15: (n) => `clone: the first take of ${n} needs --branch <new branch> (take makes a worktree at .claude/worktrees/<branch> from the base) or --into <an existing clean worktree>.`,
  16: (b, why) => `clone: branch ${b} ${why}; pick another name, or use --into <its worktree>.`,
  17: (dir) => `clone: ${dir} is not a worktree of this repository (git worktree list).`,
  18: (dir) => `clone: the intake ${dir} has uncommitted changes; commit or discard the previous take first.`,
  19: (k, n, branch, files, dir) => `clone: take #${k} of ${n} conflicts with ${branch} in ${files}; the intake is back as it was. To apply it by hand: git -C ${dir} cherry-pick --no-commit ${TAKE_REF_PREFIX}${n}, resolve the conflicts, then commit.`,
  20: (D, n) => `clone: ${D}/${n} is no longer a plain directory; nothing was read.`,
  21: (step, msg) => `clone: ${step} failed: ${typeof msg === 'string' ? msg : (msg && msg.err) || 'git failed'}; nothing was taken.`,
  22: (n) => `clone: ${n} still has a live tab; close it first.`,
  23: (n, k, m, D) => `clone: ${n} has ${k} changed files that were never taken and ${m} paths listed as not taken; take them, or drop --discard once the owner has seen the list (${D}/.meta/${n}.not-taken.txt).`,
  24: (D, n, code) => `clone: could not remove ${D}/${n} (${code}); close programs that use it and run drop again.`,
  25: (n, other) => `clone: the registry entry of ${n} belongs to ${other}; nothing was done.`,
  26: (p) => `clone: note: ${p} changed in this take; its scripts and hook settings run on this machine at the next npm or commit command, so read that diff before running anything.`,
  27: (n, pid, time, D) => `clone: ${n} is in use by another clone command (pid ${pid}, since ${time}); wait for it to end, or remove ${D}/.meta/${n}.lock if that process is gone.`,
  28: (D) => `clone: ${D}/.meta/nohooks is not an empty real directory; git is pointed at it for hooks, so it must hold nothing. Empty it and run the command again.`,
};

// ---------------------------------------------------------------------------------------------------------------------
// Safe file access in the clone (every path there is the worker's)
// Creates rel (a / separated path) under base, every component a real directory (not a link, not a file); throws otherwise.
function ensureRealDir(base, rel) {
  let cur = base;
  for (const c of rel.split('/').filter(Boolean)) {
    cur = path.join(cur, c);
    let st = lstatOrNull(cur);
    if (!st) {
      fs.mkdirSync(cur);
      st = fs.lstatSync(cur);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${rel} passes through a link or a file in the clone`);
  }
  return cur;
}
// A copy by content of a regular file into the clone; an existing regular file is replaced, anything else is an error.
function copyFileInto(src, dst) {
  const st = lstatOrNull(dst);
  if (st) {
    if (!st.isFile() || st.isSymbolicLink()) throw new Error(`${dst} is not a regular file`);
    fs.unlinkSync(dst);
  }
  fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
}

// ---------------------------------------------------------------------------------------------------------------------
// prepare
function seedRel(s) {
  const r = fwd(String(s).trim()).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!r || path.isAbsolute(r) || /^[A-Za-z]:/.test(r) || r.startsWith('/')) return null;
  const comps = r.split('/');
  if (comps.some((c) => !c || c === '.' || c === '..' || /^\.git$/i.test(c)) || portableProblem(r)) return null;
  return r;
}

function copySeed(srcRoot, dstRoot, rel, stats) {
  const src = path.join(srcRoot, ...rel.split('/'));
  const st = lstatOrNull(src);
  if (!st) return;
  const comps = rel.split('/');
  ensureRealDir(dstRoot, comps.slice(0, -1).join('/'));
  const walk = (s, d, lst) => {
    if (lst.isSymbolicLink()) {
      stats.links++;
    } else if (lst.isDirectory()) {
      const dst = lstatOrNull(d);
      if (!dst) fs.mkdirSync(d);
      else if (dst.isSymbolicLink() || !dst.isDirectory()) throw new Error(`${d} is not a directory`);
      for (const e of fs.readdirSync(s)) walk(path.join(s, e), path.join(d, e), fs.lstatSync(path.join(s, e)));
    } else if (lst.isFile()) {
      copyFileInto(s, d);
      stats.files++;
      stats.bytes += lst.size;
    } else {
      stats.links++;
    }
  };
  walk(src, path.join(dstRoot, ...comps), st);
}

function ensureMeta(root) {
  fs.mkdirSync(tmpDir(), { recursive: true });
  const raw = path.join(tmpDir(), `clones-${rootHash(root)}`);
  try {
    fs.mkdirSync(raw, { mode: 0o700 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  if (!privateDir(raw)) throw new Error(`${fwd(raw)} is not a private directory of this user`);
  const meta = metaDir(root);
  try {
    fs.mkdirSync(meta, { mode: 0o700 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  if (!privateDir(meta)) throw new Error(`${fwd(meta)} is not a private directory of this user`);
  fs.mkdirSync(nohooksDir(root), { recursive: true });
}

// The lock of one clone name: <D>/.meta/<name>.lock, made with the exclusive flag, holding "<pid> <ISO time>". A lock whose pid is
// not alive, or whose text cannot be read, is replaced silently. -> { release } | { line }
const lockFile = (root, name) => path.join(metaDir(root), `${name}.lock`);
function readLock(file) {
  try {
    const m = /^(\d+) (\S+)\s*$/.exec(fs.readFileSync(file, 'utf8'));
    return m ? { pid: Number(m[1]), time: m[2] } : null;
  } catch {
    return null;
  }
}
function acquireLock(root, name) {
  const file = lockFile(root, name);
  const busy = () => {
    const i = readLock(file);
    return { line: C[27](name, i ? i.pid : '?', i ? i.time : '?', fwd(clonesDir(root))) };
  };
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      } finally {
        fs.closeSync(fd);
      }
      return {
        release: () => {
          const held = readLock(file);
          if (held && held.pid === process.pid) {
            try {
              fs.rmSync(file, { force: true });
            } catch {
              /* a stale lock is replaced by the next command */
            }
          }
        },
      };
    } catch (e) {
      if (e.code !== 'EEXIST') return { line: C[21]('locking', oneLine(e && e.message)) };
    }
    const held = readLock(file);
    if (held && isAlive(held.pid)) return busy();
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* the second round reports it */
    }
  }
  return busy();
}
// <D>/.meta/nohooks is git's hooks directory in every call: it must be a real directory and hold nothing.
function nohooksProblem(root) {
  const d = nohooksDir(root);
  const st = lstatOrNull(d);
  try {
    if (st && st.isDirectory() && !st.isSymbolicLink() && fs.readdirSync(d).length === 0) return null;
  } catch {
    /* unreadable: refused below */
  }
  return C[28](fwd(clonesDir(root)));
}
// The start of prepare, take and drop of one name: the lock, then the hooks directory. -> { release } | { line }
function enter(root, name, create) {
  if (create) {
    try {
      ensureMeta(root);
    } catch (e) {
      return { line: C[9](name, 'the clones directory', oneLine(e && e.message) || 'failed') };
    }
  }
  const lock = acquireLock(root, name);
  if (lock.line) return lock;
  const prob = nohooksProblem(root);
  if (prob) {
    lock.release();
    return { line: prob };
  }
  return lock;
}

// Config problems of every command that works on a clone, as a refusal line or null.
function prepare(root, cfg, opts = {}) {
  const name = opts.name;
  const refuse = (line) => ({ code: 1, lines: [line] });
  if (cfg && cfg.invalid) return refuse(C[2](cfg.invalid));
  if (!cloneOn(cfg)) return refuse(C[1]());
  const profile = require('./profile.cjs');
  const prob = profile.pathProblem(root);
  if (prob) return refuse(prob);
  const parsed = require('./tabs.cjs').parseName(name, leadPrefixOf(cfg));
  const roles = cloneRoles(cfg);
  if (!parsed || !parsed.ok || parsed.role !== 'worker' || !roles.includes(parsed.kind)) return refuse(C[3](name, roles.join(', ')));
  const ver = gitVersion();
  if (!gitVersionOk(ver)) return refuse(C[4](versionNumber(ver.replace(/^git version\s*/i, ''))));
  // from here the name is locked and git's hooks directory checked (`git --version` above runs no repository code)
  const gate = enter(root, name, true);
  if (gate.line) return refuse(gate.line);
  try {
    return prepareRun(root, cfg, opts);
  } finally {
    gate.release();
  }
}

function prepareRun(root, cfg, opts) {
  const name = opts.name;
  const rev = opts.from;
  const refuse = (line) => ({ code: 1, lines: [line] });
  // 2
  const D = clonesDir(root);
  const clone = cloneDir(root, name);
  const existing = readEntry(root, name);
  if (existing) return refuse(C[5](name, existing.state, fwd(D)));
  if (lstatOrNull(clone)) return refuse(C['5b'](name, fwd(D)));
  const bR = g(root, ['rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`]);
  if (bR.code !== 0) return refuse(C[6](rev, bR.err || 'git failed'));
  const B = text(bR).trim();
  const aR = g(root, ['rev-parse', 'HEAD']);
  if (aR.code !== 0) return refuse(C[6]('HEAD', aR.err || 'git failed'));
  const A = text(aR).trim();

  // 3 the pre-start refusal: session config that differs between the lead's HEAD and B
  const hp = g(root, ['config', '--get', 'core.hooksPath'], { hooks: false }); // without our own override, which would answer
  const hooksRel = hooksPathRel(hp.code === 0 ? text(hp).trim() : '');
  const dR = g(root, ['diff', '--name-only', '-z', '--no-renames', A, B]);
  if (dR.code !== 0) return refuse(C[6](rev, dR.err || 'git diff failed'));
  const hits = [];
  for (const b of splitNul(dR.out)) {
    const p = decodePath(b);
    if (p === null) continue;
    const l = p.toLowerCase();
    if (l === '.claude/ghorc.json' || l.startsWith('.claude/ghorc-out/')) continue;
    if (configPathReason(p, cfg, hooksRel)) hits.push(p);
  }
  if (hits.length) return refuse(C[7](rev, hits.slice(0, 10).map(show).join(', '), Math.max(0, hits.length - 10)));

  // 4 seeds
  const seeds = strList(iso(cfg).cloneSeed, []);
  const seedRels = [];
  for (const s of seeds) {
    const r = seedRel(s);
    if (!r) return refuse(C[8](s));
    const ci = g(root, ['check-ignore', '-q', '--', r]);
    if (ci.code !== 0) return refuse(C[8](s));
    seedRels.push(r);
  }

  // 5-10
  const entry = { v: 1, name, root: canonPath(root), from: rev, base: B, anchor: A, state: 'preparing', created: new Date().toISOString(), ghorcJson: null, seeds: seedRels, intake: null, takes: [] };
  let step = 'the registry entry';
  try {
    ensureMeta(root);
    writeEntry(root, entry);
    const Dn = clonesDir(root);
    const cl = path.join(Dn, name);
    step = 'git init';
    let r = runGit(['init', '-q', '--template=', fwd(cl)], { cwd: root });
    if (r.code !== 0) throw new Error(r.err || 'git init failed');
    step = 'the clone config';
    const cc = (key, val) => {
      const x = runGit(['-C', cl, 'config', key, val], { cwd: root });
      if (x.code !== 0) throw new Error(x.err || `git config ${key} failed`);
    };
    for (const key of ['core.autocrlf', 'core.eol']) {
      const v = g(root, ['config', '--get', key]);
      if (v.code === 0) cc(key, text(v).trim());
    }
    if (process.platform === 'win32') cc('core.longpaths', 'true');
    fs.mkdirSync(path.join(cl, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(cl, '.git', 'info', 'exclude'), `.claude/ghorc-out/\n${seedRels.map((s) => `/${s}`).join('\n')}${seedRels.length ? '\n' : ''}`);
    step = 'fetch';
    const hooks = ['-c', `core.hooksPath=${fwd(nohooksDir(root))}`];
    r = runGit([...hooks, '-C', cl, 'fetch', '-q', '--no-tags', root, `+${B}:refs/heads/work`], { cwd: root });
    if (r.code !== 0) throw new Error(r.err || 'git fetch failed');
    step = 'checkout';
    r = runGit([...hooks, '-C', cl, 'checkout', '-q', 'work'], { cwd: root, env: { GIT_LFS_SKIP_SMUDGE: '1' } });
    if (r.code !== 0) throw new Error(r.err || 'git checkout failed');
    step = 'copying .claude/ghorc.json';
    const srcCfg = path.join(root, '.claude', 'ghorc.json');
    const data = fs.readFileSync(srcCfg);
    ensureRealDir(cl, '.claude');
    copyFileInto(srcCfg, path.join(cl, '.claude', 'ghorc.json'));
    entry.ghorcJson = sha1(data);
    step = 'copying the seeds';
    const stats = { files: 0, bytes: 0, links: 0 };
    for (const s of seedRels) copySeed(root, cl, s, stats);
    step = 'the registry entry';
    entry.state = 'ready';
    writeEntry(root, entry);
    return { code: 0, lines: prepareLines(root, cfg, entry, cl, rev, B, A, seeds, stats) };
  } catch (e) {
    try {
      fs.rmSync(cloneDir(root, name), { recursive: true, force: true });
    } catch {
      /* reported below as removed; a leftover shows as an orphan in list */
    }
    try {
      fs.rmSync(entryPath(root, name), { force: true });
    } catch {
      /* ignore */
    }
    return refuse(C[9](name, step, oneLine(e && e.message) || 'failed'));
  }
}

function prepareLines(root, cfg, entry, cl, rev, B, A, seeds, stats) {
  const O = require('./profile.cjs').outboxDir(root);
  const n = entry.name;
  const lines = [
    `clone: ${fwd(cl)}`,
    `base: ${rev} ${B}`,
    `brief: ${O}/${n}-brief.md`,
    `report: ${O}/${n}.md`,
    `start: --cwd ${fwd(cl)} with the words of node "${pluginRoot()}/scripts/worker-profile.cjs" --args`,
  ];
  if (A === B) {
    const st = g(root, ['status', '--porcelain', '-z', '--untracked-files=no']);
    const changed = st.code === 0 && splitNul(st.out).some((b) => b.toString('utf8').slice(3).toLowerCase() !== '.claude/ghorc.json');
    if (changed) lines.push(`note: uncommitted changes of this checkout are not in the clone (it is made from ${rev})`);
  }
  if (seeds.length) lines.push(`note: seeds copied: ${stats.files} files, ${mbText(stats.bytes)} MB; ${stats.links} links skipped`);
  const lt = g(root, ['ls-tree', '-r', '-z', '--full-tree', B]);
  if (lt.code === 0) {
    const subs = parseLsTree(lt.out).filter((e) => e.mode === '160000').map((e) => e.path);
    if (subs.length) lines.push(`note: the base has submodules (${subs.map(show).join(', ')}); their content is not in the clone and is never taken`);
  }
  const ga = g(root, ['cat-file', 'blob', `${B}:.gitattributes`]);
  if (ga.code === 0 && /filter=lfs/.test(text(ga))) lines.push('note: the base uses Git LFS; the clone holds pointer files only');
  return lines;
}

// core.hooksPath as a relative path inside the project (`/` separated, no leading ./), else null
function hooksPathRel(v) {
  const s = fwd(String(v || '').trim());
  if (!s || s.startsWith('~') || path.isAbsolute(s) || /^[A-Za-z]:/.test(s)) return null;
  const n = path.posix.normalize(s).replace(/^\.\//, '').replace(/\/+$/, '');
  return !n || n === '.' || n.startsWith('../') || n === '..' ? null : n;
}

// ---------------------------------------------------------------------------------------------------------------------
// git output parsing
function splitNul(buf) {
  const parts = [];
  let s = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) {
      parts.push(buf.subarray(s, i));
      s = i + 1;
    }
  }
  if (s < buf.length) parts.push(buf.subarray(s));
  return parts;
}
// A path that is valid UTF-8 and survives the round trip; null otherwise (git gave bytes a string cannot carry).
function decodePath(b) {
  const s = b.toString('utf8');
  return Buffer.from(s, 'utf8').equals(b) ? s : null;
}
// ls-tree -r -z: `<mode> <type> <sha>\t<path>` records
function parseLsTree(buf) {
  const out = [];
  for (const b of splitNul(buf)) {
    const tab = b.indexOf(9);
    if (tab < 0) continue;
    const meta = b.subarray(0, tab).toString('utf8').split(' ');
    const p = decodePath(b.subarray(tab + 1));
    if (p !== null && meta.length === 3) out.push({ mode: meta[0], path: p });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// compute: what is in the clone's work tree against the base, as a tree of the files that may be taken
function checkCloneDir(root, name) {
  const D = clonesDir(root);
  const c = path.join(D, name);
  const st = lstatOrNull(c);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  try {
    return sameDir(fs.realpathSync.native(c), c);
  } catch {
    return false;
  }
}

// True when the clone holds anything at a gitlink path of the base other than an empty real directory (names only are read).
function gitlinkUsed(cl, p) {
  const comps = p.split('/');
  let cur = cl;
  for (let i = 0; i < comps.length - 1; i++) {
    cur = path.join(cur, comps[i]);
    const st = lstatOrNull(cur);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return !!st; // a link on the way: do not look
  }
  const st = lstatOrNull(path.join(cur, comps[comps.length - 1]));
  if (!st) return false;
  if (st.isSymbolicLink() || !st.isDirectory()) return true;
  try {
    return fs.readdirSync(path.join(cur, comps[comps.length - 1])).length > 0;
  } catch {
    return true;
  }
}

// Phase A of the copy: parents are real directories, the file is a plain unlinked file within the size limit.
// -> { reason } | { st } (bigint lstat)
function checkFile(cl, p, maxBytes) {
  const comps = p.split('/');
  let cur = cl;
  for (let i = 0; i < comps.length - 1; i++) {
    cur = path.join(cur, comps[i]);
    const st = lstatOrNull(cur);
    if (!st) return { reason: 'changed while reading' };
    if (st.isSymbolicLink()) return { reason: 'link in path' };
    if (!st.isDirectory()) return { reason: 'changed while reading' };
  }
  const st = lstatOrNull(path.join(cl, ...comps), { bigint: true });
  if (!st) return { reason: 'changed while reading' };
  if (st.isSymbolicLink()) return { reason: 'symlink' };
  if (!st.isFile()) return { reason: 'not a regular file' };
  if (st.nlink > 1n) return { reason: 'hard link' };
  if (maxBytes !== null && st.size > BigInt(Math.floor(maxBytes))) return { reason: `too large (${mbText(Number(st.size))} MB, isolation.cloneMaxFileMb is ${maxBytes / MB})` };
  return { st };
}

// Phase C: copy one file into snap with the checks again and an fstat on the open descriptor.
// -> null (copied) | a reason
function copyOne(cl, snap, p, st0) {
  const again = checkFile(cl, p, null);
  if (again.reason) return again.reason;
  const src = path.join(cl, ...p.split('/'));
  let fd = null;
  let out = null;
  const dst = path.join(snap, ...p.split('/'));
  try {
    // O_NONBLOCK: a file swapped for a FIFO after the lstat must not block the open
    fd = fs.openSync(src, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const fs1 = fs.fstatSync(fd, { bigint: true });
    if (!fs1.isFile() || fs1.nlink !== 1n || fs1.dev !== st0.dev || fs1.ino !== st0.ino || fs1.size !== st0.size) return 'changed while reading';
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    out = fs.openSync(dst, 'wx', 0o600);
    const buf = Buffer.alloc(Math.min(Number(st0.size) + 1, 1 << 20) || 1);
    const limit = Number(st0.size);
    let total = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > limit) return 'changed while reading';
      fs.writeSync(out, buf, 0, n);
    }
    const fs2 = fs.fstatSync(fd, { bigint: true });
    if (total !== limit || fs2.size !== fs1.size || fs2.mtimeNs !== fs1.mtimeNs || fs2.nlink !== 1n) return 'changed while reading';
    fs.closeSync(out);
    out = null;
    try {
      fs.chmodSync(dst, Number(st0.mode) & 0o111 ? 0o755 : 0o644);
    } catch {
      /* the mode of a file on a file system without modes */
    }
    return null;
  } catch {
    return 'changed while reading';
  } finally {
    for (const f of [fd, out]) {
      if (f !== null) {
        try {
          fs.closeSync(f);
        } catch {
          /* closed */
        }
      }
    }
  }
}

// -> { ok: true, tree, written: [paths], deleted: [paths], notTaken: [{ path, reason }], base } | { ok: false, line }
function compute(root, cfg, entry, workDir) {
  const name = entry.name;
  const D = clonesDir(root);
  const cl = path.join(D, name);
  if (!checkCloneDir(root, name)) return { ok: false, line: C[20](fwd(D), name) };
  const B = entry.base;
  const fail = (step, r) => ({ ok: false, line: C[21](step, (r && r.err) || 'git failed') });
  const lim = limits(cfg);

  const lt = g(root, ['ls-tree', '-r', '-z', '--full-tree', B]);
  if (lt.code !== 0) return fail('git ls-tree', lt);
  const baseModes = new Map();
  const gitlinks = [];
  for (const e of parseLsTree(lt.out)) {
    baseModes.set(e.path, e.mode);
    if (e.mode === '160000') gitlinks.push(e.path);
  }
  const cr =g(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (cr.code !== 0) return fail('git rev-parse --git-common-dir', cr);
  const common = text(cr).trim();
  const hp = g(root, ['config', '--get', 'core.hooksPath'], { hooks: false });
  const hooksRel = hooksPathRel(hp.code === 0 ? text(hp).trim() : '');

  const i1 = path.join(workDir, 'i1');
  const rt = gTrusted(root, common, cl, ['read-tree', B], { env: { GIT_INDEX_FILE: i1 } });
  if (rt.code !== 0) return fail('git read-tree', rt);
  const stR = gTrusted(root, common, cl, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=all'], { env: { GIT_INDEX_FILE: i1 }, attrSource: B });
  if (stR.code !== 0) return fail('git status', stR);

  // classify, first match wins
  const notTaken = [];
  const deleted = [];
  const cands = [];
  const ghorcSame = () => {
    const f = checkFile(cl, '.claude/ghorc.json', 1 << 20);
    if (!f.st) return false;
    try {
      return sha1(fs.readFileSync(path.join(cl, '.claude', 'ghorc.json'))) === entry.ghorcJson;
    } catch {
      return false;
    }
  };
  for (const rec of splitNul(stR.out)) {
    if (rec.length < 4) continue;
    const X = String.fromCharCode(rec[0]);
    const Y = String.fromCharCode(rec[1]);
    const raw = rec.subarray(3);
    const dec = decodePath(raw);
    const shown = dec === null ? raw.toString('latin1') : dec;
    const untracked = X === '?' && Y === '?';
    if (!untracked && Y === ' ') continue; // the X column is noise (V6)
    if (dec === null) {
      notTaken.push({ path: shown, reason: 'not a portable path' });
      continue;
    }
    let p = dec;
    const isDir = untracked && p.endsWith('/');
    if (isDir) p = p.slice(0, -1);
    const lower = p.toLowerCase();
    if (lower.startsWith('.claude/ghorc-out/')) continue;
    if (lower === '.claude/ghorc.json' && !isDir && ghorcSame()) continue;
    if (portableProblem(p)) {
      notTaken.push({ path: p, reason: 'not a portable path' });
      continue;
    }
    if (isDir) {
      notTaken.push({ path: p, reason: 'nested repository' });
      continue;
    }
    const bm = baseModes.get(p);
    if (bm === '160000') {
      notTaken.push({ path: p, reason: 'submodule' });
      continue;
    }
    const why = configPathReason(p, cfg, hooksRel);
    if (why) {
      notTaken.push({ path: p, reason: why });
      continue;
    }
    if (!untracked && Y === 'D') {
      deleted.push(p);
      continue;
    }
    if (bm === '120000' && (Y === 'M' || Y === 'T')) {
      notTaken.push({ path: p, reason: 'symlink' });
      continue;
    }
    if (untracked || Y === 'M' || Y === 'T') cands.push(p);
    else notTaken.push({ path: p, reason: 'changed while reading' });
  }

  // A gitlink of the base is never entered by git here (--ignore-submodules=all), so a nested repository a worker put there would
  // not be listed by status: any gitlink path that is not an empty real directory in the clone is listed as a submodule.
  const listed = new Set(notTaken.map((x) => x.path));
  for (const gl of gitlinks) if (!listed.has(gl) && gitlinkUsed(cl, gl)) notTaken.push({ path: gl, reason: 'submodule' });

  if (cands.length > lim.files) return { ok: false, line: C[13](cands.length, lim.files) };
  let sum = 0;
  for (const p of cands) {
    const st = lstatOrNull(path.join(cl, ...p.split('/')));
    if (st) sum += st.size;
  }
  if (sum > lim.totalMb * MB) return { ok: false, line: C[14](mbText(sum), lim.totalMb) };

  // phase A: lstat checks
  const maxBytes = lim.fileMb * MB;
  const stats = new Map();
  let survivors = [];
  for (const p of cands) {
    const r = checkFile(cl, p, maxBytes);
    if (r.reason) notTaken.push({ path: p, reason: r.reason });
    else {
      stats.set(p, r.st);
      survivors.push(p);
    }
  }

  // case collisions: against the base (paths and directories that stay) and among the written paths
  const delSet = new Set(deleted);
  const baseLower = new Map(); // lower-case path or directory prefix -> Set of spellings that stay
  for (const bp of baseModes.keys()) {
    if (delSet.has(bp)) continue;
    const comps = bp.split('/');
    for (let i = 1; i <= comps.length; i++) {
      const q = comps.slice(0, i).join('/');
      const k = q.toLowerCase();
      if (!baseLower.has(k)) baseLower.set(k, new Set());
      baseLower.get(k).add(q);
    }
  }
  const spelled = new Map(); // lower-case -> Map(spelling -> [written paths])
  for (const p of survivors) {
    const comps = p.split('/');
    for (let i = 1; i <= comps.length; i++) {
      const q = comps.slice(0, i).join('/');
      const k = q.toLowerCase();
      if (!spelled.has(k)) spelled.set(k, new Map());
      const m = spelled.get(k);
      if (!m.has(q)) m.set(q, []);
      m.get(q).push(p);
    }
  }
  const collide = new Map();
  for (const p of survivors) {
    const comps = p.split('/');
    for (let i = 1; i <= comps.length && !collide.has(p); i++) {
      const q = comps.slice(0, i).join('/');
      const k = q.toLowerCase();
      const b = baseLower.get(k);
      if (b && !b.has(q)) {
        collide.set(p, [...b][0]);
        break;
      }
      const m = spelled.get(k);
      if (m && m.size > 1) {
        const other = [...m.keys()].find((s) => s !== q);
        collide.set(p, other);
      }
    }
  }
  survivors = survivors.filter((p) => {
    if (collide.has(p)) {
      notTaken.push({ path: p, reason: `case collision with ${collide.get(p)}` });
      return false;
    }
    return true;
  });

  // phase C: copy into the snapshot
  const snap = path.join(workDir, 'snap');
  fs.mkdirSync(snap, { recursive: true });
  const written = [];
  for (const p of survivors) {
    const reason = copyOne(cl, snap, p, stats.get(p));
    if (reason) notTaken.push({ path: p, reason });
    else written.push(p);
  }

  // the tree: removals first, then the copies, on a temp index of the base
  const i2 = path.join(workDir, 'i2');
  const env2 = { GIT_INDEX_FILE: i2 };
  let r = gTrusted(root, common, snap, ['read-tree', B], { env: env2 });
  if (r.code !== 0) return fail('git read-tree', r);
  if (deleted.length) {
    r = gTrusted(root, common, snap, ['update-index', '--force-remove', '-z', '--stdin'], { env: env2, input: Buffer.from(`${deleted.join('\0')}\0`, 'utf8') });
    if (r.code !== 0) return fail('git update-index', r);
  }
  if (written.length) {
    const list = path.join(workDir, 'add.nul');
    fs.writeFileSync(list, `${written.join('\0')}\0`);
    r = gTrusted(root, common, snap, ['add', '-f', `--pathspec-from-file=${fwd(list)}`, '--pathspec-file-nul'], { env: env2, attrSource: B, literal: true });
    if (r.code !== 0) return fail('git add', r);
  }
  r = gTrusted(root, common, snap, ['write-tree'], { env: env2 });
  if (r.code !== 0) return fail('git write-tree', r);
  const tree = text(r).trim();
  if (!HEX_RE.test(tree)) return fail('git write-tree', { err: 'no tree id' });
  return { ok: true, tree, written, deleted, notTaken };
}

// ---------------------------------------------------------------------------------------------------------------------
// take / drop
// The checks both commands start with. -> { line } | { entry }
function openEntry(root, name) {
  const entry = readEntry(root, name);
  if (!entry) return { line: C[10](name) };
  if (entry.root !== canonPath(root)) return { line: C[25](name, entry.root) };
  return { entry };
}

// The live row named <name> in the tab list: { row } (row null when there is none) or { unreadable: true }.
function liveRow(root, name) {
  let live = null;
  try {
    live = require('./tabs.cjs').readLive(process.env, root);
  } catch {
    live = null;
  }
  if (!live || !Array.isArray(live.entries)) return { unreadable: true };
  return { row: live.entries.find((e) => String(e.name).toLowerCase() === name) || null };
}

function worktrees(root) {
  const r = g(root, ['worktree', 'list', '--porcelain']);
  if (r.code !== 0) return [];
  return text(r).split(/\r?\n/).filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9));
}

function notTakenFile(root, entry, header, notTaken) {
  const body = notTaken.map((x) => `${x.reason}\t${show(x.path)}`);
  atomicWrite(notTakenPath(root, entry.name), `${[header, ...body].join('\n')}\n`);
}

function notTakenLines(root, name, notTaken) {
  if (!notTaken.length) return [];
  return [
    `not taken (tell the owner; the files stay in ${fwd(clonesDir(root))}/${name} until drop): ${notTaken.length}`,
    ...notTaken.map((x) => `- ${show(x.path)}: ${x.reason}`),
  ];
}

// take and drop of an existing entry run under its lock; a name without an entry goes straight on to the refusal (C-10).
function locked(root, name, run) {
  if (!readEntry(root, name)) return run();
  const gate = enter(root, name, false);
  if (gate.line) return { code: 1, lines: [gate.line] };
  try {
    return run();
  } finally {
    gate.release();
  }
}
const take = (root, cfg, opts = {}) => locked(root, opts.name, () => takeRun(root, cfg, opts));
const drop = (root, cfg, opts = {}) => locked(root, opts.name, () => dropRun(root, cfg, opts));

function takeRun(root, cfg, opts = {}) {
  const name = opts.name;
  const refuse = (line, extra = []) => ({ code: 1, lines: [...extra, line] });
  const o = openEntry(root, name);
  if (o.line) return refuse(o.line);
  const entry = o.entry;
  if (entry.state === 'preparing') return refuse(C[11](name));
  if (cfg && cfg.invalid) return refuse(C[2](cfg.invalid));
  const ver = gitVersion();
  if (!gitVersionOk(ver)) return refuse(C[4](versionNumber(ver.replace(/^git version\s*/i, ''))));
  const D = clonesDir(root);
  const Df = fwd(D);
  if (!checkCloneDir(root, name)) return refuse(C[20](Df, name));

  const pre = [];
  // opts.noLiveCheck (the unattended runner: its worker is a headless session, there is no tab to look at) skips the tab list
  const live = opts.noLiveCheck === true ? { row: null } : liveRow(root, name);
  if (live.row && String(live.row.status).toLowerCase() === 'working') return refuse(C[12](name));
  if (live.unreadable) pre.push(`note: the tab list could not be read; take only after ${name}'s report line.`);

  let W = null;
  try {
    W = fs.mkdtempSync(path.join(metaDir(root), `${name}.take-`));
    const c = compute(root, cfg, entry, W);
    if (!c.ok) return refuse(c.line, pre);
    const B = entry.base;
    const k = entry.takes.length + 1;
    const last = entry.takes[entry.takes.length - 1] || null;
    const rec = entry.intake;

    // which intake: options name one, else the recorded one
    let target = null;
    if (opts.into) target = { kind: 'into', dir: path.resolve(opts.into) };
    else if (opts.branch && !(rec && rec.branch === opts.branch)) target = { kind: 'branch', branch: opts.branch };
    else if (rec) target = { kind: 'recorded' };
    const sameIntake = !!(rec && target && (target.kind === 'recorded' || (target.kind === 'into' && sameDir(canonPath(target.dir), canonPath(rec.dir)))));

    // 4 the parent and "nothing new"
    const useLast = !!(last && sameIntake && !opts.full);
    const P = useLast ? last.commit : B;
    let pTree;
    if (useLast) pTree = last.tree;
    else {
      const t = g(root, ['rev-parse', '--verify', '--end-of-options', `${B}^{tree}`]);
      if (t.code !== 0) return refuse(C[21]('git rev-parse', t.err ? { err: t.err } : null), pre);
      pTree = text(t).trim();
    }
    const iso8601 = new Date().toISOString();
    if (c.tree === pTree) {
      const since = useLast ? `take #${last.k}` : `the base ${B.slice(0, 7)}`;
      notTakenFile(root, entry, `# ${name} nothing new since ${since} ${iso8601}; the files stay in ${Df}/${name} until drop`, c.notTaken);
      return { code: 0, lines: [...pre, `take ${name}: nothing new since ${since}.`, ...notTakenLines(root, name, c.notTaken)] };
    }

    // 6 (before the commit object is made: every refusal about the intake leaves no ref behind)
    if (!target) return refuse(C[15](name), pre);
    let intakeDir;
    let intakeBranch = '';
    let newBranch = null;
    if (target.kind === 'branch') {
      const b = String(target.branch);
      const cf = g(root, ['check-ref-format', '--branch', b]);
      if (b.startsWith('-') || cf.code !== 0 || text(cf).trim() !== b) return refuse(C[16](b, 'is not a valid branch name'), pre);
      if (g(root, ['rev-parse', '-q', '--verify', `refs/heads/${b}`]).code === 0) return refuse(C[16](b, 'already exists'), pre);
      newBranch = b;
      intakeDir = fwd(path.join(root, '.claude', 'worktrees', b.replace(/\//g, '-')));
      intakeBranch = b;
    } else {
      const want = target.kind === 'recorded' ? rec.dir : target.dir;
      const listed = worktrees(root).find((w) => sameDir(canonPath(w), canonPath(want)));
      const inside = (() => {
        const a = canonPath(want);
        const d = canonPath(D);
        return sameDir(a, d) || fwd(a).toLowerCase().startsWith(`${fwd(d).toLowerCase()}/`);
      })();
      if (!listed || inside) return refuse(C[17](fwd(want)), pre);
      intakeDir = fwd(listed);
      const sb = g(root, ['-C', intakeDir, 'symbolic-ref', '-q', '--short', 'HEAD']);
      intakeBranch = sb.code === 0 ? text(sb).trim() : target.kind === 'recorded' ? rec.branch : 'HEAD';
      const stI = g(root, ['-C', intakeDir, 'status', '--porcelain', '--untracked-files=all']);
      if (stI.code !== 0) return refuse(C[21]('git status of the intake', stI), pre);
      if (stI.out.length) return refuse(C[18](intakeDir), pre);
    }

    // 5 the commit object and its ref
    const ct = g(root, ['-c', 'user.name=ghorc', '-c', 'user.email=ghorc@localhost', '-c', 'commit.gpgsign=false', 'commit-tree', c.tree, '-p', P, '-m', `ghorc take ${name} #${k}`]);
    if (ct.code !== 0) return refuse(C[21]('git commit-tree', ct), pre);
    const K = text(ct).trim();
    const ur = g(root, ['update-ref', `${TAKE_REF_PREFIX}${name}`, K]);
    if (ur.code !== 0) return refuse(C[21]('git update-ref', ur), pre);

    // 6 the new intake worktree
    if (newBranch) {
      const wa = g(root, ['worktree', 'add', '-b', newBranch, intakeDir, B], { hooks: false });
      if (wa.code !== 0) return refuse(C[21]('git worktree add', wa), pre);
    }

    // 7 apply, staged and uncommitted; a failure puts the intake back
    const ident = ['-c', 'user.name=ghorc', '-c', 'user.email=ghorc@localhost'];
    const cpk = g(root, [...ident, '-C', intakeDir, 'cherry-pick', '--no-commit', K]);
    const undo = () => g(root, ['-C', intakeDir, 'reset', '-q', '--merge']);
    if (cpk.code !== 0) {
      const un = g(root, ['-C', intakeDir, 'diff', '--name-only', '-z', '--diff-filter=U']);
      const files = splitNul(un.out).map((b) => show(b.toString('utf8')));
      undo();
      if (!files.length) return refuse(C[21]('git cherry-pick', cpk), pre);
      return refuse(C[19](k, name, intakeBranch, files.join(', '), intakeDir), pre);
    }

    // 8 record
    try {
      entry.takes.push({ k, at: iso8601, commit: K, tree: c.tree, parent: P, intake: intakeDir, written: c.written.length, deleted: c.deleted.length, notTaken: c.notTaken.length });
      entry.state = 'taken';
      entry.intake = { dir: intakeDir, branch: intakeBranch };
      writeEntry(root, entry);
      notTakenFile(root, entry, `# ${name} take #${k} ${iso8601}; the files stay in ${Df}/${name} until drop`, c.notTaken);
    } catch (e) {
      undo();
      return refuse(C[21]('recording the take', { err: oneLine(e && e.message) }), pre);
    }
    return {
      code: 0,
      lines: [
        ...pre,
        `take ${name} #${k}: ${c.written.length} files written, ${c.deleted.length} deleted, staged in ${intakeDir} (branch ${intakeBranch}); nothing is committed.`,
        `review: git -C ${intakeDir} diff --cached`,
        ...[...c.written, ...c.deleted].filter((p) => p.split('/').pop().toLowerCase() === 'package.json').sort().map((p) => C[26](show(p))),
        ...notTakenLines(root, name, c.notTaken),
      ],
    };
  } catch (e) {
    return refuse(C[21]('take', { err: oneLine(e && e.message) }), pre);
  } finally {
    if (W) {
      try {
        fs.rmSync(W, { recursive: true, force: true });
      } catch {
        /* a leftover work directory is harmless */
      }
    }
  }
}

function dropRun(root, cfg, opts = {}) {
  const name = opts.name;
  const refuse = (line, extra = []) => ({ code: 1, lines: [...extra, line] });
  const o = openEntry(root, name);
  if (o.line) return refuse(o.line);
  const entry = o.entry;
  const D = clonesDir(root);
  const Df = fwd(D);
  const pre = [];
  const live = opts.noLiveCheck === true ? { row: null } : liveRow(root, name);
  if (live.row) return refuse(C[22](name));
  if (live.unreadable) pre.push(`note: the tab list could not be read; drop only after ${name}'s tab is closed.`);

  if (entry.state !== 'preparing' && !opts.discard) {
    if (cfg && cfg.invalid) return refuse(C[2](cfg.invalid), pre);
    if (!checkCloneDir(root, name)) return refuse(C[20](Df, name), pre);
    let W = null;
    try {
      W = fs.mkdtempSync(path.join(metaDir(root), `${name}.take-`));
      const c = compute(root, cfg, entry, W);
      if (!c.ok) return refuse(c.line, pre);
      const last = entry.takes[entry.takes.length - 1] || null;
      let prevTree;
      if (last) prevTree = last.tree;
      else {
        const t = g(root, ['rev-parse', '--verify', '--end-of-options', `${entry.base}^{tree}`]);
        if (t.code !== 0) return refuse(C[21]('git rev-parse', t), pre);
        prevTree = text(t).trim();
      }
      if (c.tree !== prevTree || c.notTaken.length) {
        let k = 0;
        if (c.tree !== prevTree) {
          const df = g(root, ['diff', '--name-only', '-z', '--no-renames', prevTree, c.tree]);
          k = df.code === 0 ? splitNul(df.out).length : c.written.length + c.deleted.length;
        }
        return refuse(C[23](name, k, c.notTaken.length, Df), pre);
      }
    } catch (e) {
      return refuse(C[21]('drop', { err: oneLine(e && e.message) }), pre);
    } finally {
      if (W) {
        try {
          fs.rmSync(W, { recursive: true, force: true });
        } catch {
          /* harmless */
        }
      }
    }
  }
  try {
    fs.rmSync(cloneDir(root, name), { recursive: true, force: true });
  } catch (e) {
    return refuse(C[24](Df, name, (e && e.code) || oneLine(e && e.message)), pre);
  }
  for (const f of [entryPath(root, name), notTakenPath(root, name)]) {
    try {
      fs.rmSync(f, { force: true });
    } catch {
      /* the entry of a removed clone is read as missing at the next list */
    }
  }
  const ur = g(root, ['update-ref', '-d', `${TAKE_REF_PREFIX}${name}`]);
  const tail = 'the intake and its branch are untouched.';
  return {
    code: 0,
    lines: [
      ...pre,
      ur.code === 0
        ? `dropped ${name}: ${Df}/${name} removed, ${TAKE_REF_PREFIX}${name} deleted; ${tail}`
        : `dropped ${name}: ${Df}/${name} removed; ${TAKE_REF_PREFIX}${name} could not be deleted (${ur.err || 'git failed'}); ${tail}`,
    ],
  };
}

// The paths of the clone that differ from its base and are session config (the `session config` entries of compute's not-taken
// list: what a new session started in the clone would load). Read-only: compute runs in its own mkdtemp, nothing is staged or
// recorded. -> { paths: [sorted paths] } | { problem: <C text> }
function configDrift(root, cfg, name) {
  const e = readEntry(root, name);
  if (!e) return { problem: C[10](name) };
  const gate = enter(root, name, false);
  if (gate.line) return { problem: gate.line };
  let W = null;
  try {
    const o = openEntry(root, name);
    if (o.line) return { problem: o.line };
    if (o.entry.state === 'preparing') return { problem: C[11](name) };
    if (cfg && cfg.invalid) return { problem: C[2](cfg.invalid) };
    const ver = gitVersion();
    if (!gitVersionOk(ver)) return { problem: C[4](versionNumber(ver.replace(/^git version\s*/i, ''))) };
    W = fs.mkdtempSync(path.join(metaDir(root), `${name}.take-`));
    const c = compute(root, cfg, o.entry, W);
    if (!c.ok) return { problem: c.line };
    return { paths: c.notTaken.filter((x) => x.reason === SESSION_CONFIG).map((x) => x.path).sort() };
  } catch (err) {
    return { problem: C[21]('configDrift', { err: oneLine(err && err.message) }) };
  } finally {
    if (W) {
      try {
        fs.rmSync(W, { recursive: true, force: true });
      } catch {
        /* a leftover work directory is harmless */
      }
    }
    gate.release();
  }
}

function list(root) {
  const { entries, orphans } = listEntries(root);
  const D = fwd(clonesDir(root));
  const lines = [];
  const now = Date.now();
  for (const e of entries) {
    const age = Math.max(0, Math.floor((now - Date.parse(e.created)) / 86400000)) || 0;
    lines.push(`${e.name}  ${e.state}  base ${e.base.slice(0, 7)}  takes ${e.takes.length}  ${age}d  ${D}/${e.name}`);
  }
  for (const o of orphans) lines.push(`orphan: ${fwd(o)} (no registry entry; remove it by hand)`);
  return { code: 0, lines: lines.length ? lines : ['no clones'] };
}

module.exports = {
  cloneOn,
  isCloneWorker,
  clonesDir,
  cloneDir,
  metaDir,
  entryPath,
  notTakenPath,
  readEntry,
  listEntries,
  configPathReason,
  portableProblem,
  globMatch,
  configDrift,
  gitVersionOk,
  gitEnv,
  prepare,
  compute,
  take,
  drop,
  list,
  CONFIG_COMPONENTS,
  CONFIG_BASENAMES,
  CLONE_ROLE_CHOICES,
  TAKE_REF_PREFIX,
};
