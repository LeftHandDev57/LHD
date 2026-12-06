# Moving the mail server's name to lefthanddev.com (plan, not done)

Today the Stalwart server for every `@lefthanddev.com` address answers as **smtp.huffpalmer.fyi**:

| What | Now |
|---|---|
| MX for lefthanddev.com | `10 smtp.huffpalmer.fyi.` |
| Server address | 15.204.118.73 (the same VPS that the `*.lefthanddev.com` wildcard points at) |
| Reverse DNS (PTR) of 15.204.118.73 | `smtp.huffpalmer.fyi.` |
| TLS certificate (ports 443, 465, 993) | CN and SAN `smtp.huffpalmer.fyi` only |
| SPF | `v=spf1 mx -all` (follows the MX, so it moves with it) |
| DMARC | `p=reject`, reports to postmaster@lefthanddev.com |
| Web admin | `https://smtp.huffpalmer.fyi/account/...` |

Target name: **smtp.lefthanddev.com**. smtp.huffpalmer.fyi keeps working until the very last step, so mail never stops.

## Steps, in order (each checked before the next)

1. **DNS:** add an explicit `smtp.lefthanddev.com A 15.204.118.73` record, DNS only (grey cloud: mail can't go through Cloudflare's proxy). Today it only resolves through the wildcard. Check it with 1.1.1.1.
2. **Certificate:** get one certificate that covers both `smtp.lefthanddev.com` and `smtp.huffpalmer.fyi`, from wherever Stalwart or Traefik gets its certificates now (ACME). Check with `openssl s_client` on 443, 465 and 993 that both names are listed.
3. **Stalwart:** set the server's hostname (SystemSettings `defaultHostname`, and the SMTP greeting) to `smtp.lefthanddev.com`, then reload the settings. Send one message out and one in, and check that it's signed and delivered (DKIM pass, no TLS errors).
4. **Reverse DNS:** at the VPS provider, change the PTR of 15.204.118.73 to `smtp.lefthanddev.com`. Outgoing mail to Gmail and Outlook checks that the PTR and the greeting match, so steps 3 and 4 should happen close together.
5. **MX:** change the lefthanddev.com MX to `10 smtp.lefthanddev.com.`. SPF follows automatically. Keep smtp.huffpalmer.fyi's DNS and its name on the certificate so cached MX lookups and existing mail apps keep working.
6. **Mail apps and links:** move Josh's and Steven's phone or desktop mail apps, and any app passwords, to `smtp.lefthanddev.com` for IMAP and SMTP. Update docs and bookmarks for the web admin.
7. **Later, optional:** once nothing uses `smtp.huffpalmer.fyi` for a few weeks, drop it from the certificate.

## What needs the owner

- Step 4 is a setting in the VPS provider's panel.
- Steps 2 and 3 need admin access to the server: a key sent through a private card and shredded after use, never the recovery admin.
- The unified LeftHandDev login thread also works on Stalwart (SSO). Coordinate with it so the two don't change Stalwart at the same time.
