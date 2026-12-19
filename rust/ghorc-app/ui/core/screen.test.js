import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { recheck, sessionDetail } from './detail.js';
import { level } from './level.js';
import { classOf, plural, screen, select, span, waitReason } from './screen.js';
import { clock, fill, view } from './tray.js';

const t = JSON.parse(readFileSync(new URL('../strings.ru.json', import.meta.url), 'utf8'));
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

const engine = (more = {}) => ({ project: 'vids', state: 'alive', last_heartbeat_at: ago(20), ready: 2, running: 0, ...more });
const done = run('a-9', 'finished', { finished_at: ago(60), outcome: { kind: 'succeeded' } });
const restarted = (count, more) => {
  const state = poll(more);
  state.snapshot.daemon.restarts_24h = count;
  return state;
};

test('the stall counts from the start of the condition; the alarm from when it was raised', () => {
  // Standing since ten minutes ago, the alarm raised right now.
  const alerts = [{ kind: 'engine_idle', project: 'vids', since: ago(600), notified: { last_at: ago(0) } }];
  const state = poll({ alerts, engines: [engine()] });
  const model = screen(state, NOW, t);
  const from = clock(NOW - 600_000);
  assert.equal(model.groups[0].rows[0].duration, `${fill(t['time.since'], { time: from })} · ${span(600_000, t)}`);
  assert.equal(model.verdict.lines[0], fill(t['verdict.stallIdle'], { project: 'vids', time: from, minutes: 10 }));
  assert.equal(model.verdict.right, fill(t['verdict.alarmSince'], { time: clock(NOW) }));
  assert.equal(model.projects[0].chip.label, fill(t['project.idle'], { minutes: 10 }));
  const tip = view(level(state, NOW), t).tooltip;
  assert.ok(tip.includes(fill(t['problem.engine_idle'], { project: 'vids', minutes: 10 })), tip);
  const stuck = screen(poll({ alerts: [{ kind: 'queue_stuck', since: ago(90) }] }), NOW, t);
  assert.equal(stuck.verdict.right, fill(t['verdict.alarmSince'], { time: clock(NOW - 30_000) }));
});

test('the alarm of a loaded machine: raised after 62 s of slow starts, or after 5 min of waiting', () => {
  const alarmAt = (message) => {
    const alerts = [{ kind: 'machine_pressure', since: ago(600), message }];
    return screen(poll({ alerts }), NOW, t).verdict.right;
  };
  const after = (s) => fill(t['verdict.alarmSince'], { time: clock(NOW - (600 - s) * 1000) });
  const said = (min) => `new attempts have waited ${min} min: 400 processes (max 1500), a process start takes 400 ms`;
  assert.equal(alarmAt(said(5)), after(300));
  assert.equal(alarmAt(said(12)), after(300));
  // Slow starts: at once, or after a while of quicker waiting; and the words of 2.0.2.
  for (const message of [said(1), said(4), 'new attempts wait: 1527 processes (max 1500)', undefined]) {
    assert.equal(alarmAt(message), after(62), message);
  }
});

test('a dead service: the headline once, with the time of the last answer', () => {
  const state = { ...poll(), okAt: NOW - 420_000 };
  const card = screen(state, NOW, t).verdict;
  const said = fill(t['verdict.dead'], { minutes: 7, time: clock(NOW - 420_000) });
  assert.equal(card.text, `${said} ${t['verdict.wasRunning.one'].replace('{count}', 1)}`);
  assert.ok(!card.text.includes(card.word), card.text);
});

test('"nothing to do" stands only under a green verdict', () => {
  assert.ok(screen(poll({ runs: [done] }), NOW, t).empty);
  assert.equal(screen(restarted(3, { runs: [done] }), NOW, t).empty, null);
  assert.equal(screen({ ...poll({ runs: [done] }), okAt: NOW - 420_000 }, NOW, t).empty, null);
});

