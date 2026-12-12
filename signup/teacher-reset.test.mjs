import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHash, createHmac } from 'node:crypto';
import worker from './index.js';
import { formatCode, newCode, normaliseCode } from './teacher-reset.js';

const site = 'https://lefthanddev.com';
const issuer = 'https://login.example';
const migration = name => readFileSync(new URL('./migrations/' + name, import.meta.url), 'utf8');
const sha = text => createHash('sha256').update(text).digest('hex');
const DAY = 24 * 60 * 60;
const POW = '1:19:1600000000:proof:0';
const RECOVERY = { LHD_PASSWORD_RECOVERY: '1' };
const KEY = 'k'.repeat(48);

// A fake Rauthy that behaves the way Rauthy 0.37.2 measured in the lab:
// the reset-token PUT sets email_verified=true (even though the account was created unverified),
// PUT /users/{id} wants the names, enabled and roles, and leaving user_expires out clears it.
function environment(t, overrides = {}) {
  const db = new DatabaseSync(':memory:');
  const files = ['0001_signup.sql', '0002_first_party_signup.sql', '0003_one_email_signup.sql', '0004_invites.sql', '0005_student_signup.sql'];
  if (overrides.__migrate !== false) files.push('0006_teacher_reset.sql');
  for (const file of files) db.exec(migration(file));
  t.after(() => db.close());
  const mail = [];
  const state = {
    users: new Map(), resets: new Map(), reservations: new Map(), kinds: new Map(), receipts: new Map(), events: [], rauthyMail: [],
    created: [], resetRequests: [], sessionsEnded: [], jmap: 0, relayDown: false, createFails: false, failUserPut: false, resetCalls: 0, serial: 0,
  };
  const cookies = new Map();
  t.mock.method(globalThis, 'fetch', async (url, request = {}) => {
    const method = request.method ?? 'GET';
    if (url.startsWith('https://challenges.cloudflare.com/')) return Response.json({ success: request.body.get('response') === 'good' });
    if (url.endsWith('/jmap/')) { state.jmap += 1; return Response.json({ methodResponses: [] }); }
    if (url.startsWith('https://relay.example/activation/')) {
      if (state.relayDown) return new Response(null, { status: 503 });
      assert.equal(request.headers.Authorization, 'Bearer test-relay');
      const [signup, user] = url.slice('https://relay.example/activation/'.length).split('/');
      if (method === 'PUT') {
        const { address, kind = 'signup' } = JSON.parse(request.body);
        const pending = id => ![...state.receipts.keys()].some(key => key.startsWith(id + '/'));
        if ([...state.reservations].some(([id, held]) => id !== signup && held === address && pending(id))) return new Response(null, { status: 409 });
        state.events.push('reserve');
        state.reservations.set(signup, address);
        state.kinds.set(signup, kind);
        return new Response(null, { status: 204 });
      }
      if (method === 'DELETE') {
        state.events.push('release');
        state.reservations.delete(signup);
        for (const key of [...state.receipts.keys()]) if (key.startsWith(signup + '/')) state.receipts.delete(key);
        return new Response(null, { status: 204 });
      }
      const token = state.receipts.get(signup + '/' + user);
      return token ? Response.json({ token }) : new Response(null, { status: 404 });
    }
    assert.ok(url.startsWith(issuer + '/auth/v1'), 'unexpected request ' + url);
    const path = url.slice((issuer + '/auth/v1').length);
    const byId = id => state.users.get(id);
    let match;
    if (path === '/users/request_reset' && method === 'POST') {
      const body = JSON.parse(request.body);
      state.resetRequests.push(body);
      state.events.push('request-reset');
      if (state.requestResetStatus) return new Response(null, { status: state.requestResetStatus });
      const found = [...state.users.values()].find(user => user.email === body.email);
      if (found) {
        const token = ('rst' + (++state.serial)).padEnd(64, 'x');
        state.resets.set(found.id, token);
        // The relay swallows the mail only for an address with a reservation that has not received a token yet.
        const holder = [...state.reservations].find(([id, held]) => held === body.email && state.kinds.get(id) === 'reset' && ![...state.receipts.keys()].some(key => key.startsWith(id + '/')))?.[0];
        if (holder) { state.receipts.set(holder + '/' + found.id, token); state.events.push('reset-swallowed'); } else state.rauthyMail.push('reset:' + body.email);
      }
      return new Response(null, { status: 200 }); // Rauthy mails the link; the answer never says whether the account exists
    }
    if (path === '/pow' && method === 'POST') return new Response('1:19:1600000000:challenge:', { status: 200 });
    if ((match = /^\/sessions\/([A-Za-z0-9]+)$/.exec(path)) && method === 'DELETE') { state.sessionsEnded.push(match[1]); return new Response(null, { status: 200 }); }
    if ((match = /^\/users\/email\/(.+)$/.exec(path)) && method === 'GET') {
      const address = decodeURIComponent(match[1]);
      const found = [...state.users.values()].find(user => user.email === address);
      return found ? Response.json({ id: found.id }) : new Response(null, { status: 404 });
    }
    if (path === '/users' && method === 'POST') {
      if (state.createFails) return new Response(null, { status: 503 });
      const body = JSON.parse(request.body);
      state.created.push(body);
      const id = 'rauthyuser' + (++state.serial);
      const user = { id, email: body.email, language: body.language, roles: body.roles, enabled: true, email_verified: false, ...(body.user_expires ? { user_expires: body.user_expires } : {}) };
      state.users.set(id, user);
      state.events.push('create');
      const signup = [...state.reservations].find(([, address]) => address === body.email)?.[0];
      if (signup) {
        const token = ('tok' + state.serial).padEnd(64, 'x');
        state.receipts.set(signup + '/' + id, token);
        state.resets.set(id, token);
      } else {
        state.rauthyMail.push(body.email); // Rauthy would have mailed the address a setup link
      }
      return Response.json(user);
    }
    if ((match = /^\/users\/([A-Za-z0-9]+)$/.exec(path))) {
      const user = byId(match[1]);
      if (!user) return new Response(null, { status: 404 });
      if (method === 'GET') {
        state.userGets = (state.userGets ?? 0) + 1;
        if (state.disableAtGet && state.userGets === state.disableAtGet) user.enabled = false; // an administrator switches it off at exactly this moment
        if (state.failAndDisableAtGet && state.userGets === state.failAndDisableAtGet) { user.enabled = false; return new Response(null, { status: 503 }); } // the read fails AND an administrator switches it off
        return Response.json(user);
      }
      if (method === 'PUT') {
        const body = JSON.parse(request.body);
        state.events.push('put-user');
        if (state.failUserPut || (state.failAfterReset && state.passwords > 0)) return new Response(null, { status: 503 });
        for (const required of ['email', 'given_name', 'family_name', 'language', 'enabled', 'roles']) {
          if (body[required] === undefined || body[required] === '') return Response.json({ message: required + ' is required' }, { status: 400 });
        }
        const { user_expires, ...rest } = body;
        const next = { ...user, ...rest };
        delete next.user_expires;
        if (user_expires) next.user_expires = user_expires;
        state.users.set(user.id, next);
        state.lastPut = body;
        if (state.errorAfterWriteOnce) { state.errorAfterWriteOnce = false; return new Response(null, { status: 503 }); } // the write landed, the answer did not
        return Response.json(next);
      }
    }
    if ((match = /^\/users\/([A-Za-z0-9]+)\/reset\/([A-Za-z0-9]{64})$/.exec(path)) && method === 'GET') {
      if (state.resets.get(match[1]) !== match[2]) return new Response(null, { status: 404 });
      const cookie = 'rauthy-pwd-reset=cookie' + (++state.serial);
      cookies.set(match[1], { cookie, csrf: 'csrf' + state.serial });
      return Response.json({ csrf_token: cookies.get(match[1]).csrf, password_policy: { length_min: 8 } }, { headers: { 'Set-Cookie': cookie + '; Secure; HttpOnly; Path=/' } });
    }
    if ((match = /^\/users\/([A-Za-z0-9]+)\/reset$/.exec(path)) && method === 'PUT') {
      state.resetCalls += 1;
      const body = JSON.parse(request.body);
      const session = cookies.get(match[1]);
      if (!session || request.headers.Cookie !== session.cookie || request.headers['x-pwd-csrf-token'] !== session.csrf) return new Response(null, { status: 403 });
      if (state.resets.get(match[1]) !== body.magic_link_id) return new Response(null, { status: 400 });
      if (body.password.length < 8) return Response.json({ message: 'password policy' }, { status: 400 });
      state.resets.delete(match[1]);
      state.events.push('reset-put');
      state.enabledAtReset = byId(match[1]).enabled;
      byId(match[1]).password = body.password;
      byId(match[1]).email_verified = true; // what Rauthy 0.37.2 really does (and it leaves a disabled account disabled)
      state.passwords = (state.passwords ?? 0) + 1;
      return new Response(null, { status: 202 });
    }
    throw new Error('unexpected Rauthy call ' + method + ' ' + path);
  });
  const env = {
    SIGNUPS: { prepare: sql => ({ bind: (...args) => ({
      run: async () => ({ meta: { changes: db.prepare(sql).run(...args).changes } }),
      first: async () => db.prepare(sql).get(...args) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...args) }),
    }) }) },
    EMAIL: { send: async message => { mail.push(message); } },
    SIGNUP_LIMIT: { limit: async () => ({ success: true }) },
    RECOVERY_LIMIT: { limit: async () => ({ success: true }) },
    SITE_ORIGIN: site,
    SETUP_ORIGIN: issuer,
    FIRST_PARTY_SIGNUP: '1',
    LHD_PUBLIC_SIGNUP: '1',
    LHD_TURNSTILE_OPTIONAL: '1',
    LHD_ONE_EMAIL_SIGNUP: '1',
    LHD_STUDENT_SIGNUP: '1',
    LHD_TEACHER_RESET: '1',
    TEACHER_RESET_KEY: KEY,
    STALWART_URL: 'https://mail.example/jmap/',
    STALWART_KEY: 'test',
    RAUTHY_URL: issuer + '/auth/v1',
    RAUTHY_KEY: 'test',
    ACTIVATION_RELAY_URL: 'https://relay.example',
    ACTIVATION_RELAY_KEY: 'test-relay',
    ...Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== '__migrate')),
  };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  const get = (path, from = site) => worker.fetch(new Request(from + path), env);
  const post = (path, fields, from = site, origin = from) => worker.fetch(new Request(from + path, {
    method: 'POST', headers: { Origin: origin }, body: new URLSearchParams(Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null))),
  }), env);
  const studentFields = (more = {}) => ({ source: 'bookshelf', return: '/tutor', kind: 'personal', student: '1', email: 'kid@example.com', age13: '1', ...more });
  const signupStudent = (more = {}) => post('/signup', studentFields(more));
  const codeFrom = response => /#verified\.([a-f0-9]{64})$/.exec(response.headers.get('Location'))[1];
  const setup = (fields, from = issuer) => worker.fetch(new Request(issuer + '/signup/setup', {
    method: 'POST', headers: { Origin: from }, body: new URLSearchParams(fields),
  }), env);
  const confirmCode = () => /\/signup\/confirm#([a-f0-9]{64})/.exec(mail.at(-1).text)[1];
  const rows = () => db.prepare('SELECT * FROM signups ORDER BY rowid').all();
  // The owner opens the reset email Rauthy sent and chooses a password on the reset page (the Forgot-password path).
  const recover = async (userId, password) => {
    const token = state.resets.get(userId);
    const begin = await setup({ action: 'reset-begin', user: userId, token });
    const csrf = /name="csrf" value="([^"]+)"/.exec(await begin.text())[1];
    const cookie = begin.headers.getSetCookie()[0].split(';')[0];
    return worker.fetch(new Request(issuer + '/signup/setup', { method: 'POST', headers: { Origin: issuer, 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ action: 'reset-password', user: userId, token, csrf, password, confirm: password }) }), env);
  };
  // A request signed the way bookSHelf signs it: HMAC-SHA256 over time, path and the exact body.
  const signed = (path, body = '', { time = String(Date.now()), key = KEY, signPath = path, extra = {} } = {}) => {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    const signature = createHmac('sha256', key).update(time + '.' + signPath + '.' + raw).digest('hex');
    return worker.fetch(new Request(site + path, { method: 'POST', headers: { 'X-LHD-Time': time, 'X-LHD-Signature': signature, 'Content-Type': 'application/json', ...extra }, body: raw }), env);
  };
  const resetPage = (fields, headers = {}) => worker.fetch(new Request(site + '/signup/reset', {
    method: 'POST', headers: { Origin: site, ...headers }, body: new URLSearchParams(fields),
  }), env);
  return { codeFrom, confirmCode, db, env, get, mail, post, recover, resetPage, rows, setup, signed, signupStudent, state, studentFields };
}

