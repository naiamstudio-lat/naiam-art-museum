/**
 * Vanguardiart — access / panel module (real Cloudflare backend).
 *
 * Accounts are real: email + password sign-in against the Pages Functions
 * API (D1 users/sessions), invite links, one room per artist, and each
 * artist manages only the paintings in their own room. Role rules are
 * enforced server-side in functions/api/[[path]].ts — this UI only
 * reflects them. Visitors never sign in: they enter the museum directly.
 * The public route is /panel; /admin redirects there (old invite links).
 */

import '@fontsource/dancing-script/latin-600.css';
import { formatPrice, marketplaceOf, PRICE_CURRENCIES } from '../marketplace';
import { detectCountryLanguage, language, locale, onLanguageChange } from '../i18n/language';
import { createLanguageToggle } from '../i18n/LanguageToggle';
import { t } from '../i18n/strings';
import { encode as encodeQr, renderSVG as renderQrSvg } from 'uqr';
import { renderRoomOgImage } from './roomOg';

interface Artist {
  id: string;
  name: string;
  bio: string;
  color?: string;
  wall?: string;
  maxArtworks?: number;
  maxUploadMb?: number;
  exhibitionTitle?: string;
  photo?: string;
  isPublished?: boolean;
  /** Stable direct-link slug: https://vanguardiart.com/room/<slug>. */
  slug?: string;
  /** Share-card (OG) content hash + whether the stored image matches. */
  ogHash?: string;
  ogReady?: boolean;
}

interface LimitsInfo {
  maxArtworksPerArtist: number;
  maxUploadMb: number;
  artworkCount: number;
}

interface AdminSettings {
  global: { maxArtworksPerArtist: number; maxUploadMb: number };
  maxUploadMbCap: number;
  artists: {
    id: string;
    name: string;
    artworkCount: number;
    maxArtworksOverride: number | null;
    maxUploadMbOverride: number | null;
    effectiveMaxArtworks: number;
    effectiveMaxUploadMb: number;
  }[];
}

interface ArtworkRecord {
  id: string;
  artistId: string;
  title: string;
  titleEn?: string;
  year?: string;
  technique?: string;
  techniqueEn?: string;
  image?: string;
  width: number;
  height: number;
  author?: string;
  location?: string;
  description?: string;
  descriptionEn?: string;
  source?: string;
  priceAmount?: number;
  priceCurrency?: string;
  purchaseUrl?: string;
  isSold?: boolean;
}

interface UserInfo {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'artist';
  artistId: string | null;
}

interface AdminUser extends UserInfo {
  disabled_at: string | null;
  created_at: string;
}

interface ArtistApplication {
  id: string;
  artist_name: string;
  real_name: string | null;
  email: string;
  city: string;
  country: string;
  discipline: string;
  bio: string;
  instagram_url: string | null;
  website_url: string | null;
  portfolio_url: string | null;
  exhibition_title: string | null;
  artwork_count: number | null;
  message: string;
  locale: string;
  status: 'new' | 'reviewed' | 'accepted' | 'rejected';
  actual_bytes: number;
  accepted_artist_id: string | null;
  created_at: string;
  work_count: number;
}

interface ApplicationsInfo {
  settings: { open: boolean; maxApplications: number; budgetMb: number };
  quota: {
    usedApplications: number;
    maxApplications: number;
    remainingSlots: number;
    reservedBytes: number;
    budgetBytes: number;
    allowanceBytes: number;
    remainingBytes: number;
    activeReservations: number;
    activeReservationBytes: number;
    maxFiles: number;
    maxFileBytes: number;
    maxTotalBytes: number;
  };
  applications: ArtistApplication[];
}

interface ApplicationWork {
  id: string;
  title: string;
  technique: string;
  year: string;
  size_bytes: number;
}

interface StorageInfo {
  backend: 'kv' | 'r2' | 'none';
  imageCount: number;
  artworkImages: number;
  usedBytes: number;
  limitBytes: number;
  limitLabel: string;
  percent: number;
  status: 'ok' | 'warning' | 'critical';
  checkedAt: string;
  note: string;
}

const base = import.meta.env.BASE_URL;
const api = (path: string) => `${base}api/${path}`;

/**
 * Safe post-sign-in return target: only the museum root (`?next=/`,
 * as linked from the museum header "Acceso") is honored, so the
 * artist lands back in the museum with their session. Anything else
 * (absolute URLs, protocol-relative, other paths) is ignored and the
 * panel behaves exactly as before.
 */
function safeNextPath(): string | null {
  return new URLSearchParams(location.search).get('next') === '/' ? '/' : null;
}

let me: UserInfo | null = null;
let artists: Artist[] = [];
let artworks: ArtworkRecord[] = [];
let adminUsers: AdminUser[] = [];
let storage: StorageInfo | null = null;
let storageError = '';
let myLimits: LimitsInfo | null = null;
let adminSettings: AdminSettings | null = null;
let applicationsInfo: ApplicationsInfo | null = null;
let applicationsError = '';
let openApplicationId: string | null = null;
let openApplicationWorks: ApplicationWork[] = [];
let editingId: string | null = null;
let statusMessage = '';
let inviteLink = '';

const root = document.querySelector<HTMLElement>('#panel-app')!;

async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(api(path), {
    credentials: 'same-origin',
    ...init,
    headers: { 'x-naiam-admin': '1', ...(init.headers ?? {}) },
  });
}

async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await apiFetch(path, init);
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status})`);
  return data;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}


/**
 * Cloudflare Turnstile (anti brute-force) for sign-in and invite
 * acceptance. The submit button stays disabled until Turnstile issues
 * a token; the server verifies that token before any password check.
 * The site key is public and comes from GET /api/config; the secret
 * key never reaches the browser.
 */
interface TurnstileApi {
  render(element: HTMLElement, options: Record<string, unknown>): string;
  reset(widgetId?: string): void;
  remove(widgetId?: string): void;
}

let turnstileScript: Promise<TurnstileApi> | null = null;
let turnstileSiteKey: Promise<string | null> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  turnstileScript ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.defer = true;
    script.onload = () => {
      const api = (window as unknown as { turnstile?: TurnstileApi }).turnstile;
      if (api) resolve(api);
      else reject(new Error('turnstile unavailable'));
    };
    script.onerror = () => reject(new Error('turnstile unavailable'));
    document.head.append(script);
  });
  return turnstileScript;
}

function fetchTurnstileSiteKey(): Promise<string | null> {
  turnstileSiteKey ??= apiJson<{ turnstileSiteKey: string | null }>('config')
    .then((data) => data.turnstileSiteKey)
    .catch(() => null);
  return turnstileSiteKey;
}

interface CaptchaBlock {
  element: HTMLElement;
  token: () => string;
  reset: () => void;
}

function captchaBlock(action: 'login' | 'invite', submit: HTMLButtonElement): CaptchaBlock {
  const wrap = el('div', undefined, 'turnstile-wrap');
  const note = el('p', t().panel.captchaNote, 'muted small turnstile-note');
  note.setAttribute('aria-live', 'polite');
  const mount = el('div', undefined, 'turnstile-mount');
  wrap.append(note, mount);
  let token = '';
  let widgetId: string | undefined;
  let api: TurnstileApi | null = null;
  submit.disabled = true;

  const clear = (message: string) => {
    token = '';
    submit.disabled = true;
    note.textContent = message;
  };

  void (async () => {
    try {
      const [sitekey, loaded] = await Promise.all([fetchTurnstileSiteKey(), loadTurnstile()]);
      if (!sitekey) throw new Error('turnstile not configured');
      api = loaded;
      if (!mount.isConnected) return;
      widgetId = api.render(mount, {
        sitekey,
        action,
        theme: 'dark',
        language: language(),
        size: 'flexible',
        callback: (value: string) => {
          token = value;
          submit.disabled = false;
          note.textContent = '';
        },
        'expired-callback': () => clear(t().panel.captchaExpired),
        'timeout-callback': () => clear(t().panel.captchaExpired),
        'error-callback': () => clear(t().panel.captchaError),
      });
    } catch {
      clear(t().panel.captchaUnavailable);
    }
  })();

  return {
    element: wrap,
    token: () => token,
    reset: () => {
      clear(t().panel.captchaNote);
      try {
        if (api && widgetId) api.reset(widgetId);
      } catch {
        // Widget already gone (re-render): a fresh one mounts with the card.
      }
    },
  };
}

function captchaErrorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('captcha')) return t().panel.captchaFailed;
  return message || fallback;
}

function previewRoomLink(artistId: string): HTMLAnchorElement {
  const link = el('a', t().admin.previewRoom, 'button');
  link.href = `${base}?preview=${encodeURIComponent(artistId)}`;
  link.target = '_blank';
  link.rel = 'noopener';
  return link;
}

/** Canonical public URL of a room's direct link, whatever host the panel
 *  itself was opened on (pages.dev, legacy subdomain, ...). */
function roomShareUrl(artist: Artist): string | null {
  return artist.slug ? `https://vanguardiart.com/room/${artist.slug}` : null;
}

