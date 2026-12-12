'use strict';
// 0.7.0: the lead's context guard (UserPromptSubmit, PreToolUse on every tool, Stop) and the setup pct rule.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runScript, isDeny, tmpProject, ctxPath, sid, TEST_TMP, HOOK_BIN, AGENT_ENV, binGarbage } = require('./helpers.cjs');

process.env.GHORC_TMP = TEST_TMP; // the in-process lib calls below use the same tmp area as the spawned hooks
const tmpLib = require('../scripts/lib/tmp.cjs');
const cg = require('../scripts/lib/ctxguard.cjs');
const { projectRoot } = require('../scripts/lib/config.cjs');

const SEC = 1000;
// A project with a ctx file for the session: `tokens` of context, `ageMin` minutes old.
function project(tokens, { ageMin = 0, config, withState = true } = {}) {
  const cwd = tmpProject(config || {});
  const s = sid();
  const p = ctxPath(cwd, s);
  writeCtx(p, tokens, ageMin);
  if (withState) fs.writeFileSync(path.join(cwd, 'STATE.md'), 'state\n');
  return { cwd, s, p };
}
function writeCtx(p, tokens, ageMin = 0) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ used_percentage: 1, current_usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: tokens - 1000 }, context_window_size: 1000000 }));
  const t = new Date(Date.now() - ageMin * 60 * SEC);
  fs.utimesSync(p, t, t);
}
const hook = (cwd, s, event, extra = {}) => ({ hook_event_name: event, session_id: s, cwd, ...extra });
const pre = (cwd, s, tool, tool_input = {}, extra = {}) => hook(cwd, s, 'PreToolUse', { tool_name: tool, tool_input, ...extra });
const call = (input, env) => runScript('context-guard.cjs', input, { env });
const ctxText = (r) => {
  if (!r.out.trim()) return '';
  const j = JSON.parse(r.out);
  return (j.hookSpecificOutput && j.hookSpecificOutput.additionalContext) || j.systemMessage || j.reason || '';
};
const blocks = (r) => r.out.trim() !== '' && JSON.parse(r.out).decision === 'block';

test('garbage input and unknown events never fail the session', () => {
  if (HOOK_BIN) binGarbage('context-guard.cjs'); // ghorc 2 (O2): a deny on PreToolUse, empty elsewhere
  else assert.equal(runScript('context-guard.cjs', '###').code, 0);
  assert.equal(runScript('context-guard.cjs', { hook_event_name: 'Notification', session_id: 'x', cwd: tmpProject({}) }).out, '');
});

test('setup pct: recommended is above ctxHandoff, a value at or below it is wrong', () => {
  const home = fs.mkdtempSync(path.join(TEST_TMP, 'home-'));
  const proj = tmpProject({});
  fs.mkdirSync(path.join(proj, '.git', 'info'), { recursive: true });
  const env = { GHORC_HOME: home };
  const check = () => runScript('setup.cjs', '', { args: ['--check', '--project', '--cwd', proj], env }).out;
  const setPct = (v) => {
    fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.claude', 'settings.local.json'), JSON.stringify({ env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: v } }));
  };
  const pctLine = () => check().split('\n').find((l) => /pct \[project\]/.test(l)) || '';
  assert.match(pctLine(), /-> "19"/, '185K of 1M, rounded up');
  setPct('15'); // 150K = ctxHandoff: compaction would reset the counter before the guard acts
  assert.doesNotMatch(pctLine(), /\bok\b/i);
  setPct('14');
  assert.doesNotMatch(pctLine(), /\bok\b/i);
  setPct('17');
  assert.match(pctLine(), /\bok\b/i);
  setPct('18');
  assert.match(pctLine(), /\bok\b/i);
  setPct('30'); // far too late
  assert.doesNotMatch(pctLine(), /\bok\b/i);
  // another window: 200K gives 93
  fs.writeFileSync(ctxPath(proj, 'w'), JSON.stringify({ context_window_size: 200000 }));
  assert.match(pctLine(), /-> "93"/);
});

// ---- review round 1 (E300) ----

const hbash = (cwd, command, extra = {}) =>
  runScript('heavy-check-guard.cjs', { hook_event_name: 'PreToolUse', session_id: sid(), cwd, tool_name: 'Bash', tool_input: { command }, ...extra }, { env: extra.env });

test('P1-1: a subagent and a worker may not put text or keys into another pane, however the command is written', () => {
  const cwd = tmpProject({});
  const forbidden = [
    'herdr pane run w1:p2 "ACTIVATE h-1"',
    'MSYS_NO_PATHCONV=1 herdr pane run w1:p2 "/exit"',
    'env MSYS_NO_PATHCONV=1 herdr pane run w1:p2 "/exit"',
    'bash -c "MSYS_NO_PATHCONV=1 herdr pane run w1:p2 /exit"',
    "sh -c 'herdr pane run w1:p2 hi'",
    'cd x && herdr pane run w1:p2 hi',
    'echo y | herdr pane run w1:p2 hi',
    'command herdr pane run w1:p2 hi',
    'herdr.exe pane run w1:p2 hi',
    '/c/Tools/herdr pane run w1:p2 hi',
    'herdr --no-color pane run w1:p2 hi',
    'herdr pane send-keys w1:p2 hi enter',
    'herdr pane send-text w1:p2 hi',
    'herdr agent send-keys lead-next enter',
    'herdr agent prompt lead-next hi',
    'herdr agent start lead-next --kind claude',
  ];
  for (const c of forbidden) {
    assert.equal(isDeny(hbash(cwd, c, { agent_id: 'ag1' })), true, `subagent: ${c}`);
    assert.equal(isDeny(hbash(cwd, c, { env: AGENT_ENV })), true, `worker: ${c}`); // ghorc 2 (O16): a daemon attempt
    assert.equal(isDeny(hbash(cwd, c)), false, `lead: ${c}`); // the lead hands the shift over with these
    assert.equal(isDeny(hbash(cwd, c, { env: { GHORC_ROLE: 'lead' } })), false, `lead role: ${c}`);
  }
  for (const c of ['herdr pane list', 'herdr pane read w1:p2', 'herdr agent list', 'herdr agent get x', 'herdr agent read x', 'herdr agent wait x --until idle', 'echo herdr pane run']) {
    assert.equal(isDeny(hbash(cwd, c, { agent_id: 'ag1' })), false, `read-only: ${c}`);
  }
  assert.match(JSON.parse(hbash(cwd, 'herdr pane run p x', { agent_id: 'a' }).out).hookSpecificOutput.permissionDecisionReason, /herdr pane run/);
});

test('P2-5: cleanup removes handoff-*.json flags older than maxAgeDays and keeps fresh ones', () => {
  const cwd = tmpProject({});
  const dir = tmpLib.tmpDir();
  fs.mkdirSync(dir, { recursive: true });
  const oldF = path.join(dir, 'handoff-cleanup-old.json');
  const newF = path.join(dir, 'handoff-cleanup-new.json');
  fs.writeFileSync(oldF, '{}');
  fs.writeFileSync(newF, '{}');
  const t = new Date(Date.now() - 8 * 24 * 3600 * 1000);
  fs.utimesSync(oldF, t, t);
  tmpLib.cleanup(cwd);
  assert.equal(fs.existsSync(oldF), false, 'old flag removed');
  assert.equal(fs.existsSync(newF), true, 'fresh flag kept');
  fs.rmSync(newF, { force: true });
});
