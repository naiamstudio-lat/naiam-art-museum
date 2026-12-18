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
  // Preview only (nft.vanguardiart.com, separate D1/KV): when '1',
  // artists cannot bypass studio moderation through the legacy direct
  // artwork/room endpoints; changes go through /api/studio requests.
  STUDIO_MODERATION?: string;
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
  // NFT/studio preview (own Pages project + D1/KV, never production).
  'nft.vanguardiart.com',
  'vanguardiart-nft-preview.pages.dev',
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
  // The NFT/studio preview keeps its own origin for invite links.
  if (forwarded === 'nft.vanguardiart.com' || host === 'nft.vanguardiart.com') {
    return 'https://nft.vanguardiart.com';
  }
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
    // Cloudflare's documented test secret (1x000...) always passes and
    // reports hostname example.com; only honor that when the test
    // secret itself is configured (local development), never in prod.
    const isTestSecret = secret.startsWith('1x0000000000000000000000000000000');
    if (
      data.hostname &&
      !OWN_HOSTS.has(data.hostname) &&
      data.hostname !== 'localhost' &&
      !(isTestSecret && data.hostname === 'example.com')
    ) return 'failed';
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

async function kvUsage(env: Env, knownKeys: readonly string[] = [], prefixes: readonly string[] = ['artworks/', 'artists/', 'og/', 'applications/', 'studio/']): Promise<{ count: number; bytes: number }> {
  if (!env.IMAGES_KV) return { count: 0, bytes: 0 };
  let bytes = 0;
  const seen = new Set<string>();
  const missingSize: string[] = [];
  // Artwork images live under artworks/, artist profile photos under artists/.
  for (const prefix of prefixes) {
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

async function r2Usage(env: Env, prefixes: readonly string[] = ['artworks/', 'artists/', 'og/', 'applications/', 'studio/']): Promise<{ count: number; bytes: number }> {
  if (!env.IMAGES) return { count: 0, bytes: 0 };
  let count = 0;
  let bytes = 0;
  for (const prefix of prefixes) {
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
  await ensureApplicationTables(env);
  const known = await env.DB.prepare(
    `SELECT image_key AS k FROM artworks WHERE image_key IS NOT NULL
     UNION ALL SELECT photo_key AS k FROM artists WHERE photo_key IS NOT NULL
     UNION ALL SELECT image_key AS k FROM artist_application_works`,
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
  const applicationImages = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM artist_application_works',
  ).first<{ n: number }>().catch(() => null);
  return json({
    backend,
    imageCount: count,
    artworkImages: uploaded?.n ?? 0,
    artistPhotos: artistPhotos?.n ?? 0,
    applicationImages: applicationImages?.n ?? 0,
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
    note: 'Counts only images stored through the panel and artist applications (paintings, artist profile photos, generated room share-card images and private application artworks). Demo paintings are static site assets and do not use this storage. Daily KV operation quotas (reads/writes) are not measured here.',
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

// ---------------------------------------------------------- room themes
//
// Artist-chosen room aesthetics (frames, walls, ceiling, floor) from
// a closed catalog — never free colors. A curated theme applies
// instantly for the owning artist; a custom material mix is saved as
// a draft and only publishes after platform approval (room-edit
// request). Visitors read the published selection from the catalog.
// The catalog and legibility rules mirror src/scene/roomTheme.ts and
// are enforced here, server-side, whatever the front-end sends.

interface RoomThemeSelection {
  themeId: string | null;
  frame: string;
  wall: string;
  ceiling: string;
  floor: string;
}
const THEME_FRAMES: Record<string, number> = {
  gold: 0.34, brass: 0.22, black: 0.008, wood: 0.07, aluminum: 0.36,
};
const THEME_WALLS: Record<string, number> = {
  graphite: 0.018, ivory: 0.82, cement: 0.2, botanical: 0.028, 'night-blue': 0.023,
};
const THEME_CEILINGS: Record<string, number> = {
  dark: 0.012, 'warm-white': 0.88, concrete: 0.15, 'botanical-dark': 0.016, night: 0.012,
};
const THEME_FLOORS = new Set(['dark-wood', 'light-oak', 'polished-gray', 'walnut', 'stone']);
const CURATED_THEMES: Record<string, Omit<RoomThemeSelection, 'themeId'>> = {
  'classic-dark': { frame: 'gold', wall: 'graphite', ceiling: 'dark', floor: 'dark-wood' },
  'white-museum': { frame: 'black', wall: 'ivory', ceiling: 'warm-white', floor: 'light-oak' },
  concrete: { frame: 'aluminum', wall: 'cement', ceiling: 'concrete', floor: 'polished-gray' },
  botanical: { frame: 'brass', wall: 'botanical', ceiling: 'botanical-dark', floor: 'walnut' },
};
const DEFAULT_THEME: RoomThemeSelection = { themeId: 'classic-dark', ...CURATED_THEMES['classic-dark'] };

interface RoomThemeRow {
  artist_id: string;
  theme_id: string | null;
  frame_id: string;
  wall_id: string;
  ceiling_id: string;
  floor_id: string;
  draft_json: string | null;
}

async function ensureRoomThemes(env: Env): Promise<void> {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS room_themes (
    artist_id TEXT PRIMARY KEY,
    theme_id TEXT,
    frame_id TEXT NOT NULL DEFAULT 'gold',
    wall_id TEXT NOT NULL DEFAULT 'graphite',
    ceiling_id TEXT NOT NULL DEFAULT 'dark',
    floor_id TEXT NOT NULL DEFAULT 'dark-wood',
    draft_json TEXT,
    updated_at TEXT NOT NULL DEFAULT ''
  )`).run();
}

function themeFromRow(row: RoomThemeRow | undefined): RoomThemeSelection {
  if (!row) return { ...DEFAULT_THEME };
  const selection: RoomThemeSelection = {
    themeId: row.theme_id && CURATED_THEMES[row.theme_id] ? row.theme_id : null,
    frame: THEME_FRAMES[row.frame_id] !== undefined ? row.frame_id : DEFAULT_THEME.frame,
    wall: THEME_WALLS[row.wall_id] !== undefined ? row.wall_id : DEFAULT_THEME.wall,
    ceiling: THEME_CEILINGS[row.ceiling_id] !== undefined ? row.ceiling_id : DEFAULT_THEME.ceiling,
    floor: THEME_FLOORS.has(row.floor_id) ? row.floor_id : DEFAULT_THEME.floor,
  };
  return selection;
}

function parseThemeDraft(row: RoomThemeRow | undefined): Omit<RoomThemeSelection, 'themeId'> | null {
  if (!row?.draft_json) return null;
  try {
    const parsed = JSON.parse(row.draft_json) as Record<string, unknown>;
    const draft = {
      frame: String(parsed.frame ?? ''),
      wall: String(parsed.wall ?? ''),
      ceiling: String(parsed.ceiling ?? ''),
      floor: String(parsed.floor ?? ''),
    };
    return themeProblem(draft) ? null : draft;
  } catch {
    return null;
  }
}

/** Legibility rules; returns the blocking reason or null when allowed. */
function themeProblem(selection: Omit<RoomThemeSelection, 'themeId'>): string | null {
  const frame = THEME_FRAMES[selection.frame];
  const wall = THEME_WALLS[selection.wall];
  const ceiling = THEME_CEILINGS[selection.ceiling];
  if (frame === undefined || wall === undefined || ceiling === undefined || !THEME_FLOORS.has(selection.floor)) {
    return 'material outside the catalog';
  }
  if (Math.abs(frame - wall) < 0.1) {
    return 'frame and wall end up the same tone; pick a frame with more contrast';
  }
  if (selection.floor === 'polished-gray' && selection.wall === 'ivory') {
    return 'a polished floor with ivory walls washes out the artworks';
  }
  if ((wall < 0.1 && ceiling > 0.25) || (wall > 0.5 && ceiling < 0.35)) {
    return 'the ceiling must follow the wall tone';
  }
  return null;
}

async function roomThemeRow(env: Env, artistId: string): Promise<RoomThemeRow | undefined> {
  await ensureRoomThemes(env);
  return (await env.DB.prepare('SELECT * FROM room_themes WHERE artist_id = ?')
    .bind(artistId).first<RoomThemeRow>()) ?? undefined;
}

async function upsertRoomTheme(
  env: Env,
  artistId: string,
  selection: RoomThemeSelection,
  draft: Omit<RoomThemeSelection, 'themeId'> | null,
): Promise<void> {
  await ensureRoomThemes(env);
  await env.DB.prepare(
    `INSERT INTO room_themes (artist_id, theme_id, frame_id, wall_id, ceiling_id, floor_id, draft_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(artist_id) DO UPDATE SET theme_id = excluded.theme_id,
       frame_id = excluded.frame_id, wall_id = excluded.wall_id,
       ceiling_id = excluded.ceiling_id, floor_id = excluded.floor_id,
       draft_json = excluded.draft_json, updated_at = excluded.updated_at`,
  ).bind(
    artistId, selection.themeId, selection.frame, selection.wall,
    selection.ceiling, selection.floor,
    draft ? JSON.stringify(draft) : null, nowIso(),
  ).run();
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
  await ensureRoomThemes(env);
  const themeRows = await env.DB.prepare('SELECT * FROM room_themes').all<RoomThemeRow>();
  const themeByArtist = new Map(themeRows.results.map((row) => [row.artist_id, themeFromRow(row)]));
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
        // Published room aesthetics; visitors always see the approved
        // selection (drafts and pending mixes never reach the catalog).
        theme: themeByArtist.get(a.id) ?? { ...DEFAULT_THEME },
        ...(ogState.get(a.id) ?? {}),
      })),
      artworks: artworks.results.filter((w) => visibleIds.has(w.artist_id)).map(artworkToCatalog),
    },
    200,
    // Never cache: publish/hide toggles must reflect on the next reload.
    { 'cache-control': 'no-store', vary: 'Cookie' },
  );
}


// ------------------------------------------------------------- studio mode
//
// Moderated studio for the nft.vanguardiart.com preview (separate
// Pages project with its own D1/KV; production never sets
// STUDIO_MODERATION and has no studio rows). Visitors keep reading the
// public catalog (published rooms/artworks only). Artists work on
// studio_artworks drafts and studio_requests; nothing they submit
// reaches the real artworks/artists tables until the platform (admin)
// approves the request. The front-end syncs its whole studio state via
// POST /api/studio/state, so every transition is re-validated here
// against the database — the submitted state is a proposal, never
// trusted. Unapproved images live under studio/ keys and are served
// only through the session-gated /api/studio/image route (and the
// /api/images gate below re-checks studio/ keys the same way).

type StudioArtworkStatus = 'draft' | 'review' | 'published' | 'rejected';
type StudioRequestType = 'artwork-new' | 'artwork-edit' | 'room-edit';
type StudioRequestStatus = 'review' | 'approved' | 'rejected' | 'changes';
type NftIntent = 'none' | 'certificate' | 'license';

interface StudioArtworkRow {
  id: string; artist_id: string; title: string; technique: string; year: string;
  description: string; price_text: string; image_key: string | null; image_url: string | null;
  status: StudioArtworkStatus; sold: number; nft_intent: NftIntent; note: string;
  width: number; height: number; created_at: string; updated_at: string;
}
interface StudioRequestRow {
  id: string; artist_id: string; type: StudioRequestType; artwork_id: string | null;
  status: StudioRequestStatus; note: string; seen: number; payload_json: string | null;
  image_key: string | null; created_at: number; updated_at: number; reviewed_by: string | null;
}
interface NftRecordRow {
  artwork_id: string; artist_id: string; model: string | null; chain: string | null;
  tx: string | null; collection: string | null; contract_hash: string | null;
  contract_text: string | null; wallet: string | null; acceptance_json: string | null;
  updated_at: string;
}

class StudioHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
function studioFail(status: number, message: string): never {
  throw new StudioHttpError(status, message);
}

async function ensureStudioTables(env: Env): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS studio_artworks (
      id TEXT PRIMARY KEY,
      artist_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      technique TEXT NOT NULL DEFAULT '',
      year TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      price_text TEXT NOT NULL DEFAULT '',
      image_key TEXT,
      image_url TEXT,
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','review','published','rejected')),
      sold INTEGER NOT NULL DEFAULT 0,
      nft_intent TEXT NOT NULL DEFAULT 'none' CHECK (nft_intent IN ('none','certificate','license')),
      note TEXT NOT NULL DEFAULT '',
      width REAL NOT NULL DEFAULT 1.3,
      height REAL NOT NULL DEFAULT 0.95,
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    )`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_studio_artworks_artist ON studio_artworks(artist_id, status)'),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS studio_requests (
      id TEXT PRIMARY KEY,
      artist_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('artwork-new','artwork-edit','room-edit')),
      artwork_id TEXT,
      status TEXT NOT NULL DEFAULT 'review' CHECK (status IN ('review','approved','rejected','changes')),
      note TEXT NOT NULL DEFAULT '',
      seen INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT,
      image_key TEXT,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      reviewed_by TEXT
    )`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_studio_requests_artist ON studio_requests(artist_id, status, created_at)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_studio_requests_artwork ON studio_requests(artwork_id, status)'),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS nft_records (
      artwork_id TEXT PRIMARY KEY,
      artist_id TEXT NOT NULL,
      model TEXT,
      chain TEXT,
      tx TEXT,
      collection TEXT,
      contract_hash TEXT,
      contract_text TEXT,
      wallet TEXT,
      acceptance_json TEXT,
      updated_at TEXT NOT NULL DEFAULT ''
    )`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_nft_records_artist ON nft_records(artist_id)'),
  ]);
}

const STUDIO_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const STUDIO_MAX_ARTWORKS = 100;
const STUDIO_MAX_REQUESTS = 200;
const STUDIO_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const STUDIO_MAX_PENDING_IMAGES = 12;
const STUDIO_MAX_PENDING_BYTES = 24 * 1024 * 1024;
const STUDIO_PAYLOAD_KEYS = new Set([
  'title', 'technique', 'year', 'desc', 'price', 'img', 'photo', 'bio', 'artist',
  'nftIntent', 'width', 'height',
  // Custom room-theme mix under review, with the published selection
  // it would replace (before/after for the platform).
  'themeFrame', 'themeWall', 'themeCeiling', 'themeFloor',
  'themeBeforeFrame', 'themeBeforeWall', 'themeBeforeCeiling', 'themeBeforeFloor',
]);

function studioString(value: unknown, max: number, field: string, line = true): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') studioFail(400, `${field} must be text`);
  return line ? cleanLine(value, max) : cleanText(value, max);
}
function studioBool(value: unknown, field: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') studioFail(400, `${field} must be true or false`);
  return value;
}
function studioDimension(value: unknown, fallback: number, field: string): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = positiveNumber(value, 20);
  if (n === null) studioFail(400, `${field} must be a positive number of at most 20`);
  return n;
}
function studioNftIntent(value: unknown): NftIntent {
  if (value === undefined || value === null || value === '') return 'none';
  if (value === 'none' || value === 'certificate' || value === 'license') return value;
  return studioFail(400, 'nftIntent must be none, certificate or license');
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse a free-text price ("USD 1.200", "0,5 ETH") into amount+currency. */
function parseStudioPrice(text: string): { amount: number; currency: string } | null {
  const raw = cleanLine(text, 40);
  if (!raw) return null;
  const match =
    raw.match(/^(USD|EUR|ARS|ETH|SOL|POL)\s*([\d.,]+)$/i) ??
    raw.match(/^([\d.,]+)\s*(USD|EUR|ARS|ETH|SOL|POL)$/i);
  if (!match) return null;
  const currency = (match[1].match(/^[A-Za-z]{3}$/) ? match[1] : match[2]).toUpperCase();
  let digits = match[1].match(/^[A-Za-z]{3}$/) ? match[2] : match[1];
  if (digits.includes('.') && digits.includes(',')) {
    // Last separator is the decimal one, the other groups thousands.
    const decimal = digits.lastIndexOf('.') > digits.lastIndexOf(',') ? '.' : ',';
    digits = digits.replace(decimal === '.' ? /,/g : /\./g, '').replace(decimal, '.');
  } else if (/^\d{1,3}([.,]\d{3})+$/.test(digits)) {
    digits = digits.replace(/[.,]/g, ''); // thousands groups: 1.200 / 1,200
  } else {
    digits = digits.replace(',', '.');
  }
  const amount = Number(digits);
  if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000_000_000) return null;
  return { amount, currency };
}
function studioPriceText(row: ArtworkRow): string {
  return row.price_amount !== null && row.price_amount !== undefined
    ? `${row.price_currency ?? 'USD'} ${row.price_amount}`
    : '';
}

interface StudioImageRef {
  imageKey: string | null;
  imageUrl: string | null;
  pending?: { key: string; bytes: ArrayBuffer; contentType: string };
}
const NO_IMAGE: StudioImageRef = { imageKey: null, imageUrl: null };
function imageRefEquals(a: StudioImageRef, b: StudioImageRef): boolean {
  // A freshly uploaded data URL is always a change, even though its
  // deterministic studio key may match the stored one.
  if (a.pending || b.pending) return false;
  if (a.imageKey || b.imageKey) return a.imageKey !== null && a.imageKey === b.imageKey;
  return (a.imageUrl ?? '') === (b.imageUrl ?? '');
}

interface StudioLoad {
  targetArtistId: string;
  room: ArtistRow;
  real: ArtworkRow[];
  studio: StudioArtworkRow[];
  requests: StudioRequestRow[];
  nft: NftRecordRow[];
  realById: Map<string, ArtworkRow>;
  studioById: Map<string, StudioArtworkRow>;
  requestsById: Map<string, StudioRequestRow>;
  nftByArtwork: Map<string, NftRecordRow>;
  referencedKeys: Set<string>;
  pendingImages: { count: number; bytes: number };
}

/** The room a studio session works on: the artist's own, else (admin) Iván's or the first. */
async function studioTargetArtistId(env: Env, user: User): Promise<string> {
  if (user.role === 'artist') {
    if (!user.artist_id) studioFail(403, 'this account has no artist room');
    return user.artist_id;
  }
  const ivan = await env.DB.prepare('SELECT id FROM artists WHERE id = ?')
    .bind('ivan-faleschini').first<{ id: string }>();
  if (ivan) return ivan.id;
  const first = await env.DB.prepare('SELECT id FROM artists ORDER BY sort_order, name LIMIT 1')
    .first<{ id: string }>();
  if (!first) studioFail(404, 'no artist room exists yet');
  return first.id;
}

async function loadStudio(env: Env, user: User): Promise<StudioLoad> {
  await ensureStudioTables(env);
  const targetArtistId = await studioTargetArtistId(env, user);
  const room = await env.DB.prepare(
    'SELECT id, name, bio, color, wall, sort_order, exhibition_title, is_published, photo_key, slug FROM artists WHERE id = ?',
  ).bind(targetArtistId).first<ArtistRow>();
  if (!room) studioFail(404, 'artist room not found');
  const [real, studio, requests, nft] = await Promise.all([
    env.DB.prepare('SELECT * FROM artworks WHERE artist_id = ? ORDER BY sort_order, title, id')
      .bind(targetArtistId).all<ArtworkRow>(),
    env.DB.prepare('SELECT * FROM studio_artworks WHERE artist_id = ? ORDER BY created_at, id')
      .bind(targetArtistId).all<StudioArtworkRow>(),
    user.role === 'admin'
      ? env.DB.prepare('SELECT * FROM studio_requests ORDER BY created_at DESC, id DESC LIMIT 500')
          .all<StudioRequestRow>()
      : env.DB.prepare('SELECT * FROM studio_requests WHERE artist_id = ? ORDER BY created_at DESC, id DESC LIMIT 500')
          .bind(targetArtistId).all<StudioRequestRow>(),
    env.DB.prepare('SELECT * FROM nft_records WHERE artist_id = ?')
      .bind(targetArtistId).all<NftRecordRow>(),
  ]);
  const referencedKeys = new Set<string>();
  for (const row of real.results) if (row.image_key) referencedKeys.add(row.image_key);
  for (const row of studio.results) if (row.image_key) referencedKeys.add(row.image_key);
  for (const row of requests.results) if (row.image_key) referencedKeys.add(row.image_key);
  if (room.photo_key) referencedKeys.add(room.photo_key);
  return {
    targetArtistId,
    room,
    real: real.results,
    studio: studio.results,
    requests: requests.results,
    nft: nft.results,
    realById: new Map(real.results.map((row) => [row.id, row])),
    studioById: new Map(studio.results.map((row) => [row.id, row])),
    requestsById: new Map(requests.results.map((row) => [row.id, row])),
    nftByArtwork: new Map(nft.results.map((row) => [row.artwork_id, row])),
    referencedKeys,
    pendingImages: { count: 0, bytes: 0 },
  };
}

/**
 * Resolve a submitted image value into a stored reference. Data URLs
 * are decoded, size-capped and magic-byte sniffed (SVG never passes:
 * it has no raster magic bytes); the bytes are only written to KV/R2
 * after every authorization check in the sync has passed. References
 * to already-stored images must point at objects this artist/admin
 * already owns — a client cannot adopt another room's image key.
 */
function resolveStudioImage(
  load: StudioLoad,
  user: User,
  raw: unknown,
  kind: 'artwork' | 'request' | 'room',
  ownerId: string,
  ownerArtistId: string,
  field: string,
): StudioImageRef {
  if (raw === undefined || raw === null || raw === '') return NO_IMAGE;
  if (typeof raw !== 'string') studioFail(400, `${field} must be an image reference`);
  const value = raw.trim();
  if (!value) return NO_IMAGE;

  if (value.startsWith('data:')) {
    const match = value.match(/^data:image\/(?:jpeg|png|webp|avif|gif);base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!match) studioFail(400, `${field} must be a JPEG, PNG, WebP, AVIF or GIF image`);
    const base64 = match[1];
    if (base64.length > Math.ceil(STUDIO_MAX_IMAGE_BYTES / 3) * 4 + 4) {
      studioFail(400, `${field} is larger than 8 MB`);
    }
    let bytes: Uint8Array;
    try {
      bytes = fromBase64(base64);
    } catch {
      return studioFail(400, `${field} is not valid base64`);
    }
    if (bytes.byteLength === 0 || bytes.byteLength > STUDIO_MAX_IMAGE_BYTES) {
      studioFail(400, `${field} must be between 1 byte and 8 MB`);
    }
    const contentType = sniffImageType(bytes.slice(0, 16));
    if (!contentType || !IMAGE_TYPES[contentType]) {
      studioFail(400, `${field} must be a JPEG, PNG, WebP, AVIF or GIF image`);
    }
    load.pendingImages.count += 1;
    load.pendingImages.bytes += bytes.byteLength;
    if (load.pendingImages.count > STUDIO_MAX_PENDING_IMAGES ||
        load.pendingImages.bytes > STUDIO_MAX_PENDING_BYTES) {
      studioFail(400, 'too many new images in one sync');
    }
    const key = `studio/${ownerArtistId}/${kind}-${ownerId}.${IMAGE_TYPES[contentType]}`;
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    return { imageKey: key, imageUrl: null, pending: { key, bytes: buffer, contentType } };
  }

  const studioImage = value.match(/^\/api\/studio\/image\/(?:(artwork|request)\/)?([A-Za-z0-9_-]{1,80})$/);
  if (studioImage) {
    const rowKind = studioImage[1] ?? 'request';
    const row = rowKind === 'artwork'
      ? load.studioById.get(studioImage[2])
      : load.requestsById.get(studioImage[2]);
    if (!row || !row.image_key || (user.role !== 'admin' && row.artist_id !== user.artist_id)) {
      studioFail(400, `${field} references an unknown studio image`);
    }
    return { imageKey: row.image_key, imageUrl: null };
  }

  if (value.startsWith('/api/images/')) {
    let key = '';
    try {
      key = decodeURIComponent(value.slice('/api/images/'.length));
    } catch {
      studioFail(400, `${field} references an unknown image`);
    }
    if (!/^(artworks|artists|studio)\/[A-Za-z0-9][A-Za-z0-9/_.-]*$/.test(key) || key.includes('..')) {
      studioFail(400, `${field} references an unknown image`);
    }
    const ownStudioKey = key.startsWith(`studio/${ownerArtistId}/`);
    if (!load.referencedKeys.has(key) && !ownStudioKey && user.role !== 'admin') {
      studioFail(400, `${field} references an image of another room`);
    }
    if (user.role === 'admin' && !load.referencedKeys.has(key) && !key.startsWith('studio/')) {
      studioFail(400, `${field} references an unknown image`);
    }
    return { imageKey: key, imageUrl: null };
  }

  const external = httpsUrl(value);
  if (external) return { imageKey: null, imageUrl: external };
  // Seed/static paths already used by the preview (studio-preview/…)
  // and same-origin absolute paths; never protocol-relative or ../.
  if (/^\/?[A-Za-z0-9][A-Za-z0-9/_.-]*\.(?:jpe?g|png|webp|avif|gif)$/i.test(value) && !value.includes('..')) {
    return { imageKey: null, imageUrl: value };
  }
  return studioFail(400, `${field} must be an uploaded image or an https image URL`);
}

function parseStudioPayload(raw: unknown): Record<string, string> | null {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) studioFail(400, 'request payload must be an object or null');
  const payload: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!STUDIO_PAYLOAD_KEYS.has(key)) continue; // allowlist: drop the rest
    if (key === 'img' || key === 'photo') {
      if (value !== undefined && value !== null && typeof value !== 'string') {
        studioFail(400, `payload ${key} must be an image reference`);
      }
      payload[key] = typeof value === 'string' ? value.trim() : '';
      continue;
    }
    if (key === 'nftIntent') {
      payload[key] = studioNftIntent(value);
      continue;
    }
    if (key === 'width' || key === 'height') {
      payload[key] = String(studioDimension(value, key === 'width' ? 1.3 : 0.95, `payload ${key}`));
      continue;
    }
    const max = key === 'desc' || key === 'bio' ? 2000 : key === 'price' ? 40 : key === 'year' ? 40 : 200;
    payload[key] = studioString(value, max, `payload ${key}`, key !== 'desc' && key !== 'bio');
  }
  return payload;
}

