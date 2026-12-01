'use strict';
// Report check: the contract check of the reports of ghorc:red-team-critic and ghorc:evidence-scout (SubagentStop and the
// SubagentHandback tool), its exact agent match, what it writes, and the --file mode.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runScript, tmpProject, bareProject } = require('./helpers.cjs');
const rc = require('../scripts/report-check.cjs');

const FX = path.join(__dirname, 'fixtures', 'report-check');
const fx = (f) => fs.readFileSync(path.join(FX, f), 'utf8');
const CRITIC = 'ghorc:red-team-critic';
const SCOUT = 'ghorc:evidence-scout';

// A private tmp dir per call: what the script wrote (or did not write) is read from it.
const made = [];
function freshTmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-rc-'));
  made.push(d);
  return d;
}
test.after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

const stop = (message, over = {}) => ({ hook_event_name: 'SubagentStop', agent_type: CRITIC, agent_id: 'a1', last_assistant_message: message, stop_hook_active: false, ...over });
const pre = (message, over = {}) => ({ hook_event_name: 'PreToolUse', agent_type: CRITIC, agent_id: 'a1', tool_name: 'SubagentHandback', tool_input: { message }, ...over });
const hook = (input, tmp, { mode = 'stop', cwd } = {}) =>
  runScript('report-check.cjs', input, { args: mode ? [mode] : [], env: { GHORC_TMP: tmp }, cwd });
