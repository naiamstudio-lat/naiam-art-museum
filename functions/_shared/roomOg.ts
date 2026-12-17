/**
 * Per-room Open Graph image: the share card of /room/<slug> shows the
 * room's own artworks and exhibition name in the same dark-gallery
 * composition as the museum's generic og-image-v2.jpg.
 *
 * Where the image is rendered: in the artist/admin browser, on a
 * <canvas> in the panel (src/panel/roomOg.ts), whenever the panel sees
 * a published room whose stored OG hash no longer matches the room's
 * current content (artwork added/removed/replaced, exhibition title or
 * artist name edited, room just published). The panel uploads the
 * rendered 1200x630 JPEG to POST /api/artists/<id>/og; the API stores
 * it in KV/R2 under og/<artistId>/<hash>.jpg and records the hash in
 * artists.og_hash. The room function then serves that object at
 * /room/<slug>/og.jpg?v=<hash>.
 *
 * Why not render in the Worker: the account is on the Workers/Pages
 * free tier (10 ms CPU per invocation), and decoding WebP/JPEG artwork
 * uploads plus rasterizing a 1200x630 composition in wasm needs orders
 * of magnitude more CPU than that, on top of a multi-MB wasm bundle.
 * The panel browser already has the fonts, the same-origin artwork
 * images and a canvas, so generation there is free, exact and
 * automatic — no manual step for the artist. If no fresh image exists
 * yet (room published outside the panel, generation failed), the room
 * function falls back to the generic museum card instead of erroring
 * or serving a stale room image.
 *
 * The content hash below is the contract between the three sides:
 * the room HTML puts it in og:image as ?v=<hash> so WhatsApp/Telegram
 * fetch a fresh card after a change, the panel compares it with
 * artists.og_hash to decide whether to regenerate, and the upload
 * endpoint recomputes it server-side and rejects stale uploads.
 * Bump OG_VERSION when the composition itself changes: every room's
 * hash changes and panels regenerate on next open.
 *
 * Artwork selection: the first three works (room order) whose image is
 * same-origin — an uploaded image_key (KV/R2) or a site-relative
 * image_url (seed/demo assets). External https image_urls are skipped
 * for the OG: the panel canvas would be tainted by a cross-origin
 * image without CORS, and the server never fetches arbitrary URLs
 * (SSRF). A room whose works are all external gets the no-frames
 * composition with its title and artist.
 *
 * Every query is a static prepared statement with bound parameters;
 * titles/names are only ever bound values and are drawn as canvas
 * text / escaped meta attributes, never interpolated into HTML or SQL.
 */

import type { RoomSlugDb } from './rooms';

export const OG_VERSION = 'og1';
export const OG_WIDTH = 1200;
export const OG_HEIGHT = 630;

export interface OgRoomRow {
  id: string;
  name: string;
  exhibition_title: string | null;
  slug: string | null;
  og_hash: string | null;
}

export interface OgWorkRow {
  id: string;
  image_key: string | null;
  image_url: string | null;
  updated_at: string | null;
}

/** Same-origin image path for a work, or null when it cannot be drawn. */
export function ogWorkImagePath(work: Pick<OgWorkRow, 'image_key' | 'image_url'>): string | null {
  if (work.image_key) return `/api/images/${work.image_key}`;
  const url = work.image_url ?? '';
  // Site-relative only: "/artworks/x.webp" yes, "//evil.example/x" no.
  if (url.startsWith('/') && !url.startsWith('//')) return url;
  return null;
}

/** First three OG-usable works of a room, in room order. */
export async function selectOgWorks(db: RoomSlugDb, artistId: string): Promise<OgWorkRow[]> {
  const rows = await db
    .prepare(
      `SELECT id, image_key, image_url, updated_at FROM artworks
        WHERE artist_id = ?
          AND (image_key IS NOT NULL
               OR (image_url LIKE '/%' AND image_url NOT LIKE '//%'))
        ORDER BY sort_order, title, id
        LIMIT 3`,
    )
    .bind(artistId)
    .all<OgWorkRow>();
  return rows.results;
}

/**
 * Content hash of everything the OG image shows: composition version,
 * artist name, exhibition title and the selected works (identity,
 * image location and last edit). Any visible change changes the hash.
 */
export async function computeOgHash(
  room: Pick<OgRoomRow, 'name' | 'exhibition_title'>,
  works: readonly OgWorkRow[],
): Promise<string> {
  const payload = JSON.stringify([
    OG_VERSION,
    room.name,
    room.exhibition_title ?? '',
    works.map((work) => [work.id, work.image_key ?? work.image_url ?? '', work.updated_at ?? '']),
  ]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 16);
}

/** Current OG hash for a room, straight from the database. */
export async function currentOgHash(
  db: RoomSlugDb,
  room: Pick<OgRoomRow, 'id' | 'name' | 'exhibition_title'>,
): Promise<string> {
  return computeOgHash(room, await selectOgWorks(db, room.id));
}

/** Storage key of a room's rendered OG image for one content hash. */
export function ogImageKey(artistId: string, hash: string): string {
  return `og/${artistId}/${hash}.jpg`;
}

let columnReady: Promise<void> | null = null;

/**
 * Idempotent runtime migration for artists.og_hash, same pattern as
 * the room slug column: a plain git deploy migrates production D1
 * with no manual step. Also recorded in db/schema.sql and
 * db/migrations/2026-12-17-room-og.sql for fresh databases.
 */
export function ensureOgColumn(db: RoomSlugDb): Promise<void> {
  columnReady ??= (async () => {
    const columns = await db.prepare('PRAGMA table_info(artists)').all<{ name: string }>();
    if (!columns.results.some((column) => column.name === 'og_hash')) {
      try {
        await db.prepare('ALTER TABLE artists ADD COLUMN og_hash TEXT').run();
      } catch (error) {
        // A concurrent isolate may have added it first; only a still
        // missing column is a real failure.
        const recheck = await db.prepare('PRAGMA table_info(artists)').all<{ name: string }>();
        if (!recheck.results.some((column) => column.name === 'og_hash')) throw error;
      }
    }
  })().catch((error: unknown) => {
    columnReady = null;
    throw error;
  });
  return columnReady;
}
