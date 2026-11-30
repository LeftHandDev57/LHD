import { continuation } from './destination.js';
import { escapeHtml, page } from './views.js';

const emailLink = /^\/auth\/v1\/users\/([A-Za-z0-9]{8,64})\/reset\/([A-Za-z0-9]{64})$/;
const resetCookie = '__Host-lhd-signup-reset';
const setupPath = '/signup/setup';
// The reset cookie is encrypted by Rauthy. Preserve its cookie-octet encoding.
const cookiePair = /^(?:(?:__Host-|__Secure-)?rauthy-pwd-reset)=[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{1,600}$/;
const expired = () => page('Setup link unavailable', '<p>Use the most recent setup email to continue.</p>', 410);

async function findSignup(env, user) {
  if (!/^[A-Za-z0-9]{8,64}$/.test(user)) return null;
  const signup = await env.SIGNUPS.prepare(
    'SELECT id, source, return_path, completed_at, expires_at, recovery_email FROM signups WHERE rauthy_id = ?',
  ).bind(user).first();
  return !env.FIRST_PARTY_CANARY_EMAIL || signup?.recovery_email === env.FIRST_PARTY_CANARY_EMAIL ? signup : null;
}

const isPending = signup => signup && !signup.completed_at && signup.expires_at >= Date.now();

function upstreamCookie(request) {
  const prefix = resetCookie + '=';
  const stored = request.headers.get('Cookie')?.split(';').map(value => value.trim())
    .find(value => value.startsWith(prefix))?.slice(prefix.length);
  if (!stored) return '';
  try {
    const decoded = decodeURIComponent(stored);
    return cookiePair.test(decoded) ? decoded : '';
  } catch {
    return '';
  }
}

function setCookie(value, seconds) {
  return resetCookie + '=' + encodeURIComponent(value) + '; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + seconds;
}

function firstPartyPage(title, body, status = 200, returnOrigin = null) {
  const response = page(title, body, status);
  response.headers.set('Content-Security-Policy',
    `default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; font-src 'self'; form-action 'self'${returnOrigin ? ' ' + returnOrigin : ''}; base-uri 'none'; frame-ancestors 'none'`);
  return response;
}

const hidden = (name, value) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
const setupLanding = () => firstPartyPage('Verify your email', `
<p>Continue to finish setting up your LeftHandDev account.</p>
<form method="post" action="${setupPath}">
${hidden('action', 'begin')}${hidden('user', '')}${hidden('token', '')}
<button id="continue" disabled>Continue</button>
</form><script src="/signup/setup.js" defer></script>`);

function credentialsPage(data, returnOrigin, message = '') {
  const minimum = Number.isInteger(data.policy?.length_min) ? data.policy.length_min : null;
  return firstPartyPage('Set up your LeftHandDev account', `
${message ? `<p role="alert">${escapeHtml(message)}</p>` : ''}
<form method="post" action="${setupPath}" id="credentials">
${hidden('action', 'password')}${hidden('user', data.user)}${hidden('token', data.token)}${hidden('csrf', data.csrf)}
<label for="password">New password</label>
${minimum ? `<small>Use at least ${minimum} characters.</small>` : ''}
<input id="password" name="password" type="password" autocomplete="new-password" maxlength="256" required>
<label for="confirm">Confirm password</label>
<input id="confirm" name="confirm" type="password" autocomplete="new-password" maxlength="256" required>
<button>Set password</button>
</form>
<button id="passkey" type="button" hidden>Set up a passkey</button>
<p id="passkey-status" role="status"></p>
<script src="/signup/setup.js" defer></script>`, message ? 400 : 200, returnOrigin);
}

const script = `
const parts = location.hash.slice(1).split('.');
const next = document.getElementById('continue');
if (next && /^[A-Za-z0-9]{8,64}$/.test(parts[0]) && /^[A-Za-z0-9]{64}$/.test(parts[1]) && parts.length === 2) {
  next.form.elements.user.value = parts[0];
  next.form.elements.token.value = parts[1];
  history.replaceState(null, '', location.pathname);
  next.disabled = false;
}
const passkey = document.getElementById('passkey');
if (passkey && typeof window.PublicKeyCredential?.parseCreationOptionsFromJSON === 'function') {
  passkey.hidden = false;
  passkey.addEventListener('click', async () => {
    const status = document.getElementById('passkey-status');
    const form = document.getElementById('credentials');
    const proof = Object.fromEntries(['user', 'token', 'csrf'].map(name => [name, form.elements[name].value]));
    const request = (action, data) => fetch(location.pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...proof, action, data }),
    });
    passkey.disabled = true;
    try {
      const start = await request('passkey-start');
      if (!start.ok) throw new Error();
      const { publicKey } = await start.json();
      const credential = await navigator.credentials.create({
        publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(publicKey),
      });
      const finish = await request('passkey-finish', credential.toJSON());
      if (!finish.ok) throw new Error();
      location.assign((await finish.json()).url);
    } catch {
      status.textContent = 'Passkey setup did not finish. Try again or set a password.';
      passkey.disabled = false;
    }
  });
}
`;

async function fields(request) {
  const type = request.headers.get('Content-Type') ?? '';
  const isJson = type.startsWith('application/json');
  if (!isJson && !type.startsWith('application/x-www-form-urlencoded')) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let value = '';
  let length = 0;
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    length += chunk.length;
    if (length > 32 * 1024) {
      await reader.cancel();
      return null;
    }
    value += decoder.decode(chunk, { stream: true });
  }
  value += decoder.decode();
  return isJson ? JSON.parse(value) : Object.fromEntries(new URLSearchParams(value));
}

