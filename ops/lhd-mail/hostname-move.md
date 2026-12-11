# Mail server name on lefthanddev.com (done 2026-12-06)

lefthanddev.com's mail now goes to **smtp.lefthanddev.com**. The old name **smtp.huffpalmer.fyi** points at the same
server, so mail apps already set up with it keep working. New apps discover smtp.lefthanddev.com.

## What changed (public DNS)

- MX for `lefthanddev.com` is `10 smtp.lefthanddev.com`.
- The mail SRV records (`_imaps`, `_submissions`, `_pop3s`, `_jmap`, `_caldavs`, `_carddavs`) and the
  `autoconfig`, `autodiscover` and `mta-sts` names now point at smtp.lefthanddev.com.
- The MTA-STS policy at `https://mta-sts.lefthanddev.com/.well-known/mta-sts.txt` can be fetched. It's in
  **testing** mode, so it never blocks mail.

The server now also greets as smtp.lefthanddev.com, which matches its reverse DNS. The old name smtp.huffpalmer.fyi is being retired; switch any mail app still set to it.

The full change record (server settings, proxy routes, checks and undo steps) is kept in the private ops notes, not in
this public repo.
