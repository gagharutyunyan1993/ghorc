// The question before a cancel (artboard Cancel). The safe button has the focus, so Enter keeps the run.
import { el } from './dom.js';

export function createCancelDialog({ strings }) {
  const title = el('h2', { id: 'cancel-title' });
  const body = el('p', { id: 'cancel-body' });
  const warning = el('p', { class: 'secondary' });
  const keep = el('button', { value: 'keep', class: 'button', autofocus: '' });
  const confirm = el('button', { value: 'confirm', class: 'button danger' });
  const dialog = el('dialog', { class: 'cancel', 'aria-labelledby': 'cancel-title', 'aria-describedby': 'cancel-body' },
    el('form', { method: 'dialog' }, title, body, warning, el('div', { class: 'dialog-buttons' }, keep, confirm)));
  document.body.append(dialog);
  let done = null;
  let back = null;
  // A notice that came while a question about another run was open: it is shown when that one closes.
  let waiting = null;
  dialog.addEventListener('close', () => {
    const then = done;
    done = null;
    // The row the question came from may have been drawn anew meanwhile: the focus goes to the new one.
    const active = document.activeElement;
    if (back && (!active || active === document.body || dialog.contains(active))) back();
    back = null;
    if (dialog.returnValue === 'confirm') then?.();
    if (waiting && !dialog.open) {
      const { notice, returned } = waiting;
      waiting = null;
      api.tell(notice, returned);
    }
  });

  const api = {
    /** `returned`: puts the focus back where the question came from, if it was lost. */
    ask(question, agreed, returned = null) {
      if (dialog.open) return;
      back = returned;
      title.textContent = question.title;
      body.textContent = question.body;
      keep.textContent = question.keep;
      confirm.textContent = question.confirm;
      confirm.hidden = false;
      confirm.disabled = false;
      warning.textContent = '';
      done = agreed;
      dialog.returnValue = '';
      dialog.showModal();
      keep.focus();
    },
    /** The run is not what was asked about: only the notice is left. */
    changed(notice) {
      if (confirm.hidden) return;
      title.textContent = notice.title;
      body.textContent = notice.body;
      keep.textContent = notice.ok;
      confirm.hidden = true;
      warning.textContent = '';
      done = null;
      keep.focus();
    },
    /** Only the notice, without a question before it: the run changed as it was being cancelled. */
    tell(notice, returned = null) {
      if (dialog.open) {
        waiting = { notice, returned };
        return;
      }
      back = returned;
      confirm.hidden = false;
      done = null;
      dialog.returnValue = '';
      dialog.showModal();
      this.changed(notice);
    },
    stale(isStale) {
      if (confirm.hidden) return;
      confirm.disabled = isStale;
      warning.textContent = isStale ? strings['cancel.stale'] : '';
    },
    isOpen: () => dialog.open,
  };
  return api;
}
