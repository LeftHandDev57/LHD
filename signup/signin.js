import { page } from './views.js';
import { accountScript, accountView, signedOutView } from './account.js';

// Branded sign-in, account and sign-out pages for every LeftHandDev app. They are served on the
// login origin (SETUP_ORIGIN) so Rauthy's __Host- cookies and WebAuthn RP origin stay valid, and
// they replace Rauthy's own screens.
//
// The proxy in front of Rauthy sends only page visits (requests that ask for text/html) and these
// static files to this Worker. Every call the pages make to Rauthy goes straight from the user's
// browser to Rauthy, so Rauthy sees the real client address and this Worker never handles a
// password, a session cookie or a token. Off unless LHD_BRANDED_LOGIN=1.

const authorizePath = '/auth/v1/oidc/authorize';
const logoutPath = '/auth/v1/oidc/logout';
// Rauthy's own pages that a signed-in person would otherwise land on.
const rawPages = new Set(['/auth/v1', '/auth/v1/', '/auth/v1/account', '/auth/v1/account/']);
// The proxy forwards these under this prefix because the Worker is routed on the site origin.
const proxyPrefix = '/signup/_activation';

export const brandedLoginEnabled = env => env.LHD_BRANDED_LOGIN === '1' && URL.canParse(env.SETUP_ORIGIN ?? '');

