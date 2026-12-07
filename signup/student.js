// Student sign-up mode: password first, recovery email confirmed later. Off unless LHD_STUDENT_SIGNUP=1.
//
// Order: details form -> the account is made at once (Rauthy's own setup mail is swallowed by the activation
// relay) -> the browser goes to the set-password page -> back to bookSHelf /tutor. The recovery email is NOT
// proven until a later "Confirm your recovery email" mail is used. Everything here is fenced to
// source=bookshelf, return=/tutor exactly, kind=personal, and rows with student=1 (migration 0005).
//
// Rauthy 0.37.2 sets email_verified=true when a set-password (reset-token) call completes. Here that token,
// its csrf value and cookie stay on the server, so the browser can't finish the reset on its own. The account is
// DISABLED before the reset call (Rauthy accepts the reset on a disabled account and leaves it disabled), and one
// update afterwards turns it back on with email_verified=false. So no sign-in can ever get a token that says
// "verified", and if the last update fails the account simply stays disabled. That is recorded (repair_at)
// and finished on the next visit.
import { activationToken, reserveActivation } from './activation-relay.js';
import { continuation } from './destination.js';
import { AddressUnavailable, assertRauthyAddressAvailable, rauthy } from './provision.js';
import { hex, readForm, sha256 } from './request.js';
import { escapeHtml, page } from './views.js';

const LIFETIME = 14 * 24 * 60 * 60 * 1000;
const PLACEHOLDER = { given_name: 'Student', family_name: 'Account' };
const setupPath = '/signup/setup';
const confirmPath = '/signup/confirm';
const hidden = (name, value) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;

export const studentEnabled = env => env.LHD_STUDENT_SIGNUP === '1';

// The one place that decides whether a sign-up form is a student sign-up.
export function studentRequested(env, fields, kind) {
  return studentEnabled(env) && kind === 'personal' && fields.get('student') === '1' &&
    fields.get('source') === 'bookshelf' && fields.get('return') === '/tutor';
}

class MismatchedAccount extends Error {}

const unavailableAccount = status => page('We couldn’t create the account',
  '<p>We couldn’t create the account. If you already have a LeftHandDev account, sign in or use <a href="/signup/forgot">Forgot password?</a>. Otherwise try again in a moment.</p>',
  status, true);

const setupUnavailable = (status = 410) => firstPartyPage('Setup link unavailable',
  '<p>This setup page has expired or was already used. If you already created your account, sign in or use <a href="/signup/forgot">Forgot password?</a>. Otherwise <a href="/signup">start again</a>.</p>', status);

const setupBusy = () => firstPartyPage('Account setup is temporarily unavailable',
  '<p>Your account is created. Reload this page in a moment to finish setting up.</p>', 503);

const setupDone = () => firstPartyPage('Account setup complete', '<p>Sign in to your LeftHandDev account.</p>');

function firstPartyPage(title, body, status = 200, returnOrigin = null) {
  const response = page(title, body, status);
  response.headers.set('Content-Security-Policy',
    `default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; font-src 'self'; form-action 'self'${returnOrigin ? ' ' + returnOrigin : ''}; base-uri 'none'; frame-ancestors 'none'`);
  return response;
}

// ---- sign-up -------------------------------------------------------------------------------------------

