-- Artwork sold status (2026-12-14).
-- Artist/admin toggles it in the panel; the catalogue card shows a
-- VENDIDA / SOLD stamp beside the price (or alone when no price is set)
-- and hides the purchase button so visitors cannot buy a sold work.
ALTER TABLE artworks ADD COLUMN is_sold INTEGER NOT NULL DEFAULT 0;
