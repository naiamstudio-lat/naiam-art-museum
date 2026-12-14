# Cloudflare architecture — Naiam Art Museum (live backend)

Goal: real multi-user museum where an **admin assigns one room per artist**,
each **artist manages only their own paintings**, and **visitors enter
directly, read-only**. Everything on Cloudflare, as requested.

Status: **live** on the preview at https://naiam-art-museum.pages.dev/
(admin at `/admin`, API under `/api/*`). No `naiamstudio.com` subdomain or
DNS has been touched; attaching a production hostname needs Ethan's
explicit approval.

## Pieces (provisioned 2026-12-14)

| Piece | Resource | Role |
|---|---|---|
| **Cloudflare Pages** | project `naiam-art-museum` (GitHub-connected, auto-deploy on push to `main`) | Hosts the museum + `/admin` front-end. |
| **Pages Functions** | `functions/api/[[path]].ts` | Same-origin JSON API: public catalog, auth, admin/artist CRUD, image upload/serve. Same origin keeps session cookies and CSRF checks clean (no cross-site Worker). |
| **D1** | database `naiam-art-museum` (`5a668e7f-7d6e-4689-b5ec-61f9dfc70b5e`) | `users`, `artists` (rooms), `artworks`, `sessions`, `invites`, `login_attempts`. Schema in `db/schema.sql`, demo seed in `db/seed.sql` (8 artist rooms, 35 public-domain works). |
| **Workers KV** | namespace `naiam-art-museum-images` (`70704270587347a9bee9838097f5ff3d`), binding `IMAGES_KV` | Painting uploads **for now** (see R2 note below). |
| **R2** | bucket `naiam-art-museum-artworks` — **not created yet** | Intended home for painting uploads. Creation failed with API error `10042: Please enable R2 through the Cloudflare Dashboard.` Ethan must enable R2 once in the dashboard (may ask for a payment method; free tier covers this scale). Then create the bucket and add the `IMAGES` r2 binding (commented in `wrangler.toml`); the API prefers R2 automatically and still reads older KV objects, so no migration is needed. |
| **Auth** | email + password in the API (see below) | **Cloudflare Access is not enabled** on the account (`access.api.error.not_enabled`), so it was not faked. Access can later be layered in front of `/admin` as an extra gate once Ethan enables Zero Trust and picks a team domain/plan. |

Bindings are declared in `wrangler.toml` (no secrets in the repo) and set
on the Pages project for both production and preview environments.

## Auth & roles (enforced server-side in the API)

- Passwords: PBKDF2-HMAC-SHA256 (100k iterations — the Workers WebCrypto cap — per-user salt) via
  WebCrypto. Sessions: opaque random tokens, only their SHA-256 hash is
  stored in D1; cookie is `HttpOnly; Secure; SameSite=Lax`, 30 days.
- Every mutation requires the `x-naiam-admin: 1` header and a same-origin
  `Origin` (CSRF guard). Login is rate-limited (10 failures / 15 min per
  email or IP).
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
password, and is signed in as admin. After that, in `/admin` →
**Users & invites**, the admin creates invite links for artists (assigned
to a room, optionally locked to an email). The link is shown once; the
admin copies and sends it manually — **email delivery is not wired yet**.
Artists accept the link, set a password, and manage only their room.

## API

```
GET    /api/catalog              public: artists + artworks (visitor)
GET    /api/images/<key>         public: uploaded painting image
GET    /api/health               public: liveness + storage backend
POST   /api/auth/login           email + password -> session cookie
POST   /api/auth/accept-invite   one-time invite token -> account + session
POST   /api/auth/logout
GET    /api/me                   current user + role + assigned room
POST   /api/artists              admin: create artist room
PATCH  /api/artists/:id          admin, or the artist for their own room
DELETE /api/artists/:id          admin: room + its paintings + images
POST   /api/artworks             multipart: fields + image file or https URL
PATCH  /api/artworks/:id         admin, or owning artist (image replace cleans up)
DELETE /api/artworks/:id         admin, or owning artist (image deleted too)
GET    /api/admin/storage        admin: image storage usage vs reference limit
GET    /api/admin/users          admin: users + pending invites
POST   /api/admin/invites        admin: create one-time invite link
PATCH  /api/admin/users/:id      admin: assign room / disable / enable
DELETE /api/admin/users/:id      admin: delete account (room stays)
```

Uploads are validated server-side: JPEG/PNG/WebP/AVIF/GIF by magic bytes
(not the client-declared type), max 8 MB, stored under
`artworks/<artistId>/<uuid>.<ext>` and served with immutable caching.
Each upload records its byte size in storage metadata.

**Storage gauge (admin-only):** `/admin` shows an "Image storage" card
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

## Front-end wiring

- Museum: `loadCatalog()` fetches `/api/catalog` first (so paintings hung
  by artists appear live) and falls back to the bundled seed catalog if
  the API is unreachable — visitors always enter a working museum,
  direct entry, no start gate, mobile joystick intact.
- Admin: real sign-in / invite acceptance; all data via the API. The old
  localStorage demo is gone.
- A newly assigned artist room appears in the museum once it has at
  least one painting (empty rooms are not built).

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
