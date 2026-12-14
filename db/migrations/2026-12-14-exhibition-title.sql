-- Optional exhibition title shown on the central title panel of the
-- artist's room (e.g. "El despertar Ikira"). NULL = artist name only.
ALTER TABLE artists ADD COLUMN exhibition_title TEXT;
