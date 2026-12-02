'use strict';
// scripts/lib/body.cjs: the text of a comment taken out of a gh or glab command. A verb that only appears inside other text is
// not a comment command; a body that cannot be read here (a pipe, a variable, a substitution, a file out of reach) is opaque and
// then comes back as the text of the unit that carries the command.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { extract } = require('../scripts/lib/body.cjs');

const fwd = (p) => p.replace(/\\/g, '/');
const REAL_TMP = os.tmpdir();
const mk = (prefix) => fs.mkdtempSync(path.join(REAL_TMP, prefix));
// The OS temp directory is a place body files are read from, so a test that needs a file "outside" gives extract() another one.
function useTemp(t, dir) {
  const keys = ['TMPDIR', 'TMP', 'TEMP'];
  const saved = keys.map((k) => process.env[k]);
  keys.forEach((k) => (process.env[k] = dir));
  t.after(() => keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i]))));
}
const rm = (...dirs) => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
const GH = 'gh pr comment';
const ps = (command, opts = {}) => extract(command, { powershell: true, ...opts });

const NOTHING = { recognised: false, opaque: false, texts: [], standIns: [] };

test('each of the eight comment forms is recognised and its --body is read', () => {
  const forms = ['gh pr comment', 'gh pr review', 'gh issue comment', 'gh issue review', 'glab mr note', 'glab mr comment', 'glab issue note', 'glab issue comment'];
  for (const f of forms) {
    assert.deepEqual(extract(`${f} 7 --body "I think so"`), { recognised: true, opaque: false, standIns: [], texts: ['I think so'] }, f);
    assert.deepEqual(ps(`${f} 7 --body 'I think so'`), { recognised: true, opaque: false, standIns: [], texts: ['I think so'] }, `ps ${f}`);
  }
});

test('other gh and glab commands are not comment commands', () => {
  for (const c of ['gh pr view 7 --comments', 'gh pr create --body "x"', 'gh issue create --body "x"', 'gh pr merge 7', 'glab mr view 7', 'glab mr create -d "x"', 'gh api repos/example/repo/issues/1/comments -f body=x', 'gh', 'glab', 'ghost pr comment 7 --body x']) {
    assert.deepEqual(extract(c), NOTHING, c);
  }
});

test('the body flags in every spelling', () => {
  const same = (command, text) => assert.deepEqual(extract(command), { recognised: true, opaque: false, standIns: [], texts: [text] }, command);
  same(`${GH} 7 --body "a b"`, 'a b');
  same(`${GH} 7 --body 'a b'`, 'a b');
  same(`${GH} 7 --body=a-b`, 'a-b');
  same(`${GH} 7 --body="a b"`, 'a b');
  same(`${GH} 7 -b "a b"`, 'a b');
  same(`${GH} 7 -b 'a b'`, 'a b');
  same(`${GH} 7 -b=ab`, 'ab');
  same(`${GH} 7 -bab`, 'ab');
  same(`${GH} 7 --message "a b"`, 'a b');
  same('glab mr note 7 -m "a b"', 'a b');
  same('glab mr note 7 --message="a b"', 'a b');
  same('glab mr note create 7 -m "a b"', 'a b');
  same(`${GH} 7 -R example/repo --body "a b"`, 'a b');
  same(`${GH} 7 --body "a b" -R example/repo`, 'a b');
  same(`${GH} 7 --body a\\ b`, 'a b');
  same(`${GH} 7 --body "say \\"hi\\" and \\$HOME"`, 'say "hi" and $HOME');
  same(`${GH} 7 --body 'it'\\''s here'`, "it's here");
  same(`${GH} 7 --body $'two\\nlines'`, 'two\nlines');
  same(`${GH} 7 --body "line one\nline two"`, 'line one\nline two');
  same(`${GH} 7 \\\n  --body "continued"`, 'continued');
});

test('a comment command with no body flag has no text and is not opaque', () => {
  for (const c of [`${GH} 7 --edit-last`, `${GH} 7`, 'gh pr review 7 --approve', `${GH} 7 --web`]) {
    assert.deepEqual(extract(c), { recognised: true, opaque: false, standIns: [], texts: [] }, c);
  }
});

test('the command is found after other commands, env assignments and wrappers', () => {
  const r = { recognised: true, opaque: false, standIns: [], texts: ['yo'] };
  assert.deepEqual(extract(`cd sub && ${GH} 7 -b "yo" && echo done`), r);
  assert.deepEqual(extract(`echo start; ${GH} 7 -b "yo"; echo done`), r);
  assert.deepEqual(extract(`GH_TOKEN=x ${GH} 7 -b "yo"`), r);
  assert.deepEqual(extract(`echo hi\n${GH} 7 -b "yo"\necho bye`), r);
  assert.deepEqual(extract(`bash -c '${GH} 7 -b "yo"'`), r);
  assert.deepEqual(extract(`/usr/bin/gh pr comment 7 -b "yo"`), r);
  assert.deepEqual(extract(`gh.exe pr comment 7 -b "yo"`), r);
  assert.deepEqual(extract(`${GH} 7 -b "yo" 2>&1 | tail -1`), r);
});

test('two comment commands in one command: both bodies', () => {
  const r = extract(`${GH} 7 -b "first one" && glab mr note 8 -m "second one"`);
  assert.equal(r.recognised, true);
  assert.equal(r.opaque, false);
  assert.deepEqual(r.texts, ['first one', 'second one']);
});

test('heredocs: --body-file - and a command substitution of cat <<', () => {
  assert.deepEqual(extract(`${GH} 7 --body-file - <<'EOF'\nline one\nline two\nEOF`), { recognised: true, opaque: false, standIns: [], texts: ['line one\nline two'] });
  assert.deepEqual(extract(`${GH} 7 -F - <<EOF\nplain tag\nEOF`), { recognised: true, opaque: false, standIns: [], texts: ['plain tag'] });
  assert.deepEqual(extract(`${GH} 7 --body-file=- <<-'END'\n\tbody\n\tEND`), { recognised: true, opaque: false, standIns: [], texts: ['\tbody'] }, 'a <<- document');
  assert.deepEqual(extract(`${GH} 7 --body "$(cat <<'EOF'\nbody text\nmore text\nEOF\n)"`), { recognised: true, opaque: false, standIns: [], texts: ['body text\nmore text'] });
  assert.deepEqual(extract(`glab mr note 7 -m "$(cat <<'EOF'\nfor glab\nEOF\n)" && echo ok`), { recognised: true, opaque: false, standIns: [], texts: ['for glab'] });
  assert.deepEqual(extract(`${GH} 7 --body-file - <<< "a here-string"`), { recognised: true, opaque: false, standIns: [], texts: ['a here-string'] });
  const two = extract(`cat > notes.txt <<'EOF'\nnot the comment\nEOF\n${GH} 7 --body-file - <<'EOF'\nthe comment\nEOF`);
  assert.deepEqual(two, { recognised: true, opaque: false, standIns: [], texts: ['the comment'] }, 'a heredoc of another command is not the body');
});

