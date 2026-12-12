// The tray icons: the shapes of the master SVGs (shapes.js, `npm run icons`) on a 16-unit grid, rasterised
// with 4x4 supersampling. Edges are snapped to whole pixels of the asked size.
import { SHAPES } from './shapes.js';

export const SIZES = [16, 20, 24, 32];
export const STATES = ['ok', 'attention', 'stall', 'draining', 'unreachable', 'updating', 'app'];

// Mirrored around the middle, so that a symmetric sign stays symmetric at 20 and 24 px.
const snap = (v, size) => (v <= 8 ? Math.round((v * size) / 16) : size - Math.round(((16 - v) * size) / 16));

/** A shape in pixels of `size`. A circle keeps its place: it is round at any size. */
function place(shape, size) {
  const k = size / 16;
  if (shape.kind === 'circle') return { ...shape, cx: shape.cx * k, cy: shape.cy * k, r: shape.r * k };
  if (shape.kind === 'poly') return { ...shape, points: shape.points.map(([x, y]) => [snap(x, size), snap(y, size)]) };
  const [left, top] = [snap(shape.x, size), snap(shape.y, size)];
  const [right, bottom] = [snap(shape.x + shape.w, size), snap(shape.y + shape.h, size)];
  return { ...shape, left, top, right, bottom, r: Math.min(shape.r * k, (right - left) / 2, (bottom - top) / 2) };
}

function covers(shape, x, y) {
  if (shape.kind === 'circle') return Math.hypot(x - shape.cx, y - shape.cy) <= shape.r;
  if (shape.kind === 'rect') {
    const { left, top, right, bottom, r } = shape;
    if (x < left || x > right || y < top || y > bottom) return false;
    const dx = Math.max(left + r - x, 0, x - right + r);
    const dy = Math.max(top + r - y, 0, y - bottom + r);
    return Math.hypot(dx, dy) <= r;
  }
  const p = shape.points;
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    if (p[i][1] > y !== p[j][1] > y && x < ((p[j][0] - p[i][0]) * (y - p[i][1])) / (p[j][1] - p[i][1]) + p[i][0]) {
      inside = !inside;
    }
  }
  return inside;
}

// The high-contrast masters are drawn for a dark taskbar: on a light one black and white change places.
const swapped = (shape) => ({ ...shape, fill: shape.fill.map((c) => 255 - c) });

function shapesOf(state, size, { dark, dots, contrast }) {
  const set = contrast ? SHAPES.contrast : SHAPES.color;
  const own = state === 'app' && !contrast && size > 32 ? set.appLarge : set[state];
  const all = dots ? [...own, ...set.stale] : own;
  return (contrast && !dark ? all.map(swapped) : all).map((s) => place(s, size));
}

/** RGBA, `size` x `size`. `dots` marks old data; `dark` is the taskbar theme, used in high contrast. */
export function pixels(state, size, { dark = true, dots = false, contrast = false } = {}) {
  const shapes = shapesOf(state, size, { dark, dots, contrast });
  const out = new Uint8Array(size * size * 4);
  const n = 4;
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const sum = [0, 0, 0];
      let hits = 0;
      for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
          const x = col + (i + 0.5) / n;
          const y = row + (j + 0.5) / n;
          let color = null;
          for (const shape of shapes) if (covers(shape, x, y)) color = shape.fill;
          if (!color) continue;
          hits++;
          for (let c = 0; c < 3; c++) sum[c] += color[c];
        }
      }
      if (!hits) continue;
      const at = (row * size + col) * 4;
      for (let c = 0; c < 3; c++) out[at + c] = Math.round(sum[c] / hits);
      out[at + 3] = Math.round((255 * hits) / (n * n));
    }
  }
  return out;
}

/** An ICO file with one 32-bit BMP per size. */
export function ico(state, sizes = SIZES) {
  const images = sizes.map((size) => {
    const rgba = pixels(state, size);
    const maskRow = Math.ceil(size / 32) * 4;
    const data = new Uint8Array(40 + size * size * 4 + maskRow * size);
    const view = new DataView(data.buffer);
    view.setUint32(0, 40, true);
    view.setInt32(4, size, true);
    view.setInt32(8, size * 2, true);
    view.setUint16(12, 1, true);
    view.setUint16(14, 32, true);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const from = (y * size + x) * 4;
        const to = 40 + ((size - 1 - y) * size + x) * 4;
        data.set([rgba[from + 2], rgba[from + 1], rgba[from], rgba[from + 3]], to);
      }
    }
    return { size, data };
  });
  const head = 6 + 16 * images.length;
  const out = new Uint8Array(head + images.reduce((sum, i) => sum + i.data.length, 0));
  const view = new DataView(out.buffer);
  view.setUint16(2, 1, true);
  view.setUint16(4, images.length, true);
  let offset = head;
  images.forEach(({ size, data }, i) => {
    const at = 6 + 16 * i;
    out[at] = size % 256;
    out[at + 1] = size % 256;
    view.setUint16(at + 4, 1, true);
    view.setUint16(at + 6, 32, true);
    view.setUint32(at + 8, data.length, true);
    view.setUint32(at + 12, offset, true);
    out.set(data, offset);
    offset += data.length;
  });
  return out;
}
