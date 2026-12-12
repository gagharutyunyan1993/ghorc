// The signs of the states (merged.md 6) on a 16-unit grid. The only place with the sizes of an SVG; the
// size on screen is a class of theme.css.
import { svg } from './dom.js';

const path = (d, extra = {}) => ['path', { d, ...extra }];
const ring = (r, extra = {}) => ['circle', { cx: 8, cy: 8, r, ...extra }];
const dot = (cy) => ['circle', { cx: 8, cy, r: '.4' }];
const solid = { fill: 'currentColor' };

const SHAPES = {
  check: [ring(6.4), path('M5 8.3L7.1 10.4L11 5.9')],
  warn: [path('M8 2.2L14.2 13.6H1.8Z'), path('M8 6.5V9.6'), dot(11.8)],
  stop: [path('M5.5 1.5H10.5L14.5 5.5V10.5L10.5 14.5H5.5L1.5 10.5V5.5Z'), path('M6 6L10 10M10 6L6 10')],
  question: [ring(6.4), path('M6.2 6.3A1.9 1.9 0 1 1 8.6 8C8.1 8.3 8 8.6 8 9.3'), dot(11.5)],
  play: [path('M5 3L13 8L5 13Z', solid)],
  pie: [ring(6), path('M8 8V2A6 6 0 0 1 14 8Z', solid)],
  dot: [ring(4, solid)],
  ring: [ring(5)],
  clock: [ring(6), path('M8 4.5V8H11')],
  pause: [path('M5.5 3.5V12.5M10.5 3.5V12.5')],
  diamond: [path('M8 1.8L14.2 8L8 14.2L1.8 8Z')],
  cross: [path('M4 4L12 12M12 4L4 12')],
  timer: [ring(6), path('M8 5V8L10 10M6 1.5H10')],
  square: [path('M3.5 3.5H12.5V12.5H3.5Z', solid)],
  bolt: [path('M9.5 1.5L4 9H8L6.5 14.5L12 7H8Z')],
  ban: [ring(6), path('M3.8 12.2L12.2 3.8')],
};

export function icon(name, size = '') {
  const node = svg('svg', { viewBox: '0 0 16 16', class: `icon ${size}`.trim(), 'aria-hidden': 'true' });
  for (const [tag, attributes] of SHAPES[name] ?? []) node.append(svg(tag, attributes));
  return node;
}
