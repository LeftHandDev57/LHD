# LeftHandDev unified login

Goal: one branded LeftHandDev sign-in for every app. Users never see a Rauthy screen. Rauthy (0.37.2) stays the identity provider, the issuer stays `https://login.lefthanddev.com/auth/v1`, and apps keep their OIDC clients unchanged.

Off unless the Worker has `LHD_BRANDED_LOGIN=1` and Traefik has the routers below. Removing the routers restores Rauthy's own screens.

## How it works

```
browser ── GET page (Accept: text/html) ──> Traefik ──> Worker (lefthanddev.com/signup/_activation/...)  branded page
browser ── fetch/POST/script ─────────────> Traefik ──> Rauthy                                           real API
```

- Traefik sends only page visits, five static files and the page font to the Worker, using the same pattern already used for `/signup/setup`: forwarded to `https://lefthanddev.com` with the `/signup/_activation` prefix added and the Host header not passed.
- Everything else, including every call the pages make, goes straight from the user's browser to Rauthy. Rauthy therefore sees the real client address (it validates session IPs and trusts only Traefik for `X-Forwarded-For`), and the Worker never handles a password, a session cookie or a token.
- A page visit to `/auth/v1/oidc/authorize` gets the branded sign-in. Its script then fetches the same address as a script (`Accept: */*`), which Traefik leaves to Rauthy. That sets Rauthy's session cookies and hands back its CSRF token, then the page runs the normal sign-in calls: `/pow`, `/oidc/authorize`, and for a passkey second factor `/users/webauthn_start` and `/users/webauthn_finish`.
- Sign-in with `state=account` (the branded account page) ends at `/account`; any app's flow ends at its own callback.
- Raw Rauthy browser pages (`/auth/v1`, `/auth/v1/account`) redirect to `/account`. Admin pages, assets, the callback, `.well-known` and the emailed reset links are untouched.
- Sign-out: the confirmation page posts Rauthy's logout with its CSRF header and stops at the redirect reply, then shows the branded signed-out page. Rauthy's own page behaves the same way. The Worker never follows a redirect target it did not choose.
- Password reset: emailed reset links already go to the branded `/signup/setup` page through existing Traefik rules. That flow is unchanged.

Code (all in `signup/`): `signin.js` (sign-in, sign-out, redirects), `account.js` (account page: name, password, passkeys, sign out), tests in `signin.test.mjs`.

## Traefik rules to add

Edit `/opt/pangolin/config/traefik/dynamic_config.yml` carefully: it holds Pangolin's own routers, so back it up first and add to it, never replace it. Insert these routers under `http.routers`; the existing middleware `lhd-first-party-upstream-path` and service `lhd-first-party-canary` are reused.

```yaml
    lhd-branded-login-files:
      rule: Host(`login.lefthanddev.com`) && Method(`GET`) && (Path(`/signin/app.js`) || Path(`/signin/logout.js`) || Path(`/signin/signed-out`) || Path(`/account`) || Path(`/account/app.js`))
      entryPoints:
      - websecure
      service: lhd-first-party-canary
      middlewares:
      - lhd-first-party-upstream-path
      priority: 405
      tls:
        certResolver: letsencrypt
    lhd-branded-login-pages:
      rule: Host(`login.lefthanddev.com`) && Method(`GET`) && HeaderRegexp(`Accept`, `text/html`) && (Path(`/auth/v1/oidc/authorize`) || Path(`/auth/v1/oidc/logout`) || Path(`/auth/v1`) || Path(`/auth/v1/`) || Path(`/auth/v1/account`))
      entryPoints:
      - websecure
      service: lhd-first-party-canary
      middlewares:
      - lhd-first-party-upstream-path
      priority: 406
      tls:
        certResolver: letsencrypt
```

One more router serves the page font. The stylesheet asks for `/fonts/bricolage-latin.woff2`, which exists on `lefthanddev.com` but not on the login host (Rauthy redirects it), so without this the pages fall back to a system font. It uses the same service with no prefix middleware, so the path reaches the site unchanged:

```yaml
    lhd-branded-login-font:
      rule: Host(`login.lefthanddev.com`) && Method(`GET`) && Path(`/fonts/bricolage-latin.woff2`)
      entryPoints:
      - websecure
      service: lhd-first-party-canary
      priority: 405
      tls:
        certResolver: letsencrypt
```

Worker: set `LHD_BRANDED_LOGIN = "1"` in `wrangler.toml` and deploy. Deploying first is harmless because nothing routes to those pages until the Traefik routers exist.

Rollback: restore the backed-up `dynamic_config.yml` (Traefik reloads it) or set `LHD_BRANDED_LOGIN=0`.

## Production Rauthy settings (read-only check, 2026-12-02)

`rp_id = 'login.lefthanddev.com'`, `rp_origin = 'https://login.lefthanddev.com:443'`, `pub_url = 'login.lefthanddev.com'`, `proxy_mode = true`. The branded pages are served on that same host, so passkeys work with no Rauthy change. Do not change `rp_id`: it would invalidate any passkey already enrolled.

## Verified

Against throwaway Rauthy 0.37.2 instances in a real browser, with a local router that mimics the Traefik rules above:
- password sign-in, wrong password message, password plus passkey second factor;
- account page: name edit, password change (and the wrong-current-password message), passkey add and remove (passkey-confirmed once one exists), sign out;
- app-initiated sign-out page;
- a standard app OIDC flow (PKCE S256, `openid email`, `prompt=login`) ending in a valid ID token with correct state, nonce and issuer, with no Rauthy screen shown;
- Rauthy admin sign-in through the branded page, landing on the admin dashboard;
- raw Rauthy account and root pages redirecting to `/account`.

The Worker unit tests run in Node (`node --test signin.test.mjs signup.test.mjs`). They also assert that the Worker makes no network call while serving these pages.

## Not verified

- A real hardware passkey (a software authenticator was used).
- Cloudflare's actual runtime (tests ran in Node).
- A browser that sends no `Accept: text/html` on page visits would reach Rauthy's own sign-in page instead of the branded one. Every current browser sends it.
- TOTP, and any Rauthy social-login providers.

## Decisions

1. Issuer stays `login.lefthanddev.com`; no app client changes.
2. Passkeys bind to `login.lefthanddev.com` (production `rp_id` as it stands).
3. Rauthy's own browser pages are blocked except admin.
4. rāSHio moves first, then bookSHelf, officecraft, D.A.D. and verSHion, one at a time.

## Risks

- Rauthy upgrades can change its unversioned UI endpoints and the CSRF template. Pin the version and keep the browser test.
- The Traefik file is Pangolin's control plane. A bad edit once took it down for days. Back up, validate the YAML, then confirm Pangolin and the login host still answer.
