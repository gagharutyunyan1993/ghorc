import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { plural, screen, select, span } from './screen.js';

const t = JSON.parse(readFileSync(new URL('../strings.json', import.meta.url), 'utf8'));
const NOW = Date.parse('2026-12-11T14:32:00.000Z');
const ago = (s) => new Date(NOW - s * 1000).toISOString();

const run = (run_id, state, more = {}) => ({
  project: 'vids', run_id, task: `task ${run_id}`, state, silent: false, submitted_at: ago(900),
  limits: { memory_mib: 12288 }, ...more,
});

function poll({ alerts = [], sessions = [], runs = [], engines = [] } = {}) {
  const snapshot = {
    daemon: { state: 'running', restarts_24h: 0, started_at: ago(3600) },
    machine: { cpu_percent: 52, memory_used_mib: 11264, memory_total_mib: 32768 },
    slots: { total: 4, used: 1, heavy: { total: 1, holders: [] } },
    runs: { running: 1, starting: 0, queued: 0, silent: 0 },
    alerts, sessions, engines,
  };
  return { snapshot, okAt: NOW - 1000, startedAt: 0, mismatchAt: null, drainingSince: null, tasks: new Map(), list: { runs } };
}

test('spans and plural forms', () => {
  assert.equal(span(45_000, t), t['time.s'].replace('{s}', '45'));
  assert.equal(span(72 * 60_000, t), t['time.hm'].replace('{h}', '1').replace('{m}', '12'));
  for (const [count, form] of [[1, 'one'], [3, 'few'], [5, 'many'], [11, 'many'], [21, 'one']]) {
    assert.equal(plural(t, 'verdict.waiting', count), t[`verdict.waiting.${form}`].replace('{count}', count));
  }
});

test('rows go to their groups, finished older than a day are left out', () => {
  const model = screen(poll({
    runs: [
      run('a-1', 'running', { started_at: ago(360), deadline_at: ago(-3240), cpu_percent: 18, memory_mib: 922 }),
      run('a-2', 'running', { silent: true, silent_since: ago(720), started_at: ago(900) }),
      run('a-3', 'queued', { wait_reason: 'heavy_slot' }),
      run('a-4', 'finished', { finished_at: ago(60), outcome: { kind: 'succeeded' } }),
      run('a-5', 'finished', { finished_at: ago(90_000), outcome: { kind: 'failed' } }),
    ],
    sessions: [
      { session_id: 's-07', cwd: 'D:/x/notes', status: 'waiting_permission', updated_at: ago(240), last_seen: ago(240) },
      { session_id: 's-08', cwd: 'D:/x/vids', status: 'working', updated_at: ago(60), last_seen: ago(60) },
      { session_id: 's-09', cwd: 'D:/x/old', status: 'ended', updated_at: ago(60), last_seen: ago(60) },
    ],
  }), NOW, t);
  assert.deepEqual(model.counts, { attention: 2, running: 1, sessions: 1, queued: 1, finished: 1, all: 6 });
  assert.equal(model.groups[0].rows[1].project, 'notes');
  assert.equal(model.groups[1].rows[0].cpu, t['machine.percent'].replace('{value}', '18'));
  assert.equal(model.groups[3].rows[0].note, t['wait.heavy_free']);
  assert.equal(model.empty, null);
});

test('a standing project is the first row of attention and the verdict names it', () => {
  const alerts = [{ kind: 'engine_idle', project: 'vids', since: ago(0), notified: { last_at: ago(0) } }];
  const engines = [{ project: 'vids', state: 'alive', last_heartbeat_at: ago(20), ready: 2, running: 0 }];
  const model = screen(poll({ alerts, engines }), NOW, t);
  assert.equal(model.verdict.tone, 'stop');
  assert.equal(model.verdict.lines.length, 2);
  assert.match(model.verdict.help, /vids/);
  assert.equal(model.groups[0].rows[0].chip.label, t['state.stall']);
  assert.equal(model.projects[0].chip.tone, 'bad');
});

test('nothing active gives the empty screen with the stopped project', () => {
  const engines = [{ project: 'notes', state: 'stopping', last_heartbeat_at: ago(60), ready: 0, running: 0 }];
  const model = screen(poll({ engines, runs: [run('a-4', 'finished', { finished_at: ago(60), outcome: { kind: 'succeeded' } })] }), NOW, t);
  assert.match(model.empty.text, /notes/);
  assert.match(model.empty.last, /a-4/);
});

test('no snapshot yet: only the verdict', () => {
  const empty = { snapshot: null, okAt: null, startedAt: NOW, mismatchAt: null, tasks: new Map(), list: null };
  const model = screen(empty, NOW, t);
  assert.equal(model.groups, null);
  assert.equal(model.verdict.word, t['verdict.word.starting']);
});

test('filter and search', () => {
  const { groups } = screen(poll({ runs: [run('a-1', 'running'), run('b-2', 'queued')] }), NOW, t);
  assert.deepEqual(select(groups, 'queued', '', t).map((g) => g.id), ['queued']);
  const found = select(groups, 'all', ' B-2 ', t);
  assert.deepEqual(found.map((g) => [g.id, g.rows.length]), [['queued', 1]]);
});
