import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import worker from './index.js';

const site = 'https://lefthanddev.com';
const issuer = 'https://login.example';
const migration = name => readFileSync(new URL('./migrations/' + name, import.meta.url), 'utf8');
const sha = text => createHash('sha256').update(text).digest('hex');
const DAY = 24 * 60 * 60;
const POW = '1:19:1600000000:proof:0';
const RECOVERY = { LHD_PASSWORD_RECOVERY: '1' };

// A fake Rauthy that behaves the way Rauthy 0.37.2 measured in the lab:
// the reset-token PUT sets email_verified=true (even though the account was created unverified),
// PUT /users/{id} wants the names, enabled and roles, and leaving user_expires out clears it.
function environment(t, overrides = {}) {
  const db = new DatabaseSync(':memory:');
  const files = ['0001_signup.sql', '0002_first_party_signup.sql', '0003_one_email_signup.sql', '0004_invites.sql'];
  if (overrides.__migrate !== false) files.push('0005_student_signup.sql');
  for (const file of files) db.exec(migration(file));
  t.after(() => db.close());
  const mail = [];
  const state = {
    users: new Map(), resets: new Map(), reservations: new Map(), receipts: new Map(), events: [], rauthyMail: [],
    created: [], resetRequests: [], jmap: 0, relayDown: false, createFails: false, failUserPut: false, resetCalls: 0, serial: 0,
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
        state.events.push('reserve');
        state.reservations.set(signup, JSON.parse(request.body).address);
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
      const found = [...state.users.values()].find(user => user.email === body.email);
      if (found) state.resets.set(found.id, ('rst' + (++state.serial)).padEnd(64, 'x'));
      return new Response(null, { status: 200 }); // Rauthy mails the link; the answer never says whether the account exists
    }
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
      if (method === 'GET') return Response.json(user);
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
  return { codeFrom, confirmCode, db, env, get, mail, post, recover, rows, setup, signupStudent, state, studentFields };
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

test('student mode creates the account at once and sends the browser to the set-password page with no mail', async t => {
  const app = environment(t);
  const before = Date.now();
  const response = await app.signupStudent();
  assert.equal(response.status, 303);
  assert.match(response.headers.get('Location'), /^https:\/\/login\.example\/signup\/setup#verified\.[a-f0-9]{64}$/);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(app.mail, []);
  assert.equal(app.state.rauthyMail.length, 0, 'Rauthy’s own setup mail must be swallowed by the activation relay');
  assert.equal(app.state.jmap, 0, 'students get no forwarding address and no mailbox');
  assert.deepEqual(app.state.events, ['reserve', 'create']);
  const [body] = app.state.created;
  assert.deepEqual(Object.keys(body).sort(), ['email', 'language', 'roles', 'user_expires']);
  assert.deepEqual(body.roles, []);
  assert.equal(body.email, 'kid@example.com');
  assert.ok(Math.abs(body.user_expires - (before / 1000 + 14 * DAY)) < 10, 'expires in about 14 days');
  const [user] = app.state.users.values();
  assert.equal(user.email_verified, false);
  assert.equal(user.groups, undefined);
  const [row] = app.rows();
  assert.deepEqual({ kind: row.kind, source: row.source, return_path: row.return_path, student: row.student, verified_at: row.verified_at, name: row.name, rauthy_id: row.rauthy_id },
    { kind: 'personal', source: 'bookshelf', return_path: '/tutor', student: 1, verified_at: null, name: 'kid@example.com', rauthy_id: user.id });
  assert.ok(Math.abs(row.expires_at - (before + 14 * DAY * 1000)) < 10000);
  assert.equal(row.token_hash, sha(app.codeFrom(response)));
});

test('the student form says what happens and keeps the sign-in fence', async t => {
  const app = environment(t);
  const response = await app.get('/signup/?source=bookshelf&return=/tutor&kind=personal&student=1');
  const html = await response.text();
  assert.match(html, /<input type="hidden" name="student" value="1">/);
  assert.match(html, /You’ll choose your password on the next screen\./);
  assert.match(html, /<button>Create account<\/button>/);
  // The district drops mail from outside domains, so students are told to use a personal address.
  assert.match(html, /<small id="email-note">Use a personal email address, not your school one\./);
  assert.match(html, /could not receive the message that confirms your account or helps you recover it\. An account that is never confirmed is removed after about two weeks\./);
  // Text only: the email field accepts any address, no domain is blocked.
  // The note is tied to the email input, so a screen reader reads it with the field; nothing else about the input changes.
  assert.match(html, /<input id="email" name="email" type="email" autocomplete="email" required maxlength="254" aria-describedby="email-note">/);
  assert.doesNotMatch(html, /Choose a @lefthanddev\.com address/);
  assert.match(response.headers.get('Content-Security-Policy'), /form-action 'self' https:\/\/login\.example/);
  const ordinary = await (await app.get('/signup/?source=bookshelf&return=/tutor&kind=personal')).text();
  assert.doesNotMatch(ordinary, /name="student"/);
  assert.doesNotMatch(ordinary, /email-note/);
  assert.match(ordinary, /<input id="email" name="email" type="email" autocomplete="email" required maxlength="254">/);
  const wrongReturn = await (await app.get('/signup/?source=bookshelf&return=/tutor/x&kind=personal&student=1')).text();
  assert.doesNotMatch(wrongReturn, /name="student"/);
});

test('the mode is fenced: only bookshelf, exactly /tutor, kind personal, flag on and the student field', async t => {
  const cases = [
    ['flag unset', { LHD_STUDENT_SIGNUP: undefined }, {}],
    ['flag 0', { LHD_STUDENT_SIGNUP: '0' }, {}],
    ['flag true', { LHD_STUDENT_SIGNUP: 'true' }, {}],
    ['source rashio', {}, { source: 'rashio' }],
    ['source officecraft', {}, { source: 'officecraft' }],
    ['no source', {}, { source: '' }],
    ['return /', {}, { return: '/' }],
    ['return /tutor/', {}, { return: '/tutor/' }],
    ['return /tutor?x=1', {}, { return: '/tutor?x=1' }],
    ['return /tutor#x', {}, { return: '/tutor#x' }],
    ['return /Tutor', {}, { return: '/Tutor' }],
    ['return /tutorial', {}, { return: '/tutorial' }],
    ['return missing', {}, { return: '' }],
    ['kind branded', { LHD_OPEN_BRANDED_SIGNUP: '1' }, { kind: 'branded', name: 'some-kid' }],
    ['student field 0', {}, { student: '0' }],
    ['student field missing', {}, { student: null }],
  ];
  for (const [label, overrides, fields] of cases) {
    const app = environment(t, overrides);
    const response = await app.signupStudent(fields);
    assert.equal(response.status, 200, label);
    assert.match(await response.text(), /Check your inbox/, label);
    assert.equal(app.mail.length, 1, label);
    assert.equal(app.mail[0].subject, 'Verify your LeftHandDev account', label);
    assert.equal(app.state.users.size, 0, label + ': no account is made before the mail click');
    assert.equal(app.state.created.length, 0, label);
    assert.equal(app.rows()[0].student, 0, label);
  }
});

test('every ordinary check still applies in student mode', async t => {
  const refused = async (label, overrides, fields, status, pattern) => {
    const app = environment(t, overrides);
    const response = await app.signupStudent(fields);
    assert.equal(response.status, status, label);
    if (pattern) assert.match(await response.text(), pattern, label);
    assert.equal(app.state.users.size, 0, label);
    assert.equal(app.state.created.length, 0, label);
    assert.equal(app.mail.length, 0, label);
    assert.equal(app.rows().length, 0, label);
  };
  await refused('13+ box missing', {}, { age13: null }, 400, /Confirm that you are 13 or older/);
  await refused('bad address', {}, { email: 'not-an-address' }, 400, /Enter an email address you already own/);
  await refused('own domain', {}, { email: 'kid@lefthanddev.com' }, 400, /Enter an email address you already own/);
  await refused('visitor limit', { SIGNUP_LIMIT: { limit: async () => ({ success: false }) } }, {}, 429, /Too many requests/);
  await refused('address limit', { RECOVERY_LIMIT: { limit: async () => ({ success: false }) } }, {}, 429, /Too many requests/);
  await refused('turnstile missing', { LHD_TURNSTILE_OPTIONAL: undefined, TURNSTILE_SECRET: 's' }, {}, 400, /complete the check/);
  await refused('turnstile failed', { LHD_TURNSTILE_OPTIONAL: undefined, TURNSTILE_SECRET: 's' }, { 'cf-turnstile-response': 'bad' }, 400, /complete the check/);
  const good = environment(t, { LHD_TURNSTILE_OPTIONAL: undefined, TURNSTILE_SECRET: 's' });
  assert.equal((await good.signupStudent({ 'cf-turnstile-response': 'good' })).status, 303);
  const invite = environment(t, { LHD_PUBLIC_SIGNUP: 'invite' });
  assert.match(await (await invite.signupStudent()).text(), /If this email address has an invitation/);
  assert.equal(invite.state.users.size, 0);
});

test('the unverified-signups-per-address cap of 3 holds', async t => {
  const app = environment(t);
  for (let attempt = 0; attempt < 3; attempt++) {
    app.db.prepare("INSERT INTO signups (id, token_hash, name, recovery_email, expires_at) VALUES (?, ?, 'kid@example.com', 'kid@example.com', ?)")
      .run('old' + attempt, 'hash' + attempt, Date.now() + 100000);
  }
  const response = await app.signupStudent();
  assert.equal(response.status, 429);
  assert.equal(app.state.users.size, 0);
  assert.equal(app.state.created.length, 0);
  assert.equal(app.mail.length, 0);
});

test('an address that already has an account is refused safely, with no second account and no reservation', async t => {
  const app = environment(t);
  app.state.users.set('teacherone1', { id: 'teacherone1', email: 'teacher@example.com', roles: ['admin'], email_verified: true, enabled: true });
  const response = await app.signupStudent({ email: 'teacher@example.com' });
  assert.equal(response.status, 409);
  const html = await response.text();
  assert.match(html, /We couldn’t create the account\./);
  assert.match(html, /Forgot password/);
  assert.equal(app.state.created.length, 0);
  assert.deepEqual(app.state.events, []);
  assert.equal(app.rows().length, 0, 'the refused attempt leaves no row behind');
  assert.equal(app.state.users.get('teacherone1').email_verified, true);
  assert.deepEqual(app.state.users.get('teacherone1').roles, ['admin']);
  // The same for an unconfirmed student account: a second sign-up never takes it over.
  const kid = await enroll(app, 'kid@example.com');
  assert.equal(kid.done.status, 303);
  const again = await app.signupStudent({ email: 'kid@example.com' });
  assert.equal(again.status, 409);
  assert.equal(app.state.created.length, 1);
  assert.equal(app.rows().length, 1);
});

test('if the relay or Rauthy fails the signup stops cleanly: no row, no mail, no half-made account', async t => {
  const down = environment(t);
  down.state.relayDown = true;
  assert.equal((await down.signupStudent()).status, 503);
  assert.equal(down.state.created.length, 0, 'the setup mail must be reserved before the account exists');
  assert.equal(down.rows().length, 0);
  const noRelay = environment(t, { ACTIVATION_RELAY_URL: undefined, ACTIVATION_RELAY_KEY: undefined });
  assert.equal((await noRelay.signupStudent()).status, 503);
  assert.equal(noRelay.state.created.length, 0);
  const broken = environment(t);
  broken.state.createFails = true;
  assert.equal((await broken.signupStudent()).status, 503);
  assert.equal(broken.rows().length, 0);
  assert.equal(broken.mail.length, 0);
  const noOrigin = environment(t, { SETUP_ORIGIN: undefined });
  assert.equal((await noOrigin.signupStudent()).status, 503);
  assert.equal(noOrigin.state.created.length, 0);
});

test('the password page is reached with no mail, and the browser never holds Rauthy’s token, csrf or cookie', async t => {
  const app = environment(t);
  const code = app.codeFrom(await app.signupStudent());
  const page = await app.setup({ action: 'verified-begin', code });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<title>Set up your LeftHandDev account \| Left Hand Dev<\/title>/);
  assert.match(html, /Use at least 8 characters\./);
  assert.match(html, /name="password"/);
  assert.match(html, /name="confirm"/);
  assert.match(html, /<button>Set password<\/button>/);
  assert.doesNotMatch(html, /passkey/i);
  const token = [...app.state.receipts.values()][0];
  assert.doesNotMatch(html, new RegExp(token));
  assert.doesNotMatch(html, /csrf|cookie/i);
  assert.equal(page.headers.getSetCookie().length, 0);
  assert.match(page.headers.get('Content-Security-Policy'), /form-action 'self' https:\/\/oerbookshelf\.app/);
  assert.deepEqual(app.mail, [], 'no mail was needed to get here');
  assert.equal(app.state.resetCalls, 0);
});

test('setting the password leaves email_verified FALSE, keeps the expiry, then returns to /tutor and sends the confirm mail', async t => {
  const app = environment(t);
  const { done, code } = await enroll(app);
  assert.equal(done.status, 303);
  assert.equal(done.headers.get('Location'), 'https://oerbookshelf.app/auth/login?return=%2Ftutor');
  assert.equal(done.headers.getSetCookie().length, 0);
  assert.equal(app.state.passwords, 1);
  assert.deepEqual(app.state.events, ['reserve', 'create', 'put-user', 'reset-put', 'put-user'],
    'the account is disabled, Rauthy verifies it on the reset call, then one update turns it on again, unverified');
  assert.equal(app.state.enabledAtReset, false, 'nobody can sign in at the moment Rauthy marks the email verified');
  const [user] = app.state.users.values();
  assert.equal(user.email_verified, false);
  assert.deepEqual(user.roles, []);
  assert.equal(user.groups, undefined);
  assert.ok(user.user_expires, 'the expiry is still set');
  assert.equal(user.enabled, true);
  const [row] = app.rows();
  assert.ok(row.completed_at);
  assert.equal(row.repair_at, null);
  assert.equal(row.verified_at, null);
  assert.equal(app.mail.length, 1);
  const [message] = app.mail;
  assert.deepEqual(message.from, { email: 'auth@lefthanddev.com', name: 'LeftHandDev' });
  assert.equal(message.to, 'kid@example.com');
  assert.equal(message.subject, 'Confirm your recovery email');
  assert.match(message.text, /^Confirm the recovery email for your LeftHandDev account \(kid@example\.com\)\.\n\nTo confirm it you will choose a new password, which replaces the password you set when you signed up\. Open this link and press the button; we will then email you a password reset link:\n\nhttps:\/\/lefthanddev\.com\/signup\/confirm#[a-f0-9]{64}\n\nConfirmation code: [a-f0-9]{64}\n\n/);
  assert.match(message.text, /You can already sign in with the password you set\. The link works for 14 days\./);
  assert.match(message.text, /If you didn’t create this account, ignore this email or use “Forgot password\?” instead: https:\/\/lefthanddev\.com\/signup\/forgot/);
  assert.equal(row.confirm_hash, sha(app.confirmCode()));
  assert.notEqual(row.confirm_hash, sha(code), 'the confirm code is not the setup code');
  assert.doesNotMatch(JSON.stringify(row), new RegExp(app.confirmCode()), 'only the hash is stored');
  // Replaying the finished page does nothing more.
  const replay = await app.setup({ action: 'student-password', code, password: 'another-password', confirm: 'another-password' });
  assert.equal(replay.status, 200);
  assert.match(await replay.text(), /Account setup complete/);
  assert.equal(app.state.passwords, 1);
  assert.equal(app.mail.length, 1);
});

test('a weak or mismatched password keeps the page open and changes nothing', async t => {
  const app = environment(t);
  const code = app.codeFrom(await app.signupStudent());
  const mismatch = await app.setup({ action: 'student-password', code, password: 'a-good-password', confirm: 'a-different-one' });
  assert.equal(mismatch.status, 400);
  assert.match(await mismatch.text(), /Enter matching passwords to continue\./);
  const weak = await app.setup({ action: 'student-password', code, password: 'short', confirm: 'short' });
  assert.equal(weak.status, 400);
  const html = await weak.text();
  assert.match(html, /Choose a password that meets the account password requirements\./);
  assert.match(html, /name="code" value="[a-f0-9]{64}"/);
  assert.equal([...app.state.users.values()][0].email_verified, false);
  assert.equal(app.rows()[0].completed_at, null);
  assert.equal(app.rows()[0].repair_at, null, 'a refused password leaves no repair marker');
  assert.equal(app.mail.length, 0);
  const good = await app.setup({ action: 'student-password', code, password: 'a-good-password', confirm: 'a-good-password' });
  assert.equal(good.status, 303);
  assert.equal([...app.state.users.values()][0].enabled, true);
  assert.equal([...app.state.users.values()][0].email_verified, false);
});

test('the set-password step only opens for a live student row', async t => {
  const app = environment(t);
  const code = app.codeFrom(await app.signupStudent());
  const refused = async (label, fields, from) => {
    const response = await app.setup(fields, from);
    assert.ok([403, 410].includes(response.status), label + ' ' + response.status);
    assert.equal(app.state.resetCalls, 0, label);
  };
  await refused('unknown code', { action: 'verified-begin', code: 'f'.repeat(64) });
  await refused('short code', { action: 'student-password', code: 'abc', password: 'a-good-password', confirm: 'a-good-password' });
  await refused('wrong origin', { action: 'student-password', code, password: 'a-good-password', confirm: 'a-good-password' }, 'https://evil.example');
  app.db.prepare('UPDATE signups SET expires_at = 1').run();
  await refused('expired row', { action: 'student-password', code, password: 'a-good-password', confirm: 'a-good-password' });
  app.db.prepare('UPDATE signups SET expires_at = ?').run(Date.now() + 100000);
  app.db.prepare('UPDATE signups SET student = 0').run();
  const notStudent = await app.setup({ action: 'student-password', code, password: 'a-good-password', confirm: 'a-good-password' });
  assert.equal(notStudent.status, 410, 'a row that is not a student row never reaches the student password step');
  assert.equal(app.state.resetCalls, 0);
  app.db.prepare('UPDATE signups SET student = 1, rauthy_id = NULL').run();
  await refused('no account yet', { action: 'student-password', code, password: 'a-good-password', confirm: 'a-good-password' });
});

test('with the flag off the student setup step and confirm pages are dark', async t => {
  const app = environment(t, RECOVERY);
  const { code } = await enroll(app);
  const off = { ...app.env, LHD_STUDENT_SIGNUP: undefined };
  delete off.LHD_STUDENT_SIGNUP;
  const response = await worker.fetch(new Request(issuer + '/signup/setup', { method: 'POST', headers: { Origin: issuer }, body: new URLSearchParams({ action: 'verified-begin', code }) }), off);
  assert.equal(response.status, 410);
  assert.equal((await worker.fetch(new Request(site + '/signup/confirm'), off)).status, 404);
  assert.equal((await worker.fetch(new Request(site + '/signup/confirm.js'), off)).status, 404);
  const confirmPost = await worker.fetch(new Request(site + '/signup/confirm', { method: 'POST', headers: { Origin: site }, body: new URLSearchParams({ code: app.confirmCode(), pow: POW }) }), off);
  assert.equal(confirmPost.status, 404);
  assert.equal([...app.state.users.values()][0].email_verified, false);
});

test('if the account cannot be disabled first, the password is not saved at all', async t => {
  const app = environment(t);
  const code = app.codeFrom(await app.signupStudent());
  app.state.failUserPut = true;
  const failed = await app.setup({ action: 'student-password', code, password: 'a-good-password', confirm: 'a-good-password' });
  assert.equal(failed.status, 503);
  assert.equal(app.state.resetCalls, 0, 'no reset call while the account could not be disabled');
  assert.equal(app.state.passwords, undefined);
  assert.equal(app.rows()[0].repair_at, null);
  assert.equal(app.mail.length, 0);
});

test('if turning the account back on fails, it stays DISABLED (never verified and usable); a retry finishes it, the mail waits', async t => {
  const app = environment(t);
  const code = app.codeFrom(await app.signupStudent());
  app.state.failAfterReset = true;
  const failed = await app.setup({ action: 'student-password', code, password: 'a-good-password', confirm: 'a-good-password' });
  assert.equal(failed.status, 503);
  assert.match(await failed.text(), /Account setup is temporarily unavailable/);
  const [row] = app.rows();
  assert.ok(row.repair_at, 'the unfinished repair is recorded');
  assert.equal(row.completed_at, null);
  assert.equal(app.mail.length, 0);
  const [stuck] = app.state.users.values();
  assert.equal(stuck.email_verified, true, 'Rauthy marked it verified');
  assert.equal(stuck.enabled, false, 'but nobody can sign in to it');
  app.state.failAfterReset = false;
  const retried = await app.setup({ action: 'verified-begin', code });
  assert.equal(retried.status, 200);
  assert.match(await retried.text(), /Account setup complete/);
  const [fixed] = app.state.users.values();
  assert.equal(fixed.email_verified, false);
  assert.equal(fixed.enabled, true);
  assert.equal(app.rows()[0].repair_at, null);
  assert.ok(app.rows()[0].completed_at);
  assert.equal(app.mail.length, 1);
  assert.equal(app.state.passwords, 1);
});

test('an account left disabled by an unfinished setup is turned on when the real owner uses Forgot password', async t => {
  const app = environment(t, { LHD_PASSWORD_RECOVERY: '1' });
  const code = app.codeFrom(await app.signupStudent());
  const weak = await app.setup({ action: 'student-password', code, password: 'short', confirm: 'short' });
  assert.equal(weak.status, 400);
  const [user] = app.state.users.values();
  assert.equal(user.enabled, false);
  const token = 'r'.repeat(64);
  app.state.resets.set(user.id, token);
  const begin = await app.setup({ action: 'reset-begin', user: user.id, token });
  const csrf = /name="csrf" value="([^"]+)"/.exec(await begin.text())[1];
  const cookie = begin.headers.getSetCookie()[0].split(';')[0];
  const done = await worker.fetch(new Request(issuer + '/signup/setup', { method: 'POST', headers: { Origin: issuer, 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ action: 'reset-password', user: user.id, token, csrf, password: 'owner-new-password', confirm: 'owner-new-password' }) }), app.env);
  assert.equal(done.status, 200);
  const after = app.state.users.get(user.id);
  assert.deepEqual([after.enabled, after.email_verified, after.user_expires], [true, true, undefined]);
});