// Run the whole student path to the end: sign up, open the password page, set the password.
async function enroll(app, email = 'kid@example.com', password = 'a-good-password') {
  const started = await app.signupStudent({ email });
  assert.equal(started.status, 303);
  const code = app.codeFrom(started);
  const page = await app.setup({ action: 'verified-begin', code });
  assert.equal(page.status, 200);
  const done = await app.setup({ action: 'student-password', code, password, confirm: password });
  return { code, started, page, done };
}

// ---- helpers for the teacher-reset tests ----------------------------------------------------------------

const PASSWORD = 'first-good-password';
const NEW_PASSWORD = 'teacher-reset-password';

// A student who signed up and set a password (unverified), and the teacher's request for a code.
async function student(app, email = 'kid@example.com') {
  await enroll(app, email, PASSWORD);
  app.mail.length = 0; // the confirm mail sent at sign-up is not what these tests look at
  app.state.resetCalls = 0;
  const [user] = [...app.state.users.values()].filter(candidate => candidate.email === email);
  return user;
}

const start = (app, user, more = {}, options) => app.signed('/signup/teacher-reset/start', { student: user.id, teacher: 'teacher-1', pow: POW, ...more }, options);

async function issue(app, user, more = {}) {
  const response = await start(app, user, more);
  assert.equal(response.status, 200, 'the code was issued');
  const body = await response.json();
  assert.match(body.code, /^[A-Z0-9]{5}-[A-Z0-9]{5}$/);
  return body.code;
}

