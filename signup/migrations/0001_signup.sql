CREATE TABLE signups (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    recovery_email TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    verified_at INTEGER,
    lease TEXT,
    lease_until INTEGER,
    alias_id TEXT,
    rauthy_id TEXT
);
CREATE INDEX signups_expiration ON signups(expires_at) WHERE verified_at IS NULL;
CREATE UNIQUE INDEX signup_address ON signups(name) WHERE verified_at IS NOT NULL;
CREATE UNIQUE INDEX signup_recovery ON signups(recovery_email) WHERE verified_at IS NOT NULL;
