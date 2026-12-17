/**
 * Naiam Art Museum — real Cloudflare backend (Pages Functions API).
 *
 * Same-origin API for the museum front-end:
 * - Visitors: read-only public catalog + images (direct entry, no login).
 * - Artists: sign in and manage only the paintings in their own room.
 * - Admin: assigns one room per artist, invites users, manages everything.
 *
 * Storage: D1 (users, artists/rooms, artworks, sessions, invites) and
 * painting images in R2 when the IMAGES binding exists, otherwise in the
 * IMAGES_KV Workers KV namespace (R2 was not yet enabled on the account
 * when this shipped; see docs/cloudflare-architecture.md). Reads check
 * both stores, so enabling R2 later needs no data migration for old files.
 *
 * Auth: email + password (PBKDF2-HMAC-SHA256 via WebCrypto), opaque
 * session tokens stored hashed in D1, HttpOnly Secure SameSite=Lax
 * cookies, same-origin + custom-header CSRF checks on every mutation,
 * login rate limiting, and Cloudflare Turnstile verification before
 * any password check (anti brute-force). Cloudflare Access was not enabled on the
 * account, so this ships instead of faking Access; Access can later be
 * layered in front of /panel as an extra gate.
 *
 * Role rules are enforced here, server-side — never trust the UI.
 */

import { assignRoomSlug, ensureRoomSlugs, RESERVED_ROOM_SLUGS } from '../_shared/rooms';
import {
  computeOgHash,
  currentOgHash,
  ensureOgColumn,
  ogImageKey,
  OG_HEIGHT,
  OG_WIDTH,
  type OgWorkRow,
} from '../_shared/roomOg';

interface D1Result<T = Record<string, unknown>> {
  results: T[];
}
interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<unknown>;
}
interface D1Database {
  prepare(sql: string): D1Statement;
  batch(statements: D1Statement[]): Promise<unknown>;
}
interface KVNamespace {
  get(key: string, type: 'arrayBuffer'): Promise<ArrayBuffer | null>;
  getWithMetadata(
    key: string,
    type: 'arrayBuffer',
  ): Promise<{ value: ArrayBuffer | null; metadata: { contentType?: string; size?: string } | null }>;
  put(key: string, value: ArrayBuffer, options?: { metadata?: Record<string, string> }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    keys: { name: string; metadata?: { contentType?: string; size?: string } | null }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}
interface R2Bucket {
  get(key: string): Promise<{ body: ReadableStream; httpMetadata?: { contentType?: string } } | null>;
  put(
    key: string,
    value: ArrayBuffer,
    options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> },
  ): Promise<unknown>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    objects: { key: string; size: number }[];
    truncated: boolean;
    cursor?: string;
  }>;
}
interface Env {
  DB: D1Database;
  IMAGES_KV?: KVNamespace;
  IMAGES?: R2Bucket;
  // Cloudflare Turnstile (anti brute-force on /panel sign-in). The site
  // key is public and served via GET /api/config; the secret key lives
  // only as an encrypted Pages env var — never in this repo.
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
}
interface Context {
  request: Request & { cf?: { country?: string } };
  env: Env;
}

/**
 * Spanish-official countries: visitors from these get Spanish by
 * default, everyone else English. Country comes from Cloudflare's
 * request.cf (IP geolocation); it is an approximation (VPNs, travel),
 * so the manual ES | EN selector always wins. The IP is never stored.
 */
const SPANISH_SPEAKING_COUNTRIES = new Set([
  'ES', 'MX', 'AR', 'CO', 'CL', 'PE', 'VE', 'EC', 'GT', 'CU', 'BO', 'DO',
  'HN', 'PY', 'SV', 'NI', 'CR', 'PA', 'UY', 'GQ', 'PR',
]);

type Role = 'admin' | 'artist';
interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  artist_id: string | null;
}

const SESSION_COOKIE = 'naiam_museum_session';
const SESSION_DAYS = 30;
const INVITE_DAYS = 14;
// Upload limits are admin-configurable (settings table + per-artist
// overrides); these are the fallbacks and the hard cap. The cap stays
// under the Workers KV 25 MB per-value limit.
const DEFAULT_MAX_ARTWORKS_PER_ARTIST = 30;
const DEFAULT_MAX_UPLOAD_MB = 8;
const MAX_UPLOAD_MB_CAP = 20;
const PRICE_CURRENCIES = new Set(['USD', 'EUR', 'ARS', 'ETH', 'SOL', 'POL']);
// Cloudflare Workers caps WebCrypto PBKDF2 at 100,000 iterations.
const PBKDF2_ITERATIONS = 100_000;
const IMAGE_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
};

// ---------------------------------------------------------------- helpers

function json(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders },
  });
}
const fail = (status: number, error: string) => json({ error }, status);

function nowIso(): string {
  return new Date().toISOString();
}
function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}
function slugify(value: string): string {
  return value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
}
function isEmail(value: unknown): value is string {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()) && value.length <= 254;
}
function cleanText(value: unknown, max = 500): string {
  // Length-capped, trimmed, and stripped of control characters (NUL and
  // friends) that have no place in stored text or in HTML/meta output.
  // Newlines/tabs survive for descriptions and bios.
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max)
    : '';
}
/** Single-line fields (names, titles): whitespace runs collapse to one space. */
function cleanLine(value: unknown, max = 500): string {
  return cleanText(value, max).replace(/\s+/g, ' ');
}
/**
 * Strict https URL for user-supplied links/images: parseable, https
 * only (rejects javascript:, data:, //host, http:), no embedded
 * credentials, real hostname. Returns the normalized URL or null.
 */
function httpsUrl(value: unknown, max = 1000): string | null {
  const raw = cleanText(value, max);
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname.includes('.')) return null;
  return url.toString();
}
function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unique constraint/i.test(message);
}
function positiveNumber(value: unknown, max: number): number | null {
  const n = typeof value === 'string' ? Number(value) : (value as number);
  return typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= max ? n : null;
}

const encoder = new TextEncoder();
function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
function randomToken(bytes = 32): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return toBase64(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS },
    key,
    256,
  );
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${toBase64(salt)}$${toBase64(new Uint8Array(bits))}`;
}
async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 2_000_000) return false;
  const salt = fromBase64(parts[2]);
  const expected = fromBase64(parts[3]);
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations }, key, expected.length * 8),
  );
  if (bits.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < bits.length; i++) diff |= bits[i] ^ expected[i];
  return diff === 0;
}

// ------------------------------------------------------------------- auth

function sessionCookie(token: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}
function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie') ?? '';
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

async function currentUser(request: Request, env: Env): Promise<User | null> {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.role, u.artist_id
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled_at IS NULL`,
  )
    .bind(tokenHash, nowIso())
    .first<User>();
  return row ?? null;
}

async function startSession(env: Env, userId: string): Promise<string> {
  // token_hash is the PRIMARY KEY; a collision is astronomically
  // unlikely with 32 random bytes, but retry rather than fail sign-in.
  for (let attempt = 0; ; attempt++) {
    const token = randomToken();
    try {
      await env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
        .bind(await sha256Hex(token), userId, daysFromNow(SESSION_DAYS), nowIso())
        .run();
      return sessionCookie(token, SESSION_DAYS * 86_400);
    } catch (error) {
      if (!isUniqueConstraintError(error) || attempt >= 2) throw error;
    }
  }
}

/**
 * Hosts that serve this museum. Primary: vanguardiart.com (direct Pages
 * custom domain). The legacy subdomain is proxied to the
 * Pages origin by the vanguardiart-proxy Worker, so inside Pages the
 * request URL host is naiam-art-museum.pages.dev while the browser's
 * Origin is vanguardiart.naiamstudio.com. Comparing Origin only against
 * the request URL therefore broke every mutation (incl. login) on the
 * subdomain. Accept an Origin on any of our own hosts instead; the
 * custom-header requirement and SameSite=Lax session cookie stay.
 */
const OWN_HOSTS = new Set([
  'vanguardiart.com',
  'www.vanguardiart.com',
  'vanguardiart.naiamstudio.com',
  'naiam-art-museum.pages.dev',
]);

