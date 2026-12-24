import { escapeHtml, page } from './views.js';
import { accountScript, accountView, signedOutView } from './account.js';
import { bookshelfAccount, bookshelfLook, cameFromBookshelf, passkeyMark, revealScript } from './bookshelf-look.js';
import { destination, myOpenStemOrigin } from './destination.js';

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

// The id of the Google provider that is set up in Rauthy. The Google button is shown only when this
// is set, so shipping this code changes nothing until it is switched on. The id goes into the page, so
// anything that is not a plain id is ignored. The Worker never asks Rauthy for it.
export const googleProviderId = env => /^[A-Za-z0-9]{16,40}$/.test(env.LHD_GOOGLE_PROVIDER_ID ?? '') ? env.LHD_GOOGLE_PROVIDER_ID : '';

// What both pages' scripts share: giving up on a step that never answers, calling Rauthy with its
// token, the passkey prompt and where to go once signed in.
const common = `
const encoder = new TextEncoder();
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

const fromBase64Url = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const toBase64Url = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');

// Where the person goes once Rauthy has signed them in. appState is the app's own state value
// from the address that started the sign-in.
let appState = '';
// replaceHistory: the page was only a step on the way (the person never saw a form), so leave no trace of it
// in the history. Otherwise Back from the app would land here and be sent straight on to the app again.
function proceed(location, replaceHistory = false) {
  const target = new URL(location, window.location.href);
  if (!['https:', 'http:'].includes(target.protocol)) throw failed;
  // Rauthy's built-in account client ends on its own callback screen. The session is already
  // signed in at this point, so go to the branded account page instead.
  if (appState === 'account' && target.origin === window.location.origin && target.pathname === '/auth/v1/oidc/callback') {
    return window.location.assign('/account');
  }
  if (replaceHistory) window.location.replace(target.href);
  else window.location.assign(target.href);
}

// purpose is {Login: code} after an email (and password) was accepted, or 'Discover' to let the
// person pick any passkey they have for this site, with no email typed (a password manager such as
// Bitwarden, the phone or a security key answers). Gives back where Rauthy says to go next, if it
// says so, and the rest of its answer.
async function passkeyReply(purpose) {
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
  // 206: the passkey worked, but Rauthy wants the current terms accepted first (see termsStep).
  if (finish.status === 206) return {terms: finish};
  if (finish.status !== 202) throw failed;
  const answer = await finish.json().catch(() => ({}));
  return {to: finish.headers.get('location') || answer.loc, answer};
}

// Rauthy answers 206 when the person has not accepted the current terms: their "I'm 13 or older" statement
// and the LeftHandDev Terms and Privacy Policy. It hands no app a code until they do, on every way in
// (password, passkey, an existing session, Google), and it keeps the record of who accepted what. This page
// only shows the question and passes the answer on. Saying no signs this browser out.
const termsShown = ['#signin-ui', '#signin-continue', '#signin-consent', '#provider-status', '#provider-back'];
async function termsStep(result) {
  const box = document.querySelector('#terms-step');
  const text = document.querySelector('#terms-text');
  const agree = document.querySelector('#terms-accept');
  const decline = document.querySelector('#terms-decline');
  const later = document.querySelector('#terms-later');
  const note = document.querySelector('#terms-status');
  for (const selector of termsShown) { const node = document.querySelector(selector); if (node) node.hidden = true; }
  box.hidden = false;
  const stop = message => {
    agree.hidden = true;
    decline.hidden = true;
    later.hidden = true;
    note.textContent = message;
    note.dataset.state = 'error';
    // The buttons that had focus are gone; put it on the message so a keyboard or screen reader user lands there.
    if (note.focus) note.focus();
  };
  let code = '';
  let tos = null;
  let forced = false;
  try {
    const answer = await result.json().catch(() => ({}));
    code = typeof answer.tos_await_code === 'string' ? answer.tos_await_code : '';
    forced = answer.force_accept === true;
    const token = result.headers.get('x-csrf-token');
    if (token) csrf = token;
    const latest = await within(15000, signal => fetch('/auth/v1/tos/latest', {credentials: 'same-origin', headers: {Accept: 'application/json'}, signal}));
    if (latest.status === 200) tos = await latest.json();
  } catch {}
  if (!code || !tos || !Number.isFinite(tos.ts)) return stop('The terms couldn’t be shown. Go back to the app and sign in again.');
  text.textContent = String(tos.content ?? '');
  // Only a terms version with a grace date lets people put it off (Rauthy's opt_until). The normal version has
  // none, so "Not now" never shows; posting one with a grace date is the way to ease the step off in a hurry.
  later.hidden = !(Number(tos.opt_until) > Date.now() / 1000 && !forced);
  agree.disabled = false;
  decline.disabled = false;
  later.disabled = false;
  if (agree.focus) agree.focus();
  const choice = await new Promise(resolve => {
    agree.addEventListener('click', () => resolve('accept'));
    decline.addEventListener('click', () => resolve('decline'));
    later.addEventListener('click', () => resolve('deny'));
  });
  agree.disabled = true;
  decline.disabled = true;
  later.disabled = true;
  if (choice !== 'decline') {
    note.textContent = 'Saving…';
    try {
      const done = await json('/auth/v1/tos/' + choice, {tos_ts: tos.ts, accept_code: code});
      const to = done.headers.get('location');
      if (done.status === 202 && to) return proceed(to);
      if (done.status === 205) return window.location.assign('/account');
    } catch {}
    return stop('That didn’t go through. Go back to the app and sign in again.');
  }
  // Under 13: end the session Rauthy just started, so nothing stays signed in on this browser.
  try {
    await within(15000, signal => fetch('/auth/v1/oidc/logout', {method: 'POST', credentials: 'same-origin', redirect: 'manual', signal,
      headers: {'X-CSRF-Token': csrf, 'Content-Type': 'application/x-www-form-urlencoded'}}));
  } catch {}
  text.textContent = 'LeftHandDev accounts are for people 13 and older. If you’re a student under 13, your teacher can give you a class code to join the class app instead.';
  agree.hidden = true;
  decline.hidden = true;
  later.hidden = true;
  note.textContent = 'You’ve been signed out.';
  if (text.focus) text.focus();
}
`;

