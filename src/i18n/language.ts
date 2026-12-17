/**
 * Language selection for the museum and the panel.
 *
 * Languages: English and Spanish for now. To add one later: add a
 * dictionary in locales/, then one entry here and one in strings.ts.
 *
 * Priority: ?lang= URL parameter > /en or /es path (share links)
 * > saved manual choice (localStorage) > Cloudflare IP-country
 * suggestion (GET /api/locale) > browser language > English. The
 * root path keeps country detection; /en and /es force their
 * language on load, and the ES | EN selector still switches after.
 * A manual choice persists; the country suggestion is never stored.
 * Country is an approximation (VPNs, travel), which is why the
 * ES | EN selector is always visible.
 */
export const LANGUAGES = ['en', 'es'] as const;
export type Language = (typeof LANGUAGES)[number];

const STORAGE_KEY = 'naiam-museum.language';
const URL_PARAM = 'lang';
const LOCALES: Record<Language, string> = { en: 'en-US', es: 'es-AR' };

const fromUrl = new URL(location.href).searchParams.get(URL_PARAM);
// /en and /es are the localized share entry points (en.html / es.html
// with matching Open Graph meta); their path language wins on load.
const fromPath = location.pathname.match(/^\/(en|es)\/?$/)?.[1];
const stored = readStored();
let current: Language = isLanguage(fromUrl)
  ? fromUrl
  : isLanguage(fromPath)
    ? fromPath
    : (stored ?? browserLanguage());
const manualChoice = isLanguage(fromUrl) || isLanguage(fromPath) || stored !== null;
const listeners = new Set<(language: Language) => void>();
document.documentElement.lang = current;

export function language(): Language {
  return current;
}

export function locale(): string {
  return LOCALES[current];
}

export function isLanguage(value: unknown): value is Language {
  return LANGUAGES.includes(value as Language);
}

/** Manual choice from the selector: persists and always wins over detection. */
export function setLanguage(next: Language): void {
  applyLanguage(next, true);
}

function applyLanguage(next: Language, persist: boolean): void {
  if (next === current) {
    if (persist) save(next);
    return;
  }
  current = next;
  document.documentElement.lang = next;
  if (persist) save(next);
  const url = new URL(location.href);
  if (url.searchParams.has(URL_PARAM)) {
    url.searchParams.set(URL_PARAM, next);
    history.replaceState(history.state, '', url);
  }
  for (const listener of listeners) listener(next);
}

function save(next: Language): void {
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // No browser storage (private window, blocked data): choice lasts this visit.
  }
}

function readStored(): Language | null {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return isLanguage(value) ? value : null;
  } catch {
    return null;
  }
}

function browserLanguage(): Language {
  const preferred = navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const tag of preferred) {
    const code = tag?.slice(0, 2).toLowerCase();
    if (isLanguage(code)) return code;
  }
  return 'en';
}

export function onLanguageChange(listener: (language: Language) => void): void {
  listeners.add(listener);
}

/**
 * Ask Cloudflare (via /api/locale, request.cf.country) which language
 * fits the visitor's country. Skipped when the visitor already chose
 * manually or via ?lang=. The IP itself is never stored anywhere.
 */
export async function detectCountryLanguage(): Promise<void> {
  if (manualChoice) return;
  try {
    // document.baseURI, not location.href: on a direct room link
    // (/room/<slug>) the page carries <base href="/">, so the API still
    // resolves at the site root instead of /room/api/locale.
    const response = await fetch(new URL(`${import.meta.env.BASE_URL}api/locale`, document.baseURI), {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return;
    const data = (await response.json()) as { suggestedLocale?: unknown };
    if (isLanguage(data.suggestedLocale)) applyLanguage(data.suggestedLocale, false);
  } catch {
    // Detection is best-effort: browser language already applied.
  }
}