test('a falling service stands in attention with its own words and no advice to restart', () => {
  const model = screen(restarted(3), NOW, t);
  const line = fill(t['problem.restartsRed.few'], { count: 3 });
  assert.equal(model.counts.attention, 1);
  assert.equal(model.groups[0].rows[0].task, t['row.restarts']);
  assert.equal(model.groups[0].rows[0].chip.label, t['state.stall']);
  assert.deepEqual(model.verdict.lines, [line]);
  assert.equal(model.verdict.button, null);
  assert.equal(model.verdict.help, null);
  assert.ok(view(level(restarted(3), NOW), t).tooltip.includes(line));
  assert.deepEqual(screen(restarted(5), NOW, t).verdict.lines, [fill(t['problem.restartsRed.many'], { count: 5 })]);
});

test('no "open" button when the attention group is empty', () => {
  const card = screen(restarted(1), NOW, t).verdict;
  assert.equal(card.level, 'attention');
  assert.equal(card.button, null);
});

test('a cut list: no empty screen and a line that says so', () => {
  const state = poll({ runs: [done] });
  state.list.truncated = true;
  const model = screen(state, NOW, t);
  assert.equal(model.empty, null);
  assert.equal(model.truncated, t['table.truncated']);
});

test('finished runs come from their own list, a run in both counts as finished', () => {
  const state = poll({ runs: [run('a-9', 'running')] });
  state.finished = { runs: [done] };
  const model = screen(state, NOW, t);
  assert.deepEqual([model.counts.running, model.counts.finished], [0, 1]);
  assert.ok(model.empty.last.includes('a-9'));
});

test('finished runs keep the order of the service: the 50 newest are shown', () => {
  const ended = (i) => run(`r${i}`, 'finished', { submitted_at: ago(100 + i), finished_at: ago(i), outcome: { kind: 'succeeded' } });
  const group = screen(poll({ runs: Array.from({ length: 51 }, (_, i) => ended(i)) }), NOW, t).groups[4];
  assert.deepEqual([group.rows[0].number, group.rows.at(-1).number, group.more], ['r0', 'r49', 1]);
});

test('the queue reads oldest first and counts the places of the machine', () => {
  const queued = (id, waits) => run(id, 'queued', { submitted_at: ago(waits), wait_reason: 'machine_slots' });
  const state = poll({ runs: [queued('new', 60), queued('old', 600)] });
  state.snapshot.slots.total = 6;
  const { rows } = screen(state, NOW, t).groups[3];
  assert.deepEqual(rows.map((r) => r.number), ['old', 'new']);
  assert.equal(rows[0].note, fill(t['wait.machine_slots.one'], { used: 1, total: 6 }));
});

test('a lost project: the row and the strip count from its last heartbeat', () => {
  const alerts = [{ kind: 'engine_heartbeat_missed', project: 'vids', since: ago(210) }];
  const engines = [engine({ state: 'missed', last_heartbeat_at: ago(300) })];
  const model = screen(poll({ alerts, engines }), NOW, t);
  const from = fill(t['time.since'], { time: clock(NOW - 300_000) });
  assert.equal(model.groups[0].rows[0].duration, `${from} · ${span(300_000, t)}`);
  assert.equal(model.projects[0].chip.label, fill(t['project.missed'], { minutes: 5 }));
});

test('a silent service: one group of the last known data, nothing of the machine, no cancel', () => {
  const runs = [
    run('a-1', 'running', { started_at: ago(900), deadline_at: ago(-900), cpu_percent: 18 }),
    run('a-2', 'queued', { wait_reason: 'machine_slots' }),
    done,
  ];
  const state = { ...poll({ runs, sessions: [{ session_id: 's-1', project: 'vids', status: 'working', updated_at: ago(60), last_seen: ago(60) }] }), okAt: NOW - 420_000 };
  const model = screen(state, NOW, t);
  assert.ok(model.lost && model.stale);
  assert.deepEqual(model.groups.map((g) => g.id), ['attention', 'last', 'sessions', 'finished']);
  assert.equal(model.groups[0].rows[0].task, t['row.service_silent']);
  assert.deepEqual([model.counts.all, model.counts.running, model.counts.queued, model.counts.sessions], [4, 1, 1, 0]);
  const last = model.groups[1].rows[0];
  assert.equal(last.chip.label, fill(t['state.was'], { state: t['state.running'] }));
  // Frozen at the last answer: it had run for 8 minutes then.
  assert.ok(last.duration.startsWith(span(480_000, t)), last.duration);
  assert.equal(last.cpu, t['cell.none']);
  assert.ok(model.machine.slice(0, 4).every((m) => m.value === t['cell.none']));
  assert.deepEqual(select(model.groups, 'queued', '', t).map((g) => [g.id, g.rows.length]), [['last', 1]]);
  assert.equal(model.verdict.button.action, 'check');
});

