# LeftHandDev unified login: design for review

Status: built and tested locally, uncommitted, not deployed. Off unless `LHD_BRANDED_LOGIN=1`.
Goal: one branded LeftHandDev sign-in for every app. Users never see a Rauthy screen.

## What is built (LHD/signup)

- `signin.js`: branded sign-in (password, then passkey as second factor), relay of an allow-list of Rauthy calls, branded sign-out, optional pass-through that fronts the whole login origin.
- `account.js`: branded account page (name, password, passkeys, sign out). Uses the session cookie from sign-in, so no token exchange and no extra OIDC client.
- `signin.test.mjs`: 15 unit tests. `signup.test.mjs`: 17 existing tests, unchanged and passing.
- Verified in a real browser against a throwaway Rauthy 0.37.2: password sign-in, wrong password, password + passkey, profile edit, password change, passkey add and remove (passkey-confirmed once one exists), sign out, app-initiated logout, raw Rauthy URLs redirected to branded pages, admin pages still reachable, and a standard app-style OIDC code flow (PKCE S256, `openid email`, `prompt=login`) ending in a valid ID token (state, nonce, issuer correct). Apps need no code change.

## Known gaps

- **Password-reset link**: the emailed link still opens Rauthy's own page. Its reset call requires a CSRF token that Rauthy does not accept from a relayed request, and I could not find the delivery mechanism. Left on Rauthy's page deliberately so resets keep working. Needs a Rauthy-side answer (or reading its source) before it can be branded.
- **Sign-up and invite flows** already use the existing branded Worker pages.
- **Not tested**: a real hardware passkey, Cloudflare's runtime (tests ran in Node), the production Traefik routing, `prompt=login` semantics beyond a forced credential entry.
- **Admin exception** is by path (`/auth/v1/admin`, assets, callback). An IP or VPN allow-list is not built.

## Deployment checklist (nothing here has been done)

1. Rauthy: checked on the VPS (read-only): `rp_id = 'login.lefthanddev.com'`, `rp_origin = 'https://login.lefthanddev.com:443'`, `pub_url = 'login.lefthanddev.com'`. The branded pages are served from that same host, so passkeys work with no Rauthy change. Do not change `rp_id`: it would invalidate any passkey already enrolled. Moving it to `lefthanddev.com` (tested locally with `lhd.test`) only matters if passkeys must work on other `*.lefthanddev.com` hosts.
2. Worker: route `login.lefthanddev.com/*` to it (`wrangler.toml` currently routes only `lefthanddev.com/signup*`).
3. Worker vars: `LHD_BRANDED_LOGIN=1`, `LHD_RAUTHY_PASSTHROUGH=1`, and `RAUTHY_UPSTREAM` set to an origin that reaches Traefik/Rauthy without going back through the Worker (a separate hostname). Routes that Traefik serves other than Rauthy, such as `/lhd-activation`, must still resolve through that upstream.
4. Roll out with the flag on a staging hostname first, then production. Turning the flag off restores Rauthy's own screens.
5. Then migrate apps one at a time, rāSHio first. They keep their OIDC client; only the user-visible screens change.

## Cutover runbook (checked read-only on 2026-12-02, nothing changed)

What production looks like today:
- `login.lefthanddev.com` has a DNS-only A record straight to the VPS (`15.204.118.73`), not proxied by Cloudflare. A Worker route only runs on proxied records, so the record must be switched to proxied (orange cloud) first.
- On the VPS, Rauthy (`hosted-rauthy-rauthy-1`, network alias `rauthy-login`) is reached through Pangolin and its Traefik, not a standalone Traefik. Routes live in Pangolin, not in a file under `/opt`.
- The Wrangler login can write Workers and routes, but has only read access to zones, so it cannot edit DNS. DNS changes need the dashboard or a DNS-scoped token.

Steps, in order, each reversible:
1. Pangolin: add a hidden resource for a new upstream host (e.g. `origin.lefthanddev.com`) that points at the same Rauthy target as `login.lefthanddev.com`. Do not change the existing one.
2. Cloudflare DNS: add `origin.lefthanddev.com` A to `15.204.118.73`, DNS-only.
3. Check `https://origin.lefthanddev.com/auth/v1/.well-known/openid-configuration` returns Rauthy's discovery document.
4. Deploy the Worker with `RAUTHY_UPSTREAM=https://origin.lefthanddev.com`, `LHD_RAUTHY_PASSTHROUGH=1`, and `LHD_BRANDED_LOGIN=0`. Add the route `login.lefthanddev.com/*` to `wrangler.toml` but do not yet switch the DNS record.
5. Switch the `login` DNS record to proxied. Sign in through Rauthy's own page and run an app login to confirm the pass-through changes nothing. Roll back by switching the record back to DNS-only.
6. Set `LHD_BRANDED_LOGIN=1` and redeploy. Test with a throwaway account, then with an app. Roll back by setting it to `0`.

Open risk: Cloudflare proxying changes the client IP and TLS path for Rauthy. Check that Rauthy's rate limiting still sees real client IPs (`CF-Connecting-IP`) before step 5.

## Evidence this rests on

Captured against a throwaway Rauthy 0.37.2 (localhost only, torn down). Not tested against production.

