import { language, type Language } from './language';
import type { Strings } from './types';
import { en } from './locales/en';
import { es } from './locales/es';

export type { Strings } from './types';

/**
 * Locale registry. Adding a language = one dictionary file in locales/
 * plus one entry here (and in LANGUAGES in language.ts).
 */
const LOCALES: Record<Language, Strings> = { en, es };

/** UI strings in the current language. Read at render time, never cache. */
export function t(): Strings {
  return LOCALES[language()];
}

/** "1599 circa" (seed data) becomes "c. 1599" / "hacia 1599". */
export function formatYear(year: string | number): string {
  const text = String(year);
  const circa = text.match(/^(.*?)\s+circa$/i);
  return circa ? t().artwork.circa(circa[1]) : text;
}