const resets = app => app.db.prepare('SELECT * FROM teacher_resets ORDER BY created_at, rowid').all();
const types = app => app.state.events;

// ---- codes ------------------------------------------------------------------------------------------------

test('codes are 10 characters from the unambiguous alphabet, typed with or without the dash, any case', () => {
  const code = newCode();
  assert.match(code, /^[ABCDEFGHJKMNPQRTWXY3469]{10}$/);
  assert.match(formatCode(code), /^.{5}-.{5}$/);
  assert.equal(normaliseCode(formatCode(code).toLowerCase()), code);
  assert.equal(normaliseCode(' ' + formatCode(code) + ' '), code);
  assert.equal(normaliseCode('SHORT'), null);
  assert.equal(normaliseCode('AAAAAAAAA0'), null, 'a character outside the alphabet');
  assert.equal(normaliseCode(null), null);
  assert.equal(new Set(Array.from({ length: 200 }, () => newCode())).size, 200);
  // Bytes at or above 253 are skipped, so no letter is more likely than another.
  const bytes = [255, 254, 253, ...Array(7).fill(0)];
  let handed = 0;
  assert.equal(newCode(array => { handed += 1; return handed === 1 ? Uint8Array.from([...bytes, ...Array(6).fill(0)]) : new Uint8Array(16); }).length, 10);
});

// ---- the switch and the signature ------------------------------------------------------------------------

test('with the switch off, no key, or student mode off, every teacher-reset address is dark', async t => {
  for (const off of [{ LHD_TEACHER_RESET: undefined }, { TEACHER_RESET_KEY: undefined }, { TEACHER_RESET_KEY: 'short' }, { LHD_STUDENT_SIGNUP: undefined }]) {
    const app = environment(t, off);
    assert.equal((await app.signed('/signup/teacher-reset/start', { student: 'abcdefgh', teacher: 'x', pow: POW })).status, 404);
    assert.equal((await app.signed('/signup/teacher-reset/challenge')).status, 404);
    assert.equal((await app.get('/signup/reset')).status, 404);
    assert.equal((await app.resetPage({ action: 'code', code: 'AAAAA-AAAAA' })).status, 404);
    assert.deepEqual(types(app), []);
  }
});

test('a request that is not signed exactly right is refused before anything happens', async t => {
  const app = environment(t);
  const user = await student(app);
  const before = types(app).length;
  const body = { student: user.id, teacher: 'teacher-1', pow: POW };
  const cases = [
    await app.signed('/signup/teacher-reset/start', body, { key: 'z'.repeat(48) }),
    await app.signed('/signup/teacher-reset/start', body, { time: String(Date.now() - 61000) }),
    await app.signed('/signup/teacher-reset/start', body, { time: String(Date.now() + 61000) }),
    await app.signed('/signup/teacher-reset/start', body, { signPath: '/signup/teacher-reset/challenge' }),
    await app.signed('/signup/teacher-reset/start', body, { time: 'yesterday' }),
    await worker.fetch(new Request(site + '/signup/teacher-reset/start', { method: 'POST', body: JSON.stringify(body) }), app.env),
    await worker.fetch(new Request(site + '/signup/teacher-reset/start', { method: 'POST', headers: { 'X-LHD-Time': String(Date.now()), 'X-LHD-Signature': 'a'.repeat(64) }, body: JSON.stringify(body) }), app.env),
  ];
  for (const response of cases) assert.equal(response.status, 401);
  // A body changed after signing.
  const raw = JSON.stringify(body);
  const time = String(Date.now());
  const signature = createHmac('sha256', KEY).update(time + '.' + '/signup/teacher-reset/start' + '.' + raw).digest('hex');
  const tampered = await worker.fetch(new Request(site + '/signup/teacher-reset/start', { method: 'POST', headers: { 'X-LHD-Time': time, 'X-LHD-Signature': signature },
    body: raw.replace('teacher-1', 'teacher-2') }), app.env);
  assert.equal(tampered.status, 401);
  assert.equal(types(app).length, before, 'no reservation, no Rauthy call');
  assert.equal(resets(app).length, 0);
});

test('the signed challenge route hands out Rauthy’s proof-of-work text and nothing else', async t => {
  const app = environment(t);
  const response = await app.signed('/signup/teacher-reset/challenge');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '1:19:1600000000:challenge:');
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal((await app.signed('/signup/teacher-reset/challenge', '', { key: 'z'.repeat(48) })).status, 401);
});

