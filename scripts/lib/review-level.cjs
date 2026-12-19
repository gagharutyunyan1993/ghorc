'use strict';
// The one place of the review depth precedence (the mr-review preamble, setup and the status block all call it; none re-implements
// it). Pure: no I/O, every value comes in as an argument (the userConfig value is read by the caller; scripts never read it).
//
// resolveLevel({ arg, project, user, userConfig, fallback }) -> { level, source, warnings }
//   arg:        the [level] argument of the command (empty or undefined = not given)
//   project:    the review.level value of the project file ('' = fall through)
//   user:       the depth stored for this repository in the per-user file (repos.<origin>, see user-prefs.cjs repoDepth)
//   userConfig: the value of the plugin's reviewLevel setting
//   fallback:   the depth when nothing is set; default 'medium' (the userConfig default); null = no depth (level null)
// Order, first valid word wins: arg, project, user, userConfig, fallback. A value that is not one of the five words (a different
// case, spaces, a placeholder that was never replaced) is ignored with one warning line and the next layer is asked; it is never
// fatal. source is 'argument', 'project', 'user', 'userConfig' or 'default'.
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const LAYERS = [
  ['arg', 'argument', 'the level argument'],
  ['project', 'project', 'review.level in the project file'],
  ['user', 'user', 'the repository depth in the user file'],
  ['userConfig', 'userConfig', 'the reviewLevel setting'],
];

const isUnset = (v) => v === undefined || v === null || v === '';

function resolveLevel(input = {}) {
  const warnings = [];
  for (const [field, source, what] of LAYERS) {
    const v = input[field];
    if (isUnset(v)) continue;
    if (typeof v === 'string' && LEVELS.includes(v)) return { level: v, source, warnings };
    warnings.push(`${what} is not one of ${LEVELS.join(', ')}: ignored`);
  }
  const fb = input.fallback === undefined ? 'medium' : input.fallback;
  return { level: LEVELS.includes(fb) ? fb : null, source: 'default', warnings };
}

// The status line text of contract C-11: `review: <enabled|disabled> (level <word|none>, <project|user|userConfig|default>)`.
// An argument is never part of the status line, so a source of 'argument' prints as 'default'.
function statusLine({ enabled, level, source } = {}) {
  const src = ['project', 'user', 'userConfig', 'default'].includes(source) ? source : 'default';
  return `review: ${enabled === true ? 'enabled' : 'disabled'} (level ${LEVELS.includes(level) ? level : 'none'}, ${src})`;
}

module.exports = { resolveLevel, statusLine, LEVELS };
