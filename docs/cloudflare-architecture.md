# Cloudflare architecture — Vanguardiart (live backend)

Goal: real multi-user museum where an **admin assigns one room per artist**,
each **artist manages only their own paintings**, and **visitors enter
directly, read-only**. Everything on Cloudflare, as requested.

Status: **live** at **https://vanguardiart.com/** — Ethan bought the domain
(IONOS) on 2026-12-14, delegated nameservers to Cloudflare
(`alaric.ns.cloudflare.com` / `dina.ns.cloudflare.com`), and the zone
activated the same day. Apex + www are direct Pages custom domains on
project `naiam-art-museum` (this domain is not banned, no Worker proxy
needed); canonical/OG/hreflang and new invite links point to
vanguardiart.com. The legacy subdomain
https://vanguardiart.naiamstudio.com/ (Worker proxy, below) and the Pages
origin https://naiam-art-museum.pages.dev/ (panel at `/panel`, API under
`/api/*`) keep working. Ethan confirmed https://vanguardiart.com/ opens well on
2026-12-15; the apex Pages domain is active, the interim
`vanguardiart-com-proxy` Worker was removed (www -> apex 301 now via a
zone Redirect Rule), and the legacy subdomain got a **smart fallback
redirect** (approved by Ethan 2026-12-15, see below).

## Subdomain serving (Worker proxy pattern)

`naiamstudio.com` is flagged as a banned domain for Pages custom-domain
attachment, so `vanguardiart.naiamstudio.com` cannot attach to the Pages
project directly. Instead, mirroring naiamstudio.com and
abarthmad-client.naiamstudio.com:

- DNS: proxied CNAME `vanguardiart` -> `naiam-art-museum.pages.dev`
  (one-level subdomain, covered by free Universal SSL).
- Worker `vanguardiart-proxy` (source: `cloudflare/vanguardiart-proxy.js`)
  with route `vanguardiart.naiamstudio.com/*` proxies path/query/method/
  headers/cookies to the Pages origin and rewrites `Location` headers
  from pages.dev back to the subdomain.
- The proxy strips any client-sent `x-vanguardiart-country` /
  `x-forwarded-host` / `x-forwarded-proto` headers and sets its own
  (country from `request.cf.country`, forwarded host = the subdomain);
  `/api/locale` prefers the country header so Spanish/English
  auto-detection keeps working through the proxy, and invite links are
  generated on the public subdomain. Direct pages.dev visitors could
  spoof the country header, but that only changes their own suggested
  language.
- CSRF note (fixed 2026-12-14): inside Pages the request URL host is
  `naiam-art-museum.pages.dev` while the browser `Origin` on the
  subdomain is `vanguardiart.naiamstudio.com`, so an Origin-vs-URL-host
  comparison rejected every mutation incl. login ("csrf check failed").
  The API now accepts an `Origin` on any of our own hosts
  (`vanguardiart.com`, `www.vanguardiart.com`,
  `vanguardiart.naiamstudio.com`, `naiam-art-museum.pages.dev`, localhost) plus the custom-header requirement; foreign origins are
  still rejected.
- If the banned-domain appeal succeeds, the hostname can attach directly
  to Pages and this Worker/DNS workaround can be retired.
- **Smart fallback redirect (live 2026-12-15):** the same Worker first
  health-checks `https://vanguardiart.com/api/health` (1.5s timeout,
  result cached at the edge 45s via the Cache API). For GET/HEAD
  page/asset requests, healthy -> **302** (never 301, so browsers do
  not cache it permanently and fallback stays possible) to the same
  path+query on vanguardiart.com with `Cache-Control: no-store`;
  unhealthy/timeout -> the museum is served on the subdomain via the
  proxy behavior above, so visitors keep working while the .com is
  down. Non-GET/HEAD requests are never redirected (login POSTs keep
  their body) and `/api/*` is excluded so JSON clients on the
  subdomain keep getting JSON.

## Share previews & language entry paths

- `/` serves Spanish Open Graph/Twitter meta; `/en` and `/es` are static
  Vite entry pages (`en.html` / `es.html`, Pages clean URLs) with the
  same museum and localized meta, so crawlers see the right title,
  description and image in the initial HTML without JS. The `/en` and
  `/es` paths also force the museum UI language on load (path beats
  country detection and stored choice; the ES | EN selector still
  switches afterwards). The root keeps Cloudflare country detection.
- Share image: `public/og-image-v2.jpg` (1200x630, composed dark
  gallery with the current exhibition's artworks, Vanguardiart
  signature + by Naiam Studio). Bump the filename when replacing it so
  WhatsApp/social caches pick up the new preview.

## Pieces (provisioned 2026-12-14)

