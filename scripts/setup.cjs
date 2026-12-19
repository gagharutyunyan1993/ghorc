'use strict';
// ghorc setup: --check reports what differs from the recommended setup; --apply <all|id,id,...> fixes chosen items.
// No npm dependencies (git is used by lib/root.cjs to find the main root and here for the exclude path); GHORC_HOME overrides HOME/USERPROFILE (used by tests).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cliRoot, git, gitCommonRoot, gitDirs } = require('./lib/root.cjs');
const cmdlib = require('./lib/cmd.cjs');
const { slotConfig } = require('./lib/slots.cjs');

const PLUGIN_ROOT = path.join(__dirname, '..');
const MARKER = '<!-- ghorc -->';
// the ctx files live in the tmp dir since 0.11; the profile and the default ticket dir are local working files (0.19.0)
const EXCLUDE_LINES = ['.claude/ghorc-out/', '.claude/ghorc-profile.md', '.claude/ghorc-tickets/'];
// Item `localFiles` ("yes", a shared repository): the project file stays out of git. Apart from EXCLUDE_LINES, because the item
// `exclude` is part of "--apply all" and this one is the user's answer.
const LOCAL_FILE_LINES = ['.claude/ghorc.json'];
const cg = require('./lib/ctxguard.cjs');
const { load } = require('./lib/config.cjs');
const userPrefs = require('./user-prefs.cjs');
const reviewLevel = require('./lib/review-level.cjs'); // the one place of the review depth precedence and of the status line text
const { effectiveMode, projectTone } = require('./lib/tone-mode.cjs'); // the one place of the comment-guard precedence
const { secretShape } = userPrefs; // free text of --answers-stdin never holds a secret (shared with user-prefs.cjs set)

// Autocompact must fire ABOVE ctxHandoff, or a compaction drops the counter before the context guard reacts.
// Recommended: ctxHandoff + 35K tokens as a share of the window, rounded up (1M window: 30). A value that
// compacts at or below ctxHandoff is wrong; one that compacts more than 50K above it is too late.
const PCT_MARGIN = 35000;
const PCT_MAX_OVER = 50000;
const WINDOW_DEFAULT = 1000000;

// { recommended: '<pct>', ok(value) -> boolean, window }.
function pctPlan(root) {
  let handoff = 265000;
  try {
    handoff = cg.thresholds(load(root, { cli: true })).handoff;
  } catch {
    /* defaults */
  }
  const window = cg.newestWindowSize(root) || WINDOW_DEFAULT;
  const tokens = (v) => (Number(v) * window) / 100;
  return {
    window,
    handoff,
    // A window smaller than ctxHandoff + 35K (a 200K model) cannot hold the margin: cap at 95 and let `ok` say it is wrong.
    recommended: String(Math.min(95, Math.ceil(((handoff + PCT_MARGIN) / window) * 100))),
    ok: (v) => v !== undefined && v !== null && Number.isFinite(Number(v)) && tokens(v) > handoff && tokens(v) <= handoff + PCT_MAX_OVER,
  };
}

// The hard rules (1.1.8) as permissions.deny entries of Claude Code. The item denyRules only proposes them: it is never part
// of "all", and --apply denyRules --scope <project|local|user> writes them after the owner's yes. Claude Code merges the deny
// lists of every scope, so a rule counts as present wherever it is. They hold for every session, the lead's too.
const DENY_SCOPES = ['project', 'local', 'user'];
// A bare path in a deny rule is anchored to the session's current directory, so a worktree session would miss the main
// checkout. `//<path>` is absolute from the filesystem root; on Windows C:\a is matched as /c/a.
function absRulePath(root) {
  const posix = String(root)
    .replace(/\\/g, '/')
    .replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`)
    .replace(/\/+$/, '')
    .replace(/[*?[\]]/g, '\\$&'); // gitignore syntax: a literal bracket of a directory name
  return `/${posix}`;
}
function denyRuleList(branches, root) {
  const names = (Array.isArray(branches) ? branches : []).filter((b) => typeof b === 'string' && /^[A-Za-z0-9._/-]+$/.test(b));
  const commands = [
    // paid calls
    'claude -p *',
    'claude --print *',
    'claude * -p *',
    'claude * --print *',
    // force-push
    'git push *--force*',
    'git push -f *',
    'git push * -f',
    'git push * -f *',
    'git push * +*',
    // skipping the git hooks, the pre-push leak guard among them
    ...['commit', 'push', 'merge', 'rebase', 'pull', 'am'].map((sub) => `git ${sub} *--no-verify*`),
    'git commit -n *',
    'git commit * -n',
    'git commit * -n *',
    // push to a protected branch
    ...names.flatMap((b) => [`git push * ${b}`, `git push * ${b} *`, `git push * *:${b}`, `git push * *:${b} *`, `git push * refs/heads/${b}`]),
  ];
  const abs = absRulePath(root);
  const secrets = ['.env*', 'data/**'];
  const guarded = ['.claude/settings.json', '.claude/settings.local.json', '.claude/hooks/**', '.claude/ghorc.json', '.git/hooks/**', '.git/config'];
  return [
    ...secrets.map((p) => `Read(${p})`),
    ...secrets.map((p) => `Read(${abs}/**/${p})`), // an anchored pattern needs **/ to match at any depth, like the bare one
    ...commands.flatMap((c) => [`Bash(${c})`, `PowerShell(${c})`]),
    // hooks and settings
    ...guarded.map((p) => `Edit(${p})`),
    ...guarded.map((p) => `Edit(${abs}/${p})`),
    'Edit(~/.claude/settings.json)',
    // the installed plugins, ghorc's own hook scripts among them; Claude Code checks edits against Edit() rules only
    'Edit(~/.claude/plugins/**)',
  ];
}
// The settings file of a scope; userFile is the user's settings.json of this run.
const denyFile = (root, userFile, scope) =>
  scope === 'user' ? userFile : path.join(root, '.claude', scope === 'local' ? 'settings.local.json' : 'settings.json');
const denyListOf = (json) => (json && json.permissions && Array.isArray(json.permissions.deny) ? json.permissions.deny : []);

// Opt-in guards offered by setup: --apply <id> sets exactly the key below in the project config; never part of "all".
const GUARDS = [
  {
    id: 'capacity',
    key: 'capacity.enabled',
    why: 'demands an idle reason when the machine has spare capacity and watches the weekly cap',
    on: (sub) => sub('capacity').enabled === true,
    set: (o) => {
      o.capacity = o.capacity && typeof o.capacity === 'object' ? o.capacity : {};
      o.capacity.enabled = true;
    },
  },
  {
    id: 'heavySlots',
    key: 'heavySlots.slots',
    why: 'limits heavy checks per machine; the check command must go through scripts/heavy-slot.cjs',
    on: (sub) => slotConfig({ heavySlots: sub('heavySlots') }).slots > 0, // the reader of the key: absent, 0 or invalid = off
    set: (o) => {
      o.heavySlots = o.heavySlots && typeof o.heavySlots === 'object' ? o.heavySlots : {};
      o.heavySlots.slots = 2;
    },
  },
  {
    id: 'pushGuard',
    key: 'handoff.pushGuard',
    why: 'no candidate lead while in-flight branches are unpushed',
    on: (sub) => sub('handoff').pushGuard === true,
    set: (o) => {
      o.handoff = o.handoff && typeof o.handoff === 'object' ? o.handoff : {};
      o.handoff.pushGuard = true;
    },
  },
  {
    id: 'stickyOnCompact',
    key: 'handoff.stickyOnCompact',
    why: 'a compaction makes the lead hand over at once, because the token number is wrong after it; needs GHORC_ROLE=lead',
    on: (sub) => sub('handoff').stickyOnCompact === true,
    set: (o) => {
      o.handoff = o.handoff && typeof o.handoff === 'object' ? o.handoff : {};
      o.handoff.stickyOnCompact = true;
    },
  },
  {
    id: 'gitGuard',
    key: 'git.guard',
    why: 'denies --no-verify, force push, push to main/master or without an explicit branch, and hooksPath/alias config, in every session',
    on: (sub) => sub('git').guard === true,
    set: (o) => {
      o.git = o.git && typeof o.git === 'object' ? o.git : {};
      o.git.guard = true;
    },
  },
  {
    id: 'ciRetry',
    key: 'ciRetry.enabled',
    why: 'a CI restart beyond the free one needs a written reason, and a hard cap stops blind retries',
    on: (sub) => sub('ciRetry').enabled === true,
    set: (o) => {
      o.ciRetry = o.ciRetry && typeof o.ciRetry === 'object' ? o.ciRetry : {};
      o.ciRetry.enabled = true;
    },
  },
];

// --apply permissions --mode <name>: the arguments written to worker.permissionArgs and handoff.candidatePermissionArgs.
const PERMISSION_MODES = {
  bypass: ['--permission-mode', 'bypassPermissions'],
  acceptEdits: ['--permission-mode', 'acceptEdits'],
  prompts: [],
};

// --apply leadTabClose --closer <name>: the value written to handoff.allowSendKeysExit (who closes the old lead tab).
const TAB_CLOSERS = { lead: true, owner: false };

// --apply confine --confine <on|off> and --apply workerProfile --profile <on|off>: the owner's choice, never defaulted.
const SWITCH = ['on', 'off'];

// The checkbox screen of /ghorc:setup (item `features`, --interview features): one box per shipped feature, each with the
// project key it writes (true when checked, false when not). Only shipped boxes are listed; a re-run shows the current state.
// commentTone is unchecked until chosen (`unchecked`: the default is off) and asks its mode (observe or enforce) when checked.
const FEATURE_BOXES = [
  { id: 'methods', key: 'methods.enabled', label: 'decision methods and red-team critic' },
  { id: 'commentTone', key: 'commentTone.enabled', label: 'comment-tone guard', unchecked: true },
  { id: 'review', key: 'review.enabled', label: 'MR review (/ghorc:mr-review)' },
  { id: 'ticket', key: 'ticket.enabled', label: 'ticket pipeline (/ghorc:ticket)', unchecked: true },
];
const TICKET_BOX = FEATURE_BOXES.find((b) => b.id === 'ticket');
// The ticket group of the features answer: { "ticket": { baseBranch, branchPattern, commitLanguage, authorPrefix } }, only with the
// ticket box checked. The first three go to the project keys project.<name>; authorPrefix goes to the per-user file, never the project.
const TICKET_GROUP = ['baseBranch', 'branchPattern', 'commitLanguage', 'authorPrefix'];
const TICKET_DEFAULTS = { baseBranch: '', branchPattern: '{author}/{id}-{slug}', commitLanguage: 'en' };
function ticketGroupProblem(g) {
  if (!isObject(g)) return 'ticket must be an object like {"baseBranch": "main", "branchPattern": "{author}/{id}-{slug}", "commitLanguage": "en", "authorPrefix": "alice"}';
  const bad = Object.keys(g).filter((k) => !TICKET_GROUP.includes(k));
  if (bad.length) return `ticket: unknown key(s) ${bad.join(', ')} (known: ${TICKET_GROUP.join(', ')})`;
  for (const k of Object.keys(g)) if (typeof g[k] !== 'string') return `ticket.${k} must be a string`;
  if (Object.hasOwn(g, 'baseBranch') && (/[\s\x00-\x1f~^:?*[\\]/.test(g.baseBranch) || g.baseBranch.startsWith('-') || g.baseBranch.length > 200)) return 'ticket.baseBranch must be a branch name ("" detects the default branch)';
  if (Object.hasOwn(g, 'branchPattern') && (!g.branchPattern.includes('{slug}') || g.branchPattern.length > 200 || /\s/.test(g.branchPattern))) return 'ticket.branchPattern must contain {slug} and no blank, for example {author}/{id}-{slug}';
  if (Object.hasOwn(g, 'commitLanguage') && !/^[A-Za-z]{2}$/.test(g.commitLanguage)) return 'ticket.commitLanguage must be two letters, for example en';
  if (Object.hasOwn(g, 'authorPrefix')) {
    try {
      userPrefs.validate('authorPrefix', g.authorPrefix);
    } catch (e) {
      return e.message;
    }
  }
  return null;
}
const REVIEW_BOX = FEATURE_BOXES.find((b) => b.id === 'review');
const REVIEW_LEVELS = reviewLevel.LEVELS; // what a checked review box may ask (the answer reviewLevel; optional)
const TONE_BOX = FEATURE_BOXES.find((b) => b.id === 'commentTone');
const TONE_MODES = ['observe', 'enforce']; // what a checked box asks (the answer commentToneMode); the user file also takes off
const COMMENT_GUARD_QUESTION = 'Comment guard mode for every project of this user (off, observe or enforce)';

// Item `dupMethods`: another plugin that ships the decision methods skill (the standalone methodology-toolkit, or the copy that
// ghorc 0.14.2 and older pulled in as a dependency) next to ghorc lists the skill twice and runs a second report check on
// ghorc's two agents. The enabledPlugins of the user, project and local settings are scanned.
const METHODS_SKILL = 'methodology-driven-thinking';
const METHODS_PLUGIN = 'methodology-toolkit'; // the plugin that shipped the skill before ghorc did
const DEPENDENCY_COPY = `${METHODS_PLUGIN}@ghorc`; // listed even while disabled: it is an orphan install of an older ghorc
// A plugin key is used (printed, counted) only in this shape: a repository's settings file is not trusted text.
// The plugin name and the marketplace name are at most 64 characters each.
const PLUGIN_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// `claude plugin uninstall` defaults to user scope, so a copy found at project or local scope needs its flag.
const removalCommand = (key, scope) => `claude plugin uninstall ${key}${scope === 'project' || scope === 'local' ? ` --scope ${scope}` : ''}`;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// "a.b" in obj, or undefined
function getPath(obj, dotted) {
  let v = obj;
  for (const part of dotted.split('.')) v = isObject(v) && Object.hasOwn(v, part) ? v[part] : undefined;
  return v;
}

function setPath(obj, dotted, value) {
  const parts = dotted.split('.');
  let o = obj;
  for (const part of parts.slice(0, -1)) {
    o[part] = isObject(o[part]) ? o[part] : {};
    o = o[part];
  }
  o[parts[parts.length - 1]] = value;
}

function home() {
  return process.env.GHORC_HOME && process.env.GHORC_HOME.trim() ? process.env.GHORC_HOME : os.homedir();
}

// The Claude config directory in use: CLAUDE_CONFIG_DIR when set, else <home>/.claude (GHORC_HOME overrides home in tests).
function claudeConfigDir() {
  const d = process.env.CLAUDE_CONFIG_DIR;
  return typeof d === 'string' && d.trim() ? d : path.join(home(), '.claude');
}

// Project root of a CLI tool: git toplevel of cwd (--cwd overrides cwd); CLAUDE_PROJECT_DIR is ignored (lib/root.cjs).
function findRoot(cwd) {
  return cliRoot(cwd);
}

function leadDefaults(root) {
  const tpl = readJson(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'defaults.json')) || {};
  const proj = readJson(path.join(root, '.claude', 'ghorc.json')) || {};
  return { ...(tpl.lead || {}), ...(proj.lead || {}) };
}

// lead.model -> full model id (the key of modelSettings). A full id passes through; an alias (opus, sonnet, haiku,
// fable) resolves to the id the newest ctx file of the project recorded for it, so no model version is pinned here and
// a new model behind the alias is picked up by the next session. Null when no session has recorded the alias yet.
function fullModelId(m, root) {
  if (typeof m !== 'string' || !m) return null;
  if (m.includes('-')) return m;
  return cg.newestModelId(root, m);
}

function perModelEffort(settings, model) {
  const ms = settings.modelSettings && typeof settings.modelSettings === 'object' ? settings.modelSettings[model] : null;
  return ms && typeof ms === 'object' ? ms.effortLevel : undefined;
}

// A missing top-level effortLevel is fine. Not ok: a per-model value that differs, or (without one) a differing top-level value.
function effortOk(settings, model, want) {
  const pm = perModelEffort(settings, model);
  if (pm !== undefined) return pm === want;
  return settings.effortLevel === undefined || settings.effortLevel === want;
}

function statusLineCommand() {
  return `node "${path.join(PLUGIN_ROOT, 'scripts', 'statusline.cjs').replace(/\\/g, '/')}"`;
}

// True when settings point at a plugin-cache copy of statusline.cjs that is not the running copy (older version). Any
// config dir counts (~/.claude, ~/.claude-work, CLAUDE_CONFIG_DIR): the cache is <config dir>/plugins/cache/.
function statusLineStale(slCmd) {
  const norm = (x) => String(x).split('\\').join('/').toLowerCase();
  const cmd = norm(slCmd);
  const mine = norm(path.join(PLUGIN_ROOT, 'scripts', 'statusline.cjs'));
  if (!norm(PLUGIN_ROOT).includes('/plugins/cache/')) return false;
  if (!/\/plugins\/cache\/.*statusline\.cjs/.test(cmd)) return false;
  return !cmd.includes(mine);
}

// Where `apply` saves the status line it replaces: next to the settings file it edits.
function statusLineBackup(settingsFile) {
  return path.join(path.dirname(settingsFile), 'ghorc-statusline-backup.json');
}

// `--restore statusline`: puts the saved previous statusLine back (removes the key when there was none) and deletes the backup.
function restoreStatusLine(cwd) {
  const c = check(cwd);
  const bakFile = statusLineBackup(c.settingsFile);
  const saved = readJson(bakFile);
  if (saved === null || typeof saved !== 'object') throw new Error(`no saved previous status line (${bakFile} is missing)`);
  if (c.settingsError) throw new Error(`${c.settingsFile}: ${c.settingsError}; fix it by hand first`);
  const exists = fs.existsSync(c.settingsFile);
  const settings = exists ? readJson(c.settingsFile) : {};
  const diff = [];
  if (exists) {
    const bak = `${c.settingsFile}.ghorc-${stamp()}.bak`;
    fs.copyFileSync(c.settingsFile, bak);
    diff.push(`backup: ${bak}`);
  }
  const had = saved.had === true;
  diff.push(`- statusLine: ${JSON.stringify(settings.statusLine ?? null)}\n+ statusLine: ${had ? JSON.stringify(saved.value) : '(removed)'}`);
  if (had) settings.statusLine = saved.value;
  else delete settings.statusLine;
  fs.mkdirSync(path.dirname(c.settingsFile), { recursive: true });
  fs.writeFileSync(c.settingsFile, JSON.stringify(settings, null, 2) + '\n');
  fs.rmSync(bakFile, { force: true });
  diff.push(`deleted ${bakFile}`);
  return { diff };
}

// Path of info/exclude as git sees it (right also in a linked worktree); falls back to <root>/.git/info/exclude.
// Project's own roles: .claude/agents/*.md (name, model, effort, first sentence of description).
function projectRoles(root) {
  const dir = path.join(root, '.claude', 'agents');
  let files = [];
  try {
    files = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
  return files.map((f) => {
    const text = (readText(path.join(dir, f)) || '').replace(/^\uFEFF/, '');
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    const fm = {};
    if (m) {
      for (const line of m[1].split(/\r?\n/)) {
        const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
        if (kv) fm[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
      }
    }
    const desc = (fm.description || '').replace(/\|/g, '/');
    const first = (/^(.*?[.!?])(\s|$)/.exec(desc) || [, desc])[1].slice(0, 80);
    return { name: fm.name || f.replace(/\.md$/i, ''), model: fm.model || '?', effort: fm.effort || '?', purpose: first };
  });
}

function excludePath(root) {
  const d = gitDirs(root);
  return d ? { file: path.join(d.common, 'info', 'exclude'), git: true } : { file: path.join(root, '.git', 'info', 'exclude'), git: false };
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

// Names of package.json scripts that look heavy (test, e2e, build, lint) in the root and in app/.
const HEAVY_NAME = /(^|[:_-])(tests?|e2e|full|build|lint|typecheck)([:_-]|$)/i;
const escRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Proposed heavyCommands regexes from package.json scripts; patterns that match checks.fast are left out
// (agents run fast, so it must never be denied). Returns string[].
function proposeHeavy(root, fast) {
  const names = [];
  for (const dir of [root, path.join(root, 'app')]) {
    const pkg = readJson(path.join(dir, 'package.json'));
    if (!pkg || typeof pkg.scripts !== 'object' || pkg.scripts === null) continue;
    for (const n of Object.keys(pkg.scripts)) if (HEAVY_NAME.test(n) && !names.includes(n)) names.push(n);
  }
  // one regex per script (`npm test` for test); a script already covered by an earlier regex adds nothing
  const f = typeof fast === 'string' ? fast.trim() : '';
  const out = [];
  for (const n of names) {
    const re = n === 'test' ? String.raw`^npm\s+(?:run\s+)?test\b(?!:)` : String.raw`^npm\s+run\s+${escRe(n)}\b`;
    const cmd = n === 'test' ? 'npm test' : `npm run ${n}`;
    if (f && cmdlib.matches(f, cmdlib.compile([re]))) continue;
    if (out.length && cmdlib.matches(cmd, cmdlib.compile(out))) continue;
    out.push(re);
  }
  return out;
}

// Reads <root>/.claude/ghorc.json (creating it from the template when missing), applies mutate(obj), writes it back.
function editProjectConfig(root, mutate) {
  const dst = path.join(root, '.claude', 'ghorc.json');
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (!fs.existsSync(dst)) fs.copyFileSync(path.join(PLUGIN_ROOT, 'templates', 'ghorc.json'), dst);
  const obj = readJson(dst);
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${dst} is not valid JSON; fix it by hand first`);
  mutate(obj);
  fs.writeFileSync(dst, JSON.stringify(obj, null, 2) + '\n');
  return dst;
}