test('a verb that is only mentioned is not recognised: echo, a string, a commit message, a heredoc, a comment', () => {
  for (const c of [
    `echo "${GH} 7 --body hi"`,
    `echo ${GH} 7 --body hi`,
    `printf '%s' "${GH} 7"`,
    `git commit -m "docs: ${GH} guard"`,
    `git commit -m "$(cat <<'EOF'\nfix: the ${GH} case\nEOF\n)"`,
    `cat > f.txt <<'EOF'\n${GH} 7 --body x\nEOF`,
    `cat <<EOF | tee out.txt\n${GH} 7 --body x\nEOF`,
    `# ${GH} 7 --body x`,
    `grep -r "${GH}" docs`,
    `node script.cjs '${GH} 7 --body x'`,
  ]) {
    assert.deepEqual(extract(c), NOTHING, c);
  }
  for (const c of [`Write-Output "${GH} 7"`, `Write-Host '${GH} 7'`, `git commit -m "${GH} fix"`, `echo ${GH} 7 -b x`, `@'\n${GH} 7 -b x\n'@ | Set-Content f.txt`]) {
    assert.deepEqual(ps(c), NOTHING, `ps: ${c}`);
  }
});

test('a body from a pipe, a variable or a substitution is opaque and the unit text comes back', () => {
  const pipe = extract(`echo "I think so" | ${GH} 7 -F -`);
  assert.equal(pipe.recognised, true);
  assert.equal(pipe.opaque, true);
  assert.deepEqual(pipe.texts, [`echo "I think so" | ${GH} 7 -F -`]);

  const bare = extract(`${GH} 7 --body-file -`);
  assert.deepEqual([bare.recognised, bare.opaque, bare.texts], [true, true, [`${GH} 7 --body-file -`]], 'stdin with nothing behind it');

  const piped = extract(`cat <<'EOF' | ${GH} 7 --body-file -\nfrom a document\nEOF`);
  assert.equal(piped.opaque, true);
  assert.ok(piped.texts.some((t) => t.includes('from a document')), 'the heredoc of the first stage is part of the text');

  const variable = extract(`body="my text here"; ${GH} 7 --body "$body"`);
  assert.equal(variable.recognised, true);
  assert.equal(variable.opaque, true);
  assert.ok(variable.texts.some((t) => t.includes(`${GH} 7 --body "$body"`)), 'the command');
  assert.ok(variable.texts.some((t) => t.includes('my text here')), 'the statement that assigns the variable');

  const fromDoc = extract(`body=$(cat <<'EOF'\nassigned in a heredoc\nEOF\n)\n${GH} 7 --body "$body"`);
  assert.equal(fromDoc.opaque, true);
  assert.ok(fromDoc.texts.some((t) => t.includes('assigned in a heredoc')));

  for (const c of [`${GH} 7 --body "$(cat notes.md)"`, `${GH} 7 --body "$(git log -1 --format=%B)"`, `${GH} 7 --body $(cat notes.md)`, `${GH} 7 --body \`cat notes.md\``, `${GH} 7 --body "text $VAR more"`, `${GH} 7 --body "\${VAR}"`, `${GH} 7 --body $VAR`, `${GH} 7 --body`]) {
    const r = extract(c);
    assert.equal(r.recognised, true, c);
    assert.equal(r.opaque, true, c);
    assert.ok(r.texts.length >= 1 && r.texts.every((t) => t.includes('gh pr comment')), `${c}: the text of the command`);
  }
});

test('a command that cannot be read with certainty comes back whole, as opaque', () => {
  for (const c of [`${GH} 7 --body "never closed`, `${GH} 7 --body 'never closed`, `${GH} 7 -F - <<'EOF'\nno terminator`]) {
    const r = extract(c);
    assert.equal(r.recognised, true, c);
    assert.equal(r.opaque, true, c);
    assert.ok(r.texts.includes(c), c);
  }
  const sub = extract(`echo "$(${GH} 7 --body 'hidden')"`);
  assert.deepEqual([sub.recognised, sub.opaque], [true, true], 'inside a substitution the command is found but not read');
  assert.ok(sub.texts.some((t) => t.includes('hidden')));
});

test('a body file under cwd or root is read; one outside, missing, over 64 KB or through a link is opaque', (t) => {
  const root = mk('ghorc-body-root-');
  const out = mk('ghorc-body-out-');
  const elsewhere = mk('ghorc-body-else-');
  useTemp(t, elsewhere);
  t.after(() => rm(root, out, elsewhere));
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'note.md'), 'I think the file text may be fine\n');
  fs.writeFileSync(path.join(root, 'sub', 'deep.md'), 'deep file text');
  fs.writeFileSync(path.join(root, 'big.md'), 'x'.repeat(70 * 1024));
  fs.writeFileSync(path.join(root, 'empty.md'), '  \n');
  fs.writeFileSync(path.join(out, 'secret.md'), 'OUTSIDE-MARKER text');
  const o = { cwd: root, root };

  assert.deepEqual(extract(`${GH} 7 --body-file note.md`, o), { recognised: true, opaque: false, standIns: [], texts: ['I think the file text may be fine\n'] });
  assert.deepEqual(extract(`${GH} 7 -F ./sub/../note.md`, o).texts, ['I think the file text may be fine\n'], 'a path with .. that stays inside');
  assert.deepEqual(extract(`${GH} 7 --body-file=${fwd(path.join(root, 'sub', 'deep.md'))}`, o).texts, ['deep file text'], 'an absolute path inside');
  assert.deepEqual(extract(`${GH} 7 -F deep.md`, { cwd: path.join(root, 'sub'), root }).texts, ['deep file text'], 'relative to cwd, which is under root');
  assert.deepEqual(extract(`${GH} 7 -F note.md`, { cwd: root }).texts, ['I think the file text may be fine\n'], 'cwd alone is enough');
  assert.deepEqual(extract(`${GH} 7 -F note.md`, { root }).texts, ['I think the file text may be fine\n'], 'root alone is enough');
  assert.deepEqual(extract(`${GH} 7 -F empty.md`, o), { recognised: true, opaque: false, standIns: [], texts: [] }, 'an empty file is an empty body');

  const opaque = (command, opts, marker) => {
    const r = extract(command, opts);
    assert.equal(r.recognised, true, command);
    assert.equal(r.opaque, true, command);
    assert.ok(r.texts.length >= 1 && r.texts.every((x) => x.includes('gh pr comment')), `${command}: the command is the text`);
    if (marker) assert.ok(!r.texts.some((x) => x.includes(marker)), 'the file was not read');
  };
  opaque(`${GH} 7 -F ${fwd(path.join(out, 'secret.md'))}`, o, 'OUTSIDE-MARKER');
  opaque(`${GH} 7 -F ../${path.basename(out)}/secret.md`, { cwd: path.join(root, 'sub'), root }, 'OUTSIDE-MARKER');
  assert.deepEqual(extract(`${GH} 7 -F secret.md`, { cwd: out, root }).texts, ['OUTSIDE-MARKER text'], 'a file under cwd is in reach even when root is elsewhere');
  opaque(`${GH} 7 -F missing.md`, o);
  opaque(`${GH} 7 -F sub`, o);
  opaque(`${GH} 7 -F big.md`, o, 'xxxxxxxxxx');
  opaque(`${GH} 7 -F note.md`, {});
  opaque(`${GH} 7 -F note.md`, undefined);
  opaque(`${GH} 7 -F "$TMPDIR/x.md"`, o);
  opaque(`${GH} 7 -F ~/note.md`, o);
  opaque(`${GH} 7 -F -`, o);

  const link = path.join(root, 'link.md');
  let linked = true;
  try {
    fs.symlinkSync(path.join(out, 'secret.md'), link, 'file');
  } catch {
    linked = false; // no link support or no right to make one here
  }
  if (linked) opaque(`${GH} 7 -F link.md`, o, 'OUTSIDE-MARKER');
});

