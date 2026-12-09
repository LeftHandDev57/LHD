// The server's wiring between signed-in sessions and the group proxy (groupauth.mjs).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createGroupAuth } from './groupauth.mjs';
import { tokenHash } from './groups.mjs';
import { loadConfig } from './lib.mjs';

const env = {
  MAIL_ORIGIN: 'https://mail.example.test', MAIL_ISSUER: 'https://login.example.test/auth/v1/',
  MAIL_JMAP_SESSION: 'https://jmap.example.test/jmap/session', MAIL_CLIENT_ID: 'mail-client', MAIL_GROUP: 'mail-users', MAIL_DOMAIN: 'example.test',
};

function setup(extraEnv = {}) {
  let clock = 1_000_000;
  const sessions = new Map();
  const live = (map, id) => { const s = map.get(id); if (s?.expires > clock) return s; map.delete(id); return undefined; };
  const auth = createGroupAuth({ sessions, live, settings: loadConfig({ ...env, ...extraEnv }), now: () => clock });
  const open = (id, binding) => {
    const session = { id, binding, expires: clock + 8 * 3600_000, groups: [{ id: 'y', email: 'social-archive@example.test' }] };
    sessions.set(id, session);
    auth.register(session);
    return session;
  };
  return { auth, sessions, open, tick: ms => { clock += ms; } };
}

test('a token issued to a live session names that session, its groups and its sending permission', () => {
  const { auth, open } = setup();
  const s = open('c1', 'b1');
  auth.tokenIssued(s, 'tok-1', 300);
  const found = auth.sessionForToken(tokenHash('tok-1'));
  assert.equal(found.key, 'b1');
  assert.deepEqual(found.groups, [{ id: 'y', email: 'social-archive@example.test' }]);
  assert.equal(found.canSend('social-archive@example.test'), true, 'MAIL_SENDING_ACCOUNTS defaults to everyone');
  assert.equal(auth.sessionForToken(tokenHash('never-issued')), null);
});

test('sending permission follows MAIL_SENDING_ACCOUNTS', () => {
  const { auth, open } = setup({ MAIL_SENDING_ACCOUNTS: 'zed@example.test' });
  const s = open('c1', 'b1');
  auth.tokenIssued(s, 'tok-1', 300);
  const found = auth.sessionForToken(tokenHash('tok-1'));
  assert.equal(found.canSend('social-archive@example.test'), false);
  assert.equal(found.canSend('zed@example.test'), true);
});

test('a token stops working when it expires, when the session ends, or when the mail server refuses it', () => {
  const { auth, open, sessions, tick } = setup();
  const s = open('c1', 'b1');
  auth.tokenIssued(s, 'tok-1', 300);
  tick(299_000);
  assert.ok(auth.sessionForToken(tokenHash('tok-1')), 'still valid');
  tick(2_000);
  assert.equal(auth.sessionForToken(tokenHash('tok-1')), null, 'expired with the token, not with the 8 h session');
  auth.tokenIssued(s, 'tok-2', 300);
  assert.ok(auth.sessionForToken(tokenHash('tok-2')));
  auth.tokenRejected(tokenHash('tok-2'));
  assert.equal(auth.sessionForToken(tokenHash('tok-2')), null, 'refused upstream');
  auth.tokenIssued(s, 'tok-3', 300);
  sessions.delete('c1');
  assert.equal(auth.sessionForToken(tokenHash('tok-3')), null, 'session signed out');
  const s2 = open('c2', 'b2');
  auth.tokenIssued(s2, 'tok-4', 300);
  s2.expires = 0;
  assert.equal(auth.sessionForToken(tokenHash('tok-4')), null, 'session expired');
});

test('ended sessions are pruned', () => {
  const { auth, open, sessions } = setup();
  auth.tokenIssued(open('c1', 'b1'), 'tok-1', 300);
  auth.tokenIssued(open('c2', 'b2'), 'tok-2', 300);
  sessions.delete('c1');
  auth.prune();
  assert.deepEqual(auth.size(), { sessions: 1, tokens: 1 });
  assert.ok(auth.sessionForToken(tokenHash('tok-2')));
});
