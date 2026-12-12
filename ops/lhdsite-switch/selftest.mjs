// Self-test for the proposed middleware (node selftest.mjs): every row of SWITCH.md §1, with stubbed env and next.
// Runs from the proposal folder (lhd-pages/) or from the LHD repo as ops/lhdsite-switch/selftest.mjs.
import { existsSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const root = existsSync(new URL('./functions/_middleware.js', import.meta.url)) ? new URL('./', import.meta.url) : new URL('../../', import.meta.url);
const src = readFileSync(new URL('functions/_middleware.js', root), 'utf8');
// A fresh copy of the module for each env, so its 30 s memo of the switch never carries over between cases.
let n = 0;
const load = () => import('data:text/javascript;base64,' + Buffer.from(src + `\n// ${n++}`).toString('base64'));
const { isLhdsitePath } = await load();
const routes = JSON.parse(readFileSync(new URL('_routes.json', root), 'utf8'));

const TEST = 'x'.repeat(40);
let reads = 0;
const kv = (state) => ({ get: async (k, o) => { reads++; assert.equal(k, 'state'); assert.equal(o.type, 'json'); return state; } });
let seen;
const env = (state, binding = async (r) => { seen = r; return new Response('lhdsite', { status: 200, headers: [['set-cookie', 'a=1'], ['set-cookie', 'b=2']] }); }) => ({ LHDSITE: { fetch: binding }, LHD_SWITCH: kv(state) });
const mods = new Map();
const run = async (url, e, init = {}) => {
  seen = null;
  if (!mods.has(e)) mods.set(e, await load());
  const res = await mods.get(e).onRequest({ request: new Request(url, { redirect: 'manual', ...init }), env: e, next: async () => new Response('pages') });
  return { body: await res.text(), status: res.status, res };
};
const ON = env({ on: true });

const LHDSITE = ['/', '/?utm_source=x&fbclid=y', '/?_rsc=ab1', '/about', '/about?x=1', '/contact', '/apps', '/apps?_rsc=1', '/accessibility', '/icon.svg', '/icon.svg?v=1', '/icon-dark.svg', '/_next/static/chunks/a.js?dpl=z', '/api/images/products/lhd/logo.svg', '/api/health', '/api/auth/session'];
const PAGES = ['/apps.json', '/apps/rashio', '/apps/', '/switcher/v1.js', '/switcher/integrity.json', '/privacy', '/privacy/rashio', '/privacy.html', '/terms', '/terms.html', '/about.html', '/index.html', '/about/', '/contact/', '/sitemap.xml', '/robots.txt', '/favicon.ico', '/favicon.svg', '/apple-touch-icon.png', '/fonts/x.woff2', '/img/a.webp', '/site.css', '/site.js', '/404', '/nope', '/signup', '/icon.svgx', '/x/icon.svg', '/_next', '/api', '/aboutx', '/apps.html'];

for (const p of LHDSITE) {
  assert.equal((await run('https://lefthanddev.com' + p, ON)).body, 'lhdsite', p);
  assert.equal(seen.url, 'https://lefthanddev.com' + p, `${p}: the URL is kept, query included`);
}
for (const p of PAGES) assert.equal((await run('https://lefthanddev.com' + p, ON)).body, 'pages', p);

// _routes.json names the same paths (Pages' own matching ignores the query).
const routeMatch = (p) => routes.include.some((r) => (r.endsWith('/*') ? p.startsWith(r.slice(0, -1)) : p === r));
for (const p of LHDSITE) assert.ok(routeMatch(new URL('https://x' + p).pathname), `_routes.json misses ${p}`);
for (const p of PAGES) assert.equal(routeMatch(p) && isLhdsitePath(p), false, `${p} would run the Function and forward`);
assert.deepEqual(routes.exclude, []);

// The method, body and redirect mode go through; every Set-Cookie comes back.
const post = await run('https://lefthanddev.com/api/newsletter', ON, { method: 'POST', body: '{"email":"a@example.com"}', headers: { 'content-type': 'application/json', origin: 'https://lefthanddev.com' } });
assert.equal(post.body, 'lhdsite');
assert.equal(seen.method, 'POST');
assert.equal(await seen.text(), '{"email":"a@example.com"}');
assert.equal(seen.redirect, 'manual');
assert.deepEqual(post.res.headers.getSetCookie(), ['a=1', 'b=2']);

// The switch: off or missing → today's site; the test cookie only with a long enough value; never on other hosts.
for (const st of [null, {}, { on: false }, { on: 'true' }, { on: 1 }, 'on', []]) assert.equal((await run('https://lefthanddev.com/', env(st))).body, 'pages', JSON.stringify(st));
assert.equal((await run('https://lefthanddev.com/', { LHDSITE: ON.LHDSITE })).body, 'pages', 'no KV binding');
assert.equal((await run('https://lefthanddev.com/', { LHD_SWITCH: kv({ on: true }) })).body, 'pages', 'no service binding');
// A KV read that fails is off.
assert.equal((await run('https://lefthanddev.com/', { LHDSITE: ON.LHDSITE, LHD_SWITCH: { get: async () => { throw new Error('kv'); } } })).body, 'pages', 'KV error');
const T = env({ on: false, test: TEST });
assert.equal((await run('https://lefthanddev.com/', T, { headers: { cookie: `a=b; lhd_switch_test=${TEST}` } })).body, 'lhdsite');
assert.equal((await run('https://lefthanddev.com/', T, { headers: { cookie: `lhd_switch_test=${TEST}x` } })).body, 'pages');
assert.equal((await run('https://lefthanddev.com/', T)).body, 'pages');
assert.equal((await run('https://lefthanddev.com/', env({ on: false, test: 'short' }), { headers: { cookie: 'lhd_switch_test=short' } })).body, 'pages', 'a short test value never works');
assert.equal((await run('https://lefthanddev.pages.dev/', ON)).body, 'pages', 'production pages.dev keeps today’s site');
assert.equal((await run('https://switch-test.lefthanddev.pages.dev/?x=1', ON)).body, 'lhdsite', 'a branch preview forwards (lhdsite answers 421 there)');
assert.equal((await run('https://www.lefthanddev.com/', ON)).body, 'pages');
assert.equal((await run('https://evil.lefthanddev.pages.dev.example/', ON)).body, 'pages');

// lhdsite unreachable: page views fall back to today's page, everything else is a 503, never an API write to Pages.
const DOWN = env({ on: true }, async () => { throw new Error('down'); });
const origErr = console.error; console.error = () => {};
assert.equal((await run('https://lefthanddev.com/', DOWN)).body, 'pages');
assert.equal((await run('https://lefthanddev.com/about', DOWN, { method: 'HEAD' })).status, 200);
assert.equal((await run('https://lefthanddev.com/api/newsletter', DOWN, { method: 'POST', body: '{}' })).status, 503);
assert.equal((await run('https://lefthanddev.com/_next/static/a.js', DOWN)).status, 503);
assert.equal((await run('https://lefthanddev.com/', DOWN, { method: 'POST', body: 'x' })).status, 503);
console.error = origErr;
// lhdsite's own error answers come back as they are (no silent fallback that would hide a bad deploy).
assert.equal((await run('https://lefthanddev.com/', env({ on: true }, async () => new Response('err', { status: 500 })))).status, 500);

// The memo: many requests in one isolate read KV once.
const M = env({ on: true }); reads = 0;
for (let i = 0; i < 20; i++) await run('https://lefthanddev.com/', M);
assert.equal(reads, 1, 'one KV read per 30 s per isolate');

console.log(`ok: ${LHDSITE.length} lhdsite paths, ${PAGES.length} Pages paths, switch, cookie, hosts, fallback`);
