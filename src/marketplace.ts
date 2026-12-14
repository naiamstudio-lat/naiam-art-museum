/**
 * Purchase-link marketplace recognition, shared by the museum artwork
 * card and the admin/artist panel.
 *
 * The three marketplaces artists use most are recognized by domain and
 * shown with their name and favicon. Any other https link still works:
 * it is shown with its domain name and a best-effort favicon, falling
 * back to a generic tag icon if the favicon fails to load.
 */

export interface Marketplace {
  /** Display name, e.g. "OpenSea" or the bare domain for unknown sites. */
  name: string;
  /** Bare domain, e.g. "opensea.io". */
  domain: string;
  /** Favicon URL on the marketplace's own domain (no signed/hotlinked CDN URLs). */
  faviconUrl: string;
  /** True for the three recognized art/NFT marketplaces. */
  recognized: boolean;
}

export const RECOGNIZED_MARKETPLACES: readonly { domain: string; name: string }[] = [
  { domain: 'opensea.io', name: 'OpenSea' },
  { domain: 'rarible.com', name: 'Rarible' },
  { domain: 'foundation.app', name: 'Foundation' },
];

/** Recognize a purchase URL's marketplace, or null if it is not a valid https URL. */
export function marketplaceOf(purchaseUrl: string | undefined | null): Marketplace | null {
  if (!purchaseUrl) return null;
  let url: URL;
  try {
    url = new URL(purchaseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const known = RECOGNIZED_MARKETPLACES.find(
    (market) => host === market.domain || host.endsWith(`.${market.domain}`),
  );
  const domain = known?.domain ?? host;
  return {
    name: known?.name ?? host,
    domain,
    faviconUrl: `https://${domain}/favicon.ico`,
    recognized: Boolean(known),
  };
}

export const PRICE_CURRENCIES = ['USD', 'EUR', 'ARS', 'ETH', 'SOL', 'POL'] as const;
export type PriceCurrency = (typeof PRICE_CURRENCIES)[number];

/**
 * Human price: fiat via Intl, crypto as amount + symbol.
 *
 * ARS is formatted explicitly so it can never be confused with USD:
 * Spanish shows "$ 250.000 ARS" (Argentine grouping, decimals only
 * when cents were entered) and English shows "ARS 250,000". USD keeps
 * its Intl form ("US$ 250.000,00" in es-AR, "$250,000.00" in en-US).
 * The amount is whatever the artist entered in that currency; no
 * conversion or exchange rate is applied anywhere.
 */
export function formatPrice(amount: number, currency: string, locale = 'en-US'): string {
  if (currency === 'ARS') {
    const hasCents = !Number.isInteger(amount);
    const formatted = new Intl.NumberFormat(locale, {
      minimumFractionDigits: hasCents ? 2 : 0,
      maximumFractionDigits: hasCents ? 2 : 0,
    }).format(amount);
    return locale.toLowerCase().startsWith('es') ? `$ ${formatted} ARS` : `ARS ${formatted}`;
  }
  if (currency === 'USD' || currency === 'EUR') {
    return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(amount);
  }
  const formatted = new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(amount);
  return `${formatted} ${currency}`;
}