/** CSRF guard for mutations: own-host Origin (when sent) + custom header. */
function csrfOk(request: Request): boolean {
  if (request.headers.get('x-naiam-admin') !== '1') return false;
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try {
    const originUrl = new URL(origin);
    const isLocal = originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1';
    if (originUrl.protocol !== 'https:' && !isLocal) return false;
    return (
      originUrl.hostname === new URL(request.url).hostname || OWN_HOSTS.has(originUrl.hostname) || isLocal
    );
  } catch {
    return false;
  }
}

/** Public origin for links (invite URLs) when served via the proxy. */
function publicOrigin(request: Request): string {
  const forwarded = (request.headers.get('x-forwarded-host') ?? '')
    .split(',')[0]
    .trim()
    .split(':')[0]
    .toLowerCase();
  const host = new URL(request.url).hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1') return new URL(request.url).origin;
  // Primary domain since 2026-12-14: new invite links always use
  // vanguardiart.com, whichever own host the admin is browsing.
  if (OWN_HOSTS.has(forwarded) || OWN_HOSTS.has(host)) return 'https://vanguardiart.com';
  return new URL(request.url).origin;
}

async function loginRateLimited(env: Env, email: string, ip: string): Promise<boolean> {
  const since = new Date(Date.now() - 15 * 60_000).toISOString();
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM login_attempts WHERE (email = ? OR ip = ?) AND ok = 0 AND created_at > ?',
  )
    .bind(email, ip, since)
    .first<{ n: number }>();
  return (row?.n ?? 0) >= 10;
}

/**
 * Cloudflare Turnstile verification for sign-in and invite acceptance.
 * Runs BEFORE any password/invite check so brute-force attempts never
 * reach the credential oracle. Fail closed: a missing secret is a
 * config error (500), never a silent bypass; a missing/invalid token
 * is a generic captcha failure. Captcha failures are deliberately not
 * recorded in login_attempts, so an attacker failing captchas with
 * someone else's email cannot lock that account out via the rate limit.
 */
async function verifyTurnstile(
  env: Env,
  token: unknown,
  ip: string,
  action: string,
): Promise<'ok' | 'failed' | 'config'> {
  const secret = env.TURNSTILE_SECRET_KEY;
  if (!secret) return 'config';
  if (typeof token !== 'string' || token.length < 10 || token.length > 2048) return 'failed';
  try {
    const body = new URLSearchParams({
      secret,
      response: token,
      idempotency_key: crypto.randomUUID(),
    });
    if (ip && ip !== 'unknown') body.set('remoteip', ip);
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!response.ok) return 'failed';
    const data = (await response.json().catch(() => null)) as {
      success?: boolean;
      hostname?: string;
      action?: string;
    } | null;
    if (!data || data.success !== true) return 'failed';
    if (data.hostname && !OWN_HOSTS.has(data.hostname) && data.hostname !== 'localhost') return 'failed';
    if (data.action && data.action !== action) return 'failed';
    return 'ok';
  } catch {
    return 'failed';
  }
}

function captchaGate(result: 'ok' | 'failed' | 'config'): Response | null {
  if (result === 'ok') return null;
  if (result === 'config') return json({ error: 'captcha is not configured', code: 'captcha_config' }, 500);
  return json({ error: 'captcha verification failed', code: 'captcha_failed' }, 403);
}

// ---------------------------------------------------------------- limits

interface GlobalLimits {
  maxArtworksPerArtist: number;
  maxUploadMb: number;
}

async function globalLimits(env: Env): Promise<GlobalLimits> {
  const limits: GlobalLimits = {
    maxArtworksPerArtist: DEFAULT_MAX_ARTWORKS_PER_ARTIST,
    maxUploadMb: DEFAULT_MAX_UPLOAD_MB,
  };
  try {
    const rows = await env.DB.prepare(
      "SELECT key, value FROM settings WHERE key IN ('max_artworks_per_artist', 'max_upload_mb')",
    ).all<{ key: string; value: string }>();
    for (const row of rows.results) {
      const value = Number(row.value);
      if (!Number.isFinite(value) || value <= 0) continue;
      if (row.key === 'max_artworks_per_artist') limits.maxArtworksPerArtist = Math.floor(value);
      if (row.key === 'max_upload_mb') limits.maxUploadMb = Math.min(value, MAX_UPLOAD_MB_CAP);
    }
  } catch {
    // Settings table not migrated yet: fall back to the defaults.
  }
  return limits;
}

interface ArtistLimits extends GlobalLimits {
  artworkCount: number;
}

/** Effective limits for one artist: per-artist override wins over the global default. */
async function artistLimits(env: Env, artistId: string): Promise<ArtistLimits> {
  const global = await globalLimits(env);
  const row = await env.DB.prepare(
    `SELECT a.max_artworks, a.max_upload_mb,
            (SELECT COUNT(*) FROM artworks w WHERE w.artist_id = a.id) AS artwork_count
       FROM artists a WHERE a.id = ?`,
  )
    .bind(artistId)
    .first<{ max_artworks: number | null; max_upload_mb: number | null; artwork_count: number }>()
    .catch(() => null);
  return {
    maxArtworksPerArtist: row?.max_artworks ?? global.maxArtworksPerArtist,
    maxUploadMb: Math.min(row?.max_upload_mb ?? global.maxUploadMb, MAX_UPLOAD_MB_CAP),
    artworkCount: row?.artwork_count ?? 0,
  };
}

function parseLimitOverride(value: unknown, kind: 'artworks' | 'mb'): number | null | undefined {
  // undefined = invalid input, null = clear the override (use global).
  if (value === null || value === '') return null;
  const n = typeof value === 'string' ? Number(value) : (value as number);
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return undefined;
  if (kind === 'artworks') return Number.isInteger(n) && n <= 500 ? n : undefined;
  return n <= MAX_UPLOAD_MB_CAP ? n : undefined;
}

/** Optional sale price + purchase link from an artwork form. */
function parsePriceAndLink(
  form: FormData,
  existing?: { price_amount?: number | null; price_currency?: string | null; purchase_url?: string | null; is_sold?: number | null },
): { priceAmount: number | null; priceCurrency: string | null; purchaseUrl: string | null; isSold: boolean } | { error: string } {
  let priceAmount = existing?.price_amount ?? null;
  let priceCurrency = existing?.price_currency ?? null;
  let purchaseUrl = existing?.purchase_url ?? null;
  let isSold = existing?.is_sold === 1;

  if (form.has('priceAmount')) {
    const raw = cleanText(form.get('priceAmount'), 40);
    if (!raw) {
      priceAmount = null;
      priceCurrency = null;
    } else {
      const amount = Number(raw.replace(',', '.'));
      if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000_000_000) {
        return { error: 'price must be a number of 0 or more' };
      }
      const currency = cleanText(form.get('priceCurrency'), 10).toUpperCase() || 'USD';
      if (!PRICE_CURRENCIES.has(currency)) return { error: 'currency must be one of USD, EUR, ARS, ETH, SOL, POL' };
      priceAmount = amount;
      priceCurrency = currency;
    }
  }
  if (form.has('purchaseUrl')) {
    const raw = cleanText(form.get('purchaseUrl'), 1000);
    if (!raw) {
      purchaseUrl = null;
    } else {
      const url = httpsUrl(raw);
      if (!url) return { error: 'purchase link must be a valid https URL' };
      purchaseUrl = url;
    }
  }
  if (form.has('isSold')) {
    const raw = cleanText(form.get('isSold'), 10).toLowerCase();
    if (['1', 'true', 'on', 'yes'].includes(raw)) isSold = true;
    else if (['0', 'false', 'off', 'no', ''].includes(raw)) isSold = false;
    else return { error: 'isSold must be true or false' };
  }
  return { priceAmount, priceCurrency, purchaseUrl, isSold };
}

// ---------------------------------------------------------------- storage

