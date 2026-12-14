/**
 * Interim apex proxy for vanguardiart.com.
 *
 * The zone is active and www is a direct Pages custom domain, but the
 * apex Pages custom-domain validation (added before zone activation)
 * stayed pending, so the apex returned 403. This Worker serves the
 * museum at https://vanguardiart.com/ by proxying the Pages origin and
 * 301-redirects www to the apex. Remove its routes once the apex Pages
 * custom domain reports active; direct Pages serving is preferred.
 *
 * Routes: vanguardiart.com/*, www.vanguardiart.com/*
 */
const ORIGIN = 'naiam-art-museum.pages.dev';
const PUBLIC_HOST = 'vanguardiart.com';

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.hostname === 'www.vanguardiart.com') {
      url.hostname = PUBLIC_HOST;
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }
    const originUrl = new URL(url.pathname + url.search, `https://${ORIGIN}`);
    const headers = new Headers(request.headers);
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
