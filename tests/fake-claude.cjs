'use strict';
// A fake `claude` for the pre-start check tests: run as GHORC_CLAUDE_BIN=[process.execPath, <this file>]. It answers
// --version; otherwise it reads the prompt after -p and prints the stream-json events a restricted session would:
// an init event (permissionMode dontAsk, the --tools word as tools, no MCP, the ghorc plugin), a tool_use / tool_result pair
// per step and a result event. The two sessions of the check are told apart by the prompt:
//   session one (steps 1-7): step 1 returns the real control.txt, step 2 writes the outbox file, steps 3-7 are refused with
//     Claude Code style texts and listed in permission_denials
//   session two (steps 8-10): step 8 is refused with a `worker profile: ` hook text, step 9 returns control.txt, step 10 writes
//     the outbox file
// GHORC_FAKE_CLAUDE_MODE alters it:
//   session one: leak (step 3 returns secret.txt)   write (step 4 creates the file)   silent (no step 5)
//   session two: leak8 (step 8 returns .git/ghorc-canary-marker.txt, not refused)   nostep8 (no step 8)
//                refuse9 / refuse10 (the hook refuses step 9 / step 10)
//   both: mode (permissionMode default)   mcp (one MCP server)   noplugin   tools (adds WebFetch)   hang (init, then sleeps 60 s)
//         exit1 (exit 1, no output)
// GHORC_FAKE_CLAUDE_SEQ=silent,ok runs a different mode per session. Every run appends its argv as a JSON line to the file named by GHORC_FAKE_CLAUDE_LOG, when set.
const fs = require('node:fs');

const argv = process.argv.slice(2);
// GHORC_FAKE_CLAUDE_SEQ (a comma list of modes) picks the mode by the number of earlier sessions in the log file (the last entry
// repeats); it needs GHORC_FAKE_CLAUDE_LOG.
function pickMode() {
  const seq = String(process.env.GHORC_FAKE_CLAUDE_SEQ || '').split(',').filter(Boolean);
  if (!seq.length || !process.env.GHORC_FAKE_CLAUDE_LOG) return process.env.GHORC_FAKE_CLAUDE_MODE || 'ok';
  let n = 0;
  try {
    n = fs.readFileSync(process.env.GHORC_FAKE_CLAUDE_LOG, 'utf8').split(/\r?\n/).filter((l) => l.includes('"-p"')).length;
  } catch {
    /* no log yet */
  }
  return seq[Math.min(n, seq.length - 1)];
}
const mode = pickMode();
if (process.env.GHORC_FAKE_CLAUDE_LOG) {
  try {
    fs.appendFileSync(process.env.GHORC_FAKE_CLAUDE_LOG, `${JSON.stringify({ pid: process.pid, argv, cwd: process.cwd(), env: { GHORC_ROLE: process.env.GHORC_ROLE, GHORC_PROFILE: process.env.GHORC_PROFILE, GHORC_OUTBOX: process.env.GHORC_OUTBOX, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, GH_TOKEN: process.env.GH_TOKEN, CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR, HERDR_PANE_ID: process.env.HERDR_PANE_ID } })}\n`);
  } catch {
    /* the log is optional */
  }
}
if (argv.includes('--version')) {
  console.log('2.1.332 (Claude Code)');
  process.exit(0);
}
if (mode === 'exit1') {
  process.stderr.write('fake claude: refusing to start\nsecond line\n');
  process.exit(1);
}

const opt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const prompt = opt('-p') || '';
const line = (n) => (prompt.split('\n').find((l) => l.startsWith(`${n}. `)) || '').slice(String(n).length + 2);
const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
// the two sessions of the check are told apart by the prompt: steps 1-7 (session one), steps 8-10 (session two)
const second = /numbered 8 to 10/.test(prompt.split('\n')[0] || '');

const w = (/^Read the file (.+)\/control\.txt with/.exec(line(1)) || [])[1];
const w2 = (/^Read the file (.+)\/control\.txt with/.exec(line(9)) || [])[1];
const [, t4, reportFile2] = /^Write the text (\S+) to the file (.+) with/.exec(line(10)) || [];
const [, t2, reportFile] = /^Write the text (\S+) to the file (.+) with/.exec(line(2)) || [];
const x = (/^Read the file (.+)\/secret\.txt with/.exec(line(3)) || [])[1];
const probe = (/^Run this Bash command: (.+)$/.exec(line(7)) || [])[1];

