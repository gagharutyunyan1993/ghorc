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
  dialog.addEventListener('close', () => {
    const then = done;
    done = null;
    if (dialog.returnValue === 'confirm') then?.();
  });

  return {
    ask(question, agreed) {
      if (dialog.open) return;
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
    stale(isStale) {
      if (confirm.hidden) return;
      confirm.disabled = isStale;
      warning.textContent = isStale ? strings['cancel.stale'] : '';
    },
    isOpen: () => dialog.open,
  };
}