test('a closing service: the queue says it will not start, the machine strip since when', () => {
  const state = poll({ runs: [run('a-2', 'queued', { wait_reason: 'draining' })] });
  state.snapshot.daemon.state = 'draining';
  state.snapshot.runs = { running: 0, starting: 0, queued: 1, silent: 0 };
  state.drainingSince = NOW - 900_000;
  const model = screen(state, NOW, t);
  assert.equal(select(model.groups, 'all', '', t)[3].title, fill(t['group.queuedDraining'], { count: 1 }));
  assert.equal(model.machine.at(-1).value, fill(t['machine.closing'], { time: clock(NOW - 900_000) }));
  assert.equal(model.groups[3].rows[0].why, t['wait.draining'].replace(t['wait.prefix'], ''));
});

test('a closing that outlives every deadline says so', () => {
  const state = poll({ runs: [] });
  state.snapshot.daemon.state = 'draining';
  state.drainingSince = NOW - 62 * 60_000;
  const text = () => screen(state, NOW, t).verdict.text;
  const late = fill(t['verdict.drainingLate'], { time: span(62 * 60_000, t) });
  // The deadline of the task still going is not known: nothing is claimed.
  assert.notEqual(text(), late);
  state.tasks.set('vids\na-1', { deadline_at: ago(-60) });
  assert.notEqual(text(), late);
  state.tasks.set('vids\na-1', { deadline_at: ago(60) });
  assert.equal(text(), late);
});

test('a stuck queue offers no advice to restart', () => {
  const { verdict } = screen(poll({ alerts: [{ kind: 'queue_stuck', since: ago(90) }] }), NOW, t);
  assert.equal(verdict.level, 'stall');
  assert.equal(verdict.button, null);
  assert.equal(verdict.help, null);
});

test('the verdict says what became of the alarm command, and nothing without notified', () => {
  const lines = (notified) => {
    const alerts = [{ kind: 'engine_idle', project: 'vids', since: ago(600), notified }];
    return screen(poll({ alerts }), NOW, t).verdict.lines;
  };
  for (const [code, key] of [[undefined, 'alarm.started'], [0, 'alarm.sent'], [3, 'alarm.failed']]) {
    const line = fill(t[key], { time: clock(NOW), code });
    assert.equal(lines({ count: 1, last_at: ago(0), last_exit_code: code })[1], line);
  }
  assert.equal(lines(undefined).length, 1);
});

test('a closing with nothing left running says the service is about to go, with no "up to"', () => {
  const state = poll({ runs: [] });
  state.snapshot.daemon.state = 'draining';
  state.snapshot.runs = { running: 0, starting: 0, queued: 0, silent: 0 };
  state.drainingSince = NOW - 60_000;
  // A deadline left over from a run that has gone.
  state.tasks.set('vids\na-1', { deadline_at: ago(-1200) });
  const { text } = screen(state, NOW, t).verdict;
  assert.equal(text, fill(t['verdict.drainingEmpty'], { time: clock(NOW - 60_000) }));
});

test('the time of the panel is that of the last answer while the service is silent', () => {
  const state = { ...poll({ runs: [run('a-1', 'running', { started_at: ago(600) })] }), okAt: NOW - 420_000 };
  assert.equal(screen(state, NOW, t).at, NOW - 420_000);
  assert.equal(screen(poll(), NOW, t).at, NOW);
});

test('the keys of runs whose names hold spaces do not meet', () => {
  const runs = [run('c', 'queued', { project: 'a b' }), run('b c', 'queued', { project: 'a' })];
  const { records } = screen(poll({ runs }), NOW, t);
  assert.equal([...records.values()].filter((r) => r.type === 'run').length, 2);
});

