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
