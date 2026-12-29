// node ops/home-directory.browser.mjs with playwright-core and its Chromium installed.
// All requests are fulfilled here or blocked.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(process.env.PLAYWRIGHT_CORE ? process.env.PLAYWRIGHT_CORE + '/' : import.meta.url);
const browser = await require('playwright-core').chromium.launch();
const origin = 'http://127.0.0.1:4817';
const errors = [];

async function openHome(width, colorScheme, javaScriptEnabled = true) {
  const page = await browser.newPage({
    viewport: { width, height: 800 }, colorScheme, javaScriptEnabled,
    reducedMotion: width < 760 ? 'reduce' : 'no-preference'
  });
  page.setDefaultTimeout(3000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.href === 'https://contact.lefthanddev.com/embed.js') return route.fulfill({ body: '', contentType: 'text/javascript' });
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/signup/admin/status') return route.fulfill({ json: {} });
    if (/^\/(index\.html|fonts\/[^/]+\.woff2|img\/[^/]+\.webp|favicon[^/]*)$/.test(url.pathname)) {
      return route.fulfill({ path: fileURLToPath(new URL('..' + url.pathname, import.meta.url)) });
    }
    return route.abort();
  });
  await page.goto(origin + '/index.html#problems');
  await page.evaluate(() => document.fonts.ready);
  return page;
}

try {
  for (const width of [1280, 360, 320]) {
    for (const theme of ['light', 'dark']) {
      const page = await openHome(width, theme);
      const search = page.getByRole('searchbox', { name: 'Search by name or task' });
      const status = page.getByRole('status');
      const visible = page.locator('.prob:visible .n, .looseleaf li:visible .n');
      const filter = category => page.locator('[data-filter="' + category + '"]');
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
      assert.equal(await visible.count(), 24);
      assert.equal(await filter('all').textContent(), 'All 24');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const lastCard = page.locator('.prob').last();
      if (width < 760) {
        assert.equal(await lastCard.evaluate(el => getComputedStyle(el).transitionDuration), '0s');
      } else {
        assert.equal(await lastCard.evaluate(el => getComputedStyle(el).opacity), '0');
        await lastCard.scrollIntoViewIfNeeded();
        await page.waitForFunction(() => getComputedStyle(document.querySelector('.prob:last-child')).opacity === '1');
        await search.scrollIntoViewIfNeeded();
      }

      for (const [query, numbers] of [
        ['RASHI', [1]], ['ra\u0304shio', [1]], [' tests   PRINT ', [3]], ['syllabus', [5, 20]],
        ['stats', [1]], ['stats calculators', [1]], ['answer keys', [3]], ['quiz', [3]], ['make a test', [3]],
        ['computer science', [4]], ['programming', [4]], ['welding', [14, 15]],
        ['leaf', [13]], ['O.G.R.E', [17]], ['ogre', [17]], ['ocr handwriting', [18]], ['AgentEvo', [24]]
      ]) {
        await search.fill(query);
        assert.deepEqual(await visible.allTextContents(), numbers.map(n => n + '.'), query);
        assert.equal(await status.textContent(), 'Showing ' + numbers.length + ' of 24 projects');
        assert.equal(await page.locator('#loose-title').isVisible(), numbers.some(n => n > 16));
        assert.equal(await page.locator('.problems').isVisible(), numbers.some(n => n <= 16));
      }
      assert.deepEqual(await page.locator('.grp:visible').allTextContents(), ['Home lab']);
      await filter('class').click();
      assert.equal(await visible.count(), 0);
      assert.match(await status.textContent(), /Choose All to see 1 match/);
      assert.equal(await filter('all').innerText(), 'All');
      await filter('all').press('Enter');
      assert.deepEqual(await visible.allTextContents(), ['24.']);
      await search.press('Escape');
      for (const [category, count] of [['class', 14], ['make', 7], ['lab', 3]]) {
        await filter(category).click();
        assert.equal(await page.locator('.filters [aria-pressed="true"]').getAttribute('data-filter'), category);
        assert.equal(await visible.count(), count);
        assert.equal(await status.textContent(), 'Showing ' + count + ' of 24 projects');
      }
      await search.fill('photo');
      assert.deepEqual(await visible.allTextContents(), ['13.', '23.']);
      assert.equal(await page.locator('.prob:visible').evaluate(el => getComputedStyle(el).opacity), '1');
      await search.fill('zzzzzz');
      assert.match(await status.textContent(), /No matching projects/);
      assert.equal(await page.locator('.grp:visible, #loose-title:visible, .problems:visible').count(), 0);
      await search.press('Escape');
      assert.equal(await visible.count(), 3);
      await search.fill('plant');
      await search.press('Tab');
      await page.keyboard.press('Enter');
      assert.equal(await search.evaluate(el => document.activeElement === el), true);
      assert.equal(await search.inputValue(), '');
      assert.equal(await filter('all').getAttribute('aria-pressed'), 'true');
      assert.equal(await visible.count(), 24);
      assert.equal(await page.locator('.finder').evaluate(el => el.scrollWidth <= el.clientWidth), true);
      await page.close();
      console.log('ok - directory at', width, theme);
    }
  }

  const page = await openHome(1280, 'light', false);
  assert.equal(await page.locator('.finder').isVisible(), false);
  const links = await page.locator('.prob h3 a:visible, .looseleaf h3 a:visible').evaluateAll(as => as.map(a => a.href));
  assert.equal(links.length, 24);
  assert.equal(new Set(links).size, 24);
  assert.ok(links.every(href => href.startsWith('https://')));
  assert.ok(await page.locator('.prob').evaluateAll(cards => cards.every(el => getComputedStyle(el).opacity === '1')));
  assert.equal(await page.locator('.prob h3 a').first().getAttribute('href'), 'https://rashio.app/');
  assert.equal(await page.locator('.looseleaf h3 a').last().getAttribute('href'), 'https://github.com/shuff57/agent-evo');
  assert.match(await page.locator('.ctas a[href="#problems"]').textContent(), /24 projects/);
  assert.match(await page.locator('meta[property="og:description"]').getAttribute('content'), /Twenty-four problems/);
  assert.deepEqual(errors, []);
  console.log('ok - static counts and direct links without JavaScript, no page errors');
} finally {
  await browser.close();
}