const script = `${common}
const form = document.querySelector('#signin');
const status = document.querySelector('#signin-status');
const button = form.querySelector('button');
const passkeyButton = document.querySelector('#passkey');
// Only on the page when a Google provider is switched on (see googleProviderId).
const googleButton = document.querySelector('#google');
const query = new URLSearchParams(location.search);
const base = {
  client_id: query.get('client_id'),
  redirect_uri: query.get('redirect_uri'),
  state: query.get('state') ?? '',
  nonce: query.get('nonce') ?? '',
  scopes: (query.get('scope') || 'openid').split(' ').filter(Boolean),
  code_challenge: query.get('code_challenge') ?? '',
  // Only with a challenge: Rauthy refuses any method for a client without PKCE (a confidential app
  // that sends no challenge, such as Postiz), and a method alone means nothing.
  code_challenge_method: query.get('code_challenge') ? (query.get('code_challenge_method') ?? 'S256') : '',
};
appState = base.state;
// prompt (OpenID Connect): none = never show a form, login = ask again even if signed in.
const prompts = (query.get('prompt') ?? '').split(/\\s+/).filter(Boolean);
const wantsNoForm = prompts.includes('none');
const continueBox = document.querySelector('#signin-continue');
const signinUi = document.querySelector('#signin-ui');
// For prompt=consent: Rauthy never continues a session on its own there, it wants a click.
const consentBox = document.querySelector('#signin-consent');
const consentText = document.querySelector('#consent-text');
const consentButton = document.querySelector('#consent-continue');
const consentOther = document.querySelector('#consent-other');
const askedForConsent = prompts.includes('consent') && !prompts.includes('login') && !wantsNoForm;
// What Rauthy says about this visit: 'Refresh' means a valid session already exists.
let action = 'None';
// Rauthy starts the session and hands out its CSRF token when the authorize address is visited.
// Ask for it as a script (not a page visit) so the request reaches Rauthy and not this page.
async function start() {
  // redirect: 'manual' because with prompt=none and nobody signed in Rauthy answers with a redirect back
  // to the app (error=login_required). A script cannot read that address, and following it would be
  // refused by this page's policy, so the page says the same thing itself (see backToApp).
  const authorizeQuery = new URLSearchParams(query);
  authorizeQuery.delete('lhd_signup_return');
  const search = query.has('lhd_signup_return') ? '?' + authorizeQuery : location.search;
  const visit = await within(30000, signal => fetch(location.pathname + search, {credentials: 'same-origin', headers: {Accept: '*/*'}, redirect: 'manual', signal}));
  if (visit.type === 'opaqueredirect') {
    if (wantsNoForm) return 'no-session';
    throw failed;
  }
  if (!visit.ok) throw failed;
  const html = await visit.text();
  csrf = html.match(/<template id="tpl_csrf_token">([\\w-]{16,128})<\\/template>/)?.[1] ?? '';
  if (!csrf) throw failed;
  action = html.match(/<template id="tpl_login_action">([A-Za-z]+)/)?.[1] ?? 'None';
}

// Send the person back to the app with an OpenID Connect error, for prompt=none. This is only ever done
// after Rauthy has accepted the app and its return address (it answered the page visit above), and it
// never shows a form, as prompt=none requires.
function backToApp(error) {
  const target = new URL(base.redirect_uri);
  if (!['https:', 'http:'].includes(target.protocol)) throw failed;
  target.searchParams.set('error', error);
  if (base.state) target.searchParams.set('state', base.state);
  target.searchParams.set('iss', window.location.origin + '/auth/v1/');
  window.location.replace(target.href);
}

// Already signed in: Rauthy hands the app a new code on the strength of the session it already has, with
// no password. If an app keeps sending the person straight back here (it refuses the code and starts
// over), stop after three tries in half a minute and show the form instead of looping.
const sameClient = 'lhd_continue_' + base.client_id;
const recentContinues = () => {
  try { return JSON.parse(sessionStorage.getItem(sameClient) ?? '[]').filter(at => Date.now() - at < 30000); } catch { return []; }
};
async function continueNow() {
  const body = {...base};
  for (const name of Object.keys(body)) if (body[name] === '') delete body[name];
  const result = await json('/auth/v1/oidc/authorize/refresh', body);
  if (result.status === 206) {
    // prompt=none may never show a screen: tell the app the person has to answer something first.
    if (wantsNoForm) { backToApp('interaction_required'); return true; }
    await termsStep(result);
    return true;
  }
  const to = result.status === 202 ? result.headers.get('location') : '';
  if (!to) return false;
  proceed(to, true);
  return true;
}
async function continueSignedIn() {
  if (action !== 'Refresh' || recentContinues().length >= 3) return false;
  try { sessionStorage.setItem(sameClient, JSON.stringify([...recentContinues(), Date.now()])); } catch {}
  return continueNow();
}

// prompt=consent with a signed-in person: ask with one button instead of a password form. The page asks
// Rauthy who is signed in (the same two calls the account page makes) and only offers the button for a
// session that is fully signed in. Nothing happens until the person presses it.
async function offerContinue() {
  const info = await within(15000, signal => fetch('/auth/v1/oidc/sessioninfo', {credentials: 'same-origin', signal}));
  if (!info.ok) return false;
  const session = await info.json();
  if (session.state !== 'Auth' || !session.user_id) return false;
  let who = '';
  try {
    const user = await within(15000, signal => fetch('/auth/v1/users/' + encodeURIComponent(session.user_id), {credentials: 'same-origin', headers: {Accept: 'application/json'}, signal}));
    if (user.ok) who = String((await user.json()).email ?? '');
  } catch {}
  consentText.textContent = who ? 'Continue as ' + who + '?' : 'Continue with your signed-in account?';
  const other = new URL(location.href);
  other.searchParams.set('prompt', 'login');
  consentOther.href = other.pathname + other.search;
  consentBox.hidden = false;
  signinUi.hidden = true;
  return true;
}
function showContinue(on) {
  continueBox.hidden = !on;
  signinUi.hidden = on;
  if (on) {
    const other = new URL(location.href);
    other.searchParams.set('prompt', 'login');
    continueBox.querySelector('a').href = other.pathname + other.search;
  }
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

async function passkey(purpose) {
  const reply = await passkeyReply(purpose);
  if (reply.terms) return termsStep(reply.terms);
  const {to, answer} = reply;
  if (to) return proceed(to);
  // A passkey that was found without an email comes back as a token to finish the sign-in with.
  if (answer.resident_key_token) {
    const result = await authorize({resident_key_token: answer.resident_key_token});
    if (result.status === 202) return proceed(result.headers.get('location'));
    if (result.status === 206) return termsStep(result);
  }
  throw failed;
}

async function authorize(extra) {
  const challenge = await within(30000, signal => fetch('/auth/v1/pow', {method: 'POST', credentials: 'same-origin', signal}));
  if (!challenge.ok) throw failed;
  const pow = await solve(await challenge.text());
  // Rauthy refuses an empty value (an app that uses PKCE without a nonce), so leave it out.
  const body = {...base, pow, ...extra};
  for (const name of Object.keys(body)) if (body[name] === '') delete body[name];
  return json('/auth/v1/oidc/authorize', body);
}

// Sign in with Google follows Rauthy's own steps: a one-time code that proves the visit is not a
// script, then Rauthy gives the address on Google to go to. The secret half of the proof-key pair
// stays in this browser (under the names Rauthy's own pages use) and is read back when Google sends
// the person to Rauthy's callback page, which finishes the sign-in or says why it cannot.
async function google() {
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(64)));
  const pkce_challenge = toBase64Url(await crypto.subtle.digest('SHA-256', encoder.encode(verifier)));
  const challenge = await within(30000, signal => fetch('/auth/v1/pow', {method: 'POST', credentials: 'same-origin', signal}));
  if (!challenge.ok) throw failed;
  const pow = await solve(await challenge.text());
  const wanted = {...base, provider_id: googleButton.dataset.provider, pkce_challenge, pow};
  for (const name of Object.keys(wanted)) if (wanted[name] === '') delete wanted[name];
  localStorage.setItem('pkce_verifier_upstream', verifier);
  // The return page needs the same token and the way back to this page.
  localStorage.setItem('lhd_csrf', csrf);
  localStorage.setItem('lhd_signin_back', location.pathname + location.search);
  const result = await json('/auth/v1/providers/login', wanted);
  const to = result.headers.get('location');
  if (result.status !== 202 || !to) throw failed;
  localStorage.setItem('provider_token', await result.text());
  const target = new URL(to, window.location.href);
  if (target.protocol !== 'https:') throw failed;
  window.location.assign(target.href);
}

const ready = (async () => {
  if (!base.client_id || !base.redirect_uri) throw failed;
  if (await start() === 'no-session') { backToApp('login_required'); return 'left'; }
  if (action === 'Refresh') {
    showContinue(true);
    try { if (await continueSignedIn()) return 'left'; } catch {}
    showContinue(false);
  }
  // prompt=none never shows a form: nobody could be signed in here, so tell the app.
  if (wantsNoForm) { backToApp('login_required'); return 'left'; }
  if (askedForConsent && action !== 'Refresh') {
    try { if (await offerContinue()) return 'offered'; } catch {}
  }
})().then(left => {
  if (left === 'left' || left === 'offered') return;
  enableForm();
}, () => {
  revealForm();
  status.textContent = 'This app can’t sign you in right now. Go back to the app and try again.';
  throw failed;
});
ready.catch(() => {});

// The form starts out hidden (see the style sheet) so a person who is already signed in never sees it flash
// before the page passes them on. A timer in the style sheet shows it after a couple of seconds even if this
// script never gets here.
function revealForm() {
  const wasHidden = signinUi.classList.contains('checking');
  signinUi.classList.remove('checking');
  if (wasHidden && !signinUi.hidden) form.elements.email.focus();
}
function enableForm() {
  revealForm();
  button.disabled = false;
  passkeyButton.disabled = false;
  if (googleButton) googleButton.disabled = false;
  status.textContent = '';
}

// The one button of the consent offer. If Rauthy will not continue after all, show the ordinary form.
if (consentButton) consentButton.addEventListener('click', async () => {
  consentButton.disabled = true;
  try { if (await continueNow()) return; } catch {}
  consentBox.hidden = true;
  signinUi.hidden = false;
  consentButton.disabled = false;
  enableForm();
});

const busy = (on, message = '') => {
  button.disabled = on;
  passkeyButton.disabled = on;
  if (googleButton) googleButton.disabled = on;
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
    if (result.status === 206) return await termsStep(result);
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

// Pressing Back (from Google, or from an app we just sent the person to) can bring this page back exactly as
// it was left, with everything locked or hidden. Start over so it looks at the session again.
window.addEventListener('pageshow', event => { if (event.persisted) window.location.reload(); });

if (googleButton) googleButton.addEventListener('click', async () => {
  busy(true, 'Taking you to Google…');
  try {
    await ready;
    await google();
  } catch (error) {
    busy(false, !csrf ? 'This app can’t sign you in right now. Go back to the app and try again.'
      : error === timedOut ? slow : 'We couldn’t start Google sign-in. Try again, or use your email and password.');
  }
});
`;

