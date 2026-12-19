// Which transitions become toasts (window-plan.md W4, merged.md 5 and decision 13). No DOM and no
// plugin: `event` takes the events of the service, `tick` returns what to show now.
import { alarmLine, STALE_MS } from './level.js';
import { clock, fill, form, middle } from './tray.js';
import { plural, span } from './screen.js';

/** Events closer than this to the last toast are told together. A stall never waits. */
export const GROUP_MS = 10_000;
/**
 * A new stall waits for one more answer of the service: stalls raised together are then told together,
 * and the alarm command of a fresh alert, noted a moment after the alert, is known.
 */
export const SETTLE_MS = 1_500;
/** Without that answer (the service is gone) it is told this long after the first: two poll periods. */
const ALONE_MS = 4_000;
const SILENT_MINUTES = 10;
const NAME_MAX = 40;

/** The buttons of each kind of toast; every button but `hide` shows the window. */
export function actionTypes(t) {
  const button = (id, key) => ({ id, title: t[key] });
  const hide = button('hide', 'toast.hide');
  return [
    { id: 'stall', actions: [button('open', 'toast.open'), hide] },
    { id: 'dead', actions: [button('open', 'toast.openApp'), hide] },
    { id: 'open', actions: [button('open', 'toast.open')] },
    { id: 'waiting', actions: [button('open', 'toast.show')] },
  ];
}

const sessionName = (s) => s.project || String(s.cwd).split(/[\\/]/).filter(Boolean).pop() || s.session_id;
// An alert of the watch has an id of its own: two alerts of one project are two stalls.
const keyOf = (p) => p.id ?? `${p.kind} ${p.project}`;

/** No toast while the owner looks at the window. */
export async function deliver(toasts, window, send) {
  if (!toasts.length || ((await window.isVisible()) && (await window.isFocused()))) return;
  toasts.forEach(send);
}

