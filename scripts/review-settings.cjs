'use strict';
// review-settings.cjs: every setting the review skill needs, in one call, so the skill reads nothing else. It runs in the current
// working directory (the repository under review), reads the project file (config.findConfig from the cwd upwards, CLAUDE_PROJECT_DIR is
// ignored so that the project file and the origin come from the same repository), the per-user file (user-prefs.cjs) and the `origin` remote, and prints plain
// `key: value` lines:
//   project-file: yes|no      enabled: true|false (false only when the project file sets review.enabled to false)
//   host: auto|gitlab|github  repo: <project.repo or empty>
//   origin: <host/path | none | refused>   (the remote normalised by normRemote; one that holds a secret prints `refused`, nothing of it)
//   slug-suffix: <first 8 hex of sha256 of the normalised origin, 00000000 without one>
//   level: <word>  source: argument|project|user|userConfig|default
//   verify: each|p0p1  (only when the project file sets review.verify; no line means each)   then zero or more `warning: <text>`
// The depth comes from review-level.cjs resolveLevel (argument, project, user file for this origin, plugin setting, 'medium').
// `/ghorc:status` calls the same function (setup.cjs reviewLines), so the status line and the skill agree.
const crypto = require('node:crypto');
const config = require('./lib/config.cjs');
const { git, cliRoot } = require('./lib/root.cjs');
const { resolveLevel, LEVELS } = require('./lib/review-level.cjs');
const userPrefs = require('./user-prefs.cjs');

const HOSTS = ['auto', 'gitlab', 'github'];
const NO_SUFFIX = '00000000';

const clean = (t) => String(t === undefined ? '' : t).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The origin of the repository: { origin: 'host/path' | '', refused: boolean }. The raw URL is never returned: a remote that
// holds a secret shape (credentials in a URL, a token) is refused, so nothing of it can reach an output or a stored key.
function originOf(cwd) {
  try {
    const r = git(['remote', 'get-url', 'origin'], cliRoot(cwd));
    if (r.status !== 0) return { origin: '', refused: false };
    const raw = String(r.stdout).split(/\r?\n/)[0].trim();
    if (!raw) return { origin: '', refused: false };
    if (userPrefs.secretShape(raw)) return { origin: '', refused: true };
    return { origin: userPrefs.normRemote(raw), refused: false };
  } catch {
    return { origin: '', refused: false };
  }
}

// The settings of the repository at cwd.
//   opts.arg, opts.userConfig: the level argument and the raw reviewLevel setting text (empty or undefined = not given)
//   opts.file, opts.project, opts.up: already read values (the status block passes its own so that nothing is read twice)
// -> { projectFile, enabled, host, repo, origin, refused, slugSuffix, level, source, verify (null = unset), warnings }
function settings(cwd, opts = {}) {
  const dir = cwd || process.cwd();
  const warnings = [];
  const file = 'file' in opts ? opts.file : config.findConfig(dir, { cli: true }); // the cwd lookup: never CLAUDE_PROJECT_DIR, so the project file and the origin are of one repository
  const project = 'project' in opts ? opts.project : file ? config.readJson(file) : null;
  const rev = isObj(project) && isObj(project.review) ? project.review : {};
  const proj = isObj(project) && isObj(project.project) ? project.project : {};
  let host = 'auto';
  if (proj.host !== undefined && proj.host !== '') {
    if (HOSTS.includes(proj.host)) host = proj.host;
    else warnings.push(`project.host in the project file is not one of ${HOSTS.join(', ')}: auto is used`);
  }
  const repo = typeof proj.repo === 'string' ? clean(proj.repo) : '';
  const { origin, refused } = originOf(dir);
  if (refused) warnings.push('the origin remote holds credentials or a token: it is not used and not stored');
  const up = 'up' in opts ? opts.up : userPrefs.read();
  const user = origin && up && up.state === 'ok' ? userPrefs.repoDepth(up.data, origin) : null;
  const r = resolveLevel({ arg: opts.arg, project: rev.level, user, userConfig: opts.userConfig, fallback: 'medium' });
  warnings.push(...r.warnings);
  let verify = null; // unset: no line, the output stays as it was before the key existed
  if (rev.verify !== undefined) {
    verify = rev.verify === 'p0p1' ? 'p0p1' : 'each';
    if (rev.verify !== verify) warnings.push('review.verify in the project file is not each or p0p1: each is used');
  }
  return {
    projectFile: Boolean(file),
    enabled: rev.enabled !== false, // only an explicit false stops it (1.1.0: an unset key means on)
    host,
    repo,
    origin,
    refused,
    slugSuffix: origin ? crypto.createHash('sha256').update(origin).digest('hex').slice(0, 8) : NO_SUFFIX,
    level: r.level,
    source: r.source,
    verify,
    warnings,
  };
}

