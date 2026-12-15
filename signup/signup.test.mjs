import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from './index.js';

const origin = 'https://lefthanddev.com';
const schema = readFileSync(new URL('./migrations/0001_signup.sql', import.meta.url), 'utf8');

function environment(t, overrides = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  db.exec(readFileSync(new URL('./migrations/0004_invites.sql', import.meta.url), 'utf8'));
  if (overrides.FIRST_PARTY_SIGNUP) {
    db.exec(readFileSync(new URL('./migrations/0002_first_party_signup.sql', import.meta.url), 'utf8'));
  }
  if (overrides.LHD_ONE_EMAIL_SIGNUP) {
    db.exec(readFileSync(new URL('./migrations/0003_one_email_signup.sql', import.meta.url), 'utf8'));
  }
  db.exec(readFileSync(new URL('./migrations/0007_myopenstem_teacher_signup.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const email = [];
  const routes = [];
  const accounts = new Set();
  const state = { rauthyUnavailable: false, credentialWrites: 0, reservations: [], resetRequests: [] };
  const user = 'createdrauthyuser';
  const token = 'a'.repeat(64);
  const proof = '__Host-rauthy-pwd-reset=encoded%2Bvalue==';
  const issuer = 'https://login.example';
  const pow = '1:19:1600000000:proof:0';
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (url === 'https://hw.oerbookshelf.app/teacher-signup-callback.php') {
      assert.equal(request.redirect, 'manual');
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.Authorization, 'Bearer ' + overrides.MYOPENSTEM_TEACHER_SIGNUP_KEY);
      state.teacherRequests.push(JSON.parse(request.body));
      return new Response(null, { status: state.teacherCallbackUnavailable ? 503 : 204 });
    }
    if (url === issuer + '/auth/v1/oidc/token') {
      assert.equal(request.redirect, 'manual');
      assert.match(request.body.get('code_verifier'), /^[a-f0-9]{64}$/);
      return Response.json({ access_token: request.body.get('code') });
    }
    if (url === issuer + '/auth/v1/oidc/userinfo') {
      assert.equal(request.redirect, 'manual');
      return Response.json({ sub: request.headers.Authorization === 'Bearer owner' ? 'owner-sub' : 'other-sub' });
    }
    assert.equal(request.redirect, 'manual');
    if (url.startsWith('https://relay.example/activation/')) {
      assert.equal(request.headers.Authorization, 'Bearer test-relay');
      if (request.method === 'PUT') {
        state.reservations.push(JSON.parse(request.body).address);
        return new Response(null, { status: 204 });
      }
      assert.equal(request.method, 'GET');
      assert.ok(url.endsWith('/' + user));
      return Response.json({ token });
    }
    if (url.endsWith('/jmap/')) {
      const [[method, args, id]] = JSON.parse(request.body).methodCalls;
      const result = method === 'x:Domain/get'
        ? { list: [{ id: 'lhd', name: 'lefthanddev.com' }] }
        : { created: { signup: { id: 'route' } } };
      if (method === 'x:MailingList/set') routes.push(args.create.signup);
      return Response.json({ methodResponses: [[method, result, id]] });
    }
    if (url === issuer + '/auth/v1/pow') {
      assert.equal(request.method, 'POST');
      return new Response(pow.slice(0, -1));
    }
    if (url === issuer + '/auth/v1/users/request_reset') {
      assert.equal(request.method, 'POST');
      const input = JSON.parse(request.body);
      assert.deepEqual(input, { email: input.email, pow });
      state.resetRequests.push(input.email);
      return new Response(null, { status: 200 });
    }
    if (url === issuer + '/auth/v1/users/' + user + '/reset/' + token) {
      assert.equal(request.headers.Accept, 'application/json');
      return Response.json({ csrf_token: 'test-csrf', password_policy: {} }, {
        headers: { 'Set-Cookie': proof + '; Secure; HttpOnly; Path=/' },
      });
    }
    if (url === issuer + '/auth/v1/users/' + user + '/reset') {
      assert.equal(request.method, 'PUT');
      assert.equal(request.headers.Cookie, proof);
      assert.equal(request.headers['x-pwd-csrf-token'], 'test-csrf');
      const input = JSON.parse(request.body);
      assert.equal(input.magic_link_id, token);
      if (state.passkeyRequired && input.mfa_code !== 'a'.repeat(48)) {
        return Response.json({ message: 'MFA code is missing' }, { status: 400 });
      }
      state.credentialWrites += 1;
      return new Response(null, { status: 202, headers: { Location: 'https://attacker.example/' } });
    }
    if (request.method === 'GET') {
      const address = decodeURIComponent(url.split('/').at(-1));
      return accounts.has(address) ? Response.json({ id: 'existing' }) : new Response(null, { status: 404 });
    }
    if (state.rauthyUnavailable) return new Response(null, { status: 503 });
    const body = JSON.parse(request.body);
    assert.deepEqual(body.roles, []);
    accounts.add(body.email);
    return Response.json({ id: user, email: body.email });
  });
  const env = {
    SIGNUPS: { prepare: sql => ({ bind: (...args) => ({
      run: async () => ({ meta: { changes: db.prepare(sql).run(...args).changes } }),
      first: async () => db.prepare(sql).get(...args) ?? null,
    }) }) },
    EMAIL: { send: async message => { email.push(message); } },
    SIGNUP_LIMIT: { limit: async () => ({ success: true }) },
    RECOVERY_LIMIT: { limit: async () => ({ success: true }) },
    SITE_ORIGIN: origin,
    LHD_PUBLIC_SIGNUP: '1',
    // Older tests build @lefthanddev.com addresses without invitations; production leaves this unset.
    LHD_OPEN_BRANDED_SIGNUP: '1',
    LHD_TURNSTILE_OPTIONAL: '1',
    STALWART_URL: 'https://mail.example/jmap/',
    RAUTHY_URL: 'https://login.example/auth/v1',
    RAUTHY_KEY: 'test',
    STALWART_KEY: 'test',
    ...overrides,
  };
  const get = path => worker.fetch(new Request(origin + path), env);
  // Signup posts confirm the 13-or-older box unless a test says otherwise (age13: null leaves it out).
  const withAge = (path, fields) => path === '/signup' && !Object.hasOwn(fields, 'age13') ? { age13: '1', ...fields }
    : Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null));
  const post = (path, fields, from = origin) => worker.fetch(new Request(origin + path, {
    method: 'POST',
    headers: { Origin: from },
    body: new URLSearchParams(withAge(path, fields)),
  }), env);
  const code = () => email.at(-1).text.match(/\/signup\/verify#([a-f0-9]{64})/)[1];
  const setup = (path, fields, cookie, from = issuer) => worker.fetch(new Request(issuer + path,
    fields ? { method: 'POST', body: new URLSearchParams(fields), headers: {
      Origin: from, ...(cookie ? { Cookie: cookie } : {}),
    } } : {}), env);
  return { accounts, code, db, email, env, get, post, pow, proof, routes, setup, state, token, user };
}

