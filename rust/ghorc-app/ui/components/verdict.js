// The strip on top: sign, word, one reason, time; on a standing work also the reason lines (decision 3).
import { el, keyed } from './dom.js';
import { icon } from './icon.js';

export function createVerdict({ open, check }) {
  const host = el('div', { class: 'verdict', role: 'status' });
  let helpShown = false;
  let last = null;

  const update = keyed(host, ([card, help]) => {
    host.className = `verdict tone-${card.tone}`;
    host.classList.toggle('tall', card.lines.length > 0);
    host.setAttribute('aria-live', card.level === 'stall' || card.level === 'dead' ? 'assertive' : 'polite');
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
    update(card) {
      last = card;
      update([card, helpShown]);
    },
  };
}