const script = `
const form = document.querySelector('#signin');
const status = document.querySelector('#signin-status');
const button = form.querySelector('button');
const passkeyButton = document.querySelector('#passkey');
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
const timedOut = new Error();
const slow = 'That took too long. Try again, or use your password.';
let csrf = '';

// Give up on a step that never answers. A password manager's passkey prompt can close without a
// reply and a request can hang; either would leave this page busy for good with nothing said.
async function within(ms, work) {
  const control = new AbortController();
  let timer;
  try {
    return await Promise.race([
      work(control.signal),
      new Promise((resolve, reject) => { timer = setTimeout(() => { control.abort(); reject(timedOut); }, ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const json = (path, body) => within(30000, signal => fetch(path, {
  method: 'POST', credentials: 'same-origin', redirect: 'manual', signal,
  headers: {'Content-Type': 'application/json', 'X-CSRF-Token': csrf}, body: JSON.stringify(body),
}));

// Rauthy starts the session and hands out its CSRF token when the authorize address is visited.
// Ask for it as a script (not a page visit) so the request reaches Rauthy and not this page.
async function start() {
  const visit = await within(30000, signal => fetch(location.pathname + location.search, {credentials: 'same-origin', headers: {Accept: '*/*'}, signal}));
  if (!visit.ok) throw failed;
  csrf = (await visit.text()).match(/<template id="tpl_csrf_token">([\\w-]{16,128})<\\/template>/)?.[1] ?? '';
  if (!csrf) throw failed;
}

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

// purpose is {Login: code} after an email (and password) was accepted, or 'Discover' to let the
// person pick any passkey they have for this site, with no email typed (a password manager such as
// Bitwarden, the phone or a security key answers).
async function passkey(purpose) {
  const begin = await json('/auth/v1/users/webauthn_start', {purpose});
  if (!begin.ok) throw failed;
  const {code: challengeCode, rcr} = await begin.json();
  const options = rcr.publicKey;
  // Wait as long as Rauthy allows for the person to answer, plus a little, then stop and say so.
  const credential = await within(Math.min(Number(options.timeout) || 60000, 180000) + 5000, signal => navigator.credentials.get({
    signal,
    publicKey: {
      ...options,
      challenge: fromBase64Url(options.challenge),
      allowCredentials: (options.allowCredentials ?? []).map(item => ({...item, id: fromBase64Url(item.id)})),
    },
  }));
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
  const answer = await finish.json().catch(() => ({}));
  const to = finish.headers.get('location') || answer.loc;
  if (to) return proceed(to);
  // A passkey that was found without an email comes back as a token to finish the sign-in with.
  if (answer.resident_key_token) {
    const result = await authorize({resident_key_token: answer.resident_key_token});
    if (result.status === 202) return proceed(result.headers.get('location'));
  }
  throw failed;
}

async function authorize(extra) {
  const challenge = await within(30000, signal => fetch('/auth/v1/pow', {method: 'POST', credentials: 'same-origin', signal}));
  if (!challenge.ok) throw failed;
  const pow = await solve(await challenge.text());
  return json('/auth/v1/oidc/authorize', {...base, pow, ...extra});
}

const ready = (async () => {
  if (!base.client_id || !base.redirect_uri) throw failed;
  await start();
})().then(() => { button.disabled = false; passkeyButton.disabled = false; status.textContent = ''; }, () => {
  status.textContent = 'This app can’t sign you in right now. Go back to the app and try again.';
  throw failed;
});
ready.catch(() => {});

const busy = (on, message = '') => {
  button.disabled = on;
  passkeyButton.disabled = on;
  status.textContent = message;
};

// The email, and the password if one was typed. With no password Rauthy answers with a passkey
// request for an account that has one, and asks for a password for one that does not.
form.addEventListener('submit', async event => {
  event.preventDefault();
  const email = form.elements.email.value.trim();
  const password = form.elements.password.value;
  busy(true, 'Signing in…');
  try {
    await ready;
    const result = await authorize({email, ...(password ? {password} : {})});
    if (result.status === 202) return proceed(result.headers.get('location'));
    if (result.status === 200) {
      const answer = await result.json();
      if (answer.active_otps) {
        busy(false, 'This account asks for a code sent by email, which this page can’t take yet.');
        return;
      }
      status.textContent = 'Confirm with your passkey…';
      return await passkey({Login: answer.code});
    }
    if (result.status === 401 && !password) {
      busy(false, 'Enter your password, or use a passkey.');
      form.elements.password.focus();
      return;
    }
    if (result.status === 429) {
      busy(false, 'Too many tries. Wait a moment, then try again.');
      return;
    }
    if (result.status === 406) {
      busy(false, 'This app needs a passkey. Choose Sign in with a passkey.');
      return;
    }
    throw failed;
  } catch (error) {
    if (!csrf) {
      status.textContent = 'This app can’t sign you in right now. Go back to the app and try again.';
      return;
    }
    const message = error === timedOut ? slow : password
      ? 'That email or password didn’t work. Check them and try again.'
      : 'That passkey didn’t work. Try again, or enter your password.';
    form.elements.password.value = '';
    form.elements.password.focus();
    busy(false, message);
  }
});

passkeyButton.addEventListener('click', async () => {
  busy(true, 'Choose your passkey…');
  try {
    await ready;
    await passkey('Discover');
  } catch (error) {
    busy(false, !csrf ? 'This app can’t sign you in right now. Go back to the app and try again.'
      : error === timedOut ? slow : 'We couldn’t sign you in with a passkey. Try again, or use your email and password.');
  }
});
`;