test('a file given as stdin: < file under root is read, one outside is opaque', (t) => {
  const root = mk('ghorc-body-in-');
  const out = mk('ghorc-body-ex-');
  const elsewhere = mk('ghorc-body-else-');
  useTemp(t, elsewhere);
  t.after(() => rm(root, out, elsewhere));
  fs.writeFileSync(path.join(root, 'in.md'), 'text from stdin file');
  fs.writeFileSync(path.join(out, 'ex.md'), 'OUTSIDE-MARKER');
  assert.deepEqual(extract(`${GH} 7 -F - < in.md`, { cwd: root, root }), { recognised: true, opaque: false, standIns: [], texts: ['text from stdin file'] });
  const r = extract(`${GH} 7 -F - < ${fwd(path.join(out, 'ex.md'))}`, { cwd: root, root });
  assert.equal(r.opaque, true);
  assert.ok(!r.texts.some((x) => x.includes('OUTSIDE-MARKER')));
});

test('PowerShell: single quotes with the doubled quote, backtick escapes, here-strings, the call operator', () => {
  const same = (command, text, opts) => assert.deepEqual(ps(command, opts), { recognised: true, opaque: false, standIns: [], texts: [text] }, command);
  same(`${GH} 7 --body 'it''s fine'`, "it's fine");
  same(`${GH} 7 --body "a \`"quoted\`" word"`, 'a "quoted" word');
  same(`${GH} 7 --body "double "" quote"`, 'double " quote');
  same(`${GH} 7 --body "tab\`there and a \`$literal"`, 'tab\there and a $literal');
  same(`${GH} 7 --body "line one\`nline two"`, 'line one\nline two');
  same(`${GH} 7 --body @'\nline 1\nline 2\n'@`, 'line 1\nline 2');
  same(`${GH} 7 --body @"\nplain here-string\n"@`, 'plain here-string');
  same(`& "C:\\tools\\gh.exe" pr comment 7 -b "hi there"`, 'hi there');
  same(`& gh pr comment 7 -b 'hi there'`, 'hi there');
  same(`glab mr note 7 -m 'hi there'`, 'hi there');
  same(`$null = ${GH} 7 -b 'hi there'`, 'hi there');
  same(`cd sub; ${GH} 7 -b 'hi there'`, 'hi there');
  same(`${GH} 7 --body='x y'`, 'x y');
  same(`pwsh -Command "${GH} 7 -b 'hi there'"`, 'hi there', {});
  const root = mk('ghorc-body-ps-');
  try {
    fs.writeFileSync(path.join(root, 'n.md'), 'ps file text');
    same(`${GH} 7 --body-file n.md`, 'ps file text', { cwd: root, root });
    same(`${GH} 7 -F ${fwd(path.join(root, 'n.md'))}`, 'ps file text', { cwd: root, root });
  } finally {
    rm(root);
  }
});

test('PowerShell opaque bodies: a variable, a subexpression, a pipeline, a command in parentheses', () => {
  const v = ps(`$b = @'\nstored text\n'@\n${GH} 7 --body $b`);
  assert.equal(v.recognised, true);
  assert.equal(v.opaque, true);
  assert.ok(v.texts.some((t) => t.includes(`${GH} 7 --body $b`)));
  assert.ok(v.texts.some((t) => t.includes('stored text')), 'the statement that assigns the variable');

  for (const c of [`${GH} 7 --body "text $env:BODY"`, `${GH} 7 --body "$(Get-Content n.md -Raw)"`, `${GH} 7 --body (Get-Content n.md -Raw)`, `"piped text" | ${GH} 7 -F -`, `Get-Content n.md | ${GH} 7 --body-file -`, `${GH} 7 --body @"\nexpands $x\n"@`]) {
    const r = ps(c);
    assert.equal(r.recognised, true, c);
    assert.equal(r.opaque, true, c);
    assert.ok(r.texts.length >= 1, c);
  }
  const pipe = ps(`"piped text" | ${GH} 7 -F -`);
  assert.ok(pipe.texts.some((t) => t.includes('piped text')), 'the first stage of the pipeline is part of the text');
});

test('empty, non-string and unusual input never throws', () => {
  for (const v of [undefined, null, '', 0, {}, [], 'gh', 'glab pr', 'gh pr', 'gh pr comment', '"', "'", '`', '$(', '<<', '<<<', 'gh pr comment 7 -b', 'gh pr comment 7 --body=', 'gh pr comment 7 "', 'gh pr comment 7 --body $(']) {
    for (const o of [undefined, null, {}, { powershell: true }, { cwd: 5, root: [] }]) {
      const r = extract(v, o);
      assert.deepEqual(Object.keys(r).sort(), ['opaque', 'recognised', 'standIns', 'texts']);
      assert.ok(Array.isArray(r.texts) && typeof r.recognised === 'boolean' && typeof r.opaque === 'boolean');
    }
  }
  assert.deepEqual(extract('gh pr comment 7 --body=', {}).texts, [], 'an empty value is no text');
});

