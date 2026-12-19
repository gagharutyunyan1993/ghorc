'use strict';
// The one place of the comment-guard precedence (the guard, setup and the status block all call it; none re-implements it), and of
// the one lookup of the project's commentTone object (projectTone: the guard, the status line and the ownGuard item all call it).
// effectiveMode({ env, project, user }) -> { mode, source, warning }
//   env:     the value of GHORC_COMMENT_GUARD ('off' in any case = off; any other non-empty value is invalid = off + warning)
//   user:    the `commentGuard` value of the per-user file ('off' | 'observe' | 'enforce'; anything else or unset = nothing; a known
//            value in another case, such as "ENFORCE", or with spaces around it, is unknown too and comes with a warning)
//   project: the project's `commentTone` object { enabled, mode }; it counts only when enabled === true and mode is
//            'observe' or 'enforce', and it can only raise the user's mode, never lower it
// Order off < observe < enforce; nothing set = off with source 'default'. effectiveMode is pure: no I/O.
const MODES = ['off', 'observe', 'enforce'];
const rank = (m) => MODES.indexOf(m);

function effectiveMode({ env, project, user } = {}) {
  if (typeof env === 'string' && env.trim() !== '') {
    if (env.trim().toLowerCase() === 'off') return { mode: 'off', source: 'env', warning: null };
    return { mode: 'off', source: 'env', warning: 'GHORC_COMMENT_GUARD has an invalid value (only "off" is understood): the comment guard is off until it is unset' };
  }
  const u = MODES.includes(user) ? user : null;
  // a known mode with another case or with surrounding spaces is not read either: each gets its own warning
  const known = !u && typeof user === 'string' && MODES.includes(user.trim().toLowerCase());
  const warning = !known
    ? null
    : !MODES.includes(user.trim())
      ? 'commentGuard in the user file is a known mode in another case (only off, observe, enforce in lower case are read): it counts as unset'
      : user !== user.trim()
        ? 'commentGuard in the user file has spaces around a known mode (only the bare words off, observe, enforce are read): it counts as unset'
        : null;
  const p = project && project.enabled === true && (project.mode === 'observe' || project.mode === 'enforce') ? project.mode : null;
  if (p && (!u || rank(p) > rank(u))) return { mode: p, source: 'project', warning };
  if (u) return { mode: u, source: 'user', warning };
  return { mode: 'off', source: 'default', warning };
}

// guards.comment.mode (1.1.7) caps what the project file itself asks for. It never lowers the user's own mode: the cap is
// applied to the project's object before effectiveMode() compares it with the user's.
function capProject(tone, cap) {
  if (cap === 'off') return { ...tone, enabled: false };
  if (cap === 'observe' && tone.mode === 'enforce') return { ...tone, mode: 'observe' };
  return tone;
}

// The commentTone object of the project file as the guard finds it (CLAUDE_PROJECT_DIR, the cwd ancestors, and from a linked
// worktree the main checkout), or undefined: no file, an unreadable file or no such key. The status line and the setup items call
// this too, so what they show is what the guard acts on. Reads files only.
function projectTone(cwd) {
  try {
    const config = require('./config.cjs');
    const file = config.findConfig(cwd);
    const json = file ? config.readJson(file) : null;
    if (json && json.commentTone && typeof json.commentTone === 'object') return capProject(json.commentTone, json.guards?.comment?.mode);
  } catch {
    /* an unreadable project file contributes nothing */
  }
  return undefined;
}

module.exports = { effectiveMode, projectTone, MODES };
