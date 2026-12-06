// Starts the real server (no OIDC secret, so nothing leaves this machine) and checks its HTTP rules.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dist = mkdtempSync(join(tmpdir(), 'lhd-mail-dist-'));
writeFileSync(join(dist, 'index.html'), '<!DOCTYPE html><html><head><title>MailCraft</title></head><body><script type="module">x</script></body></html>');

async function start(extra = {}) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: {
      PATH: process.env.PATH, PORT: String(port), BIND_ADDRESS: '127.0.0.1', MAIL_DIST: dist,
      MAIL_ORIGIN: `http://127.0.0.1:${port}`, MAIL_DEVELOPMENT: '1',
      MAIL_ISSUER: 'http://127.0.0.1:9/auth/v1/', MAIL_JMAP_SESSION: 'http://127.0.0.1:9/jmap/session',
      MAIL_CLIENT_ID: 'mail-client', MAIL_GROUP: 'mail-users', MAIL_DOMAIN: 'lefthanddev.com', ...extra,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i += 1) {
    try { await fetch(base + '/healthz'); return { base, stop: () => child.kill() }; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  child.kill();
  throw new Error('server did not start');
}

test('landing page denies framing by default', async () => {
  const { base, stop } = await start();
  try {
    const response = await fetch(base + '/');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    const body = await response.text();
    assert.match(body, /Mail sign-in is being set up/);
    assert.match(body, /<script nonce="[\w-]{43}">/);
  } finally { stop(); }
});

test('landing page may be framed only by the configured Drive origin', async () => {
  const { base, stop } = await start({ MAIL_FRAME_ANCESTORS: 'http://drive.example.test' });
  try {
    const response = await fetch(base + '/');
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors http:\/\/drive\.example\.test;/);
    assert.equal(response.headers.get('x-frame-options'), null);
  } finally { stop(); }
});

test('POSTs need the mail origin, and signed-out callers get nothing', async () => {
  const { base, stop } = await start();
  try {
    const crossSite = await fetch(base + '/api/app-passwords', { method: 'POST', headers: { Origin: 'https://evil.test' }, body: '{}' });
    assert.equal(crossSite.status, 403);
    const noOrigin = await fetch(base + '/auth/token', { method: 'POST' });
    assert.equal(noOrigin.status, 403);
    const signedOut = await fetch(base + '/api/app-passwords', {
      method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'list' }),
    });
    assert.equal(signedOut.status, 401);
    const token = await fetch(base + '/auth/token', { method: 'POST', headers: { Origin: base } });
    assert.equal(token.status, 401);
    const apps = await fetch(base + '/apps', { redirect: 'manual' });
    assert.equal(apps.status, 303);
    assert.equal(apps.headers.get('location'), '/');
    const forged = await fetch(base + '/apps', { redirect: 'manual', headers: { Cookie: 'mailcraft_session=made-up' } });
    assert.equal(forged.status, 303);
  } finally { stop(); }
});

test('sign-in without a configured secret is refused, not attempted', async () => {
  const { base, stop } = await start();
  try {
    const response = await fetch(base + '/auth/sign-in', {
      method: 'POST', headers: { Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'popup=1',
    });
    assert.equal(response.status, 503);
  } finally { stop(); }
});

test('the server refuses to start without its settings', async () => {
  const child = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: { PATH: process.env.PATH, MAIL_DIST: dist }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', d => { err += d; });
  const code = await new Promise(r => child.on('exit', r));
  assert.notEqual(code, 0);
  assert.match(err, /Missing settings/);
});