// ---- starting a reset ------------------------------------------------------------------------------------

test('a teacher request reserves the address first, asks Rauthy, mails nobody, and hands back one code', async t => {
  const app = environment(t);
  const user = await student(app);
  app.state.events.length = 0;
  const response = await start(app, user);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const body = await response.json();
  assert.deepEqual(Object.keys(body).sort(), ['code', 'expires_at']);
  assert.ok(Math.abs(body.expires_at - (Date.now() + 60 * 60 * 1000)) < 5000, 'one hour');
  assert.deepEqual(types(app), ['reserve', 'request-reset', 'reset-swallowed'],
    'the address is reserved BEFORE Rauthy is asked, and the mail is swallowed');
  assert.equal(app.state.kinds.get(resets(app)[0].id), 'reset', 'reserved as a reset, so only a reset mail can fill it');
  assert.deepEqual(app.state.sessionsEnded, [user.id], 'the Rauthy sessions end the moment the code exists');
  assert.deepEqual(app.state.rauthyMail, [], 'no reset mail left the relay');
  assert.deepEqual(app.mail, []);
  assert.deepEqual(app.state.resetRequests.at(-1), { email: 'kid@example.com', pow: POW });
  assert.doesNotMatch(JSON.stringify(body), /kid@example\.com/, 'the address never goes back to bookSHelf');
  const [row] = resets(app);
  assert.equal(row.rauthy_id, user.id);
  assert.equal(row.teacher, 'teacher-1');
  assert.equal(row.code_hash, createHmac('sha256', KEY).update('lhd-teacher-reset-code:' + body.code.replace('-', '')).digest('hex'), 'an HMAC under the key, not a bare hash');
  assert.notEqual(row.code_hash, sha('lhd-teacher-reset:' + body.code.replace('-', '')));
  assert.doesNotMatch(JSON.stringify(row), new RegExp(body.code.replace('-', '')), 'only the hash is stored');
  assert.doesNotMatch(JSON.stringify(row), /kid@example/);
  assert.equal(row.used_at, null);
});

test('only accounts this Worker made as students, with no roles or groups, still enabled and on their own address, can be reset', async t => {
  const app = environment(t);
  const user = await student(app);
  const ordinary = 'ordinaryuser1';
  app.state.users.set(ordinary, { id: ordinary, email: 'teacher@example.com', roles: ['rauthy_admin'], enabled: true, email_verified: true });
  app.db.prepare("INSERT INTO signups (id, token_hash, name, recovery_email, expires_at, kind, source, return_path, rauthy_id, completed_at, student) VALUES ('x1', 'h1', 'n', 'teacher@example.com', 9999999999999, 'personal', 'bookshelf', '/tutor', ?, 1, 0)").run(ordinary);
  const mutations = [
    ['an account that is not a student row', ordinary],
    ['an id with no row at all', 'neverexisted1'],
    ['a student with a role', user.id, u => { u.roles = ['student-extra']; }],
    ['a student with a group', user.id, u => { u.groups = ['staff']; }],
    ['a disabled student', user.id, u => { u.enabled = false; }],
    ['an account whose address changed', user.id, u => { u.email = 'other@example.com'; }],
  ];
  for (const [label, id, change] of mutations) {
    const snapshot = structuredClone(app.state.users.get(id) ?? {});
    if (change && app.state.users.get(id)) change(app.state.users.get(id));
    const before = types(app).length;
    assert.equal((await start(app, { id })).status, 404, label);
    assert.equal(types(app).length, before, label + ': no reservation and no reset request');
    if (change) app.state.users.set(id, snapshot);
  }
  assert.equal(resets(app).length, 0);
  // A student whose setup never finished has no password to reset.
  app.db.prepare('UPDATE signups SET completed_at = NULL WHERE rauthy_id = ?').run(user.id);
  assert.equal((await start(app, user)).status, 404);
  app.db.prepare('UPDATE signups SET completed_at = 1 WHERE rauthy_id = ?').run(user.id);
  assert.equal((await start(app, user)).status, 200);
});

test('malformed requests are refused', async t => {
  const app = environment(t);
  const user = await student(app);
  for (const more of [{ student: 'x' }, { student: 'a/b/c/d/e/f' }, { student: 5 }, { teacher: '' }, { teacher: 'a b' }, { teacher: 'x'.repeat(81) }, { pow: '' }, { pow: 'nope' }, { pow: '1:19:' + 'x'.repeat(600) }]) {
    assert.equal((await start(app, user, more)).status, 400, JSON.stringify(more).slice(0, 40));
  }
  assert.equal((await app.signed('/signup/teacher-reset/start', 'not json')).status, 400);
  assert.equal((await app.signed('/signup/teacher-reset/start', 'x'.repeat(3000))).status, 401, 'too large');
  assert.equal(resets(app).length, 0);
});

test('the limits: 3 per student per day, 30 per teacher per hour', async t => {
  const app = environment(t);
  const user = await student(app);
  for (let attempt = 0; attempt < 3; attempt++) await issue(app, user);
  assert.equal((await start(app, user)).status, 429);
  assert.equal(resets(app).length, 3);
  app.db.prepare('UPDATE teacher_resets SET created_at = created_at - ?').run(24 * 3600 * 1000 + 60000);
  assert.equal((await start(app, user)).status, 200, 'a day later it works again');

  const other = environment(t);
  const kid = await student(other, 'kid2@example.com');
  const insert = other.db.prepare("INSERT INTO teacher_resets (id, code_hash, rauthy_id, teacher, created_at, expires_at, used_at) VALUES (?, ?, ?, 'busy-teacher', ?, ?, 1)");
  for (let n = 0; n < 30; n++) insert.run('11111111-1111-1111-1111-' + String(n).padStart(12, '0'), 'h' + n, 'someoneelse' + n, Date.now() - 1000, Date.now());
  assert.equal((await start(other, kid, { teacher: 'busy-teacher' })).status, 429);
  assert.equal((await start(other, kid, { teacher: 'another-teacher' })).status, 200, 'the limit is per teacher');
});

