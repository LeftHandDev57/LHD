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

// Every setting comes from the environment so the same code serves the pilot and production.
export function loadConfig(env) {
  const missing = REQUIRED.filter(name => !env[name]);
  if (missing.length) throw new Error('Missing settings: ' + missing.join(', '));
  const development = env.MAIL_DEVELOPMENT === '1';
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(env.MAIL_DOMAIN)) throw new Error('MAIL_DOMAIN must be a domain name.');
  if (!/^[A-Za-z0-9_.-]{2,64}$/.test(env.MAIL_CLIENT_ID)) throw new Error('MAIL_CLIENT_ID is not valid.');
  if (!/^[A-Za-z0-9_.-]{2,64}$/.test(env.MAIL_GROUP)) throw new Error('MAIL_GROUP is not valid.');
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
export function profileAllowed(config, profile) {
  const address = new RegExp('^[a-z0-9]+(?:[.-][a-z0-9]+)*@' + escapeRegExp(config.domain) + '$');
  return profile?.email_verified === true &&
    typeof profile.email === 'string' && address.test(profile.email) &&
    Array.isArray(profile.groups) && profile.groups.includes(config.group);
}

export function sendingAllowed(config, email) {
  return config.sendingAll || config.sendingAccounts.has(email);
}

export async function confirmMailbox(config, deps, token, subject) {
  const profile = await deps.userInfo(token, subject);
  if (!profileAllowed(config, profile)) {
    throw new Error('Mail membership is required.');
  }
  const mailbox = await deps.jmapSession(token);
  const mailId = mailbox?.primaryAccounts?.['urn:ietf:params:jmap:mail'];
  const account = mailbox?.accounts?.[mailId];
  if (mailbox?.username !== profile.email || !account?.isPersonal || account.isReadOnly ||
      (account.accountCapabilities?.['urn:ietf:params:jmap:submission'] && !sendingAllowed(config, profile.email))) {
    throw new Error('A provisioned mailbox with approved capabilities is required.');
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