async function copyText(text: string, input: HTMLInputElement): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    input.focus();
    input.select();
    try {
      return document.execCommand('copy');
    } catch {
      return false;
    }
  }
}

/** Downloadable QR PNG (1024px, white quiet zone) for print/social. */
function downloadQrPng(url: string, slug: string): void {
  const qr = encodeQr(url, { ecc: 'M', border: 4 });
  const size = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (!context) return;
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, size, size);
  context.fillStyle = '#000000';
  const cell = size / qr.size;
  qr.data.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) context.fillRect(Math.floor(x * cell), Math.floor(y * cell), Math.ceil(cell), Math.ceil(cell));
    });
  });
  canvas.toBlob((blob) => {
    if (!blob) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `vanguardiart-${slug}-qr.png`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 4000);
  }, 'image/png');
}

/**
 * Share-this-room block: direct link with copy, WhatsApp, Telegram, the
 * phone share sheet (the way to Instagram and every other app; falls
 * back to copying where navigator.share is unavailable) and a QR code
 * to show or download. Shown for the artist's own room and, for the
 * admin, on every room. A hidden room carries a visible warning that
 * the link does not work publicly until the room is published.
 */
function shareRoomBlock(artist: Artist): HTMLElement | null {
  const url = roomShareUrl(artist);
  if (!url || !artist.slug) return null;
  const text = t().share;
  const exhibition = artist.exhibitionTitle?.trim();
  const message = exhibition
    ? text.messageWithTitle(exhibition, artist.name)
    : text.messageArtistOnly(artist.name);
  const shareTitle = exhibition
    ? text.shareTitleWithTitle(exhibition, artist.name)
    : text.shareTitleArtistOnly(artist.name);

  const block = el('div', undefined, 'share-room');
  block.append(el('strong', text.title));
  block.append(el('p', text.lead, 'muted small'));
  if (!artist.isPublished) {
    const warning = el('p', text.hiddenWarning, 'share-room__warning');
    warning.setAttribute('role', 'note');
    block.append(warning);
  }

  const status = el('p', '', 'share-room__status small');
  status.setAttribute('aria-live', 'polite');

  const linkRow = el('div', undefined, 'row share-room__link');
  const input = el('input');
  input.type = 'text';
  input.readOnly = true;
  input.value = url;
  input.setAttribute('aria-label', text.linkLabel);
  input.addEventListener('click', () => input.select());
  const copy = el('button', text.copy, 'primary');
  copy.type = 'button';
  copy.addEventListener('click', async () => {
    status.textContent = (await copyText(url, input)) ? text.copied : text.copyFailed;
  });
  linkRow.append(input, copy);
  block.append(linkRow);

  const actions = el('div', undefined, 'row share-room__actions');
  const whatsapp = el('a', text.whatsapp, 'button');
  whatsapp.href = `https://wa.me/?text=${encodeURIComponent(`${message} ${url}`)}`;
  whatsapp.target = '_blank';
  whatsapp.rel = 'noopener';
  const telegram = el('a', text.telegram, 'button');
  telegram.href = `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(message)}`;
  telegram.target = '_blank';
  telegram.rel = 'noopener';
  const native = el('button', text.native);
  native.type = 'button';
  native.addEventListener('click', async () => {
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: shareTitle, text: message, url });
        return;
      } catch (error) {
        // The visitor closed the share sheet: not an error, no fallback.
        if (error instanceof DOMException && error.name === 'AbortError') return;
      }
    }
    status.textContent = (await copyText(url, input)) ? text.nativeFallbackCopied : text.copyFailed;
  });
  const open = el('a', text.openRoom, 'button');
  open.href = url;
  open.target = '_blank';
  open.rel = 'noopener';

  const qrBox = el('div', undefined, 'share-room__qr');
  qrBox.hidden = true;
  const qrImage = el('div', undefined, 'share-room__qr-image');
  qrImage.setAttribute('role', 'img');
  qrImage.setAttribute('aria-label', text.qrAlt(url));
  qrImage.innerHTML = renderQrSvg(url, { ecc: 'M', border: 4 });
  const download = el('button', text.downloadQr);
  download.type = 'button';
  download.addEventListener('click', () => downloadQrPng(url, artist.slug!));
  qrBox.append(qrImage, download);

  const toggleQr = el('button', text.showQr);
  toggleQr.type = 'button';
  toggleQr.setAttribute('aria-expanded', 'false');
  toggleQr.addEventListener('click', () => {
    qrBox.hidden = !qrBox.hidden;
    toggleQr.textContent = qrBox.hidden ? text.showQr : text.hideQr;
    toggleQr.setAttribute('aria-expanded', String(!qrBox.hidden));
  });

  actions.append(whatsapp, telegram, native, open, toggleQr);
  block.append(actions);
  block.append(el('p', text.nativeHelp, 'muted small'));
  block.append(qrBox, status);
  return block;
}


/**
 * Artist profile photo upload (own room for artists, any room for the
 * admin; enforced server-side). With no photo there is deliberately
 * no placeholder avatar — just the upload control.
 */
function artistPhotoBlock(artist: Artist): HTMLElement {
  const block = el('div', undefined, 'artist-photo');
  const heading = el('strong', t().admin.artistPhotoLabel);
  block.append(heading);
  if (artist.photo) {
    const img = el('img', undefined, 'artist-photo__img');
    img.src = artist.photo.startsWith('/') || artist.photo.startsWith('http') ? artist.photo : base + artist.photo;
    img.alt = t().admin.artistPhotoAlt(artist.name);
    block.append(img);
  }
  block.append(el('p', t().admin.artistPhotoHelp, 'muted small'));
  const file = el('input');
  file.type = 'file';
  file.accept = 'image/jpeg,image/png,image/webp,image/avif,image/gif';
  const upload = el('button', t().admin.uploadArtistPhoto);
  upload.type = 'button';
  upload.addEventListener('click', async () => {
    const chosen = file.files?.[0];
    if (!chosen) {
      file.click();
      return;
    }
    upload.disabled = true;
    const body = new FormData();
    body.set('photo', chosen);
    try {
      await apiJson(`artists/${encodeURIComponent(artist.id)}/photo`, { method: 'POST', body });
      statusMessage = t().admin.artistPhotoSaved;
      await refresh();
    } catch (error) {
      statusMessage = error instanceof Error ? error.message : 'Upload failed.';
    }
    render();
  });
  const row = el('div', undefined, 'row');
  row.append(file, upload);
  if (artist.photo) {
    const remove = el('button', t().admin.removeArtistPhoto, 'danger');
    remove.type = 'button';
    remove.addEventListener('click', async () => {
      try {
        await apiJson(`artists/${encodeURIComponent(artist.id)}/photo`, { method: 'DELETE' });
        statusMessage = t().admin.artistPhotoRemoved;
        await refresh();
      } catch (error) {
        statusMessage = error instanceof Error ? error.message : 'Remove failed.';
      }
      render();
    });
    row.append(remove);
  }
  block.append(row);
  return block;
}

function artistName(id: string): string {
  return artists.find((artist) => artist.id === id)?.name ?? id;
}

function visibleArtworks(): ArtworkRecord[] {
  if (!me) return [];
  return me.role === 'admin' ? artworks : artworks.filter((work) => work.artistId === me!.artistId);
}