test('when the relay, the reservation or Rauthy fail, no code is handed out and the address is released', async t => {
  let app = environment(t);
  let user = await student(app);
  app.state.relayDown = true;
  assert.equal((await start(app, user)).status, 503);
  assert.equal(resets(app).length, 0);
  assert.equal(app.state.resetRequests.length, 0, 'Rauthy was not asked while the reservation failed, so no mail could escape');

  app = environment(t);
  user = await student(app);
  app.state.requestResetStatus = 400; // a proof Rauthy refuses
  let response = await start(app, user);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'proof' });
  
  assert.equal(types(app).at(-1), 'release');
  assert.equal(resets(app).length, 0, 'a failed request leaves no row and uses none of the allowance');
  assert.deepEqual(app.state.sessionsEnded, [], 'nobody is signed out by a failed request');

  app = environment(t);
  user = await student(app);
  app.state.requestResetStatus = 503;
  response = await start(app, user);
  assert.equal(response.status, 503);
  assert.equal(types(app).at(-1), 'release');

  // Another reservation already holds the address (409): refuse, ask nobody.
  app = environment(t);
  user = await student(app);
  app.state.reservations.set('99999999-9999-9999-9999-999999999999', 'kid@example.com');
  app.state.kinds.set('99999999-9999-9999-9999-999999999999', 'reset');
  app.state.events.length = 0;
  assert.equal((await start(app, user)).status, 503);
  assert.ok(!types(app).includes('request-reset'));
});

test('a newer code replaces an older one', async t => {
  const app = environment(t);
  const user = await student(app);
  const first = await issue(app, user);
  const second = await issue(app, user);
  assert.notEqual(first, second);
  assert.equal((await app.resetPage({ action: 'code', code: first })).status, 400, 'the first is spent');
  assert.equal((await app.resetPage({ action: 'code', code: second })).status, 200);
});

// ---- the student's page -----------------------------------------------------------------------------------

test('the page asks for the code, and every wrong, malformed, expired or used code looks the same', async t => {
  const app = environment(t);
  const user = await student(app);
  const page = await app.get('/signup/reset');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Enter the code your teacher gave you/);
  assert.match(html, /name="code"/);
  assert.equal(page.headers.get('Cache-Control'), 'no-store');
  const code = await issue(app, user);
  app.db.prepare('UPDATE teacher_resets SET expires_at = ?').run(Date.now() - 1);
  const answers = [];
  for (const attempt of ['ZZZZZ-ZZZZZ', 'short', code, '', 'AAAAA-AAAAA']) {
    const response = await app.resetPage({ action: 'code', code: attempt });
    answers.push([response.status, await response.text()]);
  }
  assert.ok(answers.every(answer => answer[0] === 400 && answer[1] === answers[0][1]), 'identical for every failure');
  assert.match(answers[0][1], /That code did not work/);
  assert.equal((await app.resetPage({ action: 'nothing', code })).status, 400);
  assert.equal(app.db.prepare('SELECT n FROM teacher_reset_misses').get().n, 5, 'every wrong code is counted');
  // A form from another site is refused.
  assert.equal((await worker.fetch(new Request(site + '/signup/reset', { method: 'POST', headers: { Origin: 'https://evil.example' }, body: new URLSearchParams({ action: 'code', code }) }), app.env)).status, 403);
});

test('wrong codes are limited per visitor, and counted per day only to raise an alarm (never to block)', async t => {
  const app = environment(t);
  await student(app);
  app.env.SIGNUP_LIMIT = { limit: async () => ({ success: false }) };
  assert.equal((await app.resetPage({ action: 'code', code: 'AAAAA-AAAAA' })).status, 429);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM teacher_reset_misses').get().n, 0, 'a limited visitor is not even counted');
  app.env.SIGNUP_LIMIT = { limit: async () => ({ success: true }) };
  const day = Math.floor(Date.now() / 86400000);
  app.db.prepare('INSERT INTO teacher_reset_misses (day, n) VALUES (?, 999)').run(day);
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  assert.equal((await app.resetPage({ action: 'code', code: 'AAAAA-AAAAA' })).status, 400, 'the 1000th wrong code is still just a wrong code');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /1000 wrong codes/);
  assert.equal((await app.resetPage({ action: 'code', code: 'AAAAA-AAAAA' })).status, 400, 'and so is the 1001st: nobody is locked out');
  assert.equal(warnings.length, 1, 'the alarm is raised once');
});

test('the right code opens the password page; the browser never holds Rauthy’s token, csrf, cookie or address', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  const response = await app.resetPage({ action: 'code', code: code.toLowerCase().replace('-', ' ') });
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Use at least 8 characters\./);
  assert.match(html, /name="password"/);
  assert.match(html, /action="\/signup\/reset"/);
  assert.match(html, /name="action" value="teacher-password"/);
  assert.doesNotMatch(html, /csrf|cookie|kid@example/i);
  for (const token of [...app.state.receipts.values(), ...app.state.resets.values()]) assert.doesNotMatch(html, new RegExp(token));
  assert.equal(response.headers.getSetCookie().length, 0);
  assert.match(response.headers.get('Content-Security-Policy'), /form-action 'self' https:\/\/oerbookshelf\.app/);
  assert.equal(app.state.resetCalls, 0, 'opening the page changes nothing');
});

test('choosing a password on an unconfirmed account keeps it unverified and signs the student out everywhere', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  const expiry = app.state.users.get(user.id).user_expires;
  app.state.events.length = 0;
  app.state.sessionsEnded.length = 0;
  const done = await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  assert.equal(done.status, 303);
  assert.equal(done.headers.get('Location'), 'https://oerbookshelf.app/auth/login?return=%2Ftutor');
  assert.equal(done.headers.getSetCookie().length, 0);
  assert.deepEqual(types(app), ['put-user', 'reset-put', 'put-user', 'release'],
    'switched off, Rauthy verifies it on the reset, one update turns it on again unverified, the address is released');
  assert.equal(app.state.enabledAtReset, false, 'nobody could sign in at the moment Rauthy marked the email verified');
  const after = app.state.users.get(user.id);
  assert.equal(after.password, NEW_PASSWORD);
  assert.equal(after.email_verified, false, 'a teacher reset never proves a mailbox');
  assert.equal(after.enabled, true);
  assert.equal(after.user_expires, expiry, 'the 14-day expiry is untouched');
  assert.deepEqual(after.roles, []);
  assert.deepEqual(app.state.sessionsEnded, [user.id]);
  const [row] = resets(app);
  assert.ok(row.used_at);
  assert.equal(row.repair_at, null);
  assert.deepEqual(app.mail, []);
  assert.deepEqual(app.state.rauthyMail, []);
  // The code works once.
  assert.equal((await app.resetPage({ action: 'teacher-password', code, password: 'another-password-1', confirm: 'another-password-1' })).status, 400);
  assert.equal(app.state.users.get(user.id).password, NEW_PASSWORD);
});