test('a fresh get before the cancel: a run that started meanwhile is not removed from the queue', () => {
  const queued = run('a-2', 'queued');
  const started = run('a-2', 'running', { started_at: ago(1) });
  assert.deepEqual(recheck('queued', { ok: true, result: { run: queued } }, NOW, t), { go: true, run: queued });
  const moved = recheck('queued', { ok: true, result: { run: started } }, NOW, t);
  assert.equal(moved.go, undefined);
  assert.equal(moved.notice.title, t['cancel.changed.title']);
  assert.equal(moved.run, started);
  assert.equal(recheck('running', { ok: false, error: { code: 'not_found' } }, NOW, t).notice.title, t['cancel.changed.title']);
  assert.deepEqual(recheck('queued', { ok: false, error: { code: 'busy' } }, NOW, t), { error: { code: 'busy' } });
});

test('before the first project the empty screen says where tasks and sessions come from', () => {
  const { text } = screen(poll(), NOW, t).empty;
  assert.equal(text, t['empty.noProjects']);
  assert.ok(text.includes('ghorc submit') && text.includes('ghorc@ghorc-v2'));
});

test('the machine strip says how many tasks run and how many may at once', () => {
  const { value } = screen(poll(), NOW, t).machine[0];
  assert.equal(value, fill(t['machine.running'], { used: 1, total: 4 }));
  assert.match(value, /1.*4/);
});

test('a loaded machine: the wait and the alarm say why, with the numbers', () => {
  const load = { processes: 1427, max_processes: 1400, spawn_ms: 12, max_spawn_ms: 1000, pressure: true };
  const state = poll({
    runs: [run('a-2', 'queued', { wait_reason: 'machine_pressure' })],
    alerts: [{ kind: 'machine_pressure', since: ago(180) }],
  });
  state.snapshot.load = load;
  const shown = screen(state, NOW, t);
  const text = JSON.stringify(shown);
  for (const part of [t['wait.machine_pressure'].split('(')[0].replace(t['wait.prefix'], ''), '1427', '1400']) {
    assert.ok(text.includes(part), part);
  }
  assert.ok(!shown.verdict.button);
});

test('a wait for the processor shows the limit of its priority', () => {
  const load = {
    processes: 400, max_processes: 1500, spawn_ms: 12, max_spawn_ms: 1000, pressure: true,
    cpu_percent: 87, max_cpu_percent: 70, max_cpu_urgent_percent: 85,
  };
  for (const lang of ['en', 'ru']) {
    const words = JSON.parse(readFileSync(new URL(`../strings.${lang}.json`, import.meta.url), 'utf8'));
    for (const [priority, limit] of [[10, 85], [30, 85], [9, 70], [0, 70], [-10, 70]]) {
      const item = run('a-2', 'queued', { wait_reason: 'machine_pressure', priority });
      const { snapshot } = poll({ runs: [item] });
      snapshot.load = load;
      const why = waitReason(item, [item], snapshot, words);
      const start = fill(words['wait.machine_pressure'].split(';')[0], { cpu: 87, max_cpu: limit });
      assert.ok(why.startsWith(start), `${lang} ${priority}: ${why}`);
    }
  }
});

test('a machine that recovers after a slow start says so instead of the numbers', () => {
  const wait = (load) => {
    const state = poll({ runs: [run('a-2', 'queued', { wait_reason: 'machine_pressure' })] });
    state.snapshot.load = { processes: 400, max_processes: 1500, spawn_ms: 12, max_spawn_ms: 1000, pressure: true, ...load };
    return JSON.stringify(screen(state, NOW, t));
  };
  const recovering = t['wait.machine_recovering'].replace(t['wait.prefix'], '').replace('{spawn_ms}', 12);
  for (const load of [{}, { processes: 1424 }, { max_processes: 0 }]) {
    assert.ok(wait(load).includes(recovering), JSON.stringify(load));
  }
  assert.match(wait({ spawn_ms: 412 }), /412 /);
  // Slow now, too many processes (also within the 5 % below the limit), or nothing measured.
  for (const load of [{ spawn_ms: 1000 }, { processes: 1425 }, { processes: 1600 }, { spawn_ms: undefined }]) {
    assert.ok(!wait(load).includes(recovering), JSON.stringify(load));
  }
  // The processor and the kernel pools hold in the same way.
  const limits = { max_cpu_percent: 70, max_pool_mib: 14336 };
  assert.ok(wait({ ...limits, cpu_percent: 66, pool_mib: 13619 }).includes(recovering));
  for (const load of [{ cpu_percent: 67 }, { pool_mib: 13620 }]) {
    assert.ok(!wait({ ...limits, ...load }).includes(recovering), JSON.stringify(load));
  }
});

