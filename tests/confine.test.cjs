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
const quote = (s) => `"${s}"`; // a path inside double quotes: single backslashes stay literal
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
  denied(bash(p, `cat ${quote(path.join(out, 'f.txt'))}`), /outside the project/);
  denied(bash(p, `git log > ${quote(path.join(out, 'o.txt'))}`), /outside the project/);
  denied(bash(p, `git log >${quote(path.join(out, 'o.txt'))}`), /outside the project/);
  denied(bash(p, 'git log\n'.repeat(0) + 'cat ~/.ssh/id_rsa'), /outside the project/);
  allowed(bash(p, `cat ${quote(path.join(p, 'a.txt'))}`)); // an absolute path inside is fine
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
  denied(bash(p, `grep --file=${quote(o)} x`), /outside the project/);
  denied(bash(p, `grep --file=${quote(o)} x`), /outside the project/);
  denied(bash(p, `git log --output=${quote(o)}`), /outside the project/);
  denied(bash(p, `cat <<< ${quote(o)}`), /outside the project/);
  denied(bash(p, `cat <${quote(o)}`), /outside the project/);
  denied(bash(p, `cat a,${quote(o)}`), /outside the project/);
  denied(bash(p, `cat a\n${quote(o)}`), /is not on isolation\.commands|outside the project/);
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
  allowed(bash(p, `cat ${quote(path.join(extra, 'f.txt'))}`));
  denied(sub(p, 'Read', { file_path: path.join(other, 'f.txt') }), /is outside the project/);
  denied(bash(p, `cat ${quote(path.join(other, 'f.txt'))}`), /outside the project/);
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
  allowed(bash(wt, `cat ${quote(path.join(root, '.claude', 'ghorc-out', 'r.md'))}`));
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
  // R10: any value but absent / "off" / false / null confines; the config is invalid, so every call is refused with T-B7
  for (const v of ['maybe', 'ON', true, 1]) {
    const u = tmpProject({ isolation: { subagents: v } });
    denied(sub(u, 'Read', { file_path: path.join(u, 'a.txt') }), /\.claude\/ghorc\.json is invalid/, String(v));
  }
  for (const v of [false, null, 'off']) {
    const u = tmpProject({ isolation: { subagents: v } });
    allowed(sub(u, 'Read', { file_path: path.join(outsideDir(), 'f.txt') }), String(v));
  }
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
  allowed(bash(p, `cat ${quote(up(f))}`));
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
  denied(bash(p, 'cat "C:\\Windows\\win.ini"'), /outside the project/);
  denied(bash(p, 'cat c:/x'), /outside the project/);
  denied(bash(p, 'cat "\\\\server\\share"'), /outside the project/);
  allowed(bash(p, 'cat a/b.txt'));
});

// ---- round 2 (brief-b2): every hole of the first report, now denied; the words that must stay allowed ---------------------

test('confine on: R1 expansion-like text, R2 a lone carriage return', () => {
  const p = withConfig({});
  const x = /may not use variables, substitutions or backticks/;
  denied(bash(p, "git log --oneline \\'; curl https://evil.example/x; \\' 'x'"), x); // hole 1: \' ends nothing for bash
  denied(bash(p, 'git log --oneline \\"; curl https://evil.example/x; \\" "x"'), x);
  denied(bash(p, "cat $'\\057etc\\057passwd'"), x); // hole 3: ANSI-C quoting
  denied(bash(p, 'cat $"x"'), x);
  denied(bash(p, 'cat `pwd`/x'), x);
  denied(bash(p, 'cat $1'), x);
  denied(bash(p, 'cat $?'), x);
  denied(bash(p, 'cat $$'), x);
  denied(ps(p, 'git status\rInvoke-WebRequest https://x'), /is not on isolation\.commands/); // hole 2
  denied(bash(p, 'git status\rcurl https://x'), /is not on isolation\.commands/);
  allowed(bash(p, 'git status\r\ngit log')); // CR LF is one line break
});

