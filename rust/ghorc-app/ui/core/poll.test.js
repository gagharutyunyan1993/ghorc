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
  const made = (method) => world.calls.filter(([m]) => m === method).map(([, p]) => p);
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

test('status every second, events every two, list only while the window is visible', async () => {
  const { world, run, made } = setup();
  await run(10);
  assert.deepEqual([made('status').length, made('events').length, made('list').length], [10, 4, 0]);
  world.visible = true;
  await run(10);
  assert.equal(made('list').length, 5);
});

test('a hidden window is asked about rarely; the page showing it starts the list at once', async () => {
  let asked = 0;
  let t = 0;
  const methods = [];
  const rpc = async (method) => {
    methods.push(method);
    return { ok: true, result: defaults(method) };
  };
  const poller = createPoller({ rpc, now: () => t, isVisible: async () => (asked++, methods.includes('shown')) });
  const run = async (seconds) => {
    for (let i = 0; i < seconds; i++, t += 1000) await poller.tick();
  };
  await run(60);
  assert.equal(asked, 6);
  methods.push('shown');
  poller.shown();
  await run(2);
  assert.equal(methods.filter((m) => m === 'list').length, 1);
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
  await run(3);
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
  await run(1);
  world.answers.status = () => new Promise(() => {});
  poller.tick();
  poller.tick();
  assert.equal(made('status').length, 2);
  world.answers.status = () => ({ reject: { code: 'busy' } });
  world.t += 3_600_000;
  poller.tick();
  assert.ok(world.t - poller.state.okAt < 5_000, `${world.t - poller.state.okAt}`);
});
