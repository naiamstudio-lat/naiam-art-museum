/**
 * Direct room link: https://vanguardiart.com/room/<slug>
 *
 * Serves the museum app with the visitor spawning inside that artist's
 * room, plus server-side Open Graph / Twitter meta naming the exhibition
 * and artist, so the share card in WhatsApp/Telegram shows the room —
 * crawlers do not run the museum JS, so this cannot be client-only.
 *
 * The card image is per room too: og:image points at
 * /room/<slug>/og.jpg?v=<content-hash>, a 1200x630 JPEG in the same
 * dark-gallery composition as the museum's generic card but with the
 * room's own artworks and exhibition name. The image is rendered by
 * the panel browser whenever the room content changes and stored in
 * KV/R2 (see functions/_shared/roomOg.ts for why not in the Worker);
 * this function only serves the stored object. The ?v= hash changes
 * with the content, so messaging apps fetch a fresh card instead of
 * keeping the old one cached. When no fresh image exists yet, the
 * generic museum card is served — never an error, never a stale room.
 *
 * Publication gate: only a PUBLISHED room gets personalized meta or
 * its OG image. A hidden, unknown or malformed slug serves the plain
 * museum with the generic card and noindex, and the app shows a "room
 * not available" notice — nothing about a hidden room (title, artist,
 * works) leaks, including through the og.jpg endpoint. The signed-in
 * panel preview (?preview=<roomId>) is unchanged.
 *
 * The museum build uses relative asset paths ("./assets/..."), so a
 * <base href="/"> is injected: every relative URL (assets, /api/catalog,
 * panel link, logos) then resolves from the site root instead of /room/.
 */

import { ensureRoomSlugs, isRoomSlug, type RoomSlugDb } from '../_shared/rooms';
import { currentOgHash, ensureOgColumn, ogImageKey, type OgRoomRow } from '../_shared/roomOg';

interface KVNamespace {
  get(key: string, type: 'arrayBuffer'): Promise<ArrayBuffer | null>;
}
interface R2Bucket {
  get(key: string): Promise<{ body: ReadableStream } | null>;
}
interface Env {
  DB: RoomSlugDb;
  IMAGES_KV?: KVNamespace;
  IMAGES?: R2Bucket;
  ASSETS?: { fetch(request: Request): Promise<Response> };
}

interface Context {
  request: Request;
  env: Env;
  params: { path?: string | string[] };
}

const SITE = 'https://vanguardiart.com';
const GENERIC_IMAGE = `${SITE}/og-image-v2.jpg`;

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Replace the content="" of one meta/link tag in the static index HTML. */
function setMeta(html: string, selector: RegExp, value: string): string {
  return html.replace(selector, (tag) =>
    tag.replace(/content="[^"]*"/, `content="${escapeAttr(value)}"`),
  );
}

function roomMeta(
  room: OgRoomRow,
  language: 'es' | 'en',
): { title: string; description: string; imageAlt: string } {
  const exhibition = room.exhibition_title?.trim();
  const title = exhibition
    ? `${exhibition} — ${room.name} · Vanguardiart`
    : `${room.name} · Vanguardiart`;
  const description =
    language === 'en'
      ? exhibition
        ? `Step straight into “${exhibition}”, ${room.name}'s room in Vanguardiart, the 3D virtual art museum by Naiam Studio.`
        : `Step straight into ${room.name}'s room in Vanguardiart, the 3D virtual art museum by Naiam Studio.`
      : exhibition
        ? `Entrá directo a «${exhibition}», la sala de ${room.name} en Vanguardiart, el museo de arte virtual 3D de Naiam Studio.`
        : `Entrá directo a la sala de ${room.name} en Vanguardiart, el museo de arte virtual 3D de Naiam Studio.`;
  const imageAlt =
    language === 'en'
      ? exhibition
        ? `Framed artworks under spotlights in ${room.name}'s dark Vanguardiart gallery room, “${exhibition}”`
        : `Framed artworks under spotlights in ${room.name}'s dark Vanguardiart gallery room`
      : exhibition
        ? `Obras enmarcadas bajo focos en la sala oscura de ${room.name} en Vanguardiart, «${exhibition}»`
        : `Obras enmarcadas bajo focos en la sala oscura de ${room.name} en Vanguardiart`;
  return { title, description, imageAlt };
}

