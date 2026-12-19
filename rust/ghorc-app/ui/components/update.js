// The banner above the verdict while a newer version lies in the plugin cache.
import { el, keyed } from './dom.js';

export function createBanner({ copy }) {
  const host = el('div', { class: 'update', role: 'status' });
  host.hidden = true;
  const build = keyed(host, (model) => {
    const button = el('button', { type: 'button', class: 'button outline' }, model.button);
    button.addEventListener('click', copy);
    return [el('span', { class: 'update-text' }, model.text), button];
  });
  return {
    node: host,
    update(model) {
      host.hidden = !model;
      if (model) build(model);
    },
  };
}