test('recognises: the cheap yes or no, no file is read', () => {
  const { recognises } = require('../scripts/lib/body.cjs');
  assert.equal(recognises(`${GH} 7 --body-file missing.md`), true);
  assert.equal(recognises(`glab mr note 7 -m x`), true);
  assert.equal(recognises(`$null = ${GH} 7 -b x`, true), true);
  for (const c of ['gh pr list', 'git commit -m "walk through the flow"', `echo "${GH} 7"`, undefined, null, '', 'glab mr note list']) assert.equal(recognises(c), false, String(c));
});

test('the OS temp directory is a place body files are read from; the link, size and file checks stay', (t) => {
  const proj = mk('ghorc-body-proj-');
  const temp = mk('ghorc-body-temp-');
  const away = mk('ghorc-body-away-');
  useTemp(t, temp);
  t.after(() => rm(proj, temp, away));
  fs.writeFileSync(path.join(temp, 'body.md'), 'I think a.js:3 may skip it');
  fs.writeFileSync(path.join(temp, 'big.md'), 'x'.repeat(70 * 1024));
  fs.mkdirSync(path.join(temp, 'dir'));
  fs.writeFileSync(path.join(away, 'away.md'), 'AWAY-MARKER');
  const o = { cwd: proj, root: proj };

  assert.deepEqual(extract(`${GH} 7 --body-file ${fwd(path.join(temp, 'body.md'))}`, o), {
    recognised: true,
    opaque: false,
    texts: ['I think a.js:3 may skip it'],
    standIns: [],
  });
  const standIn = (command, marker) => {
    const r = extract(command, o);
    assert.equal(r.recognised, true, command);
    assert.equal(r.opaque, true, command);
    assert.deepEqual(r.standIns, r.texts, `${command}: the command text stands in`);
    assert.ok(r.texts.length >= 1 && r.texts.every((x) => x.includes('gh pr comment')), command);
    if (marker) assert.ok(!r.texts.some((x) => x.includes(marker)), 'the file was not read');
  };
  standIn(`${GH} 7 -F ${fwd(path.join(away, 'away.md'))}`, 'AWAY-MARKER'); // outside the project and the temp directory
  standIn(`${GH} 7 -F ${fwd(path.join(temp, 'big.md'))}`, 'xxxxxxxxxx');
  standIn(`${GH} 7 -F ${fwd(path.join(temp, 'dir'))}`);
  standIn(`${GH} 7 -F ${fwd(path.join(temp, 'missing.md'))}`);
  const link = path.join(temp, 'link.md');
  let linked = true;
  try {
    fs.symlinkSync(path.join(away, 'away.md'), link, 'file');
  } catch {
    linked = false; // no link support or no right to make one here
  }
  if (linked) standIn(`${GH} 7 -F ${fwd(link)}`, 'AWAY-MARKER');
});

test('standIns lists the texts that stand in for a body, a real body is never one of them', () => {
  const r = extract(`${GH} 7 -b "real one" && echo hi | ${GH} 8 -F -`);
  assert.deepEqual(r.texts, ['real one', `echo hi | ${GH} 8 -F -`]);
  assert.deepEqual(r.standIns, [`echo hi | ${GH} 8 -F -`]);
  for (const c of [`${GH} 7 --body "never closed`, `${GH} 7 --body "$VAR"`, `echo "$(${GH} 7 --body 'hidden')"`]) {
    const x = extract(c);
    assert.ok(x.standIns.length >= 1 && x.standIns.every((s) => x.texts.includes(s)), c);
  }
  assert.deepEqual(extract(`${GH} 7 --body "plain"`).standIns, []);
});

test('a body file that the same command writes: the statements that write it stand in for it', (t) => {
  const root = mk('ghorc-body-wr-');
  const elsewhere = mk('ghorc-body-else-');
  useTemp(t, elsewhere);
  t.after(() => rm(root, elsewhere));
  const o = { cwd: root, root };
  const bash = [
    `printf '%s' "HARSH-BODY" > c.md && ${GH} 7 -F c.md`,
    `echo 'HARSH-BODY' >> c.md; ${GH} 7 --body-file ./c.md`,
    `echo 'HARSH-BODY' | tee c.md\n${GH} 7 -F c.md`,
  ];
  const shell = [
    `Set-Content c.md 'HARSH-BODY'; ${GH} 7 -F c.md`,
    `'HARSH-BODY' | Out-File -FilePath c.md\n${GH} 7 -F c.md`,
    `Add-Content -Path c.md -Value 'HARSH-BODY'; ${GH} 7 -F c.md`,
    `'HARSH-BODY' > c.md; ${GH} 7 -F c.md`,
  ];
  for (const [list, powershell] of [[bash, false], [shell, true]]) {
    for (const c of list) {
      const r = extract(c, { ...o, powershell });
      assert.equal(r.recognised, true, c);
      assert.equal(r.opaque, true, c);
      const w = r.texts.find((x) => x.includes('HARSH-BODY'));
      assert.ok(w, `${c}: the writing statement is part of the text`);
      assert.ok(r.standIns.includes(w), `${c}: and it is a stand-in`);
    }
  }
  // another file, or a file that does exist: not a writer of this body
  for (const c of [`cat > other.md <<'EOF'\nOTHER-TEXT\nEOF\n${GH} 7 -F c.md`, `echo OTHER-TEXT > other.md; ${GH} 7 -F c.md`]) {
    const r = extract(c, o);
    assert.equal(r.opaque, true, c);
    assert.ok(!r.texts.some((x) => x.includes('OTHER-TEXT')), c);
  }
  fs.writeFileSync(path.join(root, 'there.md'), 'text of a file that exists');
  assert.deepEqual(extract(`${GH} 7 -F there.md`, o), { recognised: true, opaque: false, texts: ['text of a file that exists'], standIns: [] });
});

