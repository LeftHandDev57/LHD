/* LeftHandDev app switcher, version 1. Served as https://lefthanddev.com/switcher/v1.js
 *
 * Put a placeholder where the two buttons should go (usually the top right of
 * the app's header), then load this script once:
 *
 *   <div data-lhd-switcher data-current="bookshelf"
 *        data-name="Ada Lovelace" data-email="ada@example.com"
 *        data-signout="/logout"></div>
 *   <script src="https://lefthanddev.com/switcher/v1.js" defer></script>
 *
 * Options on the placeholder (all optional):
 *   data-current    the id of this app in the list (marks its tile)
 *   data-name       the signed-in person's name, as the app already knows it
 *   data-email      their email address. Without a name or email the menu shows no identity.
 *   data-signed-in  present = signed in even though no name or email is passed
 *   data-signin     where "Sign in" goes when nobody is signed in (relative or https)
 *   data-signout    present = show "Sign out". Clicking it fires a cancelable
 *                   `lhd-switcher:signout` event on the placeholder; if the app
 *                   does not cancel it, the browser goes to this address
 *                   (relative or https). Leave it empty to rely on the event alone.
 *   data-show       "apps" or "account" to show only one of the two buttons
 *   data-account    a different https account page (staging); default
 *                   https://login.lefthanddev.com/account
 *   data-icon       "lhd" draws the LeftHandDev hand mark on the apps button instead
 *                   of the 9-dot grid, for hosts that already have a grid of their own
 *                   (LeftHandCloud). Same label: "LeftHandDev apps". (v1.3.0)
 *
 * The buttons and panels sit in a shadow root, take the page's font and text
 * colour, and can be tuned with CSS variables on any ancestor:
 *   --lhd-sw-bg, --lhd-sw-fg, --lhd-sw-accent, --lhd-sw-border, --lhd-sw-radius,
 *   --lhd-sw-shadow, --lhd-sw-hover, --lhd-sw-size, --lhd-sw-width.
 * The script adds no <style> element and no style attribute, so it works under
 * `style-src 'self'`. Placeholders added later (React, client routing) are
 * picked up on their own, and changing data-name / data-email updates the menu.
 *
 * Sign-out ends the app's own session only. While the LeftHandDev session is
 * alive, the next "Sign in" goes straight through.
 */
