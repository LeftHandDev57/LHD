# Mail server name on lefthanddev.com (done 2026-12-06)

lefthanddev.com's mail now goes to **smtp.lefthanddev.com**. Both names point at the same Stalwart server
(15.204.118.73), so the old name **smtp.huffpalmer.fyi** keeps working for everything that still uses it.

## What changed

| Where | Before | Now |
|---|---|---|
| Cloudflare DNS: `smtp.lefthanddev.com` | only via the `*.lefthanddev.com` wildcard | explicit `A 15.204.118.73`, DNS only |
| MX `lefthanddev.com` | `10 smtp.huffpalmer.fyi` | `10 smtp.lefthanddev.com` |
| SRV `_imaps`, `_submissions`, `_pop3s`, `_jmap`, `_caldavs`, `_carddavs` | target `smtp.huffpalmer.fyi` | target `smtp.lefthanddev.com` |
| CNAME `autoconfig`, `autodiscover`, `mta-sts` | `smtp.huffpalmer.fyi` | `smtp.lefthanddev.com` |
| TXT `_mta-sts` | `id=10392353069950614847` | new id (policy changed) |
| Stalwart MtaSts `mxHosts` | empty (only the system hostname) | `smtp.lefthanddev.com` and `smtp.huffpalmer.fyi` |
| Traefik `stalwart-router` and its redirect (`/opt/pangolin/config/traefik/dynamic_config.yml`) | `smtp.huffpalmer.fyi`, `mta-sts.mail.huffpalmer.fyi` | also `smtp.lefthanddev.com`, `mta-sts.lefthanddev.com`, `autoconfig.lefthanddev.com`, `autodiscover.lefthanddev.com`; the Let's Encrypt certificate now covers them |

The MTA-STS policy at `https://mta-sts.lefthanddev.com/.well-known/mta-sts.txt` can now actually be fetched (until
now Traefik answered that name with its default certificate). It is still in **testing** mode, so it never blocks mail.

Ports 465 and 993 already presented Stalwart's `*.lefthanddev.com` certificate, so IMAP and submission by the new
name worked without changes.

## Not changed, on purpose

- **The server's own hostname and greeting stay `smtp.huffpalmer.fyi`.** Stalwart's `defaultHostname` builds its JMAP
  URLs, OAuth issuer and autodiscovery, so changing it would sign out webmail and app sessions. The SMTP greeting
  (MtaStageConnect, default connection strategy) also stays, because the server's reverse DNS (PTR) is
  `smtp.huffpalmer.fyi`, and greeting and PTR should match. The MX name does not have to match either.
- **Reverse DNS** is set in the OVHcloud US control panel or API, not from the server. Change it together with the
  greeting if the server should ever greet as smtp.lefthanddev.com.
- Mail apps already set to smtp.huffpalmer.fyi keep working; new ones discover smtp.lefthanddev.com.

## Checked

- The MX, SRV, CNAME and TXT records seen through 1.1.1.1.
- TLS on 443, 465 and 993 for smtp.lefthanddev.com; port 25 STARTTLS on the server.
- A real message to shuff57@lefthanddev.com (sent by the publiSH contact form through Cloudflare) arrived and was
  forwarded on to Gmail, delivered over TLS (server log, 2026-12-06 02:29 UTC).

## Undo

Point the records back to `smtp.huffpalmer.fyi` (the MX, the six SRV targets, and the three CNAMEs), restore the
`_mta-sts` id above, set Stalwart MtaSts `mxHosts` back to `{}` and reload, and restore the Traefik file from
`dynamic_config.yml.bak-smtp-lefthanddev-20261206T021037Z`. Delete the explicit `smtp` A record last.
