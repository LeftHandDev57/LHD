import { activationToken } from './activation-relay.js';
import { continuation, myOpenStemOrigin } from './destination.js';
import { recoveryEnabled } from './recovery.js';
import { sha256 } from './request.js';
import { studentRecovered } from './student.js';
import { completeTeacherSignup, isTeacherSignup, teacherSignin, teacherSignupEnabled } from './teacher-signup.js';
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
    'SELECT * FROM signups WHERE rauthy_id = ?',
  ).bind(user).first();
  return !env.FIRST_PARTY_CANARY_EMAIL || signup?.recovery_email === env.FIRST_PARTY_CANARY_EMAIL ? signup : null;
}

async function verifiedSignup(env, code) {
  if (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code)) return null;
  const hash = await sha256(code);
  return env.SIGNUPS.prepare(
    'SELECT * FROM signups ' +
    'WHERE token_hash = ? AND one_email = 1 AND verified_at IS NOT NULL AND rauthy_id IS NOT NULL',
  ).bind(hash).first();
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

function firstPartyPage(title, body, status = 200, returnOrigin = null, look = '') {
  const response = page(title, body, status, false, { look });
  response.headers.set('Content-Security-Policy',
    `default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; font-src 'self'; form-action 'self'${returnOrigin ? ' ' + returnOrigin : ''}; base-uri 'none'; frame-ancestors 'none'`);
  return response;
}

const hidden = (name, value) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
const setupLanding = env => firstPartyPage('Verify your email', `
<p>Continue to finish setting up your LeftHandDev account.</p>
<form method="post" action="${setupPath}">
${hidden('action', 'begin')}${hidden('user', '')}${hidden('token', '')}${hidden('code', '')}
<button id="continue" disabled>Continue</button>
</form><script src="/signup/setup.js" defer></script>`, 200, teacherSignupEnabled(env) ? myOpenStemOrigin : null);
const recoveryLanding = () => firstPartyPage('Reset your password', `
<form method="post" action="${setupPath}">
${hidden('action', 'reset-begin')}${hidden('user', '')}${hidden('token', '')}
<button id="continue" disabled>Continue to password reset</button>
</form><script src="/signup/setup.js" defer></script>`);
const expiredRecovery = () => firstPartyPage('Reset link unavailable',
  '<p>Use the most recent password reset email or <a href="/signup/forgot">request a new link</a>.</p>', 410);

function credentialsPage(data, returnOrigin, message = '', look = '') {
  const minimum = Number.isInteger(data.policy?.length_min) ? data.policy.length_min : null;
  const reset = data.action === 'reset-password';
  return firstPartyPage(reset ? 'Choose a new password' : 'Set up your LeftHandDev account', `
${message ? `<p role="alert">${escapeHtml(message)}</p>` : ''}
<form method="post" action="${setupPath}" id="credentials">
${hidden('action', reset ? 'reset-password' : 'password')}${hidden('user', data.user)}${hidden('token', data.token)}${hidden('csrf', data.csrf)}
${data.teacherCode ? hidden('teacher_code', data.teacherCode) : ''}
<label for="password">New password</label>
${minimum ? `<small>Use at least ${minimum} characters.</small>` : ''}
<input id="password" name="password" type="password" autocomplete="new-password" maxlength="256" required>
<label for="confirm">Confirm password</label>
<input id="confirm" name="confirm" type="password" autocomplete="new-password" maxlength="256" required>
<button>${reset ? 'Save new password' : 'Set password'}</button>
</form>
${reset ? '' : '<button id="passkey" type="button" hidden>Set up a passkey</button>'}
<p id="passkey-status" role="status"></p>
<script src="/signup/setup.js" defer></script>`, message ? 400 : 200, returnOrigin, look);
}

