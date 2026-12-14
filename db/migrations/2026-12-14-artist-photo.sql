-- Artist profile photo (2026-12-14).
-- Shown on the room's central sign next to the artist name (first name /
-- last name on two lines, photo at the right of that column) and as a
-- thumbnail in the artist directory and panel. Stored like artwork
-- images (R2 when bound, otherwise Workers KV) under artists/<id>/.
-- NULL = no photo yet; the sign then shows the name alone, centered.
ALTER TABLE artists ADD COLUMN photo_key TEXT;
