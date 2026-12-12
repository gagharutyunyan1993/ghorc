// The menu of a row: a right click is always this menu, never an action (A24).
import { el } from './dom.js';

export function createMenu() {
  const node = el('div', { class: 'menu', role: 'menu' });
  node.hidden = true;
  document.body.append(node);
  let back = null;

  function close() {
    if (node.hidden) return;
    node.hidden = true;
    if (node.contains(document.activeElement)) back?.();
  }
  const enabled = () => [...node.querySelectorAll('button:not(:disabled)')];

  node.addEventListener('keydown', (event) => {
    const list = enabled();
    const i = list.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') list[(i + 1) % list.length]?.focus();
    else if (event.key === 'ArrowUp') list[(i - 1 + list.length) % list.length]?.focus();
    else if (event.key === 'Home') list[0]?.focus();
    else if (event.key === 'End') list.at(-1)?.focus();
    else if (event.key === 'Escape' || event.key === 'Tab') close();
    else return;
    event.preventDefault();
    event.stopPropagation();
  });
  node.addEventListener('contextmenu', (event) => event.preventDefault());
  document.addEventListener('pointerdown', (event) => {
    if (!node.contains(event.target)) close();
  });
  window.addEventListener('blur', close);

  return {
    /** `items`: `null` is a line, an entry without `action` a note. */
    open({ x, y }, items, choose, returnFocus) {
      back = returnFocus;
      node.replaceChildren(...items.map((item) => {
        if (!item) return el('hr');
        if (!item.action) return el('div', { class: 'menu-note' }, item.label);
        const button = el('button', { type: 'button', role: 'menuitem', 'data-action': item.action }, item.label);
        button.disabled = Boolean(item.disabled);
        button.addEventListener('click', () => {
          close();
          choose(item.action);
        });
        return button;
      }));
      node.hidden = false;
      const { width, height } = node.getBoundingClientRect();
      // The unit is in theme.css.
      node.style.setProperty('--x', String(Math.max(0, Math.min(x, window.innerWidth - width))));
      node.style.setProperty('--y', String(Math.max(0, Math.min(y, window.innerHeight - height))));
      enabled()[0]?.focus();
    },
    close,
    isOpen: () => !node.hidden,
  };
}