/** Image reference stored inside a request row (payload + image_key). */
function storedRequestImage(row: StudioRequestRow, payload: Record<string, string> | null): StudioImageRef {
  if (row.image_key) return { imageKey: row.image_key, imageUrl: null };
  const raw = (row.type === 'room-edit' ? payload?.photo : payload?.img) ?? '';
  if (!raw) return NO_IMAGE;
  if (raw.startsWith('/api/images/')) {
    return { imageKey: raw.slice('/api/images/'.length), imageUrl: null };
  }
  return { imageKey: null, imageUrl: raw };
}
function parseStoredPayload(row: StudioRequestRow): Record<string, string> | null {
  if (!row.payload_json) return null;
  try {
    const parsed = JSON.parse(row.payload_json) as unknown;
    return isRecord(parsed) ? (parsed as Record<string, string>) : null;
  } catch {
    return null;
  }
}

function studioNftView(record: NftRecordRow | undefined): Record<string, unknown> | null {
  // An acceptance-only record (contract signed, nothing minted yet)
  // must not read as "NFT created" in the studio.
  if (!record || (!record.chain && !record.tx && !record.collection)) return null;
  return {
    model: record.model ?? '',
    chain: record.chain ?? '',
    tx: record.tx ?? null,
    collection: record.collection ?? null,
  };
}

/**
 * Authoritative studio state. Published artworks come from the real
 * artworks table (a studio row with the same id only contributes
 * nftIntent/note); drafts/review/rejected come from studio_artworks.
 * With no studio rows yet this simply derives the published room.
 */
async function studioState(env: Env, user: User): Promise<Record<string, unknown>> {
  const load = await loadStudio(env, user);
  const artworks: Record<string, unknown>[] = [];
  for (const row of load.real) {
    const studio = load.studioById.get(row.id);
    const record = load.nftByArtwork.get(row.id);
    artworks.push({
      id: row.id,
      title: row.title,
      technique: row.technique ?? '',
      year: row.year ?? '',
      desc: row.description ?? '',
      price: studioPriceText(row) || studio?.price_text || '',
      img: row.image_key ? `/api/images/${row.image_key}` : (row.image_url ?? ''),
      status: 'published',
      sold: row.is_sold === 1,
      nftIntent: studio?.nft_intent ??
        (record?.model === 'certificate' || record?.model === 'license' ? record.model : 'none'),
      nft: studioNftView(record),
      note: studio?.note ?? '',
      width: row.width,
      height: row.height,
    });
  }
  for (const row of load.studio) {
    if (load.realById.has(row.id)) continue; // real published row wins
    const record = load.nftByArtwork.get(row.id);
    artworks.push({
      id: row.id,
      title: row.title,
      technique: row.technique,
      year: row.year,
      desc: row.description,
      price: row.price_text,
      img: row.image_key
        ? (row.status === 'published'
            ? `/api/images/${row.image_key}`
            : `/api/studio/image/artwork/${row.id}`)
        : (row.image_url ?? ''),
      status: row.status,
      sold: row.sold === 1,
      nftIntent: row.nft_intent,
      nft: studioNftView(record),
      note: row.note,
      width: row.width,
      height: row.height,
    });
  }
  const requests = load.requests.map((row) => {
    const payload = parseStoredPayload(row);
    if (payload) {
      const field = row.type === 'room-edit' ? 'photo' : 'img';
      if (row.image_key) payload[field] = `/api/studio/image/request/${row.id}`;
      else if (payload.image_url) payload[field] = payload.image_url;
      delete payload.image_url;
    }
    return {
      id: row.id,
      type: row.type,
      artworkId: row.artwork_id,
      artistId: row.artist_id,
      status: row.status,
      at: row.created_at,
      note: row.note,
      seen: row.seen === 1,
      payload,
    };
  });
  const themeRow = await roomThemeRow(env, load.targetArtistId);
  return {
    role: user.role === 'admin' ? 'platform' : 'artist',
    room: {
      id: load.room.id,
      title: load.room.exhibition_title ?? load.room.name,
      artist: load.room.name,
      bio: load.room.bio,
      photo: load.room.photo_key ? `/api/images/${load.room.photo_key}` : '',
      slug: load.room.slug ?? '',
      theme: themeFromRow(themeRow),
      themeDraft: parseThemeDraft(themeRow),
    },
    artworks,
    requests,
  };
}