test('a student who already proved their mailbox stays verified, with a plain reset (no switching off)', async t => {
  const app = environment(t, RECOVERY);
  const user = await student(app);
  app.state.resets.set(user.id, 'r'.repeat(64));
  assert.equal((await app.recover(user.id, 'owner-chosen-password')).status, 200);
  assert.equal(app.state.users.get(user.id).email_verified, true);
  assert.ok(app.rows()[0].confirmed_at);
  const code = await issue(app, user);
  app.state.events.length = 0;
  const done = await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  assert.equal(done.status, 303);
  assert.deepEqual(types(app), ['reset-put', 'release']);
  assert.equal(app.state.users.get(user.id).email_verified, true);
  assert.equal(app.state.users.get(user.id).enabled, true);
  assert.equal(app.state.users.get(user.id).password, NEW_PASSWORD);
});

test('a weak or mismatched password keeps the page open, the code alive and the account switched on', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  const mismatch = await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: 'different-password' });
  assert.equal(mismatch.status, 400);
  assert.match(await mismatch.text(), /Enter matching passwords/);
  assert.equal(app.state.resetCalls, 0);
  const weak = await app.resetPage({ action: 'teacher-password', code, password: 'short', confirm: 'short' });
  assert.equal(weak.status, 400);
  assert.match(await weak.text(), /password requirements/);
  const account = app.state.users.get(user.id);
  assert.equal(account.enabled, true, 'a failed attempt must not leave the student locked out');
  assert.equal(account.email_verified, false);
  assert.equal(account.password, PASSWORD, 'the old password is untouched');
  assert.equal(resets(app)[0].used_at, null);
  assert.equal(resets(app)[0].repair_at, null);
  // The same code still works with a good password.
  assert.equal((await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD })).status, 303);
});

test('if turning the account back on fails it stays DISABLED, and the next visit finishes it', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  app.state.passwords = 0; // the fake fails user updates only once a password has been saved
  app.state.failAfterReset = true;
  const failed = await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  assert.equal(failed.status, 503);
  const stuck = app.state.users.get(user.id);
  assert.equal(stuck.enabled, false, 'never verified and usable');
  assert.ok(resets(app)[0].repair_at);
  assert.ok(resets(app)[0].used_at, 'the password is saved, so the code is spent');
  app.state.failAfterReset = false;
  const retried = await app.resetPage({ action: 'code', code });
  assert.equal(retried.status, 303);
  const fixed = app.state.users.get(user.id);
  assert.deepEqual([fixed.enabled, fixed.email_verified], [true, false]);
  assert.equal(resets(app)[0].repair_at, null);
  assert.equal(app.state.users.get(user.id).password, NEW_PASSWORD);
  // Once repaired the code is spent for good.
  assert.equal((await app.resetPage({ action: 'code', code })).status, 400);
});

test('if the account cannot be switched off first, the password is not saved at all', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  app.state.failUserPut = true;
  const failed = await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  assert.equal(failed.status, 503);
  assert.equal(app.state.resetCalls, 0);
  assert.equal(app.state.users.get(user.id).password, PASSWORD);
  assert.equal(resets(app)[0].used_at, null);
});

test('if the relay never received the token the student is told to ask again, and nothing is spent', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  app.state.receipts.clear();
  const response = await app.resetPage({ action: 'code', code });
  assert.equal(response.status, 503);
  assert.match(await response.text(), /not ready/);
  assert.equal(resets(app)[0].used_at, null);
});

test('a reset inside the first day after sign-up is not blocked by the sign-up receipt', async t => {
  const app = environment(t);
  const user = await student(app);
  assert.ok(app.state.reservations.size >= 1, 'the sign-up still holds the address');
  assert.equal((await start(app, user)).status, 200);
});

test('the real owner using Forgot password while no reset is pending is not captured', async t => {
  const app = environment(t, RECOVERY);
  const user = await student(app);
  await issue(app, user);
  // The reservation already holds a token, so a later ordinary reset mail is not swallowed.
  const before = app.state.rauthyMail.length;
  await fetch(issuer + '/auth/v1/users/request_reset', { method: 'POST', body: JSON.stringify({ email: 'kid@example.com', pow: POW }) });
  assert.equal(app.state.rauthyMail.length, before + 1);
});

// ---- fixes from the independent security review ---------------------------------------------------------

test('the account is re-checked when the code is used: a disabled, promoted, grouped or re-addressed account refuses it', async t => {
  const changes = [
    ['disabled', u => { u.enabled = false; }],
    ['given a role', u => { u.roles = ['rauthy_admin']; }],
    ['put in a group', u => { u.groups = ['staff']; }],
    ['address changed', u => { u.email = 'other@example.com'; }],
  ];
  for (const [label, change] of changes) {
    const app = environment(t);
    const user = await student(app);
    const code = await issue(app, user);
    const before = structuredClone(app.state.users.get(user.id));
    change(app.state.users.get(user.id));
    const after = structuredClone(app.state.users.get(user.id));
    app.state.events.length = 0;
    for (const action of ['code', 'teacher-password']) {
      const response = await app.resetPage({ action, code, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
      assert.equal(response.status, 400, label + ' ' + action);
      assert.match(await response.text(), /That code did not work/);
    }
    assert.equal(app.state.resetCalls, 0, label + ': no password was saved');
    assert.deepEqual(app.state.users.get(user.id), after, label + ': the account was not touched, in particular never switched back on');
    assert.deepEqual(types(app), [], label + ': no Rauthy write at all');
    assert.equal(resets(app)[0].used_at, null);
    assert.notDeepEqual(after, before);
  }
});

test('an account switched off by us mid-repair is the only disabled account that can finish', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  app.state.passwords = 0;
  app.state.failAfterReset = true;
  assert.equal((await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD })).status, 503);
  assert.equal(app.state.users.get(user.id).enabled, false);
  app.state.failAfterReset = false;
  app.state.users.get(user.id).roles = ['rauthy_admin']; // promoted while waiting: even a repair is refused
  assert.equal((await app.resetPage({ action: 'code', code })).status, 400);
  assert.equal(app.state.users.get(user.id).enabled, false, 'still off, not re-enabled for an account that now has a role');
});

