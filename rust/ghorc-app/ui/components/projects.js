// The strip of the projects at the bottom (A20).
import { el, keyed } from './dom.js';
import { icon } from './icon.js';

export function createProjects({ strings }) {
  const node = el('div', { class: 'projects' });
  const update = keyed(node, (lines) =>
    lines.length === 0 ? [] : [
      el('div', { class: 'projects-title' }, strings['projects.title']),
      ...lines.map((line) =>
        el(
          'div',
          { class: 'project' },
          el('b', {}, line.project),
          el('span', {}, line.text ? `— ${line.text}` : '—'),
          line.chip ? el('span', { class: `chip tone-${line.chip.tone}` }, icon(line.chip.icon), line.chip.label) : null,
          line.note ? el('span', { class: 'secondary' }, line.note) : null,
        ),
      ),
    ],
  );
  return {
    node,
    update(lines) {
      node.hidden = lines.length === 0;
      update(lines);
    },
  };
}
