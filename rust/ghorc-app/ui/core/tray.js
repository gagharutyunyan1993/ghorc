// The tray icon, its tooltip and menu (merged.md 4). `view` is pure; `createTray` drives the plugins it is
// given. No DOM.
import { pixels, SIZES } from './draw.js';
import { alarmLine } from './level.js';

export const TOOLTIP_MAX = 127;
const NAME_MAX = 40;
const NAME_MIN = 12;
const ITEMS_MAX = 3;
export const TRAY_ID = 'ghorc';
const PLURALS = {};

/** The plural form of the table's language: `one`, `few` or `many` (the `other` of English is `many`). */
export function form(t, count) {
  const code = t['lang.code'];
  const found = (PLURALS[code] ??= new Intl.PluralRules(code)).select(count);
  return found === 'other' ? 'many' : found;
}

export function fill(template, values = {}) {
  return template.replace(/\{(\w+)\}/g, (_, key) => values[key]);
}

/** Cut in the middle with an ellipsis, on whole characters; `max` counts UTF-16 units as Windows does. */
export function middle(text, max) {
  if (text.length <= max) return text;
  const chars = Array.from(text);
  let head = '';
  let tail = '';
  for (let i = 0, j = chars.length - 1; i <= j; ) {
    const fromHead = head.length <= tail.length;
    const next = fromHead ? chars[i] : chars[j];
    if (head.length + tail.length + next.length > max - 1) break;
    if (fromHead) {
      head += next;
      i++;
    } else {
      tail = next + tail;
      j--;
    }
  }
  return `${head}…${tail}`;
}

export function clock(ms) {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':');
}

export const clockSeconds = (ms) => `${clock(ms)}:${String(new Date(ms).getSeconds()).padStart(2, '0')}`;

/** The key of a problem's phrase: a service that keeps falling (red) has its own words. */
export function problemKey(p, strings) {
  return p.kind === 'restarts' && p.red ? `problem.restartsRed.${form(strings, p.count)}` : `problem.${p.kind}`;
}

function problemText(p, strings, max = NAME_MAX) {
  const names = { project: middle(p.project ?? '', max), task: middle(p.task ?? '', max) };
  return fill(strings[problemKey(p, strings)] ?? strings['problem.other'], { ...p, ...names });
}

/** `[head, rest]` of the tooltip from the last snapshot; "updating…" goes after the head. */
function sentences(seen, strings, max) {
  const head = strings[`head.${seen.level}`];
  const rest = [];
  const { counts, waiting, closing, problems } = seen;
  const [first, ...more] = problems;
  if (seen.level === 'stall' || seen.level === 'attention') {
    const alarm = seen.level === 'stall' ? alarmLine(first.notified, strings) : null;
    // A command that failed has a long phrase: the head then names the stall in short (merged.md 4).
    if (alarm && (first.notified.last_exit_code ?? 0) !== 0) {
      const key = first.project ? 'head.stallShort' : 'head.stallShortNoProject';
      return [fill(strings[key], { project: middle(first.project, max), minutes: first.minutes }), alarm];
    }
    rest.push(problemText(first, strings, max));
    if (more.length) rest.push(fill(strings['tip.more'], { count: more.length }));
    if (alarm) {
      rest.push(alarm);
    } else if (waiting.length) {
      rest.push(fill(strings[`tip.waitingCount.${form(strings, waiting.length)}`], { count: waiting.length }));
    }
  } else if (seen.level === 'draining') {
    if (closing.left === null) rest.push(fill(strings['tip.runningOnly'], counts));
    else rest.push(fill(strings['tip.running'], counts), fill(strings['tip.left'], closing));
  } else if (waiting.length) {
    rest.push(fill(strings['tip.waiting'], { name: middle(waiting[0], max) }));
  } else if (counts.running || counts.queued) {
    rest.push(fill(strings['tip.counts'], counts));
  } else {
    rest.push(strings['tip.empty']);
  }
  const since = seen.level === 'draining' && closing.since !== null;
  return [since ? fill(strings['head.drainingSince'], { time: clock(closing.since) }) : head, rest.join(' ')];
}

export function view({ level, dots, age, okAt, seen }, strings) {
  const seconds = Math.floor(age / 1000);
  const minutes = Math.floor(age / 60_000);
  const was = seen && ['unreachable', 'dead'].includes(level)
    ? fill(strings['tip.was'], { word: strings[`word.${seen.level}`], time: clock(okAt) })
    : null;
  let icon = level;
  let tooltip;
  let now;
  if (level === 'updating') {
    tooltip = strings['tip.updating'];
    now = strings['word.updating'];
  } else if (level === 'unreachable' || level === 'dead') {
    icon = level === 'dead' ? 'stall' : 'unreachable';
    tooltip = level === 'dead'
      ? fill(strings['tip.dead'], { minutes })
      : minutes < 2
        ? fill(strings['tip.unreachableS'], { seconds })
        : fill(strings['tip.unreachableM'], { minutes });
    now = level === 'dead' ? fill(strings['now.dead'], { minutes }) : strings['word.unreachable'];
    if (was) tooltip += ` ${was}`;
  } else if (!seen) {
    icon = 'unreachable';
    tooltip = dots ? fill(strings['tip.startingS'], { seconds }) : strings['tip.starting'];
    now = strings['word.starting'];
  } else {
    // A phrase too long for Windows loses letters of the names, never of its own words. Before a name
    // gets shorter than NAME_MIN the note of staleness goes: the icon has its dots.
    for (let max = NAME_MAX, note = dots; ; max--) {
      let [head, rest] = sentences(seen, strings, max);
      if (note) head += ` ${fill(strings['tip.stale'], { seconds })}`;
      tooltip = `${head}. ${rest}`.trim();
      if (tooltip.length <= TOOLTIP_MAX || max === 1) break;
      if (note && max <= NAME_MIN) [note, max] = [false, NAME_MAX + 1];
    }
    now = strings[`word.${level}`];
  }
  const items = (seen?.problems ?? []).slice(0, ITEMS_MAX).map((p) => problemText(p, strings));
  for (const name of (seen?.waiting ?? []).slice(0, ITEMS_MAX)) {
    items.push(fill(strings['tip.waiting'], { name: middle(name, NAME_MAX) }));
  }
  return {
    icon,
    dots,
    tooltip: middle(tooltip, TOOLTIP_MAX),
    now: fill(strings['menu.now'], { word: now }),
    was,
    items: level === 'updating' ? [] : items,
  };
}