const logLines = (tmp) => {
  try {
    return fs.readFileSync(path.join(tmp, 'report-checks.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

// ---- the checks ----

test('fixtures: valid reports pass, invalid ones name their defects', () => {
  const cases = [
    ['critic', 'critic-valid.json', []],
    ['scout', 'scout-valid.json', []],
    ['critic', 'critic-invalid.json', ['unexpected key "extra"', 'verdict material_defects_found iff defects non-empty', 'unknown evidence "E9"']],
    ['scout', 'scout-invalid.json', ['tier invalid', 'quote > 200 chars', 'unknown fact "F7"']],
  ];
  for (const [kind, file, expected] of cases) {
    const errs = rc.checkText(kind, fx(file));
    if (expected.length === 0) assert.deepStrictEqual(errs, [], file);
    else for (const e of expected) assert.ok(errs.some((x) => x.includes(e)), `${file}: ${e} in ${JSON.stringify(errs)}`);
  }
});

test('prose is not a report', () => {
  assert.ok(rc.checkText('critic', 'Here is my review').length > 0);
  assert.ok(rc.checkText('scout', '').length > 0);
});

test('F04: the log holds error kinds of a fixed list, never strings copied from the report', () => {
  const kinds = rc.errorKinds([
    ...rc.checkText('critic', 'Here is my report, long enough for the parser message to cut it off mid-quote'),
    ...rc.checkText('critic', fx('critic-invalid.json')),
    ...rc.checkText('scout', fx('scout-invalid.json')),
  ]);
  const logged = JSON.stringify(kinds);
  const leaks = ['Here is', 'extra', 'E9', 'F7'].filter((x) => logged.includes(x));
  assert.deepStrictEqual(leaks, [], logged);
  assert.ok(kinds.length > 0 && kinds.every((k) => rc.KINDS_LOGGED.includes(k)), logged);
  // report text that fooled the old redaction (a quote inside the parse snippet, a quote in a key, brackets in an id)
  const hostile = [
    rc.checkText('critic', 'ab"SECRET_A_1234567'),
    rc.checkText('critic', JSON.stringify({ 'k"SECRET_C"k': 1 })),
    rc.checkText('critic', JSON.stringify({ evidence: [{ id: 'e]SECRET_D C:/Users/someone/x.txt[' }, { id: 'e]SECRET_D C:/Users/someone/x.txt[' }] })),
  ].flat();
  assert.ok(hostile.some((e) => e.includes('SECRET')), 'the agent still gets the quoted text');
  const out = JSON.stringify(rc.errorKinds(hostile));
  assert.ok(!/SECRET|someone|Users/.test(out), out);
  assert.ok(rc.errorKinds(hostile).every((k) => rc.KINDS_LOGGED.includes(k)));
});

// ---- decisions ----

test('decide: a handback is denied once, then passes; a valid report passes at once', () => {
  const valid = fx('critic-valid.json');
  let r = rc.decide(pre(valid), 0);
  assert.ok(!r.retry && r.output === null && r.errors.length === 0);
  r = rc.decide(pre('not json'), 0);
  assert.ok(r.retry);
  assert.strictEqual(r.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(r.output.hookSpecificOutput.permissionDecisionReason, /output contract/);
  r = rc.decide(pre('not json'), 1);
  assert.ok(!r.retry && r.output === null && r.errors.length > 0);
});

test('decide: the final message of a stop is blocked once, never when stop_hook_active', () => {
  let r = rc.decide(stop('prose'), 0);
  assert.ok(r.retry);
  assert.match(r.output.block, /output contract/);
  r = rc.decide(stop('prose', { stop_hook_active: true }), 0);
  assert.ok(!r.retry && r.output === null);
  r = rc.decide(stop('prose'), 1);
  assert.ok(!r.retry && r.output === null);
  r = rc.decide(stop(fx('critic-valid.json')), 0);
  assert.ok(!r.retry && r.errors.length === 0);
});

test('decide: a stop without a final message is not sent back (nothing to correct)', () => {
  for (const m of [undefined, '', '   ']) {
    const r = rc.decide(stop(m), 0);
    assert.ok(!r.retry && r.output === null && r.errors.length > 0);
  }
});

test('decide: the scout is checked as a scout, the critic as a critic', () => {
  assert.deepStrictEqual(rc.decide(stop(fx('scout-valid.json'), { agent_type: SCOUT }), 0).errors, []);
  assert.ok(rc.decide(stop(fx('scout-valid.json')), 0).errors.length > 0); // a scout report is no critic report
  assert.ok(rc.decide(stop(fx('critic-valid.json'), { agent_type: SCOUT }), 0).errors.length > 0);
});

test('decide: only the exact agent types are ours', () => {
  for (const agent of [
    'methodology-toolkit:red-team-critic',
    'red-team-critic',
    'evidence-scout',
    'ghorc:red-team-critic-2',
    'x:ghorc:evidence-scout',
    'ghorc:scout',
    'ghorc:critic',
    'general-purpose',
    'toString',
    '__proto__',
    '',
    undefined,
    null,
  ]) {
    assert.strictEqual(rc.decide(stop('prose', { agent_type: agent }), 0), null, String(agent));
    assert.strictEqual(rc.decide(pre('not json', { agent_type: agent }), 0), null, String(agent));
  }
});

test('decide: another tool or another event is ignored', () => {
  assert.strictEqual(rc.decide(pre('not json', { tool_name: 'Read' }), 0), null);
  assert.strictEqual(rc.decide(pre(undefined, { tool_input: {} }), 0), null);
  assert.strictEqual(rc.decide(stop('prose', { hook_event_name: 'Stop' }), 0), null);
});

// ---- the hook as a process ----

test('stop: a bad report is blocked once; the second stop of the same run passes', () => {
  const tmp = freshTmp();
  const input = stop('The review is done, nothing to report. SECRET-REPORT-TEXT');
  const first = hook(input, tmp);
  assert.strictEqual(first.code, 0);
  const out = JSON.parse(first.out);
  assert.strictEqual(out.decision, 'block');
  assert.match(out.reason, /output contract/);
  const second = hook(input, tmp);
  assert.strictEqual(second.code, 0);
  assert.strictEqual(second.out.trim(), '');
  const lines = logLines(tmp);
  assert.strictEqual(lines.length, 2);
  assert.deepStrictEqual(lines.map((l) => [l.event, l.agent, l.attempt, l.ok, l.retry]), [
    ['SubagentStop', CRITIC, 1, false, true],
    ['SubagentStop', CRITIC, 2, false, false],
  ]);
  assert.ok(!fs.readFileSync(path.join(tmp, 'report-checks.jsonl'), 'utf8').includes('SECRET-REPORT-TEXT'));
  assert.ok(!fs.existsSync(path.join(tmp, 'denials.log')), 'the reason is not copied into the denial log');
  assert.deepStrictEqual(fs.readdirSync(path.join(tmp, 'report-retries')), [], 'the counter is gone after the pass');
});

test('stop: a valid report passes and leaves only a log line', () => {
  const tmp = freshTmp();
  const r = hook(stop(fx('critic-valid.json')), tmp);
  assert.strictEqual(r.out.trim(), '');
  const lines = logLines(tmp);
  assert.strictEqual(lines.length, 1);
  assert.strictEqual(lines[0].ok, true);
  assert.ok(!fs.existsSync(path.join(tmp, 'report-retries')));
});

test('stop: stop_hook_active and a missing agent_id never block', () => {
  const tmp = freshTmp();
  assert.strictEqual(hook(stop('prose', { stop_hook_active: true }), tmp).out.trim(), '');
  assert.strictEqual(hook(stop('prose', { agent_id: undefined }), tmp).out.trim(), '');
  assert.ok(!fs.existsSync(path.join(tmp, 'report-retries')));
});

test('an unrelated agent writes nothing and prints nothing', () => {
  for (const agent of ['general-purpose', 'ghorc:consult', 'methodology-toolkit:red-team-critic', 'red-team-critic']) {
    const tmp = freshTmp();
    for (const [input, mode] of [[stop('prose', { agent_type: agent }), 'stop'], [pre('not json', { agent_type: agent }), '']]) {
      const r = hook(input, tmp, { mode });
      assert.strictEqual(r.code, 0);
      assert.strictEqual(r.out, '', agent);
    }
    assert.deepStrictEqual(fs.readdirSync(tmp), [], `${agent}: nothing written`);
  }
});

test('the check acts in a project without a project file', () => {
  const tmp = freshTmp();
  const r = hook(stop('prose'), tmp, { cwd: bareProject() });
  assert.strictEqual(JSON.parse(r.out).decision, 'block');
});

test('methods.enabled: false in the project file stops the check; true or an unreadable file does not', () => {
  const off = tmpProject({ methods: { enabled: false } });
  const tmpOff = freshTmp();
  const r = hook(stop('prose', { cwd: off }), tmpOff, { cwd: off });
  assert.strictEqual(r.out, '');
  assert.deepStrictEqual(fs.readdirSync(tmpOff), []);
  const on = tmpProject({ methods: { enabled: true } });
  assert.strictEqual(JSON.parse(hook(stop('prose', { cwd: on }), freshTmp(), { cwd: on }).out).decision, 'block');
  const broken = tmpProject({});
  fs.writeFileSync(path.join(broken, '.claude', 'ghorc.json'), '{ not json');
  assert.strictEqual(JSON.parse(hook(stop('prose', { cwd: broken }), freshTmp(), { cwd: broken }).out).decision, 'block');
});

test('methods.enabled: false is found from a linked worktree of the project', () => {
  const root = tmpProject({ methods: { enabled: false } });
  const git = (args, cwd) => spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  if (git(['init', '-q'], root).status !== 0) return;
  fs.writeFileSync(path.join(root, 'f.txt'), 'x');
  git(['add', 'f.txt'], root);
  git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], root);
  const wt = path.join(os.tmpdir(), `ghorc-rc-wt-${process.pid}-${Date.now()}`);
  made.push(wt);
  if (git(['worktree', 'add', '-q', '--detach', wt], root).status !== 0) return;
  const r = hook(stop('prose', { cwd: wt }), freshTmp(), { cwd: wt });
  assert.strictEqual(r.out, '');
});

test('handback: denied once, then passes; the stop after a handback is not checked again', () => {
  const tmp = freshTmp();
  const first = JSON.parse(hook(pre('not json'), tmp, { mode: '' }).out);
  assert.strictEqual(first.hookSpecificOutput.permissionDecision, 'deny');
  assert.strictEqual(hook(pre('not json'), tmp, { mode: '' }).out.trim(), '');
  // the final message after the hand-back is plain text, not a report: it must not be blocked
  assert.strictEqual(hook(stop('Report delivered.'), tmp).out.trim(), '');
  assert.deepStrictEqual(fs.readdirSync(path.join(tmp, 'report-retries')), [], 'counter and marker are gone');
  assert.strictEqual(logLines(tmp).length, 2, 'the stop after a hand-back adds no line');
});

test('the event name of the payload wins over the mode argument; no argument means PreToolUse', () => {
  const tmp = freshTmp();
  const noName = { agent_type: CRITIC, agent_id: 'b1', tool_name: 'SubagentHandback', tool_input: { message: 'not json' } };
  assert.strictEqual(JSON.parse(hook(noName, tmp, { mode: '' }).out).hookSpecificOutput.permissionDecision, 'deny');
  const noName2 = { agent_type: CRITIC, agent_id: 'b2', last_assistant_message: 'prose' };
  assert.strictEqual(JSON.parse(hook(noName2, tmp, { mode: 'stop' }).out).decision, 'block');
});

test('bad input fails open: no output, exit 0', () => {
  const tmp = freshTmp();
  for (const raw of ['', 'not json', '[]', 'null', '{}', '{"agent_type":"ghorc:red-team-critic"}']) {
    const r = runScript('report-check.cjs', raw, { args: ['stop'], env: { GHORC_TMP: tmp } });
    assert.strictEqual(r.code, 0, raw);
    assert.strictEqual(r.out.trim(), '', raw);
  }
});

// ---- F03, F09, F13, F19: what is written decides whether an agent is sent back ----

const POSIX = process.platform !== 'win32';

test('F04: the log line has kinds from the fixed list and nothing quoted from the report', () => {
  const tmp = freshTmp();
  const bad = JSON.stringify({ 'k"SECRET_C"k': 1, verdict: 'x]SECRET_D C:/Users/someone/x[' });
  assert.strictEqual(JSON.parse(hook(stop(bad), tmp).out).decision, 'block');
  const raw = fs.readFileSync(path.join(tmp, 'report-checks.jsonl'), 'utf8');
  assert.ok(!/SECRET|someone/.test(raw), raw);
  const [line] = logLines(tmp);
  assert.ok(Array.isArray(line.kinds) && line.kinds.length > 0 && line.kinds.every((k) => rc.KINDS_LOGGED.includes(k)), raw);
  assert.ok(!('errors' in line));
});

test('F03: a tmp directory that is a file: no send-back (stop and hand-back), no output, exit 0', () => {
  const dir = freshTmp();
  const tmp = path.join(dir, 'tmp-is-a-file');
  fs.writeFileSync(tmp, 'x');
  for (let i = 0; i < 3; i++) {
    const s = hook(stop('prose'), tmp);
    assert.strictEqual(s.code, 0);
    assert.strictEqual(s.out.trim(), '');
    const h = hook(pre('not json'), tmp, { mode: '' });
    assert.strictEqual(h.code, 0);
    assert.strictEqual(h.out.trim(), '');
  }
  assert.strictEqual(fs.readFileSync(tmp, 'utf8'), 'x');
});

test('F03: report-retries that is a file, or a counter path that is a directory: no send-back, in every attempt', () => {
  for (const make of [
    (tmp) => fs.writeFileSync(path.join(tmp, 'report-retries'), 'x'),
    (tmp) => fs.mkdirSync(path.join(tmp, 'report-retries', 'a1.count'), { recursive: true }),
  ]) {
    const tmp = freshTmp();
    make(tmp);
    for (let i = 0; i < 3; i++) {
      assert.strictEqual(hook(stop('prose'), tmp).out.trim(), '', 'stop');
      assert.strictEqual(hook(pre('not json'), tmp, { mode: '' }).out.trim(), '', 'hand-back');
    }
    assert.ok(!fs.existsSync(path.join(tmp, 'report-checks.jsonl')), 'no log line without the whole record');
  }
});

test('F09: a log path that is a link: no write through it, no send-back', (t) => {
  const tmp = freshTmp();
  const target = path.join(freshTmp(), 'victim.txt');
  fs.writeFileSync(target, 'keep\n');
  try {
    fs.symlinkSync(target, path.join(tmp, 'report-checks.jsonl'));
  } catch {
    return t.skip('no symlinks on this machine');
  }
  assert.strictEqual(hook(stop('prose'), tmp).out.trim(), '');
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'keep\n');
  assert.ok(!fs.existsSync(path.join(tmp, 'report-retries')));
});

const mode = (p) => fs.statSync(p).mode & 0o777;

test('N01: a tmp directory created 0775 (umask 002) is repaired to 0700 and the failing report is sent back (POSIX)', (t) => {
  if (!POSIX) return t.skip('posix modes: Windows has no group or other write bits');
  for (const m of [0o775, 0o777, 0o770, 0o722]) {
    const tmp = freshTmp();
    fs.chmodSync(tmp, m);
    const out = hook(stop('prose'), tmp).out;
    assert.strictEqual(JSON.parse(out).decision, 'block', `mode ${m.toString(8)}`);
    assert.strictEqual(mode(tmp), 0o700, 'the tmp directory is private afterwards');
    assert.strictEqual(mode(path.join(tmp, 'report-retries')), 0o700);
    assert.strictEqual(logLines(tmp).length, 1);
  }
});

test('N01: a report-retries directory others can write to is repaired too (POSIX)', (t) => {
  if (!POSIX) return t.skip('posix modes: Windows has no group or other write bits');
  const tmp = freshTmp();
  const dir = path.join(tmp, 'report-retries');
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o777);
  assert.strictEqual(JSON.parse(hook(stop('prose'), tmp).out).decision, 'block');
  assert.strictEqual(mode(dir), 0o700);
});

test('N01: a tmp directory that is a link is never chmod-ed and nothing is written through it', (t) => {
  const real = freshTmp();
  const target = path.join(real, 'target');
  fs.mkdirSync(target);
  if (POSIX) fs.chmodSync(target, 0o775);
  const link = path.join(real, 'link');
  try {
    fs.symlinkSync(target, link, 'junction'); // the type is ignored off Windows
  } catch {
    return t.skip('no links on this machine');
  }
  assert.strictEqual(hook(stop('prose'), link).out.trim(), '');
  assert.deepStrictEqual(fs.readdirSync(target), [], 'nothing written through the link');
  if (POSIX) assert.strictEqual(mode(target), 0o775, 'the target was not chmod-ed');
});

test('N01: ensureCtxDir (the status line) repairs a 0775 tmp directory too; privateDir itself stays a pure check (POSIX)', (t) => {
  if (!POSIX) return t.skip('posix modes: Windows has no group or other write bits');
  const tmpLib = require('../scripts/lib/tmp.cjs');
  const tmp = freshTmp();
  fs.chmodSync(tmp, 0o775);
  const saved = process.env.GHORC_TMP;
  process.env.GHORC_TMP = tmp;
  try {
    assert.strictEqual(tmpLib.privateDir(tmp), false, 'the predicate does not repair (worker profile and clones refuse such a directory)');
    assert.strictEqual(mode(tmp), 0o775);
    const dir = tmpLib.ensureCtxDir(tmp);
    assert.ok(dir, 'repaired, so the ctx directory is made');
    assert.strictEqual(mode(tmp), 0o700);
  } finally {
    if (saved === undefined) delete process.env.GHORC_TMP;
    else process.env.GHORC_TMP = saved;
  }
});

test('N02: the first counter is created exclusively: a counter that appeared meanwhile means no send-back', () => {
  const tmp = freshTmp();
  const dir = path.join(tmp, 'report-retries');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'a1.count'), '0'); // reads as 0, so the run looks fresh; the file is already there
  assert.strictEqual(hook(stop('prose'), tmp).out.trim(), '');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a1.count'), 'utf8'), '0', 'the other counter is not removed');
});

