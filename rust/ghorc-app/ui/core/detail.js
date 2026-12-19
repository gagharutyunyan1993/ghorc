// What the panel of a row, the cancel question and the menu of a row say (merged.md 3, artboards Task,
// Queue, Cancel). No DOM.
import { fill, clock } from './tray.js';
import { chipOf, classOf, sessionProject, span, waitReason } from './screen.js';

const time = (iso) => (iso ? Date.parse(iso) : NaN);
const num = (value, t) => String(Math.round(value * 10) / 10).replace('.', t['format.decimal']);
const gb = (mib, t) => num(mib / 1024, t);
const mb = (bytes, t) => num(bytes / (1024 * 1024), t);
/** From this exit code on Windows means a fault, read in hex. */
const NTSTATUS = 0x80000000;

/** The key of a run's row and record; the parts may hold spaces, never a line break. */
export const runKey = (run) => `run\n${run.project}\n${run.run_id}`;

/** Data the window cannot trust: nothing may be cancelled on it. */
export const stale = (answer) =>
  answer.dots || ['unreachable', 'dead', 'updating', 'starting'].includes(answer.level);

/** `'queued'` or `'running'` where a cancel makes sense, else `null`. */
export function cancellable(run) {
  if (run.state === 'queued') return 'queued';
  if (run.state === 'starting' || run.state === 'running') return run.cancel_requested_at ? null : 'running';
  return null;
}

const task = (run) => run.task || run.run_id;

function whyQueued(run, runs, snapshot, t) {
  const holder = snapshot.slots.heavy.holders[0];
  const holding = holder?.run_id && runs.find((r) => r.project === holder.project && r.run_id === holder.run_id);
  if (run.wait_reason === 'heavy_slot' && holding) {
    return fill(t['panel.whyHeavy'], { task: task(holding), project: holding.project, run: holding.run_id });
  }
  return waitReason(run, runs, snapshot, t);
}

function facts(run, now, t) {
  const list = [];
  const add = (label, value) => {
    if (value !== null && value !== undefined) list.push({ label: t[`panel.${label}`], value });
  };
  if (run.state === 'queued') {
    add('queued', fill(t['panel.since'], { time: clock(time(run.submitted_at)), span: span(now - time(run.submitted_at), t) }));
    add('term', run.timeout_s ? span(run.timeout_s * 1000, t) : null);
    add('kind', t[run.slot === 'heavy' ? 'panel.heavy' : 'panel.normal']);
    add('priority', run.priority === undefined ? null : `${classOf(run.priority, t)} (${run.priority})`);
    return list;
  }
  const started = time(run.started_at);
  const finished = time(run.finished_at);
  const done = run.state === 'finished';
  add('start', started ? clock(started) : null);
  if (done) {
    add('end', finished ? clock(finished) : null);
    add('ran', started && finished ? span(finished - started, t) : null);
    const code = run.outcome?.exit_code;
    add('exitCode', code === undefined ? null : code >= NTSTATUS ? `0x${code.toString(16).toUpperCase()}` : String(code));
  } else {
    add('running', started ? span(now - started, t) : null);
    add('left', run.deadline_at ? span(time(run.deadline_at) - now, t) : null);
    add('silent', run.silent ? span(now - time(run.silent_since), t) : null);
    if (run.cpu_percent !== undefined) {
      const max = run.limits?.cpu_max_percent;
      add('cpu', max === undefined ? fill(t['machine.percent'], { value: run.cpu_percent })
        : fill(t['panel.cpuOf'], { value: run.cpu_percent, max }));
    }
  }
  const limit = run.limits?.memory_mib;
  if (limit) {
    const parts = [];
    if (!done && run.memory_mib !== undefined) parts.push(fill(t['panel.gb'], { value: gb(run.memory_mib, t) }));
    if (run.peak_memory_mib !== undefined) parts.push(fill(t['panel.peak'], { value: gb(run.peak_memory_mib, t) }));
    if (parts.length) add('memory', [...parts, fill(t['panel.limit'], { value: gb(limit, t) })].join(' · '));
  }
  const processes = done ? run.peak_processes : run.processes;
  if (processes !== undefined) {
    add(done ? 'processesPeak' : 'processes', fill(t['machine.of'], { used: processes, total: run.limits?.processes_max ?? t['cell.none'] }));
  }
  const log = run.log;
  if (log && run.limits?.log_max_bytes) {
    // The limit is of one stream; the larger one is what meets it.
    const used = mb(Math.max(log.stdout_bytes ?? 0, log.stderr_bytes ?? 0), t);
    const value = fill(t['panel.mbOf'], { value: used, total: mb(run.limits.log_max_bytes, t) });
    add('log', log.truncated ? `${value} · ${t['panel.logFull']}` : value);
  }
  return list;
}