test('verifies recovery first, provisions once, and keeps the password with Rauthy', async t => {
  const app = environment(t);
  const response = await app.post('/signup', { name: 'New-Teacher', email: 'teacher@example.com' });
  assert.match(await response.text(), /Check your inbox/);
  assert.equal(app.email[0].to, 'teacher@example.com');
  assert.equal(app.routes.length, 0);
  assert.equal(app.accounts.size, 0);
  assert.match(await (await app.get('/signup/verify#' + app.code())).text(), /Confirm and create account/);
  assert.equal(app.accounts.size, 0);
  const confirmed = await app.post('/signup/verify', { code: app.code() });
  assert.match(await confirmed.text(), /new-teacher@lefthanddev.com/);
  assert.deepEqual(app.routes[0].recipients, { 'teacher@example.com': true });
  assert.equal(app.accounts.size, 1);
  assert.equal((await app.post('/signup/verify', { code: app.code() })).status, 200);
  assert.equal(app.routes.length, 1);
});

test('rejects cross-origin, invalid, and reserved signup requests', async t => {
  const app = environment(t);
  for (const path of ['/signup', '/signup/verify']) {
    const formPage = await app.get(path);
    assert.equal(formPage.headers.get('Referrer-Policy'), 'same-origin');
  }
  const fields = { name: 'postmaster', email: 'teacher@example.com' };
  assert.equal((await app.post('/signup', fields, 'https://other.example')).status, 403);
  assert.equal((await app.post('/signup', fields)).status, 400);
  assert.equal((await app.post('/signup', { ...fields, name: 'valid', email: 'me@lefthanddev.com' })).status, 400);
  assert.equal((await app.post('/signup/verify', { code: 'a'.repeat(64) })).status, 410);
  assert.equal(app.email.length, 0);
});

test('retries account creation using the already-created forwarding address', async t => {
  const app = environment(t);
  await app.post('/signup', { name: 'absent', email: 'teacher@example.com' });
  const code = app.code();
  app.state.rauthyUnavailable = true;
  assert.equal((await app.post('/signup/verify', { code })).status, 503);
  assert.equal(app.routes.length, 1);
  app.state.rauthyUnavailable = false;
  assert.equal((await app.post('/signup/verify', { code })).status, 200);
  assert.equal(app.routes.length, 1);
});

test('invite-only signup verifies mailbox ownership and permits one account per invited address', async t => {
  const app = environment(t, { FIRST_PARTY_SIGNUP: '1' });
  await app.post('/signup', { kind: 'personal', email: 'pending@example.com' });
  const pendingCode = app.code();
  app.env.LHD_PUBLIC_SIGNUP = 'invite';
  app.env.LHD_SIGNUP_INVITED_EMAILS = ' invited@example.com ';
  assert.match(await (await app.get('/signup')).text(), /Signup is by invitation/);
  const denied = await app.post('/signup', { kind: 'personal', email: 'outside@example.com' });
  assert.equal(app.email.length, 1);
  assert.equal((await app.post('/signup/verify', { code: pendingCode })).status, 403);
  const allowed = await app.post('/signup', { kind: 'personal', email: 'INVITED@example.com' });
  assert.equal(await denied.text(), await allowed.text());
  assert.equal(app.email.length, 2);
  assert.equal((await app.post('/signup/verify', { code: app.code() })).status, 200);
  await app.post('/signup', { kind: 'branded', name: 'second-account', email: 'invited@example.com' });
  assert.equal((await app.post('/signup/verify', { code: app.code() })).status, 409);
  assert.equal(app.accounts.size, 1);
});

// Production shape: first-party signup, public mode, LHD_OPEN_BRANDED_SIGNUP unset.
const openMode = (t, extra = {}) => {
  const app = environment(t, { FIRST_PARTY_SIGNUP: '1', SETUP_ORIGIN: 'https://login.example', ...extra });
  delete app.env.LHD_OPEN_BRANDED_SIGNUP;
  return app;
};