test('N03: a log line that cannot be appended leaves no counter and no hand-back marker, and no send-back', () => {
  const tmp = freshTmp();
  const log = path.join(tmp, 'report-checks.jsonl');
  fs.writeFileSync(log, '');
  fs.chmodSync(log, 0o444); // read-only: the append fails (on Windows too)
  try {
    assert.strictEqual(hook(pre('not json'), tmp, { mode: '' }).out.trim(), '');
    const left = fs.existsSync(path.join(tmp, 'report-retries')) ? fs.readdirSync(path.join(tmp, 'report-retries')) : [];
    assert.deepStrictEqual(left, [], 'no counter, no marker');
    assert.strictEqual(hook(stop('prose'), tmp).out.trim(), '', 'still cannot log: no send-back');
  } finally {
    fs.chmodSync(log, 0o644);
  }
  // writable again: the stop of the same run is checked (no marker was left to skip it)
  assert.strictEqual(JSON.parse(hook(stop('prose'), tmp).out).decision, 'block');
});

test('N04: an over-size log that cannot be rotated gets no line, and the check stays on', () => {
  const tmp = freshTmp();
  const log = path.join(tmp, 'report-checks.jsonl');
  fs.writeFileSync(log, 'x'.repeat(1024 * 1024 + 10) + '\n');
  fs.mkdirSync(`${log}.1`);
  fs.writeFileSync(path.join(`${log}.1`, 'keep'), 'x'); // a directory in the way: the rename cannot replace it
  const size = fs.statSync(log).size;
  assert.strictEqual(JSON.parse(hook(stop('prose'), tmp).out).decision, 'block', 'the send-back still happens');
  assert.strictEqual(fs.statSync(log).size, size, 'no line was appended');
  assert.deepStrictEqual(fs.readdirSync(`${log}.1`), ['keep']);
  assert.strictEqual(hook(stop('prose'), tmp).out.trim(), '', 'the second stop passes as before');
});