(function (root) {
  'use strict';

  var VERSION = '1';
  // Generated from /apps.json by `node switcher/tools/sync-apps.mjs`. Do not edit by hand.
  var APPS = /*APPS:BEGIN*/[
    {
      "id": "mail",
      "name": "LeftHandDev Mail",
      "short": "Mail",
      "url": "https://mail.lefthanddev.com/",
      "group": "workspace",
      "mark": "M",
      "color": "#1d4f91",
      "description": "Webmail for @lefthanddev.com mailboxes."
    },
    {
      "id": "cloud",
      "name": "LeftHandCloud",
      "short": "Cloud",
      "url": "https://drive.lefthanddev.com/",
      "group": "workspace",
      "mark": "C",
      "color": "#00646e",
      "description": "Files and folders you can open in OfficeCraft."
    },
    {
      "id": "bookshelf",
      "name": "bookSHelf",
      "url": "https://oerbookshelf.app/",
      "group": "apps",
      "mark": "bS",
      "color": "#4e2a84",
      "description": "Open textbooks with worked examples, notes and slides."
    },
    {
      "id": "rashio",
      "name": "rāSHio",
      "url": "https://rashio.app/",
      "group": "apps",
      "mark": "rS",
      "color": "#9b1c4a",
      "description": "A statistics calculator for the intro course."
    },
    {
      "id": "vershion",
      "name": "verSHion",
      "url": "https://vershion.lefthanddev.com/",
      "group": "apps",
      "mark": "vS",
      "color": "#1f6f43",
      "description": "Question banks in, printed tests and answer keys out."
    },
    {
      "id": "dad",
      "name": "D.A.D",
      "url": "https://dad.lefthanddev.com/",
      "group": "apps",
      "mark": "DAD",
      "color": "#245a7a",
      "description": "Dynamic Assessment Developer, verSHion’s sibling for building assessments."
    },
    {
      "id": "officecraft",
      "name": "OfficeCraft",
      "url": "https://officecraft.lefthanddev.com/",
      "group": "apps",
      "mark": "oc",
      "color": "#8a3b12",
      "description": "Documents, spreadsheets, slides and PDFs as tabs in one window."
    },
    {
      "id": "inishial",
      "name": "iniSHial",
      "url": "https://inishial.lefthanddev.com/",
      "group": "apps",
      "mark": "iS",
      "color": "#6b3fa0",
      "description": "A living syllabus that parents initial section by section."
    },
    {
      "id": "shcode",
      "name": "seSHion",
      "url": "https://shcode.pages.dev/",
      "group": "apps",
      "mark": "sS",
      "color": "#7a4b00",
      "description": "A JavaScript classroom with lessons, an editor and autograding."
    },
    {
      "id": "4u3d",
      "name": "4U3D",
      "url": "https://4u3d.lefthanddev.com/",
      "group": "apps",
      "mark": "4U",
      "color": "#3a4a5c",
      "description": "A 3D-printing shop. Opening soon; bespoke pieces and repairs by request."
    }
  ]/*APPS:END*/;

  var ACCOUNT_URL = 'https://login.lefthanddev.com/account';
  var ALL_APPS_URL = 'https://lefthanddev.com/apps';
  var PRIVACY_URL = 'https://lefthanddev.com/privacy';
  var TERMS_URL = 'https://lefthanddev.com/terms';
  var GROUPS = [['workspace', 'Mail and files'], ['apps', 'Apps']];
  var AVATAR = ['#4e2a84', '#1d4f91', '#00646e', '#1f6f43', '#7a4b00', '#8a3b12', '#9b1c4a', '#3a4a5c'];
  // Used only when an entry has no `group`: mail and files go first.
  var WORKSPACE_IDS = { mail: true, cloud: true };
  var COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

  // ---- Pure helpers (also used by the tests) ----

  function httpsUrl(u) {
    if (typeof u !== 'string' || !u.trim()) return null;
    try { var x = new URL(u.trim()); return x.protocol === 'https:' ? x.href : null; } catch (e) { return null; }
  }

  // A link the page itself supplies: https anywhere, or anything on the page's own origin.
  function navUrl(u, base) {
    if (typeof u !== 'string' || !u.trim()) return null;
    try {
      var x = new URL(u.trim(), base);
      if (x.protocol === 'https:') return x.href;
      var b = new URL(base);
      if ((x.protocol === 'http:') && x.origin === b.origin) return x.href;
      return null;
    } catch (e) { return null; }
  }

  function chars(s) { return Array.from ? Array.from(s) : String(s).split(''); }

  function cleanApps(list) {
    if (!Array.isArray(list)) return [];
    var seen = {}, out = [];
    list.forEach(function (a) {
      if (!a || typeof a.id !== 'string' || !a.id || typeof a.name !== 'string' || !a.name.trim()) return;
      var url = httpsUrl(a.url);
      if (!url || seen[a.id]) return;
      seen[a.id] = true;
      var mark = typeof a.mark === 'string' && a.mark.trim() ? a.mark.trim() : a.name.trim();
      out.push({
        id: a.id,
        name: chars(a.name.trim()).slice(0, 40).join(''),
        short: typeof a.short === 'string' && a.short.trim() ? chars(a.short.trim()).slice(0, 16).join('') : '',
        url: url,
        group: a.group === 'workspace' || a.group === 'apps' ? a.group : (WORKSPACE_IDS[a.id] ? 'workspace' : 'apps'),
        mark: chars(mark).slice(0, a.mark ? 3 : 1).join(''),
        color: COLOR_RE.test(String(a.color)) ? a.color : colorFor(a.id),
        description: typeof a.description === 'string' ? a.description.slice(0, 140) : ''
      });
    });
    return out;
  }

  function initialOf(name, email) {
    var c = chars(String(name || '').trim() || String(email || '').trim())[0];
    return c ? c.toUpperCase() : '';
  }

  function colorFor(seed) {
    var s = String(seed || '').toLowerCase(), h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return AVATAR[h % AVATAR.length];
  }

  // attr(name) returns the attribute's value or null when it is absent.
  function readOptions(attr, base) {
    var name = String(attr('data-name') || '').trim().slice(0, 80);
    var email = String(attr('data-email') || '').trim().slice(0, 254);
    var show = attr('data-show');
    return {
      current: String(attr('data-current') || ''),
      name: name,
      email: email,
      signedIn: !!(name || email) || attr('data-signed-in') !== null,
      signout: attr('data-signout') !== null ? { url: navUrl(attr('data-signout'), base) } : null,
      signin: navUrl(attr('data-signin'), base),
      account: httpsUrl(attr('data-account')) || ACCOUNT_URL,
      show: show === 'apps' || show === 'account' ? show : 'both',
      icon: attr('data-icon') === 'lhd' ? 'lhd' : 'grid'
    };
  }

  var internals = {
    VERSION: VERSION, APPS: APPS, ACCOUNT_URL: ACCOUNT_URL,
    httpsUrl: httpsUrl, navUrl: navUrl, cleanApps: cleanApps,
    initialOf: initialOf, colorFor: colorFor, readOptions: readOptions
  };
  if (typeof document === 'undefined') { root.LHDSwitcherInternals = internals; return; }
  if (root.LHDSwitcher) { root.LHDSwitcher.scan(); return; }

  // ---- Browser part ----

  var CSS = [
    ':host{display:inline-flex;align-items:center;gap:.25rem;font:inherit;color:inherit;line-height:1.3;vertical-align:middle}',
    ':host([hidden]){display:none}',
    '*,*::before,*::after{box-sizing:border-box}',
    '[hidden]{display:none!important}',
    '.sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}',
    'button,a{font:inherit;color:inherit;touch-action:manipulation;-webkit-tap-highlight-color:transparent}',
    ':focus-visible{outline:2px solid var(--lhd-sw-accent,currentColor);outline-offset:2px}',
    '.trigger{display:inline-grid;place-items:center;width:var(--lhd-sw-size,2.5rem);height:var(--lhd-sw-size,2.5rem);padding:0;margin:0;border:0;border-radius:50%;background:transparent;cursor:pointer}',
    '.trigger:hover,.trigger[aria-expanded=true]{background:rgba(127,127,127,.16);background:var(--lhd-sw-hover,color-mix(in srgb,currentColor 12%,transparent))}',
    '.trigger svg{width:1.35rem;height:1.35rem;fill:currentColor}',
    '.trigger svg.lhd{width:1.7rem;height:1.7rem}',
    '.avatar{display:inline-grid;place-items:center;width:2rem;height:2rem;border-radius:50%;color:#fff;font-weight:650;font-size:.95rem;line-height:1;user-select:none}',
    '.avatar.big{width:3.5rem;height:3.5rem;font-size:1.5rem}',
    '.avatar.none{background:rgba(127,127,127,.22);color:inherit}',
    '.avatar.none svg{width:60%;height:60%;fill:currentColor}',
    '.signin{display:inline-flex;align-items:center;min-height:2.25rem;padding:.35rem 1rem;border:1px solid currentColor;border-radius:999px;font-weight:600;text-decoration:none;white-space:nowrap}',
    '.signin:hover{background:rgba(127,127,127,.16);background:var(--lhd-sw-hover,color-mix(in srgb,currentColor 12%,transparent))}',
    'dialog{position:fixed;inset:auto;margin:0;padding:0;border:0;max-width:none;max-height:none;background:transparent;color:inherit;overflow:visible}',
    'dialog::backdrop{background:transparent}',
    '.panel{width:min(var(--lhd-sw-width,22rem),calc(100vw - 16px));overflow:auto;overscroll-behavior:contain;padding:1rem;',
    'background:var(--lhd-sw-bg,Canvas);color:var(--lhd-sw-fg,CanvasText);border:var(--lhd-sw-border,1px solid rgba(127,127,127,.35));',
    'border-radius:var(--lhd-sw-radius,14px);box-shadow:var(--lhd-sw-shadow,0 12px 32px -8px rgba(0,0,0,.35),0 2px 6px rgba(0,0,0,.12));animation:lhd-sw-in .12s ease-out}',
    '@keyframes lhd-sw-in{from{opacity:0;transform:translateY(-4px) scale(.98)}to{opacity:1;transform:none}}',
    '@media (prefers-reduced-motion:reduce){.panel{animation:none}}',
    '.panel h2{margin:0 0 .75rem;font-size:1rem;font-weight:650}',
    '.panel h3{margin:.75rem 0 .35rem;font-size:.78rem;font-weight:600;text-transform:uppercase;letter-spacing:.06em;opacity:.75}',
    '.grid{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:.25rem}',
    '.tile{display:flex;flex-direction:column;align-items:center;gap:.4rem;padding:.6rem .25rem;border-radius:10px;text-decoration:none;text-align:center;min-height:5.5rem}',
    '.tile:hover{background:rgba(127,127,127,.14);background:var(--lhd-sw-hover,color-mix(in srgb,currentColor 10%,transparent))}',
    '.tile[aria-current=page]{box-shadow:inset 0 0 0 2px var(--lhd-sw-accent,currentColor)}',
    '.mark{display:grid;place-items:center;width:2.75rem;height:2.75rem;border-radius:12px;color:#fff;font-weight:700;font-size:1rem;letter-spacing:-.02em;line-height:1}',
    '.name{font-size:.85rem;line-height:1.2;overflow-wrap:break-word;hyphens:auto;max-width:100%}',
    '.more{display:block;margin:.75rem auto 0;padding:.5rem 1rem;width:max-content;border:1px solid rgba(127,127,127,.45);border-radius:999px;font-size:.9rem;font-weight:600;text-decoration:none}',
    '.more:hover,.manage:hover,.out:hover{background:rgba(127,127,127,.14);background:var(--lhd-sw-hover,color-mix(in srgb,currentColor 10%,transparent))}',
    '.who{display:grid;justify-items:center;gap:.35rem;text-align:center;padding:.25rem 0 .75rem}',
    '.who h2{margin:.35rem 0 0;font-size:1.1rem;overflow-wrap:anywhere}',
    '.who p{margin:0;font-size:.9rem;opacity:.8;overflow-wrap:anywhere}',
    '.manage,.out{display:flex;justify-content:center;align-items:center;width:100%;min-height:2.6rem;margin:.4rem 0 0;padding:.5rem 1rem;border:1px solid rgba(127,127,127,.45);border-radius:999px;background:transparent;font-weight:600;text-decoration:none;cursor:pointer;text-align:center}',
    '.legal{display:flex;justify-content:center;gap:1rem;margin:.9rem 0 0;font-size:.8rem}',
    '.legal a{opacity:.8}'
  ].join('');

  var sheet = null;
  function addStyles(shadow) {
    try {
      if (!sheet) { sheet = new CSSStyleSheet(); sheet.replaceSync(CSS); }
      shadow.adoptedStyleSheets = [sheet];
      return;
    } catch (e) { /* older browser: fall back to a <style> element */ }
    var s = document.createElement('style');
    s.textContent = CSS;
    shadow.appendChild(s);
  }

  function el(tag, attrs, kids) {
    var e = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) continue;
      if (k === 'text') e.textContent = v; else e.setAttribute(k, v === true ? '' : v);
    }
    (kids || []).forEach(function (c) { if (c) e.appendChild(c); });
    return e;
  }

  var SVGNS = 'http://www.w3.org/2000/svg';
  // The LeftHandDev hand mark, as in /favicon.svg.
  var HAND_D = 'M 6.009426,26.82506 C 5.665824,26.48146 4.555253,23.05908 4.189145,21.21562 3.652771,18.51482 3.450912,14.87497 3.777121,13.78618 c 0.20821,-0.69494 1.050815,-1.46617 1.743921,-1.5962 0.289676,-0.0543 0.764099,-0.0354 1.054272,0.042 0.508955,0.13584 0.537336,0.1243 0.803614,-0.32701 0.452125,-0.7663 1.05224,-1.0586 2.012464,-0.98024 0.813135,0.0664 0.820227,0.0636 1.397285,-0.53767 0.654995,-0.68251 1.355332,-0.89949 2.132978,-0.66082 l 0.473088,0.14519 V 7.22518 c 0,-2.97065 0.06868,-3.27868 0.892284,-4.00181 1.025392,-0.9003 2.662529,-0.54976 3.338848,0.71491 0.306999,0.57407 0.310446,0.65012 0.350927,7.74085 0.03527,6.17802 0.06898,7.16109 0.245608,7.16109 0.1126,0 1.131688,-0.1312 2.26464,-0.29155 1.132951,-0.16035 2.355931,-0.26416 2.717731,-0.23067 1.648008,0.15252 2.655521,1.98152 1.942523,3.52638 -0.384265,0.83259 -0.727066,1.079 -3.093,2.22333 -1.189201,0.57518 -2.816384,1.48919 -3.615961,2.03113 l -1.453777,0.98536 h -5.357988 c -5.031827,0 -5.373766,-0.0158 -5.617152,-0.25916 z m 12.067289,-2.07232 c 0.767921,-0.51381 2.348266,-1.38943 3.51188,-1.94582 2.167756,-1.03652 2.565245,-1.3512 2.565245,-2.03085 0,-0.47741 -0.6279,-1.23643 -1.025453,-1.2396 -0.166082,-0.001 -1.570101,0.16784 -3.120041,0.37592 -2.343791,0.31465 -2.85527,0.34745 -3.039096,0.19489 -0.196574,-0.16314 -0.221022,-1.02183 -0.221022,-7.76268 0,-7.45615 -0.0047,-7.58523 -0.289599,-7.94742 -0.400501,-0.50915 -1.116229,-0.50915 -1.51673,0 C 14.661489,4.75366 14.6523,4.92002 14.6523,9.63999 v 4.87465 l -0.348754,0.15891 c -0.288166,0.13129 -0.397401,0.11487 -0.628778,-0.0945 -0.24368,-0.22053 -0.280025,-0.42995 -0.280025,-1.61357 0,-1.09214 -0.04818,-1.41709 -0.244525,-1.64912 -0.399461,-0.47209 -0.911569,-0.51445 -1.377621,-0.11396 l -0.403917,0.3471 -0.0464,1.9332 c -0.02552,1.06327 -0.111816,2.01203 -0.19177,2.10837 -0.200322,0.24137 -0.529504,0.21923 -0.833725,-0.0561 -0.212825,-0.1926 -0.255528,-0.44946 -0.255528,-1.53701 0,-1.11946 -0.03987,-1.34564 -0.279457,-1.58522 -0.38996,-0.38996 -0.899391,-0.35374 -1.247415,0.0887 -0.256933,0.32664 -0.289598,0.5599 -0.289598,2.06799 0,1.71554 -0.08495,2.03516 -0.540926,2.03516 -0.113067,0 -0.320564,-0.10406 -0.461104,-0.23125 C 7.016959,16.1871 6.96723,15.93074 6.96723,15.05606 c 0,-1.00683 -0.02685,-1.10715 -0.368165,-1.37563 -0.488387,-0.38416 -0.96565,-0.36577 -1.384793,0.0534 -0.318069,0.31808 -0.342708,0.44235 -0.339365,1.71168 0.0076,2.88398 0.458916,5.72515 1.348491,8.48906 0.273109,0.84855 0.524469,1.58997 0.558579,1.64761 0.03411,0.0576 2.27523,0.10479 4.980268,0.10479 h 4.918251 z';
  function icon(kind) {
    var svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('viewBox', kind === 'lhd' ? '0 0 32 32' : '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    if (kind === 'lhd') {
      svg.setAttribute('class', 'lhd');
      var hand = document.createElementNS(SVGNS, 'path');
      hand.setAttribute('d', HAND_D);
      hand.setAttribute('transform', 'translate(16 16) scale(0.9960) translate(-14.500 -15.000)');
      hand.setAttribute('stroke', 'currentColor');
      hand.setAttribute('stroke-width', '0.64');
      hand.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(hand);
    } else if (kind === 'grid') {
      for (var r = 0; r < 3; r++) for (var c = 0; c < 3; c++) {
        var dot = document.createElementNS(SVGNS, 'circle');
        dot.setAttribute('cx', String(5 + c * 7)); dot.setAttribute('cy', String(5 + r * 7)); dot.setAttribute('r', '2.2');
        svg.appendChild(dot);
      }
    } else {
      var p = document.createElementNS(SVGNS, 'path');
      p.setAttribute('d', 'M12 12a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zm0 2.2c-4.4 0-8 2.3-8 5.3V21h16v-1.5c0-3-3.6-5.3-8-5.3z');
      svg.appendChild(p);
    }
    return svg;
  }

  function avatar(o, big) {
    var letter = initialOf(o.name, o.email);
    var a = el('span', { class: 'avatar' + (big ? ' big' : '') + (letter ? '' : ' none'), 'aria-hidden': 'true' });
    if (letter) { a.textContent = letter; a.style.background = colorFor(o.email || o.name); }
    else a.appendChild(icon('person'));
    return a;
  }

  var count = 0;
  var APP_LIST = cleanApps(APPS);

  function mount(host) {
    if (host.__lhdSwitcher) return;
    var shadow;
    try { shadow = host.attachShadow({ mode: 'open' }); } catch (e) { return; }
    var id = 'lhd-sw-' + (++count);
    var state = { open: null, trigger: null, downOnBackdrop: false };
    host.__lhdSwitcher = { render: render };
    host.setAttribute('data-lhd-mounted', '1');
    addStyles(shadow);

    function onMove() { if (state.open) place(state.open, state.trigger); }

    function place(dialog, trigger) {
      var panel = dialog.firstChild;
      var r = trigger.getBoundingClientRect();
      var vw = document.documentElement.clientWidth || window.innerWidth;
      var vh = window.innerHeight;
      var w = panel.offsetWidth;
      var left = Math.min(Math.max(8, r.right - w), Math.max(8, vw - w - 8));
      var top = Math.max(8, Math.min(r.bottom + 8, vh - 8 - 160));
      dialog.style.left = left + 'px';
      dialog.style.top = top + 'px';
      panel.style.maxHeight = Math.max(160, vh - top - 8) + 'px';
    }

    function open(dialog, trigger) {
      if (state.open) { state.trigger.setAttribute('aria-expanded', 'false'); state.open.close(); }
      state.open = dialog; state.trigger = trigger;
      if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
      trigger.setAttribute('aria-expanded', 'true');
      place(dialog, trigger);
      window.addEventListener('resize', onMove);
      window.addEventListener('scroll', onMove, true);
      var first = dialog.querySelector('[aria-current=page]') || dialog.querySelector('a[href],button:not([disabled])');
      if (first) first.focus();
    }

    function wire(dialog, trigger) {
      trigger.addEventListener('click', function () {
        if (state.open === dialog) dialog.close(); else open(dialog, trigger);
      });
      dialog.addEventListener('close', function () {
        trigger.setAttribute('aria-expanded', 'false');
        window.removeEventListener('resize', onMove);
        window.removeEventListener('scroll', onMove, true);
        if (state.open === dialog) { state.open = null; state.trigger = null; trigger.focus(); }
      });
      // Keep Tab inside the open panel (a modal dialog alone lets focus leave for the browser's own UI).
      dialog.addEventListener('keydown', function (e) {
        if (e.key !== 'Tab') return;
        var items = dialog.querySelectorAll('a[href],button:not([disabled])');
        if (!items.length) return;
        var first = items[0], last = items[items.length - 1], active = shadow.activeElement;
        if (e.shiftKey && (active === first || !dialog.contains(active))) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (active === last || !dialog.contains(active))) { e.preventDefault(); first.focus(); }
      });
      // A click outside the panel lands on the dialog itself (it has no padding).
      dialog.addEventListener('pointerdown', function (e) { state.downOnBackdrop = e.target === dialog; });
      dialog.addEventListener('click', function (e) {
        if (e.target === dialog && state.downOnBackdrop) dialog.close();
        state.downOnBackdrop = false;
      });
    }

    function gridKeys(e) {
      var keys = { ArrowLeft: 1, ArrowRight: 1, ArrowUp: 1, ArrowDown: 1, Home: 1, End: 1 };
      if (!keys[e.key] || !e.target.classList || !e.target.classList.contains('tile')) return;
      var tiles = Array.prototype.slice.call(shadow.querySelectorAll('.tile'));
      var i = tiles.indexOf(e.target);
      if (i < 0) return;
      var next = i;
      if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = tiles.length - 1;
      else if (e.key === 'ArrowRight') next = Math.min(tiles.length - 1, i + 1);
      else if (e.key === 'ArrowLeft') next = Math.max(0, i - 1);
      else {
        var me = e.target.getBoundingClientRect(), down = e.key === 'ArrowDown', best = -1, bestScore = Infinity;
        tiles.forEach(function (t, j) {
          var r = t.getBoundingClientRect();
          var dy = down ? r.top - me.bottom : me.top - r.bottom;
          if (dy < -2) return;
          var score = dy * 1000 + Math.abs((r.left + r.right) / 2 - (me.left + me.right) / 2);
          if (score < bestScore) { bestScore = score; best = j; }
        });
        if (best >= 0) next = best;
      }
      e.preventDefault();
      tiles[next].focus();
    }

    function appsPanel(o) {
      var sections = [];
      GROUPS.forEach(function (g) {
        var items = APP_LIST.filter(function (a) { return a.group === g[0]; });
        if (!items.length) return;
        var hid = id + '-g-' + g[0];
        sections.push(el('h3', { id: hid, text: g[1] }));
        sections.push(el('ul', { class: 'grid', 'aria-labelledby': hid }, items.map(function (a) {
          var mark = el('span', { class: 'mark', 'aria-hidden': 'true', translate: 'no', text: a.mark });
          mark.style.background = a.color;
          return el('li', null, [el('a', {
            class: 'tile', href: a.url, title: a.description ? a.name + ': ' + a.description : a.name,
            'aria-label': a.short && a.short !== a.name ? a.name : null,
            'aria-current': a.id === o.current ? 'page' : null
          }, [mark, el('span', { class: 'name', translate: 'no', text: a.short || a.name })])]);
        })));
      });
      var panel = el('div', { class: 'panel' }, [el('h2', { id: id + '-apps-h', text: 'LeftHandDev apps' })]
        .concat(sections, [el('a', { class: 'more', href: ALL_APPS_URL, text: 'All apps' })]));
      panel.addEventListener('keydown', gridKeys);
      return el('dialog', { id: id + '-apps', 'aria-labelledby': id + '-apps-h' }, [panel]);
    }

    function accountPanel(o) {
      var heading = o.name || o.email || 'Your LeftHandDev account';
      var who = el('div', { class: 'who' }, [
        avatar(o, true),
        el('h2', { id: id + '-acct-h', text: heading }),
        o.name && o.email ? el('p', { text: o.email }) : null
      ]);
      var out = null;
      if (o.signout) {
        out = el('button', { type: 'button', class: 'out', text: 'Sign out' });
        out.addEventListener('click', function () {
          if (state.open) state.open.close();
          var go = host.dispatchEvent(new CustomEvent('lhd-switcher:signout', { bubbles: true, composed: true, cancelable: true }));
          if (go && o.signout.url) window.location.assign(o.signout.url);
        });
      }
      var panel = el('div', { class: 'panel' }, [
        who,
        el('a', { class: 'manage', href: o.account, text: 'Manage your LeftHandDev account' }),
        out,
        el('p', { class: 'legal' }, [el('a', { href: PRIVACY_URL, text: 'Privacy' }), el('a', { href: TERMS_URL, text: 'Terms' })])
      ]);
      return el('dialog', { id: id + '-acct', 'aria-labelledby': id + '-acct-h' }, [panel]);
    }

    function render() {
      if (state.open) { var d = state.open; state.open = null; d.close(); }
      var o = readOptions(function (n) { return host.getAttribute(n); }, location.href);
      Array.prototype.slice.call(shadow.childNodes).forEach(function (n) { if (n.nodeName !== 'STYLE') shadow.removeChild(n); });

      if (o.show !== 'account') {
        var appsBtn = el('button', {
          type: 'button', class: 'trigger', 'aria-haspopup': 'dialog', 'aria-expanded': 'false',
          'aria-controls': id + '-apps', 'aria-label': 'LeftHandDev apps', title: 'LeftHandDev apps'
        }, [icon(o.icon)]);
        var apps = appsPanel(o);
        shadow.appendChild(appsBtn);
        shadow.appendChild(apps);
        wire(apps, appsBtn);
      }
      if (o.show !== 'apps') {
        if (!o.signedIn && o.signin) {
          shadow.appendChild(el('a', { class: 'signin', href: o.signin, text: 'Sign in' }));
        } else {
          var label = 'LeftHandDev account' + (o.name || o.email ? ': ' + [o.name, o.email].filter(Boolean).join(', ') : '');
          var acctBtn = el('button', {
            type: 'button', class: 'trigger', 'aria-haspopup': 'dialog', 'aria-expanded': 'false',
            'aria-controls': id + '-acct', 'aria-label': label, title: label
          }, [avatar(o, false)]);
          var acct = accountPanel(o);
          shadow.appendChild(acctBtn);
          shadow.appendChild(acct);
          wire(acct, acctBtn);
        }
      }
    }

    render();
    if ('MutationObserver' in window) {
      var pending = false;
      new MutationObserver(function () {
        if (pending) return;
        pending = true;
        Promise.resolve().then(function () { pending = false; render(); });
      }).observe(host, { attributes: true, attributeFilter: ['data-current', 'data-name', 'data-email', 'data-signed-in', 'data-signin', 'data-signout', 'data-show', 'data-account', 'data-icon'] });
    }
  }

  function scan() {
    var hosts = document.querySelectorAll('[data-lhd-switcher]:not([data-lhd-mounted])');
    for (var i = 0; i < hosts.length; i++) mount(hosts[i]);
  }

  root.LHDSwitcher = { version: VERSION, scan: scan, mount: mount, apps: APP_LIST.slice() };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan); else scan();
  if ('MutationObserver' in window) {
    var queued = false;
    new MutationObserver(function () {
      if (queued) return;
      queued = true;
      setTimeout(function () { queued = false; scan(); }, 50);
    }).observe(document.documentElement, { childList: true, subtree: true });
  }
})(typeof window !== 'undefined' ? window : globalThis);
