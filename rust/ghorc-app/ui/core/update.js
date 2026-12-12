// The banner "version X is there" and the run of `ghorc update` behind its button (docs/v2/update.md).
// No DOM: `invoke` and the time come from outside.
import { fill } from './tray.js';

export const CHECK_MS = 600_000;
// How `ghorc update` begins its lines (rust/ghorc/src/update.rs).
const WAITING = 'waiting for the attempts: ';
const INSTALLING = 'installing ghorc ';
const BUSY = 'another ghorc update is running';

export function createUpdater({ invoke, strings, now, changed = () => {}, failed = () => {} }) {
  let version = null;
  let service = null;
  let asked = 0;
  let running = false;
  let line = '';
  /** Only the end of the process says that an update has failed. */
  let broken = false;

  /** At the first answer of the service, then every ten minutes and after its version changes. */
  async function check(serving) {
    if (running || !serving || (serving === service && now() - asked < CHECK_MS)) return;
    service = serving;
    asked = now();
    try {
      version = await invoke('update', { service, start: false });
      changed();
    } catch (e) {
      failed(e);
    }
  }

  async function start() {
    if (running || !version) return;
    running = true;
    line = '';
    broken = false;
    changed();
    try {
      // Nothing newer any more: the cache has changed under the banner.
      if (!(await invoke('update', { service, start: true }))) ended(0);
    } catch (e) {
      line = String(e);
      ended(1);
    }
  }

  function heard(text) {
    line = text;
    // A page loaded anew (a change of the language) has forgotten the run: these lines say it goes on.
    running ||= text.startsWith(WAITING) || text.startsWith(INSTALLING);
    changed();
  }

  /** `ghorc update` ended with `code` while the window is still there. */
  function ended(code) {
    running = false;
    broken = code !== 0;
    asked = 0;
    changed();
  }

  /** `null`, or what the banner says; `button` is `null` while the update runs. */
  function model() {
    if (running) {
      let text = strings['update.starting'];
      if (line.startsWith(WAITING)) text = fill(strings['update.waiting'], { names: line.slice(WAITING.length) });
      if (line.startsWith(INSTALLING)) text = strings['update.installing'];
      return { text, button: null };
    }
    if (!version) return null;
    const button = strings['update.button'];
    if (line === BUSY) return { text: strings['update.busy'], button };
    const key = broken ? 'update.failed' : 'update.available';
    return { text: `${fill(strings[key], { version })} ${line}`.trim(), button };
  }

  return { check, start, heard, ended, model, isRunning: () => running };
}