test('open signup: a stranger signs up with their own email and gets an account, no invitation needed', async t => {
  const app = openMode(t);
  const form = await (await app.get('/signup?source=bookshelf&return=%2F')).text();
  assert.match(form, /Email address/);
  assert.ok(!/by invitation/.test(form), 'the page no longer says signup is by invitation');
  const sent = await app.post('/signup', { kind: 'personal', email: 'stranger@example.com', source: 'bookshelf', return: '/' });
  assert.match(await sent.text(), /Check your inbox/);
  assert.equal(app.email.length, 1);
  assert.equal(app.email[0].to, 'stranger@example.com');
  assert.equal(app.accounts.size, 0, 'nothing is created before the mailbox is verified');
  assert.equal((await app.post('/signup/verify', { code: app.code() })).status, 200);
  assert.deepEqual([...app.accounts], ['stranger@example.com']);
  assert.equal(app.routes.length, 0, 'no forwarding address is made for a personal account');
});

test('open signup keeps @lefthanddev.com addresses by invitation: hidden, refused when asked, refused at verify', async t => {
  const app = openMode(t, { LHD_SIGNUP_INVITED_EMAILS: 'invited@example.com' });
  const form = await (await app.get('/signup?source=bookshelf&return=%2F')).text();
  assert.ok(!/Choose a @lefthanddev.com address/.test(form), 'no link to the branded form in open mode');

  const refused = await app.post('/signup', { kind: 'branded', name: 'ceo', email: 'stranger@example.com', source: 'bookshelf', return: '/' });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /by invitation/);
  assert.equal(app.email.length, 0, 'no mail is sent');
  assert.equal(app.routes.length, 0);

  // A branded request that got into the table anyway (an older request, or a bug) still can't be confirmed.
  const id = 'forced-row';
  const { sha256 } = await import('./request.js');
  const code = 'ab'.repeat(32);
  app.db.prepare(`INSERT INTO signups (id, token_hash, name, recovery_email, expires_at, kind, source, return_path)
    VALUES (?, ?, 'ceo', 'stranger@example.com', ?, 'branded', 'bookshelf', '/')`).run(id, await sha256(code), Date.now() + 600000);
  assert.equal((await app.post('/signup/verify', { code })).status, 403);
  assert.equal(app.accounts.size, 0);
  assert.equal(app.routes.length, 0, 'no forwarding address was created');

  // An invited address may still choose one.
  const ok = await app.post('/signup', { kind: 'branded', name: 'invited-teacher', email: 'INVITED@example.com', source: 'bookshelf', return: '/' });
  assert.match(await ok.text(), /Check your inbox/);
  assert.equal((await app.post('/signup/verify', { code: app.code() })).status, 200);
  assert.deepEqual([...app.accounts], ['invited-teacher@lefthanddev.com']);
});

// Exactly production: open mode, Turnstile required. Cloudflare's siteverify is answered by `verdict`.
function checkedMode(t, verdict = { success: true }) {
  const app = openMode(t, { TURNSTILE_SECRET: 'test-turnstile-secret', TURNSTILE_SITE_KEY: '1x00000000000000000000AA' });
  delete app.env.LHD_TURNSTILE_OPTIONAL;
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url) !== 'https://challenges.cloudflare.com/turnstile/v0/siteverify') return real(url, init);
    calls.push({ url: String(url), body: Object.fromEntries(init.body) });
    if (verdict instanceof Error) throw verdict;
    return Response.json(verdict, { status: verdict.status ?? 200 });
  };
  t.after(() => { globalThis.fetch = real; });
  const send = (extra = {}, ip = '203.0.113.9') => worker.fetch(new Request(origin + '/signup', {
    method: 'POST',
    headers: { Origin: origin, 'CF-Connecting-IP': ip },
    body: new URLSearchParams({ kind: 'personal', email: 'stranger@example.com', source: 'bookshelf', return: '/', age13: '1', ...extra }),
  }), app.env);
  return { ...app, calls, send };
}

test('open signup shows the Turnstile check, and only that page may load Cloudflare’s script and frame', async t => {
  const app = checkedMode(t);
  const response = await app.get('/signup?source=bookshelf&return=%2F');
  const html = await response.text();
  assert.match(html, /class="cf-turnstile" data-sitekey="1x00000000000000000000AA"/);
  assert.match(html, /<script src="https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js" async defer>/);
  const csp = response.headers.get('Content-Security-Policy');
  assert.match(csp, /script-src 'self' https:\/\/challenges\.cloudflare\.com;/);
  assert.match(csp, /frame-src https:\/\/challenges\.cloudflare\.com;/);
  const other = await app.get('/signup/verify');
  assert.ok(!/challenges\.cloudflare\.com/.test(other.headers.get('Content-Security-Policy')), 'other pages keep the strict policy');
});

test('open signup refuses a request with no check, a failed check, or an unreachable Cloudflare, and sends no mail', async t => {
  const none = checkedMode(t);
  assert.equal((await none.send()).status, 400);
  assert.equal(none.calls.length, 0, 'no token means Cloudflare is not even asked');
  assert.equal(none.email.length, 0);

  const failed = checkedMode(t, { success: false, 'error-codes': ['invalid-input-response'] });
  const refused = await failed.send({ 'cf-turnstile-response': 'bad-token' });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /complete the check/);
  assert.equal(failed.email.length, 0);

  const down = checkedMode(t, new Error('network down'));
  assert.equal((await down.send({ 'cf-turnstile-response': 'any-token' })).status, 400, 'fail closed');
  assert.equal(down.email.length, 0);

  const http500 = checkedMode(t, { success: true, status: 500 });
  assert.equal((await http500.send({ 'cf-turnstile-response': 'any-token' })).status, 400, 'a Cloudflare error page is not a pass');
  assert.equal(http500.email.length, 0);
});

