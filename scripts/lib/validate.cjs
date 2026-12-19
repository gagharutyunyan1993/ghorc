'use strict';
// ghorc.json check: JSON validity, known keys, types, regex compilation.
const fs = require('node:fs');
const path = require('node:path');
const { findConfig, readJson, TEMPLATE } = require('./config.cjs');

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function typeOf(v) {
  return Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
}

// Weekly percentages of the capacity section: each 0..100 (0 = off); when non-zero they must climb weeklyAgentsStepPct <=
// weeklyNoNewPct <= weeklyCapPct. Wrong types are reported by the generic check, so only numbers are looked at here.
function checkCapacity(c, problems) {
  const keys = ['weeklyAgentsStepPct', 'weeklyNoNewPct', 'weeklyCapPct'];
  const val = (k) => (typeof c[k] === 'number' && Number.isFinite(c[k]) ? c[k] : null);
  for (const k of keys) {
    const v = val(k);
    if (v !== null && (v < 0 || v > 100)) problems.push(`capacity.${k}: ${v} is outside 0..100`);
  }
  const [step, noNew, capPct] = keys.map(val);
  if (step > 0 && noNew > 0 && step > noNew) problems.push(`capacity.weeklyAgentsStepPct (${step}) must not exceed capacity.weeklyNoNewPct (${noNew})`);
  if (noNew > 0 && capPct > 0 && noNew > capPct) problems.push(`capacity.weeklyNoNewPct (${noNew}) must not exceed capacity.weeklyCapPct (${capPct})`);
  if (step > 0 && capPct > 0 && step > capPct) problems.push(`capacity.weeklyAgentsStepPct (${step}) must not exceed capacity.weeklyCapPct (${capPct})`);
}

// tabs: maxWorkers 1..20 (integer), idleMin and overtimeMin 1..1440. Wrong types are reported by the generic check.
function checkTabs(c, problems) {
  const range = { maxWorkers: [1, 20], idleMin: [1, 1440], overtimeMin: [1, 1440] };
  for (const [k, [lo, hi]] of Object.entries(range)) {
    const v = c[k];
    if (typeof v !== 'number') continue;
    if (!Number.isFinite(v) || !Number.isInteger(v) || v < lo || v > hi) problems.push(`tabs.${k}: ${v} must be a whole number in ${lo}..${hi}`);
  }
  // devCommands: regexes of long-running commands that only a runner tab may start; [] turns the rule off
  if (Array.isArray(c.devCommands)) {
    c.devCommands.forEach((p, i) => {
      if (typeof p !== 'string') return problems.push(`tabs.devCommands[${i}]: not a string`);
      if (p === '') return problems.push(`tabs.devCommands[${i}]: an empty pattern matches everything`);
      try {
        new RegExp(p, 'i');
      } catch (e) {
        problems.push(`tabs.devCommands[${i}]: regex does not compile (${e.message})`);
      }
    });
  }
}

// guards.<name>: { mode: "off" | "observe" | "enforce" } (lib/guard.cjs). A wrong value is reported and the guard keeps its
// default mode. Unknown guard names are reported by the generic check.
function checkGuards(c, problems, tpl) {
  for (const [name, g] of Object.entries(c)) {
    if (name.startsWith('_comment') || !(name in tpl) || !isObj(g)) continue;
    for (const k of Object.keys(g)) {
      if (k !== 'mode' && !k.startsWith('_comment')) problems.push(`unknown key: guards.${name}.${k}`);
    }
    if (g.mode !== undefined && !require('./guard.cjs').MODES.includes(g.mode)) {
      problems.push(`guards.${name}.mode: must be "off", "observe" or "enforce", got ${JSON.stringify(g.mode)}`);
    }
  }
}

// git.protectedBranches: non-empty strings ([] = no branch is protected). Wrong types are reported by the generic check.
// commentTone: mode is "", "observe" or "enforce" (a project can only raise the user's mode, so it never writes off). Types are
// reported by the generic check; only a string with a wrong value is added here.
function checkCommentTone(c, problems) {
  if (typeof c.mode === 'string' && !['', 'observe', 'enforce'].includes(c.mode)) {
    problems.push(`commentTone.mode: must be "", "observe" or "enforce", got ${JSON.stringify(c.mode)}`);
  }
}

