# Cloudflare architecture — Naiam Art Museum (production plan)

Goal: real multi-user museum where an **admin assigns one room per artist**,
each **artist manages only their own paintings**, and **visitors enter
directly, read-only**. Everything on Cloudflare, as requested.

## Pieces

| Piece | Role |
|---|---|
| **Cloudflare Pages** | Hosts this front-end (museum + `admin.html`). Preview deploys on `*.pages.dev`; production domain attached only with Ethan's approval. |
| **Workers** (`worker/src/index.ts`) | JSON API: catalog for visitors, CRUD for admin/artists, presigned/direct upload handling. |
| **D1** (SQLite) | `users`, `artists`, `rooms`, `artworks` metadata (title, year, size in meters, tour stops, image key). |
| **R2** | Painting image files. Public read via a custom domain or `r2.dev` for the preview; uploads only through the Worker. |
| **Cloudflare Access** | Login for `/admin.html` and the write API (email one-time PIN or Google). The Worker reads the Access JWT (`Cf-Access-Jwt-Assertion`) and maps the email to a role in D1. No passwords stored by us. |

## Roles & rules (enforced in the Worker, not just the UI)

- `admin`: create artists, assign/reassign rooms, edit any artwork.
- `artist`: read/write only artworks where `artworks.artist_id = users.artist_id`.
- `visitor`: no login; `GET /api/catalog` only.

## Data model (D1)

```sql
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','artist')),
  artist_id TEXT REFERENCES artists(id)
);
CREATE TABLE artists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  wall_color TEXT NOT NULL DEFAULT '#26262f',
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE artworks (
  id TEXT PRIMARY KEY,
  artist_id TEXT NOT NULL REFERENCES artists(id),
  title TEXT NOT NULL,
  year TEXT,
  width REAL NOT NULL,
  height REAL NOT NULL,
  image_key TEXT NOT NULL,        -- R2 object key
  source_url TEXT,
  tour_json TEXT,                 -- guided-tour stops, optional
  sort_order INTEGER NOT NULL DEFAULT 0
);
```

One room per artist is structural: a room *is* an artist row; artworks hang
in the room of their `artist_id`. The museum front-end already plans rooms
exactly this way (`src/rooms/plan.ts`).

## API sketch

```
GET    /api/catalog                 public: artists + artworks (visitor)
GET    /api/me                      Access identity -> role + artist
POST   /api/artists                 admin
PATCH  /api/artists/:id             admin (bio, wall color, order)
POST   /api/artworks                admin, or artist for own room
PATCH  /api/artworks/:id            admin, or owning artist
DELETE /api/artworks/:id            admin, or owning artist
POST   /api/uploads                 returns R2 upload target (admin/artist)
```

## What the preview already does vs. what remains

Done in this repo: direct-entry museum, one room per artist, artist
directory, admin/artist UI prototype (localStorage), catalog export in the
API's shape, Worker skeleton with role checks.

Remaining to go live (needs Ethan's go-ahead; creates real Cloudflare
resources): create D1 database + R2 bucket, deploy the Worker, put
Access in front of `/admin.html` + write API, seed D1/R2 from the demo
catalog, switch `loadArtworks()` to `GET /api/catalog`, decide the
production hostname. No `naiamstudio.com` subdomain or DNS change is made
without explicit approval.