// Where Google sends the person back to. Rauthy's own page for this address is replaced by ours. It
// reads what the sign-in page kept in this browser, hands Google's answer to Rauthy and then goes on
// like the sign-in page does. Rauthy decides who may sign in; this page only says what it answered.
const providerCallbackPath = '/auth/v1/providers/callback';
const providerScript = `${common}
const status = document.querySelector('#provider-status');
const back = document.querySelector('#provider-back');
const backLink = document.querySelector('#provider-back-link');
const query = new URLSearchParams(location.search);
const kept = name => { try { return localStorage.getItem(name) ?? ''; } catch { return ''; } };
const forget = () => { try { for (const name of ['pkce_verifier_upstream', 'provider_token', 'lhd_csrf']) localStorage.removeItem(name); } catch {} };

// The way back is only ever one of this site's own sign-in addresses.
const backPath = kept('lhd_signin_back');
if (backPath.startsWith('/auth/v1/oidc/authorize?')) {
  backLink.href = backPath;
  appState = new URLSearchParams(backPath.slice(backPath.indexOf('?'))).get('state') ?? '';
}

function say(message) {
  status.textContent = message;
  status.dataset.state = 'error';
  back.hidden = false;
}

async function finish() {
  const problem = query.get('error');
  if (problem) return say(problem === 'access_denied' ? 'Google sign-in was cancelled.' : 'Google couldn’t sign you in. Go back and try again.');
  const state = query.get('state');
  const code = query.get('code');
  csrf = kept('lhd_csrf');
  const pkce_verifier = kept('pkce_verifier_upstream');
  const xsrf_token = kept('provider_token');
  if (!state || !code || !csrf || !pkce_verifier || !xsrf_token) return say('This sign-in has expired. Go back and start again.');
  const issuer = query.get('iss');
  const result = await json('/auth/v1/providers/callback', {state, code, pkce_verifier, xsrf_token, ...(issuer ? {iss_atproto: issuer} : {})});
  // These work once. Drop them as soon as Rauthy has seen them.
  try { localStorage.removeItem('pkce_verifier_upstream'); localStorage.removeItem('provider_token'); } catch {}
  if (result.status === 202) { forget(); return proceed(result.headers.get('location')); }
  if (result.status === 204 || result.status === 205) { forget(); return window.location.assign('/account'); }
  if (result.status === 200) {
    const answer = await result.json();
    if (answer.active_otps) { forget(); return say('This account asks for a code sent by email, which this page can’t take yet.'); }
    status.textContent = 'Confirm with your passkey…';
    const reply = await passkeyReply({Login: answer.code});
    forget();
    if (reply.terms) return termsStep(reply.terms);
    if (!reply.to) throw failed;
    return proceed(reply.to);
  }
  forget();
  if (result.status === 403) return say('You already have a LeftHandDev account with this email. Sign in with your password or passkey instead.');
  if (result.status === 404) return say('There is no LeftHandDev account for that Google account.');
  if (result.status === 406) return say('This app needs a passkey. Sign in with your passkey instead.');
  if (result.status === 429) return say('Too many tries. Wait a moment, then try again.');
  if (result.status === 206) return termsStep(result);
  throw failed;
}

finish().catch(error => {
  forget();
  say(error === timedOut ? slow : 'Google sign-in didn’t work. Go back and try again, or use your email and password.');
});
`;