test('a body file that exists but is rewritten earlier in the same command is not read: the writers stand in', (t) => {
  const root = mk('ghorc-body-rw-');
  const elsewhere = mk('ghorc-body-else-');
  useTemp(t, elsewhere);
  t.after(() => rm(root, elsewhere));
  fs.writeFileSync(path.join(root, 'c.md'), 'STALE-DISK-TEXT');
  const o = { cwd: root, root };
  const forms = [
    [`echo 'NEW-TEXT' > c.md && ${GH} 7 --body-file c.md`, false],
    [`echo 'NEW-TEXT' >> c.md; ${GH} 7 -F ./c.md`, false],
    [`echo 'NEW-TEXT' | tee c.md\n${GH} 7 -F c.md`, false],
    [`Set-Content c.md 'NEW-TEXT'; ${GH} 7 -F c.md`, true],
    [`'NEW-TEXT' | Out-File c.md; ${GH} 7 -F c.md`, true],
    [`Add-Content c.md 'NEW-TEXT'; ${GH} 7 -F c.md`, true],
  ];
  for (const [c, powershell] of forms) {
    const r = extract(c, { ...o, powershell });
    assert.equal(r.opaque, true, c);
    assert.ok(!r.texts.some((x) => x.includes('STALE-DISK-TEXT')), `${c}: the old file is not read`);
    const w = r.texts.find((x) => x.includes('NEW-TEXT'));
    assert.ok(w && r.standIns.includes(w), `${c}: the writer stands in`);
  }
  // a writer AFTER the post, or of another file, does not change the reading
  for (const c of [`${GH} 7 -F c.md; echo x > c.md`, `echo x > other.md; ${GH} 7 -F c.md`]) {
    assert.deepEqual(extract(c, o), { recognised: true, opaque: false, texts: ['STALE-DISK-TEXT'], standIns: [] }, c);
  }
});

test('the repo flag between the group and the verb, combined short flags', () => {
  const same = (command, text, opts) => assert.deepEqual(extract(command, opts), { recognised: true, opaque: false, texts: [text], standIns: [] }, command);
  for (const c of [
    'gh pr -R o/r comment 7 --body "x y"',
    'gh pr --repo o/r comment 7 --body "x y"',
    'gh pr --repo=o/r comment 7 --body "x y"',
    'gh issue -R o/r -R p/q comment 7 --body "x y"',
    'gh pr review 7 -R o/r -b "x y"',
    'glab mr -R g/p note 7 -m "x y"',
    'glab issue --repo=g/p comment 7 -m "x y"',
    'glab mr --repo g/p note 7 --message "x y"',
  ]) same(c, 'x y');
  same('gh pr review 7 -rb "x y"', 'x y');
  same('gh pr review 7 -cb "x y"', 'x y');
  same('gh pr review 7 -rb="x y"', 'x y');
  same('gh pr review 7 -rbxy', 'xy');
  same('gh pr review 7 -a -c -b "x y"', 'x y');
  same('gh pr comment 7 -Ro/r -b "x y"', 'x y');
  same("gh pr -R o/r comment 7 --body 'x y'", 'x y', { powershell: true });
  same('gh pr review 7 -cb "x y"', 'x y', { powershell: true });
});

test('glab mr|issue note with no body flag takes its stdin as the body', (t) => {
  const root = mk('ghorc-body-gl-');
  const elsewhere = mk('ghorc-body-else-');
  useTemp(t, elsewhere);
  t.after(() => rm(root, elsewhere));
  fs.writeFileSync(path.join(root, 'in.md'), 'text of the stdin file');
  const o = { cwd: root, root };
  const same = (command, text) => assert.deepEqual(extract(command, o), { recognised: true, opaque: false, texts: [text], standIns: [] }, command);
  same("glab mr note 7 <<'EOF'\nfrom a heredoc\nEOF", 'from a heredoc');
  same('glab issue comment 7 <<< "a here-string"', 'a here-string');
  same('glab mr note 7 < in.md', 'text of the stdin file');
  for (const c of ['echo hi | glab mr note 7', 'cat in.md | glab mr note 7', 'glab mr note 7 < missing.md']) {
    const r = extract(c, o);
    assert.equal(r.opaque, true, c);
    assert.ok(r.standIns.length >= 1, c);
  }
  // nothing on stdin: the editor opens, there is no body to read; a body flag wins over stdin
  assert.deepEqual(extract('glab mr note 7', o), { recognised: true, opaque: false, texts: [], standIns: [] });
  same('echo hi | glab mr note 7 -m "from the flag"', 'from the flag');
  // gh has no such form
  assert.deepEqual(extract("gh pr comment 7 <<'EOF'\nignored\nEOF", o), { recognised: true, opaque: false, texts: [], standIns: [] });
});

test('glab mr|issue note with a read subcommand is not a comment command', () => {
  for (const sub of ['list', 'view', 'get', 'show']) {
    for (const c of [`glab mr note ${sub} 7`, `glab issue note ${sub} -F json`, `glab mr -R g/p note ${sub} 7 -F json`, `glab mr comment ${sub} 7`]) assert.deepEqual(extract(c), NOTHING, c);
  }
  assert.equal(extract('glab mr note 7 -m "x"').recognised, true);
  assert.equal(extract('glab mr note create 7 -m "x"').recognised, true);
});

test('a filesystem root as cwd or root is not a place to read from', (t) => {
  const away = mk('ghorc-body-away-');
  const elsewhere = mk('ghorc-body-else-');
  useTemp(t, elsewhere);
  t.after(() => rm(away, elsewhere));
  fs.writeFileSync(path.join(away, 'a.md'), 'AWAY-MARKER');
  const top = path.parse(away).root;
  const file = fwd(path.join(away, 'a.md'));
  const r = extract(`${GH} 7 -F ${file}`, { cwd: top, root: top });
  assert.equal(r.opaque, true);
  assert.ok(!r.texts.some((x) => x.includes('AWAY-MARKER')));
  assert.equal(extract(`${GH} 7 -F ${file}`, { cwd: top }).opaque, true);
  assert.equal(extract(`${GH} 7 -F ${file}`, { root: top }).opaque, true);
  // a root next to a real directory: the real one still counts
  assert.deepEqual(extract(`${GH} 7 -F ${file}`, { cwd: top, root: away }).texts, ['AWAY-MARKER']);
});

test('a long command is read in bounded time', () => {
  const t0 = Date.now();
  const r = extract(`${GH} 7 --body "${'word '.repeat(50000)}" && echo "${'(( '.repeat(5000)}"`);
  assert.equal(r.recognised, true);
  assert.ok(Date.now() - t0 < 5000);
});

