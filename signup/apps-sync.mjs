#!/usr/bin/env node
// Keeps the static front-door pages in step with their shared parts:
//   - apps.json and the app cards in apps.html come from signup/apps.js
//   - every front-door page gets the same <head> basics, header and footer
// Only the text between <!-- name:start --> and <!-- name:end --> markers is rewritten.
//
//   node signup/apps-sync.mjs           write the files
//   node signup/apps-sync.mjs --check   exit 1 if any file is out of date (the tests run this)

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APPS, SIGN_IN_TEXT, STATUS_TEXT, appsDocument } from './apps.js';
import { APP_PAGES, SITE_DESCRIPTION } from './app-pages.js';
import { brandName, escapeHtml } from './views.js';

export const SITE = 'https://lefthanddev.com';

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

// Pages written whole by this script (no hand-edited parts).
export const GENERATED_PAGES = ['about.html', '404.html', ...APPS.map(app => `apps/${app.id}.html`)];

// The pages a search engine should list, in order.
export const SITEMAP_FILES = ['index.html', 'about.html', 'apps.html', ...APPS.map(app => `apps/${app.id}.html`),
  'contact.html', 'privacy.html', 'terms.html', 'privacy/bookshelf.html', 'privacy/rashio.html', 'privacy/shcode.html',
  'privacy/inishial.html', 'privacy/4u3d.html'];

function wholePage({ file, title, description, current = '', body, noindex = false }) {
  return `<!doctype html>
<html lang="en">
<head>
  <!-- head:start -->
  ${headBlock(file)}
  <!-- head:end -->
  <title>${escapeHtml(title)} | Left Hand Dev</title>
  <meta name="description" content="${escapeHtml(description)}">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">${noindex ? '\n  <meta name="robots" content="noindex">' : ''}
</head>
<body>
  <!-- header:start -->
  ${headerBlock(current)}
  <!-- header:end -->
    <main id="main">
${body}
    </main>
  <!-- footer:start -->
  ${footerBlock()}
  <!-- footer:end -->
</body>
</html>
`;
}

const paragraphs = list => list.map(text => `          <p>${escapeHtml(text)}</p>`).join('\n');

export function appPage(app) {
  const page = APP_PAGES[app.id];
  const usesLhd = app.signIn === 'lefthanddev' || app.signIn === 'both';
  const open = app.status === 'soon'
    ? `<a class="btn" href="${escapeHtml(app.url)}">Visit ${escapeHtml(app.name)}</a>`
    : usesLhd
      ? `<a class="btn" href="${escapeHtml(app.signInUrl)}">Sign in with LeftHandDev</a> <a class="textlink" href="${escapeHtml(app.url)}">Open ${escapeHtml(app.name)}</a>`
      : `<a class="btn" href="${escapeHtml(app.url)}">Open ${escapeHtml(app.name)}</a>`;
  const description = `${app.name}: ${app.tagline} ${page.for}`;
  return wholePage({ file: `apps/${app.id}.html`, title: app.name, description, current: 'apps', body: `      <section class="intro" aria-labelledby="page-title">
        <p class="crumb"><a href="/apps">Apps</a></p>
        <h1 id="page-title">${brandName(app.name)}</h1>
        <p class="lede">${escapeHtml(app.tagline)}</p>
      </section>
      <div class="doc">
        <aside class="toc" aria-labelledby="facts-title">
          <h2 id="facts-title">At a glance</h2>
          <table class="facts">
            <tr><th scope="row">Address</th><td><a href="${escapeHtml(app.url)}">${escapeHtml(host(app.url))}</a></td></tr>
            <tr><th scope="row">For</th><td>${escapeHtml(page.for)}</td></tr>
            <tr><th scope="row">Sign-in</th><td>${escapeHtml(SIGN_IN_TEXT[app.signIn])}</td></tr>
            <tr><th scope="row">Status</th><td>${escapeHtml(STATUS_TEXT[app.status])}</td></tr>
          </table>
        </aside>
        <article>
          <h2>What it does</h2>
${paragraphs(page.paragraphs)}
          <p class="ctas">${open}</p>
          <p>Privacy: <a href="${escapeHtml(app.privacy)}">how ${escapeHtml(app.name)} handles your information</a>.</p>
        </article>
      </div>` });
}