test('F03: the first send-back happens only with the counter on disk; the second stop of the run passes', () => {
  const tmp = freshTmp();
  const first = JSON.parse(hook(stop('prose'), tmp).out);
  assert.strictEqual(first.decision, 'block');
  const files = fs.readdirSync(path.join(tmp, 'report-retries'));
  assert.deepStrictEqual(files, ['a1.count']);
  assert.strictEqual(fs.readFileSync(path.join(tmp, 'report-retries', 'a1.count'), 'utf8'), '1');
});

test('F13: the log is renamed to report-checks.jsonl.1 at 1 MB, replacing an older one', () => {
  const tmp = freshTmp();
  const log = path.join(tmp, 'report-checks.jsonl');
  fs.writeFileSync(`${log}.1`, 'older\n');
  fs.writeFileSync(log, 'x'.repeat(1024 * 1024 + 10) + '\n');
  hook(stop(fx('critic-valid.json')), tmp);
  assert.strictEqual(fs.statSync(`${log}.1`).size, 1024 * 1024 + 11, 'the big file moved, the older .1 is gone');
  assert.strictEqual(logLines(tmp).length, 1, 'a new log with the one new line');
  hook(stop(fx('critic-valid.json')), tmp);
  assert.strictEqual(logLines(tmp).length, 2, 'below the cap nothing is renamed');
});

