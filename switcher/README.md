# LeftHandDev app switcher

One script gives every LeftHandDev app the same two header buttons: a grid of the
LeftHandDev apps, and an account menu with "Manage your LeftHandDev account" and
"Sign out". It is served from the home page's Pages project at
`https://lefthanddev.com/switcher/v1.js`.

## Add it to an app

```html
<div data-lhd-switcher data-current="bookshelf"
     data-name="Ada Lovelace" data-email="ada@example.com"
     data-signout="/logout"></div>
<script src="https://lefthanddev.com/switcher/v1.js" defer></script>
```

Put the placeholder where the buttons should sit (usually the right end of the
header). All options are optional:

| Attribute | What it does |
|---|---|
| `data-current` | The app's `id` from `apps.json`. Its tile is marked as the current page. |
| `data-name`, `data-email` | Who is signed in, as the app already knows it. The script cannot read the LeftHandDev session from another site, so without these the menu shows no name. |
| `data-signed-in` | Present means someone is signed in even though no name or email is passed. |
| `data-signin` | Where "Sign in" goes when nobody is signed in. Relative or `https:`. |
| `data-signout` | Present means show "Sign out". See below. |
| `data-show` | `apps` or `account` shows only one of the two buttons. |
| `data-account` | Another `https:` account page, for staging. |
| `data-icon` | `lhd` draws the LeftHandDev hand mark on the apps button instead of the 9-dot grid, for hosts that already have a grid of their own (LeftHandCloud). Same label. From v1.3.0. |

Changing `data-name` or `data-email` later (after the app loads its user) updates
the menu. Placeholders that a framework adds later are mounted automatically.

### Sign-out

Clicking "Sign out" fires a cancelable `lhd-switcher:signout` event on the
placeholder (it bubbles to `document`). Apps whose sign-out is a POST with a CSRF
token (Better Auth, Auth.js) handle the event, call `event.preventDefault()` and
sign out their own way:

```js
document.addEventListener('lhd-switcher:signout', (e) => { e.preventDefault(); signOut(); });
```

If nothing cancels the event and `data-signout` holds an address, the browser goes
there. Leave the value empty to rely on the event alone.

This ends the app's own session only. While the LeftHandDev session is alive, the
next "Sign in" goes straight through without a password. To end that too, the app
can finish its sign-out at `https://login.lefthanddev.com/auth/v1/oidc/logout`.

## Look

The buttons and panels live in a shadow root, use the page's font and text
colour, and follow the page's light or dark theme through `Canvas`/`CanvasText`.
A page with its own theme switch should set the panel colours from its own
tokens, on the placeholder or any ancestor:

```css
[data-lhd-switcher] { --lhd-sw-bg: var(--card); --lhd-sw-fg: var(--ink); --lhd-sw-accent: var(--brand); }
```

Other knobs: `--lhd-sw-border`, `--lhd-sw-radius`, `--lhd-sw-shadow`,
`--lhd-sw-hover`, `--lhd-sw-size` (button size) and `--lhd-sw-width` (panel width).

## Content-Security-Policy

Add `https://lefthanddev.com` to `script-src`. The script makes no requests of its
own (the app list is built in), so `connect-src` needs nothing. It adds no
`<style>` element and no `style` attribute, so it works under `style-src 'self'`.
A page that allows scripts only by nonce with `'strict-dynamic'` must give the
`<script>` tag its nonce.

## Keyboard and screen readers

Each button opens a modal panel and says so (`aria-haspopup`, `aria-expanded`).
Focus moves into the panel, Tab stays inside it, arrow keys, Home and End move
between apps, and Escape or a click outside closes it and returns focus to the
button. The panels fit a 360 px screen.

## Changing the app list

`/apps.json` is the one list, shared with the `/apps` page. Edit `signup/apps.js`, never
`apps.json` by hand, then run both syncs:

```sh
node signup/apps-sync.mjs           # writes apps.json and the /apps page
node switcher/tools/sync-apps.mjs   # copies the list into v1.js
```

Tests fail if either copy drifts. The switcher uses `id`, `name`, `url` and `tagline`,
plus optional tile fields: `short` (tile label), `group` (`workspace` or `apps`), `mark`
(1 to 3 characters) and `color` (`#rrggbb`, white text must stay readable). Only `https:`
addresses are shown.

## Versions

`v1.js` is the moving copy: changes that do not break an existing embed land there, and
every app that embeds it gets them. Anything that would break an embed ships as `v2.js`.

Pages that must not change without a deliberate update (the mail app: any script there
can reach the person's mail token) pin an immutable release with Subresource Integrity:

```html
<script src="https://lefthanddev.com/switcher/v1.0.0.js"
        integrity="sha384-..." crossorigin="anonymous" defer></script>
```

Each release `v1.<minor>.<patch>.js` is a frozen copy of `v1.js`, never edited after
it is published. Its hash is listed in `https://lefthanddev.com/switcher/integrity.json`
(`latest` plus every release). Cut one with `node switcher/tools/release.mjs 1.0.1`,
which refuses to overwrite a release; the tests fail if a released file no longer
matches its recorded hash. Because the app list is built into the script, a pinned
page sees list changes only when it moves to a newer release.

## Tests

```sh
node --test switcher/test/switcher.test.mjs   # list, links, options
node switcher/test/browser.mjs [shots-dir]    # real browser, needs Playwright
```

`switcher/demo.html` shows every state under the strictest CSP any LeftHandDev page uses.
