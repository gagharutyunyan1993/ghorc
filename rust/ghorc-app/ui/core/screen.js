// What the main screen shows, built from what the poller holds (merged.md 3, decisions 3-5). No DOM: the
// components only put these values into elements.
import { alarmLine, DEAD_MS, level } from './level.js';
import { runKey, stale } from './detail.js';
import { clock, clockSeconds, fill, form, problemKey } from './tray.js';

export const FILTERS = ['all', 'attention', 'running', 'sessions', 'queued', 'finished'];
const FINISHED_MS = 24 * 3_600_000;
const FINISHED_MAX = 50;
const MISSED_AMBER = 3;
const MISSED_RED = 4;

const time = (iso) => (iso ? Date.parse(iso) : NaN);
const mins = (ms) => Math.max(0, Math.floor(ms / 60_000));

/** `45 s`, `26 min`, `1 h 12 min` with the words of the table. */
export function span(ms, t) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return fill(t['time.s'], { s: seconds });
  const m = Math.floor(seconds / 60);
  if (m < 60) return fill(t['time.m'], { m });
  return fill(t['time.hm'], { h: Math.floor(m / 60), m: String(m % 60).padStart(2, '0') });
}

/** The plural of the table's language: the key `name.one`, `name.few` or `name.many`. */
export function plural(t, name, count, values = {}) {
  return fill(t[`${name}.${form(t, count)}`], { count, ...values });
}

export const sessionProject = (s) => s.project || String(s.cwd).split(/[\\/]/).filter(Boolean).pop() || '';
const gb = (mib, t) => String(Math.round((mib / 1024) * 10) / 10).replace('.', t['format.decimal']);

const state = (tone, icon, label) => ({ tone, icon, label });

const OUTCOMES = {
  succeeded: ['ok', 'check'],
  failed: ['bad', 'cross'],
  start_failed: ['bad', 'cross'],
  timed_out: ['bad', 'timer'],
  killed: ['bad', 'square'],
  interrupted: ['warn', 'bolt'],
  cancelled: ['gray', 'ban'],
  expired: ['gray', 'ban'],
};

/** The state of a run: sign, colour, word. */
export function chipOf(run, now, t) {
  if (run.state === 'queued') return state('gray', 'clock', t['state.queued']);
  if (run.state === 'finished') {
    const kind = run.outcome?.kind ?? 'failed';
    const [tone, icon] = OUTCOMES[kind] ?? OUTCOMES.failed;
    return state(tone, icon, t[`outcome.${kind}`] ?? t['outcome.failed']);
  }
  if (run.cancel_requested_at) return state('gray', 'ban', t['cancel.pending']);
  if (run.silent) return state('warn', 'warn', fill(t['state.silent'], { time: span(now - time(run.silent_since), t) }));
  return run.state === 'starting'
    ? state('blue', 'pie', t['state.starting'])
    : state('blue', 'play', t['state.running']);
}

export function sessionChip(s, t) {
  if (s.status === 'waiting_permission') return state('warn', 'question', t['state.waiting']);
  if (s.status === 'error') return state('bad', 'cross', t['state.sessionError']);
  if (s.status === 'lost') return state('gray', 'ring', t['state.lost']);
  return state('blue', 'dot', t['state.session']);
}

/** The memory of the tree now; of a finished run, its peak. */
function memory(run, t) {
  const limit = run.limits?.memory_mib;
  const used = run.state === 'finished' ? run.peak_memory_mib : run.memory_mib;
  if (used === undefined || !limit) return t['cell.none'];
  return fill(t['cell.memory'], { used: gb(used, t), limit: gb(limit, t) });
}

/** Down to 5 % below a limit the figure may still be what holds (the service lets go only there). */
const below = (value, max) => !max || (value ?? 0) < max - Math.floor(max / 20);

