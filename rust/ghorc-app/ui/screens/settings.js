// The limits of the service: read when the screen opens, written by "Save", applied at once.
import { el } from '../components/dom.js';
import { FIELDS, failure, fields, request, unreachable } from '../core/settings.js';

export function createSettings({ strings, rpc, done }) {
  const call = (method, params) => rpc(method, params).catch((e) => ({ ok: false, error: e }));
  let result = null;
  // Another opening: an answer of the one before is dropped.
  let opening = 0;

  const rows = FIELDS.map((name) => {
    const id = `settings-${name}`;
    const input = el('input', { id, type: 'number', min: '0', class: 'button', 'aria-describedby': `${id}-hint ${id}-note` });
    const label = el('label', { for: id });
    const hint = el('p', { id: `${id}-hint`, class: 'secondary' });
    const note = el('p', { id: `${id}-note`, class: 'small' });
    return { name, input, label, hint, note, node: el('section', {}, label, ' ', input, hint, note) };
  });
  const save = el('button', { type: 'submit', class: 'button' }, strings['settings.save']);
  const back = el('button', { type: 'button', class: 'button' }, strings['settings.back']);
  back.addEventListener('click', done);
  const said = el('p', { role: 'status' });
  const form = el('form', { novalidate: '' }, ...rows.map((row) => row.node), el('div', {}, save, ' ', back), said);
  const node = el('div', { class: 'setup', role: 'region', 'aria-labelledby': 'settings-title' },
    el('h2', { id: 'settings-title' }, strings['settings.title']), form);
  node.hidden = true;

  function paint() {
    fields(result, strings).forEach((field, i) => {
      const row = rows[i];
      row.label.textContent = field.label;
      row.hint.textContent = field.hint;
      row.note.textContent = field.note;
      row.input.value = field.value;
      row.input.readOnly = field.locked;
    });
    save.disabled = fields(result, strings).every((field) => field.locked);
  }

  async function load() {
    const mine = ++opening;
    result = null;
    paint();
    said.textContent = strings['settings.loading'];
    const frame = await call('limits', {});
    if (mine !== opening) return;
    result = frame.ok ? frame.result : null;
    paint();
    said.textContent = frame.ok ? '' : failure(frame.error, strings);
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const { args, problem } = request(result, Object.fromEntries(rows.map((row) => [row.name, row.input.value])), strings);
    if (problem) {
      said.textContent = problem;
      return;
    }
    const mine = opening;
    save.disabled = true;
    const frame = await call('set_limits', args);
    if (mine !== opening) return;
    if (frame.ok) result = frame.result;
    else if (unreachable(frame.error)) result = null;
    // A refused value stays in its field, to be corrected.
    if (frame.ok || result === null) paint();
    else save.disabled = false;
    said.textContent = frame.ok ? strings['settings.saved'] : failure(frame.error, strings);
  });

  return {
    node,
    show(shown) {
      node.hidden = !shown;
      if (!shown) {
        opening += 1;
        return;
      }
      back.focus();
      load();
    },
    isShown: () => !node.hidden,
  };
}
