import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanCredentialId, cleanDescription, confirmMailbox, decorateUpstream, loadConfig, profileAllowed, securityHeaders, switcherMarkup,
  FRAMED_REMOVE, addNonce, denialReason, profileProblem, mailboxClaim, confirmSameMailbox,
} from './lib.mjs';

const env = {
  MAIL_ORIGIN: 'https://mail.example.test',
  MAIL_ISSUER: 'https://login.example.test/auth/v1/',
  MAIL_JMAP_SESSION: 'https://jmap.example.test/jmap/session',
  MAIL_CLIENT_ID: 'mail-client',
  MAIL_GROUP: 'mail-users',
  MAIL_DOMAIN: 'lefthanddev.com',
};
const config = loadConfig(env);
const member = { email: 'ada@lefthanddev.com', email_verified: true, groups: ['mail-users'] };
const mailbox = (email = 'ada@lefthanddev.com', capabilities = {}) => ({
  username: email,
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'a' },
  accounts: { a: { isPersonal: true, isReadOnly: false, accountCapabilities: capabilities } },
});

test('settings are required and validated', () => {
  assert.throws(() => loadConfig({ ...env, MAIL_CLIENT_ID: '' }), /Missing settings: MAIL_CLIENT_ID/);
  assert.throws(() => loadConfig({ ...env, MAIL_ORIGIN: 'http://mail.example.test' }), /HTTPS/);
  assert.equal(loadConfig({ ...env, MAIL_ORIGIN: 'http://mail.example.test', MAIL_DEVELOPMENT: '1' }).site.protocol, 'http:');
  assert.throws(() => loadConfig({ ...env, MAIL_FRAME_ANCESTORS: 'https://drive.example.test/path' }), /origin with no path/);
  assert.throws(() => loadConfig({ ...env, MAIL_FRAME_ANCESTORS: 'http://drive.example.test' }), /HTTPS/);
  assert.throws(() => loadConfig({ ...env, MAIL_FRAME_ANCESTORS: '*' }), /URL/);
  assert.throws(() => loadConfig({ ...env, MAIL_DOMAIN: 'lefthanddev.com/x' }), /domain name/);
});

test('only verified members with an address on the mail domain pass the profile gate', () => {
  assert.equal(profileAllowed(config, member), true);
  assert.equal(profileAllowed(config, { ...member, email_verified: false }), false);
  assert.equal(profileAllowed(config, { ...member, email_verified: 'true' }), false);
  assert.equal(profileAllowed(config, { ...member, email: 'svc@app-one.example' }), false);
  assert.equal(profileAllowed(config, { ...member, email: 'ada@lefthanddev.com.evil.test' }), false);
  assert.equal(profileAllowed(config, { ...member, email: 'ada@lefthanddevXcom' }), false);
  assert.equal(profileAllowed(config, { ...member, email: 'Ada@lefthanddev.com' }), false);
  assert.equal(profileAllowed(config, { ...member, groups: [] }), false);
  assert.equal(profileAllowed(config, { ...member, groups: 'mail-users' }), false);
  // Rauthy's client restriction is a prefix match; the server must insist on the exact group.
  assert.equal(profileAllowed(config, { ...member, groups: ['mail-users-pilot'] }), false);
  assert.equal(profileAllowed(config, { ...member, groups: ['mail-users-plus'] }), false);
});

test('a refused profile never reaches the mail server (Stalwart would create the mailbox)', async () => {
  for (const profile of [
    { ...member, email: 'svc@app-one.example' },
    { ...member, email_verified: false },
    { ...member, groups: ['mail-users-pilot'] },
  ]) {
    let jmapCalls = 0;
    await assert.rejects(confirmMailbox(config, {
      userInfo: async () => profile,
      jmapSession: async () => { jmapCalls += 1; return mailbox(profile.email); },
    }, 'token', 'sub'), /membership/);
    assert.equal(jmapCalls, 0, profile.email);
  }
});

