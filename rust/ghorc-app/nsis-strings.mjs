// The texts of service-hooks.nsh from the string tables: `node rust/ghorc-app/nsis-strings.mjs` writes
// installer-strings.nsh. Russian goes as `${U+…}` escapes: Cyrillic is in strings.ru.json only.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const FILE = new URL('installer-strings.nsh', import.meta.url);
const NAMES = { notStopped: 'NOT_STOPPED', runAgain: 'RUN_AGAIN', stillRunning: 'STILL_RUNNING' };

const escape = (text) =>
  text
    .replace(/\$/g, '$$$$')
    .replace(/"/g, '$$\\"')
    .replace(/[^\x00-\x7f]/g, (c) => `\${U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}}`);

export function generate() {
  const table = (lang) => JSON.parse(readFileSync(new URL(`ui/strings.${lang}.json`, import.meta.url), 'utf8'));
  const tables = { EN: table('en'), RU: table('ru') };
  const lines = ['; Written by nsis-strings.mjs from ui/strings.*.json: do not edit.'];
  for (const [lang, strings] of Object.entries(tables))
    for (const [key, name] of Object.entries(NAMES))
      lines.push(`!define GHORC_${lang}_${name} "${escape(strings[`installer.${key}`])}"`);
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) writeFileSync(FILE, generate());
