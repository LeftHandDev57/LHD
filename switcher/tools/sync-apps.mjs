// Copies the app list from /apps.json into switcher/v1.js (between the APPS markers),
// so the switcher needs no cross-origin fetch. Run after editing apps.json:
//   node switcher/tools/sync-apps.mjs          rewrite v1.js
//   node switcher/tools/sync-apps.mjs --check  exit 1 if v1.js is out of date
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
export const APPS_JSON = here('../../apps.json');
export const SCRIPT = here('../v1.js');
const MARKERS = /\/\*APPS:BEGIN\*\/[\s\S]*?\/\*APPS:END\*\//;

export function appsFromJson(text) {
  const data = JSON.parse(text);
  if (!data || data.version !== 1 || !Array.isArray(data.apps)) throw new Error('apps.json must be {"version":1,"apps":[...]}');
  // Only the fields the switcher draws; the launcher keeps more in apps.json (signInUrl, status, privacy...).
  // `short` (tile label), `group`, `mark` and `color` are optional: without them an app goes under "Apps" with its first letter.
  return data.apps.map(({ id, name, short, url, group, mark, color, description, tagline }) =>
    JSON.parse(JSON.stringify({ id, name, short, url, group, mark, color, description: description ?? tagline })));
}

export function withApps(script, apps) {
  if (!MARKERS.test(script)) throw new Error('APPS markers not found in v1.js');
  const body = JSON.stringify(apps, null, 2).replace(/\n/g, '\n  ');
  return script.replace(MARKERS, () => `/*APPS:BEGIN*/${body}/*APPS:END*/`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const script = readFileSync(SCRIPT, 'utf8');
  const next = withApps(script, appsFromJson(readFileSync(APPS_JSON, 'utf8')));
  if (process.argv.includes('--check')) {
    if (next !== script) { console.error('switcher/v1.js is out of date: run node switcher/tools/sync-apps.mjs'); process.exit(1); }
    console.log('switcher/v1.js matches apps.json');
  } else if (next !== script) {
    writeFileSync(SCRIPT, next);
    console.log('switcher/v1.js updated from apps.json');
  } else {
    console.log('switcher/v1.js already matches apps.json');
  }
}
