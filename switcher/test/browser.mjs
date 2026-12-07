// Real-browser checks for the switcher, run against switcher/demo.html (strict CSP).
//   node switcher/test/browser.mjs [screenshot-dir]
// Needs Playwright: the `playwright` or `playwright-core` package, or PLAYWRIGHT_CORE=<dir that can
// require playwright-core>. Serves the repo root on a random local port; touches nothing online.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SHOTS = process.argv[2] || null;

async function playwright() {
  for (const name of ['playwright', 'playwright-core']) {
    try { return await import(name); } catch {}
  }
  const dirs = [process.env.PLAYWRIGHT_CORE, `${process.env.HOME}/.bun/lib/node_modules/@playwright/cli/`].filter(Boolean);
  for (const d of dirs) {
    try { return createRequire(d.endsWith('/') ? d : d + '/')('playwright-core'); } catch {}
  }
  throw new Error('Playwright not found: install playwright or set PLAYWRIGHT_CORE');
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const server = createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  try {
    const body = await readFile(join(ROOT, path));
    res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;
const DEMO = `${ORIGIN}/switcher/demo.html`;

const pw = await playwright();
// SWITCHER_BROWSER=firefox|webkit to try another engine. Chromium falls back to the installed Google Chrome.
const engine = process.env.SWITCHER_BROWSER || 'chromium';
const browser = engine === 'chromium'
  ? await pw.chromium.launch().catch(() => pw.chromium.launch({ channel: 'chrome' }))
  : await pw[engine].launch();
let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok - ${name}`); } catch (e) { failures++; console.log(`not ok - ${name}\n  ${e.message.split('\n').join('\n  ')}`); }
}

async function openDemo({ width = 1280, height = 800, theme = 'light' } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme });
  const page = await context.newPage();
  const problems = [];
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.addInitScript(() => {
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  await page.goto(`${DEMO}?theme=${theme}`);
  await page.waitForFunction(() => document.getElementById('switcher').shadowRoot?.querySelector('.trigger'));
  return { context, page, problems };
}

// Deep active element: what has focus inside the switcher's shadow root.
const focused = (page) => page.evaluate(() => {
  const sr = document.getElementById('switcher').shadowRoot;
  const a = sr.activeElement;
  if (!a) return { inShadow: false, tag: document.activeElement?.tagName };
  const dlg = a.closest('dialog');
  return { inShadow: true, tag: a.tagName, cls: a.className, text: a.textContent.trim(), dialog: dlg ? dlg.id : null, label: a.getAttribute('aria-label') };
});
const settle = (page) => page.waitForTimeout(300);
const sw = (page) => page.locator('#switcher');
const appsBtn = (page) => sw(page).locator('button[aria-label="LeftHandDev apps"]');
const acctBtn = (page) => sw(page).locator('button.trigger[aria-label^="LeftHandDev account"]');
const openDialog = (page) => page.evaluate(() => {
  const d = document.getElementById('switcher').shadowRoot.querySelector('dialog[open]');
  return d ? d.id : null;
});

try {
  await check('loads under a strict CSP with no violations or console errors', async () => {
    const { context, page, problems } = await openDemo();
    await appsBtn(page).click();
    await acctBtn(page).click({ force: true }).catch(() => {});
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    assert.deepEqual(await page.evaluate(() => window.__csp), []);
    assert.deepEqual(problems, []);
    // The styles really applied (constructable sheet allowed by style-src 'self').
    const radius = await appsBtn(page).evaluate((b) => getComputedStyle(b).borderRadius);
    assert.equal(radius, '50%');
    await context.close();
  });

  await check('apps panel: opens, marks the current app, arrows move, Tab stays inside, Escape returns focus', async () => {
    const { context, page } = await openDemo();
    await appsBtn(page).focus();
    await page.keyboard.press('Enter');
    assert.match(await openDialog(page), /-apps$/);
    assert.equal(await appsBtn(page).getAttribute('aria-expanded'), 'true');
    let f = await focused(page);
    assert.equal(f.text.includes('bookSHelf'), true, `focus starts on the current app, got ${JSON.stringify(f)}`);
    await page.keyboard.press('ArrowRight');
    f = await focused(page);
    assert.equal(f.cls, 'tile');
    assert.equal(f.text.includes('bookSHelf'), false, 'ArrowRight moved');
    await page.keyboard.press('Home');
    assert.ok((await focused(page)).text.includes('Mail'), 'Home goes to the first app');
    const stops = [];
    for (let i = 0; i < 14; i++) { await page.keyboard.press('Tab'); stops.push(await focused(page)); }
    for (const s of stops) assert.ok(s.inShadow && s.dialog && s.dialog.endsWith('-apps'), `Tab left the panel: ${JSON.stringify(s)}`);
    await page.keyboard.press('Shift+Tab');
    assert.ok((await focused(page)).dialog, 'Shift+Tab stays inside');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(50);
    assert.equal(await openDialog(page), null);
    assert.equal(await appsBtn(page).getAttribute('aria-expanded'), 'false');
    assert.equal((await focused(page)).label, 'LeftHandDev apps', 'focus back on the grid button');
    await context.close();
  });

  await check('clicking outside closes; opening one panel closes the other', async () => {
    const { context, page } = await openDemo();
    await appsBtn(page).click();
    await page.mouse.click(30, 700);
    await page.waitForTimeout(50);
    assert.equal(await openDialog(page), null, 'outside click closed it');
    await appsBtn(page).click();
    // The page is inert while a panel is open, so open the other one the way a script would.
    await page.evaluate(() => document.getElementById('switcher').shadowRoot.querySelector('button.trigger[aria-label^="LeftHandDev account"]').click());
    assert.match(await openDialog(page), /-acct$/);
    const open = await page.evaluate(() => document.getElementById('switcher').shadowRoot.querySelectorAll('dialog[open]').length);
    assert.equal(open, 1);
    assert.equal(await appsBtn(page).getAttribute('aria-expanded'), 'false');
    await context.close();
  });

  await check('account menu: identity, manage link, sign-out event, then the Sign in link', async () => {
    const { context, page } = await openDemo();
    assert.equal(await acctBtn(page).getAttribute('aria-label'), 'LeftHandDev account: Ada Lovelace, ada@example.com');
    await acctBtn(page).click();
    const panel = sw(page).locator('dialog[open]');
    assert.equal(await panel.locator('h2').textContent(), 'Ada Lovelace');
    assert.equal(await panel.locator('.who p').textContent(), 'ada@example.com');
    assert.equal(await panel.locator('a.manage').getAttribute('href'), 'https://login.lefthanddev.com/account');
    assert.equal(await panel.locator('a.manage').textContent(), 'Manage your LeftHandDev account');
    assert.deepEqual(await panel.locator('.legal a').evaluateAll((as) => as.map((a) => [a.textContent, a.href])), [['Privacy', 'https://lefthanddev.com/privacy'], ['Terms', 'https://lefthanddev.com/terms']]);
    await panel.locator('button.out').click();
    await page.waitForTimeout(50);
    assert.match(await page.locator('#log').textContent(), /sign-out event/);
    assert.equal(await sw(page).locator('a.signin').getAttribute('href'), `${ORIGIN}/signin`);
    assert.equal(page.url().startsWith(DEMO), true, 'a cancelled event does not navigate');
    await context.close();
  });

  await check('email only and no details: the menu shows what it was given and nothing more', async () => {
    const { context, page } = await openDemo();
    await page.locator('input[value=email]').check();
    await page.waitForTimeout(20);
    assert.equal(await sw(page).locator('.trigger .avatar').textContent(), 'A');
    await acctBtn(page).click();
    assert.equal(await sw(page).locator('dialog[open] h2').textContent(), 'ada@example.com');
    assert.equal(await sw(page).locator('dialog[open] .who p').count(), 0);
    await page.keyboard.press('Escape');
    await page.locator('input[value=anon]').check();
    await page.waitForTimeout(20);
    assert.equal(await acctBtn(page).getAttribute('aria-label'), 'LeftHandDev account');
    assert.equal(await sw(page).locator('.trigger .avatar.none svg').count(), 1);
    await context.close();
  });

  await check('hostile name and javascript: sign-out are rendered inert', async () => {
    const { context, page } = await openDemo();
    await page.evaluate(() => {
      const h = document.createElement('div');
      h.id = 'evil';
      h.setAttribute('data-lhd-switcher', '');
      h.setAttribute('data-show', 'account');
      h.setAttribute('data-name', '<img src=x onerror="window.__pwned=1">');
      h.setAttribute('data-signout', 'javascript:window.__pwned=2');
      document.querySelector('main').appendChild(h);
    });
    await page.waitForFunction(() => document.getElementById('evil').shadowRoot?.querySelector('.trigger'));
    const evil = page.locator('#evil');
    await evil.locator('.trigger').click();
    assert.equal(await evil.locator('dialog[open] h2').textContent(), '<img src=x onerror="window.__pwned=1">');
    assert.equal(await evil.locator('img').count(), 0);
    await evil.locator('dialog[open] button.out').click();
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => window.__pwned), undefined);
    assert.equal(page.url().startsWith(DEMO), true);
    await context.close();
  });

  await check('a cancelled sign-out event stops the data-signout navigation', async () => {
    const { context, page } = await openDemo();
    await page.evaluate(() => {
      const h = document.createElement('div');
      h.id = 'handled';
      h.setAttribute('data-lhd-switcher', '');
      h.setAttribute('data-show', 'account');
      h.setAttribute('data-email', 'c@example.com');
      h.setAttribute('data-signout', '/must-not-go');
      document.addEventListener('lhd-switcher:signout', (e) => { window.__handled = e.target.id; e.preventDefault(); });
      document.querySelector('main').appendChild(h);
    });
    await page.waitForFunction(() => document.getElementById('handled').shadowRoot?.querySelector('.trigger'));
    await page.locator('#handled .trigger').click();
    await page.locator('#handled dialog[open] button.out').click();
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.__handled), 'handled', 'the event bubbles to the document');
    assert.equal(page.url().startsWith(DEMO), true, 'navigated although the app cancelled');
    await context.close();
  });

  await check('data-icon="lhd" draws the hand mark on the apps button, same label; default stays 9 dots', async () => {
    const { context, page } = await openDemo();
    assert.equal(await appsBtn(page).locator('svg circle').count(), 9, 'default is the grid');
    await page.evaluate(() => document.getElementById('switcher').setAttribute('data-icon', 'lhd'));
    await page.waitForTimeout(50);
    assert.equal(await appsBtn(page).locator('svg circle').count(), 0);
    assert.equal(await appsBtn(page).locator('svg path').count(), 1);
    assert.equal(await appsBtn(page).getAttribute('aria-label'), 'LeftHandDev apps');
    const box = await appsBtn(page).boundingBox();
    assert.ok(box.width <= 41 && box.height <= 41, `button stays its usual size: ${JSON.stringify(box)}`);
    await appsBtn(page).click();
    assert.match(await openDialog(page), /-apps$/);
    if (SHOTS) await settle(page), await page.screenshot({ path: `${SHOTS}/desktop-light-lhd-icon.png` });
    await context.close();
  });

  await check('an unhandled sign-out goes to data-signout', async () => {
    const { context, page } = await openDemo();
    await page.evaluate(() => {
      const h = document.createElement('div');
      h.id = 'plain';
      h.setAttribute('data-lhd-switcher', '');
      h.setAttribute('data-show', 'account');
      h.setAttribute('data-email', 'b@example.com');
      h.setAttribute('data-signout', '/signed-out-here');
      document.querySelector('main').appendChild(h);
    });
    await page.waitForFunction(() => document.getElementById('plain').shadowRoot?.querySelector('.trigger'));
    await page.locator('#plain .trigger').click();
    await Promise.all([page.waitForURL(`${ORIGIN}/signed-out-here`), page.locator('#plain dialog[open] button.out').click()]);
    await context.close();
  });

  await check('a pinned release loads with its integrity hash and is refused with a wrong one', async () => {
    const { readFile } = await import('node:fs/promises');
    const data = JSON.parse(await readFile(join(ROOT, 'switcher/integrity.json'), 'utf8'));
    const r = data.releases[data.latest];
    const { context, page } = await openDemo();
    const load = (integrity) => page.evaluate(([src, integrity]) => new Promise((done) => {
      const s = document.createElement('script');
      s.src = src; s.integrity = integrity; s.crossOrigin = 'anonymous';
      s.onload = () => done('loaded'); s.onerror = () => done('refused');
      document.head.appendChild(s);
    }), [`/switcher/${r.file}`, integrity]);
    assert.equal(await load(r.integrity), 'loaded');
    assert.equal(await load('sha384-' + 'A'.repeat(64)), 'refused');
    await context.close();
  });

  for (const theme of ['light', 'dark']) {
    await check(`phone width (360px, ${theme}): panels fit the screen, no sideways scroll`, async () => {
      const { context, page } = await openDemo({ width: 360, height: 740, theme });
      for (const btn of [appsBtn, acctBtn]) {
        await btn(page).click();
        const box = await sw(page).locator('dialog[open] .panel').boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= 360, `panel ${JSON.stringify(box)} off screen`);
        assert.ok(box.y + box.height <= 740, 'panel taller than the screen');
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 360), 'page scrolls sideways');
        if (SHOTS) await settle(page), await page.screenshot({ path: `${SHOTS}/phone-${theme}-${btn === appsBtn ? 'apps' : 'account'}.png` });
        await page.keyboard.press('Escape');
        await page.waitForTimeout(30);
      }
      await context.close();
    });

    await check(`desktop (${theme}): panel takes the host's colours`, async () => {
      const { context, page } = await openDemo({ theme });
      await appsBtn(page).click();
      const bg = await sw(page).locator('dialog[open] .panel').evaluate((p) => getComputedStyle(p).backgroundColor);
      assert.equal(bg, theme === 'dark' ? 'rgb(39, 43, 50)' : 'rgb(251, 251, 249)');
      if (SHOTS) await settle(page), await page.screenshot({ path: `${SHOTS}/desktop-${theme}-apps.png` });
      await page.keyboard.press('Escape');
      await acctBtn(page).click();
      if (SHOTS) await settle(page), await page.screenshot({ path: `${SHOTS}/desktop-${theme}-account.png` });
      await context.close();
    });
  }
} finally {
  await browser.close();
  server.close();
}

console.log(failures ? `\n${failures} failed` : '\nall browser checks passed');
process.exit(failures ? 1 : 0);
