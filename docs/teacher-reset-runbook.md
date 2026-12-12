# Teacher-started student password reset: operator runbook

What it is: a teacher in bookSHelf presses **Reset password** for a student in their class and gets a one-time code (10 characters, works once, 60 minutes).
The student types it at `lefthanddev.com/signup/reset` and chooses a new password. Nothing is mailed. The teacher never sees the student's email address.
Code: `signup/teacher-reset.js` (Worker), `ops/activation-relay/relay.py` (relay), bookSHelf `functions/_lib/teacher_reset.js` and the roster button.

## Things that live OUTSIDE this repo and must be true (or codes break)
1. **Rauthy `[lifetimes] magic_link_pwd_reset = '70m'`** in the live `/opt/rauthy/config.toml` (note the unit string; a bare number does nothing). Rauthy's default is 30
   minutes. The repo holds no Rauthy config, so if Rauthy is ever rebuilt from defaults, teacher codes die after 30 minutes instead of 60 and a student sees "The reset is
   not ready". The Worker's code lasts 60 minutes and the relay keeps the reset token 70 minutes, so keep these three numbers in order: code (60) < Rauthy link (70) = relay token (70).
2. **The activation relay is the 2026-12-12 version** (receipt kinds, one pending row per address, reset tokens kept 70 minutes). It upgrades its own database on first start.
3. **D1 `lhd-signups` has migration 0006** (tables `teacher_resets`, `teacher_reset_misses`).
4. **A shared key `TEACHER_RESET_KEY`** (32+ characters) is a secret in BOTH the signup Worker and the bookSHelf Pages project. Rotating it: set the new value in both,
   then every existing unused code stops working (the code hash is an HMAC under the key). Never print or commit it.
5. **Switches:** the Worker needs `LHD_STUDENT_SIGNUP=1` and `LHD_TEACHER_RESET=1`; bookSHelf needs `STUDENT_TUTOR=1` and the key. With either missing the routes answer 404.
6. **The relay's mail listener has no login** (port 1025 on the `lhd-activation-private` network). Only Rauthy may be attached to that network, or anything on it could send as
   `auth@lefthanddev.com`.

## Keeping a student account OFF on purpose
Switching a student account off in Rauthy is not enough on its own: a reset that was already in progress, or a pending repair (up to 24 hours), can switch it back on.
**Also add a Rauthy group to the account.** The Worker refuses any account that has a role or a group on every path, including a pending repair.

## What it records
`teacher_resets` keeps, for 400 days, the teacher's account id, the student's LeftHandDev id and the time of each request, and a keyed hash of the code. It never holds the
code, an email address or a password. `teacher_reset_misses` counts wrong codes per day (an alarm is logged at 1000, nobody is blocked by it).

## Turning it off
- Only the reset: remove `LHD_TEACHER_RESET` from the Worker's vars and deploy. The roster button then answers an error and codes stop working.
- Stop new codes everywhere: remove `TEACHER_RESET_KEY` from bookSHelf (button hidden, routes 404).
- Rolling back the relay: copy the backup `relay.py` and database back (see the inventory log); the old relay also runs on the new schema.
- Dropping the tables: `DROP TABLE teacher_resets; DROP TABLE teacher_reset_misses; DELETE FROM d1_migrations WHERE name='0006_teacher_reset.sql';`

## Known behaviours (not bugs)
- A student's own "Forgot password", or a second teacher code, makes an earlier pending code fail (Rauthy keeps only the newest reset link). The page tells them to ask for a new code.
- A teacher reset never proves the student's mailbox: an unconfirmed account stays unconfirmed.
- Rauthy's session delete is best effort; the student's bookSHelf sessions are always deleted.
