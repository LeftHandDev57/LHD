import { page } from './views.js';
import { accountRoutes, accountScript, accountView, signedOutView } from './account.js';

// Branded sign-in and account pages for every LeftHandDev app. They run on the login origin
// (SETUP_ORIGIN) so Rauthy's __Host- cookies and WebAuthn RP origin stay valid, and they replace
// Rauthy's own screens. The browser never sees a Rauthy screen; this Worker relays an allow-list
// of Rauthy calls on the same origin. Off unless LHD_BRANDED_LOGIN=1.
//
// With LHD_RAUTHY_PASSTHROUGH=1 (and RAUTHY_UPSTREAM set) the Worker also fronts the whole login
// origin: every other request is forwarded to Rauthy, and browser page visits to Rauthy's own
// screens are redirected to the branded ones. Rauthy's admin pages stay reachable by path.

const authorizePath = '/auth/v1/oidc/authorize';
const logoutPath = '/auth/v1/oidc/logout';
const signinRoutes = [
  ['POST', /^\/auth\/v1\/pow$/],
  ['POST', /^\/auth\/v1\/oidc\/authorize$/],
  ['POST', /^\/auth\/v1\/users\/webauthn_(start|finish)$/],
];
const relayRoutes = [...signinRoutes, ...accountRoutes];
const adminNavigation = ['/auth/v1/admin', '/auth/v1/_app/', '/auth/v1/static/', '/auth/v1/oidc/callback', '/auth/v1/.well-known/', '/auth/v1/oidc/certs'];
const bodyLimit = 16 * 1024;
const authorizeParams = ['client_id', 'redirect_uri', 'state', 'nonce', 'scope', 'code_challenge', 'code_challenge_method'];

export const brandedLoginEnabled = env => env.LHD_BRANDED_LOGIN === '1' && URL.canParse(env.SETUP_ORIGIN ?? '');

const upstream = (env, path, search = '') => {
  const base = env.RAUTHY_UPSTREAM || new URL(env.RAUTHY_URL).origin;
  return new URL(base).origin + path + search;
};

const script = `
const form = document.querySelector('#signin');
const status = document.querySelector('#signin-status');
const button = form.querySelector('button');
const encoder = new TextEncoder();
const query = new URLSearchParams(location.search);
const base = {
  client_id: query.get('client_id'),
  redirect_uri: query.get('redirect_uri'),
  state: query.get('state') ?? '',
  nonce: query.get('nonce') ?? '',
  scopes: (query.get('scope') || 'openid').split(' ').filter(Boolean),
  code_challenge: query.get('code_challenge') ?? '',
  code_challenge_method: query.get('code_challenge_method') ?? 'S256',
};
const failed = new Error();
const json = (path, body) => fetch(path, {
  method: 'POST', credentials: 'same-origin', redirect: 'manual',
  headers: {'Content-Type': 'application/json', 'X-CSRF-Token': form.dataset.csrf}, body: JSON.stringify(body),
});

async function solve(challenge) {
  const difficulty = Number(challenge.split(':')[1]);
  if (!/^1:\\d{2}:\\d+:/.test(challenge) || difficulty < 10 || difficulty > 22) throw failed;
  const until = Date.now() + 25000;
  const bytes = Math.floor(difficulty / 8);
  const bits = difficulty % 8;
  for (let counter = 0; Date.now() < until; counter += 64) {
    const batch = Array.from({length: 64}, (_, i) => challenge + (counter + i));
    const digests = await Promise.all(batch.map(value => crypto.subtle.digest('SHA-256', encoder.encode(value))));
    const match = digests.findIndex(digest => {
      const data = new Uint8Array(digest);
      return data.slice(0, bytes).every(byte => byte === 0) && (bits === 0 || data[bytes] >> (8 - bits) === 0);
    });
    if (match >= 0) return batch[match];
  }
  throw failed;
}

const fromBase64Url = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const toBase64Url = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');

function proceed(location) {
  const target = new URL(location, window.location.href);
  if (!['https:', 'http:'].includes(target.protocol)) throw failed;
  // Rauthy's built-in account client ends on its own callback screen. The session is already
  // signed in at this point, so go to the branded account page instead.
  if (base.state === 'account' && target.origin === window.location.origin && target.pathname === '/auth/v1/oidc/callback') {
    return window.location.assign('/account');
  }
  window.location.assign(target.href);
}

async function passkey(code) {
  const start = await json('/auth/v1/users/webauthn_start', {purpose: {Login: code}});
  if (!start.ok) throw failed;
  const {code: challengeCode, rcr} = await start.json();
  const options = rcr.publicKey;
  const credential = await navigator.credentials.get({publicKey: {
    ...options,
    challenge: fromBase64Url(options.challenge),
    allowCredentials: (options.allowCredentials ?? []).map(item => ({...item, id: fromBase64Url(item.id)})),
  }});
  const finish = await json('/auth/v1/users/webauthn_finish', {code: challengeCode, data: {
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
  if (finish.status !== 202) throw failed;
  proceed(finish.headers.get('location') || (await finish.json()).loc);
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  button.disabled = true;
  status.textContent = 'Signing in…';
  try {
    if (!base.client_id || !base.redirect_uri) throw failed;
    const challenge = await fetch('/auth/v1/pow', {method: 'POST', credentials: 'same-origin'});
    if (!challenge.ok) throw failed;
    const pow = await solve(await challenge.text());
    const result = await json('/auth/v1/oidc/authorize', {
      ...base, pow, email: form.elements.email.value.trim(), password: form.elements.password.value,
    });
    if (result.status === 202) return proceed(result.headers.get('location'));
    if (result.status === 200) {
      status.textContent = 'Confirm with your passkey…';
      return await passkey((await result.json()).code);
    }
    throw failed;
  } catch {
    status.textContent = 'That email or password didn’t work. Check them and try again.';
    form.elements.password.value = '';
    form.elements.password.focus();
    button.disabled = false;
  }
});
`;

