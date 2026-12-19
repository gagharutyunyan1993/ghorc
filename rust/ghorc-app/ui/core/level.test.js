import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { level, runKey } from './level.js';
import { clock, fill, middle, TOOLTIP_MAX, view } from './tray.js';

// Expected texts are built from the table: no Cyrillic outside strings.ru.json.
const s = JSON.parse(readFileSync(new URL('../strings.ru.json', import.meta.url)));
const t = (key, values) => fill(s[key], values);
const NOW = Date.parse('2026-12-11T15:20:00.000Z');
const ago = (min) => new Date(NOW - min * 60_000).toISOString();

function snapshot({ alerts = [], sessions = [], running = 0, queued = 0, state = 'running', restarts = 0, engines = [] } = {}) {
  return {
    daemon: { state, restarts_24h: restarts },
    runs: { queued, starting: 0, running, silent: 0 },
    engines,
    alerts,
    sessions,
  };
}

function at(snap, age = 0, extra = {}) {
  const state = {
    snapshot: snap,
    okAt: snap ? NOW - age : null,
    startedAt: NOW - age,
    mismatchAt: null,
    drainingSince: null,
    tasks: new Map(),
    ...extra,
  };
  const l = level(state, NOW);
  return { l, v: view(l, s) };
}

const waiting = { session_id: 'a', cwd: 'D:/work/notes', status: 'waiting_permission' };
const idle = { id: 'a-1', kind: 'engine_idle', project: 'vids', since: ago(10), notified: { count: 1, last_at: ago(0) } };
const silent = { id: 'a-2', kind: 'run_silent', project: 'vids', run_id: 'r1', since: ago(2) };
const tasks = new Map([[runKey('vids', 'r1'), { task: 'links', silent_since: ago(12) }]]);
const sessions = [{ session_id: 'b', cwd: 'D:/x', status: 'idle' }, { session_id: 'c', cwd: 'D:/x', status: 'ended' }];

test('ok with work, empty, and with a session of the owner waiting', () => {
  const busy = at(snapshot({ running: 3, queued: 3, sessions }));
  assert.equal(busy.v.icon, 'ok');
  assert.equal(busy.v.tooltip, `${s['head.ok']}. ${t('tip.counts', { running: 3, queued: 3, sessions: 1 })}`);
  assert.equal(at(snapshot()).v.tooltip, `${s['head.ok']}. ${s['tip.empty']}`);
  const own = at(snapshot({ sessions: [waiting] }));
  assert.equal(own.v.icon, 'ok', 'a waiting session does not change the sign');
  assert.equal(own.v.tooltip, `${s['head.ok']}. ${t('tip.waiting', { name: 'notes' })}`);
  assert.deepEqual(own.v.items, [t('tip.waiting', { name: 'notes' })]);
});

test('attention: a silent run', () => {
  const { v } = at(snapshot({ alerts: [silent], sessions: [waiting], running: 1 }), 0, { tasks });
  assert.equal(v.icon, 'attention');
  const text = t('problem.run_silent', { project: 'vids', task: 'links', minutes: 12 });
  assert.equal(v.tooltip, `${s['head.attention']}. ${text} ${t('tip.waitingCount.one', { count: 1 })}`);
  assert.equal(v.now, t('menu.now', { word: s['word.attention'] }));
  assert.equal(at(snapshot({ restarts: 1 })).v.icon, 'attention', 'one crash is yellow');
});

test('stall: idle engine with the alarm sent, stuck queue, lost engine, restarts', () => {
  const { v } = at(snapshot({ alerts: [silent, idle] }));
  assert.equal(v.icon, 'stall');
  const sent = t('alarm.started', { time: clock(NOW) });
  const first = t('problem.engine_idle', { project: 'vids', minutes: 10 });
  assert.equal(v.tooltip, `${s['head.stall']}. ${first} ${t('tip.more', { count: 1 })} ${sent}`);
  const stuck = at(snapshot({ alerts: [{ kind: 'queue_stuck', since: ago(1) }] })).v;
  assert.equal(stuck.icon, 'stall');
  assert.ok(stuck.tooltip.endsWith(t('problem.queue_stuck', { minutes: 1 })), stuck.tooltip);
  const missed = { kind: 'engine_heartbeat_missed', project: 'docs', since: ago(1) };
  const engine = (min) => [{ project: 'docs', last_heartbeat_at: ago(min) }];
  assert.equal(at(snapshot({ alerts: [missed], engines: engine(3) })).v.icon, 'attention');
  assert.equal(at(snapshot({ alerts: [missed], engines: engine(4) })).v.icon, 'stall');
  assert.equal(at(snapshot({ restarts: 2 })).v.icon, 'stall', 'two crashes are red');
});