// Stores the depth for the origin of the repository through the user file module: { ok, reason }.
function remember(cwd, word) {
  if (!LEVELS.includes(word)) return { ok: false, reason: `${clean(word).slice(0, 40)} is not one of ${LEVELS.join(', ')}` };
  const { origin, refused } = originOf(cwd || process.cwd());
  if (!origin) return { ok: false, reason: refused ? 'the origin remote holds credentials or a token' : 'this repository has no origin remote' };
  try {
    userPrefs.set(`repos.${origin}`, word);
    return { ok: true, reason: '' };
  } catch (e) {
    return { ok: false, reason: clean(e.message).slice(0, 160) };
  }
}

function render(s) {
  const out = [
    `project-file: ${s.projectFile ? 'yes' : 'no'}`,
    `enabled: ${s.enabled}`,
    `host: ${s.host}`,
    `repo: ${s.repo}`,
    `origin: ${s.refused ? 'refused' : s.origin || 'none'}`,
    `slug-suffix: ${s.slugSuffix}`,
    `level: ${s.level === null ? 'none' : s.level}`,
    `source: ${s.source}`,
  ];
  if (s.verify) out.push(`verify: ${s.verify}`);
  for (const w of s.warnings) out.push(`warning: ${clean(w)}`);
  return out;
}

const HELP =
  'review-settings.cjs [--arg <word>] [--userconfig <value>] [--remember <word>] [--repo <dir>]: prints the settings of the review skill for the repository ' +
  'in the current directory (or in --repo <dir>) as key: value lines, in this order: project-file (yes or no), enabled (false only when the project file sets review.enabled to false), ' +
  'host (auto, gitlab or github), repo (project.repo or empty), origin (the origin remote as host/path, none, or refused when it holds a secret; ' +
  'the raw URL is never printed), slug-suffix (the first 8 hex characters of the sha256 of the normalised origin, 00000000 without one), ' +
  'level (low, medium, high, xhigh or max) and source (argument, project, user, userConfig or default), then verify (each or p0p1, printed only when the project file sets review.verify; no line means each), then warning lines. ' +
  '--arg is the level argument of the command; --userconfig is the raw reviewLevel setting text (a placeholder that was never replaced is a warning ' +
  'and the next layer answers). The order of the layers: argument, project file (review.level), the user file entry repos.<origin>, the setting, medium. ' +
  '--remember <word> stores that depth for this origin in the user file and prints remembered: <word>, or a warning line when it cannot. ' +
  'Exit 0 whatever the settings; exit 2 with a message on stderr for bad arguments.';

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--arg') o.arg = val();
    else if (a === '--userconfig') o.userConfig = val();
    else if (a === '--remember') o.remember = val();
    else if (a === '--repo') o.repo = val();
    else throw new Error(`unknown argument ${clean(a).slice(0, 40)}`);
  }
  return o;
}

module.exports = { settings, remember, render, originOf };

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP);
    process.exit(0);
  }
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`review-settings: ${clean(e.message)}\n`);
    process.exit(2);
  }
  // --repo: the repository under review when it is not the current directory (1.1.0); it must be an existing directory
  const dir = o.repo === undefined ? process.cwd() : require('node:path').resolve(o.repo);
  if (o.repo !== undefined && !require('node:fs').statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    process.stderr.write('review-settings: --repo is not a directory\n');
    process.exit(2);
  }
  const s = settings(dir, { arg: o.arg, userConfig: o.userConfig });
  const lines = render(s);
  if (o.remember !== undefined) {
    const r = remember(dir, o.remember);
    lines.push(r.ok ? `remembered: ${o.remember}` : `warning: not remembered: ${r.reason}`);
  }
  console.log(lines.join('\n'));
  process.exit(0);
}
