// The two steps that keep an alarm from being missed (artboard FirstRun). The page cannot open the
// settings of Windows, so the way there is written out.
import { el } from '../components/dom.js';

export function createSetup({ strings, done }) {
  const step = (name) => el('section', {}, el('h3', {}, strings[`setup.${name}.title`]), el('p', {}, strings[`setup.${name}.path`]),
    el('p', { class: 'secondary' }, strings[`setup.${name}.note`]));
  const button = el('button', { type: 'button', class: 'button' }, strings['setup.done']);
  button.addEventListener('click', done);
  const node = el('div', { class: 'setup', role: 'region', 'aria-labelledby': 'setup-title' },
    el('h2', { id: 'setup-title' }, strings['setup.title']),
    el('p', {}, strings['setup.why']),
    step('icon'),
    step('quiet'),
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
