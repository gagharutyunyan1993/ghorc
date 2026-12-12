// The one table: a `treegrid` whose groups are the first level (decision 4). Arrows, Home and End move,
// Left and Right fold a group; the rest of the keys and the row panel come in W6.
import { el, keyed } from './dom.js';
import { icon } from './icon.js';

const COLUMNS = ['state', 'project', 'task', 'number', 'duration', 'cpu', 'memory', 'silent'];

const cell = (attributes, ...children) => el('td', { role: 'gridcell', ...attributes }, ...children);

export function createTable({ strings }) {
  const open = new Map();
  let focused = null;
  let data = [];

  const body = el('tbody');
  const table = el(
    'table',
    { class: 'grid', role: 'treegrid', 'aria-label': strings['table.label'] },
    el('colgroup', {}, ...COLUMNS.map((id) => el('col', { class: `col-${id}` }))),
    el('thead', {}, el('tr', {}, ...COLUMNS.map((id) => el('th', { scope: 'col' }, strings[`column.${id}`])))),
    body,
  );
  const node = el('div', { class: 'table-host' }, table);

  // The finished group starts folded, unless the filter shows it alone.
  const isOpen = (id) => open.get(id) ?? (id !== 'finished' || data.length === 1);

  function rows(groups) {
    const list = [];
    for (const group of groups) {
      const shown = isOpen(group.id);
      const title = `${shown ? '▾' : '▸'} ${group.title}${shown ? '' : strings[`folded.${group.id}`] ?? ''}`;
      const head = el(
        'tr',
        { class: 'group', role: 'row', 'aria-level': '1', 'aria-expanded': String(shown), 'data-key': group.id, 'data-group': group.id },
        cell({ colspan: String(COLUMNS.length) }, title),
      );
      list.push(head);
      if (!shown) continue;
      for (const row of group.rows) {
        const task = cell({ class: 'task' }, el('div', { title: row.task }, row.task),
          row.note ? el('div', { class: 'note', title: row.note }, row.note) : null);
        list.push(el(
          'tr',
          { class: [row.note ? 'two' : '', row.chip.tone === 'stop' ? 'standing' : ''].join(' ').trim() || null,
            role: 'row', 'aria-level': '2', 'data-key': row.key },
          cell({}, el('span', { class: `chip tone-${row.chip.tone}` }, icon(row.chip.icon), row.chip.label)),
          cell({ title: row.project }, row.project),
          task,
          cell({ title: row.number }, row.number),
          cell({ title: row.duration }, row.duration),
          cell({}, row.cpu),
          cell({}, row.memory),
          cell({}, row.silent),
        ));
      }
      if (group.more) list.push(el('tr', { role: 'row', 'aria-level': '2' }, cell({ colspan: String(COLUMNS.length) }, group.more)));
    }
    // Roving focus: one row is reachable by Tab.
    const current = list.find((r) => r.dataset.key === focused) ?? list[0];
    current?.setAttribute('tabindex', '0');
    return list;
  }

  const build = keyed(body, ([groups]) => rows(groups));

  function draw() {
    const had = body.contains(document.activeElement);
    build([data, [...open]]);
    if (had) body.querySelector('[tabindex="0"]')?.focus();
  }

  function focus(row) {
    if (!row) return;
    body.querySelector('[tabindex="0"]')?.removeAttribute('tabindex');
    focused = row.dataset.key ?? null;
    row.setAttribute('tabindex', '0');
    row.focus();
  }

  function toggle(row, wanted = !isOpen(row.dataset.group)) {
    open.set(row.dataset.group, wanted);
    focused = row.dataset.key;
    draw();
  }

  body.addEventListener('click', (event) => {
    const row = event.target.closest('tr');
    if (row?.dataset.group) {
      focus(row);
      toggle(row);
    } else focus(row);
  });

  body.addEventListener('keydown', (event) => {
    const row = event.target.closest('tr');
    if (!row) return;
    const all = [...body.rows];
    const i = all.indexOf(row);
    const to = { ArrowDown: all[i + 1], ArrowUp: all[i - 1], Home: all[0], End: all.at(-1) }[event.key];
    if (event.key in { ArrowDown: 1, ArrowUp: 1, Home: 1, End: 1 }) focus(to);
    else if (row.dataset.group && ['ArrowLeft', 'ArrowRight', 'Enter'].includes(event.key)) {
      toggle(row, event.key === 'Enter' ? undefined : event.key === 'ArrowRight');
    } else return;
    event.preventDefault();
  });

  return {
    node,
    update(groups) {
      data = groups;
      draw();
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