| Piece | Resource | Role |
|---|---|---|
| **Cloudflare Pages** | project `naiam-art-museum` (GitHub-connected, auto-deploy on push to `main`) | Hosts the museum + `/panel` front-end. |
| **Pages Functions** | `functions/api/[[path]].ts` | Same-origin JSON API: public catalog, auth, admin/artist CRUD, image upload/serve. Same origin keeps session cookies and CSRF checks clean (no cross-site Worker). |
| **D1** | database `naiam-art-museum` (`5a668e7f-7d6e-4689-b5ec-61f9dfc70b5e`) | `users`, `artists` (rooms), `artworks`, `sessions`, `invites`, `login_attempts`. Schema in `db/schema.sql`, demo seed in `db/seed.sql` (8 artist rooms, 35 public-domain works). |
| **Workers KV** | namespace `naiam-art-museum-images` (`70704270587347a9bee9838097f5ff3d`), binding `IMAGES_KV` | Painting uploads **for now** (see R2 note below). |
| **R2** | bucket `naiam-art-museum-artworks` — **not created yet** | Intended home for painting uploads. Creation failed with API error `10042: Please enable R2 through the Cloudflare Dashboard.` Ethan must enable R2 once in the dashboard (may ask for a payment method; free tier covers this scale). Then create the bucket and add the `IMAGES` r2 binding (commented in `wrangler.toml`); the API prefers R2 automatically and still reads older KV objects, so no migration is needed. |
| **Turnstile** | widget `Vanguardiart panel` (managed; domains `vanguardiart.com`, `www.vanguardiart.com`, `vanguardiart.naiamstudio.com`, `naiam-art-museum.pages.dev`, `localhost`) | Anti brute-force captcha on `/panel` sign-in and invite acceptance. Site key is public (`TURNSTILE_SITE_KEY` in `wrangler.toml` `[vars]`, served via `GET /api/config`; plain-text dashboard vars get reset by git deploys, so it must live in wrangler config); secret key lives only as the encrypted `TURNSTILE_SECRET_KEY` Pages env var (production + preview) — never in this repo. |
| **Auth** | email + password in the API (see below) | **Cloudflare Access is not enabled** on the account (`access.api.error.not_enabled`), so it was not faked. Access can later be layered in front of `/panel` as an extra gate once Ethan enables Zero Trust and picks a team domain/plan. |

Bindings are declared in `wrangler.toml` (no secrets in the repo) and set
on the Pages project for both production and preview environments.

## Auth & roles (enforced server-side in the API)

- Passwords: PBKDF2-HMAC-SHA256 (100k iterations — the Workers WebCrypto cap — per-user salt) via
  WebCrypto. Sessions: opaque random tokens, only their SHA-256 hash is
  stored in D1; cookie is `HttpOnly; Secure; SameSite=Lax`, 30 days.
- Every mutation requires the `x-naiam-admin: 1` header and a same-origin
  `Origin` (CSRF guard). Login is rate-limited (10 failures / 15 min per
  email or IP).
- Sign-in and invite acceptance require Cloudflare Turnstile (added
  2026-12-14): the Entrar/Create-account button stays disabled until the
  widget issues a token, and the API verifies it server-side via
  `siteverify` **before** any password/invite check, so brute-force
  attempts never reach the credential oracle. Fail closed: a missing
  `TURNSTILE_SECRET_KEY` returns a 500 config error, never a bypass.
  Captcha failures are not recorded in `login_attempts` (otherwise an
  attacker failing captchas could lock someone else's account via the
  rate limit). A minimal CSP for `/panel` only lives in
  `public/_headers` and allows `challenges.cloudflare.com`.
- Turnstile rotation: create a new widget (or rotate the secret in the
  Cloudflare dashboard → Turnstile → `Vanguardiart panel`), then update
  `TURNSTILE_SECRET_KEY` (secret_text) in the Pages project
  `naiam-art-museum` environment variables for **both** production and
  preview; if the site key changed, update `TURNSTILE_SITE_KEY` in
  `wrangler.toml` `[vars]` + `[env.preview.vars]` and redeploy. Existing sessions are unaffected.
- `admin`: create/delete artist rooms, invite users, assign rooms,
  edit any artwork, delete/disable users.
- `artist`: read/write only artworks where `artworks.artist_id` equals
  their assigned room; can edit their own room name/bio.
- `visitor`: no login; `GET /api/catalog` and `GET /api/images/*` only.
  Unauthenticated writes get `401`, wrong-room writes get `403`.

## First admin & inviting artists

There is no default password. The first admin account is created from a
one-time setup invite (role `admin`, 14-day expiry, single use) inserted
into D1 at provisioning time; Ethan opens the setup link, chooses email +
password, and is signed in as admin. After that, in `/panel` →
**Users & invites**, the admin creates invite links for artists (assigned
to a room, optionally locked to an email). The link is shown once; the
admin copies and sends it manually — **email delivery is not wired yet**.
Artists accept the link, set a password, and manage only their room.

