import assert from 'node:assert/strict';
import test from 'node:test';
import { apiRequestStaysInGroup, createTokenIndex, groupAccountIds, groupApiProblem, groupSession, mailAccounts, parseGroupPath, upstreamUrl, within } from './lib.mjs';

const MAIL = 'urn:ietf:params:jmap:mail';
const SUB = 'urn:ietf:params:jmap:submission';
const BASE = 'https://jmap.example.test/jmap/';
const PROXY = 'https://mail.example.test/jmap-group/y/';
const session = () => ({
  capabilities: { 'urn:ietf:params:jmap:core': {} },
  accounts: {
    f: { name: 'ada@example.test', isPersonal: true, isReadOnly: false, accountCapabilities: { [MAIL]: {}, [SUB]: {} } },
    y: { name: 'ada@example.test', isPersonal: false, isReadOnly: false, accountCapabilities: { [MAIL]: {}, [SUB]: {} } },
    z: { name: 'x', isPersonal: false, isReadOnly: false, accountCapabilities: { 'urn:ietf:params:jmap:contacts': {} } },
  },
  primaryAccounts: { [MAIL]: 'f', [SUB]: 'f', 'urn:ietf:params:jmap:contacts': 'f' },
  username: 'ada@example.test', state: 's1',
  apiUrl: BASE, downloadUrl: BASE + 'download/{accountId}/{blobId}/{name}?accept={type}', uploadUrl: BASE + 'upload/{accountId}/',
  eventSourceUrl: BASE + 'eventsource/?types={types}',
});

test('only shared accounts that hold mail are offered as group mailboxes', () => {
  assert.deepEqual(groupAccountIds(session()), ['y']);
  assert.deepEqual(groupAccountIds({ accounts: { 'BAD/ID': { isPersonal: false, accountCapabilities: { [MAIL]: {} } } } }), []);
});

test('a group session names only that group, as primary, with every URL back through this site', () => {
  const g = groupSession(session(), 'y', BASE, PROXY);
  assert.deepEqual(Object.keys(g.accounts), ['y']);
  assert.equal(g.primaryAccounts[MAIL], 'y');
  assert.equal(g.primaryAccounts[SUB], 'y');
  assert.equal(g.primaryAccounts['urn:ietf:params:jmap:contacts'], undefined, 'no primary for a capability the group lacks');
  assert.equal(g.apiUrl, PROXY);
  assert.equal(g.downloadUrl, PROXY + 'download/{accountId}/{blobId}/{name}?accept={type}');
  assert.equal(g.uploadUrl, PROXY + 'upload/{accountId}/');
  assert.equal(g.eventSourceUrl, undefined);
  assert.equal(groupSession(session(), 'f', BASE, PROXY), null, 'the own account is never proxied');
  assert.equal(groupSession(session(), 'z', BASE, PROXY), null, 'not a mail account');
  assert.equal(groupSession(session(), 'q', BASE, PROXY), null, 'not in the session');
  assert.equal(groupSession({ ...session(), apiUrl: 'https://evil.test/jmap/' }, 'y', BASE, PROXY), null, 'URL outside the mail server');
});

test('only session, API, and this group\'s own download and upload paths are proxied', () => {
  assert.deepEqual(parseGroupPath('/jmap-group/y/session'), { id: 'y', kind: 'session', upstream: null });
  assert.deepEqual(parseGroupPath('/jmap-group/y/'), { id: 'y', kind: 'api', upstream: '' });
  assert.deepEqual(parseGroupPath('/jmap-group/y/download/y/b123/report.pdf'), { id: 'y', kind: 'download', upstream: 'download/y/b123/report.pdf' });
  assert.deepEqual(parseGroupPath('/jmap-group/y/upload/y/'), { id: 'y', kind: 'upload', upstream: 'upload/y/' });
  for (const p of ['/jmap-group/y/download/f/b1/x', '/jmap-group/y/upload/f/', '/jmap-group/y/eventsource/', '/jmap-group/y/../f/',
                   '/jmap-group/Y!/session', '/jmap-group/y/download/y/b1/a/b', '/jmap-group/y/admin', '/jmap-group//session', '/other/y/session']) {
    assert.equal(parseGroupPath(p), null, p);
  }
});

const CORE = 'urn:ietf:params:jmap:core';
const req = (calls, using = [CORE, MAIL]) => ({ using, methodCalls: calls });

