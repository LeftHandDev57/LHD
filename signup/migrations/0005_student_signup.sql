-- Student sign-up mode (LHD_STUDENT_SIGNUP). Apply before turning the mode on; the ordinary flow does not read these columns.
-- student:      1 marks a row created by the student path (account made at once, password set before any mail).
-- confirm_hash: SHA-256 of the "confirm your recovery email" code (the plain code is only in the mail).
-- confirmed_at: when that link was used, or when the owner reclaimed the account through "Forgot password".
-- repair_at:    set while a password was just saved but the email may still read as verified; cleared once it is put back.
ALTER TABLE signups ADD COLUMN student INTEGER NOT NULL DEFAULT 0 CHECK (student IN (0, 1));
ALTER TABLE signups ADD COLUMN confirm_hash TEXT;
ALTER TABLE signups ADD COLUMN confirmed_at INTEGER;
ALTER TABLE signups ADD COLUMN repair_at INTEGER;
CREATE UNIQUE INDEX signup_confirm_hash ON signups(confirm_hash) WHERE confirm_hash IS NOT NULL;
