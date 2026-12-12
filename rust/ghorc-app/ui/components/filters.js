// The filters with their numbers and the search field. The field is never rebuilt: it keeps the focus.
import { FILTERS } from '../core/screen.js';
import { el } from './dom.js';

export function createFilters({ strings, changed }) {
  const value = { filter: 'all', search: '' };
  const press = (id) => {
    value.filter = id;
    buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(FILTERS[i] === id)));
  };
  const buttons = FILTERS.map((id) => {
    const button = el('button', { type: 'button', class: 'button filter', 'aria-pressed': String(id === 'all') });
    button.addEventListener('click', () => {
      press(id);
      changed();
    });
    return button;
  });

  const field = el('input', { type: 'text', placeholder: strings['search.placeholder'], 'aria-label': strings['search.placeholder'] });
  const clear = el('button', { type: 'button', class: 'clear', 'aria-label': strings['search.clear'] }, '×');
  clear.hidden = true;
  const search = () => {
    value.search = field.value;
    clear.hidden = !field.value;
    changed();
  };
  field.addEventListener('input', search);
  clear.addEventListener('click', () => {
    field.value = '';
    search();
    field.focus();
  });

  const node = el('div', { class: 'filters' }, ...buttons, el('div', { class: 'search' }, field, clear));
  return {
    node,
    value,
    /** Ctrl+F. */
    search() {
      field.focus();
      field.select();
    },
    /** Ctrl+1…6. */
    choose(i) {
      press(FILTERS[i]);
      changed();
    },
    /** Every row again: no filter, no search. */
    reset() {
      press('all');
      field.value = '';
      search();
    },
    update(counts) {
      FILTERS.forEach((id, i) => {
        const text = counts ? `${strings[`filter.${id}`]} ${counts[id]}` : strings[`filter.${id}`];
        if (buttons[i].textContent !== text) buttons[i].textContent = text;
      });
    },
  };
}
