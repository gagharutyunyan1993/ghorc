'use strict';
// Unattended work, package M (design-c): the merge gate, the automatic local fast-forward, and the scheduler lines.
// The gate is code. After an approved review it decides, in a fixed order, whether the commit the review approved may be taken
// into one local branch (unattended.mergeInto) by a fast-forward. Any failed rule and any doubt (a git error, a value of an
// unexpected shape) skips the merge; the task then stays `done`. "Merged" means one `git update-ref refs/heads/<into> <head> <old>`
// with the old value given, so git itself refuses the update when the branch moved. This module runs no push, no fetch, no tag and
// no other command that touches a remote, never changes a checked-out branch (G-2), and never starts a scheduler command.
const cp = require('node:child_process');
const path = require('node:path');
const clone = require('./clone.cjs');
const queue = require('./queue.cjs');
const profile = require('./profile.cjs');
const { tmpDir, rootHash } = require('./tmp.cjs');

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const fwd = (p) => String(p).replace(/\\/g, '/');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha7 = (s) => String(s || '').slice(0, 7);
// Text of git, a path or a task as one printable line: control characters removed, white space folded, cut.
// (the bidirectional controls and the line separators are removed as well: a path is the worker's text)
const INVISIBLE = new RegExp(`[${String.fromCharCode(0x202a)}-${String.fromCharCode(0x202e)}${String.fromCharCode(0x2066)}-${String.fromCharCode(0x2069)}${String.fromCharCode(0x200e, 0x200f, 0x061c, 0x2028, 0x2029)}]`, 'g');
const line = (s, n = 300) => {
  const t = queue.stripControl(String(s === undefined || s === null ? '' : s)).replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 3)}...` : t;
};

// The texts of the gate (design-c G-1 .. G-11). A skipped merge stores its text in runner.merge.skipped.
const G = {
  1: (into) => `merge skipped: ${into} is not a local branch`,
  2: (into, dir) => `merge skipped: ${into} is checked out in ${dir}; updating it would leave that checkout behind (merge there by hand)`,
  3: (a, b, branch) => `merge skipped: the review approved ${sha7(a)}, but ${branch} is at ${sha7(b)}`,
  4: (head, result) => `merge skipped: no passing fast check for ${sha7(head)} (${result})`,
  5: () => 'merge skipped: paths were not taken in this task',
  6: (p, reason) => `merge skipped: ${p} is session config or sensitive (${reason})`,
  7: (p, glob) => `merge skipped: ${p} matches criticalPaths (${glob})`,
  8: (p) => `merge skipped: ${p} is a binary file the reviewer could not read`,
  9: (into, base, now) => `merge skipped: ${into} moved since the task's base (${sha7(base)} -> ${sha7(now)}); merge by hand`,
  10: (m) => `merge skipped: git update-ref refused (${m})`,
  11: (step, m) => `merge skipped: ${step} failed (${m})`,
};

// git without a shell, the environment without GIT_* (clone.gitEnv), the empty hooks directory of the clone core.
// -> { code, out: Buffer, text, err }; code null when git did not run to the end.
function git(root, args, o = {}) {
  // `o.hooks: false` reads the repository's own core.hooksPath, which the override would hide
  const hooks = o.hooks === false ? [] : ['-c', `core.hooksPath=${fwd(path.join(clone.metaDir(root), 'nohooks'))}`];
  const r = cp.spawnSync('git', [...hooks, '-C', root, ...args], {
    env: clone.gitEnv(),
    timeout: Number(process.env.GHORC_CLONE_GIT_TIMEOUT_MS) || 600000,
    windowsHide: true,
    maxBuffer: 1 << 28,
  });
  const err = line(r.stderr ? r.stderr.toString('utf8') : '') || (r.error ? line(r.error.message) : '');
  return { code: r.status, out: r.stdout || Buffer.alloc(0), text: r.stdout ? r.stdout.toString('utf8') : '', err };
}

