'use strict';
// scripts/comment-guard.cjs: every mode on every surface (bash, PowerShell, GitLab MCP note tools), the precedence through the
// real files, the shell commands that only mention a comment verb, opaque bodies, the logs (rule ids only) and fail-open.
// Each test runs the script as a child process with a temp GHORC_TMP, a temp user file and temp project dirs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runScript, isDeny, tmpProject, bareProject, sid, binLacks } = require('./helpers.cjs');

const HARSH = 'This is wrong and obviously broken, you should revert it.'; // T4 T6 T7
const HARSH_IDS = 'T4,T6,T7';
const CLEAN = 'I think src/a.js:3 may skip the retry path. Deliberate?';
const GH = 'gh pr comment 7';
const made = [];
test.after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const mkdir = (p) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  made.push(d);
  return d;
};

// ctx: the temp tmp dir, the user file (user: undefined = no file, a string = raw text, an object = JSON), the project dir
// (project: undefined = a dir with no ghorc.json, an object = its content, a string = raw text of a broken file).
function ctxOf({ user, project } = {}) {
  const tmp = mkdir('ghorc-cg-tmp-');
  const cfg = mkdir('ghorc-cg-cfg-');
  const userFile = path.join(cfg, 'user.json');
  if (user !== undefined) fs.writeFileSync(userFile, typeof user === 'string' ? user : JSON.stringify(user));
  let cwd;
  if (project === undefined) cwd = bareProject();
  else if (typeof project === 'string') {
    cwd = tmpProject({});
    fs.writeFileSync(path.join(cwd, '.claude', 'ghorc.json'), project);
  } else cwd = tmpProject(project);
  return { tmp, cfg, userFile, cwd };
}
const shell = (command, tool = 'Bash') => ({ tool_name: tool, tool_input: { command } });
const mcp = (body, tool = 'mcp__gitlab__create_draft_note') => ({ tool_name: tool, tool_input: { body } });

function call(input, ctx, env = {}) {
  return runScript('comment-guard.cjs', { session_id: sid(), cwd: ctx.cwd, ...input }, {
    cwd: ctx.cwd,
    env: { GHORC_TMP: ctx.tmp, GHORC_USER_FILE: ctx.userFile, GHORC_COMMENT_GUARD: '', ...env },
  });
}
const reasonOf = (r) => JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason;
const silent = (r, msg) => {
  assert.equal(r.code, 0, msg);
  assert.equal(r.out, '', msg);
  assert.equal(r.err, '', msg);
};
const files = (dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile());
const observeLog = (ctx) => {
  try {
    return fs.readFileSync(path.join(ctx.tmp, 'tone-observe.log'), 'utf8');
  } catch {
    return '';
  }
};

// the same comment on each surface: [name, an input that carries `text`]
const SURFACES = [
  ['bash', (text) => shell(`${GH} --body '${text}'`)],
  ['powershell', (text) => shell(`${GH} --body '${text}'`, 'PowerShell')],
  ['mcp', (text) => mcp(text)],
];

for (const [name, make] of SURFACES) {
  test(`${name}: off does nothing and logs nothing`, () => {
    for (const user of [undefined, { commentGuard: 'off' }]) {
      const ctx = ctxOf({ user });
      silent(call(make(HARSH), ctx));
      assert.deepEqual(files(ctx.tmp), [], 'nothing written');
    }
  });

  test(`${name}: observe allows and appends one line of rule ids`, () => {
    const ctx = ctxOf({ user: { commentGuard: 'observe' } });
    silent(call(make(HARSH), ctx));
    const lines = observeLog(ctx).split('\n').filter(Boolean);
    assert.equal(lines.length, 1);
    assert.match(lines[0], new RegExp(`^\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z \\S{1,8} ${name} would-deny ${HARSH_IDS}$`));
    assert.ok(!fs.existsSync(path.join(ctx.tmp, 'denials.log')), 'observe is not a denial');
    silent(call(make(CLEAN), ctx));
    assert.equal(observeLog(ctx).split('\n').filter(Boolean).length, 1, 'a clean comment adds no line');
  });

  test(`${name}: enforce denies with the rules found, the skill and the escape; a clean comment passes`, () => {
    const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
    const r = call(make(HARSH), ctx);
    assert.equal(r.code, 0);
    assert.ok(isDeny(r), r.out);
    assert.equal(r.err, '');
    const reason = reasonOf(r);
    for (const id of ['T4', 'T6', 'T7']) assert.ok(reason.includes(`(${id})`), id);
    assert.ok(!reason.includes('(T1)') && !reason.includes('(T14)'));
    assert.ok(reason.includes('"obviously"') && reason.includes('"you should"'), 'the short quotes');
    assert.ok(reason.includes('comment-tone skill') && reason.includes('GHORC_COMMENT_GUARD=off'));
    assert.ok(!reason.includes('could not be read exactly'));
    assert.ok(!fs.existsSync(path.join(ctx.tmp, 'tone-observe.log')), 'enforce writes no observe line');
    silent(call(make(CLEAN), ctx), 'a clean comment passes under enforce');
  });
}

