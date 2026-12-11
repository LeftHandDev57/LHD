# LeftHandDev Mail

LeftHandDev Mail is MailCraft signed in with a LeftHandDev account, running against the main mail server. `compose.mail.yaml` configures it. (It replaced an earlier pilot, now retired and removed from this folder.)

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
