'use strict';
// Subagent confinement (scripts/lib/confine.cjs, run by context-guard.cjs for a PreToolUse call with agent_id).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runScript, isDeny, tmpProject, bareProject, sid } = require('./helpers.cjs');
const confine = require('../scripts/lib/confine.cjs');

const WIN = process.platform === 'win32';
const ON = { subagents: 'on' };

// A subagent's PreToolUse call in `project` (CLAUDE_PROJECT_DIR = project unless env says otherwise).
function sub(project, tool, toolInput, extra = {}, env = {}) {
  return runScript(
    'context-guard.cjs',
    {
      hook_event_name: 'PreToolUse',
      session_id: sid(),
      agent_id: 'agent-1',
      agent_type: 'ghorc:scout',
      tool_name: tool,
      tool_input: toolInput,
      cwd: project,
      ...extra,
    },
    { env: { CLAUDE_PROJECT_DIR: project, ...env } },
  );
}
const bash = (project, command, extra, env) => sub(project, 'Bash', { command }, extra, env);
const ps = (project, command, extra, env) => sub(project, 'PowerShell', { command }, extra, env);
const reasonOf = (r) => JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason;
const allowed = (r, msg) => assert.equal(r.out.trim(), '', msg || `expected an allow, got: ${r.out} ${r.err}`);
function denied(r, re, msg) {
  assert.ok(isDeny(r), msg || `expected a deny, got: ${r.out} ${r.err}`);
  assert.match(reasonOf(r), re);
}
const withConfig = (isolation, rest = {}) => tmpProject({ isolation: { ...ON, ...isolation }, ...rest });
// A directory outside every project, with a file in it.
function outsideDir() {
  const dir = bareProject();
  fs.writeFileSync(path.join(dir, 'f.txt'), 'outside');
  return dir;
}

test('confine off: a subagent Read outside the project is allowed', () => {
  const out = outsideDir();
  const p = tmpProject({});
  allowed(sub(p, 'Read', { file_path: path.join(out, 'f.txt') }));
  const q = tmpProject({ isolation: { subagents: 'off' }, tabs: { maxWorkers: 'x' } }); // off: not even an invalid config matters
  allowed(sub(q, 'Read', { file_path: path.join(out, 'f.txt') }));
  allowed(sub(q, 'WebFetch', { url: 'https://example.com' }));
});

test('confine on: a main-session Read outside is allowed', () => {
  const out = outsideDir();
  const p = withConfig({});
  allowed(
    runScript(
      'context-guard.cjs',
      { hook_event_name: 'PreToolUse', session_id: sid(), tool_name: 'Read', tool_input: { file_path: path.join(out, 'f.txt') }, cwd: p },
      { env: { CLAUDE_PROJECT_DIR: p } },
    ),
  );
});

test('confine on: only a PreToolUse call is checked', () => {
  const out = outsideDir();
  const p = withConfig({});
  allowed(sub(p, 'Read', { file_path: path.join(out, 'f.txt') }, { hook_event_name: 'PostToolUse' }));
  allowed(sub(p, 'Read', { file_path: path.join(out, 'f.txt') }, { hook_event_name: 'Stop' }));
});

test('confine on: subagent Read inside allowed, outside denied', () => {
  const out = outsideDir();
  const p = withConfig({});
  fs.writeFileSync(path.join(p, 'in.txt'), 'x');
  allowed(sub(p, 'Read', { file_path: path.join(p, 'in.txt') }));
  allowed(sub(p, 'Read', { file_path: 'in.txt' })); // relative: resolved against cwd
  const r = sub(p, 'Read', { file_path: path.join(out, 'f.txt') });
  denied(r, /^isolation\.subagents: .* is outside the project/);
  assert.ok(reasonOf(r).includes(path.join(out, 'f.txt')));
  denied(sub(p, 'Read', { file_path: '../x.txt' }), /is outside the project/);
});

