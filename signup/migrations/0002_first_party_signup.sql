ALTER TABLE signups ADD COLUMN kind TEXT NOT NULL DEFAULT 'branded' CHECK (kind IN ('personal', 'branded'));
ALTER TABLE signups ADD COLUMN source TEXT;
ALTER TABLE signups ADD COLUMN return_path TEXT;
ALTER TABLE signups ADD COLUMN completed_at INTEGER;
CREATE UNIQUE INDEX signup_rauthy_id ON signups(rauthy_id) WHERE rauthy_id IS NOT NULL;
DROP INDEX signup_recovery;
CREATE UNIQUE INDEX signup_recovery ON signups(recovery_email)
  WHERE verified_at IS NOT NULL AND kind = 'branded';