test('a click on the confirm mail never verifies: the page only asks Rauthy for the reset email', async t => {
  const app = environment(t, RECOVERY);
  await enroll(app);
  const code = app.confirmCode();
  const [user] = app.state.users.values();
  const untouched = () => {
    const now = app.state.users.get(user.id);
    assert.deepEqual([now.email_verified, now.enabled, Boolean(now.user_expires), now.password], [false, true, true, 'a-good-password']);
    assert.equal(app.rows()[0].confirmed_at, null);
  };
  const putsBefore = app.state.events.filter(event => event === 'put-user').length;
  const page = await app.get('/signup/confirm?x=1#' + code);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<title>Confirm your recovery email \| Left Hand Dev<\/title>/);
  assert.match(html, /you will choose a new password\. It replaces the password you set when you signed up\./);
  assert.match(html, /Only continue if you created this account yourself\./);
  assert.match(html, /<button>Send the password reset email<\/button>/);
  assert.doesNotMatch(html, /name="password"/, 'the Worker never asks for a password here');
  assert.match(page.headers.get('Content-Security-Policy'), /connect-src 'self'/);
  assert.equal((await app.get('/signup/confirm.js')).status, 200);
  assert.equal((await app.get('/signup/confirm?code=' + code + '&pow=' + POW)).status, 200);
  assert.deepEqual(app.state.resetRequests, [], 'GET never reaches Rauthy');
  untouched();
  assert.equal((await app.post('/signup/confirm', { code, pow: POW }, site, 'https://evil.example')).status, 403);
  assert.deepEqual(app.state.resetRequests, []);

  // The button: Rauthy is asked for its ordinary reset email, and nothing else changes.
  const sent = await app.post('/signup/confirm', { code, pow: POW });
  assert.equal(sent.status, 200);
  assert.match(await sent.text(), /If this link is valid, we sent a password reset email to this address\. Open it and choose a new password\./);
  assert.deepEqual(app.state.resetRequests, [{ email: 'kid@example.com', pow: POW }]);
  assert.equal(app.state.events.filter(event => event === 'put-user').length, putsBefore, 'no account update');
  untouched();
  const noPow = await app.post('/signup/confirm', { code });
  assert.equal(noPow.status, 400);
  assert.equal(app.state.resetRequests.length, 1);
  untouched();

  // Only choosing the new password on the reset page confirms.
  const done = await app.recover(user.id, 'New-Password-9');
  assert.equal(done.status, 200);
  const after = app.state.users.get(user.id);
  assert.equal(after.email_verified, true);
  assert.equal(after.user_expires, undefined, 'the expiry is cleared at that moment');
  assert.equal(after.enabled, true);
  assert.deepEqual(after.roles, []);
  assert.equal(after.groups, undefined);
  assert.equal(after.password, 'New-Password-9');
  assert.notEqual(after.password, 'a-good-password', 'the password set at sign-up stops working');
  assert.ok(app.rows()[0].confirmed_at);
  const reused = await app.post('/signup/confirm', { code, pow: POW });
  assert.equal(reused.status, 410);
  assert.equal(app.state.resetRequests.length, 1, 'a finished link does nothing');
});