/** The wait is only for the quick starts that end it: the last one is quick and the rest is low. */
function recovering(load, maxCpu) {
  if (!load?.pressure || !(load.spawn_ms < load.max_spawn_ms)) return false;
  return below(load.processes, load.max_processes)
    && below(load.cpu_percent, maxCpu)
    && below(load.pool_mib, load.max_pool_mib);
}

/** Why a queued run waits, with the numbers the snapshot has. */
export function waitReason(run, runs, snapshot, t) {
  const { slots, load } = snapshot;
  const holder = slots.heavy.holders[0];
  // Priority 10 (K2) and above waits for the processor only from the higher limit.
  const maxCpu = (run.priority >= 10 && load?.max_cpu_urgent_percent) || load?.max_cpu_percent;
  const values = {
    project: run.project,
    count: runs.filter((r) => r.project === run.project && (r.state === 'running' || r.state === 'starting')).length,
    used: slots.used,
    total: slots.total,
    cpu: load?.cpu_percent ?? '?',
    max_cpu: maxCpu ?? '?',
    pool: load?.pool_mib === undefined ? '?' : gb(load.pool_mib, t),
    max_pool: load?.max_pool_mib === undefined ? '?' : gb(load.max_pool_mib, t),
    processes: load?.processes ?? '?',
    max_processes: load?.max_processes ?? '?',
    spawn_ms: load?.spawn_ms ?? '?',
    max_spawn_ms: load?.max_spawn_ms ?? '?',
    holder: holder?.run_id ? `${holder.project} · ${holder.run_id}` : holder?.label,
  };
  if (run.wait_reason === 'heavy_slot' && !holder) return t['wait.heavy_free'];
  if (run.wait_reason === 'machine_slots') return plural(t, 'wait.machine_slots', slots.used, values);
  if (run.wait_reason === 'machine_pressure' && recovering(load, maxCpu)) return fill(t['wait.machine_recovering'], values);
  const template = t[`wait.${run.wait_reason}`];
  return template ? fill(template, values) : null;
}

function runRow(run, now, t, why) {
  const row = {
    key: runKey(run),
    project: run.project,
    task: run.task || run.run_id,
    number: run.run_id,
    cpu: run.cpu_percent === undefined ? t['cell.none'] : fill(t['machine.percent'], { value: run.cpu_percent }),
    memory: memory(run, t),
    silent: t['cell.none'],
    note: null,
    chip: chipOf(run, now, t),
  };
  if (run.state === 'queued') {
    row.waits = span(now - time(run.submitted_at), t);
    row.duration = fill(t['time.waits'], { time: row.waits });
    row.note = why;
    row.why = why?.replace(t['wait.prefix'], '');
    return row;
  }
  if (run.state === 'finished') {
    const end = time(run.finished_at);
    const start = time(run.started_at);
    row.duration = fill(t['time.finishedAt'], { time: clock(end) });
    if (start) row.duration = `${span(end - start, t)} · ${row.duration}`;
    return row;
  }
  const started = time(run.started_at);
  const left = time(run.deadline_at) - now;
  row.duration = started ? span(now - started, t) : span(now - time(run.submitted_at), t);
  if (started && left > 0) row.duration = fill(t['time.left'], { run: row.duration, left: span(left, t) });
  if (run.silent) row.silent = span(now - time(run.silent_since), t);
  return row;
}

function sessionRow(s, now, t) {
  const waiting = s.status === 'waiting_permission';
  const since = now - time(s.updated_at);
  const task = waiting ? t['session.waitsTask'] : t['session.task'];
  const row = {
    key: `session ${s.session_id}`,
    project: sessionProject(s),
    // The name of the session stands where «Claude session» would.
    task: s.title ? task.replace(t['session.task'], () => s.title) : task,
    number: s.session_id.slice(0, 8),
    duration: waiting ? fill(t['time.waits'], { time: span(since, t) }) : t['cell.none'],
    cpu: t['cell.none'],
    memory: t['cell.none'],
    silent: fill(t['time.ago'], { time: span(now - time(s.last_seen), t) }),
    note: null,
  };
  row.chip = sessionChip(s, t);
  return row;
}

