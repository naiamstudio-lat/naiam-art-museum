-- Artist open-call applications (/artist). The API also creates these
-- tables idempotently at runtime (ensureApplicationTables), like the
-- slug/og columns, so production needs no manual migration step.
CREATE TABLE IF NOT EXISTS artist_applications (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE NOT NULL,
  artist_name TEXT NOT NULL,
  real_name TEXT,
  email TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  discipline TEXT NOT NULL DEFAULT '',
  bio TEXT NOT NULL DEFAULT '',
  instagram_url TEXT,
  website_url TEXT,
  portfolio_url TEXT,
  exhibition_title TEXT,
  artwork_count INTEGER,
  message TEXT NOT NULL DEFAULT '',
  locale TEXT NOT NULL DEFAULT 'es',
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','reviewed','accepted','rejected')),
  reserved_bytes INTEGER NOT NULL DEFAULT 0,
  actual_bytes INTEGER NOT NULL DEFAULT 0,
  accepted_artist_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artist_application_works (
  id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES artist_applications(id),
  title TEXT NOT NULL DEFAULT '',
  technique TEXT NOT NULL DEFAULT '',
  year TEXT NOT NULL DEFAULT '',
  image_key TEXT UNIQUE NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_application_works_app ON artist_application_works(application_id, sort_order);
-- Singleton quota counters. Reservations claim a slot + declared bytes
-- with one conditional UPDATE on this row before any upload happens.
CREATE TABLE IF NOT EXISTS artist_application_quota (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  max_applications INTEGER NOT NULL,
  budget_bytes INTEGER NOT NULL,
  used_applications INTEGER NOT NULL DEFAULT 0,
  reserved_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT ''
);
INSERT OR IGNORE INTO artist_application_quota (id, max_applications, budget_bytes) VALUES (1, 40, 268435456);
CREATE TABLE IF NOT EXISTS artist_application_reservations (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE NOT NULL,
  email_hash TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  declared_bytes INTEGER NOT NULL DEFAULT 0,
  file_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','submitting','committed','released','expired')),
  application_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_application_reservations_status ON artist_application_reservations(status, expires_at);
CREATE TABLE IF NOT EXISTS artist_application_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip_hash TEXT NOT NULL,
  email_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_application_attempts ON artist_application_attempts(ip_hash, email_hash, created_at);
