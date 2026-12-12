// The output of a run: two blocks of lines, stdout and stderr. Text goes into `textContent` only; the
// elements of the lines that stay are kept, so a selection and the scroll position survive an update.
import { shown } from '../core/journal.js';
import { fill } from '../core/tray.js';
import { el } from './dom.js';

const line = (l) => el('div', { class: l.notice ? 'line secondary' : 'line', 'data-id': String(l.id) }, l.text);

function sync(box, lines) {
  const whole = lines.at(-1)?.id === 'rest' ? lines.slice(0, -1) : lines;
  if (box.lastElementChild?.dataset.id === 'rest') box.lastElementChild.remove();
  const id = (node) => Number(node.dataset.id);
  const first = whole[0]?.id;
  const last = whole.at(-1)?.id;
  // Nothing in common: built anew, which is cheaper than taking a window apart line by line.
  if (first === undefined || !box.firstElementChild || id(box.lastElementChild) < first || id(box.firstElementChild) > last) {
    box.replaceChildren(...lines.map(line));
    return;
  }
  while (id(box.firstElementChild) < first) box.firstElementChild.remove();
  while (id(box.lastElementChild) > last) box.lastElementChild.remove();
  // The top line is cut where the window now begins: the same line, less of it.
  if (id(box.firstElementChild) === first && box.firstElementChild.textContent !== whole[0].text) box.firstElementChild.textContent = whole[0].text;
  const top = id(box.firstElementChild);
  const bottom = id(box.lastElementChild);
  box.prepend(...whole.filter((l) => l.id < top).map(line));
  box.append(...whole.filter((l) => l.id > bottom).map(line));
  if (whole !== lines) box.append(line(lines.at(-1)));
}

export function createJournalView({ strings, older, away, end }) {
  const parts = ['stdout', 'stderr'].map((name) => {
    const more = el('button', { type: 'button', class: 'button more' });
    more.addEventListener('click', () => older(name));
    const box = el('div', { class: 'log', tabindex: '0', role: 'log', 'aria-live': 'off', 'aria-label': strings[`journal.${name}`] });
    // Any scroll away from the end stops following: the wheel, the keys, the scroll bar.
    box.addEventListener('scroll', () => {
      if (box.scrollHeight - box.scrollTop - box.clientHeight > 4) away();
    });
    // End: back to the end and follow again.
    box.addEventListener('keydown', (event) => {
      if (event.key !== 'End') return;
      event.preventDefault();
      end();
    });
    const title = name === 'stderr' ? el('div', { class: 'log-title secondary' }, strings['journal.stderr']) : null;
    const node = el('div', { class: `stream ${name}` }, title, more, box);
    return { name, node, box, more };
  });
  const empty = el('div', { class: 'secondary' });
  const node = el('div', { class: 'journal' }, ...parts.map((p) => p.node), empty);

  return {
    node,
    update(journal) {
      let lines = 0;
      // Every block takes its size first: a block shown or hidden later moves the end of the others, and
      // the scroll that makes would stop following.
      const places = parts.map(({ name, node: stream, box, more }) => {
        const data = journal.streams[name];
        const list = shown(data, fill(strings['journal.skipped'], { path: data.path }));
        lines += list.length;
        // The line that was on top stays where it was when older ones appear above it.
        const anchor = journal.follow ? null : box.firstElementChild;
        const offset = anchor ? anchor.offsetTop - box.scrollTop : 0;
        sync(box, list);
        stream.hidden = name === 'stderr' && !list.length;
        more.hidden = data.start <= 0;
        const left = String(Math.ceil(data.start / 1024));
        const text = fill(strings['journal.more'], { size: left });
        if (more.textContent !== text) more.textContent = text;
        return { box, anchor, offset };
      });
      const state = journal.failed ? 'journal.failed' : journal.streams.stdout.loaded ? 'journal.empty' : 'journal.loading';
      empty.textContent = strings[state];
      empty.hidden = !journal.failed && lines > 0;
      for (const { box, anchor, offset } of places) {
        if (journal.follow) box.scrollTop = box.scrollHeight;
        else if (anchor?.isConnected) box.scrollTop = anchor.offsetTop - offset;
      }
    },
    /** The selected text, when the selection is in the output. */
    selection() {
      const selected = window.getSelection();
      return selected.rangeCount && node.contains(selected.anchorNode) ? selected.toString() : '';
    },
    holds: (target) => node.contains(target),
    clear() {
      for (const { box } of parts) box.replaceChildren();
    },
  };
}