/** A red row of the attention group that is not a run: a project or the service stands still. */
function stallRow(p, now, t) {
  return {
    key: `alert ${p.id ?? `${p.kind} ${p.project ?? ''}`}`,
    chip: state('stop', 'stop', t['state.stall']),
    project: p.project || t['cell.none'],
    task: [t[`row.${p.kind}`] ?? t['row.other'], p.project ? p.subject : ''].filter(Boolean).join(' · '),
    number: t['cell.none'],
    duration: p.from ? `${fill(t['time.since'], { time: clock(p.from) })} · ${span(now - p.from, t)}` : t['cell.none'],
    cpu: t['cell.none'],
    memory: t['cell.none'],
    silent: t['cell.none'],
    note: p.acked ? fill(t['row.acked'], { by: p.acked.by }) : null,
  };
}

function groups(snapshot, runs, seen, now, t) {
  const sessions = (snapshot.sessions ?? []).filter((s) => s.status !== 'ended');
  const attention = seen.problems.filter((p) => p.red).map((p) => stallRow(p, now, t));
  const running = [];
  const queued = [];
  const finished = [];
  for (const run of runs) {
    if (run.state === 'queued') queued.push(run);
    else if (run.state === 'finished') {
      if (now - time(run.finished_at) <= FINISHED_MS) finished.push(runRow(run, now, t));
    } else if (run.silent) attention.push(runRow(run, now, t));
    else running.push(runRow(run, now, t));
  }
  const closing = snapshot.daemon.state === 'draining';
  const quiet = [];
  for (const s of sessions) {
    (s.status === 'waiting_permission' ? attention : quiet).push(sessionRow(s, now, t));
  }
  const more = Math.max(0, finished.length - FINISHED_MAX);
  return [
    { id: 'attention', rows: attention },
    { id: 'running', rows: running },
    { id: 'sessions', rows: quiet },
    // `list` gives the newest first; the queue reads from the one that waits longest.
    {
      id: 'queued',
      key: closing ? 'queuedDraining' : 'queued',
      rows: queued
        .sort((a, b) => time(a.submitted_at) - time(b.submitted_at))
        .map((run) => runRow(run, now, t, waitReason(run, runs, snapshot, t))),
    },
    { id: 'finished', rows: finished.slice(0, FINISHED_MAX), more },
  ];
}

/**
 * The service does not answer: what was going is kept in one group of the last known data, each row
 * with what it was (artboard Unavailable). Sessions are not known any more.
 */
function lostGroups(all, answer, t) {
  const [attention, running, , queued, finished] = all;
  const was = (kind) => (row) => ({
    ...row,
    was: kind,
    chip: { ...row.chip, label: fill(t['state.was'], { state: row.chip.label }) },
    cpu: t['cell.none'],
    memory: t['cell.none'],
    silent: t['cell.none'],
  });
  const last = [
    ...attention.rows.filter((r) => r.key.startsWith('run\n')).map(was('running')),
    ...running.rows.map(was('running')),
    ...queued.rows.map(was('queued')),
  ];
  const service = answer.level === 'dead'
    ? [stallRow({ kind: 'service_silent', project: '', from: answer.okAt }, answer.okAt + answer.age, t)]
    : [];
  const closing = answer.seen.closing ? t['group.lastClosing'] : '';
  return [
    { id: 'attention', rows: service },
    { id: 'last', rows: last, values: { time: clock(answer.okAt), closing } },
    { id: 'sessions', rows: [] },
    finished,
  ];
}

/** The number each filter shows; a row of the last known data counts as what it was. */
function countsOf(all) {
  const counts = { all: all.reduce((sum, g) => sum + g.rows.length, 0) };
  for (const id of FILTERS.slice(1)) {
    counts[id] = all.reduce((sum, g) => sum + (g.id === id ? g.rows.length : g.rows.filter((r) => r.was === id).length), 0);
  }
  return counts;
}

