// The main screen, also in its standing state (artboards Main and Stall); Empty takes the place of the
// table. All data comes from the poller through core/screen.js.
import { el } from '../components/dom.js';
import { createFilters } from '../components/filters.js';
import { createMachine } from '../components/machine.js';
import { createMenu } from '../components/menu.js';
import { createProjects } from '../components/projects.js';
import { COLUMNS, createTable } from '../components/table.js';
import { createVerdict } from '../components/verdict.js';
import { menuItems } from '../core/detail.js';
import { shortcut } from '../core/keys.js';
import { screen, select } from '../core/screen.js';
import { createEmpty } from './empty.js';
import { createSettings } from './settings.js';
import { createSetup } from './setup.js';
import { createTask } from './task.js';

export function createMain(host, { poller, strings, rpc, copy, storage, language, now = Date.now }) {
  const poll = poller.state;
  const menu = createMenu();
  const task = createTask({ poller, strings, rpc, copy, now, render: () => render(), closed: (key) => {
    render();
    table.focusRow(key);
  } });
  const openRow = (key) => {
    if (task.open(key)) render();
  };
  const table = createTable({
    strings,
    open: openRow,
    remove: (key) => task.ask(key, () => table.focusRow(key)),
    menu(key, at, back) {
      const record = task.record(key);
      if (!record) return;
      menu.open(at, menuItems(record, screen(poll, now(), strings).stale, strings), (action) => {
        if (action === 'open') {
          openRow(key);
          task.node.focus();
        } else if (action === 'copy') copy(record.type === 'run' ? record.value.run_id : record.value.session_id);
        else task.ask(key, back);
      }, back);
    },
  });
  const filters = createFilters({ strings, changed: () => render() });
  const verdict = createVerdict({
    open: () => attention(),
    check: () => check(),
  });
  const machine = createMachine();
  const empty = createEmpty();
  const truncated = el('div', { class: 'truncated secondary' });
  const projects = createProjects({ strings });
  const updated = el('span');
  const short = el('span', { class: 'narrow-only' });
  const toSettings = el('button', { type: 'button', class: 'link' }, strings['settings.open']);
  toSettings.addEventListener('click', () => showSettings(true));
  const footer = el('footer', {}, el('div', {}, updated, short),
    el('span', { class: 'wide-only' }, strings['footer.close']), el('span', { class: 'narrow-only' }, strings['footer.closeShort']),
    toSettings);
  const setup = createSetup({ strings, language, done: () => showSetup(false) });
  const settings = createSettings({ strings, rpc, done: () => showSettings(false) });
  const work = el('div', { class: 'work' },
    el('div', { class: 'center' }, table.node, truncated, empty.node), task.node);
  host.replaceChildren(verdict.node, ...verdict.spoken, machine.node, filters.node, work, projects.node, footer,
    setup.node, settings.node);

  /** A screen over the main one: the rest takes no clicks and no focus. */
  function cover(top, shown) {
    top.show(shown);
    for (const node of host.children) node.inert = shown && node !== top.node;
  }

  /** The first run screen covers the rest until it is closed. */
  function showSetup(shown) {
    settings.show(false);
    cover(setup, shown);
    if (!shown) storage.setItem('setup.done', 'done');
  }

  function showSettings(shown) {
    cover(settings, shown);
    if (!shown) toSettings.focus();
  }
  if (storage.getItem('setup.done') === null) showSetup(true);

  function check() {
    poller.check().catch((e) => console.error(e));
  }

  const keys = {
    check,
    attention: () => attention(),
    search: () => filters.search(),
    filter: (i) => filters.choose(i),
    // The panel only: the question and the menu close themselves.
    escape: () => (settings.isShown() ? showSettings(false) : task.close()),
  };
  document.addEventListener('keydown', (event) => {
    const [name, argument] = shortcut(event) ?? [];
    if (!keys[name]) return;
    // Escape closes the top question itself (the quit one of app.js too), and only it; F5 must never
    // reload the page, question or not.
    const covered = Boolean(document.querySelector('dialog[open]')) || task.isAsking() || menu.isOpen() || setup.isShown() || settings.isShown();
    if (name !== 'escape' || !covered) event.preventDefault();
    // Escape leaves the settings screen; the other keys are for the main one.
    const closesSettings = name === 'escape' && settings.isShown() && !document.querySelector('dialog[open]');
    if (!covered || closesSettings) keys[name](argument);
  });

  function attention() {
    filters.reset();
    table.focusAttention();
  }

  const narrow = window.matchMedia('(max-width: 999px)');
  narrow.addEventListener('change', () => render());

  function columns() {
    if (narrow.matches) return COLUMNS.narrow;
    if (task.key) return COLUMNS.beside;
    return filters.value.filter === 'queued' ? COLUMNS.queue : COLUMNS.full;
  }

  function render() {
    const model = screen(poll, now(), strings);
    const { filter, search } = filters.value;
    verdict.update(model.verdict);
    machine.update(model.machine);
    filters.update(model.counts);
    const showEmpty = model.empty !== null && filter === 'all' && !search;
    empty.update(showEmpty ? model.empty : null);
    table.node.hidden = showEmpty || model.groups === null;
    task.update(model);
    table.update(model.groups ? select(model.groups, filter, search, strings) : [], task.key, columns());
    machine.node.hidden = model.machine === null;
    filters.node.hidden = model.groups === null;
    projects.update(model.projects);
    // The open panel takes the room of the strip (artboard Task).
    if (task.key) projects.node.hidden = true;
    truncated.hidden = !model.truncated;
    if (truncated.textContent !== (model.truncated ?? '')) truncated.textContent = model.truncated ?? '';
    const text = model.updated ?? '';
    if (updated.textContent !== text) updated.textContent = text;
    const summary = model.projectsShort ? ` · ${model.projectsShort}` : '';
    if (short.textContent !== summary) short.textContent = summary;
  }

  return { render, task, menu, filters, table, attention, showSetup, setup, check };
}
