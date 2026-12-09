import assert from 'node:assert/strict';
import test from 'node:test';
import { apiRequestStaysInGroup, groupAccountIds, groupApiProblem, groupSession, mailAccounts, parseGroupPath, upstreamUrl } from './lib.mjs';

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
  const ok = req([['Mailbox/get', { accountId: 'y' }, 'a'], ['Email/query', { accountId: 'y', filter: { inMailbox: 'm1' } }, 'b'], ['Core/echo', {}, 'c']]);
  assert.equal(groupApiProblem(ok, 'y'), null);
  assert.equal(groupApiProblem(req([['EmailSubmission/set', { accountId: 'y', create: { s: { identityId: 'i1', emailId: '#e' } }, onSuccessUpdateEmail: { '#s': { 'keywords/$draft': null } } }, 'a']], [CORE, MAIL, SUB]), 'y'), null);
  const cases = {
    'other-account': req([['Mailbox/get', { accountId: 'f' }, 'a']]),
    'other-account ': req([['Email/import', { accountId: 'y', nested: { fromAccountId: 'f' } }, 'a']]),
    'account-back-reference': req([['Email/get', { '#accountId': { resultOf: 'a', name: 'Email/query', path: '/accountId' } }, 'a']]),
    'method-not-allowed': req([['Email/copy', { fromAccountId: 'y', accountId: 'y' }, 'a']]),
    'method-not-allowed ': req([['Mailbox/set', { accountId: 'y' }, 'a']]),
    'method-not-allowed  ': req([['Principal/get', { accountId: 'y' }, 'a']]),
    'capability-not-allowed': req([['Mailbox/get', { accountId: 'y' }, 'a']], [CORE, 'urn:ietf:params:jmap:contacts']),
    'no-account-named': req([['Mailbox/get', {}, 'a']]),
    'bad-method-calls': req([]),
    'bad-arguments': req([['Mailbox/get', null, 'a']]),
    'bad-method-call': req([['Mailbox/get', { accountId: 'y' }]]),
    'created-ids-not-allowed': { ...req([['Mailbox/get', { accountId: 'y' }, 'a']]), createdIds: { x: 'f' } },
    'not-an-object': [],
  };
  for (const [want, request] of Object.entries(cases)) assert.equal(groupApiProblem(request, 'y'), want.trim(), want);
  assert.equal(apiRequestStaysInGroup(ok, 'y'), true);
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