/**
 * Share-card (OG) regeneration: for every published room visible to
 * this account whose stored card no longer matches its content hash,
 * render the card on a canvas (roomOg.ts) and upload it. Runs after
 * each data refresh (panel open, artwork/title/name save, publish
 * toggle), sequentially and capped per pass; failures are silent here
 * (the room link falls back to the generic card) and retry on the
 * next refresh, never in a loop for the same hash.
 */
let ogPassRunning = false;
const ogAttempted = new Set<string>();

async function ensureRoomOgImages(): Promise<void> {
  if (ogPassRunning || !me) return;
  const stale = artists
    .filter((artist) => artist.isPublished && artist.ogHash && !artist.ogReady)
    .filter((artist) => !ogAttempted.has(`${artist.id}:${artist.ogHash}`))
    .slice(0, 8);
  if (stale.length === 0) return;
  ogPassRunning = true;
  try {
    for (const artist of stale) {
      ogAttempted.add(`${artist.id}:${artist.ogHash}`);
      try {
        const blob = await renderRoomOgImage(artist, artworks, base);
        const form = new FormData();
        form.set('image', blob, 'og.jpg');
        form.set('hash', artist.ogHash!);
        await apiJson(`artists/${encodeURIComponent(artist.id)}/og`, {
          method: 'POST',
          body: form,
        });
        artist.ogReady = true;
      } catch {
        // Stale-hash 409 (content changed mid-render), image load or
        // network failure: the generic card serves meanwhile and the
        // next refresh retries with the then-current hash.
      }
    }
  } finally {
    ogPassRunning = false;
  }
}

async function refresh(): Promise<void> {
  const catalog = await apiJson<{ artists: Artist[]; artworks: ArtworkRecord[] }>('catalog?scope=panel');
  artists = catalog.artists;
  artworks = catalog.artworks;
  // Regenerate stale share-card (OG) images in the background: any
  // artwork/title/name edit or fresh publish lands here via refresh(),
  // so the room link card updates itself with no manual step.
  void ensureRoomOgImages();
  if (me?.role === 'admin') {
    const data = await apiJson<{ users: AdminUser[] }>('admin/users');
    adminUsers = data.users;
    adminSettings = await apiJson<AdminSettings>('admin/settings').catch(() => null);
    await refreshApplications();
    await refreshStorage();
  }
}

/** Artist applications are admin-only and must never block the panel. */
async function refreshApplications(): Promise<void> {
  try {
    applicationsInfo = await apiJson<ApplicationsInfo>('admin/applications');
    applicationsError = '';
  } catch (error) {
    applicationsInfo = null;
    applicationsError = error instanceof Error ? error.message : 'Applications check failed.';
  }
}

/** Storage gauge is admin-only and must never block the rest of the panel. */
async function refreshStorage(): Promise<void> {
  try {
    storage = await apiJson<StorageInfo>('admin/storage');
    storageError = '';
  } catch (error) {
    storage = null;
    storageError = error instanceof Error ? error.message : 'Storage check failed.';
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 'B';
  for (const next of units) {
    value /= 1024;
    unit = next;
    if (value < 1024) break;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${unit}`;
}

function formatPercent(percent: number): string {
  if (percent > 0 && percent < 0.01) return '<0.01%';
  return `${percent.toFixed(percent < 10 ? 2 : 1)}%`;
}

async function boot(): Promise<void> {
  try {
    const data = await apiJson<{ user: UserInfo; limits?: LimitsInfo }>('me');
    me = data.user;
    myLimits = data.limits ?? null;
    await refresh();
  } catch {
    me = null;
  }
  render();
}

function brandBlock(className = 'brand'): HTMLElement {
  const brand = el('div', undefined, className);
  const logo = el('img');
  logo.src = `${base}naiam-logo-transparent.png`;
  logo.alt = 'Naiam Studio';
  brand.append(el('span', 'Vanguardiart', 'brand-signature'), el('span', 'by', 'brand-by'), logo);
  return brand;
}

function render(): void {
  root.replaceChildren();
  document.title = me
    ? `Vanguardiart — ${me.role === 'admin' ? t().panel.adminPanel : t().panel.artistPanel}`
    : t().panel.accessTitle;
  const header = el('header');
  header.append(brandBlock());
  if (me) header.append(el('h1', me.role === 'admin' ? t().panel.adminPanel : t().panel.artistPanel));
  const nav = el('nav');
  const museumLink = el('a', t().panel.openMuseum, 'button');
  museumLink.href = base;
  nav.append(museumLink, createLanguageToggle());
  if (me) {
    nav.append(el('span', `${me.name} · ${me.role === 'admin' ? t().panel.adminRole : t().panel.artistRole(artistName(me.artistId ?? ''))}`, 'muted'));
    const logout = el('button', t().panel.logOut);
    logout.addEventListener('click', async () => {
      await apiFetch('auth/logout', { method: 'POST' }).catch(() => undefined);
      me = null;
      storage = null;
      myLimits = null;
      adminSettings = null;
      applicationsInfo = null;
      editingId = null;
      render();
    });
    nav.append(logout);
  }
  header.append(nav);

  const main = el('main');
  if (statusMessage) {
    const banner = el('section', undefined, 'card banner');
    banner.append(el('strong', statusMessage));
    main.append(banner);
  }

  const inviteToken = new URLSearchParams(location.search).get('invite');
  if (!me && inviteToken) main.append(acceptInviteCard(inviteToken));
  else if (!me) main.append(loginCard());
  else {
    if (me.role === 'admin') main.append(applicationsCard(), storageCard(), limitsCard(), artistsCard(), usersCard());
    else main.append(myRoomCard());
    main.append(artworkFormCard(), artworksCard());
  }

  const footer = el('footer', undefined, 'panel-footer muted small');
  const footerLogo = el('img');
  footerLogo.src = `${base}naiam-logo-transparent.png`;
  footerLogo.alt = 'Naiam Studio';
  const footerLink = el('a', 'naiamstudio.com');
  footerLink.href = 'https://naiamstudio.com';
  footerLink.target = '_blank';
  footerLink.rel = 'noopener';
  footer.append(el('span', 'Vanguardiart', 'brand-signature'), el('span', 'by', 'brand-by'), footerLogo, el('span', '·'), footerLink);
  main.append(footer);
  root.append(header, main);
}

function field(labelText: string, input: HTMLElement): HTMLLabelElement {
  const label = el('label', labelText);
  label.append(input);
  return label;
}
function textInput(value = '', placeholder = ''): HTMLInputElement {
  const input = el('input');
  input.value = value;
  input.placeholder = placeholder;
  return input;
}

function loginCard(): HTMLElement {
  const card = el('section', undefined, 'card login-card');
  card.append(brandBlock('login-brand'));
  card.append(el('h1', t().panel.signInTitle));
  card.append(el('p', t().panel.signInLead, 'muted lead'));
  const form = el('form');
  const grid = el('div', undefined, 'grid');
  const email = textInput('', 'you@example.com');
  email.type = 'email';
  email.required = true;
  email.autocomplete = 'username';
  const password = textInput();
  password.type = 'password';
  password.required = true;
  password.autocomplete = 'current-password';
  grid.append(field(t().panel.email, email), field(t().panel.password, password));
  const submit = el('button', t().panel.signIn, 'primary');
  submit.type = 'submit';
  const captcha = captchaBlock('login', submit);
  const formError = el('p', '', 'form-error');
  formError.hidden = true;
  formError.setAttribute('aria-live', 'polite');
  const row = el('div', undefined, 'row');
  row.append(submit);
  form.append(grid, captcha.element, formError, row);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!captcha.token()) return;
    submit.disabled = true;
    formError.hidden = true;
    try {
      const data = await apiJson<{ user: UserInfo }>('auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: email.value.trim(),
          password: password.value,
          turnstileToken: captcha.token(),
        }),
      });
      me = data.user;
      const next = safeNextPath();
      if (next) {
        location.assign(next);
        return;
      }
      statusMessage = t().panel.welcomeBack(me.name);
      myLimits = (await apiJson<{ limits?: LimitsInfo }>('me').catch((): { limits?: LimitsInfo } => ({}))).limits ?? null;
      await refresh();
      render();
    } catch (error) {
      // Keep the typed fields; only the captcha token is single-use,
      // so reset the widget and require a fresh check to retry.
      formError.textContent = captchaErrorMessage(error, 'Sign in failed.');
      formError.hidden = false;
      captcha.reset();
    }
  });
  card.append(form);
  return card;
}

function acceptInviteCard(token: string): HTMLElement {
  const card = el('section', undefined, 'card login-card');
  card.append(brandBlock('login-brand'));
  card.append(el('h1', t().panel.inviteTitle));
  card.append(el('p', t().panel.inviteLead, 'muted lead'));
  const form = el('form');
  const grid = el('div', undefined, 'grid');
  const name = textInput('', 'Your name');
  name.required = true;
  name.autocomplete = 'name';
  const email = textInput('', 'you@example.com');
  email.type = 'email';
  email.autocomplete = 'username';
  const password = textInput();
  password.type = 'password';
  password.required = true;
  password.minLength = 10;
  password.autocomplete = 'new-password';
  grid.append(field(t().panel.name, name), field(t().panel.inviteEmail, email), field(t().panel.newPassword, password));
  const submit = el('button', t().panel.createAccount, 'primary');
  submit.type = 'submit';
  const captcha = captchaBlock('invite', submit);
  const formError = el('p', '', 'form-error');
  formError.hidden = true;
  formError.setAttribute('aria-live', 'polite');
  const row = el('div', undefined, 'row');
  row.append(submit);
  form.append(grid, captcha.element, formError, row);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!captcha.token()) return;
    submit.disabled = true;
    formError.hidden = true;
    try {
      const data = await apiJson<{ user: UserInfo }>('auth/accept-invite', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token,
          name: name.value.trim(),
          email: email.value.trim(),
          password: password.value,
          turnstileToken: captcha.token(),
        }),
      });
      me = data.user;
      const next = safeNextPath();
      if (next) {
        location.assign(next);
        return;
      }
      myLimits = (await apiJson<{ limits?: LimitsInfo }>('me').catch((): { limits?: LimitsInfo } => ({}))).limits ?? null;
      history.replaceState(null, '', location.pathname);
      statusMessage = t().panel.accountCreated(me.name);
      await refresh();
      render();
    } catch (error) {
      formError.textContent = captchaErrorMessage(error, 'Could not accept the invite.');
      formError.hidden = false;
      captcha.reset();
    }
  });
  card.append(form);
  return card;
}

function myRoomCard(): HTMLElement {
  const card = el('section', undefined, 'card');
  const mine = artists.find((artist) => artist.id === me?.artistId);
  card.append(el('h2', mine ? t().panel.myRoom(mine.name) : t().panel.artistPanel));
  if (!mine) {
    card.append(el('p', t().panel.noRoomAssigned, 'muted'));
    return card;
  }
  card.append(
    el(
      'p',
      mine.isPublished ? `● ${t().admin.roomPublished}` : `● ${t().admin.roomHidden} — ${t().admin.roomHiddenNote}`,
      mine.isPublished ? 'room-status published' : 'room-status hidden-room',
    ),
  );
  card.append(previewRoomLink(mine.id));
  const share = shareRoomBlock(mine);
  if (share) card.append(share);
  card.append(artistPhotoBlock(mine));
  if (myLimits) {
    card.append(
      el(
        'p',
        t().admin.yourLimits(myLimits.artworkCount, myLimits.maxArtworksPerArtist, myLimits.maxUploadMb),
        'muted',
      ),
    );
  }
  const form = el('form');
  const grid = el('div', undefined, 'grid');
  const name = textInput(mine.name);
  const bio = textInput(mine.bio, 'Short bio shown in your room');
  const exhibitionTitle = textInput(mine.exhibitionTitle ?? '', 'El despertar Ikira');
  grid.append(
    field('Artist name shown in the room', name),
    field('Bio', bio),
    field(t().admin.exhibitionTitleLabel, exhibitionTitle),
  );
  card.append(el('p', t().admin.exhibitionTitleHelp, 'muted small'));
  const submit = el('button', 'Save room profile', 'primary');
  submit.type = 'submit';
  const row = el('div', undefined, 'row');
  row.append(submit);
  form.append(grid, row);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      await apiJson(`artists/${encodeURIComponent(mine.id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: name.value.trim(),
          bio: bio.value.trim(),
          exhibitionTitle: exhibitionTitle.value.trim(),
        }),
      });
      statusMessage = 'Room profile saved.';
      await refresh();
    } catch (error) {
      statusMessage = error instanceof Error ? error.message : 'Save failed.';
    }
    render();
  });
  card.append(form);
  return card;
}


