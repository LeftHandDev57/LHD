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

test('only the registered MyOpenSTEM client receives a pilot signup destination', async t => {
  silent(t);
  const authorize = async (client_id, redirect_uri, lhd_signup_return) => {
    const qs = new URLSearchParams({ client_id, redirect_uri, lhd_signup_return });
    return (await worker.fetch(visit('/auth/v1/oidc/authorize?' + qs), env)).text();
  };
  const callback = 'https://hw.oerbookshelf.app/lefthanddevcallback.php';
  for (const role of ['teacher', 'student']) {
    assert.match(await authorize('myopenstem', callback, `/request${role}.php`),
      new RegExp(`href="https://lefthanddev\\.com/signup/\\?source=myopenstem&amp;return=%2Frequest${role}\\.php"`));
  }
  const defaultPage = await authorize('myopenstem', callback, '//outside.example/');
  assert.match(defaultPage, /source=myopenstem&amp;return=%2Findex\.php/);
  assert.doesNotMatch(defaultPage, /outside\.example/);
  for (const body of [await authorize('myopenstem', 'https://outside.example/cb', '/requestteacher.php'),
    await authorize('another-client', callback, '/requeststudent.php')]) {
    assert.match(body, /href="https:\/\/lefthanddev\.com\/signup\/"/);
  }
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
  for (const path of ['/signin/app.js', '/signin/logout.js', '/signin/provider.js', '/account/app.js']) {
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
// What Rauthy's authorize page says about the visit: None, or Refresh when a valid session already exists.
const rauthyPageFor = loginAction => rauthyPage + `<template id="tpl_login_action">${loginAction}</template>`;
const redirectTo = 'https://rashio.app/api/lhd/callback?code=c&state=s';
const googleId = '01JSuJ7kecsgMHMGs85X0zvY';
const googleStart = '/auth/v1/providers/login';
const googleUrl = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=y';

// promptHangs: the passkey prompt never answers. fastTimers: the page's give-up timers fire after 30 ms
// instead of a minute, so a step that never answers can be tested.
// loginAction: what Rauthy says about the session. visitAnswer: replaces Rauthy's answer to the page visit
// (for the redirect Rauthy gives prompt=none with nobody signed in). session: what this tab already remembers.
// leaves: the page is expected to send the person away on its own, so it never becomes ready.
async function signInPage({ routes = {}, email = '', password = '', action = 'submit', passkeyFails = false, promptHangs = false, fastTimers = false, google = false, appQuery = undefined,
  loginAction = 'None', visitAnswer = undefined, session = {}, leaves = false, offer = false, failsToStart = false, terms = false }) {
  const calls = [];
  const stored = {};
  const localStorage = { setItem: (name, value) => { stored[name] = value; } };
  const assigned = [];
  const signals = [];
  let prompts = 0;
  const element = (extra = {}) => ({ value: '', disabled: false, textContent: '', listeners: {}, focus() { this.focused = true; },
    addEventListener(type, fn) { this.listeners[type] = fn; }, ...extra });
  const submit = element();
  const passkey = element({ disabled: true });
  const status = element();
  const anchor = element();
  const continueBox = element({ hidden: true, querySelector: () => anchor });
  const classes = new Set(['checking']);
  const signinUi = element({ hidden: false, classList: { contains: name => classes.has(name), remove: name => classes.delete(name) }, classes });
  const consentBox = element({ hidden: true });
  const consentText = element();
  const consentButton = element({ disabled: false });
  const consentOther = element();
  const termsBox = element({ hidden: true });
  const termsText = element();
  const termsAccept = element({ disabled: true, hidden: false });
  const termsDecline = element({ disabled: true, hidden: false });
  const termsLater = element({ disabled: true, hidden: true });
  const termsStatus = element({ dataset: {} });
  const reloaded = [];
  const replaced = [];
  const sessionStorage = { getItem: name => session[name] ?? null, setItem: (name, value) => { session[name] = value; } };
  const form = element({ elements: { email: element({ value: email }), password: element({ value: password }) },
    querySelector: () => submit });
  const googleButton = google ? element({ disabled: true, dataset: { provider: googleId } }) : undefined;
  const document = { querySelector: selector => ({ '#signin': form, '#signin-status': status, '#passkey': passkey, '#google': googleButton, '#signin-continue': continueBox, '#signin-ui': signinUi,
    '#signin-consent': consentBox, '#consent-text': consentText, '#consent-continue': consentButton, '#consent-other': consentOther,
    '#terms-step': termsBox, '#terms-text': termsText, '#terms-accept': termsAccept, '#terms-decline': termsDecline, '#terms-later': termsLater, '#terms-status': termsStatus })[selector] };
  const termsPage = { termsBox, termsText, termsAccept, termsDecline, termsLater, termsStatus };
  const href = 'https://login.example/auth/v1/oidc/authorize?' + (appQuery ?? 'client_id=rashio&redirect_uri=https%3A%2F%2Frashio.app%2Fcb&state=s&nonce=n&code_challenge=x&code_challenge_method=S256&scope=openid+email');
  const url = new URL(href);
  const location = { pathname: url.pathname, search: url.search, href };
  const window = { location: { href, origin: url.origin, assign: target => assigned.push(target), replace: target => { assigned.push(target); replaced.push(target); }, reload: () => reloaded.push(true) },
    addEventListener: (type, fn) => { window.listeners[type] = fn; }, listeners: {} };
  const fetch = async (input, init = {}) => {
    const path = new URL(input, href).pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, body, headers: init.headers });
    if (path === '/auth/v1/oidc/authorize' && !init.method) {
      calls.at(-1).redirect = init.redirect;
      return visitAnswer ? visitAnswer() : new Response(rauthyPageFor(loginAction));
    }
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
  const context = vm.createContext({ document, location, window, fetch, navigator, localStorage, sessionStorage, TextEncoder, crypto, URL, URLSearchParams, atob, btoa, Response,
    AbortController, setTimeout: timer, clearTimeout });
  vm.runInContext(scripts.get('/signin/app.js'), context);
  for (let waited = 0; passkey.disabled && !failsToStart && !(leaves && assigned.length) && !(offer && !consentBox.hidden) && !(terms && !termsBox.hidden) && waited < 2000; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
  if (offer) return { calls, assigned, replaced, status, submit, passkey, signinUi, consentBox, consentText, consentButton, consentOther, window, ...termsPage };
  if (terms && !termsBox.hidden) return { calls, assigned, replaced, status, signinUi, continueBox, consentBox, window, form, ...termsPage };
  if (failsToStart) { await new Promise(resolve => setTimeout(resolve, 150)); return { calls, assigned, status, submit, passkey, signinUi }; }
  if (leaves) {
    for (let waited = 0; !assigned.length && waited < 1000; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
    return { calls, assigned, replaced, status, submit, passkey, continueBox, anchor, signinUi, reloaded, session, window, consentBox, consentText, consentButton, consentOther };
  }
  assert.equal(passkey.disabled, false, 'the page is ready once it has Rauthy’s token: ' + status.textContent);
  if (googleButton) assert.equal(googleButton.disabled, false, 'the Google button is ready at the same time');
  let pending;
  if (action === 'submit') pending = form.listeners.submit({ preventDefault() {} });
  else if (action === 'google') pending = googleButton.listeners.click();
  else pending = passkey.listeners.click();
  // The terms step waits for a click, so a test that expects it gets the page while it waits.
  if (terms) { for (let waited = 0; termsBox.hidden && waited < 2000; waited += 10) await new Promise(resolve => setTimeout(resolve, 10)); }
  else await pending;
  return { calls, assigned, prompts, signals, status, submit, passkey, google: googleButton, stored, window, password: form.elements.password, email: form.elements.email, continueBox, anchor, signinUi, reloaded, replaced, session, consentBox, consentText, consentButton, consentOther, pending, ...termsPage };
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

test('an app that sends no nonce (PKCE only) gets no empty nonce: Rauthy refuses an empty one', async () => {
  const page = await signInPage({ email: 'me@lefthanddev.com', password: 'pw',
    appQuery: 'client_id=pkce-app&redirect_uri=https%3A%2F%2Fapp.example%2Fcallback&response_type=code&scope=openid+profile+email&state=s&code_challenge=x&code_challenge_method=S256',
    routes: { [authorizePath]: body => body.nonce === '' ? json({ error: 'BadRequest' }, 400) : new Response(null, { status: 202, headers: { Location: redirectTo } }) } });
  const authorized = page.calls.find(call => call.path === authorizePath && call.body);
  assert.ok(!('nonce' in authorized.body), 'no nonce key at all when the app sent none');
  assert.equal(authorized.body.code_challenge, 'x');
  assert.equal(authorized.body.state, 's');
  assert.deepEqual(page.assigned, [redirectTo]);
});

test('an app that sends a nonce still has it passed on', async () => {
  const page = await signInPage({ email: 'me@lefthanddev.com', password: 'pw',
    routes: { [authorizePath]: () => new Response(null, { status: 202, headers: { Location: redirectTo } }) } });
  assert.equal(page.calls.find(call => call.path === authorizePath && call.body).body.nonce, 'n');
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

// ---- Sign in with Google ------------------------------------------------------------------------------
const withGoogle = { ...env, LHD_GOOGLE_PROVIDER_ID: googleId };
const authorizeVisit = e => worker.fetch(visit('/auth/v1/oidc/authorize?' + query), e);

test('there is no Google button unless a provider id is set, and a bad id is ignored', async t => {
  silent(t);
  assert.doesNotMatch(await (await authorizeVisit(env)).text(), /google/i);
  for (const bad of ['', 'short', 'has space in it 123456', '"><script>x</script>', 'a'.repeat(41), '01JSuJ7kecsgMHMGs85X0zv-']) {
    assert.doesNotMatch(await (await authorizeVisit({ ...env, LHD_GOOGLE_PROVIDER_ID: bad })).text(), /google/i, bad);
  }
});

test('with a provider id the page has a Google button, and the Worker still calls nobody', async t => {
  silent(t);
  const response = await authorizeVisit(withGoogle);
  const body = await response.text();
  assert.match(body, new RegExp(`<button id="google" type="button" class="provider" data-provider="${googleId}" disabled>`));
  assert.match(body, /<span>Sign in with Google<\/span>/);
  assert.doesNotMatch(body, /personal account/i, 'no label about personal accounts');
  assert.doesNotMatch(body, /rauthy/i);
  assert.doesNotMatch(body, /<script>|onclick|style="/i, 'nothing the page’s content rules would block');
  assert.match(response.headers.get('Content-Security-Policy'), /script-src 'self'/);
  assert.equal(response.headers.getSetCookie().length, 0);
});

test('Sign in with Google follows Rauthy’s own steps and leaves for the address Rauthy gives', async () => {
  const page = await signInPage({ google: true, action: 'google', routes: {
    [googleStart]: () => new Response('xsrf-from-rauthy', { status: 202, headers: { Location: googleUrl } }),
  } });
  const order = page.calls.map(call => call.path);
  assert.ok(order.indexOf('/auth/v1/pow') > -1 && order.indexOf('/auth/v1/pow') < order.indexOf(googleStart), 'the one-time proof comes first');
  const start = page.calls.find(call => call.path === googleStart);
  assert.equal(start.headers['X-CSRF-Token'], 'abcdefghijklmnopqrstuvwxyz012345');
  assert.equal(start.body.provider_id, googleId);
  assert.equal(start.body.client_id, 'rashio');
  assert.equal(start.body.redirect_uri, 'https://rashio.app/cb');
  assert.match(start.body.pow, /^1:10:1700000000:salt\d+$/);
  assert.ok(!('email' in start.body) && !('password' in start.body));
  // The proof key: what is sent is the hash of what is kept, under the names Rauthy's callback page reads.
  const verifier = page.stored.pkce_verifier_upstream;
  assert.match(verifier, /^[\w-]{80,90}$/);
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
  assert.equal(start.body.pkce_challenge, hash);
  assert.equal(page.stored.provider_token, 'xsrf-from-rauthy');
  assert.equal(page.stored.lhd_csrf, 'abcdefghijklmnopqrstuvwxyz012345', 'the return page needs the same token');
  assert.equal(page.stored.lhd_signin_back, '/auth/v1/oidc/authorize?client_id=rashio&redirect_uri=https%3A%2F%2Frashio.app%2Fcb&state=s&nonce=n&code_challenge=x&code_challenge_method=S256&scope=openid+email', 'and the way back');
  assert.deepEqual(page.assigned, [googleUrl]);
  assert.deepEqual(page.prompts, 0, 'no passkey prompt');
});

test('Sign in with Google that Rauthy refuses, or sends somewhere unsafe, says so and goes nowhere', async () => {
  for (const answer of [
    () => new Response('{}', { status: 400 }),
    () => new Response('x', { status: 202 }),
    () => new Response('x', { status: 202, headers: { Location: 'http://accounts.google.com/o' } }),
    () => new Response('x', { status: 202, headers: { Location: 'javascript:alert(1)' } }),
  ]) {
    const page = await signInPage({ google: true, action: 'google', routes: { [googleStart]: answer } });
    assert.deepEqual(page.assigned, []);
    assert.match(page.status.textContent, /couldn’t start Google sign-in/);
    assert.equal(page.google.disabled, false);
    assert.equal(page.submit.disabled, false);
    assert.equal(page.passkey.disabled, false);
  }
});

test('Sign in with Google that never answers ends with a message, not a page that is busy for good', async () => {
  const page = await signInPage({ google: true, action: 'google', fastTimers: true, routes: { [googleStart]: () => new Promise(() => {}) } });
  assert.match(page.status.textContent, /That took too long/);
  assert.deepEqual(page.assigned, []);
  assert.equal(page.google.disabled, false);
});

test('every button is locked while Google sign-in is under way', async () => {
  let during;
  const page = await signInPage({ google: true, action: 'google', routes: { [googleStart]: () => new Response('t', { status: 202, headers: { Location: googleUrl } }) } });
  during = page;
  assert.deepEqual(during.assigned, [googleUrl]);
  // Left locked on the way out: the browser is already leaving for Google.
  assert.equal(during.google.disabled, true);
  assert.equal(during.submit.disabled, true);
  assert.equal(during.passkey.disabled, true);
});

test('coming Back to the saved page (from Google or from an app) starts it over, and a fresh load is left alone', async () => {
  const page = await signInPage({ google: true, action: 'google', routes: { [googleStart]: () => new Response('t', { status: 202, headers: { Location: googleUrl } }) } });
  assert.equal(page.google.disabled, true);
  page.window.listeners.pageshow({ persisted: false });
  assert.equal(page.reloaded.length, 0, 'a fresh load is not a return');
  page.window.listeners.pageshow({ persisted: true });
  assert.equal(page.reloaded.length, 1, 'a restored page looks at the session again instead of staying locked or hidden');
});

// ---- Single sign-on: already signed in, continue ---------------------------------------------------------
const refreshPath = '/auth/v1/oidc/authorize/refresh';
const accepted = () => new Response(null, { status: 202, headers: { Location: redirectTo } });
const refusedRefresh = () => json({ message: 'no session' }, 401);
const redirectAnswer = () => ({ type: 'opaqueredirect', ok: false, status: 0 });
const errorBack = 'https://rashio.app/cb?error=login_required&state=s&iss=https%3A%2F%2Flogin.example%2Fauth%2Fv1%2F';

test('signed in already: the page continues with the session and never shows the form or asks for a password', async () => {
  const page = await signInPage({ loginAction: 'Refresh', leaves: true, routes: { [refreshPath]: accepted } });
  assert.deepEqual(page.assigned, [redirectTo]);
  assert.deepEqual(page.replaced, [redirectTo], 'the page leaves no history entry, so Back from the app is not a trap');
  assert.equal(page.signinUi.hidden, true, 'the sign-in form is not shown');
  assert.equal(page.continueBox.hidden, false, 'a short "signing you in" message is');
  assert.deepEqual(page.calls.map(call => call.path), [authorizePath, refreshPath], 'no proof-of-work and no password request');
  const refresh = page.calls[1];
  assert.equal(refresh.headers['X-CSRF-Token'], 'abcdefghijklmnopqrstuvwxyz012345');
  assert.deepEqual(refresh.body, { client_id: 'rashio', redirect_uri: 'https://rashio.app/cb', state: 's', nonce: 'n', scopes: ['openid', 'email'],
    code_challenge: 'x', code_challenge_method: 'S256' });
});

test('signed in already, an app with no nonce: the empty value is left out of the request', async () => {
  const page = await signInPage({ loginAction: 'Refresh', leaves: true, routes: { [refreshPath]: accepted },
    appQuery: 'client_id=opencloud&redirect_uri=https%3A%2F%2Fdrive.example%2Fcb&state=s&code_challenge=x&code_challenge_method=S256&scope=openid' });
  assert.equal('nonce' in page.calls[1].body, false);
  assert.deepEqual(page.assigned, [redirectTo]);
});

// ---- Apps without PKCE (a confidential client such as Postiz sends no code_challenge) ----------------------
// Rauthy 0.38 refuses a code_challenge_method for a client that has no challenge configured
// ("'code_challenge' not enabled for this client"), so the page must not invent one.
const noPkceQuery = 'client_id=no-pkce-app&redirect_uri=https%3A%2F%2Fapp.example%2Fsettings&response_type=code&scope=openid+profile+email&state=s';
const refusesMethod = ok => body => ('code_challenge_method' in body || 'code_challenge' in body) ? json({ error: 'BadRequest' }, 400) : ok();

test('an app without PKCE, signed in already: no code_challenge and no code_challenge_method are sent', async () => {
  const page = await signInPage({ loginAction: 'Refresh', leaves: true, routes: { [refreshPath]: refusesMethod(accepted) }, appQuery: noPkceQuery });
  assert.deepEqual(page.calls[1].body, { client_id: 'no-pkce-app', redirect_uri: 'https://app.example/settings', state: 's', scopes: ['openid', 'profile', 'email'] });
  assert.deepEqual(page.assigned, [redirectTo]);
});

test('an app without PKCE, password sign-in: no code_challenge and no code_challenge_method are sent', async () => {
  const page = await signInPage({ email: 'me@lefthanddev.com', password: 'pw', appQuery: noPkceQuery,
    routes: { [authorizePath]: refusesMethod(accepted) } });
  const authorized = page.calls.find(call => call.path === authorizePath && call.body);
  assert.ok(!('code_challenge' in authorized.body));
  assert.ok(!('code_challenge_method' in authorized.body));
  assert.equal(authorized.body.client_id, 'no-pkce-app');
  assert.deepEqual(page.assigned, [redirectTo]);
});

test('a stray code_challenge_method without a challenge is dropped', async () => {
  const page = await signInPage({ loginAction: 'Refresh', leaves: true, routes: { [refreshPath]: refusesMethod(accepted) },
    appQuery: noPkceQuery + '&code_challenge_method=S256' });
  assert.ok(!('code_challenge_method' in page.calls[1].body));
  assert.deepEqual(page.assigned, [redirectTo]);
});

test('a PKCE app that sends a challenge but no method still gets S256, as before', async () => {
  const page = await signInPage({ loginAction: 'Refresh', leaves: true, routes: { [refreshPath]: accepted },
    appQuery: 'client_id=rashio&redirect_uri=https%3A%2F%2Frashio.app%2Fcb&state=s&code_challenge=x&scope=openid' });
  assert.equal(page.calls[1].body.code_challenge, 'x');
  assert.equal(page.calls[1].body.code_challenge_method, 'S256');
});

test('signed in already, but Rauthy will not continue: the form comes back so the person can sign in', async () => {
  const page = await signInPage({ loginAction: 'Refresh', routes: { [refreshPath]: refusedRefresh }, action: 'none' });
  assert.deepEqual(page.assigned, []);
  assert.equal(page.signinUi.hidden, false, 'the form is shown again');
  assert.equal(page.continueBox.hidden, true);
  assert.equal(page.submit.disabled, false);
});

test('an app that keeps bouncing the person back here does not loop: after three tries the form is shown', async () => {
  const recent = JSON.stringify([Date.now() - 1000, Date.now() - 2000, Date.now() - 3000]);
  const page = await signInPage({ loginAction: 'Refresh', action: 'none', session: { lhd_continue_rashio: recent }, routes: {} });
  assert.equal(page.calls.some(call => call.path === refreshPath), false, 'no more automatic continues');
  assert.equal(page.signinUi.hidden, false);
  // Old entries do not count.
  const old = JSON.stringify([Date.now() - 60000, Date.now() - 61000, Date.now() - 62000]);
  const again = await signInPage({ loginAction: 'Refresh', leaves: true, session: { lhd_continue_rashio: old }, routes: { [refreshPath]: accepted } });
  assert.deepEqual(again.assigned, [redirectTo]);
  assert.equal(JSON.parse(again.session.lhd_continue_rashio).length, 1, 'only the recent try is kept');
});

test('the "use a different account" link asks Rauthy to sign in again (prompt=login)', async () => {
  const page = await signInPage({ loginAction: 'Refresh', leaves: true, routes: { [refreshPath]: accepted } });
  const link = new URL(page.anchor.href, 'https://login.example');
  assert.equal(link.pathname, '/auth/v1/oidc/authorize');
  assert.equal(link.searchParams.get('prompt'), 'login');
  assert.equal(link.searchParams.get('client_id'), 'rashio');
  assert.equal(link.searchParams.get('state'), 's');
});

test('nobody signed in: Rauthy’s answer is not followed, and the ordinary form works as before', async () => {
  const page = await signInPage({ routes: { [authorizePath]: () => new Response(null, { status: 202, headers: { Location: redirectTo } }) } });
  assert.equal(page.calls[0].redirect, 'manual', 'the page visit is never followed to another site');
  assert.deepEqual(page.assigned, [redirectTo]);
  assert.deepEqual(page.replaced, [], 'after typing a password the sign-in page stays in the history, as before');
});

test('prompt=none with nobody signed in goes straight back to the app with login_required, and shows no form', async () => {
  for (const prompt of ['none', 'none+consent']) {
    const page = await signInPage({ visitAnswer: redirectAnswer, leaves: true,
      appQuery: 'client_id=rashio&redirect_uri=https%3A%2F%2Frashio.app%2Fcb&state=s&nonce=n&code_challenge=x&code_challenge_method=S256&scope=openid&prompt=' + prompt });
    assert.deepEqual(page.assigned, [errorBack], prompt);
    assert.deepEqual(page.replaced, [errorBack], 'no history entry for a page that showed nothing');
    assert.equal(page.calls.length, 1, 'only the visit: no password, no proof-of-work');
  }
});

test('prompt=none keeps any query already on the return address, and leaves state out when the app sent none', async () => {
  const page = await signInPage({ visitAnswer: redirectAnswer, leaves: true,
    appQuery: 'client_id=rashio&redirect_uri=https%3A%2F%2Frashio.app%2Fcb%3Fa%3D1&code_challenge=x&code_challenge_method=S256&scope=openid&prompt=none' });
  const sent = new URL(page.assigned[0]);
  assert.equal(sent.searchParams.get('a'), '1');
  assert.equal(sent.searchParams.get('error'), 'login_required');
  assert.equal(sent.searchParams.has('state'), false);
});

// ---- prompt=consent: Rauthy wants a click, so one button instead of a password form -----------------------
const consentQuery = 'client_id=rashio&redirect_uri=https%3A%2F%2Frashio.app%2Fcb&state=s&nonce=n&code_challenge=x&code_challenge_method=S256&scope=openid&prompt=consent';
const sessionInfoPath = '/auth/v1/oidc/sessioninfo';
const signedIn = () => json({ id: 'sess', user_id: 'u1', state: 'Auth' });
const profile = () => json({ email: 'teacher@school.example' });
const consentRoutes = extra => ({ [sessionInfoPath]: signedIn, '/auth/v1/users/u1': profile, ...extra });

test('prompt=consent, signed in: one "Continue as <email>" button, and nothing happens until it is pressed', async () => {
  const page = await signInPage({ appQuery: consentQuery, offer: true, routes: consentRoutes({ [refreshPath]: accepted }) });
  assert.equal(page.consentBox.hidden, false);
  assert.equal(page.signinUi.hidden, true, 'no password form');
  assert.equal(page.consentText.textContent, 'Continue as teacher@school.example?');
  assert.deepEqual(page.assigned, [], 'not continued yet');
  assert.equal(page.calls.some(call => call.path === refreshPath), false);
  await page.consentButton.listeners.click();
  assert.deepEqual(page.assigned, [redirectTo]);
  assert.deepEqual(page.replaced, [redirectTo]);
  assert.equal(page.calls.find(call => call.path === refreshPath).headers['X-CSRF-Token'], 'abcdefghijklmnopqrstuvwxyz012345');
});

test('prompt=consent: the email is shown as text, never as page markup', async () => {
  const page = await signInPage({ appQuery: consentQuery, offer: true,
    routes: consentRoutes({ '/auth/v1/users/u1': () => json({ email: '<img src=x onerror=alert(1)>@x.example' }) }) });
  assert.equal(page.consentText.textContent, 'Continue as <img src=x onerror=alert(1)>@x.example?');
  assert.equal('innerHTML' in page.consentText, false, 'set as text');
});

test('prompt=consent: the link to use another account asks Rauthy to sign in again', async () => {
  const page = await signInPage({ appQuery: consentQuery, offer: true, routes: consentRoutes({}) });
  const link = new URL(page.consentOther.href, 'https://login.example');
  assert.equal(link.searchParams.get('prompt'), 'login');
  assert.equal(link.searchParams.get('client_id'), 'rashio');
});

test('prompt=consent without a full session, or when asked to sign in again: the ordinary form', async () => {
  for (const [name, routes, query] of [
    ['not signed in', { [sessionInfoPath]: () => json({ message: 'none' }, 401) }, consentQuery],
    ['half-way signed in', { [sessionInfoPath]: () => json({ id: 's', user_id: 'u1', state: 'Init' }) }, consentQuery],
    ['signed out but still known', { [sessionInfoPath]: () => json({ id: 's', user_id: 'u1', state: 'LoggedOut' }) }, consentQuery],
    ['signed in but no user id', { [sessionInfoPath]: () => json({ id: 's', state: 'Auth' }) }, consentQuery],
    ['prompt=login too', consentRoutes({}), consentQuery + '+login'],
  ]) {
    const page = await signInPage({ appQuery: query, routes, action: 'none' });
    assert.equal(page.signinUi.hidden, false, name);
    assert.equal(page.submit.disabled, false, name);
    assert.deepEqual(page.assigned, [], name);
    if (name === 'prompt=login too') assert.equal(page.calls.some(call => call.path === sessionInfoPath), false, 'no need to look at the session');
  }
});

test('prompt=consent: if the profile cannot be read the button still works, with no name', async () => {
  const page = await signInPage({ appQuery: consentQuery, offer: true,
    routes: consentRoutes({ '/auth/v1/users/u1': () => json({ message: 'no' }, 403) }) });
  assert.equal(page.consentText.textContent, 'Continue with your signed-in account?');
  assert.equal(page.consentBox.hidden, false);
});

test('prompt=consent: if Rauthy refuses the click, the ordinary form takes over', async () => {
  const page = await signInPage({ appQuery: consentQuery, offer: true, routes: consentRoutes({ [refreshPath]: refusedRefresh }) });
  await page.consentButton.listeners.click();
  assert.deepEqual(page.assigned, []);
  assert.equal(page.consentBox.hidden, true);
  assert.equal(page.signinUi.hidden, false);
  assert.equal(page.submit.disabled, false, 'the form is usable');
});

test('the form starts out hidden while the page checks for a session, and is shown and focused when there is none', async () => {
  const page = await signInPage({ routes: {}, action: 'none' });
  assert.equal(page.signinUi.classes.has('checking'), false, 'revealed once the page knows nobody is signed in');
  const passed = await signInPage({ loginAction: 'Refresh', leaves: true, routes: { [refreshPath]: accepted } });
  assert.equal(passed.signinUi.classes.has('checking'), true, 'never revealed for a person who is passed straight on');
  const refused = await signInPage({ loginAction: 'Refresh', action: 'none', routes: { [refreshPath]: refusedRefresh } });
  assert.equal(refused.signinUi.classes.has('checking'), false, 'revealed when Rauthy will not continue');
});

test('the form is focused when it is shown, and the form is shown with its message when the page cannot start', async () => {
  const ordinary = await signInPage({ routes: {}, action: 'none' });
  assert.equal(ordinary.email.focused, true, 'the email box is ready to type in');
  const passedOn = await signInPage({ loginAction: 'Refresh', leaves: true, routes: { [refreshPath]: accepted } });
  assert.equal(passedOn.signinUi.classes.has('checking'), true);
  // Rauthy refuses the app's request (a bad return address answers an error page): the form is shown, with the message.
  const broken = await signInPage({ visitAnswer: () => new Response('<p>nope</p>', { status: 400 }), routes: {}, failsToStart: true });
  assert.equal(broken.signinUi.classes.has('checking'), false, 'the message is not left hidden');
  assert.match(broken.status.textContent, /can’t sign you in right now/);
  assert.deepEqual(broken.assigned, []);
});

test('the style sheet shows the form by itself after a short delay, so a script that never runs cannot hide it for good', async t => {
  silent(t);
  const css = await (await worker.fetch(visit('/signup/style.css', {}, site), env)).text();
  assert.match(css, /#signin-ui\.checking\{visibility:hidden;animation:lhd-reveal 0s [0-9.]+s forwards\}/);
  assert.match(css, /@keyframes lhd-reveal\{to\{visibility:visible\}\}/);
  const page = await (await worker.fetch(visit('/auth/v1/oidc/authorize?' + query), env)).text();
  assert.match(page, /<div id="signin-ui" class="checking">/);
});

test('without prompt=consent the page never looks at who is signed in', async () => {
  const page = await signInPage({ routes: {}, action: 'none' });
  assert.equal(page.calls.some(call => call.path === sessionInfoPath), false);
});

test('prompt=none signed in: continues without a form; if Rauthy will not, the app is told login_required', async () => {
  const q = 'client_id=rashio&redirect_uri=https%3A%2F%2Frashio.app%2Fcb&state=s&nonce=n&code_challenge=x&code_challenge_method=S256&scope=openid&prompt=none';
  const ok = await signInPage({ loginAction: 'Refresh', leaves: true, appQuery: q, routes: { [refreshPath]: accepted } });
  assert.deepEqual(ok.assigned, [redirectTo]);
  const no = await signInPage({ loginAction: 'Refresh', leaves: true, appQuery: q, routes: { [refreshPath]: refusedRefresh } });
  assert.deepEqual(no.assigned, [errorBack]);
});

test('prompt=none never shows the form, even if Rauthy offers a sign-in instead of continuing', async () => {
  const page = await signInPage({ loginAction: 'None', leaves: true,
    appQuery: 'client_id=rashio&redirect_uri=https%3A%2F%2Frashio.app%2Fcb&state=s&code_challenge=x&code_challenge_method=S256&scope=openid&prompt=none' });
  assert.deepEqual(page.assigned, [errorBack]);
});

test('a redirect from Rauthy WITHOUT prompt=none is not trusted: nowhere is the person sent', async () => {
  const page = await signInPage({ visitAnswer: redirectAnswer, action: 'none', routes: {} }).catch(error => error);
  // The page never becomes ready (it says it cannot sign in) and goes nowhere.
  assert.ok(page instanceof Error, 'the page stays unready');
});

test('prompt=none refuses to send a return address that is not a web address', async () => {
  const page = await signInPage({ visitAnswer: redirectAnswer, leaves: true,
    appQuery: 'client_id=rashio&redirect_uri=javascript%3Aalert(1)&state=s&code_challenge=x&code_challenge_method=S256&scope=openid&prompt=none' });
  assert.deepEqual(page.assigned, []);
});

// ---- The page Google sends the person back to ---------------------------------------------------------
const callbackPath = '/auth/v1/providers/callback';
const returnQuery = '?state=gs&code=gc';
const authorizeBack = '/auth/v1/oidc/authorize?' + query;
const kept = () => ({ lhd_csrf: 'abcdefghijklmnopqrstuvwxyz012345', pkce_verifier_upstream: 'verifier-1', provider_token: 'xsrf-1', lhd_signin_back: authorizeBack });

test('the return page is a branded page for visits only, and the Worker still calls nobody', async t => {
  silent(t);
  const response = await worker.fetch(visit(callbackPath + returnQuery), env);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /<title>Signing you in \| Left Hand Dev<\/title>/);
  assert.doesNotMatch(body, /rauthy|google/i);
  assert.match(body, /<script src="\/signin\/provider\.js" defer><\/script>/);
  assert.match(response.headers.get('Content-Security-Policy'), /script-src 'self'.*connect-src 'self'/);
  assert.equal(response.headers.getSetCookie().length, 0);
  // Rauthy's own script requests to the same address are left alone, as is anything that is not a visit.
  for (const headers of [{ Accept: '*/*' }, { 'Sec-Fetch-Mode': 'cors', Accept: '*/*' }]) {
    assert.equal((await worker.fetch(visit(callbackPath + returnQuery, headers), env)).status, 404);
  }
  assert.equal((await worker.fetch(new Request(login + callbackPath, { method: 'POST', body: '{}', headers: { Origin: login } }), env)).status, 404);
  const proxied = await worker.fetch(visit('/signup/_activation' + callbackPath + returnQuery, html, site), env);
  assert.equal(proxied.status, 200);
});

test('the return script only talks to its own origin and to Rauthy’s callback address', () => {
  const returned = scripts.get('/signin/provider.js');
  assert.doesNotMatch(returned, /https?:\/\//);
  assert.match(returned, /'\/auth\/v1\/providers\/callback'/);
  assert.match(returned, /backPath\.startsWith\('\/auth\/v1\/oidc\/authorize\?'\)/);
});

async function returnPage({ search = returnQuery, store = kept(), routes = {}, fastTimers = false, promptHangs = false, passkeyFails = false } = {}) {
  const calls = [];
  const assigned = [];
  let prompts = 0;
  let atPrompt = null;
  const element = (extra = {}) => ({ textContent: '', dataset: {}, ...extra });
  const status = element();
  const back = element({ hidden: true });
  const link = element({ href: '/account' });
  const termsBox = element({ hidden: true });
  const termsText = element();
  const termsAccept = element({ disabled: true, hidden: false, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } });
  const termsDecline = element({ disabled: true, hidden: false, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } });
  const termsLater = element({ disabled: true, hidden: true, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } });
  const termsStatus = element();
  const localStorage = { getItem: name => store[name] ?? null, setItem: (name, value) => { store[name] = value; }, removeItem: name => { delete store[name]; } };
  const document = { querySelector: selector => ({ '#provider-status': status, '#provider-back': back, '#provider-back-link': link,
    '#terms-step': termsBox, '#terms-text': termsText, '#terms-accept': termsAccept, '#terms-decline': termsDecline, '#terms-later': termsLater, '#terms-status': termsStatus })[selector] };
  const href = login + callbackPath + search;
  const url = new URL(href);
  const location = { pathname: url.pathname, search: url.search, href };
  const window = { location: { href, origin: login, assign: target => assigned.push(target) } };
  const fetch = async (input, init = {}) => {
    const path = new URL(input, href).pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, body, headers: init.headers });
    const route = routes[path];
    if (!route) throw new Error('unexpected call ' + path);
    return route(body);
  };
  const navigator = { credentials: { get: async options => {
    prompts += 1;
    atPrompt = Object.keys(store).sort();
    if (promptHangs) return new Promise(() => {});
    if (passkeyFails) throw new Error('NotAllowedError');
    assert.ok(ArrayBuffer.isView(options.publicKey.challenge));
    return { id: 'cred', rawId: Uint8Array.of(1, 2), type: 'public-key', getClientExtensionResults: () => ({}),
      response: { authenticatorData: Uint8Array.of(3), clientDataJSON: Uint8Array.of(4), signature: Uint8Array.of(5), userHandle: null } };
  } } };
  const timer = fastTimers ? fn => setTimeout(fn, 30) : setTimeout;
  const context = vm.createContext({ document, location, window, fetch, navigator, localStorage, TextEncoder, crypto, URL, URLSearchParams, atob, btoa, Response,
    AbortController, setTimeout: timer, clearTimeout });
  vm.runInContext(scripts.get('/signin/provider.js'), context);
  for (let waited = 0; !assigned.length && status.dataset.state !== 'error' && (termsBox.hidden || termsAccept.disabled) && termsStatus.dataset.state !== 'error' && waited < 3000; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
  await new Promise(resolve => setTimeout(resolve, 20));
  return { calls, assigned, prompts, status, back, link, store, atPrompt, termsBox, termsText, termsAccept, termsDecline, termsStatus };
}
const callback = status => () => new Response(status === 202 ? 'x' : null, { status, headers: status === 202 ? { Location: redirectTo } : {} });
const noSecretsLeft = page => assert.deepEqual(Object.keys(page.store).sort(), ['lhd_signin_back'], 'the one-use secrets are gone');

test('Google’s answer goes to Rauthy as is, with the kept proof key and token, and a good reply goes on to the app', async () => {
  const page = await returnPage({ routes: { [callbackPath]: callback(202) } });
  assert.equal(page.calls.length, 1);
  assert.deepEqual(page.calls[0].body, { state: 'gs', code: 'gc', pkce_verifier: 'verifier-1', xsrf_token: 'xsrf-1' });
  assert.equal(page.calls[0].headers['X-CSRF-Token'], 'abcdefghijklmnopqrstuvwxyz012345');
  assert.deepEqual(page.assigned, [redirectTo]);
  noSecretsLeft(page);
  const withIssuer = await returnPage({ search: returnQuery + '&iss=https%3A%2F%2Faccounts.google.com', routes: { [callbackPath]: callback(202) } });
  assert.equal(withIssuer.calls[0].body.iss_atproto, 'https://accounts.google.com');
});

test('the account page’s own client ends on the branded account page', async () => {
  const store = { ...kept(), lhd_signin_back: '/auth/v1/oidc/authorize?client_id=rauthy&state=account' };
  const page = await returnPage({ store, routes: { [callbackPath]: () => new Response('x', { status: 202, headers: { Location: login + '/auth/v1/oidc/callback?code=c&state=account' } }) } });
  assert.deepEqual(page.assigned, ['/account']);
});

test('an account that needs a passkey after Google gets the passkey prompt, then goes on', async () => {
  const page = await returnPage({ routes: {
    [callbackPath]: () => json({ code: 'k9' }),
    [startPath]: () => challenge(),
    [finishPath]: () => json({ loc: redirectTo }, 202),
  } });
  assert.deepEqual(page.calls.find(call => call.path === startPath).body, { purpose: { Login: 'k9' } });
  assert.equal(page.prompts, 1);
  assert.deepEqual(page.atPrompt, ['lhd_csrf', 'lhd_signin_back'], 'the one-use secrets are already spent while the prompt is open');
  assert.deepEqual(page.assigned, [redirectTo]);
  noSecretsLeft(page);
  const declined = await returnPage({ passkeyFails: true, routes: { [callbackPath]: () => json({ code: 'k9' }), [startPath]: () => challenge() } });
  assert.deepEqual(declined.assigned, []);
  assert.match(declined.status.textContent, /Google sign-in didn’t work/);
  assert.equal(declined.back.hidden, false);
  noSecretsLeft(declined);
});

test('an existing account, a person who is not known, a busy server and the rest each get a plain message and a way back', async () => {
  const cases = [
    [403, /already have a LeftHandDev account with this email/],
    [404, /no LeftHandDev account for that Google account/],
    [406, /needs a passkey/],
    [429, /Too many tries/],
    [500, /Google sign-in didn’t work/],
  ];
  for (const [code, message] of cases) {
    const page = await returnPage({ routes: { [callbackPath]: () => json({ message: 'raw text from Rauthy' }, code) } });
    assert.match(page.status.textContent, message, String(code));
    assert.doesNotMatch(page.status.textContent, /raw text|rauthy/i, 'Rauthy’s own wording is not shown');
    assert.equal(page.status.dataset.state, 'error');
    assert.equal(page.back.hidden, false);
    assert.equal(page.link.href, authorizeBack, 'back goes to the page the person started from');
    assert.deepEqual(page.assigned, []);
    noSecretsLeft(page);
  }
  const otp = await returnPage({ routes: { [callbackPath]: () => json({ code: 'c', active_otps: ['x'] }) } });
  assert.match(otp.status.textContent, /code sent by email/);
  assert.deepEqual(otp.assigned, []);
  noSecretsLeft(otp);
});

test('an account that Google just linked, or that needs details, goes to the account page', async () => {
  for (const code of [204, 205]) {
    const page = await returnPage({ routes: { [callbackPath]: () => new Response(null, { status: code }) } });
    assert.deepEqual(page.assigned, ['/account'], String(code));
    noSecretsLeft(page);
  }
});

test('when Google itself says no, or the kept details are missing, nobody is called', async () => {
  const none = await returnPage({ search: '?error=access_denied&state=gs', routes: {} });
  assert.match(none.status.textContent, /Google sign-in was cancelled/);
  const other = await returnPage({ search: '?error=server_error&error_description=secret+words', routes: {} });
  assert.match(other.status.textContent, /couldn’t sign you in/);
  assert.doesNotMatch(other.status.textContent, /secret words/);
  const missing = [{}, { ...kept(), lhd_csrf: undefined }, { ...kept(), pkce_verifier_upstream: undefined }, { ...kept(), provider_token: undefined }];
  for (const store of missing) {
    const page = await returnPage({ store, routes: {} });
    assert.match(page.status.textContent, /has expired/);
    assert.equal(page.calls.length, 0);
  }
  const noCode = await returnPage({ search: '?state=gs', routes: {} });
  assert.match(noCode.status.textContent, /has expired/);
  assert.equal(noCode.calls.length, 0);
});

test('the way back is only ever one of this site’s sign-in addresses', async () => {
  for (const bad of ['https://evil.example/x', 'javascript:alert(1)', '//evil.example/', '/auth/v1/admin/users']) {
    const page = await returnPage({ store: { ...kept(), lhd_signin_back: bad }, routes: { [callbackPath]: () => json({}, 403) } });
    assert.equal(page.link.href, '/account', bad);
  }
});

test('Rauthy sending the person somewhere unsafe, or never answering, ends with a message and goes nowhere', async () => {
  for (const location of ['javascript:alert(1)', 'data:text/html,x', 'ftp://example.org/x']) {
    const page = await returnPage({ routes: { [callbackPath]: () => new Response('x', { status: 202, headers: { Location: location } }) } });
    assert.deepEqual(page.assigned, [], location);
    assert.match(page.status.textContent, /Google sign-in didn’t work/);
  }
  const hang = await returnPage({ fastTimers: true, routes: { [callbackPath]: () => new Promise(() => {}) } });
  assert.match(hang.status.textContent, /That took too long/);
  assert.deepEqual(hang.assigned, []);
  noSecretsLeft(hang);
  const prompt = await returnPage({ fastTimers: true, promptHangs: true, routes: { [callbackPath]: () => json({ code: 'k9' }), [startPath]: () => challenge() } });
  assert.match(prompt.status.textContent, /That took too long/);
});

// The terms step: Rauthy answers 206 until the person accepts the current terms (13 or older, Terms, Privacy).
const tosPath = '/auth/v1/tos/latest';
const acceptPath = '/auth/v1/tos/accept';
const logoutPathApi = '/auth/v1/oidc/logout';
const tosText = 'I’m 13 or older, and I agree to the LeftHandDev Terms and Privacy Policy. <b>not markup</b>';
const needsTerms = (code = 'await-1') => new Response(JSON.stringify({ tos_await_code: code }), { status: 206, headers: { 'Content-Type': 'application/json', 'x-csrf-token': 'csrf-after-sign-in-0123456789' } });
const latestTerms = () => json({ ts: 1765000000, is_html: false, content: tosText });
const termsRoutes = (extra = {}) => ({ [tosPath]: latestTerms, [acceptPath]: () => accepted(), [logoutPathApi]: () => new Response(null, { status: 302 }), ...extra });
const settle = async page => { for (let waited = 0; page.termsAccept.disabled && page.termsStatus.dataset.state !== 'error' && waited < 2000; waited += 10) await new Promise(resolve => setTimeout(resolve, 10)); };
const press = async (page, button) => { await page[button].listeners.click(); for (let waited = 0; !page.assigned.length && !page.termsAccept.hidden && waited < 2000; waited += 10) await new Promise(resolve => setTimeout(resolve, 10)); };

test('terms step after a password: the terms are shown as text, and agreeing sends Rauthy the code and goes on to the app', async () => {
  const page = await signInPage({ email: 'new@example.com', password: 'pw', terms: true, routes: termsRoutes({ [authorizePath]: () => needsTerms() }) });
  await settle(page);
  assert.equal(page.termsBox.hidden, false);
  assert.equal(page.signinUi.hidden, true, 'the sign-in form is put away');
  assert.equal(page.termsText.textContent, tosText, 'Rauthy’s text is set as text, never as markup');
  assert.deepEqual(page.assigned, [], 'nothing happens until the person answers');
  await press(page, 'termsAccept');
  const accept = page.calls.find(call => call.path === acceptPath);
  assert.deepEqual(accept.body, { tos_ts: 1765000000, accept_code: 'await-1' });
  assert.equal(accept.headers['X-CSRF-Token'], 'csrf-after-sign-in-0123456789', 'the token Rauthy sent with its 206 is used');
  assert.deepEqual(page.assigned, [redirectTo]);
});

test('terms step: "I’m under 13" signs the browser out, explains class codes, and goes nowhere', async () => {
  const page = await signInPage({ email: 'kid@example.com', password: 'pw', terms: true, routes: termsRoutes({ [authorizePath]: () => needsTerms() }) });
  await settle(page);
  await press(page, 'termsDecline');
  assert.ok(!page.calls.some(call => call.path === acceptPath), 'nothing is accepted');
  const out = page.calls.find(call => call.path === logoutPathApi);
  assert.ok(out, 'the session is ended');
  assert.equal(out.headers['X-CSRF-Token'], 'csrf-after-sign-in-0123456789');
  assert.match(page.termsText.textContent, /13 and older[\s\S]*class code/);
  assert.match(page.termsStatus.textContent, /signed out/);
  assert.equal(page.termsAccept.hidden, true);
  assert.equal(page.termsDecline.hidden, true);
  assert.equal(page.termsText.focused, true, 'focus moves to the explanation, not a hidden button');
  assert.deepEqual(page.assigned, []);
});

test('terms step on the way in with an existing session (single sign-on), before any app gets a code', async () => {
  const page = await signInPage({ loginAction: 'Refresh', terms: true, routes: termsRoutes({ '/auth/v1/oidc/authorize/refresh': () => needsTerms('await-sso') }) });
  await settle(page);
  assert.equal(page.termsBox.hidden, false);
  assert.equal(page.continueBox.hidden, true, '"Signing you in" is put away');
  assert.deepEqual(page.assigned, []);
  await press(page, 'termsAccept');
  assert.equal(page.calls.find(call => call.path === acceptPath).body.accept_code, 'await-sso');
  assert.deepEqual(page.assigned, [redirectTo]);
});

test('terms step after "Continue as": the button leads to the terms, not straight to the app', async () => {
  const page = await signInPage({ appQuery: 'client_id=rashio&redirect_uri=https%3A%2F%2Frashio.app%2Fcb&state=s&prompt=consent', offer: true,
    routes: termsRoutes({ '/auth/v1/oidc/sessioninfo': signedIn, '/auth/v1/users/u1': profile, '/auth/v1/oidc/authorize/refresh': () => needsTerms('await-consent') }) });
  page.consentButton.listeners.click();
  await settle(page);
  assert.equal(page.termsBox.hidden, false);
  assert.equal(page.consentBox.hidden, true);
  await press(page, 'termsAccept');
  assert.equal(page.calls.find(call => call.path === acceptPath).body.accept_code, 'await-consent');
  assert.deepEqual(page.assigned, [redirectTo]);
});

test('terms step after a passkey, with or without an email', async () => {
  const page = await signInPage({ action: 'passkey', terms: true, routes: termsRoutes({ [startPath]: () => challenge(), [finishPath]: () => needsTerms('await-pk') }) });
  await settle(page);
  await press(page, 'termsAccept');
  assert.equal(page.calls.find(call => call.path === acceptPath).body.accept_code, 'await-pk');
  assert.deepEqual(page.assigned, [redirectTo]);
  const resident = await signInPage({ action: 'passkey', terms: true, routes: termsRoutes({
    [startPath]: () => challenge(), [finishPath]: () => json({ resident_key_token: 'rk' }, 202), [authorizePath]: () => needsTerms('await-rk') }) });
  await settle(resident);
  await press(resident, 'termsAccept');
  assert.equal(resident.calls.find(call => call.path === acceptPath).body.accept_code, 'await-rk');
  assert.deepEqual(resident.assigned, [redirectTo]);
});

test('terms step: if the terms cannot be read, or saving fails, the page says so and goes nowhere', async () => {
  const unreadable = await signInPage({ email: 'a@example.com', password: 'pw', terms: true, routes: termsRoutes({ [authorizePath]: () => needsTerms(), [tosPath]: () => json({}, 500) }) });
  await settle(unreadable);
  assert.match(unreadable.termsStatus.textContent, /couldn’t be shown/);
  assert.equal(unreadable.termsStatus.focused, true, 'focus moves to the message');
  assert.equal(unreadable.termsAccept.hidden, true);
  assert.deepEqual(unreadable.assigned, []);
  const noCode = await signInPage({ email: 'a@example.com', password: 'pw', terms: true, routes: termsRoutes({ [authorizePath]: () => json({}, 206) }) });
  await settle(noCode);
  assert.match(noCode.termsStatus.textContent, /couldn’t be shown/);
  const refused = await signInPage({ email: 'a@example.com', password: 'pw', terms: true, routes: termsRoutes({ [authorizePath]: () => needsTerms(), [acceptPath]: () => json({ message: 'raw' }, 400) }) });
  await settle(refused);
  await press(refused, 'termsAccept');
  assert.match(refused.termsStatus.textContent, /didn’t go through/);
  assert.doesNotMatch(refused.termsStatus.textContent, /raw/);
  assert.deepEqual(refused.assigned, []);
  const profileStep = await signInPage({ email: 'a@example.com', password: 'pw', terms: true, routes: termsRoutes({ [authorizePath]: () => needsTerms(), [acceptPath]: () => new Response(null, { status: 205 }) }) });
  await settle(profileStep);
  await press(profileStep, 'termsAccept');
  assert.deepEqual(profileStep.assigned, ['/account'], '205: Rauthy wants the profile completed');
});

test('terms step after Google: a new Google account must agree before it reaches the app', async () => {
  const page = await returnPage({ routes: termsRoutes({ [callbackPath]: () => needsTerms('await-google') }) });
  assert.equal(page.termsBox.hidden, false);
  assert.equal(page.status.hidden, true, '"Finishing your sign-in" is put away');
  assert.deepEqual(page.assigned, []);
  noSecretsLeft(page);
  await page.termsAccept.listeners.click();
  for (let waited = 0; !page.assigned.length && waited < 2000; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(page.calls.find(call => call.path === acceptPath).body, { tos_ts: 1765000000, accept_code: 'await-google' });
  assert.deepEqual(page.assigned, [redirectTo]);
  const under13 = await returnPage({ routes: termsRoutes({ [callbackPath]: () => needsTerms('await-google') }) });
  await under13.termsDecline.listeners.click();
  for (let waited = 0; !under13.termsAccept.hidden && waited < 2000; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(under13.calls.some(call => call.path === logoutPathApi), 'the new account’s session is ended');
  assert.match(under13.termsText.textContent, /class code/);
  assert.deepEqual(under13.assigned, []);
});

test('both pages carry the terms step markup, hidden until Rauthy asks, with links to the published Terms and Privacy Policy', async t => {
  for (const [path, headers] of [['/auth/v1/oidc/authorize?client_id=rashio&redirect_uri=https%3A%2F%2Frashio.app%2Fcb', html], [callbackPath + returnQuery, html]]) {
    const body = await (await worker.fetch(visit(path, headers), env)).text();
    assert.match(body, /<div id="terms-step" hidden>/, path);
    assert.match(body, /href="https:\/\/lefthanddev\.com\/terms"/, path);
    assert.match(body, /href="https:\/\/lefthanddev\.com\/privacy"/, path);
    assert.match(body, /I’m 13 or older, and I agree/, path);
    assert.match(body, /I’m under 13/, path);
  }
  for (const script of [scripts.get('/signin/app.js'), scripts.get('/signin/provider.js')]) {
    assert.doesNotMatch(script, /terms have changed/, 'the old dead end is gone');
    assert.doesNotMatch(script, /termsText\.innerHTML|text\.innerHTML/, 'the terms are never set as markup');
  }
});

test('prompt=none with terms still to accept shows no screen: the app is told interaction_required', async () => {
  const page = await signInPage({ appQuery: 'client_id=rashio&redirect_uri=https%3A%2F%2Frashio.app%2Fcb&state=s&prompt=none', loginAction: 'Refresh', leaves: true,
    routes: termsRoutes({ '/auth/v1/oidc/authorize/refresh': () => needsTerms() }) });
  assert.equal(page.assigned.length, 1);
  const target = new URL(page.assigned[0]);
  assert.equal(target.origin + target.pathname, 'https://rashio.app/cb');
  assert.equal(target.searchParams.get('error'), 'interaction_required');
  assert.equal(target.searchParams.get('state'), 's');
  assert.ok(!page.calls.some(call => call.path === tosPath), 'the terms are not even fetched');
});

test('a terms version with a grace date offers "Not now", which Rauthy lets pass; the normal version never does', async () => {
  const normal = await signInPage({ email: 'a@example.com', password: 'pw', terms: true, routes: termsRoutes({ [authorizePath]: () => needsTerms() }) });
  await settle(normal);
  assert.equal(normal.termsLater.hidden, true, 'no grace date: no way to put it off');
  const graceTerms = () => json({ ts: 1765000000, is_html: false, content: tosText, opt_until: Math.floor(Date.now() / 1000) + 86400 });
  const grace = await signInPage({ email: 'a@example.com', password: 'pw', terms: true,
    routes: termsRoutes({ [authorizePath]: () => needsTerms('await-g'), [tosPath]: graceTerms, '/auth/v1/tos/deny': () => accepted() }) });
  await settle(grace);
  assert.equal(grace.termsLater.hidden, false);
  await press(grace, 'termsLater');
  assert.deepEqual(grace.calls.find(call => call.path === '/auth/v1/tos/deny').body, { tos_ts: 1765000000, accept_code: 'await-g' });
  assert.ok(!grace.calls.some(call => call.path === acceptPath));
  assert.deepEqual(grace.assigned, [redirectTo]);
  const forced = await signInPage({ email: 'a@example.com', password: 'pw', terms: true,
    routes: termsRoutes({ [authorizePath]: () => new Response(JSON.stringify({ tos_await_code: 'x', force_accept: true }), { status: 206 }), [tosPath]: graceTerms }) });
  await settle(forced);
  assert.equal(forced.termsLater.hidden, true, 'Rauthy says this person must accept: no "Not now"');
  const expired = await signInPage({ email: 'a@example.com', password: 'pw', terms: true,
    routes: termsRoutes({ [authorizePath]: () => needsTerms(), [tosPath]: () => json({ ts: 1, is_html: false, content: tosText, opt_until: 1000 }) }) });
  await settle(expired);
  assert.equal(expired.termsLater.hidden, true, 'a grace date in the past offers nothing');
});