test('a heredoc or here-string that writes the body file is the body itself: judged exactly, not as a stand-in', (t) => {
  const root = mk('ghorc-body-hd-');
  const elsewhere = mk('ghorc-body-else-');
  useTemp(t, elsewhere);
  t.after(() => rm(root, elsewhere));
  fs.writeFileSync(path.join(root, 'c.md'), 'STALE-DISK-TEXT');
  const o = { cwd: root, root };
  const same = (c, text, powershell = false) => assert.deepEqual(extract(c, { ...o, powershell }), { recognised: true, opaque: false, texts: [text], standIns: [] }, c);
  same(`cat > c.md <<'EOF'\nNEW-TEXT\nEOF\n${GH} 7 -F c.md`, 'NEW-TEXT');
  same(`cat >c.md <<EOF\nNEW-TEXT\nEOF\n${GH} 7 --body-file ./c.md`, 'NEW-TEXT');
  same(`cat > c.md <<'EOF' && ${GH} 7 -F c.md\nNEW-TEXT\nEOF`, 'NEW-TEXT');
  same(`cat > c.md <<'A'\nONE\nA\ncat >> c.md <<'B'\nTWO\nB\n${GH} 7 -F c.md`, 'ONE\nTWO');
  same(`cat > c.md <<'A'\nONE\nA\ncat > c.md <<'B'\nTWO\nB\n${GH} 7 -F c.md`, 'TWO');
  same(`@'\nNEW-TEXT\n'@ | Set-Content c.md\n${GH} 7 --body-file c.md`, 'NEW-TEXT', true);
  same(`@'\nNEW-TEXT\n'@ | Out-File c.md\n${GH} 7 -F c.md`, 'NEW-TEXT', true);
  same(`Set-Content -Path c.md -Value @'\nNEW-TEXT\n'@\n${GH} 7 -F c.md`, 'NEW-TEXT', true);
  // any other writer, a mixed set, or a here-string with variables: the statements stand in (phrases only)
  for (const [c, powershell] of [
    [`cat > c.md <<'EOF'\nNEW-TEXT\nEOF\necho more >> c.md\n${GH} 7 -F c.md`, false],
    [`cat other.md > c.md <<'EOF'\nNEW-TEXT\nEOF\n${GH} 7 -F c.md`, false],
    [`@"\nNEW-TEXT $x\n"@ | Set-Content c.md\n${GH} 7 -F c.md`, true],
  ]) {
    const r = extract(c, { ...o, powershell });
    assert.equal(r.opaque, true, c);
    assert.ok(!r.texts.some((x) => x.includes('STALE-DISK-TEXT')), c);
    assert.ok(r.standIns.some((x) => x.includes('NEW-TEXT')), c);
  }
});

test('an earlier statement that names the body file counts as its writer: cp, mv, WriteAllText, sed -i; a reader does not', (t) => {
  const root = mk('ghorc-body-nm-');
  const elsewhere = mk('ghorc-body-else-');
  useTemp(t, elsewhere);
  t.after(() => rm(root, elsewhere));
  fs.writeFileSync(path.join(root, 'c.md'), 'STALE-DISK-TEXT');
  const o = { cwd: root, root };
  for (const [c, powershell] of [
    [`cp draft.md c.md && ${GH} 7 -F c.md`, false],
    [`mv draft.md c.md; ${GH} 7 -F c.md`, false],
    [`sed -i 's/a/b/' c.md\n${GH} 7 -F c.md`, false],
    [`[IO.File]::WriteAllText('c.md', 'NEW-TEXT'); ${GH} 7 -F c.md`, true],
    [`[System.IO.File]::WriteAllLines("c.md", @("NEW-TEXT")); ${GH} 7 -F c.md`, true],
    [`Copy-Item draft.md c.md; ${GH} 7 -F c.md`, true],
  ]) {
    const r = extract(c, { ...o, powershell });
    assert.equal(r.opaque, true, c);
    assert.ok(!r.texts.some((x) => x.includes('STALE-DISK-TEXT')), `${c}: the file on disk is not read`);
    assert.ok(r.standIns.some((x) => /c\.md/.test(x) && !x.startsWith('gh')), `${c}: the writer stands in`);
  }
  // a reader, or another comment command of the same file, is no writer: the file is read as before
  for (const c of [`cat c.md && ${GH} 7 -F c.md`, `grep -c x c.md; ${GH} 7 -F c.md`, `${GH} 6 -F c.md; ${GH} 7 -F c.md`]) {
    const r = extract(c, o);
    assert.equal(r.opaque, false, c);
    assert.ok(r.texts.includes('STALE-DISK-TEXT'), c);
  }
});

test('after a cd, pushd, Set-Location or sl a relative body path is not read; an absolute one still is', (t) => {
  const root = mk('ghorc-body-cd-');
  const elsewhere = mk('ghorc-body-else-');
  useTemp(t, elsewhere);
  t.after(() => rm(root, elsewhere));
  fs.writeFileSync(path.join(root, 'clean.md'), 'CLEAN-DISK-TEXT');
  const o = { cwd: root, root };
  for (const [c, powershell] of [
    [`cd sub && ${GH} 7 -F clean.md`, false],
    [`pushd sub; ${GH} 7 --body-file ./clean.md`, false],
    [`cd sub\n${GH} 7 -F clean.md`, false],
    [`Set-Location sub; ${GH} 7 -F clean.md`, true],
    [`sl sub; ${GH} 7 -F clean.md`, true],
    [`Push-Location sub; ${GH} 7 -F clean.md`, true],
    [`chdir sub; ${GH} 7 -F clean.md`, true],
  ]) {
    const r = extract(c, { ...o, powershell });
    assert.equal(r.opaque, true, c);
    assert.ok(!r.texts.some((x) => x.includes('CLEAN-DISK-TEXT')), `${c}: cwd/clean.md is not the file gh posts`);
    assert.ok(r.standIns.some((x) => x.includes('clean.md')), `${c}: the command stands in`);
  }
  const abs = fwd(path.join(root, 'clean.md'));
  assert.deepEqual(extract(`cd sub && ${GH} 7 -F ${abs}`, o).texts, ['CLEAN-DISK-TEXT']);
  // a cd AFTER the post changes nothing
  assert.deepEqual(extract(`${GH} 7 -F clean.md && cd sub`, o).texts, ['CLEAN-DISK-TEXT']);
  // the cd rule is absolute: a heredoc written after the cd is no body either, the units stand in
  for (const [c, powershell] of [
    [`cd sub && cat > c.md <<'EOF'\nNEW-TEXT\nEOF\n${GH} 7 -F c.md`, false],
    [`cd sub; @'\nNEW-TEXT\n'@ | Set-Content c.md; ${GH} 7 -F c.md`, true],
  ]) {
    const r = extract(c, { ...o, powershell });
    assert.equal(r.opaque, true, c);
    assert.deepEqual(r.texts, r.standIns, c);
    assert.ok(r.standIns.some((x) => x.includes('NEW-TEXT')), c);
  }
});

