/**
 * Direct room link: https://vanguardiart.com/room/<slug>
 *
 * Serves the museum app with the visitor spawning inside that artist's
 * room, plus server-side Open Graph / Twitter meta naming the exhibition
 * and artist, so the share card in WhatsApp/Telegram shows the room —
 * crawlers do not run the museum JS, so this cannot be client-only.
 *
 * Publication gate: only a PUBLISHED room gets personalized meta. A
 * hidden, unknown or malformed slug serves the plain museum with the
 * generic card and noindex, and the app shows a "room not available"
 * notice — nothing about a hidden room (title, artist, works) leaks.
 * The signed-in panel preview (?preview=<roomId>) is unchanged.
 *
 * The museum build uses relative asset paths ("./assets/..."), so a
 * <base href="/"> is injected: every relative URL (assets, /api/catalog,
 * panel link, logos) then resolves from the site root instead of /room/.
 */

import { ensureRoomSlugs, isRoomSlug, type RoomSlugDb } from '../_shared/rooms';

interface Env {
  DB: RoomSlugDb;
  ASSETS?: { fetch(request: Request): Promise<Response> };
}

interface Context {
  request: Request;
  env: Env;
  params: { path?: string | string[] };
}

interface PublishedRoom {
  name: string;
  exhibition_title: string | null;
  slug: string;
}

const SITE = 'https://vanguardiart.com';
const SHARE_IMAGE = `${SITE}/og-image-v2.jpg`;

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

function roomMeta(room: PublishedRoom, language: 'es' | 'en'): { title: string; description: string } {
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
  return { title, description };
}

async function publishedRoom(env: Env, slug: string): Promise<PublishedRoom | null> {
  if (!isRoomSlug(slug)) return null;
  await ensureRoomSlugs(env.DB);
  // Published only: a hidden room is indistinguishable from an unknown
  // slug here, by design.
  return env.DB.prepare(
    'SELECT name, exhibition_title, slug FROM artists WHERE slug = ? AND is_published = 1',
  )
    .bind(slug)
    .first<PublishedRoom>();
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
  const requested = segments.join('/');
  // Canonical form: lowercase slug, no trailing slash, single segment.
  if (segments.length === 1 && isRoomSlug(segments[0].toLowerCase()) && url.pathname !== `/room/${segments[0].toLowerCase()}`) {
    return Response.redirect(`${url.origin}/room/${segments[0].toLowerCase()}${url.search}`, 301);
  }

  const language = url.searchParams.get('lang') === 'en' ? 'en' : 'es';
  let room: PublishedRoom | null = null;
  try {
    room = segments.length === 1 ? await publishedRoom(env, segments[0]) : null;
  } catch (error) {
    // Fail open for the visitor (plain museum, generic card) rather than
    // erroring the shared link; nothing hidden can leak on this path.
    console.error('room link lookup failed:', error);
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
    const { title, description } = roomMeta(room, language);
    const roomUrl = `${SITE}/room/${room.slug}`;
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
    html = setMeta(html, /<meta property="og:image"[^>]*>/, SHARE_IMAGE);
    html = setMeta(html, /<meta property="og:locale"[^>]*>/, language === 'en' ? 'en_US' : 'es_AR');
    html = setMeta(html, /<meta name="twitter:title"[^>]*>/, title);
    html = setMeta(html, /<meta name="twitter:description"[^>]*>/, description);
    html = setMeta(html, /<meta name="twitter:image"[^>]*>/, SHARE_IMAGE);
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