function applicationsCard(): HTMLElement {
  const es = language() === 'es';
  const card = el('section', undefined, 'card applications-card');
  const heading = el('div', undefined, 'storage-heading');
  heading.append(el('h2', es ? 'Postulaciones de artistas (/artist)' : 'Artist applications (/artist)'));
  const refreshButton = el('button', es ? 'Actualizar' : 'Refresh');
  refreshButton.addEventListener('click', async () => {
    refreshButton.disabled = true;
    await refreshApplications();
    render();
  });
  heading.append(refreshButton);
  card.append(heading);
  if (!applicationsInfo) {
    card.append(el('p', applicationsError || (es ? 'Cargando postulaciones…' : 'Loading applications…'), 'muted'));
    return card;
  }
  const { settings, quota, applications } = applicationsInfo;
  const newCount = applications.filter((a) => a.status === 'new').length;
  card.append(
    el(
      'p',
      es
        ? `Cupo: ${quota.usedApplications}/${quota.maxApplications} postulaciones · quedan ${quota.remainingSlots} lugares · ` +
            `almacenamiento de postulaciones ${formatBytes(quota.reservedBytes)} reservados de ${formatBytes(quota.allowanceBytes)} ` +
            `(presupuesto ${formatBytes(quota.budgetBytes)}, margen de seguridad incluido) · ` +
            `${quota.activeReservations} reserva(s) en curso (${formatBytes(quota.activeReservationBytes)}) · ` +
            `${newCount} nueva(s) sin revisar. Cada postulación: hasta ${quota.maxFiles} obras, ` +
            `${formatBytes(quota.maxFileBytes)} por archivo, ${formatBytes(quota.maxTotalBytes)} en total. ` +
            'El lugar y los bytes se reservan antes de subir: nadie carga archivos para después quedarse sin cupo.'
        : `Quota: ${quota.usedApplications}/${quota.maxApplications} applications · ${quota.remainingSlots} spots left · ` +
            `application storage ${formatBytes(quota.reservedBytes)} reserved of ${formatBytes(quota.allowanceBytes)} ` +
            `(budget ${formatBytes(quota.budgetBytes)}, safety margin included) · ` +
            `${quota.activeReservations} reservation(s) in flight (${formatBytes(quota.activeReservationBytes)}) · ` +
            `${newCount} new. Each application: up to ${quota.maxFiles} works, ` +
            `${formatBytes(quota.maxFileBytes)} per file, ${formatBytes(quota.maxTotalBytes)} total. ` +
            'Slot and bytes are reserved before upload: nobody uploads files only to run out of quota.',
      'small',
    ),
  );

  // Quota settings: open/close, max applications, storage budget.
  const settingsForm = el('form');
  const openLabel = el('label', undefined, 'sold-field');
  const openToggle = el('input', undefined, 'sold-toggle');
  openToggle.type = 'checkbox';
  openToggle.checked = settings.open;
  openLabel.append(openToggle, el('span', es ? 'Postulaciones abiertas' : 'Applications open'));
  const maxInput = textInput(String(settings.maxApplications));
  maxInput.type = 'number';
  maxInput.min = '1';
  maxInput.max = '500';
  const budgetInput = textInput(String(settings.budgetMb));
  budgetInput.type = 'number';
  budgetInput.min = '16';
  budgetInput.max = '800';
  const settingsGrid = el('div', undefined, 'grid');
  settingsGrid.append(
    field(es ? 'Máx. postulaciones' : 'Max applications', maxInput),
    field(es ? 'Presupuesto de almacenamiento (MB)' : 'Storage budget (MB)', budgetInput),
  );
  const saveSettings = el('button', es ? 'Guardar cupo' : 'Save quota', 'primary');
  saveSettings.type = 'submit';
  settingsForm.append(openLabel, settingsGrid, saveSettings);
  settingsForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    saveSettings.disabled = true;
    try {
      await apiJson('admin/applications/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          open: openToggle.checked,
          maxApplications: Number(maxInput.value),
          budgetMb: Number(budgetInput.value),
        }),
      });
      statusMessage = es ? 'Cupo de postulaciones guardado.' : 'Application quota saved.';
      await refreshApplications();
    } catch (error) {
      statusMessage = error instanceof Error ? error.message : 'Error';
    }
    render();
  });
  card.append(settingsForm);

  if (applications.length === 0) {
    card.append(el('p', es ? 'Todavía no hay postulaciones.' : 'No applications yet.', 'muted'));
    return card;
  }

  const statusLabel = (status: ArtistApplication['status']): string =>
    es
      ? { new: 'Nueva', reviewed: 'Revisada', accepted: 'Aceptada', rejected: 'Rechazada' }[status]
      : { new: 'New', reviewed: 'Reviewed', accepted: 'Accepted', rejected: 'Rejected' }[status];

  for (const application of applications) {
    const block = el('article', undefined, 'application');
    const titleRow = el('div', undefined, 'row');
    titleRow.append(
      el('strong', application.artist_name),
      el('span', statusLabel(application.status), `application-status ${application.status}`),
      el(
        'span',
        `${application.city}, ${application.country} · ${application.discipline} · ${new Date(application.created_at).toLocaleDateString(locale())}`,
        'muted small',
      ),
    );
    block.append(titleRow);
    const contact = el('p', undefined, 'small');
    const mail = el('a', application.email);
    mail.href = `mailto:${application.email}`;
    contact.append(mail);
    if (application.real_name) contact.append(document.createTextNode(` · ${application.real_name}`));
    if (application.exhibition_title) {
      contact.append(document.createTextNode(` · “${application.exhibition_title}”`));
    }
    if (application.artwork_count !== null) {
      contact.append(document.createTextNode(es ? ` · ${application.artwork_count} obras listas` : ` · ${application.artwork_count} works ready`));
    }
    contact.append(document.createTextNode(
      es
        ? ` · ${application.work_count} obra(s) adjunta(s), ${formatBytes(application.actual_bytes)}`
        : ` · ${application.work_count} attached work(s), ${formatBytes(application.actual_bytes)}`,
    ));
    block.append(contact);
    block.append(el('p', application.bio, 'small'));
    if (application.message) block.append(el('p', application.message, 'small muted'));
    const links = el('div', undefined, 'row');
    for (const [label, url] of [
      ['Instagram', application.instagram_url],
      [es ? 'Web' : 'Website', application.website_url],
      ['Portfolio', application.portfolio_url],
    ] as [string, string | null][]) {
      if (!url) continue;
      const link = el('a', label, 'button');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      links.append(link);
    }
    if (links.childElementCount) block.append(links);

    if (openApplicationId === application.id && openApplicationWorks.length) {
      const works = el('div', undefined, 'works');
      for (const work of openApplicationWorks) {
        const item = el('div', undefined, 'work');
        const img = el('img');
        img.src = api(`admin/applications/${encodeURIComponent(application.id)}/works/${encodeURIComponent(work.id)}/image`);
        img.alt = work.title || application.artist_name;
        img.loading = 'lazy';
        const meta = el('div');
        meta.append(
          el('strong', work.title || (es ? 'Sin título' : 'Untitled')),
          el('span', [work.technique, work.year, formatBytes(work.size_bytes)].filter(Boolean).join(' · ')),
        );
        item.append(img, meta);
        works.append(item);
      }
      block.append(works);
    }

    const actions = el('div', undefined, 'row');
    if (application.work_count > 0) {
      const toggleWorks = el('button', openApplicationId === application.id
        ? (es ? 'Ocultar obras' : 'Hide works')
        : (es ? 'Ver obras' : 'View works'));
      toggleWorks.addEventListener('click', async () => {
        if (openApplicationId === application.id) {
          openApplicationId = null;
          openApplicationWorks = [];
          render();
          return;
        }
        toggleWorks.disabled = true;
        try {
          const detail = await apiJson<{ works: ApplicationWork[] }>(
            `admin/applications/${encodeURIComponent(application.id)}`,
          );
          openApplicationId = application.id;
          openApplicationWorks = detail.works;
        } catch (error) {
          statusMessage = error instanceof Error ? error.message : 'Error';
        }
        render();
      });
      actions.append(toggleWorks);
    }
    const statusSelect = el('select');
    for (const status of ['new', 'reviewed', 'accepted', 'rejected'] as const) {
      const option = el('option', statusLabel(status));
      option.value = status;
      option.selected = application.status === status;
      statusSelect.append(option);
    }
    statusSelect.addEventListener('change', async () => {
      statusSelect.disabled = true;
      try {
        await apiJson(`admin/applications/${encodeURIComponent(application.id)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: statusSelect.value }),
        });
        statusMessage = es ? 'Estado actualizado.' : 'Status updated.';
        await refreshApplications();
      } catch (error) {
        statusMessage = error instanceof Error ? error.message : 'Error';
      }
      render();
    });
    actions.append(statusSelect);
    if (!application.accepted_artist_id) {
      const accept = el('button', es ? 'Aceptar: crear sala oculta + invitación' : 'Accept: create hidden room + invite', 'primary');
      accept.addEventListener('click', async () => {
        if (!window.confirm(es
          ? `¿Aceptar a ${application.artist_name}? Se crea su sala oculta y un link de invitación de un uso para compartirle. No se envía ningún email.`
          : `Accept ${application.artist_name}? This creates their hidden room and a one-use invite link to share. No email is sent.`)) return;
        accept.disabled = true;
        try {
          const result = await apiJson<{ inviteUrl?: string; alreadyAccepted?: boolean }>(
            `admin/applications/${encodeURIComponent(application.id)}/accept`,
            { method: 'POST' },
          );
          inviteLink = result.inviteUrl ?? '';
          statusMessage = result.alreadyAccepted
            ? (es ? 'Esta postulación ya estaba aceptada.' : 'This application was already accepted.')
            : (es ? 'Sala oculta creada. Compartí el link de invitación con el artista.' : 'Hidden room created. Share the invite link with the artist.');
          await refresh();
        } catch (error) {
          statusMessage = error instanceof Error ? error.message : 'Error';
        }
        render();
      });
      actions.append(accept);
    } else {
      actions.append(el('span', es ? `Sala: ${application.accepted_artist_id}` : `Room: ${application.accepted_artist_id}`, 'muted small'));
    }
    const remove = el('button', es ? 'Eliminar' : 'Delete', 'danger');
    remove.addEventListener('click', async () => {
      if (!window.confirm(es
        ? `¿Eliminar la postulación de ${application.artist_name} y sus archivos? Se libera su lugar del cupo.`
        : `Delete ${application.artist_name}'s application and files? Their quota spot is freed.`)) return;
      remove.disabled = true;
      try {
        await apiJson(`admin/applications/${encodeURIComponent(application.id)}`, { method: 'DELETE' });
        if (openApplicationId === application.id) {
          openApplicationId = null;
          openApplicationWorks = [];
        }
        statusMessage = es ? 'Postulación eliminada, cupo liberado.' : 'Application deleted, quota freed.';
        await refreshApplications();
        await refreshStorage();
      } catch (error) {
        statusMessage = error instanceof Error ? error.message : 'Error';
      }
      render();
    });
    actions.append(remove);
    block.append(actions);
    card.append(block);
  }
  if (inviteLink) {
    const inviteRow = el('div', undefined, 'row');
    const inviteInput = textInput(inviteLink);
    inviteInput.readOnly = true;
    inviteInput.addEventListener('click', () => inviteInput.select());
    const copy = el('button', es ? 'Copiar invitación' : 'Copy invite');
    copy.addEventListener('click', async () => {
      await navigator.clipboard.writeText(inviteLink).catch(() => undefined);
      statusMessage = es ? 'Link de invitación copiado.' : 'Invite link copied.';
      render();
    });
    inviteRow.append(inviteInput, copy);
    card.append(inviteRow);
  }
  return card;
}

function storageCard(): HTMLElement {
  const card = el('section', undefined, 'card storage-card');
  const heading = el('div', undefined, 'storage-heading');
  heading.append(el('h2', t().admin.storageTitle));
  const refreshButton = el('button', t().admin.refresh);
  refreshButton.addEventListener('click', async () => {
    refreshButton.disabled = true;
    await refreshStorage();
    render();
  });
  heading.append(refreshButton);
  card.append(heading);

  if (!storage) {
    card.append(el('p', storageError ? t().admin.storageCheckFailed(storageError) : t().admin.checkingStorage, 'muted'));
    return card;
  }

  const backendName = storage.backend === 'r2' ? 'Cloudflare R2' : storage.backend === 'kv' ? 'Cloudflare Workers KV' : 'No storage bound';
  const summary = el('div', undefined, 'storage-summary');
  summary.append(
    el('strong', t().admin.usedOf(formatBytes(storage.usedBytes), formatBytes(storage.limitBytes)), 'storage-used'),
    el('span', t().admin.percentUsed(formatPercent(storage.percent), backendName), `storage-status ${storage.status}`),
  );
  card.append(summary);

  const bar = el('div', undefined, 'storage-bar');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  bar.setAttribute('aria-valuenow', String(Math.min(100, storage.percent)));
  bar.setAttribute('aria-label', `Image storage ${formatPercent(storage.percent)} used`);
  const fill = el('span', undefined, `storage-fill ${storage.status}`);
  fill.style.width = `${Math.min(100, storage.percent)}%`;
  if (storage.usedBytes > 0) fill.style.minWidth = '3px';
  bar.append(fill);
  card.append(bar);

  const checked = new Date(storage.checkedAt);
  card.append(
    el(
      'p',
      `${t().admin.uploadedImages(storage.imageCount)} · ${storage.limitLabel} · ${t().admin.checkedAt(Number.isNaN(checked.getTime()) ? storage.checkedAt : checked.toLocaleString(locale()))}`,
      'muted small',
    ),
  );

  if (storage.status === 'ok') {
    card.append(el('p', t().admin.storageOk, 'small'));
  } else if (storage.backend === 'kv') {
    card.append(
      el(
        'p',
        storage.status === 'critical'
          ? t().admin.storageCriticalKv
          : t().admin.storageWarningKv,
        'small storage-warning-text',
      ),
    );
  } else {
    card.append(el('p', t().admin.storageWarningOther, 'small storage-warning-text'));
  }

  card.append(el('p', storage.note, 'muted small'));
  return card;
}

function limitsCard(): HTMLElement {
  const card = el('section', undefined, 'card');
  card.append(el('h2', t().admin.limitsTitle));
  card.append(
    el(
      'p',
      t().admin.limitsLead,
      'muted',
    ),
  );
  if (!adminSettings) {
    card.append(el('p', t().admin.limitsLoadFailed, 'muted'));
    return card;
  }
  const form = el('form');
  const grid = el('div', undefined, 'grid');
  const maxArtworks = textInput(String(adminSettings.global.maxArtworksPerArtist));
  maxArtworks.type = 'number';
  maxArtworks.min = '1';
  maxArtworks.max = '500';
  maxArtworks.step = '1';
  maxArtworks.required = true;
  const maxUpload = textInput(String(adminSettings.global.maxUploadMb));
  maxUpload.type = 'number';
  maxUpload.min = '0.1';
  maxUpload.max = String(adminSettings.maxUploadMbCap);
  maxUpload.step = '0.1';
  maxUpload.required = true;
  grid.append(
    field(t().admin.globalMaxArtworks, maxArtworks),
    field(t().admin.globalMaxUpload(adminSettings.maxUploadMbCap), maxUpload),
  );
  const submit = el('button', t().admin.saveGlobalLimits, 'primary');
  submit.type = 'submit';
  const row = el('div', undefined, 'row');
  row.append(submit);
  form.append(
    grid,
    el(
      'p',
      t().admin.limitsCapNote(adminSettings.maxUploadMbCap),
      'muted small',
    ),
    row,
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      await apiJson('admin/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          maxArtworksPerArtist: Number(maxArtworks.value),
          maxUploadMb: Number(maxUpload.value),
        }),
      });
      statusMessage = t().admin.globalLimitsSaved;
      await refresh();
    } catch (error) {
      statusMessage = error instanceof Error ? error.message : 'Could not save limits.';
    }
    render();
  });
  card.append(form);
  return card;
}