function authRequest(env, path, request, method = 'GET', body, csrf) {
  const headers = { Accept: 'application/json' };
  const cookie = upstreamCookie(request);
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['x-pwd-csrf-token'] = csrf;
  if (body) headers['Content-Type'] = 'application/json';
  return fetch(env.RAUTHY_URL + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  });
}

async function setupPost(request, env) {
  if (request.headers.get('Origin') !== env.SETUP_ORIGIN) return new Response('Use the LeftHandDev setup page.', { status: 403 });
  const data = await fields(request);
  if (!data || !/^[A-Za-z0-9]{64}$/.test(data.token)) return expired();
  const signup = await findSignup(env, data.user);
  if (!signup && data.action === 'begin' && env.SIGNUP_NATIVE_FALLBACK === '1' &&
      /^[A-Za-z0-9]{8,64}$/.test(data.user)) {
    const original = '/auth/v1/users/' + data.user + '/reset/' + data.token +
      '?type=new_user&lhd_legacy=1';
    return new Response(null, {
      status: 303, headers: { Location: original, 'Cache-Control': 'no-store' },
    });
  }
  if (!isPending(signup)) return expired();
  const path = '/users/' + data.user;
  const back = continuation(env, signup);
  const returnOrigin = new URL(back.url).origin;

  if (data.action === 'begin') {
    const response = await authRequest(env, path + '/reset/' + data.token, request);
    if (!response.ok) return response.status >= 500 ? temporaryFailure() : expired();
    const context = await response.json();
    const cookie = response.headers.getSetCookie()
      .map(header => header.split(';', 1)[0]).find(pair => cookiePair.test(pair));
    if (!cookie || !context.csrf_token) return temporaryFailure();
    const form = credentialsPage({ ...data, csrf: context.csrf_token, policy: context.password_policy }, returnOrigin);
    form.headers.append('Set-Cookie', setCookie(cookie, 20 * 60));
    return form;
  }

  if (!upstreamCookie(request) || typeof data.csrf !== 'string' || !data.csrf || data.csrf.length > 128) return expired();
  const proof = { magic_link_id: data.token };
  let result;
  if (data.action === 'password') {
    if (typeof data.password !== 'string' || !data.password || data.password.length > 256 || data.password !== data.confirm) {
      return credentialsPage(data, returnOrigin, 'Enter matching passwords to continue.');
    }
    result = await authRequest(env, path + '/reset', request, 'PUT', { ...proof, password: data.password }, data.csrf);
    if (result.status === 400 || result.status === 406) return credentialsPage(data, returnOrigin, 'Choose a password that meets the account password requirements.');
  } else if (data.action === 'passkey-start') {
    result = await authRequest(env, path + '/webauthn/register/start', request, 'POST',
      { ...proof, passkey_name: 'LeftHandDev passkey' }, data.csrf);
    if (result.ok) return Response.json(await result.json(), { headers: { 'Cache-Control': 'no-store' } });
  } else if (data.action === 'passkey-finish' && typeof data.data === 'object' && data.data) {
    result = await authRequest(env, path + '/webauthn/register/finish', request, 'POST',
      { ...proof, passkey_name: 'LeftHandDev passkey', data: data.data }, data.csrf);
  } else {
    return new Response('Unsupported setup action.', { status: 400 });
  }
  if (!result.ok) return result.status >= 500 ? temporaryFailure() : expired();
  await env.SIGNUPS.prepare('UPDATE signups SET completed_at = ? WHERE id = ? AND completed_at IS NULL')
    .bind(Date.now(), signup.id).run();
  const completed = data.action === 'passkey-finish'
    ? Response.json({ url: back.url }, { headers: { 'Cache-Control': 'no-store' } })
    : new Response(null, { status: 303, headers: { Location: back.url, 'Cache-Control': 'no-store' } });
  completed.headers.append('Set-Cookie', setCookie('', 0));
  return completed;
}

function temporaryFailure() {
  return firstPartyPage('Account setup is temporarily unavailable', '<p>Reopen your setup email to try again.</p>', 503);
}

export async function handleSetup(request, env) {
  const url = new URL(request.url);
  try {
    if (request.method === 'GET') {
      if (url.pathname === '/signup/setup.js') return new Response(script, {
        headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'X-Content-Type-Options': 'nosniff' },
      });
      if (url.pathname === setupPath) return setupLanding();
      const link = emailLink.exec(url.pathname);
      if (link && url.searchParams.get('type') === 'new_user') {
        const signup = await findSignup(env, link[1]);
        if (!signup) return null;
        if (!isPending(signup)) return expired();
        return new Response(null, {
          status: 303, headers: { Location: setupPath + '#' + link[1] + '.' + link[2], 'Cache-Control': 'no-store' },
        });
      }
    }
    if (request.method === 'POST' && url.pathname === setupPath) return await setupPost(request, env);
    return null;
  } catch {
    return temporaryFailure();
  }
}