test('the mailbox must belong to the same address and be writable', async () => {
  const deps = session => ({ userInfo: async () => member, jmapSession: async () => session });
  assert.equal(await confirmMailbox(config, deps(mailbox()), 't', 's'), 'ada@lefthanddev.com');
  await assert.rejects(confirmMailbox(config, deps(mailbox('bob@lefthanddev.com')), 't', 's'), /provisioned/);
  const readOnly = mailbox(); readOnly.accounts.a.isReadOnly = true;
  await assert.rejects(confirmMailbox(config, deps(readOnly), 't', 's'), /provisioned/);
  const shared = mailbox(); shared.accounts.a.isPersonal = false;
  await assert.rejects(confirmMailbox(config, deps(shared), 't', 's'), /provisioned/);
});

test('sending is allowed for everyone by default, or only for listed accounts', async () => {
  const sender = mailbox('ada@lefthanddev.com', { 'urn:ietf:params:jmap:submission': {} });
  const deps = { userInfo: async () => member, jmapSession: async () => sender };
  assert.equal(await confirmMailbox(config, deps, 't', 's'), 'ada@lefthanddev.com');
  const listed = loadConfig({ ...env, MAIL_SENDING_ACCOUNTS: 'zed@lefthanddev.com' });
  await assert.rejects(confirmMailbox(listed, deps, 't', 's'), /provisioned/);
  const both = loadConfig({ ...env, MAIL_SENDING_ACCOUNTS: 'zed@lefthanddev.com, ada@lefthanddev.com' });
  assert.equal(await confirmMailbox(both, deps, 't', 's'), 'ada@lefthanddev.com');
});

test('framing is denied unless exactly the configured parent may frame', () => {
  const closed = securityHeaders(config, 'n');
  assert.match(closed['Content-Security-Policy'], /frame-ancestors 'none';/);
  assert.equal(closed['X-Frame-Options'], 'DENY');
  const drive = loadConfig({ ...env, MAIL_FRAME_ANCESTORS: 'https://drive.example.test' });
  const open = securityHeaders(drive, 'n');
  assert.match(open['Content-Security-Policy'], /frame-ancestors https:\/\/drive\.example\.test;/);
  assert.doesNotMatch(open['Content-Security-Policy'], /frame-ancestors[^;]*(\*|'self'|http:)/);
  assert.equal(open['X-Frame-Options'], undefined);
  assert.match(open['Content-Security-Policy'], /script-src 'nonce-n' 'strict-dynamic' 'wasm-unsafe-eval';/);
  assert.match(open['Content-Security-Policy'], /connect-src 'self' https:\/\/jmap\.example\.test;/);
});

test('app password names and ids are checked', () => {
  assert.equal(cleanDescription('  My   phone '), 'My phone');
  assert.equal(cleanDescription(''), null);
  assert.equal(cleanDescription('x'.repeat(65)), null);
  assert.equal(cleanDescription('<script>'), null);
  assert.equal(cleanDescription(42), null);
  assert.equal(cleanCredentialId('b'), 'b');
  assert.equal(cleanCredentialId('../x'), null);
  assert.equal(cleanCredentialId(['b']), null);
});

test('mail apps are told the configured host, defaulting to the JMAP host', () => {
  assert.equal(config.clientHost, 'jmap.example.test');
  assert.equal(loadConfig({ ...env, MAIL_CLIENT_HOST: 'smtp.lefthanddev.com' }).clientHost, 'smtp.lefthanddev.com');
  assert.throws(() => loadConfig({ ...env, MAIL_CLIENT_HOST: 'smtp.lefthanddev.com/x' }), /host name/);
  assert.throws(() => loadConfig({ ...env, MAIL_CLIENT_HOST: '<b>' }), /host name/);
});