## API

```
GET    /api/config               public: front-end config (Turnstile site key)
GET    /api/locale               public: Cloudflare country + suggested language (es/en)
GET    /api/catalog              public: artists + artworks (visitor)
GET    /api/images/<key>         public: uploaded painting image
GET    /api/health               public: liveness + storage backend
POST   /api/auth/login           email + password + Turnstile token -> session cookie
POST   /api/auth/accept-invite   invite token + Turnstile token -> account + session
POST   /api/auth/logout
GET    /api/me                   current user + role + assigned room
POST   /api/artists              admin: create artist room
PATCH  /api/artists/:id          admin, or the artist for their own room
DELETE /api/artists/:id          admin: room + its paintings + images
POST   /api/artworks             multipart: fields + image file or https URL
PATCH  /api/artworks/:id         admin, or owning artist (image replace cleans up)
DELETE /api/artworks/:id         admin, or owning artist (image deleted too)
GET    /api/admin/storage        admin: image storage usage vs reference limit
GET    /api/admin/settings       admin: global limits + per-artist overrides/counts
PUT    /api/admin/settings       admin: set global limits
GET    /api/admin/users          admin: users + pending invites
POST   /api/admin/invites        admin: create one-time invite link
PATCH  /api/admin/users/:id      admin: assign room / disable / enable
DELETE /api/admin/users/:id      admin: delete account (room stays)
```

Uploads are validated server-side: JPEG/PNG/WebP/AVIF/GIF by magic bytes
(not the client-declared type), max 8 MB, stored under
`artworks/<artistId>/<uuid>.<ext>` and served with immutable caching.
Each upload records its byte size in storage metadata.

**Storage gauge (admin-only):** `/panel` shows an "Image storage" card
backed by `GET /api/admin/storage` (401 unauthenticated, 403 for
artists). It counts only painting images uploaded through the admin —
demo paintings are static site assets — and reports count, bytes used,
percent and status (`ok` < 70%, `warning` ≥ 70%, `critical` ≥ 90%)
against a reference limit: 1 GB for Workers KV (included on free and
paid plans; paid adds per-GB overage) or 10 GB once R2 is bound. Sizes
come from object metadata; older objects without metadata are measured
directly. Daily KV operation quotas (free: 100k reads, 1k
writes/deletes/lists per day) are **not** measured in the panel. At
warning/critical on KV, the card tells the admin to enable R2.

## Artist limits, price & purchase links

- **Limits (admin-configurable, enforced server-side):** global defaults
  in the `settings` table — **30 artworks per artist** and **8 MB per
  image file** — editable in `/panel` → *Artist limits*. Per-artist
  overrides (`artists.max_artworks` / `max_upload_mb`, NULL = global)
  are edited in *Artists & rooms*, which shows each artist's count vs
  limit. The upload cap is **20 MB** because Workers KV stores at most
  25 MB per value. Enforcement: creating an artwork beyond the limit
  and uploading/replacing an image beyond the size limit are rejected
  with a clear English error. Demo/seed paintings already in a room
  count toward the artwork limit. Artists see their own limits
  read-only in their panel. Migration:
  `db/migrations/2026-12-14-limits-and-price.sql`.
- **Price + purchase link per artwork:** optional `price_amount` +
  `price_currency` (USD, EUR, ARS, ETH, SOL, POL) and `purchase_url`
  (https only, validated server-side; `javascript:`/`data:` rejected).
  Artists set them on their own works, admin on any. The catalog API
  exposes them; the museum artwork card shows the formatted price and
  a **Buy on …** button with the marketplace favicon. Recognized by
  domain: **OpenSea** (opensea.io), **Rarible** (rarible.com),
  **Foundation** (foundation.app); other https links show their domain
  with a best-effort favicon and graceful fallback
  (`src/marketplace.ts`, shared by museum + admin, with live detection
  preview in the form). Future in-app NFT minting is roadmap only:
  see `docs/nft-roadmap.md` (6% artist + 1% Naiam resale royalties).

## Languages (i18n ES/EN)

Modular dictionaries in `src/i18n/locales/{en,es}.ts` with typed keys
(`src/i18n/types.ts`); adding a language is one new file plus registry
entries in `src/i18n/strings.ts` and `src/i18n/language.ts`. Visitor
UI (navbar, help, directory, room signs, artwork card incl. price/Buy,
tour, viewer) and the new admin strings (storage gauge, limits,
price/buy, exhibition title) go through `t()`; older admin strings are
still English-only. User content (names, bios, titles) is not
translated. The navbar/panel header has a compact **ES | EN** selector;
manual choice persists in localStorage and always wins. Otherwise
`GET /api/locale` reads Cloudflare `request.cf.country`: Spanish-
official countries (ES, MX, AR, CO, CL, PE, VE, EC, GT, CU, BO, DO,
HN, PY, SV, NI, CR, PA, UY, GQ, PR) suggest Spanish, others English;
then browser language, then English. Country is an approximation
(VPN/travel), hence the manual override. The IP is never stored.

