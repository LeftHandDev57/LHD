import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from './index.js';

const login = 'https://login.example';
const env = {
  LHD_BRANDED_LOGIN: '1',
  SETUP_ORIGIN: login,
  SITE_ORIGIN: 'https://lefthanddev.com',
  RAUTHY_URL: login + '/auth/v1',
  RAUTHY_UPSTREAM: 'https://rauthy.internal:8443',
};
const csrf = 'C'.repeat(32);
const query = 'client_id=rashio&redirect_uri=https%3A%2F%2Frashio.app%2Fcb&state=s&nonce=n&code_challenge=x&code_challenge_method=S256&scope=openid+email';
const authorizeUrl = login + '/auth/v1/oidc/authorize?' + query;

function upstream(t, handler) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const target = url instanceof Request ? url.url : String(url);
    calls.push({ url: target, init });
    return handler(target, init);
  });
  return calls;
}

const rauthyPage = (token = csrf) => {
  const headers = new Headers({ 'Content-Type': 'text/html' });
  headers.append('Set-Cookie', '__Host-RauthySession=abc; HttpOnly; Secure; Path=/');
  headers.append('Set-Cookie', '__Host-rbid=def; HttpOnly; Secure; Path=/');
  return new Response(`<html><template id="tpl_csrf_token">${token}</template></html>`, { status: 200, headers });
};

test('branded sign-in is off unless the flag is set', async t => {
  const calls = upstream(t, () => rauthyPage());
  const response = await worker.fetch(new Request(authorizeUrl), { ...env, LHD_BRANDED_LOGIN: '0' });
  assert.equal(response.status, 404);
  assert.equal(calls.length, 0);
});

test('only the login origin is affected', async t => {
  upstream(t, () => rauthyPage());
  const response = await worker.fetch(new Request('https://lefthanddev.com/auth/v1/oidc/authorize?' + query), env);
  assert.equal(response.status, 404);
});

test('the authorize visit shows a LeftHandDev page, never Rauthy’s', async t => {
  const calls = upstream(t, () => rauthyPage());
  const response = await worker.fetch(new Request(authorizeUrl, { headers: { Cookie: 'old=1' } }), env);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<title>Sign in \| Left Hand Dev<\/title>/);
  assert.match(html, new RegExp(`data-csrf="${csrf}"`));
  assert.doesNotMatch(html, /rauthy/i);
  assert.doesNotMatch(html, /\/signup\/sign-in/);
  assert.equal(calls[0].url, env.RAUTHY_UPSTREAM + '/auth/v1/oidc/authorize?' + query);
  assert.equal(calls[0].init.headers.Cookie, 'old=1');
  assert.equal(response.headers.getSetCookie().length, 2);
  assert.match(response.headers.get('Content-Security-Policy'), /connect-src 'self'/);
});

test('an authorize visit without a client is refused without calling Rauthy', async t => {
  const calls = upstream(t, () => rauthyPage());
  const response = await worker.fetch(new Request(login + '/auth/v1/oidc/authorize'), env);
  assert.equal(response.status, 503);
  assert.equal(calls.length, 0);
});

test('an unknown client or a missing CSRF token never falls through to Rauthy’s page', async t => {
  upstream(t, () => new Response('nope', { status: 404 }));
  assert.equal((await worker.fetch(new Request(authorizeUrl), env)).status, 400);
  upstream(t, () => rauthyPage('short'));
  const response = await worker.fetch(new Request(authorizeUrl), env);
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /short/);
});