test('the exact deny text for an invented case', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  const reason = reasonOf(call(mcp('Obviously src/q.js:9 is off.'), ctx));
  assert.equal(
    reason,
    'Comment guard blocked this comment. Rules found: (T7) "obviously": "Obviously". ' +
      'Rewrite it per the comment-tone skill: state the file:line fact plainly, hedge the interpretation, keep it to 2-4 sentences, ' +
      'close with an open question, no instruction to the author. Then retry the same call. ' +
      'For a deliberate exception set GHORC_COMMENT_GUARD=off (needs a client restart).',
  );
});

test('the length rules show a count, not a quote of the comment', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  const reason = reasonOf(call(mcp('x'.repeat(200)), ctx));
  assert.ok(reason.includes('(T14)') && reason.includes('200 characters, no hedge'));
  assert.ok(!reason.includes('xxxxxxxx'));
});

// ---- precedence through the real files -------------------------------------------------------------------------------------

const on = { commentTone: { enabled: true, mode: 'enforce' } };
test('precedence: the env switch off beats everything; any other env value is off too', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' }, project: on });
  assert.ok(isDeny(call(mcp(HARSH), ctx)), 'control: enforce without the env');
  silent(call(mcp(HARSH), ctx, { GHORC_COMMENT_GUARD: 'off' }));
  silent(call(mcp(HARSH), ctx, { GHORC_COMMENT_GUARD: 'OFF' }));
  silent(call(mcp(HARSH), ctx, { GHORC_COMMENT_GUARD: 'enforce' }), 'an invalid value is off, not a raise');
  silent(call(shell(`${GH} --body '${HARSH}'`), ctx, { GHORC_COMMENT_GUARD: 'off' }));
});

test('precedence: a project raises the user mode, never lowers it, and only when enabled is true', () => {
  const raise = ctxOf({ user: { commentGuard: 'observe' }, project: on });
  assert.ok(isDeny(call(mcp(HARSH), raise)), 'user observe + project enforce = enforce');
  const low = ctxOf({ user: { commentGuard: 'enforce' }, project: { commentTone: { enabled: true, mode: 'observe' } } });
  assert.ok(isDeny(call(mcp(HARSH), low)), 'user enforce + project observe stays enforce');
  const off = ctxOf({ user: { commentGuard: 'enforce' }, project: { commentTone: { enabled: false, mode: '' } } });
  assert.ok(isDeny(call(mcp(HARSH), off)), 'enabled false does not lower');
  const disabled = ctxOf({ project: { commentTone: { enabled: false, mode: 'enforce' } } });
  silent(call(mcp(HARSH), disabled), 'a project mode without enabled true does not count');
  const empty = ctxOf({ project: { commentTone: { enabled: true, mode: '' } } });
  silent(call(mcp(HARSH), empty), 'enabled true with no mode contributes nothing');
  const projectOnly = ctxOf({ project: on });
  assert.ok(isDeny(call(mcp(HARSH), projectOnly)), 'no user file: the project mode counts');
  const obs = ctxOf({ project: { commentTone: { enabled: true, mode: 'observe' } } });
  silent(call(mcp(HARSH), obs));
  assert.match(observeLog(obs), /mcp would-deny/);
});

test('precedence: with no project file at all the user mode applies (the guard does not wait for an opt-in)', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  assert.ok(!fs.existsSync(path.join(ctx.cwd, '.claude')), 'a project that never opted in');
  assert.ok(isDeny(call(shell(`${GH} --body '${HARSH}'`), ctx)));
});

test('precedence: the project file is found from a subdirectory', () => {
  const ctx = ctxOf({ project: on });
  const sub = path.join(ctx.cwd, 'a', 'b');
  fs.mkdirSync(sub, { recursive: true });
  const r = runScript('comment-guard.cjs', { session_id: sid(), cwd: sub, ...mcp(HARSH) }, { cwd: sub, env: { GHORC_TMP: ctx.tmp, GHORC_USER_FILE: ctx.userFile, GHORC_COMMENT_GUARD: '' } });
  assert.ok(isDeny(r));
});

test('a broken user file or a broken project file does not crash and does not deny', () => {
  const brokenUser = ctxOf({ user: '{not json', project: on });
  assert.ok(isDeny(call(mcp(HARSH), brokenUser)), 'the project still counts');
  const brokenProject = ctxOf({ user: { commentGuard: 'enforce' }, project: '{not json' });
  assert.ok(isDeny(call(mcp(HARSH), brokenProject)), 'the user mode still counts');
  const both = ctxOf({ user: '[1,2]', project: '{not json' });
  silent(call(mcp(HARSH), both), 'both unreadable: off');
  const odd = ctxOf({ user: { commentGuard: 'loud' }, project: { commentTone: 'enforce' } });
  silent(call(mcp(HARSH), odd), 'values of the wrong kind: off');
  const noObj = ctxOf({ user: { commentGuard: 5 }, project: { commentTone: null } });
  silent(call(shell(`${GH} --body '${HARSH}'`), noObj));
});

// ---- where it acts ---------------------------------------------------------------------------------------------------------