test('the confirm link works for student rows only, and every failure looks the same', async t => {
  const app = environment(t, RECOVERY);
  await enroll(app);
  const [user] = app.state.users.values();
  app.db.prepare("UPDATE signups SET rauthy_id = 'detachedrow1'").run(); // free the account id for the crafted rows below
  const refusal = await (await app.post('/signup/confirm', { code: 'e'.repeat(64), pow: POW })).text();
  assert.match(refusal, /Confirmation link unavailable/);
  const refuse = async (label, setup) => {
    const code = (label.charCodeAt(0).toString(16) + 'c'.repeat(64)).slice(0, 64);
    setup(code);
    const response = await app.post('/signup/confirm', { code, pow: POW });
    assert.equal(response.status, 410, label);
    assert.equal(await response.text(), refusal, label + ': same page as an unknown code');
    assert.deepEqual(app.state.resetRequests, [], label);
    app.db.prepare('DELETE FROM signups WHERE confirm_hash = ?').run(sha(code));
  };
  const insert = (code, extra) => app.db.prepare(`INSERT INTO signups (id, token_hash, name, recovery_email, expires_at, kind, source, return_path, student, confirm_hash, rauthy_id, completed_at)
    VALUES (?, ?, ?, ?, ?, 'personal', 'bookshelf', '/tutor', ?, ?, ?, ${Date.now()})`).run(
    'row-' + code.slice(0, 6), 'x' + code, 'kid@example.com', 'kid@example.com', extra.expires ?? Date.now() + 100000, extra.student ?? 1, sha(code), Object.hasOwn(extra, 'rauthy') ? extra.rauthy : user.id);
  await refuse('not a student row', code => insert(code, { student: 0 }));
  await refuse('expired row', code => insert(code, { expires: 1 }));
  await refuse('no account on the row', code => insert(code, { rauthy: null }));
  await refuse('already confirmed', code => { insert(code, {}); app.db.prepare('UPDATE signups SET confirmed_at = 5 WHERE confirm_hash = ?').run(sha(code)); });
  const ordinary = await app.post('/signup', { source: 'rashio', kind: 'personal', email: 'other@example.com', age13: '1' });
  assert.equal(ordinary.status, 200);
  const verificationCode = /verify#([a-f0-9]{64})/.exec(app.mail.at(-1).text)[1];
  const viaVerification = await app.post('/signup/confirm', { code: verificationCode, pow: POW });
  assert.equal(viaVerification.status, 410, 'an ordinary verification code is not a confirm code');
  assert.deepEqual(app.state.resetRequests, []);
  assert.equal((await app.post('/signup/confirm', { code: 'e'.repeat(64) })).status, 410, 'unknown code answers the same without a proof of work');
});

