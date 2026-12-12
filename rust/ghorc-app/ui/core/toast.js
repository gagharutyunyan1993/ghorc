// Which transitions become toasts (window-plan.md W4, merged.md 5 and decision 13). No DOM and no
// plugin: `event` takes the events of the service, `tick` returns what to show now.
import { STALE_MS } from './level.js';
import { clock, fill, middle } from './tray.js';
import { plural, span } from './screen.js';

/** Events closer than this to the last toast are told together. A stall never waits. */
export const GROUP_MS = 10_000;
/**
 * A new stall waits for one more answer of the service: stalls raised together are then told together,
 * and the alarm command of a fresh alert, noted a moment after the alert, is known.
 */
export const SETTLE_MS = 1_500;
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
const keyOf = (p) => `${p.kind} ${p.project}`;

/** No toast while the owner looks at the window. */
export async function deliver(toasts, window, send) {
  if (!toasts.length || ((await window.isVisible()) && (await window.isFocused()))) return;
  toasts.forEach(send);
}

export function createToaster(t) {
  const stalls = new Map(); // key -> {at, count, told, project}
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
    const key = p.kind === 'restarts' ? `problem.restartsRed.${new Intl.PluralRules('ru').select(p.count)}` : `toast.stall.${p.kind}`;
    return fill(t[key] ?? t['problem.other'], values);
  }

  function sentLine(p) {
    if (p.kind === 'restarts') return null;
    return p.at ? fill(t['toast.stall.sent'], { time: clock(Date.parse(p.at)) }) : t['toast.stall.noCommand'];
  }

  function startup(red) {
    const [first] = red;
    const since = clock(first.raised ?? first.from);
    const key = first.project ? 'toast.startup.body' : 'toast.startup.noProject';
    const lines = [fill(t[key], { project: name(first.project), time: since })];
    if (red.length > 1) lines.push(fill(t['tip.more'], { count: red.length - 1 }));
    add('stall', t['toast.startup.title'], lines, 'stall', { sound: 'Default' });
  }

  function tellNew(p) {
    add('stall', t['toast.stall.title'], [stallLine(p), sentLine(p)], 'stall', { sound: 'Default' });
  }

  /** Stalls of a fresh snapshot (`at`: when it was taken): new, repeated by the service, gone. */
  function watchStalls(seen, at, now) {
    const red = seen.problems.filter((p) => p.red);
    const live = new Set();
    const untold = [];
    for (const p of red) {
      const key = keyOf(p);
      live.add(key);
      let known = stalls.get(key);
      if (!known) stalls.set(key, (known = { at, told: false, count: 0, project: p.project }));
      const count = p.sent ?? 0;
      if (!known.told) untold.push([p, known]);
      else if (count > known.count && count > 1) {
        const values = { project: name(p.project), time: span(now - p.from, t) };
        const lines = [
          fill(t[p.project ? 'toast.again.body' : 'toast.again.noProject'], values),
          plural(t, 'toast.again.sent', count),
        ];
        add('stall', t['toast.again.title'], lines, 'open');
      }
      known.count = count;
    }
    // One ripe stall takes every other new one with it.
    if (untold.some(([, known]) => at - known.at >= SETTLE_MS)) {
      for (const [p, known] of untold) {
        known.told = true;
        tellNew(p);
      }
    }
    for (const [key, known] of stalls) {
      if (live.has(key) || seen.closing) continue;
      stalls.delete(key);
      if (!known.told || key.startsWith('restarts ')) continue;
      const project = name(known.project);
      const lines = [fill(t['toast.cleared.body'], { time: clock(now) })];
      if (project) lines.unshift(fill(t['toast.project'], { project }));
      add('cleared', t['toast.cleared.title'], lines, 'open');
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
    const stalled = count('stall');
    const lines = [
      ['toast.sum.silent', count('silent')],
      ['toast.sum.waiting', count('waiting')],
      ['toast.sum.run', count('run')],
      ['toast.sum.cleared', count('cleared')],
    ].filter(([, n]) => n).map(([key, n]) => fill(t[key], { count: n }));
    if (stalled) lines.unshift(fill(t['toast.sum.stall'], { count: stalled }));
    const title = fill(t[stalled ? 'toast.sum.stallTitle' : 'toast.sum.title'], { count: toasts.length });
    const out = { title, body: lines.join(' '), actionTypeId: stalled ? 'stall' : 'open' };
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
      } else watchStalls(seen, state.okAt, now);
      watchRuns(seen, quiet);
      watchSessions(state.snapshot.sessions ?? [], quiet, now);
    }
    if (!pending.length) return [];
    if (now - sentAt < GROUP_MS && !pending.some((x) => x.kind === 'stall')) return [];
    const { kind, ...one } = pending[0];
    const out = pending.length > 1 ? summary(pending) : one;
    pending = [];
    sentAt = now;
    return [out];
  }

  return { event, tick };
}
