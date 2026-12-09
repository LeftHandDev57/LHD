import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import * as oidc from 'openid-client';
import { createGroupMail, tokenHash } from './groups.mjs';
import {
  MAX_APP_PASSWORDS, addNonce, cleanCredentialId, createTokenIndex, denialReason, hostedMailbox, sendingAllowed, within, cleanDescription, confirmMailbox, decorateUpstream, escapeHtml, loadConfig, securityHeaders,
  switcherMarkup,
} from './lib.mjs';

const settings = loadConfig(process.env);
const { development, site, issuer, jmap, clientId, secret, title, clientHost } = settings;
const sessionCookie = development ? 'mailcraft_session' : '__Host-mailcraft_session';
const loginCookie = development ? 'mailcraft_login' : '__Host-mailcraft_login';
const callback = new URL('/auth/callback', site);
const sessionLifetime = 8 * 60 * 60;
const loginLifetime = 10 * 60;
const maxSessions = Number(process.env.MAIL_MAX_SESSIONS ?? 500);
const maxLogins = 1000;
const sessions = new Map();
const logins = new Map();
let discovery;

function configuration() {
  if (!secret) throw new Error('Mail OIDC is not configured.');
  discovery ??= oidc.discovery(issuer, clientId, { client_secret: secret },
    oidc.ClientSecretPost(secret), {
      execute: development ? [oidc.allowInsecureRequests] : [],
    }).then(config => {
      const metadata = config.serverMetadata();
      for (const field of ['authorization_endpoint', 'token_endpoint', 'userinfo_endpoint', 'jwks_uri', 'revocation_endpoint']) {
        if (new URL(metadata[field]).origin !== issuer.origin) throw new Error('Unexpected OIDC endpoint.');
      }
      oidc.enableNonRepudiationChecks(config);
      config.timeout = 8;
      return config;
    }).catch(error => {
      discovery = undefined;
      throw error;
    });
  return discovery;
}

