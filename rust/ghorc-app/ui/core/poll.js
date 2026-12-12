// The polling of the service (window-plan.md, section 2): `status` every second while the window is
// visible and every two while hidden, `events` with a cursor every two, `list` only while visible. No DOM; time and `rpc` come from outside.
import { runKey } from './level.js';

export const TICK_MS = 1_000;
/** A longer gap between two ticks is the machine asleep, not the service silent. */
const ASLEEP_MS = 10_000;
/** Finished runs keep their deadlines: they must not count as work still going. */
const ACTIVE = ['queued', 'starting', 'running'];

export function createPoller({ rpc, now, isVisible, onChange = () => {}, onEvent = () => {} }) {
  const state = {
    snapshot: null,
    okAt: null,
    startedAt: now(),
    mismatchAt: null,
    drainingSince: null,
    tasks: new Map(),
    list: null,
    finished: null,
  };
  let cursor = null;
  let ticked = null;
  let count = 0;
  // Set when the names of the tasks were thrown away: a hidden window asks for them once.
  let unnamed = false;
  const busy = new Set();

  async function call(method, params) {
    try {
      const frame = await rpc(method, params);
      if (frame?.ok) return { result: frame.result };
      return { code: frame?.error?.code ?? 'lost', details: frame?.error?.details };
    } catch (e) {
      return { code: e?.code ?? 'lost' };
    }
  }

  function note(project, run, fields) {
    const key = runKey(project, run);
    state.tasks.set(key, { ...state.tasks.get(key), ...fields });
  }

  function apply(event) {
    switch (event.kind) {
      case 'run_queued':
        note(event.project, event.run_id, { task: event.task });
        break;
      case 'run_started':
        note(event.project, event.run_id, { deadline_at: event.deadline_at });
        break;
      case 'run_silent':
        note(event.project, event.run_id, { silent_since: event.silent_since });
        break;
      case 'run_finished':
        state.tasks.delete(runKey(event.project, event.run_id));
        break;
      case 'daemon_state':
        if (event.state === 'draining') state.drainingSince = Date.parse(event.at);
        break;
    }
  }

  async function status() {
    const { result, code } = await call('status', {});
    if (code === 'version_mismatch') state.mismatchAt = now();
    if (!result) return;
    state.snapshot = result;
    state.okAt = now();
    state.mismatchAt = null;
    if (result.daemon.state !== 'draining') state.drainingSince = null;
    else state.drainingSince ??= now();
    if (cursor?.epoch !== result.epoch) {
      // Another database: the numbers of the old one mean nothing.
      unnamed = cursor !== null;
      cursor = { after: result.latest_seq, epoch: result.epoch };
      state.tasks.clear();
    }
  }

  async function events() {
    if (!cursor) return;
    const { result, code, details } = await call('events', { after: cursor.after, epoch: cursor.epoch });
    if (code === 'cursor_expired') {
      // The events in the gap are lost, a `run_finished` among them: start the tasks over.
      cursor = { after: details.latest_seq, epoch: details.epoch };
      state.tasks.clear();
      unnamed = true;
    }
    if (!result) return;
    for (const event of result.events) {
      apply(event);
      onEvent(event);
    }
    cursor = { after: result.events.at(-1)?.seq ?? cursor.after, epoch: result.epoch };
  }

  // A hidden window is asked about every ten seconds only: each question is a call into Rust.
  let visible = false;

  async function list() {
    if (visible || (count - 1) % 10 === 0) visible = await isVisible();
    if (!visible && !unnamed) return;
    const { result } = await call('list', { states: ACTIVE });
    if (!result) return;
    unnamed = false;
    state.list = result;
    for (const run of result.runs) {
      note(run.project, run.run_id, {
        task: run.task,
        deadline_at: run.deadline_at,
        silent_since: run.silent_since,
      });
    }
    if (!visible) return;
    // Asked apart, so old finished runs never push an unfinished one out of the answer.
    const done = await call('list', { states: ['finished'] });
    if (done.result) state.finished = done.result;
  }

  // One call of a kind at a time: a slow service is not asked twice.
  async function once(job) {
    if (busy.has(job)) return;
    busy.add(job);
    try {
      await job();
      onChange(state);
    } finally {
      busy.delete(job);
    }
  }

  function tick() {
    const t = now();
    if (ticked !== null && t - ticked > ASLEEP_MS) {
      const slept = t - ticked - TICK_MS;
      for (const key of ['okAt', 'startedAt', 'mismatchAt']) if (state[key] !== null) state[key] += slept;
    }
    ticked = t;
    const second = count++ % 2 === 0;
    const jobs = [];
    if (visible || second) jobs.push(once(status));
    if (second) jobs.push(once(events), once(list));
    return Promise.all(jobs);
  }

  /** A run as the service has just answered it (`cancel`): the next `list` may be seconds away. */
  function put(run) {
    const same = (r) => r.project === run.project && r.run_id === run.run_id;
    const finished = run.state === 'finished';
    if (state.list) {
      state.list.runs = finished
        ? state.list.runs.filter((r) => !same(r))
        : state.list.runs.map((r) => (same(r) ? run : r));
    }
    if (finished && state.finished) state.finished.runs = [run, ...state.finished.runs.filter((r) => !same(r))];
    onChange(state);
  }

  /** `list` now, between its turns. */
  const relist = () => once(list);

  /** Everything now: F5 and the button of a silent service. */
  const check = () => Promise.all([once(status), once(events), once(list)]);

  /** The window has just been shown, by the page or by Rust: fresh data at once, not at the next tick. */
  const shown = () => {
    visible = true;
    return Promise.all([once(status), once(list)]);
  };

  return { state, tick, shown, put, relist, check, isShown: () => visible };
}