test('the upstream page gets the progress loader, or stays untouched if its shape changed', () => {
  const page = `<script type="module">
import init, * as bindings from './mailcraft-web-abc.js';
const wasm = await init({ module_or_path: './mailcraft-web-abc_bg.wasm' });
</script><link rel="preload" href="./mailcraft-web-abc_bg.wasm" crossorigin="anonymous" as="fetch" type="application/wasm"></head>
<body><div id="mailcraft_loading">Loading MailCraft&hellip;</div></body>`;
  const { markup, decorated } = decorateUpstream(page, 43633101);
  assert.equal(decorated, true);
  assert.match(markup, /init\(\{ module_or_path: await window\.lhdWasmSource\('\.\/mailcraft-web-abc_bg\.wasm', 43633101\) \}\)/);
  assert.doesNotMatch(markup, /rel="preload"[^>]*_bg\.wasm/);
  assert.match(markup, /<progress id="lhd-progress"/);
  const changed = page.replace("init({ module_or_path: './mailcraft-web-abc_bg.wasm' })", 'init()');
  assert.deepEqual(decorateUpstream(changed, 43633101), { markup: changed, decorated: false });
  assert.equal(decorateUpstream(page, 0).decorated, false);
});

test('the app switcher is only loaded as a pinned release with its hash', () => {
  const hash = 'sha384-' + 'A'.repeat(64);
  assert.equal(config.switcher, null);
  assert.deepEqual(switcherMarkup(config, 'n', 'ada@lefthanddev.com'), { tag: '', placeholder: '' });
  const pinned = loadConfig({ ...env, MAIL_SWITCHER_SRC: 'https://lefthanddev.com/switcher/v1.2.0.js', MAIL_SWITCHER_INTEGRITY: hash });
  const { tag, placeholder } = switcherMarkup(pinned, 'n0nce', 'ada@lefthanddev.com');
  assert.match(tag, /^<script nonce="n0nce" src="https:\/\/lefthanddev\.com\/switcher\/v1\.2\.0\.js" integrity="sha384-A{64}" crossorigin="anonymous" defer><\/script>$/);
  assert.match(placeholder, /data-lhd-switcher data-current="mail" data-email="ada@lefthanddev\.com" data-signout/);
  // Inside the Drive's Mail tab (a frame) mail drops its own switcher; the nonce lets the snippet run.
  assert.ok(placeholder.endsWith(`<script nonce="n0nce">${FRAMED_REMOVE}</script>`), 'framed-removal snippet follows the placeholder');
  for (const src of ['https://lefthanddev.com/switcher/v1.js', 'https://lefthanddev.com/switcher/latest.js', 'http://lefthanddev.com/switcher/v1.2.0.js',
                     'https://evil.example/switcher/v1.2.0.js', 'https://lefthanddev.com/switcher/v1.2.0.js?x']) {
    assert.throws(() => loadConfig({ ...env, MAIL_SWITCHER_SRC: src, MAIL_SWITCHER_INTEGRITY: hash }), /pinned release/, src);
  }
  assert.throws(() => loadConfig({ ...env, MAIL_SWITCHER_SRC: 'https://lefthanddev.com/switcher/v1.2.0.js' }), /sha384/);
  assert.throws(() => loadConfig({ ...env, MAIL_SWITCHER_SRC: 'https://lefthanddev.com/switcher/v1.2.0.js', MAIL_SWITCHER_INTEGRITY: 'sha256-abc' }), /sha384/);
  assert.match(switcherMarkup(pinned, 'n', '"><script>').placeholder, /data-email="&quot;&gt;&lt;script&gt;"/);
});