/** Rows of `groups` that pass the filter and the search; the titles carry the number shown. */
export function select(all, filter, search, t) {
  const needle = search.trim().toLowerCase();
  const matches = (row) =>
    !needle || [row.project, row.task, row.number].some((v) => v.toLowerCase().includes(needle));
  const split = filter === 'running' || filter === 'queued';
  return all
    .filter((g) => filter === 'all' || g.id === filter || (g.id === 'last' && split))
    .map((g) => {
      const rows = g.rows.filter((r) => matches(r) && (g.id !== 'last' || filter === 'all' || r.was === filter));
      const title = fill(t[`group.${g.key ?? g.id}`], { count: rows.length, ...g.values });
      const more = g.more && !needle ? fill(t['group.more'], { count: g.more }) : null;
      return { id: g.id, title, rows, more };
    })
    .filter((g) => filter !== 'all' || !needle || g.rows.length);
}

/** The class of a priority (engine-guide §3), in words; a value between two belongs to the lower one. */
export function classOf(priority, t) {
  const name = priority >= 30 ? 'K0' : priority >= 20 ? 'K1' : priority >= 10 ? 'K2' : priority >= 0 ? 'K3' : 'K4';
  return t[`class.${name}`];
}

/** A waiting lease: its class, how long it waits and, when the wait raised it, what it ranks as. */
function leaseText(lease, now, t) {
  const values = {
    label: lease.label,
    class: classOf(lease.priority, t),
    time: span(now - time(lease.requested_at), t),
    rank: classOf(lease.rank, t),
  };
  return fill(t[lease.rank > lease.priority ? 'lease.aged' : 'lease.waiting'], values);
}

function machine(snapshot, since, now, t) {
  const { slots, daemon, machine: m } = snapshot;
  const heavy = slots.heavy.holders.map((h) => (h.run_id ? `${h.project} · ${h.run_id}` : h.label));
  const items = [
    { id: 'slots', label: t['machine.slots'], short: t['machine.slotsShort'], value: fill(t['machine.running'], { used: slots.used, total: slots.total }) },
    { id: 'heavy', label: t['machine.heavy'], value: heavy.join(', ') || t['machine.noHeavy'] },
  ];
  const waiting = slots.heavy.waiting ?? [];
  if (waiting.length) {
    items.push({ id: 'waiting', label: t['machine.waiting'], value: waiting.map((l) => leaseText(l, now, t)).join('; ') });
  }
  if (m) {
    items.push(
      { id: 'cpu', label: t['machine.cpu'], value: fill(t['machine.percent'], { value: m.cpu_percent }) },
      {
        id: 'memory',
        label: t['machine.memory'],
        short: t['machine.memoryShort'],
        value: fill(t['machine.free'], {
          free: Math.round((m.memory_total_mib - m.memory_used_mib) / 1024),
          total: Math.round(m.memory_total_mib / 1024),
        }),
      },
    );
  }
  const started = { time: clock(time(daemon.started_at)), count: daemon.restarts_24h };
  const closing = daemon.state === 'draining';
  items.push({
    id: 'service',
    label: t['machine.service'],
    value: closing
      ? fill(t['machine.closing'], { time: clock(since ?? started) })
      : fill(t['machine.serviceValue'], started),
    shortValue: closing ? null : fill(t['machine.serviceShort'], started),
    warn: closing || daemon.restarts_24h > 0,
  });
  return items;
}

/** Nothing of the machine is known while the service is silent. */
function lostMachine(answer, t) {
  const gone = (id) => ({ id, label: t[`machine.${id}`], short: t[`machine.${id}Short`], value: t['cell.none'] });
  return [
    ...['slots', 'heavy', 'cpu', 'memory'].map(gone),
    { id: 'service', label: t['machine.service'], value: fill(t['machine.silent'], { time: clock(answer.okAt) }), warn: true },
  ];
}

