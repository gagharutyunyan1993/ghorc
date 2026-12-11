'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runScript, isDeny, tmpProject, ctxPath, sid, HOOK_BIN } = require('./helpers.cjs');

const REPO = path.join(__dirname, '..');
const mk = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });
const lastJson = (o) => JSON.parse(o.trim().split('\n').pop());

test('root rule: in a worktree setup works on the worktree root, not the main tree', () => {
  const main = mk('ghorc-v031-main-');
  const wtParent = mk('ghorc-v031-wt-');
  const home = mk('ghorc-v031-home-');
  const wt = path.join(wtParent, 'wt');
  try {
    git(main, 'init', '-q');
    git(main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    const w = git(main, 'worktree', 'add', '-q', wt, '-b', 'wtb');
    assert.equal(w.status, 0, w.stderr);
    fs.mkdirSync(path.join(main, '.claude'));
    fs.writeFileSync(path.join(main, '.claude', 'ghorc.json'), '{}');
    const env = { GHORC_HOME: home };
    const chk = lastJson(runScript('setup.cjs', '', { args: ['--check', '--cwd', wt], env }).out);
    assert.equal(chk.items.find((i) => i.id === 'config').ok, false, 'setup looks at the worktree root, not the main tree');
    fs.rmSync(path.join(main, '.claude', 'ghorc.json'));
    const ap = runScript('setup.cjs', '', { args: ['--apply', 'config', '--cwd', wt], env });
    assert.equal(ap.code, 0, ap.out + ap.err);
    assert.ok(fs.existsSync(path.join(wt, '.claude', 'ghorc.json')), 'written to the worktree root (git toplevel of cwd)');
    assert.ok(!fs.existsSync(path.join(main, '.claude', 'ghorc.json')), 'not written into the main tree');
  } finally {
    for (const d of [wtParent, main, home]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('root rule: statusline writes the ctx file under CLAUDE_PROJECT_DIR like ctx.cjs reads it', () => {
  const proj = tmpProject();
  const other = mk('ghorc-v031-other-');
  try {
    const env = { CLAUDE_PROJECT_DIR: proj };
    runScript('statusline.cjs', { session_id: 'abc', cwd: other, model: { display_name: 'M' } }, { env });
    assert.ok(fs.existsSync(ctxPath(other, 'abc', { projectDir: proj })));
    assert.ok(!fs.existsSync(ctxPath(other, 'abc')), 'not under the cwd root');
    const r = runScript('ctx.cjs', '', { env, cwd: other, args: ['--session', 'abc'] });
    assert.match(r.out, /ctx-abc\.json/);
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
  }
});

// the plugin cache may live in any config dir: ~/.claude, a second profile such as ~/.claude-work, CLAUDE_CONFIG_DIR
for (const configDir of ['.claude', '.claude-work'])
test(`setup: statusLine pointing to an older plugin cache version is flagged and fixed (${configDir})`, () => {
  const home = mk('ghorc-v031-home-');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const cache = path.join(home, configDir, 'plugins', 'cache', 'm', 'ghorc');
  const proj = tmpProject();
  try {
    const cur = path.join(cache, '0.3.1');
    for (const d of ['scripts', 'templates']) fs.cpSync(path.join(REPO, d), path.join(cur, d), { recursive: true });
    const old = path.join(cache, '0.3.0', 'scripts', 'statusline.cjs').split('\\').join('/');
    fs.writeFileSync(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ statusLine: { type: 'command', command: `node "${old}"` } }),
    );
    const run = (args) =>
      spawnSync(process.execPath, [path.join(cur, 'scripts', 'setup.cjs'), ...args], {
        encoding: 'utf8',
        env: { ...process.env, GHORC_HOME: home, CLAUDE_PROJECT_DIR: '', GHORC_HOOK_GIT_TIMEOUT_MS: '15000' },
      });
    let c = lastJson(run(['--check', '--cwd', proj]).stdout);
    assert.equal(c.items.find((i) => i.id === 'statusLineStale').ok, false);
    const ap = run(['--apply', 'statusLineStale', '--cwd', proj]);
    assert.equal(ap.status, 0, ap.stdout + ap.stderr);
    c = lastJson(run(['--check', '--cwd', proj]).stdout);
    assert.equal(c.items.find((i) => i.id === 'statusLineStale').ok, true);
    const cmd = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).statusLine.command;
    assert.match(cmd, /0\.3\.1/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const pre = (file, extra = {}) => ({
  hook_event_name: 'PreToolUse',
  session_id: sid(),
  tool_name: 'Read',
  tool_input: { file_path: file, pages: '1' },
  ...extra,
});

test('read-guard: GHORC_ROLE=worker without agent_id is not the lead for media; GHORC_ROLE=lead is', { skip: HOOK_BIN && 'ghorc 2 (O11): no lead role; the case leaves in H4' }, () => {
  const proj = tmpProject();
  const f = path.join(proj, 'a.png');
  fs.writeFileSync(f, 'x');
  assert.equal(isDeny(runScript('read-guard.cjs', pre(f, { cwd: proj }), { cwd: proj, env: { GHORC_ROLE: 'lead' } })), true, 'explicit lead denied');
  assert.equal(isDeny(runScript('read-guard.cjs', pre(f, { cwd: proj }), { cwd: proj, env: { GHORC_ROLE: 'worker' } })), false);
});

test('read-guard: extension checks are case-insensitive (.PDF, .PNG)', () => {
  const proj = tmpProject();
  const png = path.join(proj, 'BIG.PNG');
  fs.writeFileSync(png, Buffer.alloc(3 * 1024 * 1024));
  const pdf = path.join(proj, 'DOC.PDF');
  fs.writeFileSync(pdf, 'x');
  const sub = { agent_id: 'sub1', cwd: proj };
  const env = { GHORC_ROLE: 'worker' };
  assert.equal(isDeny(runScript('read-guard.cjs', pre(png, sub), { cwd: proj, env })), true, 'large .PNG denied');
  const nopages = { ...pre(pdf, sub), tool_input: { file_path: pdf } };
  assert.equal(isDeny(runScript('read-guard.cjs', nopages, { cwd: proj, env })), true, '.PDF without pages denied');
  if (!HOOK_BIN) assert.equal(isDeny(runScript('read-guard.cjs', pre(pdf, { cwd: proj }), { cwd: proj, env: { GHORC_ROLE: 'lead' } })), true, 'lead .PDF denied'); // ghorc 2 (O11): no lead
});

test('watchdog: alert state survives a restart; re-alerts only after growth of warnMiB/2 or a level rise', () => {
  const root = mk('ghorc-v031-wd-');
  const tmpd = mk('ghorc-v031-wdtmp-');
  const f = path.join(root, 'big.jsonl');
  const run = (extra = []) =>
    runScript('watchdog.cjs', '', {
      args: ['--once', '--root', root, '--project-root', root, '--warnMiB', '2', '--stopMiB', '1000', ...extra],
      env: { GHORC_TMP: tmpd },
    }).out;
  try {
    fs.writeFileSync(f, Buffer.alloc(3 * 1024 * 1024));
    assert.match(run(), /over 2 MiB/);
    assert.ok(fs.readdirSync(tmpd).some((n) => /^watchdog-.*.state.json$/.test(n)));
    assert.doesNotMatch(run(), /over 2 MiB/, 'unchanged file: no repeat after restart');
    fs.writeFileSync(f, Buffer.alloc(3.5 * 1024 * 1024));
    assert.doesNotMatch(run(), /over 2 MiB/, 'growth below warnMiB/2: no repeat');
    fs.writeFileSync(f, Buffer.alloc(4.5 * 1024 * 1024));
    assert.match(run(), /over 2 MiB/, 'growth of warnMiB/2: alert again');
    const sub = path.join(root, 'subagents');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 's.jsonl'), Buffer.alloc(3 * 1024 * 1024));
    assert.match(run(['--subagentsMiB', '2']), /subagent file over 2 MiB/, 'level rose: alert');
    assert.doesNotMatch(run(['--subagentsMiB', '2']), /subagent file over/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(tmpd, { recursive: true, force: true });
  }
});

test('statusline: parses the verified live sample (rate_limits epoch seconds, effort.level) with reset hours/minutes', () => {
  const sample = {
    model: { id: 'claude-fable-5-1', display_name: 'Fable 5.1' },
    effort: { level: 'medium' },
    rate_limits: {
      five_hour: { used_percentage: 16, resets_at: 1792079400 },
      seven_day: { used_percentage: 34, resets_at: 1792605600 },
    },
  };
  const preload = path.join(__dirname, 'mock-now.cjs');
  const run = (nowSec) =>
    runScript('statusline.cjs', sample, {
      env: {
        GHORC_STATUSLINE_PLAIN: '1',
        GHORC_GIT_TIMEOUT_MS: '15000',
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '',
        NODE_OPTIONS: `--require "${preload.split('\\').join('/')}"`,
        GHORC_MOCK_NOW_MS: String(nowSec * 1000),
      },
    }).out.trim();
  // 2h20m before the 5h reset; the 7d reset is 148.5 h away.
  assert.equal(run(1792079400 - 8400), 'Fable 5.1 ·medium │ ctx -- │ 5h 16% (~2h) │ 7d 34% (~6d)');
  // 20 minutes before the 5h reset: minutes under an hour.
  assert.match(run(1792079400 - 1200), /5h 16% \(~20m\)/);
});

test('setup: CLAUDE_PROJECT_DIR is ignored, the root comes from cwd (check and apply claudemd)', () => {
  const a = fs.realpathSync.native(mk('ghorc-rootA-'));
  const b = fs.realpathSync.native(mk('ghorc-rootB-'));
  const home = mk('ghorc-home-');
  try {
    git(b, 'init', '-q');
    const env = { GHORC_HOME: home, CLAUDE_PROJECT_DIR: a };
    const chk = lastJson(runScript('setup.cjs', '', { args: ['--check'], env, cwd: b }).out);
    assert.equal(fs.realpathSync.native(chk.root), b, 'check reports the cwd root');
    const ap = runScript('setup.cjs', '', { args: ['--apply', 'claudemd'], env, cwd: b });
    assert.equal(ap.code, 0, ap.out + ap.err);
    assert.ok(fs.existsSync(path.join(b, 'CLAUDE.md')), 'written to cwd root');
    assert.ok(!fs.existsSync(path.join(a, 'CLAUDE.md')), 'not written to CLAUDE_PROJECT_DIR');
  } finally {
    for (const d of [a, b, home]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('setup: project roles in .claude/agents are detected and listed in the appended section; no agents keeps the template as is', () => {
  const p = fs.realpathSync.native(mk('ghorc-roles-'));
  const q = fs.realpathSync.native(mk('ghorc-noroles-'));
  const home = mk('ghorc-home-');
  try {
    for (const d of [p, q]) git(d, 'init', '-q');
    fs.mkdirSync(path.join(p, '.claude', 'agents'), { recursive: true });
    fs.writeFileSync(
      path.join(p, '.claude', 'agents', 'foo-implementer.md'),
      ['---', 'name: foo-implementer', 'description: Writes code from a brief. Second sentence.', 'model: sonnet', 'effort: high', '---', 'body', ''].join('\n'),
    );
    const env = { GHORC_HOME: home };
    const chk = lastJson(runScript('setup.cjs', '', { args: ['--check'], env, cwd: p }).out);
    const item = chk.items.find((i) => i.id === 'claudemd');
    assert.match(item.current, /project roles: foo-implementer/);
    const ap = runScript('setup.cjs', '', { args: ['--apply', 'claudemd'], env, cwd: p });
    assert.equal(ap.code, 0, ap.out + ap.err);
    const md = fs.readFileSync(path.join(p, 'CLAUDE.md'), 'utf8');
    assert.ok(md.includes('foo-implementer'));
    assert.ok(md.includes('sonnet / high'));
    assert.ok(md.includes('Writes code from a brief.') && !md.includes('Second sentence'));
    const ap2 = runScript('setup.cjs', '', { args: ['--apply', 'claudemd'], env, cwd: q });
    assert.equal(ap2.code, 0, ap2.out + ap2.err);
    assert.equal(
      fs.readFileSync(path.join(q, 'CLAUDE.md'), 'utf8'),
      fs.readFileSync(path.join(REPO, 'templates', 'CLAUDE-section.md'), 'utf8'),
      'no agents: byte-identical to the template',
    );
  } finally {
    for (const d of [p, q, home]) fs.rmSync(d, { recursive: true, force: true });
  }
});