test('F13: counter and marker files older than 7 days are removed when report-check writes; fresh ones stay', () => {
  const tmp = freshTmp();
  const dir = path.join(tmp, 'report-retries');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const age = (f, days) => {
    const p = path.join(dir, f);
    fs.writeFileSync(p, '1');
    const t = new Date(Date.now() - days * 24 * 3600 * 1000);
    fs.utimesSync(p, t, t);
  };
  age('old.count', 8);
  age('old.handback', 8);
  age('fresh.count', 1);
  age('old.other', 30);
  hook(stop('prose', { agent_id: 'sweep1' }), tmp);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['fresh.count', 'old.other', 'sweep1.count']);
});

test('F19: an agent_type that is an array (it coerces to a key) is not ours: nothing written, nothing printed', () => {
  const tmp = freshTmp();
  for (const [input, mode] of [[stop('prose', { agent_type: [CRITIC] }), 'stop'], [pre('not json', { agent_type: [SCOUT] }), '']]) {
    const r = hook(input, tmp, { mode });
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.out, '');
  }
  assert.deepStrictEqual(fs.readdirSync(tmp), []);
  assert.strictEqual(rc.decide(stop('prose', { agent_type: [CRITIC] }), 0), null);
});

// ---- --file ----

const file = (args) => runScript('report-check.cjs', '', { args });