test('the confirm step needs the recovery path, and is rate limited', async t => {
  const off = environment(t);
  await enroll(off);
  const sent = await off.post('/signup/confirm', { code: off.confirmCode(), pow: POW });
  assert.equal(sent.status, 503);
  assert.deepEqual(off.state.resetRequests, []);
  const limited = environment(t, { ...RECOVERY, RECOVERY_LIMIT: { limit: async ({ key }) => ({ success: !key.startsWith('confirm:') }) } });
  await enroll(limited);
  const response = await limited.post('/signup/confirm', { code: limited.confirmCode(), pow: POW });
  assert.equal(response.status, 429);
  assert.deepEqual(limited.state.resetRequests, []);
  const down = environment(t, RECOVERY);
  await enroll(down);
  const original = globalThis.fetch;
  const failing = t.mock.method(globalThis, 'fetch', async (url, request) => url.endsWith('/users/request_reset') ? new Response(null, { status: 503 }) : original(url, request));
  assert.equal((await down.post('/signup/confirm', { code: down.confirmCode(), pow: POW })).status, 503);
  failing.mock.restore();
});

test('the real owner using Forgot password on an unconfirmed student account keeps it from expiring', async t => {
  const app = environment(t, { LHD_PASSWORD_RECOVERY: '1' });
  await enroll(app);
  const [user] = app.state.users.values();
  const token = 'r'.repeat(64);
  app.state.resets.set(user.id, token);
  const begin = await app.setup({ action: 'reset-begin', user: user.id, token });
  assert.equal(begin.status, 200);
  const csrf = /name="csrf" value="([^"]+)"/.exec(await begin.text())[1];
  const cookie = begin.headers.getSetCookie()[0].split(';')[0];
  const send = body => worker.fetch(new Request(issuer + '/signup/setup', { method: 'POST', headers: { Origin: issuer, 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) }), app.env);
  const done = await send({ action: 'reset-password', user: user.id, token, csrf, password: 'owner-new-password', confirm: 'owner-new-password' });
  assert.equal(done.status, 200);
  assert.equal(app.state.users.get(user.id).user_expires, undefined);
  assert.equal(app.state.users.get(user.id).email_verified, true);
  assert.ok(app.rows()[0].confirmed_at);
  // The old confirm link is then spent.
  assert.equal((await app.post('/signup/confirm', { code: app.confirmCode(), pow: POW })).status, 410);
});