/** One rule of the watch in words: what it is about, how it stands and its value. */
function ruleText(rule, project, t) {
  const kind = String(rule.id).split(':')[0];
  const subject = String(rule.id).slice(kind.length + project.length + 2);
  const name = kind.startsWith('slo_') ? kind.slice(4) : (t[`watch.${kind}`] ?? kind);
  const number = rule.value === undefined || rule.value === null ? null : rule.value;
  const value = number === null ? '' : kind.startsWith('slo_') ? String(number) : span(number * 1000, t);
  const how = fill(t[`watch.state.${rule.state}`] ?? rule.state, { value });
  return `${[name, subject].filter(Boolean).join(' ')}: ${how.trim()}`;
}

/** The engines' lines with the watch of each project (`status.watch`); a watched project with no engine gets its own. */
function watched(lines, snapshot, t) {
  for (const p of snapshot.watch?.projects ?? []) {
    let line = lines.find((l) => l.project === p.project);
    if (!line) lines.push((line = { project: p.project, text: '', chip: null, note: null }));
    const rules = p.rules.map((r) => ruleText(r, p.project, t)).join(' · ');
    line.note = [line.note, fill(t['watch.line'], { rules })].filter(Boolean).join(' ');
    if (!line.chip && p.rules.some((r) => r.state === 'firing')) line.chip = state('bad', 'stop', t['watch.chip']);
  }
  return lines;
}

function projects(snapshot, runs, seen, now, t) {
  const draining = snapshot.daemon.state === 'draining';
  return (snapshot.engines ?? []).map((e) => {
    const silent = now - time(e.last_heartbeat_at);
    const running = runs ? runs.filter((r) => r.project === e.project && (r.state === 'running' || r.state === 'starting')).length : e.running;
    const line = { project: e.project, text: '', chip: null, note: null };
    if (e.state === 'stopping') {
      line.chip = state('gray', 'pause', fill(t['project.stopped'], { time: clock(time(e.last_heartbeat_at)) }));
      line.note = fill(t['project.stoppedNote'], { project: e.project });
      return line;
    }
    if (e.state === 'missed') {
      const minutes = mins(silent);
      const text = fill(t['project.missed'], { minutes });
      if (minutes >= MISSED_AMBER) line.chip = minutes >= MISSED_RED ? state('bad', 'stop', text) : state('warn', 'warn', text);
      else line.text = text;
    } else {
      line.text = [
        fill(t['project.seen'], { time: span(silent, t) }),
        fill(t['project.ready'], { count: e.ready }),
        plural(t, 'project.running', running || 1, { count: running }),
      ].join(' · ');
      const idle = seen.problems.find((p) => p.kind === 'engine_idle' && p.project === e.project);
      if (idle) line.chip = state('bad', 'stop', fill(t['project.idle'], { minutes: idle.minutes }));
    }
    if (draining) line.note = t['project.draining'];
    return line;
  });
}

function sentence(seen, groupsAll, t) {
  const [first] = seen.problems;
  const waiting = seen.waiting.length;
  if (first) {
    const run = first.kind.startsWith('run_');
    const text = run
      ? fill(t[`verdict.${first.kind}`], first)
      : fill(t[`problem.${first.kind}`] ?? t['problem.other'], first);
    const rest = seen.problems.length - 1;
    const parts = [text];
    if (waiting) parts.push(plural(t, 'verdict.alsoWaiting', waiting));
    else if (rest) parts.push(fill(t['tip.more'], { count: rest }));
    return parts.join(' ');
  }
  if (waiting) return plural(t, 'verdict.waiting', waiting);
  const { running, queued } = seen.counts;
  if (running || queued) return fill(t['verdict.busy'], { running, queued });
  const stopped = groupsAll.stopped.map((p) => fill(t['verdict.stoppedProject'], p));
  return [t['verdict.idle'], ...stopped].join(' ');
}