test('open signup with a passed check sends the mail, and asks Cloudflare with the secret, the token and the visitor address', async t => {
  const app = checkedMode(t);
  const longToken = 'x'.repeat(2040); // a real token can reach 2048 characters; with the other fields that is over the 2 KB cap other forms keep
  const ok = await app.send({ 'cf-turnstile-response': longToken });
  assert.match(await ok.text(), /Check your inbox/, 'a maximum-size token gets through the signup form reader');
  assert.equal(app.email.length, 1);
  assert.deepEqual(app.calls[0].body, { secret: 'test-turnstile-secret', response: longToken, remoteip: '203.0.113.9' });
});

test('open signup fails closed when the Turnstile secret is missing, and invite mode never asks for the check', async t => {
  const app = checkedMode(t);
  delete app.env.TURNSTILE_SECRET;
  assert.equal((await app.send({ 'cf-turnstile-response': 'token' })).status, 503);
  assert.equal(app.email.length, 0);

  const invite = checkedMode(t);
  invite.env.LHD_PUBLIC_SIGNUP = 'invite';
  invite.env.LHD_SIGNUP_INVITED_EMAILS = 'stranger@example.com';
  assert.ok(!/cf-turnstile/.test(await (await invite.get('/signup?source=bookshelf&return=%2F')).text()));
  assert.match(await (await invite.send()).text(), /Check your inbox/);
  assert.equal(invite.calls.length, 0);
});

test('paused signup blocks new accounts and allows already-created accounts to finish setup', async t => {
  const app = environment(t);
  const started = { name: 'started', email: 'first@example.com' };
  await app.post('/signup', started);
  const existingCode = app.code();
  assert.equal((await app.post('/signup/verify', { code: existingCode })).status, 200);
  await app.post('/signup', { name: 'pending', email: 'pending@example.com' });
  const pendingCode = app.code();
  app.env.LHD_PUBLIC_SIGNUP = '0';
  assert.match(await (await app.get('/signup?pilot=1&source=officecraft')).text(), /Public signup is paused/);
  assert.equal((await app.post('/signup', { name: 'new', email: 'new@example.com' })).status, 403);
  assert.equal((await app.post('/signup/verify', { code: pendingCode })).status, 403);
  assert.equal((await app.post('/signup/verify', { code: existingCode })).status, 200);
  assert.equal(app.accounts.size, 1);
  assert.equal(app.email.length, 2);
});

test('an existing Rauthy identity keeps ownership of its address', async t => {
  const app = environment(t);
  app.accounts.add('alice@lefthanddev.com');
  await app.post('/signup', { name: 'alice', email: 'other@example.com' });
  assert.equal((await app.post('/signup/verify', { code: app.code() })).status, 409);
  assert.equal(app.routes.length, 0);
  assert.equal(app.accounts.size, 1);
});


test('personal signup binds setup to its verified request and returns to the original bookSHelf page', async t => {
  const app = environment(t, { FIRST_PARTY_SIGNUP: '1', SETUP_ORIGIN: 'https://login.example' });
  assert.match(await (await app.get('/signup?source=bookshelf&return=%2Freading%2F')).text(), /Email address/);
  await app.post('/signup', { kind: 'personal', email: 'new@example.com', source: 'bookshelf', return: '/reading/?unit=2' });
  assert.equal(app.accounts.size, 0);
  assert.equal((await app.post('/signup/verify', { code: app.code() })).status, 200);
  assert.deepEqual([...app.accounts], ['new@example.com']);
  assert.equal(app.routes.length, 0);
  const path = '/auth/v1/users/' + app.user + '/reset/' + app.token + '?type=new_user';
  const handoff = await app.setup(path);
  assert.equal(handoff.status, 303);
  assert.equal(handoff.headers.get('Location'), '/signup/setup#' + app.user + '.' + app.token);
  const data = { user: app.user, token: app.token };
  assert.equal((await app.setup('/signup/setup', { ...data, action: 'begin' }, null, 'https://attacker.example')).status, 403);
  const start = await app.setup('/signup/setup', { ...data, action: 'begin' });
  const cookie = start.headers.getSetCookie()[0].split(';', 1)[0];
  assert.match(await start.text(), /Set up your LeftHandDev account/);
  assert.equal(app.state.credentialWrites, 0);
  const done = await app.setup('/signup/setup', {
    ...data, csrf: 'test-csrf', action: 'password', password: 'testing-password', confirm: 'testing-password',
  }, cookie);
  assert.equal(done.status, 303);
  assert.equal(done.headers.get('Location'), 'https://oerbookshelf.app/auth/login?return=%2Freading%2F%3Funit%3D2');
  assert.equal(app.state.credentialWrites, 1);
  assert.equal((await app.setup(path)).status, 410);
  assert.equal((await app.setup('/signup/setup', { ...data, action: 'begin' })).status, 410);
});

test('rejects external redirect candidates and preserves branded provisioning', async t => {
  const app = environment(t, { FIRST_PARTY_SIGNUP: '1', SETUP_ORIGIN: 'https://login.example' });
  await app.post('/signup', {
    kind: 'branded', name: 'new-teacher', email: 'teacher@example.com', source: 'bookshelf', return: '/%2fother.example/',
  });
  assert.equal((await app.post('/signup/verify', { code: app.code() })).status, 200);
  assert.deepEqual([...app.accounts], ['new-teacher@lefthanddev.com']);
  assert.equal(app.routes.length, 1);
  assert.equal(app.db.prepare('SELECT return_path FROM signups').get().return_path, '/');
});