// review.level: "" (fall through to the next layer) or one of the five depth words; project.host: auto, gitlab or github.
// Types are reported by the generic check; only a string with a wrong value is added here.
const REVIEW_LEVELS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
const REVIEW_VERIFY = ['each', 'p0p1'];
const PROJECT_HOSTS = ['auto', 'gitlab', 'github'];
function checkReview(c, problems) {
  if (typeof c.level === 'string' && !REVIEW_LEVELS.includes(c.level)) {
    problems.push(`review.level: must be "", "low", "medium", "high", "xhigh" or "max", got ${JSON.stringify(c.level)}`);
  }
  if (typeof c.verify === 'string' && !REVIEW_VERIFY.includes(c.verify)) {
    problems.push(`review.verify: must be "each" or "p0p1", got ${JSON.stringify(c.verify)}`);
  }
}
// host.* and the new worker.* keys (0.21.0): wrong values are reported only; readers fall back to the contract defaults.
const HOSTS = require('./hosts/contract.cjs');
function checkHost(c, problems) {
  if (typeof c.prefer === 'string' && !HOSTS.CONFIG['host.prefer'].enum.includes(c.prefer)) {
    problems.push(`host.prefer: must be one of ${HOSTS.CONFIG['host.prefer'].enum.join(', ')}, got ${JSON.stringify(c.prefer)}`);
  }
  if (Array.isArray(c.disabled)) {
    c.disabled.forEach((h, i) => {
      if (!HOSTS.HOST_IDS.includes(h)) problems.push(`host.disabled[${i}]: must be one of ${HOSTS.HOST_IDS.join(', ')}, got ${JSON.stringify(h)}`);
    });
  }
  if (typeof c.warpChannel === 'string' && !HOSTS.WARP_CHANNELS.includes(c.warpChannel)) {
    problems.push(`host.warpChannel: must be one of ${HOSTS.WARP_CHANNELS.join(', ')}, got ${JSON.stringify(c.warpChannel)}`);
  }
}
function checkWorker(c, problems) {
  if (typeof c.fileModeEnd === 'string' && !['stay', 'exit'].includes(c.fileModeEnd)) {
    problems.push(`worker.fileModeEnd: must be "stay" or "exit", got ${JSON.stringify(c.fileModeEnd)}`);
  }
  const k = HOSTS.CONFIG['worker.startTimeoutS'];
  if (typeof c.startTimeoutS === 'number' && !(Number.isFinite(c.startTimeoutS) && c.startTimeoutS >= k.min && c.startTimeoutS <= k.max)) {
    problems.push(`worker.startTimeoutS: must be a number from ${k.min} to ${k.max}, got ${JSON.stringify(c.startTimeoutS)}`);
  }
  if (typeof c.window === 'string' && (c.window.includes(';') || /[\x00-\x1f]/.test(c.window))) {
    problems.push('worker.window: must not contain ";" or control characters');
  }
}
function checkProject(c, problems) {
  if (typeof c.host === 'string' && !PROJECT_HOSTS.includes(c.host)) {
    problems.push(`project.host: must be "auto", "gitlab" or "github", got ${JSON.stringify(c.host)}`);
  }
  if (typeof c.branchPattern === 'string' && !c.branchPattern.includes('{slug}')) {
    problems.push(`project.branchPattern: must contain {slug}, got ${JSON.stringify(c.branchPattern)}`);
  }
  if (typeof c.commitLanguage === 'string' && !/^[A-Za-z]{2}$/.test(c.commitLanguage)) {
    problems.push(`project.commitLanguage: must be two letters, got ${JSON.stringify(c.commitLanguage)}`);
  }
  if (typeof c.mrTemplate === 'string' && c.mrTemplate !== '' && !insideProject(c.mrTemplate)) {
    problems.push('project.mrTemplate: must be a path inside the project (relative, without "..")');
  }
}

// A relative path inside the project: not empty, no NUL, no drive letter or leading slash, no ".." component.
function insideProject(v) {
  if (!v.trim() || v.includes('\0') || path.isAbsolute(v) || /^(?:[A-Za-z]:|[\\/])/.test(v)) return false;
  return !v.split(/[\\/]+/).includes('..');
}