test('a comment verb that is only mentioned is not judged: echo, a string, a commit message, the heredoc of another command', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  for (const c of [
    `echo "${GH} --body '${HARSH}'"`,
    `echo ${GH} --body '${HARSH}'`,
    `git commit -m "${HARSH} (${GH} case)"`,
    `git commit -m "$(cat <<'EOF'\nfix: ${HARSH}\n${GH} --body x\nEOF\n)"`,
    `cat > notes.txt <<'EOF'\n${GH} --body '${HARSH}'\nEOF`,
    `grep -rn "${GH}" docs && echo '${HARSH}'`,
  ]) {
    silent(call(shell(c), ctx), c);
  }
  for (const c of [`Write-Output "${GH} --body '${HARSH}'"`, `git commit -m "${HARSH} ${GH}"`]) silent(call(shell(c, 'PowerShell'), ctx), c);
  assert.deepEqual(files(ctx.tmp), [], 'nothing written');
});

test('other shell commands and comment commands without a body pass silently, with nothing written', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  for (const c of ['git status', 'ls -la', 'npm test', 'gh pr view 7', 'gh pr create --title t --body "x"', `${GH} --edit-last`, 'gh pr review 7 --approve', 'ghost pr comment x']) {
    silent(call(shell(c), ctx), c);
  }
  assert.deepEqual(files(ctx.tmp), []);
});

test('a command without gh or glab exits at once: no config or user file is read, nothing is written', () => {
  const ctx = ctxOf({ user: '{broken', project: '{broken' });
  for (const c of ['git status', 'echo hello', 'node script.cjs --flag', 'Get-ChildItem']) {
    silent(call(shell(c), ctx), c);
    silent(call(shell(c, 'PowerShell'), ctx), c);
  }
  assert.deepEqual(files(ctx.tmp), []);
  assert.deepEqual(fs.readdirSync(ctx.tmp), []);
});

test('the other tools are ignored: a GitLab tool that carries no note, another server, an empty body, other tool names', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  silent(call(mcp(HARSH, 'mcp__other__create_note'), ctx));
  silent(call(mcp(HARSH, 'mcp__gitlab__create_merge_request'), ctx));
  silent(call(mcp('', 'mcp__gitlab__create_draft_note'), ctx));
  silent(call(mcp('   ', 'mcp__gitlab__create_draft_note'), ctx));
  silent(call({ tool_name: 'Read', tool_input: { file_path: 'x', body: HARSH } }, ctx));
  silent(call({ tool_name: 'Artifact', tool_input: { action: 'reply', text: HARSH } }, ctx));
});

test('the GitLab MCP tool names: create and update note tools, a plugin-provided server, the capitalised server name', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  for (const t of [
    'mcp__gitlab__create_draft_note',
    'mcp__gitlab__update_draft_note',
    'mcp__gitlab__create_merge_request_note',
    'mcp__gitlab__create_merge_request_discussion_note',
    'mcp__gitlab__update_merge_request_discussion_note',
    'mcp__gitlab__create_merge_request_thread',
    'mcp__gitlab__create_issue_note',
    'mcp__gitlab__update_issue_note',
    'mcp__gitlab__create_note',
    'mcp__GitLab__update_note',
    'mcp__plugin_acme_gitlab__create_draft_note',
    // 1.1.0: any server whose name contains gitlab
    'mcp__gitlab_work__create_draft_note',
    'mcp__my-gitlab__create_merge_request_note',
    'mcp__GITLAB__update_issue_note',
    'mcp__plugin_acme_gitlab_work__create_note',
  ]) {
    assert.ok(isDeny(call(mcp(HARSH, t), ctx)), t);
  }
});

test('1.1.0: publish calls of a gitlab server: enforce asks the user, observe logs, off does nothing', () => {
  const pub = (tool) => ({ tool_name: tool, tool_input: { project_id: '1', merge_request_iid: '2' } });
  const tools = ['mcp__gitlab__bulk_publish_draft_notes', 'mcp__gitlab__publish_draft_note', 'mcp__gitlab_work__bulk_publish_draft_notes'];
  const enf = ctxOf({ user: { commentGuard: 'enforce' } });
  for (const t of tools) {
    const r = call(pub(t), enf);
    assert.equal(r.code, 0, t);
    const o = JSON.parse(r.out).hookSpecificOutput;
    assert.equal(o.permissionDecision, 'ask', t);
    assert.match(o.permissionDecisionReason, /publishes GitLab draft notes/, t);
  }
  const obs = ctxOf({ user: { commentGuard: 'observe' } });
  silent(call(pub(tools[0]), obs));
  assert.match(observeLog(obs), / publish would-ask\n$/);
  const off = ctxOf({ user: { commentGuard: 'off' } });
  silent(call(pub(tools[0]), off));
  assert.deepEqual(files(off.tmp), []);
  silent(call(pub('mcp__other__bulk_publish_draft_notes'), enf));
});

test('the note text keys of an MCP tool: body, note, text, comment, message', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  for (const k of ['body', 'note', 'text', 'comment', 'comment_text', 'commentText', 'message']) {
    assert.ok(isDeny(call({ tool_name: 'mcp__gitlab__create_note', tool_input: { [k]: HARSH } }, ctx)), k);
  }
});

