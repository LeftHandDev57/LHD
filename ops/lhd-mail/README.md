# LeftHandDev Mail

LeftHandDev Mail is MailCraft signed in with a LeftHandDev account, running against the main mail server. It replaces the pilot described further down. The same server code runs both; `compose.mail.yaml` configures LeftHandDev Mail and `compose.webmail.yaml` configures the pilot.

## How it works

- The main mail server checks LeftHandDev access tokens itself through its OpenID Connect directory. It requires the mail client's audience and the `email` scope. Tokens issued to any other LeftHandDev app are refused.
- Rauthy issues mail tokens only to members of the mail group. Its client restriction matches group names by **prefix**, so the server also checks the **exact** group.
- Before the server makes any call to the mail server, it checks three things: the address is verified, it is on the mail domain, and the person is in the exact group. This order matters: the mail server creates a mailbox the first time it accepts a token for any of its local domains.
- Refresh tokens stay in the server. The page receives short-lived access tokens for its own mailbox only, and the strict page policy (nonce scripts, no other origins) must not be loosened.
- **Mail apps page.** Phone and desktop mail apps cannot use the LeftHandDev sign-in, so each person makes app passwords on the page at `/apps`. The page creates, lists and revokes them with the person's own token, and shows each new one only once.
- **Inside the Drive.** The pages may be framed only by the origins listed in `MAIL_FRAME_ANCESTORS`. LeftHandDev sign-in pages cannot be framed, so a framed page signs in through a popup and reloads when the popup reports back. The Drive and mail hosts share a site, so the session cookie works in the frame.
- Plain mailbox passwords stop working once the directory is on. App passwords, API keys and the recovery administrator keep working, and inbound mail is unaffected.

## Group mailboxes

A person who belongs to a group mailbox on the mail server sees it under their own mailbox, as a separate
account named "<group> (group)" with its own folders and unread counts. MailCraft reads only a session's
primary account, so each group is offered as its own session at `/jmap-group/<id>/session` on this site: the
mail server's session, fetched with the person's own token, reduced to that group and naming only the mail and
submission capabilities. API, download and upload calls for it go through `/jmap-group/<id>/` to the mail
server, still with the person's own token. This server holds no credential of its own for them.

Rules the proxy enforces (each has a test and a mutation check):

- Only bearer tokens this server issued to a signed-in session (its current token or the one before it) are
  accepted, each only until it expires, and never again once the mail server has refused it. MailCraft sends
  no cookies, so this, not a cookie, ties a request to a session. Any other bearer is refused before anything
  reaches the mail server, so the profile gate always comes first.
- The group must be one this server found for that session with its token, and one of the token's own
  shared mail accounts, re-read from the mail server at least every 60 seconds; the own account is never
  proxied. A few requests per session at once.
- API calls: only the methods MailCraft uses, each with its own argument allowlist; `using` must name core
  and mail and nothing beyond core, mail and submission. Every call names the group as its top-level
  `accountId`, and nothing else at any depth may name an account. "Name an account" is checked after Unicode
  compatibility folding and lower-casing (so `ａｃｃｏｕｎｔＩｄ` or `Account_ID` count); a Cyrillic or Greek
  homoglyph is not folded, which is harmless because the mail server matches argument names byte for byte
  and the top-level arguments are allowlisted. No back-references to an account, no `createdIds`, at most 64
  calls, nesting at most 12 deep. Duplicate JSON keys are collapsed (last one wins) when the proxy parses the
  request, and it forwards its own re-serialised JSON, so the mail server only ever sees the checked value.