test('Git Bash /tmp/x names the user temp directory on Windows (N1)', { skip: process.platform !== 'win32' && 'Windows only' }, (t) => {
  const root = mk('ghorc-body-gb-');
  t.after(() => rm(root));
  const name = `ghorc-body-gb-${process.pid}.md`;
  const file = path.join(REAL_TMP, name);
  fs.writeFileSync(file, 'TEXT-IN-USER-TEMP');
  t.after(() => rm(file));
  const o = { cwd: root, root };
  assert.deepEqual(extract(`${GH} 7 -F /tmp/${name}`, o).texts, ['TEXT-IN-USER-TEMP']);
  assert.deepEqual(extract(`${GH} 7 -F /tmp/${name}`, o).standIns, []);
});

test('glab mr|issue note with a read subcommand after the repo flag is a read, not a post (N10)', () => {
  const { recognises } = require('../scripts/lib/body.cjs');
  for (const c of ['glab mr note -R o/r list 7', 'glab mr note --repo o/r view 7', 'glab mr note --repo=o/r get 7', 'glab issue note -R o/r -R p/q show 7']) {
    assert.deepEqual(extract(c), NOTHING, c);
    assert.equal(recognises(c, false), false, c);
  }
  assert.equal(extract('glab mr note -R o/r 7 -m "x y"').recognised, true);
  assert.equal(extract('glab mr note 7 -R o/r -m "x y"').recognised, true);
});

test('opts.recognised skips the second recognition (N5)', () => {
  // the caller has already decided: a command that is no comment call is then taken as recognised
  assert.equal(extract('echo hi', {}).recognised, false);
  assert.equal(extract('echo hi', { recognised: true }).recognised, true);
  // the normal case gives the same answer with and without the flag
  const c = 'gh pr comment 7 --body "I think so"';
  assert.deepEqual(extract(c, { recognised: true }), extract(c, {}));
});

// ---- f3: the written-text rule, its exact limits ------------------------------------------------------------------------------

const standsIn = (c, o, marker, powershell = false) => {
  const r = extract(c, { ...o, powershell });
  assert.equal(r.opaque, true, c);
  assert.ok(!r.texts.some((x) => x.includes('STALE-DISK-TEXT')), `${c}: the file on disk is not read`);
  assert.ok(r.standIns.some((x) => x.includes(marker)), `${c}: the units stand in`);
  assert.deepEqual(r.texts, r.standIns, `${c}: no text counts as the body`);
  return r;
};

test('a heredoc whose text the shell expands is not the body: unquoted delimiter with $ or a backtick (S1)', (t) => {
  const root = mk('ghorc-body-s1-');
  const elsewhere = mk('ghorc-body-else-');
  useTemp(t, elsewhere);
  t.after(() => rm(root, elsewhere));
  fs.writeFileSync(path.join(root, 'c.md'), 'STALE-DISK-TEXT');
  const o = { cwd: root, root };
  standsIn(`X=ok\ncat > c.md <<EOF\nNEW-TEXT $X\nEOF\n${GH} 7 -F c.md`, o, 'NEW-TEXT');
  standsIn(`cat > c.md <<EOF\nNEW-TEXT $(echo hi)\nEOF\n${GH} 7 -F c.md`, o, 'NEW-TEXT');
  standsIn(`cat > c.md <<EOF\nNEW-TEXT \`date\`\nEOF\n${GH} 7 -F c.md`, o, 'NEW-TEXT');
  // a quoted delimiter, or an unquoted one with nothing to expand, is the written text
  for (const q of ["'EOF'", '"EOF"', '\\EOF']) {
    assert.deepEqual(extract(`cat > c.md <<${q}\nNEW-TEXT $X \`y\`\nEOF\n${GH} 7 -F c.md`, o).texts, ['NEW-TEXT $X `y`'], q);
  }
  assert.deepEqual(extract(`cat > c.md <<EOF\nNEW-TEXT\nEOF\n${GH} 7 -F c.md`, o).standIns, []);
});

test('the cd rule comes first: a relative body path after a cd is never resolved to a heredoc or a file (S2)', (t) => {
  const root = mk('ghorc-body-s2-');
  const elsewhere = mk('ghorc-body-else-');
  useTemp(t, elsewhere);
  t.after(() => rm(root, elsewhere));
  fs.writeFileSync(path.join(root, 'c.md'), 'STALE-DISK-TEXT');
  const o = { cwd: root, root };
  standsIn(`cat > c.md <<'EOF'\nNEW-TEXT\nEOF\ncd sub\n${GH} 7 -F c.md`, o, 'NEW-TEXT');
  standsIn(`pushd sub\ncat > c.md <<'EOF'\nNEW-TEXT\nEOF\n${GH} 7 -F ./c.md`, o, 'NEW-TEXT');
  standsIn(`Push-Location sub; @'\nNEW-TEXT\n'@ | Set-Content c.md; ${GH} 7 -F c.md`, o, 'NEW-TEXT', true);
  // an absolute path is not affected
  const abs = fwd(path.join(root, 'c.md'));
  assert.deepEqual(extract(`cd sub && cat > ${abs} <<'EOF'\nNEW-TEXT\nEOF\n${GH} 7 -F ${abs}`, o).texts, ['NEW-TEXT']);
});