test('the other comment forms: glab, a heredoc body, a PowerShell here-string, a body flag in each spelling', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  for (const c of [
    `glab mr note 7 -m "${HARSH}"`,
    `glab issue comment 7 --message "${HARSH}"`,
    `gh issue comment 7 -b "${HARSH}"`,
    `gh pr review 7 --request-changes --body="${HARSH}"`,
    `${GH} --body-file - <<'EOF'\n${HARSH}\nEOF`,
    `${GH} --body "$(cat <<'EOF'\n${HARSH}\nEOF\n)"`,
    `cd sub && ${GH} -b "${HARSH}" && echo done`,
  ]) {
    assert.ok(isDeny(call(shell(c), ctx)), c);
  }
  assert.ok(isDeny(call(shell(`${GH} --body @'\n${HARSH}\n'@`, 'PowerShell'), ctx)), 'here-string');
  assert.ok(isDeny(call(shell(`& "C:\\tools\\gh.exe" pr comment 7 -b "${HARSH}"`, 'PowerShell'), ctx)), 'call operator');
  silent(call(shell(`${GH} --body-file - <<'EOF'\n${CLEAN}\nEOF`), ctx));
});

// the temp directory the child sees: its own, so a file "outside" really is outside project and temp
const tempEnv = (dir) => ({ TMPDIR: dir, TMP: dir, TEMP: dir });
const fwd = (p) => p.replace(/\\/g, '/');
const LONG = `--repo example/${'r'.repeat(170)}`; // a command of well over 160 characters with no hedge in it

test('a body file inside the project is read; one outside project and temp is not read', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  const outside = mkdir('ghorc-cg-out-');
  const temp = mkdir('ghorc-cg-temp-');
  fs.writeFileSync(path.join(ctx.cwd, 'in.md'), HARSH);
  fs.writeFileSync(path.join(ctx.cwd, 'fine.md'), CLEAN);
  fs.writeFileSync(path.join(outside, 'out.md'), HARSH);
  assert.ok(isDeny(call(shell(`${GH} --body-file in.md`), ctx, tempEnv(temp))));
  silent(call(shell(`${GH} --body-file fine.md`), ctx, tempEnv(temp)));
  silent(call(shell(`${GH} --body-file ${fwd(outside)}/out.md`), ctx, tempEnv(temp)), 'out of reach: not read, the command itself is clean');
});

test('a body file in the OS temp directory is read like one in the project (the scratchpad flow)', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  const temp = mkdir('ghorc-cg-temp-');
  const outside = mkdir('ghorc-cg-out-');
  fs.writeFileSync(path.join(temp, 'harsh.md'), HARSH);
  fs.writeFileSync(path.join(temp, 'fine.md'), CLEAN);
  fs.writeFileSync(path.join(outside, 'harsh.md'), HARSH);
  fs.writeFileSync(path.join(outside, 'fine.md'), CLEAN);
  const env = tempEnv(temp);

  // 1. a harsh body in a temp file is denied, by its own text: the reason does not say the body was unreadable
  const r = call(shell(`${GH} --body-file ${fwd(temp)}/harsh.md`), ctx, env);
  assert.ok(isDeny(r), r.out);
  for (const id of ['T4', 'T6', 'T7']) assert.ok(reasonOf(r).includes(`(${id})`), id);
  assert.ok(!reasonOf(r).includes('could not be read exactly'));
  assert.ok(isDeny(call(shell(`${GH} -F ${fwd(temp)}/harsh.md`, 'PowerShell'), ctx, env)), 'PowerShell');
  // 2. a clean body in a temp file passes, also when the command is over 160 characters (its length says nothing about the comment)
  const long = `${GH} --body-file ${fwd(temp)}/fine.md ${LONG}`;
  assert.ok(long.length > 160);
  silent(call(shell(long), ctx, env), 'clean body, long command');
  silent(call(shell(long, 'PowerShell'), ctx, env), 'PowerShell');
  // 3. a file outside project and temp is a stand-in: phrase rules on the command text only, never T12..T14
  silent(call(shell(`${GH} --body-file ${fwd(outside)}/fine.md ${LONG}`), ctx, env), 'a stand-in is not judged on its length or hedge');
  silent(call(shell(`${GH} --body-file ${fwd(outside)}/harsh.md`), ctx, env), 'the file is not read: the command is clean');
  const phrase = call(shell(`echo '${HARSH}' | ${GH} -F - ${LONG}`), ctx, env);
  assert.ok(isDeny(phrase), 'a phrase in the command text still counts');
  assert.ok(reasonOf(phrase).includes('could not be read exactly'));
  assert.ok(!reasonOf(phrase).includes('(T14)'), 'but not the missing hedge of the command line');
});