test('production canary keeps public signup on the current flow and limits activation to its recovery address', async t => {
  const app = environment(t, {
    FIRST_PARTY_SIGNUP: '1',
    FIRST_PARTY_CANARY_EMAIL: 'pilot@example.com',
    SETUP_ORIGIN: 'https://login.example',
  });
  const baseline = await app.get('/signup');
  assert.match(await baseline.text(), /auth\/v1\/users\/register/);
  const start = await app.get('/signup/?pilot=1&kind=branded&source=officecraft');
  assert.match(await start.text(), /name="pilot" value="1"/);
  const rejected = await app.post('/signup', { kind: 'personal', pilot: '1', email: 'outsider@example.com' });
  assert.equal(rejected.status, 400);
  assert.equal(app.email.length, 0);
  const proxy = await app.get('/signup/_activation/signup/setup');
  assert.match(await proxy.text(), /Verify your email/);
});

test('an untracked setup link can resume the Rauthy-managed invitation route', async t => {
  const app = environment(t, {
    FIRST_PARTY_SIGNUP: '1', SIGNUP_NATIVE_FALLBACK: '1', SETUP_ORIGIN: 'https://login.example',
  });
  const setup = await app.setup('/signup/setup', { user: app.user, token: app.token, action: 'begin' });
  assert.equal(setup.status, 303);
  assert.equal(setup.headers.get('Location'),
    '/auth/v1/users/' + app.user + '/reset/' + app.token + '?type=new_user&lhd_legacy=1');
  const update = await app.setup('/signup/setup', { user: app.user, token: app.token, action: 'password' });
  assert.equal(update.status, 410);
  assert.equal(app.state.credentialWrites, 0);
});

test('a one-email rollout pilot preserves standard signup for other addresses', async t => {
  const app = environment(t, {
    FIRST_PARTY_SIGNUP: '1', LHD_ONE_EMAIL_SIGNUP: '1', LHD_ONE_EMAIL_CANARY_EMAILS: 'pilot@example.com',
  });
  assert.equal((await app.post('/signup', { kind: 'personal', email: 'ordinary@example.com' })).status, 200);
  assert.equal((await app.post('/signup', { kind: 'personal', email: 'pilot@example.com' })).status, 200);
  assert.deepEqual(app.email.map(message => message.from.email), ['contact@lefthanddev.com', 'auth@lefthanddev.com']);
  assert.equal((await app.post('/signup', { kind: 'branded', name: 'auth', email: 'other@example.com' })).status, 400);
});

for (const kind of ['personal', 'branded']) {
  test(`${kind} one-email signup moves a verified inbox directly into setup`, async t => {
    const app = environment(t, {
      FIRST_PARTY_SIGNUP: '1',
      LHD_ONE_EMAIL_SIGNUP: '1',
      SETUP_ORIGIN: 'https://login.example',
      ACTIVATION_RELAY_URL: 'https://relay.example',
      ACTIVATION_RELAY_KEY: 'test-relay',
    });
    const saved = await app.post('/signup', {
      kind, name: 'teacher', email: 'teacher@example.com', source: 'officecraft',
    });
    assert.equal(saved.status, 200);
    assert.equal(app.email.length, 1);
    assert.equal(app.email[0].from.email, 'auth@lefthanddev.com');
    assert.equal(app.email[0].from.name, 'LeftHandDev');
    assert.equal(app.state.reservations.length, 0);
    assert.equal(app.accounts.size, 0);
    const code = app.code();
    const requestSetup = cookie => app.setup('/signup/setup', { action: 'verified-begin', code }, cookie);
    assert.equal((await requestSetup()).status, 410);
    const verifyPage = await app.get('/signup/verify');
    assert.match(verifyPage.headers.get('Content-Security-Policy'), /form-action 'self' https:\/\/login\.example/);
    const verified = await app.post('/signup/verify', { code });
    assert.equal(verified.status, 303);
    assert.equal(verified.headers.get('Location'), 'https://login.example/signup/setup#verified.' + code);
    assert.deepEqual(app.state.reservations, [kind === 'personal' ? 'teacher@example.com' : 'teacher@lefthanddev.com']);
    assert.equal(app.routes.length, kind === 'branded' ? 1 : 0);
    const start = await requestSetup();
    assert.match(await start.text(), /Set up your LeftHandDev account/);
    const cookie = start.headers.getSetCookie()[0].split(';', 1)[0];
    const done = await app.setup('/signup/setup', {
      user: app.user, token: app.token, csrf: 'test-csrf', action: 'password',
      password: 'test-password', confirm: 'test-password',
    }, cookie);
    assert.equal(done.headers.get('Location'), 'https://officecraft.lefthanddev.com/account');
    assert.equal((await requestSetup()).status, 410);
    assert.equal(app.email.length, 1);
  });
}