async function serveStoredImage(env: Env, key: string, cacheControl: string): Promise<Response> {
  const headers = (contentType: string): Record<string, string> => ({
    'content-type': contentType,
    'cache-control': cacheControl,
    'x-content-type-options': 'nosniff',
  });
  if (env.IMAGES) {
    const object = await env.IMAGES.get(key);
    if (object) {
      return new Response(object.body, {
        headers: headers(object.httpMetadata?.contentType ?? 'application/octet-stream'),
      });
    }
  }
  if (env.IMAGES_KV) {
    const { value, metadata } = await env.IMAGES_KV.getWithMetadata(key, 'arrayBuffer');
    if (value) {
      const sniffed = sniffImageType(new Uint8Array(value.slice(0, 16)));
      return new Response(value, {
        headers: headers(metadata?.contentType ?? sniffed ?? 'application/octet-stream'),
      });
    }
  }
  return fail(404, 'image not found');
}

/** Session-gated image for unapproved studio artworks/requests. */
async function studioImage(env: Env, user: User, kind: string, id: string): Promise<Response> {
  await ensureStudioTables(env);
  if (!STUDIO_ID_RE.test(id)) return fail(404, 'image not found');
  const row = kind === 'artwork'
    ? await env.DB.prepare('SELECT artist_id, image_key FROM studio_artworks WHERE id = ?')
        .bind(id).first<{ artist_id: string; image_key: string | null }>()
    : await env.DB.prepare('SELECT artist_id, image_key FROM studio_requests WHERE id = ?')
        .bind(id).first<{ artist_id: string; image_key: string | null }>();
  // Another artist's unapproved image is indistinguishable from missing.
  if (!row || !row.image_key || (user.role !== 'admin' && row.artist_id !== user.artist_id)) {
    return fail(404, 'image not found');
  }
  return serveStoredImage(env, row.image_key, 'no-store');
}

interface NormNft { model: string; chain: string; tx: string | null; collection: string | null }
interface NormArtwork {
  id: string; title: string; technique: string; year: string; desc: string; price: string;
  img: StudioImageRef; status: StudioArtworkStatus; sold: boolean; nftIntent: NftIntent;
  note: string; width: number; height: number; nft: NormNft | null;
}
interface NormRequest {
  id: string; type: StudioRequestType; artworkId: string | null; status: StudioRequestStatus;
  at: number; note: string; seen: boolean;
  payload: Record<string, string> | null; payloadImage: StudioImageRef;
}
interface NormRoom { title: string; artist: string; bio: string; photo: StudioImageRef }

function normalizeNft(raw: unknown): NormNft | null {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) studioFail(400, 'nft must be an object or null');
  const model = studioString(raw.model, 40, 'nft model');
  if (!['certificate', 'license', 'deferred'].includes(model)) {
    studioFail(400, 'nft model must be certificate, license or deferred');
  }
  const tx = raw.tx === undefined || raw.tx === null || raw.tx === '' ? null : studioString(raw.tx, 80, 'nft tx');
  if (tx !== null && !/^0x[0-9a-fA-F]{64}$/.test(tx)) studioFail(400, 'nft tx must be a transaction hash');
  const collection = raw.collection === undefined || raw.collection === null || raw.collection === ''
    ? null
    : studioString(raw.collection, 60, 'nft collection');
  if (collection !== null && !/^0x[0-9a-fA-F]{40}$/.test(collection)) {
    studioFail(400, 'nft collection must be a contract address');
  }
  return { model, chain: studioString(raw.chain, 40, 'nft chain'), tx, collection };
}

function normalizeArtwork(load: StudioLoad, user: User, raw: unknown): NormArtwork {
  if (!isRecord(raw)) studioFail(400, 'each artwork must be an object');
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!STUDIO_ID_RE.test(id)) studioFail(400, 'artwork id is invalid');
  const status = raw.status;
  if (status !== 'draft' && status !== 'review' && status !== 'published' && status !== 'rejected') {
    studioFail(400, 'artwork status is invalid');
  }
  const title = studioString(raw.title, 200, 'artwork title');
  if (!title) studioFail(400, 'artwork title is required');
  return {
    id,
    title,
    technique: studioString(raw.technique, 200, 'artwork technique'),
    year: studioString(raw.year, 40, 'artwork year'),
    desc: studioString(raw.desc, 2000, 'artwork description', false),
    price: studioString(raw.price, 40, 'artwork price'),
    img: resolveStudioImage(load, user, raw.img, 'artwork', id, load.targetArtistId, 'artwork image'),
    status,
    sold: studioBool(raw.sold, 'artwork sold'),
    nftIntent: studioNftIntent(raw.nftIntent),
    note: studioString(raw.note, 1000, 'artwork note', false),
    width: studioDimension(raw.width, 1.3, 'artwork width'),
    height: studioDimension(raw.height, 0.95, 'artwork height'),
    nft: normalizeNft(raw.nft),
  };
}

function normalizeRequest(load: StudioLoad, user: User, raw: unknown): NormRequest {
  if (!isRecord(raw)) studioFail(400, 'each request must be an object');
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!STUDIO_ID_RE.test(id)) studioFail(400, 'request id is invalid');
  const type = raw.type;
  if (type !== 'artwork-new' && type !== 'artwork-edit' && type !== 'room-edit') {
    studioFail(400, 'request type is invalid');
  }
  const status = raw.status;
  if (status !== 'review' && status !== 'approved' && status !== 'rejected' && status !== 'changes') {
    studioFail(400, 'request status is invalid');
  }
  let artworkId: string | null = null;
  if (raw.artworkId !== undefined && raw.artworkId !== null && raw.artworkId !== '') {
    const rawArtworkId = raw.artworkId;
    if (typeof rawArtworkId !== 'string' || !STUDIO_ID_RE.test(rawArtworkId.trim())) {
      studioFail(400, 'request artworkId is invalid');
    }
    artworkId = rawArtworkId.trim();
  }
  if (type === 'room-edit' && artworkId !== null) studioFail(400, 'room-edit requests have no artworkId');
  if (type !== 'room-edit' && artworkId === null) studioFail(400, 'artwork requests need an artworkId');
  const payload = parseStudioPayload(raw.payload);
  const existing = load.requestsById.get(id);
  const ownerArtistId = existing?.artist_id ?? load.targetArtistId;
  const imageField = type === 'room-edit' ? 'photo' : 'img';
  const payloadImage = payload
    ? resolveStudioImage(load, user, payload[imageField], 'request', id, ownerArtistId, 'request image')
    : NO_IMAGE;
  if (payload) {
    // The irrelevant image field never carries bytes into storage.
    delete payload[type === 'room-edit' ? 'img' : 'photo'];
    if (type === 'room-edit' && !payload.title) studioFail(400, 'room-edit payload needs a title');
    if (type === 'artwork-edit' && !payload.title) studioFail(400, 'artwork-edit payload needs a title');
    if (type === 'artwork-new' && payload.title !== undefined && !payload.title) {
      studioFail(400, 'artwork-new payload needs a title');
    }
    if (type === 'room-edit' && payloadImage.imageUrl && !payloadImage.imageKey &&
        payloadImage.imageUrl !== (load.room.photo_key ? `/api/images/${load.room.photo_key}` : '')) {
      // artists.photo_key can only hold a stored object, not a URL.
      studioFail(400, 'room photo must be an uploaded image');
    }
  }
  if (type !== 'artwork-new' && !payload) studioFail(400, `${type} requests need a payload`);
  const at = typeof raw.at === 'number' && Number.isFinite(raw.at) ? Math.floor(raw.at) : Date.now();
  return {
    id, type, artworkId, status, at,
    note: studioString(raw.note, 1000, 'request note', false),
    seen: studioBool(raw.seen, 'request seen'),
    payload, payloadImage,
  };
}

function normalizeRoom(load: StudioLoad, user: User, raw: unknown): NormRoom {
  if (!isRecord(raw)) studioFail(400, 'state.room is required');
  return {
    title: studioString(raw.title, 160, 'room title'),
    artist: studioString(raw.artist, 120, 'room artist'),
    bio: studioString(raw.bio, 1000, 'room bio', false),
    photo: resolveStudioImage(load, user, raw.photo, 'room', load.targetArtistId, load.targetArtistId, 'room photo'),
  };
}

/** Payload as stored: image bytes/keys live in image_key, URL in image_url. */
function storedPayloadJson(request: NormRequest): string | null {
  if (!request.payload) return null;
  const payload = { ...request.payload };
  const field = request.type === 'room-edit' ? 'photo' : 'img';
  payload[field] = request.payloadImage.imageUrl ?? '';
  if (request.payloadImage.imageUrl) payload.image_url = request.payloadImage.imageUrl;
  return JSON.stringify(payload);
}
function payloadEqualsStored(request: NormRequest, row: StudioRequestRow): boolean {
  const stored = parseStoredPayload(row);
  if (!request.payload && !stored) return true;
  if (!request.payload || !stored) return false;
  for (const key of STUDIO_PAYLOAD_KEYS) {
    if (key === 'img' || key === 'photo') continue;
    if ((request.payload[key] ?? '') !== (stored[key] ?? '')) return false;
  }
  return imageRefEquals(request.payloadImage, storedRequestImage(row, stored));
}

function artworkMatchesReal(artwork: NormArtwork, real: ArtworkRow, studio: StudioArtworkRow | undefined): boolean {
  const price = parseStudioPrice(artwork.price);
  const priceOk = artwork.price === studioPriceText(real) ||
    (!artwork.price && real.price_amount === null) ||
    (price !== null && real.price_amount !== null && price.amount === real.price_amount &&
      price.currency === (real.price_currency ?? 'USD')) ||
    (price === null && artwork.price !== '' && artwork.price === (studio?.price_text ?? ''));
  return artwork.title === real.title &&
    artwork.technique === (real.technique ?? '') &&
    artwork.year === (real.year ?? '') &&
    artwork.desc === (real.description ?? '') &&
    priceOk &&
    artwork.width === real.width && artwork.height === real.height &&
    imageRefEquals(artwork.img, { imageKey: real.image_key, imageUrl: real.image_url });
}
function artworkMatchesStudio(artwork: NormArtwork, row: StudioArtworkRow): boolean {
  return artwork.title === row.title && artwork.technique === row.technique &&
    artwork.year === row.year && artwork.desc === row.description &&
    artwork.price === row.price_text && artwork.sold === (row.sold === 1) &&
    artwork.nftIntent === row.nft_intent && artwork.width === row.width &&
    artwork.height === row.height &&
    imageRefEquals(artwork.img, { imageKey: row.image_key, imageUrl: row.image_url });
}

interface ArtworkFields {
  title: string; technique: string; year: string; desc: string; price: string;
  img: StudioImageRef; width: number; height: number; sold: boolean; nftIntent: NftIntent;
}
function fieldsFromStudio(row: StudioArtworkRow): ArtworkFields {
  return {
    title: row.title, technique: row.technique, year: row.year, desc: row.description,
    price: row.price_text, img: { imageKey: row.image_key, imageUrl: row.image_url },
    width: row.width, height: row.height, sold: row.sold === 1, nftIntent: row.nft_intent,
  };
}
function fieldsFromReal(row: ArtworkRow, studio: StudioArtworkRow | undefined): ArtworkFields {
  return {
    title: row.title, technique: row.technique ?? '', year: row.year ?? '',
    desc: row.description ?? '', price: studioPriceText(row) || studio?.price_text || '',
    img: { imageKey: row.image_key, imageUrl: row.image_url },
    width: row.width, height: row.height, sold: row.is_sold === 1,
    nftIntent: studio?.nft_intent ?? 'none',
  };
}
/** Overlay an approved request payload on the current artwork fields. */
function overlayPayload(base: ArtworkFields, row: StudioRequestRow): ArtworkFields {
  const payload = parseStoredPayload(row);
  if (!payload) return base;
  const img = storedRequestImage(row, payload);
  return {
    title: payload.title || base.title,
    technique: payload.technique ?? base.technique,
    year: payload.year ?? base.year,
    desc: payload.desc ?? base.desc,
    price: payload.price ?? base.price,
    img: img.imageKey || img.imageUrl ? img : base.img,
    width: payload.width ? Number(payload.width) : base.width,
    height: payload.height ? Number(payload.height) : base.height,
    sold: base.sold,
    nftIntent: payload.nftIntent ? studioNftIntent(payload.nftIntent) : base.nftIntent,
  };
}

async function upsertStudioArtwork(
  env: Env, artistId: string, id: string, fields: ArtworkFields,
  status: StudioArtworkStatus, note: string,
): Promise<void> {
  const now = nowIso();
  await env.DB.prepare(
    `INSERT INTO studio_artworks (id, artist_id, title, technique, year, description, price_text,
       image_key, image_url, status, sold, nft_intent, note, width, height, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET artist_id = excluded.artist_id, title = excluded.title,
       technique = excluded.technique, year = excluded.year, description = excluded.description,
       price_text = excluded.price_text, image_key = excluded.image_key,
       image_url = excluded.image_url, status = excluded.status, sold = excluded.sold,
       nft_intent = excluded.nft_intent, note = excluded.note, width = excluded.width,
       height = excluded.height, updated_at = excluded.updated_at`,
  ).bind(
    id, artistId, fields.title, fields.technique, fields.year, fields.desc, fields.price,
    fields.img.imageKey, fields.img.imageUrl, status, fields.sold ? 1 : 0, fields.nftIntent,
    note, fields.width, fields.height, now, now,
  ).run();
}