function artistsCard(): HTMLElement {
  const card = el('section', undefined, 'card');
  card.append(el('h2', 'Artists & rooms'));
  card.append(el('p', 'One room per artist. Adding an artist creates their room; then invite them from Users & invites below and assign that room.', 'muted'));
  card.append(el('p', t().admin.newRoomHiddenNote, 'muted small'));
  const list = el('div', undefined, 'grid');
  for (const artist of artists) {
    const count = artworks.filter((work) => work.artistId === artist.id).length;
    const box = el('div', undefined, 'card');
    const settings = adminSettings?.artists.find((entry) => entry.id === artist.id);
    const statusBadge = el(
      'span',
      artist.isPublished ? `● ${t().admin.roomPublished}` : `● ${t().admin.roomHidden}`,
      artist.isPublished ? 'room-status published' : 'room-status hidden-room',
    );
    const togglePublish = el('button', artist.isPublished ? t().admin.hideRoom : t().admin.publishRoom,
      artist.isPublished ? '' : 'primary');
    togglePublish.addEventListener('click', async () => {
      try {
        await apiJson(`artists/${encodeURIComponent(artist.id)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ isPublished: !artist.isPublished }),
        });
        statusMessage = t().admin.roomStatusSaved(artist.name, !artist.isPublished);
        await refresh();
      } catch (error) {
        statusMessage = error instanceof Error ? error.message : 'Save failed.';
      }
      render();
    });
    const nameRow = el('div', undefined, 'artist-name-row');
    if (artist.photo) {
      const thumb = el('img', undefined, 'artist-photo__img artist-photo__img--small');
      thumb.src = artist.photo.startsWith('/') || artist.photo.startsWith('http') ? artist.photo : base + artist.photo;
      thumb.alt = t().admin.artistPhotoAlt(artist.name);
      nameRow.append(thumb);
    }
    nameRow.append(el('strong', artist.name));
    box.append(
      nameRow,
      statusBadge,
      togglePublish,
      previewRoomLink(artist.id),
      el('p', artist.bio, 'muted small'),
      el(
        'p',
        settings
          ? `${t().admin.paintingsOf(count, settings.effectiveMaxArtworks, settings.effectiveMaxUploadMb)} · room id: ${artist.id}`
          : `${count} painting${count === 1 ? '' : 's'} · room id: ${artist.id}`,
        'small',
      ),
    );
    if (settings && adminSettings) {
      const overrideArtworks = textInput(
        settings.maxArtworksOverride === null ? '' : String(settings.maxArtworksOverride),
        t().admin.globalPlaceholder(String(adminSettings.global.maxArtworksPerArtist)),
      );
      overrideArtworks.type = 'number';
      overrideArtworks.min = '1';
      overrideArtworks.max = '500';
      overrideArtworks.step = '1';
      const overrideUpload = textInput(
        settings.maxUploadMbOverride === null ? '' : String(settings.maxUploadMbOverride),
        t().admin.globalPlaceholder(`${adminSettings.global.maxUploadMb} MB`),
      );
      overrideUpload.type = 'number';
      overrideUpload.min = '0.1';
      overrideUpload.max = String(adminSettings.maxUploadMbCap);
      overrideUpload.step = '0.1';
      const saveLimits = el('button', t().admin.saveArtistLimits);
      saveLimits.addEventListener('click', async () => {
        try {
          await apiJson(`artists/${encodeURIComponent(artist.id)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              maxArtworks: overrideArtworks.value.trim() === '' ? null : Number(overrideArtworks.value),
              maxUploadMb: overrideUpload.value.trim() === '' ? null : Number(overrideUpload.value),
            }),
          });
          statusMessage = t().admin.artistLimitsSaved(artist.name);
          await refresh();
        } catch (error) {
          statusMessage = error instanceof Error ? error.message : 'Could not save artist limits.';
        }
        render();
      });
      const limitGrid = el('div', undefined, 'grid');
      limitGrid.append(
        field(t().admin.overrideArtworks, overrideArtworks),
        field(t().admin.overrideUpload, overrideUpload),
      );
      box.append(limitGrid, saveLimits);
    }
    const exhibitionTitle = textInput(artist.exhibitionTitle ?? '', 'El despertar Ikira');
    const saveTitle = el('button', t().admin.saveExhibitionTitle);
    saveTitle.addEventListener('click', async () => {
      try {
        await apiJson(`artists/${encodeURIComponent(artist.id)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ exhibitionTitle: exhibitionTitle.value.trim() }),
        });
        statusMessage = t().admin.saveExhibitionTitle + ' ✓';
        await refresh();
      } catch (error) {
        statusMessage = error instanceof Error ? error.message : 'Save failed.';
      }
      render();
    });
    box.append(field(t().admin.exhibitionTitleLabel, exhibitionTitle), saveTitle);
    const share = shareRoomBlock(artist);
    if (share) box.append(share);
    box.append(artistPhotoBlock(artist));
    const remove = el('button', 'Delete room', 'danger');
    remove.addEventListener('click', async () => {
      if (!confirm(`Delete the room of ${artist.name} and all its paintings? This cannot be undone.`)) return;
      try {
        await apiJson(`artists/${encodeURIComponent(artist.id)}`, { method: 'DELETE' });
        statusMessage = `Room of ${artist.name} deleted.`;
        await refresh();
      } catch (error) {
        statusMessage = error instanceof Error ? error.message : 'Delete failed.';
      }
      render();
    });
    box.append(remove);
    list.append(box);
  }
  card.append(list);

  const form = el('form');
  const grid = el('div', undefined, 'grid');
  const name = textInput('', 'e.g. Sofia Rivera');
  name.required = true;
  const bio = textInput('', 'Short bio shown in the room');
  const exhibitionTitle = textInput('', 'El despertar Ikira');
  grid.append(field('New artist name', name), field('Bio', bio), field(t().admin.exhibitionTitleLabel, exhibitionTitle));
  const add = el('button', 'Add artist + room', 'primary');
  add.type = 'submit';
  const row = el('div', undefined, 'row');
  row.append(add);
  form.append(grid, row);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      await apiJson('artists', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: name.value.trim(),
          bio: bio.value.trim(),
          exhibitionTitle: exhibitionTitle.value.trim(),
        }),
      });
      statusMessage = `Room created for ${name.value.trim()} (hidden until you publish it). Now invite them below.`;
      await refresh();
    } catch (error) {
      statusMessage = error instanceof Error ? error.message : 'Could not add artist.';
    }
    render();
  });
  card.append(form);
  return card;
}

function usersCard(): HTMLElement {
  const card = el('section', undefined, 'card');
  card.append(el('h2', 'Users & invites'));
  card.append(el('p', 'Invite an artist to their assigned room. The invite link is shown once — copy it and send it to them yourself (email delivery is not wired yet). Links expire in 14 days and work once.', 'muted'));

  const list = el('div', undefined, 'grid');
  for (const user of adminUsers) {
    const box = el('div', undefined, 'card');
    box.append(
      el('strong', `${user.name} (${user.role})`),
      el('p', user.email, 'muted small'),
      el('p', user.role === 'admin' ? 'Manages everything' : `Room: ${user.artistId ? artistName(user.artistId) : 'none assigned'}`, 'small'),
    );
    if (user.disabled_at) box.append(el('p', 'Disabled', 'small'));
    if (user.role === 'artist') {
      const select = el('select');
      select.append(new Option('— no room —', ''));
      for (const artist of artists) select.append(new Option(artist.name, artist.id));
      select.value = user.artistId ?? '';
      select.addEventListener('change', async () => {
        try {
          await apiJson(`admin/users/${encodeURIComponent(user.id)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ artistId: select.value || null }),
          });
          statusMessage = `Room assignment updated for ${user.name}.`;
          await refresh();
        } catch (error) {
          statusMessage = error instanceof Error ? error.message : 'Assignment failed.';
        }
        render();
      });
      box.append(field('Assigned room', select));
    }
    if (user.id !== me?.id) {
      const remove = el('button', 'Delete user', 'danger');
      remove.addEventListener('click', async () => {
        if (!confirm(`Delete the account of ${user.name}? Their room and paintings stay.`)) return;
        try {
          await apiJson(`admin/users/${encodeURIComponent(user.id)}`, { method: 'DELETE' });
          statusMessage = `User ${user.name} deleted.`;
          await refresh();
        } catch (error) {
          statusMessage = error instanceof Error ? error.message : 'Delete failed.';
        }
        render();
      });
      box.append(remove);
    }
    list.append(box);
  }
  card.append(list);

  const form = el('form');
  const grid = el('div', undefined, 'grid');
  const email = textInput('', 'artist@example.com');
  email.type = 'email';
  const room = el('select');
  for (const artist of artists) room.append(new Option(artist.name, artist.id));
  const role = el('select');
  role.append(new Option('Artist — manages only their room', 'artist'), new Option('Admin — manages everything', 'admin'));
  grid.append(field('Invite email (optional, locks the invite to it)', email), field('Role', role), field('Assigned room (artists)', room));
  const submit = el('button', 'Create invite link', 'primary');
  submit.type = 'submit';
  const row = el('div', undefined, 'row');
  row.append(submit);
  form.append(grid, row);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const data = await apiJson<{ inviteUrl: string }>('admin/invites', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: email.value.trim() || undefined, role: role.value, artistId: room.value }),
      });
      inviteLink = data.inviteUrl;
      statusMessage = 'Invite link created — copy it below and send it to the artist.';
    } catch (error) {
      statusMessage = error instanceof Error ? error.message : 'Could not create invite.';
    }
    render();
  });
  card.append(form);
  if (inviteLink) {
    const box = el('div', undefined, 'card banner');
    const input = textInput(inviteLink);
    input.readOnly = true;
    input.addEventListener('click', () => input.select());
    box.append(el('strong', 'Invite link (shown once):'), field('Copy and send this link', input));
    card.append(box);
  }
  return card;
}