for (const role of ['teacher', 'student']) {
  test(`MyOpenSTEM ${role} signup returns to its request page after verification and password setup`, async t => {
    const app = environment(t, {
      FIRST_PARTY_SIGNUP: '1', LHD_ONE_EMAIL_SIGNUP: '1', SETUP_ORIGIN: 'https://login.example',
      LHD_BRANDED_LOGIN: '1', ACTIVATION_RELAY_URL: 'https://relay.example', ACTIVATION_RELAY_KEY: 'test-relay',
    });
    const path = `/request${role}.php`;
    const query = new URLSearchParams({
      client_id: 'myopenstem', redirect_uri: 'https://hw.oerbookshelf.app/lefthanddevcallback.php',
      lhd_signup_return: path, state: 'original-sign-in-state',
    });
    const signin = await worker.fetch(new Request(app.env.SETUP_ORIGIN + '/auth/v1/oidc/authorize?' + query,
      { headers: { Accept: 'text/html' } }), app.env);
    const signupLink = (await signin.text()).match(/href="https:\/\/lefthanddev\.com(\/signup\/\?[^"\s]+)"/)[1];
    const signup = await app.get(signupLink.replaceAll('&amp;', '&'));
    const form = await signup.text();
    assert.match(form, /name="source" value="myopenstem"/);
    assert.match(form, new RegExp(`name="return" value="${path.replace('.', '\\.')}"`));
    assert.doesNotMatch(form, /original-sign-in-state/);
    assert.equal((await app.post('/signup', { kind: 'personal', email: 'pilot@example.com', source: 'myopenstem', return: path })).status, 200);
    const code = app.code();
    assert.equal((await app.post('/signup/verify', { code })).status, 303);
    const start = await app.setup('/signup/setup', { action: 'verified-begin', code });
    const cookie = start.headers.getSetCookie()[0].split(';', 1)[0];
    const completed = await app.setup('/signup/setup', {
      user: app.user, token: app.token, csrf: 'test-csrf', action: 'password',
      password: 'test-password', confirm: 'test-password',
    }, cookie);
    assert.equal(completed.status, 303);
    const expected = role === 'teacher' ? '/lefthanddev.php?request=teacher' : path;
    assert.equal(completed.headers.get('Location'), 'https://hw.oerbookshelf.app' + expected);
  });
}

test('teacher signup verifies the personal address and sends the school address for review after setup', async t => {
  const app = environment(t, {
    FIRST_PARTY_SIGNUP: '1', LHD_ONE_EMAIL_SIGNUP: '1', SETUP_ORIGIN: 'https://login.example',
    ACTIVATION_RELAY_URL: 'https://relay.example', ACTIVATION_RELAY_KEY: 'test-relay',
    MYOPENSTEM_TEACHER_SIGNUP_KEY: 'b'.repeat(64),
  });
  app.state.teacherRequests = [];
  const target = { source: 'myopenstem', return: '/requestteacher.php' };
  const qs = new URLSearchParams(target);
  const form = await (await app.get('/signup/?' + qs)).text();
  assert.match(form, /Request teacher access/);
  assert.match(form, /School email/);
  assert.match(form, /Personal email for sign-in \(optional\)/);
  assert.match(form, /lefthanddev\.php\?request=teacher/);
  const teacher = { name: 'Taylor Practice', school: 'Example School', directory: 'https://school.example/staff' };
  const email = 'newteacher@example.com';
  const work_email = 'taylor@school.example';
  const formFields = { ...target, ...teacher, email, work_email };
  assert.equal((await app.post('/signup', { ...formFields, school: '' })).status, 400);
  assert.equal((await app.post('/signup', { ...formFields, work_email: '' })).status, 400);
  assert.equal((await app.post('/signup', { ...formFields, email: 'invalid' })).status, 400);
  assert.equal(app.email.length, 0);
  const checkInbox = await app.post('/signup', formFields);
  assert.equal(checkInbox.status, 200);
  assert.match(await checkInbox.text(), /check your Junk or Spam folder for a message from auth@lefthanddev\.com/);
  assert.equal(app.email.length, 1);
  assert.equal(app.email[0].to, email);
  const code = app.code();
  assert.equal((await app.post('/signup/verify', { code })).status, 303);
  assert.deepEqual([...app.accounts], [email]);
  const setupLanding = await app.setup('/signup/setup');
  assert.match(setupLanding.headers.get('Content-Security-Policy'), /form-action 'self' https:\/\/hw\.oerbookshelf\.app/);
  assert.equal(app.state.teacherRequests.length, 0);
  const start = await app.setup('/signup/setup', { action: 'verified-begin', code });
  const cookie = start.headers.getSetCookie()[0].split(';', 1)[0];
  assert.match(await start.text(), /name="teacher_code"/);
  const credentials = { user: app.user, token: app.token, csrf: 'test-csrf', action: 'password',
    password: 'test-password', confirm: 'test-password' };
  assert.equal((await app.setup('/signup/setup', credentials, cookie)).status, 410);
  app.state.teacherCallbackUnavailable = true;
  const failed = await app.setup('/signup/setup', { ...credentials, teacher_code: code }, cookie);
  assert.equal(failed.status, 503);
  assert.match(await failed.text(), /Retry teacher request/);
  assert.match(failed.headers.get('Content-Security-Policy'), /form-action 'self' https:\/\/hw\.oerbookshelf\.app/);
  assert.equal(app.state.credentialWrites, 1);
  app.state.teacherCallbackUnavailable = false;
  const retried = await app.setup('/signup/setup', { action: 'verified-begin', code });
  assert.equal(retried.status, 303);
  assert.match(retried.headers.get('Location'), /^https:\/\/hw\.oerbookshelf\.app\/teacher-signup-complete\.php\?receipt=\d{10}\.[a-f0-9]{32}\.[a-f0-9]{64}$/);
  assert.equal(app.state.credentialWrites, 1);
  assert.deepEqual(app.state.teacherRequests, Array(2).fill({ ...teacher, email: work_email, subject: app.user }));
  assert.equal((await app.setup('/signup/setup', { action: 'verified-begin', code })).status, 303);
  assert.equal(app.state.teacherRequests.length, 2);
  assert.equal(app.db.prepare('SELECT teacher_request FROM signups').get().teacher_request, null);
});

