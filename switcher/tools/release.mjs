// Freezes the current switcher/v1.js as an immutable release, for pages that pin the
// script with Subresource Integrity (the mail app does: any script there can reach the
// person's mail token, so a change to lefthanddev.com must never reach it silently).
//   node switcher/tools/release.mjs 1.0.1
// Writes switcher/v<version>.js (refuses to overwrite) and records its sha384 in
// switcher/integrity.json. Published files are never edited; the tests check every
// recorded hash. A pinned page moves to a new release only by changing its own tag.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
export const DIR = here('../');
export const INTEGRITY = here('../integrity.json');
const VERSION_RE = /^1\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export const sri = (bytes) => 'sha384-' + createHash('sha384').update(bytes).digest('base64');
export const fileFor = (version) => `v${version}.js`;

export function readIntegrity() {
  return existsSync(INTEGRITY) ? JSON.parse(readFileSync(INTEGRITY, 'utf8')) : { latest: null, releases: {} };
}

const newer = (a, b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const version = process.argv[2] || '';
  if (!VERSION_RE.test(version)) { console.error('usage: node switcher/tools/release.mjs 1.<minor>.<patch>'); process.exit(2); }
  const data = readIntegrity();
  const file = fileFor(version);
  if (data.releases[version] || existsSync(DIR + file)) { console.error(`${file} already exists; releases are never changed`); process.exit(1); }
  if (data.latest && !newer(version, data.latest)) { console.error(`${version} must be newer than ${data.latest}`); process.exit(1); }
  const bytes = readFileSync(DIR + 'v1.js');
  writeFileSync(DIR + file, bytes, { flag: 'wx' });
  data.releases[version] = { file, integrity: sri(bytes) };
  data.latest = version;
  writeFileSync(INTEGRITY, JSON.stringify(data, null, 2) + '\n');
  console.log(`released ${file}\n<script src="https://lefthanddev.com/switcher/${file}" integrity="${data.releases[version].integrity}" crossorigin="anonymous" defer></script>`);
}
