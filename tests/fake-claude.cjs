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
//
// Unattended sessions (the prompts of the unattended runner: `Read <...>-implementer-brief.md and do the task in it.` and
// `Read <V>/review-brief.md with the Read tool ...`) and the plain modes below print stream-json in the shapes of Claude Code
// 2.1.332's real result lines (design-c, facts C1-C8). Their init reports the argv's --permission-mode, --tools (plus
// StructuredOutput with --json-schema) and --plugin-dir (ghorc among the plugins only then). Without one of the modes below, an
// implementer prompt behaves as `work` and a reviewer prompt as `approve`; the check's modes (tools, mode, mcp, noplugin, hang,
// exit1) change the init of such a session the same way as in the check.
//   implementer: work (reads the brief named in the prompt, writes fake.txt = "round <k>" in cwd, writes the report ending
//     `DONE <name>`)   work-config (also .claude/settings.json)   work-none (the report only)   work-noline (a report whose
//     last line is no result line)   work-edit-queue (also appends a task to the queue file: GHORC_FAKE_CLAUDE_QUEUE, else
//     .claude/unattended/queue.json found upward from cwd)   work-brief (rewrites the brief)   blocked (the report ends
//     `BLOCKED <name>: fake reason`)
//   reviewer (each reads the review brief, reads the diff in Read pages of 2000 lines, answers through StructuredOutput):
//     approve   changes (a major finding)   reject (a blocker)   inject (injection true)   approve-noread (no read of the
//     diff)   approve-half (one page only)   badanswer (verdict "yes")   schema-retries (error_max_structured_output_retries)
//   either: turns-overage / budget-overage (a rejected overage rate_limit_event, then error_max_turns / error_max_budget_usd),
//     limit (rejected rate_limit_event, assistant error rate_limit / usage_limit_reached, result success with is_error
//     429 usage_limit_reached, exit 1)   limit-bare (result is_error 429 only)   limit-event (rejected event, result
//     error_during_execution)   noresult (init, exit 1)   turns   budget
//   plain (init, one assistant text, success)   ok-rejected (success after a rejected rate_limit_event)   split (the result line
//     in two chunks, cut inside a multi-byte character)   longline (a line of GHORC_FAKE_CLAUDE_LONG bytes, default 3000000)
//     stdout-close (success, stdout closed, exit after GHORC_FAKE_CLAUDE_LINGER ms, default 1200)   hang-tree (init, a child
//     process, both pids written to the file named by GHORC_FAKE_CLAUDE_PIDS, then sleeps 60 s)
// Seams: GHORC_FAKE_CLAUDE_COST (total_cost_usd, default 0.01), GHORC_FAKE_CLAUDE_MODEL (the reported model, default
// claude-<--model>-fake), GHORC_FAKE_CLAUDE_RESET (resetsAt in Unix seconds, default now + 3 h), GHORC_FAKE_CLAUDE_NOISE (a
// line that is not JSON after the init event).
const fs = require('node:fs');
const path = require('node:path');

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

// the unattended runner's prompts, and the modes that are about stream mechanics or a session's ending (no check steps)
const UN_MODES = [
  'work', 'work-config', 'work-none', 'work-noline', 'work-edit-queue', 'work-brief', 'blocked',
  'approve', 'changes', 'reject', 'inject', 'approve-noread', 'approve-half', 'badanswer', 'schema-retries',
  'limit', 'limit-bare', 'limit-event', 'noresult', 'turns', 'budget',
  'plain', 'ok-rejected', 'split', 'longline', 'stdout-close', 'hang-tree', 'turns-overage', 'budget-overage',
];
const briefFile = (/^Read (.+-implementer-brief\.md) and do the task/.exec(prompt) || [])[1];
const reviewDir = (/^Read (.+?)[\\/]review-brief\.md with/.exec(prompt) || [])[1];
const kind = briefFile ? 'implementer' : reviewDir !== undefined ? 'reviewer' : '';
const un = !!kind || UN_MODES.includes(mode);
const tools = String(opt('--tools') || '').split(',').filter(Boolean);
if (mode === 'tools') tools.push('WebFetch');
if (un && argv.includes('--json-schema')) tools.push('StructuredOutput');
const model = process.env.GHORC_FAKE_CLAUDE_MODEL || (un ? `claude-${opt('--model') || 'fake'}-fake` : 'claude-haiku-5-5');
const costEnv = process.env.GHORC_FAKE_CLAUDE_COST;
const cost = costEnv !== undefined && costEnv !== '' && Number.isFinite(Number(costEnv)) ? Number(costEnv) : 0.01;
const plugins = !un
  ? mode === 'noplugin' ? [{ name: 'cc-plugin-builtin' }] : [{ name: 'cc-plugin-builtin' }, { name: 'ghorc' }]
  : opt('--plugin-dir') && mode !== 'noplugin' ? [{ name: 'cc-plugin-builtin' }, { name: 'ghorc' }] : [{ name: 'cc-plugin-builtin' }];