const response = (body, status = 200, type = 'text/plain; charset=utf-8', headers = {}) =>
  new Response(body, { status, headers: { 'Cache-Control': 'no-store', 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', ...headers } });

function view(csrf) {
  const result = page('Sign in', `
<p>Use your LeftHandDev account. One sign-in works across every app.</p>
<form id="signin" method="post" action="javascript:void(0)" data-csrf="${csrf}">
<label for="email">Email address</label>
<input id="email" name="email" type="email" autocomplete="username webauthn" maxlength="254" required autofocus>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" maxlength="256" required>
<button>Sign in</button></form>
<p id="signin-status" role="status" aria-live="polite"></p>
<p><a href="/signup/forgot">Forgot password?</a></p>
<noscript>Enable JavaScript to sign in.</noscript>
<script src="/signin/app.js" defer></script>`, 200, '<nav aria-label="Account"><a href="/signup/">Create an account</a></nav>');
  const csp = result.headers.get('Content-Security-Policy');
  result.headers.set('Content-Security-Policy', csp + "; connect-src 'self'");
  return result;
}

const unavailable = () => page('Sign in is unavailable', '<p>Try again in a moment.</p>', 503);

function relayHeaders(source) {
  const headers = new Headers({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  const type = source.headers.get('Content-Type');
  if (type) headers.set('Content-Type', type);
  const location = source.headers.get('Location');
  if (location) headers.set('Location', location);
  for (const cookie of source.headers.getSetCookie()) headers.append('Set-Cookie', cookie);
  return headers;
}

async function readLimited(request) {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let body = '';
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return body + decoder.decode();
    length += value.length;
    if (length > bodyLimit) {
      await reader.cancel();
      return null;
    }
    body += decoder.decode(value, { stream: true });
  }
}

export const brandedAccountUrl = env => env.SETUP_ORIGIN + '/account';

const passthroughEnabled = env => env.LHD_RAUTHY_PASSTHROUGH === '1' && URL.canParse(env.RAUTHY_UPSTREAM ?? '');

const isNavigation = request => request.method === 'GET' &&
  (request.headers.get('Sec-Fetch-Mode') === 'navigate' ||
    (!request.headers.get('Sec-Fetch-Mode') && (request.headers.get('Accept') ?? '').includes('text/html')));

const redirect = (location, status = 302) => new Response(null, { status, headers: { Location: location, 'Cache-Control': 'no-store' } });

const logoutScript = `
const button = document.querySelector('#signout');
const status = document.querySelector('#signout-status');
button.addEventListener('click', async () => {
  button.disabled = true;
  try {
    const token = await (await fetch('/auth/v1/oidc/sessioninfo/xsrf', {credentials: 'same-origin'})).json();
    const result = await fetch('/auth/v1/oidc/logout' + location.search, {
      method: 'POST', credentials: 'same-origin', redirect: 'manual',
      headers: {'X-CSRF-Token': token.csrf_token ?? '', 'Content-Type': 'application/x-www-form-urlencoded'},
    });
    const next = result.headers.get('location');
    const target = next ? new URL(next, location.href) : null;
    location.replace(target && ['https:', 'http:'].includes(target.protocol) ? target.href : '/signin/signed-out');
  } catch {
    status.textContent = 'You couldn’t be signed out. Try again.';
    button.disabled = false;
  }
});
`;

function logoutView() {
  const result = page('Sign out?', `
<p>You’ll be signed out of LeftHandDev on this device.</p>
<button id="signout" type="button">Sign out</button>
<p id="signout-status" role="status"></p>
<p><a href="/account">Cancel</a></p>
<script src="/signin/logout.js" defer></script>`, 200, '<nav aria-label="Account"><a href="/">LeftHandDev home</a></nav>');
  result.headers.set('Content-Security-Policy', result.headers.get('Content-Security-Policy') + "; connect-src 'self'");
  return result;
}

async function passThrough(request, env, url) {
  const { pathname } = url;
  if (pathname.startsWith('/auth/v1/') && isNavigation(request) &&
      !adminNavigation.some(prefix => pathname.startsWith(prefix)) &&
      // Emailed reset links still open Rauthy's own page: its reset call needs a browser-only CSRF check.
      !/^\/auth\/v1\/users\/[A-Za-z0-9]+\/reset\//.test(pathname)) {
    return redirect(pathname === '/auth/v1/users/register' ? '/signup/' : '/account');
  }
  // The timeout covers waiting for Rauthy's response, not streaming a large body to the browser.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const target = new URL(pathname + url.search, new URL(env.RAUTHY_UPSTREAM).origin);
    const out = await fetch(new Request(target, request), { redirect: 'manual', signal: controller.signal });
    return new Response(out.body, { status: out.status, headers: out.headers });
  } catch {
    return page('Sign in is unavailable', '<p>Try again in a moment.</p>', 503);
  } finally {
    clearTimeout(timer);
  }
}

export async function handleSignin(request, env, url) {
  if (!brandedLoginEnabled(env) || url.origin !== env.SETUP_ORIGIN) return null;
  const { pathname } = url;
  if (request.method === 'GET' && pathname === '/signin/app.js') {
    return response(script, 200, 'text/javascript; charset=utf-8');
  }
  if (request.method === 'GET' && pathname === '/signin/logout.js') {
    return response(logoutScript, 200, 'text/javascript; charset=utf-8');
  }
  if (request.method === 'GET' && pathname === '/account') return accountView();
  if (request.method === 'GET' && pathname === '/account/app.js') {
    return response(accountScript, 200, 'text/javascript; charset=utf-8');
  }
  if (request.method === 'GET' && pathname === '/signin/signed-out') return signedOutView();
  if (request.method === 'GET' && pathname === logoutPath && isNavigation(request)) return logoutView();
  if (request.method === 'GET' && pathname === authorizePath) {
    // A browser arrives here from an app. Rauthy must still see the visit so it sets the session
    // cookies the later calls need, but the page the user gets is ours.
    if (!authorizeParams.slice(0, 2).every(name => url.searchParams.get(name))) return unavailable();
    try {
      const visit = await fetch(upstream(env, pathname, url.search), {
        redirect: 'manual', signal: AbortSignal.timeout(8000),
        headers: { Cookie: request.headers.get('Cookie') ?? '', 'User-Agent': request.headers.get('User-Agent') ?? '' },
      });
      if (visit.status !== 200) return page('This app can’t sign you in', '<p>Go back to the app and try again.</p>', 400);
      // Rauthy embeds the CSRF token for this session in its own page. Our page sends it back.
      const csrf = (await visit.text()).match(/<template id="tpl_csrf_token">([A-Za-z0-9_-]{16,128})<\/template>/)?.[1];
      if (!csrf) return unavailable();
      const result = view(csrf);
      for (const cookie of visit.headers.getSetCookie()) result.headers.append('Set-Cookie', cookie);
      return result;
    } catch {
      return unavailable();
    }
  }
  if (relayRoutes.some(([method, pattern]) => method === request.method && pattern.test(pathname))) {
    const writes = request.method !== 'GET';
    if (writes && request.headers.get('Origin') !== url.origin) return response('Use the LeftHandDev sign-in page.', 403);
    const body = writes ? await readLimited(request) : '';
    if (body === null) return response('Request too large.', 413);
    const csrf = request.headers.get('X-CSRF-Token');
    if (csrf !== null && !/^[A-Za-z0-9_-]{16,128}$/.test(csrf)) return response('Invalid request.', 400);
    const contentType = (request.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
    if (contentType && !['application/json', 'application/x-www-form-urlencoded'].includes(contentType)) return response('Invalid request.', 415);
    try {
      const relay = await fetch(upstream(env, pathname, pathname === logoutPath ? url.search : ''), {
        method: request.method, redirect: 'manual', signal: AbortSignal.timeout(10000),
        headers: {
          Cookie: request.headers.get('Cookie') ?? '',
          ...(writes ? { Origin: url.origin } : {}),
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
          ...(contentType ? { 'Content-Type': contentType } : {}),
          'User-Agent': request.headers.get('User-Agent') ?? '',
        },
        ...(body ? { body } : {}),
      });
      // A browser cannot read a redirect's Location from a script, so report it as a plain 202.
      const status = relay.status >= 300 && relay.status < 400 ? 202 : relay.status;
      return new Response(relay.body, { status, headers: relayHeaders(relay) });
    } catch {
      return response('Sign-in is temporarily unavailable.', 503);
    }
  }
  // The Worker's own signup and recovery pages live under /signup. Everything else on this origin
  // belongs to Rauthy and the proxy in front of it.
  const owned = pathname === '/signup' || pathname.startsWith('/signup/');
  if (!owned && passthroughEnabled(env)) return passThrough(request, env, url);
  return null;
}