- Password sign-in: `POST /pow`, then `POST /oidc/authorize` twice (email-only returns a generic `401`; with password it returns `202` + `Location`, or `200 {code, exp}` when a passkey is the second factor).
- Passkey second factor: `POST /users/webauthn_start`, browser signs, `POST /users/webauthn_finish` returns `202`.
- Passkey registration: `POST /users/{id}/mfa_token` (password), then `webauthn/register/start` and `/finish`.
- Not captured: TOTP, account settings edits, password-reset completion.
- `LHD/signup` already proxies `/pow` and `/users/request_reset`, and the browser solves the proof of work (`recovery.js`, `verify.js`). That is the pattern to reuse.

## Architecture

```
app (rashio, bookSHelf, ...)            lefthanddev.com Worker              Rauthy
  | 1. redirect to /signin?client=...      |                                  |
  |--------------------------------------->| 2. branded form (same origin)    |
  |                                        | 3. proxied /pow + /authorize --->|
  |                                        |<--- 4. Location / code ----------|
  | 5. back to app callback (code)         |                                  |
  |<---------------------------------------|                                  |
  | 6. app exchanges code at /oidc/token (server to server)                   |
```

1. **Shell.** Extend `LHD/signup` (already routed at `lefthanddev.com/signup*`) with `/signin`, `/account`, `/reset`. The browser only ever talks to `lefthanddev.com`.
2. **Proxy.** The Worker forwards `/pow`, `/oidc/authorize`, `/users/webauthn_*` to `login.lefthanddev.com/auth/v1`, allow-listed by path, rate limited like signup.
3. **Cookies.** Rauthy's session cookies belong to `login.lefthanddev.com`. The Worker must carry them for the user, rewriting the cookie domain to `lefthanddev.com`. This is the riskiest piece and needs a prototype.
4. **WebAuthn origin.** Passkeys bind to the RP origin. Rauthy's `RP_ID` / `RP_ORIGIN` must match the origin the browser sees. Changing them invalidates passkeys already registered, so decide before anyone enrolls.
5. **Apps.** Each app keeps its OIDC client but its authorize redirect points at the branded `/signin` (which finishes the same authorization-code flow). No app handles passwords.

## Screens

| Screen | Needs | Status |
|---|---|---|
| Sign in (email, password) | pow + authorize | captured |
| Passkey second step | webauthn_start/finish | captured |
| Passkey enrollment | mfa_token + register | captured |
| Sign up / invite | existing signup Worker | exists |
| Forgot password | pow + request_reset | exists |
| Reset password (from emailed link) | reset endpoint | not captured |
| TOTP / other MFA | unknown | not captured |
| Account settings | profile, password, devices | not captured |

## Decisions made

1. Passkeys bind to `lefthanddev.com`.
2. Rauthy's own pages are blocked for browsers. The owner keeps an admin exception (still to be chosen: allow-list the `/auth/v1/admin*` path, or allow-list by IP/VPN).
3. rāSHio moves first.
4. Cookie handling was prototyped first (below).

## Cookie prototype result (local, throwaway Rauthy)

A local HTTPS proxy on a different origin than Rauthy passed a full password + passkey second-factor sign-in and a passkey enrollment. Rauthy's session cookies are `__Host-` prefixed (no Domain, Secure, Path=/), so they bind to whatever host the browser sees and need no rewriting. This is lower risk than assumed in "Architecture" item 3.

Consequence to settle before building: Rauthy derives its issuer, redirect URIs and WebAuthn origin from its public URL. Serving the flow from `lefthanddev.com` means setting that public URL to `lefthanddev.com`, which changes the issuer (`iss`) that every app client sees. Either migrate all clients together, or keep `login.lefthanddev.com` as the issuer and accept that passkeys then bind to it. This conflicts with decision 1 and needs a call.

### Resolution (owner decision: keep the issuer)

The issuer stays `https://login.lefthanddev.com/auth/v1`, so no app client changes.

Correction to the earlier plan: a page on `lefthanddev.com` cannot use a passkey whose RP ID is `login.lefthanddev.com`, because a WebAuthn RP ID must be the page's own host or a parent domain of it. So the branded pages must be served from `login.lefthanddev.com` itself, not from `lefthanddev.com`. The Worker route moves to (or is added on) `login.lefthanddev.com`, serves the branded screens, and proxies the allow-listed Rauthy calls. Rauthy's raw UI is blocked for browsers there.

To honour the original "passkeys bind to lefthanddev.com" intent without moving the issuer, set Rauthy `RP_ID=lefthanddev.com` (parent domain) with `RP_ORIGIN=https://login.lefthanddev.com`. That lets passkeys work from any `*.lefthanddev.com` host later. Tested locally with a fake registrable domain: `RP_ID=lhd.test`, `RP_ORIGIN=https://login.lhd.test:18443`, a software passkey enrolled and then completed the second-factor sign-in (`register/finish` 201, `webauthn_finish` 202). A first attempt with `RP_ID=localhost` failed only because `localhost` has no registrable parent domain. Still to confirm on the real host: that `lefthanddev.com` as `RP_ID` behaves the same, and that Rauthy's production `RP_ID`/`RP_ORIGIN` are set before anyone enrolls.

Not covered by the prototype: Cloudflare Worker streaming behaviour, TOTP, reset completion, account settings.

## Risks

- Cookie rewriting through a proxy can silently break CSRF and session checks.
- Rauthy upgrades can change these unversioned UI endpoints. Pin the version and keep a contract test.
- Leaving Rauthy's own pages reachable undermines "never redirected". Needs an explicit block rule.
