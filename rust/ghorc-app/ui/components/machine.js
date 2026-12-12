// The strip of the machine and the service (decision 5).
import { el, keyed } from './dom.js';

export function createMachine() {
  const node = el('div', { class: 'machine' });
  // Both wordings are there; theme.css shows one by the width of the window.
  const both = (wide, narrow) => (narrow
    ? [el('span', { class: 'wide-only' }, wide), el('span', { class: 'narrow-only' }, narrow)]
    : [wide]);
  const update = keyed(node, (items) =>
    items.map((item) =>
      el('div', { class: item.warn ? 'warn' : null }, ...both(item.label, item.short), ' ', el('b', {}, ...both(item.value, item.shortValue))),
    ),
  );
  return { node, update: (items) => update(items ?? []) };
}
