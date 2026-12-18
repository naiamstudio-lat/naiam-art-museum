import { language, type Language } from '../i18n/language';
import type { ArtistRoom } from '../data/artists';
import { isStudioPreview, loadStudioState, previewCatalog } from '../studio/previewState';

/** Una tappa della visita guidata: un dettaglio del quadro su cui la camera si avvicina. */
export interface TourStop {
  /** Centro del dettaglio sull'immagine, da 0 a 1 partendo dall'angolo in alto a sinistra. */
  x: number;
  y: number;
  /** 1 = quadro intero; 2 = due volte più vicino, e così via. */
  zoom: number;
  /** Raggio dell'area evidenziata, in frazione del lato più lungo del quadro. Se manca si ricava dallo zoom. */
  radius?: number;
  /** Testo del sottotitolo in ogni lingua, letto anche ad alta voce. */
  text: Record<Language, string>;
}

/** I testi di un'opera in una lingua. */
export interface ArtworkTexts {
  title: string;
  author?: string;
  /** Museo o luogo in cui è conservata l'opera. */
  location?: string;
  /** Breve presentazione dell'opera, mostrata nella scheda. */
  description?: string;
  /** Technique/medium, e.g. "Oil on canvas" / "Pintura sobre papel". */
  technique?: string;
}

/** Un'opera come arriva da Sanity. */
export interface Artwork {
  id: string;
  /** I testi in ogni lingua del sito: quelli non ancora tradotti restano in italiano. Si leggono con textsOf. */
  texts: Record<Language, ArtworkTexts>;
  /** The artist who owns the room this work hangs in: an id from src/data/artists.ts. */
  artistId: string;
  /** Art-historical movement, kept as catalog metadata. */
  movement?: string;
  /** Come su Sanity, in italiano: «1599 circa». Si mostra con formatYear. */
  year?: string | number;
  /** Indirizzo dell'immagine. Se manca si usa un'immagine simbolica. */
  image?: string;
  /** Miniatura per il menu iniziale, ritagliata al centro. */
  thumb?: string;
  /** Dimensioni reali della tela in metri, cornice esclusa. */
  width: number;
  height: number;
  /** Pagina da cui proviene l'immagine, per esempio su Wikimedia Commons. */
  source?: string;
  /** Optional sale price set by the artist in the admin panel. */
  priceAmount?: number;
  priceCurrency?: string;
  /** Optional https purchase link (OpenSea, Rarible, Foundation, or any shop). */
  purchaseUrl?: string;
  /** Sold: card shows a VENDIDA/SOLD stamp and hides the buy button. */
  isSold?: boolean;
  /** Tappe della visita guidata, nell'ordine in cui vengono presentate. */
  tour?: TourStop[];
}

/** I testi dell'opera nella lingua scelta. */
export function textsOf(artwork: Artwork): ArtworkTexts {
  return artwork.texts[language()];
}

export interface MuseumCatalog {
  artists: ArtistRoom[];
  artworks: Artwork[];
  /** Explicit single-room preview (?preview=<roomId>, signed-in only). */
  preview?: { roomId: string; isPublished: boolean };
}

/**
 * Load the museum catalog (artists/rooms + artworks) from the live
 * Cloudflare backend: GET /api/catalog served by Pages Functions from
 * D1. The default catalog contains PUBLISHED rooms only, whoever is
 * signed in; a hidden room loads only through the explicit signed-in
 * preview (?preview=<roomId> from the panel).
 *
 * There is deliberately NO bundled-seed fallback: if the API fails or
 * nothing is published, the museum shows an honest empty/error state
 * instead of resurrecting demo rooms the admin hid.
 */