- Submissions: only the email, the identity and an envelope, which is required (without it the mail server
  would take the sender from the message's own headers). The envelope's sender must be exactly the group's own
  address, in plain ASCII (so a lookalike such as a Kelvin sign cannot fold into it), and its recipients plain
  addresses with no parameters, at most 1000 (MailCraft sends Bcc recipients this way). A group not allowed to send
  (`MAIL_SENDING_ACCOUNTS`) is offered no submission at all.
- Downloads and uploads: only for the group's own account id in the path, no dot segments or encoded slashes,
  only a clean `accept` value; uploads are limited in size and pass only a plain content type.
- Requests go only to the configured mail server and never follow a redirect; only the bearer and content
  headers are forwarded, and only content headers come back. Logs carry fixed words, never a token, an
  address or mail.
- The page waits at most 1.5 s for group discovery; a slower answer is used on the next load.
- An upstream call ends when the browser goes away, so an abandoned request frees its slot at once; an
  unreachable mail server is answered with 502.

A member sends as the group's address: the mail server creates the group's identity when MailCraft asks for
identities, and queues the message as the group. Without groups, the page is exactly as before.

## Settings

All settings are environment variables. The client id, the group and the JMAP session URL go in the protected `.env` file next to `MAIL_OIDC_SECRET`. They are not committed here.

| Variable | Meaning |
|---|---|
| `MAIL_ORIGIN` | Public origin of the mail pages |
| `MAIL_ISSUER` | LeftHandDev issuer |
| `MAIL_CLIENT_ID`, `MAIL_OIDC_SECRET` | Confidential OIDC client: authorization code with S256 PKCE, plus refresh tokens. Scopes are `openid email groups`. The password grant must stay off. |
| `MAIL_GROUP` | Exact group that grants a mailbox |
| `MAIL_DOMAIN` | The only domain whose addresses may sign in |
| `MAIL_JMAP_SESSION` | JMAP session URL of the main mail server |
| `MAIL_FRAME_ANCESTORS` | Space-separated origins allowed to frame the pages. When empty, framing is denied. |
| `MAIL_SENDING_ACCOUNTS` | `*` lets every mailbox send. Otherwise, a comma-separated list of the addresses that may send. |
| `MAIL_OWN_DOMAINS` | Comma-separated: every other domain the mail server hosts for us (not clients'). A client mailbox link (the admin-set `mailbox` claim) may never point at an address on these or on `MAIL_DOMAIN`, unless it is the person's own address. |
| `MAIL_SWITCHER_SRC`, `MAIL_SWITCHER_INTEGRITY` | Optional shared app switcher: a frozen `switcher/v1.X.Y.js` release and its sha384. The floating `v1.js` is refused, because any script on these pages could ask for the mail token. |

## Mail server settings that go with it

- Set the mail server's access-token cache window (`accessTokenExpiry`) to **5 minutes**. The server caches an accepted authorization header for that long, so the window bounds how long a token works after it expires or after someone leaves the group.
- After turning the directory on, **restart** the mail server. A settings reload keeps password logins that were already cached.
- Rolling back means clearing the directory and reloading; password logins work again at once.
- Revoke a person's app passwords when their mail access ends.
- If the sign-in provider is down for more than about 30 seconds while the mail server starts, token sign-ins fail until a settings reload. App passwords keep working. After a host reboot, check one sign-in, and reload the settings if it fails.
- After the sign-in provider rotates its signing keys, new tokens can be refused for up to 5 minutes, but only if the mail server fetched its keys within the previous 5 minutes. After that, it fetches the new keys by itself.

## Tests

```sh
cd mailcraft && npm test
```

# LHD Mail pilot (being retired)

Offer activation after an invited user opts in and completes [LeftHandDev signup](https://lefthanddev.com/signup). Review the completed signup in D1, provision a pilot mailbox, and grant that existing Rauthy account access to LHD Mail. Open the pilot webmail with the same LeftHandDev login.

New pilot mailboxes receive mail only by default. For accounts enrolled from standard signup, the user's Stalwart mailing list keeps the verified external recovery address and delivers a second copy to the pilot mailbox. Rauthy sends its reset link to the account's LeftHandDev address, so the recovery inbox continues to receive it. Forwarding-only users continue to receive mail through the standard signup path.

## Services

- The public MX stays on the existing Stalwart instance. The pilot uses the same Stalwart release and a separate datastore. Only the pilot Stalwart uses the Rauthy OIDC directory.
- The pilot runs MailCraft web with a small authentication service. Rauthy restricts the OAuth client to the pilot group. The authentication service checks exact group membership and the verified address, then checks the mailbox in JMAP. Stalwart checks the client audience and the email scope.
- The edge relay routes only `lhd-pilot.internal` over the Docker network. The pilot's SMTP listener is private. The pilot's JMAP endpoint accepts bearer tokens and CORS preflights through Traefik. The recovery admin API is available on the VPS loopback socket.

Stalwart 0.16.27 routes Basic authentication through the default external directory when one is configured. That setting on the existing server would affect its existing password logins. Separate instances keep the two authentication configurations independent. The pilot pins the upstream MailCraft web build and uses Authorization Code with S256 PKCE, state, and nonce. Refresh tokens stay in the pilot server. MailCraft starts in its ephemeral mode so mail is held in the open tab without caching it to browser storage. Sign-out ends the MailCraft session and revokes the refresh token without signing out other LeftHandDev apps.

## Deploy the pilot

1. Deploy `compose.yaml`, `stalwart.json`, and `pilot.py` to a protected directory on the VPS. Store an independent Stalwart recovery credential as `username:password` in a mode-0600 file named `pilot-admin`. Set `PILOT_STALWART_ADMIN` in a mode-0600 Compose `.env` file to the same value. Run:

   ```sh
   docker compose up -d lhd-mail-pilot-stalwart
   python3 pilot.py --pilot-admin-file pilot-admin initialize
   ```

2. In Rauthy, create the `lhd-mail-pilot-enabled` group with no initial members. Register the confidential OIDC client `lhd-mail-pilot`, named **LHD Mail**, with group prefix `lhd-mail-pilot-enabled`. Reserve that prefix for this group. Enable Authorization Code and Refresh Token. Require S256 PKCE, use RS256 for both tokens, and set allowed and default scopes to `openid email groups`. Use an access token lifetime of 300 seconds, the exact callback `https://pilot-mail.lefthanddev.com/auth/callback`, and allowed origin `https://pilot-mail.lefthanddev.com`. Create and verify the group restriction before enabling sign-in.
3. Build the pinned MailCraft browser app with `./mailcraft/build-web.sh` on a workstation with Git, Rust, the `wasm32-unknown-unknown` target, and Trunk. Copy `mailcraft/` and its generated `dist/` to the pilot directory on the VPS. Store the Rauthy client secret as `PILOT_OIDC_SECRET` in the protected Compose `.env`. Also set `PILOT_CLIENT_ID` and `PILOT_GROUP` there (the client id and group above); the shared server code refuses to start without them. Bring up the frontend with both Compose files:

   ```sh
   docker compose -f compose.yaml -f compose.webmail.yaml up -d --build
   curl --fail http://127.0.0.1:18743/healthz
   ```

   The service can start privately before the client secret is available. During staging, the health endpoint reports `configured: false` and the frontend shows a setup message.

4. Point the two pilot hosts to the existing Traefik ingress. Merge the entries in `traefik.example.yaml` into the existing dynamic configuration. It uses the existing VPS convention for TLS to a Stalwart container with a self-signed certificate. Back up the current config first and check both hosts. Keep the public MX and its DNS records in place.
5. Before the first activation, verify that the production MX can resolve and reach the pilot Stalwart container over the private Docker network. Save the existing `x:MtaOutboundStrategy/get` singleton and routes, then install the relay:

   ```sh
   python3 pilot.py --edge-admin-file edge-admin install-edge-route
   ```

   Use a mode-0600 credential file for the edge administrator. The script prepends one exact-domain rule and retains the current rule order and default. It reloads settings after saving. Verify a normal production SMTP recipient still receives mail before using the pilot.

## Activate an invited user

1. Obtain the invitee's opt-in. Export one completed signup to a protected JSON file from the existing D1 database. Include only `id`, `name`, `recovery_email`, `verified_at`, `alias_id`, and `rauthy_id`. Use a separate Rauthy API key with **Users / Read** in a mode-0600 file.
2. Run the activation command from the VPS.

   ```sh
   python3 pilot.py --pilot-admin-file pilot-admin --edge-admin-file edge-admin \
     activate --signup-file approved-signup.json --rauthy-read-key-file rauthy-read-key
   ```

   The script checks that the original forwarding list and verified Rauthy user match the signup record. It creates a quota-limited mailbox before adding the private delivery target. It can be retried if those records still match.
3. Add the verified Rauthy user to `lhd-mail-pilot-enabled`, retaining their current roles and groups. Have the user sign in at `https://pilot-mail.lefthanddev.com/`. Verify a controlled message arrives in the pilot inbox and external recovery inbox. Verify a normal non-pilot user is denied at the pilot login and can still use their existing app or mail login. Check that the activated account has no mail submission capability.
4. To reverse the activation, remove the pilot group membership, then run `python3 pilot.py --edge-admin-file edge-admin remove-copy --signup-file approved-signup.json`. This keeps the external recovery recipient and mailbox data. If the account email changes, reverse the activation and review the new verified address before re-enrolling.

The pilot mailbox volume contains users' new messages. Include it in the VPS backup and restore procedure before enrolling users. Enable outbound sending individually after validating sender policies, DKIM, and deliverability.

## First live pilot account

The first pilot used an existing Stalwart mailbox. Its active Sieve rule keeps local delivery and redirects a copy through a private mailing list to the verified recovery address and the pilot mailbox. The original Sieve rule was retained for rollback. The standard signup activation command applies to forwarding lists.

The live Gmail round trip passed. Gmail received a message submitted by the pilot, and its reply appeared in the pilot mailbox with an `In-Reply-To` header matching the original message.

## Outbound pilot

MailCraft accepts a mailbox with the JMAP submission capability only when the account is listed in `PILOT_SENDING_ACCOUNTS`. Grant only `jmapEmailSubmissionCreate` on the selected pilot mailbox. The active pilot relay matches authenticated queue messages with that exact envelope sender and submits them to the existing Stalwart server over TLS on port 465. The relay credential is an app password for that sender with only `authenticate` and `emailSend` permissions. Keep primary inbox access, DNS signing, and final delivery on the existing server.

To revert the test, restore the pilot mailbox's `jmapEmailSubmissionCreate` deny permission first, remove the account from `PILOT_SENDING_ACCOUNTS`, and redeploy MailCraft. Remove the pilot relay rule and route after its queued submissions clear, then revoke the dedicated app password. The VPS keeps the previous route and app password ID in the protected outbound relay record.
