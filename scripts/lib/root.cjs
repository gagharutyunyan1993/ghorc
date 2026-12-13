'use strict';
// The single project-root rule, shared by every writer and reader of <root>/.claude:
// Hooks and the status line: CLAUDE_PROJECT_DIR if set, else the main git root (git common dir, also from a worktree), else cwd (no git checkout: the nearest ancestor holding .git).
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process'); // called as cp.spawnSync so tests can stub it

const GIT_TIMEOUT_MS = Number(process.env.GHORC_HOOK_GIT_TIMEOUT_MS) || 1000; // the env override is for tests on a loaded machine
const GIT_BUDGET_MS = GIT_TIMEOUT_MS * 2.5; // all git calls of one process together
let gitSpent = 0;
let gitDead = false; // set by the first timeout: git hangs, so no further spawn is tried in this process

// The only way scripts spawn git: a per-call timeout, a shared budget and a kill switch after the first timeout, so a
// hanging git costs a hook one timeout instead of one per call. Returns { status, stdout } (status null on failure).
function git(args, cwd) {
  if (gitDead || gitSpent >= GIT_BUDGET_MS) return { status: null, stdout: '' };
  const t0 = Date.now();
  try {
    const r = cp.spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: Math.min(GIT_TIMEOUT_MS, GIT_BUDGET_MS - gitSpent),
      windowsHide: true,
    });
    if (r.error && r.error.code === 'ETIMEDOUT') gitDead = true;
    return r;
  } catch {
    return { status: null, stdout: '' };
  } finally {
    gitSpent += Date.now() - t0;
  }
}

// Tests only: forget the budget and the kill switch.
function resetGit() {
  gitSpent = 0;
  gitDead = false;
}

function envProjectDir() {
  const v = process.env.CLAUDE_PROJECT_DIR;
  return v && v.trim() ? v : null;
}

// The git work tree of cwd, read from its files and never through a git process (hooks ask on every call, P0 13.12):
// { top, common } (the work tree root and the git common dir), or null when cwd is in no checkout.
function gitDirs(cwd) {
  try {
    const top = ancestors(cwd).pop();
    const dot = path.join(top, '.git');
    let dir = dot;
    if (!fs.statSync(dot).isDirectory()) {
      const m = /^gitdir:\s*(.+)/.exec(fs.readFileSync(dot, 'utf8')); // a linked worktree or a submodule
      if (!m) return null;
      dir = path.resolve(top, m[1].trim());
    }
    let common = dir;
    try {
      common = path.resolve(dir, fs.readFileSync(path.join(dir, 'commondir'), 'utf8').trim());
    } catch {
      /* the main checkout and a submodule have no commondir file */
    }
    return { top, common };
  } catch {
    return null;
  }
}

// Main repository root when working in a worktree: the parent of the git common dir. null: not git, or a submodule.
function gitCommonRoot(cwd) {
  const d = gitDirs(cwd);
  return d && path.basename(d.common) === '.git' ? path.dirname(d.common) : null;
}

// One spelling of a path, for comparing and hashing only (never for writing): links, junctions and Windows 8.3 short
// names resolved by realpath.native (git prints the long name, os.tmpdir() may give RUNNER~1); for a path that does not
// exist yet, its nearest existing ancestor is resolved and the rest appended; lower case on Windows.
function canonPath(p) {
  const abs = path.resolve(p || process.cwd());
  let dir = abs;
  const tail = [];
  let out = abs;
  for (let i = 0; i < 64; i++) {
    try {
      out = path.join(fs.realpathSync.native(dir), ...tail);
      break;
    } catch {
      const up = path.dirname(dir);
      if (up === dir) break;
      tail.unshift(path.basename(dir));
      dir = up;
    }
  }
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

// Directories from cwd up to the git root inclusive (if .git is not found, up to the drive root).
function ancestors(cwd) {
  const out = [];
  let dir = path.resolve(cwd || process.cwd());
  for (let i = 0; i < 64; i++) {
    out.push(dir);
    if (fs.existsSync(path.join(dir, '.git'))) break;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return out;
}

// Project root: CLAUDE_PROJECT_DIR, else the main git root, else cwd.
function projectRoot(cwd) {
  const env = envProjectDir();
  if (env) return path.resolve(env);
  const common = gitCommonRoot(cwd);
  if (common) return common;
  // no main checkout (a bare repository, a submodule): nearest ancestor holding .git, else cwd
  const last = ancestors(cwd).pop();
  return fs.existsSync(path.join(last, '.git')) ? last : path.resolve(cwd || process.cwd());
}

// CLI tools (setup, check-config, ctx): the root of the directory they are run in. Never CLAUDE_PROJECT_DIR (hooks only).
// git toplevel of cwd (a worktree is its own root), else the nearest ancestor holding .git, else cwd.
function cliRoot(cwd) {
  const base = path.resolve(cwd || process.cwd());
  try {
    const r = git(['rev-parse', '--show-toplevel'], base);
    const out = r.status === 0 ? String(r.stdout).trim() : '';
    if (out) return path.resolve(base, out);
  } catch {
    // git unavailable: fall through
  }
  const last = ancestors(base).pop();
  return fs.existsSync(path.join(last, '.git')) ? last : base;
}

// The root of the session's own work tree, where it keeps HANDOFF.md and STATE.md. CLAUDE_PROJECT_DIR, when set, is the
// directory the session was launched in and stays the root whatever the cwd drifts into (as in 0.9.0). Without it: inside a
// linked git worktree the worktree's top level (a lead branch lives in its own worktree and hands over from there), not the
// main checkout that projectRoot gives; everywhere else (a plain checkout, no git) it is projectRoot.
function sessionRoot(cwd) {
  const env = envProjectDir();
  if (env) return path.resolve(env);
  const base = path.resolve(cwd || process.cwd());
  const common = gitCommonRoot(base);
  if (!common) return projectRoot(base);
  const top = gitDirs(base).top;
  return canonPath(top) === canonPath(common) ? projectRoot(base) : top;
}

module.exports = { git, canonPath, sessionRoot, resetGit, GIT_TIMEOUT_MS, cliRoot, projectRoot, gitCommonRoot, gitDirs, ancestors, envProjectDir };
