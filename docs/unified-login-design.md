# LeftHandDev unified login

Goal: one branded LeftHandDev sign-in for every app. Users never see a Rauthy screen. Rauthy (0.37.2) stays the identity provider, the issuer stays `https://login.lefthanddev.com/auth/v1`, and apps keep their OIDC clients unchanged.

Off unless the Worker has `LHD_BRANDED_LOGIN=1` and the proxy in front of Rauthy has the routing rules described below. Removing the rules restores Rauthy's own screens.

## How it works

```
browser ── GET page (Accept: text/html) ──> Traefik ──> Worker (lefthanddev.com/signup/_activation/...)  branded page
browser ── fetch/POST/script ─────────────> Traefik ──> Rauthy                                           real API
```

- The proxy sends only page visits, five static files and the page font to the Worker, using the same pattern already used for `/signup/setup`: forwarded to `https://lefthanddev.com` with the `/signup/_activation` prefix added and the Host header not passed.
- Everything else, including every call the pages make, goes straight from the user's browser to Rauthy. Rauthy therefore sees the real client address (it validates session IPs and trusts only the proxy for `X-Forwarded-For`), and the Worker never handles a password, a session cookie or a token.
- A page visit to `/auth/v1/oidc/authorize` gets the branded sign-in. Its script then fetches the same address as a script (`Accept: */*`), which the proxy leaves to Rauthy. That sets Rauthy's session cookies and hands back its CSRF token, then the page runs the normal sign-in calls: `/pow`, `/oidc/authorize`, and for a passkey `/users/webauthn_start` and `/users/webauthn_finish`.
- The sign-in page takes an email and an optional password, and also has a "Sign in with a passkey" button:
  - An email with no password gets a passkey prompt if the account has a passkey, and a request for the password if it does not.
  - A password sign-in on an account that has a passkey still asks for the passkey afterwards.
  - The button asks Rauthy for any passkey saved for the site, with no email typed (a password manager, a phone or a security key answers), then finishes the sign-in with the token Rauthy returns. This only works for passkeys saved as discoverable. The account page has a checkbox for that, on by default.
  - An account that asks for a one-time code sent by email gets a message; that step does not exist yet. (Rauthy 0.37.2 offers only this emailed code as a one-time code. It has no authenticator-app codes.)