test('--file: a valid report exits 0, an invalid one exits 1 and lists the defects', () => {
  let r = file(['--file', path.join(FX, 'critic-valid.json'), '--kind', 'red-team-critic']);
  assert.strictEqual(r.code, 0);
  assert.match(r.out, /valid/);
  r = file(['--file', path.join(FX, 'scout-valid.json'), '--kind', 'evidence-scout']);
  assert.strictEqual(r.code, 0);
  r = file(['--file', path.join(FX, 'critic-invalid.json'), '--kind', 'red-team-critic']);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /unexpected key "extra"/);
  r = file(['--file', path.join(FX, 'scout-invalid.json'), '--kind', 'evidence-scout']);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /tier invalid/);
  r = file(['--file', path.join(FX, 'critic-valid.json'), '--kind', 'evidence-scout']);
  assert.strictEqual(r.code, 1, 'a critic report is no scout report');
});

test('--help prints and exits 0', () => {
  const r = file(['--help']);
  assert.strictEqual(r.code, 0);
  assert.match(r.out, /red-team-critic/);
});

test('--file: a missing file, a missing or unknown --kind is a usage error (exit 1, nothing else)', () => {
  assert.strictEqual(file(['--file', path.join(FX, 'nope.json'), '--kind', 'red-team-critic']).code, 1);
  assert.strictEqual(file(['--file', path.join(FX, 'critic-valid.json')]).code, 1);
  assert.strictEqual(file(['--file', path.join(FX, 'critic-valid.json'), '--kind', 'general-purpose']).code, 1);
  assert.strictEqual(file(['--kind', 'red-team-critic']).code, 1);
});