// Plugins other than ghorc that ship the decision methods skill, found in the enabledPlugins of the user, project and local
// settings: [{ key, scope, enabled, command }] (one entry per key and scope). A plugin counts when it is the old
// methodology-toolkit by name, or when its installed copy holds the skill. A disabled entry is listed only for the dependency
// copy, whose install stays behind until it is uninstalled. `root` is the project root; the user scope is the Claude config
// directory in use (CLAUDE_CONFIG_DIR, else <home>/.claude). Only keys of the plain name@marketplace shape count, and only the
// running ghorc copy (ghorc@ghorc, or the key installed at PLUGIN_ROOT) is left out.
function findDupMethods(root) {
  const claudeDir = claudeConfigDir();
  const files = [
    ['user', path.join(claudeDir, 'settings.json')],
    ['project', path.join(root, '.claude', 'settings.json')],
    ['local', path.join(root, '.claude', 'settings.local.json')],
  ];
  const installed = readJson(path.join(claudeDir, 'plugins', 'installed_plugins.json'));
  const rowsOf = (key) => {
    const all = isObject(installed) && isObject(installed.plugins) && Object.hasOwn(installed.plugins, key) ? installed.plugins[key] : [];
    return Array.isArray(all) ? all : [];
  };
  // a network path is never handed to the file system (on Windows it would reach out to that host)
  const local = (p) => typeof p === 'string' && p !== '' && !/^[\\/]{2}/.test(p);
  const running = path.resolve(PLUGIN_ROOT);
  const isRunning = (key) => key === 'ghorc@ghorc' || rowsOf(key).some((r) => isObject(r) && local(r.installPath) && path.resolve(r.installPath) === running);
  const ships = (key) =>
    key.split('@')[0] === METHODS_PLUGIN ||
    rowsOf(key).some((r) => isObject(r) && local(r.installPath) && fs.existsSync(path.join(r.installPath, 'skills', METHODS_SKILL, 'SKILL.md')));
  const found = [];
  for (const [scope, file] of files) {
    const settings = readJson(file);
    const plugins = isObject(settings) && isObject(settings.enabledPlugins) ? settings.enabledPlugins : {};
    for (const [key, value] of Object.entries(plugins)) {
      if (!PLUGIN_KEY.test(key) || isRunning(key) || !ships(key)) continue;
      const enabled = value !== false;
      if (enabled || key === DEPENDENCY_COPY) found.push({ key, scope, enabled, command: removalCommand(key, scope) });
    }
  }
  return found;
}