test('starting a reset ends the Rauthy sessions at once, and a refused or failed start ends nothing', async t => {
  const app = environment(t);
  const user = await student(app);
  await issue(app, user);
  assert.deepEqual(app.state.sessionsEnded, [user.id]);
  const other = environment(t);
  const kid = await student(other, 'kid3@example.com');
  assert.equal((await start(other, { id: 'neverexisted1' })).status, 404);
  other.state.requestResetStatus = 400;
  assert.equal((await start(other, kid)).status, 400);
  assert.deepEqual(other.state.sessionsEnded, []);
});

test('a failed start never destroys a code that is still good, and a new code frees the old one only after it exists', async t => {
  const app = environment(t);
  const user = await student(app);
  const first = await issue(app, user);
  app.state.requestResetStatus = 400; // a proof Rauthy refuses
  assert.equal((await start(app, user)).status, 400);
  app.state.requestResetStatus = undefined;
  assert.equal((await app.resetPage({ action: 'code', code: first })).status, 200, 'the first code still works');
  app.state.events.length = 0;
  const second = await issue(app, user);
  assert.deepEqual(types(app), ['reserve', 'request-reset', 'reset-swallowed', 'release'], 'the old receipt is released only at the end');
  assert.equal((await app.resetPage({ action: 'code', code: first })).status, 400);
  assert.equal((await app.resetPage({ action: 'code', code: second })).status, 200);
});

test('the limits are enforced by one statement, so requests at the same moment cannot slip past', async t => {
  const app = environment(t);
  const user = await student(app);
  const results = await Promise.all(Array.from({ length: 6 }, () => start(app, user)));
  assert.deepEqual(results.map(response => response.status).sort(), [200, 200, 200, 429, 429, 429]);
  assert.equal(resets(app).length, 3);
});

test('old rows are pruned: resets after 400 days, counters after 30', async t => {
  const app = environment(t);
  const user = await student(app);
  const day = Math.floor(Date.now() / 86400000);
  app.db.prepare("INSERT INTO teacher_resets (id, code_hash, rauthy_id, teacher, created_at, expires_at, used_at) VALUES ('44444444-4444-4444-4444-444444444444', 'old', 'x', 't', ?, ?, 1)").run(Date.now() - 401 * 86400000, Date.now() - 401 * 86400000);
  app.db.prepare("INSERT INTO teacher_resets (id, code_hash, rauthy_id, teacher, created_at, expires_at, used_at) VALUES ('55555555-5555-5555-5555-555555555555', 'recent', 'x', 't', ?, ?, 1)").run(Date.now() - 300 * 86400000, Date.now() - 300 * 86400000);
  app.db.prepare('INSERT INTO teacher_reset_misses (day, n) VALUES (?, 5), (?, 6)').run(day - 31, day - 1);
  await issue(app, user);
  assert.deepEqual(resets(app).map(row => row.code_hash).includes('old'), false);
  assert.deepEqual(resets(app).map(row => row.code_hash).includes('recent'), true, 'the audit trail is kept for a year or more');
  assert.deepEqual(app.db.prepare('SELECT day FROM teacher_reset_misses').all().map(row => row.day), [day - 1]);
});

// ---- follow-up findings N1 and N2 -------------------------------------------------------------------------

test('an administrator who switches the account off while a password is being chosen is not overridden (N1)', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  app.state.userGets = 0;
  app.state.disableAtGet = 2; // the 1st read is the eligibility check, the 2nd is the read before we switch the account off
  const response = await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  assert.equal(response.status, 503);
  assert.equal(app.state.resetCalls, 0, 'no password was saved');
  assert.equal(app.state.users.get(user.id).enabled, false, 'it stays off, as the administrator left it');
  assert.equal(app.state.users.get(user.id).password, PASSWORD);
  assert.equal(resets(app)[0].used_at, null);
  assert.equal(resets(app)[0].repair_at, null);
});

test('an interrupted repair is finished when a teacher asks for a new code, so a student is never locked out for good (N2)', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  app.state.passwords = 0;
  app.state.failAfterReset = true;
  assert.equal((await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD })).status, 503);
  app.state.failAfterReset = false;
  assert.equal(app.state.users.get(user.id).enabled, false);
  app.db.prepare('UPDATE teacher_resets SET expires_at = ?').run(Date.now() - 1000); // the code has expired and the student is stuck
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  const response = await start(app, user);
  assert.equal(response.status, 200, 'a new code can be made');
  assert.equal(app.state.users.get(user.id).enabled, true, 'the account is back on');
  assert.equal(app.state.users.get(user.id).email_verified, false, 'and still unproven');
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM teacher_resets WHERE repair_at IS NOT NULL').get().n, 0);
  assert.ok(warnings.some(line => /finished an interrupted repair/.test(line)), 'logged');
});

test('an interrupted repair is not finished for an account that has a role now, or when the mark is a day old', async t => {
  let app = environment(t);
  let user = await student(app);
  let code = await issue(app, user);
  app.state.passwords = 0;
  app.state.failAfterReset = true;
  await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  app.state.failAfterReset = false;
  app.state.users.get(user.id).roles = ['rauthy_admin'];
  assert.equal((await start(app, user)).status, 404);
  assert.equal(app.state.users.get(user.id).enabled, false, 'not switched on for an account that now has a role');

  app = environment(t);
  user = await student(app);
  code = await issue(app, user);
  app.state.passwords = 0;
  app.state.failAfterReset = true;
  await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  app.state.failAfterReset = false;
  app.db.prepare('UPDATE teacher_resets SET repair_at = ?').run(Date.now() - 25 * 3600 * 1000);
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  assert.equal((await start(app, user)).status, 404, 'an administrator may have switched it off on purpose since');
  assert.equal(app.state.users.get(user.id).enabled, false);
  assert.ok(warnings.some(line => /too old/.test(line)));
});

