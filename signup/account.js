import { APPS, STATUS_TEXT } from './apps.js';
import { brandName, escapeHtml, page } from './views.js';

const SITE = 'https://lefthanddev.com';
export const MAIL_URL = APPS.find(app => app.id === 'mail').url;
const usesLhd = app => app.signIn === 'lefthanddev' || app.signIn === 'both';
const appItem = app => {
  const note = app.status === 'live' ? (app.signIn === 'both' ? 'or its own password, for now' : '') : STATUS_TEXT[app.status];
  return `<li><a href="${escapeHtml(usesLhd(app) ? app.signInUrl : app.url)}">${brandName(app.name)}</a>${note ? `<span>${escapeHtml(note)}</span>` : ''}</li>`;
};

// The person's apps, from the shared list in apps.js. Rendered on the server so the page needs
// no extra request and no new path on the login host.
export function appsSection(apps = APPS) {
  const lhd = apps.filter(usesLhd);
  const own = apps.filter(app => !usesLhd(app));
  return `<h2>Your apps</h2>
<p>Your LeftHandDev account signs you in to:</p>
<ul class="apps" aria-label="Apps that use your LeftHandDev account">${lhd.map(appItem).join('')}</ul>
${own.length ? `<p>These still use their own sign-in, for now:</p>
<ul class="apps" aria-label="Apps with their own sign-in">${own.map(appItem).join('')}</ul>` : ''}
<p><a href="${SITE}/apps">See every app</a></p>`;
}

// Branded account page: profile, password, passkeys and sign out. It runs on the login origin
// and uses the session cookie the branded sign-in already established, so there is no token
// exchange. Every call goes from the browser straight to Rauthy on the same origin.

