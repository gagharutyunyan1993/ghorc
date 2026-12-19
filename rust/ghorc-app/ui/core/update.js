// The banner "version X is there" with the command for an administrator terminal (docs/v2/update.md).
// The window runs with the highest rights and the plugin cache is written without them, so it starts
// nothing out of it: the button only copies the command. No DOM: `invoke` and the time come from outside.
import { fill } from './tray.js';

export const CHECK_MS = 600_000;

export function createUpdater({ invoke, strings, now, changed = () => {}, failed = () => {} }) {
  let found = null;
  let service = null;
  let asked = 0;
  let copied = false;

  /** At the first answer of the service, then every ten minutes and after its version changes. */
  async function check(serving) {
    if (!serving || (serving === service && now() - asked < CHECK_MS)) return;
    service = serving;
    asked = now();
    try {
      const next = await invoke('update', { service });
      if (next?.version !== found?.version) copied = false;
      found = next;
      changed();
    } catch (e) {
      failed(e);
    }
  }

  async function copy() {
    if (!found) return;
    try {
      await invoke('copy_plain', { text: found.command });
      copied = true;
      changed();
    } catch (e) {
      failed(e);
    }
  }

  /** `null`, or what the banner says. */
  function model() {
    if (!found) return null;
    const text = fill(strings[copied ? 'update.copied' : 'update.available'], found);
    return { text, button: strings['update.button'] };
  }

  return { check, copy, model };
}