test('recovery for an ordinary account makes no extra account calls and works before the migration', async t => {
  for (const migrate of [true, false]) {
    const app = environment(t, { LHD_PASSWORD_RECOVERY: '1', __migrate: migrate, LHD_STUDENT_SIGNUP: undefined });
    app.state.users.set('ordinaryone1', { id: 'ordinaryone1', email: 'o@example.com', roles: [], email_verified: false, enabled: true });
    const token = 'o'.repeat(64);
    app.state.resets.set('ordinaryone1', token);
    const begin = await app.setup({ action: 'reset-begin', user: 'ordinaryone1', token });
    const csrf = /name="csrf" value="([^"]+)"/.exec(await begin.text())[1];
    const cookie = begin.headers.getSetCookie()[0].split(';')[0];
    const done = await worker.fetch(new Request(issuer + '/signup/setup', { method: 'POST', headers: { Origin: issuer, 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ action: 'reset-password', user: 'ordinaryone1', token, csrf, password: 'owner-new-password', confirm: 'owner-new-password' }) }), app.env);
    assert.equal(done.status, 200);
    assert.deepEqual(app.state.events, ['reset-put']);
  }
});

test('after the expiry the address is free again: the old row is purged and a new sign-up works', async t => {
  const app = environment(t);
  await enroll(app);
  app.db.prepare('UPDATE signups SET expires_at = 1').run();
  app.state.users.clear();
  const again = await app.signupStudent();
  assert.equal(again.status, 303);
  assert.equal(app.rows().length, 1, 'the expired student row was purged');
  const ordinary = environment(t);
  await enroll(ordinary);
  ordinary.db.prepare('UPDATE signups SET expires_at = 1').run();
  ordinary.state.users.clear();
  const plain = await ordinary.post('/signup', { source: 'rashio', kind: 'personal', email: 'kid@example.com', age13: '1' });
  assert.match(await plain.text(), /Check your inbox/);
  assert.equal(ordinary.rows().length, 1);
});

