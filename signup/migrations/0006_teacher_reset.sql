-- Teacher-started student password reset (LHD_TEACHER_RESET). Apply before turning the switch on; nothing else reads these tables.
-- teacher_resets: one row per code a teacher asked for. It is also the audit trail (who, for which student, when). It never holds the code
--   itself and never an email address or a password.
--   id:         the reset id, also the activation relay reservation id (a UUID).
--   code_hash:  HMAC-SHA256, keyed with TEACHER_RESET_KEY, of the normalised code.
--   used_at:    set when the code is spent, replaced by a newer one, or the request failed. A row with used_at set never works again.
--   repair_at:  set while a new password was just saved but the account may still be switched off; cleared once it is turned back on.
-- teacher_reset_misses: wrong codes typed per day (all visitors). Only counted, to log an alarm; never used to block anyone.
-- Both tables are pruned by the Worker: resets after 400 days, miss counters after 30.
CREATE TABLE teacher_resets (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  rauthy_id TEXT NOT NULL,
  teacher TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  repair_at INTEGER
);
CREATE INDEX teacher_resets_student ON teacher_resets(rauthy_id, created_at);
CREATE INDEX teacher_resets_teacher ON teacher_resets(teacher, created_at);
CREATE TABLE teacher_reset_misses (
  day INTEGER PRIMARY KEY,
  n INTEGER NOT NULL
);
