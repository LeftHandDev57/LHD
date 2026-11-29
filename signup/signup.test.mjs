import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from './index.js';

const origin = 'https://lefthanddev.com';
const schema = readFileSync(new URL('./migrations/0001_signup.sql', import.meta.url), 'utf8');

function environment(t) {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  t.after(() => db.close());
  const email = [];
  const routes = [];
  const accounts = new Set();
  const state = { rauthyUnavailable: false };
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
    if (request.method === 'GET') {
      const address = decodeURIComponent(url.split('/').at(-1));
      return accounts.has(address) ? Response.json({ id: 'existing' }) : new Response(null, { status: 404 });
    }
    if (state.rauthyUnavailable) return new Response(null, { status: 503 });
    const body = JSON.parse(request.body);
    assert.deepEqual(body.roles, []);
    accounts.add(body.email);
    return Response.json({ id: 'new-account', email: body.email });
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
  };
  const get = path => worker.fetch(new Request(origin + path), env);
  const post = (path, fields, from = origin) => worker.fetch(new Request(origin + path, {
    method: 'POST',
    headers: { Origin: from },
    body: new URLSearchParams(fields),
  }), env);
  const code = () => email.at(-1).text.match(/\/signup\/verify#([a-f0-9]{64})/)[1];
  return { accounts, code, db, email, get, post, routes, state };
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