const response = (body, status = 200, type = 'text/plain; charset=utf-8') =>
  new Response(body, { status, headers: { 'Cache-Control': 'no-store', 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' } });

const withConnect = result => {
  result.headers.set('Content-Security-Policy', result.headers.get('Content-Security-Policy') + "; connect-src 'self'");
  return result;
};

const view = () => withConnect(page('Sign in', `
<p>Use your LeftHandDev account. One sign-in works across every app.</p>
<form id="signin" method="post" action="javascript:void(0)">
<label for="email">Email address</label>
<input id="email" name="email" type="email" autocomplete="username webauthn" maxlength="254" required autofocus>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" maxlength="256" aria-describedby="password-hint">
<small id="password-hint">Using a passkey? Leave this empty and press Sign in.</small>
<button disabled>Sign in</button></form>
<p><button id="passkey" type="button" class="quiet" disabled>Sign in with a passkey</button></p>
<p id="signin-status" role="status" aria-live="polite"></p>
<p><a href="/signup/forgot">Forgot password?</a></p>
<noscript>Enable JavaScript to sign in.</noscript>
<script src="/signin/app.js" defer></script>`, 200, '<nav aria-label="Account"><a href="https://lefthanddev.com/signup/">Create an account</a></nav>'));

const unavailable = () => page('Sign in is unavailable', '<p>Go back to the app and try again in a moment.</p>', 400);

export const brandedAccountUrl = env => env.SETUP_ORIGIN + '/account';

const isNavigation = request => request.method === 'GET' &&
  (request.headers.get('Sec-Fetch-Mode') === 'navigate' ||
    (!request.headers.get('Sec-Fetch-Mode') && (request.headers.get('Accept') ?? '').includes('text/html')));

const redirect = location => new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store' } });

const logoutScript = `
const button = document.querySelector('#signout');
const status = document.querySelector('#signout-status');
button.addEventListener('click', async () => {
  button.disabled = true;
  try {
    const token = await (await fetch('/auth/v1/oidc/sessioninfo/xsrf', {credentials: 'same-origin'})).json();
    const query = new URLSearchParams(location.search);
    const body = new URLSearchParams();
    for (const name of ['post_logout_redirect_uri', 'id_token_hint', 'state']) if (query.get(name)) body.set(name, query.get(name));
    // Rauthy answers with a redirect, which a script cannot read. Stopping at it is enough: the
    // session is already ended. We never follow a redirect target we did not choose.
    const result = await fetch('/auth/v1/oidc/logout', {
      method: 'POST', credentials: 'same-origin', redirect: 'manual',
      headers: {'X-CSRF-Token': token.csrf_token ?? '', 'Content-Type': 'application/x-www-form-urlencoded'}, body,
    });
    if (!result.ok && result.type !== 'opaqueredirect') throw new Error();
    location.replace('/signin/signed-out');
  } catch {
    status.textContent = 'You couldn’t be signed out. Try again.';
    button.disabled = false;
  }
});
`;

const logoutView = () => withConnect(page('Sign out?', `
<p>You’ll be signed out of LeftHandDev on this device.</p>
<button id="signout" type="button">Sign out</button>
<p id="signout-status" role="status"></p>
<p><a href="/account">Cancel</a></p>
<script src="/signin/logout.js" defer></script>`, 200, '<nav aria-label="Account"><a href="https://lefthanddev.com/">LeftHandDev home</a></nav>'));

// The same page is reached as the login origin directly (tests, local use) or, in production,
// through the proxy on the site origin under proxyPrefix.
function loginUrl(url, env) {
  if (url.origin === env.SETUP_ORIGIN) return url;
  if (url.origin === env.SITE_ORIGIN && url.pathname.startsWith(proxyPrefix + '/')) {
    return new URL(env.SETUP_ORIGIN + url.pathname.slice(proxyPrefix.length) + url.search);
  }
  return null;
}

export async function handleSignin(request, env, original) {
  if (!brandedLoginEnabled(env) || request.method !== 'GET') return null;
  const url = loginUrl(original, env);
  if (!url) return null;
  const { pathname } = url;
  if (pathname === '/signin/app.js') return response(script, 200, 'text/javascript; charset=utf-8');
  if (pathname === '/signin/logout.js') return response(logoutScript, 200, 'text/javascript; charset=utf-8');
  if (pathname === '/account') return accountView();
  if (pathname === '/account/app.js') return response(accountScript, 200, 'text/javascript; charset=utf-8');
  if (pathname === '/signin/signed-out') return signedOutView();
  if (pathname === logoutPath && isNavigation(request)) return logoutView();
  if (rawPages.has(pathname) && isNavigation(request)) return redirect('/account');
  if (pathname === authorizePath && isNavigation(request)) {
    return ['client_id', 'redirect_uri'].every(name => url.searchParams.get(name)) ? view() : unavailable();
  }
  return null;
}