export function aboutPage() {
  const list = APPS.map(app => `            <li><a href="/apps/${escapeHtml(app.id)}">${brandName(app.name)}</a>: ${escapeHtml(app.tagline)}</li>`).join('\n');
  return wholePage({ file: 'about.html', title: 'About', description: SITE_DESCRIPTION, body: `      <section class="intro" aria-labelledby="page-title">
        <h1 id="page-title">About Left Hand Dev</h1>
        <p class="lede">${escapeHtml(SITE_DESCRIPTION)}</p>
      </section>
      <div class="doc">
        <aside class="toc" aria-labelledby="toc-title">
          <h2 id="toc-title">On this page</h2>
          <ol>
            <li><a href="#who">Who makes it</a></li>
            <li><a href="#for">Who it is for</a></li>
            <li><a href="#account">One account</a></li>
            <li><a href="#apps">The apps</a></li>
            <li><a href="#rules">How the apps are built</a></li>
          </ol>
        </aside>
        <article>
          <h2 id="who">Who makes it</h2>
          <p>Left Hand Dev is a one-teacher software shop. I&#8217;m Steven Huff, a math educator, computer science teacher and curriculum developer with more than ten years in classrooms from elementary school through college. I write these apps for the classes I teach and the teachers I work with. The name is literal: I&#8217;m left-handed.</p>
          <p>Each app started as a real problem in a real classroom: a statistics class that needed a calculator students could actually use, a reading assignment that needed a textbook students would actually read, a stack of tests that needed shuffled versions and an answer key.</p>
          <h2 id="for">Who it is for</h2>
          <p>The apps are for teachers and their students. Teachers create classes, write tests, publish a syllabus and see their students&#8217; progress. Students read, practise, calculate and write code, usually in the browser with nothing to install.</p>
          <p>Students do not need a LeftHandDev account. In the classroom apps they join their class with the code their teacher gives them.</p>
          <h2 id="account">One account</h2>
          <p>A LeftHandDev account signs a person in to every app that offers &#8220;Sign in with LeftHandDev&#8221;, and to LeftHandDev Mail and LeftHandCloud. Accounts are for people 13 and older. You can <a href="/signup">create an account</a>, and manage your name, password and passkeys on your <a href="https://login.lefthanddev.com/account">account page</a>.</p>
          <h2 id="apps">The apps</h2>
          <ul>
${list}
          </ul>
          <p>Each app&#8217;s page says who it is for and what it does. The <a href="/apps">apps page</a> shows them all with a sign-in button.</p>
          <h2 id="rules">How the apps are built</h2>
          <p>A student should be able to open the page, get the answer and get back to the homework. Student data stays on the student&#8217;s own device wherever possible, the apps show no ads, and nothing is sold. The <a href="/privacy">privacy policy</a> says what each app keeps, and the <a href="/terms">terms</a> say how the services work.</p>
          <p>Questions, bug reports and requests to try something in a classroom go through the <a href="/contact">contact form</a>.</p>
        </article>
      </div>` });
}

export function notFoundPage() {
  return wholePage({ file: '404.html', title: 'Page not found', description: 'That page does not exist on lefthanddev.com.', noindex: true, body: `      <section class="intro" aria-labelledby="page-title">
        <h1 id="page-title">Page not found</h1>
        <p class="lede">There is no page at this address. It may have moved, or the link may have a typo.</p>
        <div class="ctas"><a class="btn" href="/">Go to the home page</a><a class="textlink" href="/apps">See all the apps</a><a class="textlink" href="/about">About Left Hand Dev</a></div>
      </section>` });
}

export function sitemap() {
  const urls = SITEMAP_FILES.map(file => `  <url><loc>${SITE}${pathOf(file)}</loc></url>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

export const robots = () => `User-agent: *\nAllow: /\n\nSitemap: ${SITE}/sitemap.xml\n`;

// The home page's plain-text list of the apps, between the apps-summary markers in index.html.
export function homeSummary() {
  const items = APPS.map(app => `            <li><h3><a href="/apps/${escapeHtml(app.id)}">${brandName(app.name)}</a></h3><p>${escapeHtml(app.tagline)} <span class="for">For: ${escapeHtml(APP_PAGES[app.id].for)}</span></p></li>`).join('\n');
  return `<ul class="lhd-apps">\n${items}\n          </ul>`;
}


const host = url => new URL(url).host;

// The public address of a page file: index.html is /, apps/rashio.html is /apps/rashio.
export const pathOf = file => file === 'index.html' ? '/' : '/' + file.replace(/\.html$/, '');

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
<p class="links">${primary}${open}<a href="/apps/${escapeHtml(app.id)}" aria-label="About ${label}">About</a><a href="${escapeHtml(app.privacy)}" aria-label="${label} privacy">Privacy</a></p>
</li>`;
  });
  return `<ul class="apps" aria-label="LeftHandDev apps">\n${cards.join('\n')}\n</ul>`;
}

export function headBlock(file = '') {
  const url = SITE + (file ? pathOf(file) : '/');
  return `<meta charset="utf-8">
  <link rel="canonical" href="${url}">
  <meta property="og:url" content="${url}">
  <meta property="og:site_name" content="Left Hand Dev">
  <meta property="og:type" content="website">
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
  const files = { 'apps.json': JSON.stringify(appsDocument(), null, 2) + '\n', 'sitemap.xml': sitemap(), 'robots.txt': robots(),
    'about.html': aboutPage(), '404.html': notFoundPage() };
  for (const app of APPS) files[`apps/${app.id}.html`] = appPage(app);
  const home = readFileSync(join(ROOT, 'index.html'), 'utf8');
  files['index.html'] = replaceBlock(replaceBlock(home, 'apps-summary', homeSummary(), 'index.html'), 'canonical',
    `<link rel="canonical" href="${SITE}/">\n  <meta property="og:url" content="${SITE}/">\n  <meta property="og:site_name" content="Left Hand Dev">`, 'index.html');
  for (const [file, current] of Object.entries(PAGES)) {
    let text = readFileSync(join(ROOT, file), 'utf8');
    text = replaceBlock(text, 'head', headBlock(file), file);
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
    mkdirSync(join(ROOT, 'apps'), { recursive: true });
    for (const [file, text] of Object.entries(expectedFiles())) writeFileSync(join(ROOT, file), text);
  }
}