test('a body file written in the same call is judged by the statement that writes it', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  const temp = mkdir('ghorc-cg-temp-');
  const env = tempEnv(temp);
  const bashForms = [
    `printf '%s' '${HARSH}' > c.md && ${GH} --body-file c.md`,
  ];
  for (const c of bashForms) {
    const r = call(shell(c), ctx, env);
    assert.ok(isDeny(r), c);
    assert.ok(reasonOf(r).includes('could not be read exactly'), c);
  }
  const heredoc = call(shell(`cat > c.md <<'EOF'\n${HARSH}\nEOF\n${GH} -F c.md`), ctx, env);
  assert.ok(isDeny(heredoc), 'a heredoc into cat > f is the body');
  assert.ok(!reasonOf(heredoc).includes('could not be read exactly'), 'and it is read exactly');
  assert.ok(isDeny(call(shell(`Set-Content c.md '${HARSH}'; ${GH} -F c.md`, 'PowerShell'), ctx, env)), 'Set-Content');
  assert.ok(isDeny(call(shell(`'${HARSH}' | Out-File c.md\n${GH} -F c.md`, 'PowerShell'), ctx, env)), 'Out-File');
  silent(call(shell(`cat > c.md <<'EOF'\n${CLEAN}\nEOF\n${GH} -F c.md`), ctx, env), 'a clean body written first passes');
  silent(call(shell(`Set-Content c.md '${CLEAN}'; ${GH} -F c.md`, 'PowerShell'), ctx, env));
  silent(call(shell(`cat > other.md <<'EOF'\n${HARSH}\nEOF\n${GH} -F c.md`), ctx, env), 'another file is not the body');
});

test('written text the shell may change is not the body: an expanded heredoc, a here-string with a second value, a cd first', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  const temp = mkdir('ghorc-cg-temp-');
  const env = tempEnv(temp);
  // a clean-looking text whose stand-in is judged by phrases only: no hedge or length rule fires, a harsh phrase still does
  for (const c of [
    `X=1
cat > c.md <<EOF
${HARSH} $X
EOF
${GH} -F c.md`,
    `cd sub
cat > c.md <<'EOF'
${HARSH}
EOF
${GH} -F c.md`,
  ]) {
    const r = call(shell(c), ctx, env);
    assert.ok(isDeny(r), c);
    assert.ok(reasonOf(r).includes('could not be read exactly'), `${c}: it stands in`);
  }
  const ps = `@'
${HARSH}
'@ | Set-Content c.md -Value 'x'
${GH} -F c.md`;
  assert.ok(reasonOf(call(shell(ps, 'PowerShell'), ctx, env)).includes('could not be read exactly'), 'a here-string with a second value');
  silent(call(shell(`cat > c.md <<EOF
${CLEAN} $X
EOF
${GH} -F c.md`), ctx, env), 'a clean stand-in passes');
});

test('a heredoc on stdin that the shell expands stands in; a quoted one is the body (f3b)', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  const env = tempEnv(mkdir('ghorc-cg-temp-'));
  const dyn = call(shell(`X=1\n${GH} -F - <<EOF\n${HARSH} $X\nEOF`), ctx, env);
  assert.ok(isDeny(dyn));
  assert.ok(reasonOf(dyn).includes('could not be read exactly'), 'it stands in');
  silent(call(shell(`X=1\n${GH} -F - <<EOF\n${CLEAN} $X\nEOF`), ctx, env), 'a clean stand-in passes');
  const quoted = call(shell(`${GH} -F - <<'EOF'\n${HARSH} $X\nEOF`), ctx, env);
  assert.ok(isDeny(quoted));
  assert.ok(!reasonOf(quoted).includes('could not be read exactly'), 'a quoted delimiter is the body');
});

test('a body file that is rewritten in the same call: the new text is judged, not the old file on disk', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  const temp = mkdir('ghorc-cg-temp-');
  const env = tempEnv(temp);
  fs.writeFileSync(path.join(ctx.cwd, 'old-harsh.md'), HARSH);
  fs.writeFileSync(path.join(ctx.cwd, 'old-clean.md'), CLEAN);
  // old harsh file on disk, the command rewrites it clean and posts: allowed
  silent(call(shell(`cat > old-harsh.md <<'EOF'\n${CLEAN}\nEOF\n${GH} -F old-harsh.md`), ctx, env));
  silent(call(shell(`Set-Content old-harsh.md '${CLEAN}'; ${GH} -F old-harsh.md`, 'PowerShell'), ctx, env));
  // old clean file, rewritten harsh: denied
  assert.ok(isDeny(call(shell(`cat > old-clean.md <<'EOF'\n${HARSH}\nEOF\n${GH} -F old-clean.md`), ctx, env)));
  assert.ok(isDeny(call(shell(`echo '${HARSH}' | tee old-clean.md\n${GH} --body-file old-clean.md`), ctx, env)));
  assert.ok(isDeny(call(shell(`Set-Content old-clean.md '${HARSH}'; ${GH} -F old-clean.md`, 'PowerShell'), ctx, env)));
  // without a rewrite the file on disk still decides
  assert.ok(isDeny(call(shell(`${GH} -F old-harsh.md`), ctx, env)));
  silent(call(shell(`${GH} -F old-clean.md`), ctx, env));
});