// The checkbox screen: { screen, project, boxes: [{ id, label, key, checked }] }. Without a project file there is no box to
// show (the project is not opted in); `checked` is the current value, true while the key is unset (the default).
function featuresScreen(cwd, root = findRoot(cwd)) {
  const file = path.join(root, '.claude', 'ghorc.json');
  const project = fs.existsSync(file);
  const cfg = project ? readJson(file) || {} : {};
  const checkedOf = (b) => (b.unchecked ? getPath(cfg, b.key) === true : getPath(cfg, b.key) !== false);
  const boxes = project ? FEATURE_BOXES.map((b) => ({ id: b.id, label: b.label, key: b.key, checked: checkedOf(b) })) : [];
  if (project) {
    const m = getPath(cfg, 'commentTone.mode');
    boxes.find((b) => b.id === TONE_BOX.id).mode = TONE_MODES.includes(m) ? m : '';
    const lv = getPath(cfg, 'review.level');
    boxes.find((b) => b.id === REVIEW_BOX.id).level = REVIEW_LEVELS.includes(lv) ? lv : '';
    // the current values of the ticket group (the keys it writes; authorPrefix comes from the per-user file)
    const u = userPrefs.read();
    const values = {};
    for (const k of ['baseBranch', 'branchPattern', 'commitLanguage']) {
      const v = getPath(cfg, `project.${k}`);
      values[k] = typeof v === 'string' ? v : TICKET_DEFAULTS[k];
    }
    values.authorPrefix = u.state === 'ok' && typeof u.data.authorPrefix === 'string' ? u.data.authorPrefix : '';
    boxes.find((b) => b.id === TICKET_BOX.id).values = values;
  } else {
    // no project file: only the guard box, answered at user level (commentGuard in the per-user file)
    const u = userPrefs.read();
    const m = u.state === 'ok' && typeof u.data.commentGuard === 'string' ? u.data.commentGuard : '';
    boxes.push({ id: TONE_BOX.id, label: TONE_BOX.label, key: 'commentGuard', checked: TONE_MODES.includes(m), level: 'user', mode: m });
  }
  return { screen: 'features', project, boxes };
}

// --interview features --answers-stdin: `answers` is { checked: [box ids], commentToneMode?: "observe"|"enforce" }. Every listed box is
// written true, every other box false, so the file records the choice (the item turns ok). A checked commentTone box needs
// commentToneMode (the owner's choice, never defaulted); it is written as commentTone.mode, and "" when the box is unchecked.
// With no project file only the commentTone box exists: the answer goes to the per-user file as commentGuard (off when unchecked,
// and then commentToneMode may be "off" too). Nothing is written when an answer is wrong.
function applyFeatures(cwd, answers) {
  const screen = featuresScreen(cwd);
  if (!isObject(answers) || !Array.isArray(answers.checked) || answers.checked.some((x) => typeof x !== 'string')) {
    throw new Error(`answers must be JSON like {"checked": ["methods"]}: the ids of the checked boxes ([] unchecks all; a checked "commentTone" needs "commentToneMode": "observe" or "enforce"; a checked "review" may add "reviewLevel": one of ${REVIEW_LEVELS.join(', ')}; a checked "ticket" may add "ticket": {${TICKET_GROUP.join(', ')}})`);
  }
  const unknown = answers.checked.filter((id) => !FEATURE_BOXES.some((b) => b.id === id));
  if (unknown.length) throw new Error(`unknown box(es): ${unknown.join(', ')} (known: ${FEATURE_BOXES.map((b) => b.id).join(', ')})`);
  const toneOn = answers.checked.includes(TONE_BOX.id);
  const reviewOn = answers.checked.includes(REVIEW_BOX.id);
  const levelGiven = Object.hasOwn(answers, 'reviewLevel') && answers.reviewLevel !== undefined;
  const level = answers.reviewLevel;
  if (levelGiven && !REVIEW_LEVELS.includes(level)) throw new Error(`reviewLevel must be one of ${REVIEW_LEVELS.join(', ')} (or left out); got ${typeof level === 'string' ? JSON.stringify(level.slice(0, 20)) : typeof level}`);
  if (levelGiven && !reviewOn) throw new Error('reviewLevel belongs to a checked review box');
  const ticketOn = answers.checked.includes(TICKET_BOX.id);
  const groupGiven = Object.hasOwn(answers, 'ticket') && answers.ticket !== undefined;
  const group = groupGiven ? answers.ticket : {};
  if (groupGiven) {
    const why = ticketGroupProblem(group);
    if (why) throw new Error(why);
    if (!ticketOn) throw new Error('the ticket group belongs to a checked ticket box');
  }
  const modeGiven = Object.hasOwn(answers, 'commentToneMode');
  const mode = answers.commentToneMode;
  if (!screen.project && answers.checked.some((id) => id !== TONE_BOX.id)) throw new Error('no .claude/ghorc.json in this project: opt it in first (setup.cjs --apply config)');
  if (toneOn && !TONE_MODES.includes(mode)) throw new Error(`the comment-tone box needs "commentToneMode": "${TONE_MODES.join('" or "')}" (the owner's choice)`);
  if (!toneOn && modeGiven && !(mode === 'off' && !screen.project)) throw new Error('commentToneMode belongs to a checked comment-tone box');
  if (!screen.project) {
    const r = userPrefs.set('commentGuard', toneOn ? mode : 'off');
    return { dst: r.file, diff: [`+ ${r.file}: commentGuard: ${r.value}`] };
  }
  const dst = editProjectConfig(findRoot(cwd), (o) => {
    for (const b of FEATURE_BOXES) setPath(o, b.key, answers.checked.includes(b.id));
    setPath(o, 'commentTone.mode', toneOn ? mode : '');
    if (levelGiven) setPath(o, 'review.level', level);
    for (const k of ['baseBranch', 'branchPattern', 'commitLanguage']) if (Object.hasOwn(group, k)) setPath(o, `project.${k}`, group[k]);
  });
  const diff = [...FEATURE_BOXES.map((b) => `+ ${dst}: ${b.key} = ${answers.checked.includes(b.id)}`), `+ ${dst}: commentTone.mode = ${JSON.stringify(toneOn ? mode : '')}`];
  if (levelGiven) diff.push(`+ ${dst}: review.level = ${JSON.stringify(level)}`);
  for (const k of ['baseBranch', 'branchPattern', 'commitLanguage']) if (Object.hasOwn(group, k)) diff.push(`+ ${dst}: project.${k} = ${JSON.stringify(group[k])}`);
  if (Object.hasOwn(group, 'authorPrefix')) {
    const r = userPrefs.set('authorPrefix', group.authorPrefix); // checked above; the per-user file, never the project file
    diff.push(`+ ${r.file}: authorPrefix: ${JSON.stringify(r.value)}`);
  }
  return { dst, diff };
}

const { normRemote } = userPrefs; // one comparable form of a remote URL or a publicRemotes entry (defined in user-prefs.cjs)

// Every URL git would use for a remote of this repository (fetch urls and push urls, after insteadOf), or [].
function remoteUrls(root) {
  const urls = [];
  try {
    const names = git(['remote'], root);
    if (names.status !== 0) return urls;
    for (const name of String(names.stdout).split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) {
      for (const flags of [[], ['--push']]) {
        const r = git(['remote', 'get-url', ...flags, '--all', name], root);
        if (r.status === 0) urls.push(...String(r.stdout).split(/\r?\n/).map((x) => x.trim()).filter(Boolean));
      }
    }
  } catch {
    /* no git */
  }
  return urls;
}

// Why the repository counts as public, or null: the URL of any remote (url and pushurl) matches an entry of publicRemotes (user
// file; both sides go through normRemote, then a substring test), or its root holds the ghorc manifest. No network lookup.
function publicReason(root) {
  const manifest = readJson(path.join(root, '.claude-plugin', 'plugin.json'));
  if (isObject(manifest) && manifest.name === 'ghorc') return 'the repository holds the ghorc manifest';
  const prefs = userPrefs.read();
  const entries = prefs.state === 'ok' && Array.isArray(prefs.data.publicRemotes) ? prefs.data.publicRemotes.filter((x) => typeof x === 'string').map(normRemote).filter(Boolean) : [];
  if (!entries.length) return null;
  const urls = remoteUrls(root).map(normRemote);
  return urls.some((u) => entries.some((e) => u.includes(e))) ? 'a remote matches publicRemotes' : null;
}

// State of the project file for item `localFiles`, all derived from git (a "no" is not stored).
function localFilesState(root) {
  const file = path.join(root, '.claude', 'ghorc.json');
  const project = fs.existsSync(file);
  const { file: excludeFile, git: hasGit } = excludePath(root);
  const have = (readText(excludeFile) || '').split(/\r?\n/);
  let excluded = LOCAL_FILE_LINES.every((l) => have.includes(l));
  let tracked = false;
  if (project && hasGit) {
    try {
      tracked = git(['ls-files', '--error-unmatch', '--', '.claude/ghorc.json'], root).status === 0;
    } catch {
      /* no git */
    }
  }
  // ignored through .gitignore or any other ignore source counts as local too (git check-ignore: 0 = ignored)
  if (!excluded && hasGit) {
    try {
      excluded = git(['check-ignore', '-q', '--', '.claude/ghorc.json'], root).status === 0;
    } catch {
      /* no git */
    }
  }
  return { file, project, hasGit, excludeFile, excluded, tracked, public: hasGit ? publicReason(root) : null };
}

const LOCAL_FILES_QUESTION = 'Is this a shared repository whose files you do not own? (yes keeps ghorc files local)';
const PUBLIC_REMOTES_QUESTION = 'Remotes you consider public (comma list, each as host/owner or host/owner/repo)';

function localFilesScreen(cwd) {
  const st = localFilesState(findRoot(cwd));
  return { screen: 'localFiles', question: LOCAL_FILES_QUESTION, project: st.project, git: st.hasGit, public: st.public !== null, publicReason: st.public, excluded: st.excluded, tracked: st.tracked };
}

// --interview localFiles --answers-stdin: `answers` is { shared: true | false }. yes adds the exclude line (also before the
// project file exists); no changes nothing and is refused in a public repository (its files must stay local).
function applyLocalFiles(cwd, answers) {
  if (!isObject(answers) || typeof answers.shared !== 'boolean' || Object.keys(answers).length !== 1) {
    throw new Error('answers must be JSON like {"shared": true}: true = a shared repository, keep the ghorc files local; false = commit them');
  }
  const st = localFilesState(findRoot(cwd));
  if (!st.hasGit) throw new Error('this is not a git repository: there is no exclude file to write');
  if (!answers.shared) {
    if (st.public) throw new Error(`refused: ${st.public}, so the ghorc files must stay local (answer yes)`);
    return { diff: [`no change: the files stay as they are; this answer is not stored${st.excluded ? `, and the exclude line in ${st.excludeFile} stays until you remove it` : ''}`] };
  }
  const diff = [];
  for (const line of LOCAL_FILE_LINES) {
    if ((readText(st.excludeFile) || '').split(/\r?\n/).includes(line)) continue;
    appendLine(st.excludeFile, line);
    diff.push(`+ ${st.excludeFile}: ${line}`);
  }
  if (!diff.length) diff.push(`${st.excludeFile}: ${LOCAL_FILE_LINES.join(', ')} already there`);
  if (st.tracked) diff.push('warning: .claude/ghorc.json is already tracked, so the exclude line does not hide it; run `git rm --cached .claude/ghorc.json` yourself and commit');
  return { diff };
}

function userPrefsScreen() {
  const p = userPrefs.read();
  const v = p.state === 'ok' && Array.isArray(p.data.publicRemotes) ? p.data.publicRemotes : null;
  const g = p.state === 'ok' && ['off', 'observe', 'enforce'].includes(p.data.commentGuard) ? p.data.commentGuard : null;
  // the stored remotes are counted, never printed; the guard mode is one of three words, so it is shown
  return {
    screen: 'userPrefs',
    file: userPrefs.userFile(),
    invalid: p.state === 'invalid',
    keys: [
      { key: 'publicRemotes', question: PUBLIC_REMOTES_QUESTION, set: v !== null, count: v === null ? 0 : v.length },
      { key: 'commentGuard', question: COMMENT_GUARD_QUESTION, set: g !== null, value: g },
    ],
  };
}

// --interview userPrefs --answers-stdin: `answers` is { publicRemotes: [strings] } ([] is an answer: no remote counts as public)
// and/or { commentGuard: "off"|"observe"|"enforce" }; every answer is checked before any is written.
function applyUserPrefs(answers) {
  const keys = isObject(answers) ? Object.keys(answers) : [];
  if (!keys.length || keys.some((k) => !userPrefs.KEYS.includes(k))) {
    throw new Error('answers must be JSON like {"publicRemotes": ["example.test/org"]} ([] is an answer) or {"commentGuard": "observe"}');
  }
  for (const k of keys) userPrefs.validate(k, answers[k]);
  return { diff: keys.map((k) => { const r = userPrefs.set(k, answers[k]); return `+ ${r.file}: ${k}: ${Array.isArray(r.value) ? userPrefs.countOf(r.value) : r.value}`; }) };
}