const VERDICTS = {
  ok: ['ok', 'check'],
  attention: ['warn', 'warn'],
  stall: ['stop', 'stop'],
  dead: ['stop', 'stop'],
  draining: ['warn', 'pause'],
  unreachable: ['gray', 'diamond'],
  updating: ['gray', 'diamond'],
  starting: ['gray', 'diamond'],
};

/** What the service was doing when it was last heard. */
function wasGoing(seen, t) {
  const { running } = seen.counts;
  if (seen.closing) return plural(t, 'verdict.wasClosing', running);
  return running ? plural(t, 'verdict.wasRunning', running) : t['verdict.wasIdle'];
}

function verdict(answer, stopped, attention, now, t) {
  const { level: name, seen, age } = answer;
  const [tone, icon] = VERDICTS[name];
  const word = t[`verdict.word.${name}`];
  const card = { tone, icon, word, text: '', lines: [], right: clock(now), button: null, help: null, level: name };
  if (answer.dots) card.text = fill(t['tip.stale'], { seconds: Math.floor(age / 1000) });
  if (name === 'unreachable') {
    // A service that was closing has left as planned: no red will follow.
    const key = seen?.closing ? 'verdict.unreachableClosed' : 'verdict.unreachable';
    card.text = fill(t[key], { seconds: Math.floor(age / 1000) });
    card.button = { action: 'check', label: t['verdict.check'] };
  } else if (name === 'dead') {
    const key = answer.okAt === null ? 'verdict.deadNever' : 'verdict.dead';
    card.text = [fill(t[key], { minutes: mins(age), time: clock(answer.okAt) }), seen ? wasGoing(seen, t) : ''].join(' ').trim();
    card.right = answer.okAt === null ? '' : fill(t['time.since'], { time: clock(answer.okAt + DEAD_MS) });
    card.lines = [t['verdict.deadNote'], t['verdict.deadHelp']];
    card.button = { action: 'check', label: t['verdict.check'] };
  } else if (name === 'updating') card.text = t['verdict.updating'];
  else if (name === 'draining') {
    const { since, left, late } = seen.closing;
    const values = { time: since === null ? clock(now) : clock(since), running: seen.counts.running, left };
    card.text = fill(t[left === null ? 'verdict.draining' : 'verdict.drainingLeft'], values);
    // Nothing left to wait for: no "up to", the service is about to go.
    if (!values.running) card.text = fill(t['verdict.drainingEmpty'], values);
    else if (late && since !== null) card.text = fill(t['verdict.drainingLate'], { time: span(now - since, t) });
  } else if (name === 'stall') {
    const [first] = seen.problems;
    card.lines.push(
      first.kind === 'engine_idle'
        ? fill(t['verdict.stallIdle'], { ...first, time: clock(first.from) })
        : fill(t[problemKey(first, t)] ?? t['problem.other'], first),
    );
    const alarm = alarmLine(first.notified, t);
    if (alarm) card.lines.push(alarm);
    if (first.raised) card.right = fill(t['verdict.alarmSince'], { time: clock(first.raised) });
    // The design has no advice for a service that keeps falling, a queue that is stuck or a loaded machine.
    if (!['restarts', 'queue_stuck', 'machine_pressure'].includes(first.kind)) {
      card.button = { action: 'help', label: t['verdict.help'] };
      // An alert of the watch is not a stopped program: it is looked at and acked.
      const own = first.id === 'watch_stale' ? null : first.id;
      const key = own
        ? (first.kind === 'alarm_undelivered' ? 'verdict.helpUndelivered' : 'verdict.helpWatch')
        : first.project ? 'verdict.helpProject' : 'verdict.helpService';
      card.help = fill(t[key], first);
    }
  } else if (seen) {
    card.text = [sentence(seen, { stopped }, t), card.text].filter(Boolean).join(' ');
    if (name === 'attention' && attention) card.button = { action: 'open', label: t['verdict.open'] };
  }
  return card;
}