test('recognise first: a command that is no comment call does not read the mode, and starts no process (POSIX, fake git)', (t) => {
  if (process.platform === 'win32') return t.skip('a fake git on PATH needs a POSIX shell');
  const base = mkdir('ghorc-cg-fakegit-');
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  const marker = path.join(base, 'git-calls.txt');
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho "$@" >> ${marker}\nexit 1\n`, { mode: 0o755 });
  const wt = path.join(base, 'wt'); // a linked worktree: .git is a file; no project file of its own
  fs.mkdirSync(wt);
  fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /nonexistent/.git/worktrees/x\n');
  const spawns = (command, mode) => {
    const ctx = ctxOf({ user: { commentGuard: mode } });
    ctx.cwd = wt;
    fs.rmSync(marker, { force: true });
    const r = call(shell(command), ctx, { PATH: `${bin}:${process.env.PATH}` });
    assert.equal(r.code, 0);
    return { n: fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim().split('\n').length : 0, r };
  };
  for (const mode of ['observe', 'off']) {
    assert.equal(spawns('git commit -m "walk through the flow"', mode).n, 0, `through: ${mode}`);
    assert.equal(spawns('echo "high enough" | cat', mode).n, 0, `high: ${mode}`);
    assert.equal(spawns('gh pr list', mode).n, 0, `gh pr list: ${mode}`);
    assert.equal(spawns(`echo "${GH} --body x"`, mode).n, 0, `a mention: ${mode}`);
  }
  assert.ok(spawns(`${GH} --body '${CLEAN}'`, 'observe').n <= 1, 'a comment call: at most one process');
  assert.equal(spawns(`${GH} --body '${CLEAN}'`, 'enforce').n, 0, 'enforce in the user file: the project file is not looked up');
  assert.equal(spawns('gh pr list', 'enforce').n, 0);
});

// ---- the observe log is not written through a link or into a directory that is not private -------------------------------------

function observeHit(ctx) {
  silent(call(mcp(HARSH), ctx));
}

test('the observe log append never follows a link: the target stays as it was and nothing else is written (POSIX)', (t) => {
  if (process.platform === 'win32') return t.skip('links and modes as on POSIX');
  const ctx = ctxOf({ user: { commentGuard: 'observe' } });
  const victim = path.join(mkdir('ghorc-cg-victim-'), 'private.txt');
  fs.writeFileSync(victim, 'PRIVATE-LINE\n'.repeat(30000)); // over the 256 KB cap: a trim would copy it
  const before = fs.readFileSync(victim);
  fs.symlinkSync(victim, path.join(ctx.tmp, 'tone-observe.log'));
  observeHit(ctx);
  assert.ok(fs.lstatSync(path.join(ctx.tmp, 'tone-observe.log')).isSymbolicLink(), 'the link is still a link');
  assert.ok(fs.readFileSync(victim).equals(before), 'the target is unchanged');
  assert.deepEqual(files(ctx.tmp).filter((f) => f !== 'tone-observe.log'), [], 'no copy of it in the tmp directory');
});

test('the observe log is not written into a tmp directory that is a link or not ours; a group-writable one of ours is repaired (POSIX)', (t) => {
  if (process.platform === 'win32') return t.skip('links and modes as on POSIX');
  const real = mkdir('ghorc-cg-real-');
  const link = path.join(mkdir('ghorc-cg-linkbase-'), 'tmplink');
  fs.symlinkSync(real, link);
  const viaLink = ctxOf({ user: { commentGuard: 'observe' } });
  viaLink.tmp = link;
  observeHit(viaLink);
  assert.deepEqual(fs.readdirSync(real), [], 'nothing through the link');

  const open = ctxOf({ user: { commentGuard: 'observe' } });
  fs.chmodSync(open.tmp, 0o777);
  observeHit(open);
  assert.equal(fs.statSync(open.tmp).mode & 0o777, 0o700, 'repaired as report-check does');
  assert.match(observeLog(open), /mcp would-deny T4,T6,T7/);

  const file = path.join(mkdir('ghorc-cg-notdir-'), 'f');
  fs.writeFileSync(file, 'x');
  const notDir = ctxOf({ user: { commentGuard: 'observe' } });
  notDir.tmp = file;
  observeHit(notDir); // silent(): no error, the call is allowed
  assert.equal(fs.readFileSync(file, 'utf8'), 'x');
});

test('an opaque body (pipe, variable, substitution) is judged by the text of its command, and the reason says so', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  for (const c of [`echo '${HARSH}' | ${GH} -F -`, `body='${HARSH}'; ${GH} --body "$body"`, `${GH} --body "${HARSH} $(date)"`]) {
    const r = call(shell(c), ctx);
    assert.ok(isDeny(r), c);
    assert.ok(reasonOf(r).includes('could not be read exactly'), c);
  }
  silent(call(shell(`echo '${CLEAN}' | ${GH} -F -`), ctx), 'a clean opaque body passes');
  silent(call(shell(`${GH} --body "$(cat notes.md)"`), ctx), 'an opaque body with no text to judge passes');
  const obs = ctxOf({ user: { commentGuard: 'observe' } });
  silent(call(shell(`echo '${HARSH}' | ${GH} -F -`), obs));
  assert.match(observeLog(obs), /bash would-deny T4,T6,T7/);
});

// ---- logs -------------------------------------------------------------------------------------------------------------------

test('the denial log holds the hook and the rule ids, never the comment', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  const marker = 'ZEBRAMARKERWORD';
  assert.ok(isDeny(call(mcp(`This is wrong, obviously, ${marker} in src/q.js:9.`), ctx)));
  assert.ok(isDeny(call(shell(`${GH} --body 'This is wrong ${marker}'`), ctx)));
  const lines = fs.readFileSync(path.join(ctx.tmp, 'denials.log'), 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\S+ \S{1,8} comment-guard T4,T7$/);
  assert.match(lines[1], /^\S+ \S{1,8} comment-guard T4$/);
  for (const f of files(ctx.tmp)) assert.ok(!fs.readFileSync(path.join(ctx.tmp, f), 'utf8').includes(marker), `${f} holds no comment text`);
});

test('no log file holds comment text in any mode', () => {
  const marker = 'QUOKKAMARKERWORD';
  for (const mode of ['observe', 'enforce']) {
    const ctx = ctxOf({ user: { commentGuard: mode } });
    call(mcp(`obviously ${marker}`), ctx);
    call(shell(`echo 'obviously ${marker}' | ${GH} -F -`), ctx);
    call(shell(`${GH} --body 'obviously ${marker}'`, 'PowerShell'), ctx);
    assert.ok(files(ctx.tmp).length >= 1, mode);
    for (const f of files(ctx.tmp)) assert.ok(!fs.readFileSync(path.join(ctx.tmp, f), 'utf8').includes(marker), `${mode}: ${f}`);
  }
});

test('observe log cap: over 256 KB the newest half is kept and the new line is the last', () => {
  const ctx = ctxOf({ user: { commentGuard: 'observe' } });
  const line = (i) => `2026-01-01T00:00:00.000Z abcd1234 bash would-deny T7 #${String(i).padStart(6, '0')}`;
  const old = Array.from({ length: 5000 }, (_x, i) => line(i)).join('\n') + '\n';
  assert.ok(old.length > 256 * 1024);
  fs.writeFileSync(path.join(ctx.tmp, 'tone-observe.log'), old);
  silent(call(mcp(HARSH), ctx));
  const text = observeLog(ctx);
  const lines = text.split('\n').filter(Boolean);
  assert.ok(text.length < 256 * 1024 * 0.6, `kept about half: ${text.length}`);
  assert.ok(lines[0].endsWith('#002500') || lines[0].endsWith('#002501') || lines[0].endsWith('#002502') || /#00\d{4}$/.test(lines[0]), 'starts at a whole line');
  assert.ok(Number(lines[0].slice(-6)) > 2000, 'the oldest lines are gone');
  assert.ok(lines[lines.length - 2].endsWith('#004999'), 'the newest old line is kept');
  assert.match(lines[lines.length - 1], /mcp would-deny T4,T6,T7$/);
  assert.ok(lines.every((l) => /^\S+ \S+ \S+ would-deny /.test(l)), 'every line whole');
});

test('observe log below the cap is only appended to', () => {
  const ctx = ctxOf({ user: { commentGuard: 'observe' } });
  fs.writeFileSync(path.join(ctx.tmp, 'tone-observe.log'), '2026-01-01T00:00:00.000Z abcd1234 bash would-deny T7\n');
  silent(call(mcp(HARSH), ctx));
  assert.equal(observeLog(ctx).split('\n').filter(Boolean).length, 2);
});

test('cleanup trims tone-observe.log by age like the denial log', () => {
  const tmp = mkdir('ghorc-cg-clean-');
  const saved = process.env.GHORC_TMP;
  process.env.GHORC_TMP = tmp;
  try {
    const { cleanup } = require('../scripts/lib/tmp.cjs');
    const now = Date.parse('2026-06-30T00:00:00Z');
    const lines = ['2026-06-01T00:00:00.000Z aaaaaaaa bash would-deny T7', '2026-06-29T00:00:00.000Z bbbbbbbb mcp would-deny T4'];
    fs.writeFileSync(path.join(tmp, 'tone-observe.log'), `${lines.join('\n')}\n`);
    fs.writeFileSync(path.join(tmp, 'denials.log'), `${lines.join('\n')}\n`);
    const root = bareProject();
    assert.equal(cleanup(root, 7, now), 2, 'one old line of each log');
    assert.equal(fs.readFileSync(path.join(tmp, 'tone-observe.log'), 'utf8'), `${lines[1]}\n`);
    assert.equal(fs.readFileSync(path.join(tmp, 'denials.log'), 'utf8'), `${lines[1]}\n`);
  } finally {
    if (saved === undefined) delete process.env.GHORC_TMP;
    else process.env.GHORC_TMP = saved;
  }
});

test('hook-io deny(reason, { log }): the log gets the given text; without it the reason, as before', { skip: binLacks('P5') }, () => {
  const ctx = ctxOf({ project: { git: { guard: true } } });
  const g = runScript('git-guard.cjs', { session_id: sid(), cwd: ctx.cwd, ...shell('git push --force origin feat/x') }, { cwd: ctx.cwd, env: { GHORC_TMP: ctx.tmp } });
  assert.ok(isDeny(g), g.out);
  const log = fs.readFileSync(path.join(ctx.tmp, 'denials.log'), 'utf8');
  assert.match(log, /git-guard \(force push\)/, 'an existing caller logs its reason');
});

// ---- fail open ---------------------------------------------------------------------------------------------------------------

test('fail open: bad stdin, bad JSON, missing fields, wrong types', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  const raw = (input) => runScript('comment-guard.cjs', input, { cwd: ctx.cwd, env: { GHORC_TMP: ctx.tmp, GHORC_USER_FILE: ctx.userFile, GHORC_COMMENT_GUARD: '' } });
  for (const input of ['', 'not json', '[1]', 'null', '{}', '{"tool_name":"Bash"}', '{"tool_name":"Bash","tool_input":null}', '{"tool_name":"Bash","tool_input":{"command":5}}', '{"tool_name":"mcp__gitlab__create_note","tool_input":"x"}', '{"tool_name":"mcp__gitlab__create_note","tool_input":{"body":7}}']) {
    silent(raw(input), JSON.stringify(input));
  }
});

