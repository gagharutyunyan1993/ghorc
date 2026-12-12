import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { level } from './level.js';
import { actionTypes, createToaster, deliver, GROUP_MS } from './toast.js';

const t = JSON.parse(readFileSync(new URL('../strings.json', import.meta.url)));
const NOW = Date.parse('2026-01-10T12:00:00Z');
const ago = (s) => new Date(NOW - s * 1000).toISOString();

const snapshot = ({ alerts = [], sessions = [], state = 'running', restarts = 1 } = {}) => ({
  daemon: { state, restarts_24h: restarts },
  runs: { queued: 0, starting: 0, running: 0 },
  engines: [],
  sessions,
  alerts,
});
const idle = (project, count = 1) => ({
  kind: 'engine_idle', project, since: ago(600),
  notified: count ? { count, last_at: ago(0) } : undefined,
});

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
  assert.ok(toast.body.includes(t['toast.stall.sent'].split(' {')[0]), toast.body);
  assert.equal(toast.actionTypeId, 'stall');
  assert.equal(toast.sound, 'Default');
  assert.deepEqual(step(5, { alerts: [idle('vids')] }), []);
});

test('the same snapshot looked at again tells nothing yet', () => {
  const { step, gone } = setup();
  step(1, { alerts: [idle('vids')] });
  assert.deepEqual(gone(3), []);
});

test('without an alarm command the toast says so', () => {
  const { step } = setup();
  const [toast] = stall(step, 1, { alerts: [idle('vids', 0)] });
  assert.ok(toast.body.endsWith(t['toast.stall.noCommand']), toast.body);
});

test('a grown notified.count repeats silently, a cleared alert says work goes on', () => {
  const { step } = setup();
  stall(step, 1, { alerts: [idle('vids')] });
  const [again] = step(3600, { alerts: [idle('vids', 2)] });
  assert.equal(again.title, t['toast.again.title']);
  assert.equal(again.sound, undefined);
  assert.ok(again.body.endsWith(t['toast.again.sent.few'].replace('{count}', '2')), again.body);
  const [cleared] = step(3700);
  assert.equal(cleared.title, t['toast.cleared.title']);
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
