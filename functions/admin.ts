/**
 * Legacy access route: /admin permanently redirects to /panel,
 * preserving the query string so invite links already sent
 * (e.g. /admin?invite=...) keep working.
 */
export function onRequest(context: { request: Request }): Response {
  const url = new URL(context.request.url);
  const target = new URL('/panel' + url.search, url.origin);
  return Response.redirect(target.toString(), 301);
}