test('every script gets the page nonce exactly once (a duplicate nonce makes the browser refuse the script)', () => {
  const hash = 'sha384-' + 'A'.repeat(64);
  const pinned = loadConfig({ ...env, MAIL_SWITCHER_SRC: 'https://lefthanddev.com/switcher/v1.2.0.js', MAIL_SWITCHER_INTEGRITY: hash });
  const { placeholder } = switcherMarkup(pinned, 'N', 'ada@lefthanddev.com');
  const page = `<head><script type="module">import x</script></head><body><nav>${placeholder}</nav><script>const a = 1;</script><scripted-not-a-tag></scripted-not-a-tag></body>`;
  const out = addNonce(page, 'N');
  const tags = out.match(/<script\b[^>]*>/g);
  assert.equal(tags.length, 3);
  for (const tag of tags) assert.equal((tag.match(/\snonce=/g) || []).length, 1, tag);
  assert.match(out, /<script nonce="N" type="module">/);
  assert.match(out, /<script nonce="N">if \(window\.top !== window\.self\)/);
  assert.match(out, /<scripted-not-a-tag>/);
});

test('a refused sign-in names the failing check, never the address or free text', async () => {
  assert.equal(profileProblem(config, member), null);
  assert.equal(profileProblem(config, { ...member, email_verified: false }), 'email-not-verified');
  assert.equal(profileProblem(config, { ...member, email: 'svc@app-one.example' }), 'address-not-on-mail-domain');
  assert.equal(profileProblem(config, { ...member, groups: ['mail-users-pilot'] }), 'not-in-mail-group');
  const refused = async (profile, session) => {
    try { await confirmMailbox(config, { userInfo: async () => profile, jmapSession: async () => session }, 't', 's'); }
    catch (error) { return denialReason(error); }
    return 'allowed';
  };
  assert.equal(await refused({ ...member, groups: [] }, mailbox()), 'not-in-mail-group');
  assert.equal(await refused(member, mailbox('bob@lefthanddev.com')), 'mailbox-address-mismatch');
  const readOnly = mailbox(); readOnly.accounts.a.isReadOnly = true;
  assert.equal(await refused(member, readOnly), 'mailbox-read-only');
  const listed = loadConfig({ ...env, MAIL_SENDING_ACCOUNTS: 'zed@lefthanddev.com' });
  const sender = mailbox('ada@lefthanddev.com', { 'urn:ietf:params:jmap:submission': {} });
  assert.equal(await (async () => { try { await confirmMailbox(listed, { userInfo: async () => member, jmapSession: async () => sender }, 't', 's'); } catch (e) { return denialReason(e); } })(), 'sending-not-approved');
  assert.equal(denialReason(Object.assign(new Error('x'), { code: 'OAUTH_RESPONSE_BODY_ERROR', error: 'invalid_grant', status: 400 })), 'OAUTH_RESPONSE_BODY_ERROR invalid_grant http-400');
  assert.equal(denialReason(Object.assign(new Error('ada@lefthanddev.com is bad'), { error: 'ada@lefthanddev.com token=abc def' })), 'Error');
  assert.doesNotMatch(denialReason({ reason: 'ada@lefthanddev.com', code: 'a b' }), /@|\s/);
});

// A token whose payload is `claims` (the signature part is never read here; the mail server verifies it).
const jwt = claims => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.');
const client = { email: 'jane@example.org', email_verified: true, groups: ['mail-users'] };

test('the mailbox claim is read like the mail server reads it: an address, or else the email', () => {
  assert.equal(mailboxClaim(jwt({ mailbox: 'hello@theirshop.test' })), 'hello@theirshop.test');
  assert.equal(mailboxClaim(jwt({ email: 'ada@lefthanddev.com' })), null);
  assert.equal(mailboxClaim(jwt({ mailbox: '' })), null);
  assert.equal(mailboxClaim(jwt({ mailbox: 'no-at-sign' })), null);
  assert.equal(mailboxClaim(jwt({ mailbox: ['hello@theirshop.test'] })), null);
  assert.equal(mailboxClaim(jwt({ custom: { mailbox: 'hello@theirshop.test' } })), null, 'only the root claim counts');
  assert.equal(mailboxClaim(jwt([1, 2])), null);
  for (const bad of [undefined, null, '', 'opaque-token', 'a.b', 'a.!!!.c', 'a.b.c.d']) assert.equal(mailboxClaim(bad), null, String(bad));
});

