// The two steps that keep an alarm from being missed (artboard FirstRun). The page cannot open the
// settings of Windows, so the way there is written out.
import { el } from '../components/dom.js';

export function createSetup({ strings, language, done }) {
  const step = (name) => el('section', {}, el('h3', {}, strings[`setup.${name}.title`]), el('p', {}, strings[`setup.${name}.path`]),
    el('p', { class: 'secondary' }, strings[`setup.${name}.note`]));
  const button = el('button', { type: 'button', class: 'button' }, strings['setup.done']);
  button.addEventListener('click', done);
  const names = { system: strings['lang.system'], ...language.names };
  const select = el('select', { id: 'setup-lang', class: 'button' },
    ...Object.entries(names).map(([value, text]) => el('option', { value }, text)));
  select.value = language.saved;
  select.addEventListener('change', () => language.choose(select.value));
  const node = el('div', { class: 'setup', role: 'region', 'aria-labelledby': 'setup-title' },
    el('h2', { id: 'setup-title' }, strings['setup.title']),
    el('p', {}, strings['setup.why']),
    step('icon'),
    step('quiet'),
    el('p', {}, el('label', { for: 'setup-lang' }, `${strings['lang.label']}: `), select),
    el('div', {}, button, el('span', { class: 'secondary' }, ` ${strings['setup.again']}`)));
  node.hidden = true;
  return {
    node,
    show(shown) {
      node.hidden = !shown;
      if (shown) button.focus();
    },
    isShown: () => !node.hidden,
  };
}
