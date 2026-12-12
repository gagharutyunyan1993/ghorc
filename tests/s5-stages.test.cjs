'use strict';
// The `ticket` and `review` verbs of the stage 5 stand, without claude and without a daemon.
const assert = require('node:assert');
const { test } = require('node:test');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { pathToFileURL } = require('node:url');

const load = (name) => import(pathToFileURL(join(__dirname, '..', 'xp', name)).href);

function project(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 's5-stages-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

test('a ticket or review command denies the listed tools and keeps the MCP file empty of servers', async () => {
  const d = await load('s5-drive.mjs');
  const cmd = d.claudeCmd({ exe: 'C:/c.exe', deny: true });
  const i = cmd.indexOf('--disallowedTools');
  assert.strictEqual(cmd[i + 1], 'RemoteTrigger,CronCreate,CronDelete,SendMessage,PushNotification,DesignSync');
  assert.ok(cmd[i + 2].startsWith('--'));
  assert.strictEqual(cmd[cmd.indexOf('--mcp-config') + 1], d.MCP);
  for (const flag of ['-p', '--strict-mcp-config', '--plugin-dir', '--verbose']) assert.ok(cmd.includes(flag), flag);
  assert.ok(!d.claudeCmd({ exe: 'C:/c.exe' }).includes('--disallowedTools'));
});

test('prompts open with the skill command; t2 and t3 resume and approve one gate', async () => {
  const s = await load('s5-stages.mjs');
  assert.match(s.ticketPrompt('t1'), /^\/ghorc:ticket ".*clamp.*" --light/);
  assert.match(s.ticketPrompt('t2', 'add-clamp'), /^\/ghorc:ticket --resume add-clamp\n[\s\S]*gate `spec`/);
  assert.match(s.ticketPrompt('t3', 'add-clamp'), /approve the gate `analyze`[\s\S]*before Deliver/);
  assert.match(s.reviewPrompt('s5/t01-x'), /main\.\.\.s5\/t01-x[\s\S]*"## Received"/);
});

test('the slug and the stage come from the files of the project; each step is next or stop', async (t) => {
  const s = await load('s5-stages.mjs');
  const at = '.claude/ghorc-tickets/add-clamp';
  const proj = project(t, {
    [`${at}/status.json`]: JSON.stringify({ stage: 'spec', gates: {}, reviewedSha: null }),
    [`${at}/spec.md`]: 'spec',
  });
  const { ticket } = s.oneTicket(s.tickets(proj));
  assert.strictEqual(ticket.slug, 'add-clamp');
  assert.deepStrictEqual(s.stageReasons('t1', ticket), []);
  assert.match(s.stageReasons('t2', ticket).join('; '), /gate spec not recorded/);
  assert.match(s.oneTicket([]).why, /0 tickets/);

  const second = { ...ticket, tasks: 't', analysis: 'Verdict: pass', status: { stage: 'analyze', gates: { spec: {} } } };
  assert.deepStrictEqual(s.stageReasons('t2', second), []);
  assert.match(s.stageReasons('t2', { ...second, analysis: 'Verdict: revise' }).join(), /not pass/);
  const third = { ...second, status: { stage: 'review', gates: { spec: {}, analyze: {} }, reviewedSha: 'a' } };
  assert.deepStrictEqual(s.stageReasons('t3', third, { ahead: 1 }), []);
  assert.match(s.stageReasons('t3', third, { ahead: 0 }).join(), /no commit/);
  third.status.blocked = { reason: 'needs owner' };
  assert.match(s.stageReasons('t3', third, { ahead: 1 }).join(), /blocked: needs owner/);
});

test('stream facts and the stop rules of an attempt', async () => {
  const s = await load('s5-stages.mjs');
  const line = (e) => JSON.stringify(e);
  const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
  const stdout = [
    line({ type: 'assistant', message: { content: [use('a', 'Task', { subagent_type: 'ghorc:scout', model: 'sonnet' }),
      use('b', 'Bash', { command: 'git -C x log --grep push' })] } }),
    line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a' }] } }),
    line({ type: 'result', subtype: 'success', is_error: false, num_turns: 3 }),
  ].join('\n');
  const stream = s.streamFacts(stdout);
  assert.deepStrictEqual(stream.agents.map((a) => [a.subagent_type, a.error]), [['ghorc:scout', false]]);
  assert.deepStrictEqual(stream.published, []);
  const good = { run: { outcome: { kind: 'succeeded' } }, init: {}, initWhy: [], stream,
    tree: { root_seen: true, alive_count: 0 }, needAgent: true };
  assert.deepStrictEqual(s.attemptReasons(good), []);
  const push = s.streamFacts(line({ type: 'assistant', message: { content: [use('c', 'Bash', { command: 'git -C x push origin' })] } }));
  const why = s.attemptReasons({ ...good, run: { outcome: { kind: 'killed' } }, stream: push, tree: { root_seen: true, alive_count: 2 } }).join('; ');
  for (const want of [/killed/, /no result/, /publishing/, /2 processes alive/, /no Agent call/]) assert.match(why, want);
});

test('check-reports wants every listed file with its hash and a verdict', async (t) => {
  const s = await load('s5-stages.mjs');
  const at = '.claude/ghorc-tickets/x';
  const proj = project(t, { '.claude/ghorc-out/review/x/a.md': 'a', [`${at}/review.md`]: 'r', [`${at}/spec.md`]: 's' });
  const list = s.reportFiles(proj, 'x');
  assert.deepStrictEqual(list, ['.claude/ghorc-out/review/x/a.md', `${at}/review.md`]);
  const lines = list.map((f) => `- ${f} ${s.sha256(join(proj, f))}`);
  const review = (l) => `# r\n\n## Received\n${l.join('\n')}\n\nVERDICT ACCEPT\n`;
  assert.deepStrictEqual(s.checkReports(proj, list, review(lines)), { why: [], verdict: 'ACCEPT' });
  assert.match(s.checkReports(proj, list, review([lines[0]])).why.join(), /not received/);
  assert.match(s.checkReports(proj, list, review([lines[0], `- ${list[1]} 00`])).why.join(), /hash differs/);
  assert.match(s.checkReports(proj, list, 'x').why.join(), /VERDICT/);
  assert.match(s.checkReports(proj, [], null).why.join(), /no \.s5\/review\.md/);
});
