import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { level } from './level.js';
import { actionTypes, createToaster, deliver, GROUP_MS } from './toast.js';
import { clock, fill } from './tray.js';

const t = JSON.parse(readFileSync(new URL('../strings.ru.json', import.meta.url)));
const NOW = Date.parse('2026-01-10T12:00:00Z');
const ago = (s) => new Date(NOW - s * 1000).toISOString();

const snapshot = ({ alerts = [], sessions = [], state = 'running', restarts = 0, engines = [] } = {}) => ({
  daemon: { state, restarts_24h: restarts },
  runs: { queued: 0, starting: 0, running: 0 },
  engines,
  sessions,
  alerts,
});
const idle = (project, count = 1, code) => ({
  kind: 'engine_idle', project, since: ago(600),
  notified: count ? { count, last_at: ago(0), last_exit_code: code } : undefined,
});
const missed = (project) => ({ kind: 'engine_heartbeat_missed', project, since: ago(0) });
const engine = (project, state = 'alive') => ({ project, state, interval_s: 30, last_heartbeat_at: ago(0) });
const sentAt = (key, code) => fill(t[key], { time: clock(NOW), code });

/** `step(seconds, parts)` looks at a fresh snapshot; `gone(seconds)` at one `seconds` old. */
function setup() {
  const toaster = createToaster(t);
  const state = { snapshot: null, okAt: null, startedAt: NOW, mismatchAt: null, drainingSince: null, tasks: new Map() };
  const look = (now) => toaster.tick(state, level(state, now), now);
  const step = (s, parts) => {
    state.snapshot = snapshot(parts);
    state.okAt = NOW + s * 1000;
    if (parts?.state === 'draining') state.drainingSince = state.okAt;
    return look(state.okAt);
  };
  const gone = (s) => look(state.okAt + s * 1000);
  step(0);
  return { toaster, state, step, gone };
}

/** A stall is told by the second answer that shows it. */
const stall = (step, s, parts) => [...step(s, parts), ...step(s + 2, parts)];

test('a new stall makes one toast with sound and two buttons, once, by the second answer', () => {
  const { step } = setup();
  assert.deepEqual(step(1, { alerts: [idle('vids')] }), []);
  const [toast] = step(3, { alerts: [idle('vids')] });
  assert.equal(toast.title, t['toast.stall.title']);
  assert.ok(toast.body.startsWith('vids: '), toast.body);
  assert.ok(toast.body.endsWith(sentAt('alarm.started')), toast.body);
  assert.equal(toast.actionTypeId, 'stall');
  assert.equal(toast.sound, 'Default');
  assert.deepEqual(step(5, { alerts: [idle('vids')] }), []);
});

test('a new stall is told by time too: the service may be gone after one answer', () => {
  const { step, gone } = setup();
  step(1, { alerts: [idle('vids')] });
  assert.deepEqual(gone(3), []);
  const [toast] = gone(4);
  assert.equal(toast.title, t['toast.stall.title']);
  assert.deepEqual(gone(6), []);
});

test('a stall gone before it was told is not told later', () => {
  const { step, gone } = setup();
  step(1, { alerts: [idle('vids')] });
  step(2, { state: 'draining' });
  assert.deepEqual(gone(4), []);
});

test('the toast says of the alarm command what notified says, and nothing without it', () => {
  for (const [code, key] of [[undefined, 'alarm.started'], [0, 'alarm.sent'], [3, 'alarm.failed'], [-1, 'alarm.failed']]) {
    const { step } = setup();
    const [toast] = stall(step, 1, { alerts: [idle('vids', 1, code)] });
    assert.equal(toast.body.split('\n')[1], sentAt(key, code), `${code}`);
  }
  const { step } = setup();
  const [toast] = stall(step, 1, { alerts: [idle('vids', 0)] });
  assert.equal(toast.body, fill(t['toast.stall.engine_idle'], { project: 'vids', minutes: 10 }));
});

test('a repeat does not count a command that failed as an alarm sent', () => {
  const { step } = setup();
  stall(step, 1, { alerts: [idle('vids', 1, 3)] });
  const [again] = step(3600, { alerts: [idle('vids', 2, 3)] });
  assert.equal(again.body.split('\n')[1], sentAt('alarm.failed', 3));
});

test('a stall of restarts burning at the start has its own words and no time', () => {
  const { step } = setup();
  const toaster = createToaster(t);
  const state = {
    snapshot: snapshot({ restarts: 3 }),
    okAt: NOW, startedAt: NOW, mismatchAt: null, drainingSince: null, tasks: new Map(),
  };
  const [toast] = toaster.tick(state, level(state, NOW), NOW);
  assert.equal(toast.title, t['toast.startup.title']);
  assert.equal(toast.body, fill(t['problem.restartsRed.few'], { count: 3 }));
});

