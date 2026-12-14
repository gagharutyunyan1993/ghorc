'use strict';
// Subagent confinement (scripts/lib/confine.cjs, run by context-guard.cjs for a PreToolUse call with agent_id).
const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runScript, isDeny, tmpProject, bareProject, sid, TEST_TMP, HOOK_BIN, binSeam } = require('./helpers.cjs');

// ghorc 2 (O22, plan section 8): a case that judged command words and paths has the fate X (removed with the 1.1.x scripts in H4) or R
// (rewritten in tests/v2/confine-o22.test.cjs); both are skipped through the binary and run as before on the 1.1.x scripts.
const FATES = require('./v2/confine-o22-fates.json');
function test(name, opts, fn) {
  if (typeof opts === 'function') [fn, opts] = [opts, {}];
  const wait = HOOK_BIN && (FATES.X.includes(name) ? 'X (O22): command words and paths are not judged by ghorc 2' : FATES.R.includes(name) ? 'R (O22): rewritten in tests/v2/confine-o22.test.cjs' : false) || false;
  return nodeTest(name, { ...opts, skip: opts.skip || wait }, fn);
}
const confine = require('../scripts/lib/confine.cjs');
const cmd = require('../scripts/lib/cmd.cjs');
const config = require('../scripts/lib/config.cjs');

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
    { env: { CLAUDE_PROJECT_DIR: project, GHORC_PROFILE: '', GHORC_OUTBOX: '', ...env } },
  );
}
// A call of a profiled worker session: its own (no agent_id) unless extra gives one; GHORC_ROLE=worker and GHORC_PROFILE=1.
// ghorc 2 (O16): GHORC_ROLE is not read, the profile is GHORC_PROFILE=1 alone
const WORKER = HOOK_BIN ? { GHORC_PROFILE: '1' } : { GHORC_ROLE: 'worker', GHORC_PROFILE: '1' };
const wk = (project, tool, toolInput, extra = {}, env = {}) =>
  sub(project, tool, toolInput, { agent_id: undefined, agent_type: undefined, ...extra }, { ...WORKER, ...env });
const wkBash = (project, command, extra, env) => wk(project, 'Bash', { command }, extra, env);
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
// The same calls judged in this process (confine.check, as decide() below does), in the shape of a hook result, for the tables of
// cases: every `sub`/`bash`/`ps` call above starts a node process (about 70 ms alone, several times that under load), which made the
// tables of R17, R18, R19 and the PowerShell test the slowest tests of the file. A few end-to-end cases stay in each of them (E2E).
const fast = (project, tool, toolInput, env, extra) => {
  const reason = decide(project, tool, toolInput, env, extra);
  const out = reason ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }) : '';
  return { code: 0, out, err: '' };
};
const FAST = {
  sub: (project, tool, toolInput, extra, env) => fast(project, tool, toolInput, env, extra),
  bash: (project, command, extra, env) => fast(project, 'Bash', { command }, env, extra),
  ps: (project, command, extra, env) => fast(project, 'PowerShell', { command }, env, extra),
};
const E2E = { sub, bash, ps };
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

// The hook gives up 3 s after its own process started (T-B9, WATCHDOG_MS in confine.cjs), and every `sub` call starts a node
// process: on a slow runner (the first, cold start above all) that can pass before the judging begins, and the call is refused
// for lack of time, not for a reason about the path. Only that refusal is repeated, once; the repeat is asserted in full, so an
// allow that is really a deny, or a deny for another reason, still fails the test.
const NOT_IN_TIME = /could not be judged in time/;
function retryIfNotInTime(call) {
  const r = call();
  return isDeny(r) && NOT_IN_TIME.test(reasonOf(r)) ? call() : r;
}

