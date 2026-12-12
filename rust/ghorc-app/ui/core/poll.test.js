import test from 'node:test';
import assert from 'node:assert/strict';
import { createPoller } from './poll.js';
import { level, runKey } from './level.js';

function setup() {
  const world = { t: 0, visible: false, calls: [], answers: {} };
  const rpc = async (method, params) => {
    world.calls.push([method, params]);
    const answer = world.answers[method]?.(params);
    if (answer?.reject) throw answer.reject;
    return answer ?? { ok: true, result: defaults(method) };
  };
  const poller = createPoller({ rpc, now: () => world.t, isVisible: async () => world.visible });
  const run = async (seconds) => {
    for (let i = 0; i < seconds; i++) {
      await poller.tick();
      world.t += 1000;
    }
  };
  // `list` is counted by its question for the active runs.
  const made = (method) =>
    world.calls.filter(([m, p]) => m === method && !p.states?.includes('finished')).map(([, p]) => p);
  return { world, poller, run, made };
}

const status = (over = {}) => ({
  daemon: { state: 'running', restarts_24h: 1 },
  runs: { queued: 0, starting: 0, running: 0 },
  alerts: [],
  latest_seq: 10,
  epoch: 'e1',
  ...over,
});
const defaults = (method) =>
  method === 'status' ? status() : method === 'events' ? { events: [], epoch: 'e1' } : { runs: [] };

test('hidden: status and events every two seconds; visible: status every second, and the list', async () => {
  const { world, run, made } = setup();
  await run(10);
  assert.deepEqual([made('status').length, made('events').length, made('list').length], [5, 4, 0]);
  world.visible = true;
  await run(10);
  assert.deepEqual([made('status').length, made('list').length], [15, 5]);
});

test('a hidden window is asked about rarely; the page showing it starts the list at once', async () => {
  let asked = 0;
  let t = 0;
  const methods = [];
  const rpc = async (method, params) => {
    if (!params.states?.includes('finished')) methods.push(method);
    return { ok: true, result: defaults(method) };
  };
  const poller = createPoller({ rpc, now: () => t, isVisible: async () => (asked++, methods.includes('shown')) });
  const run = async (seconds) => {
    for (let i = 0; i < seconds; i++, t += 1000) await poller.tick();
  };
  await run(60);
  assert.equal(asked, 6);
  methods.push('shown');
  await poller.shown();
  assert.equal(methods.filter((m) => m === 'list').length, 1);
});

test('a window just shown gets status and both lists at once, without waiting for a tick', async () => {
  const { world, run, poller, made } = setup();
  await run(31);
  const finished = () => world.calls.filter(([m, p]) => m === 'list' && p.states.includes('finished')).length;
  // Hidden: no `list` of either kind.
  assert.deepEqual([made('list').length, finished()], [0, 0]);
  const before = made('status').length;
  world.visible = true;
  await poller.shown();
  assert.deepEqual([made('status').length, made('list').length, finished()], [before + 1, 1, 1]);
});

test('the status interval is 2 s while hidden and 1 s while visible', async () => {
  const { world, run, poller } = setup();
  const times = [];
  world.answers.status = () => void times.push(world.t);
  const gaps = () => [...new Set(times.splice(0).map((t, i, all) => t - all[i - 1]).slice(1))];
  await run(60);
  assert.deepEqual(gaps(), [2000]);
  world.visible = true;
  await poller.shown();
  times.splice(0);
  await run(20);
  assert.deepEqual(gaps(), [1000]);
});

test('the cursor starts at latest_seq, follows the events and jumps after cursor_expired', async () => {
  const { world, run, made, poller } = setup();
  world.answers.events = ({ after }) =>
    after === 10
      ? { ok: true, result: { epoch: 'e1', events: [{ seq: 11, kind: 'run_queued', project: 'p', run_id: 'r', task: 'x' }] } }
      : undefined;
  await run(5);
  assert.deepEqual(made('events').map((p) => p.after), [10, 11]);
  assert.equal(poller.state.tasks.get(runKey('p', 'r')).task, 'x');
  world.answers.events = () => ({
    ok: false,
    error: { code: 'cursor_expired', details: { latest_seq: 40, epoch: 'e1' } },
  });
  await run(2);
  world.answers.events = undefined;
  await run(2);
  assert.deepEqual(made('events').at(-1), { after: 40, epoch: 'e1' });
  world.answers.status = () => ({ ok: true, result: status({ epoch: 'e2', latest_seq: 3 }) });
  // The service refuses a cursor of the old database, as it does when both are asked in one tick.
  world.answers.events = ({ epoch }) =>
    epoch === 'e2'
      ? { ok: true, result: { events: [], epoch: 'e2' } }
      : { ok: false, error: { code: 'cursor_expired', details: { latest_seq: 3, epoch: 'e2' } } };
  await run(4);
  assert.deepEqual(made('events').at(-1), { after: 3, epoch: 'e2' });
});

