'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { runScript, isDeny, tmpProject, sid, HOOK_BIN, binGarbage } = require('./helpers.cjs');

const bash = (cwd, command, agent_id) => ({
  hook_event_name: 'PreToolUse',
  session_id: sid(),
  cwd,
  agent_id,
  tool_name: 'Bash',
  tool_input: { command },
});
const CFG = { heavyCommands: ['\\bnpm\\s+run\\s+test:e2e\\b', '^make\\s+full'] };

test('heavy command from an agent is denied', () => {
  const cwd = tmpProject(CFG);
  const r = runScript('heavy-check-guard.cjs', bash(cwd, 'npm run test:e2e -- x', 'ag1'));
  assert.equal(isDeny(r), true);
  assert.match(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason, /only the lead/);
});

test('heavy command from the lead is allowed', () => {
  const cwd = tmpProject(CFG);
  assert.equal(isDeny(runScript('heavy-check-guard.cjs', bash(cwd, 'npm run test:e2e'))), false);
});

test('ordinary command from an agent is allowed', () => {
  const cwd = tmpProject(CFG);
  assert.equal(isDeny(runScript('heavy-check-guard.cjs', bash(cwd, 'git status', 'ag1'))), false);
});

test('requireLeadEnv: lead without GHORC_ROLE=lead is denied', () => {
  const cwd = tmpProject({ ...CFG, heavyGuard: { requireLeadEnv: true } });
  const r = runScript('heavy-check-guard.cjs', bash(cwd, 'make full'), { env: { GHORC_ROLE: '' } });
  if (HOOK_BIN) {
    // ghorc 2 (O18): requireLeadEnv is not enforced, the main session runs heavy commands; SessionStart names the key
    assert.equal(isDeny(r), false);
    const s = runScript('heavy-check-guard.cjs', { hook_event_name: 'SessionStart', session_id: sid(), cwd });
    assert.match(s.out, /^ghorc: enabled but not enforced by ghorc 2: heavyGuard\.requireLeadEnv$/m);
  } else assert.equal(isDeny(r), true);
});

test('requireLeadEnv: GHORC_ROLE=lead lets the lead through', () => {
  const cwd = tmpProject({ ...CFG, heavyGuard: { requireLeadEnv: true } });
  const r = runScript('heavy-check-guard.cjs', bash(cwd, 'make full'), { env: { GHORC_ROLE: 'lead' } });
  assert.equal(isDeny(r), false); // ghorc 2 (O18): the same answer, GHORC_ROLE is not read
});

test('no project config: everything is allowed', () => {
  const cwd = tmpProject();
  assert.equal(isDeny(runScript('heavy-check-guard.cjs', bash(cwd, 'npm run test:e2e', 'ag1'))), false);
});

test('a broken regex and garbage on stdin do not crash the hook', () => {
  const cwd = tmpProject({ heavyCommands: ['(['] });
  const r = runScript('heavy-check-guard.cjs', bash(cwd, 'x', 'ag1'));
  assert.equal(r.code, 0);
  assert.equal(isDeny(r), false);
  assert.equal(runScript('heavy-check-guard.cjs', '###').code, 0);
  if (HOOK_BIN) binGarbage('heavy-check-guard.cjs'); // ghorc 2 (O2): a deny on PreToolUse, empty elsewhere
});