export const accountScript = `
const $ = selector => document.querySelector(selector);
const encoder = new TextEncoder();
const failed = new Error();
let csrf = '';
let userId = '';
let user = null;
let hasPasskeys = false;

const call = async (method, path, body, type) => {
  const response = await fetch('/auth/v1' + path, {
    method, credentials: 'same-origin', redirect: 'manual',
    headers: {...(csrf ? {'X-CSRF-Token': csrf} : {}), ...(type ? {'Content-Type': type} : body === undefined ? {} : {'Content-Type': 'application/json'})},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
  return response;
};
const message = async (response, fallback) => {
  try { return (await response.json()).message || fallback; } catch { return fallback; }
};
const fromBase64Url = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const toBase64Url = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/[+]/g, '-').replace(/[/]/g, '_').replace(/=+$/, '');
const say = (selector, text, bad) => { const node = $(selector); node.textContent = text; node.dataset.state = bad ? 'error' : 'ok'; };

async function startSignIn() {
  const random = size => toBase64Url(crypto.getRandomValues(new Uint8Array(size)));
  const challenge = toBase64Url(await crypto.subtle.digest('SHA-256', encoder.encode(random(32))));
  const query = new URLSearchParams({
    client_id: 'rauthy', redirect_uri: location.origin + '/auth/v1/oidc/callback', response_type: 'code',
    scope: 'openid profile email', state: 'account', nonce: random(16),
    code_challenge: challenge, code_challenge_method: 'S256',
  });
  location.replace('/auth/v1/oidc/authorize?' + query);
}

async function load() {
  const info = await fetch('/auth/v1/oidc/sessioninfo', {credentials: 'same-origin'});
  if (info.status === 401) return startSignIn();
  if (!info.ok) throw failed;
  userId = (await info.json()).user_id;
  const [xsrf, profile] = await Promise.all([call('GET', '/oidc/sessioninfo/xsrf'), call('GET', '/users/' + userId)]);
  if (!xsrf.ok || !profile.ok) throw failed;
  csrf = (await xsrf.json()).csrf_token;
  user = await profile.json();
  $('#email').textContent = user.email;
  showMail(user.email);
  $('#given_name').value = user.given_name ?? '';
  $('#family_name').value = user.family_name ?? '';
  const policy = await call('GET', '/password_policy');
  if (policy.ok) {
    const rules = await policy.json();
    $('#policy').textContent = 'Use ' + rules.length_min + ' to ' + rules.length_max + ' characters.';
    $('#new-password').minLength = rules.length_min;
    $('#new-password').maxLength = rules.length_max;
  }
  await listPasskeys();
  $('#loading').hidden = true;
  $('#account').hidden = false;
}

// A @lefthanddev.com account address forwards to the recovery inbox, or is a mailbox for invited
// accounts. Either way mail sent to it reaches the person, so the wording is true for both.
function showMail(email) {
  const branded = /@lefthanddev\\.com$/i.test(email);
  $('#mail-branded').hidden = !branded;
  $('#mail-personal').hidden = branded;
  for (const node of document.querySelectorAll('.mail-address')) node.textContent = email;
}

async function listPasskeys() {
  const response = await call('GET', '/users/' + userId + '/webauthn');
  if (!response.ok) throw failed;
  const keys = await response.json();
  const list = $('#passkeys');
  list.replaceChildren();
  hasPasskeys = keys.length > 0;
  $('#no-passkeys').hidden = hasPasskeys;
  $('#password-confirm').hidden = hasPasskeys;
  $('#passkey-confirm-note').hidden = !hasPasskeys;
  for (const key of keys) {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = key.name;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'quiet';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', 'Remove passkey ' + key.name);
    remove.addEventListener('click', () => removePasskey(key.name));
    item.append(label, remove);
    list.append(item);
  }
}

// Rauthy asks for the password until the account has a passkey, and for a passkey check after.
async function passkeyCheck() {
  const start = await call('POST', '/users/webauthn_start', {purpose: 'MfaModToken'});
  if (!start.ok) throw new Error('The passkey check didn’t work.');
  const {code, rcr} = await start.json();
  const options = rcr.publicKey;
  const credential = await navigator.credentials.get({publicKey: {
    ...options,
    challenge: fromBase64Url(options.challenge),
    allowCredentials: (options.allowCredentials ?? []).map(item => ({...item, id: fromBase64Url(item.id)})),
  }});
  const finish = await call('POST', '/users/webauthn_finish', {code, data: {
    id: credential.id,
    rawId: toBase64Url(credential.rawId),
    response: {
      authenticatorData: toBase64Url(credential.response.authenticatorData),
      clientDataJSON: toBase64Url(credential.response.clientDataJSON),
      signature: toBase64Url(credential.response.signature),
      ...(credential.response.userHandle ? {userHandle: toBase64Url(credential.response.userHandle)} : {}),
    },
    extensions: credential.getClientExtensionResults(),
    type: credential.type,
  }});
  if (!finish.ok) throw new Error('The passkey check didn’t work.');
  return (await finish.json()).code;
}

async function moderationToken() {
  let secret;
  if (hasPasskeys) {
    secret = {mfa_code: await passkeyCheck()};
  } else {
    const password = $('#confirm-password').value;
    if (!password) { $('#confirm-password').focus(); throw new Error('Enter your password to continue.'); }
    secret = {password};
  }
  const response = await call('POST', '/users/' + userId + '/mfa_token', secret);
  if (!response.ok) throw new Error(hasPasskeys ? 'The passkey check didn’t work.' : 'That password didn’t work.');
  return (await response.json()).id;
}

async function removePasskey(name) {
  try {
    const token = await moderationToken();
    const response = await call('DELETE', '/users/' + userId + '/webauthn/delete/' + encodeURIComponent(name), {mfa_mod_token_id: token});
    if (!response.ok) throw new Error('That passkey couldn’t be removed.');
    say('#passkey-status', 'Passkey removed.');
    await listPasskeys();
  } catch (error) { say('#passkey-status', error.message || 'That passkey couldn’t be removed.', true); }
}

$('#profile').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const response = await call('PUT', '/users/' + userId + '/self', {
      email: user.email, given_name: $('#given_name').value.trim(), family_name: $('#family_name').value.trim(), user_values: user.user_values ?? {},
    });
    if (!response.ok) throw failed;
    user = await response.json();
    say('#profile-status', 'Saved.');
  } catch { say('#profile-status', 'Your name couldn’t be saved. Try again.', true); }
});

$('#password').addEventListener('submit', async event => {
  event.preventDefault();
  if ($('#new-password').value !== $('#repeat-password').value) return say('#password-status', 'The new passwords don’t match.', true);
  try {
    const response = await call('PUT', '/users/' + userId + '/self', {
      password_current: $('#current-password').value, password_new: $('#new-password').value,
    });
    if (response.status === 401 || response.status === 403) return say('#password-status', 'Your current password didn’t work.', true);
    if (!response.ok) return say('#password-status', await message(response, 'The password couldn’t be changed.'), true);
    event.target.reset();
    say('#password-status', 'Password changed.');
  } catch { say('#password-status', 'The password couldn’t be changed. Try again.', true); }
});

$('#add-passkey').addEventListener('submit', async event => {
  event.preventDefault();
  const name = $('#passkey-name').value.trim();
  try {
    const token = await moderationToken();
    const start = await call('POST', '/users/' + userId + '/webauthn/register/start', {passkey_name: name, mfa_mod_token_id: token, allow_rk: $('#passkey-discoverable').checked});
    if (!start.ok) throw new Error(await message(start, 'That passkey couldn’t be added.'));
    const options = (await start.json()).publicKey;
    const credential = await navigator.credentials.create({publicKey: {
      ...options,
      challenge: fromBase64Url(options.challenge),
      user: {...options.user, id: fromBase64Url(options.user.id)},
      excludeCredentials: (options.excludeCredentials ?? []).map(item => ({...item, id: fromBase64Url(item.id)})),
    }});
    const finish = await call('POST', '/users/' + userId + '/webauthn/register/finish', {passkey_name: name, data: {
      id: credential.id,
      rawId: toBase64Url(credential.rawId),
      response: {attestationObject: toBase64Url(credential.response.attestationObject), clientDataJSON: toBase64Url(credential.response.clientDataJSON)},
      extensions: credential.getClientExtensionResults(),
      type: credential.type,
    }});
    if (!finish.ok) throw new Error('That passkey couldn’t be added.');
    event.target.reset();
    say('#passkey-status', 'Passkey added.');
    await listPasskeys();
  } catch (error) { say('#passkey-status', error.message || 'That passkey couldn’t be added.', true); }
});

$('#signout').addEventListener('click', async () => {
  try { await call('POST', '/oidc/logout', undefined, 'application/x-www-form-urlencoded'); } catch {}
  location.replace('/signin/signed-out');
});

load().catch(() => {
  $('#loading').textContent = 'Your account couldn’t be loaded. Refresh to try again.';
});
`;