test('an API request through a group session may only name that group account, anywhere', () => {
  const ok = req([['Mailbox/get', { accountId: 'y' }, 'a'], ['Email/query', { accountId: 'y', filter: { inMailbox: 'm1' } }, 'b'], ['Core/echo', {}, 'c'],
    ['Email/get', { accountId: 'y', '#ids': { resultOf: 'b', name: 'Email/query', path: '/ids' } }, 'd']]);
  assert.equal(groupApiProblem(ok, 'y'), null);
  const send = (sub, extra = {}) => req([['EmailSubmission/set', { accountId: 'y', create: { s: sub }, ...extra }, 'a']], [CORE, MAIL, SUB]);
  const G = { groupEmail: 'social-archive@example.test' };
  assert.equal(groupApiProblem(send({ identityId: 'i1', emailId: '#e', envelope: { mailFrom: { email: 'Social-Archive@example.test', parameters: null }, rcptTo: [{ email: 'a@b.test' }, { email: 'bcc@b.test', parameters: null }] } },
    { onSuccessUpdateEmail: { '#s': { 'keywords/$draft': null } } }), 'y', G), null, 'MailCraft\'s own submission, Bcc in the envelope');
  const deep = (n) => { let v = {}; for (let i = 0; i < n; i += 1) v = { x: v }; return v; };
  const cases = {
    'other-account': [req([['Mailbox/get', { accountId: 'f' }, 'a']])],
    'no-account-named': [req([['Email/get', { ids: null, x: { accountId: 'y' } }, 'a']]), 'nested-only accountId'],
    'no-account-named ': [req([['Email/set', { create: { c: { accountId: 'y', mailboxIds: { m: true } } } }, 'a']]), 'only inside a create object'],
    'account-key-not-allowed': [req([['Email/set', { accountId: 'y', create: { c: { accountId: 'y' } } }, 'a']]), 'a second, nested accountId'],
    'other-account ': [req([['Email/import', { accountId: 'y', emails: { i: { blobId: 'b', mailboxIds: {}, x: { y: { fromAccountId: 'f' } } } } }, 'a']]), 'depth 3'],
    'argument-not-allowed': [req([['Email/get', { accountId: 'y', accountid: 'f' }, 'a']]), 'lowercase twin'],
    'argument-not-allowed ': [req([['Email/get', { accountId: 'y', 'accountİd': 'f' }, 'a']]), 'lookalike letter'],
    'argument-not-allowed  ': [req([['Email/get', { accountId: 'y', 'accountId ': 'f' }, 'a']]), 'trailing space'],
    'argument-not-allowed   ': [req([['Email/get', { accountId: 'y', surprise: 1 }, 'a']]), 'unknown argument'],
    'other-account  ': [req([['Email/query', { accountId: 'y', filter: { 'Account_ID': 'f' } }, 'a']]), 'lookalike nested key'],
    'account-back-reference': [req([['Email/get', { accountId: 'y', '#accountId': { resultOf: 'a', name: 'x', path: '/accountId' } }, 'a']])],
    'other-account   ': [req([['Core/echo', { accountId: 'f' }, 'a']]), 'echo may not carry an account'],
    'method-not-allowed': [req([['Email/copy', { fromAccountId: 'y', accountId: 'y' }, 'a']])],
    'method-not-allowed ': [req([['email/get', { accountId: 'y' }, 'a']]), 'case variant'],
    'method-not-allowed  ': [req([['Principal/get', { accountId: 'y' }, 'a']])],
    'capability-not-allowed': [req([['Mailbox/get', { accountId: 'y' }, 'a']], [CORE, 'urn:ietf:params:jmap:contacts'])],
    'capability-not-allowed ': [{ using: [], methodCalls: [['Email/get', { accountId: 'y' }, 'a']] }, 'empty using'],
    'capability-not-allowed  ': [req([['Mailbox/get', { accountId: 'y' }, 'a']], [CORE]), 'mail must be in using'],
    'capability-not-allowed   ': [req([['Mailbox/get', { accountId: 'y' }, 'a']], [CORE, MAIL, 'urn:ietf:params:jmap:contacts']), 'an extra capability'],
    'bad-method-calls': [req([])],
    'bad-method-calls ': [req(Array.from({ length: 65 }, (_, i) => ['Mailbox/get', { accountId: 'y' }, 'c' + i])), '65 calls'],
    'too-deep': [req([['Email/query', { accountId: 'y', filter: deep(14) }, 'a']]), 'nesting deeper than 12'],
    'bad-arguments': [req([['Mailbox/get', null, 'a']])],
    'bad-method-call': [req([['Mailbox/get', { accountId: 'y' }]])],
    'bad-method-call ': [req([['Mailbox/get', { accountId: 'y' }, 7]]), 'call id must be a string'],
    'created-ids-not-allowed': [{ ...req([['Mailbox/get', { accountId: 'y' }, 'a']]), createdIds: { x: 'f' } }],
    'request-key-not-allowed': [{ ...req([['Mailbox/get', { accountId: 'y' }, 'a']]), extra: 1 }],
    'not-an-object': [[]],
    'envelope-sender-not-the-group': [send({ identityId: 'i', emailId: 'e', envelope: { mailFrom: { email: 'ceo@example.test' }, rcptTo: [{ email: 'a@b.test' }] } }), 'forged envelope sender'],
    'bad-envelope': [send({ identityId: 'i', emailId: 'e', envelope: { mailFrom: { email: 'social-archive@example.test', parameters: { AUTH: 'x' } }, rcptTo: [{ email: 'a@b.test' }] } }), 'MAIL FROM parameters'],
    'bad-envelope ': [send({ identityId: 'i', emailId: 'e', envelope: { mailFrom: { email: 'social-archive@example.test' }, rcptTo: [{ email: 'a@b.test', parameters: { NOTIFY: 'x' } }] } }), 'RCPT parameters'],
    'submission-key-not-allowed': [send({ identityId: 'i', emailId: 'e', extra: 1 })],
    'submission-update-not-allowed': [req([['EmailSubmission/set', { accountId: 'y', update: { s1: { envelope: {} } } }, 'a']], [CORE, MAIL, SUB])],
    'envelope-required': [send({ identityId: 'i', emailId: 'e' }), 'no envelope: the sender would come from the message headers'],
    'envelope-required ': [send({ identityId: 'i', emailId: 'e', envelope: null }), 'null envelope'],
    'bad-envelope  ': [send({ identityId: 'i', emailId: 'e', envelope: { mailFrom: { email: 'social-archive@example.test' }, rcptTo: [{ email: 'not an address' }] } }), 'recipient not an address'],
    'bad-envelope   ': [send({ identityId: 'i', emailId: 'e', envelope: { mailFrom: { email: 'social-archive@example.test' }, rcptTo: Array.from({ length: 1001 }, (_, i) => ({ email: `r${i}@b.test` })) } }), 'over 1000 recipients'],
    'bad-envelope    ': [send({ identityId: 'i', emailId: 'e', envelope: { mailFrom: { email: 'social-archive@example.test' }, rcptTo: [{ email: 'a@b.test' }], extra: 1 } }), 'extra envelope key'],
    'bad-envelope     ': [send({ identityId: 'i', emailId: 'e', envelope: { mailFrom: { email: 'social-archive@example.test', name: 'x' }, rcptTo: [{ email: 'a@b.test' }] } }), 'extra mailFrom key'],
    'bad-envelope      ': [send({ identityId: 'i', emailId: 'e', envelope: { mailFrom: { email: 'social-archive@example.test' }, rcptTo: [{ email: 'a@b.test', extra: 1 }] } }), 'extra rcptTo key'],
    'other-account    ': [req([['Email/query', { accountId: 'y', filter: { '\uff41\uff43\uff43\uff4f\uff55\uff4e\uff54\uff29\uff44': 'f' } }, 'a']]), 'fullwidth key (needs NFKD)'],
  };
  for (const [want, [request, label]] of Object.entries(cases)) assert.equal(groupApiProblem(request, 'y', G), want.trim(), label ?? want);
  const kitchen = send({ identityId: 'i', emailId: 'e', envelope: { mailFrom: { email: '\u212aitchen@example.test' }, rcptTo: [{ email: 'a@b.test' }] } });
  assert.equal('\u212aitchen@example.test'.toLowerCase(), 'kitchen@example.test', 'the lookalike does fold to the group');
  assert.equal(groupApiProblem(kitchen, 'y', { groupEmail: 'kitchen@example.test' }), 'envelope-sender-not-the-group', 'Kelvin-sign sender refused');
  assert.equal(groupApiProblem(send({ identityId: 'i', emailId: 'e', envelope: { mailFrom: { email: 'Kitchen@example.test' }, rcptTo: [{ email: 'a@b.test' }] } }), 'y', { groupEmail: 'kitchen@example.test' }), null, 'plain case difference is fine');
  const dup = JSON.parse('{"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:mail"],"methodCalls":[["Email/get",{"accountId":"f","accountId":"y"},"a"]]}');
  assert.equal(groupApiProblem(dup, 'y'), null, 'duplicate keys: the proxy forwards its own re-serialised JSON, so only "y" is sent');
  assert.equal(JSON.stringify(dup).match(/accountId/g).length, 1);
  assert.equal(apiRequestStaysInGroup(ok, 'y'), true);
});