test('teachers can sign up using only their school address and finish signup records made before the extra field', async t => {
  const app = environment(t, {
    FIRST_PARTY_SIGNUP: '1', LHD_ONE_EMAIL_SIGNUP: '1', SETUP_ORIGIN: 'https://login.example',
    ACTIVATION_RELAY_URL: 'https://relay.example', ACTIVATION_RELAY_KEY: 'test-relay',
    MYOPENSTEM_TEACHER_SIGNUP_KEY: 'b'.repeat(64),
  });
  app.state.teacherRequests = [];
  const schoolAddress = 'taylor@school.example';
  const started = await app.post('/signup', { source: 'myopenstem', return: '/requestteacher.php',
    name: 'Taylor Practice', school: 'Example School', work_email: schoolAddress, email: '' });
  assert.equal(started.status, 200);
  assert.equal(app.email[0].to, schoolAddress);
  app.db.prepare("UPDATE signups SET teacher_request=json_remove(teacher_request,'$.work_email')").run();
  const code = app.code();
  assert.equal((await app.post('/signup/verify', { code })).status, 303);
  const start = await app.setup('/signup/setup', { action: 'verified-begin', code });
  const cookie = start.headers.getSetCookie()[0].split(';', 1)[0];
  const done = await app.setup('/signup/setup', { user: app.user, token: app.token, csrf: 'test-csrf', action: 'password',
    teacher_code: code, password: 'test-password', confirm: 'test-password' }, cookie);
  assert.equal(done.status, 303);
  assert.equal(app.state.teacherRequests[0].email, schoolAddress);
});

test('work email ownership is confirmed before pointing an existing teacher to sign-in', async t => {
  const app = environment(t, {
    FIRST_PARTY_SIGNUP: '1', LHD_ONE_EMAIL_SIGNUP: '1', SETUP_ORIGIN: 'https://login.example',
    MYOPENSTEM_TEACHER_SIGNUP_KEY: 'b'.repeat(64),
  });
  const email = 'existing@example.com';
  app.accounts.add(email);
  const started = await app.post('/signup', { source: 'myopenstem', return: '/requestteacher.php',
    name: 'Taylor Practice', school: 'Example School', email });
  assert.match(await started.text(), /Check your inbox/);
  const verified = await app.post('/signup/verify', { code: app.code() });
  assert.match(await verified.text(), /Sign in to request teacher access/);
  assert.equal(app.db.prepare('SELECT count(*) AS total FROM signups').get().total, 0);
});

test('signup exposes first-party recovery and keeps password reset requests private', async t => {
  const app = environment(t, { FIRST_PARTY_SIGNUP: '1', LHD_PASSWORD_RECOVERY: '1', SETUP_ORIGIN: 'https://login.example' });
  const landing = await app.get('/signup');
  assert.match(await landing.text(), /href="\/signup\/forgot">Forgot password\?/);
  const forgot = await app.get('/signup/forgot?next=https://outside.example/');
  assert.equal(forgot.status, 200);
  assert.equal(forgot.headers.get('Location'), null);
  assert.equal(forgot.headers.get('Cache-Control'), 'no-store');
  assert.match(await forgot.text(), /Send reset link/);
  assert.equal((await app.get('/signup/_activation/signup/forgot')).status, 200);
  const challenge = await app.post('/signup/forgot/challenge', {});
  assert.equal(await challenge.text(), app.pow.slice(0, -1));
  const fields = { email: ' First@Example.com ', pow: app.pow };
  assert.equal((await app.post('/signup/forgot', fields, 'https://outside.example')).status, 403);
  app.accounts.add('first@example.com');
  const known = await app.post('/signup/forgot', fields);
  const unknown = await app.post('/signup/forgot', { ...fields, email: 'unknown@example.com' });
  assert.equal(known.status, 200);
  assert.equal(unknown.status, 200);
  assert.equal(await known.text(), await unknown.text());
  assert.deepEqual(app.state.resetRequests, ['first@example.com', 'unknown@example.com']);
  assert.equal((await app.get('/signup/sign-in')).headers.get('Location'),
    'https://login.example/auth/v1/account');
  assert.equal(app.email.length, 0);
});

test('a recovery email opens a first-party form and preserves Rauthy passkey protection', async t => {
  const app = environment(t, { FIRST_PARTY_SIGNUP: '1', LHD_PASSWORD_RECOVERY: '1', SETUP_ORIGIN: 'https://login.example' });
  const link = await app.setup(`/auth/v1/users/${app.user}/reset/${app.token}?type=password_reset`);
  assert.equal(link.status, 303);
  assert.equal(link.headers.get('Location'), `/signup/setup?reset=1#reset.${app.user}.${app.token}`);
  assert.match(await (await app.setup('/signup/setup?reset=1')).text(), /Reset your password/);
  const data = { user: app.user, token: app.token };
  const start = await app.setup('/signup/setup', { ...data, action: 'reset-begin' });
  assert.match(await start.text(), /Choose a new password/);
  const cookie = start.headers.getSetCookie()[0].split(';', 1)[0];
  const credentials = { ...data, action: 'reset-password', csrf: 'test-csrf', password: 'testing-password', confirm: 'testing-password' };
  assert.equal((await app.setup('/signup/setup', credentials)).status, 403);
  assert.equal((await app.setup('/signup/setup', credentials, cookie, 'https://outside.example')).status, 403);
  app.state.passkeyRequired = true;
  assert.equal((await app.setup('/signup/setup', credentials, cookie)).status, 409);
  assert.equal(app.state.credentialWrites, 0);
  const done = await app.setup('/signup/setup', { ...credentials, mfa_code: 'a'.repeat(48) }, cookie);
  assert.equal(done.status, 200);
  assert.equal(done.headers.get('Location'), null);
  assert.match(done.headers.getSetCookie()[0], /Max-Age=0/);
  assert.equal(app.state.credentialWrites, 1);
});

