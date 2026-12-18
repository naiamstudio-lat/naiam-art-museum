/**
 * Studio-mode state and its real backend API.
 *
 * The state is authoritative on the server (GET/POST /api/studio*,
 * scoped by the signed-in session: an artist only ever receives and
 * writes their own room, the platform role reviews requests). Nothing
 * here seeds, fabricates or persists state in the browser: images the
 * artist uploads travel as data URLs inside the state and the server
 * stores them (KV), returning the authoritative state with real URLs.
 */
export type StudioArtworkStatus = 'published' | 'review' | 'draft' | 'rejected';
export type StudioRequestStatus = 'review' | 'approved' | 'rejected' | 'changes';
export type NftIntent = 'none' | 'certificate' | 'license';
export type StudioRole = 'artist' | 'platform';

export interface StudioArtwork {
  id: string;
  title: string;
  technique: string;
  year: string;
  desc: string;
  price: string;
  img: string;
  status: StudioArtworkStatus;
  sold: boolean;
  nftIntent: NftIntent;
  nft: { model: string; chain: string; tx: string | null; collection: string | null } | null;
  note: string;
  width: number;
  height: number;
}

export interface StudioRequest {
  id: string;
  type: 'artwork-new' | 'artwork-edit' | 'room-edit';
  artworkId: string | null;
  status: StudioRequestStatus;
  at: number;
  note: string;
  seen?: boolean;
  payload: Record<string, string> | null;
}

export interface StudioRoomTheme {
  themeId: string | null;
  frame: string;
  wall: string;
  ceiling: string;
  floor: string;
}
export type StudioThemeDraft = Omit<StudioRoomTheme, 'themeId'>;

export interface StudioState {
  room: {
    id?: string; slug?: string | null; title: string; artist: string; bio: string; photo: string;
    theme?: StudioRoomTheme;
    themeDraft?: StudioThemeDraft | null;
  };
  artworks: StudioArtwork[];
  requests: StudioRequest[];
}

/** The signed-in session as studio mode sees it: role is fixed by the
 *  server session (admin account = platform, artist account = artist)
 *  and can never be switched from the UI. */
export interface StudioSession {
  role: StudioRole;
  artistId: string | null;
  email: string;
}

export interface StudioRemote {
  role: StudioRole;
  state: StudioState;
}

export interface NftAcceptancePayload {
  artworkId: string;
  model: string;
  contractHash: string;
  contractText: string;
  wallet: string | null;
  signature: string | null;
}

/** Session-scoped reopen marker (view/artwork/toast only, never a role)
 *  used across the reload that rebuilds the published catalog. */
export const STUDIO_REOPEN_KEY = 'vg-studio-reopen-v1';

/** True only on the nft.vanguardiart.com host (preview banner). This is
 *  presentation only: studio access always comes from the real session,
 *  never from the host or a query parameter. */
export function isStudioPreview(): boolean {
  return location.hostname === 'nft.vanguardiart.com';
}

export class StudioApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'StudioApiError';
    this.status = status;
  }
}

const apiUrl = (path: string) => `${import.meta.env.BASE_URL}api/${path}`;

async function studioFetch(path: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(apiUrl(path), {
    credentials: 'same-origin',
    cache: 'no-store',
    ...init,
    headers: {
      accept: 'application/json',
      'x-naiam-admin': '1',
      ...(init.headers ?? {}),
    },
  });
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      isRecord(data) && typeof data.error === 'string' && data.error
        ? data.error
        : `Studio API ${response.status}`;
    throw new StudioApiError(response.status, message);
  }
  return data;
}

/** GET /api/studio — the session-scoped room, artworks and requests. */
export async function fetchStudioState(): Promise<StudioRemote> {
  const data = await studioFetch('studio');
  if (!isRecord(data)) throw new StudioApiError(0, 'Studio API: respuesta inválida');
  const role = data.role === 'platform' ? 'platform' : data.role === 'artist' ? 'artist' : null;
  if (!role) throw new StudioApiError(0, 'Studio API: rol inválido');
  return { role, state: parseStudioState(isRecord(data.state) ? data.state : data) };
}

/** POST /api/studio/state — returns the authoritative state. */
export async function saveStudioStateRemote(state: StudioState): Promise<StudioState> {
  const data = await studioFetch('studio/state', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state }),
  });
  if (!isRecord(data)) throw new StudioApiError(0, 'Studio API: respuesta inválida');
  return parseStudioState(isRecord(data.state) ? data.state : data);
}

/** POST /api/studio/theme — curated theme, custom draft, or submit for review. */
export async function saveRoomThemeRemote(
  body:
    | { mode: 'theme'; themeId: string }
    | { mode: 'draft' | 'submit'; selection: StudioThemeDraft },
): Promise<StudioState> {
  const data = await studioFetch('studio/theme', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!isRecord(data)) throw new StudioApiError(0, 'Studio API: respuesta inválida');
  return parseStudioState(isRecord(data.state) ? data.state : data);
}