async function storeImage(env: Env, key: string, bytes: ArrayBuffer, contentType: string): Promise<void> {
  // Record the byte size in metadata so the admin storage gauge can sum
  // usage from a KV list call instead of downloading every image.
  const size = String(bytes.byteLength);
  if (env.IMAGES) {
    await env.IMAGES.put(key, bytes, { httpMetadata: { contentType }, customMetadata: { size } });
    return;
  }
  if (!env.IMAGES_KV) throw new Error('No image storage binding configured');
  await env.IMAGES_KV.put(key, bytes, { metadata: { contentType, size } });
}

/**
 * Reference limits for the admin storage gauge. Workers KV includes
 * 1 GB of stored data on both the free and paid plans (paid adds
 * per-GB overage), so 1 GB is the point where cost starts. R2's free
 * tier includes 10 GB. Demo paintings are static site assets and are
 * never counted here — only images uploaded through the admin.
 */
const KV_REFERENCE_LIMIT_BYTES = 1_000_000_000;
const R2_REFERENCE_LIMIT_BYTES = 10_000_000_000;

async function kvUsage(env: Env, knownKeys: readonly string[] = []): Promise<{ count: number; bytes: number }> {
  if (!env.IMAGES_KV) return { count: 0, bytes: 0 };
  let bytes = 0;
  const seen = new Set<string>();
  const missingSize: string[] = [];
  // Artwork images live under artworks/, artist profile photos under artists/.
  for (const prefix of ['artworks/', 'artists/', 'og/']) {
    let cursor: string | undefined;
    do {
      const page = await env.IMAGES_KV.list({ prefix, cursor, limit: 1000 });
      for (const key of page.keys) {
        seen.add(key.name);
        const size = Number(key.metadata?.size);
        if (Number.isFinite(size) && size > 0) bytes += size;
        else missingSize.push(key.name);
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }
  // KV list is eventually consistent and can lag a fresh upload by up to
  // a minute; D1 knows every referenced image key, so measure any the
  // list has not caught up with yet. Orphaned objects still show via list.
  for (const key of knownKeys) {
    if (!seen.has(key)) {
      seen.add(key);
      missingSize.push(key);
    }
  }
  const count = seen.size;
  // Objects uploaded before sizes were recorded in metadata: measure
  // them directly, in small batches. At the current scale this is a
  // handful of images; new uploads always carry metadata.
  for (let i = 0; i < missingSize.length; i += 20) {
    const batch = await Promise.all(
      missingSize.slice(i, i + 20).map((key) => env.IMAGES_KV!.getWithMetadata(key, 'arrayBuffer')),
    );
    for (const { value, metadata } of batch) {
      const size = Number(metadata?.size);
      if (Number.isFinite(size) && size > 0) bytes += size;
      else if (value) bytes += value.byteLength;
    }
  }
  return { count, bytes };
}

async function r2Usage(env: Env): Promise<{ count: number; bytes: number }> {
  if (!env.IMAGES) return { count: 0, bytes: 0 };
  let count = 0;
  let bytes = 0;
  for (const prefix of ['artworks/', 'artists/', 'og/']) {
    let cursor: string | undefined;
    do {
      const page = await env.IMAGES.list({ prefix, cursor, limit: 1000 });
      for (const object of page.objects) {
        count++;
        bytes += object.size;
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  return { count, bytes };
}

async function storageUsage(env: Env): Promise<Response> {
  const backend = env.IMAGES ? 'r2' : env.IMAGES_KV ? 'kv' : 'none';
  // Count both stores when both are bound: after an R2 migration the
  // older KV objects still occupy KV until they are cleaned up.
  const known = await env.DB.prepare(
    `SELECT image_key AS k FROM artworks WHERE image_key IS NOT NULL
     UNION ALL SELECT photo_key AS k FROM artists WHERE photo_key IS NOT NULL`,
  ).all<{ k: string }>();
  const knownKeys = known.results.map((row) => row.k);
  const [kv, r2] = await Promise.all([kvUsage(env, backend === 'kv' ? knownKeys : []), r2Usage(env)]);
  const count = kv.count + r2.count;
  const bytes = kv.bytes + r2.bytes;
  const limitBytes = backend === 'r2' ? R2_REFERENCE_LIMIT_BYTES : KV_REFERENCE_LIMIT_BYTES;
  const percent = limitBytes > 0 ? (bytes / limitBytes) * 100 : 0;
  const status = percent >= 90 ? 'critical' : percent >= 70 ? 'warning' : 'ok';
  const uploaded = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM artworks WHERE image_key IS NOT NULL',
  ).first<{ n: number }>();
  const artistPhotos = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM artists WHERE photo_key IS NOT NULL',
  ).first<{ n: number }>().catch(() => null);
  return json({
    backend,
    imageCount: count,
    artworkImages: uploaded?.n ?? 0,
    artistPhotos: artistPhotos?.n ?? 0,
    usedBytes: bytes,
    limitBytes,
    limitLabel:
      backend === 'r2'
        ? 'R2 free-tier reference (10 GB included)'
        : 'Workers KV free-tier reference (1 GB included; paid plan adds per-GB overage)',
    percent: Math.round(percent * 10_000) / 10_000,
    status,
    breakdown: { kv, r2 },
    checkedAt: nowIso(),
    note: 'Counts only images stored through the panel (paintings, artist profile photos and generated room share-card images). Demo paintings are static site assets and do not use this storage. Daily KV operation quotas (reads/writes) are not measured here.',
  });
}
async function deleteImage(env: Env, key: string | null): Promise<void> {
  if (!key) return;
  // Delete from both stores: an object may predate the R2 migration.
  await Promise.allSettled([env.IMAGES?.delete(key), env.IMAGES_KV?.delete(key)]);
}
/** Pixel dimensions from a JPEG SOF segment, or null when unparseable. */
function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    // Standalone markers carry no length (SOI, EOI, RSTn, TEM).
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (length < 2 || offset + 2 + length > bytes.length) return null;
    // SOF0/SOF1/SOF2 carry height/width after the precision byte.
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (length < 7) return null;
      return {
        height: (bytes[offset + 5] << 8) | bytes[offset + 6],
        width: (bytes[offset + 7] << 8) | bytes[offset + 8],
      };
    }
    offset += 2 + length;
  }
  return null;
}

function sniffImageType(bytes: Uint8Array): string | null {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length > 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  const head = String.fromCharCode(...bytes.slice(0, 16));
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
  if (head.slice(4, 12).startsWith('ftypavif') || head.slice(4, 12).startsWith('ftypavis')) return 'image/avif';
  return null;
}

// ---------------------------------------------------------------- catalog

interface ArtistRow {
  id: string; name: string; bio: string; color: string; wall: string; sort_order: number;
  max_artworks?: number | null; max_upload_mb?: number | null; exhibition_title?: string | null;
  is_published?: number | null;
  photo_key?: string | null;
  slug?: string | null;
  og_hash?: string | null;
}
interface ArtworkRow {
  id: string; artist_id: string; title: string; title_en: string | null;
  author: string | null; author_en: string | null; year: string | null;
  technique?: string | null; technique_en?: string | null;
  location: string | null; location_en: string | null;
  description: string | null; description_en: string | null;
  width: number; height: number; image_key: string | null; image_url: string | null;
  thumb_url: string | null; source_url: string | null; movement: string | null;
  price_amount?: number | null; price_currency?: string | null; purchase_url?: string | null;
  is_sold?: number | null;
  tour_json: string | null; sort_order: number; updated_at?: string | null;
}

function artworkToCatalog(row: ArtworkRow): Record<string, unknown> {
  let tour: unknown;
  try {
    tour = row.tour_json ? JSON.parse(row.tour_json) : undefined;
  } catch {
    tour = undefined;
  }
  return {
    id: row.id,
    artistId: row.artist_id,
    title: row.title,
    titleEn: row.title_en ?? undefined,
    author: row.author ?? undefined,
    authorEn: row.author_en ?? undefined,
    year: row.year ?? undefined,
    technique: row.technique ?? undefined,
    techniqueEn: row.technique_en ?? undefined,
    location: row.location ?? undefined,
    locationEn: row.location_en ?? undefined,
    description: row.description ?? undefined,
    descriptionEn: row.description_en ?? undefined,
    width: row.width,
    height: row.height,
    image: row.image_key ? `/api/images/${row.image_key}` : (row.image_url ?? undefined),
    thumb: row.thumb_url ?? undefined,
    source: row.source_url ?? undefined,
    movement: row.movement ?? undefined,
    priceAmount: row.price_amount ?? undefined,
    priceCurrency: row.price_currency ?? undefined,
    purchaseUrl: row.purchase_url ?? undefined,
    isSold: row.is_sold === 1,
    tour,
  };
}

