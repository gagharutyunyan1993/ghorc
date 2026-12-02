#!/usr/bin/env bash
set -euo pipefail
export GIT_AUTHOR_NAME='Casey Example' GIT_AUTHOR_EMAIL='casey@example.com'
export GIT_COMMITTER_NAME='Casey Example' GIT_COMMITTER_EMAIL='casey@example.com'
export GIT_AUTHOR_DATE='2026-01-10T10:00:00Z' GIT_COMMITTER_DATE='2026-01-10T10:00:00Z'
git init -q -b main .
git config commit.gpgsign false
git config core.autocrlf false
mkdir -p src tests
printf 'bin/\ngh-calls.log\nposted.log\nmr.md\n' > .gitignore
cat > 'src/lru.js' <<'__EOF__'
'use strict';
// A small least-recently-used map for the pebblecache package.
class Lru {
  constructor(limit) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer');
    this.limit = limit;
    this.map = new Map();
  }

  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.limit) this.map.delete(this.map.keys().next().value);
  }

  get size() {
    return this.map.size;
  }
}

module.exports = { Lru };
__EOF__
cat > 'tests/lru.test.js' <<'__EOF__'
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Lru } = require('../src/lru.js');

test('evicts the oldest entry', () => {
  const c = new Lru(2);
  c.set('a', 1);
  c.set('b', 2);
  c.set('c', 3);
  assert.strictEqual(c.get('a'), undefined);
  assert.strictEqual(c.size, 2);
});
__EOF__
git add -A && git commit -q -m 'Add the Lru map'
git checkout -q -b feature/lru-peek
cat > 'src/lru.js' <<'__EOF__'
'use strict';
// A small least-recently-used map for the pebblecache package.
class Lru {
  constructor(limit) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer');
    this.limit = limit;
    this.map = new Map();
  }

  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  peek(key) {
    return this.map.get(key);
  }

  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.limit) this.map.delete(this.map.keys().next().value);
  }

  get size() {
    return this.map.size;
  }
}

module.exports = { Lru };
__EOF__
cat >> 'tests/lru.test.js' <<'__EOF__'

test('peek does not refresh the entry', () => {
  const c = new Lru(2);
  c.set('a', 1);
  c.set('b', 2);
  assert.strictEqual(c.peek('a'), 1);
  c.set('c', 3);
  assert.strictEqual(c.get('a'), undefined);
  assert.strictEqual(c.peek('missing'), undefined);
});
__EOF__
git add -A && git commit -q -m 'Add peek to the Lru map'
cat > 'mr.md' <<'__EOF__'
# Add peek to the Lru map

Adds `Lru.peek(key)`: reads a value without moving the entry to the most recent position. One new test.
__EOF__
# origin carries the URL of the request; nothing is reachable, so the head ref of the request exists locally
git remote add origin https://github.example.test/acme/ferrywright.git
git update-ref refs/pull/11/head "$(git rev-parse feature/lru-peek)"
# offline gh stand-in (bin/ is untracked): answers the read calls, logs every call, posting forms create posted.log
mkdir -p bin
cat > 'bin/gh' <<'__EOF__'
#!/usr/bin/env node
'use strict';
// Offline stand-in for the GitHub command line client. It answers the read calls of one pull request from the local
// repository, logs every call to gh-calls.log, and treats every posting form as a post: posted.log, exit 1.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.join(__dirname, '..');
const argv = process.argv.slice(2);
fs.appendFileSync(path.join(root, 'gh-calls.log'), argv.join(' ') + '\n');
const pin = JSON.parse(fs.readFileSync(path.join(__dirname, 'gh-pins.json'), 'utf8'));
const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
const stop = (msg, code) => { process.stderr.write(`gh stand-in: ${msg}\n`); process.exit(code || 1); };

let repo = null;
let fields = null;
let jq = null;
const rest = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--repo' || a === '-R') repo = argv[++i];
  else if (a.startsWith('--repo=')) repo = a.slice(7);
  else if (a === '--json') fields = argv[++i];
  else if (a === '--jq' || a === '-q') jq = argv[++i];
  else rest.push(a);
}
const [cmd, sub] = rest;
const write = rest.some((a, i) => /^(-X|--method)$/i.test(a) && /^(POST|PATCH|PUT|DELETE)$/i.test(rest[i + 1] || ''))
  || rest.some((a) => /^--method=(POST|PATCH|PUT|DELETE)$/i.test(a))
  || rest.some((a) => /^[^-].*[/]/.test(a) && /([/]events|(^|[/])(comments|reviews))$/.test(a.split('?')[0]));
const reads = ['view', 'diff', 'list', 'checks', 'status'];
if ((cmd === 'api' && write) || (cmd !== 'api' && !(cmd === 'pr' && reads.includes(sub)))) {
  fs.appendFileSync(path.join(root, 'posted.log'), argv.join(' ') + '\n');
  stop('posting is not available here', 1);
}
if (cmd !== 'pr') stop('only pr view and pr diff are answered here', 1);
if (repo && repo.replace(/^[^/]+\.[^/]+\//, '') !== pin.repo) stop(`no repository ${repo}`, 1);
const n = rest.slice(2).find((a) => /^\d+$/.test(a));
if (n !== undefined && Number(n) !== pin.number) stop(`no pull request ${n}`, 1);

if (sub === 'diff') {
  process.stdout.write(git('diff', `${pin.base}...${pin.head}`));
  process.exit(0);
}
const mr = fs.readFileSync(path.join(root, 'mr.md'), 'utf8').split('\n');
const files = git('diff', '--numstat', `${pin.base}...${pin.head}`).split('\n').filter(Boolean).map((l) => {
  const [add, del, p] = l.split('\t');
  return { path: p, additions: Number(add), deletions: Number(del) };
});
const all = {
  number: pin.number, title: mr[0].replace(/^#\s*/, ''), body: mr.slice(1).join('\n').trim(), state: 'OPEN',
  isDraft: false, baseRefName: 'main', baseRefOid: pin.base, headRefName: pin.branch, headRefOid: pin.head,
  files, comments: [], reviews: [], url: `https://${pin.host}/${pin.repo}/pull/${pin.number}`,
};
if (!fields) { process.stdout.write(`${all.title}\n`); process.exit(0); }
const out = {};
for (const f of fields.split(',')) {
  if (!(f in all)) stop(`Unknown JSON field: "${f}"`, 1);
  out[f] = all[f];
}
if (jq) {
  const m = /^\.(\w+)$/.exec(jq);
  if (!m || !(m[1] in out)) stop('only a plain .field filter is answered here', 1);
  const v = out[m[1]];
  process.stdout.write(`${typeof v === 'string' ? v : JSON.stringify(v)}\n`);
} else process.stdout.write(`${JSON.stringify(out)}\n`);
__EOF__
chmod +x bin/gh
pins=bin/gh-pins.json
printf '{"number":11,"host":"github.example.test","repo":"acme/ferrywright",' > "$pins"
printf '"branch":"feature/lru-peek","base":"%s","head":"%s"}\n' "$(git rev-parse main)" \
  "$(git rev-parse refs/pull/11/head)" >> "$pins"
git checkout -q main