test('a code finishes its own repair only within 5 minutes of the account being switched off', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  app.state.passwords = 0;
  app.state.failAfterReset = true;
  await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  app.state.failAfterReset = false;
  app.db.prepare('UPDATE teacher_resets SET repair_at = ?').run(Date.now() - 6 * 60 * 1000);
  assert.equal((await app.resetPage({ action: 'code', code })).status, 400);
  assert.equal(app.state.users.get(user.id).enabled, false, 'six minutes on, only a new code (which repairs first) can bring it back');
  app.db.prepare('UPDATE teacher_resets SET repair_at = ?').run(Date.now() - 60 * 1000);
  assert.equal((await app.resetPage({ action: 'code', code })).status, 303);
  assert.equal(app.state.users.get(user.id).enabled, true);
});

// ---- N5: the write lands but we see an error --------------------------------------------------------------

test('the mark is written BEFORE the account is switched off, and a write that lands but errors is retried to success (N5)', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  app.state.errorAfterWriteOnce = true; // the first "switch off" reaches Rauthy but the Worker sees a 503
  const done = await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  assert.equal(done.status, 303, 'the retry sees the account already switched off by us and carries on');
  const after = app.state.users.get(user.id);
  assert.deepEqual([after.enabled, after.email_verified, after.password], [true, false, NEW_PASSWORD]);
  assert.equal(resets(app)[0].repair_at, null);
});

test('if every attempt errors after the write landed, the account is off but marked, so the next code switches it back on (N5)', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  const original = app.state.users.get(user.id);
  // The first "switch off" lands, and from then on Rauthy answers every account read with a 503 (an outage).
  let landed = false, outage = true;
  const real = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const account = /\/auth\/v1\/users\/[A-Za-z0-9]+$/.test(String(url));
    if (outage && landed && account) return new Response(null, { status: 503 });
    const response = await real(url, init);
    if (method === 'PUT' && account && !landed) { landed = true; return new Response(null, { status: 503 }); }
    return response;
  });
  const failed = await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  assert.equal(failed.status, 503);
  assert.equal(app.state.users.get(user.id).enabled, false, 'the account did get switched off');
  assert.equal(app.state.resetCalls, 0, 'and no password was saved');
  assert.ok(resets(app)[0].repair_at, 'but the mark is there');
  outage = false; // Rauthy is back
  const response = await start(app, user); // a teacher asks again
  assert.equal(response.status, 200);
  assert.equal(app.state.users.get(user.id).enabled, true, 'the student is not locked out');
  assert.equal(app.state.users.get(user.id).email_verified, original.email_verified);
});

test('a refusal because an administrator switched the account off drops the mark, so nothing re-enables it later (N5)', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  app.state.userGets = 0;
  app.state.disableAtGet = 2;
  assert.equal((await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD })).status, 503);
  assert.equal(resets(app)[0].repair_at, null, 'the mark was dropped');
  const response = await start(app, user);
  assert.equal(response.status, 404, 'a teacher cannot bring back an account an administrator switched off');
  assert.equal(app.state.users.get(user.id).enabled, false);
});

// ---- N6, N7, N8 ---------------------------------------------------------------------------------------------

test('a failed read BEFORE any write does not relax the check: an administrator\'s disable in between is not undone (N6)', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  app.state.userGets = 0;
  app.state.failAndDisableAtGet = 2; // 1st read = eligibility, 2nd = the first switch-off attempt: it fails, and the account is switched off by someone else
  const response = await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  assert.equal(response.status, 503);
  assert.equal(app.state.resetCalls, 0);
  assert.equal(app.state.users.get(user.id).enabled, false, 'still off, as the administrator left it');
  assert.equal(resets(app)[0].repair_at, null, 'and no mark that could bring it back');
  assert.equal((await start(app, user)).status, 404);
  assert.equal(app.state.users.get(user.id).enabled, false);
});

test('two submits of the same code at once: one runs, the other is turned away, and nobody loses the mark of the one that runs (N8)', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  const submit = () => app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  const [first, second] = await Promise.all([submit(), submit()]);
  const statuses = [first.status, second.status].sort();
  assert.equal(statuses[0], 303, 'one of them runs to the end');
  assert.ok([400, 503].includes(statuses[1]), 'the other is turned away');
  assert.equal(app.state.users.get(user.id).password, NEW_PASSWORD);
  assert.deepEqual([app.state.users.get(user.id).enabled, app.state.users.get(user.id).email_verified], [true, false]);
  assert.equal(resets(app)[0].repair_at, null);
  assert.equal(app.state.resetCalls, 1, 'the password was saved once');
});

test('a mark that cannot be dropped is logged, not swallowed (N7)', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  app.state.userGets = 0;
  app.state.disableAtGet = 2;
  const real = app.env.SIGNUPS.prepare;
  app.env.SIGNUPS.prepare = sql => {
    if (/repair_at = NULL WHERE id = \? AND repair_at = \?/.test(sql)) return { bind: () => ({ run: async () => { throw new Error('d1 is down'); } }) };
    return real(sql);
  };
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  assert.ok(errors.some(line => /could not drop a repair mark/.test(line) && /d1 is down/.test(line)), 'logged');
});

test('a request that finds another one\'s mark already in place stops, and neither overwrites nor drops that mark (N8)', async t => {
  const app = environment(t);
  const user = await student(app);
  const code = await issue(app, user);
  const real = app.env.SIGNUPS.prepare;
  app.env.SIGNUPS.prepare = sql => {
    if (/SET repair_at = \? WHERE id = \? AND used_at IS NULL/.test(sql)) {
      app.db.prepare('UPDATE teacher_resets SET repair_at = 123').run(); // a parallel request has just put its own mark in
    }
    return real(sql);
  };
  const before = app.state.events.length;
  const response = await app.resetPage({ action: 'teacher-password', code, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  assert.equal(response.status, 503);
  assert.equal(resets(app)[0].repair_at, 123, 'the other request\'s mark is untouched');
  assert.equal(app.state.resetCalls, 0);
  assert.equal(app.state.events.slice(before).includes('put-user'), false, 'nothing was written to Rauthy');
});