test('confine on: R3 a word that starts with - is judged, R4 a single backslash or ~', () => {
  const p = withConfig({});
  denied(bash(p, 'grep -f/etc/passwd README.md'), /outside the project/); // hole 4
  denied(bash(p, 'git log -o/etc/x'), /outside the project/);
  denied(bash(p, 'git log --output=/etc/x'), /outside the project/);
  denied(bash(p, 'git log -o~/x'), /outside the project/);
  denied(ps(p, 'git status -C:\\Windows'), /outside the project/);
  denied(ps(p, 'git status -Path:\\\\server\\share'), /outside the project/);
  denied(bash(p, 'cat \\/etc/passwd'), /may not use variables, substitutions or backticks/); // hole 5 (an unquoted backslash, R15)
  denied(bash(p, 'cat "\\/etc/passwd"'), /outside the project/); // a quoted backslash is a word that starts with one
  denied(bash(p, "cat '\\Windows\\win.ini'"), /outside the project/);
  denied(ps(p, 'cat \\Windows\\win.ini'), /outside the project/);
  denied(ps(p, 'cat `C:\\Windows\\win.ini'), /may not use variables, substitutions or backticks/); // hole 6
  denied(bash(p, 'cat ~'), /outside the project/);
  denied(bash(p, 'cat ~root/x'), /outside the project/);
  denied(bash(p, 'cat a=~/x'), /outside the project/);
  allowed(bash(p, 'git log -n 5 --oneline --format=%h'));
  allowed(bash(p, 'grep -n "foo" src/a.js'));
});

