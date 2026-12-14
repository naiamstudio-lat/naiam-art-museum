/**
 * Naiam Art Museum — Cloudflare Worker API skeleton (not deployed yet).
 *
 * Production shape: Pages (front) + this Worker (API) + D1 (metadata)
 * + R2 (painting images) + Cloudflare Access (login). Access injects a
 * signed JWT; the email inside maps to a role row in D1. Role rules are
 * enforced here, server-side: an artist can only touch their own room.
 * See docs/cloudflare-architecture.md.
 */

export interface Env {
  DB: D1Database;
  IMAGES: R2Bucket;
  /** Access team domain, e.g. "naiam.cloudflareaccess.com". */
  ACCESS_TEAM_DOMAIN: string;
  /** Access application audience (AUD) tag for JWT validation. */
  ACCESS_AUD: string;
}

type Role = 'admin' | 'artist';

interface Identity {
  email: string;
  role: Role;
  artistId: string | null;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

/**
 * Resolve the caller from the Cloudflare Access JWT.
 * TODO before deploy: verify the JWT signature against the team's JWKS
 * (https://<team>.cloudflareaccess.com/cdn-cgi/access/certs) and check
 * `aud === env.ACCESS_AUD`. Never trust the header without verification.
 */
async function identity(request: Request, env: Env): Promise<Identity | null> {
  const assertion = request.headers.get('cf-access-jwt-assertion');
  if (!assertion) return null;
  const payload = JSON.parse(atob(assertion.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as {
    email?: string;
  };
  if (!payload.email) return null;
  const user = await env.DB.prepare('SELECT email, role, artist_id FROM users WHERE email = ?')
    .bind(payload.email)
    .first<{ email: string; role: Role; artist_id: string | null }>();
  return user ? { email: user.email, role: user.role, artistId: user.artist_id } : null;
}

function canEditRoom(who: Identity, artistId: string): boolean {
  return who.role === 'admin' || who.artistId === artistId;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // Public catalog for visitors (direct entry, read-only).
    if (request.method === 'GET' && path === '/api/catalog') {
      const artists = await env.DB.prepare('SELECT * FROM artists ORDER BY sort_order').all();
      const artworks = await env.DB.prepare('SELECT * FROM artworks ORDER BY sort_order').all();
      return json({ artists: artists.results, artworks: artworks.results });
    }

    // Everything below requires a signed-in admin or artist.
    const who = await identity(request, env);
    if (!who) return json({ error: 'unauthorized' }, 401);

    if (request.method === 'GET' && path === '/api/me') return json(who);

    if (request.method === 'POST' && path === '/api/artists') {
      if (who.role !== 'admin') return json({ error: 'admin only' }, 403);
      const body = (await request.json()) as { id: string; name: string; bio?: string };
      await env.DB.prepare('INSERT INTO artists (id, name, bio) VALUES (?, ?, ?)')
        .bind(body.id, body.name, body.bio ?? '')
        .run();
      return json({ ok: true }, 201);
    }

    if (request.method === 'POST' && path === '/api/artworks') {
      const body = (await request.json()) as {
        id: string;
        artistId: string;
        title: string;
        year?: string;
        width: number;
        height: number;
        imageKey: string;
      };
      if (!canEditRoom(who, body.artistId)) return json({ error: 'not your room' }, 403);
      await env.DB.prepare(
        'INSERT INTO artworks (id, artist_id, title, year, width, height, image_key) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
        .bind(body.id, body.artistId, body.title, body.year ?? null, body.width, body.height, body.imageKey)
        .run();
      return json({ ok: true }, 201);
    }

    const artworkMatch = path.match(/^\/api\/artworks\/([^/]+)$/);
    if (artworkMatch && (request.method === 'PATCH' || request.method === 'DELETE')) {
      const existing = await env.DB.prepare('SELECT artist_id FROM artworks WHERE id = ?')
        .bind(artworkMatch[1])
        .first<{ artist_id: string }>();
      if (!existing) return json({ error: 'not found' }, 404);
      if (!canEditRoom(who, existing.artist_id)) return json({ error: 'not your room' }, 403);
      if (request.method === 'DELETE') {
        await env.DB.prepare('DELETE FROM artworks WHERE id = ?').bind(artworkMatch[1]).run();
        return json({ ok: true });
      }
      const body = (await request.json()) as { title?: string; year?: string; width?: number; height?: number };
      await env.DB.prepare(
        'UPDATE artworks SET title = COALESCE(?, title), year = COALESCE(?, year), width = COALESCE(?, width), height = COALESCE(?, height) WHERE id = ?',
      )
        .bind(body.title ?? null, body.year ?? null, body.width ?? null, body.height ?? null, artworkMatch[1])
        .run();
      return json({ ok: true });
    }

    if (request.method === 'POST' && path === '/api/uploads') {
      // Direct R2 upload through the Worker; key is namespaced per artist room.
      const artistId = url.searchParams.get('artistId') ?? '';
      if (!canEditRoom(who, artistId)) return json({ error: 'not your room' }, 403);
      const key = `${artistId}/${crypto.randomUUID()}`;
      await env.IMAGES.put(key, request.body, {
        httpMetadata: { contentType: request.headers.get('content-type') ?? 'image/jpeg' },
      });
      return json({ imageKey: key }, 201);
    }

    return json({ error: 'not found' }, 404);
  },
};