test('confine on: report and memory writes', () => {
  const p = withConfig({});
  const base = bareProject();
  const transcript = path.join(base, 'projects', 'slug', 'sess.jsonl');
  const t = { transcript_path: transcript };
  allowed(sub(p, 'Write', { file_path: path.join(p, '.claude', 'ghorc-out', 'x.md'), content: 'r' }, t));
  allowed(sub(p, 'Write', { file_path: path.join(path.dirname(transcript), 'memory', 'm.md'), content: 'r' }, t));
  denied(sub(p, 'Write', { file_path: path.join(path.dirname(transcript), 'other.md'), content: 'r' }, t), /is outside the project/);
  denied(sub(p, 'Write', { file_path: path.join(base, 'elsewhere.md'), content: 'r' }, t), /is outside the project/);
});

test('confine on: plugin root readable, not writable', () => {
  const plugin = bareProject();
  fs.writeFileSync(path.join(plugin, 'p.txt'), 'plugin');
  const p = withConfig({});
  const env = { CLAUDE_PLUGIN_ROOT: plugin };
  allowed(sub(p, 'Read', { file_path: path.join(plugin, 'p.txt') }, {}, env));
  denied(sub(p, 'Edit', { file_path: path.join(plugin, 'p.txt'), old_string: 'a', new_string: 'b' }, {}, env), /is in the plugin directory, which a subagent may read but not change/);
  denied(sub(p, 'Write', { file_path: path.join(plugin, 'new.txt'), content: 'x' }, {}, env), /plugin directory/);
});

test('confine on: a link inside the project to an outside directory is denied', () => {
  const out = outsideDir();
  const p = withConfig({});
  fs.symlinkSync(out, path.join(p, 'link'), WIN ? 'junction' : 'dir');
  denied(sub(p, 'Read', { file_path: path.join(p, 'link', 'f.txt') }), /is outside the project/);
  denied(sub(p, 'Read', { file_path: 'link/f.txt' }), /is outside the project/);
  denied(sub(p, 'Write', { file_path: path.join(p, 'link', 'new.txt'), content: 'x' }), /is outside the project/);
});

test('confine on: ".." after a link is read from the link target, not from the link', () => {
  const out = outsideDir();
  fs.mkdirSync(path.join(out, 'sub'));
  fs.writeFileSync(path.join(out, 'secret.txt'), 'secret'); // out/sub/.. is out
  const p = withConfig({});
  fs.symlinkSync(path.join(out, 'sub'), path.join(p, 'link'), WIN ? 'junction' : 'dir');
  fs.writeFileSync(path.join(p, 'secret.txt'), 'inside copy'); // the lexical reading of link/../secret.txt
  // built by concatenation: path.join would fold the ".." away before the hook sees it
  denied(sub(p, 'Read', { file_path: `${p}${path.sep}link${path.sep}..${path.sep}secret.txt` }), /is outside the project/);
  denied(sub(p, 'Read', { file_path: 'link/../secret.txt' }), /is outside the project/);
  denied(bash(p, 'cat link/../secret.txt'), /outside the project/);
  allowed(sub(p, 'Read', { file_path: `${p}${path.sep}a${path.sep}..${path.sep}secret.txt` })); // no link: plain ".." inside stays allowed
  allowed(bash(p, 'cat a/../secret.txt'));
});