export function createToaster(t) {
  const stalls = new Map(); // key -> {at, count, told, project, last: {problem, at} of the last answer}
  const silent = new Set();
  const waiting = new Set();
  let pending = [];
  let sentAt = -Infinity;
  let started = false;
  let dead = false;

  const name = (s) => middle(s ?? '', NAME_MAX);
  const add = (kind, title, lines, type, more = {}) =>
    pending.push({ kind, title, body: lines.filter(Boolean).join('\n'), actionTypeId: type, ...more });

  /** `run_finished` of a deadline or a hard limit. */
  function event(e) {
    if (e.kind !== 'run_finished') return;
    const values = { project: name(e.project) };
    if (e.outcome?.kind === 'timed_out') {
      add('run', t['toast.deadline.title'], [fill(t['toast.deadline.body'], values)], 'open');
    } else if (e.outcome?.kind === 'killed') {
      const memory = e.outcome.limit === 'memory';
      const ceiling = memory ? Math.round(e.outcome.ceiling / 1024) : e.outcome.ceiling;
      const body = fill(t[memory ? 'toast.limit.memory' : 'toast.limit.processes'], { ...values, ceiling });
      add('run', t['toast.limit.title'], [body], 'open');
    }
  }

  function stallLine(p) {
    const values = { ...p, project: name(p.project) };
    const key = p.kind === 'restarts' ? `problem.restartsRed.${form(t, p.count)}` : `toast.stall.${p.kind}`;
    return fill(t[key] ?? t['problem.other'], values);
  }

  function startup(red) {
    const [first] = red;
    const since = clock(first.raised ?? first.from);
    const key = first.project ? 'toast.startup.body' : 'toast.startup.noProject';
    // A service that keeps falling has no moment its alarm was raised at.
    const own = first.kind === 'restarts';
    const lines = [own ? stallLine(first) : fill(t[key], { project: name(first.project), time: since })];
    if (red.length > 1) lines.push(fill(t['tip.more'], { count: red.length - 1 }));
    add('stall', t['toast.startup.title'], lines, 'stall', { sound: 'Default' });
  }

  function tellNew(p) {
    const more = { sound: 'Default', fresh: true };
    add('stall', t['toast.stall.title'], [stallLine(p), alarmLine(p.notified, t)], 'stall', more);
  }

  /** The project answers: its heartbeat is neither missed nor stopped. A stall of no project always may go. */
  const goesOn = (project, seen, engines) =>
    !project ||
    (engines.some((e) => e.project === project && e.state === 'alive') &&
      !seen.problems.some((p) => p.kind === 'engine_heartbeat_missed' && p.project === project));

  /** Stalls of a fresh snapshot (`at`: when it was taken): new, repeated by the service, gone. */
  function watchStalls(seen, engines, at, now) {
    const red = seen.problems.filter((p) => p.red);
    const live = new Set();
    for (const known of stalls.values()) known.last = null;
    for (const p of red) {
      const key = keyOf(p);
      live.add(key);
      let known = stalls.get(key);
      if (!known) stalls.set(key, (known = { at, told: false, count: 0, project: p.project, own: p.id !== undefined }));
      const count = p.sent ?? 0;
      known.last = { problem: p, at };
      if (known.told && count > known.count && count > 1) {
        const values = { project: name(p.project), time: span(now - p.from, t) };
        const lines = [
          p.id === undefined ? fill(t[p.project ? 'toast.again.body' : 'toast.again.noProject'], values) : stallLine(p),
          alarmLine(p.notified, t, true),
        ];
        add('stall', t['toast.again.title'], lines, 'open');
      }
      known.count = count;
    }
    for (const [key, known] of stalls) {
      if (live.has(key) || seen.closing) continue;
      stalls.delete(key);
      // An alert of the watch is gone when the watch says so, engine or no engine; while another stall
      // of the project burns, work is not said to run.
      const free = known.own
        ? !red.some((p) => p.project === known.project)
        : goesOn(known.project, seen, engines);
      if (!known.told || key.startsWith('restarts ') || !free) continue;
      add('cleared', t['toast.cleared.title'], [fill(t['toast.cleared.body'], { time: clock(now) })], 'open');
    }
  }

  /**
   * A new stall ripens by the next answer or by time, whichever is first: the service may be gone after one.
   * One ripe stall takes every other new one with it.
   */
  function tellRipe(now) {
    const untold = [...stalls.values()].filter((k) => !k.told && k.last);
    if (!untold.some((k) => k.last.at - k.at >= SETTLE_MS || now - k.at >= ALONE_MS)) return;
    for (const known of untold) {
      known.told = true;
      tellNew(known.last.problem);
    }
  }

  function watchRuns(seen, quiet) {
    for (const p of seen.problems) {
      if (p.kind !== 'run_silent' || p.minutes < SILENT_MINUTES) continue;
      const key = `${p.project} ${p.run}`;
      if (silent.has(key)) continue;
      silent.add(key);
      if (quiet) continue;
      const body = fill(t['toast.silent.body'], { project: name(p.project), minutes: p.minutes });
      add('silent', t['toast.silent.title'], [body], 'open');
    }
  }

  function watchSessions(sessions, quiet, now) {
    const live = new Set();
    for (const s of sessions) {
      if (s.status !== 'waiting_permission') continue;
      live.add(s.session_id);
      if (waiting.has(s.session_id)) continue;
      waiting.add(s.session_id);
      if (quiet) continue;
      const project = name(sessionName(s));
      const minutes = Math.floor((now - Date.parse(s.updated_at)) / 60_000);
      const first = fill(t[minutes > 0 ? 'toast.waiting.since' : 'toast.waiting.body'], { project, minutes });
      add('waiting', t['toast.waiting.title'], [first, fill(t['toast.waiting.answer'], { project })], 'waiting');
    }
    for (const id of waiting) if (!live.has(id)) waiting.delete(id);
  }

  function summary(toasts) {
    const count = (kind) => toasts.filter((x) => x.kind === kind).length;
    // A new stall goes before a repeated one: its project must be named.
    const stalled = toasts.filter((x) => x.kind === 'stall').sort((a, b) => Boolean(b.fresh) - Boolean(a.fresh));
    const [first, ...more] = stalled;
    const rest = [
      count('silent') && plural(t, 'toast.sum.silent', count('silent')),
      count('waiting') && plural(t, 'toast.sum.waiting', count('waiting')),
      count('run') && fill(t['toast.sum.run'], { count: count('run') }),
      count('cleared') && fill(t['toast.sum.cleared'], { count: count('cleared') }),
    ].filter(Boolean).join(' ');
    // A stall is told in full, with its project and its alarm command; the others are counted.
    const lines = [first?.body, more.length && fill(t['toast.sum.stall'], { count: more.length }), rest];
    const title = fill(t[first ? 'toast.sum.stallTitle' : 'toast.sum.title'], { count: toasts.length });
    const out = { title, body: lines.filter(Boolean).join('\n'), actionTypeId: first ? 'stall' : 'open' };
    if (toasts.some((x) => x.sound)) out.sound = 'Default';
    return out;
  }

  /** `answer` is `level(state, now)`; returns `[]` or one toast. */
  function tick(state, answer, now) {
    if (answer.level === 'dead') {
      if (!dead) {
        const body = fill(t['toast.dead.body'], { minutes: Math.floor(answer.age / 60_000) });
        add('stall', t['toast.dead.title'], [body], 'dead', { sound: 'Default' });
      }
      dead = true;
    }
    const { seen } = answer;
    if (seen && answer.age < STALE_MS && answer.level !== 'updating') {
      dead = false;
      const quiet = !started;
      if (quiet) {
        const red = seen.problems.filter((p) => p.red);
        for (const p of red) stalls.set(keyOf(p), { at: state.okAt, told: true, count: p.sent ?? 0, project: p.project });
        if (red.length) startup(red);
        started = true;
      } else watchStalls(seen, state.snapshot.engines ?? [], state.okAt, now);
      watchRuns(seen, quiet);
      watchSessions(state.snapshot.sessions ?? [], quiet, now);
    }
    tellRipe(now);
    if (!pending.length) return [];
    if (now - sentAt < GROUP_MS && !pending.some((x) => x.kind === 'stall')) return [];
    const { kind, fresh, ...one } = pending[0];
    const out = pending.length > 1 ? summary(pending) : one;
    pending = [];
    sentAt = now;
    return [out];
  }

  return { event, tick };
}
