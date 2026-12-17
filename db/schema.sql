-- Naiam Art Museum — D1 schema (database: naiam-art-museum).
-- One room per artist is structural: an artist row IS a room, and every
-- artwork hangs in the room of its artist_id. Admin assigns rooms by
-- setting users.artist_id; the API enforces that artists only touch
-- artworks of their own artist_id.

CREATE TABLE IF NOT EXISTS artists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#2ee6c8',
  wall TEXT NOT NULL DEFAULT '#26262f',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT '',
  max_artworks INTEGER,        -- per-artist override, NULL = global default
  max_upload_mb REAL,          -- per-artist override, NULL = global default
  exhibition_title TEXT,       -- optional, shown on the room title panel
  is_published INTEGER NOT NULL DEFAULT 0, -- 0 = hidden from visitors until admin publishes
  photo_key TEXT,              -- artist profile photo object key (R2/KV), NULL = none
  slug TEXT,                   -- stable direct-link slug: /room/<slug>, assigned once, never edited
  og_hash TEXT                 -- content hash of the stored share-card image (og/<id>/<hash>.jpg in KV/R2)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_artists_slug ON artists(slug);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT ''
);
INSERT OR IGNORE INTO settings (key, value) VALUES ('max_artworks_per_artist', '30');
INSERT OR IGNORE INTO settings (key, value) VALUES ('max_upload_mb', '8');

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL CHECK (role IN ('admin', 'artist')),
  artist_id TEXT REFERENCES artists(id),
  password_hash TEXT NOT NULL,
  disabled_at TEXT,
  created_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS artworks (
  id TEXT PRIMARY KEY,
  artist_id TEXT NOT NULL REFERENCES artists(id),
  title TEXT NOT NULL,
  title_en TEXT,
  author TEXT,
  author_en TEXT,
  year TEXT,                   -- flexible date label: "1889", "c. 1665", "1907-1908"
  technique TEXT,              -- e.g. "Pintura sobre papel" (artist-editable)
  technique_en TEXT,
  location TEXT,
  location_en TEXT,
  description TEXT,
  description_en TEXT,
  width REAL NOT NULL,
  height REAL NOT NULL,
  image_key TEXT,              -- object key in R2 (or Workers KV until R2 is enabled)
  image_url TEXT,              -- external/seed image path when image_key is NULL
  thumb_url TEXT,
  source_url TEXT,
  movement TEXT,
  tour_json TEXT,              -- guided-tour stops, optional
  price_amount REAL,           -- optional sale price set by the artist
  price_currency TEXT,         -- USD/EUR/ARS/ETH/SOL/POL
  purchase_url TEXT,           -- optional https buy link (marketplace etc.)
  is_sold INTEGER NOT NULL DEFAULT 0, -- 1 = sold: card shows VENDIDA/SOLD, buy button hidden
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_artworks_artist ON artworks(artist_id, sort_order);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE NOT NULL,
  email TEXT,
  role TEXT NOT NULL CHECK (role IN ('admin', 'artist')),
  artist_id TEXT REFERENCES artists(id),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  ip TEXT NOT NULL,
  ok INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_attempts ON login_attempts(email, created_at);
