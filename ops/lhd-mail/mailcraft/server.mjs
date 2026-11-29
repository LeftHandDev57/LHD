import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import * as oidc from 'openid-client';

const development = process.env.PILOT_DEVELOPMENT === '1';
const site = endpoint(process.env.PILOT_ORIGIN ?? 'https://pilot-mail.lefthanddev.com');
const issuer = endpoint(process.env.PILOT_ISSUER ?? 'https://login.lefthanddev.com/auth/v1/');
const jmap = endpoint(process.env.PILOT_JMAP_SESSION ?? 'https://pilot-jmap.lefthanddev.com/jmap/session');
const clientId = 'lhd-mail-pilot';
const group = 'lhd-mail-pilot-enabled';
const sendingAccounts = new Set((process.env.PILOT_SENDING_ACCOUNTS ?? '').split(',').map(email => email.trim()).filter(Boolean));
const secret = process.env.PILOT_OIDC_SECRET;
const sessionCookie = development ? 'mailcraft_session' : '__Host-mailcraft_session';
const loginCookie = development ? 'mailcraft_login' : '__Host-mailcraft_login';
const callback = new URL('/auth/callback', site);
const sessionLifetime = 8 * 60 * 60;
const loginLifetime = 10 * 60;
const maxSessions = 100;
const maxLogins = 200;
const sessions = new Map();
const logins = new Map();
let discovery;

function endpoint(value) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(development && url.protocol === 'http:'))) {
    throw new Error('Pilot endpoints require HTTPS, with HTTP allowed in development.');
  }
  return url;
}