test('a group that may not send is offered no submission, and submissions through it are refused', () => {
  const g = groupSession(session(), 'y', BASE, PROXY, { allowSubmission: false });
  assert.deepEqual(Object.keys(g.accounts.y.accountCapabilities), [MAIL]);
  assert.equal(g.primaryAccounts[SUB], undefined);
  const sub = req([['EmailSubmission/set', { accountId: 'y', create: {} }, 'a']], [CORE, MAIL, SUB]);
  assert.equal(groupApiProblem(sub, 'y', { allowSubmission: false }), 'sending-not-approved');
  assert.equal(groupApiProblem(req([['Mailbox/get', { accountId: 'y' }, 'a']]), 'y', { allowSubmission: false }), null);
  assert.equal(groupApiProblem(req([['Mailbox/get', { accountId: 'y' }, 'a']], [CORE, MAIL, SUB]), 'y', { allowSubmission: false }), 'sending-not-approved', 'no submission capability at all');
});

test('a group session advertises only core, mail and submission (no contacts or calendars sync)', () => {
  const s = session();
  s.capabilities['urn:ietf:params:jmap:contacts'] = {};
  s.accounts.y.accountCapabilities['urn:ietf:params:jmap:contacts'] = {};
  const g = groupSession(s, 'y', BASE, PROXY);
  assert.deepEqual(Object.keys(g.capabilities), ['urn:ietf:params:jmap:core']);
  assert.deepEqual(Object.keys(g.accounts.y.accountCapabilities).sort(), [MAIL, SUB]);
});