const INTERVIEWS = ['features', 'localFiles', 'userPrefs'];
const ANSWER_EXAMPLE = { features: '{"checked": ["methods"]} (a checked "commentTone" adds "commentToneMode": "observe"|"enforce"; a checked "review" may add "reviewLevel": "low"|"medium"|"high"|"xhigh"|"max"; a checked "ticket" may add "ticket": {"baseBranch": "main", "branchPattern": "{author}/{id}-{slug}", "commitLanguage": "en", "authorPrefix": "alice"})', localFiles: '{"shared": true}', userPrefs: '{"publicRemotes": ["example.test/org"]}' };

// Builds the item list: { id, scope, what, current, recommended, why, ok, owner, warn }.
// opts.project: the autocompact item targets <root>/.claude/settings.local.json instead of the global user settings.
// warn items do not make the setup unclean and are not part of "all"; with applicable they can still be applied by name.
// opts.hook (the SessionStart hint): no process is started (P0 13.12). The root is read from the files, and the two report-only
// items that need git or a terminal program (localFiles, host; both warn, so the hint does not depend on them) are left out.
function check(cwd, opts = {}) {
  const root = opts.hook ? (gitDirs(cwd) || { top: path.resolve(cwd) }).top : findRoot(cwd);
  const settingsFile = path.join(home(), '.claude', 'settings.json');
  let settings = {};
  let settingsError = null;
  let settingsWarning = null; // --project: a broken global file only disables the global items, it never blocks
  if (fs.existsSync(settingsFile)) {
    settings = readJson(settingsFile);
    if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) {
      if (opts.project) settingsWarning = `${settingsFile} is not valid JSON; global items are not checked`;
      else settingsError = 'settings.json is not valid JSON';
      settings = {};
    }
  }
  const localFile = path.join(root, '.claude', 'settings.local.json');
  let pctFile = settingsFile;
  let pctEnv = null; // null: use the global env
  if (opts.project) {
    pctFile = localFile;
    pctEnv = {};
    if (fs.existsSync(localFile)) {
      const j = readJson(localFile);
      if (j === null || typeof j !== 'object' || Array.isArray(j)) settingsError = `${localFile} is not valid JSON`;
      else pctEnv = j.env && typeof j.env === 'object' ? j.env : {};
    }
  }
  const lead = leadDefaults(root);
  const env = settings.env && typeof settings.env === 'object' ? settings.env : {};
  const sl = settings.statusLine;
  const slCmd = sl && typeof sl === 'object' ? String(sl.command || '') : '';
  const items = [];
  const add = (it) => items.push({ owner: false, ...it });

  add({
    id: 'statusLine',
    scope: 'user',
    what: `${settingsFile}: statusLine`,
    current: sl ? slCmd || JSON.stringify(sl) : null,
    recommended: statusLineCommand(),
    why: 'shows model, effort, context, rate limits and writes the ctx file the lead reads',
    ok: /ghorc/i.test(slCmd) && /statusline\.cjs/.test(slCmd),
  });
  add({
    id: 'statusLineStale',
    scope: 'user',
    what: `${settingsFile}: statusLine plugin version`,
    current: slCmd || null,
    recommended: statusLineCommand(),
    why: 'statusLine points to an older plugin version than the running one; re-run setup after plugin update',
    ok: !statusLineStale(slCmd),
  });
  const pctNow = (pctEnv || env).CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
  const plan = pctPlan(root);
  add({
    id: 'pct',
    scope: opts.project ? 'project' : 'user',
    what: `${pctFile}: env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE (${opts.project ? 'this project only' : 'GLOBAL, every project; use --project for this project only'})`,
    current: pctNow ?? null,
    recommended: plan.recommended,
    why: `compacts early, but above thresholds.ctxHandoff (${plan.handoff}) so the context guard sees the threshold first (window ${plan.window})`,
    ok: plan.ok(pctNow),
  });
  add({
    id: 'idle',
    scope: 'user',
    what: `${settingsFile}: idleCompaction`,
    current: settings.idleCompaction ?? null,
    recommended: false,
    why: 'prevents compaction while the lead waits for workers',
    ok: settings.idleCompaction === false,
  });
  add({
    id: 'model',
    scope: 'user',
    owner: true,
    what: `${settingsFile}: model`,
    current: settings.model ?? null,
    recommended: 'opus',
    why: 'the global model is the model of every session on the machine (other projects, your own sessions, a worker started without --model); the lead starts with --model <lead.model>, so the global stays opus even for a Fable lead (owner decision)',
    ok: settings.model === undefined || settings.model === 'opus',
  });
  const leadAlias = lead.model ?? 'opus';
  const leadId = fullModelId(leadAlias, root);
  add({
    id: 'effort',
    scope: 'user',
    owner: true,
    what: `${settingsFile}: modelSettings.${leadId || `<${leadAlias} id>`}.effortLevel`,
    current: leadId ? perModelEffort(settings, leadId) ?? null : null,
    recommended: lead.effort ?? 'medium',
    why: leadId
      ? 'matches lead.effort in ghorc.json (owner decision); a missing top-level effortLevel is fine'
      : `matches lead.effort in ghorc.json (owner decision); the full id of ${leadAlias} is not known yet: run one session on it with the ghorc status line, then re-run setup`,
    ok: effortOk(settings, leadId, lead.effort ?? 'medium'),
    // ok without a per-model value, but an explicit apply still writes it
    writeAnyway: Boolean(leadId) && perModelEffort(settings, leadId) !== (lead.effort ?? 'medium'),
  });

  // Global effort that leaks into sessions and subagents with no explicit effort: a top-level effortLevel (it applies to every
  // model without its own entry, Haiku included) and per-model values above medium for models other than the lead's.
  const HIGH = new Set(['high', 'xhigh', 'max']);
  const msAll = settings.modelSettings && typeof settings.modelSettings === 'object' ? settings.modelSettings : {};
  const highOthers = Object.keys(msAll).filter((id) => id !== leadId && msAll[id] && HIGH.has(String(msAll[id].effortLevel)));
  const leaks = [
    ...(settings.effortLevel !== undefined ? [`effortLevel=${settings.effortLevel}`] : []),
    ...highOthers.map((id) => `${id}=${msAll[id].effortLevel}`),
  ];
  add({
    id: 'effortGlobal',
    scope: 'user',
    warn: true,
    applicable: true,
    owner: true,
    what: `${settingsFile}: top-level effortLevel, modelSettings.<other models>.effortLevel`,
    current: leaks.length ? leaks.join('; ') : 'none',
    recommended: 'no top-level effortLevel; other models at medium (apply: --apply effortGlobal)',
    why: 'every session and subagent that names no effort runs at these levels: a top-level value covers every model without its own entry (Haiku too), and high costs about 1.4 times medium (owner decision; ghorc passes effort on every call anyway)',
    ok: leaks.length === 0,
    highOthers,
  });

  // The permission mode of tab workers and candidate leads is the owner's choice, asked at setup: no default bypass.
  const projAll = readJson(path.join(root, '.claude', 'ghorc.json')) || {};
  const tplAll = readJson(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'defaults.json')) || {};
  const own = (k1, k2) => (projAll[k1] && Array.isArray(projAll[k1][k2]) ? projAll[k1][k2] : null);
  const pick = (k1, k2) => own(k1, k2) || (tplAll[k1] && Array.isArray(tplAll[k1][k2]) ? tplAll[k1][k2] : []);
  const modeOf = (a) => (a === null ? null : (Object.entries(PERMISSION_MODES).find(([, v]) => v.join(' ') === a.join(' ')) || ['custom'])[0]);
  const ownW = own('worker', 'permissionArgs');
  const ownH = own('handoff', 'candidatePermissionArgs');
  const permChosen = ownW !== null || ownH !== null;
  add({
    id: 'permissions',
    scope: 'project',
    warn: true,
    applicable: true,
    owner: true,
    what: `${path.join(root, '.claude', 'ghorc.json')}: worker.permissionArgs, handoff.candidatePermissionArgs`,
    current: permChosen ? `workers ${modeOf(ownW) ?? 'prompts'}, candidate lead ${modeOf(ownH) ?? 'prompts'}` : 'not chosen (prompts)',
    recommended: 'ask the owner, then --apply permissions --mode <bypass|acceptEdits|prompts>',
    why: 'bypass: tab workers never wait on a permission prompt (ghorc hooks and deny rules still apply); acceptEdits: edits pass, other tools ask; prompts: every tool asks and an unattended tab stops until someone answers',
    ok: permChosen,
    writeAnyway: true, // a named apply with a --mode always writes it: the owner may change the choice
  });
  // Who closes the old lead's tab after a handoff is the owner's choice, asked once at setup: the project file's own
  // value counts (true or false = chosen); a missing key is "not chosen" and the default stays the owner.
  const ownH2 = projAll.handoff && typeof projAll.handoff === 'object' && !Array.isArray(projAll.handoff) ? projAll.handoff : {};
  const closeVal = ownH2.allowSendKeysExit;
  const closeChosen = typeof closeVal === 'boolean';
  const closeAsk = 'ask the owner: --apply leadTabClose --closer <lead|owner>';
  add({
    id: 'leadTabClose',
    scope: 'project',
    warn: true,
    applicable: true,
    owner: true,
    what: `${path.join(root, '.claude', 'ghorc.json')}: handoff.allowSendKeysExit`,
    current: closeChosen
      ? closeVal
        ? 'the new lead closes the old lead tab after a handoff'
        : 'the owner closes the old lead tab after a handoff (chosen)'
      : closeVal === undefined
        ? 'not chosen: the owner closes the old lead tab after each handoff (default)'
        : `handoff.allowSendKeysExit is ${JSON.stringify(closeVal)}, not true or false`,
    recommended: closeChosen ? (closeVal ? 'the new lead closes the old lead tab after a handoff' : 'the owner closes the old lead tab after a handoff (chosen)') : closeAsk,
    why: 'lead: a standing permission for the new lead to end the old lead session once it is idle and the handoff is sent (herdr: /exit through herdr pane run, then herdr pane close of the leftover pane; hc: hc kill and hc rm, which also kills children of the old lead started without --outlive-parent); owner (default): the old tab stays open after every handoff until the owner closes it',
    ok: closeChosen,
    writeAnyway: true, // a named apply with a --closer always writes it: the owner may change the choice
  });
  // A bypass start shows a one-time warning dialog that would block an unattended tab; accepting it once sets this user key.
  const bypassArgs = opts.permMode
    ? PERMISSION_MODES[opts.permMode].join(' ')
    : [...pick('worker', 'permissionArgs'), ...pick('handoff', 'candidatePermissionArgs')].join(' ');
  const usesBypass = /bypassPermissions|--dangerously-skip-permissions/.test(bypassArgs);
  add({
    id: 'bypassPrompt',
    scope: 'user',
    owner: true,
    // A global safety-prompt suppression: never part of --apply all, only applied when named.
    warn: true,
    applicable: usesBypass,
    what: `${settingsFile}: skipDangerousModePermissionPrompt`,
    current: settings.skipDangerousModePermissionPrompt ?? null,
    recommended: usesBypass ? true : 'not needed (no worker starts in bypassPermissions)',
    why: 'workers and candidate leads start with --permission-mode bypassPermissions; without this key the first start in a tab stops on a one-time warning dialog (owner decision: it accepts that warning for every session)',
    ok: !usesBypass || settings.skipDangerousModePermissionPrompt === true,
  });

  const cfgFile = path.join(root, '.claude', 'ghorc.json');
  add({
    id: 'config',
    scope: 'project',
    what: cfgFile,
    current: fs.existsSync(cfgFile) ? 'present' : 'missing',
    recommended: 'present',
    why: 'project thresholds, checks and guards; copied from templates/ghorc.json',
    ok: fs.existsSync(cfgFile),
  });
  const mdFile = path.join(root, 'CLAUDE.md');
  const md = readText(mdFile);
  const roles = projectRoles(root).filter((r) => r.name !== 'Explore');
  const rolesNote = roles.length ? `project roles: ${roles.map((r) => r.name).join(', ')}` : '';
  add({
    id: 'claudemd',
    scope: 'project',
    what: `${mdFile}: ${MARKER} section`,
    current: (md === null ? 'no CLAUDE.md' : md.includes(MARKER) ? 'present' : 'missing') + (rolesNote ? `; ${rolesNote}` : ''),
    recommended: 'present',
    why:
      'gives every agent the ghorc working rules (templates/CLAUDE-section.md)' +
      (rolesNote ? `; ${rolesNote} (they take precedence; the appended section gets a table to fill)` : ''),
    ok: md !== null && md.includes(MARKER),
  });
  const { file: excludeFile, git: hasGit } = excludePath(root);
  const ex = readText(excludeFile);
  const exLines = ex === null ? [] : ex.split(/\r?\n/);
  const hasExclude = EXCLUDE_LINES.every((l) => exLines.includes(l));
  add({
    id: 'exclude',
    scope: 'project',
    what: `${excludeFile}: ${EXCLUDE_LINES.join(', ')}`,
    current: hasExclude ? 'present' : hasGit ? 'missing' : 'n/a (not a git repository)',
    recommended: 'present',
    why: 'keeps the per-session ctx files and the agent output dir out of git without touching .gitignore',
    ok: !hasGit || hasExclude,
  });

  // Does the heavy guard guard anything, does it cover checks.full? Proposal from package.json scripts; applied only by name.
  let projCfg = {};
  if (fs.existsSync(cfgFile)) projCfg = readJson(cfgFile) || {};
  const heavy = cmdlib.compile(Array.isArray(projCfg.heavyCommands) ? projCfg.heavyCommands : []);
  const full = projCfg.checks && typeof projCfg.checks.full === 'string' ? projCfg.checks.full.trim() : '';
  const proposed = proposeHeavy(root, projCfg.checks && projCfg.checks.fast).filter(
    (p) => !(Array.isArray(projCfg.heavyCommands) && projCfg.heavyCommands.includes(p)),
  );
  let heavyWhy = '';
  if (fs.existsSync(cfgFile)) {
    if (!heavy.length) heavyWhy = 'heavyCommands is empty: the heavy-check guard denies nothing';
    else if (full && !cmdlib.matches(full, heavy)) heavyWhy = 'no heavyCommands regex matches checks.full: subagents can run the full check';
  }
  add({
    id: 'heavy',
    scope: 'project',
    warn: true,
    applicable: true,
    owner: true,
    what: `${cfgFile}: heavyCommands vs checks.full`,
    current: heavyWhy ? 'not covering' : 'ok',
    recommended: proposed.length ? `add ${proposed.length} proposed regex(es), listed below (apply: --apply heavy)` : 'a regex that matches checks.full',
    why: heavyWhy || 'heavyCommands covers checks.full',
    ok: !heavyWhy,
    proposed,
  });
  const wdOn = Boolean(projCfg.watchdog && projCfg.watchdog.autostart === true);
  add({
    id: 'watchdog',
    scope: 'project',
    warn: true,
    applicable: true,
    what: `${cfgFile}: watchdog.autostart`,
    current: wdOn ? 'on' : 'off',
    recommended: 'on only if you want SessionStart to start the transcript watchdog (opt-in)',
    why: 'the watchdog is a detached background process that warns about transcripts that grow without bound; stop it with scripts/watchdog.cjs --stop',
    ok: wdOn,
  });
  // Project Explore agent on haiku: the built-in Explore runs on the session model (the guide; capped at Opus on the API).
  const explore = projectRoles(root).find((r) => r.name === 'Explore');
  add({
    id: 'explore',
    scope: 'project',
    warn: true,
    applicable: true,
    what: `${path.join(root, '.claude', 'agents', 'Explore.md')}: project Explore agent`,
    current: explore ? `${explore.model} / ${explore.effort}` : 'built-in (runs on the session model)',
    recommended: 'haiku / medium (opt-in; apply: --apply explore)',
    why: 'the built-in Explore runs on the session model, so a lead that starts it reads at Opus rates; ghorc leads use ghorc:scout instead',
    ok: Boolean(explore),
  });
  // Opt-in guards from other branches: a missing key reads as off. Never part of "all"; applied only by name.
  const sub = (k) => (projCfg[k] && typeof projCfg[k] === 'object' ? projCfg[k] : {});
  for (const g of GUARDS) {
    const on = g.on(sub);
    add({
      id: g.id,
      scope: 'project',
      warn: true,
      applicable: true,
      guard: true,
      what: `${cfgFile}: ${g.key}`,
      current: on ? 'on' : 'off',
      recommended: `on: ${g.why} (apply: --apply ${g.id})`,
      why: g.why,
      ok: on,
    });
  }
  // Isolation is the owner's choice, asked once: ok as soon as the key is in the project file (on or off). Never part of "all".
  const iso = sub('isolation');
  const isoAsk = (flag) => `ask the owner: --apply ${flag}`;
  const confineChosen = iso.subagents === 'on' || iso.subagents === 'off';
  add({
    id: 'confine',
    scope: 'project',
    warn: true,
    applicable: true,
    owner: true,
    what: `${cfgFile}: isolation.subagents`,
    current: confineChosen ? iso.subagents : 'not chosen (off)',
    recommended: confineChosen ? iso.subagents : isoAsk('confine --confine <on|off>'),
    why: "keeps a subagent's file tools and commands inside the project, fail-closed while on; off is the 0.11.5 behaviour",
    ok: confineChosen,
    writeAnyway: true, // a named apply with a --confine always writes it: the owner may change the choice
  });
  const profileChosen = typeof iso.workerProfile === 'boolean';
  add({
    id: 'workerProfile',
    scope: 'project',
    warn: true,
    applicable: true,
    owner: true,
    what: `${cfgFile}: isolation.workerProfile`,
    current: profileChosen ? iso.workerProfile : 'not chosen (false)',
    recommended: profileChosen ? iso.workerProfile : isoAsk('workerProfile --profile <on|off>'),
    why: 'starts tab workers without prompts: exact command list, file tools inside their directory, no MCP, scrubbed environment, sandbox on Linux; needs one pre-start check per Claude Code version',
    ok: profileChosen,
    writeAnyway: true, // a named apply with a --profile always writes it: the owner may change the choice
  });
  const cloneChosen = typeof iso.clone === 'boolean';
  add({
    id: 'clone',
    scope: 'project',
    warn: true,
    applicable: true,
    owner: true,
    what: `${cfgFile}: isolation.clone`,
    current: cloneChosen ? iso.clone : 'not chosen (false)',
    recommended: cloneChosen ? iso.clone : isoAsk('clone --clone <on|off>'),
    why: 'tab workers of isolation.cloneRoles work in a clone outside the project and code copies their changed files into a worktree for review; needs the worker profile',
    ok: cloneChosen,
    writeAnyway: true, // a named apply with a --clone always writes it: the owner may change the choice
  });
  // The checkbox screen (decision methods and red-team critic): ok as soon as the project file records the choice, true or false.
  // No project file: nothing to ask yet. Never part of "all"; answered through --interview features, not through --apply.
  const methodsVal = sub('methods').enabled;
  const methodsChosen = typeof methodsVal === 'boolean';
  const toneChosen = typeof sub('commentTone').enabled === 'boolean';
  const reviewChosen = typeof sub('review').enabled === 'boolean';
  const hasProject = fs.existsSync(cfgFile);
  add({
    id: 'features',
    scope: 'project',
    warn: true,
    applicable: false,
    what: `${cfgFile}: methods.enabled, commentTone.enabled, review.enabled`,
    current: !hasProject
      ? 'no project file'
      : `${methodsChosen ? (methodsVal ? 'decision methods on' : 'decision methods off') : 'methods not chosen (on)'}; ${toneChosen ? (sub('commentTone').enabled ? 'comment-tone guard on' : 'comment-tone guard off') : 'comment-tone guard not chosen (off)'}; ${reviewChosen ? (sub('review').enabled ? 'MR review on' : 'MR review off') : 'MR review not chosen (on)'}`,
    recommended: !hasProject
      ? 'opt the project in first (--apply config)'
      : methodsChosen && toneChosen && reviewChosen
        ? 'as chosen'
        : 'show the checkbox screen: --interview features; then pass the answers: --interview features --answers-stdin',
    why: 'decision methods and red-team critic (skill, /ghorc:method, the two agents and their report check); unchecked, the skill stops at its preamble and the report check stays off in this project. The comment-tone guard checks the text of an MR, PR or issue comment before it is posted; checked, it asks observe or enforce. MR review (/ghorc:mr-review) is on unless unchecked; checked, it may ask the default depth. The ticket pipeline (/ghorc:ticket) is off until checked; checked, it may ask the base branch, the branch pattern, the commit language and your author prefix',
    ok: !hasProject || (methodsChosen && toneChosen && reviewChosen),
    boxes: featuresScreen(cwd, root).boxes,
  });
  // A second copy of the decision methods (the standalone methodology-toolkit, or the dependency copy of ghorc 0.14.2 and older)
  // at user, project or local scope: listed so the owner can remove it; the removal is a `claude plugin` command, not an apply.
  const dups = findDupMethods(root);
  add({
    id: 'dupMethods',
    scope: 'project',
    warn: true,
    applicable: false,
    what: `enabledPlugins of ${path.join(claudeConfigDir(), 'settings.json')}, ${path.join(root, '.claude', 'settings.json')} and ${localFile}`,
    current: dups.length ? dups.map((d) => `${d.key} (${d.scope}${d.enabled ? '' : ', disabled'})`).join('; ') : 'none',
    recommended: dups.length ? [...new Set(dups.map((d) => d.command))].join(' ; ') : 'one copy: ghorc ships the decision methods',
    why: 'ghorc ships the decision methods itself; a second copy lists the skill twice and runs a second report check on ghorc agents; remove it with the command shown (run it yourself, setup does not)',
    ok: dups.length === 0,
    found: dups,
  });
  if (!opts.hook) {
    // Local-files mode (a shared repository): the project file stays out of git. State is derived from git; a "no" is not stored.
    // Answered through --interview localFiles, never through --apply. Never part of "all".
    const lf = localFilesState(root);
    let lfCurrent = 'not decided';
    let lfOk = false;
    if (!lf.project) [lfCurrent, lfOk] = ['no project file', true];
    else if (!lf.hasGit) [lfCurrent, lfOk] = ['n/a (not a git repository)', true];
    else if (lf.excluded && lf.tracked) lfCurrent = 'excluded, but the file is already tracked';
    else if (lf.excluded) [lfCurrent, lfOk] = ['local (excluded)', true];
    else if (lf.tracked) [lfCurrent, lfOk] = ['tracked (shared with the repository)', true];
    add({
      id: 'localFiles',
      scope: 'project',
      warn: true,
      applicable: false,
      what: `${lf.excludeFile}: ${LOCAL_FILE_LINES.join(', ')}`,
      current: lfCurrent,
      recommended: lf.excluded && lf.tracked
        ? 'run `git rm --cached .claude/ghorc.json` yourself and commit: the exclude line does not hide a tracked file'
        : lfOk
          ? 'as it is'
          : `ask "${LOCAL_FILES_QUESTION}", then pass the answer: --interview localFiles --answers-stdin${lf.public ? `; ${lf.public}, so only yes is accepted` : ''}`,
      why: 'a shared repository must not receive ghorc files you do not own: yes adds .claude/ghorc.json to the git exclude file; no changes nothing and is refused in a public repository',
      ok: lfOk,
      public: lf.public !== null,
    });
  }
  // Per-user answers (<home>/.ghorc/user.json, written by scripts/user-prefs.cjs). Asked of the owner (GHORC_OWNER=1) or when the
  // user names it; an unreadable file is always reported.
  const ownerEnv = process.env.GHORC_OWNER === '1';
  const up = userPrefs.read();
  const remotes = up.state === 'ok' && Array.isArray(up.data.publicRemotes) ? up.data.publicRemotes : null;
  const guard = up.state === 'ok' && ['off', 'observe', 'enforce'].includes(up.data.commentGuard) ? up.data.commentGuard : null;
  add({
    id: 'userPrefs',
    scope: 'user',
    warn: true,
    applicable: false,
    what: `${userPrefs.userFile()}: publicRemotes, commentGuard`,
    current: up.state === 'invalid' ? 'not a JSON object' : `${remotes ? userPrefs.countOf(remotes) : 'not set'}; commentGuard ${guard ? guard : 'not set'}`,
    recommended: up.state === 'invalid' ? 'fix or remove the file by hand' : remotes && guard ? 'as set' : `${remotes ? '' : `ask "${PUBLIC_REMOTES_QUESTION}" ([] is an answer)${guard ? '' : ' and '}`}${guard ? '' : `ask "${COMMENT_GUARD_QUESTION}"`}, then pass it: --interview userPrefs --answers-stdin`,
    why: 'tells setup and the leak guard which remotes are public: there the ghorc files stay local; commentGuard is the user-level mode of the comment guard (no project file needed); asked of the owner (GHORC_OWNER=1) or when you name it',
    ok: up.state !== 'invalid' && (!ownerEnv || remotes !== null),
  });
  // Owner-only: the denylist of the leak guard sits outside every repository. Only its existence is checked, the file is never opened.
  const denylistFile = process.env.GHORC_DENYLIST_FILE && process.env.GHORC_DENYLIST_FILE.trim() ? process.env.GHORC_DENYLIST_FILE : path.join(home(), '.ghorc', 'denylist.txt');
  const denylistThere = ownerEnv && fs.existsSync(denylistFile);
  add({
    id: 'denylist',
    scope: 'user',
    warn: true,
    applicable: false,
    ownerOnly: true,
    what: `${denylistFile}: exists`,
    current: !ownerEnv ? 'not checked (GHORC_OWNER is not 1)' : denylistThere ? 'present' : 'missing',
    recommended: ownerEnv
      ? 'create the file yourself, outside every repository (no agent writes or reads it), then run in your ghorc checkout: node scripts/check-public.cjs --install-hook and node scripts/check-public.cjs --preflight'
      : 'owner only: set GHORC_OWNER=1 to have it checked',
    why: 'the leak guard blocks a push to a public remote while the denylist is missing, empty or unparsable; this item only checks that the file exists',
    ok: !ownerEnv || denylistThere,
  });
  // Owner-only: the comment guard should enforce. The mode is the one the guard computes (env, user file, project), see tone-mode.cjs.
  const tone = effectiveMode({ env: process.env.GHORC_COMMENT_GUARD, user: up.state === 'ok' ? up.data.commentGuard : undefined, project: projectTone(cwd) }); // the lookup the guard uses
  add({
    id: 'ownGuard',
    scope: 'user',
    warn: true,
    applicable: false,
    ownerOnly: true,
    what: 'the effective mode of the comment guard (GHORC_COMMENT_GUARD, commentGuard in the user file, commentTone in the project file)',
    current: !ownerEnv ? 'not checked (GHORC_OWNER is not 1)' : `${tone.mode} (${tone.source})${tone.warning ? `; ${tone.warning}` : ''}`,
    recommended: ownerEnv ? (tone.mode === 'enforce' ? 'as it is' : 'run /ghorc:setup and choose enforce for the comment-tone guard (user level)') : 'owner only: set GHORC_OWNER=1 to have it checked',
    why: 'a comment that reads as a verdict is denied only in enforce; below it the guard allows the call (observe logs rule ids, off does nothing)',
    ok: !ownerEnv || tone.mode === 'enforce',
  });
  {
    let branches = ['main', 'master'];
    try {
      const b = load(root, { cli: true }).git?.protectedBranches;
      if (Array.isArray(b) && b.length) branches = b;
    } catch {
      /* defaults */
    }
    const rules = denyRuleList(branches, gitCommonRoot(root) || root); // the main checkout, also from a worktree
    const have = new Set(DENY_SCOPES.flatMap((s) => denyListOf(readJson(denyFile(root, settingsFile, s)))));
    const missing = rules.filter((r) => !have.has(r));
    add({
      id: 'denyRules',
      scope: 'project',
      owner: true,
      warn: true,
      applicable: missing.length > 0,
      what: 'permissions.deny in .claude/settings.json, .claude/settings.local.json or the user settings.json (any of them counts)',
      current: `${rules.length - missing.length}/${rules.length} hard rules present`,
      recommended: missing.length
        ? `show the list to the owner, then on their yes --apply denyRules --scope <${DENY_SCOPES.join('|')}>`
        : 'as it is',
      why: 'the hard rules as harness deny entries: paid claude -p calls, reading .env* and data/, force-push and push to a protected branch, editing hooks, settings and installed plugins. They bind every session, the lead too; a Bash pattern can be written around, so the guards stay. For .env* and data/ reads the deny entry is the only layer: no guard covers them, and a Read deny is best-effort inside Bash',
      ok: !missing.length,
      proposed: missing,
    });
  }
  if (!opts.hook) {
    // The terminal host the workers would start in (0.21.0). Report only: detection reads env markers and runs the cheap
    // verify calls of the adapters, it never spawns a worker; never part of "all" and never written.
    const hostNow = hostLine(cwd);
    add({
      id: 'host',
      scope: 'project',
      warn: true,
      applicable: false,
      what: 'the terminal host for worker tabs (host.prefer, host.disabled, host.warpChannel; worker.fileModeEnd, worker.startTimeoutS, worker.window)',
      current: hostNow.text,
      recommended: hostNow.ok ? 'as detected' : 'run ghorc inside a supported terminal (herdr, hc, tmux, WezTerm, Windows Terminal, Warp), or name one with host.prefer in .claude/ghorc.json',
      why: 'workers start through scripts/worker.cjs in the detected host; "weak" means the host is only suggested by environment markers, "none" means no worker tabs. host has no apply: it only reports, and it starts nothing',
      ok: hostNow.ok,
    });
  }
  const permArgs = sub('handoff').candidatePermissionArgs;
  const permSet = Array.isArray(permArgs) && permArgs.length > 0;
  const real = items.filter((i) => !i.warn);
  const slState = !sl ? 'none' : items[0].ok ? (fs.existsSync(statusLineBackup(settingsFile)) ? 'ghorc (previous saved)' : 'ghorc') : 'other';
  return { items, candidatePermissionArgsSet: permSet, settingsFile, settingsError, settingsWarning, statusLineState: slState, root, clean: real.every((i) => i.ok) && !settingsError };
}