function artworkFormCard(): HTMLElement {
  const editing = editingId ? artworks.find((work) => work.id === editingId) : undefined;
  const card = el('section', undefined, 'card');
  card.append(el('h2', editing ? `Edit painting — ${editing.titleEn ?? editing.title}` : 'Add a painting to the room'));
  if (me?.role === 'artist' && !me.artistId) {
    card.append(el('p', t().panel.noRoomHang, 'muted'));
    return card;
  }

  const form = el('form');
  const grid = el('div', undefined, 'grid');
  const title = textInput(editing?.titleEn ?? editing?.title ?? '');
  title.required = true;
  const year = textInput(editing?.year ?? '', t().admin.datePlaceholder);
  const technique = textInput(editing?.techniqueEn ?? editing?.technique ?? '', t().admin.techniquePlaceholder);
  const room = el('select');
  const roomOptions = me?.role === 'admin' ? artists : artists.filter((artist) => artist.id === me?.artistId);
  for (const artist of roomOptions) room.append(new Option(artist.name, artist.id));
  room.value = editing?.artistId ?? roomOptions[0]?.id ?? '';
  room.disabled = me?.role !== 'admin' || Boolean(editing);
  const width = textInput(String(editing?.width ?? 1));
  width.type = 'number';
  width.step = '0.01';
  width.min = '0.05';
  const height = textInput(String(editing?.height ?? 1.2));
  height.type = 'number';
  height.step = '0.01';
  height.min = '0.05';
  const description = textInput(editing?.descriptionEn ?? editing?.description ?? '', 'Shown under the image on the catalogue card');
  const url = textInput(editing?.image?.startsWith('https://') ? editing.image : '', 'https://…');
  url.type = 'url';
  const file = el('input');
  file.type = 'file';
  file.accept = 'image/jpeg,image/png,image/webp,image/avif,image/gif';
  const maxMbForRoom = () =>
    artists.find((artist) => artist.id === room.value)?.maxUploadMb ?? myLimits?.maxUploadMb ?? 8;
  const fileLabel = field(t().admin.uploadImageLabel(maxMbForRoom()), file);
  room.addEventListener('change', () => {
    fileLabel.firstChild!.textContent = t().admin.uploadImageLabel(maxMbForRoom());
  });

  const price = textInput(editing?.priceAmount === undefined ? '' : String(editing.priceAmount), 'e.g. 1200 or 0.5');
  price.type = 'number';
  price.min = '0';
  price.step = 'any';
  const currency = el('select');
  for (const code of PRICE_CURRENCIES) currency.append(new Option(t().admin.currencyOption(code), code));
  currency.value = editing?.priceCurrency ?? 'USD';
  const purchaseUrl = textInput(editing?.purchaseUrl ?? '', 'https://opensea.io/assets/…');
  purchaseUrl.type = 'url';
  const marketplacePreview = el('p', '', 'muted small marketplace-preview');
  const updateMarketplacePreview = () => {
    marketplacePreview.replaceChildren();
    const value = purchaseUrl.value.trim();
    if (!value) {
      marketplacePreview.textContent = t().admin.purchaseLinkHelp;
      return;
    }
    const market = marketplaceOf(value);
    if (!market) {
      marketplacePreview.textContent = t().admin.purchaseLinkInvalid;
      return;
    }
    const icon = el('img');
    icon.src = market.faviconUrl;
    icon.alt = '';
    icon.width = 16;
    icon.height = 16;
    icon.addEventListener('error', () => icon.remove());
    marketplacePreview.append(
      icon,
      document.createTextNode(
        market.recognized
          ? ` ${t().admin.marketplaceDetected(market.name)}`
          : ` ${t().admin.siteDetected(market.domain)}`,
      ),
    );
  };
  purchaseUrl.addEventListener('input', updateMarketplacePreview);
  updateMarketplacePreview();
  const sold = el('input');
  sold.type = 'checkbox';
  sold.className = 'sold-toggle';
  sold.checked = editing?.isSold === true;
  const soldField = field(t().admin.soldLabel, sold);
  soldField.classList.add('sold-field');
  const soldHelp = el('p', t().admin.soldHelp, 'muted small');

  grid.append(
    field('Title', title),
    field(t().admin.techniqueLabel, technique),
    field(t().admin.dateLabel, year),
    field('Room (artist)', room),
    field('Width (m)', width),
    field('Height (m)', height),
    field(t().admin.descriptionLabel, description),
    field('Image URL (https, if not uploading)', url),
    fileLabel,
    field(t().admin.priceLabel, price),
    field(t().admin.currencyLabel, currency),
    field(t().admin.purchaseLinkLabel, purchaseUrl),
    soldField,
  );

  const preview = el('img');
  preview.alt = 'Painting preview';
  preview.style.cssText = 'max-width:16rem;max-height:12rem;border-radius:12px;display:none';
  if (editing?.image) {
    preview.src = editing.image.startsWith('/') || editing.image.startsWith('http') ? editing.image : base + editing.image;
    preview.style.display = 'block';
  }
  file.addEventListener('change', () => {
    const chosen = file.files?.[0];
    if (!chosen) return;
    preview.src = URL.createObjectURL(chosen);
    preview.style.display = 'block';
  });

  const submit = el('button', editing ? 'Save changes' : 'Hang painting in room', 'primary');
  submit.type = 'submit';
  const row = el('div', undefined, 'row');
  row.append(submit);
  if (editing) {
    const cancel = el('button', 'Cancel edit');
    cancel.type = 'button';
    cancel.addEventListener('click', () => {
      editingId = null;
      render();
    });
    row.append(cancel);
  }
  form.append(grid, marketplacePreview, soldHelp, preview, row);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    const body = new FormData();
    body.set('artistId', room.value);
    body.set('title', title.value.trim());
    body.set('year', year.value.trim());
    body.set('technique', technique.value.trim());
    body.set('width', width.value);
    body.set('height', height.value);
    body.set('description', description.value.trim());
    body.set('priceAmount', price.value.trim());
    body.set('priceCurrency', currency.value);
    body.set('purchaseUrl', purchaseUrl.value.trim());
    body.set('isSold', sold.checked ? '1' : '0');
    if (file.files?.[0]) body.set('image', file.files[0]);
    else if (url.value.trim()) body.set('imageUrl', url.value.trim());
    try {
      if (editing) await apiJson(`artworks/${encodeURIComponent(editing.id)}`, { method: 'PATCH', body });
      else await apiJson('artworks', { method: 'POST', body });
      statusMessage = editing ? 'Painting updated — it is live in the museum.' : 'Painting hung — it is live in the museum.';
      editingId = null;
      await refresh();
    } catch (error) {
      statusMessage = error instanceof Error ? error.message : 'Save failed.';
    }
    render();
  });
  card.append(form);
  return card;
}