## Central title panel

Every artist room has a framed title panel standing in the center of
the room, facing the entrance (like the "El despertar Ikira" preview):
exhibition title large, artist name below; artist name alone (plus
bio) when no exhibition title is set. `artists.exhibition_title` is
optional, editable by the admin and by the artist for their own room
in `/panel`, and exposed in the catalog. The panel is furniture, not
an artwork: it does not count toward limits, has no price/buy, is not
clickable and is not in the guided tour. Canvas texture (1536×1024)
wraps long names and supports accents/ñ; it redraws on language
change. Migration: `db/migrations/2026-12-14-exhibition-title.sql`.

Artist profile photo (`artists.photo_key`, migration
`db/migrations/2026-12-14-artist-photo.sql`): uploaded in `/panel`
(artist own room, admin any; `POST/DELETE /api/artists/:id/photo`,
stored under `artists/<id>/` in R2/KV like artwork images, counted by
the storage gauge, hidden-room photos 404 to visitors). When a photo
exists, the sign shows the artist name in two lines (first name / last
name) with the photo in a circle at the right of that column, and the
directory/panel show a thumbnail. With **no photo, nothing is shown in
its place** — the name stays on one centered line, exactly as before,
with no placeholder or gap anywhere.

## Catalogue card, technique/date & room publication

- Tapping/clicking a painting opens a cream catalogue/placard card:
  serif title at the top, italic technique + date, the artwork image
  centered, artist/dimensions/location, then the description under
  "Significado" (ES) / "About this work" (EN), with price, buy button
  and audio-guide button inside the same card. Walking close only
  shows the small hint chip; nothing opens on proximity.
- `artworks.technique` (+ `technique_en` for the demo backfill) is
  artist-editable free text ("Pintura sobre papel", "Oil on canvas").
  The existing `year` column is the flexible date label ("1889",
  "c. 1665", "1907-1908"). The 35 demo works were backfilled with
  technique in ES/EN; their dates and descriptions already existed
  (Italian originals + English `description_en`; user content is not
  auto-translated).
- `artists.is_published`: existing/demo rooms are published; **new
  rooms start hidden** and only the admin can publish/hide a room
  (Artists & rooms toggle; artists see their status read-only and get
  403 if they try to change it). `GET /api/catalog` (the museum) returns
  **published rooms only, whoever is signed in** — an admin testing
  hide/publish in the same browser sees exactly what visitors see.
  Hidden rooms load only via explicit authenticated paths:
  `?scope=panel` (panel data; admin all, artist published + own) and
  `?preview=<roomId>` (single-room museum preview, admin/owner, badged
  "Vista previa — sala oculta"). Catalog responses are `no-store`, so
  toggles reflect on reload. Uploaded images of hidden rooms return
  404 to everyone except admin/owner.
- Migration: `db/migrations/2026-12-14-technique-and-publication.sql`.

## Front-end wiring

- Museum: `loadCatalog()` fetches `/api/catalog` (published only, or one
  explicit preview room). There is **no bundled-seed fallback**: an API
  failure or zero published rooms shows an honest empty/error state
  instead of resurrecting hidden demo rooms. Direct entry, no start
  gate, mobile joystick intact; spawn is the first published room.
- Admin: real sign-in / invite acceptance; all data via the API. The old
  localStorage demo is gone.
- A newly assigned artist room appears in the museum once the admin
  publishes it and it has at least one painting (empty rooms are not
  built, hidden rooms are excluded from the visitor catalog).

## Operating notes

- Deploy: push to `main` → Pages builds (`npm run build`, `dist/`) and
  deploys front-end + Functions together.
- D1 changes: edit `db/schema.sql` / `db/seed.sql` (seed is idempotent,
  `INSERT OR IGNORE`) and apply with the D1 query API or
  `wrangler d1 execute naiam-art-museum --remote --file=db/schema.sql`.
- Costs at this scale: Pages/D1/KV free tiers; R2 free tier once enabled.
- Before commercial/client use, re-verify image rights for later demo
  works (e.g. Klimt) — reproductions are public domain per upstream with
  sources linked on each card, but they are not covered by the MIT code
  license.

## Mobile onboarding

First touch visit shows a sequential 3-step overlay (walk joystick ->
drag right to look -> tap artwork), one gesture per step with progress
dots, Skip/Next, and completion remembered in localStorage
(`vanguardiart.mobileOnboarding.v2`); the navbar ? button replays it.
Completing a gesture advances only that step — the first joystick push
must not close the whole overlay or the look step is never seen.