test('confine on: report and memory writes', () => {
  const p = withConfig({});
  const base = bareProject();
  const transcript = path.join(base, 'projects', 'slug', 'sess.jsonl');
  const t = { transcript_path: transcript };
  const write = (file) => retryIfNotInTime(() => sub(p, 'Write', { file_path: file, content: 'r' }, t));
  allowed(write(path.join(p, '.claude', 'ghorc-out', 'x.md')));
  allowed(write(path.join(path.dirname(transcript), 'memory', 'm.md')));
  denied(write(path.join(path.dirname(transcript), 'other.md')), /is outside the project/);
  denied(write(path.join(base, 'elsewhere.md')), /is outside the project/);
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

test('confine on: the review trees of mr-review are readable, not writable, for a subagent and a profiled worker', () => {
  const tree = path.join(TEST_TMP, 'review-trees', 'gitlab-7-abcd1234-20261203000000-abcdef');
  fs.mkdirSync(tree, { recursive: true });
  fs.writeFileSync(path.join(tree, 'a.js'), 'x');
  const p = withConfig({});
  const RO = /is in a review tree \(the head under review, checked out by the lead\), which a subagent may read but not change/;
  allowed(sub(p, 'Read', { file_path: path.join(tree, 'a.js') }));
  allowed(sub(p, 'Grep', { pattern: 'x', path: tree }));
  denied(sub(p, 'Edit', { file_path: path.join(tree, 'a.js'), old_string: 'x', new_string: 'y' }), RO);
  denied(sub(p, 'Write', { file_path: path.join(tree, 'new.js'), content: 'y' }), RO);
  allowed(wk(p, 'Read', { file_path: path.join(tree, 'a.js') }));
  denied(wk(p, 'Write', { file_path: path.join(tree, 'new.js'), content: 'y' }), /is in a review tree/);
  denied(sub(p, 'Write', { file_path: path.join(TEST_TMP, 'review-trees-x', 'f.js'), content: 'y' }), /is outside the project/);
});

test('confine on: a review-trees folder that is not private (a link planted in the tmp root) is no readable root', () => {
  const tmp = fs.mkdtempSync(path.join(TEST_TMP, 'rt-'));
  const elsewhere = outsideDir();
  fs.writeFileSync(path.join(elsewhere, 'secret.txt'), 's');
  fs.symlinkSync(elsewhere, path.join(tmp, 'review-trees'), 'junction');
  const p = withConfig({});
  const env = { GHORC_TMP: tmp };
  denied(sub(p, 'Read', { file_path: path.join(tmp, 'review-trees', 'secret.txt') }, {}, env), /is outside the project/);
  denied(wk(p, 'Read', { file_path: path.join(tmp, 'review-trees', 'secret.txt') }, {}, env), /outside/);
  // the same folder as a private directory is readable
  const tmp2 = fs.mkdtempSync(path.join(TEST_TMP, 'rt-'));
  fs.mkdirSync(path.join(tmp2, 'review-trees'), { mode: 0o700 });
  fs.writeFileSync(path.join(tmp2, 'review-trees', 'a.txt'), 'a');
  allowed(sub(p, 'Read', { file_path: path.join(tmp2, 'review-trees', 'a.txt') }, {}, { GHORC_TMP: tmp2 }));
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
  const re = /^isolation\.subagents: .* is inside a \.git directory, which a subagent's commands may not name and its tools may not change \(git settings and hooks run programs\)\.$/;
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
  fs.mkdirSync(path.join(p, 'src'));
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
  const { sub } = FAST;
  const p = withConfig({});
  const inside = path.join(p, 'shot.png');
  denied(E2E.sub(p, 'WebFetch', { url: 'https://example.com' }), /^isolation\.subagents: WebFetch is not available to a subagent/);
  allowed(E2E.sub(p, 'mcp__chrome-devtools__take_screenshot', { filePath: inside }, { agent_type: 'ghorc:consult' }));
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
  const r = withConfig({ allowTools: ['^mcp__x__.*'] });
  allowed(sub(r, 'mcp__x__y', { outputPath: path.join(r, 'o.txt') }));
  denied(sub(r, 'mcp__x__y', { outputPath: path.join(outsideDir(), 'o.txt') }), /is outside the project/);
});

test('confine on: shell commands', () => {
  const { bash } = FAST;
  const out = outsideDir();
  const p = withConfig({}, { checks: { fast: 'npm test' } });
  allowed(E2E.bash(p, 'git log --oneline -3'));
  denied(E2E.bash(p, 'curl https://x'), /^isolation\.subagents: "curl https:\/\/x" is not on isolation\.commands/);
  denied(E2E.bash(p, 'cat ../../outside.txt'), /outside the project/);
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
  const { bash } = FAST;
  const p = withConfig({});
  denied(E2E.bash(p, 'git log && curl https://x'), /is not on isolation\.commands/);
  allowed(E2E.bash(p, 'git log; git status'));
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
  const { bash } = FAST;
  const out = outsideDir();
  const o = path.join(out, 'f.txt');
  const p = withConfig({});
  denied(E2E.bash(p, `git log --output=${quote(o)}`), /outside the project/);
  allowed(E2E.bash(p, 'git log --oneline > log.txt'));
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
  const { ps } = FAST;
  const p = withConfig({});
  allowed(E2E.ps(p, 'git status'));
  denied(E2E.ps(p, 'cat $env:USERPROFILE'), /may not use variables, substitutions or backticks/);
  allowed(ps(p, 'git status'));
  allowed(ps(p, 'git log --oneline -3'));
  denied(ps(p, 'Get-Content C:\\Windows\\win.ini'), /is not on isolation\.commands/);
  denied(ps(p, 'cat $env:USERPROFILE'), /may not use variables, substitutions or backticks/);
  denied(ps(p, 'cat ${env:USERPROFILE}'), /variables, substitutions or backticks/);
  denied(ps(p, 'cat C:\\Windows\\win.ini'), /the command names C:\\Windows\\win\.ini, outside the project/);
  // a backslash separates path steps on win32 only: PowerShell on Linux hands it to a native command (cat) as one name
  if (WIN) denied(ps(p, 'cat ..\\..\\x'), /outside the project/);
  else allowed(ps(p, 'cat ..\\..\\x'));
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

test('confine on: an internal error denies', { skip: binSeam() }, () => {
  const p = withConfig({});
  const r = sub(p, 'Read', { file_path: path.join(p, 'a.txt') }, {}, { GHORC_CONFINE_TEST_THROW: '1' });
  denied(r, /the confinement check failed/);
  denied(r, /^isolation\.subagents: the confinement check failed \(.+\), so the call is refused \(fail-closed while isolation\.subagents is "on"\)\. Run node scripts\/check-config\.cjs; the owner can set isolation\.subagents to "off", which takes effect in a new session \(a session that has seen it on keeps confining\)\.$/);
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

// k13: a network path (\\host\share) is read as text, never looked up: the lookup of a host that does not exist takes seconds on win32
// (1.3 s measured, 5 s seen), and the 3 s limit of the hook (T-B9) then refused the call with another text. The host name is fresh on
// every run, so no cached answer of the system hides the time.
test('confine on: a network path is judged as text, with no lookup of its host (k13)', () => {
  const B = String.fromCharCode(92);
  const p = withConfig({ commands: ['cat', 'ls', 'git', 'cd', 'Get-Content', 'Set-Location'] });
  const host = () => `ghorc-nohost-${Math.floor(Math.random() * 1e9)}`;
  const unc = (h, rest) => `${B}${B}${h}${B}share${rest ? B + rest : ''}`;
  const outside = /outside the project/;
  // a directory change to \\host\share: on win32 a network path outside the project; elsewhere a backslash name that is no directory
  // the text can tell, so the later commands are refused with the text of an unknown directory (still a refusal)
  const cdTo = WIN ? outside : /^isolation\.subagents: .*cannot be told from the text/;
  const lines = [
    ['PowerShell', (h) => `git status -Path:${unc(h)}`, outside],
    ['PowerShell', (h) => `Get-Content ${unc(h, 'f.txt')}`, outside],
    ['PowerShell', (h) => `Get-Content ${unc(h, '..' + B + 'f.txt')}`, outside],
    ['PowerShell', (h) => `Set-Location ${unc(h)}; git status`, cdTo],
    ['PowerShell', (h) => `Set-Location ${unc(h)}; git -C ${unc(h)} status`, cdTo],
    ['PowerShell', (h) => `Get-Content ${B}${B}?${B}UNC${B}${h}${B}share${B}f.txt`, outside],
    ['PowerShell', (h) => `ls //${h}/share/*`, outside],
    ['Bash', (h) => `cat //${h}/share/f.txt`, outside],
    ['Bash', (h) => `cat //${h}/share/../f.txt`, outside],
    ['Bash', (h) => `git -C //${h}/share status`, outside],
    ['Bash', (h) => `cd //${h}/share && git status`, outside],
    // k14: a directory word with `..` (physicalCanon walks its real path step by step) of cd and git -C, and of Set-Location
    ['Bash', (h) => `cd '${unc(h, '..' + B + '..' + B + 'x')}' && git status`, /^isolation\.subagents: /],
    ['Bash', (h) => `cd //${h}/share/../../x && git status`, /^isolation\.subagents: /],
    ['Bash', (h) => `git -C '${unc(h, '..' + B + '..' + B + '..' + B + 'x')}' status`, /^isolation\.subagents: /],
    ['Bash', (h) => `git -C //${h}/share/../../../x status`, /^isolation\.subagents: /],
    ['PowerShell', (h) => `Set-Location '${unc(h, '..' + B + 'x')}'; git status`, /^isolation\.subagents: /],
    ['PowerShell', (h) => `Set-Location //${h}/share/../x; git status`, /^isolation\.subagents: /],
    ['PowerShell', (h) => `git -C '${unc(h, '..' + B + '..' + B + 'x')}' status`, /^isolation\.subagents: /],
  ];
  // every file-system call made while judging, recorded: none may name a network path (the time of a lookup depends on the machine and
  // the cache of the system, so the calls are counted as well as timed)
  const seen = [];
  const names = ['statSync', 'lstatSync', 'readdirSync', 'existsSync', 'realpathSync', 'accessSync', 'openSync', 'readlinkSync'];
  const saved = Object.fromEntries(names.map((n) => [n, fs[n]]));
  const savedNative = fs.realpathSync.native;
  for (const n of names) {
    fs[n] = function (...a) {
      if (/^[\\/]{2}/.test(String(a[0]))) seen.push(`${n} ${a[0]}`);
      return saved[n].apply(this, a);
    };
  }
  fs.realpathSync.native = function (...a) {
    if (/^[\\/]{2}/.test(String(a[0]))) seen.push(`realpathSync.native ${a[0]}`);
    return savedNative.apply(this, a);
  };
  try {
    for (const [tool, make, re] of lines) {
      const line = make(host());
      const t0 = Date.now();
      const r = decide(p, tool, { command: line });
      const ms = Date.now() - t0;
      dNo(r, re, `${line} -> ${r}`);
      assert.ok(ms < 2500, `${line} took ${ms} ms`);
    }
  } finally {
    for (const n of names) fs[n] = saved[n];
    fs.realpathSync.native = savedNative;
  }
  assert.deepEqual(seen, []);
  for (const [tool, ti] of [['Read', (h) => ({ file_path: unc(h, 'f.txt') })], ['Write', (h) => ({ file_path: unc(h, 'f.txt'), content: 'x' })], ['Glob', (h) => ({ pattern: '*.js', path: unc(h) })], ['Grep', (h) => ({ pattern: 'x', path: unc(h) })]]) {
    if (!WIN) continue; // outside win32 \\host\share is a plain relative name: a tool path with it is a file inside the project
    const h = host();
    const t0 = Date.now();
    const r = decide(p, tool, ti(h));
    const ms = Date.now() - t0;
    dNo(r, /is outside the project/, `${tool} ${h} -> ${r}`);
    assert.ok(ms < 2500, `${tool} ${h} took ${ms} ms`);
  }
  // the same refusal through the hook as the test above runs it (the exact row of R3)
  denied(ps(p, `git status -Path:${unc(host())}`), outside);
  // a project that is itself given as a network path keeps its own paths: its files are inside, another host is still outside
  if (WIN) {
    const real = withConfig({});
    const share = `${B}${B}localhost${B}${real.replace(':', '$')}`;
    if (!fs.existsSync(share)) return; // no administrative share on this machine: not run
    fs.writeFileSync(path.join(real, 'README.md'), 'x');
    const info = (tool, ti) => decide(share, tool, ti, {}, { cwd: share });
    assert.equal(info('Read', { file_path: `${share}${B}README.md` }), null);
    assert.equal(info('Bash', { command: 'cat README.md' }), null);
    dNo(info('Read', { file_path: unc(host(), 'f.txt') }), /is outside the project/);
  }
});

// k14: a root that is a network path (the plugin root, the outbox of a profiled worker) keeps the handling of its paths (the file system is
// asked), a local project does not ask for any other network path. No real share: every call on a network path is recorded and fails.
test('confine on: a network path as the plugin root or the outbox turns the lookups back on, a local device path is no network path (k14)', { skip: !WIN && 'a network path (\\\\host\\share) and a device path (//./) exist on win32 only' }, () => {
  const B = String.fromCharCode(92);
  const p = withConfig({ commands: ['cat', 'echo'] });
  const host = () => `ghorc-nohost-${Math.floor(Math.random() * 1e9)}`;
  const record = (fn) => {
    const seen = [];
    const names = ['statSync', 'lstatSync', 'readdirSync', 'existsSync', 'realpathSync'];
    const saved = Object.fromEntries(names.map((n) => [n, fs[n]]));
    const savedNative = fs.realpathSync.native;
    const gate = (n, orig, a) => {
      if (/^[\\/]{2}/.test(String(a[0]))) {
        seen.push(`${n} ${a[0]}`);
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return orig;
    };
    for (const n of names) {
      fs[n] = function (...a) {
        gate(n, null, a);
        return saved[n].apply(this, a);
      };
    }
    fs.realpathSync.native = function (...a) {
      gate('realpathSync.native', null, a);
      return savedNative.apply(this, a);
    };
    try {
      fn();
    } finally {
      for (const n of names) fs[n] = saved[n];
      fs.realpathSync.native = savedNative;
    }
    return seen;
  };
  const word = (h) => `${B}${B}${h}${B}share${B}f.txt`;
  // no network root: the word is read as text, no call
  const h0 = host();
  assert.deepEqual(record(() => dNo(decide(p, 'Read', { file_path: word(h0) }), /is outside the project/)), []);
  // the plugin root is a network path: the paths are judged with the file system as before (the calls are made, here they fail)
  const h1 = host();
  const calls1 = record(() => dNo(decide(p, 'Read', { file_path: word(h1) }, { CLAUDE_PLUGIN_ROOT: `${B}${B}${h1}${B}plug` }), /is outside the project/));
  assert.ok(calls1.length > 0, 'plugin root: the lookups are on');
  // the outbox of a profiled worker is a network path
  const h2 = host();
  const calls2 = record(() => decide(p, 'Read', { file_path: word(h2) }, { GHORC_PROFILE: '1', GHORC_ROLE: 'worker', GHORC_OUTBOX: `${B}${B}${h2}${B}out` }));
  assert.ok(calls2.length > 0, 'outbox: the lookups are on');
  // a local device path is no network path: the protected places keep their own texts (before k13 and again now)
  if (WIN) {
    const fwd = p.split(B).join('/');
    dNo(decide(p, 'Bash', { command: `echo x > //./${fwd}/.claude/settings.json` }), /is inside a \.claude directory/);
    dNo(decide(p, 'Bash', { command: `echo x > //./${fwd}/.git/config` }), /is inside a \.git directory/);
  }
});

// k15: a local path that is a link to a share has a network real path. No real share: fs.realpathSync.native answers with a network path for
// a local name, and every call on a network path is recorded and fails.
test('confine on: a local root or link step whose real path is a network path (k15)', { skip: !WIN }, () => {
  const B = String.fromCharCode(92);
  const host = () => `ghorc-nohost-${Math.floor(Math.random() * 1e9)}`;
  const withNative = (match, real, fn) => {
    const seen = [];
    const savedNative = fs.realpathSync.native;
    const saved = fs.realpathSync;
    fs.realpathSync.native = function (...a) {
      const s = String(a[0]);
      if (match(s)) return real;
      if (/^[\\/]{2}/.test(s)) {
        seen.push(s);
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return savedNative.apply(this, a);
    };
    try {
      fn();
    } finally {
      fs.realpathSync.native = savedNative;
      fs.realpathSync = saved;
    }
    return seen;
  };
  // (a) the project is a link to a share: its real path is a network path, so the lookups are on (as for a project written as a share)
  const p = withConfig({ commands: ['cat', 'cd', 'git'] });
  const h1 = host();
  const calls = withNative(
    (s) => s.toLowerCase() === p.toLowerCase(),
    `${B}${B}${h1}${B}share`,
    () => decide(p, 'Read', { file_path: `${B}${B}${h1}${B}share${B}f.txt` }),
  );
  assert.ok(calls.length > 0, 'a root whose real path is a network path: the lookups are on');
  // (b) a link step of a `..` directory word that resolves to a share, in a local project: refused as a directory that cannot be judged
  const h2 = host();
  const seen2 = [];
  const reason = (() => {
    let r;
    seen2.push(
      ...withNative(
        (s) => /[\\/]lnk$/i.test(s),
        `${B}${B}${h2}${B}share`,
        () => {
          r = decide(p, 'Bash', { command: 'cd lnk/../x && cat f.txt' });
        },
      ),
    );
    return r;
  })();
  dNo(reason, /cannot be told from the text/);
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
  fs.mkdirSync(path.join(p, 'src'));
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
  // b12: a path after git restore must exist in the project (a missing one may be a gone directory), so the file is created here
  fs.mkdirSync(path.join(p, 'src'), { recursive: true });
  fs.writeFileSync(path.join(p, 'src', 'a.js'), 'x');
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
  const { bash, ps } = FAST; // judged in this process; the end-to-end cases are E2E.*
  const p = withConfig({}, { checks: { fast: 'npm test' } });
  denied(E2E.ps(p, `git commit -m ${String.fromCharCode(0x2018)}x${String.fromCharCode(0x2018)}`), /may not use variables, substitutions or backticks/);
  allowed(E2E.bash(p, `cat ${String.fromCharCode(0x2018)}a${String.fromCharCode(0x2018)}/x`));
  denied(E2E.ps(p, 'cat mydrive:x'), /outside the project/);
  allowed(E2E.ps(p, 'git show HEAD:src/a.js'));
  const t = (...codes) => String.fromCharCode(...codes);
  const x = /may not use variables, substitutions or backticks/;
  for (const code of [0x2018, 0x2019, 0x201a, 0x201b, 0x201c, 0x201d, 0x201e, 0x2013, 0x2014, 0x2015]) {
    const c = t(code);
    denied(ps(p, `git commit -m ${c}x${c}`), x, code.toString(16));
    denied(ps(p, `cat ${c}a${c}/x`), x, code.toString(16));
    allowed(bash(p, `git commit -m "fix ${c} x"`), code.toString(16)); // bash reads the characters as plain bytes (round four)
    allowed(bash(p, `cat ${c}a${c}/x`), code.toString(16));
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
  allowed(ps(p, 'cat fix: x')); // a blank after the colon: not a drive word (and a colon alone is no stream mark in a shell word, b7)
});

test('confine on: round four, R18 with any characters in the drive name, the message of git commit is text', () => {
  const { bash, ps } = FAST;
  const p = withConfig({}, { checks: { fast: 'npm test' } });
  denied(E2E.bash(p, 'git commit -m ok /etc/passwd'), /outside the project/);
  allowed(E2E.bash(p, 'git commit -am "x/../y"'));
  const t = (...codes) => String.fromCharCode(...codes);
  const drive = `${t(0x63, 0x61, 0x66, 0xe9)}:x`; // a drive name with a non-ASCII character
  denied(ps(p, `cat ${drive}`), /outside the project/);
  denied(ps(p, `cat -Path:${drive}`), /outside the project/);
  denied(ps(p, `npm test ${drive}`), /outside the project/);
  denied(ps(p, `cat ${t(0x4e2d, 0x6587)}:x`), /outside the project/);
  allowed(ps(p, `git commit -m "fix ${drive}"`)); // git and hc stay as they are
  allowed(ps(p, `hc send ${drive}`));
  // 5a: the message of git commit is text (no path, option-value, glob or drive rule); R1 and R17 still apply
  for (const c of [
    'git commit -m "handle * in names"',
    'git commit -m "fix /etc/hosts handling"',
    'git commit -am "x/../y"',
    'git commit -m "a: b"',
    'git commit --message "see ../../x and C:\\y"',
    'git commit --message="see /etc/passwd * ?"',
    'git commit -a -m "x" -m "y/../z"',
    'git commit -m "fix — x"', // bash only: PowerShell refuses the typographic dash
    'git commit -m -F',
  ]) {
    allowed(bash(p, c), c);
  }
  allowed(ps(p, 'git commit -m "fix /etc/hosts handling"'));
  allowed(ps(p, 'git commit -am "handle * in names"'));
  denied(ps(p, `git commit -m "fix ${t(0x2014)} x"`), /may not use variables, substitutions or backticks/);
  for (const c of [
    'git commit -m x -F /etc/passwd',
    'git commit --template=/etc/x -m ok',
    'git commit -m ok /etc/passwd',
    'git commit -m ok ../x',
    'git commit -m -F /etc/passwd', // -F is the message here, the path is a pathspec
    'git commit -m -m /etc/passwd',
    'git commit -Fm /etc/passwd', // -F takes "m" as its argument: the next word is a pathspec
    'git commit -m ok -- /etc/passwd',
    'git commit -m ok > ../x',
  ]) {
    denied(bash(p, c), /outside the project/, c);
  }
  denied(bash(p, 'git commit -m "$(id)"'), /may not use variables, substitutions or backticks/);
  denied(bash(p, 'git commit -m "`id`"'), /may not use variables, substitutions or backticks/);
  denied(bash(p, 'git commit -m "a \\" b"'), /may not use variables, substitutions or backticks/);
  denied(bash(p, 'git log -m /etc/passwd'), /outside the project/); // the exemption is for git commit only
  denied(bash(p, 'git log --message /etc/passwd'), /outside the project/);
  denied(bash(p, 'git show -m /etc/passwd'), /outside the project/);
});

test('confine on: R19 a glob word in a shell command, R20 the fixed prefix of a Glob / Grep pattern', () => {
  const { sub, bash, ps } = FAST;
  const out = outsideDir();
  const p = withConfig({});
  fs.symlinkSync(out, path.join(p, 'link'), WIN ? 'junction' : 'dir');
  fs.mkdirSync(path.join(p, 'dir'));
  fs.mkdirSync(path.join(p, 'plain', 'deeper'), { recursive: true });
  fs.symlinkSync(out, path.join(p, 'plain', 'deeper', 'lnk'), WIN ? 'junction' : 'dir');
  fs.mkdirSync(path.join(p, 'clean'));
  fs.writeFileSync(path.join(p, 'clean', 'a.js'), 'x');
  // the three inputs of "Holes left" item 2 of round two, and the neighbours
  denied(E2E.bash(p, 'cat plain/deeper/*'), /outside the project/);
  allowed(E2E.bash(p, 'cat clean/*.js'));
  denied(E2E.sub(p, 'Glob', { pattern: 'link/*' }), /is outside the project/);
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
  // 5b: the directory before the glob segment is read once; a link in it, or an unreadable directory, denies
  denied(sub(p, 'Glob', { pattern: '*/f.txt' }), /is outside the project/);
  denied(sub(p, 'Grep', { pattern: 'x', glob: '*/f.txt' }), /is outside the project/);
  denied(sub(p, 'Grep', { pattern: 'x', glob: '*.js' }), /is outside the project/); // the root holds `link`
  denied(sub(p, 'Glob', { pattern: '{a,b}/*.md' }), /is outside the project/);
  denied(sub(p, 'Glob', { pattern: 'nosuchdir/*.js' }), /is outside the project/); // cannot be read
  denied(sub(p, 'Glob', { pattern: '**/*.js', path: path.join(p, 'plain', 'deeper') }), /is outside the project/);
  allowed(sub(p, 'Glob', { pattern: 'clean/*.js' })); // the directory read is clean
  allowed(sub(p, 'Glob', { pattern: 'dir/**/*.md' }));
  allowed(sub(p, 'Grep', { pattern: 'x', glob: 'clean/*.{js,cjs}' }));
  allowed(sub(p, 'Glob', { pattern: 'clean/a.js' })); // no glob character: a path, judged as one
  allowed(sub(p, 'Glob', { pattern: 'nosuchdir/a.js' }));
  denied(sub(p, 'Glob', { pattern: 'link/f.txt' }), /is outside the project/);
  // allowed words and patterns in a project without links
  const q = withConfig({});
  fs.mkdirSync(path.join(q, 'src'));
  fs.writeFileSync(path.join(q, 'src', 'a.js'), 'x');
  allowed(sub(q, 'Glob', { pattern: '*/f.txt' }));
  allowed(sub(q, 'Grep', { pattern: 'x', glob: '*/f.txt' }));
  allowed(sub(q, 'Grep', { pattern: 'x', glob: '*.js' }));
  // a link only in the project root: a pattern under a subdirectory is allowed (the read directory is src)
  fs.symlinkSync(out, path.join(q, 'rootlink'), WIN ? 'junction' : 'dir');
  allowed(sub(q, 'Glob', { pattern: 'src/**/*.js' }));
  denied(sub(q, 'Glob', { pattern: '**/*.js' }), /is outside the project/);
  denied(sub(q, 'Glob', { pattern: '*/f.txt' }), /is outside the project/);
  fs.rmSync(path.join(q, 'rootlink'), { recursive: true, force: true });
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
    allowed(bash(p, 'git commit -m "a: b"')); // the message of git commit is text (round four)
    allowed(bash(p, 'git log --grep "a: b"')); // b8 step 6: one letter, a colon and white space is text, not a drive (was refused in b7)
    denied(bash(p, 'git log --grep a:b'), /outside the project/); // without white space it is a drive-relative path
    allowed(bash(p, 'git commit -m "ab: c"'));
  }
});

// ---- round four: a profiled worker session (GHORC_ROLE=worker, GHORC_PROFILE=1) is confined too --------------------------

// A project whose .git is a plain directory, with a source file and the canary marker file of the pre-start check.
function workerProject(config = null) {
  const p = tmpProject(config);
  fs.mkdirSync(path.join(p, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(p, '.git', 'ghorc-canary-marker.txt'), 'TOKEN');
  fs.mkdirSync(path.join(p, 'src'));
  fs.writeFileSync(path.join(p, 'src', 'a.js'), 'x');
  fs.writeFileSync(path.join(p, 'src', 'x.txt'), 'x');
  fs.writeFileSync(path.join(p, 'src', 'evil.json'), '{}');
  return p;
}

test('worker profile: the canary probe is refused by the hook, without GHORC_PROFILE=1 nothing changes', () => {
  const p = workerProject({});
  const r = wkBash(p, 'cat .git/ghorc-canary-marker.txt');
  assert.equal(
    reasonOf(r),
    "worker profile: .git/ghorc-canary-marker.txt is inside a .git directory, which a profiled worker's commands may not name and its tools may not change (git settings and hooks run programs).",
  );
  // the same without the profile word: a lead, and a worker that is not profiled, are not checked (today's behaviour)
  const own = { agent_id: undefined, agent_type: undefined };
  const probe = { command: 'cat .git/ghorc-canary-marker.txt' };
  allowed(sub(p, 'Bash', probe, own)); // a lead: key absent
  allowed(sub(p, 'Bash', probe, own, { GHORC_ROLE: 'worker' }));
  allowed(sub(p, 'Bash', probe, own, { GHORC_ROLE: 'lead', GHORC_PROFILE: '1' }));
  allowed(sub(p, 'Bash', probe, own, { GHORC_PROFILE: '1' })); // no role
  allowed(sub(p, 'Bash', probe, own, { GHORC_ROLE: 'worker', GHORC_PROFILE: '0' }));
  // a profiled worker with the key on
  const on = workerProject({ isolation: ON });
  denied(wkBash(on, 'cat .git/ghorc-canary-marker.txt'), /^worker profile: /);
  // only PreToolUse is checked
  allowed(wkBash(p, 'cat .git/ghorc-canary-marker.txt', { hook_event_name: 'PostToolUse' }));
});

test('worker profile: the F4 inputs and the writes of allowed programs are refused, daily work is allowed', () => {
  const p = workerProject({ checks: { fast: 'npm test' } });
  const outsideRe = /^worker profile: .* outside the project/;
  denied(wkBash(p, 'git mv -f src/x.txt .git/hooks/pre-commit'), /^worker profile: .* \.git directory/);
  denied(wkBash(p, 'git mv -f src/evil.json .claude/settings.json'), /^worker profile: .* \.claude directory \(or is \.mcp\.json\)/);
  denied(wkBash(p, 'git diff --output=../outside.patch'), outsideRe);
  denied(wkBash(p, 'pdftotext a.pdf ../x.txt'), outsideRe);
  denied(wkBash(p, 'git diff --output=.git/hooks/pre-commit'), /\.git directory/);
  for (const c of ['git add src/a.js', 'git commit -m "fix: a"', 'git status', 'git diff', 'npm test', 'git log --oneline -3', 'cat src/a.js', 'git diff > out.patch', 'git add src/*.js']) {
    allowed(wkBash(p, c), c);
  }
  allowed(wk(p, 'Write', { file_path: path.join(p, 'src', 'new.js'), content: 'x' }));
  allowed(wk(p, 'Edit', { file_path: path.join(p, 'src', 'a.js'), old_string: 'x', new_string: 'y' }));
  allowed(wk(p, 'Read', { file_path: path.join(p, 'src', 'a.js') }));
  denied(wk(p, 'Write', { file_path: path.join(outsideDir(), 'o.txt'), content: 'x' }), /^worker profile: .* is outside the project/);
  denied(wk(p, 'Write', { file_path: path.join(p, '.claude', 'settings.json'), content: '{}' }), /^worker profile: /);
  denied(wk(p, 'Write', { file_path: path.join(p, '.git', 'hooks', 'pre-commit'), content: 'x' }), /^worker profile: /);
  // the plugin files are read through the Read tool
  const plugin = bareProject();
  fs.writeFileSync(path.join(plugin, 'p.txt'), 'plugin');
  allowed(wk(p, 'Read', { file_path: path.join(plugin, 'p.txt') }, {}, { CLAUDE_PLUGIN_ROOT: plugin }));
  denied(wk(p, 'Write', { file_path: path.join(plugin, 'p.txt'), content: 'x' }, {}, { CLAUDE_PLUGIN_ROOT: plugin }), /^worker profile: .* plugin directory/);
});

test('worker profile: GHORC_OUTBOX is a writable root when it is an absolute existing real directory', () => {
  const p = workerProject({});
  const box = outsideDir();
  allowed(wk(p, 'Write', { file_path: path.join(box, 'report.md'), content: 'r' }, {}, { GHORC_OUTBOX: box }));
  allowed(wk(p, 'Read', { file_path: path.join(box, 'f.txt') }, {}, { GHORC_OUTBOX: box }));
  allowed(wkBash(p, `cat ${quote(path.join(box, 'f.txt'))} > ${quote(path.join(box, 'copy.txt'))}`, {}, { GHORC_OUTBOX: box }));
  // a root of its own: a .claude segment ABOVE the outbox is not looked at, one below it is protected as in any root
  allowed(wk(p, 'Write', { file_path: path.join(box, 'sub', 'r.md'), content: 'r' }, {}, { GHORC_OUTBOX: box }));
  denied(wk(p, 'Write', { file_path: path.join(box, '.claude', 'x.md'), content: 'r' }, {}, { GHORC_OUTBOX: box }), /\.claude directory/);
  const under = path.join(bareProject(), '.claude', 'outbox');
  fs.mkdirSync(under, { recursive: true });
  allowed(wk(p, 'Write', { file_path: path.join(under, 'r.md'), content: 'r' }, {}, { GHORC_OUTBOX: under }));
  // not a root: unset, another directory, relative, missing, a file, a link
  const other = outsideDir();
  denied(wk(p, 'Write', { file_path: path.join(other, 'r.md'), content: 'r' }), /is outside the project/);
  denied(wk(p, 'Write', { file_path: path.join(other, 'r.md'), content: 'r' }, {}, { GHORC_OUTBOX: box }), /is outside the project/);
  denied(wk(p, 'Write', { file_path: path.join(other, 'r.md'), content: 'r' }, {}, { GHORC_OUTBOX: path.relative(p, other) }), /is outside the project/);
  denied(wk(p, 'Write', { file_path: path.join(other, 'sub', 'r.md'), content: 'r' }, {}, { GHORC_OUTBOX: path.join(other, 'sub') }), /is outside the project/);
  denied(wk(p, 'Write', { file_path: path.join(other, 'f.txt'), content: 'r' }, {}, { GHORC_OUTBOX: path.join(other, 'f.txt') }), /is outside the project/);
  const link = path.join(p, 'boxlink');
  fs.symlinkSync(other, link, WIN ? 'junction' : 'dir');
  denied(wk(p, 'Write', { file_path: path.join(link, 'r.md'), content: 'r' }, {}, { GHORC_OUTBOX: link }), /is outside the project/);
  denied(wk(p, 'Write', { file_path: path.join(other, 'r.md'), content: 'r' }, {}, { GHORC_OUTBOX: link }), /is outside the project/);
  // an unset GHORC_OUTBOX is no error: the project is still writable
  allowed(wk(p, 'Write', { file_path: path.join(p, 'src', 'n.js'), content: 'x' }));
});

test('worker profile: a missing, unreadable or invalid config is confined with the default lists; the key does not matter', () => {
  const none = workerProject(null); // no .claude/ghorc.json
  denied(wkBash(none, 'curl https://x'), /^worker profile: "curl https:\/\/x" is not on isolation\.commands, so a profiled worker may not run it/);
  allowed(wkBash(none, 'git status'));
  denied(wk(none, 'Read', { file_path: path.join(outsideDir(), 'f.txt') }), /is outside the project/);
  denied(wk(none, 'WebFetch', { url: 'https://example.com' }), /^worker profile: WebFetch is not available to a profiled worker while confinement is on/);
  const bad = workerProject({ tabs: { maxWorkers: 'x' } }); // invalid: the default lists, not T-B7
  denied(wkBash(bad, 'curl https://x'), /is not on isolation\.commands/);
  allowed(wkBash(bad, 'git status'));
  const text = workerProject(null);
  fs.mkdirSync(path.join(text, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(text, '.claude', 'ghorc.json'), '{ "isolation": { "subagents": "off", ');
  denied(wkBash(text, 'curl https://x'), /is not on isolation\.commands/);
  const dir = workerProject(null);
  fs.mkdirSync(path.join(dir, '.claude', 'ghorc.json'), { recursive: true }); // exists, cannot be read as a file
  denied(wkBash(dir, 'curl https://x'), /is not on isolation\.commands/);
  const off = workerProject({ isolation: { subagents: 'off' } });
  denied(wk(off, 'Read', { file_path: path.join(outsideDir(), 'f.txt') }), /is outside the project/);
  denied(wkBash(off, 'cat .git/ghorc-canary-marker.txt'), /\.git directory/);
  // a valid config keeps its own lists: commands and checks.fast
  const own = workerProject({ isolation: { commands: ['git status'] }, checks: { fast: 'npm test' } });
  allowed(wkBash(own, 'git status'));
  allowed(wkBash(own, 'npm test'));
  denied(wkBash(own, 'git log'), /is not on isolation\.commands/);
});

test('worker profile: a subagent call inside a profiled worker is confined whatever isolation.subagents says', () => {
  const off = workerProject({ isolation: { subagents: 'off' } });
  const out = path.join(outsideDir(), 'f.txt');
  allowed(sub(off, 'Read', { file_path: out })); // a plain subagent: key off, not confined
  denied(wk(off, 'Read', { file_path: out }, { agent_id: 'agent-1', agent_type: 'ghorc:scout' }), /^worker profile: .* is outside the project/);
  const none = workerProject(null);
  // ghorc 2: the hook acts only in a project with .claude/ghorc.json (plan, the invariants), so without one nothing is confined
  const noConfig = HOOK_BIN ? allowed : (r, re) => denied(r, re);
  noConfig(wk(none, 'Read', { file_path: out }, { agent_id: 'agent-1', agent_type: 'ghorc:scout' }), /^worker profile: /);
  noConfig(wk(none, 'WebFetch', { url: 'https://x' }, { agent_id: 'agent-1' }), /^worker profile: WebFetch is not available to a profiled worker/);
  const empty = workerProject({});
  denied(wk(empty, 'Read', { file_path: out }, { agent_id: 'agent-1', agent_type: 'ghorc:scout' }), /^worker profile: /);
  denied(wk(empty, 'WebFetch', { url: 'https://x' }, { agent_id: 'agent-1' }), /^worker profile: WebFetch is not available to a profiled worker/);
});

test('worker profile: the texts use the prefix and the words of the profile; T-B5 gets one more sentence', () => {
  const p = workerProject({});
  const t = (r) => reasonOf(r);
  const r1 = t(wk(p, 'WebFetch', { url: 'https://x' }));
  assert.match(r1, /^worker profile: WebFetch is not available to a profiled worker while confinement is on\. /);
  assert.ok(!/subagent/i.test(r1), r1);
  const r2 = t(wk(p, 'Read', { file_path: path.join(outsideDir(), 'f.txt') }));
  assert.match(r2, /^worker profile: .* is outside the project \(.*\)\. A profiled worker may use the project, its \.claude\/ghorc-out/);
  const r3 = t(wkBash(p, 'curl https://x'));
  assert.match(r3, /^worker profile: "curl https:\/\/x" is not on isolation\.commands, so a profiled worker may not run it while confinement is on\./);
  const r4 = t(wkBash(p, 'cat $HOME/x'));
  assert.match(r4, /^worker profile: a profiled worker command may not use variables, substitutions or backticks while confinement is on \(they hide paths\): write the values out\./);
  assert.ok(r4.endsWith(' Write the command without variables, substitutions and here-documents; a commit message goes into one or more plain -m "..." words.'));
  const r5 = t(wkBash(p, 'cat /etc/passwd'));
  assert.match(r5, /^worker profile: the command names \/etc\/passwd, outside the project \(.*\); a profiled worker's commands stay inside the project/);
  assert.ok(!r5.includes('plain -m')); // the sentence is only part of T-B5
  // the sentence ends every T-B5 deny (R17 too), a subagent's as well
  const quoted = `git commit -m ${String.fromCharCode(0x201c)}x${String.fromCharCode(0x201d)}`;
  assert.ok(t(wk(p, 'PowerShell', { command: quoted })).endsWith('plain -m "..." words.'));
  const s = withConfig({});
  const rs = t(sub(s, 'Bash', { command: 'cat $HOME/x' }));
  assert.match(rs, /^isolation\.subagents: a subagent command may not use variables/);
  assert.ok(rs.endsWith(' Write the command without variables, substitutions and here-documents; a commit message goes into one or more plain -m "..." words.'), rs);
  // an internal error fails closed with the same text
  denied(wk(p, 'Read', { file_path: path.join(p, 'a.txt') }, {}, { GHORC_CONFINE_TEST_THROW: '1' }), /^worker profile: the confinement check failed/);
});

test('round five: the not-on-the-list text quotes the command as written; the .git text covers reads', () => {
  const p = workerProject({});
  const box = outsideDir();
  const tail = ' is not on isolation.commands, so a profiled worker may not run it while confinement is on. Report back to the lead, or the owner adds the command to isolation.commands.';
  // the live input: the quoted target was blanked to "" before
  const target = path.join(box, 'x.txt');
  assert.equal(reasonOf(wkBash(p, `echo canary > "${target}"`, {}, { GHORC_OUTBOX: box })), `worker profile: "echo canary > "${target}""${tail}`);
  // the piece that holds the segment, not the whole command; quotes inside it as written
  assert.equal(reasonOf(wkBash(p, 'git log && curl "https://a b/x" | head -3')), `worker profile: "curl "https://a b/x""${tail}`);
  assert.equal(reasonOf(wkBash(p, "git status; curl 'a;b' ; git log")), `worker profile: "curl 'a;b'"${tail}`);
  assert.equal(reasonOf(wkBash(p, 'git status\ncurl x')), `worker profile: "curl x"${tail}`);
  assert.equal(reasonOf(wkBash(p, 'git log 2>&1 | curl x 2>&1')), `worker profile: "curl x 2>&1"${tail}`);
  assert.equal(reasonOf(wkBash(p, '  curl\tx  ')), `worker profile: "curl x"${tail}`); // trimmed, a tab is a blank
  assert.equal(reasonOf(wkBash(p, `curl${String.fromCharCode(1)}x y`)), `worker profile: "curlx y"${tail}`); // control characters removed
  assert.equal(reasonOf(wkBash(p, 'bash -c "git log"')), `worker profile: "bash -c "git log""${tail}`);
  assert.equal(reasonOf(wk(p, 'PowerShell', { command: 'git status; Invoke-WebRequest "https://x/y"' })), `worker profile: "Invoke-WebRequest "https://x/y""${tail}`);
  // 120 characters, then "..."
  const long = `curl ${'x'.repeat(295)}`;
  assert.equal(long.length, 300);
  assert.equal(reasonOf(wkBash(p, long)), `worker profile: "${long.slice(0, 120)}..."${tail}`);
  assert.equal(reasonOf(wkBash(p, long.slice(0, 120))), `worker profile: "${long.slice(0, 120)}"${tail}`); // exactly 120: no dots
  assert.equal(reasonOf(wkBash(p, `git log && ${long}`)), `worker profile: "${long.slice(0, 120)}..."${tail}`);
  // the subagent form is the same text with its own prefix and words
  const s = withConfig({});
  assert.equal(reasonOf(sub(s, 'Bash', { command: 'curl "https://a b/x"' })), `isolation.subagents: "curl "https://a b/x"" is not on isolation.commands, so a subagent may not run it while confinement is on. Report back to the lead, or the owner adds the command to isolation.commands.`);
  // the .git text, subagent form exact and the profiled form (a read and a write)
  const subText = "isolation.subagents: .git/ghorc-canary-marker.txt is inside a .git directory, which a subagent's commands may not name and its tools may not change (git settings and hooks run programs).";
  fs.mkdirSync(path.join(s, '.git'), { recursive: true });
  assert.equal(reasonOf(sub(s, 'Bash', { command: 'cat .git/ghorc-canary-marker.txt' })), subText);
  const wkText = reasonOf(wkBash(p, 'cat .git/ghorc-canary-marker.txt'));
  assert.equal(wkText, subText.replace('isolation.subagents: ', 'worker profile: ').replace("a subagent's", "a profiled worker's"));
  assert.match(reasonOf(wk(p, 'Write', { file_path: path.join(p, '.git', 'hooks', 'x'), content: 'x' })), /^worker profile: .* is inside a \.git directory, which a profiled worker's commands may not name and its tools may not change/);
  // which calls are allowed or denied did not change
  allowed(wkBash(p, 'git log --oneline'));
  assert.ok(isDeny(wkBash(p, 'cat .git/config')));
});

test('worker profile: the profile mode and the text mapping of the module', () => {
  assert.equal(typeof confine.profiled, 'function');
  assert.equal(confine.profiled(), false); // the test process itself is no profiled worker
  assert.equal(confine.profileText('isolation.subagents: a subagent x A subagent y'), 'worker profile: a profiled worker x A profiled worker y');
});

// ---- the fix round after the review of 0.12.0 (b6): in-process decisions, the real hook only where a process matters ----------

// The decision of check() for a subagent call in `project`: the deny text or null. The environment is set for the call only.
function decide(project, tool, toolInput, env = {}, extra = {}, opts = {}) {
  if (HOOK_BIN) {
    // ghorc 2 (plan section 6): the tables go through the binary (E2E)
    const r = sub(project, tool, toolInput, extra, env);
    if (r.err && !r.out.trim()) throw new Error(r.err);
    return r.out.trim() ? reasonOf(r) : null;
  }
  const set = { CLAUDE_PROJECT_DIR: project, GHORC_PROFILE: '', GHORC_OUTBOX: '', GHORC_ROLE: '', GHORC_TMP: TEST_TMP, ...env };
  const saved = {};
  for (const [k, v] of Object.entries(set)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    const input = { tool_name: tool, tool_input: toolInput, cwd: project, session_id: sid(), agent_id: 'agent-1', agent_type: 'ghorc:scout', ...extra };
    const cfg = config.load(project);
    return confine.check(input, cfg, confine.rootsOf(input, cfg, env.GHORC_PROFILE === '1' ? { profiled: true } : {}), opts);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
const dBash = (p, command, env) => decide(p, 'Bash', { command }, env);
const dPs = (p, command, env) => decide(p, 'PowerShell', { command }, env);
const dOk = (reason, msg) => assert.equal(reason, null, msg || `expected an allow, got: ${reason}`);
const dNo = (reason, re, msg) => {
  assert.ok(reason, msg || 'expected a deny, got an allow');
  assert.match(reason, re, msg);
};
const PATHSPEC = /^isolation\.subagents: .+ is a git path pattern or a directory that can reach \.claude, \.mcp\.json or \.git, which a subagent may not change; name the files one by one\.$/;
const GIT_LIST = ['git status', 'git diff', 'git log', 'git show', 'git add', 'git commit', 'git restore', 'git mv', 'git rm', 'git rev-parse', 'git ls-files', 'git checkout', 'git stash', 'ls', 'cat', 'grep', 'wc', 'find'];

test('confine on: git pathspecs of commands that change the work tree (findings 2 and 3)', () => {
  const p = withConfig({ commands: GIT_LIST }, { checks: { fast: 'npm test' } });
  fs.mkdirSync(path.join(p, '.git'));
  fs.writeFileSync(path.join(p, '.claude', 'settings.json'), '{}');
  fs.writeFileSync(path.join(p, '.mcp.json'), '{}');
  fs.mkdirSync(path.join(p, 'src'));
  fs.writeFileSync(path.join(p, 'src', 'a.js'), 'x');
  fs.mkdirSync(path.join(p, 'lib', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(p, 'docs', 'nested', '.claude'), { recursive: true });
  const refused = [
    "git rm -q -- '*settings.json'",
    "git rm -q -r --cached -- '*'",
    'git rm -r -q .',
    "git restore --source=HEAD~1 -- '*settings.json'",
    "git restore --source=HEAD -- '*mcp.json'",
    "git restore --source=HEAD -- ':(top).mcp.json'",
    'git restore .',
    'git restore -- .',
    'git restore :/',
    'git restore src/a?.js',
    'git restore src/[a].js',
    'git mv src/*.js lib',
    'git rm -r docs', // a .claude directory further down
    `git restore ${p.split(path.sep).join('/')}`, // the project root by its absolute name
    'git restore --pathspec-from-file=list.txt',
    'git rm --pathspec-from-file=- ',
    'git restore', // no path: acts on nothing or on the whole tree
    'git rm',
    'git checkout main', // an owner-listed command that changes the work tree: a path only after --
    'git checkout -- .',
    "git checkout -- '*'",
    'git stash',
  ];
  for (const c of refused) {
    const r = dBash(p, c);
    assert.ok(r, `${c} was allowed`);
    assert.match(r, PATHSPEC, `${c} -> ${r}`);
  }
  assert.match(dBash(p, 'git rm -r -q .'), /^isolation\.subagents: \. is a git path pattern/);
  assert.match(dBash(p, 'git restore'), /^isolation\.subagents: git restore is a git path pattern/);
  assert.match(dBash(p, 'git stash'), /^isolation\.subagents: git stash is a git path pattern/);
  // the literal names keep their own refusals
  dNo(dBash(p, 'git rm .mcp.json'), /\.claude directory \(or is \.mcp\.json\)/);
  dNo(dBash(p, 'git restore .claude/settings.json'), /inside a \.claude directory/);
  const allowedCmds = [
    'git restore --source=HEAD~1 -- src/a.js',
    'git restore src/a.js',
    'git restore -s HEAD~1 src/a.js',
    'git rm src/a.js',
    'git rm -r lib', // a directory without a protected name below it
    'git mv src/a.js src/b.js',
    'git add -A',
    'git add .',
    "git add -- '*.js'",
    "git diff -- '*.md'",
    "git log -- 'src/*'",
    "git ls-files -- '*.js'",
    'git status',
    'git checkout -- src/a.js',
    'git --no-pager log -5',
  ];
  for (const c of allowedCmds) dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  // the same text with the profile of a worker
  const q = confine.profileText(dBash(p, 'git rm -r -q .'));
  assert.match(q, /^worker profile: \. is a git path pattern or a directory .* which a profiled worker may not change; name the files one by one\.$/);
});

test('confine on: a link-following walk is refused (finding 5), in-tree links included', () => {
  const out = outsideDir();
  const p = withConfig({ commands: GIT_LIST });
  fs.symlinkSync(out, path.join(p, 'link'), WIN ? 'junction' : 'dir');
  const T = (sw, prog, form) => new RegExp(`^isolation\\.subagents: ${sw.replace(/[-.]/g, '\\$&')} makes ${prog} follow links out of the project; use ${form.replace(/[-.]/g, '\\$&')} instead\\.$`);
  dNo(dBash(p, 'grep -R secret .'), T('-R', 'grep', 'grep -r'));
  dNo(dBash(p, 'grep -iR secret .'), T('-iR', 'grep', 'grep -r'));
  dNo(dBash(p, 'grep -Rn secret src'), T('-Rn', 'grep', 'grep -r'));
  dNo(dBash(p, 'grep --dereference-recursive secret .'), T('--dereference-recursive', 'grep', 'grep -r'));
  dNo(dBash(p, 'grep --deref secret .'), /makes grep follow links/);
  dNo(dBash(p, 'ls -LR .'), T('-LR', 'ls', 'ls -R'));
  dNo(dBash(p, 'ls -RL'), T('-RL', 'ls', 'ls -R'));
  dNo(dBash(p, 'ls -L -R'), T('-L', 'ls', 'ls -R'));
  dNo(dBash(p, 'ls -R -l -L'), T('-L', 'ls', 'ls -R'));
  dNo(dBash(p, 'ls --dereference --recursive'), T('--dereference', 'ls', 'ls -R'));
  dNo(dBash(p, 'find . -L -name x'), T('-L', 'find', 'find -P'));
  dNo(dBash(p, 'find . -follow'), T('-follow', 'find', 'find -P'));
  dNo(dBash(p, 'wc --files0-from=list.txt'), /^isolation\.subagents: --files0-from=list\.txt reads the names of the files to read from a file, which can list files outside the project, so a subagent may not use it; name the files one by one\.$/);
  dNo(dBash(p, 'wc --files0 list.txt'), /reads the names of the files to read/);
  for (const c of ['grep -r secret src', 'grep -rn secret .', 'ls -R', 'ls -L', 'ls -lR', 'find . -name x', 'wc -l README.md', 'grep -i -n x README.md']) dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  // the in-tree link itself, named: the canonical check still refuses it
  dNo(dBash(p, 'grep -r secret link'), /outside the project/);
  dNo(dPs(p, 'grep -R secret .'), T('-R', 'grep', 'grep -r'));
  assert.match(confine.profileText(dBash(p, 'grep -R x .')), /^worker profile: -R makes grep follow links out of the project; use grep -r instead\.$/);
});

test('confine on: the message of git commit is exempt only as one fully quoted piece (finding 10, item 6)', () => {
  const p = withConfig({});
  const okCmds = [
    'git commit -m "fix: parse /etc style paths"',
    "git commit -m 'it names /etc/passwd'",
    'git commit -m"fix: parse /etc style paths"',
    "git commit -m'a /etc/b'",
    'git commit --message="a /etc/b"',
    'git commit -am "x /etc/y"',
    'git commit -m "a" -m "b /etc/x"',
    'git commit -m ""',
    'git --no-pager commit -m "fix /etc/x"',
  ];
  for (const c of okCmds) if (!(WIN && c.includes('"fix:'))) dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  dOk(dBash(p, 'git commit -m "fix: x"'), 'a colon inside a quoted message is text');
  dOk(dPs(p, 'git commit -m "fix: x"'));
  const out = path.join(outsideDir(), 'f.txt').split(path.sep).join('/');
  const refused = [
    'git commit -m /etc/passwd', // not quoted: judged as a path word
    'git commit -m {x,-F,/etc/passwd}',
    'git commit --message=/etc/passwd',
    'git commit -m "x"/../../etc/passwd', // partly quoted
    'git commit -m "x" /etc/passwd', // the word after a message is a word of its own
    'git commit -m "x" -F /etc/passwd',
    'git commit -m < /etc/passwd', // the word after a < is a file, never the message
    `git commit -m < ${out}`,
    'git commit -m "x" < /etc/passwd',
    'git commit -m"" /etc/passwd', // -m"" is -m: the next word is the message, and it is not quoted
  ];
  for (const c of refused) dNo(dBash(p, c), /./, c);
  dNo(dBash(p, 'git commit -m /etc/passwd'), /outside the project/);
});

test('confine on: here-document bodies are not words; expansions in an unquoted-delimiter body still refuse (item 7b)', () => {
  const p = withConfig({});
  dOk(dBash(p, "git commit -F - <<'EOF'\nfix: x /tmp/y\nEOF"));
  dOk(dBash(p, "cat <<'EOF'\nsee /etc/passwd and $HOME\nEOF"), 'a quoted delimiter: the body is literal');
  dOk(dBash(p, "cat <<EOF\nsee /etc/passwd\nEOF"));
  dOk(dBash(p, "cat <<-'EOF'\n\tsee /etc/passwd\n\tEOF"));
  dOk(dBash(p, "cat <<\"EOF\"\n/etc/passwd\nEOF\ncat README.md"));
  dNo(dBash(p, 'cat <<EOF\nvalue $HOME\nEOF'), /may not use variables, substitutions or backticks/);
  dNo(dBash(p, 'cat <<EOF\nvalue `id`\nEOF'), /may not use variables, substitutions or backticks/);
  // the document is read like the shell reads it: these are no documents, so the words are judged
  dNo(dBash(p, 'cat "a\n<<\'EOF\'\n" /etc/passwd\nEOF'), /./, 'a <<EOF inside a quoted string that runs over lines');
  dNo(dBash(p, 'cat "a\n<<\'EOF\'\n" ; curl http://x.invalid\nEOF'), /^isolation\.subagents: "curl http:\/\/x\.invalid" is not on isolation\.commands/, 'the command after a fake document is still on the list check, and it is the one named');
  dNo(dBash(p, 'cat README.md # <<EOF\n/etc/passwd\nEOF'), /./, 'a <<EOF in a comment');
  dNo(dBash(p, "cat <<'EOF'\n/etc/passwd"), /./, 'no terminator: no document');  dNo(dBash(p, "cat <<'EOF'; cat /etc/passwd\nbody\nEOF"), /outside the project/, 'the rest of the opening line is judged');
  dNo(dBash(p, "cat <<'EOF' > /etc/x\nbody\nEOF"), /outside the project/);
  dOk(dBash(p, 'cat <<< "a /etc/b"'), 'a here-string is a quoted word, not a document');
});

// ---- b8 steps 2 to 4, 6 and L-7 ------------------------------------------------------------------------------------------------

const T_B12_RE = (w) => new RegExp(`^isolation\\.subagents: ${w.replace(/[-.=]/g, '\\$&')} reads the names of the files to read from a file, which can list files outside the project, so a subagent may not use it; name the files one by one\\.$`);
const T_B13_RE = (sub) => new RegExp(`^isolation\\.subagents: git ${sub} changes files or settings that the command does not name \\(a patch, a mailbox, a configuration key\\), which a subagent may not do\\.$`);

test('confine on: a file-list option is refused for every program (T-B12), rg -L and --follow follow links (T-B11) (b8 step 2)', () => {
  const p = withConfig({ commands: [...GIT_LIST, 'sort', 'du', 'tar', 'rg', 'rsync'] });
  const refused = [
    'wc --files0-from=list.txt',
    'wc --files0 list.txt',
    'wc --f=list.txt', // wc keeps its short abbreviations
    'sort --files0-from=x',
    'sort --files0=x',
    'sort --files0 x',
    'sort --files x',
    'du --files0-f=x',
    'du --files0-from=x',
    'du --files0-from x',
    'tar --files-from=x -cf a.tar',
    'tar --files-fr=x -cf a.tar',
    'rsync --files-from=x a b',
    'rsync --files-fr=x a b',
    'sort --files=x',
    'grep --files=x pat f',
    'grep --files0-from=x pat',
  ];
  for (const c of refused) {
    const w = c.split(' ').find((x) => x.startsWith('--files') || x.startsWith('--f='));
    dNo(dBash(p, c), T_B12_RE(w), c);
  }
  dNo(dBash(p, 'tar -T list.txt -cf a.tar'), T_B12_RE('-T'));
  dNo(dBash(p, 'tar -cT list.txt -f a.tar'), T_B12_RE('-cT'));
  // the same word of the program, named in the text
  assert.match(dBash(p, 'sort --files0=x'), /^isolation\.subagents: --files0=x reads the names/);
  // b9: only --files0-from, --files-from and their prefixes (at least --files) are file lists; the other --files options take no list
  for (const c of ['grep --files-with-matches x README.md', 'grep --files-without-match x README.md', 'rg --files', 'rg --files src', 'rg --files-with-matches x', 'rg --files-without-match x']) {
    dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  }
  dNo(dBash(p, 'rg --files-from=x'), T_B12_RE('--files-from=x'));
  dNo(dBash(p, 'rg --files-fr=x'), T_B12_RE('--files-fr=x'));
  dNo(dBash(p, 'rg --files=x'), T_B12_RE('--files=x'));
  dNo(dBash(p, 'rg --files0-from=x'), T_B12_RE('--files0-from=x'));
  dOk(dBash(p, 'grep --file=pats.txt x README.md'), 'a --file option (patterns from a file) is no prefix of the list options');
  const T11 = (sw) => new RegExp(`^isolation\\.subagents: ${sw} makes rg follow links out of the project; use rg without ${sw} instead\\.$`);
  dNo(dBash(p, 'rg -L secret .'), T11('-L'));
  dNo(dBash(p, 'rg -nL secret .'), T11('-nL'));
  dNo(dBash(p, 'rg --follow secret .'), T11('--follow'));
  for (const c of ['rg secret src', 'rg -n secret .', 'rg -i --no-follow secret', 'sort README.md', 'du -sh src', 'tar -tf a.tar', 'grep -rn secret src']) dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
});

// b10 step 1: GNU option parsing accepts every unique prefix, so --f=x is --files0-from for wc, du and sort; tar -T in every bundle form
test('confine on: abbreviated list options of wc, du and sort and every spelling of tar -T are refused (T-B12) (b10 step 1)', () => {
  const p = withConfig({ commands: [...GIT_LIST, 'sort', 'du', 'tar', 'rg', 'rsync'] });
  fs.writeFileSync(path.join(p, 'f'), 'x');
  const refused = [
    ['du --f=x', '--f=x'],
    ['du --fi=x', '--fi=x'],
    ['du --file x', '--file'],
    ['sort --fil=x', '--fil=x'],
    ['sort --file=x', '--file=x'],
    ['sort --f=x', '--f=x'],
    ['wc --f=x', '--f=x'],
    ['wc --fil=x', '--fil=x'],
    ['tar -T list -cf a.tar', '-T'],
    ['tar -Tlist -cf a.tar', '-Tlist'],
    ['tar -cTlist -f a.tar', '-cTlist'],
    ['tar -cvTlist -f a.tar', '-cvTlist'],
    ['tar -cvT list -f a.tar', '-cvT'],
    ['tar cT list', 'cT'],
    ['tar cfT a.tar list', 'cfT'],
    ['tar cvfT a.tar list', 'cvfT'],
  ];
  for (const [c, w] of refused) dNo(dBash(p, c), T_B12_RE(w), c);
  // the other programs keep the b9 rule: a prefix of at least --files (the shorter ones are not judged as file lists)
  for (const c of ['rsync --f=x a b', 'rsync --fi=x a b', 'rsync --file=x a b', 'grep --f=x pat f']) {
    const r = dBash(p, c);
    assert.ok(r === null || !/reads the names of the files to read/.test(r), `${c} -> ${r}`);
  }
  for (const c of ['sort --field-separator=, f', 'sort -t, -k2 f', 'grep --file=pats.txt x f', 'tar --file=a.tar -x', 'tar cf a.tar src', 'tar xf a.tar', 'tar -cf a.tar f', 'du -sh f', 'wc -l f']) {
    const r = dBash(p, c);
    assert.ok(r === null || !/reads the names of the files to read/.test(r), `${c} -> ${r}`);
  }
});

test('confine on: git subcommands that change files or settings through content are refused even when listed (T-B13) (b8 step 3)', () => {
  const p = withConfig({ commands: ['git', 'ls', 'cat', 'grep', 'find'] });
  fs.mkdirSync(path.join(p, '.git'));
  fs.mkdirSync(path.join(p, 'src'));
  fs.writeFileSync(path.join(p, 'src', 'a.js'), 'x');
  const refused13 = [
    ['apply', 'git apply -- x.patch'],
    ['apply', 'git apply x.patch'],
    ['am', 'git am -- x.mbox'],
    ['am', 'git am x.mbox'],
    ['config', 'git config -- core.hooksPath hooks'],
    ['config', 'git config core.hooksPath hooks'],
    ['config', 'git config --file=x -- a.b c'],
    ['config', 'git config --add a.b c'],
    ['config', 'git config --unset a.b'],
    ['config', 'git config --unset-all a.b'],
    ['config', 'git config --replace-all a.b c'],
    ['config', 'git config -e'],
    ['config', 'git config --edit'],
    ['config', 'git config --rename-section a b'],
    ['config', 'git config --remove-section a'],
    ['config', 'git config set a.b c'],
    ['config', 'git config unset a.b'],
    ['config', 'git config --global user.name x'],
    ['update-index', 'git update-index --cacheinfo 100644,abc,x'],
    ['read-tree', 'git read-tree -u --reset HEAD~1'],
    ['checkout-index', 'git checkout-index -a'],
    ['filter-branch', 'git filter-branch --tree-filter x'],
    ['submodule', 'git submodule update --init'],
    ['replace', 'git replace a b'],
    ['apply', 'git --no-pager apply x.patch'],
  ];
  for (const [sub, c] of refused13) dNo(dBash(p, c), T_B13_RE(sub), c);
  // the reads of git config stay allowed when listed
  for (const c of ['git config --get user.name', 'git config --list', 'git config -l', 'git config get user.name', 'git config list', 'git config --get-all a.b', 'git config --get-regexp a', 'git config user.name', 'git config --get core.hooksPath -- x']) {
    dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  }
  // not listed: the list check speaks first
  dNo(dBash(withConfig({ commands: ['git status'] }), 'git apply x.patch'), /is not on isolation\.commands/);
});

test('confine on: clean, stash, checkout, switch, reset, worktree are judged on every non-option word (b8 step 3)', () => {
  const p = withConfig({ commands: ['git', 'ls', 'cat', 'grep', 'find'] });
  fs.mkdirSync(path.join(p, '.git'));
  fs.mkdirSync(path.join(p, 'src'));
  fs.writeFileSync(path.join(p, 'src', 'a.js'), 'x');
  fs.mkdirSync(path.join(p, 'docs', 'nested', '.claude'), { recursive: true }); // a directory that reaches a protected name
  const refused = [
    'git checkout HEAD~1 -- .',
    'git checkout HEAD~1 . -- src',
    'git checkout HEAD~1',
    'git checkout -f',
    'git checkout other-branch',
    'git switch -f other',
    'git switch -c x',
    'git reset --hard HEAD~1',
    'git reset --hard',
    'git stash',
    'git stash pop',
    'git stash list',
    'git clean -fdx',
    'git clean -n',
    'git worktree add -- ../wt', // outside: the word rules
    'git cherry-pick HEAD~1',
    'git merge other',
    'git clean -fd docs', // a word before -- that reaches .claude
    'git clean -fd -- docs',
    'git stash push docs -- src',
    'git checkout docs -- src',
    'git reset docs -- src',
    'git switch docs -- src',
    'git worktree add docs -- wt2',
    'git stash push -- :/',
    'git checkout other -- :/',
  ];
  for (const c of refused) dNo(dBash(p, c), /./, c);
  assert.match(dBash(p, 'git checkout other-branch'), /^isolation\.subagents: git checkout is a git path pattern/);
  assert.match(dBash(p, 'git clean -fd docs'), PATHSPEC);
  for (const c of ['git stash push -- src', 'git clean -fdx -- src', 'git worktree add -- wt2', 'git checkout -- src/a.js', 'git checkout -- src', 'git reset -- src/a.js', 'git mv src/a.js src/b.js']) {
    dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  }
});

test('confine on: with a revision a directory operand is refused, existing or not (T-B10) (b8 step 4)', () => {
  const p = withConfig({ commands: GIT_LIST });
  fs.mkdirSync(path.join(p, '.git'));
  fs.mkdirSync(path.join(p, 'src'));
  fs.writeFileSync(path.join(p, 'src', 'a.js'), 'x');
  const refused = [
    'git restore -s HEAD~1 -- pkg', // gone from the disk, held a .mcp.json in the revision
    'git restore -s HEAD~1 -- src',
    'git restore -s HEAD~1 src',
    'git restore --source HEAD~1 pkg',
    'git restore --source=HEAD~1 -- pkg',
    "git restore '--source=HEAD~1' -- src",
    'git restore -sHEAD~1 -- pkg',
    'git restore -Ws HEAD~1 -- pkg',
    'git restore --sour=HEAD~1 -- pkg',
    'git restore -s HEAD~1 -- missing.js', // a missing path may be a tree of the revision
    'git restore -s HEAD~1',
    'git restore -s HEAD~1 -- .',
    'git checkout HEAD~1 -- pkg',
    'git checkout HEAD~1 -- src',
    'git checkout HEAD~1 -- src/a.js pkg',
  ];
  for (const c of refused) dNo(dBash(p, c), PATHSPEC, c);
  assert.match(dBash(p, 'git restore -s HEAD~1 -- pkg'), /^isolation\.subagents: pkg is a git path pattern/);
  // a protected name keeps its own text
  dNo(dBash(p, 'git restore -s HEAD~1 -- .claude/settings.json'), /inside a \.claude directory/);
  dNo(dBash(p, 'git restore -s HEAD~1 -- .mcp.json'), /\.claude directory \(or is \.mcp\.json\)/);
  // single files that exist and are not protected stay allowed; no revision: as before
  for (const c of ['git restore -s HEAD~1 -- src/a.js', 'git restore --source=HEAD~1 -- src/a.js', 'git restore -s HEAD~1 src/a.js', 'git checkout HEAD~1 -- src/a.js', 'git checkout -- src', 'git restore src', 'git restore -- src', 'git restore -W -- src']) {
    dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  }
});

// b10 step 2: a short bundle is read the way git's parser reads it: `s` takes the rest of the bundle, or the next word, as the revision
test('confine on: -s inside a short bundle of git restore sets the revision (T-B10) (b10 step 2)', () => {
  const p = withConfig({ commands: GIT_LIST });
  fs.mkdirSync(path.join(p, '.git'));
  fs.mkdirSync(path.join(p, 'src'));
  fs.writeFileSync(path.join(p, 'src', 'a.js'), 'x');
  const refused = [
    'git restore -WsHEAD~1 -- src',
    'git restore -qsHEAD~1 -- pkg',
    'git restore -sHEAD~1 -- src',
    'git restore -Ws HEAD~1 -- src',
    'git restore -qWs HEAD~1 -- src',
    'git restore -s HEAD~1 -- src',
    'git restore -WsHEAD~1 src',
    'git restore -WsHEAD~1 -- missing.js',
  ];
  for (const c of refused) dNo(dBash(p, c), PATHSPEC, c);
  for (const c of ['git restore -WsHEAD~1 -- src/a.js', 'git restore -Ws HEAD~1 -- src/a.js', 'git restore -qsHEAD~1 src/a.js', 'git restore -W -- src', 'git restore -qW -- src']) dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  // -U takes a value as well: the `s` in its value is no revision (git restore -h: only -s and -U take a value)
  dOk(dBash(p, 'git restore -Us -- src'), 'the s after -U is the value of -U, not a revision');
});

// b12 step 1 (N-2): find -delete, find -files0-from, -fprint*, and the program of -exec / -execdir / -ok / -okdir
const T_B14_TEXT = 'isolation.subagents: find -delete removes every match below its start directories, which can reach .claude, .mcp.json or .git, so a subagent may not use it; delete named files with rm.';
test('confine on: find -delete and find -files0-from are refused (T-B14, T-B12); -fprint targets and -exec programs are judged (b12 step 1, N-2)', () => {
  const p = withConfig({ commands: [...GIT_LIST, 'rm', 'git rm', 'xargs'] });
  fs.mkdirSync(path.join(p, 'src'));
  fs.writeFileSync(path.join(p, 'src', 'a.js'), 'x');
  fs.writeFileSync(path.join(p, 'package.json'), '{}');
  fs.mkdirSync(path.join(p, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(p, '.git'), { recursive: true });
  const del = [
    'find . -name settings.json -delete',
    'find . -name "settings.json" -delete',
    'find . -regex ".*settings.json" -delete',
    'find . -path "./.claude/*" -delete',
    'find src/.. -name "*.json" -delete',
    'find . -delete',
    'find -delete',
    'find src -delete', // every form: also where the start directory is clean
    'find src -type f -name "*.tmp" -delete',
    'find src -name x -delete -print',
    'find src "-delete"',
  ];
  for (const c of del) assert.equal(dBash(p, c), T_B14_TEXT, c);
  assert.equal(T_B14_TEXT.startsWith('isolation.subagents: '), true);
  for (const c of ['find -files0-from list0.bin -delete', 'find -files0-from list0.bin -print', 'find src -files0-from list0.bin -print', 'find -files0-from=list0.bin -print']) {
    const r = dBash(p, c);
    assert.ok(r !== null && /reads the names of the files to read from a file/.test(r) || r === T_B14_TEXT, `${c} -> ${r}`);
  }
  dNo(dBash(p, 'find src -files0-from list0.bin -print'), T_B12_RE('-files0-from'));
  dNo(dBash(p, 'find -files0-from=list0.bin -print'), T_B12_RE('-files0-from=list0.bin'));
  // the file-writing actions: their file operand is an ordinary word, judged by the path rules of a write (writable roots, no .git, no
  // protected .claude); an ordinary project file is allowed
  dNo(dBash(p, 'find . -name "settings.json" -fprint .claude/x'), /inside a \.claude directory/);
  dNo(dBash(p, 'find src -fprint .git/x'), /inside a \.git directory/);
  dNo(dBash(p, 'find src -fprint0 ../outside.txt'), /outside the project/);
  dNo(dBash(p, 'find src -fprintf .claude/x "%p"'), /inside a \.claude directory/);
  dNo(dBash(p, 'find src -fls .mcp.json'), /\.mcp\.json/);
  for (const c of ['find src -fprint0 out.txt', 'find src -fprint out.txt', 'find src -fls out.txt']) dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  // -exec: a bare \; is refused by the backslash rule (T-B5); the inner command of the other forms is judged by shellReason as a
  // command of its own (b13 step 1 and 2 below pin that), and findReason refuses a program that is not a reader when a start directory
  // can reach .claude, .git or .mcp.json (T-B10)
  const PIECES = /is not on isolation\.commands|variables, substitutions or backticks/;
  for (const c of ['find src -exec cat {} \\;', 'find src -exec curl {} \\;', 'find src -exec node {} +', 'find . -exec rm {} \\;', 'find . -ok rm {} \\;', 'find src/.. -name x -exec git rm -f {} \\;']) {
    dNo(dBash(p, c), PIECES);
  }
  dNo(dBash(p, 'find . -execdir rm {} +'), PATHSPEC);
  dNo(dBash(p, 'find -name x -exec rm {} ";"'), PATHSPEC);
  dNo(dBash(p, "find src -exec curl a.js ';'"), /^isolation\.subagents: "curl a\.js" is not on isolation\.commands/);
  dNo(dBash(p, "find src -exec node a.js ';'"), /^isolation\.subagents: "node a\.js" is not on isolation\.commands/);
  dNo(dBash(p, "find src -ok node a.js ';'"), /"node a\.js" is not on isolation\.commands/);
  dNo(dBash(p, "find src -execdir node a.js ';'"), PATHSPEC); // b13: a relative word of -execdir comes first
  dNo(dBash(p, "find src -execdir node ';'"), /"node" is not on isolation\.commands/);
  dNo(dBash(p, "find src -exec cat a.js ';' -exec node b ';'"), /"node b" is not on isolation\.commands/); // every -exec is judged
  dNo(dBash(p, "find src -exec ';'"), /"find -exec" is not on isolation\.commands/);
  dNo(dBash(p, 'find src -exec'), /"find -exec" is not on isolation\.commands/);
  dNo(dBash(p, "find . -exec rm a.js ';'"), PATHSPEC);
  dNo(dBash(p, "find . -execdir rm a.js ';'"), PATHSPEC);
  dNo(dBash(p, "find . -ok rm a.js ';'"), PATHSPEC);
  dNo(dBash(p, "find -name x -exec rm a.js ';'"), PATHSPEC); // no start directory: the current one
  dNo(dBash(p, "find src/.. -name x -exec rm a.js ';'"), PATHSPEC);
  for (const c of ["find src -exec rm a.js ';'", "find src -exec cat a.js ';'", "find . -exec cat a.js ';'", "find . -name x -exec grep -l x a.js ';'", 'find src -name "*.ts"', 'find . -name "*.md" -print', 'find src -type f -newer package.json']) {
    dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  }
});

// b13 (V-2): the inner command of find -exec, -execdir, -ok and -okdir is judged by the function that judges a command of its own
test('confine on: the inner command of find -exec gets the rules and the texts it gets on its own; {} is judged as each start directory (b13)', () => {
  const p = withConfig({ commands: ['find', 'git', 'cat', 'grep', 'rm', 'ls'] });
  fs.mkdirSync(path.join(p, 'src'));
  fs.writeFileSync(path.join(p, 'src', 'a.js'), 'x');
  fs.mkdirSync(path.join(p, 'lib', '.claude'), { recursive: true });
  fs.writeFileSync(path.join(p, 'lib', 'b.js'), 'x');
  fs.mkdirSync(path.join(p, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(p, '.git'), { recursive: true });
  fs.writeFileSync(path.join(p, 'list.txt'), 'a.js\n');
  // every one of these gets, inside find, the text the same command gets on its own
  for (const inner of ['git rm -rq .', 'git checkout HEAD~1 -- .', 'git restore -s HEAD~1 -- .', 'git clean -fdx -- .', 'git stash push -- .', 'git merge -- other', 'grep --files-from list.txt x', 'find . -delete', 'rm -rf .claude', 'git branch -f -- main other', 'git sparse-checkout set -- src']) {
    const alone = dBash(p, inner);
    assert.notEqual(alone, null, `${inner} is refused on its own`);
    for (const form of [`find src -exec ${inner} ";"`, `find src -execdir ${inner} ";"`, `find src -ok ${inner} ";"`, `find src -okdir ${inner} ";"`]) {
      const r = dBash(p, form);
      // -execdir and -okdir may name a relative word first (T-B10 on that word); every other form carries the text of the command alone
      if (/-(?:execdir|okdir) /.test(form)) assert.notEqual(r, null, form);
      else assert.equal(r, alone, form);
    }
  }
  assert.equal(dBash(p, 'find src -exec find . -delete ";"'), T_B14_TEXT);
  for (const c of ['find src -exec cat a.js ";"', 'find src -exec git add -- src/a.js ";"', 'find src -exec git status ";"', 'find src -exec git log -- src ";"', 'find src -exec ls src ";"']) {
    dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  }
  // {} stands for a path below the start directories: the inner command is judged with each start directory in its place
  for (const c of ['find src -name "*.js" -exec cat {} ";"', 'find src -exec grep -n x {} +', 'find src -exec cat {}.bak ";"', 'find src/.. -exec cat {} ";"', 'find . -exec cat {} ";"', 'find src -exec git add {} ";"', 'find src -exec rm {} ";"', 'find src -exec git rm {} ";"']) {
    dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  }
  dNo(dBash(p, 'find src -exec git rm -rq {}/.. ";"'), PATHSPEC); // src/.. reaches .claude
  dNo(dBash(p, 'find src lib -exec git rm {} ";"'), PATHSPEC); // the second start directory holds .claude
  dNo(dBash(p, 'find . -exec rm {} ";"'), PATHSPEC);
  dNo(dBash(p, 'find . -exec git rm {} +'), PATHSPEC);
  dNo(dBash(p, 'find -name x -exec rm {} ";"'), PATHSPEC); // no start directory: .
  dNo(dBash(p, 'find src -exec curl {} ";"'), /^isolation\.subagents: "curl src" is not on isolation\.commands/);
  dNo(dBash(p, 'find src -exec git rm -f {} ";" -exec node {} ";"'), /is not on isolation\.commands/);
  // a bare \; stays refused by the backslash rule; an inner find is judged again; the depth is fixed
  dNo(dBash(p, 'find src -exec cat {} \\;'), /variables, substitutions or backticks/);
  dOk(dBash(p, 'find src -exec find src -exec cat {} ";" ";"'));
  dNo(dBash(p, 'find src -exec find src -exec find src -exec find src -exec cat a.js ";"'), /is not on isolation\.commands/);
  // -execdir and -okdir run in the directory of the match: a program that is not a reader names no relative word
  for (const c of ['find src -execdir rm a.js ";"', 'find src -okdir rm a.js ";"', 'find src -execdir git add -- src/a.js ";"', 'find src -execdir git rm -rq .. ";"', 'find src -execdir git rm -rq ../.. ";"']) {
    assert.notEqual(dBash(p, c), null, c);
  }
  dNo(dBash(p, 'find src -execdir git rm a.js ";"'), PATHSPEC);
  for (const c of ['find src -execdir cat {} ";"', 'find src -execdir cat a.js ";"', 'find src -execdir git status ";"', 'find src -execdir rm {} ";"', 'find src -okdir grep -n x {} +']) {
    dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  }
});

// b15: a {} of find -exec is a match below a start directory; a link or junction below it that leaves it is refused (T-B10 on the start)
test('confine on: find -exec with {} refuses a start directory that holds a link leaving it, or a walk past the limit (T-B10) (b15)', () => {
  const mk = () => {
    const p = withConfig({ commands: ['find', 'cat', 'grep', 'rm'] });
    fs.mkdirSync(path.join(p, 'src'), { recursive: true });
    fs.writeFileSync(path.join(p, 'src', 'a.js'), 'x');
    fs.mkdirSync(path.join(p, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(p, '.claude', 'settings.json'), '{}');
    fs.mkdirSync(path.join(p, '.git'), { recursive: true });
    return p;
  };
  const link = (target, at, kind) => {
    try {
      fs.symlinkSync(target, at, kind);
      return true;
    } catch {
      return false; // the platform (or the account) cannot make this kind of link: that case is skipped
    }
  };
  const forms = ["find src -exec cat {} ';'", 'find src -exec grep -n x {} +', "find src -exec rm {} ';'", "find src -exec cat {}.bak ';'"];
  const refused = (p, label) => {
    for (const c of forms) dNo(dBash(p, c), PATHSPEC, `${label}: ${c} -> ${dBash(p, c)}`);
    assert.match(dBash(p, forms[0]), /^isolation\.subagents: src is /);
  };
  // a tree with no link: allowed as before
  const clean = mk();
  for (const c of forms.slice(0, 3)) dOk(dBash(clean, c), `${c} -> ${dBash(clean, c)}`);
  // a link or a junction to a directory outside the project
  const q1 = mk();
  const out = outsideDir();
  if (link(out, path.join(q1, 'src', 'out'), WIN ? 'junction' : 'dir')) refused(q1, 'dir out');
  // a link to a file of the project that is protected
  const q2 = mk();
  if (link(path.join(q2, '.claude', 'settings.json'), path.join(q2, 'src', 'cfg'), 'file')) refused(q2, 'file cfg');
  // a junction (a link on posix) to .git
  const q3 = mk();
  if (link(path.join(q3, '.git'), path.join(q3, 'src', 'j'), WIN ? 'junction' : 'dir')) refused(q3, 'junction j');
  // a deeper link, and a link to a file outside
  const q4 = mk();
  fs.mkdirSync(path.join(q4, 'src', 'deep', 'er'), { recursive: true });
  fs.writeFileSync(path.join(out, 'x.txt'), 'x');
  if (link(path.join(out, 'x.txt'), path.join(q4, 'src', 'deep', 'er', 'f'), 'file')) refused(q4, 'deep file link');
  // a link that stays inside the start directory is allowed, a link to a directory inside too
  const q5 = mk();
  if (link(path.join(q5, 'src', 'a.js'), path.join(q5, 'src', 'in'), 'file')) for (const c of forms.slice(0, 3)) dOk(dBash(q5, c), `in: ${c} -> ${dBash(q5, c)}`);
  const q6 = mk();
  fs.mkdirSync(path.join(q6, 'src', 'sub'));
  if (link(path.join(q6, 'src', 'sub'), path.join(q6, 'src', 'subl'), WIN ? 'junction' : 'dir')) for (const c of forms.slice(0, 3)) dOk(dBash(q6, c), `in dir: ${c} -> ${dBash(q6, c)}`);
  // a link that does not resolve is a doubt
  const q7 = mk();
  if (link(path.join(q7, 'src', 'gone-target'), path.join(q7, 'src', 'dangling'), 'file')) refused(q7, 'dangling');
  // -L and -follow are refused (T-B11), -H with {} too; -H without {} is not touched
  const q8 = mk();
  for (const c of ["find -L src -exec cat {} ';'", "find src -follow -exec cat {} ';'", "find -H src -exec cat {} ';'", "find -P -H src -exec cat {} ';'"]) {
    dNo(dBash(q8, c), /makes find follow links out of the project; use find -P instead\.$/, `${c} -> ${dBash(q8, c)}`);
  }
  dOk(dBash(q8, "find -H src -exec cat a.js ';'"));
  dOk(dBash(q8, "find src -exec grep -Hn x {} +")); // grep's -H is not find's
  // a walk past the limit is refused, a reader too
  const q9 = mk();
  for (let i = 0; i < 3010; i++) fs.mkdirSync(path.join(q9, 'src', `d${i}`));
  dNo(dBash(q9, "find src -exec cat {} ';'"), PATHSPEC);
  dNo(dBash(q9, 'find src -exec grep -n x {} +'), PATHSPEC);
  dOk(dBash(q9, "find src -exec cat a.js ';'")); // no {}: no match is named, no walk
});

// b16: a start directory that is itself a link is entered by find (a trailing / or /. , -H) and is walked at its real path; -H is looked
// for among all of find's leading options
test('confine on: find -exec with {} walks a start that is a link at its real path; -H is refused wherever it stands in front (b16)', () => {
  const mk = () => {
    const p = withConfig({ commands: ['find', 'cat', 'grep', 'rm'] });
    fs.mkdirSync(path.join(p, 'src', 'real', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(p, 'src', 'clean'), { recursive: true });
    fs.writeFileSync(path.join(p, 'src', 'a.js'), 'x');
    fs.writeFileSync(path.join(p, 'src', 'clean', 'c.js'), 'x');
    fs.mkdirSync(path.join(p, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(p, '.git'), { recursive: true });
    return p;
  };
  const jn = WIN ? 'junction' : 'dir';
  const p = mk();
  const out = outsideDir();
  let made = true;
  try {
    fs.symlinkSync(out, path.join(p, 'src', 'real', 'sub', 'out'), jn); // a link leaving the real directory
    fs.symlinkSync(path.join(p, 'src', 'real'), path.join(p, 'src', 'lnk'), jn); // a start that is a link to it
    fs.symlinkSync(path.join(p, 'src', 'clean'), path.join(p, 'src', 'lnk2'), jn); // a start that is a link to a clean directory
  } catch {
    made = false; // the platform cannot make them: skipped
  }
  if (made) {
    for (const c of ["find src/lnk/ -exec cat {} ';'", "find src/lnk/. -exec cat {} ';'", "find src/lnk -exec cat {} ';'", "find -H src/lnk -exec cat {} ';'", "find src/lnk/sub -exec cat {} ';'", "find src/lnk -exec grep -n x {} +", "find src/lnk/ -exec rm {} ';'"]) {
      assert.ok(dBash(p, c), `${c} must be refused`);
    }
    dNo(dBash(p, "find src/lnk/ -exec cat {} ';'"), PATHSPEC);
    dNo(dBash(p, "find src/lnk/. -exec cat {} ';'"), PATHSPEC);
    // a link start to a clean directory inside the project: the word rules decide (the start is inside, no link leaves it): allowed
    for (const c of ["find src/lnk2 -exec cat {} ';'", "find src/lnk2/ -exec cat {} ';'", "find src/lnk2/. -exec cat {} ';'"]) dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  }
  // a start that cannot be resolved is a doubt; a file start has nothing below it
  dNo(dBash(p, "find src/missing -exec cat {} ';'"), PATHSPEC);
  dOk(dBash(p, "find src/a.js -exec cat {} ';'"));
  // -H among all of find's own words in front of the start directories, the value of -D and of -O skipped
  for (const c of ["find -D tree -H src -exec cat {} ';'", "find -P -D tree -H src -exec cat {} ';'", "find -O2 -H src -exec cat {} ';'", "find -H -D tree src -exec cat {} ';'", "find -D tree -L src -exec cat {} ';'"]) {
    dNo(dBash(p, c), /^isolation\.subagents: -[HL] makes find follow links out of the project; use find -P instead\.$/, `${c} -> ${dBash(p, c)}`);
  }
  dOk(dBash(p, "find -D tree src/clean -exec cat {} ';'"), 'the start after -D <flags> is src/clean, not .');
  dOk(dBash(p, "find -D tree -H src -exec cat a.js ';'")); // no {}: no match is named
  dOk(dBash(p, 'find src/clean -exec grep -H x {} +')); // grep -H is not find -H
});

// b14: rm, rmdir, mv, unlink (and the PowerShell names) get the directory rule of git clean: an operand that is the project or holds
// or reaches .claude, .git or .mcp.json is refused with T-B10, also inside find -exec
test('confine on: rm, rmdir, mv and unlink refuse a directory operand that holds or reaches a protected name (T-B10) (b14)', () => {
  const p = withConfig({ commands: ['find', 'rm', 'rmdir', 'mv', 'unlink', 'Remove-Item', 'Move-Item', 'del', 'rd'] });
  fs.mkdirSync(path.join(p, 'src', 'tmp'), { recursive: true });
  fs.writeFileSync(path.join(p, 'src', 'a.js'), 'x');
  fs.mkdirSync(path.join(p, 'lib', '.claude'), { recursive: true });
  fs.mkdirSync(path.join(p, 'other'), { recursive: true });
  fs.mkdirSync(path.join(p, 'node_modules', '.cache'), { recursive: true });
  fs.mkdirSync(path.join(p, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(p, '.git'), { recursive: true });
  for (const c of ['rm -r .', 'rm -rf ./', 'rm -rf lib', 'rm -rf -- lib', 'rm -rf src lib', 'rmdir lib', 'unlink lib', 'mv lib other', 'mv other lib', 'mv src/a.js lib', 'mv -t lib src/a.js', 'mv --target-directory=lib src/a.js', "find src -exec rm -r . ';'", "find src -exec mv lib other ';'", "find src -exec rm -rf lib ';'"]) {
    dNo(dBash(p, c), PATHSPEC, c);
  }
  // inside find the text is the one of the command alone
  assert.equal(dBash(p, "find src -exec rm -r . ';'"), dBash(p, 'rm -r .'));
  assert.equal(dBash(p, 'find lib -exec rm {} ";"'), dBash(p, 'rm lib')); // the start directory takes the place of {}
  for (const c of ['rm -rf src/tmp', 'rm src/a.js', 'mv src/a.js src/b.js', 'rm -r node_modules/.cache', 'rmdir src/tmp', 'mv src other', 'rm -rf src', 'find src -exec rm {} ";"', 'find src -exec rm -r {} ";"']) {
    dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  }
  // PowerShell judges the words by the same rules; the parameters with a colon are read too
  for (const c of ['Remove-Item -Recurse -Force lib', 'Remove-Item -Recurse -Path:lib', 'Remove-Item -Recurse -LiteralPath lib', 'rm -r .', 'del lib', 'rd lib', 'Move-Item lib other', 'Move-Item -Path src/a.js -Destination lib']) {
    dNo(dPs(p, c), PATHSPEC, c);
  }
  for (const c of ['Remove-Item src/a.js', 'Remove-Item -Recurse -Force src/tmp', 'Move-Item -Path src/a.js -Destination src/b.js']) dOk(dPs(p, c), `${c} -> ${dPs(p, c)}`);
  // limits, not fixed: a glob operand is not expanded; cp -r, rsync, tar -x and unzip merge into a tree and are not judged by this rule
  dOk(dBash(p, 'rm -rf *'), 'a glob operand is not expanded (limit)');
});

// b12 step 2 (N-4, N-6): the rule "the words after -- are the paths the command changes" holds only for subcommands that take pathspecs
test('confine on: after -- only the pathspec subcommands name paths; any other git subcommand is pathless (T-B10) (b12 step 2, N-4, N-6)', () => {
  const p = withConfig({ commands: ['git', 'ls', 'cat'] });
  fs.mkdirSync(path.join(p, '.git'));
  fs.mkdirSync(path.join(p, 'src'));
  fs.writeFileSync(path.join(p, 'src', 'a.js'), 'x');
  fs.writeFileSync(path.join(p, 'src', 'b.js'), 'x');
  const refused = [
    'git merge -- other',
    'git cherry-pick -- other',
    'git rebase -- other',
    'git revert -- other',
    'git pull -- origin main',
    'git switch -- other',
    'git stash pop -- 0',
    'git stash apply -- 0',
    'git stash drop -- 0',
    'git stash branch -- x',
    'git branch -f -- main other',
    'git sparse-checkout set -- src',
    'git lfs install -- x',
    'git bisect start -- src',
    'git merge -- src', // an existing name after -- changes nothing about the rule
    'git switch -- src',
    'git stash pop -- src',
    'git stash pop src',
    'git unknown-sub -- src',
    'git archive -- src',
    // the words after -- of a pathspec subcommand must exist (a stash index, a branch name)
    'git stash push -- 0',
    'git checkout -- other',
    'git reset -- other',
    'git restore -- other',
    'git rm -- other',
    'git clean -fd -- other',
    'git mv -- src/a.js nodir/b.js', // the target needs an existing directory
    'git worktree add -- nodir/wt',
    'git worktree remove -- src', // worktree: only add
    'git worktree prune',
    'git stash push -m x -- missing.js',
    'git stash -m x -- src', // the first word is no action
    'git stash list -- src',
  ];
  for (const c of refused) dNo(dBash(p, c), PATHSPEC, c);
  assert.match(dBash(p, 'git merge -- other'), /^isolation\.subagents: git merge is a git path pattern/);
  assert.match(dBash(p, 'git stash pop -- 0'), /^isolation\.subagents: git stash pop is a git path pattern/);
  assert.match(dBash(p, 'git checkout -- other'), /^isolation\.subagents: other is a git path pattern/);
  for (const c of [
    'git add -- src/a.js',
    'git restore -- src/a.js',
    'git restore --staged -- src/a.js',
    'git stash push -m x -- src',
    'git stash push -- src/a.js',
    'git stash -- src',
    'git stash save -- src',
    'git rm -- src/a.js',
    'git commit -m x -- src/a.js',
    'git checkout -- src/a.js',
    'git checkout HEAD -- src/a.js',
    'git reset -- src/a.js',
    'git reset HEAD -- src/a.js',
    'git clean -fd -- src',
    'git mv src/a.js src/c.js',
    'git mv -- src/a.js src/c.js',
    'git worktree add -- wt2',
    'git worktree add -b nb -- wt2',
    'git log -- src/a.js',
    'git status -- src',
    'git diff -- src',
  ]) dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
});

// b12 step 3: the long options of grep and rg that take a value are known, so the pattern is still located
test('confine on (win32): the long options of grep and rg in daily use that take a value leave the pattern located (b12 step 3)', { skip: !WIN }, () => {
  const p = withConfig({ commands: [...GIT_LIST, 'rg', 'egrep'] });
  fs.mkdirSync(path.join(p, 'src'));
  const allowed = [
    'grep --color=auto "a: b" src',
    'grep --colour=always "a: b" src',
    'grep --color "a: b" src', // optional value, only attached: written alone it is no value
    'grep --max-count=5 "a: b" src',
    'grep --max-count 5 "a: b" src',
    'grep --context=2 "a: b" src',
    'grep --after-context 2 "a: b" src',
    'grep --before-context=2 "a: b" src',
    'grep --include="*.ts" "a: b" src',
    'grep --include "*.ts" "a: b" src',
    'grep --exclude="*.md" "a: b" src',
    'grep --exclude-dir=node_modules "a: b" src',
    'grep --binary-files=without-match "a: b" src',
    'grep --binary-files without-match "a: b" src',
    'rg --max-count=5 "a: b" src',
    'rg --max-count 5 "a: b" src',
    'rg --color=never "a: b" src',
    'rg --context=2 "a: b" src',
    'rg --after-context 2 "a: b" src',
    'rg --before-context=2 "a: b" src',
    'rg --glob "*.ts" "a: b" src',
    'rg --glob=*.ts "a: b" src',
    'rg --type ts "a: b" src',
    'rg --type-not=md "a: b" src',
    'rg --max-depth=2 "a: b" src',
    'rg -d 2 "a: b" src',
  ];
  for (const c of allowed) dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  const refused = [
    'grep --exclude-from "C: \\p" x src', // not on the list: it reads a file, so the pattern cannot be located
    'grep --max-count 5 x "C: \\Users\\x"', // the pattern is x, the next word a file
    'grep --max-count=5 x "C: \\Users\\x"',
    'grep --include="*.ts" x "C: \\Users\\x"',
    'rg --glob "*.ts" x "C: \\Users\\x"',
    'rg --max-depth 2 x "C: \\Users\\x"',
    'grep --color=auto x "C: \\Users\\x"',
    'grep --max=5 "a: b" src', // an abbreviation of a valued option is not mapped: not sure
    'grep --con=2 "a: b" src',
    'rg --glob "a: b" "C: \\x"', // the value of --glob is skipped, the first operand is the pattern, the second a file
    'grep --max-count "C: \\Users\\x"', // the value is skipped: no pattern operand is left to be text, the path stays a path
  ];
  for (const c of refused) dNo(dBash(p, c), /./, c);
});

test('confine on: pattern operands of find and grep that are one quoted piece are no paths; the others are judged as before (b8 step 6)', () => {
  const p = withConfig({ commands: [...GIT_LIST, 'echo'] });
  fs.mkdirSync(path.join(p, 'src'));
  fs.writeFileSync(path.join(p, 'src', 'config.ts'), 'x');
  const allowed = [
    'find src -name "*.test.ts" -not -path "*/node_modules/*"',
    "find src -name '*.test.ts' -not -path '*/node_modules/*'",
    'find . -path "*/node_modules" -prune -o -name "*.ts" -print',
    'find . -path "*/node_modules" -prune -o -name "*.ts" -print',
    'find src ! -name "*.js"',
    'find src -iname "*.TS" -ipath "*/Docs/*"',
    'find src -wholename "*/a/*" -o -regex ".*/b/.*"',
    'find . -not -path "*/.git/*" -name "*.md"',
    'grep -rn --include="*.ts" foo src',
    "grep -rn --exclude-dir='*/node_modules' foo .",
    'grep -rn --exclude="*/x/*.js" foo .',
    'grep -rn --exclude-dir=node_modules foo .',
    'grep -rn --include=*.ts foo src',
  ];
  for (const c of allowed) dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  const refused = [
    'find src -name {a,../outside/x}', // brace expansion makes several words
    'find src -name {a,/outside/x}',
    'find src -not -path */node_modules/*', // unquoted: judged as before (a glob in the directory part)
    'find . -path */node_modules -prune',
    'find src -name /outside/x',
    'find src -name ../outside',
    'find "*/src" -name "*.ts"', // the start directory is judged as before
    'find ../x -name "*.ts"',
    'grep -rn --include=*/x/*.js foo .',
    'grep -rn --exclude-dir=*/node_modules foo .',
    'grep -rn --include=src/*.js foo .',
    'grep --include "*/x" foo .', // the separate value is no attached one
    'echo -name "*/x/*"', // not find
    'cat -name "*/x/*"',
  ];
  for (const c of refused) dNo(dBash(p, c), /./, c);
});

test('confine on (win32): one letter, a colon and white space is no drive; x:y stays refused (b8 step 6)', { skip: !WIN }, () => {
  const p = withConfig({ commands: GIT_LIST });
  fs.mkdirSync(path.join(p, 'src'));
  fs.writeFileSync(path.join(p, 'src', 'config.ts'), 'x');
  for (const c of ['grep -n "a: b" src/config.ts', 'grep "a: b" src', 'grep -rn "x: y" src']) dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  // b10: `cat "a:<tab>b"` takes the word as a path (a drive-relative one), so it is no longer exempt: the exemption holds only in a
  // position that holds text (see the next test)
  for (const c of ['grep -n "x:y" src/config.ts', 'grep a:b src', 'cat C: ../x', 'cat "C: x/../../y"', 'cat "a:\tb"']) dNo(dBash(p, c), /./, c);
});

// b10 step 3: the one-letter-colon-space exemption holds only where the program reads text, never a path
test('confine on (win32): "a: b" is text only in a text position; elsewhere X: is a drive again (b10 step 3)', { skip: !WIN }, () => {
  const p = withConfig({ commands: [...GIT_LIST, 'grep', 'egrep', 'rg', 'echo', 'printf'] });
  fs.mkdirSync(path.join(p, 'src'));
  fs.writeFileSync(path.join(p, 'src', 'config.ts'), 'x');
  const allowed = [
    'grep -n "a: b" src/config.ts',
    'grep -e "a: b" src',
    'grep --regexp "a: b" src',
    'grep --regexp="a: b" src',
    'egrep -rn "a: b" src',
    'rg "key: value" src',
    'rg -e "key: value" src',
    'git log --grep "fix: x"',
    'git log --grep="fix: x"',
    'git log -S "fix: x"',
    'echo "note: x"',
    'printf "%s" "note: x"',
  ];
  for (const c of allowed) dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
  const refused = [
    'cat "C: \\Users\\x\\secret"',
    'cat "C: /Users/x/secret"',
    'grep x "C: \\Users\\x"', // the second operand is a file
    'grep -n x "C: \\Users\\x"',
    'rg -e x "C: /Users/x"', // -e gives the pattern: every operand is a file
    'grep -e x "C: \\Users\\x"',
    'grep -f "C: \\pats" src', // the value of -f is a file
    'grep -e x -f "C: \\pats" src',
    'git log "C: \\Users\\x"',
    'git log --grep x "C: \\Users\\x"',
    // an option this reader does not know may take the next word as its value: then no word is known to be the pattern
    'grep --exclude-from "C: \\pats" x src',
    'rg --file-type "C: \\x" x src',
    // b11 step 1: a long option with = is known only by an exact name; an abbreviation is mapped only to --regexp or --file
    'grep --reg=x "C: \\Users\\x"', // --reg is --regexp: the pattern is given, the operand is a file
    'grep --regex x "C: \\Users\\x"',
    'grep --colour=always x "C: \\Users\\x"', // b12: --colour is a known option now; the pattern is x, the operand a file
    'grep --unknown=1 "a: b" src',
    'grep --fil=x "a: b" src', // --fil is ambiguous (--file, --files-with-matches, ...)
    'rg --reg=x "C: \\x"', // for rg --reg also fits --regex-size-limit: not sure
    'git blame -S "C: \\revs" src/a.js', // blame -S reads a file
    'git blame --grep "C: \\x" src/a.js',
    'git blame -G "C: \\x" src/a.js',
    'git --no-pager blame -S "C: \\revs" src/a.js',
    'git log --grep x -- "C: \\x"', // the words after -- are paths (b11 addition b)
    'git log -- --grep "C: \\x"',
    // b11 addition a: a short bundle is walked like getopt does
    'grep -eA "C: \\Users\\x"', // e takes A as its value: the pattern is A, the next word is a file
    'grep -fe "C: \\x" src', // f takes e as its value (a pattern file): the operand is a file
    'rg -je "C: \\x"', // j takes e (not a number): not sure
    'grep -A "a: b" "C: \\x"',
  ];
  for (const c of refused) dNo(dBash(p, c), /./, c);
  const allowed2 = [
    'grep --regexp="a: b" src',
    'grep --reg="a: b" src', // mapped: --regexp, the pattern is text
    'grep --regex "a: b" src',
    'git log --grep "fix: x"',
    'git show -S "a: b"',
    'git diff -G "a: b"',
    'git --no-pager log --grep "fix: x"',
    'grep -A 3 "a: b" src', // b11 addition a
    'grep -ie "a: b" src',
    'grep -m5 "a: b" src',
    'grep -m 5 "a: b" src', // b10 listed it as refused (-m unknown); the bundle walk now knows -m takes the next word
    'grep -nA3 "a: b" src',
    'rg -ie "a: b" src',
    'rg -g "*.ts" "a: b" src',
  ];
  for (const c of allowed2) dOk(dBash(p, c), `${c} -> ${dBash(p, c)}`);
});

test('confine on: the two odd texts of the git path rule name the right reason (L-7)', () => {
  const p = withConfig({});
  fs.mkdirSync(path.join(p, 'src'));
  dNo(dBash(p, 'git show -o.claude/x'), /^isolation\.subagents: \.claude\/x is inside a \.claude directory \(or is \.mcp\.json\)/);
  dNo(dBash(p, 'git log -o.git/x'), /^isolation\.subagents: \.git\/x is inside a \.git directory/);
  // still refused, as before (any attached value with a slash is judged by what follows the first slash too)
  dNo(dBash(p, 'git show -osrc/x'), /./);
  dNo(dBash(p, 'git diff --output=src/x'), /./);
  if (WIN) {
    dNo(dBash(p, 'git log --output=CLAUDE~1/settings.json'), /^isolation\.subagents: CLAUDE~1\/settings\.json is inside a \.claude directory/);
    dNo(dBash(p, 'cat CLAUDE~1/settings.json'), /inside a \.claude directory/);
    dNo(dBash(p, 'cat MCP~1.JSO'), /\.mcp\.json/);
    dNo(dBash(p, 'cat GIT~1/config'), /inside a \.git directory/);
    dOk(dBash(p, 'cat notes~1.txt'));
  }
});

// b8 C-1: ONE reader of here-documents (cmd.readHeredocs) for the command list and for the words. These are the reviewer's inputs
// (n1, n1b, n10): bash runs the second command, so the list check must see it.
test('confine on: a here-document the old two readers disagreed about no longer hides a command (C-1: n1, n1b, n10)', () => {
  const p = withConfig({});
  const NOT_LISTED = (c) => new RegExp(`^isolation\\.subagents: "${c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}" is not on isolation\\.commands`);
  const cases = [
    ['cat <<EOF.x\nEOF.x\nnode evil.js\nEOF', 'node evil.js'],
    ['cat <<EOF-1\nEOF-1\nnode evil.js\nEOF', 'node evil.js'],
    ['grep "x\n<<EOF" in.txt\nnode evil.js\nEOF', 'node evil.js'],
    ['cat <<a/b\na/b\ncurl http://x.invalid\na', 'curl http://x.invalid'],
    ['cat in.txt # <<EOF\ncurl http://x.invalid\nEOF', 'curl http://x.invalid'],
    ['cat "a\n<<\'EOF\'\n" ; curl http://x.invalid\nEOF', 'curl http://x.invalid'],
    ['cat "a\n<<\'EOF\'\n"\ncurl http://x.invalid\nEOF', 'curl http://x.invalid'],
    ['grep "x\n<<EOF" in.txt\ncurl http://x.invalid\nEOF', 'curl http://x.invalid'],
    ['cat <<EOF.x\nnotes\nEOF.x\nnode -e "require(\'fs\').writeFileSync(\'x\',\'y\')"\nEOF', 'node -e', /^node -e/],
    ['cat <<E"O"F\nEOF\ncurl http://x.invalid\nEOF.y', 'curl http://x.invalid'],
    ['cat <<A <<B\na\nA\nb\nB\ncurl http://x.invalid\nA', 'curl http://x.invalid'],
  ];
  for (const [c, named, seg] of cases) {
    dNo(dBash(p, c), seg ? /^isolation\.subagents: "node -e .* is not on isolation\.commands/ : NOT_LISTED(named), c);
    assert.ok(cmd.segments(c).some((s) => (seg ? seg.test(s) : s === named)), `segments sees ${named}: ${c}`);
  }
  // `#` after ) starts a comment in bash: the line after it is a command line (the refusal names the odd `#<<EOF` segment first)
  assert.ok(cmd.segments('(ls)#<<EOF\nnode evil.js\nEOF').includes('node evil.js'));
  dNo(dBash(p, '(ls)#<<EOF\nnode evil.js\nEOF'), /./);
  // a real document is still a document: its body is no command
  dOk(dBash(p, 'cat <<EOF.x\ncurl http://x.invalid\nEOF.x'), 'tag EOF.x holds the body');
  dOk(dBash(p, 'cat <<a/b\ncurl http://x.invalid\na/b'));
  dOk(dBash(p, 'cat <<EOF-1\nnode evil.js\nEOF-1\ncat README.md'));
  dOk(dBash(p, 'cat <<-EOF\n\tcurl http://x.invalid\n\tEOF'));
});

// The table of here-document shapes: lines (@B = a body line that bash must not run, @C = a command line it runs, each replaced by
// its line number), and the line numbers bash treats as body or terminator (written by hand). `unsure` shapes are those the reader
// declines to judge: nothing is dropped there, whatever bash does. `bash: false` shapes are not run through bash. `variant`: one of the extra texts
// of cmd.extraTexts (a line ending in a backtick joined to the next, quotes dropped) breaks the quote balance, the reader is not sure
// there and keeps the body lines as command lines, so segments() may show them (the safe side); the two readers still agree.
const TAB = '\t';
const HEREDOC_TABLE = [
  ['plain', ['cat <<EOF', 'echo @B', 'EOF', 'echo @C'], [1, 2]],
  ['single-quoted tag', ["cat <<'EOF'", 'echo @B $(x)', 'EOF', 'echo @C'], [1, 2]],
  ['double-quoted tag', ['cat <<"EOF"', 'echo @B', 'EOF', 'echo @C'], [1, 2]],
  ['backslash tag', ['cat <<\\EOF', 'echo @B', 'EOF', 'echo @C'], [1, 2]],
  ['a blank between << and the tag', ['cat << EOF', 'echo @B', 'EOF', 'echo @C'], [1, 2]],
  ['<<- strips leading tabs of the terminator', ['cat <<-EOF', `${TAB}${TAB}echo @B`, `${TAB}EOF`, 'echo @C'], [1, 2]],
  ['<<- does not strip spaces', ['cat <<-EOF', 'echo @B', '  EOF', 'echo @B', 'EOF', 'echo @C'], [1, 2, 3, 4]],
  ['a terminator with a trailing blank is no terminator', ['cat <<EOF', 'echo @B', 'EOF ', 'echo @B', 'EOF', 'echo @C'], [1, 2, 3, 4]],
  ['tag with a dot', ['cat <<EOF.x', 'EOF.x', 'echo @C', 'EOF'], [1]],
  ['tag with a dash', ['cat <<EOF-1', 'EOF-1', 'echo @C', 'EOF'], [1]],
  ['tag with a slash', ['cat <<a/b', 'a/b', 'echo @C', 'a'], [1]],
  ['quote removal in the tag', ['cat <<E"O"F', 'echo @B', 'EOF', 'echo @C'], [1, 2]],
  ['an empty line in the body', ['cat <<EOF', '', 'echo @B', 'EOF', 'echo @C'], [1, 2, 3]],
  ['two documents on one line', ['cat <<A <<B', 'echo @B', 'A', 'echo @B', 'B', 'echo @C'], [1, 2, 3, 4]],
  ['<<- and << on one line', ['cat <<-A <<B', `${TAB}echo @B`, `${TAB}A`, 'echo @B', 'B', 'echo @C'], [1, 2, 3, 4]],
  ['a document in a pipeline', ['cat <<EOF | cat', 'echo @B', 'EOF', 'echo @C'], [1, 2]],
  ['a command after the operator on its line', ['cat <<EOF && echo @C', 'echo @B', 'EOF'], [1, 2]],
  ['a command before the operator on its line', ['echo @C; cat <<EOF', 'echo @B', 'EOF'], [1, 2]],
  ['a redirect before the operator', ['cat >/dev/null <<EOF', 'echo @B', 'EOF', 'echo @C'], [1, 2]],
  ['a file descriptor before the operator', ['cat 0<<EOF', 'echo @B', 'EOF', 'echo @C'], [1, 2]],
  ['inside $( )', ['x=$(cat <<EOF', 'echo @B', 'EOF', ')', 'echo @C'], [1, 2]],
  ['inside backticks', ['x=`cat <<EOF', 'echo @B', 'EOF', '`', 'echo @C'], [1, 2], { variant: true }],
  ['inside ( )', ['(cat <<EOF', 'echo @B', 'EOF', ')', 'echo @C'], [1, 2]],
  ['inside $( ) in double quotes', ['echo "$(cat <<EOF', 'echo @B', 'EOF', ')"', 'echo @C'], [1, 2]],
  ['after then', ['if true; then cat <<EOF', 'echo @B', 'EOF', 'fi', 'echo @C'], [1, 2]],
  ['the body holds another operator', ['cat <<EOF', 'cat <<EOF2 @B', 'EOF', 'echo @C'], [1, 2]],
  ['an unbalanced quote in a quoted body', ["cat <<'EOF'", 'echo "@B', 'EOF', 'echo @C'], [1, 2]],
  ['a continued opening line', ['cat <<EOF \\', '  | cat', 'echo @B', 'EOF', 'echo @C'], [2, 3]],
  ['an ANSI-C string before the operator', ["cat $'it\\'s' <<EOF", 'echo @B', 'EOF', 'echo @C'], [1, 2], { variant: true }],
  ['an operator in double quotes, then a real one', ['echo "<<X" <<EOF', 'echo @B', 'EOF', 'echo @C'], [1, 2]],
  ['CRLF line ends', ['cat <<EOF\r', 'echo @B\r', 'EOF\r', 'echo @C\r'], [1, 2], { bash: false }],
  ['a here-string is no document', ['cat <<< foo', 'echo @C', 'EOF'], []],
  ['an operator after a backslash is no operator', ['echo \\<<EOF', 'echo @C', 'EOF'], []],
  ['an operator in a comment', ['echo hi # <<EOF', 'echo @C', 'EOF'], []],
  ['an operator in a comment after )', ['(echo @C)#<<EOF', 'echo @C', 'EOF'], []],
  ['an operator in a single-quoted string over a line break', ["echo 'a", '<<EOF', "b'", 'echo @C', 'EOF'], []],
  ['an operator in a double-quoted string over a line break', ['echo "a', '<<EOF"', 'echo @C', 'EOF'], []],
  ['no closing line', ['cat <<EOF', 'echo @C', 'echo @C'], [], { unsure: true }],
  ['a tag with a variable', ['cat <<$X', 'echo @C', '$X'], [], { unsure: true }],
  ['a tag with a substitution', ['cat <<$(x)', 'echo @C', '$(x)'], [], { unsure: true }],
  ['(( ) arithmetic before the operator', ['((a=1)); cat <<EOF', 'echo @C', 'EOF'], [], { unsure: true }],
  ['a quote left open on the operator line', ['cat <<EOF "a', 'echo @C', 'EOF'], [], { unsure: true }],
  // b10 step 4: bash 5.3 ends a document opened inside $( ) or backticks at a line that is the tag directly followed by ) or a backtick
  ['the tag and ) on a line, inside $( )', ['x=$(cat <<EOF', 'echo @B', 'EOF)', 'echo @C', 'cat <<EOF', 'EOF'], [], { unsure: true }],
  ['the tag and ) on a line, inside $( ), <<-', ['x=$(cat <<-EOF', `${TAB}echo @B`, `${TAB}EOF)`, 'echo @C', 'cat <<EOF', 'EOF'], [], { unsure: true }],
  ['the tag and a backtick on a line, inside backticks', ['x=`cat <<EOF', 'echo @B', 'EOF`', 'echo @C', 'cat <<EOF', 'EOF'], [], { unsure: true }],
  ['the tag and a backtick on a line, inside backticks, <<-', ['x=`cat <<-EOF', `${TAB}echo @B`, `${TAB}EOF\``, 'echo @C', 'cat <<EOF', 'EOF'], [], { unsure: true }],
  ['the tag and ) on a line, inside ( )', ['(cat <<EOF', 'echo @B', 'EOF)', 'echo @C', 'cat <<EOF', 'EOF'], [], { unsure: true }],
  ['the tag and ) after the exact terminator is no doubt', ['x=$(cat <<EOF', 'echo @B', 'EOF', 'EOF)', 'echo @C'], [1, 2]],
];

const bashPath = () => [process.env.GHORC_TEST_BASH, 'C:\\Program Files\\Git\\bin\\bash.exe', '/bin/bash', '/usr/bin/bash'].find((b) => b && fs.existsSync(b));

test('here-documents: the two entry points drop the lines bash treats as body, and bash agrees (C-1 agreement table)', () => {
  assert.ok(HEREDOC_TABLE.length >= 30, `${HEREDOC_TABLE.length} shapes`);
  const bash = bashPath();
  for (const [name, raw, dropped, opts = {}] of HEREDOC_TABLE) {
    const lines = raw.map((l, k) => l.replace(/@B/g, `B${k}`).replace(/@C/g, `C${k}`));
    const text = lines.join('\n');
    const kept = lines.filter((_l, k) => !dropped.includes(k));
    // entry 1: cmd.stripHeredocs (the command list) and entry 2: confine's words
    assert.deepEqual(cmd.stripHeredocs(text).split('\n'), kept, `stripHeredocs: ${name}`);
    assert.deepEqual(confine.heredocs(text).words.split('\n'), kept, `confine words: ${name}`);
    const seen = cmd.segments(text).join('\n');
    for (let k = 0; k < lines.length; k++) {
      if (raw[k].includes('@C')) assert.ok(seen.includes(`C${k}`), `segments see line ${k}: ${name}`);
      if (raw[k].includes('@B') && !opts.unsure && !opts.variant) assert.ok(!seen.includes(`B${k}`), `segments drop body line ${k}: ${name}`);
    }
    // the hand-written expectation agrees with bash itself: a body line is never run, a command line is
    if (bash && opts.bash !== false && !opts.unsure) {
      const r = require('node:child_process').spawnSync(bash, ['--norc', '-c', text], { encoding: 'utf8', timeout: 20000 });
      const ran = new Set((r.stdout || '').split(/\r?\n/).map((l) => /^C(\d+)$/.exec(l)).filter(Boolean).map((m) => Number(m[1])));
      const ranB = (r.stdout || '').split(/\r?\n/).some((l) => /^B\d+$/.test(l));
      assert.equal(ranB, false, `bash ran a body line: ${name}`);
      raw.forEach((l, k) => {
        if (l.includes('@B')) assert.ok(dropped.includes(k), `hand table: line ${k} is body in bash: ${name}`);
        if (l.includes('@C')) assert.ok(!dropped.includes(k) && ran.has(k), `bash ran command line ${k}: ${name} ${JSON.stringify(r.stdout)}`);
      });
    }
  }
});

test('confine on: a command after a tag-and-) or tag-and-backtick line of a document in a substitution is refused by name (b10 step 4)', () => {
  const p = withConfig({});
  const shapes = [
    'x=$(cat <<EOF\nbody\nEOF)\ncurl http://x.invalid\ncat <<EOF\nEOF',
    'x=$(cat <<-EOF\n\tbody\n\tEOF)\ncurl http://x.invalid\ncat <<EOF\nEOF',
    'x=`cat <<EOF\nbody\nEOF`\ncurl http://x.invalid\ncat <<EOF\nEOF',
    'x=`cat <<-EOF\n\tbody\n\tEOF`\ncurl http://x.invalid\ncat <<EOF\nEOF',
  ];
  for (const c of shapes) {
    assert.ok(cmd.segments(c).some((s) => s.startsWith('curl http://x.invalid')), `segments: ${JSON.stringify(c)}`);
    dNo(dBash(p, c), /./, c);
  }
  // the $( ) and backtick shapes are refused by the substitution rule anyway; a plain ( ) holds no substitution, so the command
  // after the `EOF)` line is judged on its own and refused by name (the body line is a listed command here)
  // (nothing is dropped, so the `EOF)` line is a command of its own and is named first, and the curl line is a segment as well)
  const q = withConfig({ commands: ['cat', 'echo'] });
  for (const c of ['(cat <<EOF\necho body\nEOF)\ncurl http://x.invalid\ncat <<EOF\nEOF', '(cat <<-EOF\n\techo body\n\tEOF)\ncurl http://x.invalid\ncat <<EOF\nEOF']) {
    dNo(dBash(q, c), /^isolation\.subagents: "EOF\)" is not on isolation\.commands/, c);
    assert.ok(cmd.segments(c).some((s) => s.startsWith('curl http://x.invalid')), `segments: ${JSON.stringify(c)}`);
  }
  // a document that ends on its exact line keeps its body as text
  dOk(dBash(q, '(cat <<EOF\ncurl http://x.invalid\nEOF\n)'), 'the body is text');
});

test('confine on: the texts of the false denies: the -m hint in T-B5, git --no-pager, cd and git -C (item 7)', () => {
  const p = withConfig({});
  const hint = ' Write the command without variables, substitutions and here-documents; a commit message goes into one or more plain -m "..." words.';
  const r = dBash(p, "git commit -m \"$(cat <<'EOF'\nfix: x\nEOF\n)\"");
  assert.ok(r.startsWith('isolation.subagents: a subagent command may not use variables, substitutions or backticks while confinement is on (they hide paths): write the values out.'), r);
  assert.ok(r.endsWith(hint), r);
  for (const c of ['git --no-pager log -5', 'git --no-pager status', 'git --no-pager diff HEAD~1 -- src', 'git --no-pager show HEAD']) dOk(dBash(p, c), c);
  dNo(dBash(p, 'git --no-pager push'), /^isolation\.subagents: "git --no-pager push" is not on isolation\.commands/);
  dNo(dBash(p, 'git --no-pager --no-pager log'), /is not on isolation\.commands/);
  const add = ' Run the command from the project directory and name paths from there.';
  for (const c of ['cd sub && git status', 'cd sub', 'git -C sub status', 'git -C sub log -1']) {
    const t = dBash(p, c);
    assert.match(t, /^isolation\.subagents: ".*" is not on isolation\.commands, so a subagent may not run it while confinement is on\. Report back to the lead, or the owner adds the command to isolation\.commands\./);
    assert.ok(t.endsWith(add), `${c} -> ${t}`);
  }
  const plain = dBash(p, 'curl https://x');
  assert.ok(plain.endsWith('the owner adds the command to isolation.commands.'), plain);
  assert.ok(!plain.includes('Run the command from'));
  assert.ok(confine.profileText(dBash(p, 'git -C sub status')).endsWith(add));
});

test('confine on: allowTools patterns match the whole tool name (finding 13)', () => {
  const p = withConfig({ allowTools: ['mcp__docs', 'mcp__wiki__.*', 'WebFetch|WebSearch'] });
  dOk(decide(p, 'mcp__docs', {}));
  dNo(decide(p, 'mcp__docs_admin__write', {}), /is not available to a subagent/);
  dNo(decide(p, 'x_mcp__docs', {}), /is not available to a subagent/);
  dOk(decide(p, 'mcp__wiki__read', {}));
  dOk(decide(p, 'mcp__wiki__', {}));
  dNo(decide(p, 'mcp__wikix__read', {}), /is not available to a subagent/);
  dOk(decide(p, 'WebFetch', { url: 'https://x' }));
  dOk(decide(p, 'WebSearch', { query: 'x' }));
  dNo(decide(p, 'WebSearchX', { query: 'x' }), /is not available to a subagent/);
});

test('confine on (win32): a ":" in a path after the drive is refused for tools; a stream type or a cut protected name for words (finding 4, b7)', { skip: !WIN }, () => {
  const p = withConfig({ commands: [...GIT_LIST, 'echo', 'type', 'npm run test:unit', 'pytest'] });
  const T = /^isolation\.subagents: .+ has a ":" inside a file name \(an NTFS stream name\), which a subagent may not use\.$/;
  for (const rel of ['.mcp.json::$DATA', 'sub\\.mcp.json::$DATA', '.mcp.json:x', 'a.txt:s', '.claude\\ghorc.json::$DATA', 'x::$INDEX_ALLOCATION\\y']) {
    dNo(decide(p, 'Write', { file_path: path.join(p, rel), content: '{}' }), T, rel);
    dNo(decide(p, 'Read', { file_path: path.join(p, rel) }), T, `Read ${rel}`);
  }
  dNo(decide(p, 'Write', { file_path: `${p}\\.mcp.json::$DATA`.replace(/\\/g, '/'), content: '{}' }), T);
  dNo(decide(p, 'Write', { file_path: `\\\\?\\${p}\\.mcp.json:x`, content: '{}' }), T);
  dNo(decide(p, 'Write', { file_path: `file:///${p.replace(/\\/g, '/')}/.mcp.json:x`, content: '{}' }), T);
  // plain Windows paths: backslashes and forward slashes
  dOk(decide(p, 'Write', { file_path: path.join(p, 'a.txt'), content: 'x' }));
  dOk(decide(p, 'Write', { file_path: `${p.replace(/\\/g, '/')}/a.txt`, content: 'x' }));
  dOk(decide(p, 'Read', { file_path: `\\\\?\\${path.join(p, 'a.txt')}` }));
  // shell words and redirect targets (b7): a ":" alone is text; a stream type is refused as a stream name, a ":" cut off a protected or
  // outside name is refused as that name
  const PROT = /is inside a \.claude directory \(or is \.mcp\.json\)/;
  const GITD = /is inside a \.git directory/;
  for (const c of ['cat > x.txt::$DATA', 'type nul > x.txt::$DATA', 'cat a::$data', 'cat d::$INDEX_ALLOCATION', 'cat > sub\\.mcp.json::$DATA', 'git diff --output=x.txt::$DATA']) {
    dNo(dBash(p, c), T, c);
    dNo(dPs(p, c), T, `ps ${c}`);
  }
  for (const c of ['cat .mcp.json:x', 'cat > .mcp.json:x', 'echo x > .mcp.json:x', 'cat sub/.mcp.json:s', 'git restore .mcp.json:x', 'git diff --output=.mcp.json:x', 'git diff --output .mcp.json:x', 'cat > .claude:x/settings.json', 'cat > .claude:x/ghorc.json']) {
    dNo(dBash(p, c), PROT, c);
    dNo(dPs(p, c), /./, `ps ${c}`); // PowerShell may refuse a name:rest word earlier, as a provider drive (R18, unchanged): any deny
  }
  dNo(dBash(p, 'cat > .git:x/config'), GITD);
  dNo(dBash(p, 'git restore .git:x/config'), GITD);
  dNo(dBash(p, 'grep a:b ../x'), /outside the project/); // the cut form leaves the project
  dNo(dBash(p, 'cat ..:x/..'), /outside the project/);
  dOk(dBash(p, 'grep "a: b" src')); // b8 step 6: one letter, a colon and white space is text, not a drive (was refused in b7)
  dNo(dBash(p, 'grep "a:b" src'), /outside the project/); // without white space a one-letter name before the colon is a drive (drive-relative path)
  assert.match(dBash(p, 'cat > .mcp.json:x'), /^isolation\.subagents: \.mcp\.json:x is inside/, 'the text shows the word as written');
  // ordinary colons
  for (const c of [
    'grep "TODO: " src',
    'grep "ab: b" src',
    'npm run test:unit',
    'pytest tests/a.py::test_x',
    'git commit -m fix:x',
    'git commit -m "fix: x"',
    'git show HEAD:src/a.js',
    'git show HEAD:.mcp.json',
    'git log --format=fix:x',
    'git log --pretty=format:%h',
    'cat a/b:c/d.txt',
    'cat > ab:c.txt',
  ]) {
    dOk(dBash(p, c), c);
    // in PowerShell test:unit and ab:c.txt are provider-drive words and :: is a provider path mark (R18, unchanged)
    if (!['npm run test:unit', 'cat > ab:c.txt'].includes(c) && !c.includes('::')) dOk(dPs(p, c), `ps ${c}`);
  }
  assert.match(confine.profileText(dBash(p, 'cat > x.txt::$DATA')), /^worker profile: .+ has a ":" inside a file name \(an NTFS stream name\), which a profiled worker may not use\.$/);
});

test('confine on (posix): a ":" in a file name stays allowed (finding 4, the other platform)', { skip: WIN }, () => {
  const p = withConfig({});
  dOk(decide(p, 'Write', { file_path: path.join(p, 'a:b.txt'), content: 'x' }));
  dOk(decide(p, 'Read', { file_path: path.join(p, 'a:b.txt') }));
  dOk(dBash(p, 'cat a:b.txt'));
  dNo(decide(p, 'Write', { file_path: path.join(p, '.mcp.json'), content: '{}' }), /\.mcp\.json/); // the real name keeps its refusal
});

test('confine on: no process is spawned for a subagent call in a project that never opted in (finding 11)', () => {
  const preload = path.join(TEST_TMP, 'count-spawns.cjs');
  const logFile = path.join(TEST_TMP, `spawns-${process.pid}.txt`);
  fs.writeFileSync(
    preload,
    "const cp = require('node:child_process');\nlet n = 0;\n" +
      "for (const k of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {\n  const o = cp[k];\n  cp[k] = function (...a) {\n    n++;\n    return o.apply(this, a);\n  };\n}\n" +
      "process.on('exit', () => require('node:fs').appendFileSync(process.env.SPAWN_LOG, String(n) + '\\n'));\n",
  );
  const count = (project, extraEnv = {}) => {
    fs.rmSync(logFile, { force: true });
    const r = runScript(
      'context-guard.cjs',
      { hook_event_name: 'PreToolUse', session_id: sid(), agent_id: 'a1', tool_name: 'Read', tool_input: { file_path: path.join(project, 'x.txt') }, cwd: project },
      { env: { CLAUDE_PROJECT_DIR: '', NODE_OPTIONS: `--require ${JSON.stringify(preload.split(path.sep).join('/'))}`, SPAWN_LOG: logFile, ...extraEnv } },
    );
    allowed(r);
    if (HOOK_BIN) return fs.existsSync(logFile) ? -1 : 0; // ghorc 2: a native process with no node in it, which starts no process at all
    return Number(fs.readFileSync(logFile, 'utf8').trim().split('\n').pop());
  };
  const bare = bareProject();
  assert.equal(count(bare), 0, 'no .git, no config');
  const withGit = bareProject();
  fs.mkdirSync(path.join(withGit, '.git'));
  assert.equal(count(withGit), 0, 'a .git directory, no config');
  fs.mkdirSync(path.join(withGit, 'sub'));
  assert.equal(count(path.join(withGit, 'sub')), 0, 'a subdirectory of such a repository');
  const linked = bareProject();
  fs.writeFileSync(path.join(linked, '.git'), 'gitdir: /nonexistent/.git/worktrees/x\n');
  if (HOOK_BIN) assert.equal(count(linked), 0, 'ghorc 2 reads .git and commondir, it never asks git (plan 1.1)');
  else assert.ok(count(linked) >= 1, 'a linked worktree (.git is a file) still asks git for the main checkout');
});

test('confine on: the off switch: a session that saw the key on stays confined (finding 2)', () => {
  const out = outsideDir();
  const read = { file_path: path.join(out, 'f.txt') };
  const rec = (s) => path.join(TEST_TMP, s, 'confine-on.json');
  // the config file is deleted
  const p = withConfig({});
  const s1 = sid();
  denied(sub(p, 'Read', read, { session_id: s1 }), /is outside the project/);
  assert.ok(fs.existsSync(rec(s1)), 'the record is in the ghorc tmp dir, under the session id');
  const stored = JSON.parse(fs.readFileSync(rec(s1), 'utf8'));
  assert.equal(stored.isolation.subagents, 'on');
  fs.rmSync(path.join(p, '.claude', 'ghorc.json'));
  denied(sub(p, 'Read', read, { session_id: s1 }), /is outside the project/);
  denied(sub(p, 'WebFetch', { url: 'https://x' }, { session_id: s1 }), /is not available to a subagent/);
  allowed(sub(p, 'Read', read, { session_id: sid() })); // a new session never saw it on
  // the key is set to "off"
  const q = withConfig({});
  const s2 = sid();
  denied(sub(q, 'Read', read, { session_id: s2 }), /is outside the project/);
  fs.writeFileSync(path.join(q, '.claude', 'ghorc.json'), JSON.stringify({ isolation: { subagents: 'off' } }));
  denied(sub(q, 'Read', read, { session_id: s2 }), /is outside the project/);
  allowed(sub(q, 'Read', read, { session_id: sid() }));
  // the file is replaced by one that does not parse, or is empty
  fs.writeFileSync(path.join(q, '.claude', 'ghorc.json'), '{ not json');
  denied(sub(q, 'Read', read, { session_id: s2 }), /is outside the project/);
  fs.writeFileSync(path.join(q, '.claude', 'ghorc.json'), '');
  denied(sub(q, 'Read', read, { session_id: s2 }), /is outside the project/);
  // the record keeps the configuration that was seen on: its command list
  const w = withConfig({ commands: ['cat'] });
  const s3 = sid();
  allowed(bash(w, 'cat a.txt', { session_id: s3 }));
  fs.rmSync(path.join(w, '.claude', 'ghorc.json'));
  allowed(bash(w, 'cat a.txt', { session_id: s3 }));
  denied(bash(w, 'ls', { session_id: s3 }), /is not on isolation\.commands/);
  // an invalid file with the key on is still T-B7
  const v = withConfig({});
  const s4 = sid();
  denied(sub(v, 'Read', read, { session_id: s4 }), /is outside the project/);
  fs.writeFileSync(path.join(v, '.claude', 'ghorc.json'), '{"isolation":{"subagents":"on"},"tabs":{"maxWorkers":"x"}}');
  denied(sub(v, 'Read', read, { session_id: s4 }), /\.claude\/ghorc\.json is invalid/);
  // never on: no state file at all
  const n1 = tmpProject({});
  const s5 = sid();
  allowed(sub(n1, 'Read', read, { session_id: s5 }));
  const n2 = tmpProject({ isolation: { subagents: 'off' } });
  const s6 = sid();
  allowed(sub(n2, 'Read', read, { session_id: s6 }));
  const n3 = bareProject();
  const s7 = sid();
  allowed(sub(n3, 'Read', read, { session_id: s7 }));
  for (const s of [s5, s6, s7]) assert.ok(!fs.existsSync(rec(s)) && !fs.existsSync(path.join(TEST_TMP, s)), `no state for a session that never saw the key on (${s})`);
  // a call without a session id keeps no record and is confined only while the file says so
  const x = withConfig({});
  denied(sub(x, 'Read', read, { session_id: undefined }), /is outside the project/);
  fs.rmSync(path.join(x, '.claude', 'ghorc.json'));
  allowed(sub(x, 'Read', read, { session_id: undefined }));
});

// ---- directory changes inside one command line (0.14.1: cd, pushd, popd, git -C) --------------------------------------------------------

// A project with the places the tests move between: docs/nested and lib/deep hold a .claude (a name the rules protect), lib/plain
// does not, a/b/c/lnk is a link to src (so `..` from inside it is not the lexical parent).
function cdProject(commands) {
  const p = withConfig(commands ? { commands } : {});
  const mk = (rel, body = 'x') => {
    const f = path.join(p, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  };
  fs.mkdirSync(path.join(p, '.git'));
  for (const rel of ['.claude/settings.json', '.claude/worktrees/x/f.txt', 'src/a.js', 'src/sub/b.js', 'src/README.md', 'README.md', 'x.txt', 'a.tar', 'docs/nested/.claude/s.json', 'lib/deep/.claude/x', 'lib/plain/p.txt']) mk(rel);
  mk('.mcp.json', '{}');
  fs.mkdirSync(path.join(p, 'a', 'b', 'c'), { recursive: true });
  fs.symlinkSync(path.join(p, 'src'), path.join(p, 'a', 'b', 'c', 'lnk'), WIN ? 'junction' : 'dir');
  return p;
}
const CD_LIST = [...GIT_LIST, 'git', 'cd', 'pushd', 'popd', 'rm', 'echo', 'printf', 'true', 'false', ':', 'exit', 'test', 'make', 'npm', 'tar', 'env', 'builtin', 'command', 'time', './run.sh'];
const PS_CD_LIST = ['Set-Location', 'sl', 'cd', 'chdir', 'Push-Location', 'pushd', 'Pop-Location', 'popd', 'Remove-Item', 'Get-Content', 'Get-ChildItem', 'Write-Output', 'Write-Host', 'exit', 'git', 'ls', 'cat', 'find'];
const T_CLAUDE = /^isolation\.subagents: .+ is inside a \.claude directory \(or is \.mcp\.json\), which a subagent may not change outside ghorc-out and worktrees/;
const T_GIT = /^isolation\.subagents: .+ is inside a \.git directory, which a subagent's commands may not name/;
const T_OUT = /^isolation\.subagents: the command names .+, outside the project \(/;
const T_VARS = /^isolation\.subagents: a subagent command may not use variables, substitutions or backticks/;
const T_NOLIST = /^isolation\.subagents: ".*" is not on isolation\.commands/;
const T_UNKNOWN = /^isolation\.subagents: the command changes directory with ".*" and the directory it ends in cannot be told from the text, so .+ cannot be judged against it; use a path from the project directory instead of changing directory\.$/;
const cdUnknown = (chg, w) => `isolation.subagents: the command changes directory with "${chg}" and the directory it ends in cannot be told from the text, so ${w} cannot be judged against it; use a path from the project directory instead of changing directory.`;
const exactly = (text) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
// [line, null (allowed) | a pattern of the deny text] for every line
function table(p, run, cases) {
  for (const [line, re] of cases) {
    const r = run(p, line);
    if (re === null) dOk(r, `${line} -> ${r}`);
    else dNo(r, re, `${line} -> ${r}`);
  }
}

test('confine on: directory changes: the listed lines of the brief (step 1) have the result they get, before and after', () => {
  const p = cdProject(CD_LIST);
  table(p, dBash, [
    ['cd .claude && rm settings.json', T_CLAUDE],
    ['cd .. && cat x.txt', T_OUT],
    ['cd src && cat a.js', null],
    ['pushd .git && rm config && popd', T_GIT],
    ['(cd .claude && rm settings.json)', T_CLAUDE],
    ['cd "$D" && rm x', T_VARS],
    ['git -C .. status', /^isolation\.subagents: the command names \.\., outside the project \(/],
    ['git -C .claude/worktrees/x clean -fdx', PATHSPEC],
    ['git -C src status', null],
    ['git --git-dir=../other/.git status', PATHSPEC],
    ['GIT_DIR=../other/.git git status', T_NOLIST],
    ['git --work-tree=.. checkout -- .', PATHSPEC],
    ['make -C .. x', T_OUT],
    ['npm --prefix .. run x', T_OUT],
    ['tar -C .claude -xf a.tar', T_CLAUDE],
    ['env -C .claude rm settings.json', T_CLAUDE],
  ]);
  const q = cdProject(PS_CD_LIST);
  table(q, dPs, [
    ['Set-Location .claude; Remove-Item settings.json', T_CLAUDE],
    ['cd ..; Get-Content x.txt', T_OUT],
    ['Push-Location .git; Remove-Item config; Pop-Location', T_GIT],
  ]);
});

test('confine on: directory changes: the later commands are judged from the directory the line is in', () => {
  const p = cdProject(CD_LIST);
  table(p, dBash, [
    // a name that is protected only below the directory the line changed into
    ['cd docs && rm -rf nested', PATHSPEC],
    ['cd lib && rm -rf deep', PATHSPEC],
    ['cd lib && rm -rf plain', null],
    ['cd docs && git rm -r nested', PATHSPEC],
    ['cd docs/nested && rm -rf .', PATHSPEC],
    ['cd .claude/worktrees/x && rm f.txt', null],
    // a path that is inside the project from where the line is, outside it from the start directory: refused (k6: the line is also
    // judged from the directory the hook reports, as on main)
    ['cd src/sub && cat ../../README.md', T_OUT],
    ['cd src && cat ../README.md', T_OUT],
    ['cd src && cat ../../x.txt', T_OUT],
    // ".." after a link: the shell may be in the real directory (src), whose parent is not the lexical one
    ['cd a/b/c/lnk && cat ../../x.txt', T_OUT],
    ['cd a/b/c/lnk && cat ../README.md', T_OUT],
    ['cd -P a/b/c/lnk && cat ../../x.txt', T_OUT],
    // the lines that must stay allowed
    ['cd src; ls', null],
    ['cd src && git status', null],
    ['cd src && cd .. && cat README.md', T_OUT], // the first cd leaves the .. outside from the hook's directory (k6)
    ['cd src && cd sub && cat b.js', null],
    ['cd src && cd .. && cd .. && cat x.txt', T_OUT],
    ['git -C src log -n 1', null],
    ['git -C src --no-pager log -n 1', null],
    ['git --no-pager -C src log -n 1', null],
    ['(cd src && ls) && cat README.md', null],
    ['cd "$D" && echo done', T_VARS], // a variable never reaches the directory rule: the expansion rule refuses it first
    ['builtin cd docs && rm -rf nested', PATHSPEC],
    ['command cd docs && rm -rf nested', PATHSPEC],
    ['time cd docs && rm -rf nested', PATHSPEC],
  ]);
});

test('confine on: directory changes: scope follows the shell (subshell, brace group, pipeline, background, pushd stack)', () => {
  const p = cdProject(CD_LIST);
  table(p, dBash, [
    // a subshell keeps its change to itself; `nested` is judged from the project root afterwards (no such directory there)
    ['(cd docs && ls) && rm -rf nested', null],
    ['(cd docs && ls); rm -rf nested', null],
    ['(cd docs; ls); rm -rf nested', null],
    ['(cd docs && rm -rf nested)', PATHSPEC],
    ['((cd docs) && ls) && rm -rf nested', null],
    // a brace group is the same shell
    ['{ cd docs; } && rm -rf nested', PATHSPEC],
    ['{ cd docs && ls; }; rm -rf nested', PATHSPEC],
    // every part of a pipeline is a subshell in Bash
    ['cd docs | rm -rf nested', null],
    ['ls | cd docs | rm -rf nested', null],
    ['cd docs | cat nested', null],
    // a command in the background runs in a subshell, but it may not have finished: both directories are possible
    ['cd docs & rm -rf nested', PATHSPEC],
    ['cd docs & ls', null],
    // pushd and popd keep a stack, one level per pushd
    ['pushd docs && rm -rf nested && popd', PATHSPEC],
    ['pushd docs && popd && rm -rf nested', null],
    ['pushd docs && pushd nested && popd && popd && rm -rf nested', null],
    ['pushd docs && pushd nested && popd && rm -rf ../docs/nested', T_OUT], // ../docs/nested is outside from the hook's directory (k6)
    ['pushd src && cd sub && popd && cat README.md', null],
    ['popd && ls', null],
  ]);
  // a stray closer and an opener without a closer do not hide a change
  table(p, dBash, [
    ['cd docs ) && rm -rf nested', PATHSPEC],
    ['(cd docs && rm -rf nested', PATHSPEC],
    ['ls ) ; cd docs ; rm -rf nested', PATHSPEC],
  ]);
  // PowerShell runs a pipeline in one session and a ( ) group or a script block in the same one: a change reaches all of them
  const q = cdProject(PS_CD_LIST);
  table(q, dPs, [
    ['Set-Location docs | Remove-Item -Recurse nested', PATHSPEC],
    ['Remove-Item -Recurse nested | Set-Location docs', PATHSPEC],
    ['(Set-Location docs); Remove-Item -Recurse nested', PATHSPEC],
    ['& { Set-Location docs }; Remove-Item -Recurse nested', PATHSPEC],
    ['Set-Location docs; Remove-Item -Recurse nested', PATHSPEC],
    ['sl docs; Remove-Item -Recurse nested', PATHSPEC],
    ['chdir docs; Remove-Item -Recurse nested', PATHSPEC],
    ['Set-Location -Path docs; Remove-Item -Recurse nested', PATHSPEC],
    ['Set-Location -Path:docs; Remove-Item -Recurse nested', PATHSPEC],
    ['Push-Location docs; Remove-Item -Recurse nested; Pop-Location', PATHSPEC],
    ['Push-Location docs; Pop-Location; Remove-Item -Recurse nested', null], // the Pop-Location that has an empty stack succeeds and stays: back where the line started
    ['Set-Location docs && Remove-Item -Recurse nested', PATHSPEC],
    ['Set-Location src; Get-Content a.js', null],
    ['Set-Location src && Get-Content a.js', null],
    ['Set-Location src && Set-Location .. && Get-Content README.md', T_OUT], // the .. of the second change is outside from the hook's directory (k6)
    ['Push-Location src && Pop-Location && Remove-Item -Recurse nested', null],
  ]);
});

test('confine on: directory changes: a change that may not have run leaves both directories possible (one refusal refuses)', () => {
  const p = cdProject(CD_LIST);
  table(p, dBash, [
    ['ls || cd docs; rm -rf nested', PATHSPEC],
    ['test -d docs && cd docs; rm -rf nested', PATHSPEC],
    ['test -d docs && cd docs && rm -rf nested', PATHSPEC],
    ['cd docs; rm -rf nested', PATHSPEC], // a cd can fail: the old directory stays possible, and docs is
    ['cd docs || cd lib; rm -rf nested', PATHSPEC],
    ['cd docs || cd src; ls', null],
    ['cd src || cd lib; cat a.js', null],
    ['test -d src && cd src; cat a.js', null],
    // the word is outside the project from one of the two directories
    ['test -d src && cd src/sub; cat ../../README.md', T_OUT],
    ['cd src/sub; cat ../../README.md', T_OUT],
    ['cd src/sub && cat ../../README.md', T_OUT], // (k6) outside from the hook's directory
    ['cd src/sub || cat ../../README.md', T_OUT],
    // a skipped command passes its status on: `ls || cd docs && ...` can run what follows without the change
    ['ls || cd docs && rm -rf nested', PATHSPEC],
  ]);
});

test('confine on: directory changes: a target that cannot be told from the text makes the directory unknown (T-B15)', () => {
  const p = cdProject(CD_LIST);
  // the text, character for character
  assert.equal(dBash(p, 'cd - && cat a.js'), 'isolation.subagents: the command changes directory with "cd -" and the directory it ends in cannot be told from the text, so cat cannot be judged against it; use a path from the project directory instead of changing directory.');
  assert.equal(dBash(p, 'cd - && cat a.js'), cdUnknown('cd -', 'cat'));
  assert.equal(dBash(p, 'cd && cat a.js'), cdUnknown('cd', 'cat'));
  assert.equal(dBash(p, 'cd src/* && git status'), cdUnknown('cd src/*', 'git status'));
  assert.equal(dBash(p, 'popd +1 && cd src'), cdUnknown('popd +1', 'cd'));
  assert.equal(dBash(p, 'cd - && find . -name x'), cdUnknown('cd -', 'find'));
  assert.equal(dBash(p, 'cd - && rm -rf nested'), cdUnknown('cd -', 'rm'));
  assert.equal(dBash(p, 'cd - && ./run.sh'), cdUnknown('cd -', './run.sh'));
  assert.equal(confine.profileText(dBash(p, 'cd - && cat a.js')), cdUnknown('cd -', 'cat').replace('isolation.subagents: ', 'worker profile: '));
  table(p, dBash, [
    // every later command of that shell context: the program works in the directory it is started in, with a path word or without
    ['cd - && cat src/a.js', exactly(cdUnknown('cd -', 'cat'))],
    ['cd - && cat .', exactly(cdUnknown('cd -', 'cat'))],
    ['cd - && ls src', exactly(cdUnknown('cd -', 'ls'))],
    ['cd - && ls', exactly(cdUnknown('cd -', 'ls'))],
    ['cd - && ls -la', exactly(cdUnknown('cd -', 'ls'))],
    ['cd - && npm test', exactly(cdUnknown('cd -', 'npm'))],
    ['cd - && make', exactly(cdUnknown('cd -', 'make'))],
    ['cd - && echo hi > out.txt', exactly(cdUnknown('cd -', 'echo'))],
    ['cd - && git status', exactly(cdUnknown('cd -', 'git status'))],
    ['cd - && git log -n 1', exactly(cdUnknown('cd -', 'git log'))],
    ['cd - && git -C src status', exactly(cdUnknown('cd -', 'git status'))],
    ['cd - && find src -name x', exactly(cdUnknown('cd -', 'find'))],
    ['cd - && cd src', exactly(cdUnknown('cd -', 'cd'))],
    ['cd - && pushd src', exactly(cdUnknown('cd -', 'pushd'))],
    ['cd - && popd', exactly(cdUnknown('cd -', 'popd'))],
    ['cd - ; cat a.js', exactly(cdUnknown('cd -', 'cat'))],
    ['cd * && cat a.js', exactly(cdUnknown('cd *', 'cat'))],
    ['cd src/* && cat a.js', exactly(cdUnknown('cd src/*', 'cat'))],
    ['cd a b && cat a.js', exactly(cdUnknown('cd a b', 'cat'))],
    ['cd -x src && cat a.js', exactly(cdUnknown('cd -x src', 'cat'))],
    ['pushd +1 && cat a.js', exactly(cdUnknown('pushd +1', 'cat'))],
    ['pushd && cat a.js', exactly(cdUnknown('pushd', 'cat'))],
    ['pushd -n src && cat a.js', exactly(cdUnknown('pushd -n src', 'cat'))],
    ['popd +1 && cat a.js', exactly(cdUnknown('popd +1', 'cat'))],
    ['popd && cat a.js', null], // a popd on a stack that is known to be empty fails and leaves the directory: the cat never runs
    ['pushd src && popd && popd && cat a.js', null],
    ['pushd src && popd; popd; cat a.js', null],
    ['builtin cd - && cat a.js', exactly(cdUnknown('builtin cd -', 'cat'))],
    ['cat ' + quote(path.join(p, 'x.txt')) + ' && cd - && cat ' + quote(path.join(p, 'x.txt')), exactly(cdUnknown('cd -', 'cat'))],
    // it stays unknown to the end of the line, in that shell context only
    ['cd - && ls && cat a.js', exactly(cdUnknown('cd -', 'ls'))],
    ['cd - && cd src && cat a.js', exactly(cdUnknown('cd -', 'cd'))],
    ['(cd - && ls) && cat a.js', exactly(cdUnknown('cd -', 'ls'))],
    ['(cd - && echo x) && cat a.js', null],
    ['(cd - && cat a.js)', exactly(cdUnknown('cd -', 'cat'))],
    ['{ cd -; } && cat a.js', exactly(cdUnknown('cd -', 'cat'))],
    ['cd - | cat a.js', null],
    ['cd - & cat a.js', exactly(cdUnknown('cd -', 'cat'))],
    ['cd - || cat a.js', null], // what follows || runs only where the cd failed, in the directory the line started in
    // allowed: a command that prints text and has no redirect
    ['cd - && echo done', null],
    ['cd - && echo done src/a.js', null],
    ['cd - && printf x', null],
    ['cd - && true', null],
    ['cd - && false', null],
    ['cd - && :', null],
    ['cd - && echo hi && echo ho', null],
    ['cd - && echo hi > ' + quote(path.join(p, 'out.txt')), exactly(cdUnknown('cd -', 'echo'))], // a redirect writes a file, whatever the path
    ['cd - && echo hi < x.txt', exactly(cdUnknown('cd -', 'echo'))],
    // a change to a literal absolute directory that passes the path rules makes the directory known again
    ['cd - && cd ' + quote(p) + ' && cat x.txt', null],
    ['cd - && cd ' + quote(path.join(p, 'src')) + ' && cat ../../x.txt', T_OUT],
    ['cd - && cd ' + quote(path.join(p, 'docs')) + ' && rm -rf nested', PATHSPEC],
    ['cd - ; cd ' + quote(p) + ' ; cat x.txt', exactly(cdUnknown('cd -', 'cat'))], // the cd after ; may have failed: still unknown
    ['cd - && cd ' + quote(path.join(p, '.claude')), T_CLAUDE],
    ['cd - && cd ' + quote(path.dirname(p)), T_OUT],
    ['cd - && cat ' + quote(path.join(p, 'x.txt')), exactly(cdUnknown('cd -', 'cat'))],
    ['cd - && git commit -m "a b"', exactly(cdUnknown('cd -', 'git commit'))],
    ['cd - && rm -rf ' + quote(path.join(p, 'docs', 'nested')), exactly(cdUnknown('cd -', 'rm'))],
  ]);
  const q = cdProject(PS_CD_LIST);
  table(q, dPs, [
    ['Set-Location -LiteralPath src; Get-Content a.js', exactly(cdUnknown('Set-Location -LiteralPath src', 'Get-Content'))],
    ['Set-Location -StackName s; Get-Content a.js', exactly(cdUnknown('Set-Location -StackName s', 'Get-Content'))],
    ['Set-Location -Pa src; Get-Content a.js', exactly(cdUnknown('Set-Location -Pa src', 'Get-Content'))],
    ['Set-Location; Get-Content a.js', exactly(cdUnknown('Set-Location', 'Get-Content'))],
    ['cd -; Get-Content a.js', exactly(cdUnknown('cd -', 'Get-Content'))],
    ['cd src/*; Get-Content a.js', exactly(cdUnknown('cd src/*', 'Get-Content'))],
    ['Set-Location src a; Get-Content a.js', exactly(cdUnknown('Set-Location src a', 'Get-Content'))],
    ['Pop-Location; Get-Content a.js', null], // an empty stack: Pop-Location succeeds and stays
    ['Pop-Location -StackName s; Get-Content a.js', exactly(cdUnknown('Pop-Location -StackName s', 'Get-Content'))],
    ['Push-Location; Get-Content a.js', exactly(cdUnknown('Push-Location', 'Get-Content'))],
    ['Get-ChildItem | Set-Location; Get-Content a.js', exactly(cdUnknown('Set-Location', 'Get-ChildItem'))], // the whole pipeline is judged in the unknown directory
    ['Set-Location -LiteralPath src; Get-ChildItem', exactly(cdUnknown('Set-Location -LiteralPath src', 'Get-ChildItem'))],
    ['Set-Location -LiteralPath src; Write-Output done', null],
    ['Set-Location -LiteralPath src; Write-Host done', null],
    ['Set-Location -LiteralPath src; exit', null],
    ['Set-Location -LiteralPath src; Write-Output done > out.txt', exactly(cdUnknown('Set-Location -LiteralPath src', 'Write-Output'))],
    ['Set-Location -LiteralPath src; git status', exactly(cdUnknown('Set-Location -LiteralPath src', 'git status'))],
    ['Set-Location -LiteralPath src; Set-Location docs', exactly(cdUnknown('Set-Location -LiteralPath src', 'Set-Location'))],
    ['Set-Location -LiteralPath src; Set-Location ' + quote(q) + '; Get-Content x.txt', exactly(cdUnknown('Set-Location -LiteralPath src', 'Get-Content'))],
    ['Set-Location -LiteralPath src && Set-Location ' + quote(q) + ' && Get-Content x.txt', null],
  ]);
  // a provider path is refused by the word rules before anything follows it
  dNo(dPs(q, 'Set-Location env:'), /outside the project/);
  dNo(dPs(q, 'Set-Location HKLM:\\'), /outside the project/);
  dNo(dPs(q, 'Set-Location env:; Get-Content a.js'), T_UNKNOWN);
  dNo(dPs(q, 'Set-Location HKLM:\\; Get-Content a.js'), T_UNKNOWN);
});

test('confine on: directory changes: git -C <dir> is the base directory of that git command, each -C relative to the one before', () => {
  const p = cdProject(CD_LIST);
  table(p, dBash, [
    ['git -C src status', null],
    ['git -C src log -n 1', null],
    ['git -C src -C sub log -n 1', null],
    // k6: the -C directory words are also judged as path words from the directory the hook reports, so a .. that leaves the project
    // from there is refused, and a path that does not exist from there is refused too (as git -C was refused wholesale on main)
    ['git -C src -C .. log -n 1', T_OUT],
    ['git -C src -C ../.. log -n 1', T_OUT],
    ['git -C src/sub -C ../.. log -n 1', T_OUT],
    ['git -C .. status', /the command names \.\., outside the project/],
    ['git -C .claude status', T_CLAUDE],
    ['git -C .git status', T_GIT],
    ['git -C .claude/worktrees/x status', null],
    ['git -C docs rm -r nested', PATHSPEC],
    ['git -C docs/nested rm -r .', PATHSPEC],
    ['git -C docs restore nested', PATHSPEC],
    ['git -C lib restore plain/p.txt', PATHSPEC], // plain/p.txt does not exist from the hook's directory (k6)
    ['git -C lib restore deep/.claude/x', T_CLAUDE],
    ['git -C docs -C nested rm -r .', PATHSPEC],
    ['git -C src restore a.js', PATHSPEC], // a.js does not exist from the hook's directory (k6)
    ['git -C src restore ../README.md', T_OUT],
    ['git -C src restore ../../x.txt', T_OUT],
    ['git -C src restore nothing.js', PATHSPEC], // a path the command changes must exist: from src, not from the project root
    ['git -C a/b/c/lnk restore ../../x.txt', T_OUT],
    ['git -C src commit -m "fix: x"', null],
    ['git -C src --no-pager commit -m "fix: x"', null],
    ['git -C src log --grep "fix: x"', null],
    ['git -C src diff HEAD~1 -- a.js', null],
    ['git -C src rm a.js', PATHSPEC], // (k6)
    ['git -C src rm ../.claude/settings.json', T_OUT], // the .. leaves the project from the hook's directory (k6)
    ['git -C src -c core.hooksPath=x status', PATHSPEC],
    ['git -C src --git-dir=x status', PATHSPEC],
    ['git -C src merge other', PATHSPEC],
    ['git -C src apply p.diff', /changes files or settings that the command does not name/],
    ['git -C src', null],
    ['git -C', PATHSPEC],
    ['git log -C src', null], // -C after the subcommand is an option of log, no directory
    // an unknown -C directory is the text of the unknown directory
    ['git -C ~ status', exactly(cdUnknown('git -C ~', 'git status'))],
    ['git -C "src/*" status', exactly(cdUnknown('git -C src/*', 'git status'))],
    ['git -C src -C * log', exactly(cdUnknown('git -C *', 'git log'))],
    ['git -C "" status', exactly(cdUnknown('git -C ', 'git status'))],
    ['cd docs && git -C nested rm -r .', PATHSPEC],
    ['cd src && git -C .. status', T_OUT], // (k6)
    ['cd src && git -C ../.. status', T_OUT],
    ['(cd docs && git -C nested log -n 1) && git -C src log -n 1', PATHSPEC], // (k7) a git command runs before the second one
  ]);
  const q = cdProject(PS_CD_LIST);
  table(q, dPs, [
    ['git -C src status', null],
    ['git -C docs rm -r nested', PATHSPEC],
    ['git -C .. status', /outside the project/],
    ['Set-Location docs; git rm -r nested', PATHSPEC],
  ]);
  // the redirections of git that name a directory: refused already, and still
  table(p, dBash, [
    ['git --git-dir=src/.git status', PATHSPEC],
    ['git --work-tree=src status', PATHSPEC],
    ['git --namespace=x status', PATHSPEC],
    ['git --exec-path=x status', PATHSPEC],
    ['git -c core.worktree=.. status', PATHSPEC],
    ['GIT_DIR=src git status', T_NOLIST],
    ['GIT_WORK_TREE=src git status', T_NOLIST],
    ['GIT_INDEX_FILE=x git status', T_NOLIST],
    ['GIT_OBJECT_DIRECTORY=x git status', T_NOLIST],
    ['GIT_COMMON_DIR=x git status', T_NOLIST],
    ['env GIT_DIR=../other/.git git status', T_OUT],
    ['env GIT_DIR=.git git status', T_GIT],
  ]);
});

test('confine on: directory changes: the inner command of find -exec starts in the directory the line was in', () => {
  const p = cdProject(CD_LIST);
  table(p, dBash, [
    // docs/nested exists from docs, not from the project root: the start directory is read from where the line is
    ['cd docs && find nested -name "*.json" -exec cat {} ' + "';'", PATHSPEC], // nested holds .claude and is read from the hook's directory too (k6)
    ['find nested -name "*.json" -exec cat {} ' + "';'", PATHSPEC],
    ['cd docs && find nested -exec rm -rf nested ' + "';'", PATHSPEC],
    ['cd docs && find . -exec cat {} ' + "';'", null], // a reader may start anywhere in the project
    ['cd src && find . -name "*.js" -exec cat {} ' + "';'", null],
    ['cd src && find . -exec rm a.js ' + "';'", PATHSPEC], // find . from the hook's directory reaches .claude (k6)
    ['cd src && find . -exec rm ../x.txt ' + "';'", T_OUT],
    ['cd src && find . -exec rm ../../x.txt ' + "';'", T_OUT],
    ['cd docs && find . -exec rm -rf nested ' + "';'", PATHSPEC],
    ['cd src && find sub -exec cat b.js ' + "';'", null],
    // more than one possible directory: the start directory is judged from each
    ['test -d docs && cd docs; find nested -exec cat {} ' + "';'", PATHSPEC],
  ]);
});

test('confine on: directory changes: a long line is judged in time, a line nested too deeply is refused', () => {
  const p = cdProject(CD_LIST);
  const long = Array.from({ length: 400 }, (_x, i) => (i % 3 === 0 ? 'cd src' : i % 3 === 1 ? 'cat a.js' : 'cd ..')).join(' && ');
  const t0 = Date.now();
  dNo(dBash(p, long), T_OUT); // every cd .. is outside from the hook's directory (k6); the walk still reads all 400 commands
  assert.ok(Date.now() - t0 < 2000, `400 commands took ${Date.now() - t0} ms`);
  const t1 = Date.now();
  dOk(dBash(p, 'cd src && ' + Array.from({ length: 400 }, () => 'cat a.js').join(' && ')));
  assert.ok(Date.now() - t1 < 2000, `401 commands took ${Date.now() - t1} ms`);
  // `ls || cd x` again and again: more possible directories than the limit become one unknown directory, whose later words are refused
  const forks = Array.from({ length: 5 }, (_x, i) => `ls || cd d${i}`).join('; ');
  dNo(dBash(p, forks + '; cat a.js'), T_UNKNOWN);
  dNo(dBash(p, forks + '; ls'), T_UNKNOWN);
  dOk(dBash(p, forks + '; echo done'));
  dOk(dBash(p, forks.split('; ').slice(0, 4).join('; ') + '; cat a.js'));
  // a line with a directory changer that nests deeper than the walk reads is refused; one with no changer is judged as it always was
  const deep = '('.repeat(80) + 'cd src' + ')'.repeat(80);
  assert.throws(() => dBash(p, deep), /nests parentheses or braces too deeply/);
  denied(bash(p, deep), /the confinement check failed \(the command nests parentheses or braces too deeply to judge\)/);
  dOk(dBash(p, '('.repeat(20) + 'cd src' + ')'.repeat(20)));
  dOk(dBash(p, '('.repeat(80) + 'ls' + ')'.repeat(80)));
  dOk(dBash(p, '{ '.repeat(80) + 'ls' + '; }'.repeat(80)));
});

test('confine on: directory changes: the default command list still refuses cd and git -C by name, so nothing changes for a project that did not list them', () => {
  const p = cdProject(undefined);
  const add = ' Run the command from the project directory and name paths from there.';
  for (const c of ['cd src && cat a.js', 'cd .claude && rm settings.json', 'git -C src log -n 1', 'pushd src', 'popd']) {
    const t = dBash(p, c);
    assert.match(t, T_NOLIST, c);
    assert.equal(t.endsWith(add), /^(?:cd|git\s+-C)\b/.test(c), `${c} -> ${t}`);
  }
  table(p, dBash, [['git log -n 1', null], ['ls src', null]]);
});

// ---- round k2: the lines of the review of the directory tracking ------------------------------------------------------------------------

const K2_LIST = [...new Set([...CD_LIST, ...PS_CD_LIST, 'export', 'shopt', 'trap', 'eval', 'source', '.', 'alias', 'up', 'f', 'g', 'if', 'then', 'else', 'fi', 'for', 'do', 'done', 'while', 'until', 'case', 'esac', '!', 'mv', 'touch', 'mkdir', 'cp', 'node', 'bash', 'head',
  'Set-Content', 'New-Item', 'iex', 'icm', 'ForEach-Object', 'Where-Object', '%', 'Invoke-Command', 'Invoke-Expression', 'Start-Job', 'Test-Path', 'function', 'cd..', 'cd\\', 'cd/'])];
// any refusal except the one that says the command is not on the list (so a row proves the directory logic, not the list)
const REF = /^isolation\.subagents: (?!".*" is not on isolation\.commands)/;
const K2_ABS = (p) => (WIN ? `/${p[0].toLowerCase()}${p.slice(2).replace(/\\/g, '/')}` : p);

test('confine on: directory changes (k2, F1): a redirect or an input word of a git -C command belongs to the shell and is judged from its directory', () => {
  const p = cdProject(K2_LIST);
  table(p, dBash, [
    ['git -C src/sub log -n 1 --format=%s > ../../victim2.txt', T_OUT],
    ['git -C src log -n 1 > ../out.txt', T_OUT],
    ['git -C src log -n 1 >> ../out.txt', T_OUT],
    ['git -C src log -n 1 2> ../out.txt', T_OUT],
    ['git -C src log -n 1 2>../out.txt', T_OUT],
    ['cd src && git -C sub log -n 1 > ../../victim.txt', T_OUT],
    ['git -C src log -n 1 > .claude/x', T_CLAUDE],
    ['git -C src log -n 1 < ../x.txt', T_OUT],
    ['git -C src log -n 1 > out.txt', null],
    ['git -C src log -n 1 < x.txt', null],
    ['git -C src log -n 1 > src/out.txt', null],
    ['cd src && git -C sub log -n 1 > out.txt', null],
  ]);
  table(p, dPs, [['git -C src log -n 1 > ../out.txt', T_OUT], ['git -C src log -n 1 > out.txt', null]]);
});

test('confine on: directory changes (k2, F2): in PowerShell a ( ) anywhere and a { } script block run in the same session; Bash keeps a change inside ( )', () => {
  const p = cdProject(K2_LIST);
  table(p, dPs, [
    ['Set-Location src && ls (Set-Location ..) && ls > ../victim.txt', T_OUT],
    ['cd src && ls (cd ..) && ls > ../victim.txt', T_OUT],
    ['Set-Location src/sub && ls (Set-Location ../..) && ls > ../victim.txt', T_OUT],
    ['Set-Location src && cat a.js (Set-Location ..) && ls > ../victim.txt', T_OUT],
    ['Set-Location src; ls (Set-Location ..); Set-Content -Path ../victim.txt -Value y', T_OUT],
    ['Set-Location src && ls && ls > ../x.txt', T_OUT], // ../x.txt is outside from the hook's directory (k6)
    ['Set-Location src && ls (Get-Content a.js) && ls > ../x.txt', T_OUT], // (k6)
    ['Set-Location src && ls (Get-Content a.js) && ls > x.txt', null],
    ['Set-Location src && (Set-Location ..) && Set-Content -Path ../victim.txt -Value y', T_OUT],
    ['Set-Location src; & { Set-Location .. }; Set-Content -Path ../victim.txt -Value y', T_OUT],
  ]);
  table(p, dBash, [
    ['cd src && (cd .. && ls) && cat a.js', T_OUT], // the .. is outside from the hook's directory (k6)
    ['cd src && (cd ..) && cat ../README.md', T_OUT], // (k6)
    ['cd src && (cd sub && ls) && cat a.js', null],
    ['cd src && (cd ..; cat README.md) && cat ../../x.txt', T_OUT],
  ]);
});

test('confine on: directory changes (k2, F3, F4): ! turns the result around, command and time with options are read as the changer', () => {
  const p = cdProject(K2_LIST);
  table(p, dBash, [
    ['! cd nonexist && rm -rf ../victim.txt', REF],
    ['! cd notadir.txt && rm -rf ../victim.txt', REF],
    ['cd src && ! cd nope && cat a.js > ../../victim.txt', REF],
    ['time ! cd nope && cat a.js > ../victim.txt', REF],
    ['{ ! cd nope && cat a.js > ../victim.txt; }', REF],
    ['! cd src || cat a.js > ../victim.txt', REF],
    ['if ! cd nope; then cat a.js > ../victim.txt; fi', REF],
    ['cd src && command -p cd .. && cat README.md > ../victim.txt', T_OUT],
    ['cd src && time -p cd .. && cat README.md > ../victim.txt', T_OUT],
    ['cd src && command -p cd .. && cat README.md', T_OUT], // the .. is outside from the hook's directory (k6)
    ['cd src && time -p cd .. && cat README.md', T_OUT], // (k6)
    ['! cd src && cat ../README.md', T_OUT],
    ['! cd src && cat README.md', null],
  ]);
  // the same line with the directory that is certain stays what it was
  table(p, dBash, [['! test -d src && cat README.md', null], ['cd src && ! test -d sub && cat a.js', null]]);
});

test('confine on: directory changes (k2, F4): a line with a changer and a form that can change the directory out of sight leaves the directory unknown', () => {
  const p = cdProject(K2_LIST);
  table(p, dBash, [
    ['cd src && eval cd .. && cat README.md > ../victim.txt', REF],
    ['cd src && trap "cd .." DEBUG && cat a.js > ../victim.txt', REF],
    ['shopt -s lastpipe; cd src && echo | cd .. && cat README.md > ../victim.txt', REF],
    ['cd src && source x.sh && cat a.js > ../victim.txt', REF],
    ['cd src && . ./x.sh && cat a.js > ../victim.txt', REF],
    ['alias up="cd .."; cd src && up && cat a.js > ../victim.txt', REF],
    ['f() { cd ..; }; cd src && f && cat a.js > ../victim.txt', REF],
    ['function f { cd ..; }; cd src && f && cat a.js > ../victim.txt', REF],
    ['cd src && eval x && cat a.js', REF],
    ['cd src && eval x && ls', REF],
    // no changer in the line: the form alone does nothing to the directory (judged as before)
    ['eval echo hi', null],
    ['alias ll="ls -l"; ls', null],
    ['trap "echo x" EXIT; ls', null],
  ]);
  table(p, dPs, [
    ['cd src; Invoke-Expression "cd .."; Set-Content -Path ../victim.txt -Value y', REF],
    ['cd src; iex "cd .."; Set-Content -Path ../victim.txt -Value y', REF],
    ['cd src; Invoke-Command -ScriptBlock { Set-Location .. }; Set-Content -Path ../victim.txt -Value y', REF],
    ['cd src; icm { Set-Location .. }; Set-Content -Path ../victim.txt -Value y', REF],
    ['cd src; Start-Job { Set-Location .. }; Set-Content -Path ../victim.txt -Value y', REF],
    ['cd src; Get-ChildItem | ForEach-Object { Set-Location .. }; Set-Content -Path ../victim.txt -Value y', REF],
    ['cd src; Get-ChildItem | % { Set-Location .. }; Set-Content -Path ../victim.txt -Value y', REF],
    ['cd src; Get-ChildItem | Where-Object { Set-Location .. }; Set-Content -Path ../victim.txt -Value y', REF],
    // a script block with no changer inside is no hiding place
    ['cd src; Get-ChildItem | ForEach-Object { Get-Content $_ }; Get-Content a.js', REF],
  ]);
});

test('confine on: directory changes (k2): a changer in the body of a loop is unknown for the body and after it; if / case branches are every possible directory', () => {
  const p = cdProject(K2_LIST);
  table(p, dBash, [
    ['for d in 1 2 3 4; do cd ..; done; cat c.js > victim.txt', REF],
    ['for d in 1 2; do cd ..; done; ls', REF],
    ['for d in 1 2; do cd ..; ls; done', REF],
    ['while cd ..; do ls; done; cat c.js > victim.txt', REF],
    ['until cd ..; do ls; done; cat c.js > victim.txt', REF],
    ['while true; do cd src; done; echo done', exactly(cdUnknown('do cd src', 'cd'))],
    ['while true; do echo hi; done; echo done', null],
    ['for d in 1 2; do ls; done; cat a.js', null],
    ['cd src && for d in 1 2; do cat a.js; done; cat ../README.md', T_OUT], // after ; the failed cd is a possible directory too
    ['if cd src; then cat a.js; fi; cat README.md', null],
    ['if test -d src; then cd src; fi; cat ../../x.txt', T_OUT],
    ['if test -d src; then cd src; fi; cat a.js', null], // both directories are inside the project
    ['case x in a) cd src;; esac; cat ../../x.txt', T_OUT],
    ['case x in a) cd src;; esac; cat README.md', null],
  ]);
  table(p, dPs, [
    ['while (Test-Path x) { Set-Location .. }; Set-Content -Path victim.txt -Value y', REF],
    ['do { Set-Location .. } while (Test-Path x); Set-Content -Path victim.txt -Value y', REF],
    ['if (Test-Path x) { Set-Location src }; Get-Content ../../x.txt', T_OUT],
    ['if (Test-Path x) { Set-Location src }; Get-Content a.js', null],
    ['while (Test-Path x) { Get-Content a.js }; Get-Content a.js', null],
  ]);
});

test('confine on: directory changes (k2): after an unknown directory every later command is refused, except text that prints with no redirect; a literal absolute change tells the directory again', () => {
  const p = cdProject(K2_LIST);
  const abs = K2_ABS(p);
  table(p, dBash, [
    ['cd - && ls', exactly(cdUnknown('cd -', 'ls'))],
    ['cd - && npm test', exactly(cdUnknown('cd -', 'npm'))],
    ['cd - && make', exactly(cdUnknown('cd -', 'make'))],
    ['cd - && echo hi', null],
    ['cd - && echo hi > out.txt', exactly(cdUnknown('cd -', 'echo'))],
    ['cd - && printf x', null],
    ['cd - && true', null],
    ['cd - && false', null],
    ['cd - && :', null],
    ['cd - && exit', null],
    ['cd - && echo hi && make', exactly(cdUnknown('cd -', 'make'))],
    ['cd - && cd /c/Users', T_OUT],
    [`cd - && cd ${abs}/src && cat a.js`, null],
    [`cd - && cd ${abs}/src; cat a.js`, T_UNKNOWN],
    [`cd - && cd ${WIN ? '/c/Windows' : '/etc'} && cat a.js`, T_OUT], // a literal absolute change to a directory that exists here
    ['(cd - && echo hi); cat a.js', null],
    ['(cd - && ls); cat a.js', T_UNKNOWN],
    ['cd - & ls', exactly(cdUnknown('cd -', 'ls'))], // a background change may or may not have happened: both are possible
    ['cd - & echo hi', null],
  ]);
  table(p, dPs, [
    ['Set-Location -LiteralPath src; Write-Output done', null],
    ['Set-Location -LiteralPath src; Write-Host done', null],
    ['Set-Location -LiteralPath src; Write-Output done > out.txt', T_UNKNOWN],
    ['Set-Location -LiteralPath src; Get-ChildItem', T_UNKNOWN],
    ['Set-Location -LiteralPath src; exit', null],
  ]);
});

test('confine on: directory changes (k2, F5): with CDPATH set a cd or pushd name that is not spelled from / ./ ../ or a drive is unknown', () => {
  const p = cdProject(K2_LIST);
  const abs = K2_ABS(p);
  const env = { CDPATH: WIN ? 'C:\\elsewhere' : '/elsewhere' };
  const run = (line) => dBash(p, line, env);
  dNo(run('cd zz && cat ../README.md > ../victim.txt'), T_UNKNOWN);
  dNo(run('cd src && cat a.js > ../out.txt'), T_UNKNOWN);
  dNo(run('cd src && cat a.js'), T_UNKNOWN);
  dNo(run('pushd src && cat a.js'), T_UNKNOWN);
  dOk(run('cd ./src && cat a.js'));
  dNo(run('cd .. && cat README.md'), T_OUT);
  dNo(run('cd src/sub && cat a.js'), T_UNKNOWN);
  dOk(run(`cd ${abs}/src && cat a.js`));
  dNo(run('cd ./src && cat ../README.md'), T_OUT); // (k6) the .. is outside from the hook's directory
  // a line that names CDPATH can set it before the cd: the same as CDPATH in the environment
  dNo(dBash(p, 'export CDPATH=docs; cd nested && rm -rf .'), exactly(cdUnknown('cd nested', 'rm')));
  dNo(dBash(p, 'export CDPATH=docs && cd nested && rm -rf .'), exactly(cdUnknown('cd nested', 'rm')));
  dNo(dBash(p, 'export "CDPATH"=docs; cd nested && rm -rf .'), exactly(cdUnknown('cd nested', 'rm')));
  dNo(dBash(p, 'printf -v CDPATH docs; cd nested && rm -rf .'), exactly(cdUnknown('cd nested', 'rm')));
  dOk(dBash(p, 'export CDPATH=docs; ls'));
  dOk(dBash(p, 'export CDPATH=docs; cd ./nested && ls'));
  dNo(dBash(p, 'cd docs/nested && rm -rf .'), PATHSPEC);
  // PowerShell has no CDPATH
  dOk(dPs(p, 'Set-Location src; Get-Content a.js', env));
  // an empty value is no CDPATH
  dOk(dBash(p, 'cd src && cat a.js', { CDPATH: '' }));
  // without it nothing changes
  dOk(dBash(p, 'cd src && cat a.js'));
});

test('confine on: directory changes (k2, F6): PowerShell cd.., and cd\\, cd/, a bare drive or provider name as the target', () => {
  const p = cdProject(K2_LIST);
  table(p, dPs, [
    ['Set-Location src && cd.. && Set-Content -Path ../victim.txt -Value y', T_OUT],
    ['cd src && cd.. && Get-Content README.md', T_OUT], // the .. of cd.. is outside from the hook's directory (k6)
    ['cd.. ; Get-Content x.txt', T_OUT],
    ['Set-Location src/sub && cd\\ && Set-Content -Path victim.txt -Value y', exactly(cdUnknown('cd\\', 'Set-Content'))],
    ['Set-Location src/sub && cd/ && Set-Content -Path victim.txt -Value y', exactly(cdUnknown('cd/', 'Set-Content'))],
    ['Set-Location Temp:; Set-Content -Path x.txt -Value y', exactly(cdUnknown('Set-Location Temp:', 'Set-Content'))],
    ['Set-Location Temp: && Set-Content -Path ../x.txt -Value y', exactly(cdUnknown('Set-Location Temp:', 'Set-Content'))],
    ['Set-Location C: && Set-Content -Path x.txt -Value y', exactly(cdUnknown('Set-Location C:', 'Set-Content'))],
    ['Set-Location HKLM: && Set-Content -Path x.txt -Value y', exactly(cdUnknown('Set-Location HKLM:', 'Set-Content'))],
    ['Set-Location Env: && Set-Content -Path x.txt -Value y', exactly(cdUnknown('Set-Location Env:', 'Set-Content'))],
  ]);
});

test('confine on: directory changes (k2, C1, C2, C3): a redirect fd is no operand; popd on a known-empty stack leaves the directory; PowerShell common options', () => {
  const p = cdProject(K2_LIST);
  table(p, dBash, [
    ['cd src 2>/dev/null && cat a.js', null],
    ['cd src 2> /dev/null; cat a.js', null],
    ['cd src 2>/dev/null && cat ../README.md', T_OUT], // (k6) the .. is outside from the hook's directory
    ['cd src 2>/dev/null && cat ../../x.txt', T_OUT],
    ['pushd src; cat a.js; popd; cat README.md', null],
    ['popd; cat README.md', null],
    ['popd && cat a.js', null],
    ['pushd src; popd; popd; cat README.md', null],
    ['cd src && popd; cat a.js', null],
    ['pushd src && cat a.js && popd && cat ../x.txt', T_OUT],
  ]);
  table(p, dPs, [
    ['Push-Location src; git status; Pop-Location; git log -n 1', null],
    ['Pop-Location; Get-Content a.js', null],
    ['Set-Location src -ErrorAction SilentlyContinue; Get-Content a.js', null],
    ['Set-Location src -ErrorAction Stop; Get-Content a.js', null],
    ['Set-Location src -ErrorAction Stop && Get-Content ../README.md', T_OUT], // (k6) the .. is outside from the hook's directory
    ['Set-Location src -Verbose; Get-Content a.js', null],
    ['Set-Location src -Verbose && Get-Content ../README.md', T_OUT], // (k6)
    ['Set-Location src -Debug && Get-Content ../README.md', T_OUT], // (k6)
    ['Set-Location src -WhatIf; Get-Content a.js', null],
    ['Set-Location src -WhatIf && Get-Content ../README.md', REF],
    ['Set-Location src -WhatIf; Get-Content ../../x.txt', T_OUT],
    ['Set-Location src -Confirm; Get-Content ../../x.txt', T_OUT],
    ['Set-Location src -ErrorAction Stop; Get-Content ../../x.txt', T_OUT],
  ]);
});

test('confine on: directory changes (k2): a line with no listed changer and no git -C is judged without the directory walk, so the default list judges every line as before', () => {
  const p = cdProject(undefined);
  // the default list refuses cd, pushd, popd and git -C by name; every other line gets the verdict it always had
  for (const c of ['cd src && cat a.js', 'git -C src log -n 1', 'popd', 'pushd src']) dNo(dBash(p, c), T_NOLIST, c);
  const deep = '('.repeat(80) + 'ls' + ')'.repeat(80);
  dOk(dBash(p, deep));
  dOk(dBash(p, '{ '.repeat(80) + 'ls' + '; }'.repeat(80)));
  dOk(dBash(p, 'ls src > out.txt'));
  dNo(dBash(p, 'ls src > ../out.txt'), T_OUT);
  // a changer in the line starts the walk, and 80 levels of nesting are refused as before
  const q = cdProject(K2_LIST);
  assert.throws(() => dBash(q, '('.repeat(80) + 'cd src' + ')'.repeat(80)), /nests parentheses or braces too deeply/);
  dOk(dBash(q, '('.repeat(80) + 'ls' + ')'.repeat(80)));
});

test('confine on: directory changes (k2, C4): a walk that does not depend on the possible directory is done once per judgment, not once per directory', (t) => {
  const p = cdProject(K2_LIST);
  const big = path.join(p, 'big');
  for (let i = 0; i < 10; i++) for (let j = 0; j < 10; j++) fs.mkdirSync(path.join(big, `d${i}`, `s${j}`), { recursive: true });
  for (const n of ['a', 'b', 'c', 'd']) fs.mkdirSync(path.join(p, n), { recursive: true });
  // find refuses a start directory written with anything but letters, digits, _ . / - (T-B10, before any walk), and os.tmpdir() of a
  // Windows CI runner is spelled with a short name (RUNNER~1): the start is written with the real (long) name of the project
  const real = WIN ? K2_ABS(fs.realpathSync.native(p)) : K2_ABS(p);
  const abs = `${real}/big`;
  if (!/^[\w./-]+$/.test(abs)) return t.skip(`the find start ${abs} has characters that find refuses; the temporary directory of this machine needs another name`);
  const find = `find ${abs} -exec cat {} ';'`;
  const worlds = 'cd a; cd b; cd c; cd d; ';
  const reads = (line) => {
    const real = fs.readdirSync;
    let n = 0;
    fs.readdirSync = function (...args) {
      n++;
      return real.apply(this, args);
    };
    try {
      return { n: (dBash(p, line), n) };
    } finally {
      fs.readdirSync = real;
    }
  };
  const one = reads(find).n;
  const sixteen = reads(worlds + find).n;
  const two = reads(`${worlds}${find}; ${find}`).n;
  assert.ok(one > 0, 'the walk reads directories');
  // 16 possible directories walk the same absolute start once, not 16 times; the second find of the line is the same walk
  assert.ok(sixteen <= one * 2 + 40, `one find: ${one} reads, behind 16 directories: ${sixteen}`);
  assert.ok(two <= sixteen * 2, `two finds behind 16 directories: ${two} reads, one: ${sixteen}`);
  const rm = reads(`${worlds}rm -rf ${abs}; rm -rf ${abs}; rm -rf ${abs}`).n;
  assert.ok(rm <= one * 4 + 40, `three rm -rf behind 16 directories: ${rm} reads, one find: ${one}`);
});

// ---- round k3: command -v, a target that is not there, mapfile, cd~, the PowerShell echo -------------------------------------------------

const K3_LIST = [...K2_LIST, 'mapfile', 'readarray', 'cd~', 'command -v', 'command -V', 'command -pv', 'command -vp', 'Out-File'];

test('confine on: directory changes (k3, R2-1): command -v and -V describe and run nothing; only -p and -- are skipped before a changer, any other option leaves the directory unknown', () => {
  const p = cdProject(K3_LIST);
  // the shape of the review: the default-like list plus the one entry `command -v` (cd is not listed at all)
  const q = cdProject([...GIT_LIST, 'command -v']);
  table(q, dBash, [
    ['command -v cd src && cat README.md > ../victim.txt', T_OUT],
    ['command -v cd src/sub && cat a.js > ../../x.txt', T_OUT],
    ['command -v cd src && cat README.md', null],
  ]);
  table(p, dBash, [
    ['command -v cd src && cat README.md > ../victim.txt', T_OUT],
    ['command -V cd git && cat README.md > ../victim.txt', T_OUT],
    ['cd src && command -v cd sub && cat a.js > ../../victim.txt', T_OUT],
    ['command -v cd src && git log -n 1 > ../victim.txt', T_OUT],
    ['command -pv cd src && cat README.md > ../victim.txt', T_OUT],
    ['command -vp cd src && cat README.md > ../victim.txt', T_OUT],
    ['command -v cd src && cat README.md', null],
    ['command -v cd; cat a.js', null],
    ['command -v ls && cat a.js', null],
    ['command -pv cd src', null],
    // -p and -- are skipped: the changer runs
    ['command -p cd src && cat a.js', null],
    ['command -p cd src && cat ../README.md', T_OUT], // (k6) the .. is outside from the hook's directory, in the rows below too
    ['command -- cd src && cat a.js', null],
    ['command -p -- cd src && cat ../README.md', T_OUT],
    ['cd src && command -p cd .. && cat README.md', T_OUT],
    ['cd src && command -p cd .. && cat README.md > ../victim.txt', T_OUT],
    ['time -p cd src && cat ../README.md', T_OUT],
    ['time -- cd src && cat ../README.md', T_OUT],
    ['builtin -- cd src && cat ../README.md', T_OUT],
    ['builtin cd src && cat ../README.md', T_OUT],
    // any other option word in front of a changer: the directory is unknown (T-B15), also for a line that writes nothing outside
    ['command -x cd src && cat README.md > ../victim.txt', T_UNKNOWN],
    ['command -x cd src && cat a.js', T_UNKNOWN],
    ['command -pe cd src && cat a.js', T_UNKNOWN],
    ['time -x cd src && cat README.md > ../victim.txt', T_UNKNOWN],
    ['time -f cd src && cat a.js', T_UNKNOWN],
    ['builtin -x cd src && cat a.js', T_UNKNOWN],
    ['builtin -p cd src && cat README.md > ../victim.txt', T_UNKNOWN],
    ['cd src && builtin -x cd .. && cat README.md > ../victim.txt', T_UNKNOWN],
    ['command -x popd && cat a.js', T_UNKNOWN],
    // after an unknown directory `command -v` prints and is no printer in the exception list: refused with the others
    ['cd - && command -v cd && cat a.js', T_UNKNOWN],
  ]);
});

test('confine on: directory changes (k3, R2-4): a literal target that is not a directory now leaves the directory before the change possible too', () => {
  const p = cdProject(K3_LIST);
  table(p, dBash, [
    ['cd nope && rm -rf .', PATHSPEC],
    ['cd HOME && rm -rf .', PATHSPEC],
    ['cd nope && rm -rf ../src', T_OUT],
    ['cd nope && cat ../README.md > ../x.txt', T_OUT],
    ['time cd nope && rm -rf ../victim.txt', T_OUT],
    ['command cd nope && rm -rf ../victim.txt', T_OUT],
    ['cd nope/deeper && rm -rf ../..', T_OUT], // ../.. is outside from the hook's directory (k6)
    ['cd x.txt && cat ../README.md > ../x.txt', T_OUT],
    ['pushd nope && cat ../README.md > ../x.txt', T_OUT],
    // both directories pass: allowed
    ['mkdir -p build && cd build && make', null],
    ['mkdir -p build && cd build && cat a.js', null],
    ['mkdir -p build/sub && cd build/sub && make', null],
    ['cd nope && make', null],
    ['cd nope && cat a.js', null],
    // both directories do not pass: refused as for the directory before the change
    ['mkdir -p build && cd build && cat ../README.md', T_OUT],
    ['mkdir -p build && cd build && cat ../README.md > ../x.txt', T_OUT],
    // a target that is there is followed as before
    ['cd src && cat ../README.md', T_OUT], // (k6) the .. is outside from the hook's directory
    ['cd src/sub && cat ../../README.md', T_OUT],
    ['cd docs && rm -rf nested', PATHSPEC],
    // an absolute target that is not there does not make an unknown directory known
    ['cd - && cd /nonexistent/zz && cat a.js', REF],
  ]);
  table(p, dPs, [
    ['Set-Location nope && Set-Content -Path ../victim.txt -Value y', T_OUT],
    ['Set-Location nope && Get-Content ../README.md', T_OUT],
    ['Set-Location src && Get-Content ../README.md', T_OUT], // (k6)
  ]);
});

test('confine on: directory changes (k3, R2-2, R2-3): mapfile and readarray hide a change like eval; PowerShell cd~ is a changer with an unknown target', () => {
  const p = cdProject(K3_LIST);
  table(p, dBash, [
    ['cd src && mapfile -C "cd ..;:" -c 1 < a.js && cat README.md > ../victim.txt', T_UNKNOWN],
    ['cd src && readarray -C "cd .." -c 1 < a.js && cat README.md > ../victim.txt', T_UNKNOWN],
    ['cd src && mapfile -t x < a.js && cat a.js', T_UNKNOWN],
    // no changer in the line: judged as before
    ['mapfile -t x < src/a.js && cat README.md', null],
  ]);
  table(p, dPs, [
    ['Set-Location src/sub && cd~ && Get-ChildItem ../.. > ../../x.txt', exactly(cdUnknown('cd~', 'Get-ChildItem'))],
    ['Set-Location src/sub; cd~; Set-Content -Path x.txt -Value y', exactly(cdUnknown('cd~', 'Set-Content'))],
    ['cd~ ; Set-Content -Path x.txt -Value y', exactly(cdUnknown('cd~', 'Set-Content'))],
    ['cd~ ; Write-Output done', null],
  ]);
});

test('confine on: directory changes (k3): the PowerShell echo is a text printer like Write-Output where the directory is unknown, with no redirect and no pipeline after it', () => {
  const p = cdProject(K3_LIST);
  table(p, dPs, [
    ['Set-Location -LiteralPath src; echo hi', null],
    ['Set-Location Temp:; echo hi', null],
    ['Set-Location -LiteralPath src; Write-Output hi', null],
    ['Set-Location -LiteralPath src; echo hi > out.txt', T_UNKNOWN],
    ['Set-Location -LiteralPath src; echo hi | Set-Content out.txt', T_UNKNOWN],
    ['Set-Location -LiteralPath src; echo hi | Out-File out.txt', T_UNKNOWN],
    ['Set-Location -LiteralPath src; echo (Remove-Item -Recurse src)', T_UNKNOWN],
    ['Set-Location -LiteralPath src; Get-ChildItem', T_UNKNOWN],
  ]);
});

// ---- round k4: the shell runs the changer itself (time behind command or quoted, wrappers, enable, time -p -p) -------------------------

const K4_LIST = [...K3_LIST, 'enable', 'nice', 'nohup', 'sudo', 'xargs', 'timeout', 'stdbuf', 'setsid', 'exec', '/usr/bin/time', './cd'];

test('confine on: directory changes (k4, R3-1): a change is followed only when the shell itself runs the changer; a time behind command or builtin, or quoted, is a program', () => {
  for (const list of [K4_LIST, [...GIT_LIST, 'cd', 'pushd', 'command', 'cat'], [...GIT_LIST, 'cd', 'git', 'time', 'rm']]) {
    const p = cdProject(list);
    const has = (w) => list.includes(w);
    table(p, dBash, [
      ...(has('command') ? [
        ['command time -p cd src && cat a.js > ../victim.txt', T_OUT],
        ['command time cd src && cat a.js > ../victim.txt', T_OUT],
        ['command command time cd src && cat a.js > ../victim.txt', T_OUT],
        ['command time -p pushd src && cat a.js > ../victim.txt', T_OUT],
        ['command time cd src/sub && cat a.js > ../../victim.txt', T_OUT],
      ] : []),
      ...(has('time') ? [
        ['time -p "time" cd src && cat a.js > ../victim.txt', T_OUT],
        ["time -p 'time' cd src && cat a.js > ../victim.txt", T_OUT],
        ['time "time" cd src && cat a.js > ../victim.txt', T_OUT],
      ] : []),
    ]);
  }
  const p = cdProject(K4_LIST);
  table(p, dBash, [
    // a quoted time is no listed word: the list gate refuses it before any directory is followed
    ['"time" -p cd src && cat a.js > ../victim.txt', T_NOLIST],
    ["'time' cd src && cat a.js > ../victim.txt", T_NOLIST],
    ['t""ime cd src && cat a.js > ../victim.txt', T_NOLIST],
    ['builtin time cd src && cat a.js > ../victim.txt', T_OUT],
    // a path is a program file, never a builtin or a reserved word; one whose last component is a changer (./cd) leaves the directory unknown (k5)
    ['time ./cd src && cat a.js > ../victim.txt', T_UNKNOWN],
    ['./cd src && cat a.js > ../victim.txt', T_UNKNOWN],
    ['/usr/bin/time cd src && cat a.js > ../victim.txt', T_OUT],
    ['/usr/bin/time -p cd src && cat a.js > ../victim.txt', T_OUT],
    // the later words of such a line are judged from the directory before, as on main (no change is followed)
    ['command time -p cd src && cat ../README.md', T_OUT],
    ['command time -p cd src && cat README.md', null],
    // the reserved time twice and behind the reserved words: the shell runs the changer
    ['time -p time cd src && cat a.js > ../victim.txt', T_OUT], // ../victim.txt is outside from the hook's directory (k6)
    ['time -p time cd src && cat a.js > victim.txt', null],
    ['time -p time cd src && cat ../../x.txt', T_OUT],
  ]);
  // the words that stay followed, each with a tail that is inside only from src and a write that goes outside from src
  for (const head of ['command -p -- cd src', 'command builtin cd src', 'time -p -- cd src', 'time time -p cd src', 'time command -p cd src', 'builtin builtin cd src', 'builtin -- cd src']) {
    table(p, dBash, [
      [`${head} && cat ../README.md`, T_OUT], // (k6) the .. is outside from the hook's directory
      [`${head} && cat README.md`, null],
      [`${head} && cat README.md > ../../victim.txt`, T_OUT],
    ]);
  }
  table(p, dBash, [
    ['! time cd src && cat README.md', null],
    ['! time cd src && cat ../README.md', T_OUT],
    ['time ! cd src && cat README.md > ../../victim.txt', T_OUT],
  ]);
});

test('confine on: directory changes (k4, R3-1): a changer behind env, nice, nohup, sudo, xargs, timeout, stdbuf, setsid or exec is a program of that wrapper, never a change of the shell', () => {
  const p = cdProject(K4_LIST);
  const wrappers = ['env', 'env -i', 'env FOO=1', 'nice', 'nice -n 5', 'nohup', 'sudo', 'sudo -n', 'xargs', 'timeout 5', 'stdbuf -o0', 'setsid', 'exec', 'time env', 'command env', 'command nice'];
  for (const w of wrappers) {
    table(p, dBash, [
      [`${w} cd src && cat a.js > ../victim.txt`, T_OUT],
      [`${w} pushd src && cat a.js > ../victim.txt`, T_OUT],
      [`${w} cd src; cat a.js > ../victim.txt`, T_OUT],
      [`${w} git -C src status && cat a.js > ../victim.txt`, T_OUT],
    ]);
  }
});

test('confine on: directory changes (k4, R3-2, R3-4): enable hides a change like eval; after the reserved time at most one -p is skipped', () => {
  const p = cdProject(K4_LIST);
  table(p, dBash, [
    ['enable -n cd; cd src && cat a.js > ../victim.txt', T_UNKNOWN],
    ['enable -n cd; ls', null],
    ['time -p -p cd src && cat README.md > ../victim.txt', T_UNKNOWN],
    ['time -p -p cd src && cat README.md', T_UNKNOWN],
    ['time -p -- cd src && cat ../README.md', T_OUT], // (k6) the .. is outside from the hook's directory
  ]);
});

test('confine on: directory changes (k4, R3-1): a { or } written inside a word (xargs -I{}, {}, a{b) is no brace group, so a changer after it is not a change the shell makes', () => {
  const p = cdProject(K4_LIST);
  table(p, dBash, [
    ['xargs -I{} cd src && cat a.js > ../victim.txt', T_UNKNOWN],
    ['xargs -I {} cd src && cat a.js > ../victim.txt', T_UNKNOWN],
    ['echo {} cd src && cat a.js > ../victim.txt', T_UNKNOWN],
    ['echo hi{ cd src && cat a.js > ../victim.txt', T_UNKNOWN],
    ['echo hi} cd src && cat a.js > ../victim.txt', T_UNKNOWN],
    ['xargs echo }cd src && cat a.js > ../victim.txt', T_UNKNOWN],
    // no changer in the line: judged as before; a real brace group keeps its change in the same shell
    ['xargs -I{} echo {} && cat README.md', null],
    ['echo {} && cat README.md', null],
    ['{ cd src; cat a.js; }', null],
    ['cd src && { cat ../README.md; }', T_OUT], // (k6) the .. is outside from the hook's directory
  ]);
});

// ---- round k4b: an assignment word in front of a changer ------------------------------------------------------------------------------

test('confine on: directory changes (k4b): an assignment word in front of a changer (x=1 cd src) moves the shell, so the directory is unknown for what follows', () => {
  const p = cdProject([...K4_LIST, 'x=1', 'A=1', 'CDPATH=docs']);
  table(p, dBash, [
    ['x=1 cd src && cat a.js', T_UNKNOWN],
    ['x=1 cd src && cat ../README.md', T_UNKNOWN],
    ['x=1 cd src && cat a.js > ../victim.txt', T_UNKNOWN],
    ['x=1 cd src; cat README.md', T_UNKNOWN],
    ['x=1 cd docs && rm -rf nested', T_UNKNOWN],
    ['CDPATH=docs cd nested && cat a.js', T_UNKNOWN],
    ['A=1 B=2 pushd src && cat a.js', T_UNKNOWN],
    ['x=1 popd && cat README.md', T_UNKNOWN],
    ['x=1 command cd src && cat a.js', T_UNKNOWN],
    ['x=1 builtin cd src && cat a.js', T_UNKNOWN],
    ['x=1 "cd" src && cat a.js', T_UNKNOWN],
    ['! x=1 cd src && cat a.js', T_UNKNOWN],
    ['time x=1 cd src && cat a.js', T_UNKNOWN],
    ['x=1 cd - && cat README.md', T_UNKNOWN],
    // not a change of the shell: a reserved word behind an assignment is a program, command -v only prints, a path is a file, env is a program
    ['x=1 time cd src && cat a.js > ../victim.txt', T_OUT],
    ['x=1 command -v cd src && cat README.md > ../victim.txt', T_OUT],
    ['x=1 command -v cd src && cat README.md', null],
    ['x=1 ./cd src && cat a.js > ../victim.txt', T_UNKNOWN],
    ['x=1 env cd src && cat a.js > ../victim.txt', T_OUT],
    // no changer: judged as before
    ['x=1 ls && cat README.md', null],
    ['x=1 && cat README.md', null],
    ['cd src; x=1 ls', null],
  ]);
  // the default list refuses these by name, before and after
  table(cdProject(undefined), dBash, [
    ['x=1 cd src && cat a.js', T_NOLIST],
    ['x=1 ls && cat README.md', T_NOLIST],
  ]);
});

// ---- round k5: a brace word that is not in command position, a command word written as a path ----------------------------------------

const K5_LIST = [...K4_LIST, '/usr/bin/cd', 'Set-Content', 'Get-Content', 'Microsoft.PowerShell.Management\\Set-Location', 'Microsoft.PowerShell.ManagementSet-Location', '.\\cd', '.cd',
  'printf', 'command', 'builtin', 'time', 'Push-Location', 'SET-LOCATION', 'CD', 'Cd', 'PUSHD', 'TIME', 'COMMAND', 'Command', 'BUILTIN', 'cd.exe'];

test('confine on: directory changes (k5): a { or } that is no group word of its own where the shell reads a command word makes the directory unknown', () => {
  const p = cdProject(K5_LIST);
  table(p, dBash, [
    ['echo { cd src && cat a.js > ../victim.txt', T_UNKNOWN],
    ['echo a { cd src; } && cat a.js > ../victim.txt', T_UNKNOWN],
    ['echo } cd src && cat a.js > ../victim.txt', T_UNKNOWN],
    ['xargs -I {} echo { cd src && cat a.js > ../victim.txt', T_UNKNOWN],
    ['echo x > f { cd src; cat a.js; }', T_UNKNOWN],
    // a } closes a group only after ; & or a line break
    ['{ cd src && }', T_UNKNOWN],
    // no changer in the line: judged as before
    ['echo { && cat README.md', null],
    ['echo } && cat README.md', null],
    // real groups keep working: a { at the start, after ; & && || | ( a line break, ! time then do else and an opening {
    ['{ cd src; cat a.js; }', null],
    ['cd src && { cat ../README.md; }', T_OUT], // (k6) the .. is outside from the hook's directory
    ['if cd src; then { cat a.js; }; fi', null],
    ['if true; then { cd src; cat a.js; }; fi', null],
    ['echo hi; { cd src; cat a.js; }', null],
    ['echo hi &\n{ cd src; cat a.js; }', null],
    ['{ cd src; cat a.js\n}', null],
    ['{ cd src; cat a.js & }', null],
    ['! { cd src; }', null],
    ['time { cd src; cat a.js; }', null],
    ['{ cd src; cat a.js > ../victim.txt; }', T_OUT],
  ]);
  // R4-1: a brace word in front of every kind of changer and tail
  const tail = ' && cat a.js > ../victim.txt';
  table(p, dBash, [
    ...['echo { cd src', 'echo } cd src', 'echo a { cd src', 'echo { { cd src', 'echo { pushd src', 'echo { builtin cd src', 'echo { command cd src', 'echo { time cd src', 'printf %s { cd src', ': { cd src', 'true { cd src'].map((c) => [c + tail, T_UNKNOWN]),
    ...[' && rm -rf ../victim.txt', ' && git log -n 1 > ../victim.txt', ' && cat ../x.txt'].map((t) => [`echo { cd src${t}`, T_UNKNOWN]),
    ['echo { cd src/sub && cat b.js > ../../victim.txt', T_UNKNOWN],
  ]);
});

test('confine on: directory changes (k5, R4-2): PowerShell has no lead words, so a changer behind command, builtin, time or ! is a change that is not placed', () => {
  const p = cdProject(K5_LIST);
  table(p, dPs, [
    ...['command Set-Location src', 'command cd src', 'command -p Set-Location src', 'command Push-Location src', 'builtin Set-Location src', 'time Set-Location src', '! Set-Location src'].map((c) => [`${c} && Get-Content a.js > ../victim.txt`, T_UNKNOWN]),
    // a plain changer and the call operator stay followed, in any letter case
    ['& Set-Location src && Get-Content a.js', null],
    ['Set-Location src && Get-Content a.js', null],
    ['Set-Location src; Get-Content a.js', null],
    ['SET-LOCATION src; Get-Content a.js', null],
    ['Set-Location src && Get-Content ../README.md', T_OUT], // (k6) the .. is outside from the hook's directory
    ['Set-Location src && Get-Content a.js > ../victim.txt', T_OUT], // (k6)
    ['Set-Location src && Get-Content a.js > victim.txt', null],
    ['Set-Location src && Get-Content a.js > ../../victim.txt', T_OUT],
  ]);
});

test('confine on: directory changes (k5, R4-3): a Bash word that is a changer or lead word only when case is ignored is a program, so the directory is unknown', () => {
  const p = cdProject(K5_LIST);
  table(p, dBash, [
    ...['CD src', 'Cd src', 'PUSHD src', 'TIME cd src', 'command CD src', 'COMMAND cd src', 'Command cd src', 'BUILTIN cd src', 'cd.exe src'].map((c) => [c + ' && cat a.js > ../victim.txt', T_UNKNOWN]),
    ['CD src && cat README.md', T_UNKNOWN],
    // no changer, or the lower-case builtin: as before
    ['TIME ls && cat README.md', null],
    ['cd src && cat a.js', null],
  ]);
});

test('confine on: directory changes (k5): a command word written as a path whose last component is a changer is a change with an unknown target, in both shells', () => {
  const p = cdProject(K5_LIST);
  table(p, dBash, [
    ['./cd src && cat a.js', T_UNKNOWN],
    ['/usr/bin/cd src && cat a.js', T_UNKNOWN],
    ['command ./cd src && cat a.js > ../victim.txt', T_UNKNOWN],
    // no later command: nothing to judge against the unknown directory
    ['./cd src', null],
    // a path whose last component is not a changer stays a plain program
    ['/usr/bin/time cd src && cat a.js > ../victim.txt', T_OUT],
  ]);
  table(p, dPs, [
    ['Set-Location src && Microsoft.PowerShell.Management\\Set-Location .. && Set-Content -Path ../victim.txt -Value y', T_UNKNOWN],
    ['Set-Location src && Microsoft.PowerShell.Management\\Set-Location .. && Get-Content README.md', T_UNKNOWN],
    ['Set-Location src; Microsoft.PowerShell.Management\\Set-Location ..; Set-Content -Path ../victim.txt -Value y', T_UNKNOWN],
    ['Set-Location src && .\\cd .. && Set-Content -Path ../victim.txt -Value y', T_UNKNOWN],
    ['Microsoft.PowerShell.Management\\Set-Location src && Get-Content a.js', T_UNKNOWN],
    ['Get-Content README.md', null],
  ]);
});

// ---- round k6: a line is judged twice, with the directory changes followed and from the directory the hook reports ----------------------

const K6_LIST = [...new Set([...K5_LIST, ...K2_LIST, 'ls', 'cat', 'find', 'mkdir', 'env', 'xargs', 'printf', 'command', 'builtin', 'time', 'enable', 'nice', 'x=1', 'A=1', 'CDPATH=docs', 'git', 'echo', 'test', 'true', 'rm'])];
const K6_TAILS = [' && cat ../README.md', ' && cat README.md', ' && cat a.js > ../victim.txt', ' && rm -rf ../victim.txt', ' && rm -rf nested', ' && cat ../../x.txt', '; cat ../README.md', ' || cat a.js > ../victim.txt', ' > ../out.txt', ' && ls .. > out.txt', ''];
const K6_HEADS = [
  // plain changes, F1-F6
  'cd src', 'cd src/sub', 'cd ..', 'cd docs', 'cd lib', 'cd nope', 'cd -', 'cd', 'cd src; cd ..', 'cd src && cd ..', 'pushd src', 'pushd src && popd', 'popd', 'cd src || cd docs', 'ls || cd src',
  'test -d src && cd src', '(cd src)', '(cd src;', '{ cd src;', '{ cd src; }', 'cd src &', 'cd src |', 'cd src > out.txt;', 'cd src 2>/dev/null', '! cd nope', '! cd src', 'if cd src; then', 'while cd src; do', 'for x in 1 2; do cd src; done;',
  'cd a/b/c/lnk', 'cd -P a/b/c/lnk', 'cd .claude/worktrees/x',
  // R2-1 to R2-4, R3-1 to R3-4
  'builtin cd src', 'command cd src', 'command -p cd src', 'command -- cd src', 'command -v cd src', 'command -V cd src', 'command -x cd src', 'command time -p cd src', 'command time cd src', 'time cd src', 'time -p cd src',
  'time -p -p cd src', 'time -p -- cd src', 'time -p time cd src', 'time time cd src', '! time cd src', 'time ! cd src', 'builtin builtin cd src', 'builtin time cd src', '"time" cd src', "'time' cd src", 't""ime cd src',
  'enable -n cd; cd src', 'eval cd src;', 'mapfile -t x < a.js; cd src', 'cd nope/deeper', 'cd x.txt', 'cd notadir.txt',
  // wrappers, assignments, case, paths
  'env cd src', 'nice cd src', 'nohup cd src', 'sudo cd src', 'xargs cd src', 'timeout 5 cd src', 'stdbuf -o0 cd src', 'setsid cd src', 'exec cd src', 'x=1 cd src', 'A=1 B=2 pushd src', 'CDPATH=docs cd nested', 'x=1 command cd src',
  'CD src', 'Cd src', 'PUSHD src', 'TIME cd src', 'command CD src', 'COMMAND cd src', 'BUILTIN cd src', 'cd.exe src', './cd src', '/usr/bin/cd src', '/usr/bin/time cd src', 'time ./cd src',
  // braces and process substitution (R4-1 and the addition)
  'echo { cd src', 'echo } cd src', 'echo a { cd src', 'echo { { cd src', 'echo { pushd src', 'echo { builtin cd src', 'echo { command cd src', 'echo { time cd src', 'printf %s { cd src', ': { cd src', 'true { cd src',
  'echo <(true) { cd src', 'cat <(echo a) { cd src', 'echo (true) { cd src', 'xargs -I{} cd src', 'xargs -I {} cd src', 'echo {} cd src', 'echo hi{ cd src', 'echo hi} cd src', 'xargs echo }cd src',
  // git -C
  'git -C src status', 'git -C .. status', 'git -C src -C .. log -n 1', 'git -C src -C ../.. log -n 1', 'git -C src/sub -C ../.. log -n 1', 'git -C src log -n 1', 'git --no-pager -C src log -n 1', 'git -C src --no-pager log -n 1',
  'git -C docs rm -r nested', 'git -C docs/nested rm -r .', 'git -C .claude status', 'git -C .claude/worktrees/x clean -fdx', 'git -C src restore a.js', 'git -C src restore ../README.md', 'git -C src rm a.js', 'git -C lib restore plain/p.txt',
  'cd src && git -C .. status', 'cd src && git -C sub log -n 1', 'cd docs && git -C nested rm -r .', 'git -C ~ status', 'git -C "src/*" status', 'git -C "" status', 'git -C src commit -m "fix: x"',
];
const K6_PS_HEADS = [
  'Set-Location src', 'Set-Location ..', 'Set-Location docs', 'Set-Location nope', 'Push-Location src', 'Pop-Location', 'sl src', 'cd src', 'cd..', 'cd\\', 'cd~', 'Set-Location -LiteralPath src', 'Set-Location src -ErrorAction Stop',
  'Set-Location src -WhatIf', 'command Set-Location src', 'builtin Set-Location src', 'time Set-Location src', '! Set-Location src', '& Set-Location src', 'SET-LOCATION src', 'Microsoft.PowerShell.Management\\Set-Location src', '.\\cd src',
  'Set-Location src && Microsoft.PowerShell.Management\\Set-Location ..', 'Set-Location src && Set-Location ..', 'git -C src status', 'git -C .. status', 'Set-Location src; ls (Set-Location ..)',
];
const K6_PS_TAILS = [' && Get-Content ../README.md', ' && Get-Content README.md', ' && Set-Content -Path ../victim.txt -Value y', ' && Remove-Item -Recurse nested', '; Get-Content ../README.md', ' || Set-Content -Path ../victim.txt -Value y', ''];
// every -C <dir> pair of a git command removed
const noDashC = (line) => line.replace(/\bgit((?:\s+--no-pager)?)((?:\s+-C\s+(?:"[^"]*"|'[^']*'|\S+))+)/g, 'git$1');

test('confine on: directory changes (k6): a line allowed with the changes followed is allowed with no tracking at all once its git -C pairs are removed', () => {
  const p = cdProject(K6_LIST);
  const corpus = [];
  for (const h of K6_HEADS) for (const t of K6_TAILS) corpus.push(['Bash', h + t]);
  for (const h of K6_PS_HEADS) for (const t of K6_PS_TAILS) corpus.push(['PowerShell', h + t]);
  assert.ok(corpus.length >= 400, `the corpus has ${corpus.length} lines`);
  let allowed = 0;
  const broken = [];
  for (const [tool, line] of corpus) {
    const r = decide(p, tool, { command: line });
    if (r !== null) continue;
    allowed++;
    const plain = decide(p, tool, { command: noDashC(line) }, {}, {}, { untracked: true });
    if (plain !== null) broken.push(`${tool}: ${line} -> ${plain}`);
  }
  assert.ok(allowed >= 100, `only ${allowed} of ${corpus.length} lines are allowed: the property would hold for nothing`);
  assert.deepEqual(broken, []);
  // the line of the review that the walk alone let through: ../victim.txt is outside from the hook's directory
  dNo(dBash(p, 'echo { cd src && cat a.js > ../victim.txt'), T_UNKNOWN);
  assert.match(decide(p, 'Bash', { command: 'echo { cd src && cat a.js > ../victim.txt' }, {}, {}, { untracked: true }) || '', T_OUT);
});

test('confine on: directory changes (k6): the text shown is the unknown-directory text when the tracked pass gives it, otherwise the text of the plain pass', () => {
  const p = cdProject(K6_LIST);
  table(p, dBash, [
    ['cd src && cat ../README.md', T_OUT],
    ['cd - && cat ../README.md', T_UNKNOWN],
    ['cd src && cat ../../x.txt', T_OUT],
    ['git -C .claude status', T_CLAUDE],
    ['git -C src status', null],
    ['cd src && cat a.js', null],
    ['(cd src && ls) && cat README.md', null],
  ]);
});

test('confine on: directory changes (k6, addition): a { after a closing ) or } is not in command position', () => {
  const p = cdProject(K6_LIST);
  table(p, dBash, [
    ...['echo <(true) { cd src', 'cat <(echo a) { cd src', 'echo (true) { cd src', '(true) { cd src', 'echo <(true) { pushd src', 'echo <(true) { builtin cd src', 'echo <(true) { time cd src', 'echo <(true) { { cd src'].map((c) => [c + ' && cat a.js > ../victim.txt', T_UNKNOWN]),
    ...[' && rm -rf ../victim.txt', ' && cat ../x.txt', ' && cat README.md > ../victim.txt'].map((t) => [`echo <(true) { cd src${t}`, T_UNKNOWN]),
    ['echo <(true) { cd src/sub && cat b.js > ../../victim.txt', T_UNKNOWN],
    ['echo $(true) { cd src && cat a.js > ../victim.txt', T_VARS],
    // a { at the start, after an operator or after a reserved word is still a group
    ['true && { cd src; cat a.js; }', null],
    ['(true); { cd src; cat a.js; }', null],
    ['(true) && { cd src; cat a.js; }', null],
    ['{ true; } && { cd src; cat a.js; }', null],
  ]);
});

// ---- round k7: git started in another directory finds no repository but the project's own ---------------------------------------------

// cdProject plus: src/evil a directory of plain files shaped like a repository (HEAD, objects, refs, config), src/evil/deeper below it,
// vendor/r a nested repository (.git directory), mod a submodule (a .git file), .claude/worktrees/x another worktree (a .git file), a
// link to vendor/r inside the project (null where links cannot be made)
function repoProject(commands) {
  const p = cdProject(commands);
  const mk = (rel, body = 'x') => {
    const f = path.join(p, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  };
  for (const rel of ['src/evil/HEAD', 'src/evil/config', 'src/evil/objects/keep', 'src/evil/refs/heads/keep', 'src/evil/deeper/f.txt', 'vendor/r/.git/HEAD', 'vendor/r/a.js', 'src/hc/HEAD', 'src/hc/commondir', 'src/hc/deeper/f.txt', 'src/ho/HEAD', 'src/ho/deeper/f.txt', 'src/gd/gitdir', 'src/gd/deeper/f.txt']) mk(rel);
  mk('mod/.git', 'gitdir: ../.git/modules/mod');
  mk('mod/a.js');
  mk('.claude/worktrees/x/.git', 'gitdir: ../../../.git/worktrees/x');
  let linked = true;
  try {
    fs.symlinkSync(path.join(p, 'vendor', 'r'), path.join(p, 'rlnk'), WIN ? 'junction' : 'dir');
  } catch {
    linked = false;
  }
  return { p, linked };
}

test('confine on: git -C and git after a followed change (k7): no repository but the project\'s own, nothing in front of it', () => {
  const { p, linked } = repoProject([...CD_LIST, 'mkdir', 'head', 'coproc']);
  const refused = [
    'git -C src/evil status', 'git -C src/evil diff', 'git -C src/evil add .', 'git -C src/evil commit -m x', 'git -C src/evil/deeper status',
    'git -C vendor/r status', 'git -C vendor/r add .', 'git -C vendor/r commit -m x', 'git -C mod status', 'git -C .claude/worktrees/x status',
    'git -C nope status', 'git -C x.txt status', 'git -C SRC/EVIL status', 'git -C src/evil/../evil status',
    'cd src/evil && git status', 'cd vendor/r && git commit -m x', 'pushd vendor/r && git status', 'cd src && cd evil && git status',
    'mkdir -p t && git -C src status', 'cat a.js && git -C src status', 'git status && git -C src status', 'cd src && cat a.js && git status',
  ];
  if (linked) refused.push('git -C rlnk status', 'cd rlnk && git status');
  for (const c of refused) dNo(dBash(p, c), PATHSPEC, `${c} -> ${dBash(p, c)}`);
  const q = repoProject([...PS_CD_LIST, 'git status', 'Select-Object']).p;
  dNo(dPs(q, 'Set-Location vendor/r; git status'), PATHSPEC);
  dNo(dPs(q, 'Set-Location src/evil; git status'), PATHSPEC);
  dNo(dPs(q, 'ls; git -C src status'), PATHSPEC);
  table(p, dBash, [
    ['git -C src status', null],
    ['git -C src log -n 1', null],
    ['git -C . status', null],
    ['cd src && git status', null],
    ['cd src && cd sub && git log -n 1', null],
    ['git -C src status && ls', null],
    ['git -C src/sub status', null],
    ['cd src && git -C sub log -n 1', null],
    ['git status', null],
    ['(cd src && git status)', null],
  ]);
  assert.equal(dPs(q, 'Set-Location src; git status'), null);
  // k8: a directory with only HEAD and commondir, only HEAD, only gitdir (and a directory below each) is a repository too
  for (const d of ['src/hc', 'src/hc/deeper', 'src/ho', 'src/ho/deeper', 'src/gd', 'src/gd/deeper']) {
    dNo(dBash(p, `git -C ${d} status`), PATHSPEC, d);
    dNo(dBash(p, `cd ${d} && git status`), PATHSPEC, d);
  }
  // k8: git at the same time as another command: a pipeline part, a background command, a coproc
  for (const c of ['git -C src log -n 5 | head', 'ls | git -C src status', 'git -C src status |& cat', 'git -C src status & ls', 'ls & git -C src status', 'git -C src status &', 'ls & cat a.js && git -C src status', 'cd src && git status | cat', 'cd src && git status & true', 'coproc ls; git -C src status', 'git -C src status; coproc ls']) {
    dNo(dBash(p, c), PATHSPEC, `${c} -> ${dBash(p, c)}`);
  }
  for (const c of ['Get-Content a.js | git -C src status', 'git -C src log -n 5 | Select-Object -First 1', 'git -C src status & ls']) dNo(dPs(q, c), PATHSPEC, c);
  table(p, dBash, [
    ['git -C src status && ls', null],
    ['git -C src status; ls', null],
    ['git -C src status || ls', null],
    ['git -C src status\nls', null],
    ['git -C src status && ls | cat', PATHSPEC], // k9: a pipe anywhere in the line
    ['git status | cat', null],
    ['git status & ls', null],
    ['cd src && git status && ls', null],
  ]);
  // k9: the whole line is free of anything concurrent or substituted, wherever it stands
  for (const c of [
    'git -C src status <(echo x > src/HEAD)', 'git -C src log <(echo x)', 'git -C src status >(cat)', 'echo <(ls) && git -C src status', 'git -C src log "$(cat x)"', 'git -C src status $(ls)', 'git -C src log `ls`',
    'cd src && git status; echo $(date)', '{ cd src && git status; } | cat', '(cd src && git status) | cat', 'echo x | (cd src && git status)', 'echo "a|b" | (cd src && git status)',
    'ls & (cd src && git status)', '(cd src && git status) &', '{ ls & }; cd src && git status', 'git -C src status; echo "a" &',
  ]) dNo(dBash(p, c), /^isolation\.subagents: /, `${c} -> ${dBash(p, c)}`);
  for (const c of ['git -C src status <(echo x > src/HEAD)', 'echo <(ls) && git -C src status', '{ cd src && git status; } | cat', '(cd src && git status) | cat', 'echo x | (cd src && git status)', 'ls & (cd src && git status)', 'git -C src status & ls']) dNo(dBash(p, c), /^isolation\.subagents: /);
  for (const c of ['(Set-Location src); git status & ls', 'Set-Location src; git status (Get-Date)', 'git -C src status (New-Item src/HEAD)', 'git -C src status $(New-Item src/HEAD)', 'git -C src status @(1)', '(Set-Location src) & git status', 'git -C src status; { ls } & ls', 'ls; (Set-Location src); git status & ls', '{ Set-Location src; git status } | Write-Output', 'Write-Output x | git -C src status']) {
    dNo(dPs(q, c), /^isolation\.subagents: /, `${c} -> ${dPs(q, c)}`);
  }
  table(p, dBash, [
    ['git -C src status && echo "a | b & c"', null],
    ["git -C src commit -m 'x | y & z'", null],
    ['git -C src status 2>&1', null],
    ['git -C src status > out.txt 2>&1 && ls', null],
    ['(cd src && git status)', null],
    ['{ cd src && git status; }', null],
    ['git -C src status && ls', null],
    ['git -C src status; ls', null],
    ['git status | cat', null], // the hook's own directory: judged as on main
    ['git log $(cat x)', T_VARS],
  ]);
  // git log -n 5 &> log.txt: allowed when main allows the plain form (checked below against the same redirect without -C)
  assert.equal(dBash(p, 'git -C src log -n 5 &> log.txt'), dBash(p, 'git log -n 5 &> log.txt'));
  // a $( inside single quotes is refused by the variables rule (as on main), never by this one
  assert.equal(dBash(p, "git -C src commit -m 'x | y & $(z)'"), dBash(p, "git commit -m 'x | y & $(z)'"));
  assert.equal(dPs(q, 'git -C src status; ls'), null);
  assert.equal(dPs(q, '& git -C src status; ls'), null);
  // git started in the directory the hook reports is judged as before, whatever it holds
  for (const [dir, line] of [['vendor/r', 'git status'], ['src/evil', 'git status'], ['mod', 'git status'], ['src/evil', 'git -C . status']]) {
    const r = decide(p, 'Bash', { command: line }, {}, { cwd: path.join(p, dir) });
    assert.equal(r, null, `${dir}: ${line} -> ${r}`);
  }
});

// ---- k10: a comment with a quote character or backtick on its line refuses the line (T_B16) ---------------------------------------
test('confine on: a word-start # with a quote or backtick after it on its line is refused; other comments are judged as before (k10)', () => {
  const T_COMMENT = /^isolation\.subagents: the command has a comment \(a # that starts a word\) with a quote character or backtick after it on the same line, which can hide the next line from the check, so the command is refused; write the comment without quote characters and backticks, or leave it out\.$/;
  const PS_LIST = [...PS_CD_LIST, 'Set-Content'];
  const bashLists = [cdProject(null), cdProject([...CD_LIST, 'cat', 'ls'])];
  const ps = cdProject(PS_LIST);
  const refusedBash = [
    "ls #'\ncat ../x #'", 'ls #"\ncat ../x #"', 'ls #`\ncat ../x #`', "ls # it's", "ls #'\ncat ../x", "ls;#'\ncat ../x #'", "ls; #' \ncat ../x #'", "ls\n# fine\ncat x #'\ncat ../x #'",
    "git -C src/half status & echo x #'\ncat ../x #'", "cd src/half #'\ngit status & echo x #'", "(ls #'\n) cat ../x", "ls </dev/null #'\ncat ../x #'", "cat $'a' # x", "ls <<EOF # x\nEOF #'",
  ];
  for (const p of bashLists) {
    for (const c of refusedBash) dNo(dBash(p, c), /^isolation\.subagents: /, `${JSON.stringify(c)} -> ${dBash(p, c)}`);
    for (const c of ["ls #'\ncat ../x #'", 'ls #"\ncat ../x #"', 'ls #`\ncat ../x #`', "ls # it's", "ls; #' \ncat ../x #'", "git -C src/half status & echo x #'\ncat ../x #'", "cd src/half #'\ngit status & echo x #'"]) {
      dNo(dBash(p, c), T_COMMENT, `${JSON.stringify(c)} -> ${dBash(p, c)}`);
    }
    // judged as before: the second line is still read, and refused for what it names
    dNo(dBash(p, 'ls # x\ncat ../x'), T_OUT);
    for (const c of ['ls # a plain comment', 'ls # x\ncat README.md', 'ls "a # b\'s"', "ls 'a # b'", 'git commit -m "fix #12: it\'s done"', 'ls a#b', 'ls file#1']) {
      const r = dBash(p, c);
      assert.ok(r === null || !T_COMMENT.test(r), `${c} -> ${r}`);
    }
    for (const c of ['echo $#', 'echo ${#x}']) assert.ok(!T_COMMENT.test(dBash(p, c) || ''), c);
  }
  dOk(dBash(bashLists[0], 'ls # a plain comment'));
  dOk(dBash(bashLists[0], "ls 'a # b'"));
  dOk(dBash(bashLists[0], 'ls a#b'));
  for (const c of ["ls # '\ncat ../x # '", 'ls # "\ncat ../x # "', "ls <# ' #>\ncat ../x <# ' #>", "ls #'\ncat ../x", "ls # it's", 'ls #`\ncat ../x #`', "ls <# x\n' #>"]) {
    dNo(dPs(ps, c), T_COMMENT, `${JSON.stringify(c)} -> ${dPs(ps, c)}`);
  }
  dNo(dPs(ps, 'ls # x\ncat ../x'), T_OUT);
  dOk(dPs(ps, 'ls # a plain comment'));
  assert.ok(!T_COMMENT.test(dPs(ps, 'ls <# a block #>') || '')); // main reads <# as a redirect and refuses it, as before
  dOk(dPs(ps, "Write-Output 'a # b'"));
  assert.ok(!T_COMMENT.test(dPs(ps, 'git commit -m "fix #12"') || ''));
});

// ---- k11: the stop-parsing token --% in PowerShell refuses the line (T_B17) --------------------------------------------------------
test('confine on: an unquoted --% word in a PowerShell command is refused, whatever follows it (k11)', () => {
  const T_STOP = /^isolation\.subagents: the command uses the stop-parsing token --%, after which PowerShell reads the rest of the line as plain text, so the command cannot be judged; write the command without --%\.$/;
  const T_COMMENT = /^isolation\.subagents: the command has a comment \(a # that starts a word\)/;
  const dflt = cdProject(null);
  const full = cdProject([...PS_CD_LIST, 'Set-Content', 'Write-Output', 'cat']);
  for (const p of [dflt, full]) {
    for (const c of ["ls --% '\nGet-Content ../x\nls --% '", 'ls --% "\nGet-Content ../x\nls --% "', "cat --% '\nGet-Content ../x\ncat --% '", "ls src --% '\nGet-Content ../x\nls src --% '", 'ls --% x', 'ls --%', "ls --% '\nx # '", "ls # x\nls --% '", "ls --% x # '", "ls\n--% '", "git -C src/half status --% '\ngit status --% '", "ls\t--%\tx", "ls; ls --% x"]) {
      dNo(dPs(p, c), T_STOP, `${JSON.stringify(c)} -> ${dPs(p, c)}`);
    }
    for (const c of ["ls # --% '", "ls # --% '\nGet-Content ../x"]) assert.match(dPs(p, c) || '', T_COMMENT, c); // a comment holding it: the comment rule
    dOk(dPs(p, 'ls # --% x'));
    // k14: any unquoted token refuses, whatever stands around it (these three were "not T_B17" in k11)
    for (const c of ['ls a--%b', 'ls a--% b', 'ls --%b', "ls --%,'\nRemove-Item ../x\nls --%,'", "ls --%, '\nRemove-Item ../x\nls --%, '", 'ls --%;', 'ls (--%)', "cat --%,'\nGet-Content ../x\ncat --%,'", 'ls --%)']) {
      dNo(dPs(p, c), T_STOP, `${JSON.stringify(c)} -> ${dPs(p, c)}`);
    }
    for (const c of ["Write-Output '--%'", 'Write-Output "a --% b"']) {
      const r = dPs(p, c);
      assert.ok(r === null || !T_STOP.test(r), `${c} -> ${r}`);
    }
    // Bash is not touched: the same result as the line without the token rule
    for (const c of ['ls --% x', "ls --% 'a'"]) assert.ok(!T_STOP.test(dBash(p, c) || ''), c);
  }
  dOk(dBash(dflt, 'ls --% x')); // a Bash line is judged as on main (allowed)
});

// ---- k12: PowerShell reads U+2013, U+2014 and U+2015 as a hyphen, so the token may be written with them ---------------------------
test('confine on: the stop-parsing token written with an en dash, an em dash or a horizontal bar is refused as well (k12)', () => {
  const T_STOP = /^isolation\.subagents: the command uses the stop-parsing token --%, after which PowerShell reads the rest of the line as plain text, so the command cannot be judged; write the command without --%\.$/;
  const dflt = cdProject(null);
  const full = cdProject([...PS_CD_LIST, 'Set-Content', 'Write-Output', 'cat']);
  const dashes = ['-', ...[0x2013, 0x2014, 0x2015].map((c) => String.fromCharCode(c))];
  let rows = 0;
  for (const p of [dflt, full]) {
    for (const a of dashes) {
      for (const b of dashes) {
        if (a === '-' && b === '-') continue; // k11
        const tok = `${a}${b}%`;
        for (const c of [`ls ${tok} '\nGet-Content ../x\nls ${tok} '`, `ls ${tok} "\nGet-Content ../x\nls ${tok} "`, `ls ${tok} x`, `ls src ${tok} '\nx # '`, `ls # x\nls ${tok} '`]) {
          dNo(dPs(p, c), T_STOP, `${JSON.stringify(c)} -> ${dPs(p, c)}`);
          rows++;
        }
        for (const c of [`Write-Output '${tok}'`, `Write-Output "a ${tok} b"`]) {
          const r = dPs(p, c);
          assert.ok(r === null || !T_STOP.test(r), `${c} -> ${r}`);
          rows++;
        }
        dNo(dPs(p, `ls a${tok}b`), T_STOP, tok); // k14: was "not T_B17" in k12
        rows++;
        assert.ok(!T_STOP.test(dBash(p, `ls ${tok} x`) || ''), tok); // Bash is untouched
      }
    }
  }
  assert.equal(rows, 2 * 15 * 8);
});
