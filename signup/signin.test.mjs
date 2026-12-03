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
  assert.match(body, /<button id="passkey" type="button" class="quiet" disabled>Sign in with a passkey<\/button>/);
  assert.doesNotMatch(body, /id="password"[^>]*required/, 'a passkey account has no password to type');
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
  const accountBody = await account.text();
  assert.doesNotMatch(accountBody, /rauthy/i);
  // A new passkey is saved as discoverable unless the person unticks it, so it can sign them in alone.
  assert.match(accountBody, /<input id="passkey-discoverable" type="checkbox" checked>/);
  const accountScript = await (await worker.fetch(visit('/account/app.js', {}), env)).text();
  assert.match(accountScript, /allow_rk: \$\('#passkey-discoverable'\)\.checked/);
  assert.equal((await worker.fetch(visit('/signin/signed-out'), env)).status, 200);
});

// What the sign-in page does with each answer Rauthy can give, run against a stand-in for Rauthy and a
// stand-in for the browser's passkey prompt. Nothing here touches a network.
const rauthyPage = '<template id="tpl_csrf_token">abcdefghijklmnopqrstuvwxyz012345</template>';
const redirectTo = 'https://rashio.app/api/lhd/callback?code=c&state=s';

// promptHangs: the passkey prompt never answers. fastTimers: the page's give-up timers fire after 30 ms
// instead of a minute, so a step that never answers can be tested.
async function signInPage({ routes, email = '', password = '', action = 'submit', passkeyFails = false, promptHangs = false, fastTimers = false }) {
  const calls = [];
  const assigned = [];
  const signals = [];
  let prompts = 0;
  const element = (extra = {}) => ({ value: '', disabled: false, textContent: '', listeners: {}, focus() { this.focused = true; },
    addEventListener(type, fn) { this.listeners[type] = fn; }, ...extra });
  const submit = element();
  const passkey = element({ disabled: true });
  const status = element();
  const form = element({ elements: { email: element({ value: email }), password: element({ value: password }) },
    querySelector: () => submit });
  const document = { querySelector: selector => ({ '#signin': form, '#signin-status': status, '#passkey': passkey })[selector] };
  const href = 'https://login.example/auth/v1/oidc/authorize?client_id=rashio&redirect_uri=https%3A%2F%2Frashio.app%2Fcb&state=s&nonce=n&code_challenge=x&code_challenge_method=S256&scope=openid+email';
  const url = new URL(href);
  const location = { pathname: url.pathname, search: url.search, href };
  const window = { location: { href, origin: url.origin, assign: target => assigned.push(target) } };
  const fetch = async (input, init = {}) => {
    const path = new URL(input, href).pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, body });
    if (path === '/auth/v1/oidc/authorize' && !init.method) return new Response(rauthyPage);
    if (path === '/auth/v1/pow') return new Response('1:10:1700000000:salt');
    const route = routes[path];
    if (!route) throw new Error('unexpected call ' + path);
    return route(body);
  };
  const navigator = { credentials: { get: async options => {
    prompts += 1;
    assert.ok(options.signal instanceof AbortSignal, 'the prompt can be cancelled');
    signals.push(options.signal);
    if (promptHangs) return new Promise(() => {});
    if (passkeyFails) throw new Error('NotAllowedError');
    assert.ok(ArrayBuffer.isView(options.publicKey.challenge), 'the challenge is handed over as bytes');
    return { id: 'cred', rawId: Uint8Array.of(1, 2), type: 'public-key', getClientExtensionResults: () => ({}),
      response: { authenticatorData: Uint8Array.of(3), clientDataJSON: Uint8Array.of(4), signature: Uint8Array.of(5), userHandle: null } };
  } } };
  const timer = fastTimers ? (fn) => setTimeout(fn, 30) : setTimeout;
  const context = vm.createContext({ document, location, window, fetch, navigator, TextEncoder, crypto, URL, URLSearchParams, atob, btoa, Response,
    AbortController, setTimeout: timer, clearTimeout });
  vm.runInContext(scripts.get('/signin/app.js'), context);
  for (let waited = 0; passkey.disabled && waited < 2000; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(passkey.disabled, false, 'the page is ready once it has Rauthy’s token: ' + status.textContent);
  if (action === 'submit') await form.listeners.submit({ preventDefault() {} });
  else await passkey.listeners.click();
  return { calls, assigned, prompts, signals, status, submit, passkey, password: form.elements.password };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const challenge = () => json({ code: 'k1', rcr: { publicKey: { challenge: 'AAEC', allowCredentials: [{ id: 'AQID', type: 'public-key' }], timeout: 60000 } } });
const authorizePath = '/auth/v1/oidc/authorize';
const startPath = '/auth/v1/users/webauthn_start';
const finishPath = '/auth/v1/users/webauthn_finish';

test('an email with no password signs in with a passkey when the account has one', async () => {
  const page = await signInPage({ email: 'me@lefthanddev.com', routes: {
    [authorizePath]: body => body.password === undefined ? json({ code: 'c1', user_id: 'u', exp: 1 }) : json({}, 400),
    [startPath]: () => challenge(),
    [finishPath]: () => json({ loc: redirectTo }, 202),
  } });
  const authorized = page.calls.find(call => call.path === authorizePath && call.body);
  assert.equal(authorized.body.email, 'me@lefthanddev.com');
  assert.ok(!('password' in authorized.body), 'no empty password is sent');
  assert.deepEqual(page.calls.find(call => call.path === startPath).body, { purpose: { Login: 'c1' } });
  assert.equal(page.prompts, 1);
  assert.deepEqual(page.assigned, [redirectTo]);
});

test('Sign in with a passkey needs no email: it finds the passkey, then finishes with its token', async () => {
  const page = await signInPage({ action: 'passkey', routes: {
    [startPath]: () => challenge(),
    [finishPath]: () => json({ resident_key_token: 'tok-1' }, 202),
    [authorizePath]: body => body.resident_key_token === 'tok-1' ? new Response(null, { status: 202, headers: { Location: redirectTo } }) : json({}, 401),
  } });
  assert.equal(page.calls.find(call => call.path === startPath).body.purpose, 'Discover');
  const authorized = page.calls.find(call => call.path === authorizePath && call.body);
  assert.equal(authorized.body.resident_key_token, 'tok-1');
  assert.ok(!('email' in authorized.body) && !('password' in authorized.body));
  assert.equal(authorized.body.client_id, 'rashio');
  assert.deepEqual(page.assigned, [redirectTo]);
});

test('a discovered passkey that signs in at once goes straight to the app', async () => {
  const page = await signInPage({ action: 'passkey', routes: {
    [startPath]: () => challenge(),
    [finishPath]: () => json({ loc: redirectTo }, 202),
  } });
  assert.deepEqual(page.assigned, [redirectTo]);
});

test('declining the passkey prompt leaves the page usable with a plain message', async () => {
  const page = await signInPage({ action: 'passkey', passkeyFails: true, routes: { [startPath]: () => challenge() } });
  assert.deepEqual(page.assigned, []);
  assert.match(page.status.textContent, /couldn’t sign you in with a passkey/);
  assert.equal(page.submit.disabled, false);
  assert.equal(page.passkey.disabled, false);
});

test('a passkey prompt that never answers is cancelled, says so, and leaves the page usable', async () => {
  const page = await signInPage({ action: 'passkey', promptHangs: true, fastTimers: true, routes: { [startPath]: () => challenge() } });
  assert.deepEqual(page.assigned, []);
  assert.match(page.status.textContent, /That took too long/);
  assert.equal(page.submit.disabled, false);
  assert.equal(page.passkey.disabled, false);
  assert.equal(page.signals.length, 1);
  assert.equal(page.signals[0].aborted, true, 'the browser’s own prompt is cancelled as well');
});

test('after the password step, a passkey prompt that never answers says so instead of freezing on Signing in', async () => {
  const page = await signInPage({ email: 'me@lefthanddev.com', promptHangs: true, fastTimers: true, routes: {
    [authorizePath]: () => json({ code: 'c1', user_id: 'u', exp: 1 }),
    [startPath]: () => challenge(),
  } });
  assert.match(page.status.textContent, /That took too long/);
  assert.deepEqual(page.assigned, []);
  assert.equal(page.submit.disabled, false);
  assert.equal(page.passkey.disabled, false);
});

test('a request to Rauthy that never answers ends with a message, not a page that is busy for good', async () => {
  const page = await signInPage({ email: 'me@lefthanddev.com', password: 'secret-1', fastTimers: true, routes: { [authorizePath]: () => new Promise(() => {}) } });
  assert.match(page.status.textContent, /That took too long/);
  assert.deepEqual(page.assigned, []);
  assert.equal(page.submit.disabled, false);
  assert.equal(page.passkey.disabled, false);
});

test('an account with only a password is asked for it, not told it failed', async () => {
  const page = await signInPage({ email: 'me@lefthanddev.com', routes: { [authorizePath]: () => json({ error: 'Unauthorized' }, 401) } });
  assert.match(page.status.textContent, /Enter your password, or use a passkey/);
  assert.equal(page.password.focused, true);
  assert.deepEqual(page.assigned, []);
  assert.equal(page.submit.disabled, false);
});

test('a password still signs in as before, and a wrong one says so', async () => {
  const good = await signInPage({ email: 'me@lefthanddev.com', password: 'secret-1', routes: {
    [authorizePath]: body => body.password === 'secret-1' ? new Response(null, { status: 202, headers: { Location: redirectTo } }) : json({}, 401),
  } });
  assert.equal(good.calls.find(call => call.path === authorizePath && call.body).body.password, 'secret-1');
  assert.deepEqual(good.assigned, [redirectTo]);
  const bad = await signInPage({ email: 'me@lefthanddev.com', password: 'nope', routes: { [authorizePath]: () => json({}, 401) } });
  assert.match(bad.status.textContent, /That email or password didn’t work/);
  assert.equal(bad.password.value, '');
  assert.deepEqual(bad.assigned, []);
});

test('a password plus passkey account still asks for the passkey after the password', async () => {
  const page = await signInPage({ email: 'me@lefthanddev.com', password: 'secret-1', routes: {
    [authorizePath]: () => json({ code: 'c2', user_id: 'u', exp: 1 }),
    [startPath]: () => challenge(),
    [finishPath]: () => new Response(null, { status: 202, headers: { Location: redirectTo } }),
  } });
  assert.deepEqual(page.calls.find(call => call.path === startPath).body, { purpose: { Login: 'c2' } });
  assert.deepEqual(page.assigned, [redirectTo]);
});

test('an account that wants an emailed code, a busy server and an app that needs a passkey each get their own message', async () => {
  const otp = await signInPage({ email: 'me@lefthanddev.com', routes: { [authorizePath]: () => json({ code: 'c', active_otps: ['x'] }) } });
  assert.match(otp.status.textContent, /code sent by email/);
  const slow = await signInPage({ email: 'me@lefthanddev.com', routes: { [authorizePath]: () => json({}, 429) } });
  assert.match(slow.status.textContent, /Too many tries/);
  const needs = await signInPage({ email: 'me@lefthanddev.com', password: 'x', routes: { [authorizePath]: () => json({}, 406) } });
  assert.match(needs.status.textContent, /needs a passkey/);
  for (const page of [otp, slow, needs]) assert.deepEqual(page.assigned, []);
});
