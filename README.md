# LHD

The source of **[lefthanddev.com](https://lefthanddev.com)**: software written with the other hand.
It is the front page for everything built here, mostly tools for a statistics class, a CS lab and
a weld shop.

The front page is static and has no build step. The account signup runs in a separate Worker under `/signup`.

## What is in this repo

| Path | What it is |
|---|---|
| `index.html` | The home page markup, CSS and small scripts for the theme toggle, project search, filters and scroll reveals. |
| `fonts/` | Self-hosted WOFF2 files (Bricolage Grotesque, Caveat, JetBrains Mono). |
| `switcher/` | The [app switcher](switcher/README.md): `v1.js`, which every app embeds, plus a demo page and tests. |
| `img/` | WebP screenshots for the project cards. |
| `favicon*`, `apple-touch-icon.png` | Icons. There are light and dark SVG favicons. |
| `robots.txt` | Allows everything. |
| `apps.html`, `privacy*`, `terms.html`, `contact.html`, `site.css`, `site.js`, `apps.json` | The front-door pages (see below). |

The contact form is not part of this repo. The page loads it from `contact.lefthanddev.com/embed.js`.

## Front-door pages

`/apps`, `/privacy`, `/terms`, `/contact` and the per-app privacy pages under `privacy/` are
plain HTML files that share `site.css` and `site.js`. Cloudflare Pages serves `apps.html` at
`/apps` and `privacy/rashio.html` at `/privacy/rashio`.

`/about`, the per-app pages under `apps/` (`/apps/rashio` and so on), `404.html`, `sitemap.xml` and
`robots.txt` are written whole by `node signup/apps-sync.mjs` from `signup/apps.js` and the longer
descriptions in `signup/app-pages.js`. Edit those two files, not the output. `404.html` makes unknown
paths answer 404 instead of a copy of the home page.

The list of apps lives in one place, `signup/apps.js`. It feeds the `/apps` cards,
`lefthanddev.com/apps.json` (for the shared app switcher) and the app list on the account page
at `login.lefthanddev.com/account`. After changing it, or the shared header and footer, run:

```sh
node signup/apps-sync.mjs
```

It rewrites only the text between `<!-- name:start -->` and `<!-- name:end -->` markers. The
tests (`node --test signup/apps.test.mjs`) fail when a page is out of step, a link points
nowhere, or a policy page loses its draft banner.

## Run it locally

Any static file server works:

```sh
python3 -m http.server 8741
```

Then open <http://localhost:8741>.

To check the home page directory in Chromium, run `node ops/home-directory.browser.mjs`.
It uses local fixtures and needs `playwright-core` with its Chromium browser installed.
If the package is elsewhere, set `PLAYWRIGHT_CORE` to an absolute directory from which
Node can resolve `playwright-core`.

## Add or change a project

Search reads each project's name and description from its `h3` and `p` in `index.html`.
An optional `data-search` on the card or Loose-leaf entry adds common terms missing from
that text, such as "stats" for "statistics".
For a project card, copy a neighbouring `<article class="prob">`, then:

1. Set `data-cat` to `class`, `make` or `lab`. The filter buttons use it.
2. Number it in `<span class="n">`. The numbers run in one sequence from the problem set into the
   "Loose-leaf" list below it, so adding a card means renumbering every card after it.
3. Update the project count in the hero link ("Browse the N projects") and the Open Graph
   description. The filter counts come from the page. Check the expected counts in the browser test.
4. Link the live site and the source repo in the card's `links` line.

A card with a screenshot uses an `<img>` from `img/` (WebP, with `width` and `height` set). A card
without one uses a drawn `spec` panel instead, so copy an existing `print spec` card.

Projects that are source only go in the Loose-leaf list and link straight to their repository.

A project belongs on the page when it has a public `*.lefthanddev.com` address. Check that the
address answers before linking it.

## Deploy

The site is a Cloudflare Pages project named `lefthanddev`, served at `lefthanddev.com`. It is not
connected to Git, so **pushing to `main` does not publish it**. Deploy the committed tree by hand, **from the repository root**:

```sh
cd ~/Documents/GitHub/LHD        # wrangler takes ./functions from the directory it runs in
dir=$(mktemp -d -p ~/.cache)
git archive HEAD ':(exclude)README.md' ':(exclude).gitignore' ':(exclude)signup' ':(exclude)ops' ':(exclude)docs' \
  ':(exclude)functions' ':(exclude)switcher/README.md' ':(exclude)switcher/test' ':(exclude)switcher/tools' | tar -x -C "$dir"
npx wrangler pages deploy "$dir" --project-name lefthanddev --branch main
rm -rf "$dir"
```

Exporting `HEAD` first means only committed site files go live: no `README.md`, and no local
scratch files such as `.wrangler/` or `.playwright-cli/`.

**The deploy must include the Pages Function.** `functions/_middleware.js` hands the publiSH-built pages
(`/`, `/about`, `/contact`, `/apps`, `/accessibility`, the two tab icons, `/_next/*`, `/api/*`) to the
`lhdsite-staging` Worker through the project's `LHDSITE` service binding, when the KV switch `LHD_SWITCH`
says so. `_routes.json` (uploaded with the static files) runs the Function on those paths only; every
other path is a static file, with the Function never involved. A deploy run from another directory leaves
the Function out, and those pages quietly go back to the static ones. After every deploy:

- the output says it uploaded a Functions bundle;
- `curl -sI https://lefthanddev.com/about` carries a `content-security-policy` header while the switch is
  on (the static pages have none);
- `node ops/lhdsite-switch/selftest.mjs` passes before deploying a change to the Function.

## Account signup

`LHD_PUBLIC_SIGNUP` has three modes. `1` is open signup: anyone can create an
account with an email address they already own, after verifying the mailbox
(rate limited per visitor and per address). In that mode a `@lefthanddev.com`
address, which creates a real forwarding address on our mail server, stays by
invitation unless `LHD_OPEN_BRANDED_SIGNUP=1` is set; leave that unset. `0`
pauses all new signup. `invite` (described next) admits only invited addresses.
Which mode production runs is the value in `signup/wrangler.toml`.

Open signup is protected by Cloudflare Turnstile. The public site key is the
var `TURNSTILE_SITE_KEY`; the secret is the Worker secret `TURNSTILE_SECRET`
(`npx wrangler secret put TURNSTILE_SECRET`, never in a file or commit). In mode
`1` the Worker checks the token before it rate-limits or sends any mail, and
refuses signup (503) if the secret is missing or Cloudflare cannot be reached.
`LHD_TURNSTILE_OPTIONAL=1` skips the check and exists for tests only.

In invite mode, store the
comma-separated addresses of intended invitees in the Worker secret
`LHD_SIGNUP_INVITED_EMAILS`. An empty or missing list admits nobody. Share the
normal `/signup` link with invitees. Each must verify the exact invited email
address before creating either a personal or a branded account. The Worker
checks the list again at verification, so removing an address revokes an
unused invitation. People with an existing identity can finish account setup,
sign in, and reset their passwords. Rauthy's native self-registration is off.

The invitation administrator signs in at `/signup/admin` and can email a
seven-day invitation. The Worker checks the immutable Rauthy subject in
`LHD_INVITE_ADMIN_SUB` and signs its short-lived session cookie with
`LHD_INVITE_SESSION_KEY`. Configure these as Worker secrets. The public
Rauthy client `lhd-invite-admin` uses Authorization Code with S256 PKCE and
the sole callback `https://lefthanddev.com/signup/admin/callback`. Apply
`0004_invites.sql` before deploying. Email invitations are stored in D1,
and the signup code rechecks the invitation before creating an identity.

The invitation sign-in theme is configured for `lhd-invite-admin` in
production and `lhd-invite-admin-staging` in staging. Its client name is `LeftHandDev`, its home link returns to the
invitation console, and it uses the LeftHandDev icon for its logo and favicon.
Apply `ops/rauthy/invitation-sign-in-theme.json` with the target client ID and
use `apple-touch-icon.png` for the two client images. This theme runs on the
identity provider's existing origin and uses its normal WebAuthn and OIDC
flow.

The `signup/` Worker verifies the recovery inbox, provisions a Stalwart forwarding address,
and creates a standard Rauthy user. Rauthy emails the password/passkey setup link through
that address. Existing mail addresses and Rauthy accounts stay under their original owners.

Store the scoped Rauthy `Users` Read/Create key as `RAUTHY_KEY`. Store the Stalwart key as
`STALWART_KEY` with JMAP access and only the Domain Get and MailingList Get/Query/Create
permissions. The Worker uses the existing Cloudflare Email Sending setup for verification.

From `signup/`, apply `wrangler d1 migrations apply lhd-signups --remote` and publish the Worker
with `wrangler deploy` after setting both secrets. Run `node --test signup/signup.test.mjs` from
the repository root to verify the flow locally without creating real users or sending emails.

When investigating a partial signup, use the Worker error's signup ID to locate the D1 row.
The same ID appears in the Stalwart list description. Check forwarding and Rauthy state
before changing or releasing a reservation.

### Unified signup acceptance

Users can start at LHD Auth or an integrated app and register with an email they already
own or a new `@lefthanddev.com` address. LHD pages handle verification and initial password
or passkey setup. The signup creates one Rauthy identity, returns users to their starting
app and page, and gives them a login that works across connected apps. Existing users can
link their accounts and retain their saved work, roles, and permissions. D.A.D.'s first
release remains desktop-first.

The signup Worker uses `FIRST_PARTY_SIGNUP=1` and migration
`0002_first_party_signup.sql`. Serve the setup handler on the HTTPS origin already configured
for Rauthy WebAuthn. In production, Traefik sends new-user activation links to
`/signup/setup` with the proof in the URL fragment, then proxies the setup page, script,
stylesheet, and form submissions to the Worker. The Worker calls Rauthy's JSON activation
API directly. `SIGNUP_NATIVE_FALLBACK=1` preserves Rauthy-managed invitations that did not
originate in LHD signup. Preserve the existing issuer and passkey RP ID. Integrated app entry points use
`LHD_FIRST_PARTY_SIGNUP=1`, and normal sign-in resumes after setup.

### One-email signup

With migration `0003_one_email_signup.sql` and `LHD_ONE_EMAIL_SIGNUP=1`, the
Worker sends verification from `auth@lefthanddev.com` and records the chosen
flow for the signup. After confirmation, it reserves a private activation
receipt before creating the Rauthy account. The browser returns to the setup
origin and uses the verified signup to start Rauthy's password or passkey API.

The [activation relay](ops/activation-relay/) listens on the dedicated
`lhd-activation-private` Docker network for Rauthy SMTP. It matches initial
setup links against verified enrollment reservations and forwards other
messages through Cloudflare SMTP over TLS. A private volume holds short-lived
activation receipts. Use the configured Rauthy issuer and SMTP envelope sender.

Production Traefik accepts GET and PUT receipt requests under
`https://login.lefthanddev.com/lhd-activation/activation/`, strips
`/lhd-activation`, and forwards the request to `lhd-activation-api:8080`.
Set `ACTIVATION_RELAY_URL` to the HTTPS base URL and set the same
`ACTIVATION_RELAY_KEY` as a Worker secret and in the relay's private environment.
Keep `relay.env` outside version control.

To pause new one-email enrollments, deploy the Worker with
`LHD_ONE_EMAIL_SIGNUP=0`. Keep the relay and its key available to finish
enrollments already marked for one-email setup. While validating a production
pilot, `LHD_ONE_EMAIL_CANARY_EMAILS` accepts a comma-separated list of the
controlled recovery addresses. Remove it to enable the flow for all addresses.

### First-party password recovery

With `LHD_PASSWORD_RECOVERY=1` and `FIRST_PARTY_SIGNUP=1`, `/signup/forgot`
requests a reset through Rauthy's public API. The browser solves Rauthy's
proof of work, and the page shows the same confirmation for all addresses.
Rauthy issues the email, enforces the password policy and link expiry, and
requires an existing passkey when the account has one.

Production Traefik on the issuer redirects browser GET requests for
`/auth/v1/users/<user>/reset/<token>?type=password_reset` to
`/signup/setup?reset=1#reset.<user>.<token>`. Match the same user and token
formats as the new-user activation router. JSON API requests and regular
sign-in go to Rauthy. The issuer routes `/signup/forgot`, `/signup/forgot.js`, and
`/signup/forgot/challenge` through the existing `/signup/_activation` Worker
proxy on the issuer so an expired link can lead to a fresh request. Keep the
reset page on the existing WebAuthn origin.

## LHD Mail pilot

The [LHD Mail pilot runbook](ops/lhd-mail/README.md) covers invited mailbox
activation, shared sign-in, and recovery forwarding.

## LeftHandCloud staging

The staging welcome page is served at `http://localhost:19200/welcome/` through
the NAS SSH forward. Serve `ops/lefthandcloud/welcome.html` as `index.html`
alongside the repository favicon and `fonts/` assets. The staging signup
Worker returns `source=lefthandcloud` to the personal-drive route when
`SIGNUP_LOOPBACK=1`.

NAS staging uses the same isolated Rauthy issuer as the staging signup Worker
and OfficeCraft. The OpenCloud OIDC client uses Authorization Code with S256,
maps identities by the `sub` claim, and uses verified email for the initial
display name. The issuer is reachable on the NAS through the reverse SSH
forward to `https://localhost:18445`. The standard drive sign-in and welcome
screen are separate routes so the welcome page can link into the normal OIDC
flow.

### Existing drive accounts

The staging migration maps LHD Auth's `sub` to the OpenCloud username.
For an existing OpenCloud user, use an authenticated Graph administrator to
update `onPremisesSamAccountName` with `PATCH /graph/v1.0/users/{id}`. Use the
original OpenCloud UUID in the path and the verified LHD subject as the new
username. Confirm both identities belong to the same person and that the new
username is unused before changing the mapping. Back up the existing provider
configuration and record each original username against its OpenCloud UUID.

In the staging rehearsal the same UUID, personal drive, file bytes, group and
role assignments, and share ID survived. The existing Viewer could read the
shared file and was denied an overwrite. A fresh LHD Auth session opened the
original drive. Staging's automatic provisioning updates the display name
from the email claim on sign-in. Decide whether to keep that behavior before
cutover. To reverse the mapping, patch the same user UUID with its
original username and restore the previous provider configuration if it was
changed. Production requires its own account mapping and backups before cutover.
