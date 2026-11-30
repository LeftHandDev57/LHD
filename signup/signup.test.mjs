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
  if (overrides.FIRST_PARTY_SIGNUP) {
    db.exec(readFileSync(new URL('./migrations/0002_first_party_signup.sql', import.meta.url), 'utf8'));
  }
  t.after(() => db.close());
  const email = [];
  const routes = [];
  const accounts = new Set();
  const state = { rauthyUnavailable: false, credentialWrites: 0 };
  const user = 'createdrauthyuser';
  const token = 'a'.repeat(64);
  const proof = '__Host-rauthy-pwd-reset=encoded%2Bvalue==';
  const issuer = 'https://login.example';
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(request.redirect, 'manual');
    if (url.endsWith('/jmap/')) {
      const [[method, args, id]] = JSON.parse(request.body).methodCalls;
      const result = method === 'x:Domain/get'
        ? { list: [{ id: 'lhd', name: 'lefthanddev.com' }] }
        : { created: { signup: { id: 'route' } } };
      if (method === 'x:MailingList/set') routes.push(args.create.signup);
      return Response.json({ methodResponses: [[method, result, id]] });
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
      assert.equal(JSON.parse(request.body).magic_link_id, token);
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
    STALWART_URL: 'https://mail.example/jmap/',
    RAUTHY_URL: 'https://login.example/auth/v1',
    RAUTHY_KEY: 'test',
    STALWART_KEY: 'test',
    ...overrides,
  };
  const get = path => worker.fetch(new Request(origin + path), env);
  const post = (path, fields, from = origin) => worker.fetch(new Request(origin + path, {
    method: 'POST',
    headers: { Origin: from },
    body: new URLSearchParams(fields),
  }), env);
  const code = () => email.at(-1).text.match(/\/signup\/verify#([a-f0-9]{64})/)[1];
  const setup = (path, fields, cookie, from = issuer) => worker.fetch(new Request(issuer + path,
    fields ? { method: 'POST', body: new URLSearchParams(fields), headers: {
      Origin: from, ...(cookie ? { Cookie: cookie } : {}),
    } } : {}), env);
  return { accounts, code, db, email, get, post, proof, routes, setup, state, token, user };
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
