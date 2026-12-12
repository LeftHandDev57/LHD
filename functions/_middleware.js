// Pages Function for lefthanddev.com (deploy recipe in README.md: it must ride along on every deploy).
//
// lefthanddev.com stays on the Pages project `lefthanddev`. This Function hands lhdsite's paths to the lhdsite Worker
// through a service binding (LHDSITE → lhdsite-staging), query string and all. Exact zone routes can't do that: they
// don't match a URL with a query (step A3, 2026-12-12). Everything else is Pages' own static files, byte for byte.
//
// Two locks keep it to those paths: Pages' _routes.json (the Function never runs anywhere else), and isLhdsitePath below.
//
// Switched by one key, "state", in the KV namespace LHD_SWITCH (JSON):
//   {"on": true}                 every visitor gets lhdsite on these paths;
//   {"on": false, "test": "<40+ random characters>"}
//                                before that, only a browser carrying the cookie lhd_switch_test=<that value> gets
//                                lhdsite; everyone else today's site. "test" is removed once the switch is on.
//   missing, unreadable, or anything else: off.
// Rollback: put {"on": false} (or delete the key). Within about two minutes (30 s in each isolate, 60 s at the edge)
// every visitor has today's pages again.
const PAGES = new Set(['/', '/about', '/contact', '/apps', '/accessibility']);
const ICONS = new Set(['/icon.svg', '/icon-dark.svg']);
const PREFIXES = ['/_next/', '/api/'];
const APEX = 'lefthanddev.com';
const TEST_COOKIE = 'lhd_switch_test';

/** lhdsite's paths on the apex: its five pages and two tab icons (exact), its build files and its API. */
export const isLhdsitePath = (path) => PAGES.has(path) || ICONS.has(path) || PREFIXES.some((p) => path.startsWith(p));

/**
 * The apex, and Pages' branch previews (<branch>.lefthanddev.pages.dev, for the test before the switch, where lhdsite
 * answers 421 because the host isn't its own). Never the production pages.dev address: lefthanddev.pages.dev keeps
 * today's site, for comparing and as the apps.json source.
 */
const forwardsFor = (host) => host === APEX || host.endsWith('.lefthanddev.pages.dev');

let memo = { at: 0, state: null };
async function readState(env) {
  const now = Date.now();
  // Kept 30 s in this isolate and read through the edge cache for 60 s: a handful of KV reads a minute, not one per request.
  if (now - memo.at < 30_000) return memo.state;
  const state = await env.LHD_SWITCH.get('state', { type: 'json', cacheTtl: 60 }).catch(() => null);
  memo = { at: now, state };
  return state;
}

async function switchedOn(request, env) {
  if (!env.LHD_SWITCH) return false;
  const state = await readState(env);
  if (!state || typeof state !== 'object') return false;
  if (state.on === true) return true;
  const test = state.test;
  if (typeof test !== 'string' || test.length < 32) return false;
  return (request.headers.get('cookie') ?? '').split(/;\s*/).some((c) => c === `${TEST_COOKIE}=${test}`);
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);
  if (!env.LHDSITE || !forwardsFor(url.hostname) || !isLhdsitePath(url.pathname) || !(await switchedOn(request, env))) return next();
  try {
    // The visitor's request as it is (method, query, body, headers, redirect mode) and lhdsite's answer as it is
    // (status, every Set-Cookie, cache headers). Its URL stays https://lefthanddev.com/…, so lhdsite serves the apex view.
    return await env.LHDSITE.fetch(request);
  } catch (err) {
    console.error('[lhdsite] binding failed', url.pathname, err && err.message);
    // lhdsite unreachable: a page view gets today's page; nothing else falls back (never an API write).
    if ((request.method === 'GET' || request.method === 'HEAD') && PAGES.has(url.pathname)) return next();
    return new Response('Temporarily unavailable', { status: 503, headers: { 'cache-control': 'no-store' } });
  }
}