test('only the authorized LeftHandDev subject can email an invitation', async t => {
  const app = environment(t, {
    FIRST_PARTY_SIGNUP: '1', LHD_PUBLIC_SIGNUP: 'invite',
    LHD_INVITE_ADMIN_SUB: 'owner-sub', LHD_INVITE_OIDC_CLIENT: 'invite-admin',
    LHD_INVITE_SESSION_KEY: 'test-key-longer-than-thirty-two-bytes',
  });
  const path = '/signup/admin';
  const email = 'invitee@example.com';
  const post = (cookie, from = origin) => worker.fetch(new Request(origin + path, {
    method: 'POST', headers: { Origin: from, Cookie: cookie },
    body: new URLSearchParams({ email }),
  }), app.env);

  assert.equal((await post('')).status, 403);
  const start = await app.get(path + '/login');
  const url = new URL(start.headers.get('Location'));
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const state = url.searchParams.get('state');
  const pendingCookie = start.headers.get('Set-Cookie').split(';', 1)[0];
  const callback = (code, value) => worker.fetch(new Request(origin + path + '/callback?' +
    new URLSearchParams({ code, state: value }), { headers: { Cookie: pendingCookie } }), app.env);
  assert.equal((await callback('owner', 'incorrect-state')).status, 403);
  assert.equal((await callback('someone-else', state)).status, 403);

  const result = await callback('owner', state);
  assert.equal(result.status, 303);
  const ownerCookie = result.headers.get('Set-Cookie').split(';', 1)[0];
  assert.equal((await post(ownerCookie, 'https://elsewhere.example')).status, 403);
  assert.equal((await post(ownerCookie)).status, 200);
  assert.equal((await post(ownerCookie)).status, 429);
  assert.equal(app.email[0].to, email);
  assert.equal(app.email[0].subject, 'Your LeftHandDev invitation');

  await app.post('/signup', { kind: 'personal', email });
  assert.equal(app.email.length, 2);
  assert.equal((await app.post('/signup/verify', { code: app.code() })).status, 200);
  assert.equal(app.accounts.size, 1);
});

test('homepage sign-in gives the Admin shortcut only to the invitation owner', async t => {
  const app = environment(t, {
    LHD_INVITE_ADMIN_SUB: 'owner-sub', LHD_INVITE_OIDC_CLIENT: 'invite-admin',
    LHD_INVITE_SESSION_KEY: 'test-key-longer-than-thirty-two-bytes',
  });
  const getStatus = (cookie = '') => worker.fetch(new Request(origin + '/signup/admin/status', {
    headers: { Cookie: cookie },
  }), app.env);
  const finishHomeSignIn = async code => {
    const start = await app.get('/signup/sign-in?from=home');
    const auth = new URL(start.headers.get('Location'));
    const cookie = start.headers.get('Set-Cookie').split(';', 1)[0];
    assert.equal(auth.pathname, '/auth/v1/oidc/authorize');
    assert.deepEqual(await (await getStatus(cookie)).json(), { expiresAt: null });
    return worker.fetch(new Request(origin + '/signup/admin/callback?' + new URLSearchParams({
      code, state: auth.searchParams.get('state'),
    }), { headers: { Cookie: cookie } }), app.env);
  };

  assert.deepEqual(await (await getStatus()).json(), { expiresAt: null });
  const other = await finishHomeSignIn('other');
  assert.equal(other.status, 303);
  assert.equal(other.headers.get('Location'), '/signup/sign-in');
  assert.match(other.headers.get('Set-Cookie'), /Max-Age=0/);
  assert.equal((await app.get('/signup/sign-in')).headers.get('Location'), 'https://login.example/auth/v1/account');

  const owner = await finishHomeSignIn('owner');
  assert.equal(owner.headers.get('Location'), '/');
  const cookie = owner.headers.get('Set-Cookie').split(';', 1)[0];
  const status = await getStatus(cookie);
  assert.equal(status.headers.get('Cache-Control'), 'private, no-store');
  assert.ok((await status.json()).expiresAt > Date.now());
  assert.deepEqual(await (await getStatus(cookie.replace('=', '=invalid'))).json(), { expiresAt: null });
  const invitePage = await worker.fetch(new Request(origin + '/signup/admin', { headers: { Cookie: cookie } }), app.env);
  assert.match(await invitePage.text(), /Send a signup invitation/);
});

test('signup asks people to confirm they are 13 or older, and refuses without it', async t => {
  const app = openMode(t);
  for (const path of ['/signup', '/signup?source=bookshelf&return=%2F']) {
    const form = await (await app.get(path)).text();
    assert.match(form, /<input id="age13" name="age13" type="checkbox" value="1" required>/, path);
    assert.match(form, /13 or older/, path);
  }
  const refused = await app.post('/signup', { kind: 'personal', email: 'young@example.com', source: 'bookshelf', return: '/', age13: null });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /Confirm that you are 13 or older/);
  const wrong = await app.post('/signup', { kind: 'personal', email: 'young@example.com', source: 'bookshelf', return: '/', age13: 'on' });
  assert.equal(wrong.status, 400, 'only the form value counts');
  assert.equal(app.email.length, 0, 'no verification email without the confirmation');
  const ok = await app.post('/signup', { kind: 'personal', email: 'adult@example.com', source: 'bookshelf', return: '/' });
  assert.match(await ok.text(), /Check your inbox/);
  assert.equal(app.email.length, 1);
});