async function jmapSession(token) {
  const response = await fetch(jmap, {
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw Object.assign(new Error('Mailbox unavailable.'), { reason: 'mailbox-session-failed', status: response.status });
  return response.json();
}

// Tokens this server handed to signed-in sessions; the group proxy accepts no other bearer.
const issued = createTokenIndex();
const byBinding = new Map();   // session.binding -> session (sessions also carry their cookie id as .id)

function sessionForToken(hash) {
  const binding = issued.lookup(hash);
  const session = binding && byBinding.get(binding);
  if (!session || live(sessions, session.id) !== session) return null;
  return { key: binding, groups: session.groups ?? [], canSend: email => sendingAllowed(settings, email) };
}

const groupMail = createGroupMail({ jmap, siteOrigin: site.origin, sessionForToken, log: (what, word) => console.warn(what, word) });
const GROUPS_TTL = 5 * 60 * 1000;
const GROUPS_WAIT = 1500;

// The person's group mailboxes for the page, found with their own token and cached on the session. The page
// waits at most GROUPS_WAIT for them: a slower answer is kept for the next load, and the page shows the
// person's own mailbox meanwhile, as before.
async function groupsFor(session) {
  if (session.groupsAt > Date.now() - GROUPS_TTL) return session.groups;
  session.groupsPending ??= (async () => {
    let groups = [];
    try { groups = await groupMail.discover(await accessToken(session)); } catch { groups = []; }
    session.groups = groups;
    session.groupsAt = Date.now();
    return groups;
  })().finally(() => { session.groupsPending = undefined; });
  return within(session.groupsPending, GROUPS_WAIT, () => session.groups ?? []);
}

async function mailboxFor(config, token, subject) {
  return confirmMailbox(settings, {
    userInfo: (accessToken, sub) => oidc.fetchUserInfo(config, accessToken, sub),
    jmapSession,
  }, token, subject);
}

function id() {
  return randomBytes(32).toString('base64url');
}

function getCookie(request, name) {
  return (request.headers.cookie ?? '').split(';').map(c => c.trim())
    .find(c => c.startsWith(name + '='))?.slice(name.length + 1);
}

function cookie(name, value, lifetime) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${lifetime}` +
    (development ? '' : '; Secure');
}

function live(map, key) {
  const value = map.get(key);
  if (value?.expires > Date.now()) return value;
  map.delete(key);
}

setInterval(() => {
  for (const map of [logins, sessions]) {
    for (const key of map.keys()) live(map, key);
  }
  for (const [binding, session] of byBinding) {
    if (sessions.get(session.id) !== session) { byBinding.delete(binding); issued.forget(binding); }
  }
}, 60_000).unref();

function send(res, status, content, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(content);
}

function json(res, status, value) {
  send(res, status, JSON.stringify(value), 'application/json');
}

function redirect(res, url) {
  res.writeHead(303, { Location: url.toString() });
  res.end();
}

function html(res, nonce, status, markup, formOrigins) {
  for (const [name, value] of Object.entries(securityHeaders(settings, nonce, formOrigins))) res.setHeader(name, value);
  send(res, status, markup, 'text/html; charset=utf-8');
}

const baseStyle = `html { color-scheme: light dark; font: 16px system-ui, sans-serif }
body { margin: 0; padding: clamp(2rem, 9vw, 7rem) 1.25rem }
main { max-width: 32rem; margin: auto }
h1 { font-size: 2.25rem; margin: 0 0 1rem }
p, li { line-height: 1.55 }
button { border: 0; border-radius: .5rem; padding: .7rem 1rem; color: white; background: #2354af; font: inherit; cursor: pointer }
button.quiet { background: transparent; color: inherit; border: 1px solid currentColor; padding: .35rem .7rem }
input { font: inherit; padding: .55rem .6rem; border-radius: .4rem; border: 1px solid #8a94a6; width: 100%; box-sizing: border-box }
code, .secret { font: 15px ui-monospace, monospace; word-break: break-all }
.secret { display: block; padding: .75rem; border: 1px dashed #8a94a6; border-radius: .4rem; margin: .5rem 0 }
table { width: 100%; border-collapse: collapse } td { padding: .45rem 0; border-bottom: 1px solid #8a94a655 }
nav { display: flex; gap: 1rem; align-items: center; margin-bottom: 1.5rem } nav a { color: inherit }`;

// When the page sits inside the Drive's frame, Rauthy's pages cannot load there, so sign-in
// runs in a popup and the frame reloads once the popup reports back.
const landingScript = `
const form = document.querySelector('#sign-in');
const framed = window.top !== window;
function signedIn() { location.replace('/?empty'); }
const tabs = typeof BroadcastChannel === 'function' ? new BroadcastChannel('lhd-mail-signin') : null;
tabs?.addEventListener('message', event => { if (event.data === 'signed-in') signedIn(); });
addEventListener('message', event => {
  if (event.origin === location.origin && event.data === 'lhd-mail:signed-in') signedIn();
});
if (form && framed) {
  form.querySelector('[name=popup]').value = '1';
  form.addEventListener('submit', event => {
    const popup = window.open('', 'lhd-mail-signin', 'popup,width=520,height=720');
    if (!popup) {
      event.preventDefault();
      document.querySelector('#blocked').hidden = false;
      return;
    }
    form.target = 'lhd-mail-signin';
  });
}`;

function landing(res, status, error = '') {
  const nonce = id();
  // A navigation form inherits the referrer policy when the browser sets Origin.
  res.setHeader('Referrer-Policy', 'strict-origin');
  html(res, nonce, status, `<!DOCTYPE html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>${baseStyle}</style>
<main><h1>${escapeHtml(title)}</h1><p>Sign in to your mailbox with your LeftHandDev account.</p>
${error ? '<p role="alert">' + escapeHtml(error) + '</p>' : ''}
${secret ? `<form id="sign-in" method="post" action="/auth/sign-in"><input type="hidden" name="popup" value="0"><button>Sign in with LeftHandDev</button></form>
<p id="blocked" role="alert" hidden>Your browser blocked the sign-in window. <a href="${escapeHtml(site.origin)}/" target="_blank" rel="noopener">Open mail in a new tab</a>.</p>` : '<p>Mail sign-in is being set up.</p>'}
</main><script nonce="${nonce}">${landingScript}</script></html>`, `'self' ${issuer.origin}`);
}

function popupDone(res) {
  const nonce = id();
  html(res, nonce, 200, `<!DOCTYPE html><html lang="en"><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>${baseStyle}</style><main><p>You are signed in. You can close this window.</p><p><a href="/?empty">Open mail here instead</a></p></main>
<script nonce="${nonce}">
try { new BroadcastChannel('lhd-mail-signin').postMessage('signed-in'); } catch {}
try { window.opener?.postMessage('lhd-mail:signed-in', location.origin); } catch {}
setTimeout(() => window.close(), 300);
</script></html>`);
}

async function readForm(req, limit = 2048) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw new Error('Request too large.');
  }
  return new URLSearchParams(body);
}

async function readJson(req, limit = 4096) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw new Error('Request too large.');
  }
  return JSON.parse(body || '{}');
}

function saveToken(session, tokens) {
  if (!tokens.access_token || !(tokens.expires_in > 0) || !tokens.refresh_token) {
    throw new Error('Mail requires expiring access tokens and refresh tokens.');
  }
  session.access = tokens.access_token;
  session.refresh = tokens.refresh_token;
  if (session.binding) issued.issue(session.binding, tokenHash(tokens.access_token));
  session.refreshAt = Date.now() + Math.max(0, tokens.expires_in - 30) * 1000;
}

async function refresh(session) {
  const config = await configuration();
  const tokens = await oidc.refreshTokenGrant(config, session.refresh);
  const email = await mailboxFor(config, tokens.access_token, session.subject);
  if (email !== session.email) throw new Error('The mailbox address changed.');
  saveToken(session, tokens);
}

async function accessToken(session) {
  if (session.refreshAt <= Date.now()) {
    session.refreshing ??= refresh(session).finally(() => { session.refreshing = undefined; });
    await session.refreshing;
  }
  return session.access;
}

async function signOut(session) {
  if (!session) return;
  await session.refreshing?.catch(() => {});
  try {
    const config = await configuration();
    await oidc.tokenRevocation(config, session.refresh, { token_type_hint: 'refresh_token' });
  } catch {
    // The local session has already ended, even if the issuer is unavailable.
  }
}

// App passwords for desktop and phone mail apps, managed with the person's own token.
async function stalwartCall(token, method, args) {
  const mailbox = await jmapSession(token);
  const api = new URL(mailbox.apiUrl);
  if (api.origin !== jmap.origin) throw new Error('Unexpected JMAP API address.');
  const response = await fetch(api, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'], methodCalls: [[method, args, 'a']] }),
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('Mail server refused the request.');
  const [name, result] = (await response.json()).methodResponses?.[0] ?? [];
  if (name !== method) throw new Error('Mail server refused the request.');
  return result;
}

async function listAppPasswords(token) {
  const result = await stalwartCall(token, 'x:AppPassword/get', {});
  return (result.list ?? []).map(item => ({
    id: String(item.id), description: String(item.description ?? ''),
    createdAt: item.createdAt ?? null, expiresAt: item.expiresAt ?? null,
  }));
}

const appsScript = `
const binding = document.querySelector('main').dataset.binding;
const list = document.querySelector('#list');
const shown = document.querySelector('#shown');
async function call(action, body = {}) {
  const response = await fetch('/api/app-passwords', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-MailCraft-Session': binding },
    body: JSON.stringify({ action, ...body }),
  });
  if (response.status === 401) { location.replace('/'); throw new Error('signed out'); }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Something went wrong.');
  return data;
}
function say(text) { document.querySelector('#status').textContent = text; }
async function refreshList() {
  const { items } = await call('list');
  list.replaceChildren();
  for (const item of items) {
    const row = document.createElement('tr');
    const name = document.createElement('td');
    name.textContent = item.description || '(no name)';
    const when = document.createElement('td');
    when.textContent = item.createdAt ? new Date(item.createdAt).toLocaleDateString() : '';
    const cell = document.createElement('td');
    const revoke = document.createElement('button');
    revoke.className = 'quiet'; revoke.textContent = 'Revoke';
    revoke.addEventListener('click', async () => {
      if (!confirm('Revoke "' + name.textContent + '"? Mail apps using it stop working.')) return;
      try { await call('revoke', { id: item.id }); say('Revoked.'); await refreshList(); } catch (e) { say(e.message); }
    });
    cell.append(revoke);
    row.append(name, when, cell);
    list.append(row);
  }
  document.querySelector('#none').hidden = items.length > 0;
}
document.querySelector('#create').addEventListener('submit', async event => {
  event.preventDefault();
  const field = event.target.querySelector('input');
  try {
    const { secret } = await call('create', { description: field.value });
    field.value = '';
    shown.querySelector('.secret').textContent = secret;
    shown.hidden = false;
    say('');
    await refreshList();
  } catch (e) { say(e.message); }
});
document.querySelector('#hide').addEventListener('click', () => { shown.hidden = true; shown.querySelector('.secret').textContent = ''; });
refreshList().catch(e => say(e.message));
document.addEventListener('lhd-switcher:signout', async event => {
  event.preventDefault();
  await fetch('/auth/sign-out', { method: 'POST', headers: { 'X-MailCraft-Session': binding } }).catch(() => {});
  location.replace('/');
});`;

function appsPage(res, session) {
  const nonce = id();
  const switcher = switcherMarkup(settings, nonce, session.email);
  const host = clientHost;
  html(res, nonce, 200, `<!DOCTYPE html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Mail apps · ${escapeHtml(title)}</title>
<style>${baseStyle}</style>
<main data-binding="${escapeHtml(session.binding)}">
<nav><a href="/?empty">Mail</a><strong>Mail apps</strong>${switcher.placeholder}</nav>
<h1>Mail apps</h1>
<p>Phone and desktop mail apps (Apple Mail, Outlook, Thunderbird) cannot use your LeftHandDev sign-in. Make an app password for each one instead. Your LeftHandDev password does not work there.</p>
<form id="create"><label>Name this app password (for example, "Phone")<input maxlength="64" required></label><p><button>Make an app password</button></p></form>
<section id="shown" hidden><p><strong>Copy this now.</strong> It is shown only once. Use it as the password in your mail app.</p><code class="secret"></code><button class="quiet" id="hide" type="button">Done</button></section>
<p id="status" role="status"></p>
<h2>Your app passwords</h2>
<p id="none" hidden>None yet.</p>
<table><tbody id="list"></tbody></table>
<h2>Settings for your mail app</h2>
<ul><li>Username: <code>${escapeHtml(session.email)}</code></li>
<li>Incoming (IMAP): <code>${escapeHtml(host)}</code>, port 993, SSL/TLS</li>
<li>Outgoing (SMTP): <code>${escapeHtml(host)}</code>, port 465, SSL/TLS</li></ul>
</main><script nonce="${nonce}">${appsScript}</script>${switcher.tag}</html>`);
}

const directory = process.env.MAIL_DIST ?? new URL('./dist/', import.meta.url).pathname;
const assets = new Set(await readdir(directory));
const wasmFile = [...assets].find(file => /_bg\.wasm$/.test(file));
const upstream = decorateUpstream(await readFile(join(directory, 'index.html'), 'utf8'),
  wasmFile ? (await stat(join(directory, wasmFile))).size : 0);
const upstreamHtml = upstream.markup;
if (!upstream.decorated) console.warn('MailCraft page shape changed: the download progress bar is off.');
const assetTypes = {
  js: 'text/javascript; charset=utf-8',
  wasm: 'application/wasm',
  png: 'image/png',
  ttf: 'font/ttf',
  txt: 'text/plain; charset=utf-8',
};
const bridge = await readFile(new URL('./bridge.js', import.meta.url), 'utf8');
const progress = await readFile(new URL('./progress.js', import.meta.url), 'utf8');

function mailPage(res, session, groups = []) {
  const nonce = id();
  const switcher = switcherMarkup(settings, nonce, session.email);
  // Group mailboxes (if any) follow the person's own; with none, the page is exactly as before.
  const account = JSON.stringify(hostedMailbox(session, groups, { title, jmapHref: jmap.href, siteOrigin: site.origin })).replaceAll('<', '\\u003c');
  const markup = upstreamHtml.replace('<title>MailCraft</title>', `<title>${escapeHtml(title)}</title>`)
    .replace('</head>', `<style>
#lhd-mail-header { height: 42px; display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: 0 1rem; font: 14px system-ui, sans-serif }
#lhd-mail-header nav { display: flex; gap: 1rem; align-items: center } #lhd-mail-header a { color: inherit }
#mailcraft_canvas, #mailcraft_loading { inset: 42px 0 0; height: calc(100% - 42px); }
</style></head>`)
    .replace('<body>', `<body><header id="lhd-mail-header"><strong>${escapeHtml(title)}</strong>
<nav><a href="/apps">Mail apps</a><form id="lhd-sign-out" method="post" action="/auth/sign-out"><button>Sign out</button></form>${switcher.placeholder}</nav></header>
<script>const hostedMailbox = ${account};\n${bridge}\n${progress}</script>`);
  // Nonce every script once; the switcher snippet already has one (see addNonce).
  const page = addNonce(markup, nonce).replace('</body>', `${switcher.tag}</body>`);
  // The hosted account is installed before Trunk's module starts WASM.
  html(res, nonce, 200, page);
}

function boundSession(req, session) {
  return session && req.headers['x-mailcraft-session'] === session.binding;
}

const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    const url = new URL(site);
    const requestUrl = new URL(req.url, site);
    if (requestUrl.origin !== site.origin) return send(res, 400, 'Invalid request.');
    url.pathname = requestUrl.pathname;
    url.search = requestUrl.search;
    const path = url.pathname;
    const sessionId = getCookie(req, sessionCookie);
    const session = live(sessions, sessionId);
    if (req.method === 'POST' && req.headers.origin !== site.origin) {
      return send(res, 403, 'Use the mail page to continue.');
    }

    if (path.startsWith('/jmap-group/')) {
      await groupMail.handle(req, res, url);
      return;
    }
    if (req.method === 'GET' && path === '/healthz') {
      return json(res, 200, { configured: Boolean(secret) });
    }
    if (req.method === 'POST' && path === '/auth/sign-in') {
      const form = await readForm(req);
      if (session) return redirect(res, '/?empty');
      if (!secret || logins.size >= maxLogins) return landing(res, 503, 'Mail sign-in is temporarily unavailable.');
      const config = await configuration();
      const key = id();
      const verifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const challenge = await oidc.calculatePKCECodeChallenge(verifier);
      logins.delete(getCookie(req, loginCookie));
      logins.set(key, { verifier, state, nonce, popup: form.get('popup') === '1', expires: Date.now() + loginLifetime * 1000 });
      res.setHeader('Set-Cookie', cookie(loginCookie, key, loginLifetime));
      return redirect(res, oidc.buildAuthorizationUrl(config, {
        redirect_uri: callback.href, scope: 'openid email groups', state, nonce,
        code_challenge: challenge, code_challenge_method: 'S256',
      }));
    }
    if (req.method === 'GET' && path === '/auth/callback') {
      const key = getCookie(req, loginCookie);
      const login = live(logins, key);
      logins.delete(key);
      res.setHeader('Set-Cookie', cookie(loginCookie, '', 0));
      if (!login || session || sessions.size >= maxSessions) {
        return landing(res, 400, 'Start a new sign-in from this page.');
      }
      try {
        const config = await configuration();
        const tokens = await oidc.authorizationCodeGrant(config, url, {
          pkceCodeVerifier: login.verifier, expectedState: login.state, expectedNonce: login.nonce,
        });
        const claim = tokens.claims();
        if (!claim?.sub) throw Object.assign(new Error('Missing Rauthy subject.'), { reason: 'no-subject-claim' });
        const email = await mailboxFor(config, tokens.access_token, claim.sub);
        const newId = id();
        const newSession = { id: newId, email, subject: claim.sub, binding: id(), expires: Date.now() + sessionLifetime * 1000 };
        saveToken(newSession, tokens);
        sessions.set(newId, newSession);
        byBinding.set(newSession.binding, newSession);
        res.setHeader('Set-Cookie', [cookie(loginCookie, '', 0), cookie(sessionCookie, newId, sessionLifetime)]);
        return login.popup ? popupDone(res) : redirect(res, '/?empty');
      } catch (error) {
        console.warn('Mail sign-in denied', denialReason(error));
        return landing(res, 403, 'This LeftHandDev account has no mailbox. If you already have one, try signing in again.');
      }
    }
    if (req.method === 'POST' && path === '/auth/token') {
      if (!boundSession(req, session)) return send(res, 401, 'Sign in again.');
      try {
        const token = await accessToken(session);
        if (live(sessions, sessionId) !== session) return send(res, 401, 'Sign in again.');
        return json(res, 200, { accessToken: token });
      } catch {
        sessions.delete(sessionId);
        res.setHeader('Set-Cookie', cookie(sessionCookie, '', 0));
        return send(res, 401, 'Sign in again.');
      }
    }
    if (req.method === 'POST' && path === '/api/app-passwords') {
      if (!boundSession(req, session)) return json(res, 401, { error: 'Sign in again.' });
      let token;
      try {
        token = await accessToken(session);
      } catch {
        sessions.delete(sessionId);
        return json(res, 401, { error: 'Sign in again.' });
      }
      const body = await readJson(req);
      if (body.action === 'list') return json(res, 200, { items: await listAppPasswords(token) });
      if (body.action === 'create') {
        const description = cleanDescription(body.description);
        if (!description) return json(res, 400, { error: 'Use 1 to 64 letters, numbers or spaces for the name.' });
        if ((await listAppPasswords(token)).length >= MAX_APP_PASSWORDS) {
          return json(res, 400, { error: `You already have ${MAX_APP_PASSWORDS} app passwords. Revoke one first.` });
        }
        const result = await stalwartCall(token, 'x:AppPassword/set', { create: { n: { description } } });
        const created = result.created?.n;
        if (!created?.secret) return json(res, 502, { error: 'The mail server did not make the app password.' });
        return json(res, 200, { id: String(created.id), secret: created.secret });
      }
      if (body.action === 'revoke') {
        const credential = cleanCredentialId(body.id);
        if (!credential) return json(res, 400, { error: 'Unknown app password.' });
        const result = await stalwartCall(token, 'x:AppPassword/set', { destroy: [credential] });
        if (!(result.destroyed ?? []).map(String).includes(credential)) return json(res, 400, { error: 'Unknown app password.' });
        return json(res, 200, { ok: true });
      }
      return json(res, 400, { error: 'Unknown action.' });
    }
    if (req.method === 'POST' && path === '/auth/sign-out') {
      if (req.headers['x-mailcraft-session'] !== undefined && req.headers['x-mailcraft-session'] !== session?.binding) {
        return send(res, 401, 'This mailbox page is no longer signed in.');
      }
      sessions.delete(sessionId);
      logins.delete(getCookie(req, loginCookie));
      res.setHeader('Set-Cookie', [cookie(loginCookie, '', 0), cookie(sessionCookie, '', 0)]);
      void signOut(session);
      return redirect(res, '/');
    }
    if (req.method === 'GET' && path === '/apps') {
      if (!session) return redirect(res, '/');
      return appsPage(res, session);
    }
    if (req.method === 'GET' && path === '/') {
      if (!session) return landing(res, 200);
      if (url.search !== '?empty' && url.search !== '?empty&webgl') return redirect(res, '/?empty');
      return mailPage(res, session, await groupsFor(session));
    }
    const file = path.slice(1);
    const type = assetTypes[file.split('.').pop()];
    if (req.method === 'GET' && type && assets.has(file) && /^[\w.-]+$/.test(file)) {
      const compressed = assets.has(file + '.gz') &&
        (req.headers['accept-encoding'] ?? '').split(',').some(value => value.trim() === 'gzip');
      if (assets.has(file + '.gz')) res.setHeader('Vary', 'Accept-Encoding');
      if (compressed) res.setHeader('Content-Encoding', 'gzip');
      if (/-[a-f0-9]{16}(?:_bg)?\./.test(file)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
      res.writeHead(200, { 'Content-Type': type });
      const stream = createReadStream(join(directory, file + (compressed ? '.gz' : '')));
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
      return;
    }
    return send(res, 404, 'Not found.');
  } catch (error) {
    console.warn('Mail request failed', error.code ?? error.name);
    if (!res.headersSent) return send(res, 503, 'Mail is temporarily unavailable.');
    res.destroy();
  }
});
server.listen(Number(process.env.PORT ?? 3000), process.env.BIND_ADDRESS ?? '0.0.0.0');