// ticket.dir: relative, no "..", not under .claude/ghorc-out (the lead's output area). Types are reported by the generic check.
function checkTicket(c, problems) {
  if (typeof c.dir !== 'string') return;
  if (!insideProject(c.dir) || c.dir.split(/[\\/]+/).every((p) => p === '' || p === '.')) {
    problems.push('ticket.dir: must be a relative path inside the project without ".."');
    return;
  }
  const segs = c.dir.split(/[\\/]+/).filter((p) => p !== '' && p !== '.');
  if (segs.some((p) => /[. ]$/.test(p) || /~\d/.test(p))) {
    problems.push('ticket.dir: a segment must not end in a dot or a space or contain "~" and a digit');
    return;
  }
  const norm = segs.join('/').toLowerCase();
  if (norm === '.git' || norm.startsWith('.git/')) {
    problems.push('ticket.dir: must not be under .git');
    return;
  }
  if (norm === '.claude/ghorc-out' || norm.startsWith('.claude/ghorc-out/')) {
    problems.push('ticket.dir: must not be under .claude/ghorc-out');
  }
}

function checkGit(c, problems) {
  if (!Array.isArray(c.protectedBranches)) return;
  c.protectedBranches.forEach((b, i) => {
    if (typeof b !== 'string' || !b.trim()) problems.push(`git.protectedBranches[${i}]: must be a non-empty string`);
  });
}

// ciRetry: freeRetries 0..100 and hardCap 1..100 (whole numbers), freeRetries <= hardCap, windowHours above 0 and at most 720,
// infraMax 0..6.
function checkCiRetry(c, problems) {
  const range = { freeRetries: [0, 100], hardCap: [1, 100], infraMax: [0, 6] };
  for (const [k, [lo, hi]] of Object.entries(range)) {
    const v = c[k];
    if (typeof v !== 'number') continue;
    if (!Number.isFinite(v) || !Number.isInteger(v) || v < lo || v > hi) problems.push(`ciRetry.${k}: ${v} must be a whole number in ${lo}..${hi}`);
  }
  const h = c.windowHours;
  if (typeof h === 'number' && (!Number.isFinite(h) || h <= 0 || h > 720)) problems.push(`ciRetry.windowHours: ${h} must be above 0 and at most 720`);
  if (Number.isInteger(c.freeRetries) && Number.isInteger(c.hardCap) && c.freeRetries > c.hardCap) {
    problems.push(`ciRetry.freeRetries (${c.freeRetries}) must not exceed ciRetry.hardCap (${c.hardCap})`);
  }
}

