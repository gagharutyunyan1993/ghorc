// The panel of one row (artboards Task and Queue): facts, the output of a run, the buttons under it.
import { el, keyed } from './dom.js';
import { icon } from './icon.js';
import { createJournalView } from './journal.js';

export function createPanel({ strings, close, older, away, end, follow, copy, cancel }) {
  const head = el('div', { class: 'panel-head' });
  const x = el('button', { type: 'button', class: 'button close' }, strings['panel.close']);
  x.addEventListener('click', close);
  const about = el('div', { class: 'panel-about' });
  const plaque = el('div', { class: 'plaque tone-warn' }, strings['journal.plaque']);
  const journal = createJournalView({ strings, older, away, end });
  const following = el('button', { type: 'button', class: 'button' }, strings['journal.follow']);
  following.addEventListener('click', follow);
  const copying = el('button', { type: 'button', class: 'button' }, strings['journal.copy']);
  copying.addEventListener('click', () => copy(journal.selection()));
  const hint = el('div', { class: 'secondary small' }, strings['journal.copyNote']);
  const tools = el('div', { class: 'panel-buttons' }, following, copying);
  const status = el('div', { class: 'panel-status', role: 'status' });
  const removing = el('button', { type: 'button', class: 'button danger' });
  removing.addEventListener('click', cancel);
  const node = el('aside', { class: 'panel', 'aria-label': strings['panel.label'], tabindex: '-1' },
    el('div', { class: 'panel-top' }, head, x), about, plaque, journal.node, tools, hint, status, removing);
  node.hidden = true;

  const drawHead = keyed(head, (model) => [
    el('span', { class: `chip tone-${model.chip.tone}` }, icon(model.chip.icon), model.chip.label),
  ]);
  const drawAbout = keyed(about, (model) => [
    el('h2', { title: model.title }, model.title),
    el('div', { class: 'secondary' }, model.subtitle),
    model.why ? el('div', {}, el('div', { class: 'label' }, model.why.label), el('div', {}, model.why.text)) : null,
    el('dl', {}, ...model.facts.map((f) => el('div', {}, el('dt', {}, f.label), el('dd', {}, f.value)))),
    model.note ? el('div', { class: 'secondary' }, model.note) : null,
  ]);

  /** New lines, or following switched on or off. */
  function output(of) {
    following.setAttribute('aria-pressed', String(of.follow));
    journal.update(of);
  }

  return {
    node,
    journal,
    output,
    /** `model` of core/detail.js; `output` the journal of the run or `null`. */
    update(model, { output: journalOf, isStale, message }) {
      node.hidden = !model;
      if (!model) return;
      drawHead({ chip: model.chip });
      drawAbout({ ...model, chip: null, cancel: null });
      for (const part of [plaque, journal.node, tools, hint]) part.hidden = !journalOf;
      removing.hidden = !model.cancel;
      if (model.cancel) {
        removing.textContent = model.cancel.label;
        removing.disabled = isStale;
      }
      const note = message || (model.cancel && isStale ? strings['cancel.stale'] : '');
      if (status.textContent !== note) status.textContent = note;
    },
  };
}