function configuration() {
  if (!secret) throw new Error('Pilot OIDC is not configured.');
  discovery ??= oidc.discovery(issuer, clientId, { client_secret: secret },
    oidc.ClientSecretPost(secret), {
      execute: development ? [oidc.allowInsecureRequests] : [],
    }).then(config => {
      const metadata = config.serverMetadata();
      for (const field of ['authorization_endpoint', 'token_endpoint', 'userinfo_endpoint', 'jwks_uri', 'revocation_endpoint']) {
        if (endpoint(metadata[field]).origin !== issuer.origin) throw new Error('Unexpected OIDC endpoint.');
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
}, 60_000).unref();

function send(res, status, content, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(content);
}

function redirect(res, url) {
  res.writeHead(303, { Location: url.toString() });
  res.end();
}

function html(res, nonce, status, markup, formOrigins = "'self'") {
  res.setHeader('Content-Security-Policy',
    `default-src 'none'; script-src 'nonce-${nonce}' 'strict-dynamic' 'wasm-unsafe-eval'; ` +
    `style-src 'unsafe-inline'; connect-src 'self' ${jmap.origin}; img-src 'self' data: blob:; ` +
    `font-src 'self'; form-action ${formOrigins}; frame-ancestors 'none'; base-uri 'none'`);
  send(res, status, markup, 'text/html; charset=utf-8');
}

function landing(res, status, error = '') {
  // A navigation form inherits the referrer policy when the browser sets Origin.
  res.setHeader('Referrer-Policy', 'strict-origin');
  html(res, id(), status, `<!DOCTYPE html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>LHD Mail</title>
<style>
html { color-scheme: light dark; font: 16px system-ui, sans-serif }
body { margin: 0; padding: clamp(2rem, 9vw, 7rem) 1.25rem }
main { max-width: 30rem; margin: auto }
h1 { font-size: 2.5rem; margin: 0 0 1rem }
p { line-height: 1.55 }
button { border: 0; border-radius: .5rem; padding: .75rem 1rem; color: white; background: #2354af; font: inherit; cursor: pointer }
</style>
<main><h1>LHD Mail</h1><p>Sign in to your pilot inbox with your LeftHandDev account.</p>
${error ? '<p role="alert">' + error + '</p>' : ''}
${secret ? '<form method="post" action="/auth/sign-in"><button>Sign in with LeftHandDev</button></form>' : '<p>Pilot sign-in is being set up.</p>'}
</main></html>`, `'self' ${issuer.origin}`);
}

async function confirmMailbox(config, token, subject) {
  const profile = await oidc.fetchUserInfo(config, token, subject);
  if (profile.email_verified !== true ||
      !/^[a-z0-9]+(?:[.-][a-z0-9]+)*@lefthanddev\.com$/.test(profile.email ?? '') ||
      !Array.isArray(profile.groups) || !profile.groups.includes(group)) {
    throw new Error('Pilot membership is required.');
  }
  const response = await fetch(jmap, {
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('Pilot mailbox unavailable.');
  const mailbox = await response.json();
  const mailId = mailbox.primaryAccounts?.['urn:ietf:params:jmap:mail'];
  const account = mailbox.accounts?.[mailId];
  if (mailbox.username !== profile.email || !account?.isPersonal || account.isReadOnly ||
      (account.accountCapabilities?.['urn:ietf:params:jmap:submission'] && !sendingAccounts.has(profile.email))) {
    throw new Error('A provisioned pilot mailbox with approved capabilities is required.');
  }
  return profile.email;
}

function saveToken(session, tokens) {
  if (!tokens.access_token || !(tokens.expires_in > 0) || !tokens.refresh_token) {
    throw new Error('The pilot requires expiring access tokens and refresh tokens.');
  }
  session.access = tokens.access_token;
  session.refresh = tokens.refresh_token;
  session.refreshAt = Date.now() + Math.max(0, tokens.expires_in - 30) * 1000;
}

async function refresh(session) {
  const config = await configuration();
  const tokens = await oidc.refreshTokenGrant(config, session.refresh);
  const email = await confirmMailbox(config, tokens.access_token, session.subject);
  if (email !== session.email) throw new Error('The mailbox address changed.');
  saveToken(session, tokens);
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

const directory = process.env.PILOT_DIST ?? new URL('./dist/', import.meta.url).pathname;
const upstreamHtml = await readFile(join(directory, 'index.html'), 'utf8');
const assets = new Set(await readdir(directory));
const assetTypes = {
  js: 'text/javascript; charset=utf-8',
  wasm: 'application/wasm',
  png: 'image/png',
  ttf: 'font/ttf',
  txt: 'text/plain; charset=utf-8',
};
const bridge = await readFile(new URL('./bridge.js', import.meta.url), 'utf8');

function mailPage(res, session) {
  const nonce = id();
  const account = JSON.stringify({
    email: session.email, session: jmap.href, bearer: true, name: 'LHD Mail',
    binding: session.binding,
  }).replaceAll('<', '\\u003c');
  const markup = upstreamHtml.replace('<title>MailCraft</title>', '<title>LHD Mail · MailCraft</title>')
    .replace('</head>', `<style>
#lhd-mail-header { height: 42px; display: flex; align-items: center; justify-content: space-between; padding: 0 1rem; font: 14px system-ui, sans-serif }
#mailcraft_canvas, #mailcraft_loading { inset: 42px 0 0; height: calc(100% - 42px); }
</style></head>`)
    .replace('<body>', `<body><header id="lhd-mail-header"><strong>LHD Mail</strong>
<form id="lhd-sign-out" method="post" action="/auth/sign-out"><button>Sign out</button></form></header>
<script>const hostedMailbox = ${account};\n${bridge}</script>`)
    .replaceAll('<script', `<script nonce="${nonce}"`);
  // The hosted account is installed before Trunk's module starts WASM.
  html(res, nonce, 200, markup);
}

const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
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
      return send(res, 403, 'Use the LHD Mail page to continue.');
    }

    if (req.method === 'GET' && path === '/healthz') {
      return send(res, 200, JSON.stringify({ configured: Boolean(secret) }), 'application/json');
    }
    if (req.method === 'POST' && path === '/auth/sign-in') {
      if (session) return redirect(res, '/?empty');
      if (!secret || logins.size >= maxLogins) return landing(res, 503, 'Pilot sign-in is temporarily unavailable.');
      const config = await configuration();
      const key = id();
      const verifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const challenge = await oidc.calculatePKCECodeChallenge(verifier);
      logins.delete(getCookie(req, loginCookie));
      logins.set(key, { verifier, state, nonce, expires: Date.now() + loginLifetime * 1000 });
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
        if (!claim?.sub) throw new Error('Missing Rauthy subject.');
        const email = await confirmMailbox(config, tokens.access_token, claim.sub);
        const newSession = { email, subject: claim.sub, binding: id(), expires: Date.now() + sessionLifetime * 1000 };
        saveToken(newSession, tokens);
        const newId = id();
        sessions.set(newId, newSession);
        res.setHeader('Set-Cookie', [cookie(loginCookie, '', 0), cookie(sessionCookie, newId, sessionLifetime)]);
        return redirect(res, '/?empty');
      } catch (error) {
        console.warn('Pilot sign-in denied', error.code ?? error.name);
        return landing(res, 403, 'An activated pilot mailbox is required. If you already have one, try signing in again.');
      }
    }
    if (req.method === 'POST' && path === '/auth/token') {
      if (!session || req.headers['x-mailcraft-session'] !== session.binding) {
        return send(res, 401, 'Sign in again.');
      }
      try {
        if (session.refreshAt <= Date.now()) {
          session.refreshing ??= refresh(session).finally(() => { session.refreshing = undefined; });
          await session.refreshing;
        }
        if (live(sessions, sessionId) !== session) return send(res, 401, 'Sign in again.');
        return send(res, 200, JSON.stringify({ accessToken: session.access }), 'application/json');
      } catch {
        sessions.delete(sessionId);
        res.setHeader('Set-Cookie', cookie(sessionCookie, '', 0));
        return send(res, 401, 'Sign in again.');
      }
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
    if (req.method === 'GET' && path === '/') {
      if (!session) return landing(res, 200);
      if (url.search !== '?empty' && url.search !== '?empty&webgl') return redirect(res, '/?empty');
      return mailPage(res, session);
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
    console.warn('Pilot request failed', error.code ?? error.name);
    return send(res, 503, 'LHD Mail is temporarily unavailable.');
  }
});
server.listen(Number(process.env.PORT ?? 3000), process.env.BIND_ADDRESS ?? '0.0.0.0');