test('fail open: an error inside the guard allows the call and writes one stderr line', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  // GHORC_TMP names a regular file: the guard cannot log, and must still allow
  const file = path.join(ctx.cfg, 'not-a-dir');
  fs.writeFileSync(file, 'x');
  const obs = ctxOf({ user: { commentGuard: 'observe' } });
  const r = runScript('comment-guard.cjs', { session_id: sid(), cwd: obs.cwd, ...mcp(HARSH) }, { cwd: obs.cwd, env: { GHORC_TMP: file, GHORC_USER_FILE: obs.userFile, GHORC_COMMENT_GUARD: '' } });
  assert.equal(r.code, 0);
  assert.equal(r.out, '');
  assert.ok(r.err === '' || /^comment-guard: internal error \(.+\), the call is allowed\n$/.test(r.err), r.err);
});

test('--help prints and exits 0', () => {
  const r = runScript('comment-guard.cjs', '', { args: ['--help'] });
  assert.equal(r.code, 0);
  assert.match(r.out, /comment-guard\.cjs/);
  assert.match(r.out, /GHORC_COMMENT_GUARD/);
  assert.match(r.out, /publish_draft_note and bulk_publish_draft_notes[^.]*enforce answers ask/);
  assert.match(r.out, /name contains gitlab \(any case\)/);
});