test('a client signs in with their own account and reads only the admin-linked mailbox', async () => {
  const token = jwt({ mailbox: 'hello@theirshop.test' });
  const deps = session => ({ userInfo: async () => client, jmapSession: async () => session });
  assert.equal(await confirmMailbox(config, deps(mailbox('hello@theirshop.test')), token, 's'), 'hello@theirshop.test');
  // the mail server must have opened exactly that mailbox, personal and writable
  await assert.rejects(confirmMailbox(config, deps(mailbox('jane@example.org')), token, 's'), /provisioned/);
  await assert.rejects(confirmMailbox(config, deps(mailbox('ada@lefthanddev.com')), token, 's'), /provisioned/);
  const shared = mailbox('hello@theirshop.test'); shared.accounts.a.isPersonal = false;
  await assert.rejects(confirmMailbox(config, deps(shared), token, 's'), /provisioned/);
  // without the claim, the same account gets exactly today's answer: refused before any mail server call
  let calls = 0;
  await assert.rejects(confirmMailbox(config, { userInfo: async () => client, jmapSession: async () => { calls += 1; return mailbox('jane@example.org'); } }, jwt({}), 's'), /membership/);
  assert.equal(calls, 0);
});

test('the claim never skips the verified-email and exact-group checks, and must be a plain address', async () => {
  const good = 'hello@theirshop.test';
  assert.equal(profileProblem(config, client, good), null);
  assert.equal(profileProblem(config, { ...client, email_verified: false }, good), 'email-not-verified');
  assert.equal(profileProblem(config, { ...client, groups: ['mail-users-pilot'] }, good), 'not-in-mail-group');
  assert.equal(profileProblem(config, { ...client, groups: [] }, good), 'not-in-mail-group');
  for (const bad of ['Hello@theirshop.test', 'hello@theirshop', 'a b@theirshop.test', 'hello@theirshop.test.', '"x"@theirshop.test', 'hello@-shop.test', 'x@y@theirshop.test', `${'a'.repeat(250)}@b.test`]) {
    assert.equal(profileProblem(config, client, bad), 'bad-mailbox-claim', bad);
  }
  for (const profile of [{ ...client, email_verified: false }, { ...client, groups: ['mail-users-plus'] }]) {
    let calls = 0;
    await assert.rejects(confirmMailbox(config, { userInfo: async () => profile, jmapSession: async () => { calls += 1; return mailbox(good); } }, jwt({ mailbox: good }), 's'), /membership/);
    assert.equal(calls, 0, 'refused before the mail server, which would create the mailbox');
  }
});

test('staff are unchanged: no claim, or a claim equal to their own address', async () => {
  const deps = { userInfo: async () => member, jmapSession: async () => mailbox() };
  assert.equal(await confirmMailbox(config, deps, jwt({ email: member.email }), 's'), 'ada@lefthanddev.com');
  assert.equal(await confirmMailbox(config, deps, jwt({ mailbox: 'ada@lefthanddev.com' }), 's'), 'ada@lefthanddev.com');
  assert.equal(await confirmMailbox(config, deps, jwt({ mailbox: '' }), 's'), 'ada@lefthanddev.com');
  assert.equal(await confirmMailbox(config, deps, 'opaque', 's'), 'ada@lefthanddev.com');
});

test('sending approval is keyed on the mailbox address, not the sign-in email', async () => {
  const sender = mailbox('hello@theirshop.test', { 'urn:ietf:params:jmap:submission': {} });
  const deps = { userInfo: async () => client, jmapSession: async () => sender };
  const token = jwt({ mailbox: 'hello@theirshop.test' });
  await assert.rejects(confirmMailbox(loadConfig({ ...env, MAIL_SENDING_ACCOUNTS: 'jane@example.org' }), deps, token, 's'), /provisioned/);
  assert.equal(await confirmMailbox(loadConfig({ ...env, MAIL_SENDING_ACCOUNTS: 'hello@theirshop.test' }), deps, token, 's'), 'hello@theirshop.test');
});

