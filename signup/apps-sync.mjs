#!/usr/bin/env node
// Keeps the static front-door pages in step with their shared parts:
//   - apps.json and the app cards in apps.html come from signup/apps.js
//   - every front-door page gets the same <head> basics, header and footer
// Only the text between <!-- name:start --> and <!-- name:end --> markers is rewritten.
//
//   node signup/apps-sync.mjs           write the files
//   node signup/apps-sync.mjs --check   exit 1 if any file is out of date (the tests run this)

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APPS, SIGN_IN_TEXT, STATUS_TEXT, appsDocument } from './apps.js';
import { brandName, escapeHtml } from './views.js';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// Every front-door page, with the nav item it marks as current.
export const PAGES = {
  'apps.html': 'apps',
  'contact.html': 'contact',
  'privacy.html': '',
  'terms.html': '',
  'privacy/bookshelf.html': '',
  'privacy/rashio.html': '',
  'privacy/shcode.html': '',
  'privacy/inishial.html': '',
  'privacy/4u3d.html': '',
};


const host = url => new URL(url).host;

export function appCards(apps = APPS) {
  const cards = apps.map(app => {
    const usesLhd = app.signIn === 'lefthanddev' || app.signIn === 'both';
    const primary = app.status === 'soon'
      ? `<a class="btn" href="${escapeHtml(app.url)}" aria-label="Visit ${escapeHtml(app.name)}">Visit</a>`
      : usesLhd
        ? `<a class="btn" href="${escapeHtml(app.signInUrl)}" aria-label="Sign in with LeftHandDev to ${escapeHtml(app.name)}">Sign in with LeftHandDev</a>`
        : `<a class="btn" href="${escapeHtml(app.url)}" aria-label="Open ${escapeHtml(app.name)}">Open</a>`;
    const label = escapeHtml(app.name);
    const open = usesLhd && app.signInUrl !== app.url && app.status !== 'soon'
      ? `<a href="${escapeHtml(app.url)}" aria-label="Open ${label}">Open</a>` : '';
    return `<li class="app" id="app-${escapeHtml(app.id)}">
<div class="app-head"><h2><a href="${escapeHtml(app.url)}">${brandName(app.name)}</a></h2><span class="stamp ${escapeHtml(app.status)}">${escapeHtml(STATUS_TEXT[app.status])}</span></div>
<p class="tag">${escapeHtml(app.tagline)}</p>
<p class="addr">${escapeHtml(host(app.url))}</p>
<p class="signin" data-signin="${escapeHtml(app.signIn)}">${escapeHtml(SIGN_IN_TEXT[app.signIn])}</p>
<p class="links">${primary}${open}<a href="${escapeHtml(app.privacy)}" aria-label="${label} privacy">Privacy</a></p>
</li>`;
  });
  return `<ul class="apps" aria-label="LeftHandDev apps">\n${cards.join('\n')}\n</ul>`;
}

export function headBlock() {
  return `<meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <script>
    (function () {
      var t = null;
      try { t = localStorage.getItem('lhd-theme'); } catch (e) {}
      if (t !== 'light' && t !== 'dark') t = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', t);
    })();
  </script>
  <link rel="icon" href="/favicon.ico" sizes="any">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml" media="(prefers-color-scheme: light)">
  <link rel="icon" href="/favicon-dark.svg" type="image/svg+xml" media="(prefers-color-scheme: dark)">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <link rel="preload" href="/fonts/bricolage-latin.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/site.css">
  <script src="/site.js" defer></script>`;
}

// The logo is read from the home page so there is one copy of the drawing.
export function logo() {
  const home = readFileSync(join(ROOT, 'index.html'), 'utf8');
  const match = home.match(/<a class="logo" href="\/" aria-label="LeftHandDev home">[\s\S]*?<\/svg><\/a>/);
  if (!match) throw new Error('index.html has no logo link to copy');
  return match[0];
}

export function headerBlock(current) {
  const item = (id, href, text, extra = '') =>
    `<a${extra} href="${href}"${current === id ? ' aria-current="page"' : ''}>${text}</a>`;
  return `<a class="skip" href="#main">Skip to the content</a>
  <div class="page">
    <header class="sheet-head">
      ${logo()}
      <span class="field">Name: <b><a href="/">Left Hand Dev</a></b></span>
      <nav aria-label="Primary">
        ${item('home', '/', 'Home', ' class="nav-home"')}
        ${item('apps', '/apps', 'Apps')}
        ${item('contact', '/contact', 'Contact')}
        <button type="button" class="theme-toggle" id="theme-toggle" aria-label="Switch to dark mode"><span class="tt-ink" aria-hidden="true"></span><span class="tt-label">Dark</span></button>
      </nav>
    </header>`;
}

export function footerBlock() {
  return `<footer>
      <span>LeftHandDev &middot; <span id="year">2026</span></span>
      <nav aria-label="Site">
        <a href="/apps">Apps</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="/contact">Contact</a><a href="https://github.com/shuff57">GitHub</a>
      </nav>
    </footer>
  </div>`;
}

export function replaceBlock(text, name, content, file) {
  const start = `<!-- ${name}:start -->`;
  const end = `<!-- ${name}:end -->`;
  const from = text.indexOf(start);
  const to = text.indexOf(end);
  if (from < 0 || to < from) throw new Error(`${file} is missing the ${name} markers`);
  return text.slice(0, from + start.length) + '\n  ' + content + '\n  ' + text.slice(to);
}

export function expectedFiles() {
  const files = { 'apps.json': JSON.stringify(appsDocument(), null, 2) + '\n' };
  for (const [file, current] of Object.entries(PAGES)) {
    let text = readFileSync(join(ROOT, file), 'utf8');
    text = replaceBlock(text, 'head', headBlock(), file);
    text = replaceBlock(text, 'header', headerBlock(current), file);
    text = replaceBlock(text, 'footer', footerBlock(), file);
    if (file === 'apps.html') text = replaceBlock(text, 'apps', appCards(), file);
    files[file] = text;
  }
  return files;
}

export function staleFiles() {
  return Object.entries(expectedFiles()).filter(([file, text]) => {
    try { return readFileSync(join(ROOT, file), 'utf8') !== text; } catch { return true; }
  }).map(([file]) => file);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    const stale = staleFiles();
    if (stale.length) {
      console.error('Out of date, run `node signup/apps-sync.mjs`: ' + stale.join(', '));
      process.exit(1);
    }
  } else {
    for (const [file, text] of Object.entries(expectedFiles())) writeFileSync(join(ROOT, file), text);
  }
}
