-- Initial schema for tg-captcha-worker (Cloudflare D1 / SQLite)

CREATE TABLE IF NOT EXISTS group_config (
  chat_id INTEGER PRIMARY KEY,
  timeout INTEGER NOT NULL DEFAULT 60 CHECK (timeout > 0 AND timeout <= 3600),
  challenge_type TEXT NOT NULL DEFAULT 'recaptcha' CHECK (challenge_type IN ('math', 'recaptcha')),
  failed_action TEXT NOT NULL DEFAULT 'kick' CHECK (failed_action IN ('ban', 'kick')),
  timeout_action TEXT NOT NULL DEFAULT 'kick' CHECK (timeout_action IN ('ban', 'kick')),
  global_blacklist INTEGER NOT NULL DEFAULT 1 CHECK (global_blacklist IN (0, 1)),
  ip_reputation INTEGER NOT NULL DEFAULT 1 CHECK (ip_reputation IN (0, 1)),
  guest_bot_block INTEGER NOT NULL DEFAULT 1 CHECK (guest_bot_block IN (0, 1)),
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS blacklist_user (
  user_id INTEGER PRIMARY KEY,
  last_attempt INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ip_block_rule (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('cidr', 'asn')),
  value TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  last_hit_at INTEGER,
  UNIQUE (kind, value)
);

CREATE INDEX IF NOT EXISTS ix_ip_block_rule_kind_value
  ON ip_block_rule (kind, value);

CREATE TABLE IF NOT EXISTS recaptcha_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  challenge_id TEXT NOT NULL,
  ip_addr TEXT NOT NULL,
  asn INTEGER,
  as_org TEXT,
  location TEXT,
  user_agent TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL CHECK (action IN ('PageVisit', 'Failed', 'Passed', 'Blocked')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (challenge_id, user_id, group_id, ip_addr, action)
);

CREATE INDEX IF NOT EXISTS ix_recaptcha_log_challenge_created
  ON recaptcha_log (challenge_id, created_at DESC);

CREATE INDEX IF NOT EXISTS ix_recaptcha_log_user_created
  ON recaptcha_log (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS ix_recaptcha_log_ip_action_group_user
  ON recaptcha_log (ip_addr, action, group_id, user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS turnstile_index (
  challenge_id TEXT PRIMARY KEY,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_turnstile_index_expires
  ON turnstile_index (expires_at);

CREATE TABLE IF NOT EXISTS global_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