test('a link can never hand someone a staff mailbox on the mail domain', async () => {
  assert.equal(profileProblem(config, client, 'ada@lefthanddev.com'), 'own-domain-mailbox-claim');
  assert.equal(profileProblem(config, member, 'ada@lefthanddev.com'), null, 'staff linked to themselves is fine');
  assert.equal(profileProblem(config, member, 'bob@lefthanddev.com'), 'own-domain-mailbox-claim');
  let calls = 0;
  await assert.rejects(confirmMailbox(config, { userInfo: async () => client, jmapSession: async () => { calls += 1; return mailbox('ada@lefthanddev.com'); } },
    jwt({ mailbox: 'ada@lefthanddev.com' }), 's'), /membership/);
  assert.equal(calls, 0, 'refused before the mail server');
});

test('on refresh the session keeps its mailbox: an unlinked or relinked person signs in again', async () => {
  const deps = (profile, user) => {
    const d = { calls: 0, userInfo: async () => profile, jmapSession: async () => { d.calls += 1; return mailbox(user); } };
    return d;
  };
  const linked = jwt({ mailbox: 'hello@theirshop.test' });
  assert.equal(await confirmSameMailbox(config, deps(client, 'hello@theirshop.test'), linked, 's', 'hello@theirshop.test'), 'hello@theirshop.test');
  // the admin removed the link: the person's own email is not on the mail domain, refused before any mail server call
  const removed = deps(client, 'jane@example.org');
  await assert.rejects(confirmSameMailbox(config, removed, jwt({}), 's', 'hello@theirshop.test'), /membership/);
  assert.equal(removed.calls, 0);
  // the admin pointed it at another client mailbox
  await assert.rejects(confirmSameMailbox(config, deps(client, 'info@othershop.test'), jwt({ mailbox: 'info@othershop.test' }), 's', 'hello@theirshop.test'), /address changed/);
  // a staff member linked to a client mailbox mid-session
  await assert.rejects(confirmSameMailbox(config, deps(member, 'hello@theirshop.test'), jwt({ mailbox: 'hello@theirshop.test' }), 's', 'ada@lefthanddev.com'), /address changed/);
  // nothing changed for staff
  assert.equal(await confirmSameMailbox(config, deps(member, 'ada@lefthanddev.com'), jwt({}), 's', 'ada@lefthanddev.com'), 'ada@lefthanddev.com');
});

test('profileAllowed follows the claim too', () => {
  assert.equal(profileAllowed(config, client), false);
  assert.equal(profileAllowed(config, client, 'hello@theirshop.test'), true);
  assert.equal(profileAllowed(config, client, 'ada@lefthanddev.com'), false);
});

test('no link may point at any of our own domains, only at the person\'s own address there', () => {
  const ours = loadConfig({ ...env, MAIL_OWN_DOMAINS: 'app-one.example, Mail.Example.test,app-two.example' });
  for (const bad of ['admin@mail.example.test', 'support@app-one.example', 'ada@lefthanddev.com', 'x@app-two.example']) {
    assert.equal(profileProblem(ours, client, bad), 'own-domain-mailbox-claim', bad);
  }
  assert.equal(profileProblem(ours, client, 'hello@theirshop.test'), null);
  assert.equal(profileProblem(ours, client, 'support@app-one.example.theirshop.test'), null, 'a client subdomain is not ours');
  assert.equal(profileProblem(ours, { ...client, email: 'support@app-one.example' }, 'support@app-one.example'), null, 'own address is fine');
  // without MAIL_OWN_DOMAINS only the mail domain is protected
  assert.equal(profileProblem(config, client, 'support@app-one.example'), null);
  assert.throws(() => loadConfig({ ...env, MAIL_OWN_DOMAINS: 'app-one.example, not a domain' }), /MAIL_OWN_DOMAINS/);
});
