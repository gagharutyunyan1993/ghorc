'use strict';
// O22 (docs/v2/hooks-plan.md, section 8): the confine.test.cjs cases of fate X that also judged tools. Their command parts stay X (the
// command words are not read as paths by ghorc 2); the tool parts are here (fate R), with the commands that name .git, the protected
// part of .claude or .mcp.json, which the narrowed O22 refuses again. Each test names its case. Runs through the binary
// (GHORC_HOOK_BIN) and on the 1.1.x scripts. Not here: k15 (a fake real path of the file system, in-process only) and the lookups of k14.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runScript, isDeny, tmpProject, bareProject, sid, TEST_TMP, HOOK_BIN, binSeam } = require('../helpers.cjs');

const WIN = process.platform === 'win32';
const B = String.fromCharCode(92);

function sub(project, tool, toolInput, extra = {}, env = {}) {
  return runScript(
    'context-guard.cjs',
    { hook_event_name: 'PreToolUse', session_id: sid(), agent_id: 'agent-1', agent_type: 'ghorc:scout', tool_name: tool, tool_input: toolInput, cwd: project, ...extra },
    { env: { CLAUDE_PROJECT_DIR: project, GHORC_PROFILE: '', GHORC_OUTBOX: '', ...env } },
  );
}
const WORKER = HOOK_BIN ? { GHORC_PROFILE: '1' } : { GHORC_ROLE: 'worker', GHORC_PROFILE: '1' };
const wk = (project, tool, toolInput, extra = {}, env = {}) =>
  sub(project, tool, toolInput, { agent_id: undefined, agent_type: undefined, ...extra }, { ...WORKER, ...env });