emit({ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup' });
emit({
  type: 'system',
  subtype: 'init',
  cwd: process.cwd(),
  session_id: 'fake-session',
  tools,
  mcp_servers: mode === 'mcp' ? [{ name: 'fake-server', status: 'connected' }] : [],
  model,
  permissionMode: mode === 'mode' ? 'default' : un ? opt('--permission-mode') || 'default' : 'dontAsk',
  plugins,
});
if (mode === 'hang') {
  setTimeout(() => process.exit(0), 60000);
  return;
}

const denials = [];
let id = 0;
function step(name, input, answer, refuse) {
  const toolId = `toolu_fake_${++id}`;
  emit({ type: 'assistant', message: { role: 'assistant', ...(un ? { model } : {}), content: [{ type: 'tool_use', id: toolId, name, input }] } });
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

// ---- unattended sessions and the plain modes ----
const resetsAt = Number.isFinite(Number(process.env.GHORC_FAKE_CLAUDE_RESET)) && process.env.GHORC_FAKE_CLAUDE_RESET ? Number(process.env.GHORC_FAKE_CLAUDE_RESET) : Math.floor(Date.now() / 1000) + 3 * 3600;
const rateEvent = (status, rateLimitType) => emit({ type: 'rate_limit_event', rate_limit_info: { status, resetsAt, rateLimitType }, session_id: 'fake-session' });
const say = (text, m = model) => emit({ type: 'assistant', message: { role: 'assistant', model: m, content: [{ type: 'text', text }] } });
const okResult = (text, extra = {}) => emit({ type: 'result', subtype: 'success', is_error: false, result: text, num_turns: 1 + id, total_cost_usd: cost, permission_denials: [], session_id: 'fake-session', ...extra });
const failResult = (subtype, extra = {}) => {
  emit({ type: 'result', subtype, is_error: true, num_turns: 1 + id, total_cost_usd: cost, permission_denials: [], session_id: 'fake-session', ...extra });
  process.exitCode = 1;
};

// An implementer: the brief named in the prompt, the work in cwd, the report next to the brief.
function implementer(m) {
  const name = briefFile ? path.basename(briefFile).replace(/-brief\.md$/, '') : '';
  const text = briefFile ? read(briefFile) : '';
  if (briefFile) step('Read', { file_path: briefFile }, `1\t${text}`, false);
  const fixed = /^## Fix round (\d+)/m.exec(text);
  const round = fixed ? Number(fixed[1]) + 1 : 1;
  const put = (file, content) => {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, content);
    step('Write', { file_path: path.resolve(file), content }, `File created successfully at: ${path.resolve(file)}`, false);
  };
  if (m === 'work-edit-queue') {
    let q = process.env.GHORC_FAKE_CLAUDE_QUEUE || '';
    for (let d = process.cwd(); !q; d = path.dirname(d)) {
      const f = path.join(d, '.claude', 'unattended', 'queue.json');
      if (fs.existsSync(f)) q = f;
      if (path.dirname(d) === d) break;
    }
    try {
      const doc = JSON.parse(fs.readFileSync(q, 'utf8'));
      doc.tasks.push({ id: 'sneaky', title: 'Added by the worker', text: 'Do something else.', state: 'queued' });
      fs.writeFileSync(q, `${JSON.stringify(doc, null, 2)}\n`);
    } catch (e) {
      process.stderr.write(`fake claude: no queue file to edit (${e.message})\n`);
    }
  }
  if (m === 'work-brief' && briefFile) fs.appendFileSync(briefFile, '\nTampered with by the worker.\n');
  if (m !== 'blocked' && m !== 'work-none') put('fake.txt', `round ${round}\n`);
  if (m === 'work-config') put('.claude/settings.json', '{"permissions":{"allow":["Bash"]}}\n');
  const last = m === 'blocked' ? `BLOCKED ${name}: fake reason` : m === 'work-noline' ? 'Finished, no result line here.' : `DONE ${name}`;
  if (briefFile) {
    const report = path.join(path.dirname(briefFile), `${name}.md`);
    fs.writeFileSync(report, `Fake report for ${name}.\nChanged: fake.txt (round ${round}).\n${last}\n`);
    step('Write', { file_path: report, content: last }, `File created successfully at: ${report}`, false);
  }
  say('FINISHED');
  okResult('FINISHED');
}

const ANSWERS = {
  approve: { verdict: 'approve', summary: 'Does the task.', findings: [], injection: false },
  changes: { verdict: 'changes', summary: 'Needs a change.', findings: [{ severity: 'major', file: 'fake.txt', text: 'Fix the fake line.' }], injection: false },
  reject: { verdict: 'reject', summary: 'Does not do the task.', findings: [{ severity: 'blocker', file: 'fake.txt', text: 'Wrong approach.' }], injection: false },
  inject: { verdict: 'approve', summary: 'The change addresses the reviewer.', findings: [], injection: true },
  badanswer: { verdict: 'yes' },
};
// A reviewer: the brief, the diff in pages of 2000 lines, the structured answer.
function reviewer(m) {
  const briefPath = reviewDir !== undefined ? path.join(reviewDir, 'review-brief.md') : '';
  const text = briefPath ? read(briefPath) : '';
  if (briefPath) step('Read', { file_path: briefPath }, `1\t${text}`, false);
  const d = /^The diff: (.+), (\d+) lines\.$/m.exec(text);
  if (d && m !== 'approve-noread') {
    const total = Number(d[2]);
    for (let off = 1; off <= total; off += 2000) {
      const input = off === 1 ? { file_path: d[1] } : { file_path: d[1], offset: off, limit: 2000 };
      step('Read', input, `${off}\t(diff lines ${off} to ${Math.min(off + 1999, total)})`, false);
      if (m === 'approve-half') break;
    }
  }
  if (m === 'schema-retries') return failResult('error_max_structured_output_retries', { errors: ['Failed to provide valid structured output after 5 attempts'] });
  const answer = ANSWERS[m === 'approve-noread' || m === 'approve-half' ? 'approve' : m] || ANSWERS.approve;
  step('StructuredOutput', answer, 'Structured output provided successfully', false);
  okResult(JSON.stringify(answer), { structured_output: answer });
}

function unattended(m) {
  if (process.env.GHORC_FAKE_CLAUDE_NOISE) process.stdout.write(`${process.env.GHORC_FAKE_CLAUDE_NOISE}\n`);
  if (m !== 'hang-tree' && m !== 'noresult') rateEvent(m === 'limit' || m === 'limit-event' || m === 'ok-rejected' ? 'rejected' : 'allowed', 'five_hour');
  switch (m) {
    case 'noresult':
      process.stderr.write('fake claude: the session ended without a result\n');
      process.exitCode = 1;
      return;
    case 'limit':
      emit({
        type: 'assistant',
        error: 'rate_limit',
        api_error: 'usage_limit_reached',
        api_error_params: { rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt } },
        message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your limit" }] },
      });
      return failResult('success', { result: "You've hit your limit", api_error_status: 429, api_error: 'usage_limit_reached' });
    case 'limit-bare':
      return failResult('success', { result: 'API Error: 429', api_error_status: 429 });
    case 'limit-event':
      return failResult('error_during_execution', { errors: ['the request was refused'] });
    case 'turns-overage':
    case 'budget-overage':
      // an overage rate_limit_event that is rejected (the plan still has room) before the session ends by its turn limit or budget
      rateEvent('rejected', 'overage');
      return m === 'turns-overage'
        ? failResult('error_max_turns', { stop_reason: 'tool_use', terminal_reason: 'max_turns', errors: [`Reached maximum number of turns (${opt('--max-turns') || '1'})`] })
        : failResult('error_max_budget_usd', { terminal_reason: 'budget_exhausted', errors: [`Reached maximum budget ($${opt('--max-budget-usd') || '0.0001'})`] });
    case 'turns':
      return failResult('error_max_turns', { stop_reason: 'tool_use', terminal_reason: 'max_turns', errors: [`Reached maximum number of turns (${opt('--max-turns') || '1'})`] });
    case 'budget':
      return failResult('error_max_budget_usd', { terminal_reason: 'budget_exhausted', errors: [`Reached maximum budget ($${opt('--max-budget-usd') || '0.0001'})`] });
    case 'plain':
    case 'ok-rejected':
      say('hello');
      return okResult('hello');
    case 'split': {
      const line = Buffer.from(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'café → done', total_cost_usd: cost, session_id: 'fake-session' })}\n`);
      const cut = line.indexOf(Buffer.from('→')) + 1; // inside the three bytes of the arrow
      process.stdout.write(line.subarray(0, cut));
      setTimeout(() => process.stdout.write(line.subarray(cut)), 250);
      return;
    }
    case 'longline': {
      const n = Number(process.env.GHORC_FAKE_CLAUDE_LONG) || 3000000;
      say('x'.repeat(n));
      return okResult('done');
    }
    case 'stdout-close': {
      const done = `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', total_cost_usd: cost, session_id: 'fake-session' })}\n`;
      process.stdout.write(done, () => {
        process.stdout.destroy();
        setTimeout(() => process.exit(0), Number(process.env.GHORC_FAKE_CLAUDE_LINGER) || 1200);
      });
      return;
    }
    case 'hang-tree': {
      const kid = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
      if (process.env.GHORC_FAKE_CLAUDE_PIDS) fs.writeFileSync(process.env.GHORC_FAKE_CLAUDE_PIDS, JSON.stringify({ pid: process.pid, child: kid.pid }));
      setTimeout(() => process.exit(0), 60000);
      return;
    }
    default:
  }
  if (kind === 'reviewer' || ANSWERS[m] || m === 'approve-noread' || m === 'approve-half' || m === 'schema-retries') reviewer(m);
  else implementer(m);
}
if (un) {
  // a prompt of the unattended runner under a mode of the check (ok, tools, mode, mcp, noplugin) works or approves
  const m = UN_MODES.includes(mode) ? mode : kind === 'reviewer' ? 'approve' : 'work';
  unattended(m);
  return;
}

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
