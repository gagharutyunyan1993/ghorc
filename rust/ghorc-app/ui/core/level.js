// The level of the window from what the poller holds (merged.md 4 and 1: decisions 10, 11; A1, F11).
// Order: stall > no answer > attention > closing > ok.
import { clock, fill, form } from './tray.js';

export const STALE_MS = 5_000;
export const UNREACHABLE_MS = 30_000;
export const DEAD_MS = 300_000;
const HEARTBEAT_RED_MS = 240_000;
/** The service stops a task at its deadline: one still going this long after is not leaving. */
const OVERDUE_MS = 10_000;
// The service raises these only after they held this long (core_watch.rs, `timed`; its defaults).
const RAISED_AFTER_MS = { engine_idle: 600_000, queue_stuck: 60_000, machine_pressure: 62_000 };
/** The alerts of the watch (protocol 4.18): all red, told apart by their ids. */
const WATCH_KINDS = new Set([
  'lead_missing', 'talk_missing', 'flow_stalled', 'main_red', 'merge_waiting', 'order_missed', 'slo',
  'alarm_undelivered',
]);
/** One alert for all the items of a project: its message names them after `: ` (protocol 4.18). */
const LISTING_KINDS = new Set(['flow_stalled', 'merge_waiting']);
/** The service passes every minute: a last pass older than this means the watch has stopped. */
const WATCH_STALE_MS = 180_000;

/** How long after `since` the alert was raised: the service does not say when it was. */
function raisedAfter({ kind, message }) {
  // A machine slow now rings after 62 s. A wait that has not ended rings after 5 min, `since` is
  // then its start, and only that alarm can say it waited so long (`RECOVER_ALARM_S`).
  const waited = Number(/waited (\d+) min/.exec(message)?.[1]);
  if (kind === 'machine_pressure' && waited >= 5) return 300_000;
  return RAISED_AFTER_MS[kind] ?? 0;
}

const time = (iso) => (iso ? Date.parse(iso) : NaN);
const minutes = (ms) => Math.max(0, Math.floor(ms / 60_000));

export const runKey = (project, run) => `${project}\n${run}`;

/**
 * What became of the alarm command, by `notified` of the alert: the only words of the toast, the screen
 * and the tray about it. `null` without `notified`: the protocol does not tell a service with no command
 * from an alert raised again. `repeated`: a command that went well is told by the number of calls.
 */
export function alarmLine(notified, t, repeated = false) {
  if (!notified) return null;
  const { count, last_at, last_exit_code: code } = notified;
  if (code === 0 && repeated) return fill(t[`toast.again.sent.${form(t, count)}`], { count });
  const key = code === undefined || code === null ? 'alarm.started' : code === 0 ? 'alarm.sent' : 'alarm.failed';
  return fill(t[key], { time: clock(Date.parse(last_at)), code });
}

/** `project` of a session, else the last part of its folder. */
const sessionName = (s) => s.project || String(s.cwd).split(/[\\/]/).filter(Boolean).pop() || s.session_id;