test('attention keeps "waits for you" when the alarm was sent; the count is declined', () => {
  const sent = { ...silent, notified: { count: 1, last_at: ago(0) } };
  const text = t('problem.run_silent', { project: 'vids', task: 'links', minutes: 12 });
  for (const [count, form] of [[1, 'one'], [2, 'few'], [5, 'many'], [11, 'many'], [21, 'one']]) {
    const sessions = Array.from({ length: count }, () => waiting);
    const { v } = at(snapshot({ alerts: [sent], sessions }), 0, { tasks });
    const own = t(`tip.waitingCount.${form}`, { count });
    assert.equal(v.tooltip, `${s['head.attention']}. ${text} ${own}`);
  }
});

test('closing: since when, how many still run, how long at most', () => {
  const snap = snapshot({ state: 'draining', running: 2 });
  const since = NOW - 600_000;
  const known = new Map([[runKey('p', 'r'), { deadline_at: ago(-41) }]]);
  const { v } = at(snap, 0, { drainingSince: since, tasks: known });
  assert.equal(v.icon, 'draining');
  const head = t('head.drainingSince', { time: clock(since) });
  assert.equal(v.tooltip, `${head}. ${t('tip.running', { running: 2 })} ${t('tip.left', { left: 41 })}`);
  assert.equal(at(snap).v.tooltip, `${s['head.draining']}. ${t('tip.runningOnly', { running: 2 })}`);
});

test('5 s: updating mark and dots; 30 s: no answer; 5 min: stall', () => {
  const snap = snapshot({ alerts: [silent] });
  assert.equal(at(snap, 4_999).v.dots, false);
  const stale = at(snap, 7_000, { tasks }).v;
  assert.deepEqual([stale.icon, stale.dots], ['attention', true]);
  assert.ok(stale.tooltip.startsWith(`${s['head.attention']} ${t('tip.stale', { seconds: 7 })}. `));
  assert.equal(at(snap, 29_999).v.icon, 'attention');
  const lost = at(snapshot({ state: 'draining', running: 1 }), 34_000).v;
  assert.equal(lost.icon, 'unreachable');
  const was = t('tip.was', { word: s['word.draining'], time: clock(NOW - 34_000) });
  assert.equal(lost.tooltip, `${t('tip.unreachableS', { seconds: 34 })} ${was}`);
  assert.equal(lost.was, was);
  assert.equal(at(snap, 30_000).v.icon, 'unreachable');
  assert.equal(at(snap, 299_999).v.icon, 'unreachable');
  const dead = at(snap, 420_000).v;
  assert.equal(dead.icon, 'stall');
  assert.ok(dead.tooltip.startsWith(t('tip.dead', { minutes: 7 })));
  assert.equal(dead.now, t('menu.now', { word: t('now.dead', { minutes: 7 }) }));
});

test('a planned close with nothing left is not a stall; a service never seen is', () => {
  assert.equal(at(snapshot({ state: 'draining' }), 600_000).v.icon, 'unreachable');
  assert.equal(at(null, 0).v.tooltip, s['tip.starting']);
  assert.equal(at(null, 7_000).v.tooltip, t('tip.startingS', { seconds: 7 }));
  assert.equal(at(null, 30_000).v.icon, 'unreachable');
  assert.equal(at(null, 300_000).v.icon, 'stall');
});

test('a service that was closing and went away with a run left is not a stall', () => {
  const { v } = at(snapshot({ state: 'draining', running: 1 }), 420_000);
  assert.equal(v.icon, 'unreachable');
  assert.ok(v.tooltip.startsWith(t('tip.unreachableM', { minutes: 7 })), v.tooltip);
});

