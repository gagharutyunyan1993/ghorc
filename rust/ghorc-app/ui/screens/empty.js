// Nothing runs (artboard Empty).
import { el, keyed } from '../components/dom.js';
import { icon } from '../components/icon.js';

export function createEmpty() {
  const node = el('div', { class: 'empty' });
  const update = keyed(node, (empty) => [
    icon('check', 'huge'),
    el('div', { class: 'empty-title' }, empty.title),
    el('div', {}, empty.text),
    empty.last ? el('div', { class: 'secondary' }, empty.last) : null,
  ]);
  return {
    node,
    update(empty) {
      node.hidden = !empty;
      if (empty) update(empty);
    },
  };
}