test('the names are placeholders only when the account has none (the put-back and the Forgot-password completion)', async t => {
  const app = environment(t, RECOVERY);
  await enroll(app);
  const [user] = app.state.users.values();
  assert.equal(app.state.lastPut.given_name, 'Student');
  assert.equal(app.state.lastPut.family_name, 'Account');
  app.state.users.set(user.id, { ...user, given_name: 'Sam', family_name: 'Lee', groups: ['user'], roles: ['user'] });
  app.state.resets.set(user.id, 'n'.repeat(64));
  assert.equal((await app.recover(user.id, 'New-Password-9')).status, 200);
  const kept = app.state.users.get(user.id);
  assert.deepEqual([kept.given_name, kept.family_name, kept.groups, kept.roles, kept.email_verified], ['Sam', 'Lee', ['user'], ['user'], true]);
});

// ---- the ordinary flow must not notice the student mode --------------------------------------------------

const normalize = text => String(text)
  .replace(/[a-f0-9]{64}/g, '<hex64>').replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<uuid>')
  .replace(/csrf\d+/g, '<csrf>').replace(/cookie\d+/g, '<cookie>').replace(/tok\d+x+/g, '<token>').replace(/rauthyuser\d+/g, '<user>');
const NEW_COLUMNS = ['student', 'confirm_hash', 'confirmed_at', 'repair_at'];