test('no "work goes on" while the project is missed or not alive', () => {
  for (const [parts, told] of [
    [{ engines: [engine('vids')] }, 1],
    [{ alerts: [missed('vids')], engines: [engine('vids', 'missed')] }, 0],
    [{ engines: [engine('vids', 'stopping')] }, 0],
    [{ engines: [engine('docs')] }, 0],
  ]) {
    const { step } = setup();
    stall(step, 1, { alerts: [idle('vids')], engines: [engine('vids')] });
    const titles = step(20, parts).map((x) => x.title);
    assert.equal(titles.filter((x) => x === t['toast.cleared.title']).length, told, JSON.stringify(parts));
  }
});

test('a summary with a stall names its project and what became of the alarm', () => {
  const { step } = setup();
  const session = { session_id: 's', project: 'notes', status: 'waiting_permission', updated_at: ago(0) };
  const alerts = [idle('vids', 1, 3)];
  assert.deepEqual(step(1, { alerts }), []);
  const [sum] = step(3, { alerts, sessions: [session] });
  assert.equal(sum.title, fill(t['toast.sum.stallTitle'], { count: 2 }));
  assert.deepEqual(sum.body.split('\n'), [
    fill(t['toast.stall.engine_idle'], { project: 'vids', minutes: 10 }),
    sentAt('alarm.failed', 3),
    fill(t['toast.sum.waiting.one'], { count: 1 }),
  ]);
});

test('the summary counts in words of the design', () => {
  const { step, state } = setup();
  const alerts = ['a', 'b'].map((run_id) => ({ kind: 'run_silent', project: 'vids', run_id, since: ago(0) }));
  for (const a of alerts) state.tasks.set(`vids\n${a.run_id}`, { silent_since: ago(600) });
  const sessions = [{ session_id: 's', project: 'notes', status: 'waiting_permission', updated_at: ago(0) }];
  const [sum] = step(1, { alerts, sessions });
  const two = fill(t['toast.sum.silent.few'], { count: 2 });
  assert.equal(sum.body, `${two} ${fill(t['toast.sum.waiting.one'], { count: 1 })}`);
});

test('the window has only the notification rights its calls need', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const calls = [...read('../app.js').matchAll(/notification\.(\w+)\(/g)].map((m) => m[1]);
  assert.deepEqual(calls.sort(), ['onAction', 'registerActionTypes', 'sendNotification']);
  const { permissions } = JSON.parse(read('../../capabilities/main.json'));
  assert.deepEqual(permissions.filter((p) => p.startsWith('notification:')).sort(), [
    'notification:allow-notify',
    'notification:allow-register-action-types',
    'notification:allow-register-listener',
  ]);
});

test('a grown notified.count repeats silently, a cleared alert says work goes on', () => {
  const { step } = setup();
  const engines = [engine('vids')];
  stall(step, 1, { alerts: [idle('vids', 1, 0)], engines });
  const [again] = step(3600, { alerts: [idle('vids', 2, 0)], engines });
  assert.equal(again.title, t['toast.again.title']);
  assert.equal(again.sound, undefined);
  assert.ok(again.body.endsWith(t['toast.again.sent.few'].replace('{count}', '2')), again.body);
  const [cleared] = step(3700, { engines });
  assert.equal(cleared.title, t['toast.cleared.title']);
  assert.equal(cleared.body, fill(t['toast.cleared.body'], { time: clock(NOW + 3_700_000) }));
});

test('a dead service is one toast after 5 min, none before', () => {
  const { gone } = setup();
  assert.deepEqual(gone(299), []);
  assert.equal(gone(300)[0].actionTypeId, 'dead');
  assert.deepEqual(gone(900), []);
});

test('a planned drain gives no toast when the service is gone', () => {
  const { step, gone } = setup();
  step(1, { state: 'draining' });
  assert.deepEqual(gone(900), []);
});

test('a stall burning at the start is told once, other old things are not', () => {
  const toaster = createToaster(t);
  const session = { session_id: 's', project: 'notes', status: 'waiting_permission', updated_at: ago(60) };
  const state = {
    snapshot: snapshot({ alerts: [idle('vids')], sessions: [session] }),
    okAt: NOW, startedAt: NOW, mismatchAt: null, drainingSince: null, tasks: new Map(),
  };
  const [toast] = toaster.tick(state, level(state, NOW), NOW);
  assert.equal(toast.title, t['toast.startup.title']);
  assert.ok(!toast.body.includes('notes'));
  assert.deepEqual(toaster.tick(state, level(state, NOW + 1000), NOW + 1000), []);
});

