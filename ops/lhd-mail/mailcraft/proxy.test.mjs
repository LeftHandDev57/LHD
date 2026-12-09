// The group proxy against a stand-in mail server: what is forwarded, what is refused before it gets there.
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createGroupMail } from './groups.mjs';
import { hostedMailbox } from './lib.mjs';

const MAIL = 'urn:ietf:params:jmap:mail';
const SUB = 'urn:ietf:params:jmap:submission';
const TOKEN_A = 'member-token-aaaaaaaaaaaaaaaa';   // in group y
const TOKEN_B = 'nogroup-token-bbbbbbbbbbbbbbbb';  // in no group

async function standIn() {
  const seen = [];
  const members = { [TOKEN_A]: ['y'], [TOKEN_B]: [] };
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    if (!(token in members)) { res.writeHead(401); res.end(); return; }
    const base = `http://127.0.0.1:${server.address().port}/jmap/`;
    if (req.url === '/jmap/session') {
      const accounts = { f: { name: 'ada@example.test', isPersonal: true, isReadOnly: false, accountCapabilities: { [MAIL]: {}, [SUB]: {} } } };
      for (const g of members[token]) {
        accounts[g] = { name: 'ada@example.test', isPersonal: false, isReadOnly: false,
          accountCapabilities: { [MAIL]: {}, [SUB]: {}, 'urn:ietf:params:jmap:principals:owner': { principalId: g } } };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ capabilities: { 'urn:ietf:params:jmap:core': {} }, accounts, primaryAccounts: { [MAIL]: 'f', [SUB]: 'f' },
        username: 'ada@example.test', state: 's', apiUrl: base, downloadUrl: base + 'download/{accountId}/{blobId}/{name}?accept={type}',
        uploadUrl: base + 'upload/{accountId}/', eventSourceUrl: base + 'eventsource/' }));
      return;
    }
    if (req.url === '/jmap/' && req.method === 'POST') {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const call = body.methodCalls[0];
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'leak=1' });
      if (call[0] === 'Principal/get') {
        res.end(JSON.stringify({ methodResponses: [['Principal/get', { list: call[1].ids.map(id => ({ id, email: 'Social-Archive@example.test', type: 'group' })) }, call[2]]] }));
      } else res.end(JSON.stringify({ methodResponses: [[call[0], { accountId: call[1].accountId, list: [] }, call[2]]] }));
      return;
    }
    if (req.url.startsWith('/jmap/download/')) { res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment', 'X-Secret': 'no' }); res.end('PDF'); return; }
    if (req.url.startsWith('/jmap/upload/')) { res.writeHead(201, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ size: chunks.reduce((n, c) => n + c.length, 0) })); return; }
    res.writeHead(404); res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, seen, members, jmap: new URL(`http://127.0.0.1:${server.address().port}/jmap/session`) };
}

async function proxy(options) {
  const logs = [];
  const group = createGroupMail({ siteOrigin: 'https://mail.example.test', log: (...a) => logs.push(a.join(' ')), ...options });
  const server = createServer((req, res) => group.handle(req, res, new URL(req.url, 'https://mail.example.test')).then(handled => { if (!handled) { res.writeHead(418); res.end(); } }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const call = (method, path, { token, body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: server.address().port, method, path,
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers } }, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    req.end();
  });
  return { server, call, logs, group };
}

test('group session: only for a token that belongs to the group, and never for the own account', async () => {
  const up = await standIn(); const p = await proxy({ jmap: up.jmap });
  try {
    const ok = await p.call('GET', '/jmap-group/y/session', { token: TOKEN_A });
    assert.equal(ok.status, 200);
    const s = JSON.parse(ok.body);
    assert.equal(s.apiUrl, 'https://mail.example.test/jmap-group/y/');
    assert.deepEqual(Object.keys(s.accounts), ['y']);
    assert.equal(s.primaryAccounts[MAIL], 'y');
    assert.equal(s.eventSourceUrl, undefined);
    assert.equal((await p.call('GET', '/jmap-group/y/session', { token: TOKEN_B })).status, 404, 'not a member');
    assert.equal((await p.call('GET', '/jmap-group/f/session', { token: TOKEN_A })).status, 404, 'own account is not proxied');
    assert.equal((await p.call('GET', '/jmap-group/y/session')).status, 401, 'no bearer');
    assert.equal((await p.call('GET', '/jmap-group/y/session', { token: 'unknown-token-cccccccccccccc' })).status, 401, 'rejected bearer');
  } finally { p.server.close(); up.server.close(); }
});

