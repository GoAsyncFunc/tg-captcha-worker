-- Ad-Guard fusion schema (Cloudflare D1 / SQLite)

-- Widen group_config.challenge_type CHECK constraint to support 'channel' and 'choice'
CREATE TABLE IF NOT EXISTS group_config_v2 (
  chat_id INTEGER PRIMARY KEY,
  timeout INTEGER NOT NULL DEFAULT 60 CHECK (timeout > 0 AND timeout <= 3600),
  challenge_type TEXT NOT NULL DEFAULT 'math' CHECK (challenge_type IN ('math', 'recaptcha', 'channel', 'choice')),
  failed_action TEXT NOT NULL DEFAULT 'kick' CHECK (failed_action IN ('ban', 'kick')),
  timeout_action TEXT NOT NULL DEFAULT 'kick' CHECK (timeout_action IN ('ban', 'kick')),
  global_blacklist INTEGER NOT NULL DEFAULT 1 CHECK (global_blacklist IN (0, 1)),
  ip_reputation INTEGER NOT NULL DEFAULT 1 CHECK (ip_reputation IN (0, 1)),
  guest_bot_block INTEGER NOT NULL DEFAULT 1 CHECK (guest_bot_block IN (0, 1)),
  updated_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO group_config_v2 SELECT * FROM group_config;
DROP TABLE group_config;
ALTER TABLE group_config_v2 RENAME TO group_config;

CREATE TABLE IF NOT EXISTS group_registry (
  chat_id INTEGER PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  last_seen INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ad_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'domain', 'photo')),
  value TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'disabled')),
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  reviewed_at INTEGER,
  hits INTEGER NOT NULL DEFAULT 0,
  UNIQUE (kind, value)
);
CREATE INDEX IF NOT EXISTS ix_ad_samples_status ON ad_samples (status, id DESC);

CREATE TABLE IF NOT EXISTS review_cases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  verdict TEXT NOT NULL CHECK (verdict IN ('advertisement', 'normal')),
  text_redacted TEXT NOT NULL,
  compact TEXT NOT NULL,
  source_chat_id INTEGER,
  created_by INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_review_cases_created ON review_cases (created_at DESC);

CREATE TABLE IF NOT EXISTS federation_groups (
  chat_id INTEGER PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS federation_cases (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  source_chat_id INTEGER NOT NULL,
  sample_ids_json TEXT NOT NULL DEFAULT '[]',
  reason TEXT NOT NULL DEFAULT '',
  message_excerpt TEXT NOT NULL DEFAULT '',
  reversed INTEGER NOT NULL DEFAULT 0 CHECK (reversed IN (0, 1)),
  groups_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_federation_cases_user ON federation_cases (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_federation_cases_created ON federation_cases (created_at DESC);

CREATE TABLE IF NOT EXISTS appeals (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  ban_action TEXT NOT NULL DEFAULT '',
  reason_text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  handled_by INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_appeals_status ON appeals (status, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_appeals_user ON appeals (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER NOT NULL,
  operation TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  diff_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'success',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_admin_audit_created ON admin_audit (created_at DESC);

CREATE TABLE IF NOT EXISTS preview_tickets (
  ticket TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS backup_snapshots (
  id TEXT PRIMARY KEY,
  created_by INTEGER,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