export async function loadCatalog(): Promise<MuseumCatalog> {
  // Development preview (nft.vanguardiart.com): the real museum from
  // main, fed by a local catalog. Production D1/KV is never read or
  // written from the preview host.
  if (isStudioPreview()) return previewCatalog(loadStudioState());
  const previewId = new URLSearchParams(window.location.search).get('preview');
  const query = previewId ? `?preview=${encodeURIComponent(previewId)}` : '';
  const response = await fetch(`${import.meta.env.BASE_URL}api/catalog${query}`, {
    headers: { accept: 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
    // Generous: a shared room link is often a cold first visit on a
    // phone, and the 3D scene is compiling shaders on the main thread
    // while this fetch resolves.
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`catalog API ${response.status}`);
  const data = (await response.json()) as {
    artists?: unknown; artworks?: unknown; preview?: unknown; roomId?: unknown; isPublished?: unknown;
  };
  const artists = parseArtists(data.artists);
  const artworks = Array.isArray(data.artworks)
    ? parseArtworks(data.artworks, artists.map((artist) => artist.id))
    : [];
  return {
    artists,
    artworks,
    preview:
      data.preview === true && typeof data.roomId === 'string'
        ? { roomId: data.roomId, isPublished: data.isPublished === true }
        : undefined,
  };
}

/** Artists from the API: one room per artist, same shape as the seed rooms. */
function parseArtists(value: unknown): ArtistRoom[] {
  if (!Array.isArray(value)) return [];
  const artists: ArtistRoom[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue;
    const fields = entry as Record<string, unknown>;
    if (!isText(fields.id) || !isText(fields.name)) continue;
    const bio = isText(fields.bio) ? fields.bio : '';
    artists.push({
      id: fields.id,
      name: { en: fields.name, es: fields.name },
      bio: { en: bio, es: bio },
      color: isText(fields.color) ? fields.color : '#2ee6c8',
      wall: isText(fields.wall) ? fields.wall : '#26262f',
      exhibitionTitle: isText(fields.exhibitionTitle) ? fields.exhibitionTitle : undefined,
      slug: isText(fields.slug) ? fields.slug : undefined,
      photo: isText(fields.photo) && isSafeImageUrl(fields.photo)
        ? /^https:\/\//.test(fields.photo) || fields.photo.startsWith('/')
          ? fields.photo
          : import.meta.env.BASE_URL + fields.photo
        : undefined,
    });
  }
  return artists;
}

function parseArtworks(raw: unknown, artistIds: readonly string[]): Artwork[] {
  const data = withoutNulls(raw);
  if (!Array.isArray(data)) throw new Error('Catalog: expected a list of artworks');

  const artworks: Artwork[] = [];
  const ids = new Set<string>();
  data.forEach((entry: unknown, index) => {
    const problem = findProblem(entry, ids, artistIds);
    if (problem) {
      const id = (entry as { id?: unknown } | null)?.id;
      console.warn(`Catalog, artwork #${index + 1}${typeof id === 'string' ? ` ("${id}")` : ''} skipped: ${problem}`);
      return;
    }
    const artwork = withTexts(entry as CatalogArtwork);
    // Seed image paths are relative to the site base; API paths (/api/images/…)
    // and absolute https URLs are used as-is. Any other scheme
    // (javascript:, data:, protocol-relative //host) is dropped.
    if (artwork.image && !isSafeImageUrl(artwork.image)) artwork.image = undefined;
    if (artwork.thumb && !isSafeImageUrl(artwork.thumb)) artwork.thumb = undefined;
    if (artwork.image && !/^https:\/\//.test(artwork.image) && !artwork.image.startsWith('/')) artwork.image = import.meta.env.BASE_URL + artwork.image;
    if (artwork.thumb && !/^https:\/\//.test(artwork.thumb) && !artwork.thumb.startsWith('/')) artwork.thumb = import.meta.env.BASE_URL + artwork.thumb;
    ids.add(artwork.id);
    artworks.push(artwork);
  });
  return artworks;
}

/** Un'opera come la restituisce la query: i testi in inglese sono campi a parte, con il suffisso En. */
type CatalogArtwork = Omit<Artwork, 'texts' | 'tour'> &
  ArtworkTexts & {
    titleEn?: string;
    authorEn?: string;
    techniqueEn?: string;
    locationEn?: string;
    descriptionEn?: string;
    tour?: unknown;
  };

/** Raccoglie i testi per lingua, e tiene solo le tappe valide della visita guidata. */
function withTexts(entry: CatalogArtwork): Artwork {
  const { title, titleEn, author, authorEn, location, locationEn, description, descriptionEn, technique, techniqueEn, tour, ...rest } = entry;
  const artwork: Artwork = {
    ...rest,
    texts: {
      // User content is not translated: Spanish shows the original
      // fields, English uses the *En fields when the artist provided them.
      es: { title, author, location, description, technique },
      en: {
        title: orOriginal(titleEn, title)!,
        author: orOriginal(authorEn, author),
        location: orOriginal(locationEn, location),
        description: orOriginal(descriptionEn, description),
        technique: orOriginal(techniqueEn, technique),
      },
    },
  };
  if (tour !== undefined) artwork.tour = validTourStops(artwork.id, tour);
  return artwork;
}

/** Sanity restituisce null per i campi lasciati vuoti: qui diventano campi assenti. */
function withoutNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, field]) => field !== null)
      .map(([key, field]) => [key, withoutNulls(field)]),
  );
}