function problem(alert, snapshot, tasks, now) {
  const since = time(alert.since);
  const base = {
    kind: alert.kind,
    project: alert.project ?? '',
    notified: alert.notified ?? null,
    sent: alert.notified?.count ?? 0,
    run: alert.run_id,
    raised: since + raisedAfter(alert),
  };
  if (WATCH_KINDS.has(alert.kind)) {
    // `<kind>:<project>:<subject>`; the undelivered alarm is `alarm_undelivered:<exit code>`.
    const skip = alert.project ? 2 : 1;
    const listed = /: (.*)$/.exec(alert.message)?.[1] ?? '';
    return {
      ...base,
      red: true,
      from: since,
      minutes: minutes(now - since),
      id: alert.id,
      subject: LISTING_KINDS.has(alert.kind) ? listed : String(alert.id).split(':').slice(skip).join(':'),
      message: alert.message,
      acked: alert.acked ?? null,
    };
  }
  switch (alert.kind) {
    // `since` of the service is when the condition began, not when the alert was raised.
    case 'engine_idle':
    case 'queue_stuck':
    case 'machine_pressure':
      return { ...base, red: true, from: since, minutes: minutes(now - since) };
    case 'engine_heartbeat_missed': {
      const engine = snapshot.engines?.find((e) => e.project === alert.project);
      const from = time(engine?.last_heartbeat_at) || since - HEARTBEAT_RED_MS;
      return { ...base, red: now - from >= HEARTBEAT_RED_MS, from, minutes: minutes(now - from) };
    }
    default: {
      const task = tasks.get(runKey(alert.project, alert.run_id)) ?? {};
      return {
        ...base,
        red: false,
        task: task.task || alert.run_id || '',
        minutes: minutes(now - (time(task.silent_since) || since)),
      };
    }
  }
}

/** What the last good snapshot says, whatever its age. */
function read(state, now) {
  const { snapshot, tasks, drainingSince } = state;
  const sessions = (snapshot.sessions ?? []).filter((s) => s.status !== 'ended' && s.status !== 'lost');
  const problems = (snapshot.alerts ?? []).map((a) => problem(a, snapshot, tasks, now));
  // Judged by when the snapshot was taken, and not before the service had time for a pass.
  const taken = state.okAt ?? now;
  const passed = time(snapshot.watch?.last_pass_at);
  if (taken - passed > WATCH_STALE_MS && !(taken - time(snapshot.daemon.started_at) <= WATCH_STALE_MS)) {
    problems.push({
      kind: 'watch_stale', id: 'watch_stale', project: '', red: true,
      from: passed, minutes: minutes(now - passed), sent: 0, notified: null,
    });
  }
  const restarts = snapshot.daemon.restarts_24h;
  if (restarts > 0) problems.push({ kind: 'restarts', red: restarts >= 2, count: restarts });
  problems.sort((a, b) => Number(b.red) - Number(a.red));
  const runs = snapshot.runs;
  const draining = snapshot.daemon.state === 'draining';
  let left = null;
  let late = false;
  if (draining) {
    const known = [...tasks.values()].map((t) => time(t.deadline_at)).filter((t) => !Number.isNaN(t));
    const ahead = known.filter((t) => t > now);
    if (ahead.length) left = Math.ceil((Math.max(...ahead) - now) / 60_000);
    // Only when the deadline of every task still going is known, and all of them have passed.
    const going = runs.running + runs.starting;
    late = going > 0 && known.length >= going && Math.max(...known) < now - OVERDUE_MS;
  }
  let level = draining ? 'draining' : 'ok';
  if (problems.length) level = 'attention';
  if (problems.some((p) => p.red)) level = 'stall';
  return {
    level,
    problems,
    waiting: sessions.filter((s) => s.status === 'waiting_permission').map(sessionName),
    counts: { running: runs.running + runs.starting, queued: runs.queued, sessions: sessions.length },
    closing: draining ? { since: drainingSince, left, late } : null,
  };
}

export function level(state, now) {
  const seen = state.snapshot ? read(state, now) : null;
  const age = now - (state.okAt ?? state.startedAt);
  const answer = (name, dots = false) => ({ level: name, dots, age, okAt: state.okAt, seen });
  if (state.mismatchAt !== null && now - state.mismatchAt < DEAD_MS) return answer('updating');
  if (age >= DEAD_MS) {
    // A service that was closing and then went away has left as planned, whatever still ran in
    // the last snapshot: it exits right after its last task, too soon to be seen with none.
    return answer(seen?.closing ? 'unreachable' : 'dead');
  }
  if (age >= UNREACHABLE_MS) return answer('unreachable');
  if (!seen) return answer('starting', age >= STALE_MS);
  return answer(seen.level, age >= STALE_MS);
}
