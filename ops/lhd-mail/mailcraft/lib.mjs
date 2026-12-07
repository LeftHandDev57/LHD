// Pure helpers for the LHD Mail server, kept separate so the security rules have unit tests.

const REQUIRED = ['MAIL_ORIGIN', 'MAIL_ISSUER', 'MAIL_JMAP_SESSION', 'MAIL_CLIENT_ID', 'MAIL_GROUP', 'MAIL_DOMAIN'];

function endpoint(value, development, name) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a URL.`);
  }
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(development && url.protocol === 'http:'))) {
    throw new Error(`${name} requires HTTPS, with HTTP allowed in development.`);
  }
  return url;
}

function origin(value, development, name) {
  const url = endpoint(value, development, name);
  if (url.pathname !== '/' || value.endsWith('/')) throw new Error(`${name} must be an origin with no path.`);
  return url.origin;
}

// The shared LeftHandDev app switcher, pinned: a frozen release file plus its sha384, never the floating
// v1.js. Any script on these pages can ask for the person's mail token, so a change on lefthanddev.com must
// never reach mail silently; the browser refuses the file if its bytes do not match the hash.
function switcherSettings(env) {
  const src = env.MAIL_SWITCHER_SRC ?? '';
  const integrity = env.MAIL_SWITCHER_INTEGRITY ?? '';
  if (!src && !integrity) return null;
  if (!/^https:\/\/lefthanddev\.com\/switcher\/v1\.\d+\.\d+\.js$/.test(src)) {
    throw new Error('MAIL_SWITCHER_SRC must be a pinned release such as https://lefthanddev.com/switcher/v1.2.0.js.');
  }
  if (!/^sha384-[A-Za-z0-9+/]{64}$/.test(integrity)) throw new Error('MAIL_SWITCHER_INTEGRITY must be a sha384 hash.');
  return { src, integrity };
}

// Runs right after the placeholder: inside any frame, remove it (window.top differs; comparing them is
// allowed across origins). Exported for tests.
export const FRAMED_REMOVE = "if (window.top !== window.self) { var s = document.currentScript, p = s && s.previousElementSibling; if (p && p.hasAttribute('data-lhd-switcher')) p.remove(); }";

export function switcherMarkup(config, nonce, email) {
  if (!config.switcher) return { tag: '', placeholder: '' };
  return {
    tag: `<script nonce="${nonce}" src="${escapeHtml(config.switcher.src)}" integrity="${escapeHtml(config.switcher.integrity)}" crossorigin="anonymous" defer></script>`,
    // When mail runs inside LeftHandCloud's Mail tab (an iframe), the Drive's top bar already has the
    // LeftHandDev switcher, so mail removes its own before the switcher script mounts it.
    placeholder: `<div data-lhd-switcher data-current="mail" data-email="${escapeHtml(email)}" data-signout></div>`
      + `<script nonce="${nonce}">${FRAMED_REMOVE}</script>`,
  };
}

// Every setting comes from the environment so the same code serves the pilot and production.
export function loadConfig(env) {
  const missing = REQUIRED.filter(name => !env[name]);
  if (missing.length) throw new Error('Missing settings: ' + missing.join(', '));
  const development = env.MAIL_DEVELOPMENT === '1';
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(env.MAIL_DOMAIN)) throw new Error('MAIL_DOMAIN must be a domain name.');
  if (!/^[A-Za-z0-9_.-]{2,64}$/.test(env.MAIL_CLIENT_ID)) throw new Error('MAIL_CLIENT_ID is not valid.');
  if (!/^[A-Za-z0-9_.-]{2,64}$/.test(env.MAIL_GROUP)) throw new Error('MAIL_GROUP is not valid.');
  if (env.MAIL_CLIENT_HOST && !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(env.MAIL_CLIENT_HOST)) throw new Error('MAIL_CLIENT_HOST must be a host name.');
  const frameAncestors = (env.MAIL_FRAME_ANCESTORS ?? '').split(/\s+/).filter(Boolean)
    .map(value => origin(value, development, 'MAIL_FRAME_ANCESTORS'));
  const sending = (env.MAIL_SENDING_ACCOUNTS ?? '*').trim();
  return {
    development,
    site: endpoint(env.MAIL_ORIGIN, development, 'MAIL_ORIGIN'),
    issuer: endpoint(env.MAIL_ISSUER, development, 'MAIL_ISSUER'),
    jmap: endpoint(env.MAIL_JMAP_SESSION, development, 'MAIL_JMAP_SESSION'),
    clientId: env.MAIL_CLIENT_ID,
    group: env.MAIL_GROUP,
    domain: env.MAIL_DOMAIN,
    title: env.MAIL_TITLE || 'LeftHandDev Mail',
    clientHost: env.MAIL_CLIENT_HOST || new URL(env.MAIL_JMAP_SESSION).hostname,
    switcher: switcherSettings(env),
    secret: env.MAIL_OIDC_SECRET || '',
    frameAncestors,
    sendingAll: sending === '*',
    sendingAccounts: new Set(sending === '*' ? [] : sending.split(',').map(value => value.trim()).filter(Boolean)),
  };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The gate that must pass BEFORE any JMAP call: Stalwart creates a mailbox just in time for any
// accepted token whose address is on one of its local domains, and it never checks email_verified.
// Which part of the profile gate fails, as a fixed word for the log (never the address itself), or null.
export function profileProblem(config, profile) {
  const address = new RegExp('^[a-z0-9]+(?:[.-][a-z0-9]+)*@' + escapeRegExp(config.domain) + '$');
  if (profile?.email_verified !== true) return 'email-not-verified';
  if (typeof profile.email !== 'string' || !address.test(profile.email)) return 'address-not-on-mail-domain';
  if (!Array.isArray(profile.groups) || !profile.groups.includes(config.group)) return 'not-in-mail-group';
  return null;
}

export function profileAllowed(config, profile) {
  return profileProblem(config, profile) === null;
}

export function sendingAllowed(config, email) {
  return config.sendingAll || config.sendingAccounts.has(email);
}

export async function confirmMailbox(config, deps, token, subject) {
  const profile = await deps.userInfo(token, subject);
  const problem = profileProblem(config, profile);
  if (problem) {
    throw Object.assign(new Error('Mail membership is required.'), { reason: problem });
  }
  const mailbox = await deps.jmapSession(token);
  const mailId = mailbox?.primaryAccounts?.['urn:ietf:params:jmap:mail'];
  const account = mailbox?.accounts?.[mailId];
  const mailboxProblem = mailbox?.username !== profile.email ? 'mailbox-address-mismatch'
    : !account?.isPersonal ? 'mailbox-not-personal'
    : account.isReadOnly ? 'mailbox-read-only'
    : account.accountCapabilities?.['urn:ietf:params:jmap:submission'] && !sendingAllowed(config, profile.email) ? 'sending-not-approved'
    : null;
  if (mailboxProblem) {
    throw Object.assign(new Error('A provisioned mailbox with approved capabilities is required.'), { reason: mailboxProblem });
  }
  return profile.email;
}

export function frameAncestors(config) {
  return config.frameAncestors.length ? config.frameAncestors.join(' ') : "'none'";
}

export function securityHeaders(config, nonce, formOrigins = "'self'") {
  const headers = {
    'Content-Security-Policy':
      `default-src 'none'; script-src 'nonce-${nonce}' 'strict-dynamic' 'wasm-unsafe-eval'; ` +
      `style-src 'unsafe-inline'; connect-src 'self' ${config.jmap.origin}; img-src 'self' data: blob:; ` +
      `font-src 'self'; form-action ${formOrigins}; frame-ancestors ${frameAncestors(config)}; base-uri 'none'`,
  };
  // Older browsers ignore frame-ancestors; keep the hard deny unless a frame parent is configured.
  if (!config.frameAncestors.length) headers['X-Frame-Options'] = 'DENY';
  return headers;
}

export function cleanDescription(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length >= 1 && text.length <= 64 && /^[\p{L}\p{N} .,'()_+-]+$/u.test(text) ? text : null;
}

export function cleanCredentialId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9]{1,32}$/.test(value) ? value : null;
}

export const MAX_APP_PASSWORDS = 10;

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Route the upstream page's program download through the progress loader (progress.js). If a future
// upstream build changes shape, the page is returned unchanged and loads the plain way.
export function decorateUpstream(markup, rawWasmSize) {
  const init = /init\(\{ module_or_path: ('\.\/[\w.-]+_bg\.wasm') \}\)/;
  if (!init.test(markup) || !(rawWasmSize > 0)) return { markup, decorated: false };
  const decorated = markup
    .replace(init, (_, path) => `init({ module_or_path: await window.lhdWasmSource(${path}, ${Math.floor(rawWasmSize)}) })`)
    .replace(/<link rel="preload" href="\.\/[\w.-]+_bg\.wasm"[^>]*>/, '')
    .replace(/<div id="mailcraft_loading">[^<]*<\/div>/, `<div id="mailcraft_loading"><div style="text-align:center">` +
      `<progress id="lhd-progress" max="100" value="0" hidden style="width:min(16rem,70vw);height:.75rem;margin:0 auto 12px"></progress>` +
      `<div id="lhd-progress-label" role="status">Loading mail…</div>` +
      `<div id="lhd-progress-note" hidden style="max-width:46ch;margin:8px 24px 0;font-size:13px;line-height:1.45">` +
      `The first visit takes longest: the mail program (about 15 MB) downloads once and stays in this browser.</div></div></div>`);
  return { markup: decorated, decorated: true };
}

// Give every <script> in a page the page nonce, except ones that already carry a nonce (such as the
// switcher snippet). A script with two nonce attributes is a duplicate-attribute parse error, and the CSP
// spec then treats it as "not nonceable", so the browser refuses to run it.
export function addNonce(markup, nonce) {
  return markup.replace(/<script(?=[\s>])(?![^>]*\snonce=)/g, `<script nonce="${nonce}"`);
}

// A short, safe description of why a sign-in was refused, for the server log: our own fixed reason words,
// the OAuth library's error code and OAuth error word, and an HTTP status. Free text (which could carry an
// address or token detail) is never included.
export function denialReason(error) {
  const word = value => (typeof value === 'string' && /^[\w.:-]{1,64}$/.test(value) ? value : null);
  const status = Number.isInteger(error?.status) ? `http-${error.status}` : null;
  const parts = [word(error?.reason), word(error?.code), word(error?.error), status].filter(Boolean);
  return parts.length ? parts.join(' ') : (word(error?.name) ?? 'Error');
}
