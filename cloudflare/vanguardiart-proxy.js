/**
 * Vanguardiart proxy Worker.
 *
 * Serves the museum at https://vanguardiart.naiamstudio.com/ by proxying
 * the Cloudflare Pages origin (naiam-art-museum.pages.dev). This pattern
 * exists because naiamstudio.com is flagged as a banned domain for Pages
 * custom-domain attachment, so the hostname cannot attach to Pages
 * directly; a proxied DNS record + this Worker route provide valid
 * Universal SSL HTTPS on the one-level subdomain instead.
 *
 * Route: vanguardiart.naiamstudio.com/*
 * DNS:   proxied CNAME vanguardiart -> naiam-art-museum.pages.dev
 */
const ORIGIN = 'naiam-art-museum.pages.dev';
const PUBLIC_HOST = 'vanguardiart.naiamstudio.com';

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const originUrl = new URL(url.pathname + url.search, `https://${ORIGIN}`);

    const headers = new Headers(request.headers);
    // Never trust a client-sent country header; set it from Cloudflare's
    // own geolocation so /api/locale keeps working through the proxy.
    headers.delete('x-vanguardiart-country');
    const country = request.cf && request.cf.country;
    if (country) headers.set('x-vanguardiart-country', country);
    headers.set('x-forwarded-host', PUBLIC_HOST);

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
