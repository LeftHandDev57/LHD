// The bookSHelf look is for visitors from bookSHelf, and for nobody else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from './index.js';
import { cameFromBookshelf } from './bookshelf-look.js';

const login = 'https://login.example', site = 'https://lefthanddev.com';
const env = { LHD_BRANDED_LOGIN: '1', LHD_GOOGLE_PROVIDER_ID: 'provider0provider0', SETUP_ORIGIN: login, SITE_ORIGIN: site, RAUTHY_URL: login + '/auth/v1',
  FIRST_PARTY_SIGNUP: '1', LHD_PUBLIC_SIGNUP: '1', LHD_TURNSTILE_OPTIONAL: '1', LHD_STUDENT_SIGNUP: '1' };
const get = async (path, base = login) => (await worker.fetch(new Request(base + path, { headers: { 'Sec-Fetch-Mode': 'navigate', Accept: 'text/html' } }), env));
const signin = async redirect_uri => (await get('/auth/v1/oidc/authorize?' + new URLSearchParams({ client_id: 'app', redirect_uri, state: 's' }))).text();
const ids = html => [...html.matchAll(/ id="([^"]+)"/g)].map(match => match[1]).filter(id => id !== 'password-hint').sort();
const callback = 'https://oerbookshelf.app/api/account/oauth2/callback/lefthanddev';

test('only the exact address of bookSHelf counts as bookSHelf', () => {
  assert.equal(cameFromBookshelf(callback), true);
  for (const other of ['https://hw.oerbookshelf.app/lefthanddevcallback.php', 'https://oerbookshelf.app.evil.example/cb', 'https://evil.example/?https://oerbookshelf.app/',
    'http://oerbookshelf.app/cb', 'https://oerbookshelf.app@evil.example/', 'not an address', '', null, undefined]) assert.equal(cameFromBookshelf(other), false, String(other));
});

test('sign-in from bookSHelf has its look, and every part the script needs', async () => {
  const dressed = await signin(callback), plain = await signin('https://rashio.app/cb');
  assert.match(dressed, /<html lang="en" class="bookshelf">/);
  assert.match(dressed, /<a class="brand" href="https:\/\/oerbookshelf\.app\/">/);
  assert.deepEqual(ids(dressed), ids(plain), 'the same boxes, buttons and messages');
  assert.match(dressed, /source=bookshelf&amp;return=%2F/, 'a new person comes back to bookSHelf');
  assert.match(dressed, /href="\/signup\/forgot\?for=bookshelf"/);
  assert.match(dressed, /LeftHandDev/, 'it says whose account it is');
  assert.doesNotMatch(dressed, / style=|<style/, 'the policy allows no styles in the page');
  assert.match(dressed, /<script src="\/signin\/app\.js\?for=bookshelf" defer>/);
  assert.match(plain, /<script src="\/signin\/app\.js" defer>/);
  const [own, shared] = await Promise.all(['/signin/app.js?for=bookshelf', '/signin/app.js'].map(async path => (await get(path)).text()));
  assert.ok(own.startsWith(shared), 'the same sign-in script, with the password button after it');
  assert.match(own.slice(shared.length), /Show password/);
  assert.doesNotMatch(shared, /Show password/);
});

test('nobody else sees it', async () => {
  for (const redirect of ['https://rashio.app/cb', 'https://hw.oerbookshelf.app/lefthanddevcallback.php', 'https://officecraft.lefthanddev.com/cb', 'https://oerbookshelf.app.evil.example/cb']) {
    const html = await signin(redirect);
    assert.match(html, /<html lang="en"><meta/);
    assert.match(html, /<header><a href="\/">Left Hand Dev<\/a>/);
    assert.doesNotMatch(html, /class="bookshelf"|class="brand"/);
  }
  for (const source of ['', 'rashio', 'myopenstem', 'officecraft', 'lefthandcloud']) assert.doesNotMatch(await (await get('/signup/?source=' + source, site)).text(), /class="bookshelf"/, source);
  const css = await (await get('/signup/style.css', site)).text(), added = css.slice(css.indexOf('\n.bookshelf{'));
  const selectors = added.replace(/@media\([^)]*\)\{/g, '').split('}').map(rule => rule.split('{')[0].trim()).filter(Boolean).flatMap(list => list.split(/,(?![^(]*\))/));
  assert.ok(selectors.length > 30);
  assert.deepEqual(selectors.filter(selector => !selector.startsWith('.bookshelf')), [], 'every added rule needs the bookSHelf page');
});

test('sign-up from bookSHelf has the look, with the same questions', async () => {
  const html = await (await get('/signup/?source=bookshelf&return=/tutor&kind=personal&student=1', site)).text();
  assert.match(html, /class="bookshelf"/);
  for (const part of ['name="student" value="1"', 'name="age13"', 'I&#8217;m 13 or older', 'not your school one', 'removed after about two weeks']) assert.ok(html.includes(part), part);
  assert.match(html, /href="https:\/\/oerbookshelf\.app\/auth\/login"/);
});