export async function startStudentSignup(env, fields, email) {
  // Everything that must exist before an account is made is checked first, so a refusal leaves nothing behind.
  if (!env.SETUP_ORIGIN || !URL.canParse(env.SETUP_ORIGIN) || new URL(env.SETUP_ORIGIN).protocol !== 'https:') {
    return unavailableAccount(503);
  }
  const code = hex(crypto.getRandomValues(new Uint8Array(32)));
  const id = crypto.randomUUID();
  const now = Date.now();
  await env.SIGNUPS.prepare('DELETE FROM signups WHERE verified_at IS NULL AND expires_at < ?').bind(now).run();
  const inserted = await env.SIGNUPS.prepare(`INSERT INTO signups
    (id, token_hash, name, recovery_email, expires_at, kind, source, return_path, student)
    SELECT ?, ?, ?, ?, ?, 'personal', 'bookshelf', '/tutor', 1 WHERE (SELECT count(*) FROM signups
      WHERE recovery_email = ? AND verified_at IS NULL) < 3`)
    .bind(id, await sha256(code), email, email, now + LIFETIME, email).run();
  if (!inserted.meta.changes) return page('Too many requests', '<p>Wait a while and <a href="/signup">try again</a>.</p>', 429);

  let stage = 'address check';
  try {
    await assertRauthyAddressAvailable(env, email);
    stage = 'activation reservation';
    await reserveActivation(env, { id }, email); // makes the relay swallow Rauthy's own setup mail
    stage = 'Rauthy account creation';
    const accountId = await createStudentAccount(env, email, Math.floor((now + LIFETIME) / 1000));
    stage = 'recording the account';
    await env.SIGNUPS.prepare('UPDATE signups SET rauthy_id = ? WHERE id = ?').bind(accountId, id).run();
  } catch (error) {
    const created = stage === 'recording the account';
    if (!created) await env.SIGNUPS.prepare('DELETE FROM signups WHERE id = ? AND rauthy_id IS NULL').bind(id).run();
    console.error('Student signup needs attention', id, stage, error instanceof AddressUnavailable ? 'address unavailable' : error?.name);
    return unavailableAccount(error instanceof AddressUnavailable ? 409 : 503);
  }
  return new Response(null, {
    status: 303,
    headers: { Location: env.SETUP_ORIGIN + setupPath + '#verified.' + code, 'Cache-Control': 'no-store' },
  });
}

async function createStudentAccount(env, address, expiresAtSeconds) {
  // No groups, no roles. The expiry is Rauthy's own `user_expires` (seconds since the epoch).
  const response = await rauthy(env, '/users', 'POST', { email: address, roles: [], language: 'en', user_expires: expiresAtSeconds });
  if (!response.ok) throw new Error('Rauthy account creation failed: ' + response.status);
  const user = await response.json();
  if (!user.id || user.email !== address) throw new Error('Unexpected Rauthy account response');
  return user.id;
}

// ---- Rauthy read-modify-write ---------------------------------------------------------------------------

// PUT /users/{id} wants the whole user (names, enabled, roles...). Read it, change only email_verified and the
// expiry, and write it back. Names an account does not have are filled with neutral placeholders.
async function rewriteUser(env, userId, { verified, clearExpiry, expectEmail, enabled }) {
  const found = await rauthy(env, '/users/' + encodeURIComponent(userId), 'GET');
  if (found.status === 404) throw new MismatchedAccount();
  if (!found.ok) throw new Error('Rauthy lookup failed: ' + found.status);
  const user = await found.json();
  if (user.id !== userId || (expectEmail && user.email !== expectEmail)) throw new MismatchedAccount();
  if (user.email_verified === verified && (enabled === undefined || user.enabled === enabled) && (!clearExpiry || !user.user_expires)) return;
  const body = {
    email: user.email,
    given_name: user.given_name || PLACEHOLDER.given_name,
    family_name: user.family_name || PLACEHOLDER.family_name,
    language: user.language || 'en',
    roles: Array.isArray(user.roles) ? user.roles : [],
    enabled: enabled ?? user.enabled !== false,
    email_verified: verified,
  };
  if (Array.isArray(user.groups)) body.groups = user.groups;
  if (user.user_values && typeof user.user_values === 'object') body.user_values = user.user_values;
  if (!clearExpiry && user.user_expires) body.user_expires = user.user_expires;
  const written = await rauthy(env, '/users/' + encodeURIComponent(userId), 'PUT', body);
  if (!written.ok) throw new Error('Rauthy account update failed: ' + written.status);
  const saved = await written.json().catch(() => null);
  if (saved && (saved.email_verified !== verified || (enabled !== undefined && saved.enabled !== enabled))) throw new Error('Rauthy did not keep the update');
}

