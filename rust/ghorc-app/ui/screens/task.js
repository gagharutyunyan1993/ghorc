// The open row: its panel, the output of the run, the cancel question (artboards Task, Queue, Cancel).
import { createCancelDialog } from '../components/cancel.js';
import { createPanel } from '../components/panel.js';
import { cancellable, changed, question, recheck, runDetail, sessionDetail } from '../core/detail.js';
import { createJournal, sized } from '../core/journal.js';
import { sessionChip } from '../core/screen.js';
import { fill } from '../core/tray.js';

/** The output is read at most this often while the panel is on the screen (A31). */
const REFRESH_MS = 1_000;
const NO_ANSWER = ['no_daemon', 'busy', 'lost'];

export function createTask({ poller, strings, rpc, copy, now, render, closed }) {
  const poll = poller.state;
  const dialog = createCancelDialog({ strings });
  let key = null;
  let model = null;
  let journal = null;
  let asked = null;
  let message = null;
  let answering = false;

  const panel = createPanel({
    strings,
    close: () => close(),
    older: (name) => journal?.older(name),
    away: () => journal?.pause(),
    end: () => journal?.resume(),
    follow: () => (journal?.follow ? journal.pause() : journal?.resume()),
    copy,
    cancel: () => ask(key),
  });
  const output = () => journal && panel.output(journal);

  const record = (of) => model?.records.get(of) ?? null;

  function draw() {
    if (!key) return;
    const found = record(key);
    // A row that has left the lists keeps the panel as it was last drawn.
    if (!found) return;
    const value = found.value;
    const lost = model.lost;
    // While the service is silent the panel stays at its last answer, as the rows do.
    const at = model.at ?? now();
    const detail = found.type === 'run'
      ? runDetail(sized(value, journal), { runs: model.runs, snapshot: poll.snapshot, lost }, at, strings)
      : sessionDetail(value, sessionChip(value, strings), at, strings);
    if (detail.journal && !journal) {
      const mine = createJournal({ rpc, project: value.project, run_id: value.run_id, onChange: () => mine === journal && output() });
      journal = mine;
      panel.journal.clear();
    }
    panel.update(detail, { output: detail.journal ? journal : null, isStale: model.stale, message: answering ? strings['cancel.pending'] : message });
  }

  function open(next) {
    if (!record(next)) return false;
    if (next !== key) {
      key = next;
      journal = null;
      message = null;
      panel.journal.clear();
    }
    draw();
    output();
    journal?.refresh();
    return true;
  }

  function close() {
    if (!key) return false;
    const was = key;
    key = null;
    journal = null;
    message = null;
    panel.update(null, {});
    closed(was);
    return true;
  }

  function ask(of, back = null) {
    const found = record(of);
    if (found?.type !== 'run' || model.stale) return;
    const q = question(found.value, now(), strings);
    if (!q) return;
    asked = { key: of, kind: q.kind, value: found.value, back };
    dialog.ask(q, () => cancel(asked), back);
  }

  const call = (method, params) => rpc(method, params).catch((e) => ({ ok: false, error: e }));

  async function cancel({ key: of, kind, back }) {
    const found = record(of);
    // Asked again: the answer came after the question.
    if (!found || model.stale || cancellable(found.value) !== kind) return;
    const { project, run_id } = found.value;
    message = null;
    answering = true;
    render();
    // The list may be a second old: a run that has started since must not be cancelled as a queued one.
    const fresh = recheck(kind, await call('get', { project, run_id }), now(), strings);
    if (fresh.run) poller.put(fresh.run);
    const frame = fresh.go ? await call('cancel', { project, run_id }) : { ok: !fresh.error, error: fresh.error };
    answering = false;
    if (fresh.notice) dialog.tell(fresh.notice, back);
    else if (frame.ok) poller.put(frame.result.run);
    else {
      const code = frame.error?.code ?? 'lost';
      const text = NO_ANSWER.includes(code) ? strings['cancel.noAnswer'] : fill(strings['cancel.failed'], { code });
      if (of === key) message = text;
      // The row menu cancels without a panel: the refusal has to be seen.
      else if (open(of)) message = text;
    }
    render();
  }

  setInterval(() => {
    if (!journal || !poller.isShown()) return;
    journal.refresh();
  }, REFRESH_MS);
  // Until the tree is gone the run is `running` with a cancel asked: the list is read more often.
  setInterval(() => {
    const going = [...(model?.records.values() ?? [])].some((r) => r.type === 'run' && r.value.state !== 'finished' && r.value.cancel_requested_at);
    if (going) poller.relist().catch(() => {});
  }, 2 * REFRESH_MS);

  return {
    node: panel.node,
    journal: panel.journal,
    open,
    close,
    ask,
    record,
    get key() {
      return key;
    },
    isAsking: () => dialog.isOpen(),
    /** The model of the screen, at every draw. */
    update(next) {
      model = next;
      draw();
      if (!dialog.isOpen() || !asked) return;
      const current = record(asked.key)?.value;
      if (current) asked.value = current;
      // Gone from the lists: it was finished long enough ago, or the list was cut.
      const notice = changed(asked.kind, current ?? null, now(), strings);
      if (notice) dialog.changed(notice);
      else dialog.stale(model.stale);
    },
  };
}