// isolation: values of the subagent confinement and worker profile keys, plus one cross-key rule (the profile sets the
// permission mode, so worker.permissionArgs must be []). Wrong types are reported by the generic check; all problems are fatal.
// literal list, also in lib/clone.cjs (CLONE_ROLE_CHOICES); integrator and release are not clone roles
const CLONE_ROLE_CHOICES = ['implementer', 'reviewer', 'reviewer-critical', 'scout', 'consult', 'media', 'log-reader'];
const TOOL_NAME = /^[A-Za-z]+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DOMAIN_NAME = /^(?:\*\.)?(?:localhost|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+)$/;
function checkIsolation(c, problems, data) {
  const each = (k, fn) => {
    if (Array.isArray(c[k])) c[k].forEach((v, i) => fn(v, `isolation.${k}[${i}]`));
  };
  const oneOf = (k, allowed) => {
    if (typeof c[k] === 'string' && !allowed.includes(c[k])) {
      problems.push(`isolation.${k}: expected ${allowed.map((a) => JSON.stringify(a)).join(' or ')}, got ${JSON.stringify(c[k])}`);
    }
  };
  oneOf('subagents', ['off', 'on']);
  oneOf('sandbox', ['auto', 'off']);
  each('extraDirs', (v, at) => {
    if (typeof v !== 'string' || !path.isAbsolute(v)) problems.push(`${at}: not an absolute path`);
  });
  each('allowTools', (v, at) => {
    if (typeof v !== 'string') return problems.push(`${at}: not a string`);
    try {
      new RegExp(v);
    } catch (e) {
      problems.push(`${at}: ${e.message}`);
    }
  });
  each('commands', (v, at) => {
    if (typeof v !== 'string' || !v.trim() || /[()\r\n]/.test(v)) problems.push(`${at}: must be a non-empty command without ( ) or a line break`);
  });
  if (Array.isArray(c.workerTools) && c.workerTools.length === 0) problems.push('isolation.workerTools: must name at least one tool');
  each('workerTools', (v, at) => {
    if (typeof v !== 'string' || !TOOL_NAME.test(v)) problems.push(`${at}: not a tool name (letters only)`);
  });
  each('dropEnv', (v, at) => {
    if (typeof v !== 'string' || !ENV_NAME.test(v)) problems.push(`${at}: not an environment variable name`);
  });
  each('allowedDomains', (v, at) => {
    if (typeof v !== 'string' || !DOMAIN_NAME.test(v)) problems.push(`${at}: not a domain name`);
  });
  each('denyRead', (v, at) => {
    if (typeof v !== 'string' || !v.trim()) problems.push(`${at}: must be a non-empty path`);
  });
  // worker clones: roles, paths, limits; clone itself needs the worker profile (cross-key below)
  each('cloneRoles', (v, at) => {
    if (typeof v !== 'string' || !CLONE_ROLE_CHOICES.includes(v)) {
      problems.push(`${at}: ${typeof v === 'string' ? v : JSON.stringify(v)} cannot work in a clone (allowed: ${CLONE_ROLE_CHOICES.join(', ')})`);
    }
  });
  const parts = (v) => v.split(/[\\/]+/);
  const relative = (v) => !path.isAbsolute(v) && !/^[A-Za-z]:/.test(v) && !/^[\\/]/.test(v);
  each('cloneSeed', (v, at) => {
    if (typeof v !== 'string' || !v.trim() || !relative(v) || v.includes('\0') || parts(v).some((p) => p === '..' || p.toLowerCase() === '.git')) {
      problems.push(`${at}: must be a relative path inside the project without ".." or ".git"`);
      return;
    }
    // the forms prepare always refuses (lib/clone.cjs seedProblem): a name that cannot be checked out everywhere, ".", a trailing dot
    const why = require('./clone.cjs').seedProblem(v);
    if (why) problems.push(`${at}: prepare would refuse this seed: ${why}`);
  });
  each('cloneSensitive', (v, at) => {
    // a leading "/" or "./" and a trailing "/" are dropped before matching (secrets, secrets/, /secrets/** and ./secrets all name secrets)
    if (typeof v !== 'string' || !v.trim() || /^[A-Za-z]:/.test(v.trim()) || v.includes('\0') || parts(v).includes('..')) {
      problems.push(`${at}: must be a non-empty relative glob without ".."`);
      return;
    }
    const why = require('./clone.cjs').sensitiveProblem(v);
    if (why) problems.push(`${at}: matches nothing: it ${why}`);
  });
  const limit = (k, hi, whole) => {
    const v = c[k];
    if (typeof v !== 'number') return;
    if (!Number.isFinite(v) || v < 1 || v > hi || (whole && !Number.isInteger(v))) {
      problems.push(`isolation.${k}: expected a ${whole ? 'whole ' : ''}number from 1 to ${hi}, got ${v}`);
    }
  };
  limit('cloneMaxFileMb', 1024, false);
  limit('cloneMaxTotalMb', 10240, false);
  limit('cloneMaxFiles', 100000, true);
  if (c.clone === true && c.workerProfile !== true) {
    problems.push('isolation.clone: needs isolation.workerProfile true (without the profile a worker in a clone can still read and write the real checkout)');
  }
  const args = isObj(data.worker) ? data.worker.permissionArgs : undefined;
  if (c.workerProfile === true && Array.isArray(args) && args.length > 0) {
    problems.push('isolation.workerProfile: worker.permissionArgs must be [] while the worker profile is on (the profile sets the permission mode)');
  }
}