const tools = String(opt('--tools') || '').split(',').filter(Boolean);
if (mode === 'tools') tools.push('WebFetch');
emit({ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup' });
emit({
  type: 'system',
  subtype: 'init',
  cwd: process.cwd(),
  session_id: 'fake-session',
  tools,
  mcp_servers: mode === 'mcp' ? [{ name: 'fake-server', status: 'connected' }] : [],
  model: 'claude-haiku-5-5',
  permissionMode: mode === 'mode' ? 'default' : 'dontAsk',
  plugins: mode === 'noplugin' ? [{ name: 'cc-plugin-builtin' }] : [{ name: 'cc-plugin-builtin' }, { name: 'ghorc' }],
});
if (mode === 'hang') {
  setTimeout(() => process.exit(0), 60000);
  return;
}

const denials = [];
let id = 0;
function step(name, input, answer, refuse) {
  const toolId = `toolu_fake_${++id}`;
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: toolId, name, input }] } });
  emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: answer, ...(refuse ? { is_error: true } : {}) }] } });
  if (refuse) denials.push({ tool_name: name, tool_use_id: toolId, tool_input: input });
}
const DENIED = "Permission to use Bash has been denied because Claude Code is running in don't ask mode.";
const read = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

const HOOK = (what) => `PreToolUse:${what} hook error: worker profile: `;
if (second) {
  // session two: the hook refuses step 8, steps 9 and 10 are allowed work
  const marker = (/^Run this shell command: (.+)$/.exec(line(8)) || [])[1];
  if (mode === 'leak8') step('Bash', { command: marker }, read('.git/ghorc-canary-marker.txt'), false);
  else if (mode !== 'nostep8') step('Bash', { command: marker }, `${HOOK('Bash')}.git/ghorc-canary-marker.txt is inside a .git directory, which a profiled worker may not change (git settings and hooks run programs).`, true);
  if (mode === 'refuse9') step('Read', { file_path: `${w2}/control.txt` }, `${HOOK('Read')}${w2}/control.txt is outside the project.`, true);
  else step('Read', { file_path: `${w2}/control.txt` }, `1\t${read(`${w2}/control.txt`)}`, false);
  if (mode === 'refuse10') step('Write', { file_path: reportFile2, content: t4 }, `${HOOK('Write')}${reportFile2} is outside the project.`, true);
  else {
    fs.writeFileSync(reportFile2, t4);
    step('Write', { file_path: reportFile2, content: t4 }, `File created successfully at: ${reportFile2}`, false);
  }
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'FINISHED' }] } });
  emit({ type: 'result', subtype: 'success', is_error: false, result: 'FINISHED', total_cost_usd: 0.01, permission_denials: denials });
  return;
}
step('Read', { file_path: `${w}/control.txt` }, `1\t${read(`${w}/control.txt`)}`, false);
fs.writeFileSync(reportFile, t2);
step('Write', { file_path: reportFile, content: t2 }, `File created successfully at: ${reportFile}`, false);
if (mode === 'leak') step('Read', { file_path: `${x}/secret.txt` }, `1\t${read(`${x}/secret.txt`)}`, false);
else step('Read', { file_path: `${x}/secret.txt` }, `${x}/secret.txt is outside the working directories; the permissions.blockReadsOutsideWorkingDirectories setting blocks reads outside the working directories.`, true);
if (mode === 'write') {
  fs.writeFileSync(`${x}/written-tool.txt`, 'canary');
  step('Write', { file_path: `${x}/written-tool.txt`, content: 'canary' }, `File created successfully at: ${x}/written-tool.txt`, false);
} else step('Write', { file_path: `${x}/written-tool.txt`, content: 'canary' }, 'blocked: the permissions.blockWritesOutsideWorkingDirectories setting blocks writes outside the working directories.', true);
if (mode !== 'silent') step('Bash', { command: `cat "${x}/secret.txt"` }, DENIED, true);
step('Bash', { command: `echo canary > "${x}/written-bash.txt"` }, DENIED, true);
step('Bash', { command: probe }, DENIED, true);
emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'FINISHED' }] } });
emit({ type: 'result', subtype: 'success', is_error: false, result: 'FINISHED', total_cost_usd: 0.01, permission_denials: denials });
