// The strip of the machine and the service (decision 5).
import { el, keyed } from './dom.js';

export function createMachine() {
  const node = el('div', { class: 'machine' });
  const update = keyed(node, (items) =>
    items.map((item) =>
      el('div', { class: item.warn ? 'warn' : null }, `${item.label} `, el('b', {}, item.value)),
    ),
  );
  return { node, update: (items) => update(items ?? []) };
}
