import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import worker from './index.js';

const login = 'https://login.example';
const site = 'https://lefthanddev.com';
const env = { LHD_BRANDED_LOGIN: '1', SETUP_ORIGIN: login, SITE_ORIGIN: site, RAUTHY_URL: login + '/auth/v1' };
const query = 'client_id=rashio&redirect_uri=https%3A%2F%2Frashio.app%2Fcb&state=s&nonce=n&code_challenge=x&code_challenge_method=S256&scope=openid+email';
const html = { 'Sec-Fetch-Mode': 'navigate', Accept: 'text/html' };
const visit = (path, headers = html, base = login) => new Request(base + path, { headers });
// The Worker serves pages only. It must never call Rauthy or anyone else.
const scripts = new Map();
const silent = t => t.mock.method(globalThis, 'fetch', async () => { throw new Error('the Worker made a network call'); });

test('branded sign-in is off unless the flag is set', async t => {
  silent(t);
  const response = await worker.fetch(visit('/auth/v1/oidc/authorize?' + query), { ...env, LHD_BRANDED_LOGIN: '0' });
  assert.equal(response.status, 404);
});

test('an app’s authorize visit shows a LeftHandDev page, never Rauthy’s, and calls nobody', async t => {
  silent(t);
  const response = await worker.fetch(visit('/auth/v1/oidc/authorize?' + query), env);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /<title>Sign in \| Left Hand Dev<\/title>/);
  assert.doesNotMatch(body, /rauthy/i);
  assert.doesNotMatch(body, /login\.lefthanddev\.com\/auth/);
  assert.match(body, /<button disabled>Sign in<\/button>/);
  assert.match(body, /href="https:\/\/lefthanddev\.com\/signup\/"/);
  assert.match(response.headers.get('Content-Security-Policy'), /connect-src 'self'/);
  assert.equal(response.headers.getSetCookie().length, 0);
});

test('the page works when the proxy forwards it under the site origin', async t => {
  silent(t);
  const response = await worker.fetch(visit('/signup/_activation/auth/v1/oidc/authorize?' + query, html, site), env);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Sign in \| Left Hand Dev/);
  const account = await worker.fetch(visit('/signup/_activation/account', html, site), env);
  assert.equal(account.status, 200);
});

test('an authorize visit without a client is refused', async t => {
  silent(t);
  assert.equal((await worker.fetch(visit('/auth/v1/oidc/authorize'), env)).status, 400);
  assert.equal((await worker.fetch(visit('/auth/v1/oidc/authorize?client_id=x'), env)).status, 400);
});

test('script requests for the authorize address are left to Rauthy', async t => {
  silent(t);
  // The sign-in page fetches this address as a script to get Rauthy's token. It must not get our page.
  for (const headers of [{ Accept: '*/*' }, { 'Sec-Fetch-Mode': 'cors', Accept: '*/*' }]) {
    assert.equal((await worker.fetch(visit('/auth/v1/oidc/authorize?' + query, headers), env)).status, 404);
  }
});

test('only page visits are served, never a form post or an API call', async t => {
  silent(t);
  for (const path of ['/auth/v1/oidc/authorize', '/auth/v1/pow', '/auth/v1/oidc/logout', '/account']) {
    const response = await worker.fetch(new Request(login + path, { method: 'POST', body: '{}', headers: { Origin: login } }), env);
    assert.equal(response.status, 404, path);
  }
  assert.equal((await worker.fetch(visit('/auth/v1/oidc/token'), env)).status, 404);
});

test('the sign-in and sign-out scripts are served to the login origin only', async t => {
  silent(t);
  for (const path of ['/signin/app.js', '/signin/logout.js', '/account/app.js']) {
    const served = await worker.fetch(visit(path, {}), env);
    assert.equal(served.status, 200, path);
    assert.match(served.headers.get('Content-Type'), /javascript/);
    scripts.set(path, await served.text());
    assert.doesNotThrow(() => new vm.Script(scripts.get(path)), path);
    assert.equal((await worker.fetch(visit(path, {}, 'https://elsewhere.example'), env)).status, 404, path);
  }
});

test('the sign-in script gets Rauthy’s token itself and asks for it as a script, not a page', () => {
  const app = scripts.get('/signin/app.js');
  assert.match(app, /headers: \{Accept: '\*\/\*'\}/);
  assert.match(app, /tpl_csrf_token/);
  // Nothing is sent anywhere except the page's own origin.
  assert.doesNotMatch(app, /https?:\/\//);
});

test('Rauthy’s own screens send a browser to the branded account page', async t => {
  silent(t);
  for (const path of ['/auth/v1', '/auth/v1/', '/auth/v1/account']) {
    const response = await worker.fetch(visit(path), env);
    assert.equal(response.status, 302, path);
    assert.equal(response.headers.get('Location'), '/account', path);
  }
  // Admin pages, assets and callbacks are not touched.
  for (const path of ['/auth/v1/admin', '/auth/v1/_app/immutable/x.js', '/auth/v1/oidc/callback']) {
    assert.equal((await worker.fetch(visit(path), env)).status, 404, path);
  }
});

test('an app-initiated sign-out gets a branded confirmation, and a script request does not', async t => {
  silent(t);
  const response = await worker.fetch(visit('/auth/v1/oidc/logout?post_logout_redirect_uri=https%3A%2F%2Frashio.app%2F'), env);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /Sign out\?/);
  assert.doesNotMatch(body, /rauthy/i);
  assert.equal((await worker.fetch(visit('/auth/v1/oidc/logout', { Accept: '*/*', 'Sec-Fetch-Mode': 'cors' }), env)).status, 404);
});

test('sign-out never follows a redirect target it did not choose', () => {
  const logout = scripts.get('/signin/logout.js');
  assert.match(logout, /redirect: 'manual'/);
  assert.match(logout, /location\.replace\('\/signin\/signed-out'\)/);
  assert.doesNotMatch(logout, /location\.replace\(target/);
});

test('the account page and the sign-out page are branded and served without calling anyone', async t => {
  silent(t);
  const account = await worker.fetch(visit('/account'), env);
  assert.equal(account.status, 200);
  assert.doesNotMatch(await account.text(), /rauthy/i);
  assert.equal((await worker.fetch(visit('/signin/signed-out'), env)).status, 200);
});