function artworksCard(): HTMLElement {
  const card = el('section', undefined, 'card');
  const works = visibleArtworks();
  card.append(el('h2', me?.role === 'admin' ? `All paintings (${works.length})` : `My room — ${works.length} painting${works.length === 1 ? '' : 's'}`));
  const grid = el('div', undefined, 'works');
  for (const work of works) {
    const box = el('article', undefined, 'work');
    const image = el('img');
    image.src = !work.image ? '' : work.image.startsWith('/') || work.image.startsWith('http') ? work.image : base + work.image;
    image.alt = work.titleEn ?? work.title;
    image.loading = 'lazy';
    const body = el('div');
    body.append(
      el('strong', work.titleEn ?? work.title),
      el('span', `${artistName(work.artistId)}${work.techniqueEn ?? work.technique ? ` · ${work.techniqueEn ?? work.technique}` : ''}${work.year ? ` · ${work.year}` : ''} · ${work.width}×${work.height} m`),
    );
    if (work.priceAmount !== undefined) {
      body.append(el('span', formatPrice(work.priceAmount, work.priceCurrency ?? 'USD', locale()), 'price'));
    }
    if (work.isSold) body.append(el('span', t().card.sold, 'sold-badge'));
    const market = marketplaceOf(work.purchaseUrl);
    if (!work.isSold && market && work.purchaseUrl) {
      const buy = el('a', undefined, 'buy-chip');
      buy.href = work.purchaseUrl;
      buy.target = '_blank';
      buy.rel = 'noopener noreferrer';
      const icon = el('img');
      icon.src = market.faviconUrl;
      icon.alt = '';
      icon.width = 16;
      icon.height = 16;
      icon.addEventListener('error', () => icon.remove());
      buy.append(icon, document.createTextNode(t().admin.buyOn(market.name)));
      body.append(buy);
    }
    const row = el('div', undefined, 'row');
    const edit = el('button', 'Edit');
    edit.addEventListener('click', () => {
      editingId = work.id;
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
    const remove = el('button', 'Remove', 'danger');
    remove.addEventListener('click', async () => {
      if (!confirm(`Remove "${work.titleEn ?? work.title}" from the room?`)) return;
      try {
        await apiJson(`artworks/${encodeURIComponent(work.id)}`, { method: 'DELETE' });
        statusMessage = 'Painting removed from the museum.';
        if (editingId === work.id) editingId = null;
        await refresh();
      } catch (error) {
        statusMessage = error instanceof Error ? error.message : 'Remove failed.';
      }
      render();
    });
    row.append(edit, remove);
    body.append(row);
    box.append(image, body);
    grid.append(box);
  }
  if (works.length === 0) grid.append(el('p', 'No paintings yet. Add the first one above.', 'muted'));
  card.append(grid);
  return card;
}

onLanguageChange(() => render());
void detectCountryLanguage();
void boot();
