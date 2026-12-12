// Writes the ICO files of the window from the shapes of rust/ghorc-app/ui/core/draw.js.
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const app = path.join(__dirname, '..', 'rust', 'ghorc-app');

(async () => {
  const { ico, STATES } = await import(pathToFileURL(path.join(app, 'ui', 'core', 'draw.js')));
  for (const state of STATES) {
    fs.writeFileSync(path.join(app, 'icons', `${state === 'app' ? 'icon' : state}.ico`), ico(state));
  }
  console.log(`${STATES.length} icons written`);
})();