const script = `
const parts = location.hash.slice(1).split('.');
const next = document.getElementById('continue');
if (next && parts.length === 2 && parts[0] === 'verified' && /^[a-f0-9]{64}$/.test(parts[1])) {
  next.form.elements.namedItem('action').value = 'verified-begin';
  next.form.elements.code.value = parts[1];
  history.replaceState(null, '', location.pathname);
  next.form.requestSubmit();
}
if (next && /^[A-Za-z0-9]{8,64}$/.test(parts[0]) && /^[A-Za-z0-9]{64}$/.test(parts[1]) && parts.length === 2) {
  next.form.elements.user.value = parts[0];
  next.form.elements.token.value = parts[1];
  history.replaceState(null, '', location.pathname);
  next.disabled = false;
}
if (next && parts.length === 3 && parts[0] === 'reset' && /^[A-Za-z0-9]{8,64}$/.test(parts[1]) && /^[A-Za-z0-9]{64}$/.test(parts[2])) {
  next.form.elements.namedItem('action').value = 'reset-begin';
  next.form.elements.user.value = parts[1];
  next.form.elements.token.value = parts[2];
  history.replaceState(null, '', location.pathname);
  next.disabled = false;
}
const resetForm = document.getElementById('credentials');
if (resetForm?.elements.namedItem('action').value === 'reset-password') {
  resetForm.addEventListener('submit', async event => {
    event.preventDefault();
    const note = document.getElementById('passkey-status');
    const button = resetForm.querySelector('button');
    const proof = Object.fromEntries(['user','token','csrf'].map(key => [key,resetForm.elements[key].value]));
    const send = (action, data) => fetch(location.pathname, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({...proof, action, ...data}),
    });
    const password = resetForm.elements.password.value;
    const confirm = resetForm.elements.confirm.value;
    if (!password || password !== confirm) {
      note.textContent = 'Enter matching passwords to continue.';
      return;
    }
    button.disabled = true;
    try {
      let result = await send('reset-password', {password, confirm});
      if (result.status === 409) {
        note.textContent = 'Confirm your identity with your existing passkey.';
        const start = await send('reset-mfa-start');
        if (!start.ok) throw new Error();
        const {rcr, code} = await start.json();
        const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(rcr.publicKey);
        const credential = await navigator.credentials.get({publicKey});
        const {id, rawId, type, response, clientExtensionResults} = credential.toJSON();
        const data = {id, rawId, type, response, extensions: clientExtensionResults};
        const finish = await send('reset-mfa-finish', {code, data});
        if (!finish.ok) throw new Error();
        const {code: mfa_code} = await finish.json();
        if (!/^[A-Za-z0-9]{48}$/.test(mfa_code)) throw new Error();
        result = await send('reset-password', {password, confirm, mfa_code});
      }
      if (result.status === 400) {
        note.textContent = 'Choose a password that meets the requirements.';
        return;
      }
      if (!result.ok) throw new Error();
      location.assign('/signup/setup?reset=complete');
    } catch {
      note.textContent = 'Password reset did not finish. Try again or request a new reset link.';
    } finally {
      button.disabled = false;
    }
  });
}
const passkey = document.getElementById('passkey');
if (passkey && typeof window.PublicKeyCredential?.parseCreationOptionsFromJSON === 'function') {
  passkey.hidden = false;
  passkey.addEventListener('click', async () => {
    const status = document.getElementById('passkey-status');
    const form = document.getElementById('credentials');
    const proof = Object.fromEntries(['user', 'token', 'csrf'].map(name => [name, form.elements[name].value]));
    if (form.elements.teacher_code) proof.teacher_code = form.elements.teacher_code.value;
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

async function recoveryPost(request, env, data) {
  if (!recoveryEnabled(env) ||
      typeof data.user !== 'string' || !/^[A-Za-z0-9]{8,64}$/.test(data.user) ||
      typeof data.token !== 'string' || !/^[A-Za-z0-9]{64}$/.test(data.token)) return expiredRecovery();
  const path = '/users/' + data.user;
  if (data.action === 'reset-begin') {
    const res = await authRequest(env, path + '/reset/' + data.token, request);
    if (!res.ok) return res.status >= 500 ? temporaryFailure() : expiredRecovery();
    const context = await res.json();
    const cookie = res.headers.getSetCookie().map(header => header.split(';', 1)[0]).find(pair => cookiePair.test(pair));
    if (!cookie || !context.csrf_token) return temporaryFailure();
    const result = credentialsPage({...data, action: 'reset-password', csrf: context.csrf_token, policy: context.password_policy});
    result.headers.append('Set-Cookie', setCookie(cookie, 20 * 60));
    return result;
  }
  const json = (body, status = 200) => Response.json(body, {status, headers: {'Cache-Control': 'no-store'}});
  if (!upstreamCookie(request) || typeof data.csrf !== 'string' || !data.csrf || data.csrf.length > 128) {
    return json({}, 403);
  }
  if (data.action === 'reset-mfa-start' || data.action === 'reset-mfa-finish') {
    const starting = data.action === 'reset-mfa-start';
    const result = await authRequest(env, starting ? path + '/webauthn/auth/start' : '/users/webauthn_finish',
      request, 'POST', starting ? {purpose: 'PasswordReset'} : {code: data.code, data: data.data}, data.csrf);
    return result.ok ? json(await result.json()) : json({}, 409);
  }
  if (data.action !== 'reset-password' || typeof data.password !== 'string' || !data.password ||
      data.password.length > 256 || data.confirm !== data.password) return json({}, 400);
  const body = {magic_link_id: data.token, password: data.password};
  if (typeof data.mfa_code === 'string' && /^[A-Za-z0-9]{48}$/.test(data.mfa_code)) body.mfa_code = data.mfa_code;
  const result = await authRequest(env, path + '/reset', request, 'PUT', body, data.csrf);
  if (!result.ok) {
    const error = await result.json().catch(() => ({}));
    if (!body.mfa_code && result.status === 400 && error.message === 'MFA code is missing') return json({}, 409);
    return json({}, result.status === 400 || result.status === 406 ? 400 : 403);
  }
  await studentRecovered(env, data.user);
  const completed = json({});
  completed.headers.append('Set-Cookie', setCookie('', 0));
  return completed;
}

async function setupPost(request, env) {
  if (request.headers.get('Origin') !== env.SETUP_ORIGIN) return new Response('Use the LeftHandDev setup page.', { status: 403 });
  const data = await fields(request);
  if (!data) return expired();
  if (typeof data.action === 'string' && data.action.startsWith('reset-')) return recoveryPost(request, env, data);
  let signup;
  let teacherCode;
  if (data.action === 'verified-begin') {
    signup = await verifiedSignup(env, data.code);
    if (isTeacherSignup(signup)) {
      teacherCode = data.code;
      if (signup.completed_at && signup.expires_at >= Date.now()) {
        return teacherCompletion(env, signup, teacherCode);
      }
    }
    if (!isPending(signup)) return expired();
    let token;
    for (let attempt = 0; attempt < 4 && !token; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 450));
      token = await activationToken(env, signup);
    }
    if (!token) return firstPartyPage('Your email is verified',       `<p>We’re preparing your account.</p><form method="post" action="${setupPath}">${hidden('action', 'verified-begin')}${hidden('code', data.code)}<button>Try again</button></form>`, 503);
    data.user = signup.rauthy_id;
    data.token = token;
    data.action = 'begin';
  } else {
    if (typeof data.token !== 'string' || !/^[A-Za-z0-9]{64}$/.test(data.token)) return expired();
    signup = await findSignup(env, data.user);
    if (isTeacherSignup(signup)) {
      const authorized = await verifiedSignup(env, data.teacher_code);
      if (authorized?.id !== signup.id) return expired();
      teacherCode = data.teacher_code;
    }
  }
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
  const look = signup.source === 'bookshelf' ? 'bookshelf' : '';
  // Keep the email proof available if account setup succeeds and sending the request needs a retry.
  data.teacherCode = teacherCode;

  if (data.action === 'begin') {
    const response = await authRequest(env, path + '/reset/' + data.token, request);
    if (!response.ok) return response.status >= 500 ? temporaryFailure() : expired();
    const context = await response.json();
    const cookie = response.headers.getSetCookie()
      .map(header => header.split(';', 1)[0]).find(pair => cookiePair.test(pair));
    if (!cookie || !context.csrf_token) return temporaryFailure();
    const form = credentialsPage({ ...data, csrf: context.csrf_token, policy: context.password_policy }, returnOrigin, '', look);
    form.headers.append('Set-Cookie', setCookie(cookie, 20 * 60));
    return form;
  }

  if (!upstreamCookie(request) || typeof data.csrf !== 'string' || !data.csrf || data.csrf.length > 128) return expired();
  const proof = { magic_link_id: data.token };
  let result;
  if (data.action === 'password') {
    if (typeof data.password !== 'string' || !data.password || data.password.length > 256 || data.password !== data.confirm) {
      return credentialsPage(data, returnOrigin, 'Enter matching passwords to continue.', look);
    }
    result = await authRequest(env, path + '/reset', request, 'PUT', { ...proof, password: data.password }, data.csrf);
    if (result.status === 400 || result.status === 406) return credentialsPage(data, returnOrigin, 'Choose a password that meets the account password requirements.', look);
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
  const completed = teacherCode ? await teacherCompletion(env, signup, teacherCode, data.action === 'passkey-finish') : data.action === 'passkey-finish'
    ? Response.json({ url: back.url }, { headers: { 'Cache-Control': 'no-store' } })
    : new Response(null, { status: 303, headers: { Location: back.url, 'Cache-Control': 'no-store' } });
  completed.headers.append('Set-Cookie', setCookie('', 0));
  return completed;
}

async function teacherCompletion(env, signup, code, passkey = false) {
  let url;
  try {
    url = await completeTeacherSignup(env, signup);
  } catch (error) {
    console.warn('MyOpenSTEM teacher signup handoff failed', error?.name);
    if (passkey) {
      url = setupPath + '#verified.' + code;
    } else {
      return firstPartyPage('Your LeftHandDev account is ready', `