async function record(response) {
  return { status: response.status, location: normalize(response.headers.get('Location')), setCookie: response.headers.getSetCookie().map(normalize),
    csp: response.headers.get('Content-Security-Policy'), cache: response.headers.get('Cache-Control'), type: response.headers.get('Content-Type'),
    body: normalize(await response.text()) };
}

// The whole ordinary journey through the real handler: form, verification mail, verify page, set-password page, password.
async function ordinaryJourney(app, params, { student }) {
  const steps = {};
  const query = new URLSearchParams({ ...params, ...(student ? { student: '1' } : {}) });
  steps.form = await record(await app.get('/signup/?' + query));
  steps.submit = await record(await app.post('/signup', { ...params, ...(student ? { student: '1' } : {}), email: 'someone@example.com', age13: '1' }));
  assert.equal(app.mail.length, 1, 'the ordinary flow sends exactly one verification mail');
  steps.mail = { ...app.mail[0], text: normalize(app.mail[0].text) };
  const code = /verify#([a-f0-9]{64})/.exec(app.mail[0].text)[1];
  steps.verifyPage = await record(await app.get('/signup/verify'));
  const verified = await app.post('/signup/verify', { code });
  steps.verified = await record(verified);
  steps.begin = await record(await app.setup({ action: 'verified-begin', code }));
  const begin = await app.setup({ action: 'verified-begin', code });
  const html = await begin.text();
  const field = name => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)[1];
  const cookie = begin.headers.getSetCookie()[0].split(';')[0];
  const done = await worker.fetch(new Request(issuer + '/signup/setup', { method: 'POST', headers: { Origin: issuer, Cookie: decodeURIComponent(cookie) },
    body: new URLSearchParams({ action: 'password', user: field('user'), token: field('token'), csrf: field('csrf'), password: 'a-good-password', confirm: 'a-good-password' }) }), app.env);
  steps.password = await record(done);
  steps.events = app.state.events.map(normalize);
  steps.created = app.state.created;
  steps.jmap = app.state.jmap;
  steps.rows = app.rows().map(row => {
    const copy = { ...row };
    for (const column of NEW_COLUMNS) {
      if (column in copy) { assert.equal(copy[column], column === 'student' ? 0 : null, column + ' stays at its default'); delete copy[column]; }
    }
    return Object.fromEntries(Object.entries(copy).map(([key, value]) => [key,
      /^(id|token_hash|rauthy_id)$/.test(key) ? '<id>' : /_at$/.test(key) ? (value === null ? null : '<time>') : value]));
  });
  return steps;
}

