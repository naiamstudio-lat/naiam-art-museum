/**
 * Vanguardiart legacy-subdomain Worker: smart redirect with fallback.
 *
 * Primary domain: https://vanguardiart.com/ (direct Pages custom domain).
 * This Worker owns the legacy https://vanguardiart.naiamstudio.com/*
 * route (naiamstudio.com is flagged as a banned domain for Pages
 * custom-domain attachment, so the subdomain cannot attach to Pages
 * directly; proxied DNS + this Worker provide valid Universal SSL).
 *
 * Behavior (approved by Ethan 2026-12-15):
 * - GET/HEAD page/asset requests: health-check
 *   https://vanguardiart.com/api/health (1.5s timeout, result cached
 *   at the edge for 45s via the Cache API, so no per-visit latency).
 *   Healthy -> 302 redirect to the same path+query on vanguardiart.com
 *   with Cache-Control: no-store. NEVER 301: a permanent redirect is
 *   cached by browsers and would make the fallback impossible.
 * - Unhealthy / timeout / non-200: serve the museum right here by
 *   proxying the Pages origin, exactly as before, so visitors keep
 *   working on the subdomain while the .com is down.
 * - Non-GET/HEAD requests are never redirected (a redirect would drop
 *   the body, e.g. panel login POSTs); they proxy directly.
 * - /api/* is excluded from redirecting so JSON clients on the
 *   subdomain keep getting JSON, and health checks never recurse.
 *
 * Route: vanguardiart.naiamstudio.com/*
 * DNS:   proxied CNAME vanguardiart -> naiam-art-museum.pages.dev
 */
const ORIGIN = 'naiam-art-museum.pages.dev';
const PUBLIC_HOST = 'vanguardiart.naiamstudio.com';
const PRIMARY_HOST = 'vanguardiart.com';
const HEALTH_URL = `https://${PRIMARY_HOST}/api/health`;
const HEALTH_CACHE_KEY = 'https://vanguardiart-health.invalid/status';
const HEALTH_CACHE_TTL_SECONDS = 45;
const HEALTH_TIMEOUT_MS = 1500;

async function primaryIsHealthy(ctx) {
  const cache = caches.default;
  const cacheKey = new Request(HEALTH_CACHE_KEY);
  try {
    const cached = await cache.match(cacheKey);
    if (cached) return (await cached.text()) === 'ok';
  } catch {
    // Cache unavailable: fall through to a live check.
  }

  let healthy = false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
    try {
      const res = await fetch(HEALTH_URL, {
        method: 'GET',
        signal: controller.signal,
        headers: { 'x-vanguardiart-health-check': '1' },
        cf: { cacheTtl: 0, cacheEverything: false },
      });
      healthy = res.status === 200;
      // Drain the body so the connection can be reused.
      await res.arrayBuffer().catch(() => {});
    } finally {
      clearTimeout(timer);
    }
  } catch {
    healthy = false;
  }

  try {
    const store = cache.put(
      cacheKey,
      new Response(healthy ? 'ok' : 'down', {
        headers: {
          'Cache-Control': `public, max-age=${HEALTH_CACHE_TTL_SECONDS}`,
        },
      }),
    );
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(store);
    else await store;
  } catch {
    // Caching is an optimization; ignore failures.
  }
  return healthy;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    const isPageRequest =
      (request.method === 'GET' || request.method === 'HEAD') &&
      !url.pathname.startsWith('/api/');

    if (isPageRequest && (await primaryIsHealthy(ctx))) {
      const target = new URL(url.pathname + url.search, `https://${PRIMARY_HOST}`);
      return new Response(null, {
        status: 302,
        headers: {
          Location: target.toString(),
          'Cache-Control': 'no-store',
        },
      });
    }

    // Fallback (primary down) and all non-redirectable traffic:
    // proxy the Pages origin exactly as before.
    const originUrl = new URL(url.pathname + url.search, `https://${ORIGIN}`);

    const headers = new Headers(request.headers);
    // Never trust client-sent internal headers: strip them, then set our
    // own from Cloudflare's geolocation / this Worker's public host, so
    // /api/locale and invite-link generation work through the proxy and
    // cannot be spoofed from outside.
    headers.delete('x-vanguardiart-country');
    headers.delete('x-forwarded-host');
    headers.delete('x-forwarded-proto');
    const country = request.cf && request.cf.country;
    if (country) headers.set('x-vanguardiart-country', country);
    headers.set('x-forwarded-host', PUBLIC_HOST);
    headers.set('x-forwarded-proto', 'https');

    const response = await fetch(originUrl, {
      method: request.method,
      headers,
      body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body,
      redirect: 'manual',
    });

    const outHeaders = new Headers(response.headers);
    const location = outHeaders.get('location');
    if (location) {
      try {
        const target = new URL(location, originUrl);
        if (target.hostname === ORIGIN) {
          target.hostname = PUBLIC_HOST;
          target.protocol = 'https:';
          outHeaders.set('location', target.toString());
        }
      } catch {
        // Keep the original Location header if it cannot be parsed.
      }
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: outHeaders,
    });
  },
};