test('a long label is cut to what is left, the words of the phrase stay whole', () => {
  const project = 'abcdefghij'.repeat(4);
  const { v } = at(snapshot({ alerts: [{ ...idle, project }, silent] }));
  const [before, after] = t('problem.engine_idle', { project: '|', minutes: 10 }).split('|');
  const end = `${after} ${t('tip.more', { count: 1 })} ${t('alarm.started', { time: clock(NOW) })}`;
  assert.ok(v.tooltip.startsWith(`${s['head.stall']}. ${before}abc`), v.tooltip);
  assert.ok(v.tooltip.endsWith(`hij${end}`), v.tooltip);
  assert.equal(v.tooltip.length, TOOLTIP_MAX);
});

test('another protocol version: updating, also after 5 min without an answer', () => {
  const { v } = at(snapshot(), 600_000, { mismatchAt: NOW });
  assert.deepEqual([v.icon, v.tooltip], ['updating', s['tip.updating']]);
});

test('the tooltip fits 127 units with the longest names of the engine', () => {
  const project = 'p'.repeat(128);
  const task = '\u{1F600}'.repeat(384);
  const long = new Map([[runKey(project, 'r'), { task }]]);
  const run = { kind: 'run_silent', project, run_id: 'r', since: ago(999) };
  const stalled = { ...idle, project };
  for (const age of [0, 7_000, 34_000, 600_000]) {
    for (const alerts of [[run, run], [stalled, run], []]) {
      const snap = snapshot({ alerts, sessions: [{ ...waiting, project }], state: 'draining', running: 99 });
      const { v } = at(snap, age, { tasks: long, drainingSince: NOW });
      assert.ok(v.tooltip.length <= TOOLTIP_MAX, `${v.tooltip.length}: ${v.tooltip}`);
      assert.ok(v.tooltip.isWellFormed());
    }
  }
  assert.equal(middle('abcdefgh', 5), 'ab…gh');
});

test('every string the modules ask for is in the table', () => {
  for (const file of ['level.js', 'tray.js', '../app.js']) {
    const code = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const [, key] of code.matchAll(/(?:strings\[|, )'(\w+\.[\w.]+)'/g)) assert.ok(s[key], `${file}: ${key}`);
  }
});

test('the tray says what became of the alarm command; a failed one keeps all its words', () => {
  const tip = (notified, project = 'vids') => at(snapshot({ alerts: [{ ...idle, project, notified }, silent] })).v.tooltip;
  const call = (code) => ({ count: 1, last_at: ago(0), last_exit_code: code });
  assert.ok(tip(call(0)).endsWith(t('alarm.sent', { time: clock(NOW) })), tip(call(0)));
  assert.ok(!tip(undefined).includes(s['alarm.started'].split(' {')[0]), tip(undefined));
  for (const project of ['vids', 'abcdefghij'.repeat(4)]) {
    const text = tip(call(-1), project);
    assert.ok(text.endsWith(t('alarm.failed', { code: -1 })), text);
    assert.ok(text.length <= TOOLTIP_MAX, `${text.length}`);
    assert.ok(text.includes(project.slice(0, 3)), text);
  }
});

const killed = (more = {}) => ({ id: 'lead_missing:vids', kind: 'lead_missing', project: 'vids', since: ago(3), message: 'm', ...more });

test('an alert of the watch is a stall with its own id and subject; an old pass is one too', () => {
  const stuck = { id: 'flow_stalled:vids', kind: 'flow_stalled', project: 'vids', since: ago(12), message: 'waiting for a step: t1 (implement), t2 (review) +3' };
  const { l } = at(snapshot({ alerts: [killed(), stuck] }));
  assert.equal(l.level, 'stall');
  assert.deepEqual(l.seen.problems.map((p) => [p.id, p.subject]), [['lead_missing:vids', ''], ['flow_stalled:vids', 't1 (implement), t2 (review) +3']]);
  const lost = { id: 'alarm_undelivered:3', kind: 'alarm_undelivered', since: ago(1), message: 'm' };
  assert.equal(at(snapshot({ alerts: [lost] })).l.seen.problems[0].subject, '3');

  const watched = (passed, started) => {
    const snap = snapshot();
    snap.daemon.started_at = ago(started);
    snap.watch = { last_pass_at: ago(passed) };
    return at(snap).l.seen.problems.map((p) => p.kind);
  };
  assert.deepEqual(watched(3, 60), []);
  assert.deepEqual(watched(4, 60), ['watch_stale']);
  assert.deepEqual(watched(40, 2), [], 'the service has only just started');
});
