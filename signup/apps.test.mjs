import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { APPS, APPS_VERSION, SIGN_IN_TEXT, STATUS_TEXT, appsDocument } from './apps.js';
import { PAGES, ROOT, appCards, staleFiles } from './apps-sync.mjs';
import { MAIL_URL, accountScript, accountView, appsSection } from './account.js';
import worker from './index.js';

const read = file => readFileSync(join(ROOT, file), 'utf8');

test('the app list is plain, complete data', () => {
  assert.equal(APPS_VERSION, 1);
  const ids = APPS.map(app => app.id);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  for (const want of ['bookshelf', 'rashio', 'vershion', 'dad', 'officecraft', '4u3d', 'inishial', 'shcode', 'mail', 'cloud']) {
    assert.ok(ids.includes(want), want);
  }
  for (const app of APPS) {
    assert.match(app.id, /^[a-z0-9]+$/);
    const required = ['id', 'name', 'tagline', 'url', 'signInUrl', 'signIn', 'status', 'group', 'mark', 'color'];
    for (const key of required) assert.ok(Object.hasOwn(app, key), `${app.id} has ${key}`);
    for (const key of Object.keys(app)) assert.ok([...required, 'short'].includes(key), `${app.id}: unknown field ${key}`);
    assert.ok(['apps', 'workspace'].includes(app.group), app.id);
    assert.match(app.mark, /^[A-Za-z0-9]{1,3}$/, app.id);
    assert.match(app.color, /^#[0-9a-f]{6}$/, app.id);
    if (app.short !== undefined) assert.match(app.short, /^[A-Za-z ]{1,12}$/, app.id);
    for (const url of [app.url, app.signInUrl]) assert.equal(new URL(url).protocol, 'https:', app.id);
    assert.ok(Object.hasOwn(SIGN_IN_TEXT, app.signIn), app.id);
    assert.ok(Object.hasOwn(STATUS_TEXT, app.status), app.id);
    for (const text of [app.name, app.tagline]) assert.doesNotMatch(text, /[<>]/, 'no HTML in the data');
  }
  assert.ok(Object.isFrozen(APPS));
});

test('apps.json and every front-door page are in step with their sources', () => {
  assert.deepEqual(staleFiles(), [], 'run `node signup/apps-sync.mjs`');
  assert.deepEqual(JSON.parse(read('apps.json')), JSON.parse(JSON.stringify(appsDocument())));
  const launcher = read('apps.html');
  for (const app of APPS) {
    assert.ok(launcher.includes(`id="app-${app.id}"`), app.id);
  }
});

test('the launcher escapes what it is given and names each repeated link', () => {
  const html = appCards([{ id: 'x', name: 'a<b>SH"', tagline: '<script>', url: 'https://x.test/?a=1&b=2', signInUrl: 'https://x.test/in', signIn: 'both', status: 'live', group: 'apps', mark: 'x', color: '#000000' }]);
  assert.doesNotMatch(html, /<script>|<b>/);
  assert.match(html, /a&lt;b&gt;<span class="sh">SH<\/span>&quot;/);
  assert.match(html, /href="https:\/\/x\.test\/\?a=1&amp;b=2"/);
  assert.match(html, /aria-label="Sign in with LeftHandDev to a&lt;b&gt;SH&quot;">Sign in with LeftHandDev</);
  assert.match(html, /aria-label="Open a&lt;b&gt;SH&quot;">Open</);
  const own = appCards([{ ...APPS.find(app => app.signIn === 'own' && app.status === 'live') }]);
  assert.doesNotMatch(own, /Sign in with LeftHandDev</, 'an app on its own sign-in is not offered LeftHandDev');
});

test('every internal link on the front-door pages lands somewhere', () => {
  const workerPaths = new Set(['/signup', '/signup/forgot']);
  const exists = path => {
    if (workerPaths.has(path)) return true;
    if (path === '/') return true;
    const clean = path.replace(/^\//, '');
    return existsSync(join(ROOT, clean)) || existsSync(join(ROOT, clean + '.html'));
  };
  for (const file of Object.keys(PAGES)) {
    const html = read(file);
    for (const [, href] of html.matchAll(/href="(\/[^"#]*)(#[^"]*)?"/g)) assert.ok(exists(href), `${file} links to ${href}`);
    for (const [, id] of html.matchAll(/href="#([^"]+)"/g)) assert.ok(html.includes(`id="${id}"`), `${file} links to #${id}`);
    const pageIds = [...html.matchAll(/ id="([^"]+)"/g)].map(match => match[1]);
    assert.equal(new Set(pageIds).size, pageIds.length, `${file} has duplicate ids`);
    assert.match(html, /<main id="main">/, file);
    assert.match(html, /<html lang="en">/, file);
  }
});

// The privacy and terms drafts wait for the owner's review on branch lhd-legal-pages. Until they
// ship, nothing that goes live may link to them (Pages would answer with the home page).
test('nothing that goes live links to the held privacy and terms pages', async () => {
  const held = /(?:href="|lefthanddev\.com)\/(?:privacy|terms)\b|"privacy"\s*:/;
  for (const file of [...Object.keys(PAGES), 'index.html', 'apps.json']) assert.doesNotMatch(read(file), held, file);
  for (const file of ['privacy.html', 'terms.html', 'privacy']) assert.ok(!existsSync(join(ROOT, file)), `${file} is held`);
  assert.doesNotMatch(await accountView().text(), held, 'account page');
  assert.doesNotMatch(accountScript, held, 'account script');
});

test('the public pages name no server internals', () => {
  for (const file of [...Object.keys(PAGES), 'apps.json', 'site.css', 'site.js']) {
    const text = read(file);
    assert.doesNotMatch(text, /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, `${file}: IP address`);
    assert.doesNotMatch(text, /huffpalmer|rauthy|stalwart|opencloud|pangolin|traefik|\bNAS\b|\bVPS\b|tailnet|client_id/i, `${file}: internals`);
  }
});

test('the account page lists the apps from the shared list and links each one', async () => {
  const section = appsSection();
  for (const app of APPS) {
    const usesLhd = app.signIn !== 'own';
    assert.ok(section.includes(`href="${usesLhd ? app.signInUrl : app.url}"`), app.id);
  }
  const lhdList = section.split('These still use their own sign-in')[0];
  for (const app of APPS.filter(app => app.signIn === 'own')) assert.ok(!lhdList.includes(app.url), `${app.id} is not listed as a LeftHandDev app`);
  assert.match(section, /href="https:\/\/lefthanddev\.com\/apps"/);

  const response = accountView();
  const body = await response.text();
  assert.ok(body.includes(section));
  assert.match(body, /id="mail-branded" hidden/);
  assert.equal(MAIL_URL, APPS.find(app => app.id === 'mail').url);
  assert.ok(body.includes(`<a href="${MAIL_URL}">Open LeftHandDev Mail</a>`), 'the mail link follows the shared list');
  assert.match(body, /id="mail-personal" hidden/);
  assert.doesNotMatch(body, /lhd-mail-pilot|rauthy/i, 'no group names or provider names on the page');
  assert.match(response.headers.get('Content-Security-Policy'), /default-src 'none'/, 'the page keeps its strict policy');

  const served = await worker.fetch(new Request('https://login.lefthanddev.com/account', { headers: { Accept: 'text/html' } }), {
    LHD_BRANDED_LOGIN: '1', SITE_ORIGIN: 'https://lefthanddev.com', SETUP_ORIGIN: 'https://login.lefthanddev.com', RAUTHY_URL: 'https://login.lefthanddev.com/auth/v1',
  });
  assert.equal(served.status, 200);
  assert.ok((await served.text()).includes(section), 'the Worker serves the list at /account');
});

test('the account script shows the right mail line for a branded or a personal address', () => {
  const nodes = {};
  const element = () => ({ hidden: false, textContent: '' });
  for (const id of ['#mail-branded', '#mail-personal']) nodes[id] = element();
  const addresses = [element(), element()];
  const source = accountScript.match(/function showMail\(email\) \{[\s\S]*?\n\}/)[0];
  const showMail = new Function('$', 'document', source + '; return showMail;')(
    selector => nodes[selector], { querySelectorAll: () => addresses });

  showMail('someone@lefthanddev.com');
  assert.equal(nodes['#mail-branded'].hidden, false);
  assert.equal(nodes['#mail-personal'].hidden, true);
  assert.deepEqual(addresses.map(node => node.textContent), ['someone@lefthanddev.com', 'someone@lefthanddev.com']);

  showMail('someone@example.org');
  assert.equal(nodes['#mail-branded'].hidden, true);
  assert.equal(nodes['#mail-personal'].hidden, false);

  showMail('someone@lefthanddevXcom');
  assert.equal(nodes['#mail-branded'].hidden, true, 'the dot is a dot, not any character');

  showMail('someone@lefthanddev.com.example.org');
  assert.equal(nodes['#mail-branded'].hidden, true, 'only the real domain counts');
  assert.match(accountScript, /showMail\(user\.email\)/);
  assert.doesNotMatch(source, /innerHTML/, 'the address is set as text');
});
