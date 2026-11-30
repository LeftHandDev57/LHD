CREATE TABLE signup_invites (
    email TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    sent_at INTEGER NOT NULL
);