- Sign-in with `state=account` (the branded account page) ends at `/account`; any app's flow ends at its own callback.
- Single sign-on: Rauthy's answer to the page's script request says whether a valid session already exists (its `login action` is `Refresh`). If so, the page hides the form and calls `POST /oidc/authorize/refresh` with the app's request and the CSRF token, so Rauthy issues a code with no password and the page sends the person on. It replaces its own history entry, so pressing Back from the app is not a loop. If Rauthy refuses, the form is shown. An app that sends the person straight back here (it rejected the code and starts over) gets the form after three automatic passes in thirty seconds.
  - `prompt=login` shows the form even when signed in (the page's "Use a different account" link adds it).
  - `prompt=consent` is a request for a click, and Rauthy never continues a session on its own there. If a session is fully signed in (the page asks Rauthy for the session and then the person's profile, as the account page does), the page shows one "Continue as <email>" button instead of the password form, and nothing happens until it is pressed. With no session, or if Rauthy refuses, the ordinary form is shown.
  - The form starts out hidden while the page checks, so a person who is passed straight on never sees it flash. A style rule shows it after about two and a half seconds on its own, so a script that fails cannot leave anyone without a form.
  - `prompt=none` never shows a form. Signed in, it continues; otherwise the person goes back to the app with `error=login_required`. The proxy sends page visits to this Worker, not to Rauthy, so the page reads Rauthy's redirect reply itself and builds that return address, and only after Rauthy has accepted the app and its return address (it answers the same visit with an error page otherwise). Only `http` and `https` return addresses are used.
  - Signing out here ends the LeftHandDev session, so the next app to ask must sign in again. An app's own session ends only when that app signs the person out. Ending all of them at once needs Rauthy's back-channel logout, with an endpoint in each app; that is not built.
- Raw Rauthy browser pages (`/auth/v1`, `/auth/v1/account`) redirect to `/account`. Admin pages, assets, the callback, `.well-known` and the emailed reset links are untouched.
- Sign-out: the confirmation page posts Rauthy's logout with its CSRF header and stops at the redirect reply, then shows the branded signed-out page. Rauthy's own page behaves the same way. The Worker never follows a redirect target it did not choose.
- Password reset: emailed reset links already go to the branded `/signup/setup` page through existing proxy rules. That flow is unchanged.

Code (all in `signup/`): `signin.js` (sign-in, sign-out, redirects), `account.js` (account page: name, password, passkeys, sign out), tests in `signin.test.mjs`.

## Routing

The proxy needs three rules, all for `GET` requests on the login host:

1. The six static files (`/signin/app.js`, `/signin/logout.js`, `/signin/provider.js`, `/signin/signed-out`, `/account`, `/account/app.js`) go to the Worker.
2. Page visits (`Accept: text/html`) to the authorize, logout, `/auth/v1`, raw account and Google return (`/auth/v1/providers/callback`) addresses go to the Worker. Script requests to the same addresses must reach Rauthy, so the rule matches on the `Accept` header.
3. The page font, `/fonts/bricolage-latin.woff2`, goes to the Worker with no prefix added. It exists on `lefthanddev.com` but not on the login host, so without this rule the pages fall back to a system font.

Rules 1 and 2 use the prefix pattern described above. The exact configuration is kept privately with the server's other settings.

Worker: set `LHD_BRANDED_LOGIN = "1"` in `wrangler.toml` and deploy. Deploying first is harmless because nothing routes to those pages until the proxy rules exist.

Rollback: remove the proxy rules or set `LHD_BRANDED_LOGIN=0`.

Sign in with Google (optional, off by default): set `LHD_GOOGLE_PROVIDER_ID` to the id of the Google provider configured in Rauthy and the sign-in page shows a Google button. The page then follows Rauthy's own provider steps from the browser, so the Worker still calls nobody. Google sends the person back to Rauthy's callback address, which the proxy rules above send to a branded page (`/signin/provider.js`) that hands Google's answer to Rauthy and says plainly what Rauthy answered. Rauthy's auto-onboarding and auto-link settings decide who may sign in this way: with auto-link off, a person who already has an account with that email is told to use their password or passkey instead. Unset the variable to remove the button. Add the two proxy paths before setting it.

## Production Rauthy settings (read-only check, 2026-12-02)

`rp_id = 'login.lefthanddev.com'`, `rp_origin = 'https://login.lefthanddev.com:443'`, `pub_url = 'login.lefthanddev.com'`, `proxy_mode = true`. The branded pages are served on that same host, so passkeys work with no Rauthy change. Do not change `rp_id`: it would invalidate any passkey already enrolled.

## Verified

Against throwaway Rauthy 0.37.2 instances in a real browser, with a local router that mimics the proxy rules above:
- password sign-in, wrong password message, password plus passkey second factor;
- passkey-only sign-in with no email, adding a discoverable passkey, and an email with no password;
- account page: name edit, password change (and the wrong-current-password message), passkey add and remove (passkey-confirmed once one exists), sign out;
- app-initiated sign-out page;
- a standard app OIDC flow (PKCE S256, `openid email`, `prompt=login`) ending in a valid ID token with correct state, nonce and issuer, with no Rauthy screen shown;
- Rauthy admin sign-in through the branded page, landing on the admin dashboard;
- raw Rauthy account and root pages redirecting to `/account`.

On the live site, by the owner (2026-12-02 and 2026-12-03): real sign-ins to rāSHio and officecraft, and a passkey sign-in with Bitwarden in Firefox.

The Worker unit tests run in Node (`node --test signin.test.mjs signup.test.mjs`). They also assert that the Worker makes no network call while serving these pages.

## Not verified

- A real hardware passkey (a software authenticator was used in the lab).
- Cloudflare's actual runtime (tests ran in Node).
- A browser that sends no `Accept: text/html` on page visits would reach Rauthy's own sign-in page instead of the branded one. Every current browser sends it.
- Sign-in with an emailed one-time code, which has no step on the page yet, and any Rauthy social-login providers.

## Decisions

1. Issuer stays `login.lefthanddev.com`; no app client changes.
2. Passkeys bind to `login.lefthanddev.com` (production `rp_id` as it stands).
3. Rauthy's own browser pages are blocked except admin.
4. rāSHio moves first, then bookSHelf, officecraft, D.A.D. and verSHion, one at a time.

## Risks

- Rauthy upgrades can change its unversioned UI endpoints and the CSRF template. Pin the version and keep the browser test.
- The proxy configuration is shared with other services. Back it up before every edit, add to it rather than replacing it, validate it, then confirm the other services and the login host still answer.

## Student sign-up mode

The signup Worker has an optional mode for students who arrive from the bookSHelf tutor. It is **off by default** and the ordinary sign-up (details form, one verification mail, set-password page) is unchanged for everyone else.

**Order.** Details form, then the Worker creates the Rauthy account at once, then the browser goes straight to a branded set-password page, then back to bookSHelf `/tutor`. No mail is needed before the first sign-in. The recovery email is proven later. A mail "Confirm your recovery email" (same sender as the verification mail) carries a link, good for 14 days. Opening it changes nothing: the page explains that to confirm the address the person will choose a new password, and its button asks Rauthy for its ordinary password-reset email (the same request as "Forgot password?"). Only choosing the new password on that reset page confirms the address: it replaces the password set at sign-up, marks the email verified, clears the expiry and turns the account on. A click on the mail alone can never verify an account. Rauthy gives the Worker no way to start a reset itself (no admin route, the admin update ignores passwords, and the request needs a proof of work), so this takes the reset email as a second mail.

**When it applies.** Only when all of these hold: `LHD_STUDENT_SIGNUP=1`, `source=bookshelf`, the return path is exactly `/tutor`, `kind=personal`, and the form carries `student=1`. Otherwise the ordinary flow runs. Turnstile, `SIGNUP_LIMIT`, `RECOVERY_LIMIT`, the 13+ box, the address checks and the three-unverified-signups cap all still apply. There is no `@lefthanddev.com` address, no forwarding alias, no mailbox, no role and no group for students.

**Email stays unverified until the new password is chosen.** Rauthy 0.37.2 marks `email_verified` true when a set-password (reset-token) call completes, even when that call goes straight to Rauthy. Every app links accounts by verified email, so for students that would turn an unproven address into a verified one. The mode therefore keeps Rauthy's reset token, csrf value and cookie on the server (the browser only holds a one-time code), disables the account, saves the password through that call (Rauthy accepts it on a disabled account and leaves it disabled), and then turns the account back on with `email_verified` false in one update. No sign-in can get a token that says "verified" during that moment. If the last update fails the account stays disabled, the row is marked (`repair_at`) and the next visit to the setup page finishes it. The ID-token claim `email_verified` is false after set-password and sign-in, and true only after the new password is chosen. The page has no passkey option.

**Expiry.** The account is created with Rauthy's own `user_expires` (14 days). Finishing a password reset (from the confirm mail, or from "Forgot password") clears it. By default Rauthy only disables an expired account and keeps the address taken, so the Rauthy settings `SCHED_USER_EXP` (how often to check) and `SCHED_USER_EXP_DELETE` (how long after expiry to delete) must be set for the clean-up to happen.

**Switching it on, in order.**
1. Apply `signup/migrations/0005_student_signup.sql` to the signups database.
2. Give the Worker's Rauthy service key update access on Users (confirm and put-back need `PUT /users/{id}`), and set `SCHED_USER_EXP` and `SCHED_USER_EXP_DELETE` on Rauthy.
3. Password recovery must be on (`LHD_PASSWORD_RECOVERY=1`), because the confirm step depends on it. Make sure the activation relay is configured (`ACTIVATION_RELAY_URL`, `ACTIVATION_RELAY_KEY`); it swallows Rauthy's own setup mail and holds the token for 24 hours, so a student must set the password within a day (after that, "Forgot password" works).
4. Set `LHD_STUDENT_SIGNUP=1`, then deploy. Setting it back to anything else stops new student sign-ups and makes the student setup and confirm pages unavailable; "Forgot password" still clears the expiry.

Tests: `node --test signup/student.test.mjs` (fake Rauthy, fake D1; includes a test that runs the ordinary flow through the whole handler with the mode off and with the conditions unmet and compares every response and row).
