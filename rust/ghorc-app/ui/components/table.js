// The one table: a `treegrid` whose groups are the first level (decision 4). One row is reachable by
// Tab; the arrows and the rest of the keys move from it (merged.md 7).
import { el, keyed } from './dom.js';
import { icon } from './icon.js';

/** The columns by what is beside the table and what it lists (artboards Main, Task, Narrow, Queue). */
export const COLUMNS = {
  full: ['state', 'project', 'task', 'number', 'duration', 'cpu', 'memory', 'silent'],
  beside: ['state', 'project', 'task', 'duration'],
  narrow: ['state', 'task', 'duration', 'silent'],
  queue: ['state', 'project', 'task', 'waits', 'why'],
};

const cell = (attributes, ...children) => el('td', { role: 'gridcell', ...attributes }, ...children);

export function createTable({ strings, open: openRow, menu, remove }) {
  const open = new Map();
  let focused = null;
  let selected = null;
  let data = [];
  let columns = COLUMNS.full;

  const cols = el('colgroup');
  const headings = el('tr');
  const body = el('tbody');
  const table = el(
    'table',
    { class: 'grid', role: 'treegrid', 'aria-label': strings['table.label'] },
    cols,
    el('thead', {}, headings),
    body,
  );
  const node = el('div', { class: 'table-host' }, table);

  // The finished group starts folded, unless the filter shows it alone.
  const isOpen = (id) => open.get(id) ?? (id !== 'finished' || data.length === 1);

  function content(row, id) {
    if (id === 'state') return el('span', { class: `chip tone-${row.chip.tone}` }, icon(row.chip.icon), row.chip.label);
    if (id !== 'task') return row[id] ?? strings['cell.none'];
    // Without its own column the project is read with the task.
    const project = columns.includes('project') ? null : `${row.project} · `;
    return [
      el('div', { title: row.task }, project, row.task),
      row.note && !columns.includes('why') ? el('div', { class: 'note', title: row.note }, row.note) : null,
    ];
  }

  function rows(groups) {
    const list = [];
    for (const group of groups) {
      const shown = isOpen(group.id);
      const title = `${shown ? '▾' : '▸'} ${group.title}${shown ? '' : strings[`folded.${group.id}`] ?? ''}`;
      const head = el(
        'tr',
        { class: 'group', role: 'row', 'aria-level': '1', 'aria-expanded': String(shown), 'data-key': group.id, 'data-group': group.id },
        cell({ colspan: String(columns.length) }, title),
      );
      list.push(head);
      if (!shown) continue;
      for (const row of group.rows) {
        const classes = [row.note && !columns.includes('why') ? 'two' : '', row.chip.tone === 'stop' ? 'standing' : '', row.key === selected ? 'selected' : ''];
        list.push(el(
          'tr',
          { class: classes.join(' ').trim() || null, role: 'row', 'aria-level': '2', 'data-key': row.key,
            'aria-selected': String(row.key === selected) },
          ...columns.map((id) => {
            const value = content(row, id);
            return cell({ title: typeof value === 'string' ? value : null }, ...[value].flat());
          }),
        ));
      }
      if (group.more) list.push(el('tr', { role: 'row', 'aria-level': '2' }, cell({ colspan: String(columns.length) }, group.more)));
    }
    // Roving focus: one row is reachable by Tab.
    const current = list.find((r) => r.dataset.key === focused) ?? list[0];
    current?.setAttribute('tabindex', '0');
    return list;
  }

  const build = keyed(body, ([groups]) => rows(groups));
  const head = keyed(headings, (list) => {
    cols.replaceChildren(...list.map((id) => el('col', { class: `col-${id}` })));
    return list.map((id) => el('th', { scope: 'col' }, strings[`column.${id}`]));
  });

  function draw() {
    const had = body.contains(document.activeElement);
    head(columns);
    build([data, [...open], selected, columns]);
    if (had) body.querySelector('[tabindex="0"]')?.focus();
  }

  function focus(row) {
    if (!row) return;
    body.querySelector('[tabindex="0"]')?.removeAttribute('tabindex');
    focused = row.dataset.key ?? null;
    row.setAttribute('tabindex', '0');
    row.focus();
  }

  const rowOf = (key) => [...body.rows].find((r) => r.dataset.key === key);

  function toggle(row, wanted = !isOpen(row.dataset.group)) {
    open.set(row.dataset.group, wanted);
    focused = row.dataset.key;
    draw();
  }

  /** Rows that fit on a page, for PgUp and PgDn. */
  const page = (row) => Math.max(1, Math.floor(node.clientHeight / row.offsetHeight) - 2);

  body.addEventListener('click', (event) => {
    const row = event.target.closest('tr');
    if (!row) return;
    focus(row);
    if (row.dataset.group) toggle(row);
    else if (row.dataset.key) openRow(row.dataset.key);
  });

  /** The menu of a row, under it or where the pointer is. */
  function openMenu(row, pointer) {
    if (!row?.dataset.key || row.dataset.group) return;
    focus(row);
    const box = row.getBoundingClientRect();
    const key = row.dataset.key;
    menu(key, pointer ?? { x: box.left, y: box.bottom }, () => focus(rowOf(key)));
  }

  // The right button and the menu key arrive here.
  body.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    const pointer = event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : null;
    openMenu(event.target.closest('tr'), pointer);
  });

  body.addEventListener('keydown', (event) => {
    const row = event.target.closest('tr');
    if (!row || event.altKey) return;
    const all = [...body.rows];
    const i = all.indexOf(row);
    const moves = {
      ArrowDown: all[i + 1],
      ArrowUp: all[i - 1],
      Home: all[0],
      End: all.at(-1),
      PageDown: all[Math.min(all.length - 1, i + page(row))],
      PageUp: all[Math.max(0, i - page(row))],
    };
    if (event.key === 'F10' && event.shiftKey) openMenu(row);
    else if (event.key in moves) focus(moves[event.key]);
    else if (row.dataset.group && ['ArrowLeft', 'ArrowRight', 'Enter'].includes(event.key)) {
      toggle(row, event.key === 'Enter' ? undefined : event.key === 'ArrowRight');
    } else if (event.key === 'ArrowLeft') {
      focus(all.slice(0, i).findLast((r) => r.dataset.group));
    } else if (event.key === 'Enter') openRow(row.dataset.key);
    else if (event.key === 'Delete') remove(row.dataset.key);
    else return;
    event.preventDefault();
  });

  return {
    node,
    update(groups, openKey = null, shown = COLUMNS.full) {
      columns = shown;
      data = groups;
      selected = openKey;
      draw();
    },
    /** To the row of `key`, else to the one that had the focus. */
    focusRow(key) {
      focus(rowOf(key) ?? body.querySelector('[tabindex="0"]'));
    },
    /** To the first row of the attention group. */
    focusAttention() {
      open.set('attention', true);
      draw();
      const next = body.querySelector('[data-group="attention"]')?.nextElementSibling;
      if (next?.getAttribute('aria-level') === '2') focus(next);
    },
  };
}