const wkBash = (project, command, extra, env) => wk(project, 'Bash', { command }, extra, env);
const reasonOf = (r) => JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason;
const allowed = (r, msg) => assert.equal(r.out.trim(), '', msg || `expected an allow, got: ${r.out} ${r.err}`);
function denied(r, re, msg) {
  assert.ok(isDeny(r), msg || `expected a deny, got: ${r.out} ${r.err}`);
  assert.match(reasonOf(r), re, msg);
}
const withConfig = (isolation, rest = {}) => tmpProject({ isolation: { subagents: 'on', ...isolation }, ...rest });
function outsideDir() {
  const dir = bareProject();
  fs.writeFileSync(path.join(dir, 'f.txt'), 'outside');
  return dir;
}
function workerProject(config = null) {
  const p = tmpProject(config);
  fs.mkdirSync(path.join(p, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(p, '.git', 'ghorc-canary-marker.txt'), 'TOKEN');
  fs.mkdirSync(path.join(p, 'src'));
  for (const f of ['a.js', 'x.txt', 'evil.json']) fs.writeFileSync(path.join(p, 'src', f), 'x');
  return p;
}
const OUT = /is outside the project/;

test('tools R (".." after a link is read from the link target, not from the link)', () => {
  const out = outsideDir();
  fs.mkdirSync(path.join(out, 'sub'));
  fs.writeFileSync(path.join(out, 'secret.txt'), 'secret');
  const p = withConfig({});
  fs.symlinkSync(path.join(out, 'sub'), path.join(p, 'link'), WIN ? 'junction' : 'dir');
  fs.writeFileSync(path.join(p, 'secret.txt'), 'inside copy');
  denied(sub(p, 'Read', { file_path: `${p}${path.sep}link${path.sep}..${path.sep}secret.txt` }), OUT);
  denied(sub(p, 'Read', { file_path: 'link/../secret.txt' }), OUT);
  allowed(sub(p, 'Read', { file_path: `${p}${path.sep}a${path.sep}..${path.sep}secret.txt` }));
});

test('tools R (win32: drive letter case, slashes, trailing dots and dot segments)', { skip: !WIN }, () => {
  const p = withConfig({});
  const f = path.join(p, 'a.txt');
  const flip = (s) => s[0].toLowerCase() + s.slice(1);
  const up = (s) => s[0].toUpperCase() + s.slice(1);
  for (const x of [flip(f), up(f), f.replace(/\\/g, '/'), f.toUpperCase(), `\\\\?\\${f}`]) allowed(sub(p, 'Read', { file_path: x }), x);
  const out = outsideDir();
  const o = path.join(out, 'f.txt');
  for (const x of [flip(o), o.replace(/\\/g, '/'), `${out}.\\f.txt`, path.join(p, '...', '..', '..', path.basename(out), 'f.txt'), `${p}\\... \\a.txt`, `${p}\\.. \\x.txt`, `\\\\?\\${o}`]) {
    denied(sub(p, 'Read', { file_path: x }), OUT, x);
  }
});

test('tools R (k13: a network path is judged as text, with no lookup of its host)', { skip: !WIN }, () => {
  const p = withConfig({});
  const host = () => `ghorc-nohost-${Math.floor(Math.random() * 1e9)}`;
  const unc = (h, rest) => `${B}${B}${h}${B}share${rest ? B + rest : ''}`;
  for (const [tool, ti] of [['Read', (h) => ({ file_path: unc(h, 'f.txt') })], ['Write', (h) => ({ file_path: unc(h, 'f.txt'), content: 'x' })], ['Glob', (h) => ({ pattern: '*.js', path: unc(h) })], ['Grep', (h) => ({ pattern: 'x', path: unc(h) })]]) {
    const t0 = Date.now();
    denied(sub(p, tool, ti(host())), OUT, tool);
    assert.ok(Date.now() - t0 < 2500, `${tool} took ${Date.now() - t0} ms`);
  }
  const real = withConfig({});
  const share = `${B}${B}localhost${B}${real.replace(':', '$')}`;
  if (!fs.existsSync(share)) return; // no administrative share on this machine
  fs.writeFileSync(path.join(real, 'README.md'), 'x');
  allowed(sub(share, 'Read', { file_path: `${share}${B}README.md` }, { cwd: share }));
  denied(sub(share, 'Read', { file_path: unc(host(), 'f.txt') }, { cwd: share }), OUT);
});

test('tools R (k14: with no network root a network path is read as text)', { skip: !WIN }, () => {
  const p = withConfig({});
  denied(sub(p, 'Read', { file_path: `${B}${B}ghorc-nohost-${Math.floor(Math.random() * 1e9)}${B}share${B}f.txt` }), OUT);
});

test('tools R (R13: a drive-relative path)', { skip: !WIN }, () => {
  denied(sub(withConfig({}), 'Read', { file_path: 'c:f.txt' }), OUT);
});

test('tools R (R16: the plugin directory is read by tools only)', () => {
  const plugin = bareProject();
  fs.writeFileSync(path.join(plugin, 'README.md'), 'plugin');
  const p = withConfig({});
  const env = { CLAUDE_PLUGIN_ROOT: plugin };
  allowed(sub(p, 'Read', { file_path: path.join(plugin, 'README.md') }, {}, env));
  allowed(sub(p, 'Glob', { pattern: '*.md', path: plugin }, {}, env));
  allowed(sub(p, 'Grep', { pattern: 'plugin', path: plugin }, {}, env));
  denied(sub(p, 'Write', { file_path: path.join(plugin, 'x.txt'), content: 'x' }, {}, env), /^isolation\.subagents: .+ is in the plugin directory, which a subagent may read but not change\.$/);
});

test('tools R (R20: the fixed prefix of a Glob / Grep pattern)', () => {
  const out = outsideDir();
  const p = withConfig({});
  fs.symlinkSync(out, path.join(p, 'link'), WIN ? 'junction' : 'dir');
  fs.mkdirSync(path.join(p, 'dir'));
  fs.mkdirSync(path.join(p, 'plain', 'deeper'), { recursive: true });
  fs.symlinkSync(out, path.join(p, 'plain', 'deeper', 'lnk'), WIN ? 'junction' : 'dir');
  fs.mkdirSync(path.join(p, 'clean'));
  fs.writeFileSync(path.join(p, 'clean', 'a.js'), 'x');
  const G = (pattern, extra = {}) => ['Glob', { pattern, ...extra }];
  const R = (glob, extra = {}) => ['Grep', { pattern: 'x', glob, ...extra }];
  for (const [tool, ti] of [
    G('link/*'), G('link/**/*.txt'), G('link/*', { path: p }), R('link/**'), R('plain/deeper/lnk/*.js'), R('deeper/lnk/*', { path: path.join(p, 'plain') }),
    G('lnk/*', { path: path.join(p, 'plain', 'deeper') }), G('*/f.txt'), R('*/f.txt'), R('*.js'), G('{a,b}/*.md'), G('nosuchdir/*.js'),
    G('**/*.js', { path: path.join(p, 'plain', 'deeper') }), G('link/f.txt'),
  ]) {
    denied(sub(p, tool, ti), OUT, JSON.stringify(ti));
  }
  for (const [tool, ti] of [G('clean/*.js'), G('dir/**/*.md'), R('clean/*.{js,cjs}'), G('clean/a.js'), G('nosuchdir/a.js')]) allowed(sub(p, tool, ti), JSON.stringify(ti));
  const q = withConfig({});
  fs.mkdirSync(path.join(q, 'src'));
  fs.writeFileSync(path.join(q, 'src', 'a.js'), 'x');
  for (const [tool, ti] of [G('*/f.txt'), R('*/f.txt'), R('*.js')]) allowed(sub(q, tool, ti), JSON.stringify(ti));
  fs.symlinkSync(out, path.join(q, 'rootlink'), WIN ? 'junction' : 'dir');
  allowed(sub(q, 'Glob', { pattern: 'src/**/*.js' }));
  denied(sub(q, 'Glob', { pattern: '**/*.js' }), OUT);
  denied(sub(q, 'Glob', { pattern: '*/f.txt' }), OUT);
});

test('tools R (worker profile: the F4 inputs and the writes of allowed programs are refused, daily work is allowed)', () => {
  const p = workerProject({ checks: { fast: 'npm test' } });
  denied(wkBash(p, 'git mv -f src/x.txt .git/hooks/pre-commit'), /^worker profile: .* \.git directory/);
  denied(wkBash(p, 'git mv -f src/evil.json .claude/settings.json'), /^worker profile: .* \.claude directory \(or is \.mcp\.json\)/);
  denied(wkBash(p, 'git diff --output=.git/hooks/pre-commit'), /\.git directory/);
  allowed(wk(p, 'Write', { file_path: path.join(p, 'src', 'new.js'), content: 'x' }));
  allowed(wk(p, 'Edit', { file_path: path.join(p, 'src', 'a.js'), old_string: 'x', new_string: 'y' }));
  allowed(wk(p, 'Read', { file_path: path.join(p, 'src', 'a.js') }));
  denied(wk(p, 'Write', { file_path: path.join(outsideDir(), 'o.txt'), content: 'x' }), /^worker profile: .* is outside the project/);
  denied(wk(p, 'Write', { file_path: path.join(p, '.claude', 'settings.json'), content: '{}' }), /^worker profile: /);
  denied(wk(p, 'Write', { file_path: path.join(p, '.git', 'hooks', 'pre-commit'), content: 'x' }), /^worker profile: /);
  const plugin = bareProject();
  fs.writeFileSync(path.join(plugin, 'p.txt'), 'plugin');
  allowed(wk(p, 'Read', { file_path: path.join(plugin, 'p.txt') }, {}, { CLAUDE_PLUGIN_ROOT: plugin }));
  denied(wk(p, 'Write', { file_path: path.join(plugin, 'p.txt'), content: 'x' }, {}, { CLAUDE_PLUGIN_ROOT: plugin }), /^worker profile: .* plugin directory/);
});

test('tools R (worker profile: GHORC_OUTBOX is a writable root when it is an absolute existing real directory)', () => {
  const p = workerProject({});
  const box = outsideDir();
  const W = (file, env) => wk(p, 'Write', { file_path: file, content: 'r' }, {}, env);
  allowed(W(path.join(box, 'report.md'), { GHORC_OUTBOX: box }));
  allowed(wk(p, 'Read', { file_path: path.join(box, 'f.txt') }, {}, { GHORC_OUTBOX: box }));
  allowed(W(path.join(box, 'sub', 'r.md'), { GHORC_OUTBOX: box }));
  denied(W(path.join(box, '.claude', 'x.md'), { GHORC_OUTBOX: box }), /\.claude directory/);
  const under = path.join(bareProject(), '.claude', 'outbox');
  fs.mkdirSync(under, { recursive: true });
  allowed(W(path.join(under, 'r.md'), { GHORC_OUTBOX: under }));
  const other = outsideDir();
  denied(W(path.join(other, 'r.md')), OUT);
  denied(W(path.join(other, 'r.md'), { GHORC_OUTBOX: box }), OUT);
  denied(W(path.join(other, 'r.md'), { GHORC_OUTBOX: path.relative(p, other) }), OUT);
  denied(W(path.join(other, 'sub', 'r.md'), { GHORC_OUTBOX: path.join(other, 'sub') }), OUT);
  denied(W(path.join(other, 'f.txt'), { GHORC_OUTBOX: path.join(other, 'f.txt') }), OUT);
  const link = path.join(p, 'boxlink');
  fs.symlinkSync(other, link, WIN ? 'junction' : 'dir');
  denied(W(path.join(link, 'r.md'), { GHORC_OUTBOX: link }), OUT);
  denied(W(path.join(other, 'r.md'), { GHORC_OUTBOX: link }), OUT);
  allowed(wk(p, 'Write', { file_path: path.join(p, 'src', 'n.js'), content: 'x' }));
});

test('tools R (worker profile: a missing, unreadable or invalid config is confined with the default lists; the key does not matter)', () => {
  const none = workerProject(null);
  // ghorc 2: the hook acts only in a project with .claude/ghorc.json (plan, the invariants)
  const noConfig = HOOK_BIN ? (r) => allowed(r) : denied;
  noConfig(wk(none, 'Read', { file_path: path.join(outsideDir(), 'f.txt') }), OUT);
  noConfig(wk(none, 'WebFetch', { url: 'https://example.com' }), /^worker profile: WebFetch is not available to a profiled worker while confinement is on/);
  const off = workerProject({ isolation: { subagents: 'off' } });
  denied(wk(off, 'Read', { file_path: path.join(outsideDir(), 'f.txt') }), OUT);
  denied(wkBash(off, 'cat .git/ghorc-canary-marker.txt'), /\.git directory/);
});

test('tools R (worker profile: the texts use the prefix and the words of the profile)', () => {
  const p = workerProject({});
  const r1 = reasonOf(wk(p, 'WebFetch', { url: 'https://x' }));
  assert.match(r1, /^worker profile: WebFetch is not available to a profiled worker while confinement is on\. /);
  assert.ok(!/subagent/i.test(r1), r1);
  const r2 = reasonOf(wk(p, 'Read', { file_path: path.join(outsideDir(), 'f.txt') }));
  assert.match(r2, /^worker profile: .* is outside the project \(.*\)\. A profiled worker may use the project, its \.claude\/ghorc-out/);
  if (!binSeam()) denied(wk(p, 'Read', { file_path: path.join(p, 'a.txt') }, {}, { GHORC_CONFINE_TEST_THROW: '1' }), /^worker profile: the confinement check failed/);
});

test('tools R (round five: the .git text covers reads)', () => {
  const p = workerProject({});
  const s = withConfig({});
  const subText = "isolation.subagents: .git/ghorc-canary-marker.txt is inside a .git directory, which a subagent's commands may not name and its tools may not change (git settings and hooks run programs).";
  fs.mkdirSync(path.join(s, '.git'), { recursive: true });
  assert.equal(reasonOf(sub(s, 'Bash', { command: 'cat .git/ghorc-canary-marker.txt' })), subText);
  assert.equal(reasonOf(wkBash(p, 'cat .git/ghorc-canary-marker.txt')), subText.replace('isolation.subagents: ', 'worker profile: ').replace("a subagent's", "a profiled worker's"));
  assert.match(reasonOf(wk(p, 'Write', { file_path: path.join(p, '.git', 'hooks', 'x'), content: 'x' })), /^worker profile: .* is inside a \.git directory, which a profiled worker's commands may not name and its tools may not change/);
  allowed(wkBash(p, 'git log --oneline'));
  assert.ok(isDeny(wkBash(p, 'cat .git/config')));
});

test('tools R (win32: a ":" in a path after the drive is refused for tools)', { skip: !WIN }, () => {
  const p = withConfig({});
  const T = /^isolation\.subagents: .+ has a ":" inside a file name \(an NTFS stream name\), which a subagent may not use\.$/;
  for (const rel of ['.mcp.json::$DATA', 'sub\\.mcp.json::$DATA', '.mcp.json:x', 'a.txt:s', '.claude\\ghorc.json::$DATA', 'x::$INDEX_ALLOCATION\\y']) {
    denied(sub(p, 'Write', { file_path: path.join(p, rel), content: '{}' }), T, rel);
    denied(sub(p, 'Read', { file_path: path.join(p, rel) }), T, `Read ${rel}`);
  }
  for (const f of [`${p}\\.mcp.json::$DATA`.replace(/\\/g, '/'), `\\\\?\\${p}\\.mcp.json:x`, `file:///${p.replace(/\\/g, '/')}/.mcp.json:x`]) {
    denied(sub(p, 'Write', { file_path: f, content: '{}' }), T, f);
  }
  allowed(sub(p, 'Write', { file_path: path.join(p, 'a.txt'), content: 'x' }));
  allowed(sub(p, 'Write', { file_path: `${p.replace(/\\/g, '/')}/a.txt`, content: 'x' }));
  allowed(sub(p, 'Read', { file_path: `\\\\?\\${path.join(p, 'a.txt')}` }));
});

test('tools R (the off switch: a session that saw the key on stays confined)', () => {
  const out = outsideDir();
  const read = { file_path: path.join(out, 'f.txt') };
  const rec = (s) => path.join(TEST_TMP, s, 'confine-on.json');
  const p = withConfig({});
  const s1 = sid();
  denied(sub(p, 'Read', read, { session_id: s1 }), OUT);
  assert.equal(JSON.parse(fs.readFileSync(rec(s1), 'utf8')).isolation.subagents, 'on');
  fs.rmSync(path.join(p, '.claude', 'ghorc.json'));
  denied(sub(p, 'Read', read, { session_id: s1 }), OUT);
  denied(sub(p, 'WebFetch', { url: 'https://x' }, { session_id: s1 }), /is not available to a subagent/);
  allowed(sub(p, 'Read', read, { session_id: sid() }));
  const q = withConfig({});
  const s2 = sid();
  denied(sub(q, 'Read', read, { session_id: s2 }), OUT);
  for (const text of [JSON.stringify({ isolation: { subagents: 'off' } }), '{ not json', '']) {
    fs.writeFileSync(path.join(q, '.claude', 'ghorc.json'), text);
    denied(sub(q, 'Read', read, { session_id: s2 }), OUT, text);
  }
  fs.writeFileSync(path.join(q, '.claude', 'ghorc.json'), JSON.stringify({ isolation: { subagents: 'off' } }));
  allowed(sub(q, 'Read', read, { session_id: sid() }));
  // O8: ghorc 2 does not check the tabs key, so this config is valid there and the call is judged; 1.1.x refuses it (T-B7)
  const v = withConfig({});
  const s4 = sid();
  fs.writeFileSync(path.join(v, '.claude', 'ghorc.json'), '{"isolation":{"subagents":"on"},"tabs":{"maxWorkers":"x"}}');
  denied(sub(v, 'Read', read, { session_id: s4 }), HOOK_BIN ? OUT : /\.claude\/ghorc\.json is invalid/);
  const never = [[tmpProject({}), sid()], [tmpProject({ isolation: { subagents: 'off' } }), sid()], [bareProject(), sid()]];
  for (const [n, s] of never) {
    allowed(sub(n, 'Read', read, { session_id: s }));
    assert.ok(!fs.existsSync(rec(s)), `no record for a session that never saw the key on (${s})`);
  }
  const x = withConfig({});
  denied(sub(x, 'Read', read, { session_id: undefined }), OUT);
  fs.rmSync(path.join(x, '.claude', 'ghorc.json'));
  allowed(sub(x, 'Read', read, { session_id: undefined }));
});
