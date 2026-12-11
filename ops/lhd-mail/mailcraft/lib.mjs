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
  // Every domain the mail server hosts for us (not clients'). A mailbox link may never point at one of these unless it
  // is the person's own address: on the mail server a link to an alias opens the alias owner's mailbox.
  const ownDomains = new Set([env.MAIL_DOMAIN, ...(env.MAIL_OWN_DOMAINS ?? '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean)]);
  for (const domain of ownDomains) {
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(domain)) throw new Error('MAIL_OWN_DOMAINS must list domain names, separated by commas.');
  }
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
    ownDomains,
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

const PLAIN_MAILBOX = /^[a-z0-9]+(?:[.-][a-z0-9]+)*@[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/;

// A client mailbox on the client's own domain is linked to the person's existing LeftHandDev account by an
// admin-only identity-provider attribute, `mailbox`, which the provider puts at the root of the access token.
// The mail server picks the account the same way: the `mailbox` claim when it holds an address (contains "@"),
// otherwise the email claim. Returns the claim when the server would use it, else null (no claim, not a string,
// or no "@": the server falls back to the email, and so does this page).
// The access token comes straight from the provider's token endpoint and is the token the mail server verifies,
// so its payload is read here without checking the signature; the mail server's answer is still compared with it.
export function mailboxClaim(accessToken) {
  if (typeof accessToken !== 'string') return null;
  const parts = accessToken.split('.');
  if (parts.length !== 3) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const claim = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.mailbox : undefined;
  return typeof claim === 'string' && claim.includes('@') ? claim : null;
}

// The gate that must pass BEFORE any JMAP call: Stalwart creates a mailbox just in time for any
// accepted token whose address is on one of its local domains, and it never checks email_verified.
// Which part of the profile gate fails, as a fixed word for the log (never the address itself), or null.
// `claimed` is mailboxClaim(token): an admin-set client mailbox, which may be on any domain the mail server hosts
// (the mail server refuses others); without one, the person's own email must be on the mail domain, as before.
export function profileProblem(config, profile, claimed = null) {
  const address = new RegExp('^[a-z0-9]+(?:[.-][a-z0-9]+)*@' + escapeRegExp(config.domain) + '$');
  if (profile?.email_verified !== true) return 'email-not-verified';
  if (claimed !== null) {
    if (typeof claimed !== 'string' || !PLAIN_MAILBOX.test(claimed) || claimed.length > 254) return 'bad-mailbox-claim';
    // A link is for a client's own domain. An address on one of our own domains may only be linked to that same
    // person, so a mistyped attribute can never hand someone a staff, app or admin mailbox (or an alias of one).
    if ((config.ownDomains ?? new Set([config.domain])).has(claimed.slice(claimed.lastIndexOf('@') + 1)) && claimed !== profile.email) return 'own-domain-mailbox-claim';
  } else if (typeof profile.email !== 'string' || !address.test(profile.email)) return 'address-not-on-mail-domain';
  if (!Array.isArray(profile.groups) || !profile.groups.includes(config.group)) return 'not-in-mail-group';
  return null;
}

export function profileAllowed(config, profile, claimed = null) {
  return profileProblem(config, profile, claimed) === null;
}

export function sendingAllowed(config, email) {
  return config.sendingAll || config.sendingAccounts.has(email);
}

// Returns the mailbox address this session reads: the admin-set `mailbox` claim, or else the person's email.
// `token` must be one this server received from the identity provider's token endpoint (sign-in or refresh), never one
// a browser sent: its payload is read without a signature check (see mailboxClaim).
export async function confirmMailbox(config, deps, token, subject) {
  const profile = await deps.userInfo(token, subject);
  const claimed = mailboxClaim(token);
  const problem = profileProblem(config, profile, claimed);
  if (problem) {
    throw Object.assign(new Error('Mail membership is required.'), { reason: problem });
  }
  const address = claimed ?? profile.email;
  const mailbox = await deps.jmapSession(token);
  const mailId = mailbox?.primaryAccounts?.['urn:ietf:params:jmap:mail'];
  const account = mailbox?.accounts?.[mailId];
  const mailboxProblem = mailbox?.username !== address ? 'mailbox-address-mismatch'
    : !account?.isPersonal ? 'mailbox-not-personal'
    : account.isReadOnly ? 'mailbox-read-only'
    : account.accountCapabilities?.['urn:ietf:params:jmap:submission'] && !sendingAllowed(config, address) ? 'sending-not-approved'
    : null;
  if (mailboxProblem) {
    throw Object.assign(new Error('A provisioned mailbox with approved capabilities is required.'), { reason: mailboxProblem });
  }
  return address;
}

// On each token refresh: the session keeps the mailbox it signed in to. If an admin removed or changed the link, the
// gate or this comparison fails and the caller ends the session (the person signs in again).
export async function confirmSameMailbox(config, deps, token, subject, expected) {
  const address = await confirmMailbox(config, deps, token, subject);
  if (address !== expected) throw Object.assign(new Error('The mailbox address changed.'), { reason: 'mailbox-changed' });
  return address;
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

// ---- Group mailboxes -------------------------------------------------------------------------------------------
// MailCraft reads mail from the session's PRIMARY mail account only, and wants every URL of a session on the
// session's own origin. So each group mailbox the person belongs to is offered as its own session at
// /jmap-group/<id>/session on this site: the real session fetched with the person's own bearer token, reduced
// to that one group account, with the API, download and upload URLs pointing back through /jmap-group/<id>/.
// Those forward to the mail server unchanged, still with the person's own token; the mail server decides access.

export const GROUP_PREFIX = '/jmap-group/';
const ACCOUNT_ID = /^[a-z0-9]{1,24}$/;
const MAIL = 'urn:ietf:params:jmap:mail';

// The group accounts a session offers: shared with the person, holding mail. Own account excluded.
export function groupAccountIds(session) {
  return Object.entries(session?.accounts ?? {})
    .filter(([id, account]) => ACCOUNT_ID.test(id) && account?.isPersonal === false && account?.accountCapabilities?.[MAIL])
    .map(([id]) => id);
}

// Rewrite the real session (from jmapBase, e.g. https://smtp.example/jmap/) into a session for one group,
// served under proxyBase (e.g. https://mail.example/jmap-group/<id>/). Returns null when the id is not one of
// the session's group accounts or the session's URLs are not under jmapBase.
export function groupSession(session, groupId, jmapBase, proxyBase, { allowSubmission = true } = {}) {
  if (!groupAccountIds(session).includes(groupId)) return null;
  const rebase = value => (typeof value === 'string' && value.startsWith(jmapBase) ? proxyBase + value.slice(jmapBase.length) : null);
  const apiUrl = rebase(session.apiUrl);
  const downloadUrl = rebase(session.downloadUrl);
  const uploadUrl = rebase(session.uploadUrl);
  if (!apiUrl || !downloadUrl || !uploadUrl) return null;
  const account = session.accounts[groupId];
  const primaryAccounts = {};
  for (const capability of Object.keys(session.primaryAccounts ?? {})) {
    if (account.accountCapabilities?.[capability]) primaryAccounts[capability] = groupId;
  }
  if (!primaryAccounts['urn:ietf:params:jmap:mail']) return null;
  const capabilities = allowSubmission ? GROUP_CAPABILITIES : GROUP_CAPABILITIES.filter(c => c !== 'urn:ietf:params:jmap:submission');
  const allowed = obj => Object.fromEntries(Object.entries(obj ?? {}).filter(([k]) => capabilities.includes(k)));
  return {
    capabilities: allowed(session.capabilities),
    accounts: { [groupId]: { ...account, accountCapabilities: allowed(account.accountCapabilities) } },
    primaryAccounts: allowed(primaryAccounts),
    username: session.username, apiUrl, downloadUrl, uploadUrl, state: session.state,
  };
}

// /jmap-group/<id>/<rest>: which group, and which kind of call. Anything else is refused.
export function parseGroupPath(path) {
  if (!path.startsWith(GROUP_PREFIX)) return null;
  const [id, ...rest] = path.slice(GROUP_PREFIX.length).split('/');
  if (!ACCOUNT_ID.test(id)) return null;
  const tail = rest.join('/');
  if (tail === 'session') return { id, kind: 'session', upstream: null };
  if (tail === '') return { id, kind: 'api', upstream: '' };
  // download/{accountId}/{blobId}/{name}, upload/{accountId}/ : only for this same group account
  if ((rest[0] === 'download' && rest.length === 4) || (rest[0] === 'upload' && rest.length === 3 && rest[2] === '')) {
    if (rest[1] !== id || rest.slice(1).some(part => part === '.' || part === '..' || /%(2f|5c|2e)/i.test(part) || !/^[\w.%~-]*$/.test(part))) return null;
    return { id, kind: rest[0], upstream: tail };
  }
  return null;
}

// What a group session may do: exactly the calls MailCraft's client makes, under the capabilities it needs.
export const GROUP_CAPABILITIES = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission'];
export const GROUP_METHODS = new Set(['Core/echo', 'Mailbox/get', 'Email/get', 'Email/query', 'Email/set', 'Email/import',
  'EmailSubmission/set', 'Identity/get', 'Thread/get']);

// The top-level arguments each allowed method may carry (RFC 8620/8621); "#" + one of them is a back-reference.
const METHOD_ARGS = {
  'Core/echo': null,
  'Mailbox/get': ['accountId', 'ids', 'properties'],
  'Identity/get': ['accountId', 'ids', 'properties'],
  'Thread/get': ['accountId', 'ids', 'properties'],
  'Email/get': ['accountId', 'ids', 'properties', 'bodyProperties', 'fetchTextBodyValues', 'fetchHTMLBodyValues',
    'fetchAllBodyValues', 'maxBodyValueBytes'],
  'Email/query': ['accountId', 'filter', 'sort', 'position', 'anchor', 'anchorOffset', 'limit', 'calculateTotal', 'collapseThreads'],
  'Email/set': ['accountId', 'ifInState', 'create', 'update', 'destroy'],
  'Email/import': ['accountId', 'ifInState', 'emails'],
  'EmailSubmission/set': ['accountId', 'ifInState', 'create', 'update', 'destroy', 'onSuccessUpdateEmail', 'onSuccessDestroyEmail'],
};

// Any key that reads as "accountid" once case, accents, spacing and lookalike letters are taken away.
const accountLike = key => key.normalize('NFKD').toLowerCase().replace(/[^a-z]/g, '').includes('accountid');
const plainAddress = value => typeof value === 'string' && value.length <= 254 && /^[^\s@<>"(),;:\\]+@[^\s@<>"(),;:\\]+$/.test(value);

// A submission may name only the email, the identity and an envelope whose sender is the group itself
// (MailCraft sends the envelope so that Bcc recipients reach the server).
function submissionProblem(args, groupEmail) {
  for (const sub of Object.values(args.create ?? {})) {
    if (!sub || typeof sub !== 'object' || Array.isArray(sub)) return 'bad-submission';
    if (Object.keys(sub).some(k => !['emailId', 'identityId', 'envelope'].includes(k))) return 'submission-key-not-allowed';
    // MailCraft always sends an envelope; without one the mail server would take the sender from the
    // message's own From or Sender header, which this guard does not see.
    const envelope = sub.envelope;
    if (envelope === undefined || envelope === null) return 'envelope-required';
    if (typeof envelope !== 'object' || Array.isArray(envelope) || Object.keys(envelope).some(k => !['mailFrom', 'rcptTo'].includes(k))) return 'bad-envelope';
    const from = envelope.mailFrom;
    if (!from || typeof from !== 'object' || Object.keys(from).some(k => !['email', 'parameters'].includes(k)) || (from.parameters ?? null) !== null) return 'bad-envelope';
    // Plain ASCII only before comparing: case folding must not turn a lookalike (a Kelvin sign) into the group.
    if (!groupEmail || typeof from.email !== 'string' || !/^[\x21-\x7e]+$/.test(from.email) ||
        from.email.toLowerCase() !== groupEmail.toLowerCase()) return 'envelope-sender-not-the-group';
    if (!Array.isArray(envelope.rcptTo) || !envelope.rcptTo.length || envelope.rcptTo.length > 1000) return 'bad-envelope';
    for (const rcpt of envelope.rcptTo) {
      if (!rcpt || typeof rcpt !== 'object' || Object.keys(rcpt).some(k => !['email', 'parameters'].includes(k)) ||
          (rcpt.parameters ?? null) !== null || !plainAddress(rcpt.email)) return 'bad-envelope';
    }
  }
  for (const change of Object.values(args.update ?? {})) {
    if (!change || typeof change !== 'object' || Object.keys(change).some(k => k !== 'undoStatus')) return 'submission-update-not-allowed';
  }
  return null;
}

// Why an API request through a group session is refused, as a fixed word, or null when it may go.
// options.groupEmail: the group's own address (the only allowed envelope sender);
// options.allowSubmission: whether this group may send at all (the MAIL_SENDING_ACCOUNTS gate).
export function groupApiProblem(request, groupId, { groupEmail = null, allowSubmission = true } = {}) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return 'not-an-object';
  if (Object.keys(request).some(k => !['using', 'methodCalls'].includes(k))) {
    return request.createdIds !== undefined ? 'created-ids-not-allowed' : 'request-key-not-allowed';
  }
  const using = request.using;
  if (!Array.isArray(using) || !using.every(c => GROUP_CAPABILITIES.includes(c)) ||
      !using.includes('urn:ietf:params:jmap:core') || !using.includes('urn:ietf:params:jmap:mail')) return 'capability-not-allowed';
  if (!allowSubmission && using.includes('urn:ietf:params:jmap:submission')) return 'sending-not-approved';
  if (!Array.isArray(request.methodCalls) || !request.methodCalls.length || request.methodCalls.length > 64) return 'bad-method-calls';
  for (const call of request.methodCalls) {
    if (!Array.isArray(call) || call.length !== 3 || typeof call[0] !== 'string' || typeof call[2] !== 'string') return 'bad-method-call';
    const [name, args] = call;
    if (!GROUP_METHODS.has(name)) return 'method-not-allowed';
    if (!args || typeof args !== 'object' || Array.isArray(args)) return 'bad-arguments';
    if (name === 'EmailSubmission/set' && !allowSubmission) return 'sending-not-approved';
    const allowed = METHOD_ARGS[name];
    if (allowed) {
      // The account must be named at the top, exactly, as this group.
      if (args.accountId !== groupId) return Object.hasOwn(args, 'accountId') ? 'other-account' : 'no-account-named';
      for (const key of Object.keys(args)) {
        const bare = key.startsWith('#') ? key.slice(1) : key;
        if (!allowed.includes(bare)) return 'argument-not-allowed';
        if (key.startsWith('#') && bare === 'accountId') return 'account-back-reference';
      }
    }
    // Nowhere else, at any depth, may anything name an account (also lookalike keys).
    let problem = null;
    const walk = (value, depth) => {
      if (problem || value === null || typeof value !== 'object') return;
      if (depth > 12) { problem = 'too-deep'; return; }
      for (const [key, inner] of Object.entries(value)) {
        if (accountLike(key) && !(allowed && depth === 0 && key === 'accountId')) {
          problem = key.startsWith('#') ? 'account-back-reference' : (inner === groupId ? 'account-key-not-allowed' : 'other-account');
          return;
        }
        walk(inner, depth + 1);
      }
    };
    walk(args, 0);
    if (problem) return problem;
    if (name === 'EmailSubmission/set') {
      const sp = submissionProblem(args, groupEmail);
      if (sp) return sp;
    }
  }
  return null;
}

export function apiRequestStaysInGroup(request, groupId) {
  return groupApiProblem(request, groupId) === null;
}

// The accounts handed to MailCraft: the person's own first, then each group by name.
export function mailAccounts(own, groups, title, siteOrigin) {
  const sorted = [...groups].sort((a, b) => a.email.localeCompare(b.email));
  return [
    { email: own.email, session: own.session, bearer: true, name: title },
    ...sorted.map(group => ({
      email: group.email, bearer: true, name: `${group.email.split('@')[0]} (group)`,
      session: `${siteOrigin}${GROUP_PREFIX}${group.id}/session`,
    })),
  ];
}

// What the page hands the bridge: the person's own mailbox exactly as before, plus `groups` only when there are some.
export function hostedMailbox({ email, binding }, groups, { title, jmapHref, siteOrigin }) {
  const hosted = { email, session: jmapHref, bearer: true, name: title, binding };
  if (groups.length) hosted.groups = mailAccounts(hosted, groups, title, siteOrigin).slice(1);
  return hosted;
}

// The mail-server URL a proxied call goes to: always under the configured JMAP base, or null. A second guard
// behind parseGroupPath, so no path can ever point the proxy at another host or another part of the server.
export function upstreamUrl(jmapBase, upstream) {
  if (typeof upstream !== 'string' || /^[a-z][a-z0-9+.-]*:|^\/\/|\\/i.test(upstream)) return null;
  let target;
  try { target = new URL(upstream, jmapBase); } catch { return null; }
  const base = new URL(jmapBase);
  return target.origin === base.origin && target.pathname.startsWith(base.pathname) && !target.username && !target.password ? target : null;
}

// Which live MailCraft session issued a bearer token. The group proxy accepts only tokens this server handed
// to a signed-in (gated) session: its current one and the one before it (so a refresh in flight still works),
// each only until it expires, and never again once the mail server has refused it.
export function createTokenIndex() {
  const byHash = new Map();      // hash -> { sessionId, expiresAt }
  const bySession = new Map();   // session id -> [current hash, previous hash]
  return {
    issue(sessionId, hash, expiresAt) {
      const [current] = bySession.get(sessionId) ?? [];
      const keep = current && current !== hash && byHash.has(current) ? [hash, current] : [hash];
      for (const old of bySession.get(sessionId) ?? []) if (!keep.includes(old)) byHash.delete(old);
      bySession.set(sessionId, keep);
      byHash.set(hash, { sessionId, expiresAt });
    },
    lookup(hash, now) {
      const entry = byHash.get(hash);
      if (!entry || !(entry.expiresAt > now) || !(bySession.get(entry.sessionId) ?? []).includes(hash)) return null;
      return entry.sessionId;
    },
    // The mail server refused this token: it opens nothing here again.
    drop(hash) {
      const entry = byHash.get(hash);
      if (!entry) return;
      byHash.delete(hash);
      const left = (bySession.get(entry.sessionId) ?? []).filter(h => h !== hash);
      if (left.length) bySession.set(entry.sessionId, left); else bySession.delete(entry.sessionId);
    },
    forget(sessionId) {
      for (const h of bySession.get(sessionId) ?? []) byHash.delete(h);
      bySession.delete(sessionId);
    },
    size() { return byHash.size; },
  };
}

// A promise's value if it settles within ms, otherwise fallback() (the promise keeps running).
export async function within(promise, ms, fallback) {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve(fallback()), ms); });
  try { return await Promise.race([promise, late]); } finally { clearTimeout(timer); }
}