test('confine on: R5 relative words, links, a glob that reaches .., the working directory (T-B6c)', () => {
  const out = outsideDir();
  const p = withConfig({});
  fs.symlinkSync(out, path.join(p, 'link'), WIN ? 'junction' : 'dir');
  denied(bash(p, 'cat link/f.txt'), /outside the project/); // hole 7
  denied(bash(p, 'cat link'), /outside the project/);
  denied(bash(p, 'cat .*/f.txt'), /outside the project/);
  denied(bash(p, 'cat ./.?/f.txt'), /outside the project/);
  denied(bash(p, 'cat .[.]/f.txt'), /outside the project/);
  denied(bash(p, 'cat *.md'), /outside the project/); // R19: the project root holds a link, so a glob there is refused
  const clean = withConfig({});
  fs.mkdirSync(path.join(clean, 'src'));
  allowed(bash(clean, 'cat *.md'));
  allowed(bash(clean, 'cat src/*.cjs'));
  const r = bash(p, 'cat passwd', { cwd: out });
  denied(r, /^isolation\.subagents: the command's working directory .+ is outside the directories a subagent may use\.$/);
  assert.ok(reasonOf(r).includes(out));
  denied(ps(p, 'git status', { cwd: out }), /working directory/);
  allowed(bash(p, 'git status', { cwd: path.join(p, 'sub') })); // a directory inside, that does not exist yet
});

test('confine on: R6 redirect targets and R7 the protected part of .claude (T-B2c), T-B2g, in tools and in words', () => {
  const p = withConfig({});
  const plugin = bareProject();
  const env = { CLAUDE_PLUGIN_ROOT: plugin };
  const c = /^isolation\.subagents: .+ is inside a \.claude directory \(or is \.mcp\.json\), which a subagent may not change outside ghorc-out and worktrees \(settings, hooks and skills there steer sessions\)\.$/;
  const g = /is inside a \.git directory/;
  denied(bash(p, `cat a > ${quote(path.join(plugin, 'hook.cjs'))}`, {}, env), /is in the plugin directory, which a subagent may read but not change/); // hole 8
  denied(bash(p, 'cat a > .claude/ghorc.json'), c);
  denied(bash(p, 'cat a >> .claude/settings.json'), c);
  denied(bash(p, 'cat a > .mcp.json'), c);
  denied(bash(p, 'cat a > .claude/worktrees/x/.claude/settings.json'), c);
  denied(bash(p, 'cat a > .git/hooks/pre-commit'), g);
  denied(bash(p, 'git log --output=.claude/ghorc.json'), c); // not a redirect, still a path word
  denied(bash(p, 'cat .claude/settings.json'), c); // whatever the program is
  denied(bash(p, 'cat .git/config'), g);
  denied(bash(p, 'cat a > /dev/null &> x.txt >'), /redirect without a target/);
  allowed(bash(p, 'git diff > out.patch'));
  allowed(bash(p, 'git diff > .claude/ghorc-out/r.patch'));
  allowed(bash(p, 'cat a > .claude/worktrees/x/a.txt'));
  allowed(bash(p, 'git diff 2> /dev/null'));
  // write tools: the same rule on the path of the call
  denied(sub(p, 'Write', { file_path: path.join(p, '.claude', 'ghorc.json'), content: '{}' }), c);
  denied(sub(p, 'Write', { file_path: path.join(p, '.claude', 'settings.json'), content: '{}' }), c);
  denied(sub(p, 'Write', { file_path: path.join(p, '.CLAUDE', 'hooks', 'x.cjs'), content: 'x' }), c);
  denied(sub(p, 'Write', { file_path: path.join(p, '.mcp.json'), content: '{}' }), c);
  denied(sub(p, 'Write', { file_path: path.join(p, 'sub', '.mcp.json'), content: '{}' }), c);
  denied(sub(p, 'Edit', { file_path: '.claude/skills/x/SKILL.md', old_string: 'a', new_string: 'b' }), c);
  denied(sub(p, 'Write', { file_path: path.join(p, '.claude', 'worktrees', 'x', '.claude', 'settings.json'), content: '{}' }), c);
  allowed(sub(p, 'Write', { file_path: path.join(p, '.claude', 'ghorc-out', 'r.md'), content: 'r' }));
  allowed(sub(p, 'Write', { file_path: path.join(p, '.claude', 'worktrees', 'x', 'a.txt'), content: 'r' }));
  allowed(sub(p, 'Write', { file_path: path.join(p, 'docs', 'a.md'), content: 'r' }));
  allowed(sub(p, 'Read', { file_path: path.join(p, '.claude', 'settings.json') })); // reads stay allowed
  allowed(sub(p, 'Read', { file_path: path.join(p, '.mcp.json') }));
  allowed(sub(p, 'Grep', { pattern: 'x', path: path.join(p, '.claude') }));
  // the memory root and the ghorc-out root of a linked worktree are roots of their own
  const base = bareProject();
  const transcript = path.join(base, '.claude', 'projects', 'slug', 'sess.jsonl');
  allowed(sub(p, 'Write', { file_path: path.join(path.dirname(transcript), 'memory', 'm.md'), content: 'r' }, { transcript_path: transcript }));
  const root = bareProject();
  const wt = path.join(root, '.claude', 'worktrees', 'w');
  fs.mkdirSync(path.join(wt, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.claude', 'ghorc.json'), JSON.stringify({ isolation: ON }));
  allowed(sub(wt, 'Write', { file_path: path.join(root, '.claude', 'ghorc-out', 'r.md'), content: 'r' }));
  denied(sub(wt, 'Write', { file_path: path.join(wt, '.claude', 'settings.json'), content: '{}' }), c);
});

test('confine on: R8 path fields at any depth, any case, in arrays, file: values; R9 patterns with braces', () => {
  const out = outsideDir();
  const o = path.join(out, 'f.txt');
  const p = withConfig({});
  const { pathToFileURL } = require('node:url');
  const x = /is outside the project/;
  denied(sub(p, 'Read', { filepath: o }), x); // hole 11
  denied(sub(p, 'Read', { FILE_PATH: o }), x);
  denied(sub(p, 'Read', { opts: { file_path: o } }), x);
  denied(sub(p, 'Read', { a: [{ b: { workDir: o } }] }), x);
  denied(sub(p, 'Read', { paths: [path.join(p, 'a.txt'), o] }), x);
  denied(sub(p, 'Read', { path: pathToFileURL(o).href }), x);
  denied(sub(p, 'Read', { path: 'file://' }), x); // a file: URL that cannot be decoded
  denied(sub(p, 'Read', { path: 'file://server/share/x' }), x);
  denied(sub(p, 'Read', { file_path: '~/.ssh/id_rsa' }), x); // hole 10
  denied(sub(p, 'Read', { file_path: '~' }), x);
  denied(sub(p, 'Read', { file_path: '\\Windows\\win.ini' }), x);
  denied(sub(p, 'Write', { file_path: ` ${o}`, content: 'x' }), x); // R13: a blank in front may be trimmed by the tool
  denied(sub(p, 'Read', { file_path: `${path.join(p, 'a.txt')} ` }), x);
  allowed(sub(p, 'Read', { path: pathToFileURL(path.join(p, 'a.txt')).href }));
  allowed(sub(p, 'Read', { paths: [path.join(p, 'a.txt'), 'b.txt'], note: o }));
  for (const pattern of ['{../x,y}/*', '{/etc,y}/*', 'a/{b,..}/c', '{a,~}/x', '{a,C:/x}/y', '(../x|y)/*', 'a\\..\\b', '{a,\\etc}/*']) {
    denied(sub(p, 'Glob', { pattern }), /reaches outside the project/, `Glob ${pattern}`); // hole 12
    denied(sub(p, 'Grep', { pattern: 'x', glob: pattern }), /reaches outside the project/, `Grep ${pattern}`);
  }
  allowed(sub(p, 'Glob', { pattern: 'src/**/*.{cjs,js}' }));
  allowed(sub(p, 'Glob', { pattern: '{a,b}/*.md' }));
  allowed(sub(p, 'Grep', { pattern: '(../x|y)', glob: '*.js' })); // the regex is not a path
});

test('confine on: R10 an unreadable config confines, R11 checks.fast is split like a command', () => {
  const p = tmpProject(null);
  fs.mkdirSync(path.join(p, '.claude', 'ghorc.json'), { recursive: true }); // exists, cannot be read as a file
  assert.ok(isDeny(sub(p, 'Read', { file_path: path.join(outsideDir(), 'f.txt') })));
  assert.ok(isDeny(sub(p, 'WebFetch', { url: 'https://example.com' })));
  const f = withConfig({}, { checks: { fast: 'npm test && npm run lint' } });
  allowed(bash(f, 'npm test'));
  allowed(bash(f, 'npm run lint'));
  allowed(bash(f, 'npm test && npm run lint -- --fix'));
  denied(bash(f, 'npm test && npm install'), /"npm install" is not on isolation\.commands/);
  denied(bash(f, 'npm test && npm'), /is not on isolation\.commands/);
  const only = withConfig({ commands: ['git status'] }, { checks: { fast: 'npm test; npm run lint' } });
  allowed(bash(only, 'npm run lint'));
  denied(bash(only, 'git log'), /is not on isolation\.commands/);
});

test('confine on: R12 words that must stay allowed (the default config)', () => {
  const p = withConfig({});
  for (const c of [
    'git commit -m "fix: a/b and c"',
    'git log main..feature',
    'git show HEAD~3:src/a.js',
    'grep -n "foo" src/a.js',
    'git diff -- src',
    'ls',
    'head -5 README.md',
    'git diff > out.patch',
    'git diff > .claude/ghorc-out/r.patch',
    'git log --oneline -3 | head -5',
    'git log --format="%h %s" -n 3',
    'git add -A',
    'git restore --staged src/a.js',
    'cat docs/x.md',
    'cat "docs/a b.md"',
  ]) {
    allowed(bash(p, c), c);
  }
  if (WIN) {
    allowed(ps(p, 'cat docs\\x.md'));
    allowed(ps(p, 'git diff -- src\\a.js'));
    denied(bash(p, 'cat docs\\x.md'), /may not use variables, substitutions or backticks/); // R15: an unquoted backslash
  }
});

test('confine on: R12 the false denies stay (git show HEAD@{1}, a here-document commit message)', () => {
  const p = withConfig({});
  denied(bash(p, 'git show HEAD@{1}'), /outside the project|is not on isolation\.commands/);
  denied(bash(p, 'git commit -m "$(cat <<EOF\nmsg\nEOF\n)"'), /may not use variables, substitutions or backticks/);
});

test('confine on: R14 the loaded default config denies rg --pre=./x.sh README.md', () => {
  const p = withConfig({});
  denied(bash(p, 'rg --pre=./x.sh README.md'), /^isolation\.subagents: "rg --pre=\.\/x\.sh README\.md" is not on isolation\.commands/);
  denied(bash(p, 'git grep -e x'), /is not on isolation\.commands/);
  denied(bash(p, 'sort -o x.txt y.txt'), /is not on isolation\.commands/);
  denied(bash(p, 'uniq a b'), /is not on isolation\.commands/);
  allowed(bash(p, 'hc send --help'));
});

test('confine on: R15 words are built the way the shell builds them', () => {
  const p = withConfig({});
  denied(bash(p, 'cat .""./.""./etc/passwd'), /outside the project/);
  denied(bash(p, "cat .''./.''./etc/passwd"), /outside the project/);
  denied(bash(p, 'cat ."."/."."/etc/passwd'), /outside the project/);
  denied(bash(p, 'cat .\\./.\\./etc/passwd'), /may not use variables, substitutions or backticks/);
  denied(bash(p, 'cat ""/etc/x'), /outside the project/);
  denied(bash(p, 'cat a"b"\'c\'/../../x'), /outside the project/);
  denied(bash(p, 'cat "a"b/../../x'), /outside the project/);
  denied(bash(p, "cat '..'/'..'/x"), /outside the project/);
  denied(bash(p, 'cat ."."/etc'), /outside the project|is not inside/);
  denied(ps(p, 'cat .""./.""./etc/passwd'), /outside the project/);
  allowed(bash(p, 'cat "docs/a b.md"'));
  allowed(bash(p, 'git commit -m "it\'s \\\\ ok"'));
  allowed(bash(p, "git commit -m 'it\\ ok'")); // a backslash inside single quotes is literal
  allowed(bash(p, 'git commit -m "say \\\\ twice"'));
  allowed(bash(p, 'cat a"b"\'c\'.txt'));
  if (WIN) {
    allowed(bash(p, `cat ${quote(path.join(p, 'a.md'))}`));
    allowed(bash(p, 'cat "docs\\x.md"')); // inside double quotes a lone backslash is literal
    denied(bash(p, 'cat docs\\x.md'), /may not use variables, substitutions or backticks/);
    allowed(ps(p, 'cat docs\\x.md')); // PowerShell: a backslash is literal everywhere
    allowed(ps(p, `cat "${path.join(p, 'a.md')}"`));
    denied(ps(p, 'cat ..\\..\\x'), /outside the project/);
  }
});

test('confine on: R16 every path word of a command is inside a writable root; the plugin directory is read by tools only', () => {
  const plugin = bareProject();
  fs.writeFileSync(path.join(plugin, 'README.md'), 'plugin');
  const p = withConfig({});
  const env = { CLAUDE_PLUGIN_ROOT: plugin };
  const r = /^isolation\.subagents: .+ is in the plugin directory, which a subagent may read but not change\.$/;
  denied(bash(p, `git diff --output=${quote(path.join(plugin, 'x.cjs'))}`, {}, env), r);
  denied(bash(p, `git diff --output=${quote(path.join(plugin, 'hooks', 'x.cjs'))}`, {}, env), r);
  denied(bash(p, `pdftotext a.pdf ${quote(path.join(plugin, 'x.txt'))}`, {}, env), r);
  denied(bash(p, `pdftoppm -png a.pdf ${quote(path.join(plugin, 'img'))}`, {}, env), r);
  denied(bash(p, `cat ${quote(path.join(plugin, 'README.md'))}`, {}, env), r);
  denied(bash(p, `cat a > ${quote(path.join(plugin, 'x.txt'))}`, {}, env), r);
  denied(ps(p, `git diff --output=${quote(path.join(plugin, 'x.cjs'))}`, {}, env), r);
  allowed(sub(p, 'Read', { file_path: path.join(plugin, 'README.md') }, {}, env));
  allowed(sub(p, 'Glob', { pattern: '*.md', path: plugin }, {}, env));
  allowed(sub(p, 'Grep', { pattern: 'plugin', path: plugin }, {}, env));
  denied(sub(p, 'Write', { file_path: path.join(plugin, 'x.txt'), content: 'x' }, {}, env), r);
  allowed(bash(p, 'pdftotext a.pdf a.txt', {}, env));
});

test('confine on: R17 typographic quotes and dashes, R18 provider-like words in PowerShell', () => {
  const p = withConfig({}, { checks: { fast: 'npm test' } });
  const t = (...codes) => String.fromCharCode(...codes);
  const x = /may not use variables, substitutions or backticks/;
  for (const code of [0x2018, 0x2019, 0x201a, 0x201b, 0x201c, 0x201d, 0x201e, 0x2013, 0x2014, 0x2015]) {
    const c = t(code);
    denied(ps(p, `git commit -m ${c}x${c}`), x, code.toString(16));
    denied(bash(p, `cat ${c}a${c}/x`), x, code.toString(16));
  }
  denied(ps(p, `cat .${t(0x2019)}${t(0x2019)}/.${t(0x2019)}${t(0x2019)}/etc/passwd`), x);
  denied(ps(p, `git log ${t(0x2013)}${t(0x2013)}output=C:\\Windows\\x`), x);
  allowed(ps(p, 'git commit -m "plain x"')); // the ASCII forms stay
  // R18: a word name:rest (a name of two characters or more, a non-blank after the colon) in a program other than git and hc
  for (const w of ['mydrive:x', 'Temp:\\x', 'http://x/y', 'a.b-c:d', 'ab:c']) {
    denied(ps(p, `cat ${w}`), /outside the project/, w);
    denied(ps(p, `cat -Path:${w}`), /outside the project/, w);
    denied(ps(p, `npm test ${w}`), /outside the project/, w);
  }
  allowed(ps(p, 'git show HEAD:src/a.js'));
  allowed(ps(p, 'git commit -m "fix: x"'));
  allowed(ps(p, 'git log --format=fix:x'));
  allowed(ps(p, 'hc send fix:x'));
  allowed(ps(p, 'git status; cat README.md')); // the program of each command is judged on its own
  denied(ps(p, 'git status; cat mydrive:x'), /outside the project/);
  denied(ps(p, 'git status | cat mydrive:x'), /outside the project/);
  denied(ps(p, 'git status\ncat mydrive:x'), /outside the project/);
  allowed(ps(p, 'cat fix: x')); // a blank after the colon: not a drive word
});

test('confine on: R19 a glob word in a shell command, R20 the fixed prefix of a Glob / Grep pattern', () => {
  const out = outsideDir();
  const p = withConfig({});
  fs.symlinkSync(out, path.join(p, 'link'), WIN ? 'junction' : 'dir');
  fs.mkdirSync(path.join(p, 'dir'));
  fs.mkdirSync(path.join(p, 'plain', 'deeper'), { recursive: true });
  fs.symlinkSync(out, path.join(p, 'plain', 'deeper', 'lnk'), WIN ? 'junction' : 'dir');
  fs.mkdirSync(path.join(p, 'clean'));
  fs.writeFileSync(path.join(p, 'clean', 'a.js'), 'x');
  // the three inputs of "Holes left" item 2 of round two, and the neighbours
  denied(bash(p, 'cat l*/f.txt'), /outside the project/);
  denied(bash(p, 'cat li[n]k/f.txt'), /outside the project/);
  denied(bash(p, 'cat l?nk/f.txt'), /outside the project/);
  denied(bash(p, 'cat plain/*/lnk'), /outside the project/); // a glob in a segment that is not the last
  denied(bash(p, 'cat plain/deeper/*'), /outside the project/); // the directory before the last segment holds a link
  denied(bash(p, 'cat *'), /outside the project/); // the root holds `link`
  denied(bash(p, 'cat *.md'), /outside the project/);
  denied(bash(p, 'cat nosuchdir/*.md'), /outside the project/); // a directory that cannot be read
  denied(bash(p, 'cat > l*.txt'), /outside the project/); // a redirect target is a glob word too
  denied(ps(p, 'cat l*/f.txt'), /outside the project/);
  allowed(bash(p, 'cat clean/*.js')); // the directory holds no link
  allowed(bash(p, 'git add clean/*.js'));
  denied(sub(p, 'Glob', { pattern: 'link/*' }), /is outside the project/);
  denied(sub(p, 'Glob', { pattern: 'link/**/*.txt' }), /is outside the project/);
  denied(sub(p, 'Glob', { pattern: 'link/*', path: p }), /is outside the project/);
  denied(sub(p, 'Grep', { pattern: 'x', glob: 'link/**' }), /is outside the project/);
  denied(sub(p, 'Grep', { pattern: 'x', glob: 'plain/deeper/lnk/*.js' }), /is outside the project/);
  denied(sub(p, 'Grep', { pattern: 'x', glob: 'deeper/lnk/*', path: path.join(p, 'plain') }), /is outside the project/);
  denied(sub(p, 'Glob', { pattern: 'lnk/*', path: path.join(p, 'plain', 'deeper') }), /is outside the project/);
  allowed(sub(p, 'Glob', { pattern: '*/f.txt' })); // no fixed prefix: stays allowed (see the report)
  allowed(sub(p, 'Glob', { pattern: 'clean/*.js' }));
  allowed(sub(p, 'Glob', { pattern: 'dir/**/*.md' }));
  allowed(sub(p, 'Grep', { pattern: 'x', glob: 'clean/*.{js,cjs}' }));
  allowed(sub(p, 'Grep', { pattern: 'x', glob: '*.js' }));
  // allowed words in a project without links
  const q = withConfig({});
  fs.mkdirSync(path.join(q, 'src'));
  fs.writeFileSync(path.join(q, 'src', 'a.js'), 'x');
  allowed(bash(q, 'ls *.md'));
  allowed(bash(q, 'cat src/*.js'));
  allowed(bash(q, 'git add src/*.js'));
  allowed(ps(q, 'git add src/*.js'));
  allowed(ps(q, 'git show HEAD:src/a.js'));
  allowed(ps(q, 'git commit -m "fix: x"'));
  if (WIN) allowed(ps(q, 'cat docs\\x.md'));
});

test('confine on: R13 found in the second hunt: Unicode line breaks and providers in PowerShell, drive-relative paths', () => {
  const p = withConfig({});
  denied(ps(p, `git status${String.fromCharCode(0x2028)}curl https://x`), /is not on isolation\.commands/);
  denied(ps(p, `git status${String.fromCharCode(0x2029)}curl https://x`), /is not on isolation\.commands/);
  denied(ps(p, 'git status\u0085curl https://x'), /is not on isolation\.commands/);
  for (const w of ['env:PATH', 'Env:\\GITHUB_TOKEN', 'env:', 'HKLM:\\SOFTWARE', 'Variable:x', 'cert:\\CurrentUser\\My', 'Microsoft.PowerShell.Core\\Registry::HKEY_LOCAL_MACHINE']) {
    denied(ps(p, `cat ${w}`), /outside the project/, w);
  }
  allowed(ps(p, 'git show HEAD:README.md'));
  allowed(ps(p, 'git commit -m "env: a note"'));
  if (WIN) {
    denied(bash(p, 'cat c:f.txt'), /outside the project/);
    denied(bash(p, 'cat C:'), /outside the project/);
    denied(sub(p, 'Read', { file_path: 'c:f.txt' }), /outside the project/);
    denied(bash(p, 'git commit -m "a: b"'), /outside the project/); // known false deny: a one-letter word before a colon is a drive
    allowed(bash(p, 'git commit -m "ab: c"'));
  }
});
