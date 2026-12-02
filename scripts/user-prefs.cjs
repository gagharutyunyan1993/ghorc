'use strict';
// ghorc per-user answers: `user-prefs.cjs set <key> <json>` and `user-prefs.cjs get <key>` on <home>/.ghorc/user.json.
// The file never sits in a repository. GHORC_USER_FILE overrides the path; GHORC_HOME overrides the home directory (tests).
// Keys: publicRemotes, an array of strings (URL fragments of remotes the user counts as public; [] is an answer), and commentGuard,
// one of off, observe, enforce (the user's mode of the comment guard, see scripts/lib/tone-mode.cjs).
// A third kind of key, `repos.<origin>`, holds the review depth of one repository (one of the five depth words): <origin> is the remote
// in the normRemote form (host/path), the value is stored under `repos` in the file. It is not in KEYS (KEYS lists the fixed keys the
// setup screens ask); isKey() accepts both.
// A fourth key, authorPrefix (a short name used in the {author} token of project.branchPattern, 0.19.0), is a user answer too: it
// never sits in the project file. It is asked through the ticket group of the features screen, so it is not in KEYS either.
// No npm dependencies.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const KEYS = ['publicRemotes', 'commentGuard'];
const OPTIONAL_KEYS = ['authorPrefix'];
const AUTHOR_PREFIX = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,31})?$/;
const GUARD_MODES = ['off', 'observe', 'enforce'];
const REPO_PREFIX = 'repos.';
const DEPTHS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MAX_ENTRIES = 100;
const MAX_ENTRY_LENGTH = 256;

function userFile() {
  const f = process.env.GHORC_USER_FILE;
  if (typeof f === 'string' && f.trim()) return f;
  const h = process.env.GHORC_HOME && process.env.GHORC_HOME.trim() ? process.env.GHORC_HOME : os.homedir();
  return path.join(h, '.ghorc', 'user.json');
}

// { state: 'missing' | 'ok' | 'invalid', data: {...} }; the file is only read here, never created.
function read() {
  let text;
  try {
    text = fs.readFileSync(userFile(), 'utf8');
  } catch {
    return { state: 'missing', data: {} };
  }
  try {
    const data = JSON.parse(text.replace(/^\ufeff/, ''));
    if (data !== null && typeof data === 'object' && !Array.isArray(data)) return { state: 'ok', data };
  } catch {
    /* fall through */
  }
  return { state: 'invalid', data: {} };
}

