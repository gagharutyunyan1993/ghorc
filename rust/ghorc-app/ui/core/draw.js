// The tray icons (design merged.md 4, artboard Icons): shapes on a 16-unit grid, rasterised with 4x4
// supersampling. One source for the runtime icons and for the ICO files (scripts/make-app-icons.cjs).

export const SIZES = [16, 20, 24, 32];
export const STATES = ['ok', 'attention', 'stall', 'draining', 'unreachable', 'updating', 'app'];

const circle = (cx, cy, r, fill) => ({ kind: 'circle', cx, cy, r, fill });
const poly = (points, fill) => ({ kind: 'poly', points, fill });
const line = (points, width, fill) => ({ kind: 'line', points, width, fill });

const WHITE = [255, 255, 255];
const DARK = [26, 26, 26];
const AMBER = [242, 176, 30];

function arc(cx, cy, r, from, to, steps = 24) {
  return Array.from({ length: steps + 1 }, (_, i) => {
    const a = from + ((to - from) * i) / steps;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  });
}

const RING = [
  ...arc(8, 8, 7, 0.52, 5.32),
  [12.1, 0.9], [14.1, 5.5], [9.2, 6], [9.8, 5],
  ...arc(8, 8, 3.5, 5.27, 0.55),
];

// The first shape is the outline that gets the edge against the taskbar.
const SHAPES = {
  ok: [
    circle(8, 8, 7, [46, 158, 79]),
    line([[4.6, 8.2], [7, 10.6], [11.4, 5.6]], 1.8, WHITE),
  ],
  attention: [
    poly([[8, 0.9], [15.2, 14.6], [0.8, 14.6]], AMBER),
    line([[8, 5.6], [8, 9.8]], 1.8, DARK),
    circle(8, 12.3, 1, DARK),
  ],
  stall: [
    poly([[5.1, 0.9], [10.9, 0.9], [15.1, 5.1], [15.1, 10.9], [10.9, 15.1], [5.1, 15.1], [0.9, 10.9], [0.9, 5.1]],
      [209, 52, 56]),
    line([[5.4, 5.4], [10.6, 10.6]], 2, WHITE),
    line([[10.6, 5.4], [5.4, 10.6]], 2, WHITE),
  ],
  draining: [
    circle(8, 8, 7, AMBER),
    line([[6.1, 4.5], [6.1, 11.5]], 2.2, DARK),
    line([[9.9, 4.5], [9.9, 11.5]], 2.2, DARK),
  ],
  unreachable: [
    poly([[8, 0.7], [15.3, 8], [8, 15.3], [0.7, 8]], [110, 110, 110]),
    line([...arc(8.1, 6.3, 1.9, Math.PI, Math.PI * 2.4, 16), [8.2, 8.4], [8, 9.3]], 1.5, WHITE),
    circle(8, 11.4, 0.9, WHITE),
  ],
  updating: [poly(RING, [138, 138, 138])],
  // Neutral, no state sign (decision 9): a rounded square with two lines.
  app: [
    poly([...arc(4, 4, 3, Math.PI, Math.PI * 1.5, 6), ...arc(12, 4, 3, Math.PI * 1.5, Math.PI * 2, 6),
      ...arc(12, 12, 3, 0, Math.PI / 2, 6), ...arc(4, 12, 3, Math.PI / 2, Math.PI, 6)], [59, 106, 154]),
    line([[4.5, 6], [11.5, 6]], 1.6, WHITE),
    line([[4.5, 10], [9.5, 10]], 1.6, WHITE),
  ],
};

// Three dots at the bottom right: the last answer is getting old.
const DOTS = [7, 10.4, 13.8].flatMap((x) => [circle(x, 13.9, 1.9, DARK), circle(x, 13.9, 1.2, WHITE)]);

function segmentDistance(x, y, [ax, ay], [bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}

// Signed distance to a filled shape: negative inside.
function distance(shape, x, y) {
  if (shape.kind === 'circle') return Math.hypot(x - shape.cx, y - shape.cy) - shape.r;
  const p = shape.points;
  let best = Infinity;
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    best = Math.min(best, segmentDistance(x, y, p[j], p[i]));
    if (p[i][1] > y !== p[j][1] > y && x < ((p[j][0] - p[i][0]) * (y - p[i][1])) / (p[j][1] - p[i][1]) + p[i][0]) {
      inside = !inside;
    }
  }
  return inside ? -best : best;
}

function covers(shape, x, y) {
  if (shape.kind !== 'line') return distance(shape, x, y) <= 0;
  const p = shape.points;
  return p.some((b, i) => i > 0 && segmentDistance(x, y, p[i - 1], b) <= shape.width / 2);
}

function colorAt(x, y, shapes, edge, dots) {
  let color = null;
  for (const shape of shapes) if (covers(shape, x, y)) color = shape.fill;
  if (Math.abs(distance(shapes[0], x, y)) <= edge.width / 2) color = edge.fill;
  for (const shape of dots) if (covers(shape, x, y)) color = shape.fill;
  return color;
}

/** RGBA, `size` x `size`. `dark` is the taskbar theme the edge is for. */
export function pixels(state, size, { dark = true, dots = false } = {}) {
  const edge = dark ? { width: 1, fill: WHITE } : { width: 1.2, fill: DARK };
  const out = new Uint8Array(size * size * 4);
  const n = 4;
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const sum = [0, 0, 0];
      let hits = 0;
      for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
          const x = ((col + (i + 0.5) / n) * 16) / size;
          const y = ((row + (j + 0.5) / n) * 16) / size;
          const color = colorAt(x, y, SHAPES[state], edge, dots ? DOTS : []);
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
    out[at] = size;
    out[at + 1] = size;
    view.setUint16(at + 4, 1, true);
    view.setUint16(at + 6, 32, true);
    view.setUint32(at + 8, data.length, true);
    view.setUint32(at + 12, offset, true);
    out.set(data, offset);
    offset += data.length;
  });
  return out;
}
