// The open row: its panel, the output of the run, the cancel question (artboards Task, Queue, Cancel).
import { createCancelDialog } from '../components/cancel.js';
import { createPanel } from '../components/panel.js';
import { cancellable, changed, question, runDetail, sessionDetail } from '../core/detail.js';
import { createJournal } from '../core/journal.js';
import { chipOf, sessionChip } from '../core/screen.js';
import { fill } from '../core/tray.js';

/** The output is read at most this often while the panel is on the screen (A31). */
const REFRESH_MS = 250;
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
    follow: () => (journal?.follow ? journal.pause() : journal?.resume()),
    copy,
    cancel: () => ask(key),
  });
  const output = () => journal && panel.journal.update(journal);

  const record = (of) => model?.records.get(of) ?? null;

  function draw() {
    if (!key) return;
    const found = record(key);
    // A row that has left the lists keeps the panel as it was last drawn.
    if (!found) return;
    const value = found.value;
    const lost = model.lost;
    const detail = found.type === 'run'
      ? runDetail(value, { runs: model.runs, snapshot: poll.snapshot, lost }, now(), strings)
      : sessionDetail(value, sessionChip(value, strings), now(), strings);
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

  function ask(of) {
    const found = record(of);
    if (found?.type !== 'run' || model.stale) return;
    const q = question(found.value, now(), strings);
    if (!q) return;
    asked = { key: of, kind: q.kind, value: found.value };
    dialog.ask(q, () => cancel(asked));
  }

  async function cancel({ key: of, kind }) {
    const found = record(of);
    // Asked again: the answer came after the question.
    if (!found || model.stale || cancellable(found.value) !== kind) return;
    const { project, run_id } = found.value;
    message = null;
    answering = true;
    render();
    const frame = await rpc('cancel', { project, run_id }).catch((e) => ({ ok: false, error: e }));
    answering = false;
    if (frame.ok) poller.put(frame.result.run);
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
    /** To the end of the output and follow it again. */
    toEnd() {
      journal?.resume();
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
    chip: (run) => chipOf(run, now(), strings),
  };
}