// ---- registration ----

test('hooks.json: report-check is registered once per event, the ledger stays first', () => {
  const h = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks', 'hooks.json'), 'utf8')).hooks;
  assert.match(h.SubagentStop[0].hooks[0].command, /ledger\.cjs" stop$/);
  const groups = h.SubagentStop.filter((g) => g.hooks.some((x) => /report-check\.cjs/.test(x.command)));
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(h.SubagentStop.indexOf(groups[0]), h.SubagentStop.length - 1);
  assert.strictEqual(groups[0].matcher, '^ghorc:(red-team-critic|evidence-scout)$');
  assert.strictEqual(groups[0].hooks.length, 1);
  assert.strictEqual(groups[0].hooks[0].command, 'node "${CLAUDE_PLUGIN_ROOT}/scripts/report-check.cjs" stop');
  const pres = h.PreToolUse.filter((g) => g.hooks.some((x) => /report-check\.cjs/.test(x.command)));
  assert.strictEqual(pres.length, 1);
  assert.strictEqual(pres[0].matcher, 'SubagentHandback');
  assert.strictEqual(pres[0].hooks[0].command, 'node "${CLAUDE_PLUGIN_ROOT}/scripts/report-check.cjs"');
  // the matcher accepts exactly the agent types the script acts for
  const re = new RegExp(groups[0].matcher);
  for (const a of Object.keys(rc.AGENTS)) assert.ok(re.test(a), a);
  for (const a of ['methodology-toolkit:red-team-critic', 'red-team-critic', 'ghorc:consult', 'ghorc:red-team-critic2']) assert.ok(!re.test(a), a);
});