const response = (body, status = 200, type = 'text/plain; charset=utf-8') =>
  new Response(body, { status, headers: { 'Cache-Control': 'no-store', 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' } });

const withConnect = result => {
  result.headers.set('Content-Security-Policy', result.headers.get('Content-Security-Policy') + "; connect-src 'self'");
  return result;
};

// Google's own four-colour "G", drawn inline because the page may load images from this site only.
const googleMark = '<svg viewBox="0 0 48 48" width="18" height="18" aria-hidden="true" focusable="false">' +
  '<path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>' +
  '<path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>' +
  '<path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>' +
  '<path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';

const googleBlock = env => googleProviderId(env)
  ? `<p><button id="google" type="button" class="provider" data-provider="${googleProviderId(env)}" disabled>${googleMark}<span>Sign in with Google</span></button></p>\n`
  : '';

const isMyOpenStem = query => query.get('client_id') === 'myopenstem' &&
  query.get('redirect_uri') === myOpenStemOrigin + '/lefthanddevcallback.php';

function signupNav(path, source = 'myopenstem') {
  const url = new URL('https://lefthanddev.com/signup/');
  if (path !== null) {
    url.search = new URLSearchParams({ source, return: path });
  }
  return `<nav aria-label="Account"><a href="${escapeHtml(url.href)}">Create an account</a></nav>`;
}

// The same boxes and buttons, with the same ids, in the order a bookSHelf reader needs them.
const bookshelfForm = env => `
${bookshelfAccount}
<form id="signin" method="post" action="javascript:void(0)">
<label for="email">Email address</label>
<input id="email" name="email" type="email" autocomplete="username webauthn" maxlength="254" required autofocus>
<label for="password">Password</label>
<div class="secret"><input id="password" name="password" type="password" autocomplete="current-password" maxlength="256"></div>
<button disabled>Sign in</button></form>
<p id="signin-status" role="status" aria-live="polite"></p>
<p class="forgot"><a href="/signup/forgot?for=bookshelf">Forgot password?</a></p>
<div class="other"><p class="or">or</p>
${googleBlock(env)}<p><button id="passkey" type="button" class="plain" disabled>${passkeyMark}<span>Sign in with a passkey</span></button></p>
</div>`;

const view = (env, signupReturn, look = '') => withConnect(page('Sign in', `
<p id="signin-continue" role="status" hidden>Signing you in… <a href="/account">Use a different account</a></p>
<div id="signin-consent" hidden>
<p id="consent-text">Continue with your signed-in account?</p>
<p><button id="consent-continue" type="button">Continue</button></p>
<p><a id="consent-other" href="/account">Use a different account</a></p>
</div>
<div id="signin-ui" class="checking">${look ? bookshelfForm(env) : `
<p>${signupReturn ? 'Use your LeftHandDev account to continue to MyOpenSTEM.' : 'Use your LeftHandDev account. One sign-in works across every app.'}</p>
<form id="signin" method="post" action="javascript:void(0)">
<label for="email">Email address</label>
<input id="email" name="email" type="email" autocomplete="username webauthn" maxlength="254" required autofocus>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" maxlength="256" aria-describedby="password-hint">
<small id="password-hint">Using a passkey? Leave this empty and press Sign in.</small>
<button disabled>Sign in</button></form>
<p><button id="passkey" type="button" class="quiet" disabled>Sign in with a passkey</button></p>
${googleBlock(env)}<p id="signin-status" role="status" aria-live="polite"></p>
<p><a href="/signup/forgot">Forgot password?</a></p>`}
</div>
<div id="terms-step" hidden>
<h2>One more step</h2>
<p id="terms-text" tabindex="-1"></p>
<p>Read the <a href="https://lefthanddev.com/terms">Terms</a> and the <a href="https://lefthanddev.com/privacy">Privacy Policy</a>.</p>
<p><button id="terms-accept" type="button" disabled>I’m 13 or older, and I agree</button></p>
<p><button id="terms-decline" type="button" class="quiet" disabled>I’m under 13</button></p>
<p><button id="terms-later" type="button" class="quiet" disabled hidden>Not now</button></p>
<p id="terms-status" role="status" aria-live="polite" tabindex="-1"></p>
</div>
<noscript>Enable JavaScript to sign in.</noscript>
<script src="/signin/app.js${look ? '?for=bookshelf' : ''}" defer></script>`, 200, look ? signupNav('/', 'bookshelf') : signupNav(signupReturn), { look }));

const providerView = () => withConnect(page('Signing you in', `
<p id="provider-status" role="status" aria-live="polite">Finishing your sign-in…</p>
<p id="provider-back" hidden><a id="provider-back-link" href="/account">Back to sign in</a></p>
<div id="terms-step" hidden>
<h2>One more step</h2>
<p id="terms-text" tabindex="-1"></p>
<p>Read the <a href="https://lefthanddev.com/terms">Terms</a> and the <a href="https://lefthanddev.com/privacy">Privacy Policy</a>.</p>
<p><button id="terms-accept" type="button" disabled>I’m 13 or older, and I agree</button></p>
<p><button id="terms-decline" type="button" class="quiet" disabled>I’m under 13</button></p>
<p><button id="terms-later" type="button" class="quiet" disabled hidden>Not now</button></p>
<p id="terms-status" role="status" aria-live="polite" tabindex="-1"></p>
</div>
<noscript>Enable JavaScript to sign in.</noscript>
<script src="/signin/provider.js" defer></script>`, 200, signupNav(null)));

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
  if (pathname === '/signin/app.js') return response(bookshelfLook(url.searchParams) ? script + revealScript : script, 200, 'text/javascript; charset=utf-8');
  if (pathname === '/signin/logout.js') return response(logoutScript, 200, 'text/javascript; charset=utf-8');
  if (pathname === '/signin/provider.js') return response(providerScript, 200, 'text/javascript; charset=utf-8');
  if (pathname === '/account') return accountView();
  if (pathname === '/account/app.js') return response(accountScript, 200, 'text/javascript; charset=utf-8');
  if (pathname === '/signin/signed-out') return signedOutView();
  if (pathname === logoutPath && isNavigation(request)) return logoutView();
  if (pathname === providerCallbackPath && isNavigation(request)) return providerView();
  if (rawPages.has(pathname) && isNavigation(request)) return redirect('/account');
  if (pathname === authorizePath && isNavigation(request)) {
    const query = url.searchParams;
    if (!query.get('client_id') || !query.get('redirect_uri')) return unavailable();
    const signupReturn = isMyOpenStem(query) ? destination('myopenstem', query.get('lhd_signup_return')).path : null;
    return view(env, signupReturn, cameFromBookshelf(query.get('redirect_uri')) ? 'bookshelf' : '');
  }
  return null;
}
