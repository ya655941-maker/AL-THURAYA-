-- AL-THURAYA Turso/libSQL schema baseline.
-- SQLite-compatible translation of the existing PostgreSQL schema.
-- Apply only to a NEW/empty Turso database. This does not copy production data.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  phone TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT 'مرحباً! أستخدم تطبيق الثريا',
  avatar_url TEXT DEFAULT '',
  role TEXT NOT NULL DEFAULT 'user',
  is_banned INTEGER NOT NULL DEFAULT 0,
  two_fa_enabled INTEGER NOT NULL DEFAULT 0,
  pin_hash TEXT,
  pin_failed_attempts INTEGER NOT NULL DEFAULT 0,
  pin_locked_until INTEGER DEFAULT 0,
  pin_last_verified_at INTEGER DEFAULT 0,
  recovery_email TEXT,
  recovery_email_verified INTEGER NOT NULL DEFAULT 0,
  public_key_jwk TEXT,
  privacy_avatar TEXT NOT NULL DEFAULT 'everyone',
  privacy_status TEXT NOT NULL DEFAULT 'everyone',
  privacy_last_seen TEXT NOT NULL DEFAULT 'everyone',
  privacy_groups TEXT NOT NULL DEFAULT 'everyone',
  notif_messages INTEGER NOT NULL DEFAULT 1,
  notif_calls INTEGER NOT NULL DEFAULT 1,
  notif_statuses INTEGER NOT NULL DEFAULT 1,
  language TEXT NOT NULL DEFAULT 'ar',
  theme TEXT NOT NULL DEFAULT 'dark',
  last_seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  totp_secret_enc TEXT,
  totp_pending_enc TEXT,
  google_uid TEXT,
  google_email TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_uid ON users(google_uid) WHERE google_uid IS NOT NULL;

CREATE TABLE IF NOT EXISTS otp_challenges (
  id TEXT PRIMARY KEY, phone TEXT NOT NULL, target_user_id TEXT, purpose TEXT NOT NULL,
  code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  resend_after INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL,
  channel TEXT NOT NULL DEFAULT 'sms'
);
CREATE TABLE IF NOT EXISTS email_challenges (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  consumed_at INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL, device_name TEXT NOT NULL, device_os TEXT NOT NULL,
  ip_address TEXT NOT NULL DEFAULT '', is_verified_2fa INTEGER NOT NULL DEFAULT 0,
  last_active_at INTEGER NOT NULL, revoked_at INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
  avatar_url TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_members (
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member', is_pinned INTEGER NOT NULL DEFAULT 0,
  is_archived INTEGER NOT NULL DEFAULT 0, muted_until INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL, PRIMARY KEY (chat_id, user_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, reply_to_id TEXT,
  forwarded_from_id TEXT, type TEXT NOT NULL DEFAULT 'text', content TEXT NOT NULL DEFAULT '',
  is_encrypted INTEGER NOT NULL DEFAULT 0, media_url TEXT NOT NULL DEFAULT '',
  media_name TEXT NOT NULL DEFAULT '', media_size INTEGER NOT NULL DEFAULT 0,
  media_mime TEXT NOT NULL DEFAULT '', lat REAL, lng REAL,
  location_label TEXT NOT NULL DEFAULT '', is_edited INTEGER NOT NULL DEFAULT 0,
  deleted_for_all INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, edited_at INTEGER
);
CREATE TABLE IF NOT EXISTS message_receipts (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  delivered_at INTEGER, read_at INTEGER, PRIMARY KEY (message_id, user_id)
);
CREATE TABLE IF NOT EXISTS message_hidden_for (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, user_id)
);
CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY, caller_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  callee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, chat_id TEXT,
  call_type TEXT NOT NULL, status TEXT NOT NULL, started_at INTEGER NOT NULL,
  ended_at INTEGER, duration_sec INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS statuses (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', media_url TEXT NOT NULL DEFAULT '',
  bg_color TEXT NOT NULL DEFAULT '#0D5C54', privacy TEXT NOT NULL DEFAULT 'everyone',
  allowed_ids_json TEXT NOT NULL DEFAULT '[]', expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS status_views (
  status_id TEXT NOT NULL REFERENCES statuses(id) ON DELETE CASCADE,
  viewer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  viewed_at INTEGER NOT NULL, PRIMARY KEY (status_id, viewer_id)
);
CREATE TABLE IF NOT EXISTS blocks (
  blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL, PRIMARY KEY (blocker_id, blocked_id)
);
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY, reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reported_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, message_id TEXT,
  reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', admin_note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY, user_id TEXT, event TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS server_metrics (
  id TEXT PRIMARY KEY, route TEXT NOT NULL, method TEXT NOT NULL,
  status_code INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
  error_message TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_otp_phone_created ON otp_challenges(phone, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_challenges_user ON email_challenges(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_members_user ON chat_members(user_id, joined_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_chat_created ON messages(chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_statuses_user_expiry ON statuses(user_id, expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_status_views_status ON status_views(status_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