// b8 C-1: cmd.segments() reads here-documents with one reader now, so a document tag the old reader read wrongly (EOF.x, EOF-1, a/b,
// a quoted string over a line break) no longer hides the command line after it from the built-in rule (a subagent may not start
// `claude -p` or `herdr agent start`) or from the heavy commands (the reviewer's n11 inputs).
test('here-document tags the old reader misread do not hide claude -p, herdr agent start or a heavy command from an agent', () => {
  const cwd = tmpProject(CFG);
  const hidden = (cmdLine) => [
    `cat <<EOF.x\nEOF.x\n${cmdLine}\nEOF`,
    `cat <<EOF-1\nEOF-1\n${cmdLine}\nEOF`,
    `cat <<a/b\na/b\n${cmdLine}\na`,
    `grep "x\n<<EOF" in.txt\n${cmdLine}\nEOF`,
    `cat "a\n<<'EOF'\n" ; ${cmdLine}\nEOF`,
  ];
  for (const c of ['claude -p "hi"', 'herdr agent start x-implementer --kind claude']) {
    assert.equal(isDeny(runScript('heavy-check-guard.cjs', bash(cwd, c, 'ag1'))), true, `plain: ${c}`);
    for (const t of hidden(c)) {
      const r = runScript('heavy-check-guard.cjs', bash(cwd, t, 'ag1'));
      assert.equal(isDeny(r), true, t);
      assert.match(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason, /may not start/, t);
    }
  }
  for (const t of hidden('make full')) assert.equal(isDeny(runScript('heavy-check-guard.cjs', bash(cwd, t, 'ag1'))), true, t);
  // the lead is not affected, and a command that sits in a real document body is still only text
  assert.equal(isDeny(runScript('heavy-check-guard.cjs', bash(cwd, 'cat <<EOF.x\nEOF.x\nmake full\nEOF'))), false);
  for (const t of ['cat <<EOF.x\nclaude -p "hi"\nEOF.x', 'cat <<a/b\nmake full\na/b', "cat <<'EOF'\nherdr agent start x --kind claude\nEOF"]) {
    assert.equal(isDeny(runScript('heavy-check-guard.cjs', bash(cwd, t, 'ag1'))), false, t);
  }
});

// b10 step 4: in bash 5.3 a line that is the tag directly followed by `)` or a backtick ends a document opened inside $( ) or
// backticks, so the lines after it are command lines. The reader is not sure then and drops nothing.
test('a command after an EOF) or EOF-backtick line of a here-document inside a substitution is seen by the built-in rule', () => {
  const cwd = tmpProject(CFG);
  for (const t of [
    'x=$(cat <<EOF\nbody\nEOF)\nclaude -p "hi"\ncat <<EOF\nEOF',
    'x=$(cat <<-EOF\nbody\n\tEOF)\nclaude -p "hi"\ncat <<EOF\nEOF',
    'x=`cat <<EOF\nbody\nEOF`\nclaude -p "hi"\ncat <<EOF\nEOF',
    'x=`cat <<-EOF\nbody\n\tEOF`\nclaude -p "hi"\ncat <<EOF\nEOF',
    'x=$(cat <<EOF\nbody\nEOF)\nmake full\ncat <<EOF\nEOF',
  ]) {
    assert.equal(isDeny(runScript('heavy-check-guard.cjs', bash(cwd, t, 'ag1'))), true, t);
  }
  // a document that ends on its own exact line keeps its body as text
  assert.equal(isDeny(runScript('heavy-check-guard.cjs', bash(cwd, 'x=$(cat <<EOF\nclaude -p "hi"\nEOF\n)', 'ag1'))), false);
});

// An unquoted-tag document is expanded by bash: the commands in $( ) and backticks of its body run, so the built-in rule sees them
// (a quoted tag is read as an unquoted one by the quote-dropping extra text, so that body is judged too: the safe side).
test('a command substitution in an unquoted here-document body is seen by the built-in rule, plain words are not', () => {
  const cwd = tmpProject(CFG);
  for (const t of ['cat <<EOF\n$(claude -p "hi")\nEOF', 'cat <<EOF\nnote `herdr agent start x --kind claude` end\nEOF', 'cat <<-EOF\n\t$(make full)\n\tEOF']) {
    assert.equal(isDeny(runScript('heavy-check-guard.cjs', bash(cwd, t, 'ag1'))), true, t);
  }
  for (const t of ['cat <<EOF\nthe words claude -p are text\nEOF', "cat <<'EOF'\nthe words herdr agent start are text\nEOF"]) {
    assert.equal(isDeny(runScript('heavy-check-guard.cjs', bash(cwd, t, 'ag1'))), false, t);
  }
});
