// Real-browser check of FRAMED_REMOVE: on its own, the mail page keeps its app switcher; inside
// LeftHandCloud's Mail tab (a cross-origin iframe) it drops it. Same nonce + strict-dynamic CSP as mail.
//   node framed.browser.mjs        (needs playwright or playwright-core; skips cleanly without)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { switcherMarkup, loadConfig, addNonce } from './lib.mjs';

function skip(why) { console.log(`framed.browser: SKIPPED (${why})`); process.exit(0); }
let chromium;
try { ({ chromium } = await import('playwright')); } catch {
  try { ({ chromium } = createRequire(`${process.env.HOME}/.bun/lib/node_modules/@playwright/cli/`)('playwright-core')); } catch { skip('playwright is not installed'); }
}

const config = loadConfig({
  MAIL_ORIGIN: 'https://mail.example.test', MAIL_ISSUER: 'https://login.example.test/auth/v1/',
  MAIL_JMAP_SESSION: 'https://jmap.example.test/jmap/session', MAIL_CLIENT_ID: 'mail-client',
  MAIL_SESSION_SECRET: 'x'.repeat(48), MAIL_DOMAIN: 'example.test', MAIL_GROUP: 'mail-users',
  MAIL_SWITCHER_SRC: 'https://lefthanddev.com/switcher/v1.2.0.js', MAIL_SWITCHER_INTEGRITY: 'sha384-' + 'A'.repeat(64),
});
const NONCE = 'testnonce123';
const { placeholder } = switcherMarkup(config, NONCE, 'ada@lefthanddev.com');
// Built like server.mjs mailPage(): the header with the placeholder plus an un-nonced inline script, then
// addNonce over the whole page (a second nonce on the snippet made Chrome block it, 2026-12-07).
const mailPage = addNonce(`<!doctype html><html><head><meta charset="utf-8"></head><body><header><nav><a href="/">Mail</a>${placeholder}</nav></header><script>window.__accountLoaded = true;</script><main>inbox</main></body></html>`, NONCE);

const mail = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': `default-src 'none'; script-src 'nonce-${NONCE}' 'strict-dynamic'; frame-ancestors *` });
  res.end(mailPage);
});
await new Promise((r) => mail.listen(0, '127.0.0.1', r));
const MAIL = `http://127.0.0.1:${mail.address().port}/`;
// The "Drive": another origin (localhost vs 127.0.0.1) that frames the mail page.
const drive = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><iframe src="${MAIL}" width="600" height="300"></iframe>`); });
await new Promise((r) => drive.listen(0, '127.0.0.1', r));
const DRIVE = `http://localhost:${drive.address().port}/`;

const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }));
try {
  const page = await browser.newPage();
  const violations = [];
  page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) violations.push(m.text()); });
  await page.goto(MAIL);
  assert.equal(await page.locator('[data-lhd-switcher]').count(), 1, 'on its own, mail keeps its switcher');
  await page.goto(DRIVE);
  const frame = await (await page.waitForSelector('iframe')).contentFrame();
  await frame.waitForSelector('main');
  assert.equal(await frame.locator('[data-lhd-switcher]').count(), 0, 'framed, mail drops its switcher');
  assert.equal(await frame.locator('nav a').count(), 1, 'the rest of the header is untouched');
  assert.equal(await frame.evaluate(() => window.__accountLoaded), true, 'the page\'s own inline script still runs');
  assert.deepEqual(violations, [], 'the snippet runs under the nonce CSP');
  console.log('framed.browser: ok - kept on its own, removed when framed, no CSP violations');
} finally {
  await browser.close();
  mail.close();
  drive.close();
}