async function catalog(
  env: Env,
  viewer: User | null,
  options: { scope?: string | null; preview?: string | null } = {},
): Promise<Response> {
  // Direct room links (/room/<slug>): backfill any room still missing
  // its stable slug before reading the catalog (idempotent migration).
  await ensureRoomSlugs(env.DB);
  await ensureOgColumn(env.DB);
  const artists = await env.DB.prepare(
    'SELECT id, name, bio, color, wall, sort_order, max_artworks, max_upload_mb, exhibition_title, is_published, photo_key, slug, og_hash FROM artists ORDER BY sort_order, name',
  ).all<ArtistRow>();
  const global = await globalLimits(env);
  const artworks = await env.DB.prepare('SELECT * FROM artworks ORDER BY sort_order, title, id').all<ArtworkRow>();
  // Publication gate. The museum experience (default catalog) ALWAYS
  // shows published rooms only, even when the admin/artist is signed in
  // in the same browser — otherwise toggling a room hidden would look
  // broken to the admin testing it. Hidden rooms are visible only via
  // two explicit, authenticated paths:
  //   ?scope=panel       panel data (admin: all; artist: published + own)
  //   ?preview=<roomId>  single-room museum preview (admin or owner)
  let visibleArtists: ArtistRow[];
  let previewMeta: { preview: true; roomId: string; isPublished: boolean } | undefined;
  if (options.preview) {
    if (!viewer) return fail(401, 'sign in to preview this room');
    const room = artists.results.find((a) => a.id === options.preview);
    if (!room) return fail(404, 'room not found');
    if (viewer.role !== 'admin' && viewer.artist_id !== room.id) {
      // Same answer as an unknown room: never confirm a hidden room exists.
      return fail(404, 'room not found');
    }
    visibleArtists = [room];
    previewMeta = { preview: true, roomId: room.id, isPublished: room.is_published === 1 };
  } else if (options.scope === 'panel') {
    if (!viewer) return fail(401, 'sign in required');
    visibleArtists = artists.results.filter(
      (a) => a.is_published === 1 || viewer.role === 'admin' || viewer.artist_id === a.id,
    );
  } else {
    visibleArtists = artists.results.filter((a) => a.is_published === 1);
  }
  const visibleIds = new Set(visibleArtists.map((a) => a.id));
  // Panel scope only: current share-card (OG) content hash per room and
  // whether the stored image already matches it. The panel regenerates
  // the card image in the browser when a published room is stale (see
  // src/panel/roomOg.ts). Never exposed in the public catalog: the hash
  // is derived from room content, hidden rooms included.
  const ogState = new Map<string, { ogHash: string; ogReady: boolean }>();
  if (options.scope === 'panel') {
    for (const artist of visibleArtists) {
      const works: OgWorkRow[] = artworks.results
        .filter(
          (w) =>
            w.artist_id === artist.id &&
            (w.image_key !== null ||
              (w.image_url !== null && w.image_url.startsWith('/') && !w.image_url.startsWith('//'))),
        )
        .slice(0, 3)
        .map((w) => ({
          id: w.id,
          image_key: w.image_key,
          image_url: w.image_url,
          updated_at: w.updated_at ?? null,
        }));
      const ogHash = await computeOgHash(artist, works);
      ogState.set(artist.id, { ogHash, ogReady: artist.og_hash === ogHash });
    }
  }
  return json(
    {
      ...(previewMeta ?? {}),
      artists: visibleArtists.map((a) => ({
        id: a.id, name: a.name, bio: a.bio, color: a.color, wall: a.wall,
        // Effective limits (override or global) so the artist panel can
        // show them read-only; enforcement is server-side regardless.
        maxArtworks: a.max_artworks ?? global.maxArtworksPerArtist,
        maxUploadMb: Math.min(a.max_upload_mb ?? global.maxUploadMb, MAX_UPLOAD_MB_CAP),
        exhibitionTitle: a.exhibition_title ?? undefined,
        // Profile photo URL. The catalog already filters by publication
        // scope, so visitors only ever see photos of published rooms;
        // the image route re-checks hidden rooms server-side.
        photo: a.photo_key ? `/api/images/${a.photo_key}` : undefined,
        isPublished: a.is_published === 1,
        // Stable share slug for https://vanguardiart.com/room/<slug>.
        // Only visible rooms reach this map, so a hidden room's slug is
        // never exposed to visitors (panel scope includes it for the
        // owner/admin so they can share once published).
        slug: a.slug ?? undefined,
        ...(ogState.get(a.id) ?? {}),
      })),
      artworks: artworks.results.filter((w) => visibleIds.has(w.artist_id)).map(artworkToCatalog),
    },
    200,
    // Never cache: publish/hide toggles must reflect on the next reload.
    { 'cache-control': 'no-store', vary: 'Cookie' },
  );
}

// ---------------------------------------------------------------- routing

