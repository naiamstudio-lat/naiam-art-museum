-- Admin-configurable limits + artwork price/purchase link (2026-12-14).
-- Global defaults live in settings; per-artist overrides are nullable
-- (NULL = use the global default). Demo/seed artworks count toward an
-- artist's artwork limit like any other painting in the room.
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT ''
);
INSERT OR IGNORE INTO settings (key, value) VALUES ('max_artworks_per_artist', '30');
INSERT OR IGNORE INTO settings (key, value) VALUES ('max_upload_mb', '8');
ALTER TABLE artists ADD COLUMN max_artworks INTEGER;
ALTER TABLE artists ADD COLUMN max_upload_mb REAL;
ALTER TABLE artworks ADD COLUMN price_amount REAL;
ALTER TABLE artworks ADD COLUMN price_currency TEXT;
ALTER TABLE artworks ADD COLUMN purchase_url TEXT;