/** The panel of a run: `runs` are the listed ones, for the reason of a wait. */
export function runDetail(run, { runs, snapshot, lost }, now, t) {
  const kind = t[run.slot === 'heavy' ? 'panel.heavyRun' : 'panel.normalRun'];
  const chip = chipOf(run, now, t);
  return {
    key: runKey(run),
    chip: lost ? { ...chip, label: fill(t['state.was'], { state: chip.label }) } : chip,
    title: `${run.project} · ${task(run)}`,
    subtitle: [run.run_id, kind, run.priority === undefined ? null : fill(t['panel.priorityShort'], { value: classOf(run.priority, t) })]
      .filter(Boolean).join(' · '),
    why: run.state === 'queued' ? { label: t['panel.why'], text: whyQueued(run, runs, snapshot, t) } : null,
    facts: facts(run, now, t),
    note: run.state === 'queued' ? t['panel.order'] : null,
    journal: run.state !== 'queued',
    cancel: cancellable(run) && { label: t[run.state === 'queued' ? 'panel.remove' : 'panel.cancel'] },
  };
}

/** The panel of an interactive session: shown, never managed. */
export function sessionDetail(s, chip, now, t) {
  const project = sessionProject(s);
  const list = [{ label: t['panel.lastEvent'], value: fill(t['time.ago'], { time: span(now - time(s.last_seen), t) }) }];
  if (s.status === 'waiting_permission') {
    list.unshift({ label: t['state.waiting'], value: span(now - time(s.updated_at), t) });
  }
  return {
    key: `session ${s.session_id}`,
    chip,
    title: `${project} · ${s.title || t['session.task']}`,
    subtitle: s.session_id.slice(0, 8),
    why: null,
    facts: list,
    note: `${t['session.notManaged']} ${fill(t['session.answer'], { project })}`,
    journal: false,
    cancel: null,
  };
}

/** The question before a cancel; `kind` of `cancellable`. */
export function question(run, now, t) {
  const kind = cancellable(run);
  if (!kind) return null;
  const values = { project: run.project, task: task(run), run: run.run_id, time: span(now - time(run.started_at ?? run.submitted_at), t) };
  return {
    kind,
    title: t[`cancel.${kind}.title`],
    body: fill(t[`cancel.${kind}.body`], values),
    keep: t[`cancel.${kind}.keep`],
    confirm: t[`cancel.${kind}.confirm`],
  };
}

/**
 * What the open question of `kind` shows now that the run is `run`: `null` while it still holds, else
 * the notice that there is nothing to agree to any more.
 */
export function changed(kind, run, now, t) {
  if (run && cancellable(run) === kind) return null;
  const state = run ? chipOf(run, now, t).label : t['cancel.gone'];
  const body = !run || run.state === 'finished' || run.cancel_requested_at ? 'cancel.changed.done' : 'cancel.changed.body';
  return { title: t['cancel.changed.title'], body: fill(t[body], { state }), ok: t['cancel.changed.ok'] };
}

/**
 * After a fresh `get` (`frame`), just before the cancel of a run asked about as `kind`: `{ go: true }` while it
 * still holds; else the notice of the question and the run as it is now; `{ error }` when there is no answer.
 */
export function recheck(kind, frame, now, t) {
  // Gone from the service: there is nothing to cancel any more.
  if (frame?.error?.code === 'not_found') return { notice: changed(kind, null, now, t) };
  if (!frame?.ok) return { error: frame?.error ?? { code: 'lost' } };
  const { run } = frame.result;
  const notice = changed(kind, run, now, t);
  return notice ? { notice, run } : { go: true, run };
}

/** The entries of the menu of a row; `action` is what the page does, a row without one is a note. */
export function menuItems(record, isStale, t) {
  const open = { action: 'open', label: t['menu.open'] };
  const copy = { action: 'copy', label: t['menu.copyNumber'] };
  if (record.type === 'session') {
    const project = sessionProject(record.value);
    return [open, copy, null, { label: t['session.notManaged'] }, { label: fill(t['session.answer'], { project }) }];
  }
  const kind = cancellable(record.value);
  if (!kind) return [open, copy];
  const label = t[kind === 'queued' ? 'panel.remove' : 'panel.cancel'];
  return [open, copy, null, { action: 'cancel', label, disabled: isStale }];
}