test('relayed calls need the sign-in page’s own origin and carry cookies and CSRF', async t => {
  const calls = upstream(t, () => new Response('{"code":"x"}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
  const post = (path, headers = {}, body = '{"a":1}') => worker.fetch(new Request(login + path, {
    method: 'POST', body, headers: { 'Content-Type': 'application/json', Cookie: '__Host-RauthySession=abc', 'X-CSRF-Token': csrf, ...headers },
  }), env);

  assert.equal((await post('/auth/v1/oidc/authorize', { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('/auth/v1/oidc/authorize', {})).status, 403);
  assert.equal(calls.length, 0);

  const ok = await post('/auth/v1/oidc/authorize', { Origin: login });
  assert.equal(ok.status, 200);
  assert.equal(calls[0].url, env.RAUTHY_UPSTREAM + '/auth/v1/oidc/authorize');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].init.headers.Cookie, '__Host-RauthySession=abc');
  assert.equal(calls[0].init.headers['X-CSRF-Token'], csrf);
  assert.equal(calls[0].init.headers.Origin, login);

  assert.equal((await post('/auth/v1/oidc/authorize', { Origin: login, 'X-CSRF-Token': 'bad token' })).status, 400);
  assert.equal((await post('/auth/v1/oidc/authorize', { Origin: login }, 'x'.repeat(17 * 1024))).status, 413);
});

test('only the sign-in calls are relayed', async t => {
  const calls = upstream(t, () => new Response('{}'));
  for (const path of ['/auth/v1/users/register', '/auth/v1/admin/api_keys', '/auth/v1/users/abc/mfa_token', '/auth/v1/oidc/token']) {
    const response = await worker.fetch(new Request(login + path, { method: 'POST', body: '{}', headers: { Origin: login } }), env);
    assert.equal(response.status, 404, path);
  }
  assert.equal(calls.length, 0);
});

test('a sign-in redirect and the session cookies reach the browser untouched', async t => {
  upstream(t, () => {
    const headers = new Headers({ Location: 'https://rashio.app/cb?code=abc&state=s' });
    headers.append('Set-Cookie', '__Host-RauthyMfa=1; HttpOnly; Secure; Path=/');
    return new Response(null, { status: 202, headers });
  });
  const response = await worker.fetch(new Request(login + '/auth/v1/oidc/authorize', {
    method: 'POST', body: '{}', headers: { Origin: login, 'Content-Type': 'application/json' },
  }), env);
  assert.equal(response.status, 202);
  assert.equal(response.headers.get('Location'), 'https://rashio.app/cb?code=abc&state=s');
  assert.deepEqual(response.headers.getSetCookie(), ['__Host-RauthyMfa=1; HttpOnly; Secure; Path=/']);
});

test('an unreachable Rauthy gives a calm message, not a stack trace', async t => {
  upstream(t, () => { throw new Error('connect ECONNREFUSED 10.0.0.1:8443'); });
  const visit = await worker.fetch(new Request(authorizeUrl), env);
  assert.equal(visit.status, 503);
  assert.doesNotMatch(await visit.text(), /ECONNREFUSED|10\.0\.0\.1/);
  const relay = await worker.fetch(new Request(login + '/auth/v1/pow', { method: 'POST', headers: { Origin: login } }), env);
  assert.equal(relay.status, 503);
  assert.doesNotMatch(await relay.text(), /ECONNREFUSED/);
});

test('the sign-in script is served to the login origin only', async () => {
  const served = await worker.fetch(new Request(login + '/signin/app.js'), env);
  assert.equal(served.status, 200);
  assert.match(served.headers.get('Content-Type'), /javascript/);
  assert.equal((await worker.fetch(new Request('https://lefthanddev.com/signin/app.js'), env)).status, 404);
});

const passthroughEnv = { ...env, LHD_RAUTHY_PASSTHROUGH: '1' };
const navigate = path => new Request(login + path, { headers: { 'Sec-Fetch-Mode': 'navigate', Accept: 'text/html' } });

test('with pass-through on, page visits to Rauthy’s own screens go to the branded ones', async t => {
  const calls = upstream(t, () => new Response('rauthy'));
  const to = async path => (await worker.fetch(navigate(path), passthroughEnv)).headers.get('Location');
  assert.equal(await to('/auth/v1/account'), '/account');
  assert.equal(await to('/auth/v1/users/register'), '/signup/');
  assert.equal(await to('/auth/v1/providers/anything'), '/account');
  assert.equal(calls.length, 0);
});

test('with pass-through on, Rauthy’s admin pages, reset links and API calls still reach Rauthy', async t => {
  const calls = upstream(t, () => new Response('rauthy', { status: 200 }));
  for (const path of ['/auth/v1/admin', '/auth/v1/_app/immutable/x.js', '/auth/v1/users/abc123/reset/token']) {
    assert.equal((await worker.fetch(navigate(path), passthroughEnv)).status, 200, path);
  }
  const api = await worker.fetch(new Request(login + '/auth/v1/oidc/token', { method: 'POST', body: 'x', headers: { Origin: 'https://rashio.app' } }), passthroughEnv);
  assert.equal(api.status, 200);
  assert.equal(calls.at(-1).url, env.RAUTHY_UPSTREAM + '/auth/v1/oidc/token');
});

test('pass-through never takes the Worker’s own signup pages', async t => {
  const calls = upstream(t, () => new Response('rauthy'));
  const response = await worker.fetch(navigate('/signup/'), passthroughEnv);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Left Hand Dev/);
  assert.equal(calls.length, 0);
});

test('pass-through stays off unless asked for', async t => {
  const calls = upstream(t, () => new Response('rauthy'));
  assert.equal((await worker.fetch(navigate('/auth/v1/account'), env)).status, 404);
  assert.equal(calls.length, 0);
});

test('the account page and its relayed calls are limited to the account’s own user', async t => {
  const calls = upstream(t, () => Response.json({ ok: true }));
  const send = (method, path, body) => worker.fetch(new Request(login + path, {
    method, body, headers: { Origin: login, Cookie: '__Host-RauthySession=abc', 'X-CSRF-Token': csrf, ...(body ? { 'Content-Type': 'application/json' } : {}) },
  }), env);
  const id = 'U'.repeat(24);
  assert.equal((await send('PUT', `/auth/v1/users/${id}/self`, '{"given_name":"A"}')).status, 200);
  assert.equal((await send('DELETE', `/auth/v1/users/${id}/webauthn/delete/Laptop`, '{"mfa_mod_token_id":"x"}')).status, 200);
  assert.equal((await send('POST', `/auth/v1/users/${id}/mfa_token`, '{"password":"p"}')).status, 200);
  const before = calls.length;
  for (const [method, path] of [
    ['DELETE', `/auth/v1/users/${id}`],
    ['PUT', `/auth/v1/users/${id}/roles`],
    ['GET', '/auth/v1/users'],
    ['POST', `/auth/v1/users/${id}/self/delete`],
    ['DELETE', `/auth/v1/users/${id}/webauthn/delete/../x`],
  ]) assert.equal((await send(method, path, method === 'GET' ? undefined : '{}')).status, 404, method + ' ' + path);
  assert.equal(calls.length, before);
});