// "<id> (<mode>, verified|weak)" from hosts/index.cjs detect; a detection failure reads as none, never throws.
function hostLine(cwd) {
  try {
    const cfg = require('./lib/config.cjs').load(cwd, { cli: true });
    const a = require('./lib/hosts/index.cjs').detect({ cwd, cfg, env: process.env, session: process.env.GHORC_SESSION_ID || undefined });
    return { text: `${a.host} (${a.mode}, ${a.verified ? 'verified' : 'weak'})`, ok: a.host !== 'none' && a.verified === true };
  } catch {
    return { text: 'none (none, verified)', ok: false };
  }
}

function stamp() {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

function appendLine(file, line) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const old = readText(file) || '';
  fs.writeFileSync(file, old + (old && !old.endsWith('\n') ? '\n' : '') + line + '\n');
}

function apply(cwd, ids, opts = {}) {
  if (ids.includes('features')) throw new Error('features is answered with the checkbox screen: setup.cjs --interview features, then --interview features --answers-stdin');
  if (ids.includes('dupMethods')) throw new Error(`dupMethods has no apply: run the removal command that --check shows (for example ${removalCommand(DEPENDENCY_COPY)}; a copy listed at project or local scope needs --scope project or --scope local)`);
  if (ids.includes('localFiles') || ids.includes('userPrefs')) throw new Error('localFiles and userPrefs are answered with their own screen: setup.cjs --interview localFiles | userPrefs, then the same with --answers-stdin');
  if (ids.includes('ownGuard')) throw new Error('ownGuard has no apply: answer the comment-tone box of the features screen (setup.cjs --interview features), or set commentGuard with scripts/user-prefs.cjs');
  if (ids.includes('host')) throw new Error('host has no apply: it reports the detected terminal host and starts nothing; pick one with host.prefer in .claude/ghorc.json');
  if (ids.includes('denylist')) throw new Error('denylist has no apply: the owner creates the file by hand, outside every repository (setup never writes or reads it)');
  const permMode = ids.includes('permissions') ? opts.mode : undefined;
  if (ids.includes('permissions') && !Object.hasOwn(PERMISSION_MODES, String(permMode))) {
    throw new Error(`permissions needs --mode <${Object.keys(PERMISSION_MODES).join('|')}> (the owner's choice)`);
  }
  if (ids.includes('leadTabClose') && !Object.hasOwn(TAB_CLOSERS, String(opts.closer))) {
    throw new Error(`leadTabClose needs --closer <${Object.keys(TAB_CLOSERS).join('|')}> (the owner's choice)`);
  }
  if (ids.includes('confine') && !SWITCH.includes(String(opts.confine))) {
    throw new Error(`confine needs --confine <${SWITCH.join('|')}> (the owner's choice)`);
  }
  if (ids.includes('workerProfile') && !SWITCH.includes(String(opts.profile))) {
    throw new Error(`workerProfile needs --profile <${SWITCH.join('|')}> (the owner's choice)`);
  }
  if (ids.includes('clone') && !SWITCH.includes(String(opts.clone))) {
    throw new Error(`clone needs --clone <${SWITCH.join('|')}> (the owner's choice)`);
  }
  if (ids.includes('denyRules') && !DENY_SCOPES.includes(opts.scope)) {
    throw new Error(`denyRules needs --scope <${DENY_SCOPES.join('|')}> (the owner's choice)`);
  }
  const c = check(cwd, { ...opts, permMode });
  // With the worker profile on (already in the file, or switched on by this same apply) the profile sets the permission
  // mode: the permissions item then leaves worker.permissionArgs alone.
  const profileOn = ids.includes('workerProfile')
    ? opts.profile === 'on'
    : ((readJson(path.join(c.root, '.claude', 'ghorc.json')) || {}).isolation || {}).workerProfile === true;
  if (ids.includes('clone') && opts.clone === 'on' && !profileOn) {
    throw new Error('clone needs the worker profile: switch on item workerProfile first');
  }
  const want = new Set(ids.includes('all') ? c.items.filter((i) => !i.warn).map((i) => i.id) : ids);
  const unknown = [...want].filter((id) => !c.items.some((i) => i.id === id));
  if (unknown.length) throw new Error(`unknown item(s): ${unknown.join(', ')}`);
  const todo = c.items.filter((i) => want.has(i.id) && (!i.ok || i.writeAnyway) && (!i.warn || i.applicable));
  const diff = [];
  const userItems = todo.filter((i) => i.scope === 'user');
  if (userItems.length) {
    if (c.settingsError) throw new Error(`${c.settingsFile}: ${c.settingsError}; fix it by hand first`);
    if (c.settingsWarning) throw new Error(`${c.settingsWarning}; fix it by hand, or apply only project items (pct, config, claudemd, exclude, heavy, watchdog, explore, permissions, leadTabClose)`);
    const exists = fs.existsSync(c.settingsFile);
    const settings = exists ? readJson(c.settingsFile) : {};
    if (exists) {
      const bak = `${c.settingsFile}.ghorc-${stamp()}.bak`;
      fs.copyFileSync(c.settingsFile, bak);
      diff.push(`backup: ${bak}`);
    }
    const set = (label, oldV, newV) =>
      diff.push(`- ${label}: ${JSON.stringify(oldV ?? null)}\n+ ${label}: ${JSON.stringify(newV)}`);
    for (const it of userItems) {
      if (it.id === 'statusLine' || it.id === 'statusLineStale') {
        const next = { type: 'command', command: statusLineCommand(), refreshInterval: 30 };
        // remember what is replaced, once, and never a ghorc status line (that is not a "previous" worth restoring)
        const bakFile = statusLineBackup(c.settingsFile);
        const prev = settings.statusLine;
        const prevCmd = prev && typeof prev === 'object' ? String(prev.command || '') : '';
        if (!fs.existsSync(bakFile) && !(/ghorc/i.test(prevCmd) && /statusline\.cjs/.test(prevCmd))) {
          fs.mkdirSync(path.dirname(bakFile), { recursive: true });
          fs.writeFileSync(bakFile, JSON.stringify({ had: 'statusLine' in settings, value: prev ?? null, savedAt: new Date().toISOString() }, null, 2) + '\n');
          diff.push(`saved previous statusLine: ${bakFile} (restore: setup.cjs --restore statusline)`);
        }
        set('statusLine', settings.statusLine, next);
        settings.statusLine = next;
      } else if (it.id === 'pct') {
        settings.env = settings.env && typeof settings.env === 'object' ? settings.env : {};
        set('env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE (global)', settings.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, it.recommended);
        settings.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = it.recommended;
      } else if (it.id === 'idle') {
        set('idleCompaction', settings.idleCompaction, false);
        settings.idleCompaction = false;
      } else if (it.id === 'effortGlobal') {
        if (settings.effortLevel !== undefined) {
          set('effortLevel', settings.effortLevel, '(removed)');
          delete settings.effortLevel;
        }
        for (const id of it.highOthers) {
          set(`modelSettings.${id}.effortLevel`, settings.modelSettings[id].effortLevel, 'medium');
          settings.modelSettings[id] = { ...settings.modelSettings[id], effortLevel: 'medium' };
        }
      } else if (it.id === 'bypassPrompt') {
        set('skipDangerousModePermissionPrompt', settings.skipDangerousModePermissionPrompt, true);
        settings.skipDangerousModePermissionPrompt = true;
      } else if (it.id === 'model') {
        set('model', settings.model, it.recommended);
        settings.model = it.recommended;
      } else if (it.id === 'effort') {
        const alias = leadDefaults(c.root).model ?? 'opus';
        const m = fullModelId(alias, c.root);
        if (!m) {
          diff.push(`effort: the full id of ${alias} is not known yet (no session recorded it); run one session on it with the ghorc status line, then apply again`);
          continue;
        }
        const ms = settings.modelSettings && typeof settings.modelSettings === 'object' ? settings.modelSettings : {};
        const entry = ms[m] && typeof ms[m] === 'object' ? ms[m] : {};
        set(`modelSettings.${m}.effortLevel`, entry.effortLevel, it.recommended);
        settings.modelSettings = { ...ms, [m]: { ...entry, effortLevel: it.recommended } };
      }
    }
    fs.mkdirSync(path.dirname(c.settingsFile), { recursive: true });
    fs.writeFileSync(c.settingsFile, JSON.stringify(settings, null, 2) + '\n');
  }
  for (const it of todo.filter((i) => i.scope === 'project')) {
    if (it.id === 'pct') {
      const file = path.join(c.root, '.claude', 'settings.local.json');
      if (c.settingsError) throw new Error(`${c.settingsError}; fix it by hand first`);
      const exists = fs.existsSync(file);
      const settings = exists ? readJson(file) : {};
      if (exists) {
        const bak = `${file}.ghorc-${stamp()}.bak`;
        fs.copyFileSync(file, bak);
        diff.push(`backup: ${bak}`);
      }
      settings.env = settings.env && typeof settings.env === 'object' ? settings.env : {};
      diff.push(`- env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE (project): ${JSON.stringify(settings.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE ?? null)}\n+ env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE (project): ${JSON.stringify(it.recommended)}`);
      settings.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = it.recommended;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
      continue;
    }
    if (it.id === 'denyRules') {
      const file = denyFile(c.root, c.settingsFile, opts.scope);
      const exists = fs.existsSync(file);
      const settings = exists ? readJson(file) : {};
      const perms = isObject(settings) ? (settings.permissions ?? {}) : null;
      if (!isObject(perms) || (perms.deny !== undefined && !Array.isArray(perms.deny))) {
        throw new Error(`${file}: not readable as settings with a permissions.deny list; fix it by hand first`);
      }
      if (exists) {
        const bak = `${file}.ghorc-${stamp()}.bak`;
        fs.copyFileSync(file, bak);
        diff.push(`backup: ${bak}`);
      }
      settings.permissions = { ...perms, deny: [...(perms.deny ?? []), ...it.proposed] };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
      diff.push(`+ ${file}: permissions.deny, ${it.proposed.length} rule(s):\n${it.proposed.map((r) => `+   ${r}`).join('\n')}`);
      // the `//` forms of the main checkout: absolute paths of this machine in a file that is usually committed
      if (opts.scope === 'project' && it.proposed.some((r) => r.includes('(//'))) {
        diff.push(`warning: the rules with // paths put a path of this machine into ${file}; check it before you commit the file`);
      }
      continue;
    }
    if (it.id === 'heavy') {
      if (!it.proposed.length) {
        diff.push('heavy: no proposal (no test/e2e/build/lint scripts found in package.json or app/package.json); set heavyCommands by hand');
        continue;
      }
      diff.push(`heavy: adding ${it.proposed.length} regex(es) to heavyCommands: ${JSON.stringify(it.proposed)}`);
      const dst = editProjectConfig(c.root, (o) => {
        const have = Array.isArray(o.heavyCommands) ? o.heavyCommands : [];
        o.heavyCommands = [...have, ...it.proposed.filter((p) => !have.includes(p))];
      });
      diff.push(`+ ${dst}: heavyCommands`);
    } else if (GUARDS.some((g) => g.id === it.id)) {
      const g = GUARDS.find((x) => x.id === it.id);
      const dst = editProjectConfig(c.root, g.set);
      diff.push(`+ ${dst}: ${g.key} (on)`);
    } else if (it.id === 'permissions') {
      const args = PERMISSION_MODES[permMode];
      const dst = editProjectConfig(c.root, (o) => {
        o.worker = o.worker && typeof o.worker === 'object' ? o.worker : {};
        o.handoff = o.handoff && typeof o.handoff === 'object' ? o.handoff : {};
        if (!profileOn) o.worker.permissionArgs = [...args];
        o.handoff.candidatePermissionArgs = [...args];
      });
      if (profileOn) {
        diff.push(`+ ${dst}: handoff.candidatePermissionArgs = ${JSON.stringify(args)} (${permMode})`);
        diff.push('worker.permissionArgs stays [] (isolation.workerProfile is on)');
      } else {
        diff.push(`+ ${dst}: worker.permissionArgs and handoff.candidatePermissionArgs = ${JSON.stringify(args)} (${permMode})`);
      }
    } else if (it.id === 'confine') {
      const dst = editProjectConfig(c.root, (o) => {
        o.isolation = o.isolation && typeof o.isolation === 'object' && !Array.isArray(o.isolation) ? o.isolation : {};
        o.isolation.subagents = opts.confine;
      });
      diff.push(`+ ${dst}: isolation.subagents = ${JSON.stringify(opts.confine)}`);
    } else if (it.id === 'workerProfile') {
      const on = opts.profile === 'on';
      const dst = editProjectConfig(c.root, (o) => {
        o.isolation = o.isolation && typeof o.isolation === 'object' && !Array.isArray(o.isolation) ? o.isolation : {};
        o.isolation.workerProfile = on;
        if (on) {
          o.worker = o.worker && typeof o.worker === 'object' && !Array.isArray(o.worker) ? o.worker : {};
          o.worker.permissionArgs = [];
        }
      });
      diff.push(`+ ${dst}: isolation.workerProfile = ${on}`);
      if (on) {
        diff.push(`+ ${dst}: worker.permissionArgs = [] (the profile sets the permission mode)`);
        diff.push(`next: node "${path.join(PLUGIN_ROOT, 'scripts', 'worker-profile.cjs').replace(/\\/g, '/')}" --canary`);
      }
    } else if (it.id === 'clone') {
      const on = opts.clone === 'on';
      const dst = editProjectConfig(c.root, (o) => {
        o.isolation = o.isolation && typeof o.isolation === 'object' && !Array.isArray(o.isolation) ? o.isolation : {};
        o.isolation.clone = on;
      });
      diff.push(`+ ${dst}: isolation.clone = ${on}`);
    } else if (it.id === 'leadTabClose') {
      const dst = editProjectConfig(c.root, (o) => {
        o.handoff = o.handoff && typeof o.handoff === 'object' && !Array.isArray(o.handoff) ? o.handoff : {};
        o.handoff.allowSendKeysExit = TAB_CLOSERS[opts.closer];
      });
      diff.push(`+ ${dst}: handoff.allowSendKeysExit = ${TAB_CLOSERS[opts.closer]} (${opts.closer} closes the old lead tab)`);
    } else if (it.id === 'watchdog') {
      const dst = editProjectConfig(c.root, (o) => {
        o.watchdog = o.watchdog && typeof o.watchdog === 'object' ? o.watchdog : {};
        o.watchdog.autostart = true;
      });
      diff.push(`+ ${dst}: watchdog.autostart = true (stop a running one with scripts/watchdog.cjs --stop)`);
    } else if (it.id === 'explore') {
      const dst = path.join(c.root, '.claude', 'agents', 'Explore.md');
      if (fs.existsSync(dst)) {
        diff.push(`explore: ${dst} exists, left as it is`);
        continue;
      }
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(PLUGIN_ROOT, 'templates', 'Explore.md'), dst);
      diff.push(`+ ${dst} (copied from templates/Explore.md: model haiku)`);
    } else if (it.id === 'config') {
      const dst = path.join(c.root, '.claude', 'ghorc.json');
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(PLUGIN_ROOT, 'templates', 'ghorc.json'), dst);
      diff.push(`+ ${dst} (copied from templates/ghorc.json)`);
    } else if (it.id === 'claudemd') {
      const dst = path.join(c.root, 'CLAUDE.md');
      let section = fs.readFileSync(path.join(PLUGIN_ROOT, 'templates', 'CLAUDE-section.md'), 'utf8');
      const pr = projectRoles(c.root).filter((r) => r.name !== 'Explore');
      if (pr.length) {
        const anchor = 'plugin counterpart).\n';
        const rows = pr.map((r) => `| ${r.name} | ${r.model} / ${r.effort} | ${r.purpose} | |`);
        const table = ['', '| Project role | Model / effort | Purpose | Plugin counterpart |', '|---|---|---|---|', ...rows, ''].join('\n');
        if (section.includes(anchor)) section = section.replace(anchor, anchor + table);
      }
      const old = readText(dst) || '';
      fs.writeFileSync(dst, old + (old && !old.endsWith('\n') ? '\n' : '') + (old ? '\n' : '') + section);
      diff.push(`+ ${dst} (appended templates/CLAUDE-section.md)`);
    } else if (it.id === 'exclude') {
      const dst = excludePath(c.root).file;
      const have = (readText(dst) || '').split(/\r?\n/);
      for (const line of EXCLUDE_LINES) {
        if (have.includes(line)) continue;
        appendLine(dst, line);
        diff.push(`+ ${dst}: ${line}`);
      }
    }
  }
  return { applied: todo.map((i) => i.id), diff };
}