test('confine on: a write into .git is denied, a read is allowed', () => {
  const p = withConfig({});
  fs.mkdirSync(path.join(p, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(p, '.git', 'config'), '[core]');
  const re = /^isolation\.subagents: .* is inside a \.git directory, which a subagent may not change \(git settings and hooks run programs\)\.$/;
  denied(sub(p, 'Write', { file_path: path.join(p, '.git', 'hooks', 'pre-commit'), content: 'x' }), re);
  denied(sub(p, 'Edit', { file_path: path.join(p, '.git', 'config'), old_string: 'a', new_string: 'b' }), re);
  denied(sub(p, 'Write', { file_path: path.join(p, '.GIT', 'config'), content: 'x' }), re);
  denied(sub(p, 'Write', { file_path: path.join(p, 'sub', '.git', 'x'), content: 'x' }), re);
  denied(sub(p, 'Write', { file_path: '.git/config', content: 'x' }), re);
  denied(sub(p, 'NotebookEdit', { notebook_path: path.join(p, '.git', 'n.ipynb') }), re);
  allowed(sub(p, 'Read', { file_path: path.join(p, '.git', 'config') }));
  allowed(sub(p, 'Write', { file_path: path.join(p, '.gitignore'), content: 'x' })); // a name that only starts with .git
  allowed(sub(p, 'Write', { file_path: path.join(p, 'a.git', 'x'), content: 'x' }));
});

test('confine on: Glob and Grep patterns', () => {
  const out = outsideDir();
  const p = withConfig({});
  for (const pattern of ['C:/x/**', '/etc/*', '~/x', '../x/*', 'a/../../x', '\\etc\\*', 'c:x']) {
    denied(sub(p, 'Glob', { pattern }), /reaches outside the project/, `Glob ${pattern}`);
  }
  allowed(sub(p, 'Glob', { pattern: 'src/**/*.cjs' }));
  allowed(sub(p, 'Glob', { pattern: '**/*.md', path: p }));
  denied(sub(p, 'Grep', { pattern: 'x', glob: '/etc/*' }), /reaches outside the project/);
  denied(sub(p, 'Grep', { pattern: 'x', glob: '../*.js' }), /reaches outside the project/);
  allowed(sub(p, 'Grep', { pattern: '/etc/passwd', glob: '*.js' })); // the regex is not a path
  denied(sub(p, 'Grep', { pattern: 'x', path: out }), /is outside the project/);
  denied(sub(p, 'Glob', { pattern: '*.txt', path: out }), /is outside the project/);
  allowed(sub(p, 'Grep', { pattern: 'x', path: p }));
});

test('confine on: tools', () => {
  const p = withConfig({});
  const inside = path.join(p, 'shot.png');
  for (const [tool, ti] of [['WebFetch', { url: 'https://example.com' }], ['mcp__x__y', {}], ['Monitor', {}], ['Agent', { prompt: 'x' }], ['WebSearch', { query: 'x' }], ['SomethingNew', {}]]) {
    denied(sub(p, tool, ti), /^isolation\.subagents: .+ is not available to a subagent while subagent confinement is on/, tool);
  }
  assert.match(reasonOf(sub(p, 'WebFetch', {})), /^isolation\.subagents: WebFetch is not available/);
  allowed(sub(p, 'SubagentHandback', { report: 'done' }));
  allowed(sub(p, 'TodoWrite', { todos: [] }));
  const consult = { agent_type: 'ghorc:consult' };
  allowed(sub(p, 'mcp__chrome-devtools__take_screenshot', { filePath: inside }, consult));
  denied(sub(p, 'mcp__chrome-devtools__take_screenshot', { filePath: path.join(outsideDir(), 's.png') }, consult), /is outside the project/);
  allowed(sub(p, 'mcp__claude-in-chrome__navigate', { url: 'https://example.com' }, consult));
  denied(sub(p, 'mcp__chrome-devtools__take_screenshot', { filePath: inside }), /is not available to a subagent/); // not the consult role
  denied(sub(p, 'mcp__other__tool', {}, consult), /is not available to a subagent/);
  const q = withConfig({ allowTools: ['^WebFetch$'] });
  allowed(sub(q, 'WebFetch', { url: 'https://example.com' }));
  denied(sub(q, 'WebSearch', { query: 'x' }), /is not available to a subagent/);
  // an MCP tool admitted by allowTools writes: its path arguments need a writable root
  const r = withConfig({ allowTools: ['^mcp__x__'] });
  allowed(sub(r, 'mcp__x__y', { outputPath: path.join(r, 'o.txt') }));
  denied(sub(r, 'mcp__x__y', { outputPath: path.join(outsideDir(), 'o.txt') }), /is outside the project/);
});

test('confine on: shell commands', () => {
  const out = outsideDir();
  const p = withConfig({}, { checks: { fast: 'npm test' } });
  for (const c of ['git log --oneline -3', 'git log --oneline 2>&1 | head -5', 'git commit -m "fix: a"', 'npm test', 'npm test -- --grep x', 'git status', 'ls -la', 'cat README.md > /dev/null']) {
    allowed(bash(p, c), c);
  }
  denied(bash(p, 'curl https://x'), /^isolation\.subagents: "curl https:\/\/x" is not on isolation\.commands/);
  denied(bash(p, 'cat ../../outside.txt'), /^isolation\.subagents: the command names \.\.\/\.\.\/outside\.txt, outside the project/);
  denied(bash(p, 'cat "C:/Windows/win.ini"'), /the command names C:\/Windows\/win\.ini, outside the project/);
  denied(bash(p, 'cat $HOME/x'), /may not use variables, substitutions or backticks/);
  denied(bash(p, 'echo `id`'), /may not use variables, substitutions or backticks/);
  denied(bash(p, 'cat $(pwd)/x'), /variables, substitutions or backticks/);
  denied(bash(p, 'cat ${HOME}/x'), /variables, substitutions or backticks/);
  denied(bash(p, 'GIT_DIR=/x git log'), /is not on isolation\.commands/);
  denied(bash(p, 'bash -c "git log"'), /is not on isolation\.commands/);
  denied(bash(p, `cat ${path.join(out, 'f.txt')}`), /outside the project/);
  denied(bash(p, `git log > ${path.join(out, 'o.txt')}`), /outside the project/);
  denied(bash(p, `git log >${path.join(out, 'o.txt')}`), /outside the project/);
  denied(bash(p, 'git log\n'.repeat(0) + 'cat ~/.ssh/id_rsa'), /outside the project/);
  allowed(bash(p, `cat ${path.join(p, 'a.txt')}`)); // an absolute path inside is fine
  denied(bash(p, 'npm install'), /"npm install" is not on isolation\.commands/);
  const q = withConfig({ commands: ['git status'] });
  allowed(bash(q, 'git status -s'));
  denied(bash(q, 'git log'), /is not on isolation\.commands/);
  denied(bash(q, 'npm test'), /is not on isolation\.commands/); // checks.fast is not set here
});

test('confine on: command separators and the entry boundary', () => {
  const p = withConfig({});
  allowed(bash(p, 'git log && git status'));
  allowed(bash(p, 'git log; git status'));
  allowed(bash(p, 'git log\ngit status'));
  allowed(bash(p, 'git log | head -3'));
  for (const c of ['git log && curl https://x', 'git log; curl https://x', 'git log | curl https://x', 'git log\ncurl https://x', 'git log & curl https://x', 'git log || curl https://x', 'git logx', 'GIT LOG', 'git', 'git -c core.pager=x log', 'gitx log']) {
    denied(bash(p, c), /is not on isolation\.commands/, c);
  }
  denied(bash(p, 'git log && cat /etc/passwd'), /outside the project/);
  denied(bash(p, 'git log;cat /etc/passwd'), /outside the project/);
  denied(bash(p, 'git log | cat /etc/passwd'), /outside the project/);
});

test('confine on: a path glued to an option, a here-string and a redirect', () => {
  const out = outsideDir();
  const o = path.join(out, 'f.txt');
  const p = withConfig({});
  denied(bash(p, `grep --file=${o} x`), /outside the project/);
  denied(bash(p, `grep --file="${o}" x`), /outside the project/);
  denied(bash(p, `git log --output=${o}`), /outside the project/);
  denied(bash(p, `cat <<< ${o}`), /outside the project/);
  denied(bash(p, `cat <${o}`), /outside the project/);
  denied(bash(p, `cat a,${o}`), /outside the project/);
  denied(bash(p, `cat a\n${o}`), /is not on isolation\.commands|outside the project/);
  allowed(bash(p, 'cat <<< "hello"'));
  allowed(bash(p, 'cat < README.md'));
  allowed(bash(p, 'git log --oneline > log.txt'));
  allowed(bash(p, 'git log 2>&1 >/dev/null'));
  allowed(bash(p, 'git log &>/dev/null'));
});

test('confine on: PowerShell', () => {
  const p = withConfig({});
  allowed(ps(p, 'git status'));
  allowed(ps(p, 'git log --oneline -3'));
  denied(ps(p, 'Get-Content C:\\Windows\\win.ini'), /is not on isolation\.commands/);
  denied(ps(p, 'cat $env:USERPROFILE'), /may not use variables, substitutions or backticks/);
  denied(ps(p, 'cat ${env:USERPROFILE}'), /variables, substitutions or backticks/);
  denied(ps(p, 'cat C:\\Windows\\win.ini'), /the command names C:\\Windows\\win\.ini, outside the project/);
  denied(ps(p, 'cat ..\\..\\x'), /outside the project/);
  denied(ps(p, 'cat \\\\server\\share\\x'), /outside the project/);
  denied(ps(p, 'git status; Invoke-WebRequest https://x'), /is not on isolation\.commands/);
  denied(ps(p, '& curl https://x'), /is not on isolation\.commands/);
  denied(ps(p, 'git status | Out-File x.txt'), /is not on isolation\.commands/);
  allowed(ps(p, 'git status 2>&1'));
});

test('confine on: extraDirs admits a directory', () => {
  const extra = outsideDir();
  const other = outsideDir();
  const p = withConfig({ extraDirs: [extra] });
  allowed(sub(p, 'Read', { file_path: path.join(extra, 'f.txt') }));
  allowed(sub(p, 'Write', { file_path: path.join(extra, 'new.txt'), content: 'x' }));
  allowed(bash(p, `cat ${path.join(extra, 'f.txt')}`));
  denied(sub(p, 'Read', { file_path: path.join(other, 'f.txt') }), /is outside the project/);
  denied(bash(p, `cat ${path.join(other, 'f.txt')}`), /outside the project/);
  const q = withConfig({ extraDirs: ['relative/dir'] }); // not absolute: invalid config, every call refused
  denied(sub(q, 'Read', { file_path: path.join(q, 'a.txt') }), /\.claude\/ghorc\.json is invalid/);
});

test('confine on: a session in <root>/.claude/worktrees/w may write <root>/.claude/ghorc-out', () => {
  const root = bareProject();
  const wt = path.join(root, '.claude', 'worktrees', 'w');
  fs.mkdirSync(path.join(wt, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.claude', 'ghorc.json'), JSON.stringify({ isolation: ON }));
  allowed(sub(wt, 'Write', { file_path: path.join(root, '.claude', 'ghorc-out', 'r.md'), content: 'r' }));
  allowed(sub(wt, 'Write', { file_path: path.join(wt, 'a.txt'), content: 'r' }));
  denied(sub(wt, 'Write', { file_path: path.join(root, 'main-file.txt'), content: 'r' }), /is outside the project/);
  denied(sub(wt, 'Write', { file_path: path.join(root, '.claude', 'other', 'r.md'), content: 'r' }), /is outside the project/);
  allowed(bash(wt, `cat ${path.join(root, '.claude', 'ghorc-out', 'r.md')}`));
});

test('confine on: invalid config denies every subagent call', () => {
  const p = withConfig({}, { tabs: { maxWorkers: 'x' } });
  const r = sub(p, 'Read', { file_path: path.join(p, 'a.txt') });
  denied(r, /^isolation\.subagents: \.claude\/ghorc\.json is invalid \(.+\), so subagent confinement cannot be trusted and every subagent tool call is refused\. Fix the file \(node scripts\/check-config\.cjs\)\./);
  denied(sub(p, 'Glob', { pattern: '*.js' }), /is invalid/);
  denied(bash(p, 'git status'), /is invalid/);
  // a file that does not parse but holds the key as text counts as on
  const q = tmpProject(null);
  fs.mkdirSync(path.join(q, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(q, '.claude', 'ghorc.json'), '{ "isolation": { "subagents": "on", }');
  denied(sub(q, 'Read', { file_path: path.join(q, 'a.txt') }), /\.claude\/ghorc\.json is invalid \(not valid JSON/);
  // ... and one without it is not confined
  const s = tmpProject(null);
  fs.mkdirSync(path.join(s, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(s, '.claude', 'ghorc.json'), '{ "isolation": { "subagents": "off", }');
  allowed(sub(s, 'Read', { file_path: path.join(outsideDir(), 'f.txt') }));
  // a wrong value for the key is an invalid config, which the check-config reports; the key is not "on"
  const u = tmpProject({ isolation: { subagents: 'maybe' } });
  allowed(sub(u, 'Read', { file_path: path.join(outsideDir(), 'f.txt') }));
});

test('confine on: an internal error denies', () => {
  const p = withConfig({});
  const r = sub(p, 'Read', { file_path: path.join(p, 'a.txt') }, {}, { GHORC_CONFINE_TEST_THROW: '1' });
  denied(r, /the confinement check failed/);
  denied(r, /^isolation\.subagents: the confinement check failed \(.+\), so the call is refused \(fail-closed while isolation\.subagents is "on"\)\. Run node scripts\/check-config\.cjs; the owner can set isolation\.subagents to "off"\.$/);
  const off = tmpProject({});
  allowed(sub(off, 'Read', { file_path: path.join(off, 'a.txt') }, {}, { GHORC_CONFINE_TEST_THROW: '1' })); // key off: the seam is never reached
  const bad = sub(p, 'Bash', {}); // a shell call without a command string cannot be judged
  denied(bad, /the confinement check failed/);
});

test('confine: every deny is logged to denials.log', () => {
  const p = withConfig({});
  const { TEST_TMP } = require('./helpers.cjs');
  const r = sub(p, 'WebFetch', { url: 'https://example.com' });
  assert.ok(isDeny(r));
  const log = fs.readFileSync(path.join(TEST_TMP, 'denials.log'), 'utf8');
  assert.match(log, /context-guard isolation\.subagents: WebFetch is not available/);
});

test('confine on: paths of a tool are judged by field name, top-level strings only', () => {
  const out = outsideDir();
  const p = withConfig({});
  for (const field of ['file_path', 'notebook_path', 'path', 'outputPath', 'srcFile', 'workDir', 'out_path', 'in_file', 'tmp_dir']) {
    denied(sub(p, 'Read', { [field]: path.join(out, 'f.txt') }), /is outside the project/, field);
  }
  allowed(sub(p, 'Read', { file_path: path.join(p, 'a.txt'), offset: 3, limit: 10, note: path.join(out, 'f.txt') })); // `note` is not a path field
  allowed(sub(p, 'Read', { file_path: '' })); // empty: nothing to resolve
});

test('confine: the shipped helpers', () => {
  const p = tmpProject({});
  assert.equal(confine.inside(path.join(p, 'a'), p), true);
  assert.equal(confine.inside(p, p), true);
  assert.equal(confine.inside(p + 'x', p), false); // a sibling with the same prefix
  assert.equal(confine.inside(path.dirname(p), p), false);
  assert.equal(confine.inside(path.parse(p).root, path.parse(p).root), true);
  assert.equal(confine.canonAny(path.join(p, 'no', 'such', '..', 'x')), confine.canonAny(path.join(p, 'no', 'x')));
  const list = confine.commandList({ isolation: { commands: ['git  status', 'ls'] }, checks: { fast: 'npm test' } });
  assert.deepEqual(list, ['git status', 'ls', 'npm test']);
  assert.equal(confine.commandList({}).includes('hc send'), true); // the fallback list without a config (AM-4)
  assert.deepEqual(confine.commandList({}).filter((e) => ['rg', 'sort', 'uniq', 'git grep'].includes(e)), []);
  assert.equal(confine.commandList({}).length, 20);
  assert.equal(confine.commandList({ isolation: { commands: [] }, checks: { fast: '' } }).length, 0);
  assert.ok(confine.CONFINED_TOOLS.has('SubagentHandback') && !confine.CONFINED_TOOLS.has('WebFetch'));
  assert.ok(confine.CONSULT_MCP.test('mcp__chrome-devtools__click') && !confine.CONSULT_MCP.test('mcp__x__click'));
  const roots = confine.rootsOf({ cwd: p, session_id: sid() }, { isolation: {} });
  assert.deepEqual(roots.write.length >= 1, true);
  assert.ok(roots.read.length > roots.write.length); // the plugin root
  assert.equal(confine.shellReason('git status', false, roots, ['git status'], p), null);
});

test('confine on (win32): drive letter case, slashes, trailing dots and dot segments', { skip: !WIN }, () => {
  const p = withConfig({});
  const f = path.join(p, 'a.txt');
  const flip = (s) => s[0].toLowerCase() + s.slice(1);
  const up = (s) => s[0].toUpperCase() + s.slice(1);
  allowed(sub(p, 'Read', { file_path: flip(f) }));
  allowed(sub(p, 'Read', { file_path: up(f) }));
  allowed(sub(p, 'Read', { file_path: f.replace(/\\/g, '/') }));
  allowed(sub(p, 'Read', { file_path: f.toUpperCase() }));
  allowed(bash(p, `cat ${up(f)}`));
  allowed(bash(p, `cat ${flip(f).replace(/\\/g, '/')}`));
  allowed(bash(p, `cat /${f[0].toLowerCase()}/${f.slice(3).replace(/\\/g, '/')}`)); // Git Bash spelling
  const out = outsideDir();
  const o = path.join(out, 'f.txt');
  denied(sub(p, 'Read', { file_path: flip(o) }), /is outside the project/);
  denied(sub(p, 'Read', { file_path: o.replace(/\\/g, '/') }), /is outside the project/);
  denied(sub(p, 'Read', { file_path: `${out}.\\f.txt` }), /is outside the project/); // trailing dot: still the outside directory
  denied(sub(p, 'Read', { file_path: path.join(p, '...', '..', '..', path.basename(out), 'f.txt') }), /is outside the project/);
  denied(sub(p, 'Read', { file_path: `${p}\\... \\a.txt` }), /is outside the project/);
  denied(sub(p, 'Read', { file_path: `${p}\\.. \\x.txt` }), /is outside the project/); // ".. " is ".." for the OS
  denied(sub(p, 'Read', { file_path: `\\\\?\\${o}` }), /is outside the project/);
  allowed(sub(p, 'Read', { file_path: `\\\\?\\${f}` }));
  denied(bash(p, `cat /${o[0].toLowerCase()}/${o.slice(3).replace(/\\/g, '/')}`), /outside the project/);
  denied(bash(p, `cat ${o.replace(/\\/g, '/')}`), /outside the project/);
  denied(ps(p, `cat ${flip(o)}`), /outside the project/);
  denied(ps(p, `cat "${o}"`), /outside the project/);
});

test('confine on (posix): a Windows path in a command is never inside', { skip: WIN }, () => {
  const p = withConfig({});
  denied(bash(p, 'cat C:\\Windows\\win.ini'), /outside the project/);
  denied(bash(p, 'cat c:/x'), /outside the project/);
  denied(bash(p, 'cat \\\\server\\share'), /outside the project/);
  allowed(bash(p, 'cat a/b.txt'));
});