function findProblem(entry: unknown, usedIds: ReadonlySet<string>, artistIds: readonly string[]): string | null {
  if (typeof entry !== 'object' || entry === null) return 'non è un oggetto';
  const fields = entry as Record<string, unknown>;

  if (!isText(fields.id)) return 'manca "id"';
  if (usedIds.has(fields.id)) return `l'id "${fields.id}" è già usato da un'altra opera`;
  if (!isText(fields.title)) return 'manca "title"';
  if (!isPositive(fields.width) || !isPositive(fields.height)) return '"width" e "height" devono essere numeri positivi (metri)';
  if (!isText(fields.artistId)) return 'missing "artistId"';
  if (!artistIds.includes(fields.artistId)) return `artist "${fields.artistId}" is not in src/data/artists.ts`;
  for (const key of ['titleEn', 'author', 'authorEn', 'location', 'locationEn', 'description', 'descriptionEn', 'technique', 'techniqueEn', 'image', 'thumb', 'source', 'movement', 'priceCurrency', 'purchaseUrl']) {
    if (fields[key] !== undefined && typeof fields[key] !== 'string') return `"${key}" deve essere un testo`;
  }
  if (fields.year !== undefined && !isText(fields.year) && typeof fields.year !== 'number') return '"year" deve essere un testo o un numero';
  if (fields.priceAmount !== undefined && (typeof fields.priceAmount !== 'number' || fields.priceAmount < 0)) return '"priceAmount" must be a number of 0 or more';
  if (fields.purchaseUrl !== undefined && !(fields.purchaseUrl as string).startsWith('https://')) return '"purchaseUrl" must be an https URL';
  if (fields.isSold !== undefined && typeof fields.isSold !== 'boolean') return '"isSold" must be a boolean';
  return null;
}

/** Tiene solo le tappe valide: una tappa sbagliata non cancella il resto della visita. Il testo inglese che manca resta in italiano. */
function validTourStops(id: string, stops: unknown): TourStop[] {
  if (!Array.isArray(stops)) {
    console.warn(`Catalog, "${id}": "tour" deve essere una lista di tappe, visita ignorata`);
    return [];
  }
  return stops.flatMap((stop: unknown, index) => {
    const problem = findStopProblem(stop);
    if (problem) {
      console.warn(`Catalog, "${id}", tappa n. ${index + 1} ignorata: ${problem}`);
      return [];
    }
    const { text, textEn, ...rest } = stop as Omit<TourStop, 'text'> & { text: string; textEn?: string };
    return [{ ...rest, text: { es: text, en: orOriginal(textEn, text)! } }];
  });
}

/** Il testo inglese, o quello italiano se la traduzione manca o è vuota. */
function orOriginal(english: string | undefined, original: string | undefined): string | undefined {
  return isText(english) ? english : original;
}

function findStopProblem(stop: unknown): string | null {
  if (typeof stop !== 'object' || stop === null) return 'non è un oggetto';
  const fields = stop as Record<string, unknown>;
  const isFraction = (value: unknown) => typeof value === 'number' && value >= 0 && value <= 1;
  if (!isFraction(fields.x) || !isFraction(fields.y)) return '"x" e "y" devono essere numeri tra 0 e 1';
  if (typeof fields.zoom !== 'number' || fields.zoom < 1) return '"zoom" deve essere un numero da 1 in su';
  if (fields.radius !== undefined && !isPositive(fields.radius)) return '"radius" deve essere un numero positivo';
  if (!isText(fields.text)) return 'manca "text"';
  if (fields.textEn !== undefined && typeof fields.textEn !== 'string') return '"textEn" deve essere un testo';
  return null;
}

/** https, site-relative (/...) or plain relative path; nothing else. */
function isSafeImageUrl(value: string): boolean {
  if (value.startsWith('//')) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return /^https:\/\//i.test(value);
  return true;
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isPositive(value: unknown): value is number {
  return typeof value === 'number' && value > 0;
}