test('flag off: the ordinary flow is the same with or without the student field, before and after the migration', async t => {
  const params = { source: 'bookshelf', return: '/tutor', kind: 'personal' };
  const plain = await ordinaryJourney(environment(t, { LHD_STUDENT_SIGNUP: undefined, __migrate: false }), params, { student: false });
  const withField = await ordinaryJourney(environment(t, { LHD_STUDENT_SIGNUP: undefined, __migrate: false }), params, { student: true });
  assert.deepEqual(withField, plain);
  const zero = await ordinaryJourney(environment(t, { LHD_STUDENT_SIGNUP: '0', __migrate: false }), params, { student: true });
  assert.deepEqual(zero, plain);
  const migrated = await ordinaryJourney(environment(t, { LHD_STUDENT_SIGNUP: undefined }), params, { student: true });
  assert.deepEqual(migrated, plain);
  assert.equal(plain.password.status, 303);
  assert.equal(plain.created.length, 1);
  assert.deepEqual(plain.created[0], { email: 'someone@example.com', roles: [], language: 'en' }, 'the ordinary account body is exactly as before');
});

test('flag on, but not bookshelf + /tutor + personal: the ordinary flow is the same with or without the student field', async t => {
  const cases = [
    { source: 'rashio', return: '/tutor', kind: 'personal' },
    { source: 'officecraft', return: '/tutor', kind: 'personal' },
    { source: 'lefthandcloud', return: '/tutor', kind: 'personal' },
    { source: '', return: '/tutor', kind: 'personal' },
    { source: 'bookshelf', return: '/tutor?x=1', kind: 'personal' },
    { source: 'bookshelf', return: '/tutor/', kind: 'personal' },
    { source: 'bookshelf', return: '/tutorial', kind: 'personal' },
    { source: 'bookshelf', return: '/', kind: 'personal' },
    { source: 'bookshelf', kind: 'personal' },
  ];
  for (const params of cases) {
    const plain = await ordinaryJourney(environment(t), params, { student: false });
    const withField = await ordinaryJourney(environment(t), params, { student: true });
    assert.deepEqual(withField, plain, JSON.stringify(params));
    assert.equal(plain.created.length, 1);
    assert.equal(plain.created[0].user_expires, undefined);
  }
});

test('flag on, bookshelf + /tutor, but no student field: still the ordinary flow, same as with the flag off', async t => {
  const params = { source: 'bookshelf', return: '/tutor', kind: 'personal' };
  const off = await ordinaryJourney(environment(t, { LHD_STUDENT_SIGNUP: undefined }), params, { student: false });
  const on = await ordinaryJourney(environment(t), params, { student: false });
  assert.deepEqual(on, off);
});

test('flag on but the migration not applied yet: the ordinary flow still works exactly as with the flag off', async t => {
  const params = { source: 'bookshelf', return: '/tutor', kind: 'personal' };
  const off = await ordinaryJourney(environment(t, { LHD_STUDENT_SIGNUP: undefined, __migrate: false }), params, { student: false });
  const on = await ordinaryJourney(environment(t, { __migrate: false }), params, { student: false });
  assert.deepEqual(on, off);
  // A genuine student form with the flag on but no migration fails closed: nothing is created.
  const early = environment(t, { __migrate: false });
  const refused = await early.signupStudent();
  assert.equal(refused.status, 503);
  assert.equal(early.state.created.length, 0);
  assert.equal(early.mail.length, 0);
});