async function publishedRoom(env: Env, slug: string): Promise<OgRoomRow | null> {
  if (!isRoomSlug(slug)) return null;
  await ensureRoomSlugs(env.DB);
  await ensureOgColumn(env.DB);
  // Published only: a hidden room is indistinguishable from an unknown
  // slug here, by design.
  return env.DB.prepare(
    'SELECT id, name, exhibition_title, slug, og_hash FROM artists WHERE slug = ? AND is_published = 1',
  )
    .bind(slug)
    .first<OgRoomRow>();
}

/** Stored OG JPEG for a room+hash, from R2 when bound, else KV. */
async function storedOgImage(env: Env, artistId: string, hash: string): Promise<ArrayBuffer | ReadableStream | null> {
  const key = ogImageKey(artistId, hash);
  if (env.IMAGES) {
    const object = await env.IMAGES.get(key).catch(() => null);
    if (object) return object.body;
  }
  if (env.IMAGES_KV) {
    return env.IMAGES_KV.get(key, 'arrayBuffer').catch(() => null);
  }
  return null;
}

/**
 * GET /room/<slug>/og.jpg — the room's share-card image.
 * Published room with a fresh stored image: that JPEG, immutable when
 * the ?v= hash matches the current content. Anything else (hidden,
 * unknown, not generated yet, storage error): the generic museum card
 * with a short cache, so a later generation is picked up quickly and
 * nothing about a hidden room ever leaks through this endpoint.
 */
async function ogImageResponse(context: Context, slug: string): Promise<Response> {
  const { request, env } = context;
  const url = new URL(request.url);
  const generic = async (): Promise<Response> => {
    const asset = env.ASSETS
      ? await env.ASSETS.fetch(new Request(new URL('/og-image-v2.jpg', url.origin)))
      : await fetch(new URL('/og-image-v2.jpg', url.origin));
    if (!asset.ok) return asset;
    return new Response(request.method === 'HEAD' ? null : asset.body, {
      status: 200,
      headers: {
        'content-type': 'image/jpeg',
        'cache-control': 'public, max-age=300',
      },
    });
  };

  let room: OgRoomRow | null = null;
  try {
    room = await publishedRoom(env, slug);
  } catch (error) {
    console.error('room og lookup failed:', error);
  }
  if (!room) return generic();

  try {
    const hash = await currentOgHash(env.DB, room);
    // Only the image rendered for the CURRENT content is served; a
    // stored image from older content (og_hash behind) is stale and
    // the generic card is more honest until the panel regenerates.
    if (room.og_hash !== hash) return generic();
    const image = await storedOgImage(env, room.id, hash);
    if (!image) return generic();
    const versioned = url.searchParams.get('v') === hash;
    return new Response(request.method === 'HEAD' ? null : image, {
      status: 200,
      headers: {
        'content-type': 'image/jpeg',
        'cache-control': versioned
          ? 'public, max-age=31536000, immutable'
          : 'public, max-age=300',
      },
    });
  } catch (error) {
    console.error('room og image failed:', error);
    return generic();
  }
}

