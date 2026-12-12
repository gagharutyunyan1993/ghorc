// Contrast of the text/background pairs of theme.css in both themes. usage: node xp/s4-w5-contrast.mjs [css]
import { readFileSync } from 'node:fs';

const css = readFileSync(process.argv[2] ?? 'rust/ghorc-app/ui/theme.css', 'utf8');
const [light, dark] = css.split('@media (prefers-color-scheme: dark)').map((part) =>
  Object.fromEntries([...part.matchAll(/--([\w-]+): (#[0-9A-Fa-f]{6});/g)].map((m) => [m[1], m[2]])),
);
const lum = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const PAIRS = [
  ...['page', 'surface', 'selected', 'button'].map((back) => ['text', back]),
  ...['page', 'surface', 'selected', 'button'].map((back) => ['secondary', back]),
  ...['ok', 'warn', 'blue', 'gray', 'bad', 'stop'].map((tone) => [`${tone}-text`, `${tone}-back`]),
];
let failed = false;
for (const [name, theme] of [['light', light], ['dark', { ...light, ...dark }]]) {
  const all = PAIRS.map(([fg, bg]) => [ratio(theme[fg], theme[bg]), `${fg} on ${bg}`]).sort((a, b) => a[0] - b[0]);
  console.log(name, `pairs ${all.length}, worst ${all[0][0].toFixed(2)} (${all[0][1]}), best ${all.at(-1)[0].toFixed(2)}`);
  if (all[0][0] < 4.5) failed = true;
}
process.exit(failed ? 1 : 0);