/** The active runs and the finished ones are asked for apart; a run that ended in between is in both. */
function listed(poll) {
  if (!poll.list) return null;
  const all = [...poll.list.runs, ...(poll.finished?.runs ?? [])];
  return [...new Map(all.map((r) => [`${r.project}\n${r.run_id}`, r])).values()];
}

/** The projects in one line, for the narrow window. */
function projectsShort(snapshot, t) {
  const engines = snapshot.engines ?? [];
  if (!engines.length) return '';
  const names = (list) => list.map((e) => e.project).join(', ');
  const away = engines.filter((e) => e.state !== 'alive');
  return away.length
    ? fill(t['projects.away'], { names: names(away) })
    : fill(t['projects.alive'], { names: names(engines) });
}

/** What a row stands for, by its key: the panel and the menu read it. */
function records(snapshot, runs) {
  const map = new Map(runs.map((r) => [runKey(r), { type: 'run', value: r }]));
  for (const s of snapshot?.sessions ?? []) map.set(`session ${s.session_id}`, { type: 'session', value: s });
  return map;
}

/** The whole model of the screen; `null` fields mean "not known yet". */
export function screen(poll, now, t) {
  const answer = level(poll, now);
  const { snapshot } = poll;
  const lost = (answer.level === 'unreachable' || answer.level === 'dead') && Boolean(snapshot);
  // The last known data is shown as it was at the last answer, not as if it went on.
  const at = lost ? answer.okAt : now;
  const runs = listed(poll);
  const stopped = (snapshot?.engines ?? [])
    .filter((e) => e.state === 'stopping')
    .map((e) => ({ project: e.project, time: clock(time(e.last_heartbeat_at)) }));
  const seen = answer.seen;
  const all = snapshot ? groups(snapshot, runs ?? [], seen, at, t) : null;
  const model = {
    verdict: verdict(answer, stopped, all?.[0].rows.length ?? 0, now, t),
    lost,
    projectsShort: snapshot && !lost ? projectsShort(snapshot, t) : '',
    machine: null,
    groups: null,
    counts: null,
    projects: [],
    empty: null,
    truncated: poll.list?.truncated ? t['table.truncated'] : null,
    updated: poll.okAt === null ? null : fill(t['footer.updated'], { time: span(now - poll.okAt, t) }),
    stale: stale(answer),
    records: records(snapshot, runs ?? []),
    runs: runs ?? [],
    /** The time the data is shown at: the last answer while the service is silent. */
    at,
  };
  if (!snapshot) return model;
  model.machine = lost ? lostMachine(answer, t) : machine(snapshot, poll.drainingSince, at, t);
  model.projects = watched(projects(snapshot, runs, seen, at, t), snapshot, t);
  if (lost) {
    model.projects = (snapshot.engines ?? []).map((e) => ({
      project: e.project, text: fill(t['project.wasSeen'], { time: clock(time(e.last_heartbeat_at)) }), chip: null, note: null,
    }));
    model.updated = fill(t['footer.lost'], { time: clockSeconds(answer.okAt) });
    model.truncated = null;
  }
  model.groups = lost ? lostGroups(all, answer, t) : all;
  model.counts = countsOf(model.groups);
  const active = model.counts.all - model.counts.finished;
  // "Nothing to do" only under a green verdict, and only when the list holds every active run.
  if (answer.level === 'ok' && runs && !active && !poll.list.truncated) {
    const last = runs
      .filter((r) => r.state === 'finished')
      .sort((a, b) => time(b.finished_at) - time(a.finished_at))[0];
    model.empty = {
      title: t['empty.title'],
      text: stopped.length
        ? stopped.map((p) => fill(t['empty.stopped'], p)).join(' ')
        : (snapshot.engines?.length ? t['empty.nothing'] : t['empty.noProjects']),
      last: last
        ? fill(t['empty.last'], { project: last.project, run: last.run_id, time: clock(time(last.finished_at)) })
        : null,
    };
  }
  return model;
}