export async function onRequest(context: Context): Promise<Response> {
  const { request, env } = context;
  const url = new URL(request.url);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }

  const segments = (Array.isArray(context.params.path)
    ? context.params.path
    : context.params.path
      ? [context.params.path]
      : []
  ).filter(Boolean);
  if (segments.length === 0) {
    return Response.redirect(`${url.origin}/${url.search}`, 302);
  }
  // Share-card image: /room/<slug>/og.jpg (slug case canonicalized too).
  if (segments.length === 2 && segments[1] === 'og.jpg') {
    return ogImageResponse(context, segments[0].toLowerCase());
  }
  const requested = segments.join('/');
  // Canonical form: lowercase slug, no trailing slash, single segment.
  if (segments.length === 1 && isRoomSlug(segments[0].toLowerCase()) && url.pathname !== `/room/${segments[0].toLowerCase()}`) {
    return Response.redirect(`${url.origin}/room/${segments[0].toLowerCase()}${url.search}`, 301);
  }

  const language = url.searchParams.get('lang') === 'en' ? 'en' : 'es';
  let room: OgRoomRow | null = null;
  let ogHash: string | null = null;
  try {
    room = segments.length === 1 ? await publishedRoom(env, segments[0]) : null;
    if (room) ogHash = await currentOgHash(env.DB, room);
  } catch (error) {
    // Fail open for the visitor (plain museum, generic card) rather than
    // erroring the shared link; nothing hidden can leak on this path.
    console.error('room link lookup failed:', error);
    room = null;
    ogHash = null;
  }

  const indexRequest = new Request(new URL('/index.html', url.origin), { headers: request.headers });
  const index = env.ASSETS
    ? await env.ASSETS.fetch(indexRequest)
    : await fetch(new URL('/', url.origin));
  if (!index.ok) return index;
  let html = await index.text();

  // The home hreflang alternates do not describe this room URL.
  html = html.replace(/\s*<link rel="alternate" hreflang="[^"]*" href="[^"]*" \/>/g, '');

  // <base> first inside <head>, before the favicon/asset URLs, then the
  // slug marker the museum app reads to spawn in this room (or to show
  // the not-available notice when the room is hidden/unknown).
  html = html.replace(
    /<head>/i,
    `<head>\n    <base href="/" />\n    <meta name="vanguardiart-room" content="${escapeAttr(requested)}" />`,
  );

  if (room) {
    const { title, description, imageAlt } = roomMeta(room, language);
    const roomUrl = `${SITE}/room/${room.slug}`;
    // Per-room card image, versioned by content hash. The endpoint
    // itself falls back to the generic card until a fresh image is
    // stored, so this URL is always safe to share. The image text is
    // the exhibition/artist names as-is, so ?lang=en shares the image.
    const imageUrl = ogHash ? `${roomUrl}/og.jpg?v=${ogHash}` : GENERIC_IMAGE;
    html = html
      .replace(/<html lang="[^"]*">/, `<html lang="${language}">`)
      .replace(/<title>[^<]*<\/title>/, `<title>${escapeAttr(title)}</title>`)
      .replace(
        /<link rel="canonical" href="[^"]*" \/>/,
        `<link rel="canonical" href="${roomUrl}" />`,
      );
    html = setMeta(html, /<meta name="description"[^>]*>/, description);
    html = setMeta(html, /<meta property="og:url"[^>]*>/, roomUrl);
    html = setMeta(html, /<meta property="og:title"[^>]*>/, title);
    html = setMeta(html, /<meta property="og:description"[^>]*>/, description);
    html = setMeta(html, /<meta property="og:image"[^>]*>/, imageUrl);
    html = setMeta(html, /<meta property="og:image:alt"[^>]*>/, imageAlt);
    html = setMeta(html, /<meta property="og:locale"[^>]*>/, language === 'en' ? 'en_US' : 'es_AR');
    html = setMeta(html, /<meta name="twitter:title"[^>]*>/, title);
    html = setMeta(html, /<meta name="twitter:description"[^>]*>/, description);
    html = setMeta(html, /<meta name="twitter:image"[^>]*>/, imageUrl);
    html = setMeta(html, /<meta name="twitter:image:alt"[^>]*>/, imageAlt);
  } else {
    // Hidden/unknown room: generic museum card, and keep the junk URL
    // out of search indexes. The app itself shows the notice.
    html = html.replace(/<head>/i, '<head>\n    <meta name="robots" content="noindex" />');
  }

  return new Response(request.method === 'HEAD' ? null : html, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      // Publish/hide must reflect on the next open of the link.
      'cache-control': 'no-store',
    },
  });
}