/** POST /api/studio/nft-acceptance — the recorded acceptance that gates minting. */
export async function recordNftAcceptance(payload: NftAcceptancePayload): Promise<void> {
  await studioFetch('studio/nft-acceptance', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/** POST /api/auth/logout (CSRF header, same as the panel). */
export async function logoutStudioSession(): Promise<void> {
  await studioFetch('auth/logout', { method: 'POST' });
}

/** Resolve a stored studio image path against the site base. */
export function studioImageUrl(img: string): string {
  if (!img) return '';
  if (/^(data:|blob:|https?:\/\/|\/)/.test(img)) return img;
  return import.meta.env.BASE_URL + img;
}

/* ---------- Defensive parsing of the server payload ---------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function parseStudioState(data: Record<string, unknown>): StudioState {
  const room = isRecord(data.room) ? data.room : {};
  return {
    room: {
      // Only present when the server sent them, so an authoritative
      // merge never erases a known id/slug with an absent field.
      ...(typeof room.id === 'string' && room.id ? { id: room.id } : {}),
      ...('slug' in room
        ? { slug: typeof room.slug === 'string' && room.slug ? room.slug : null }
        : {}),
      title: text(room.title),
      artist: text(room.artist),
      bio: text(room.bio),
      photo: text(room.photo),
      ...(isRecord(room.theme) ? { theme: parseRoomTheme(room.theme) } : {}),
      ...('themeDraft' in room
        ? { themeDraft: isRecord(room.themeDraft) ? parseThemeDraft(room.themeDraft) : null }
        : {}),
    },
    artworks: Array.isArray(data.artworks)
      ? data.artworks.filter(isRecord).map(parseArtwork).filter((artwork) => artwork.id)
      : [],
    requests: Array.isArray(data.requests)
      ? data.requests.filter(isRecord).map(parseRequest).filter((request) => request.id)
      : [],
  };
}

function parseArtwork(data: Record<string, unknown>): StudioArtwork {
  const status: StudioArtworkStatus =
    data.status === 'published' || data.status === 'review' || data.status === 'rejected'
      ? data.status
      : 'draft';
  const nftIntent: NftIntent =
    data.nftIntent === 'certificate' || data.nftIntent === 'license' ? data.nftIntent : 'none';
  const nft = isRecord(data.nft)
    ? {
        model: text(data.nft.model),
        chain: text(data.nft.chain),
        tx: typeof data.nft.tx === 'string' ? data.nft.tx : null,
        collection: typeof data.nft.collection === 'string' ? data.nft.collection : null,
      }
    : null;
  return {
    id: text(data.id),
    title: text(data.title),
    technique: text(data.technique),
    year: typeof data.year === 'number' ? String(data.year) : text(data.year),
    desc: text(data.desc),
    price: text(data.price),
    img: text(data.img),
    status,
    sold: data.sold === true,
    nftIntent,
    nft,
    note: text(data.note),
    width: numberOr(data.width, 1.3),
    height: numberOr(data.height, 0.95),
  };
}

function parseRequest(data: Record<string, unknown>): StudioRequest {
  const type: StudioRequest['type'] =
    data.type === 'artwork-edit' || data.type === 'room-edit' ? data.type : 'artwork-new';
  const status: StudioRequestStatus =
    data.status === 'approved' || data.status === 'rejected' || data.status === 'changes'
      ? data.status
      : 'review';
  let payload: Record<string, string> | null = null;
  if (isRecord(data.payload)) {
    payload = {};
    for (const [key, value] of Object.entries(data.payload)) {
      if (typeof value === 'string') payload[key] = value;
    }
  }
  return {
    id: text(data.id),
    type,
    artworkId: typeof data.artworkId === 'string' && data.artworkId ? data.artworkId : null,
    status,
    at: numberOr(data.at, 0),
    note: text(data.note),
    seen: data.seen === true,
    payload,
  };
}

function parseRoomTheme(data: Record<string, unknown>): StudioRoomTheme {
  return {
    themeId: typeof data.themeId === 'string' && data.themeId ? data.themeId : null,
    frame: text(data.frame) || 'gold',
    wall: text(data.wall) || 'graphite',
    ceiling: text(data.ceiling) || 'dark',
    floor: text(data.floor) || 'dark-wood',
  };
}
function parseThemeDraft(data: Record<string, unknown>): StudioThemeDraft {
  const theme = parseRoomTheme(data);
  return { frame: theme.frame, wall: theme.wall, ceiling: theme.ceiling, floor: theme.floor };
}