// The core.hooksPath of the real repository when it is a relative path inside the project (a path under it is session config).
function hooksRelOf(v) {
  const s = fwd(String(v || '').trim());
  if (!s || s.startsWith('~') || path.isAbsolute(s) || /^[A-Za-z]:/.test(s)) return null;
  const n = path.posix.normalize(s).replace(/^\.\//, '').replace(/\/+$/, '');
  return !n || n === '.' || n.startsWith('../') || n === '..' ? null : n;
}

// The branches checked out in any worktree of the repository: [{ dir, branch }] (branch = 'refs/heads/<b>' or null).
function worktrees(text) {
  const out = [];
  for (const block of String(text).split(/\r?\n\r?\n/)) {
    let dir = null;
    let branch = null;
    for (const l of block.split(/\r?\n/)) {
      if (l.startsWith('worktree ')) dir = l.slice('worktree '.length);
      else if (l.startsWith('branch ')) branch = l.slice('branch '.length);
    }
    if (dir !== null) out.push({ dir, branch });
  }
  return out;
}

// A criticalPaths entry as the owner may write it: backslashes as "/", a leading "./" or "/" dropped, a trailing "/" dropped.
// -> { g } | null when nothing can match: empty after the cleaning, ".", a ".." or "." component, an empty component ("src//auth"),
// an absolute form (a drive letter such as "C:\proj", a "//server" or "\\?\" path), or a pattern of another tool that globRe reads
// literally: "[", "]", "{", "}", "(", ")", "|", ",", "#", a double quote or a single quote anywhere, "!" or "~" at the start
// (`src/[a]uth`, `src/{a,b}`, `!src/auth`, `~/src/auth`, `(src|lib)/auth`, `src/auth,lib/auth`, `src/auth # note`, `"src/auth"`,
// `src/auth/@(sub)`, `src/+(auth)`).
function critForm(entry) {
  let g = fwd(String(entry).trim());
  if (/^[A-Za-z]:/.test(g) || g.startsWith('//')) return null;
  for (;;) {
    const n = g.replace(/^\.\//, '').replace(/^\/+/, '');
    if (n === g) break;
    g = n;
  }
  g = g.replace(/\/+$/, '');
  if (!g || g === '.') return null;
  if (/[[\]{}()|,#"']/.test(g) || /^[!~]/.test(g)) return null;
  const parts = g.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  return { g };
}
// One entry against one changed path: an entry covers a directory whenever it matches the directory, so the entry is matched, as
// clone.globMatch reads a glob, against the path itself and against every ancestor directory of it. `src/auth`, `src/auth/`,
// `src/auth*`, `**/auth`, `src/auth/*` and `src/auth/**` all stop a change of `src/auth/sub/login.js`; `src/*/login.js` and
// `docs/*.md` do not match `src/auth/sub/login.js` or `docs/sub/x.md` (no ancestor of either matches them).
function critMatch(rel, entry) {
  const f = critForm(entry);
  if (!f) return false;
  const parts = fwd(rel).split('/');
  for (let n = 1; n <= parts.length; n++) {
    if (clone.globMatch(parts.slice(0, n).join('/'), f.g)) return true;
  }
  return false;
}

// The branches checked out in any worktree compare without regard to letter case where the file system does not tell
// `main` from `Main` (Windows, macOS).
const foldCase = (platform) => platform === 'win32' || platform === 'darwin';

// The gate rules in the spec's order, with no side effect. task = { id, runner } (a queue task: the runner object holds head, base,
// check, review, notTaken). cfg is the root's own config (unattended.mergeInto, criticalPaths, isolation.cloneSensitive).
// opts.platform (default process.platform) chooses the letter case rule of G-2.
// -> { ok: false, text } | { ok: true, into, from, to, base, branch } (from: the sha `into` is at, read once for the update).
function evaluate(root, cfg, task, opts = {}) {
  const skip = (text) => ({ ok: false, text });
  const failed = (step, res) => skip(G[11](step, res && res.err ? res.err : 'git did not answer'));
  const un = isObj(cfg) && isObj(cfg.unattended) ? cfg.unattended : {};
  const r = isObj(task) && isObj(task.runner) ? task.runner : null;
  if (!r || typeof task.id !== 'string' || !queue.ID_RE.test(task.id)) return skip(G[11]('the gate', 'the task has no usable id or runner data'));
  if (!SHA_RE.test(String(r.head)) || !SHA_RE.test(String(r.base))) return skip(G[11]('the gate', 'the task has no recorded base or head commit'));
  const branch = `ghorc/q-${task.id}`;
  const into = typeof un.mergeInto === 'string' ? un.mergeInto : '';
  const intoRef = `refs/heads/${into}`;

  // G-1 into is a local branch
  if (!into || into === 'HEAD' || into.startsWith('-')) return skip(G[1](line(into)));
  const fmt = git(root, ['check-ref-format', intoRef]);
  if (fmt.code === null) return failed('git check-ref-format', fmt);
  if (fmt.code !== 0) return skip(G[1](line(into)));
  // the branch must exist under exactly this spelling (a file system that ignores letter case would otherwise open another
  // branch's ref file) and must not be a symbolic ref
  const refs = git(root, ['for-each-ref', '--format=%(refname)%09%(symref)', 'refs/heads']);
  if (refs.code !== 0) return failed('git for-each-ref', refs);
  const exact = refs.text.split(/\r?\n/).map((l) => l.split('\t')).find((f) => f[0] === intoRef);
  if (!exact || (exact[1] || '').trim() !== '') return skip(G[1](line(into)));
  const tipInto = git(root, ['rev-parse', '--verify', '--end-of-options', `${intoRef}^{commit}`]);
  if (tipInto.code === null) return failed('git rev-parse', tipInto);
  if (tipInto.code !== 0) return skip(G[1](line(into)));
  const from = tipInto.text.trim();
  if (!SHA_RE.test(from)) return failed('git rev-parse', { err: 'the answer is not a commit id' });

  // G-2 no worktree holds it
  const wt = git(root, ['worktree', 'list', '--porcelain']);
  if (wt.code !== 0) return failed('git worktree list', wt);
  const fold = foldCase(opts.platform || process.platform);
  const same = (a) => (fold ? String(a).toLowerCase() === intoRef.toLowerCase() : a === intoRef);
  const held = worktrees(wt.text).find((w) => w.branch !== null && same(w.branch));
  if (held) return skip(G[2](line(into), line(held.dir, 400)));

  // G-3 the review and the check are bound to runner.head, and the branch is at it
  const rv = r.review;
  if (!isObj(rv) || rv.verdict !== 'approve' || !SHA_RE.test(String(rv.head))) return skip(G[11]('the approval check', 'the task has no approving review'));
  const tipBranch = git(root, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}^{commit}`]);
  if (tipBranch.code === null) return failed('git rev-parse', tipBranch);
  const now = tipBranch.text.trim();
  if (tipBranch.code !== 0 || !SHA_RE.test(now)) return skip(G[11]('git rev-parse', `${branch} is not a local branch`));
  if (rv.head !== r.head || now !== r.head) return skip(G[3](rv.head, now, branch));

  // G-4 a passing fast check of this commit
  const ck = r.check;
  if (!isObj(ck)) return skip(G[4](r.head, 'no check result'));
  if (ck.head !== r.head) return skip(G[4](r.head, `the check ran on ${sha7(ck.head) || 'no commit'}`));
  if (ck.result !== 'pass') return skip(G[4](r.head, line(ck.result)));

  // G-5 a clean take
  if (r.notTaken !== 0) return skip(G[5]());

  // G-6 .. G-8 per rule over every changed path
  const names = git(root, ['diff', '--name-only', '-z', '--no-renames', r.base, r.head]);
  if (names.code !== 0) return failed('git diff --name-only', names);
  const paths = names.text.split('\0').filter((p) => p !== '');
  if (!paths.length) return skip(G[11]('git diff --name-only', 'the change has no changed path'));
  const hp = git(root, ['config', '--get', 'core.hooksPath'], { hooks: false });
  if (hp.code === null || hp.code > 1) return failed('git config', hp);
  const hooksRel = hooksRelOf(hp.code === 0 ? hp.text.trim() : '');
  for (const p of paths) {
    const why = clone.configPathReason(p, cfg, hooksRel);
    if (why) return skip(G[6](line(p, 300), line(why)));
  }
  let crit = [];
  if (cfg.criticalPaths !== undefined) {
    if (!Array.isArray(cfg.criticalPaths) || !cfg.criticalPaths.every((x) => typeof x === 'string')) return skip(G[11]('the gate', 'criticalPaths is not a list of strings'));
    crit = cfg.criticalPaths;
  }
  // an entry that cannot match anything is no protection: the merge is skipped, never merged past it silently
  const dead = crit.find((x) => critForm(x) === null);
  if (dead !== undefined) return skip(G[11]('the gate', `criticalPaths holds an entry that can match no path: ${JSON.stringify(line(dead, 100))}`));
  for (const p of paths) {
    const glob = crit.find((x) => critMatch(p, x));
    if (glob !== undefined) return skip(G[7](line(p, 300), line(glob, 200)));
  }
  const num = git(root, ['diff', '--numstat', '-z', '--no-renames', r.base, r.head]);
  if (num.code !== 0) return failed('git diff --numstat', num);
  for (const rec of num.text.split('\0')) {
    const m = /^-\t-\t(.+)$/s.exec(rec);
    if (m) return skip(G[8](line(m[1], 300)));
  }

  // G-9 fast-forward only: `into` is an ancestor of the head and is the base the review judged the change against
  const anc = git(root, ['merge-base', '--is-ancestor', from, r.head]);
  if (anc.code === null || anc.code > 1) return failed('git merge-base', anc);
  if (anc.code === 1 || from !== r.base) return skip(G[9](line(into), r.base, from));
  return { ok: true, into, from, to: r.head, base: r.base, branch };
}

// gate(root, cfg, task) -> { ok, text }: `text` is the G text when a rule fails; otherwise ok true and the branch and the commits.
function gate(root, cfg, task, opts = {}) {
  try {
    return evaluate(root, cfg, task, opts);
  } catch (e) {
    return { ok: false, text: G[11]('the gate', line(e && e.message, 300)) };
  }
}

// fastForward(root, cfg, task, opts) -> { ok, text, into?, from?, to? }: the gate, then one `git update-ref` of refs/heads/<into>
// to the head with `into`'s sha as the old value. opts.beforeUpdate({ into, from, to }) runs after the gate and just before the
// update (the runner records its intent there; a test moves the branch there); an exception from it is not caught.
function fastForward(root, cfg, task, opts = {}) {
  const g = gate(root, cfg, task, opts);
  if (!g.ok) return g;
  if (typeof opts.beforeUpdate === 'function') opts.beforeUpdate({ into: g.into, from: g.from, to: g.to });
  const u = git(root, ['update-ref', '--no-deref', '-m', `ghorc unattended: fast-forward ${g.into} to ${sha7(g.to)} (${g.branch})`, `refs/heads/${g.into}`, g.to, g.from]);
  if (u.code === null) {
    // git did not run to the end: the update may have happened, so the branch is read before anything is reported
    const now = git(root, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${g.into}^{commit}`]);
    if (now.code === 0 && now.text.trim() === g.to) return { ok: true, text: `${g.into} fast-forwarded ${sha7(g.from)}..${sha7(g.to)}; branch ${g.branch} kept`, into: g.into, from: g.from, to: g.to };
    return { ok: false, text: G[11]('git update-ref', u.err || 'git did not answer') };
  }
  if (u.code !== 0) return { ok: false, text: G[10](u.err || `exit ${u.code}`) };
  return { ok: true, text: `${g.into} fast-forwarded ${sha7(g.from)}..${sha7(g.to)}; branch ${g.branch} kept`, into: g.into, from: g.from, to: g.to };
}

// ---------------------------------------------------------------------------------------------------------------------
// Scheduling: `schedule-line [--at HH:MM | --every <hours>]` only prints. Nothing is written into a scheduler or started.

const AT_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const TR_LIMIT = 261;

// opts: platform ('win32' or anything else for cron; default process.platform), at ('HH:MM', default '02:00'), every (1-12, an
// integer or its text), node (default process.execPath), plugin (default the plugin root), tmp (default tmpDir()), claudeDir
// (a directory, null for "not found"; default: where profile.findClaude finds claude). -> string[] or { problem } for a bad option.
function scheduleProblem(opts = {}) {
  const hasAt = opts.at !== undefined && opts.at !== null;
  const hasEvery = opts.every !== undefined && opts.every !== null;
  if (hasAt && hasEvery) return 'give --at or --every, not both';
  if (hasAt && !AT_RE.test(String(opts.at))) return '--at expects HH:MM (24 hours)';
  if (hasEvery) {
    const n = /^\d{1,2}$/.test(String(opts.every)) ? Number(opts.every) : NaN;
    if (!(n >= 1 && n <= 12)) return '--every expects a whole number of hours from 1 to 12';
  }
  return null;
}

function scheduleLines(root, opts = {}) {
  const problem = scheduleProblem(opts);
  if (problem) return { problem };
  const win = (opts.platform || process.platform) === 'win32';
  const P = win ? path.win32 : path.posix;
  const at = opts.at !== undefined && opts.at !== null ? String(opts.at) : '02:00';
  const every = opts.every !== undefined && opts.every !== null ? Number(opts.every) : null;
  const node = opts.node || process.execPath;
  const plugin = P.normalize(opts.plugin || profile.pluginRoot());
  const hash = rootHash(root);
  const script = P.join(plugin, 'scripts', 'unattended.cjs');
  const note = `note: ${plugin} holds the plugin version; print this line again after a plugin update.`;

  if (win) {
    // cmd.exe acts on these characters outside quotes, and the \" of the /TR text is an escape for schtasks, not for cmd.exe: a path
    // that holds one would split or change the pasted line, so no schtasks line is printed for it
    const notes = [];
    for (const [label, p] of [['the project root', root], ['the node path', node], ['the plugin path', plugin]]) {
      const bad = [...new Set(String(p).match(/[&|<>^%!"]/g) || [])];
      if (bad.length) {
        notes.push(`note: ${label} ${line(p, 400)} holds ${bad.map((c) => `'${c}'`).join(' ')}, which cmd.exe acts on outside quotes; no schtasks line is printed. Put the command into a .cmd file by hand and point schtasks at that file.`);
      }
    }
    if (notes.length) return notes;
    const name = `ghorc-unattended-${hash}`;
    const tr = `\\"${node}\\" \\"${script}\\" run --cwd \\"${P.normalize(root)}\\"`;
    const when = every === null ? `/SC DAILY /ST ${at}` : `/SC HOURLY /MO ${every}`;
    const lines = [
      'Windows Task Scheduler: run this line once in cmd.exe (ghorc writes nothing into the scheduler):',
      `schtasks /Create /F /TN "${name}" ${when} /TR "${tr}"`,
      `remove it: schtasks /Delete /F /TN "${name}"`,
      'note: the task runs while you are signed in (the schtasks default) and does not wake the computer.',
      note,
    ];
    if (tr.length > TR_LIMIT) {
      lines.push(`note: the /TR text is ${tr.length} characters; schtasks takes at most ${TR_LIMIT}: put the command into a .cmd file and point /TR at it.`);
    }
    return lines;
  }

  // cron: a path is single-quoted for the shell (' as '\'') and every % is escaped, since cron turns an unescaped % into a newline
  const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`.replace(/%/g, '\\%');
  let claudeDir = opts.claudeDir;
  if (claudeDir === undefined) {
    const c = profile.findClaude(process.env);
    claudeDir = c && c.argv && c.argv[0] ? path.dirname(c.argv[0]) : null;
  }
  const tmp = opts.tmp || tmpDir();
  const dirs = [...(claudeDir ? [claudeDir] : []), P.dirname(node), '/usr/local/bin', '/usr/bin', '/bin'];
  const when = every === null ? `${Number(at.slice(3))} ${Number(at.slice(0, 2))} * * *` : `0 */${every} * * *`;
  const U = P.join(root, '.claude', 'unattended');
  const cmd = `PATH=${q(dirs.join(':'))} GHORC_TMP=${q(tmp)} ${q(node)} ${q(script)} run --cwd ${q(root)} >> ${q(`${U}/cron.log`)} 2>&1`;
  const lines = ['cron: add this line with crontab -e (ghorc writes nothing into the scheduler):', `${when} ${cmd}`, note];
  if (!claudeDir) lines.push('note: claude was not found here; put its directory into PATH= by hand.');
  if (/^\/tmp(?:\/|$)/.test(fwd(tmp))) lines.push('note: GHORC_TMP is under /tmp, which may be emptied at boot; point it at a persistent directory.');
  return lines;
}

module.exports = { gate, fastForward, scheduleLines, scheduleProblem, critForm, critMatch, TEXTS: G, TR_LIMIT };