/** Publish (insert/update) the real artwork behind an approved request. */
async function publishArtwork(
  env: Env, artistId: string, artworkId: string, fields: ArtworkFields,
): Promise<void> {
  const existing = await env.DB.prepare('SELECT id, artist_id, sort_order, created_at FROM artworks WHERE id = ?')
    .bind(artworkId).first<{ id: string; artist_id: string; sort_order: number; created_at: string }>();
  if (existing && existing.artist_id !== artistId) {
    studioFail(409, 'an artwork with this id already exists in another room');
  }
  const artist = await env.DB.prepare('SELECT name FROM artists WHERE id = ?')
    .bind(artistId).first<{ name: string }>();
  if (!artist) studioFail(404, 'artist room not found');
  const price = parseStudioPrice(fields.price);
  const now = nowIso();
  if (existing) {
    await env.DB.prepare(
      `UPDATE artworks SET title = ?, title_en = ?, author = ?, year = ?, technique = ?,
         description = ?, width = ?, height = ?, image_key = ?, image_url = ?,
         price_amount = ?, price_currency = ?, is_sold = ?, updated_at = ? WHERE id = ?`,
    ).bind(
      fields.title, fields.title, artist.name, fields.year || null, fields.technique || null,
      fields.desc || null, fields.width, fields.height, fields.img.imageKey, fields.img.imageUrl,
      price?.amount ?? null, price?.currency ?? null, fields.sold ? 1 : 0, now, artworkId,
    ).run();
  } else {
    const order = await env.DB.prepare(
      'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM artworks WHERE artist_id = ?',
    ).bind(artistId).first<{ next: number }>();
    await env.DB.prepare(
      `INSERT INTO artworks (id, artist_id, title, title_en, author, year, technique, description,
         width, height, image_key, image_url, price_amount, price_currency, is_sold,
         sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      artworkId, artistId, fields.title, fields.title, artist.name, fields.year || null,
      fields.technique || null, fields.desc || null, fields.width, fields.height,
      fields.img.imageKey, fields.img.imageUrl, price?.amount ?? null, price?.currency ?? null,
      fields.sold ? 1 : 0, order?.next ?? 0, now, now,
    ).run();
  }
  await upsertStudioArtwork(env, artistId, artworkId, fields, 'published', '');
}

/** Pre-validate an approval so a decision never half-applies. */
async function validateApproval(env: Env, row: StudioRequestRow): Promise<void> {
  const payload = parseStoredPayload(row);
  if (row.type === 'room-edit') {
    if (!payload?.title) studioFail(409, 'room-edit request has no title to approve');
    const img = storedRequestImage(row, payload);
    if (img.imageUrl && !img.imageKey) studioFail(409, 'room photo must be an uploaded image');
    if (payload.themeFrame) {
      const problem = themeProblem({
        frame: payload.themeFrame,
        wall: payload.themeWall ?? '',
        ceiling: payload.themeCeiling ?? '',
        floor: payload.themeFloor ?? '',
      });
      if (problem) studioFail(409, `room theme cannot be approved: ${problem}`);
    }
    return;
  }
  if (!row.artwork_id) studioFail(409, 'request has no artwork');
  const studio = await env.DB.prepare('SELECT * FROM studio_artworks WHERE id = ?')
    .bind(row.artwork_id).first<StudioArtworkRow>();
  const real = await env.DB.prepare('SELECT * FROM artworks WHERE id = ?')
    .bind(row.artwork_id).first<ArtworkRow>();
  if (real && real.artist_id !== row.artist_id) {
    studioFail(409, 'an artwork with this id already exists in another room');
  }
  if (studio && studio.artist_id !== row.artist_id) studioFail(409, 'artwork belongs to another artist');
  if (row.type === 'artwork-new') {
    if (!studio && !payload?.title) studioFail(409, 'artwork to approve no longer exists');
    const base = studio ? fieldsFromStudio(studio) : null;
    const fields = base ? overlayPayload(base, row) : null;
    const img = fields?.img ?? storedRequestImage(row, payload);
    if (!img.imageKey && !img.imageUrl) studioFail(409, 'artwork to approve has no image');
  } else if (!real && !studio) {
    studioFail(409, 'artwork to edit no longer exists');
  }
}

/** Apply an approved/rejected/changes decision's side effects. */
async function applyDecision(env: Env, row: StudioRequestRow, decision: StudioRequestStatus, note: string): Promise<void> {
  const payload = parseStoredPayload(row);
  if (decision !== 'approved') {
    if (row.type === 'artwork-new' && row.artwork_id) {
      // Rejected stays rejected; "changes" returns the work as a draft
      // the artist can edit and resubmit, with the platform note.
      await env.DB.prepare(
        'UPDATE studio_artworks SET status = ?, note = ?, updated_at = ? WHERE id = ? AND artist_id = ?',
      ).bind(decision === 'rejected' ? 'rejected' : 'draft', note, nowIso(), row.artwork_id, row.artist_id).run();
    } else if (row.type === 'artwork-edit' && row.artwork_id) {
      // The published artwork is untouched; only the note surfaces.
      const real = await env.DB.prepare('SELECT * FROM artworks WHERE id = ?')
        .bind(row.artwork_id).first<ArtworkRow>();
      const studio = await env.DB.prepare('SELECT * FROM studio_artworks WHERE id = ?')
        .bind(row.artwork_id).first<StudioArtworkRow>();
      if (real && real.artist_id === row.artist_id) {
        await upsertStudioArtwork(env, row.artist_id, row.artwork_id, fieldsFromReal(real, studio), 'published', note);
      } else if (studio && studio.artist_id === row.artist_id) {
        await env.DB.prepare('UPDATE studio_artworks SET note = ?, updated_at = ? WHERE id = ?')
          .bind(note, nowIso(), row.artwork_id).run();
      }
    }
    return;
  }

  if (row.type === 'room-edit') {
    const img = storedRequestImage(row, payload);
    const current = await env.DB.prepare('SELECT photo_key FROM artists WHERE id = ?')
      .bind(row.artist_id).first<{ photo_key: string | null }>();
    // Room publication (is_published) is deliberately not touched.
    await env.DB.prepare(
      `UPDATE artists SET exhibition_title = ?, bio = COALESCE(?, bio),
         name = COALESCE(?, name), photo_key = COALESCE(?, photo_key) WHERE id = ?`,
    ).bind(
      payload?.title ?? null,
      payload?.bio ?? null,
      payload?.artist ? cleanLine(payload.artist, 120) : null,
      img.imageKey,
      row.artist_id,
    ).run();
    if (img.imageKey && current?.photo_key && current.photo_key !== img.imageKey) {
      await deleteImage(env, current.photo_key);
    }
    if (payload?.themeFrame) {
      // Approved custom mix becomes the published room aesthetics and
      // the draft is consumed.
      await upsertRoomTheme(env, row.artist_id, {
        themeId: null,
        frame: payload.themeFrame,
        wall: payload.themeWall ?? DEFAULT_THEME.wall,
        ceiling: payload.themeCeiling ?? DEFAULT_THEME.ceiling,
        floor: payload.themeFloor ?? DEFAULT_THEME.floor,
      }, null);
    }
    return;
  }

  const artworkId = row.artwork_id as string;
  const studio = await env.DB.prepare('SELECT * FROM studio_artworks WHERE id = ?')
    .bind(artworkId).first<StudioArtworkRow>();
  const real = await env.DB.prepare('SELECT * FROM artworks WHERE id = ?')
    .bind(artworkId).first<ArtworkRow>();
  if (row.type === 'artwork-new') {
    const base: ArtworkFields = studio
      ? fieldsFromStudio(studio)
      : {
          title: payload?.title ?? '', technique: payload?.technique ?? '', year: payload?.year ?? '',
          desc: payload?.desc ?? '', price: payload?.price ?? '', img: NO_IMAGE,
          width: payload?.width ? Number(payload.width) : 1.3,
          height: payload?.height ? Number(payload.height) : 0.95,
          sold: false, nftIntent: payload?.nftIntent ? studioNftIntent(payload.nftIntent) : 'none',
        };
    await publishArtwork(env, row.artist_id, artworkId, overlayPayload(base, row));
    return;
  }
  // artwork-edit: update the published record in place; an edit of a
  // still-unpublished work only updates its studio draft/review row.
  if (real && real.artist_id === row.artist_id) {
    await publishArtwork(env, row.artist_id, artworkId, overlayPayload(fieldsFromReal(real, studio ?? undefined), row));
  } else if (studio && studio.artist_id === row.artist_id) {
    const fields = overlayPayload(fieldsFromStudio(studio), row);
    await upsertStudioArtwork(env, row.artist_id, artworkId, fields, studio.status, '');
  } else {
    studioFail(409, 'artwork to edit no longer exists');
  }
}

async function globalOwners(
  env: Env, table: 'artworks' | 'studio_artworks' | 'studio_requests', ids: string[],
): Promise<Map<string, string>> {
  const owners = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    if (!chunk.length) continue;
    const rows = await env.DB.prepare(
      `SELECT id, artist_id FROM ${table} WHERE id IN (${chunk.map(() => '?').join(',')})`,
    ).bind(...chunk).all<{ id: string; artist_id: string }>();
    for (const row of rows.results) owners.set(row.id, row.artist_id);
  }
  return owners;
}

/**
 * POST /api/studio/state — authoritative whole-state sync.
 * Artist: drafts/review artworks and new/seen/resubmitted requests are
 * theirs to change; published artworks only sold + nftIntent (+ NFT
 * record once published); the room never changes directly. Omitting a
 * pending request cancels it (the UI replaces requests that way);
 * omitting a non-published studio artwork deletes it; published works
 * and decided requests are never deleted by omission.
 * Platform (admin): only request decisions are applied, using the
 * stored payload; submitted room/artworks are otherwise ignored, and
 * inventing requests or publishing without an approved request is 403.
 */
async function studioSync(request: Request, env: Env, user: User): Promise<Response> {
  try {
    const body = (await request.json().catch(() => null)) as { state?: unknown } | null;
    const state = body && isRecord(body.state) ? body.state : null;
    if (!state) studioFail(400, 'state is required');
    if (!Array.isArray(state.artworks) || state.artworks.length > STUDIO_MAX_ARTWORKS) {
      studioFail(400, `state.artworks must be an array of at most ${STUDIO_MAX_ARTWORKS}`);
    }
    if (!Array.isArray(state.requests) || state.requests.length > STUDIO_MAX_REQUESTS) {
      studioFail(400, `state.requests must be an array of at most ${STUDIO_MAX_REQUESTS}`);
    }
    const load = await loadStudio(env, user);
    const room = normalizeRoom(load, user, state.room);
    const artworks = state.artworks.map((raw: unknown) => normalizeArtwork(load, user, raw));
    const requests = state.requests.map((raw: unknown) => normalizeRequest(load, user, raw));
    if (new Set(artworks.map((a) => a.id)).size !== artworks.length) studioFail(400, 'duplicate artwork id');
    if (new Set(requests.map((r) => r.id)).size !== requests.length) studioFail(400, 'duplicate request id');
    const submittedArtworks = new Map(artworks.map((a) => [a.id, a]));
    const submittedRequests = new Map(requests.map((r) => [r.id, r]));
    const [realOwners, studioOwners, requestOwners] = await Promise.all([
      globalOwners(env, 'artworks', artworks.map((a) => a.id)),
      globalOwners(env, 'studio_artworks', artworks.map((a) => a.id)),
      globalOwners(env, 'studio_requests', requests.map((r) => r.id)),
    ]);

    const steps: (() => Promise<void>)[] = [];
    const fieldsOf = (a: NormArtwork): ArtworkFields => ({
      title: a.title, technique: a.technique, year: a.year, desc: a.desc, price: a.price,
      img: a.img, width: a.width, height: a.height, sold: a.sold, nftIntent: a.nftIntent,
    });

    if (user.role === 'artist') {
      const artistId = load.targetArtistId;
      if (room.title !== (load.room.exhibition_title ?? load.room.name) ||
          room.artist !== load.room.name || room.bio !== load.room.bio ||
          !imageRefEquals(room.photo, { imageKey: load.room.photo_key, imageUrl: null })) {
        studioFail(403, 'room changes need a room-edit request');
      }

      for (const artwork of artworks) {
        const real = load.realById.get(artwork.id);
        const studio = load.studioById.get(artwork.id);
        if (!real && !studio &&
            ((realOwners.has(artwork.id) && realOwners.get(artwork.id) !== artistId) ||
             (studioOwners.has(artwork.id) && studioOwners.get(artwork.id) !== artistId))) {
          studioFail(403, 'artwork id belongs to another artist');
        }
        if (real || studio?.status === 'published') {
          if (artwork.status !== 'published') {
            studioFail(403, 'a published artwork cannot be unpublished from the studio');
          }
          const unchanged = real
            ? artworkMatchesReal(artwork, real, studio)
            : artworkMatchesStudio(
                { ...artwork, sold: studio!.sold === 1, nftIntent: studio!.nft_intent }, studio!);
          if (!unchanged) {
            studioFail(403, 'published artworks only allow sold and nftIntent changes; use an artwork-edit request');
          }
          const mirror: ArtworkFields = {
            ...(real ? fieldsFromReal(real, studio) : fieldsFromStudio(studio!)),
            sold: artwork.sold, nftIntent: artwork.nftIntent,
          };
          steps.push(async () => {
            if (real && (real.is_sold === 1) !== artwork.sold) {
              await env.DB.prepare('UPDATE artworks SET is_sold = ?, updated_at = ? WHERE id = ?')
                .bind(artwork.sold ? 1 : 0, nowIso(), artwork.id).run();
            }
            await upsertStudioArtwork(env, artistId, artwork.id, mirror, 'published', studio?.note ?? '');
          });
          if (artwork.nft) {
            if (!real) studioFail(403, 'NFT records need a published artwork');
            const nft = artwork.nft;
            steps.push(async () => {
              await env.DB.prepare(
                `INSERT INTO nft_records (artwork_id, artist_id, model, chain, tx, collection, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(artwork_id) DO UPDATE SET artist_id = excluded.artist_id,
                   model = excluded.model, chain = excluded.chain, tx = excluded.tx,
                   collection = excluded.collection, updated_at = excluded.updated_at`,
              ).bind(artwork.id, artistId, nft.model, nft.chain || null, nft.tx, nft.collection, nowIso()).run();
            });
          }
          continue;
        }
        if (artwork.nft) studioFail(403, 'NFT records need a published artwork');
        if (artwork.status === 'published') {
          studioFail(403, 'artists cannot publish artworks; send them for review');
        }
        if (artwork.status === 'review' && !artwork.img.imageKey && !artwork.img.imageUrl) {
          studioFail(400, 'an artwork in review needs an image');
        }
        if (studio) {
          if (artwork.status === 'rejected' && studio.status !== 'rejected') {
            studioFail(403, 'only the platform can reject an artwork');
          }
          if (artwork.status === 'rejected' && !artworkMatchesStudio(artwork, studio)) {
            studioFail(403, 'a rejected artwork must be edited back to draft or review');
          }
          const note = artwork.status === 'review' && studio.status !== 'review' ? '' : studio.note;
          steps.push(() => upsertStudioArtwork(env, artistId, artwork.id, fieldsOf(artwork), artwork.status, note));
        } else {
          if (artwork.status === 'rejected') studioFail(403, 'a new artwork can only be draft or review');
          steps.push(() => upsertStudioArtwork(env, artistId, artwork.id, fieldsOf(artwork), artwork.status, ''));
        }
      }
      // Omitted non-published studio artworks are deleted by the sync.
      for (const row of load.studio) {
        if (row.status === 'published' || submittedArtworks.has(row.id)) continue;
        if (requests.some((r) => r.artworkId === row.id)) {
          studioFail(400, 'a submitted request references an omitted artwork');
        }
        steps.push(async () => {
          await env.DB.prepare('DELETE FROM studio_artworks WHERE id = ? AND artist_id = ? AND status != ?')
            .bind(row.id, artistId, 'published').run();
        });
      }

      const pendingKeys = new Set<string>();
      const claimPending = (req: NormRequest): void => {
        const key = `${req.type}:${req.artworkId ?? ''}`;
        if (pendingKeys.has(key)) studioFail(409, 'a similar request is already in review');
        pendingKeys.add(key);
      };
      const validateRequestTarget = (req: NormRequest): void => {
        if (req.type === 'artwork-new') {
          const artwork = submittedArtworks.get(req.artworkId as string);
          if (!artwork || artwork.status !== 'review') {
            studioFail(400, 'artwork-new requests need the artwork in review');
          }
        } else if (req.type === 'artwork-edit') {
          const artwork = submittedArtworks.get(req.artworkId as string);
          const known = artwork ?? load.realById.get(req.artworkId as string) ??
            load.studioById.get(req.artworkId as string);
          if (!known) studioFail(400, 'artwork-edit request references an unknown artwork');
          const status = artwork?.status ??
            (load.realById.has(req.artworkId as string) ? 'published' : load.studioById.get(req.artworkId as string)?.status);
          if (status !== 'published' && status !== 'review') {
            studioFail(400, 'draft or rejected artworks are edited directly, not by request');
          }
        }
      };

      for (const req of requests) {
        const existing = load.requestsById.get(req.id);
        if (!existing) {
          if (requestOwners.has(req.id)) studioFail(403, 'request id belongs to another artist');
          if (req.status !== 'review') studioFail(403, 'a new request can only enter review');
          validateRequestTarget(req);
          claimPending(req);
          const nowMs = Date.now();
          const at = req.at > nowMs + 300_000 || req.at < nowMs - 30 * 86_400_000 ? nowMs : req.at;
          steps.push(async () => {
            await env.DB.prepare(
              `INSERT INTO studio_requests (id, artist_id, type, artwork_id, status, note, seen,
                 payload_json, image_key, created_at, updated_at, reviewed_by)
               VALUES (?, ?, ?, ?, 'review', '', 0, ?, ?, ?, ?, NULL)`,
            ).bind(req.id, artistId, req.type, req.artworkId, storedPayloadJson(req),
              req.payloadImage.imageKey, at, nowMs).run();
          });
          continue;
        }
        if (existing.type !== req.type || existing.artwork_id !== req.artworkId) {
          studioFail(403, 'a request type and artwork cannot change');
        }
        if (existing.status === 'review') {
          if (req.status !== 'review') studioFail(403, 'only the platform can decide a request');
          if (!payloadEqualsStored(req, existing)) {
            studioFail(403, 'a request in review cannot change; cancel it and send a new one');
          }
          claimPending(req);
          if (req.seen && existing.seen !== 1) {
            steps.push(async () => {
              await env.DB.prepare('UPDATE studio_requests SET seen = 1, updated_at = ? WHERE id = ?')
                .bind(Date.now(), req.id).run();
            });
          }
        } else if (req.status === existing.status) {
          if (!payloadEqualsStored(req, existing)) studioFail(403, 'a decided request cannot change');
          if (req.seen && existing.seen !== 1) {
            steps.push(async () => {
              await env.DB.prepare('UPDATE studio_requests SET seen = 1, updated_at = ? WHERE id = ?')
                .bind(Date.now(), req.id).run();
            });
          }
        } else if ((existing.status === 'rejected' || existing.status === 'changes') && req.status === 'review') {
          validateRequestTarget(req);
          claimPending(req);
          steps.push(async () => {
            const result = await env.DB.prepare(
              `UPDATE studio_requests SET status = 'review', note = '', seen = 0, payload_json = ?,
                 image_key = ?, updated_at = ?, reviewed_by = NULL
                WHERE id = ? AND artist_id = ? AND status IN ('rejected','changes')`,
            ).bind(storedPayloadJson(req), req.payloadImage.imageKey, Date.now(), req.id, artistId).run();
            if (!d1Changes(result)) studioFail(409, 'request was already decided');
          });
        } else {
          studioFail(409, 'request was already decided; reload the studio');
        }
      }
      // Omitted pending requests are cancelled; decided ones are kept.
      for (const row of load.requests) {
        if (row.status !== 'review' || submittedRequests.has(row.id)) continue;
        steps.push(async () => {
          await env.DB.prepare("DELETE FROM studio_requests WHERE id = ? AND artist_id = ? AND status = 'review'")
            .bind(row.id, artistId).run();
        });
      }
    } else {
      // Platform: decisions only, from stored payloads.
      const pendingUpload = [...artworks.map((a) => a.img), ...requests.map((r) => r.payloadImage), room.photo]
        .some((img) => img.pending);
      if (pendingUpload) studioFail(403, 'the platform cannot upload or replace studio images');
      interface Decision { row: StudioRequestRow; next: StudioRequestStatus; note: string }
      const decisions: Decision[] = [];
      for (const req of requests) {
        const existing = load.requestsById.get(req.id);
        if (!existing) studioFail(403, 'the platform cannot create requests');
        if (existing.type !== req.type || existing.artwork_id !== req.artworkId) {
          studioFail(403, 'a request type and artwork cannot change');
        }
        if (existing.status === 'review' && req.status !== 'review') {
          if ((req.status === 'rejected' || req.status === 'changes') && !req.note) {
            studioFail(400, 'a note is required to reject or request changes');
          }
          decisions.push({ row: existing, next: req.status, note: req.note });
        } else if (existing.status !== 'review' && req.status !== existing.status) {
          studioFail(409, 'request was already decided');
        }
      }
      const approving = new Set(
        decisions.filter((d) => d.next === 'approved' && d.row.artwork_id).map((d) => d.row.artwork_id as string),
      );
      for (const artwork of artworks) {
        const real = load.realById.get(artwork.id);
        const studio = load.studioById.get(artwork.id);
        if (!real && !studio) studioFail(403, 'the platform cannot create artworks');
        if (real && artwork.status !== 'published') {
          studioFail(403, 'the platform cannot unpublish an artwork from the studio');
        }
        if (!real && artwork.status === 'published' && !approving.has(artwork.id)) {
          studioFail(403, 'an artwork can only be published by approving its request');
        }
      }
      for (const decision of decisions) {
        if (decision.next === 'approved') await validateApproval(env, decision.row);
      }
      for (const decision of decisions) {
        steps.push(async () => {
          const claimed = await env.DB.prepare(
            `UPDATE studio_requests SET status = ?, note = ?, seen = 0, reviewed_by = ?, updated_at = ?
              WHERE id = ? AND status = 'review'`,
          ).bind(decision.next, decision.note, user.id, Date.now(), decision.row.id).run();
          if (!d1Changes(claimed)) studioFail(409, 'request was already decided');
          try {
            await applyDecision(env, decision.row, decision.next, decision.note);
          } catch (error) {
            await env.DB.prepare(
              `UPDATE studio_requests SET status = 'review', note = ?, seen = ?, reviewed_by = NULL,
                 updated_at = ? WHERE id = ? AND status = ? AND reviewed_by = ?`,
            ).bind(decision.row.note, decision.row.seen, Date.now(), decision.row.id, decision.next, user.id)
              .run().catch(() => undefined);
            throw error;
          }
        });
      }
    }

    // Images are stored only after every check above has passed.
    const pending = [...artworks.map((a) => a.img), ...requests.map((r) => r.payloadImage), room.photo]
      .flatMap((img) => (img.pending ? [img.pending] : []));
    for (const image of pending) await storeImage(env, image.key, image.bytes, image.contentType);
    for (const step of steps) await step();
    return json({ ok: true, ...(await studioState(env, user)) });
  } catch (error) {
    if (error instanceof StudioHttpError) return fail(error.status, error.message);
    throw error;
  }
}


/**
 * POST /api/studio/theme — room aesthetics for the owning artist.
 * mode 'theme': a curated theme, applied instantly and persisted.
 * mode 'draft': save a custom mix as draft (visitors unaffected).
 * mode 'submit': save the draft and send it for platform review as a
 * room-edit request carrying before/after selections.
 * Platform and visitors cannot change a room's aesthetics here.
 */
async function studioTheme(request: Request, env: Env, user: User): Promise<Response> {
  try {
    if (user.role !== 'artist' || !user.artist_id) {
      studioFail(403, 'only the owning artist can change the room aesthetics');
    }
    const artistId = user.artist_id as string;
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) studioFail(400, 'theme body is required');
    const mode = body.mode;
    if (mode !== 'theme' && mode !== 'draft' && mode !== 'submit') {
      studioFail(400, 'mode must be theme, draft or submit');
    }
    await ensureStudioTables(env);
    const room = await env.DB.prepare(
      'SELECT id, name, exhibition_title FROM artists WHERE id = ?',
    ).bind(artistId).first<{ id: string; name: string; exhibition_title: string | null }>();
    if (!room) studioFail(404, 'artist room not found');
    const currentRow = await roomThemeRow(env, artistId);
    const current = themeFromRow(currentRow);

    if (mode === 'theme') {
      const themeId = typeof body.themeId === 'string' ? body.themeId : '';
      const curated = CURATED_THEMES[themeId];
      if (!curated) studioFail(400, 'unknown curated theme');
      // A curated theme supersedes any pending custom mix.
      await env.DB.prepare(
        `DELETE FROM studio_requests WHERE artist_id = ? AND type = 'room-edit'
           AND status = 'review' AND payload_json LIKE '%"themeFrame"%'`,
      ).bind(artistId).run();
      await upsertRoomTheme(env, artistId, { themeId, ...curated }, null);
      return json({ ok: true, ...(await studioState(env, user)) });
    }

    const raw = isRecord(body.selection) ? body.selection : {};
    const selection = {
      frame: typeof raw.frame === 'string' ? raw.frame : '',
      wall: typeof raw.wall === 'string' ? raw.wall : '',
      ceiling: typeof raw.ceiling === 'string' ? raw.ceiling : '',
      floor: typeof raw.floor === 'string' ? raw.floor : '',
    };
    const problem = themeProblem(selection);
    if (problem) studioFail(400, problem);
    await upsertRoomTheme(env, artistId, current, selection);
    if (mode === 'draft') {
      return json({ ok: true, ...(await studioState(env, user)) });
    }

    // Submit: replace any pending theme request with this mix.
    await env.DB.prepare(
      `DELETE FROM studio_requests WHERE artist_id = ? AND type = 'room-edit'
         AND status = 'review' AND payload_json LIKE '%"themeFrame"%'`,
    ).bind(artistId).run();
    const payload = {
      title: room.exhibition_title ?? room.name,
      themeFrame: selection.frame,
      themeWall: selection.wall,
      themeCeiling: selection.ceiling,
      themeFloor: selection.floor,
      themeBeforeFrame: current.frame,
      themeBeforeWall: current.wall,
      themeBeforeCeiling: current.ceiling,
      themeBeforeFloor: current.floor,
    };
    const nowMs = Date.now();
    await env.DB.prepare(
      `INSERT INTO studio_requests (id, artist_id, type, artwork_id, status, note, seen,
         payload_json, image_key, created_at, updated_at, reviewed_by)
       VALUES (?, ?, 'room-edit', NULL, 'review', '', 0, ?, NULL, ?, ?, NULL)`,
    ).bind(`req-theme-${nowMs}`, artistId, JSON.stringify(payload), nowMs, nowMs).run();
    return json({ ok: true, ...(await studioState(env, user)) });
  } catch (error) {
    if (error instanceof StudioHttpError) return fail(error.status, error.message);
    throw error;
  }
}

/** POST /api/studio/nft-acceptance — artist-owner contract acceptance. */
async function studioNftAcceptance(request: Request, env: Env, user: User): Promise<Response> {
  try {
    if (user.role !== 'artist' || !user.artist_id) {
      studioFail(403, 'only the owning artist can accept an NFT contract');
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) studioFail(400, 'acceptance body is required');
    const artworkId = typeof body.artworkId === 'string' ? body.artworkId.trim() : '';
    if (!STUDIO_ID_RE.test(artworkId)) studioFail(400, 'artworkId is invalid');
    const model = studioString(body.model, 40, 'model');
    if (!['certificate', 'license', 'deferred'].includes(model)) {
      studioFail(400, 'model must be certificate, license or deferred');
    }
    const contractHash = studioString(body.contractHash, 80, 'contractHash').replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]{64}$/.test(contractHash)) studioFail(400, 'contractHash must be a SHA-256 hash');
    const contractText = studioString(body.contractText, 20_000, 'contractText', false);
    if (!contractText) studioFail(400, 'contractText is required');
    const wallet = body.wallet === undefined || body.wallet === null || body.wallet === ''
      ? null
      : studioString(body.wallet, 60, 'wallet');
    if (wallet !== null && !/^0x[0-9a-fA-F]{40}$/.test(wallet)) studioFail(400, 'wallet must be an address');
    const signature = body.signature === undefined || body.signature === null || body.signature === ''
      ? null
      : studioString(body.signature, 500, 'signature');
    if (signature !== null && !/^0x[0-9a-fA-F]+$/.test(signature)) studioFail(400, 'signature is invalid');
    if (signature !== null && !wallet) studioFail(400, 'wallet is required with a signature');

    await ensureStudioTables(env);
    const artwork = await env.DB.prepare('SELECT id, artist_id FROM artworks WHERE id = ?')
      .bind(artworkId).first<{ id: string; artist_id: string }>();
    if (!artwork || artwork.artist_id !== user.artist_id) {
      studioFail(404, 'published artwork not found in your room');
    }
    const acceptance = JSON.stringify({
      signature, wallet, contractHash, model, userId: user.id, acceptedAt: nowIso(),
    });
    await env.DB.prepare(
      `INSERT INTO nft_records (artwork_id, artist_id, model, contract_hash, contract_text,
         wallet, acceptance_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(artwork_id) DO UPDATE SET artist_id = excluded.artist_id, model = excluded.model,
         contract_hash = excluded.contract_hash, contract_text = excluded.contract_text,
         wallet = excluded.wallet, acceptance_json = excluded.acceptance_json,
         updated_at = excluded.updated_at`,
    ).bind(artworkId, user.artist_id, model, contractHash, contractText, wallet, acceptance, nowIso()).run();
    if (model === 'certificate' || model === 'license') {
      await env.DB.prepare(
        'UPDATE studio_artworks SET nft_intent = ?, updated_at = ? WHERE id = ? AND artist_id = ?',
      ).bind(model, nowIso(), artworkId, user.artist_id).run();
    }
    return json({ ok: true, artworkId, model, contractHash, wallet, accepted: signature !== null });
  } catch (error) {
    if (error instanceof StudioHttpError) return fail(error.status, error.message);
    throw error;
  }
}

// ------------------------------------------------------- artist applications
//
// Public open call at /artist. The quota is race-safe by construction:
// a slot and the exact declared upload bytes are reserved with ONE
// conditional UPDATE on the singleton quota row BEFORE any file is
// uploaded. Only reservations that won that atomic update may submit,
// and the submit enforces total bytes <= reserved bytes, so nobody can
// fill the form, upload, and then fail because the quota filled up
// meanwhile. Reservations expire (30 min) and release their slot/bytes;
// submission is idempotent per client-generated key; applicant files
// live under applications/ and are served only to the admin.

const APPLICATION_MAX_FILES = 4;
const APPLICATION_MAX_FILE_BYTES = 4 * 1024 * 1024;
const APPLICATION_MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const APPLICATION_DEFAULT_MAX = 40;
const APPLICATION_DEFAULT_BUDGET_BYTES = 256 * 1024 * 1024;
// Never let applications push total KV usage past 80% of the 1 GB
// reference limit: a 200 MB safety margin stays for rooms/OG images.
const APPLICATION_KV_SAFETY_CAP_BYTES = 800 * 1000 * 1000;
const APPLICATION_R2_SAFETY_CAP_BYTES = 8 * 1000 * 1000 * 1000;
const APPLICATION_RESERVATION_MINUTES = 30;
const APPLICATION_STATUSES = new Set(['new', 'reviewed', 'accepted', 'rejected']);

interface ApplicationQuota {
  max_applications: number;
  budget_bytes: number;
  used_applications: number;
  reserved_bytes: number;
}
interface ApplicationSettings {
  open: boolean;
  maxApplications: number;
  budgetBytes: number;
}

async function ensureApplicationTables(env: Env): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS artist_applications (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT UNIQUE NOT NULL,
      artist_name TEXT NOT NULL,
      real_name TEXT,
      email TEXT NOT NULL,
      city TEXT NOT NULL DEFAULT '',
      country TEXT NOT NULL DEFAULT '',
      discipline TEXT NOT NULL DEFAULT '',
      bio TEXT NOT NULL DEFAULT '',
      instagram_url TEXT,
      website_url TEXT,
      portfolio_url TEXT,
      exhibition_title TEXT,
      artwork_count INTEGER,
      message TEXT NOT NULL DEFAULT '',
      locale TEXT NOT NULL DEFAULT 'es',
      status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','reviewed','accepted','rejected')),
      reserved_bytes INTEGER NOT NULL DEFAULT 0,
      actual_bytes INTEGER NOT NULL DEFAULT 0,
      accepted_artist_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS artist_application_works (
      id TEXT PRIMARY KEY,
      application_id TEXT NOT NULL REFERENCES artist_applications(id),
      title TEXT NOT NULL DEFAULT '',
      technique TEXT NOT NULL DEFAULT '',
      year TEXT NOT NULL DEFAULT '',
      image_key TEXT UNIQUE NOT NULL,
      content_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_application_works_app ON artist_application_works(application_id, sort_order)'),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS artist_application_quota (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      max_applications INTEGER NOT NULL,
      budget_bytes INTEGER NOT NULL,
      used_applications INTEGER NOT NULL DEFAULT 0,
      reserved_bytes INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT ''
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS artist_application_reservations (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT UNIQUE NOT NULL,
      email_hash TEXT NOT NULL,
      ip_hash TEXT NOT NULL,
      declared_bytes INTEGER NOT NULL DEFAULT 0,
      file_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','submitting','committed','released','expired')),
      application_id TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_application_reservations_status ON artist_application_reservations(status, expires_at)'),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS artist_application_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ip_hash TEXT NOT NULL,
      email_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_application_attempts ON artist_application_attempts(ip_hash, email_hash, created_at)'),
    env.DB.prepare(
      'INSERT OR IGNORE INTO artist_application_quota (id, max_applications, budget_bytes, used_applications, reserved_bytes, updated_at) VALUES (1, ?, ?, 0, 0, ?)',
    ).bind(APPLICATION_DEFAULT_MAX, APPLICATION_DEFAULT_BUDGET_BYTES, nowIso()),
  ]);
}

async function applicationSettings(env: Env): Promise<ApplicationSettings> {
  const settings: ApplicationSettings = {
    open: true,
    maxApplications: APPLICATION_DEFAULT_MAX,
    budgetBytes: APPLICATION_DEFAULT_BUDGET_BYTES,
  };
  const rows = await env.DB.prepare(
    "SELECT key, value FROM settings WHERE key IN ('artist_applications_open', 'artist_applications_max', 'artist_applications_budget_mb')",
  ).all<{ key: string; value: string }>().catch(() => ({ results: [] as { key: string; value: string }[] }));
  for (const row of rows.results) {
    if (row.key === 'artist_applications_open') settings.open = row.value !== '0';
    if (row.key === 'artist_applications_max') {
      const n = Math.floor(Number(row.value));
      if (Number.isFinite(n) && n >= 1 && n <= 500) settings.maxApplications = n;
    }
    if (row.key === 'artist_applications_budget_mb') {
      const n = Number(row.value);
      if (Number.isFinite(n) && n >= 1 && n <= 8192) settings.budgetBytes = Math.floor(n * 1024 * 1024);
    }
  }
  // Keep the quota row's caps in sync with admin settings; counters
  // (used/reserved) are only ever moved by the atomic reserve/release.
  await env.DB.prepare(
    'UPDATE artist_application_quota SET max_applications = ?, budget_bytes = ?, updated_at = ? WHERE id = 1 AND (max_applications != ? OR budget_bytes != ?)',
  ).bind(settings.maxApplications, settings.budgetBytes, nowIso(), settings.maxApplications, settings.budgetBytes).run();
  return settings;
}

async function applicationQuota(env: Env): Promise<ApplicationQuota> {
  const row = await env.DB.prepare(
    'SELECT max_applications, budget_bytes, used_applications, reserved_bytes FROM artist_application_quota WHERE id = 1',
  ).first<ApplicationQuota>();
  return row ?? {
    max_applications: APPLICATION_DEFAULT_MAX,
    budget_bytes: APPLICATION_DEFAULT_BUDGET_BYTES,
    used_applications: 0,
    reserved_bytes: 0,
  };
}

function d1Changes(result: unknown): number {
  return (result as { meta?: { changes?: number } })?.meta?.changes ?? 0;
}

/** Release one reservation's slot+bytes exactly once (status-gated). */
async function releaseReservation(env: Env, reservationId: string, nextStatus: 'released' | 'expired'): Promise<boolean> {
  const row = await env.DB.prepare(
    'SELECT declared_bytes, status FROM artist_application_reservations WHERE id = ?',
  ).bind(reservationId).first<{ declared_bytes: number; status: string }>();
  if (!row || (row.status !== 'active' && row.status !== 'submitting')) return false;
  const claimed = await env.DB.prepare(
    "UPDATE artist_application_reservations SET status = ?, updated_at = ? WHERE id = ? AND status IN ('active','submitting')",
  ).bind(nextStatus, nowIso(), reservationId).run();
  if (!d1Changes(claimed)) return false;
  await env.DB.prepare(
    `UPDATE artist_application_quota
        SET used_applications = MAX(0, used_applications - 1),
            reserved_bytes = MAX(0, reserved_bytes - ?),
            updated_at = ?
      WHERE id = 1`,
  ).bind(row.declared_bytes, nowIso()).run();
  return true;
}

async function cleanupExpiredReservations(env: Env): Promise<void> {
  const expired = await env.DB.prepare(
    "SELECT id FROM artist_application_reservations WHERE status IN ('active','submitting') AND expires_at <= ? LIMIT 50",
  ).bind(nowIso()).all<{ id: string }>();
  for (const row of expired.results) await releaseReservation(env, row.id, 'expired');
  // Attempts only matter for the rate-limit windows.
  await env.DB.prepare('DELETE FROM artist_application_attempts WHERE created_at < ?')
    .bind(new Date(Date.now() - 2 * 86_400_000).toISOString()).run().catch(() => undefined);
}

/** Delete application files no committed application references. */
async function cleanupOrphanApplicationFiles(env: Env): Promise<number> {
  const referenced = new Set(
    (await env.DB.prepare('SELECT image_key FROM artist_application_works').all<{ image_key: string }>())
      .results.map((row) => row.image_key),
  );
  const keys: string[] = [];
  if (env.IMAGES) {
    let cursor: string | undefined;
    do {
      const page = await env.IMAGES.list({ prefix: 'applications/', cursor, limit: 1000 });
      keys.push(...page.objects.map((object) => object.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor && keys.length < 5000);
  }
  if (env.IMAGES_KV) {
    let cursor: string | undefined;
    do {
      const page = await env.IMAGES_KV.list({ prefix: 'applications/', cursor, limit: 1000 });
      keys.push(...page.keys.map((key) => key.name));
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor && keys.length < 5000);
  }
  let deleted = 0;
  for (const key of keys) {
    if (referenced.has(key)) continue;
    const reservationId = key.split('/')[1] ?? '';
    const reservation = reservationId
      ? await env.DB.prepare('SELECT status FROM artist_application_reservations WHERE id = ?')
          .bind(reservationId).first<{ status: string }>()
      : null;
    // Keep files of an in-flight submit; everything else unreferenced
    // is an orphan from a failed/abandoned submission.
    if (reservation && (reservation.status === 'active' || reservation.status === 'submitting')) continue;
    await deleteImage(env, key);
    deleted++;
  }
  return deleted;
}

/** Bytes applications may still reserve, honoring the storage safety cap. */
async function applicationAllowanceBytes(env: Env, settings: ApplicationSettings): Promise<number> {
  const otherPrefixes = ['artworks/', 'artists/', 'og/', 'studio/'];
  const [kv, r2] = await Promise.all([
    kvUsage(env, [], otherPrefixes),
    r2Usage(env, otherPrefixes),
  ]);
  const otherBytes = kv.bytes + r2.bytes;
  const safetyCap = env.IMAGES ? APPLICATION_R2_SAFETY_CAP_BYTES : APPLICATION_KV_SAFETY_CAP_BYTES;
  return Math.max(0, Math.min(settings.budgetBytes, safetyCap - otherBytes));
}

async function applicationStatus(env: Env): Promise<Response> {
  await ensureApplicationTables(env);
  await cleanupExpiredReservations(env);
  const settings = await applicationSettings(env);
  const quota = await applicationQuota(env);
  const allowance = await applicationAllowanceBytes(env, settings);
  const remainingSlots = Math.max(0, quota.max_applications - quota.used_applications);
  const remainingBytes = Math.max(0, allowance - quota.reserved_bytes);
  const open = settings.open && remainingSlots > 0 && remainingBytes > 0;
  return json({
    open,
    closedByAdmin: !settings.open,
    remainingSlots,
    maxApplications: quota.max_applications,
    maxFiles: APPLICATION_MAX_FILES,
    maxFileBytes: APPLICATION_MAX_FILE_BYTES,
    maxTotalBytes: APPLICATION_MAX_TOTAL_BYTES,
    remainingBytes,
  });
}

function validIdempotencyKey(value: unknown): string | null {
  const key = cleanText(value, 80);
  return /^[A-Za-z0-9_-]{16,80}$/.test(key) ? key : null;
}

async function reserveApplication(request: Request, env: Env): Promise<Response> {
  if (!csrfOk(request)) return fail(403, 'csrf check failed');
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  const captcha = captchaGate(await verifyTurnstile(env, body.turnstileToken, ip, 'artist-application'));
  if (captcha) return captcha;
  const idempotencyKey = validIdempotencyKey(body.idempotencyKey);
  const email = cleanText(body.email, 254).toLowerCase();
  if (!idempotencyKey) return fail(400, 'idempotency key required');
  if (!isEmail(email)) return fail(400, 'valid email required');
  const fileSizes = Array.isArray(body.fileSizes) ? body.fileSizes : null;
  if (!fileSizes || fileSizes.length > APPLICATION_MAX_FILES) {
    return fail(400, `up to ${APPLICATION_MAX_FILES} artwork files`);
  }
  let declaredBytes = 0;
  for (const size of fileSizes) {
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 0 || size > APPLICATION_MAX_FILE_BYTES) {
      return fail(400, 'each artwork file must be at most 4 MB');
    }
    declaredBytes += size;
  }
  if (declaredBytes > APPLICATION_MAX_TOTAL_BYTES) return fail(400, 'artwork files total at most 12 MB');

  await ensureApplicationTables(env);
  await cleanupExpiredReservations(env);
  const emailHash = await sha256Hex(email);
  const ipHash = await sha256Hex(ip);

  // Idempotent retry: the same key returns its existing reservation
  // instead of consuming a second slot.
  const existing = await env.DB.prepare(
    'SELECT id, status, declared_bytes, application_id, expires_at FROM artist_application_reservations WHERE idempotency_key = ?',
  ).bind(idempotencyKey).first<{ id: string; status: string; declared_bytes: number; application_id: string | null; expires_at: string }>();
  if (existing && (existing.status === 'active' || existing.status === 'submitting')) {
    if (existing.declared_bytes !== declaredBytes) {
      return fail(409, 'this submission key was already used with different files; reload and try again');
    }
    return json({ reservationId: existing.id, expiresAt: existing.expires_at, reservedBytes: existing.declared_bytes });
  }
  if (existing && existing.status === 'committed') {
    return json({ alreadySubmitted: true, applicationId: existing.application_id });
  }
  if (existing) {
    await env.DB.prepare('DELETE FROM artist_application_reservations WHERE id = ?').bind(existing.id).run();
  }

  // Rate limit fresh reservations per IP/email (retries above bypass).
  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  const attempts = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM artist_application_attempts WHERE ip_hash = ? AND created_at > ?) AS ip_n,
       (SELECT COUNT(*) FROM artist_application_attempts WHERE email_hash = ? AND created_at > ?) AS email_n`,
  ).bind(ipHash, hourAgo, emailHash, dayAgo).first<{ ip_n: number; email_n: number }>();
  if ((attempts?.ip_n ?? 0) >= 20 || (attempts?.email_n ?? 0) >= 5) {
    return json({ error: 'too many attempts, try again later', code: 'rate_limited' }, 429);
  }
  await env.DB.prepare('INSERT INTO artist_application_attempts (ip_hash, email_hash, created_at) VALUES (?, ?, ?)')
    .bind(ipHash, emailHash, nowIso()).run();

  const settings = await applicationSettings(env);
  if (!settings.open) return json({ error: 'applications are closed', code: 'applications_closed' }, 409);
  const allowance = await applicationAllowanceBytes(env, settings);

  // THE atomic gate: one conditional UPDATE claims the slot and the
  // bytes. Concurrent requests serialize in D1; only winners proceed.
  const claimed = await env.DB.prepare(
    `UPDATE artist_application_quota
        SET used_applications = used_applications + 1,
            reserved_bytes = reserved_bytes + ?,
            updated_at = ?
      WHERE id = 1
        AND used_applications < max_applications
        AND reserved_bytes + ? <= ?`,
  ).bind(declaredBytes, nowIso(), declaredBytes, allowance).run();
  if (!d1Changes(claimed)) {
    return json({ error: 'application quota is full', code: 'quota_full' }, 409);
  }

  const reservationId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + APPLICATION_RESERVATION_MINUTES * 60_000).toISOString();
  try {
    await env.DB.prepare(
      `INSERT INTO artist_application_reservations
         (id, idempotency_key, email_hash, ip_hash, declared_bytes, file_count, status, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    ).bind(reservationId, idempotencyKey, emailHash, ipHash, declaredBytes, fileSizes.length, expiresAt, nowIso(), nowIso()).run();
  } catch (error) {
    // Lost a same-key race: give the slot/bytes back and answer with
    // the winner's reservation.
    await env.DB.prepare(
      `UPDATE artist_application_quota
          SET used_applications = MAX(0, used_applications - 1),
              reserved_bytes = MAX(0, reserved_bytes - ?),
              updated_at = ?
        WHERE id = 1`,
    ).bind(declaredBytes, nowIso()).run();
    if (isUniqueConstraintError(error)) {
      const winner = await env.DB.prepare(
        'SELECT id, expires_at, declared_bytes FROM artist_application_reservations WHERE idempotency_key = ?',
      ).bind(idempotencyKey).first<{ id: string; expires_at: string; declared_bytes: number }>();
      if (winner) return json({ reservationId: winner.id, expiresAt: winner.expires_at, reservedBytes: winner.declared_bytes });
    }
    throw error;
  }
  return json({ reservationId, expiresAt, reservedBytes: declaredBytes }, 201);
}

function instagramUrl(value: unknown): string | null | undefined {
  const raw = cleanText(value, 300);
  if (!raw) return null;
  const handle = raw.replace(/^@/, '');
  if (/^[A-Za-z0-9._]{1,30}$/.test(handle) && !raw.includes('/')) {
    return `https://www.instagram.com/${handle}/`;
  }
  return httpsUrl(raw, 300) ?? undefined;
}

async function submitApplication(request: Request, env: Env): Promise<Response> {
  if (!csrfOk(request)) return fail(403, 'csrf check failed');
  const contentLength = Number(request.headers.get('content-length') ?? 0);
  if (contentLength > APPLICATION_MAX_TOTAL_BYTES + 1024 * 1024) {
    return fail(413, 'submission is too large');
  }
  const form = await request.formData().catch(() => null);
  if (!form) return fail(400, 'multipart form required');
  const idempotencyKey = validIdempotencyKey(form.get('idempotencyKey'));
  const reservationId = cleanText(form.get('reservationId'), 80);
  if (!idempotencyKey || !reservationId) return fail(400, 'reservation required');

  await ensureApplicationTables(env);
  // Double submit of an already-committed application: same answer.
  const committed = await env.DB.prepare('SELECT id FROM artist_applications WHERE idempotency_key = ?')
    .bind(idempotencyKey).first<{ id: string }>();
  if (committed) return json({ ok: true, applicationId: committed.id, alreadySubmitted: true });

  const reservation = await env.DB.prepare(
    'SELECT id, email_hash, declared_bytes, status, expires_at FROM artist_application_reservations WHERE id = ? AND idempotency_key = ?',
  ).bind(reservationId, idempotencyKey).first<{ id: string; email_hash: string; declared_bytes: number; status: string; expires_at: string }>();
  if (!reservation) return fail(409, 'reservation not found; reload and try again');
  if (reservation.status === 'committed') {
    const app = await env.DB.prepare('SELECT id FROM artist_applications WHERE idempotency_key = ?')
      .bind(idempotencyKey).first<{ id: string }>();
    return json({ ok: true, applicationId: app?.id ?? null, alreadySubmitted: true });
  }
  if (reservation.status === 'submitting') {
    return json({ error: 'submission already in progress', code: 'submission_in_progress' }, 409);
  }
  if (reservation.status !== 'active' || reservation.expires_at <= nowIso()) {
    await releaseReservation(env, reservation.id, 'expired');
    return json({ error: 'reservation expired; reload and try again', code: 'reservation_expired' }, 409);
  }

  // Validate everything BEFORE claiming/uploading, so a fixable error
  // keeps the reservation alive and the artist can correct and resend.
  const artistName = cleanLine(form.get('artistName'), 120);
  const realName = cleanLine(form.get('realName'), 120) || null;
  const email = cleanText(form.get('email'), 254).toLowerCase();
  const city = cleanLine(form.get('city'), 120);
  const country = cleanLine(form.get('country'), 120);
  const discipline = cleanLine(form.get('discipline'), 200);
  const bio = cleanText(form.get('bio'), 1500);
  const exhibitionTitle = cleanLine(form.get('exhibitionTitle'), 160) || null;
  const message = cleanText(form.get('message'), 2000);
  const locale = cleanText(form.get('locale'), 5) === 'en' ? 'en' : 'es';
  if (!artistName) return fail(400, 'artist name required');
  if (!isEmail(email)) return fail(400, 'valid email required');
  if ((await sha256Hex(email)) !== reservation.email_hash) {
    return fail(400, 'email does not match the reservation');
  }
  if (!city || !country) return fail(400, 'city and country required');
  if (!discipline) return fail(400, 'discipline or technique required');
  if (bio.length < 20) return fail(400, 'tell us a little more about your work (bio)');
  if (cleanText(form.get('termsAccepted'), 10) !== '1') {
    return fail(400, 'you must accept the application terms');
  }
  const instagram = instagramUrl(form.get('instagram'));
  if (instagram === undefined) return fail(400, 'Instagram must be a handle or a valid https URL');
  const websiteRaw = cleanText(form.get('website'), 500);
  const website = websiteRaw ? httpsUrl(websiteRaw, 500) : null;
  if (websiteRaw && !website) return fail(400, 'website must be a valid https URL');
  const portfolioRaw = cleanText(form.get('portfolio'), 500);
  const portfolio = portfolioRaw ? httpsUrl(portfolioRaw, 500) : null;
  if (portfolioRaw && !portfolio) return fail(400, 'portfolio must be a valid https URL');
  const artworkCountRaw = cleanText(form.get('artworkCount'), 10);
  let artworkCount: number | null = null;
  if (artworkCountRaw) {
    const n = Number(artworkCountRaw);
    if (!Number.isInteger(n) || n < 0 || n > 500) return fail(400, 'artwork count must be between 0 and 500');
    artworkCount = n;
  }

  interface PendingWork { title: string; technique: string; year: string; bytes: ArrayBuffer; contentType: string }
  const works: PendingWork[] = [];
  let actualBytes = 0;
  for (let i = 1; i <= APPLICATION_MAX_FILES; i++) {
    const file = form.get(`work${i}`);
    if (!(file instanceof File) || file.size === 0) continue;
    if (file.size > APPLICATION_MAX_FILE_BYTES) return fail(400, 'each artwork file must be at most 4 MB');
    const bytes = await file.arrayBuffer();
    const sniffed = sniffImageType(new Uint8Array(bytes.slice(0, 16)));
    if (!sniffed || !IMAGE_TYPES[sniffed]) {
      return fail(400, 'only JPEG, PNG, WebP, AVIF or GIF images are accepted');
    }
    actualBytes += bytes.byteLength;
    works.push({
      title: cleanLine(form.get(`work${i}Title`), 200),
      technique: cleanLine(form.get(`work${i}Technique`), 200),
      year: cleanLine(form.get(`work${i}Year`), 40),
      bytes,
      contentType: sniffed,
    });
  }
  if (actualBytes > reservation.declared_bytes) {
    return fail(400, 'uploaded files exceed the reserved size; reload and try again');
  }

  // Claim the reservation atomically; a concurrent double submit gets
  // submission_in_progress and its retry returns the committed result.
  const claim = await env.DB.prepare(
    `UPDATE artist_application_reservations
        SET status = 'submitting',
            expires_at = ?,
            updated_at = ?
      WHERE id = ? AND status = 'active' AND expires_at > ?`,
  ).bind(
    new Date(Date.now() + APPLICATION_RESERVATION_MINUTES * 60_000).toISOString(),
    nowIso(), reservation.id, nowIso(),
  ).run();
  if (!d1Changes(claim)) {
    return json({ error: 'submission already in progress', code: 'submission_in_progress' }, 409);
  }

  const applicationId = crypto.randomUUID();
  const uploadedKeys: string[] = [];
  try {
    const workRows: { id: string; title: string; technique: string; year: string; key: string; contentType: string; size: number }[] = [];
    for (const work of works) {
      const key = `applications/${reservation.id}/${crypto.randomUUID()}.${IMAGE_TYPES[work.contentType]}`;
      await storeImage(env, key, work.bytes, work.contentType);
      uploadedKeys.push(key);
      workRows.push({
        id: crypto.randomUUID(), title: work.title, technique: work.technique, year: work.year,
        key, contentType: work.contentType, size: work.bytes.byteLength,
      });
    }
    const statements = [
      env.DB.prepare(
        `INSERT INTO artist_applications
           (id, idempotency_key, artist_name, real_name, email, city, country, discipline, bio,
            instagram_url, website_url, portfolio_url, exhibition_title, artwork_count, message,
            locale, status, reserved_bytes, actual_bytes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?)`,
      ).bind(
        applicationId, idempotencyKey, artistName, realName, email, city, country, discipline, bio,
        instagram, website, portfolio, exhibitionTitle, artworkCount, message, locale,
        reservation.declared_bytes, actualBytes, nowIso(), nowIso(),
      ),
      ...workRows.map((work, index) =>
        env.DB.prepare(
          `INSERT INTO artist_application_works
             (id, application_id, title, technique, year, image_key, content_type, size_bytes, sort_order, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(work.id, applicationId, work.title, work.technique, work.year, work.key, work.contentType, work.size, index, nowIso()),
      ),
      env.DB.prepare(
        "UPDATE artist_application_reservations SET status = 'committed', application_id = ?, updated_at = ? WHERE id = ? AND status = 'submitting'",
      ).bind(applicationId, nowIso(), reservation.id),
      // Free the unused part of the reservation (declared - actual).
      env.DB.prepare(
        `UPDATE artist_application_quota
            SET reserved_bytes = MAX(0, reserved_bytes - ?), updated_at = ?
          WHERE id = 1`,
      ).bind(reservation.declared_bytes - actualBytes, nowIso()),
    ];
    await env.DB.batch(statements);
  } catch (error) {
    for (const key of uploadedKeys) await deleteImage(env, key);
    if (isUniqueConstraintError(error)) {
      const app = await env.DB.prepare('SELECT id FROM artist_applications WHERE idempotency_key = ?')
        .bind(idempotencyKey).first<{ id: string }>();
      if (app) return json({ ok: true, applicationId: app.id, alreadySubmitted: true });
    }
    // Storage/DB hiccup: hand the reservation back so the artist can
    // resend without losing their slot. Partial files are deleted.
    await env.DB.prepare(
      `UPDATE artist_application_reservations
          SET status = 'active', expires_at = ?, updated_at = ?
        WHERE id = ? AND status = 'submitting'`,
    ).bind(
      new Date(Date.now() + APPLICATION_RESERVATION_MINUTES * 60_000).toISOString(),
      nowIso(), reservation.id,
    ).run().catch(() => undefined);
    throw error;
  }
  return json({ ok: true, applicationId }, 201);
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
    if (method === 'GET' && path === '/api/artist-applications/status') {
      return applicationStatus(env);
    }
    if (method === 'POST' && path === '/api/artist-applications/reserve') {
      return reserveApplication(request, env);
    }
    if (method === 'POST' && path === '/api/artist-applications') {
      return submitApplication(request, env);
    }
    if (method === 'POST' && path === '/api/artist-applications/release') {
      if (!csrfOk(request)) return fail(403, 'csrf check failed');
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const reservationId = cleanText(body.reservationId, 80);
      const key = validIdempotencyKey(body.idempotencyKey);
      if (!reservationId || !key) return fail(400, 'reservation required');
      await ensureApplicationTables(env);
      const row = await env.DB.prepare(
        'SELECT id FROM artist_application_reservations WHERE id = ? AND idempotency_key = ?',
      ).bind(reservationId, key).first<{ id: string }>();
      if (row) await releaseReservation(env, row.id, 'released');
      return json({ ok: true });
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
      // Studio uploads (studio/…) are private until approved: public
      // only when a published artwork/room references the key,
      // otherwise the owning artist or the admin, with no-store.
      let studioPrivate = false;
      if (key.startsWith('studio/')) {
        await ensureStudioTables(env);
        const refs = await env.DB.prepare(
          `SELECT a.id AS artist_id, a.is_published, 1 AS is_public_ref
             FROM artworks w JOIN artists a ON a.id = w.artist_id WHERE w.image_key = ?
           UNION ALL
           SELECT id AS artist_id, is_published, 1 AS is_public_ref FROM artists WHERE photo_key = ?
           UNION ALL
           SELECT s.artist_id, a.is_published,
                  CASE WHEN s.status = 'published' THEN 1 ELSE 0 END AS is_public_ref
             FROM studio_artworks s JOIN artists a ON a.id = s.artist_id WHERE s.image_key = ?
           UNION ALL
           SELECT r.artist_id, a.is_published, 0 AS is_public_ref
             FROM studio_requests r JOIN artists a ON a.id = r.artist_id WHERE r.image_key = ?`,
        ).bind(key, key, key, key)
          .all<{ artist_id: string; is_published: number; is_public_ref: number }>();
        if (!refs.results.length) return fail(404, 'image not found');
        const isPublic = refs.results.some((r) => r.is_public_ref === 1 && r.is_published === 1);
        if (!isPublic) {
          studioPrivate = true;
          const viewer = await currentUser(request, env);
          const owns = viewer !== null && refs.results.some((r) => r.artist_id === viewer.artist_id);
          if (!viewer || (viewer.role !== 'admin' && !owns)) return fail(404, 'image not found');
        }
      }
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
      // Private studio keys were already authorized above.
      if (!owner && !studioPrivate) return fail(404, 'image not found');
      // Artist profile photos are small and can be removed/hidden at any
      // time: never let a shared cache keep serving them afterwards.
      // Artwork images keep immutable caching (keys change on replace).
      const imageCacheControl = studioPrivate || key.startsWith('artists/')
        ? 'no-store'
        : 'public, max-age=31536000, immutable';
      if (env.IMAGES) {
        const object = await env.IMAGES.get(key);
        if (object) {
          return new Response(object.body, {
            headers: {
              'content-type': object.httpMetadata?.contentType ?? 'application/octet-stream',
              'cache-control': imageCacheControl,
              'x-content-type-options': 'nosniff',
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
              'x-content-type-options': 'nosniff',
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

    // ---- studio mode (moderated preview) ------------------------------
    if (method === 'GET' && path === '/api/studio') {
      try {
        return json(await studioState(env, user));
      } catch (error) {
        if (error instanceof StudioHttpError) return fail(error.status, error.message);
        throw error;
      }
    }
    if (method === 'POST' && path === '/api/studio/state') {
      return studioSync(request, env, user);
    }
    if (method === 'POST' && path === '/api/studio/theme') {
      return studioTheme(request, env, user);
    }
    if (method === 'POST' && path === '/api/studio/nft-acceptance') {
      return studioNftAcceptance(request, env, user);
    }
    const studioImageMatch = path.match(/^\/api\/studio\/image\/(?:(artwork|request)\/)?([^/]+)$/);
    if (method === 'GET' && studioImageMatch) {
      return studioImage(env, user, studioImageMatch[1] ?? 'request', decodeURIComponent(studioImageMatch[2]));
    }
    // Moderation bypass guard (preview only): artists must go through
    // studio requests instead of the legacy direct-edit endpoints.
    if (env.STUDIO_MODERATION === '1' && user.role === 'artist') {
      const directArtwork = (method === 'POST' && path === '/api/artworks') ||
        ((method === 'PATCH' || method === 'DELETE') && /^\/api\/artworks\/[^/]+$/.test(path));
      const directRoom = (method === 'PATCH' && /^\/api\/artists\/[^/]+$/.test(path)) ||
        ((method === 'POST' || method === 'DELETE') && /^\/api\/artists\/[^/]+\/photo$/.test(path));
      if (directArtwork || directRoom) return fail(403, 'use studio requests');
    }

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


    // ---- admin: artist applications ----------------------------------
    if (method === 'GET' && path === '/api/admin/applications') {
      if (!isAdmin) return fail(403, 'not allowed for this account');
      await ensureApplicationTables(env);
      await cleanupExpiredReservations(env);
      await cleanupOrphanApplicationFiles(env).catch(() => 0);
      const settings = await applicationSettings(env);
      const quota = await applicationQuota(env);
      const allowance = await applicationAllowanceBytes(env, settings);
      const applications = await env.DB.prepare(
        `SELECT a.*, (SELECT COUNT(*) FROM artist_application_works w WHERE w.application_id = a.id) AS work_count
           FROM artist_applications a ORDER BY a.created_at DESC LIMIT 200`,
      ).all();
      const activeReservations = await env.DB.prepare(
        "SELECT COUNT(*) AS n, COALESCE(SUM(declared_bytes),0) AS bytes FROM artist_application_reservations WHERE status IN ('active','submitting')",
      ).first<{ n: number; bytes: number }>();
      return json({
        settings: {
          open: settings.open,
          maxApplications: settings.maxApplications,
          budgetMb: Math.round(settings.budgetBytes / 1024 / 1024),
        },
        quota: {
          usedApplications: quota.used_applications,
          maxApplications: quota.max_applications,
          remainingSlots: Math.max(0, quota.max_applications - quota.used_applications),
          reservedBytes: quota.reserved_bytes,
          budgetBytes: quota.budget_bytes,
          allowanceBytes: allowance,
          remainingBytes: Math.max(0, allowance - quota.reserved_bytes),
          activeReservations: activeReservations?.n ?? 0,
          activeReservationBytes: activeReservations?.bytes ?? 0,
          maxFiles: APPLICATION_MAX_FILES,
          maxFileBytes: APPLICATION_MAX_FILE_BYTES,
          maxTotalBytes: APPLICATION_MAX_TOTAL_BYTES,
        },
        applications: applications.results,
      });
    }
    if (method === 'PUT' && path === '/api/admin/applications/settings') {
      if (!isAdmin) return fail(403, 'not allowed for this account');
      await ensureApplicationTables(env);
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const open = body.open;
      const maxApplications = Number(body.maxApplications);
      const budgetMb = Number(body.budgetMb);
      if (typeof open !== 'boolean') return fail(400, 'open must be true or false');
      if (!Number.isInteger(maxApplications) || maxApplications < 1 || maxApplications > 500) {
        return fail(400, 'max applications must be a whole number between 1 and 500');
      }
      if (!Number.isFinite(budgetMb) || budgetMb < 16 || budgetMb > 800) {
        return fail(400, 'application storage budget must be between 16 and 800 MB');
      }
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO settings (key, value, updated_at) VALUES ('artist_applications_open', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        ).bind(open ? '1' : '0', nowIso()),
        env.DB.prepare(
          "INSERT INTO settings (key, value, updated_at) VALUES ('artist_applications_max', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        ).bind(String(maxApplications), nowIso()),
        env.DB.prepare(
          "INSERT INTO settings (key, value, updated_at) VALUES ('artist_applications_budget_mb', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        ).bind(String(Math.floor(budgetMb)), nowIso()),
      ]);
      const settings = await applicationSettings(env);
      return json({ ok: true, settings: { open: settings.open, maxApplications: settings.maxApplications, budgetMb: Math.round(settings.budgetBytes / 1024 / 1024) } });
    }
    const applicationImageMatch = path.match(/^\/api\/admin\/applications\/([^/]+)\/works\/([^/]+)\/image$/);
    if (applicationImageMatch && method === 'GET') {
      if (!isAdmin) return fail(403, 'not allowed for this account');
      await ensureApplicationTables(env);
      const work = await env.DB.prepare(
        'SELECT image_key, content_type FROM artist_application_works WHERE application_id = ? AND id = ?',
      ).bind(decodeURIComponent(applicationImageMatch[1]), decodeURIComponent(applicationImageMatch[2]))
        .first<{ image_key: string; content_type: string }>();
      if (!work) return fail(404, 'application artwork not found');
      const headers = {
        'content-type': work.content_type,
        'cache-control': 'no-store',
        'content-disposition': 'inline',
        'x-content-type-options': 'nosniff',
      };
      if (env.IMAGES) {
        const object = await env.IMAGES.get(work.image_key);
        if (object) return new Response(object.body, { headers });
      }
      if (env.IMAGES_KV) {
        const { value } = await env.IMAGES_KV.getWithMetadata(work.image_key, 'arrayBuffer');
        if (value) return new Response(value, { headers });
      }
      return fail(404, 'application artwork not found');
    }
    const applicationMatch = path.match(/^\/api\/admin\/applications\/([^/]+)$/);
    if (applicationMatch && method === 'GET') {
      if (!isAdmin) return fail(403, 'not allowed for this account');
      await ensureApplicationTables(env);
      const application = await env.DB.prepare('SELECT * FROM artist_applications WHERE id = ?')
        .bind(decodeURIComponent(applicationMatch[1])).first();
      if (!application) return fail(404, 'application not found');
      const works = await env.DB.prepare(
        'SELECT id, title, technique, year, content_type, size_bytes, sort_order FROM artist_application_works WHERE application_id = ? ORDER BY sort_order',
      ).bind(decodeURIComponent(applicationMatch[1])).all();
      return json({ application, works: works.results });
    }
    if (applicationMatch && method === 'PATCH') {
      if (!isAdmin) return fail(403, 'not allowed for this account');
      await ensureApplicationTables(env);
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const status = cleanText(body.status, 20);
      if (!APPLICATION_STATUSES.has(status)) return fail(400, 'status must be new, reviewed, accepted or rejected');
      const result = await env.DB.prepare(
        'UPDATE artist_applications SET status = ?, updated_at = ? WHERE id = ?',
      ).bind(status, nowIso(), decodeURIComponent(applicationMatch[1])).run();
      if (!d1Changes(result)) return fail(404, 'application not found');
      return json({ ok: true, status });
    }
    if (applicationMatch && method === 'DELETE') {
      if (!isAdmin) return fail(403, 'not allowed for this account');
      await ensureApplicationTables(env);
      const applicationId = decodeURIComponent(applicationMatch[1]);
      const application = await env.DB.prepare(
        'SELECT actual_bytes FROM artist_applications WHERE id = ?',
      ).bind(applicationId).first<{ actual_bytes: number }>();
      if (!application) return fail(404, 'application not found');
      const works = await env.DB.prepare(
        'SELECT image_key FROM artist_application_works WHERE application_id = ?',
      ).bind(applicationId).all<{ image_key: string }>();
      await env.DB.batch([
        env.DB.prepare('DELETE FROM artist_application_works WHERE application_id = ?').bind(applicationId),
        env.DB.prepare('DELETE FROM artist_applications WHERE id = ?').bind(applicationId),
        env.DB.prepare(
          `UPDATE artist_application_quota
              SET used_applications = MAX(0, used_applications - 1),
                  reserved_bytes = MAX(0, reserved_bytes - ?),
                  updated_at = ?
            WHERE id = 1`,
        ).bind(application.actual_bytes, nowIso()),
      ]);
      for (const work of works.results) await deleteImage(env, work.image_key);
      return json({ ok: true });
    }
    const applicationAcceptMatch = path.match(/^\/api\/admin\/applications\/([^/]+)\/accept$/);
    if (applicationAcceptMatch && method === 'POST') {
      if (!isAdmin) return fail(403, 'not allowed for this account');
      await ensureApplicationTables(env);
      await ensureRoomSlugs(env.DB);
      const applicationId = decodeURIComponent(applicationAcceptMatch[1]);
      const application = await env.DB.prepare(
        'SELECT artist_name, bio, email, exhibition_title, status, accepted_artist_id FROM artist_applications WHERE id = ?',
      ).bind(applicationId).first<{
        artist_name: string; bio: string; email: string; exhibition_title: string | null;
        status: string; accepted_artist_id: string | null;
      }>();
      if (!application) return fail(404, 'application not found');
      if (application.accepted_artist_id) {
        return json({ ok: true, alreadyAccepted: true, artistId: application.accepted_artist_id });
      }
      // Claim acceptance atomically before creating anything, so a
      // double click / concurrent accept cannot create two rooms.
      let artistId = slugify(application.artist_name) || crypto.randomUUID();
      if (RESERVED_ROOM_SLUGS.has(artistId)) artistId = `${artistId}-room`;
      const claim = await env.DB.prepare(
        `UPDATE artist_applications
            SET status = 'accepted', accepted_artist_id = ?, updated_at = ?
          WHERE id = ? AND accepted_artist_id IS NULL`,
      ).bind(artistId, nowIso(), applicationId).run();
      if (!d1Changes(claim)) {
        const current = await env.DB.prepare(
          'SELECT accepted_artist_id FROM artist_applications WHERE id = ?',
        ).bind(applicationId).first<{ accepted_artist_id: string | null }>();
        return json({ ok: true, alreadyAccepted: true, artistId: current?.accepted_artist_id ?? null });
      }
      try {
        const order = await env.DB.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM artists').first<{ next: number }>();
        let slug = await assignRoomSlug(env.DB, application.exhibition_title, application.artist_name, artistId);
        for (let attempt = 0; ; attempt++) {
          try {
            await env.DB.prepare(
              `INSERT INTO artists (id, name, bio, color, wall, sort_order, created_at, exhibition_title, is_published, slug)
               VALUES (?, ?, ?, '#2ee6c8', '#26262f', ?, ?, ?, 0, ?)`,
            ).bind(
              artistId, application.artist_name, application.bio.slice(0, 1000),
              order?.next ?? 0, nowIso(), application.exhibition_title, slug,
            ).run();
            break;
          } catch (error) {
            if (!isUniqueConstraintError(error)) throw error;
            const message = error instanceof Error ? error.message : '';
            if (/artists\.id|PRIMARY KEY/i.test(message)) {
              artistId = `${artistId}-${crypto.randomUUID().slice(0, 6)}`;
              await env.DB.prepare('UPDATE artist_applications SET accepted_artist_id = ? WHERE id = ?')
                .bind(artistId, applicationId).run();
              slug = await assignRoomSlug(env.DB, application.exhibition_title, application.artist_name, artistId);
            } else if (attempt < 5) {
              slug = await assignRoomSlug(env.DB, application.exhibition_title, application.artist_name, artistId);
            } else {
              throw error;
            }
          }
        }
        const token = randomToken();
        await env.DB.prepare(
          'INSERT INTO invites (id, token_hash, email, role, artist_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).bind(crypto.randomUUID(), await sha256Hex(token), application.email, 'artist', artistId, daysFromNow(INVITE_DAYS), nowIso()).run();
        return json({
          ok: true,
          artistId,
          slug,
          inviteUrl: `${publicOrigin(request)}/panel?invite=${token}`,
          expiresInDays: INVITE_DAYS,
        }, 201);
      } catch (error) {
        await env.DB.prepare(
          'UPDATE artist_applications SET status = ?, accepted_artist_id = NULL, updated_at = ? WHERE id = ?',
        ).bind(application.status, nowIso(), applicationId).run().catch(() => undefined);
        throw error;
      }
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