<p>We couldn’t send your teacher request to MyOpenSTEM. You can retry here or <a href="${teacherSignin}">sign in to request access</a>.</p>
<form method="post" action="${setupPath}">${hidden('action', 'verified-begin')}${hidden('code', code)}<button>Retry teacher request</button></form>`, 503, myOpenStemOrigin);
    }
  }
  return passkey ? Response.json({ url }, { headers: { 'Cache-Control': 'no-store' } }) :
    new Response(null, { status: 303, headers: { Location: url, 'Cache-Control': 'no-store' } });
}

function temporaryFailure() {
  return firstPartyPage('Account setup is temporarily unavailable', '<p>Reopen the latest email from LeftHandDev to try again.</p>', 503);
}

export async function handleSetup(request, env) {
  const url = new URL(request.url);
  try {
    if (request.method === 'GET') {
      if (url.pathname === '/signup/setup.js') return new Response(script, {
        headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'X-Content-Type-Options': 'nosniff' },
      });
      if (url.pathname === setupPath) {
        if (recoveryEnabled(env) && url.searchParams.get('reset') === 'complete') {
          return firstPartyPage('Password updated', '<p>You can now sign in using your new password.</p><p><a href="/auth/v1/account">Sign in to LeftHandDev</a></p>');
        }
        if (recoveryEnabled(env) && url.searchParams.get('reset') === '1') return recoveryLanding();
        return setupLanding(env);
      }
      const link = emailLink.exec(url.pathname);
      if (link && url.searchParams.get('type') === 'password_reset' && recoveryEnabled(env) &&
          !request.headers.get('Accept')?.includes('application/json')) {
        return new Response(null, {
          status: 303, headers: { Location: setupPath + '?reset=1#reset.' + link[1] + '.' + link[2], 'Cache-Control': 'no-store' },
        });
      }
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