// ---- registration -------------------------------------------------------------------------------------------------------------

test('hooks.json: one Bash|PowerShell registration and one GitLab MCP note matcher, both for comment-guard.cjs', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks', 'hooks.json'), 'utf8'));
  const mine = doc.hooks.PreToolUse.filter((e) => e.hooks.some((h) => h.command.includes('comment-guard.cjs')));
  assert.equal(mine.length, 2);
  assert.deepEqual(mine.map((e) => e.matcher), [
    'Bash|PowerShell',
    '^mcp__(?:[A-Za-z0-9-]|_(?!_))*[Gg][Ii][Tt][Ll][Aa][Bb](?:[A-Za-z0-9-]|_(?!_))*__((create|update)_(draft_note|merge_request_note|merge_request_discussion_note|merge_request_thread|issue_note|note)|publish_draft_note|bulk_publish_draft_notes)$',
  ]);
  for (const e of mine) {
    assert.equal(e.hooks.length, 1);
    assert.equal(e.hooks[0].type, 'command');
    assert.equal(e.hooks[0].command, 'node "${CLAUDE_PLUGIN_ROOT}/scripts/comment-guard.cjs"');
    assert.equal(e.hooks[0].timeout, 10);
  }
  for (const ev of Object.keys(doc.hooks)) {
    if (ev !== 'PreToolUse') assert.ok(!JSON.stringify(doc.hooks[ev]).includes('comment-guard'), ev);
  }
  assert.match(doc.description, /comment guard \(PreToolUse on the GitLab MCP note tools and Bash\|PowerShell; acts where the effective mode is not off\)/);
  const mcpRe = new RegExp(mine[1].matcher);
  for (const t of ['mcp__gitlab__create_draft_note', 'mcp__GitLab__update_note', 'mcp__plugin_acme_gitlab__create_issue_note',
    'mcp__gitlab_work__create_draft_note', 'mcp__gitlab__publish_draft_note', 'mcp__gitlab__bulk_publish_draft_notes']) assert.ok(mcpRe.test(t), t);
  for (const t of ['mcp__other__create_note', 'Bash', 'mcp__gitlab__create_merge_request', 'mcp__gitlab__list_draft_notes',
    'mcp__git__create_note', 'mcp__gitlab__x__create_note']) assert.ok(!mcpRe.test(t), t);
});

test('a line continuation right after the program name still reaches the guard (N12)', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  const temp = mkdir('ghorc-cg-temp-');
  const env = tempEnv(temp);
  assert.ok(isDeny(call(shell(`gh \\\n pr comment 7 --body '${HARSH}'`), ctx, env)), 'gh, space, backslash');
  assert.ok(isDeny(call(shell(`gh\\\n pr comment 7 --body '${HARSH}'`), ctx, env)), 'gh, backslash, newline');
  assert.ok(isDeny(call(shell(`gh\\\r\n pr comment 7 --body '${HARSH}'`), ctx, env)), 'with CRLF');
  silent(call(shell(`gh\\\n pr comment 7 --body '${CLEAN}'`), ctx, env), 'a clean comment still passes');
  silent(call(shell('echo through\\\n high'), ctx, env), 'other words do not reach the guard');
});

test('glab mr note -R o/r list 7 is a read: nothing is judged or logged (N10)', () => {
  const ctx = ctxOf({ user: { commentGuard: 'enforce' } });
  silent(call(shell(`glab mr note -R o/r list 7 --body '${HARSH}'`), ctx));
  assert.deepEqual(files(ctx.tmp), []);
});