test('API calls: allowed ones are forwarded with only the bearer and JSON headers; refused ones never reach the mail server', async () => {
  const up = await standIn(); const p = await proxy({ jmap: up.jmap });
  try {
    const good = { using: ['urn:ietf:params:jmap:core', MAIL], methodCalls: [['Mailbox/get', { accountId: 'y' }, 'a']] };
    const r = await p.call('POST', '/jmap-group/y/', { token: TOKEN_A, body: good, headers: { 'Content-Type': 'application/json', Cookie: '__Host-mailcraft_session=s', 'X-Forwarded-For': '1.2.3.4' } });
    assert.equal(r.status, 200);
    assert.equal(r.headers['set-cookie'], undefined, 'no cookie from the mail server comes back');
    const forwarded = up.seen.filter(x => x.url === '/jmap/' && x.method === 'POST').at(-1);
    assert.deepEqual(JSON.parse(forwarded.body), good);
    assert.equal(forwarded.headers.cookie, undefined);
    assert.equal(forwarded.headers['x-forwarded-for'], undefined);
    assert.equal(forwarded.headers.authorization, 'Bearer ' + TOKEN_A);
    const before = up.seen.length;
    for (const bad of [
      { using: ['urn:ietf:params:jmap:core', MAIL], methodCalls: [['Mailbox/get', { accountId: 'f' }, 'a']] },
      { using: ['urn:ietf:params:jmap:core', MAIL], methodCalls: [['Email/copy', { fromAccountId: 'f', accountId: 'y' }, 'a']] },
      { using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:contacts'], methodCalls: [['Mailbox/get', { accountId: 'y' }, 'a']] },
    ]) {
      assert.equal((await p.call('POST', '/jmap-group/y/', { token: TOKEN_A, body: bad })).status, 403);
    }
    assert.equal((await p.call('POST', '/jmap-group/y/', { token: TOKEN_A, body: 'not json' })).status, 400);
    const sessionFetches = up.seen.slice(before).filter(x => x.url !== '/jmap/session');
    assert.equal(sessionFetches.length, 0, 'nothing refused reached the mail server');
    const big = await proxy({ jmap: up.jmap, apiLimit: 100 });
    try {
      assert.equal((await big.call('POST', '/jmap-group/y/', { token: TOKEN_A, body: { ...good, pad: 'x'.repeat(200) } })).status, 400);
    } finally { big.server.close(); }
  } finally { p.server.close(); up.server.close(); }
});

test('download and upload: only this group\'s paths, a fixed query, and only safe response headers', async () => {
  const up = await standIn(); const p = await proxy({ jmap: up.jmap, uploadLimit: 1000 });
  try {
    const d = await p.call('GET', '/jmap-group/y/download/y/b1/report.pdf?accept=application/pdf', { token: TOKEN_A });
    assert.equal(d.status, 200); assert.equal(d.body, 'PDF');
    assert.equal(d.headers['x-secret'], undefined);
    assert.equal(up.seen.at(-1).url, '/jmap/download/y/b1/report.pdf?accept=application%2Fpdf');
    for (const path of ['/jmap-group/y/download/f/b1/x', '/jmap-group/y/download/y/b1/x?accept=a/b&other=1', '/jmap-group/y/download/y/%2e%2e/x', '/jmap-group/y/eventsource/']) {
      const before = up.seen.length;
      assert.notEqual((await p.call('GET', path, { token: TOKEN_A })).status, 200, path);
      assert.ok(up.seen.slice(before).every(x => x.url === '/jmap/session'), `${path} reached the mail server`);
    }
    const u = await p.call('POST', '/jmap-group/y/upload/y/', { token: TOKEN_A, body: Buffer.alloc(500), headers: { 'Content-Type': 'image/png' } });
    assert.equal(u.status, 201); assert.equal(JSON.parse(u.body).size, 500);
    assert.equal((await p.call('POST', '/jmap-group/y/upload/y/', { token: TOKEN_A, body: Buffer.alloc(5000) })).status, 413);
    assert.notEqual((await p.call('POST', '/jmap-group/y/upload/f/', { token: TOKEN_A, body: 'x' })).status, 201);
  } finally { p.server.close(); up.server.close(); }
});

test('leaving a group ends access once the 60 s session cache expires', async () => {
  const up = await standIn(); let clock = 1_000_000;
  const p = await proxy({ jmap: up.jmap, now: () => clock });
  try {
    assert.equal((await p.call('GET', '/jmap-group/y/session', { token: TOKEN_A })).status, 200);
    up.members[TOKEN_A] = [];
    clock += 59_000;
    assert.equal((await p.call('GET', '/jmap-group/y/session', { token: TOKEN_A })).status, 200, 'still cached');
    clock += 2_000;
    assert.equal((await p.call('GET', '/jmap-group/y/session', { token: TOKEN_A })).status, 404, 'membership re-read');
  } finally { p.server.close(); up.server.close(); }
});

test('discovery names groups by their own address; logs never carry a token or an address', async () => {
  const up = await standIn(); const p = await proxy({ jmap: up.jmap });
  try {
    assert.deepEqual(await p.group.discover(TOKEN_A), [{ id: 'y', email: 'social-archive@example.test' }]);
    assert.deepEqual(await p.group.discover(TOKEN_B), []);
    assert.deepEqual(await p.group.discover('unknown-token-cccccccccccccc'), [], 'trouble means no groups, never an error');
    await p.call('GET', '/jmap-group/y/session', { token: TOKEN_B });
    await p.call('POST', '/jmap-group/y/', { token: TOKEN_A, body: { using: ['urn:ietf:params:jmap:core', MAIL], methodCalls: [['Mailbox/get', { accountId: 'f' }, 'a']] } });
    const all = p.logs.join('\n');
    assert.ok(p.logs.length >= 2);
    for (const secret of [TOKEN_A, TOKEN_B, 'example.test', '@']) assert.ok(!all.includes(secret), secret);
  } finally { p.server.close(); up.server.close(); }
});

test('with no groups the page hands MailCraft exactly today\'s single account, and the bridge behaves as before', async () => {
  const opts = { title: 'LeftHandDev Mail', jmapHref: 'https://jmap.example.test/jmap/session', siteOrigin: 'https://mail.example.test' };
  const none = hostedMailbox({ email: 'ada@example.test', binding: 'b' }, [], opts);
  assert.deepEqual(none, { email: 'ada@example.test', session: opts.jmapHref, bearer: true, name: 'LeftHandDev Mail', binding: 'b' });
  const bridge = readFileSync(new URL('./bridge.js', import.meta.url), 'utf8');
  const run = hosted => {
    const calls = [];
    const ctx = { hostedMailbox: hosted, window: {}, document: { querySelector: () => ({ addEventListener() {}, requestSubmit() {} }), addEventListener() {} },
      addEventListener() {}, BroadcastChannel: undefined, location: { replace() {}, reload() {} },
      fetch: async (url, init) => { calls.push([url, init.headers['X-MailCraft-Session']]); return { status: 200, ok: true, json: async () => ({ accessToken: 'tok' }) }; } };
    vm.runInNewContext(bridge, ctx);
    return { api: ctx.window.mailcraftJmap, calls };
  };
  const single = run(none);
  assert.deepEqual(JSON.parse(JSON.stringify(single.api.accounts)), [{ email: 'ada@example.test', session: opts.jmapHref, bearer: true, name: 'LeftHandDev Mail' }]);
  assert.equal(await single.api.secret('ada@example.test', opts.jmapHref), 'tok');
  await assert.rejects(single.api.secret('ada@example.test', 'https://mail.example.test/jmap-group/y/session'));
  const withGroup = run(hostedMailbox({ email: 'ada@example.test', binding: 'b' }, [{ id: 'y', email: 'social-archive@example.test' }], opts));
  assert.deepEqual(JSON.parse(JSON.stringify(withGroup.api.accounts.map(a => a.email))), ['ada@example.test', 'social-archive@example.test']);
  assert.equal(withGroup.api.accounts[1].session, 'https://mail.example.test/jmap-group/y/session');
  assert.equal(await withGroup.api.secret('social-archive@example.test', 'https://mail.example.test/jmap-group/y/session'), 'tok');
  await assert.rejects(withGroup.api.secret('other@example.test', 'https://mail.example.test/jmap-group/z/session'));
});
