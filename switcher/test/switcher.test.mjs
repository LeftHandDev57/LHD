// Unit tests for the switcher's pure logic and the apps.json copy.
//   node --test switcher/test/switcher.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { APPS_JSON, SCRIPT, appsFromJson, withApps } from '../tools/sync-apps.mjs';

const source = readFileSync(SCRIPT, 'utf8');
function load() {
  const ctx = { URL };
  vm.runInNewContext(source, ctx);
  return ctx.LHDSwitcherInternals;
}
const S = load();
const BASE = 'https://app.example/page';
const attrs = (o) => (n) => (Object.hasOwn(o, n) ? o[n] : null);

test('the copy of the app list in v1.js matches apps.json', () => {
  const apps = appsFromJson(readFileSync(APPS_JSON, 'utf8'));
  assert.equal(withApps(source, apps), source, 'run node switcher/tools/sync-apps.mjs');
  assert.deepEqual(JSON.parse(JSON.stringify(S.APPS)), apps);
});

test('apps.json has the agreed shape and every app is usable', () => {
  const data = JSON.parse(readFileSync(APPS_JSON, 'utf8'));
  assert.equal(data.version, 1);
  const ids = new Set();
  for (const a of data.apps) {
    assert.match(a.id, /^[a-z0-9-]+$/, a.id);
    assert.ok(!ids.has(a.id), `duplicate id ${a.id}`);
    ids.add(a.id);
    assert.ok(a.name && a.name.trim(), `${a.id} name`);
    assert.ok(S.httpsUrl(a.url), `${a.id} url must be https`);
    // Look fields are optional (the launcher's list may not carry them), but must be valid when present.
    if (a.group !== undefined) assert.ok(['apps', 'workspace'].includes(a.group), `${a.id} group`);
    if (a.color !== undefined) assert.match(a.color, /^#[0-9a-f]{6}$/i, `${a.id} color`);
  }
  assert.equal(S.cleanApps(data.apps).length, data.apps.length, 'no app is dropped by the switcher');
});

test('app tile colours keep white text readable (WCAG AA, 4.5:1)', () => {
  const lum = (hex) => {
    const c = hex.slice(1).match(/../g).map((h) => parseInt(h, 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const colours = [...JSON.parse(readFileSync(APPS_JSON, 'utf8')).apps.map((a) => a.color).filter(Boolean), ...['#4e2a84', '#1d4f91', '#00646e', '#1f6f43', '#7a4b00', '#8a3b12', '#9b1c4a', '#3a4a5c']];
  for (const c of colours) assert.ok(1.05 / (lum(c) + 0.05) >= 4.5, `${c} is too light for white text`);
});

test("the launcher's shape (tagline, signInUrl, status, no look fields) works as-is", () => {
  const text = JSON.stringify({ version: 1, apps: [{ id: 'dad', name: 'D.A.D', tagline: 'Assessments.', url: 'https://dad.example/', signInUrl: 'https://dad.example/', signIn: 'own', status: 'live', privacy: '/privacy#dad' }] });
  const [copy] = appsFromJson(text);
  assert.deepEqual(copy, { id: 'dad', name: 'D.A.D', url: 'https://dad.example/', description: 'Assessments.' });
  const [a] = S.cleanApps([copy]);
  assert.equal(a.group, 'apps');
  const [m, c, x] = S.cleanApps([{ id: 'mail', name: 'Mail', url: 'https://m.example/' }, { id: 'cloud', name: 'Cloud', url: 'https://c.example/' }, { id: 'mail2', name: 'M2', url: 'https://m2.example/', group: 'apps' }]);
  assert.deepEqual([m.group, c.group, x.group], ['workspace', 'workspace', 'apps']);
  assert.equal(a.mark, 'D');
  assert.match(a.color, /^#[0-9a-f]{6}$/);
});

test('only https app addresses are kept', () => {
  assert.equal(S.httpsUrl('https://a.example/x'), 'https://a.example/x');
  for (const bad of ['http://a.example/', 'javascript:alert(1)', 'data:text/html,hi', '//a.example', '/relative', '', null, 42]) {
    assert.equal(S.httpsUrl(bad), null, String(bad));
  }
  const kept = S.cleanApps([
    { id: 'ok', name: 'OK', url: 'https://ok.example/' },
    { id: 'js', name: 'JS', url: 'javascript:alert(1)' },
    { id: 'plain', name: 'Plain', url: 'http://plain.example/' },
    { id: 'ok', name: 'Duplicate', url: 'https://dup.example/' },
    { name: 'No id', url: 'https://x.example/' },
    null,
  ]);
  assert.deepEqual([...kept.map((a) => a.id)], ['ok']);
});

test('cleanApps fills safe defaults and trims marks', () => {
  const [a] = S.cleanApps([{ id: 'x', name: 'rāSHio', url: 'https://r.example/', color: 'red; background:url(x)', mark: 'ABCDE', group: 'other' }]);
  assert.equal(a.color, S.colorFor('x'));
  assert.equal(a.mark, 'ABC');
  assert.equal(a.group, 'apps');
  const [b] = S.cleanApps([{ id: 'y', name: 'ērSH', url: 'https://r.example/' }]);
  assert.equal(b.mark, 'ē');
});

test('sign-in and sign-out links: relative or https only', () => {
  assert.equal(S.navUrl('/logout', BASE), 'https://app.example/logout');
  assert.equal(S.navUrl('https://other.example/out', BASE), 'https://other.example/out');
  assert.equal(S.navUrl('/logout', 'http://localhost:8741/demo'), 'http://localhost:8741/logout');
  for (const bad of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,x', 'http://evil.example/', '', null]) {
    assert.equal(S.navUrl(bad, BASE), null, String(bad));
  }
});

test('initial and avatar colour', () => {
  assert.equal(S.initialOf('ada lovelace', 'x@example.com'), 'A');
  assert.equal(S.initialOf('', 'zed@example.com'), 'Z');
  assert.equal(S.initialOf('  ', ''), '');
  assert.equal(S.initialOf('ēva', ''), 'Ē');
  assert.equal(S.colorFor('Ada@Example.com'), S.colorFor('ada@example.com'));
  assert.match(S.colorFor(''), /^#[0-9a-f]{6}$/);
});

test('readOptions: identity, sign-out, sign-in and defaults', () => {
  const none = S.readOptions(attrs({}), BASE);
  assert.equal(none.signedIn, false);
  assert.equal(none.signout, null);
  assert.equal(none.signin, null);
  assert.equal(none.account, S.ACCOUNT_URL);
  assert.equal(none.show, 'both');

  const full = S.readOptions(attrs({ 'data-name': ' Ada ', 'data-email': 'ada@example.com', 'data-signout': '/logout', 'data-current': 'bookshelf' }), BASE);
  assert.equal(full.name, 'Ada');
  assert.equal(full.signedIn, true);
  assert.equal(full.signout.url, 'https://app.example/logout');
  assert.equal(full.current, 'bookshelf');

  const eventOnly = S.readOptions(attrs({ 'data-signout': '', 'data-signed-in': '' }), BASE);
  assert.deepEqual({ ...eventOnly.signout }, { url: null });
  assert.equal(eventOnly.signedIn, true);

  const hostile = S.readOptions(attrs({ 'data-signout': 'javascript:alert(1)', 'data-signin': 'javascript:alert(2)', 'data-account': 'http://evil.example/', 'data-show': 'bogus' }), BASE);
  assert.equal(hostile.signout.url, null);
  assert.equal(hostile.signin, null);
  assert.equal(hostile.account, S.ACCOUNT_URL);
  assert.equal(hostile.show, 'both');

  assert.equal(S.readOptions(attrs({ 'data-name': 'x'.repeat(500) }), BASE).name.length, 80);
});

test('the script adds no <style> element or style attribute on the main path', () => {
  // style-src 'self' pages (the login host) block both; CSSOM and adoptedStyleSheets are allowed.
  assert.doesNotMatch(source, /setAttribute\(\s*['"]style['"]/);
  assert.doesNotMatch(source, /innerHTML|insertAdjacentHTML|document\.write/);
  assert.match(source, /adoptedStyleSheets/);
});

test('the account menu links the published Privacy and Terms pages', () => {
  // Live since LHD main 225e8b7 (2026-12-06); they were held before that.
  assert.match(source, /PRIVACY_URL = 'https:\/\/lefthanddev\.com\/privacy'/);
  assert.match(source, /TERMS_URL = 'https:\/\/lefthanddev\.com\/terms'/);
});

test('pinned releases are immutable: each file matches its recorded sha384', async () => {
  const { readdirSync } = await import('node:fs');
  const { DIR, readIntegrity, sri, fileFor } = await import('../tools/release.mjs');
  const data = readIntegrity();
  assert.ok(data.latest && data.releases[data.latest], 'integrity.json names its latest release');
  for (const [version, r] of Object.entries(data.releases)) {
    assert.equal(r.file, fileFor(version));
    assert.equal(sri(readFileSync(DIR + r.file)), r.integrity, `${r.file} was changed after release; cut a new version instead`);
  }
  const listed = new Set(Object.values(data.releases).map((r) => r.file));
  for (const f of readdirSync(DIR).filter((f) => /^v1\.\d+\.\d+\.js$/.test(f))) assert.ok(listed.has(f), `${f} is not in integrity.json`);
});

test('data-icon: "lhd" opts in to the hand mark; anything else keeps the grid', () => {
  assert.equal(S.readOptions(attrs({}), BASE).icon, 'grid');
  assert.equal(S.readOptions(attrs({ 'data-icon': 'lhd' }), BASE).icon, 'lhd');
  for (const v of ['', 'LHD', 'javascript:alert(1)', 'https://x.example/i.svg']) {
    assert.equal(S.readOptions(attrs({ 'data-icon': v }), BASE).icon, 'grid', v);
  }
});