async function withRetries(work, attempts = 3, pause = 150) {
  let failure;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, pause));
    try {
      return await work();
    } catch (error) {
      failure = error;
      if (error instanceof MismatchedAccount) break;
    }
  }
  throw failure;
}

// ---- set-password page -----------------------------------------------------------------------------------

function passwordPage(code, policy, returnOrigin, message = '') {
  const minimum = Number.isInteger(policy?.length_min) ? policy.length_min : null;
  return firstPartyPage('Set up your LeftHandDev account', `
${message ? `<p role="alert">${escapeHtml(message)}</p>` : ''}
<form method="post" action="${setupPath}" id="credentials">
${hidden('action', 'student-password')}${hidden('code', code)}
<label for="password">New password</label>
${minimum ? `<small>Use at least ${minimum} characters.</small>` : ''}
<input id="password" name="password" type="password" autocomplete="new-password" maxlength="256" required>
<label for="confirm">Confirm password</label>
<input id="confirm" name="confirm" type="password" autocomplete="new-password" maxlength="256" required>
<button>Set password</button>
</form>`, message ? 400 : 200, returnOrigin);
}

// The reset calls are Rauthy's public ones (a one-time token plus its cookie and csrf value), not the admin key.
function resetRequest(env, path, method, body, headers = {}) {
  return fetch(env.RAUTHY_URL + path, {
    method, redirect: 'manual', signal: AbortSignal.timeout(8000),
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function resetContext(env, signup) {
  const token = await activationToken(env, signup);
  if (!token) return null;
  const response = await resetRequest(env, '/users/' + encodeURIComponent(signup.rauthy_id) + '/reset/' + token, 'GET');
  if (response.status === 404 || response.status === 401 || response.status === 403 || response.status === 410) return null;
  if (!response.ok) throw new Error('Rauthy reset lookup failed: ' + response.status);
  const context = await response.json();
  const cookie = response.headers.getSetCookie().map(header => header.split(';', 1)[0]).find(pair => /rauthy-pwd-reset=/.test(pair));
  if (!cookie || !context.csrf_token) throw new Error('Rauthy reset context is incomplete');
  return { token, cookie, csrf: context.csrf_token, policy: context.password_policy };
}

async function setupPost(request, env, fields) {
  if (request.headers.get('Origin') !== env.SETUP_ORIGIN) return new Response('Use the LeftHandDev setup page.', { status: 403 });
  const code = fields.get('code') ?? '';
  const signup = await env.SIGNUPS.prepare(
    'SELECT * FROM signups WHERE token_hash = ? AND student = 1',
  ).bind(await sha256(code)).first().catch(() => null); // no student column yet (migration not applied): not ours
  if (!signup) return null; // not a student code: the ordinary handler answers
  if (!signup.rauthy_id || signup.expires_at < Date.now()) return setupUnavailable();
  if (signup.completed_at) return setupDone();
  const back = continuation(env, signup);
  const returnOrigin = new URL(back.url).origin;
  try {
    if (signup.repair_at) {
      await finishSetup(env, signup);
      return setupDone();
    }
    const context = await resetContext(env, signup);
    if (!context) return setupUnavailable();
    if (fields.get('action') === 'verified-begin') return passwordPage(code, context.policy, returnOrigin);

    const password = fields.get('password');
    if (typeof password !== 'string' || !password || password.length > 256 || password !== fields.get('confirm')) {
      return passwordPage(code, context.policy, returnOrigin, 'Enter matching passwords to continue.');
    }
    // Disabled first: from here until the final update nobody can sign in, so no token can say "verified".
    await withRetries(() => rewriteUser(env, signup.rauthy_id, { verified: false, enabled: false, clearExpiry: false, expectEmail: signup.recovery_email }));
    await env.SIGNUPS.prepare('UPDATE signups SET repair_at = ? WHERE id = ? AND completed_at IS NULL')
      .bind(Date.now(), signup.id).run().catch(() => {});
    const result = await resetRequest(env, '/users/' + encodeURIComponent(signup.rauthy_id) + '/reset', 'PUT',
      { magic_link_id: context.token, password }, { Cookie: context.cookie, 'x-pwd-csrf-token': context.csrf });
    if (!result.ok) {
      await env.SIGNUPS.prepare('UPDATE signups SET repair_at = NULL WHERE id = ? AND completed_at IS NULL').bind(signup.id).run().catch(() => {});
      if (result.status === 400 || result.status === 406) {
        return passwordPage(code, context.policy, returnOrigin, 'Choose a password that meets the account password requirements.');
      }
      return result.status >= 500 ? setupBusy() : setupUnavailable();
    }
    // The password is saved and Rauthy has just marked the email verified. Turn the account back on, unverified.
    await finishSetup(env, signup);
    return new Response(null, { status: 303, headers: { Location: back.url, 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('Student setup needs attention', signup.id, error?.message ?? error?.name);
    return setupBusy();
  }
}

async function finishSetup(env, signup) {
  await withRetries(() => rewriteUser(env, signup.rauthy_id, { verified: false, enabled: true, clearExpiry: false, expectEmail: signup.recovery_email }));
  const done = await env.SIGNUPS.prepare('UPDATE signups SET completed_at = ?, repair_at = NULL WHERE id = ? AND completed_at IS NULL')
    .bind(Date.now(), signup.id).run();
  if (done.meta.changes) await sendConfirmation(env, signup);
}

async function sendConfirmation(env, signup) {
  try {
    const code = hex(crypto.getRandomValues(new Uint8Array(32)));
    const stored = await env.SIGNUPS.prepare('UPDATE signups SET confirm_hash = ? WHERE id = ? AND confirm_hash IS NULL')
      .bind(await sha256(code), signup.id).run();
    if (!stored.meta.changes) return;
    await env.EMAIL.send({
      from: { email: 'auth@lefthanddev.com', name: 'LeftHandDev' },
      to: signup.recovery_email,
      subject: 'Confirm your recovery email',
      text: `Confirm the recovery email for your LeftHandDev account (${signup.recovery_email}):\n\n${env.SITE_ORIGIN}${confirmPath}#${code}\n\nConfirmation code: ${code}\n\nYou can already sign in; this only confirms that the address is yours. The link works for 14 days.\n\nIf you didn’t create this account, do not confirm it. Use “Forgot password?” instead: ${env.SITE_ORIGIN}/signup/forgot`,
    });
  } catch (error) {
    // Never blocks sign-in: the account simply stays unconfirmed and expires.
    console.error('Confirmation mail was not sent', signup.id, error?.name);
  }
}

// Called from the main handler before the ordinary setup handler. Returns null for anything that is not ours.
export async function handleStudentSetup(request, env) {
  if (!studentEnabled(env) || request.method !== 'POST' || new URL(request.url).pathname !== setupPath) return null;
  const fields = await readForm(request.clone(), 4096).catch(() => null);
  const action = fields?.get('action');
  if ((action !== 'verified-begin' && action !== 'student-password') || !/^[a-f0-9]{64}$/.test(fields.get('code') ?? '')) return null;
  try {
    return await setupPost(request, env, fields);
  } catch {
    return setupBusy();
  }
}

// ---- confirm the recovery email --------------------------------------------------------------------------

const confirmUnavailable = (status = 410) => page('Confirmation link unavailable',
  '<p>This link has expired or was already used. You can still sign in. If you didn’t create a LeftHandDev account, you can ignore it.</p>', status);

const confirmScript = `
const code = location.hash.slice(1);
if (/^[a-f0-9]{64}$/.test(code)) {
  document.getElementById('code').value = code;
  history.replaceState(null, '', location.pathname);
}
`;

const confirmPage = () => page('Confirm your recovery email', `
<p>Press the button to confirm this email address for your LeftHandDev account.</p>
<p>Only confirm if you created this account yourself. If you didn’t, don’t press it; use <a href="/signup/forgot">Forgot password?</a> instead.</p>
<form action="${confirmPath}" method="post">
<label for="code">Confirmation code</label>
<input id="code" name="code" required minlength="64" maxlength="64" pattern="[a-f0-9]{64}" spellcheck="false" autocapitalize="none" autocomplete="off">
<button>Confirm email</button></form>
<script src="${confirmPath}.js" defer></script>`);

async function confirmPost(env, request) {
  const fields = await readForm(request);
  const code = (fields?.get('code') ?? '').trim();
  if (!/^[a-f0-9]{64}$/.test(code)) return confirmUnavailable();
  const now = Date.now();
  const signup = await env.SIGNUPS.prepare(
    'SELECT * FROM signups WHERE confirm_hash = ? AND student = 1 AND confirmed_at IS NULL AND expires_at >= ?',
  ).bind(await sha256(code), now).first();
  if (!signup?.rauthy_id || !signup.completed_at) return confirmUnavailable();
  const claimed = await env.SIGNUPS.prepare(
    'UPDATE signups SET confirmed_at = ? WHERE id = ? AND student = 1 AND confirmed_at IS NULL AND expires_at >= ?',
  ).bind(now, signup.id, now).run();
  if (!claimed.meta.changes) return confirmUnavailable();
  try {
    await withRetries(() => rewriteUser(env, signup.rauthy_id, { verified: true, clearExpiry: true, expectEmail: signup.recovery_email }), 2);
  } catch (error) {
    await env.SIGNUPS.prepare('UPDATE signups SET confirmed_at = NULL WHERE id = ?').bind(signup.id).run();
    if (error instanceof MismatchedAccount) return confirmUnavailable();
    console.error('Confirmation needs attention', signup.id, error?.message ?? error?.name);
    return page('Confirmation is temporarily unavailable', '<p>We couldn’t confirm your email just now. Open the link again in a moment.</p>', 503);
  }
  return page('Email confirmed', '<p>Thanks. Your recovery email is confirmed and your account no longer expires.</p>');
}

export async function handleStudentConfirm(request, env, url) {
  if (!studentEnabled(env) || url.origin !== env.SITE_ORIGIN) return null;
  if (url.pathname === confirmPath + '.js' && request.method === 'GET') {
    return new Response(confirmScript, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } });
  }
  if (url.pathname !== confirmPath) return null;
  if (request.method === 'GET') return confirmPage(); // never changes anything: mail scanners open links
  if (request.method !== 'POST') return null;
  if (request.headers.get('Origin') !== url.origin) return new Response('This form must be submitted from LeftHandDev.', { status: 403 });
  try {
    return await confirmPost(env, request);
  } catch {
    return page('Confirmation is temporarily unavailable', '<p>We couldn’t confirm your email just now. Open the link again in a moment.</p>', 503);
  }
}

// ---- the real owner reclaims the address with "Forgot password" -----------------------------------------

// A reset link only reaches the real inbox, so finishing one proves the mailbox: clear the expiry on a student
// account that was never confirmed. Never throws and never changes the response; harmless when nothing matches.
export async function studentRecovered(env, userId) {
  let signup;
  try {
    signup = await env.SIGNUPS.prepare(
      'SELECT id, recovery_email FROM signups WHERE rauthy_id = ? AND student = 1 AND confirmed_at IS NULL',
    ).bind(userId).first();
    if (!signup) return;
    await env.SIGNUPS.prepare('UPDATE signups SET confirmed_at = ? WHERE id = ? AND confirmed_at IS NULL').bind(Date.now(), signup.id).run();
    await withRetries(() => rewriteUser(env, userId, { verified: true, enabled: true, clearExpiry: true, expectEmail: signup.recovery_email }));
  } catch (error) {
    if (signup) await env.SIGNUPS.prepare('UPDATE signups SET confirmed_at = NULL WHERE id = ?').bind(signup.id).run().catch(() => {});
    if (signup) console.error('Student recovery needs attention', signup.id, error?.message ?? error?.name);
  }
}