export const iconSize = (scale) => SIZES.find((s) => s >= Math.round(16 * scale)) ?? SIZES.at(-1);

/**
 * `api` has `TrayIcon`, `Menu`, `Image` of Tauri; `autostart` has `enable`, `disable`, `isEnabled`;
 * `look()` returns `{dark, scale, contrast}`. `update` may be called at any rate: only changes reach the plugins.
 */
export function createTray({ api, autostart, strings, open, quit, setup = () => {}, look, failed = () => {} }) {
  const images = new Map();
  let tray = null;
  let menu = null;
  let shown = {};
  let latest = null;
  let running = null;
  // The mark of the autostart item, asked only when the menu is built: not on every update.
  let checked = false;
  // How many times a rebuild was asked for past the view; `shown.asked` is the last one done.
  let asks = 0;

  async function image(icon, dots) {
    const { dark, scale, contrast = false } = look();
    const size = iconSize(scale);
    const key = `${icon} ${size} ${dark} ${dots} ${contrast}`;
    if (!images.has(key)) images.set(key, await api.Image.new(pixels(icon, size, { dark, dots, contrast }), size, size));
    return { key, image: images.get(key) };
  }

  async function toggle() {
    if (await autostart.isEnabled()) await autostart.disable();
    else await autostart.enable();
    await refreshMenu();
  }

  // Ids are never reused: closing the old menu drops the handlers of its ids, also those of a new menu.
  let built = 0;
  async function buildMenu(v) {
    const own = (id) => `${id}-${built}`;
    built++;
    checked = await autostart.isEnabled().catch(() => false);
    const info = (id, text) => ({ id: own(id), text, enabled: false });
    const separator = { item: 'Separator' };
    return api.Menu.new({
      items: [
        { id: own('open'), text: strings['tray.open'], action: open },
        info('now', v.now),
        ...(v.was ? [info('was', v.was)] : []),
        ...v.items.map((text, i) => ({ id: own(`item${i}`), text, action: open })),
        separator,
        { id: own('setup'), text: strings['tray.setup'], action: setup },
        { id: own('autostart'), text: strings['tray.autostart'], checked, action: () => toggle().catch(failed) },
        { id: own('quit'), text: strings['tray.quit'], action: quit },
      ],
    });
  }

  async function apply(v) {
    const picture = await image(v.icon, v.dots);
    const menuKey = JSON.stringify([v.now, v.was, v.items]);
    let next = null;
    const asked = asks;
    if (menuKey !== shown.menu || asked !== shown.asked) next = await buildMenu(v);
    try {
      await put(v, picture, next);
    } catch (e) {
      // The next update builds another one: this one would only pile up.
      await next?.close().catch(() => {});
      throw e;
    }
    if (next) {
      await menu?.close();
      menu = next;
    }
    shown = { icon: picture.key, tooltip: v.tooltip, menu: menuKey, asked };
  }

  async function put(v, picture, next) {
    if (!tray) {
      // The tray lives in Rust: a reload of the page must remove the old icon first.
      await api.TrayIcon.removeById(TRAY_ID).catch(() => {});
      tray = await api.TrayIcon.new({
        id: TRAY_ID,
        icon: picture.image,
        tooltip: v.tooltip,
        menu: next,
        showMenuOnLeftClick: false,
        action: (event) => {
          if (event.type === 'Click' && event.button === 'Left' && event.buttonState === 'Up') open();
        },
      });
    } else {
      if (picture.key !== shown.icon) await tray.setIcon(picture.image);
      if (v.tooltip !== shown.tooltip) await tray.setTooltip(v.tooltip);
      if (next) await tray.setMenu(next);
    }
  }

  // One update at a time; while it runs only the newest view waits.
  function update(v) {
    latest = v;
    running ??= (async () => {
      let done = null;
      while (done !== latest || shown.asked !== asks) {
        done = latest;
        await apply(done);
      }
    })()
      .catch(failed)
      .finally(() => {
        running = null;
      });
    return running;
  }

  /** The entry was changed past the menu: build it again. */
  function refreshMenu() {
    asks++;
    return latest ? update(latest) : Promise.resolve();
  }

  return { update, refreshMenu };
}

/** The autostart entry is set once, at the first start; a later "off" of the owner stays. */
export async function firstRun(storage, autostart) {
  if (storage.getItem('autostart.first') !== null) return;
  await autostart.enable();
  storage.setItem('autostart.first', 'done');
}
