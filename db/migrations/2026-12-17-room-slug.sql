-- Direct room links: https://vanguardiart.com/room/<slug>
-- The slug is derived once from the exhibition title (or artist name),
-- accents stripped, numeric suffix on collision, and never changes
-- afterwards so shared links/QR codes keep working.
--
-- Production applies this automatically: functions/_shared/rooms.ts
-- ensureRoomSlugs() adds the column/index if missing and backfills
-- slugs idempotently on the next catalog/room request after deploy.
-- This file records the same change for fresh databases and manual
-- runs. Backfill itself is done by that code (slugification with
-- accent stripping is not expressible in plain SQL).

ALTER TABLE artists ADD COLUMN slug TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_artists_slug ON artists(slug);