test('the last good snapshot stays; icon changes at 5 s, 30 s and 5 min of silence', async () => {
  const { world, run, poller } = setup();
  await run(1);
  world.answers.status = () => ({ reject: { code: 'no_daemon' } });
  const seen = [];
  for (let second = 1; second <= 300; second++) {
    const l = level(poller.state, world.t);
    const name = `${l.level}${l.dots ? '+' : ''}`;
    if (name !== seen.at(-1)?.[1]) seen.push([second, name]);
    await run(1);
  }
  seen.push([301, level(poller.state, world.t).level]);
  assert.deepEqual(seen, [[1, 'ok'], [5, 'ok+'], [30, 'unreachable'], [300, 'dead'], [301, 'dead']]);
  assert.ok(poller.state.snapshot);
});

test('version_mismatch is "updating"; an answer clears it', async () => {
  const { world, run, poller } = setup();
  world.answers.status = () => ({ ok: false, error: { code: 'version_mismatch' } });
  await run(2);
  assert.equal(level(poller.state, world.t).level, 'updating');
  world.answers.status = undefined;
  await run(1);
  assert.equal(level(poller.state, world.t).level, 'ok');
});

test('a call in flight is not repeated, and a sleeping machine is not a silent service', async () => {
  const { world, poller, made, run } = setup();
  await run(2);
  world.answers.status = () => new Promise(() => {});
  // Two ticks on which `status` is due, the first still in flight.
  poller.tick();
  poller.tick();
  poller.tick();
  assert.equal(made('status').length, 2);
  world.answers.status = () => ({ reject: { code: 'busy' } });
  world.t += 3_600_000;
  poller.tick();
  assert.ok(world.t - poller.state.okAt < 5_000, `${world.t - poller.state.okAt}`);
});

test('finished runs do not count: the list asks for the active states only', async () => {
  const { world, run, poller } = setup();
  const at = (min) => new Date(min * 60_000).toISOString();
  const runs = [
    { project: 'p', run_id: 'a', state: 'running', deadline_at: at(5) },
    { project: 'p', run_id: 'b', state: 'finished', deadline_at: at(240) },
  ];
  const draining = { state: 'draining', restarts_24h: 1 };
  world.answers.status = () => ({ ok: true, result: status({ daemon: draining }) });
  world.answers.list = ({ states }) => ({
    ok: true,
    result: { runs: runs.filter((r) => !states || states.includes(r.state)) },
  });
  world.visible = true;
  await poller.shown();
  await run(3);
  assert.equal(level(poller.state, world.t).seen.closing.left, 5);
});

test('cursor_expired forgets the tasks: their end may be in the gap', async () => {
  const { world, run, poller } = setup();
  world.answers.events = () => ({
    ok: true,
    result: { epoch: 'e1', events: [{ seq: 11, kind: 'run_queued', project: 'p', run_id: 'r', task: 'x' }] },
  });
  await run(3);
  assert.equal(poller.state.tasks.size, 1);
  world.answers.events = () => ({
    ok: false,
    error: { code: 'cursor_expired', details: { latest_seq: 40, epoch: 'e1' } },
  });
  await run(2);
  assert.equal(poller.state.tasks.size, 0);
});

test('finished runs are asked for apart, after the active ones', async () => {
  const { world, run, poller } = setup();
  world.answers.list = ({ states }) => ({
    ok: true,
    result: { runs: [{ project: 'p', run_id: states?.[0] === 'finished' ? 'done' : 'live' }] },
  });
  world.visible = true;
  await poller.shown();
  await run(1);
  assert.deepEqual([poller.state.list.runs[0].run_id, poller.state.finished?.runs[0].run_id], ['live', 'done']);
});

test('after cursor_expired a hidden window asks for the active runs once, for their names', async () => {
  const { world, run, made, poller } = setup();
  await run(10);
  assert.equal(made('list').length, 0);
  let expired = true;
  world.answers.events = () => {
    if (!expired) return undefined;
    expired = false;
    return { ok: false, error: { code: 'cursor_expired', details: { latest_seq: 90, epoch: 'e1' } } };
  };
  world.answers.list = () => ({ ok: true, result: { runs: [{ project: 'p', run_id: 'r', task: 'x' }] } });
  await run(20);
  assert.equal(made('list').length, 1);
  assert.equal(world.calls.filter(([m]) => m === 'list').length, 1);
  assert.equal(poller.state.tasks.get(runKey('p', 'r')).task, 'x');
});