test('a silent task is told once, from 10 minutes on', () => {
  const { step, state } = setup();
  const alert = { kind: 'run_silent', project: 'vids', run_id: 'r', since: ago(0) };
  state.tasks.set('vids\nr', { silent_since: ago(598) });
  assert.deepEqual(step(1, { alerts: [alert] }), []);
  assert.equal(step(3, { alerts: [alert] })[0].title, t['toast.silent.title']);
  assert.deepEqual(step(30, { alerts: [alert] }), []);
});

test('a deadline and a limit come from run_finished', () => {
  const { toaster, step } = setup();
  toaster.event({ kind: 'run_finished', project: 'docs', outcome: { kind: 'timed_out' } });
  assert.equal(step(1)[0].title, t['toast.deadline.title']);
  toaster.event({ kind: 'run_finished', project: 'vids', outcome: { kind: 'killed', limit: 'memory', ceiling: 12288 } });
  assert.equal(step(30)[0].body, t['toast.limit.memory'].replace('{project}', 'vids').replace('{ceiling}', '12'));
  toaster.event({ kind: 'run_finished', project: 'vids', outcome: { kind: 'succeeded' } });
  assert.deepEqual(step(60), []);
});

test('a waiting session is told when it starts to wait, and again only after it stopped', () => {
  const { step } = setup();
  const sessions = [{ session_id: 's', cwd: 'C:\\p\\notes', status: 'waiting_permission', updated_at: ago(0) }];
  const [toast] = step(1, { sessions });
  assert.ok(toast.body.startsWith('notes: '), toast.body);
  assert.deepEqual(step(20, { sessions }), []);
  step(30);
  assert.equal(step(40, { sessions }).length, 1);
});

test('five stalls that arrive over two answers are one summary', () => {
  const { step } = setup();
  const all = ['a', 'b', 'c', 'd', 'e'].map((p) => idle(p));
  assert.deepEqual(step(1, { alerts: all.slice(0, 2) }), []);
  const out = step(3, { alerts: all });
  assert.equal(out.length, 1);
  assert.ok(out[0].title.endsWith('5'), out[0].title);
  assert.equal(out[0].sound, 'Default');
  assert.deepEqual(step(5, { alerts: all }), []);
});

test('no toast while the window is in front', async () => {
  const sent = [];
  const front = (visible, focused) => ({ isVisible: async () => visible, isFocused: async () => focused });
  for (const [visible, focused] of [[true, true], [true, false], [false, false]]) {
    await deliver([{ title: `${visible} ${focused}` }], front(visible, focused), (x) => sent.push(x.title));
  }
  assert.deepEqual(sent, ['true false', 'false false']);
});

test('soon after a toast the rest waits and comes together; a stall does not wait', () => {
  const { toaster, step } = setup();
  const end = (project) => toaster.event({ kind: 'run_finished', project, outcome: { kind: 'timed_out' } });
  end('a');
  step(1);
  end('b');
  assert.deepEqual(step(3), []);
  end('c');
  const [sum] = step(1 + GROUP_MS / 1000);
  assert.ok(sum.title.endsWith('2'), sum.title);
  assert.equal(stall(step, 13, { alerts: [idle('vids')] })[0].title, t['toast.stall.title']);
});

test('every button of a toast has a text', () => {
  for (const type of actionTypes(t)) for (const action of type.actions) assert.ok(action.title);
});

test('a repeat and a new stall in one tick: the summary names the new project', () => {
  const { step } = setup();
  stall(step, 1, { alerts: [idle('vids')] });
  const both = [idle('vids'), idle('docs')];
  step(20, { alerts: both });
  const [toast] = step(22, { alerts: [idle('vids', 2), idle('docs')] });
  assert.ok(toast.body.startsWith('docs: '), toast.body);
  assert.equal(toast.fresh, undefined);
});

test('two items of one project are two stalls; an alert of the watch clears with no engine', () => {
  const stalled = (item) => ({
    id: `flow_stalled:vids:${item}`, kind: 'flow_stalled', project: 'vids', since: ago(600), message: 'm',
  });
  const { step } = setup();
  step(0, {});
  step(2, { alerts: [stalled('t1'), stalled('t2')] });
  const told = step(6, { alerts: [stalled('t1'), stalled('t2')] });
  assert.deepEqual(told.map((n) => n.title), [fill(t['toast.sum.stallTitle'], { count: 2 })]);
  assert.deepEqual(step(20, { alerts: [stalled('t2')] }), [], 'the other one still stands');
  assert.deepEqual(step(32, { alerts: [] }).map((n) => n.title), [t['toast.cleared.title']]);
});