test('encoded slashes and dot segments never reach the mail server', () => {
  for (const p of ['/jmap-group/y/download/y/%2e%2e/x', '/jmap-group/y/download/y/b1/a%2Fb', '/jmap-group/y/download/y/b1/a%5cb', '/jmap-group/y/download/y/../x', '/jmap-group/y/download/y/./x']) {
    assert.equal(parseGroupPath(p), null, p);
  }
});

test('the person\'s own mailbox comes first, then groups by address, each labelled as a group', () => {
  const list = mailAccounts({ email: 'ada@example.test', session: BASE + 'session' },
    [{ id: 'y', email: 'social-archive@example.test' }, { id: 'o', email: '4u3d@example.test' }], 'LeftHandDev Mail', 'https://mail.example.test');
  assert.deepEqual(list.map(a => a.email), ['ada@example.test', '4u3d@example.test', 'social-archive@example.test']);
  assert.equal(list[0].session, BASE + 'session');
  assert.equal(list[1].session, 'https://mail.example.test/jmap-group/o/session');
  assert.equal(list[2].name, 'social-archive (group)');
  assert.ok(list.every(a => a.bearer === true));
});

test('the proxy target is always under the configured mail server, whatever the path says', () => {
  assert.equal(upstreamUrl(BASE, '').href, BASE);
  assert.equal(upstreamUrl(BASE, 'download/y/b1/x').href, BASE + 'download/y/b1/x');
  for (const bad of ['../admin', 'download/../../api/', '//evil.test/jmap/', 'https://evil.test/jmap/', 'http://jmap.example.test/jmap/',
                     '\\evil.test\\x', 'javascript:alert(1)', '/admin', 'https://u:p@jmap.example.test/jmap/', null]) {
    assert.equal(upstreamUrl(BASE, bad), null, String(bad));
  }
});

test('only tokens this server issued to a session pass: current and previous, until expiry, never after a refusal', () => {
  const index = createTokenIndex();
  const T = 1000;
  assert.equal(index.lookup('t1', T), null);
  index.issue('s1', 't1', T + 300);
  assert.equal(index.lookup('t1', T), 's1');
  assert.equal(index.lookup('t1', T + 300), null, 'expired');
  index.issue('s1', 't2', T + 600);
  assert.equal(index.lookup('t2', T), 's1', 'new token');
  assert.equal(index.lookup('t1', T), 's1', 'previous token, for a refresh in flight');
  index.issue('s1', 't3', T + 900);
  assert.equal(index.lookup('t1', T), null, 'older tokens are dropped');
  assert.equal(index.lookup('t2', T), 's1');
  index.drop('t2');
  assert.equal(index.lookup('t2', T), null, 'refused by the mail server: never again');
  assert.equal(index.lookup('t3', T), 's1', 'the current token is unaffected');
  index.issue('s2', 'u1', T + 300);
  assert.equal(index.lookup('u1', T), 's2');
  assert.equal(index.size(), 2);
  index.forget('s1');
  assert.equal(index.size(), 1, 'memory freed on sign-out');
  assert.equal(index.lookup('t3', T), null, 'gone after sign-out');
  assert.equal(index.lookup('u1', T), 's2', 'other sessions untouched');
});

test('the page waits for group discovery only briefly', async () => {
  const slow = new Promise(r => setTimeout(() => r(['late']), 200));
  const t0 = Date.now();
  assert.deepEqual(await within(slow, 30, () => []), []);
  assert.ok(Date.now() - t0 < 150);
  assert.deepEqual(await within(Promise.resolve(['fast']), 30, () => []), ['fast']);
  assert.deepEqual(await slow, ['late'], 'discovery still finishes, for the next load');
});