test('a session with a title is named by it in the row and in the panel', () => {
  const base = { cwd: 'D:/x/vids', updated_at: ago(60), last_seen: ago(60) };
  const sessions = [
    { ...base, session_id: 's-1', status: 'working', title: 'e984-implementer' },
    { ...base, session_id: 's-2', status: 'waiting_permission', title: 'lead-$&' },
    { ...base, session_id: 's-3', status: 'working' },
  ];
  const rows = screen(poll({ sessions }), NOW, t).groups.flatMap((g) => g.rows);
  const task = (id) => rows.find((r) => r.key === `session ${id}`).task;
  assert.equal(task('s-1'), 'e984-implementer');
  assert.equal(task('s-2'), t['session.waitsTask'].replace(t['session.task'], () => 'lead-$&'));
  assert.equal(task('s-3'), t['session.task']);
  assert.equal(sessionDetail(sessions[0], null, NOW, t).title, 'vids · e984-implementer');
  assert.equal(sessionDetail(sessions[2], null, NOW, t).title, `vids · ${t['session.task']}`);
});

test('the watch of a project is a line with every rule, its state and value', () => {
  const state = poll();
  state.snapshot.watch = {
    last_pass_at: ago(30),
    projects: [{
      project: 'vids',
      rules: [
        { id: 'lead_missing:vids', state: 'firing', value: 300 },
        { id: 'talk_missing:vids', state: 'ok' },
        { id: 'slo_queue:vids', state: 'pending', value: 9 },
      ],
    }],
  };
  const [line] = screen(state, NOW, t).projects;
  const rules = [
    `${t['watch.lead_missing']}: ${fill(t['watch.state.firing'], { value: span(300_000, t) })}`,
    `${t['watch.talk_missing']}: ${t['watch.state.ok']}`,
    `queue: ${fill(t['watch.state.pending'], { value: '9' })}`,
  ].join(' · ');
  assert.equal(line.note, fill(t['watch.line'], { rules }));
  assert.equal(line.chip.label, t['watch.chip']);
});

test('a waiting lease shows its class, its wait and what the wait raised it to', () => {
  const at = poll();
  const lease = (label, priority, rank, waits) => ({ key: label, class: 'heavy', label, priority, rank, requested_at: ago(waits) });
  at.snapshot.slots.heavy.waiting = [lease('cargo test', 0, 10, 3000), lease('cargo build', 20, 20, 60)];
  const item = screen(at, NOW, t).machine.find((i) => i.id === 'waiting');
  const first = fill(t['lease.aged'], { label: 'cargo test', class: t['class.K3'], time: span(3_000_000, t), rank: t['class.K2'] });
  const second = fill(t['lease.waiting'], { label: 'cargo build', class: t['class.K1'], time: span(60_000, t) });
  assert.equal(item.value, `${first}; ${second}`);
});

test('the class of a priority, and why a run waits for the reserve', () => {
  for (const [priority, name] of [[30, 'K0'], [29, 'K1'], [20, 'K1'], [10, 'K2'], [5, 'K3'], [0, 'K3'], [-1, 'K4'], [-10, 'K4']]) {
    assert.equal(classOf(priority, t), t[`class.${name}`], `${priority}`);
  }
  const model = screen(poll({ runs: [run('a-1', 'queued', { wait_reason: 'heavy_reserved', priority: 0 })] }), NOW, t);
  assert.equal(model.groups[3].rows[0].note, t['wait.heavy_reserved']);
});
