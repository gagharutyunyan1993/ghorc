// The main screen, also in its standing state (artboards Main and Stall); Empty takes the place of the
// table. All data comes from the poller through core/screen.js.
import { el } from '../components/dom.js';
import { createFilters } from '../components/filters.js';
import { createMachine } from '../components/machine.js';
import { createProjects } from '../components/projects.js';
import { createTable } from '../components/table.js';
import { createVerdict } from '../components/verdict.js';
import { screen, select } from '../core/screen.js';
import { createEmpty } from './empty.js';

export function createMain(host, { poll, strings, now = Date.now }) {
  const table = createTable({ strings });
  const filters = createFilters({ strings, changed: () => render() });
  const verdict = createVerdict({
    open: () => {
      filters.reset();
      table.focusAttention();
    },
  });
  const machine = createMachine();
  const empty = createEmpty();
  const truncated = el('div', { class: 'truncated secondary' });
  const projects = createProjects({ strings });
  const updated = el('span');
  const footer = el('footer', {}, updated, el('span', {}, strings['footer.close']));
  host.replaceChildren(verdict.node, machine.node, filters.node, table.node, truncated, empty.node, projects.node, footer);

  function render() {
    const model = screen(poll, now(), strings);
    const { filter, search } = filters.value;
    verdict.update(model.verdict);
    machine.update(model.machine);
    filters.update(model.counts);
    const showEmpty = model.empty !== null && filter === 'all' && !search;
    empty.update(showEmpty ? model.empty : null);
    table.node.hidden = showEmpty || model.groups === null;
    table.update(model.groups ? select(model.groups, filter, search, strings) : []);
    machine.node.hidden = model.machine === null;
    filters.node.hidden = model.groups === null;
    projects.update(model.projects);
    truncated.hidden = !model.truncated;
    if (truncated.textContent !== (model.truncated ?? '')) truncated.textContent = model.truncated ?? '';
    const text = model.updated ?? '';
    if (updated.textContent !== text) updated.textContent = text;
  }

  return { render };
}
