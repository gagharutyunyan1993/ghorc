// The strip on top: sign, word, one reason, time; on a standing work also the reason lines (decision 3).
import { announcement } from '../core/keys.js';
import { el, keyed } from './dom.js';
import { icon } from './icon.js';

export function createVerdict({ open, check }) {
  const host = el('div', { class: 'verdict' });
  // The strip changes every minute; the screen reader hears these two only, and only of a change.
  const polite = el('div', { class: 'spoken', role: 'status', 'aria-live': 'polite' });
  const urgent = el('div', { class: 'spoken', role: 'alert', 'aria-live': 'assertive' });
  let spoken = null;
  // A click on the strip leads to the first row that needs attention.
  host.addEventListener('click', (event) => {
    if (!event.target.closest('button')) open();
  });
  let helpShown = false;
  let last = null;

  const update = keyed(host, ([card, help]) => {
    host.className = `verdict tone-${card.tone}`;
    host.classList.toggle('tall', card.lines.length > 0);
    let button = null;
    if (card.button) {
      button = el('button', { type: 'button', class: 'button outline' }, card.button.label);
      button.addEventListener('click', () => {
        if (card.button.action === 'open') open();
        else if (card.button.action === 'check') check();
        else {
          helpShown = !helpShown;
          update([last, helpShown]);
        }
      });
    }
    const head = el(
      'div',
      { class: 'verdict-head' },
      icon(card.icon, 'large'),
      el('span', { class: 'verdict-word' }, card.word),
      el('span', { class: 'verdict-text', title: card.text }, card.text),
      el('span', {}, card.right),
      button,
    );
    const lines = card.lines.map((line) => el('div', { class: 'verdict-line' }, line));
    return [head, ...lines, help && card.help ? el('div', { class: 'verdict-line help' }, card.help) : null];
  });

  return {
    node: host,
    spoken: [polite, urgent],
    update(card) {
      last = card;
      const said = announcement(card);
      if (said.key !== spoken) {
        spoken = said.key;
        polite.textContent = said.urgent ? '' : said.text;
        urgent.textContent = said.urgent ? said.text : '';
      }
      update([card, helpShown]);
    },
  };
}