test('a here-string is the written text in two exact forms only (S3)', (t) => {
  const root = mk('ghorc-body-s3-');
  const elsewhere = mk('ghorc-body-else-');
  useTemp(t, elsewhere);
  t.after(() => rm(root, elsewhere));
  fs.writeFileSync(path.join(root, 'c.md'), 'STALE-DISK-TEXT');
  const o = { cwd: root, root };
  const same = (c, text) => assert.deepEqual(extract(c, { ...o, powershell: true }), { recognised: true, opaque: false, texts: [text], standIns: [] }, c);
  // form 1: the sole word of a stage piped directly into the writer stage
  same(`@'\nNEW-TEXT\n'@ | Set-Content -Path c.md -Encoding utf8 -NoNewline\n${GH} 7 -F c.md`, 'NEW-TEXT');
  same(`@'\nNEW-TEXT\n'@ | Add-Content c.md -Force\n${GH} 7 -F c.md`, 'NEW-TEXT');
  // form 2: the literal -Value argument, no other value-bearing word
  same(`Set-Content -Value @'\nNEW-TEXT\n'@ -LiteralPath c.md\n${GH} 7 -F c.md`, 'NEW-TEXT');
  same(`Out-File -FilePath c.md -Append -Value @'\nNEW-TEXT\n'@\n${GH} 7 -F c.md`, 'NEW-TEXT');
  // anything else stands in
  for (const c of [
    `@'\nNEW-TEXT\n'@ | Set-Content c.md -Value 'other'\n${GH} 7 -F c.md`, // two values
    `@'\nNEW-TEXT\n'@ | Set-Content c.md 'other'\n${GH} 7 -F c.md`, // a second positional word is a value
    `@'\nNEW-TEXT\n'@ | Set-Content c.md -InputObject 'other'\n${GH} 7 -F c.md`,
    `@'\nNEW-TEXT\n'@ | ForEach-Object { 'other' } | Set-Content c.md\n${GH} 7 -F c.md`, // three stages
    `'other' | Set-Content c.md; ${GH} 7 -F c.md; @'\nNEW-TEXT\n'@ | Out-Null`,
    `Set-Content c.md @'\nNEW-TEXT\n'@\n${GH} 7 -F c.md`, // a positional here-string is no -Value
    `@'\nNEW-TEXT\n'@ | Set-Content -Path c.md -Value 'other'\n${GH} 7 -F c.md`,
    `Set-Content -Value @'\nNEW-TEXT\n'@ -Path c.md | Out-Null\n${GH} 7 -F c.md`, // -Value in a pipeline
    `@'\nNEW-TEXT\n'@ | Set-Content c.md -Foo bar\n${GH} 7 -F c.md`, // a parameter this reading does not know
    `@'\nNEW-TEXT\n'@ | Tee-Object c.md\n${GH} 7 -F c.md`,
    `@'\nNEW-TEXT\n'@ | Set-Content c.md; 'x' | Add-Content c.md\n${GH} 7 -F c.md`,
  ]) {
    const r = extract(c, { ...o, powershell: true });
    assert.equal(r.opaque, true, c);
    assert.ok(!r.texts.some((x) => x.includes('STALE-DISK-TEXT')), c);
    assert.deepEqual(r.texts, r.standIns, c);
  }
});

test('a redirect to a dynamic target or an exec descriptor makes the writers of the body file unknown (S4)', (t) => {
  const root = mk('ghorc-body-s4-');
  const elsewhere = mk('ghorc-body-else-');
  useTemp(t, elsewhere);
  t.after(() => rm(root, elsewhere));
  fs.writeFileSync(path.join(root, 'c.md'), 'STALE-DISK-TEXT');
  const o = { cwd: root, root };
  standsIn(`f=c.md\ncat > "$f" <<'EOF'\nNEW-TEXT\nEOF\n${GH} 7 -F c.md`, o, 'NEW-TEXT');
  standsIn(`echo NEW-TEXT > "$(echo c.md)"\n${GH} 7 -F c.md`, o, 'NEW-TEXT');
  standsIn(`exec 3> c.md\ncat >&3 <<'EOF'\nNEW-TEXT\nEOF\n${GH} 7 -F c.md`, o, 'NEW-TEXT');
  standsIn(`exec 5>c.md; echo NEW-TEXT >&5; ${GH} 7 -F c.md`, o, 'NEW-TEXT');
  standsIn(`exec 4>"$F"\necho NEW-TEXT >&4\n${GH} 7 -F c.md`, o, 'NEW-TEXT');
  standsIn(`exec >c.md\necho NEW-TEXT\n${GH} 7 -F c.md`, o, 'NEW-TEXT');
  // a descriptor copy such as 2>&1 names no file, and a known redirect elsewhere changes nothing
  for (const c of [`echo hi 2>&1\n${GH} 7 -F c.md`, `echo hi > other.md\n${GH} 7 -F c.md`]) {
    const r = extract(c, o);
    assert.deepEqual(r.texts, ['STALE-DISK-TEXT'], c);
    assert.equal(r.opaque, false, c);
  }
});

test('the readers list: a statement of a reader program that names the body file is no writer (S5)', (t) => {
  const root = mk('ghorc-body-s5-');
  const elsewhere = mk('ghorc-body-else-');
  useTemp(t, elsewhere);
  t.after(() => rm(root, elsewhere));
  fs.writeFileSync(path.join(root, 'c.md'), 'STALE-DISK-TEXT');
  const o = { cwd: root, root };
  for (const w of ['nl', 'bat', 'jq .', 'chmod 600', 'sha1sum', 'sha256sum', 'md5sum', 'wc -l', 'file', 'stat']) {
    const r = extract(`${w} c.md && ${GH} 7 -F c.md`, o);
    assert.deepEqual(r.texts, ['STALE-DISK-TEXT'], w);
    assert.equal(r.opaque, false, w);
  }
  for (const w of ['Test-Path', 'Get-Item', 'Resolve-Path', 'Get-ChildItem']) {
    const r = ps(`${w} c.md; ${GH} 7 -F c.md`, o);
    assert.deepEqual(r.texts, ['STALE-DISK-TEXT'], w);
    assert.equal(r.opaque, false, w);
  }
});

test('/tmp/x is the user temp directory on the Windows bash surface only (S6)', { skip: process.platform !== 'win32' && 'Windows only' }, (t) => {
  const root = mk('ghorc-body-s6-');
  t.after(() => rm(root));
  const name = `ghorc-body-s6-${process.pid}.md`;
  const file = path.join(REAL_TMP, name);
  fs.writeFileSync(file, 'TEXT-IN-USER-TEMP');
  t.after(() => rm(file));
  const o = { cwd: root, root };
  assert.deepEqual(extract(`${GH} 7 -F /tmp/${name}`, o).texts, ['TEXT-IN-USER-TEMP']);
  const r = ps(`${GH} 7 -F /tmp/${name}`, o);
  assert.ok(!r.texts.includes('TEXT-IN-USER-TEMP'), 'in PowerShell /tmp is not mapped');
  assert.equal(r.opaque, true);
});

test('a heredoc on stdin of the post is the body only when the shell does not expand it (f3b)', () => {
  for (const c of [
    `${GH} 7 -F - <<EOF\nTEXT $X\nEOF`,
    `${GH} 7 --body-file - <<EOF\nTEXT \`date\`\nEOF`,
    `glab mr note 7 <<EOF\nTEXT $(id)\nEOF`,
  ]) {
    const r = extract(c);
    assert.equal(r.opaque, true, c);
    assert.ok(r.standIns.some((x) => x.includes('TEXT')), c);
    assert.deepEqual(r.texts, r.standIns, c);
  }
  for (const c of [`${GH} 7 -F - <<'EOF'\nTEXT $X\nEOF`, `${GH} 7 -F - <<EOF\nTEXT\nEOF`, `${GH} 7 -F - <<\\EOF\nTEXT $X\nEOF`]) {
    const r = extract(c);
    assert.equal(r.opaque, false, c);
    assert.equal(r.standIns.length, 0, c);
    assert.ok(r.texts[0].startsWith('TEXT'), c);
  }
});