export function accountView() {
  const result = page('Your account', `
<p id="loading" role="status">Loading your account…</p>
<div id="account" hidden>
<p>Signed in as <strong id="email"></strong>.</p>
${appsSection()}
<h2>Mail</h2>
<div id="mail-branded" hidden>
<p>Your LeftHandDev address is <strong class="mail-address"></strong>. Mail sent to it reaches you: it forwards to your recovery inbox, or arrives in your LeftHandDev mailbox if you have one.</p>
<p><a href="${escapeHtml(MAIL_URL)}">Open LeftHandDev Mail</a> (invited accounts)</p>
</div>
<p id="mail-personal" hidden>You sign in with <strong class="mail-address"></strong>. Your account has no @lefthanddev.com address.</p>
<h2>Name</h2>
<form id="profile">
<label for="given_name">First name</label>
<input id="given_name" maxlength="64" autocomplete="given-name">
<label for="family_name">Last name</label>
<input id="family_name" maxlength="64" autocomplete="family-name">
<button>Save name</button></form>
<p id="profile-status" role="status"></p>
<h2>Password</h2>
<form id="password">
<label for="current-password">Current password</label>
<input id="current-password" type="password" autocomplete="current-password" required maxlength="256">
<label for="new-password">New password</label>
<input id="new-password" type="password" autocomplete="new-password" required>
<small id="policy"></small>
<label for="repeat-password">Repeat new password</label>
<input id="repeat-password" type="password" autocomplete="new-password" required>
<button>Change password</button></form>
<p id="password-status" role="status"></p>
<h2>Passkeys</h2>
<p>A passkey lets you sign in without typing a password. Once you have one, signing in with your password asks for it too.</p>
<div id="password-confirm">
<p>To add your first passkey, confirm your password.</p>
<label for="confirm-password">Your password</label>
<input id="confirm-password" type="password" autocomplete="current-password" maxlength="256"></div>
<p id="passkey-confirm-note" hidden>To add or remove a passkey, you’ll confirm with one you already have.</p>
<p id="no-passkeys">You haven’t added a passkey.</p>
<ul id="passkeys"></ul>
<form id="add-passkey">
<label for="passkey-name">Passkey name</label>
<input id="passkey-name" required maxlength="40" pattern="[A-Za-z0-9 _.\\-]{1,40}" placeholder="Laptop">
<label class="check" for="passkey-discoverable"><input id="passkey-discoverable" type="checkbox" checked>
<span>Let this passkey sign me in on its own, with no email or password. A security key keeps a limited number of these.</span></label>
<button>Add a passkey</button></form>
<p id="passkey-status" role="status"></p>
<h2>Sign out</h2>
<button id="signout" type="button">Sign out of LeftHandDev</button>
</div>
<p><small><a href="${SITE}/privacy">Privacy</a> &middot; <a href="${SITE}/terms">Terms</a></small></p>
<noscript>Enable JavaScript to manage your account.</noscript>
<script src="/account/app.js" defer></script>`, 200, `<nav aria-label="Account"><a href="${SITE}/apps">Apps</a><a href="${SITE}/">LeftHandDev home</a></nav>`);
  const csp = result.headers.get('Content-Security-Policy');
  result.headers.set('Content-Security-Policy', csp + "; connect-src 'self'");
  return result;
}

export const signedOutView = () => page('You’re signed out', '<p>You’ve been signed out of LeftHandDev.</p><p><a href="/">Back to LeftHandDev</a></p>');