// The one review line of /ghorc:status (contract C-11), built from scripts/review-settings.cjs (the function the review skill calls
// too, so status and skill agree) and review-level.cjs: the depth is the project's review.level, else the depth stored for this
// origin in the user file, else the default. The argument and the plugin setting are the skill's own layers, not read here.
// Resolver warnings follow as status lines; none is fatal.
function reviewLines(cwd, file, project, up) {
  const r = require('./review-settings.cjs').settings(cwd, { file, project, up });
  const lines = [`status: ${reviewLevel.statusLine({ enabled: r.enabled, level: r.level, source: r.source })}`];
  for (const w of r.warnings) lines.push(`status: review warning: ${w}`);
  return lines;
}

// Feature block of /ghorc:status: opted in yes or no, then one line per shipped feature box with its effective value and where
// the value comes from (project: the key is in the project file; default: it is not, so the shipped default applies).
function featureLines(cwd, cfg) {
  const file = require('./lib/config.cjs').findConfig(cwd, { cli: true });
  const project = file ? readJson(file) : null;
  const lines = [file ? 'status: opted in: yes' : 'status: opted in: no (run /ghorc:setup)'];
  for (const b of FEATURE_BOXES) {
    if (b.id === REVIEW_BOX.id) continue; // the review box has its own line below (contract C-11)
    const set = typeof getPath(project, b.key) === 'boolean';
    lines.push(`status: feature ${b.id}: ${b.unchecked ? (getPath(cfg, b.key) === true ? 'on' : 'off') : getPath(cfg, b.key) === false ? 'off' : 'on'} (${set ? 'project' : 'default'})`);
  }
  const up = userPrefs.read();
  const tone = effectiveMode({ env: process.env.GHORC_COMMENT_GUARD, user: up.state === 'ok' ? up.data.commentGuard : undefined, project: projectTone(cwd) }); // the lookup the guard uses (a linked worktree reads the main checkout)
  lines.push(`status: comment guard: ${tone.mode} (${tone.source})`);
  if (tone.warning) lines.push(`status: comment guard warning: ${tone.warning}`);
  lines.push(...reviewLines(cwd, file, project, up));
  lines.push(`status: host: ${hostLine(cwd).text}`);
  return lines;
}

