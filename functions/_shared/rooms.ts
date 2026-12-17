/**
 * Direct room links: every artist room has one stable, unique slug so it
 * can be shared as https://vanguardiart.com/room/<slug> (WhatsApp,
 * Telegram, Instagram via the phone share sheet, printed QR, ...).
 *
 * The slug is derived once — from the exhibition title when the room has
 * one ("El despertar Ikira" -> "el-despertar-ikira"), otherwise from the
 * artist name — with accents stripped and a numeric suffix on collision
 * ("sala", "sala-2", ...). Once assigned it NEVER changes, even if the
 * exhibition title or artist name is edited later: links and QR codes
 * already shared must keep working. The only exceptions are values that
 * could never be a valid public slug (missing, malformed, reserved or
 * duplicated by a manual DB edit): those are repaired to a valid unique
 * slug, because keeping them would break or hijack the link.
 *
 * Storage: artists.slug with a real UNIQUE index in D1 (not just a code
 * check). The column is added by an idempotent runtime migration (see
 * ensureRoomSlugs) so a plain git deploy migrates production D1 with no
 * manual step; the same change is recorded in db/schema.sql and
 * db/migrations/2026-12-17-room-slug.sql for fresh databases.
 *
 * Every query here is a static prepared statement with bound
 * parameters; user text (titles/names) is only ever a bound value and
 * is slugified through a strict [a-z0-9-] allowlist before storage.
 */

export interface RoomSlugStatement {
  bind(...values: unknown[]): RoomSlugStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

export interface RoomSlugDb {
  prepare(sql: string): RoomSlugStatement;
}

interface ArtistSlugRow {
  id: string;
  name: string;
  exhibition_title: string | null;
  slug: string | null;
}

/** Slugs that must never be a room slug (routes / well-known paths). */
export const RESERVED_ROOM_SLUGS = new Set([
  'admin', 'api', 'en', 'es', 'panel', 'room', 'rooms', 'catalog',
  'login', 'logout', 'invite', 'health', 'config', 'locale', 'images',
  'assets', 'favicon', 'robots', 'sitemap', 'index', 'home', 'www',
]);

/** URL-safe slug: lowercase, accents stripped, words joined with "-". */
export function slugifyRoom(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
}

/**
 * Strict slug allowlist: lowercase ASCII letters/digits and single
 * hyphens only. Rejects "/", "..", "%", spaces, uppercase and any
 * unicode (including confusables), plus reserved route names.
 */
export function isRoomSlug(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 80 &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) &&
    !RESERVED_ROOM_SLUGS.has(value)
  );
}

/** First free slug for `base`: base, base-2, base-3, ... (never reserved). */
function uniqueSlug(base: string, taken: ReadonlySet<string>): string {
  const root = base || 'room';
  if (!taken.has(root) && !RESERVED_ROOM_SLUGS.has(root)) return root;
  for (let suffix = 2; ; suffix++) {
    const candidate = `${root}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function slugBaseFor(row: Pick<ArtistSlugRow, 'id' | 'name' | 'exhibition_title'>): string {
  return slugifyRoom(row.exhibition_title ?? '') || slugifyRoom(row.name) || slugifyRoom(row.id) || 'room';
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unique constraint/i.test(message);
}

// The column DDL only needs to run once per isolate; the backfill /
// dedupe check below still runs on every call so a room created outside
// the API (or before this shipped) gets its slug on the next request.
let columnReady: Promise<void> | null = null;
let indexReady = false;

function ensureSlugColumn(db: RoomSlugDb): Promise<void> {
  columnReady ??= (async () => {
    const columns = await db.prepare('PRAGMA table_info(artists)').all<{ name: string }>();
    if (!columns.results.some((column) => column.name === 'slug')) {
      try {
        await db.prepare('ALTER TABLE artists ADD COLUMN slug TEXT').run();
      } catch (error) {
        // A concurrent isolate may have added it first; only a still
        // missing column is a real failure.
        const recheck = await db.prepare('PRAGMA table_info(artists)').all<{ name: string }>();
        if (!recheck.results.some((column) => column.name === 'slug')) throw error;
      }
    }
  })().catch((error: unknown) => {
    columnReady = null;
    throw error;
  });
  return columnReady;
}

/**
 * Assign/repair slugs in room order (deterministic collision suffixes):
 * missing, malformed, reserved or duplicated slugs get a valid unique
 * replacement; the first room holding a valid slug keeps it, so no room
 * ever overwrites another's link. Updates are guarded by the previous
 * slug value, and a UNIQUE-index race retries with the next suffix
 * instead of failing the request.
 */
async function backfillRoomSlugs(db: RoomSlugDb): Promise<void> {
  const rows = await db
    .prepare('SELECT id, name, exhibition_title, slug FROM artists ORDER BY sort_order, name, id')
    .all<ArtistSlugRow>();
  const taken = new Set<string>();
  for (const row of rows.results) {
    if (row.slug && isRoomSlug(row.slug) && !taken.has(row.slug)) {
      taken.add(row.slug);
      continue;
    }
    // Base for a repair: keep a readable root (a duplicated/reserved
    // "panel" becomes "panel-2"), otherwise derive from title/name.
    const root =
      row.slug && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.slug) ? row.slug : slugBaseFor(row);
    let slug = uniqueSlug(root, taken);
    for (let attempt = 0; ; attempt++) {
      try {
        await db
          .prepare('UPDATE artists SET slug = ? WHERE id = ? AND slug IS ?')
          .bind(slug, row.id, row.slug)
          .run();
        break;
      } catch (error) {
        if (!isUniqueConstraintError(error) || attempt >= 5) throw error;
        // Another request won this slug first: take the next suffix.
        taken.add(slug);
        slug = uniqueSlug(root, taken);
      }
    }
    taken.add(slug);
  }
}

/**
 * Make sure every artist room has its stable slug and that the UNIQUE
 * index exists. Idempotent: running it on a healthy database writes
 * nothing. The index is created after backfill/dedupe so pre-existing
 * duplicates (only possible via a manual DB edit) are repaired first
 * instead of making index creation fail forever.
 */
export async function ensureRoomSlugs(db: RoomSlugDb): Promise<void> {
  await ensureSlugColumn(db);
  await backfillRoomSlugs(db);
  if (indexReady) return;
  try {
    await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_artists_slug ON artists(slug)').run();
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    await backfillRoomSlugs(db);
    await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_artists_slug ON artists(slug)').run();
  }
  indexReady = true;
}

/**
 * Slug for a room about to be created: derived from its exhibition title
 * (or artist name) and unique across existing rooms. The UNIQUE index is
 * the final guard against a creation race; callers retry with a fresh
 * assignment if the insert loses that race (see POST /api/artists).
 */
export async function assignRoomSlug(
  db: RoomSlugDb,
  exhibitionTitle: string | null,
  name: string,
  fallbackId: string,
): Promise<string> {
  await ensureRoomSlugs(db);
  const rows = await db.prepare('SELECT slug FROM artists WHERE slug IS NOT NULL').all<{ slug: string }>();
  const taken = new Set(rows.results.map((row) => row.slug));
  return uniqueSlug(slugBaseFor({ id: fallbackId, name, exhibition_title: exhibitionTitle }), taken);
}
