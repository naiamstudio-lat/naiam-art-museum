-- Catalogue card fields + room publication (2026-12-14).
-- Technique is artist-editable free text (e.g. "Pintura sobre papel");
-- technique_en carries the English demo backfill. The existing year
-- column is the flexible date label ("1889", "c. 1665", "1907-1908").
ALTER TABLE artworks ADD COLUMN technique TEXT;
ALTER TABLE artworks ADD COLUMN technique_en TEXT;
-- Rooms are hidden from visitors until the admin publishes them.
-- Existing/demo rooms stay published; new rooms default to hidden.
ALTER TABLE artists ADD COLUMN is_published INTEGER NOT NULL DEFAULT 0;
UPDATE artists SET is_published = 1;
-- Backfill technique for the 35 demo works (only fills gaps).
UPDATE artworks SET technique = 'Óleo sobre tabla de nogal', technique_en = 'Oil on walnut panel' WHERE id = 'dama-con-l-ermellino' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre tabla de álamo', technique_en = 'Oil on poplar panel' WHERE id = 'gioconda' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo y temple sobre tabla', technique_en = 'Oil and tempera on panel' WHERE id = 'annunciazione-leonardo' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'martirio-di-san-matteo' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'cena-in-emmaus' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'vocazione-di-san-matteo' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'giuditta-e-oloferne' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'i-bari' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'amor-vincit-omnia' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'lezione-di-anatomia' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'autoritratto-con-due-cerchi' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'ritorno-del-figliol-prodigo' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'la-lattaia' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'veduta-di-delft' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'ragazza-con-l-orecchino-di-perla' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'tre-maggio-1808' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'famiglia-di-carlo-iv' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre revoco, traspasado a lienzo', technique_en = 'Oil on plaster, transferred to canvas' WHERE id = 'saturno-che-divora-un-figlio' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'impressione-levar-del-sole' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'gare-saint-lazare' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'stagno-delle-ninfee' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'donna-con-il-parasole' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'papaveri' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'mangiatori-di-patate' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'notte-stellata' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'terrazza-del-caffe' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'campo-di-grano-con-corvi' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'girasoli' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'camera-ad-arles' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'danae-klimt' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo y pan de oro sobre lienzo', technique_en = 'Oil and gold leaf on canvas' WHERE id = 'giuditta-i' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo y pan de oro sobre lienzo', technique_en = 'Oil and gold leaf on canvas' WHERE id = 'il-bacio-klimt' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'tre-eta-della-donna' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo, plata y oro sobre lienzo', technique_en = 'Oil, silver and gold on canvas' WHERE id = 'adele-bloch-bauer' AND (technique IS NULL OR technique = '');
UPDATE artworks SET technique = 'Óleo sobre lienzo', technique_en = 'Oil on canvas' WHERE id = 'emilie-floge' AND (technique IS NULL OR technique = '');