// One line naming the guards whose mode is not enforce (guards.<name>.mode), or nothing.
function guardModeLines(cfg) {
  const { LEGACY, modeOf } = require('./lib/guard.cjs');
  const other = Object.keys(LEGACY).filter((n) => modeOf(cfg, n) !== 'enforce');
  return other.length ? [`status: guard modes: ${other.map((n) => `${n}=${modeOf(cfg, n)}`).join(', ')} (the rest enforce; hard rules always on)`] : [];
}

// Lines for /ghorc:status: role, guards, heavy patterns, watchdog, feature block, last denials.
function statusBlock(cwd) {
  const tmp = require('./lib/tmp.cjs');
  const cfg = require('./lib/config.cjs').load(cwd, { cli: true });
  const root = findRoot(cwd);
  const role = require('./lib/role.cjs').role() || 'lead';
  const rg = cfg.readGuard || {};
  const heavy = Array.isArray(cfg.heavyCommands) ? cfg.heavyCommands : [];
  const version = require(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json')).version;
  const w = cfg.watchdog || {};
  const ws = tmp.watchdogStatus(root, version, Number(w.intervalSec ?? 30));
  const d = tmp.denials(5);
  const out = [
    `status: role=${role}${process.env.GHORC_ROLE ? '' : ' (GHORC_ROLE not set)'}`,
    `status: read-guard on (maxRepeat=${rg.maxRepeat}, media blocked for the lead: ${rg.leadNoMedia !== false && require('./lib/role.cjs').isLead() ? 'yes' : 'no'}), ` +
      `heavy-check-guard on (${heavy.length ? `${heavy.length} patterns` : 'no patterns: it denies nothing'})`,
    `status: watchdog autostart=${w.autostart === true ? 'on' : 'off'}, ${ws.alive ? `running pid ${ws.pid}` : `not running (${ws.reason})`}`,
    (() => {
      const t = cfg.tabs || {};
      return t.enabled === false
        ? 'status: tabs-guard off'
        : `status: tabs-guard on (maxWorkers=${t.maxWorkers ?? '?'}, idle ${t.idleMin ?? '?'}m, overtime ${t.overtimeMin ?? '?'}m, Stop block ${t.stopBlock === false ? 'off' : 'on'})`;
    })(),
    ...featureLines(cwd, cfg),
    `status: denials ${d.total} total` +
      (d.total ? ` (${Object.entries(d.counts).map(([k, v]) => `${k}=${v}`).join(', ')})` : '') +
      (d.observed ? `, observed ${d.observed} (would-deny)` : '') +
      (d.escaped ? `, escaped ${d.escaped}` : '') +
      (d.last.length ? `, last ${d.last.length}:` : ''),
    ...guardModeLines(cfg),
    ...d.last.map((l) => `  ${l}`),
  ];
  if (cfg.invalid) out.push(`status: config invalid: ${cfg.invalid}`);
  return out;
}

module.exports = { check, apply, restoreStatusLine, statusBlock, findRoot, proposeHeavy, findDupMethods, featuresScreen, applyFeatures, secretShape, normRemote, denyRuleList, MARKER };

if (require.main === module) {
  const args = process.argv.slice(2);
  const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
  const cwd = opt('--cwd') || process.cwd();
  const project = args.includes('--project');
  if (args.includes('--help') || (!args.includes('--check') && !args.includes('--apply') && !args.includes('--restore') && !args.includes('--interview'))) {
    console.log(
      'setup.cjs --check [--project] [--cwd <dir>]: report each setup item (scope, current -> recommended, why) as human lines plus a final JSON line. ' +
        'Items marked WARN (heavy, watchdog, explore, permissions, leadTabClose, confine, workerProfile, clone, bypassPrompt, effortGlobal, features, dupMethods, localFiles, userPrefs, denylist, ownGuard, host, denyRules, and the opt-in guards capacity, heavySlots, pushGuard, stickyOnCompact, gitGuard, ciRetry) never make the setup unclean and are applied only when named (not by "all"); ' +
        'heavy prints a proposed regex list from the package.json scripts (root and app/). --status adds the role, guards, watchdog and recent denials.\n' +
        'setup.cjs --apply <all|statusLine,statusLineStale,pct,idle,model,effort,effortGlobal,permissions,leadTabClose,confine,workerProfile,clone,bypassPrompt,config,claudemd,exclude,heavy,watchdog,explore,capacity,heavySlots,pushGuard,stickyOnCompact,gitGuard,ciRetry,denyRules> [--scope <project|local|user>] [--mode <bypass|acceptEdits|prompts>] [--closer <lead|owner>] [--confine <on|off>] [--profile <on|off>] [--clone <on|off>] [--project] [--cwd <dir>]: apply the chosen items; ' +
        'backs up ~/.claude/settings.json first, touches only the listed keys and prints a diff. ' +
        'denyRules shows the hard rules as permissions.deny entries and writes them only when named with --scope (project: <root>/.claude/settings.json, local: <root>/.claude/settings.local.json, user: the user settings.json), after a backup, adding only the missing ones. ' +
        'pct is written GLOBALLY (every project) unless --project, which writes <root>/.claude/settings.local.json instead. ' +
        'model, effort, effortGlobal, permissions, leadTabClose and bypassPrompt are owner-level decisions: name them only after the owner says yes; permissions needs --mode (bypass: no permission prompts in tab workers and candidate leads; acceptEdits; prompts: []); leadTabClose needs --closer (lead: the new lead closes the old lead tab after a handoff; owner: the owner does, the default; the row is ok once either is chosen); confine needs --confine (on: a subagent stays inside the project, fail-closed; off: the 0.11.5 behaviour) and workerProfile needs --profile (on: tab workers start in dontAsk with a command list, no MCP and a scrubbed environment, also sets worker.permissionArgs to [] and prints the --canary line to run next; off), and clone needs --clone (on: tab workers of isolation.cloneRoles work in a clone outside the project and code copies their changed files into a worktree; needs the worker profile on; off), all three ok once the key is in the project file. GHORC_HOME overrides the home directory. ' +
        'Applying statusLine saves the replaced status line (once) in ~/.claude/ghorc-statusline-backup.json; ' +
        'setup.cjs --restore statusline puts it back (or removes the key when there was none) and deletes the backup. ' +
        '--check prints "statusline: ghorc (previous saved)", "ghorc", "other" or "none". ' +
        'With --project a broken global settings.json is only a WARN line: project items still apply. ' +
        'setup.cjs --interview features [--answers-stdin] [--cwd <dir>]: the checkbox screen of /ghorc:setup (item features). Without --answers-stdin it prints the screen as one JSON line ' +
        '({screen, project, boxes: [{id, label, key, checked}]}; no boxes while the project has no .claude/ghorc.json). With --answers-stdin it reads {"checked": [box ids]} from stdin, writes every box of the screen ' +
        '(true when listed, false when not; today the box methods writes methods.enabled), prints the diff and then the new screen. features and dupMethods have no --apply: dupMethods only lists a second copy of ' +
        'the decision methods at user, project or local scope (found[] in the JSON) with the removal command, for example claude plugin uninstall methodology-toolkit@ghorc (a copy at project or local scope gets --scope project or --scope local). ' +
        'setup.cjs --interview <localFiles|userPrefs> [--answers-stdin] [--cwd <dir>]: the same two-step screen for the items localFiles and userPrefs. localFiles takes {"shared": true|false} (true adds .claude/ghorc.json to the git exclude file; false changes nothing and is refused in a public repository: the url or pushurl of any remote matches publicRemotes, or the root holds the ghorc manifest; the file also counts as local when git check-ignore says it is ignored). ' +
        'userPrefs takes {"commentGuard": "off|observe|enforce"} and/or {"publicRemotes": ["host/owner", "host/owner/repo", ...]} ([] is an answer; an entry matches the https and the ssh form of a remote url, upper or lower case) and writes <home>/.ghorc/user.json through scripts/user-prefs.cjs (GHORC_USER_FILE overrides the path); the screen and --check print how many entries are stored, never the entries. ' +
        'The item ownGuard (owner only: GHORC_OWNER=1) warns while the effective comment-guard mode (GHORC_COMMENT_GUARD, commentGuard in the user file, commentTone in the project file) is below enforce; it has no apply: the features screen (--interview features, box commentTone, answer commentToneMode observe|enforce; with no project file it writes commentGuard in the user file) answers it. ' +
        'The item host reports the detected terminal host as "<id> (<mode>, verified|weak)"; it is never part of "all", has no apply and starts nothing. The item denylist (owner only: GHORC_OWNER=1) checks that <home>/.ghorc/denylist.txt exists (GHORC_DENYLIST_FILE overrides the path) and never opens it; it has no interview and no apply. ' +
        'Free text arrives only through --answers-stdin, never on the command line, and is refused when it holds a secret shape (credentials in a URL, a Bearer token, a PEM header, TOKEN/SECRET/PASSWORD/KEY=value, a known token prefix, an e-mail address).',
    );
    process.exit(0);
  }
  try {
    if (args.includes('--interview')) {
      const which = opt('--interview');
      if (which === 'denylist') throw new Error('denylist has no interview: the owner creates the denylist file by hand (see the item denylist of --check)');
      if (!INTERVIEWS.includes(which)) throw new Error(`--interview knows only: ${INTERVIEWS.join(', ')}`);
      if (args.includes('--answers-stdin')) {
        let answers;
        try {
          answers = JSON.parse(fs.readFileSync(0, 'utf8'));
        } catch {
          throw new Error(`--answers-stdin: stdin must hold JSON like ${ANSWER_EXAMPLE[which]}`);
        }
        const secret = secretShape(answers);
        if (secret) throw new Error(userPrefs.refusal(secret));
        const r = which === 'features' ? applyFeatures(cwd, answers) : which === 'localFiles' ? applyLocalFiles(cwd, answers) : applyUserPrefs(answers);
        console.log(r.diff.join('\n'));
      }
      console.log(JSON.stringify(which === 'features' ? featuresScreen(cwd) : which === 'localFiles' ? localFilesScreen(cwd) : userPrefsScreen()));
      process.exit(0);
    }
    if (args.includes('--restore')) {
      const what = String(opt('--restore') || '').toLowerCase();
      if (what !== 'statusline') throw new Error('--restore knows only: statusline');
      console.log(restoreStatusLine(cwd).diff.join('\n'));
    }
    if (args.includes('--apply')) {
      const list = (opt('--apply') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (!list.length) throw new Error('--apply needs "all" or a comma-separated item list');
      const r = apply(cwd, list, { project, mode: opt('--mode'), closer: opt('--closer'), confine: opt('--confine'), profile: opt('--profile'), clone: opt('--clone'), scope: opt('--scope') });
      console.log(r.diff.length ? r.diff.join('\n') : 'nothing to change');
    }
    const c = check(cwd, { project });
    for (const i of c.items) {
      console.log(
        `${i.ok ? 'ok     ' : i.warn ? 'WARN   ' : 'MISSING'} ${i.id} [${i.scope === 'user' ? 'global' : 'project'}]${i.owner && !i.warn ? ' (owner decision)' : ''}: ${JSON.stringify(i.current)} -> ${JSON.stringify(i.recommended)}  [${i.why}]`,
      );
    }
    const hv = c.items.find((i) => i.id === 'heavy');
    if (hv && hv.proposed.length) {
      console.log('proposed heavyCommands (from package.json scripts; checks.fast is never proposed):');
      for (const p of hv.proposed) console.log(`  ${p}`);
    }
    const dr = c.items.find((i) => i.id === 'denyRules');
    if (dr && dr.proposed.length) {
      console.log('proposed permissions.deny rules (the hard rules; written only by --apply denyRules --scope <project|local|user>):');
      for (const r of dr.proposed) console.log(`  ${r}`);
      if (dr.proposed.includes('Edit(~/.claude/plugins/**)')) console.log("note: Edit(~/.claude/plugins/**) also blocks the owner's own work on a local plugin in that folder");
    }
    console.log(`info: handoff.candidatePermissionArgs is ${c.candidatePermissionArgsSet ? 'set' : 'not set'} (it can bypass permission prompts; written only by --apply permissions --mode <m>)`);
    console.log(`statusline: ${c.statusLineState}`);
    if (c.settingsWarning) console.log(`WARN: ${c.settingsWarning}`);
    if (c.settingsError) console.log(`ERROR: ${c.settingsError}`);
    if (args.includes('--status')) console.log(statusBlock(cwd).join('\n'));
    console.log(JSON.stringify({ clean: c.clean, root: c.root, statusLine: c.statusLineState, items: c.items }));
  } catch (e) {
    console.log(`ERROR: ${e.message}`);
    process.exit(1);
  }
}