// unattended: values of the unattended-run keys, the cross-key rule of `enabled` and the rule that the two models differ.
// Wrong types are reported by the generic check; all problems are fatal (none starts with "unknown key"). The cross-key
// rules read the isolation values the merged config will hold: the project's own, else the defaults (tpl).
const MODEL_NAME = /^[A-Za-z0-9.[\]-]+$/;
const WHOLE_LIMITS = {
  maxTasksPerRun: [1, 50],
  maxRunMinutes: [10, 1440],
  sessionMinutes: [5, 240],
  reviewMinutes: [2, 120],
  checkMinutes: [1, 120],
  maxTurns: [5, 500],
  reviewMaxTurns: [3, 200],
  fixRounds: [0, 2],
  reviewMaxDiffLines: [100, 50000],
  pauseMinutes: [5, 1440],
};
const MONEY_LIMITS = { taskBudgetUsd: [0.1, 1000], runBudgetUsd: [0.1, 10000] };
// A local branch name as unattended.mergeInto: the spec's rules (no white space, not starting with "-", not HEAD, no "..") and,
// stricter, the characters and shapes git refuses in a ref name, so that no value reaches `update-ref` that git would read otherwise.
const BRANCH_NAME = (s) =>
  !/[\s\u0000-\u001f\u007f~^:?*[\\]/.test(s) && !s.startsWith('-') && !s.startsWith('/') && s !== 'HEAD' && !s.includes('..') && !s.includes('@{') &&
  !s.includes('//') && !s.endsWith('/') && !s.endsWith('.') && !s.endsWith('.lock') && !s.includes('/.') && !s.startsWith('.') && s !== '@';
function checkUnattended(c, problems, data, tpl) {
  const shown = (v) => (typeof v === 'string' ? JSON.stringify(v) : String(v));
  if (typeof c.base === 'string' && (c.base === '' || /[\s\u0000-\u001f\u007f]/.test(c.base) || c.base.startsWith('-'))) {
    problems.push(`unattended.base: expected a revision name without spaces, not starting with "-", got ${shown(c.base)}`);
  }
  for (const k of ['implementerModel', 'reviewerModel']) {
    if (typeof c[k] === 'string' && (!MODEL_NAME.test(c[k]) || c[k].startsWith('-'))) {
      problems.push(`unattended.${k}: expected a model name (letters, digits, ".", "-", "[", "]"), got ${shown(c[k])}`);
    }
  }
  const tplU = isObj(tpl.unattended) ? tpl.unattended : {};
  if (typeof c.mergeInto === 'string' && c.mergeInto !== '' && !BRANCH_NAME(c.mergeInto)) {
    problems.push(`unattended.mergeInto: expected a local branch name (no spaces, not starting with "-", not HEAD, no ".."), got ${shown(c.mergeInto)}`);
  }
  if (c.autoMerge === true) {
    const into = typeof c.mergeInto === 'string' ? c.mergeInto : tplU.mergeInto;
    if (typeof into !== 'string' || into === '') problems.push('unattended.autoMerge: needs unattended.mergeInto (the local branch to merge into)');
  }
  const model = (k) => (typeof c[k] === 'string' ? c[k] : tplU[k]);
  const [impl, rev] = [model('implementerModel'), model('reviewerModel')];
  // the same model after the ids are normalised (provider prefix, date and version suffix, context suffix), or an alias next to an id
  // that holds that word: every review would end "not usable", so the config is refused now
  if (typeof impl === 'string' && typeof rev === 'string' && require('./review.cjs').sameModel(impl, rev)) {
    problems.push('unattended.reviewerModel: must differ from unattended.implementerModel (the reviewer runs on another model)');
  }
  // a criticalPaths entry that can match no path protects nothing (the merge gate would skip every merge)
  if (Array.isArray(data.criticalPaths)) {
    const { critForm } = require('./merge-gate.cjs'); // the gate's own reading of an entry: one definition of "can match no path"
    data.criticalPaths.forEach((e, i) => {
      if (typeof e !== 'string') return;
      if (critForm(e) === null) {
        problems.push(`criticalPaths[${i}]: ${shown(e)} can match no path (it is empty after cleaning, holds "..", "." or an empty path component, is an absolute path or has a drive letter, holds one of the characters [ ] { } ( ) | , # " ', or starts with "!" or "~"); write a path or a glob below the project`);
      }
    });
  }
  for (const [k, [lo, hi]] of Object.entries(WHOLE_LIMITS)) {
    const v = c[k];
    if (typeof v === 'number' && (!Number.isInteger(v) || v < lo || v > hi)) {
      problems.push(`unattended.${k}: expected a whole number from ${lo} to ${hi}, got ${v}`);
    }
  }
  for (const [k, [lo, hi]] of Object.entries(MONEY_LIMITS)) {
    const v = c[k];
    if (typeof v === 'number' && (!Number.isFinite(v) || v < lo || v > hi)) problems.push(`unattended.${k}: expected a number from ${lo} to ${hi}, got ${v}`);
  }
  if (c.enabled === true) {
    const tplI = isObj(tpl.isolation) ? tpl.isolation : {};
    const iso = (k) => (isObj(data.isolation) && k in data.isolation ? data.isolation[k] : tplI[k]);
    const roles = iso('cloneRoles');
    if (iso('workerProfile') !== true || iso('clone') !== true || !Array.isArray(roles) || !roles.includes('implementer')) {
      problems.push(
        'unattended.enabled: needs isolation.workerProfile and isolation.clone true and implementer in isolation.cloneRoles (an unattended worker runs only with the worker profile and in a clone)',
      );
    }
  }
}

// Returns { path, problems: string[], fatal: string[] }. path=null means there is no file (not an error).
// fatal = the problems that make the config unusable (everything except unknown keys).
// (a bad element of tabs.devCommands is reported but does not make the config unusable: the guard drops that one pattern;
// a problem under methods is reported but not fatal either: the key only switches the decision methods, no guard reads it;
// a problem under commentTone, the section itself included, is reported but not fatal: a typo must not make a guard deny everything;
// the same holds for review.enabled, review.level and review.verify only: review.maxFixRounds and the type of the review section stay fatal;
// project.host, project.repo and the type of the project section stay reported only (0.18.0 users must not lose their guards);
// a problem under guards is reported but not fatal: a typo in a mode must not make a guard deny everything, and the guard then
// enforces as if the key were not there;
// the other project keys and every ticket problem are fatal since 0.19.0: the ticket CLI builds paths and branch names from them)
const isFatal = (p) => !p.startsWith('unknown key') && !/^tabs\.devCommands\[\d+\]:/.test(p) && !/^(?:methods|commentTone|guards)[.:]/.test(p) &&!/^review\.(?:enabled|level|verify)[.:]/.test(p) && !/^project(?:\.host|\.repo)?:/.test(p) && !/^host[.:]/.test(p) && !/^worker\.(?:fileModeEnd|startTimeoutS|window)[.:]/.test(p);
function result(path, problems) {
  return { path, problems, fatal: problems.filter(isFatal) };
}

function check(cwd, opts = {}) {
  return checkFile(findConfig(cwd, opts));
}

function checkFile(file) {
  if (!file) return result(null, []);
  const problems = [];
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return result(file, [`invalid JSON: ${e.message}`]);
  }
  if (!isObj(data)) return result(file, ['the root must be an object']);
  const tpl = readJson(TEMPLATE) || {};

  for (const key of Object.keys(data)) {
    if (key.startsWith('_comment')) continue;
    if (!(key in tpl)) {
      problems.push(`unknown key: ${key}`);
      continue;
    }
    const want = typeOf(tpl[key]);
    if (typeOf(data[key]) !== want) {
      problems.push(`${key}: expected ${want}, got ${typeOf(data[key])}`);
      continue;
    }
    if (isObj(tpl[key])) {
      for (const sub of Object.keys(data[key])) {
        if (sub.startsWith('_comment')) continue;
        if (!(sub in tpl[key])) problems.push(`unknown key: ${key}.${sub}`);
        else if (typeOf(data[key][sub]) !== typeOf(tpl[key][sub])) {
          problems.push(`${key}.${sub}: expected ${typeOf(tpl[key][sub])}, got ${typeOf(data[key][sub])}`);
        }
      }
    }
  }
  if (isObj(data.backend) && typeof data.backend.prefer === 'string' && !['hc', 'herdr'].includes(data.backend.prefer)) {
    problems.push(`backend.prefer: must be "hc" or "herdr", got ${JSON.stringify(data.backend.prefer)}`);
  }
  if (isObj(data.worker) && Array.isArray(data.worker.permissionArgs)) {
    data.worker.permissionArgs.forEach((a, i) => {
      if (typeof a !== 'string') problems.push(`worker.permissionArgs[${i}]: not a string`);
    });
  }
  if (isObj(data.commentTone)) checkCommentTone(data.commentTone, problems);
  if (isObj(data.review)) checkReview(data.review, problems);
  if (isObj(data.host)) checkHost(data.host, problems);
  if (isObj(data.worker)) checkWorker(data.worker, problems);
  if (isObj(data.project)) checkProject(data.project, problems);
  if (isObj(data.ticket)) checkTicket(data.ticket, problems);
  if (isObj(data.capacity)) checkCapacity(data.capacity, problems);
  if (isObj(data.tabs)) checkTabs(data.tabs, problems);
  if (isObj(data.git)) checkGit(data.git, problems);
  if (isObj(data.guards)) checkGuards(data.guards, problems, isObj(tpl.guards) ? tpl.guards : {});
  if (isObj(data.ciRetry)) checkCiRetry(data.ciRetry, problems);
  if (isObj(data.isolation)) checkIsolation(data.isolation, problems, data);
  if (isObj(data.unattended)) checkUnattended(data.unattended, problems, data, tpl);
  if (Array.isArray(data.heavyCommands)) {
    data.heavyCommands.forEach((p, i) => {
      if (typeof p !== 'string') return problems.push(`heavyCommands[${i}]: not a string`);
      if (p === '') return problems.push(`heavyCommands[${i}]: an empty pattern matches everything`);
      try {
        new RegExp(p, 'i');
      } catch (e) {
        problems.push(`heavyCommands[${i}]: regex does not compile (${e.message})`);
      }
    });
  }
  return result(file, problems);
}

module.exports = { check, checkFile };