export async function onRequest(context: Context): Promise<Response> {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();

  try {
    // ---- public ------------------------------------------------------
    if (method === 'GET' && path === '/api/config') {
      // Public front-end config. The Turnstile site key is public by
      // design; the secret key never leaves the server.
      return json({ turnstileSiteKey: env.TURNSTILE_SITE_KEY ?? null });
    }
    if (method === 'GET' && path === '/api/locale') {
      // Behind the vanguardiart.naiamstudio.com proxy Worker the subrequest
      // to pages.dev may lose the visitor country, so the proxy forwards it
      // in x-vanguardiart-country (it strips any client-sent value first).
      // Direct pages.dev visitors could spoof it, but that only changes
      // their own suggested language.
      const forwarded = (request.headers.get('x-vanguardiart-country') ?? '').toUpperCase();
      const country = (/^[A-Z]{2}$/.test(forwarded) ? forwarded : (request.cf?.country ?? '').toUpperCase()) || null;
      return json({
        country,
        suggestedLocale: country && SPANISH_SPEAKING_COUNTRIES.has(country) ? 'es' : 'en',
      });
    }
    if (method === 'GET' && path === '/api/catalog') {
      return catalog(env, await currentUser(request, env), {
        scope: url.searchParams.get('scope'),
        preview: url.searchParams.get('preview'),
      });
    }
    if (method === 'GET' && path === '/api/health') {
      const row = await env.DB.prepare('SELECT COUNT(*) AS artists FROM artists WHERE is_published = 1').first<{ artists: number }>();
      return json({ ok: true, artists: row?.artists ?? 0, storage: env.IMAGES ? 'r2' : env.IMAGES_KV ? 'kv' : 'none' });
    }
    if (method === 'GET' && path.startsWith('/api/images/')) {
      const key = decodeURIComponent(path.slice('/api/images/'.length));
      if (!key || key.includes('..')) return fail(400, 'bad image key');
      // Uploaded images of a hidden room must not leak by direct URL:
      // only the admin or the owning artist may fetch them.
      const owner = await env.DB.prepare(
        `SELECT a.id AS artist_id, a.is_published FROM artworks w JOIN artists a ON a.id = w.artist_id
          WHERE w.image_key = ?
         UNION ALL
         SELECT id AS artist_id, is_published FROM artists WHERE photo_key = ?`,
      ).bind(key, key).first<{ artist_id: string; is_published: number }>();
      if (owner && owner.is_published !== 1) {
        const viewer = await currentUser(request, env);
        if (!viewer || (viewer.role !== 'admin' && viewer.artist_id !== owner.artist_id)) {
          return fail(404, 'image not found');
        }
      }
      // A key no artwork/artist references anymore (photo removed or
      // replaced) must not keep serving from storage by direct URL.
      if (!owner) return fail(404, 'image not found');
      // Artist profile photos are small and can be removed/hidden at any
      // time: never let a shared cache keep serving them afterwards.
      // Artwork images keep immutable caching (keys change on replace).
      const imageCacheControl = key.startsWith('artists/')
        ? 'no-store'
        : 'public, max-age=31536000, immutable';
      if (env.IMAGES) {
        const object = await env.IMAGES.get(key);
        if (object) {
          return new Response(object.body, {
            headers: {
              'content-type': object.httpMetadata?.contentType ?? 'application/octet-stream',
              'cache-control': imageCacheControl,
            },
          });
        }
      }
      if (env.IMAGES_KV) {
        const { value, metadata } = await env.IMAGES_KV.getWithMetadata(key, 'arrayBuffer');
        if (value) {
          return new Response(value, {
            headers: {
              'content-type': metadata?.contentType ?? 'application/octet-stream',
              'cache-control': imageCacheControl,
            },
          });
        }
      }
      return fail(404, 'image not found');
    }

    // ---- auth --------------------------------------------------------
    if (method === 'POST' && path === '/api/auth/login') {
      if (!csrfOk(request)) return fail(403, 'csrf check failed');
      const body = (await request.json().catch(() => ({}))) as {
        email?: unknown; password?: unknown; turnstileToken?: unknown;
      };
      const email = cleanText(body.email, 254).toLowerCase();
      const password = typeof body.password === 'string' ? body.password : '';
      const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
      const captcha = captchaGate(await verifyTurnstile(env, body.turnstileToken, ip, 'login'));
      if (password.length > 256) return fail(400, 'email and password required');
      if (captcha) return captcha;
      if (!isEmail(email) || !password) return fail(400, 'email and password required');
      if (await loginRateLimited(env, email, ip)) return fail(429, 'too many failed attempts, try again in 15 minutes');
      const user = await env.DB.prepare(
        'SELECT id, email, name, role, artist_id, password_hash FROM users WHERE email = ? AND disabled_at IS NULL',
      )
        .bind(email)
        .first<User & { password_hash: string }>();
      const ok = user ? await verifyPassword(password, user.password_hash) : false;
      await env.DB.prepare('INSERT INTO login_attempts (email, ip, ok, created_at) VALUES (?, ?, ?, ?)')
        .bind(email, ip, ok ? 1 : 0, nowIso())
        .run();
      if (!user || !ok) return fail(401, 'invalid email or password');
      const cookie = await startSession(env, user.id);
      return json(
        { user: { id: user.id, email: user.email, name: user.name, role: user.role, artistId: user.artist_id } },
        200,
        { 'set-cookie': cookie },
      );
    }

    if (method === 'POST' && path === '/api/auth/accept-invite') {
      if (!csrfOk(request)) return fail(403, 'csrf check failed');
      const body = (await request.json().catch(() => ({}))) as {
        token?: unknown; email?: unknown; name?: unknown; password?: unknown; turnstileToken?: unknown;
      };
      const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
      const captcha = captchaGate(await verifyTurnstile(env, body.turnstileToken, ip, 'invite'));
      if (captcha) return captcha;
      const token = cleanText(body.token, 200);
      const password = typeof body.password === 'string' ? body.password : '';
      if (!token) return fail(400, 'invite token required');
      if (password.length < 10 || password.length > 256) {
        return fail(400, 'password must be between 10 and 256 characters');
      }
      const invite = await env.DB.prepare(
        'SELECT id, email, role, artist_id FROM invites WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?',
      )
        .bind(await sha256Hex(token), nowIso())
        .first<{ id: string; email: string | null; role: Role; artist_id: string | null }>();
      if (!invite) return fail(400, 'invite is invalid, expired or already used');
      const email = (invite.email ?? cleanText(body.email, 254)).toLowerCase();
      if (!isEmail(email)) return fail(400, 'valid email required');
      const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
      if (existing) return fail(409, 'an account with this email already exists; sign in instead');
      const userId = crypto.randomUUID();
      const name = cleanLine(body.name, 120) || email.split('@')[0];
      // Claim the invite atomically: exactly one concurrent acceptance
      // wins, the rest get a controlled error. If account creation then
      // loses the email UNIQUE race, release the claim and answer 409.
      const claim = (await env.DB.prepare('UPDATE invites SET used_at = ? WHERE id = ? AND used_at IS NULL')
        .bind(nowIso(), invite.id)
        .run()) as { meta?: { changes?: number } };
      if (!claim.meta?.changes) return fail(400, 'invite is invalid, expired or already used');
      try {
        await env.DB.prepare(
          'INSERT INTO users (id, email, name, role, artist_id, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
          .bind(userId, email, name, invite.role, invite.artist_id, await hashPassword(password), nowIso())
          .run();
      } catch (error) {
        await env.DB.prepare('UPDATE invites SET used_at = NULL WHERE id = ?').bind(invite.id).run();
        if (isUniqueConstraintError(error)) {
          return fail(409, 'an account with this email already exists; sign in instead');
        }
        throw error;
      }
      const cookie = await startSession(env, userId);
      return json({ user: { id: userId, email, name, role: invite.role, artistId: invite.artist_id } }, 201, {
        'set-cookie': cookie,
      });
    }

    if (method === 'POST' && path === '/api/auth/logout') {
      if (!csrfOk(request)) return fail(403, 'csrf check failed');
      const token = readCookie(request, SESSION_COOKIE);
      if (token) {
        await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256Hex(token)).run();
      }
      return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) });
    }

    // ---- everything below requires a signed-in user ------------------
    const user = await currentUser(request, env);
    if (method === 'GET' && path === '/api/me') {
      if (!user) return fail(401, 'not signed in');
      const limits =
        user.role === 'artist' && user.artist_id
          ? await artistLimits(env, user.artist_id)
          : { ...(await globalLimits(env)), artworkCount: 0 };
      return json({
        user: { id: user.id, email: user.email, name: user.name, role: user.role, artistId: user.artist_id },
        limits,
      });
    }
    if (!user) return fail(401, 'not signed in');
    if (method !== 'GET' && !csrfOk(request)) return fail(403, 'csrf check failed');
    const isAdmin = user.role === 'admin';
    const canEditRoom = (artistId: string) => isAdmin || user.artist_id === artistId;

    // ---- artists / rooms ---------------------------------------------
    if (method === 'POST' && path === '/api/artists') {
      if (!isAdmin) return fail(403, 'not allowed for this account');
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const name = cleanLine(body.name, 120);
      if (!name) return fail(400, 'artist name required');
      const explicitId = cleanLine(body.id, 80);
      let id = slugify(explicitId || name) || crypto.randomUUID();
      if (explicitId && RESERVED_ROOM_SLUGS.has(id)) return fail(400, 'that room id is reserved');
      if (!explicitId && RESERVED_ROOM_SLUGS.has(id)) id = `${id}-room`;
      const existing = await env.DB.prepare('SELECT id FROM artists WHERE id = ?').bind(id).first();
      if (existing) return fail(409, 'an artist room with this id already exists');
      const exhibitionTitle = cleanLine(body.exhibitionTitle, 160) || null;
      const maxArtworks = body.maxArtworks === undefined ? null : parseLimitOverride(body.maxArtworks, 'artworks');
      const maxUploadMb = body.maxUploadMb === undefined ? null : parseLimitOverride(body.maxUploadMb, 'mb');
      if (maxArtworks === undefined) return fail(400, 'max artworks must be a whole number between 1 and 500, or empty for the global default');
      if (maxUploadMb === undefined) return fail(400, `max upload size must be between 0 and ${MAX_UPLOAD_MB_CAP} MB, or empty for the global default`);
      const order = await env.DB.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM artists').first<{ next: number }>();
      // New rooms start hidden; the admin publishes when the room is ready.
      const isPublished = body.isPublished === true ? 1 : 0;
      // Stable direct-link slug, assigned once at creation from the
      // exhibition title (or artist name); later edits never change it.
      // id is the PRIMARY KEY and slug has a UNIQUE index: if a
      // concurrent creation wins the same slug, retry with the next
      // suffix; a duplicate id is a controlled 409. Never a bare 500,
      // never overwriting the other room.
      let slug = await assignRoomSlug(env.DB, exhibitionTitle, name, id);
      for (let attempt = 0; ; attempt++) {
        try {
          await env.DB.prepare(
            'INSERT INTO artists (id, name, bio, color, wall, sort_order, created_at, max_artworks, max_upload_mb, exhibition_title, is_published, slug) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
            .bind(
              id,
              name,
              cleanText(body.bio, 1000),
              /^#[0-9a-f]{6}$/i.test(cleanText(body.color, 7)) ? cleanText(body.color, 7) : '#2ee6c8',
              /^#[0-9a-f]{6}$/i.test(cleanText(body.wall, 7)) ? cleanText(body.wall, 7) : '#26262f',
              order?.next ?? 0,
              nowIso(),
              maxArtworks,
              maxUploadMb,
              exhibitionTitle,
              isPublished,
              slug,
            )
            .run();
          break;
        } catch (error) {
          if (!isUniqueConstraintError(error)) throw error;
          const message = error instanceof Error ? error.message : '';
          if (/artists\.id|PRIMARY KEY/i.test(message) || attempt >= 5) {
            return fail(409, 'an artist room with this id already exists');
          }
          slug = await assignRoomSlug(env.DB, exhibitionTitle, name, id);
        }
      }
      return json({ artist: { id, name, slug, isPublished: isPublished === 1 } }, 201);
    }

    const artistPhotoMatch = path.match(/^\/api\/artists\/([^/]+)\/photo$/);
    if (artistPhotoMatch && (method === 'POST' || method === 'DELETE')) {
      const artistId = decodeURIComponent(artistPhotoMatch[1]);
      if (!canEditRoom(artistId)) return fail(403, 'not your room');
      const artist = await env.DB.prepare('SELECT id, photo_key FROM artists WHERE id = ?')
        .bind(artistId)
        .first<{ id: string; photo_key: string | null }>();
      if (!artist) return fail(404, 'artist room not found');
      if (method === 'DELETE') {
        await env.DB.prepare('UPDATE artists SET photo_key = NULL WHERE id = ?').bind(artistId).run();
        await deleteImage(env, artist.photo_key);
        return json({ ok: true, photo: null });
      }
      const form = await request.formData().catch(() => null);
      const file = form?.get('photo') ?? form?.get('image');
      if (!(file instanceof File) || file.size === 0) return fail(400, 'upload a photo file');
      const limits = await artistLimits(env, artistId);
      const uploaded = await readUploadedImage(file, limits.maxUploadMb);
      if ('error' in uploaded) return fail(400, uploaded.error);
      const photoKey = `artists/${artistId}/photo-${crypto.randomUUID()}.${IMAGE_TYPES[uploaded.contentType]}`;
      await storeImage(env, photoKey, uploaded.bytes, uploaded.contentType);
      await env.DB.prepare('UPDATE artists SET photo_key = ? WHERE id = ?').bind(photoKey, artistId).run();
      // Replacing the photo removes the previous object from storage.
      if (artist.photo_key && artist.photo_key !== photoKey) await deleteImage(env, artist.photo_key);
      return json({ ok: true, photo: `/api/images/${photoKey}` });
    }

    // ---- room share-card (OG) image ----------------------------------
    // The panel renders the 1200x630 card in the browser (canvas) when
    // a published room's content hash changes and uploads it here. The
    // server recomputes the hash from the database and only accepts an
    // image for the CURRENT content, so a stale or forged upload can
    // never replace the card of a room the caller does not own, and
    // the stored object always matches what /room/<slug> advertises.
    const artistOgMatch = path.match(/^\/api\/artists\/([^/]+)\/og$/);
    if (artistOgMatch && method === 'POST') {
      const artistId = decodeURIComponent(artistOgMatch[1]);
      if (!canEditRoom(artistId)) return fail(403, 'not your room');
      await ensureOgColumn(env.DB);
      const artist = await env.DB.prepare(
        'SELECT id, name, exhibition_title, slug, og_hash FROM artists WHERE id = ?',
      )
        .bind(artistId)
        .first<{ id: string; name: string; exhibition_title: string | null; slug: string | null; og_hash: string | null }>();
      if (!artist) return fail(404, 'artist room not found');
      const form = await request.formData().catch(() => null);
      const file = form?.get('image');
      const claimedHash = cleanText(form?.get('hash'), 64);
      if (!(file instanceof File) || file.size === 0) return fail(400, 'upload the rendered card image');
      if (file.size > 900_000) return fail(400, 'card image is too large');
      const hash = await currentOgHash(env.DB, artist);
      if (claimedHash !== hash) return fail(409, 'room content changed; regenerate the card');
      const bytes = await file.arrayBuffer();
      const view = new Uint8Array(bytes);
      // Trust magic bytes + parsed dimensions, not the declared type:
      // exactly one 1200x630 JPEG, as WhatsApp/Telegram expect.
      const dims = sniffImageType(view.slice(0, 16)) === 'image/jpeg' ? jpegDimensions(view) : null;
      if (!dims || dims.width !== OG_WIDTH || dims.height !== OG_HEIGHT) {
        return fail(400, `card image must be a ${OG_WIDTH}x${OG_HEIGHT} JPEG`);
      }
      const key = ogImageKey(artistId, hash);
      await storeImage(env, key, bytes, 'image/jpeg');
      await env.DB.prepare('UPDATE artists SET og_hash = ? WHERE id = ?').bind(hash, artistId).run();
      // The previous content's card is unreachable now; remove it so
      // storage holds one card per room.
      if (artist.og_hash && artist.og_hash !== hash) {
        await deleteImage(env, ogImageKey(artistId, artist.og_hash));
      }
      return json({
        ok: true,
        ogHash: hash,
        ogReady: true,
        url: artist.slug ? `/room/${artist.slug}/og.jpg?v=${hash}` : null,
      });
    }

    const artistMatch = path.match(/^\/api\/artists\/([^/]+)$/);
    if (artistMatch && method === 'PATCH') {
      const artistId = decodeURIComponent(artistMatch[1]);
      if (!canEditRoom(artistId)) return fail(403, 'not your room');
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const name = body.name === undefined ? null : cleanLine(body.name, 120) || null;
      const bio = body.bio === undefined ? null : cleanText(body.bio, 1000);
      const color = typeof body.color === 'string' && /^#[0-9a-f]{6}$/i.test(body.color) ? body.color : null;
      const wall = isAdmin && typeof body.wall === 'string' && /^#[0-9a-f]{6}$/i.test(body.wall) ? body.wall : null;
      if (!isAdmin && (body.maxArtworks !== undefined || body.maxUploadMb !== undefined)) {
        return fail(403, 'room limits are managed by Vanguardiart');
      }
      if (!isAdmin && body.isPublished !== undefined) {
        return fail(403, 'room publication is managed by Vanguardiart');
      }
      if (body.isPublished !== undefined && typeof body.isPublished !== 'boolean') {
        return fail(400, 'isPublished must be true or false');
      }
      const maxArtworks = body.maxArtworks === undefined ? undefined : parseLimitOverride(body.maxArtworks, 'artworks');
      const maxUploadMb = body.maxUploadMb === undefined ? undefined : parseLimitOverride(body.maxUploadMb, 'mb');
      if (maxArtworks === undefined && body.maxArtworks !== undefined) {
        return fail(400, 'max artworks must be a whole number between 1 and 500, or empty for the global default');
      }
      if (maxUploadMb === undefined && body.maxUploadMb !== undefined) {
        return fail(400, `max upload size must be between 0 and ${MAX_UPLOAD_MB_CAP} MB, or empty for the global default`);
      }
      const exhibitionTitle =
        body.exhibitionTitle === undefined ? undefined : cleanLine(body.exhibitionTitle, 160) || null;
      // Note: slug is deliberately not editable here — the direct room
      // link must stay stable when titles/names change.
      const current = await env.DB.prepare('SELECT max_artworks, max_upload_mb, exhibition_title, is_published FROM artists WHERE id = ?')
        .bind(artistId)
        .first<{ max_artworks: number | null; max_upload_mb: number | null; exhibition_title: string | null; is_published: number | null }>();
      if (!current) return fail(404, 'artist room not found');
      const result = await env.DB.prepare(
        `UPDATE artists SET name = COALESCE(?, name), bio = COALESCE(?, bio),
                color = COALESCE(?, color), wall = COALESCE(?, wall),
                max_artworks = ?, max_upload_mb = ?, exhibition_title = ?, is_published = ? WHERE id = ?`,
      )
        .bind(
          name, bio, color, wall,
          body.maxArtworks === undefined ? current.max_artworks : maxArtworks,
          body.maxUploadMb === undefined ? current.max_upload_mb : maxUploadMb,
          exhibitionTitle === undefined ? current.exhibition_title : exhibitionTitle,
          body.isPublished === undefined ? (current.is_published ?? 0) : body.isPublished ? 1 : 0,
          artistId,
        )
        .run() as { meta?: { changes?: number } };
      if (!result.meta?.changes) return fail(404, 'artist room not found');
      return json({ ok: true });
    }
    if (artistMatch && method === 'DELETE') {
      if (!isAdmin) return fail(403, 'not allowed for this account');
      const artistId = decodeURIComponent(artistMatch[1]);
      const works = await env.DB.prepare('SELECT image_key FROM artworks WHERE artist_id = ?')
        .bind(artistId)
        .all<{ image_key: string | null }>();
      for (const work of works.results) await deleteImage(env, work.image_key);
      await ensureOgColumn(env.DB);
      const room = await env.DB.prepare('SELECT photo_key, og_hash FROM artists WHERE id = ?')
        .bind(artistId)
        .first<{ photo_key: string | null; og_hash: string | null }>()
        .catch(() => null);
      await deleteImage(env, room?.photo_key ?? null);
      if (room?.og_hash) await deleteImage(env, ogImageKey(artistId, room.og_hash));
      await env.DB.batch([
        env.DB.prepare('DELETE FROM artworks WHERE artist_id = ?').bind(artistId),
        env.DB.prepare('UPDATE users SET artist_id = NULL WHERE artist_id = ?').bind(artistId),
        env.DB.prepare('DELETE FROM invites WHERE artist_id = ?').bind(artistId),
        env.DB.prepare('DELETE FROM artists WHERE id = ?').bind(artistId),
      ]);
      return json({ ok: true });
    }

    // ---- artworks ------------------------------------------------------
    if (method === 'POST' && path === '/api/artworks') {
      const form = await request.formData().catch(() => null);
      if (!form) return fail(400, 'multipart form required');
      const artistId = cleanText(form.get('artistId'), 80);
      if (!artistId || !canEditRoom(artistId)) return fail(403, 'not your room');
      const artist = await env.DB.prepare('SELECT id FROM artists WHERE id = ?').bind(artistId).first();
      if (!artist) return fail(404, 'artist room not found');
      const title = cleanLine(form.get('title'), 200);
      const width = positiveNumber(form.get('width'), 20);
      const height = positiveNumber(form.get('height'), 20);
      if (!title || !width || !height) return fail(400, 'title and positive width/height in meters required');
      const limits = await artistLimits(env, artistId);
      if (limits.artworkCount >= limits.maxArtworksPerArtist) {
        return fail(403, `Artwork limit reached for this artist (${limits.maxArtworksPerArtist}). Ask Vanguardiart to raise the limit or remove a painting first.`);
      }
      const sale = parsePriceAndLink(form);
      if ('error' in sale) return fail(400, sale.error);

      // Source link is rendered as a clickable href in the museum, so it
      // gets the same strict https validation as the purchase link
      // (javascript:/data: are rejected here, never stored).
      const sourceRaw = cleanText(form.get('source'), 1000);
      const sourceUrl = sourceRaw ? httpsUrl(sourceRaw) : null;
      if (sourceRaw && !sourceUrl) return fail(400, 'source link must be a valid https URL');
      let imageKey: string | null = null;
      let imageUrl: string | null = null;
      const file = form.get('image');
      if (file instanceof File && file.size > 0) {
        const uploaded = await readUploadedImage(file, limits.maxUploadMb);
        if ('error' in uploaded) return fail(400, uploaded.error);
        imageKey = `artworks/${artistId}/${crypto.randomUUID()}.${IMAGE_TYPES[uploaded.contentType]}`;
        await storeImage(env, imageKey, uploaded.bytes, uploaded.contentType);
      } else {
        imageUrl = httpsUrl(form.get('imageUrl'));
        if (!imageUrl) return fail(400, 'upload an image file or provide an https image URL');
      }

      const id = `${slugify(title) || 'artwork'}-${crypto.randomUUID().slice(0, 8)}`;
      const order = await env.DB.prepare(
        'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM artworks WHERE artist_id = ?',
      )
        .bind(artistId)
        .first<{ next: number }>();
      await env.DB.prepare(
        `INSERT INTO artworks (id, artist_id, title, title_en, author, year, technique, location, description,
                               width, height, image_key, image_url, source_url, sort_order, created_at, updated_at,
                               price_amount, price_currency, purchase_url, is_sold)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          id, artistId, title, title,
          cleanLine(form.get('author'), 200) || null,
          cleanLine(form.get('year'), 40) || null,
          cleanLine(form.get('technique'), 200) || null,
          cleanLine(form.get('location'), 200) || null,
          cleanText(form.get('description'), 2000) || null,
          width, height, imageKey, imageUrl,
          sourceUrl,
          order?.next ?? 0, nowIso(), nowIso(),
          sale.priceAmount, sale.priceCurrency, sale.purchaseUrl, sale.isSold ? 1 : 0,
        )
        .run();
      return json({ artwork: { id, artistId, title, image: imageKey ? `/api/images/${imageKey}` : imageUrl } }, 201);
    }

    const artworkMatch = path.match(/^\/api\/artworks\/([^/]+)$/);
    if (artworkMatch && (method === 'PATCH' || method === 'DELETE')) {
      const artworkId = decodeURIComponent(artworkMatch[1]);
      const existing = await env.DB.prepare('SELECT * FROM artworks WHERE id = ?')
        .bind(artworkId)
        .first<ArtworkRow>();
      // Non-owners get the same 404 as a missing artwork: no existence leak.
      if (!existing || !canEditRoom(existing.artist_id)) return fail(404, 'artwork not found');
      if (method === 'DELETE') {
        await env.DB.prepare('DELETE FROM artworks WHERE id = ?').bind(artworkId).run();
        await deleteImage(env, existing.image_key);
        return json({ ok: true });
      }
      const form = await request.formData().catch(() => null);
      if (!form) return fail(400, 'multipart form required');
      const sale = parsePriceAndLink(form, existing);
      if ('error' in sale) return fail(400, sale.error);
      const title = cleanLine(form.get('title'), 200) || existing.title;
      const sourceRaw = cleanText(form.get('source'), 1000);
      const sourceUrl = sourceRaw ? httpsUrl(sourceRaw) : existing.source_url;
      if (sourceRaw && !sourceUrl) return fail(400, 'source link must be a valid https URL');
      const width = positiveNumber(form.get('width'), 20) ?? existing.width;
      const height = positiveNumber(form.get('height'), 20) ?? existing.height;
      let imageKey = existing.image_key;
      let imageUrl = existing.image_url;
      const file = form.get('image');
      if (file instanceof File && file.size > 0) {
        const limits = await artistLimits(env, existing.artist_id);
        const uploaded = await readUploadedImage(file, limits.maxUploadMb);
        if ('error' in uploaded) return fail(400, uploaded.error);
        const newKey = `artworks/${existing.artist_id}/${crypto.randomUUID()}.${IMAGE_TYPES[uploaded.contentType]}`;
        await storeImage(env, newKey, uploaded.bytes, uploaded.contentType);
        await deleteImage(env, existing.image_key);
        imageKey = newKey;
        imageUrl = null;
      } else if (cleanText(form.get('imageUrl'), 1000)) {
        const candidate = httpsUrl(form.get('imageUrl'));
        if (!candidate) return fail(400, 'image URL must be a valid https URL');
        await deleteImage(env, existing.image_key);
        imageKey = null;
        imageUrl = candidate;
      }
      // Fields present in the form replace the stored value (empty clears
      // it); absent fields keep the existing value.
      const textField = (name: string, max: number, current: string | null): string | null =>
        form.has(name)
          ? (name === 'description' ? cleanText(form.get(name), max) : cleanLine(form.get(name), max)) || null
          : current;
      await env.DB.prepare(
        `UPDATE artworks SET title = ?, title_en = ?, author = ?, year = ?, technique = ?, location = ?, description = ?,
                width = ?, height = ?, image_key = ?, image_url = ?, source_url = ?, updated_at = ?,
                price_amount = ?, price_currency = ?, purchase_url = ?, is_sold = ?
          WHERE id = ?`,
      )
        .bind(
          title, title,
          textField('author', 200, existing.author),
          textField('year', 40, existing.year),
          textField('technique', 200, existing.technique ?? null),
          textField('location', 200, existing.location),
          textField('description', 2000, existing.description),
          width, height, imageKey, imageUrl,
          sourceUrl,
          nowIso(), sale.priceAmount, sale.priceCurrency, sale.purchaseUrl, sale.isSold ? 1 : 0, artworkId,
        )
        .run();
      return json({ ok: true, artwork: { id: artworkId, image: imageKey ? `/api/images/${imageKey}` : imageUrl } });
    }

    // ---- admin: storage gauge + users & invites ------------------------
    if (method === 'GET' && path === '/api/admin/storage') {
      if (!isAdmin) return fail(403, 'not allowed for this account');
      return storageUsage(env);
    }
    if (method === 'GET' && path === '/api/admin/settings') {
      if (!isAdmin) return fail(403, 'not allowed for this account');
      const global = await globalLimits(env);
      const rows = await env.DB.prepare(
        `SELECT a.id, a.name, a.max_artworks, a.max_upload_mb,
                (SELECT COUNT(*) FROM artworks w WHERE w.artist_id = a.id) AS artwork_count
           FROM artists a ORDER BY a.sort_order, a.name`,
      ).all<{ id: string; name: string; max_artworks: number | null; max_upload_mb: number | null; artwork_count: number }>();
      return json({
        global,
        maxUploadMbCap: MAX_UPLOAD_MB_CAP,
        artists: rows.results.map((row) => ({
          id: row.id,
          name: row.name,
          artworkCount: row.artwork_count,
          maxArtworksOverride: row.max_artworks,
          maxUploadMbOverride: row.max_upload_mb,
          effectiveMaxArtworks: row.max_artworks ?? global.maxArtworksPerArtist,
          effectiveMaxUploadMb: Math.min(row.max_upload_mb ?? global.maxUploadMb, MAX_UPLOAD_MB_CAP),
        })),
      });
    }
    if (method === 'PUT' && path === '/api/admin/settings') {
      if (!isAdmin) return fail(403, 'not allowed for this account');
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const maxArtworks = parseLimitOverride(body.maxArtworksPerArtist, 'artworks');
      const maxUploadMb = parseLimitOverride(body.maxUploadMb, 'mb');
      if (!maxArtworks) return fail(400, 'max artworks per artist must be a whole number between 1 and 500');
      if (!maxUploadMb) return fail(400, `max upload size must be between 0 and ${MAX_UPLOAD_MB_CAP} MB (Workers KV stores at most 25 MB per image)`);
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO settings (key, value, updated_at) VALUES ('max_artworks_per_artist', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        ).bind(String(maxArtworks), nowIso()),
        env.DB.prepare(
          "INSERT INTO settings (key, value, updated_at) VALUES ('max_upload_mb', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        ).bind(String(maxUploadMb), nowIso()),
      ]);
      return json({ ok: true, global: { maxArtworksPerArtist: maxArtworks, maxUploadMb } });
    }
    if (method === 'GET' && path === '/api/admin/users') {
      if (!isAdmin) return fail(403, 'not allowed for this account');
      const users = await env.DB.prepare(
        'SELECT id, email, name, role, artist_id, disabled_at, created_at FROM users ORDER BY created_at',
      ).all();
      const invites = await env.DB.prepare(
        'SELECT id, email, role, artist_id, expires_at, used_at, created_at FROM invites ORDER BY created_at DESC LIMIT 50',
      ).all();
      return json({ users: users.results, invites: invites.results });
    }
    if (method === 'POST' && path === '/api/admin/invites') {
      if (!isAdmin) return fail(403, 'not allowed for this account');
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const role: Role = body.role === 'admin' ? 'admin' : 'artist';
      const email = cleanText(body.email, 254).toLowerCase() || null;
      if (email && !isEmail(email)) return fail(400, 'valid email required');
      const artistId = role === 'artist' ? cleanText(body.artistId, 80) || null : null;
      if (role === 'artist') {
        if (!artistId) return fail(400, 'artist invites need an assigned room (artistId)');
        const artist = await env.DB.prepare('SELECT id FROM artists WHERE id = ?').bind(artistId).first();
        if (!artist) return fail(404, 'artist room not found');
      }
      const token = randomToken();
      await env.DB.prepare(
        'INSERT INTO invites (id, token_hash, email, role, artist_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
        .bind(crypto.randomUUID(), await sha256Hex(token), email, role, artistId, daysFromNow(INVITE_DAYS), nowIso())
        .run();
      // The plaintext token is returned exactly once, to the admin, who
      // shares the link with the artist (no email delivery wired yet).
      return json({ inviteUrl: `${publicOrigin(request)}/panel?invite=${token}`, expiresInDays: INVITE_DAYS }, 201);
    }
    const userMatch = path.match(/^\/api\/admin\/users\/([^/]+)$/);
    if (userMatch && method === 'PATCH') {
      if (!isAdmin) return fail(403, 'not allowed for this account');
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const artistId = body.artistId === null ? null : cleanText(body.artistId, 80) || null;
      if (artistId) {
        const artist = await env.DB.prepare('SELECT id FROM artists WHERE id = ?').bind(artistId).first();
        if (!artist) return fail(404, 'artist room not found');
      }
      const disabled = body.disabled === true ? nowIso() : body.disabled === false ? null : undefined;
      await env.DB.prepare(
        'UPDATE users SET artist_id = ?, disabled_at = COALESCE(?, disabled_at) WHERE id = ?',
      )
        .bind(artistId, disabled ?? null, decodeURIComponent(userMatch[1]))
        .run();
      if (body.disabled === false) {
        await env.DB.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?')
          .bind(decodeURIComponent(userMatch[1]))
          .run();
      }
      return json({ ok: true });
    }
    if (userMatch && method === 'DELETE') {
      if (!isAdmin) return fail(403, 'not allowed for this account');
      const targetId = decodeURIComponent(userMatch[1]);
      if (targetId === user.id) return fail(400, 'you cannot delete your own account');
      await env.DB.batch([
        env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(targetId),
        env.DB.prepare('DELETE FROM users WHERE id = ?').bind(targetId),
      ]);
      return json({ ok: true });
    }

    return fail(404, 'not found');
  } catch (error) {
    console.error('museum api error', error);
    return fail(500, 'internal error');
  }
}

async function readUploadedImage(
  file: File,
  maxUploadMb: number,
): Promise<{ bytes: ArrayBuffer; contentType: string } | { error: string }> {
  const maxBytes = Math.floor(Math.min(maxUploadMb, MAX_UPLOAD_MB_CAP) * 1024 * 1024);
  if (file.size > maxBytes) {
    return { error: `Image file is too large: ${(file.size / 1024 / 1024).toFixed(1)} MB. The limit for this artist is ${maxUploadMb} MB per artwork.` };
  }
  const bytes = await file.arrayBuffer();
  const sniffed = sniffImageType(new Uint8Array(bytes.slice(0, 16)));
  if (!sniffed || !IMAGE_TYPES[sniffed]) {
    return { error: 'only JPEG, PNG, WebP, AVIF or GIF images are accepted' };
  }
  // Trust the magic bytes, not the client-declared content type.
  return { bytes, contentType: sniffed };
}