// Free text never holds a secret: these shapes are refused (the answer is never echoed back). An e-mail address counts as a
// personal one. A remote written as a URL or as scp-like host:path is not an assignment and not an address, see isRemoteForm.
// `loose` shapes are skipped for a string that is a remote.
const SECRET_SHAPES = [
  // user:pass@ and a user part of 33 or more characters (a token used as the user name: https://<40 hex>@host/...)
  ['credentials in a URL', /:\/\/[^/\s:@]+:[^/\s@]+@|:\/\/[^/\s@]{33,}@/],
  ['a token used as a user name', /(?<![\w.%+-])[\w.%+-]{33,}@[A-Za-z0-9-]/],
  ['a Bearer token', /\bBearer\s+\S/i],
  ['an Authorization header', /\bAuthorization["']?\s*[:=]\s*["']?(?:Token|Basic|Digest|Bearer)\s+\S/i],
  ['a PEM header', /-----BEGIN/],
  ['an ssh public key', /\bssh-(?:rsa|ed25519|dss)\s+AAAA|\bAAAAB3NzaC1/],
  ['a TOKEN, SECRET, PASSWORD or KEY assignment', /(TOKEN|SECRET|PASSWORD|KEY)["']?\s*[:=]\s*\S/i, 'loose'],
  [
    'a known token prefix',
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|glrt-[A-Za-z0-9_-]{16,}|xox[abeprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,}|sk_(?:live|test)_[A-Za-z0-9]{10,}|hf_[A-Za-z0-9]{20,}|ya29\.[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|npm_[A-Za-z0-9]{30,})/,
  ],
  ['a JSON web token', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/],
  ['an e-mail address', /(?<![\w.%+-])(?!git@)[\w.%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![\w-])/, 'loose'],
];

// One whole string that is a remote: an optional scheme://, an optional user@ (no colon), a host with a dot, then : or / and a
// path of plain characters (or the scheme alone). `monkey.example/owner`, `deploy@host.example:owner/repo` and
// `ssh://git@host.example:2222/owner/repo` are remotes whatever the host or the user is called; `me@host.example` alone,
// `password:value` (no dot in the host) and `TOKEN=value` (the = is not a path character) are not.
function isRemoteForm(s) {
  const m = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(?:([^\s/@:]+)@)?([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)(?::\d+)?(?:[:/]([A-Za-z0-9._~%+/-]*))?$/i.exec(s.trim());
  if (!m) return false;
  const [, scheme, user, , rest] = m;
  if (scheme) return true;
  if (user) return rest !== undefined && rest !== '';
  return true;
}

// The text as written, once URL-decoded and twice URL-decoded (a secret can be hidden as %40, %3A and the like).
function decoded(s) {
  const out = [s];
  let cur = s;
  for (let i = 0; i < 2; i++) {
    try {
      const d = decodeURIComponent(cur);
      if (d === cur) break;
      out.push(d);
      cur = d;
    } catch {
      break;
    }
  }
  return out;
}

// The name of the first secret shape found in any string of `value` (keys, nested arrays and objects included), or null.
function secretShape(value) {
  if (typeof value === 'string') {
    for (const text of decoded(value)) {
      const remote = isRemoteForm(text);
      const hit = SECRET_SHAPES.find(([, re, loose]) => !(remote && loose) && re.test(text));
      if (hit) return hit[0];
    }
    return null;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Array.isArray(value) ? value.map((v) => [null, v]) : Object.entries(value);
    for (const [k, v] of entries) {
      const s = (k !== null ? secretShape(k) : null) || secretShape(v);
      if (s) return s;
    }
  }
  return null;
}

const refusal = (shape) => `answers refused: they hold ${shape}; refer to an environment variable or a role instead (nothing was written)`;

// A remote URL or a publicRemotes entry in one comparable form, so that `host/owner` matches the https and the ssh spelling:
// lower-case; no scheme; no userinfo (up to the first @ when it comes before the first /); a port number right after the host
// is dropped when the text had a scheme; in the scp-like form (no scheme) the first : becomes /; no trailing / and no
// trailing .git. The leak guard (scripts/check-public.cjs) keeps its own copy of the same rule.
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

const isRepoKey = (key) => typeof key === 'string' && key.startsWith(REPO_PREFIX);
const isKey = (key) => KEYS.includes(key) || OPTIONAL_KEYS.includes(key) || isRepoKey(key);

// The normalised origin of a `repos.<origin>` key (host/path; a host without a dot is an ssh host alias, as in publicRemotes, so
// `alias:owner/repo` and `alias/owner/repo` are fine), or throws with the reason. A secret shape in the key as written is
// refused before anything is normalised; nothing written before an @ is ever stored.
function repoOrigin(key) {
  if (!isRepoKey(key)) throw new Error(`"${key}" is not a repos.<origin> key`);
  const raw = key.slice(REPO_PREFIX.length);
  const secret = secretShape(raw);
  if (secret) throw new Error(refusal(secret));
  const origin = normRemote(raw);
  if (!origin || origin.length > MAX_ENTRY_LENGTH || /[\s\x00-\x1f]/.test(origin) || !/^[^/:]+\/[^/]+/.test(origin)) {
    throw new Error('repos.<origin>: the origin must be a remote written host/path (an ssh host alias is alias/owner/repo), for example repos.example.com/team/project');
  }
  return origin;
}

// The depth stored for a remote in the data of the file, or null: any spelling of the remote is normalised first; only an own key
// of `repos` holding one of the five depth words counts.
function repoDepth(data, remote) {
  const repos = data && typeof data === 'object' && data.repos && typeof data.repos === 'object' && !Array.isArray(data.repos) ? data.repos : null;
  const origin = normRemote(remote);
  if (!repos || !origin || !Object.hasOwn(repos, origin)) return null;
  return DEPTHS.includes(repos[origin]) ? repos[origin] : null;
}

// The checked value of a key, or throws with the reason.
// The entries come back normalised (normRemote: no scheme, no user part, no port), so nothing that was written before an @ is ever
// stored; the secret shapes are checked on the text as given, before that.
function validate(key, value) {
  if (!isKey(key)) throw new Error(`unknown key "${key}" (known: ${[...KEYS, ...OPTIONAL_KEYS].join(', ')}, repos.<origin>)`);
  if (key === 'authorPrefix') {
    if (typeof value !== 'string' || !AUTHOR_PREFIX.test(value)) throw new Error('authorPrefix must be a JSON string of letters, digits, dot, underscore or dash (at most 32, starting with a letter or digit; "" is an answer)');
    const secret = secretShape(value);
    if (secret) throw new Error(refusal(secret));
    return value;
  }
  if (isRepoKey(key)) {
    repoOrigin(key);
    if (typeof value !== 'string' || !DEPTHS.includes(value)) throw new Error(`${REPO_PREFIX}<origin> must be one of ${DEPTHS.join(', ')} (a JSON string, for example "high")`);
    return value;
  }
  if (key === 'commentGuard') {
    if (typeof value !== 'string' || !GUARD_MODES.includes(value)) throw new Error(`commentGuard must be one of ${GUARD_MODES.join(', ')} (a JSON string, for example "observe")`);
    return value;
  }
  if (!Array.isArray(value) || value.some((x) => typeof x !== 'string')) throw new Error(`${key} must be a JSON array of strings ([] is an answer)`);
  if (value.length > MAX_ENTRIES) throw new Error(`${key} holds at most ${MAX_ENTRIES} entries`);
  const secret = secretShape(value);
  if (secret) throw new Error(refusal(secret));
  if (value.some((x) => !x.trim())) throw new Error(`${key}: an empty entry would match every remote`);
  if (value.some((x) => x.length > MAX_ENTRY_LENGTH)) throw new Error(`${key}: an entry is longer than ${MAX_ENTRY_LENGTH} characters`);
  if (value.some((x) => !normRemote(x) || /^[:/]/.test(normRemote(x)))) throw new Error(`${key}: an entry that names no host can never match a remote (write host/owner)`);
  // a host without a dot is an ssh host alias: fine with an owner part after it (alias/owner), not as a bare word
  if (value.some((x) => !/[./]/.test(normRemote(x)))) throw new Error(`${key}: an entry without a dot needs an owner part (write alias/owner)`);
  return value.map(normRemote);
}

// Writes the file atomically (a temp file next to it, then a rename); the directory is created with mode 0700.
// An existing file that is not a JSON object is never overwritten.
function set(key, value) {
  const checked = validate(key, value);
  const file = userFile();
  const cur = read();
  if (cur.state === 'invalid') throw new Error(`${file} is not a JSON object; fix or remove it by hand first`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const next = isRepoKey(key)
      ? { ...cur.data, repos: { ...(cur.data.repos && typeof cur.data.repos === 'object' && !Array.isArray(cur.data.repos) ? cur.data.repos : {}), [repoOrigin(key)]: checked } }
      : { ...cur.data, [key]: checked };
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return { file, value: checked, key: isRepoKey(key) ? REPO_PREFIX + repoOrigin(key) : key };
}

// "3 entries" (a stored value is never echoed back by set, only counted)
const countOf = (list) => `${list.length} ${list.length === 1 ? 'entry' : 'entries'}`;

module.exports = { userFile, read, set, validate, secretShape, refusal, countOf, normRemote, repoOrigin, repoDepth, isKey, KEYS, DEPTHS };

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.length === 0) {
    console.log(
      'user-prefs.cjs set <key> <json|->: writes one answer to the per-user file (<home>/.ghorc/user.json; GHORC_USER_FILE overrides the path, GHORC_HOME the home). ' +
        'With - as the value the JSON is read from stdin (echo \'["example.test/org"]\' | node user-prefs.cjs set publicRemotes -); free text belongs there, not on the command line. ' +
        `user-prefs.cjs get <key>: prints the answer as JSON, nothing when it is not set. Known keys: ${KEYS.join(', ')} ` +
        '(commentGuard: "off", "observe" or "enforce", a JSON string, for example "observe": the comment guard mode for every project of this user; a project can only raise it; ' +
        'publicRemotes: a JSON array of the remotes you count as public, each written host/owner or host/owner/repo, for example ["example.test/org"]; an ssh host alias is written alias/owner; ' +
        'it is stored in its normalised form (no scheme, no user part, no port); ' +
        'it matches the https and the ssh form of the URL, with or without a port, upper or lower case; a bare word without a dot is refused; [] is an answer). ' +
        'authorPrefix: the short name used by the {author} token of project.branchPattern (a JSON string, for example "alice"; "" is an answer). ' +
        'repos.<origin>: the review depth of one repository without a project file, one of low, medium, high, xhigh, max (a JSON string); <origin> is the remote written host/path, in any spelling, for example repos.example.com/team/project; ' +
        'An unknown key, bad JSON, a wrong shape or a secret shape (credentials in a URL, a token, an e-mail address) is refused with exit 1; ' +
        'set prints how many entries it stored, never the entries; a file that is not a JSON object is never overwritten.',
    );
    process.exit(0);
  }
  try {
    const [cmd, key, json] = args;
    if (cmd === 'set') {
      if (!key || json === undefined) throw new Error('usage: user-prefs.cjs set <key> <json|->');
      let value;
      try {
        value = JSON.parse(json === '-' ? fs.readFileSync(0, 'utf8') : json);
      } catch {
        throw new Error('the value is not valid JSON');
      }
      const r = set(key, value);
      console.log(`+ ${r.file}: ${r.key}: ${Array.isArray(r.value) ? countOf(r.value) : r.value}`);
    } else if (cmd === 'get') {
      if (!key) throw new Error('usage: user-prefs.cjs get <key>');
      if (!isKey(key)) throw new Error(`unknown key "${key}" (known: ${[...KEYS, ...OPTIONAL_KEYS].join(', ')}, repos.<origin>)`);
      const cur = read();
      if (cur.state === 'invalid') throw new Error(`${userFile()} is not a JSON object`);
      if (isRepoKey(key)) {
        const d = repoDepth(cur.data, repoOrigin(key));
        if (d !== null) console.log(JSON.stringify(d));
      } else if (Object.hasOwn(cur.data, key)) console.log(JSON.stringify(cur.data[key]));
    } else {
      throw new Error('usage: user-prefs.cjs set <key> <json> | get <key> | --help');
    }
  } catch (e) {
    console.error(`ERROR: ${e.message}`);
    process.exit(1);
  }
}
