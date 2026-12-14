# Vanguardiart

**Vanguardiart is Naiam Studio's 3D technology for immersive virtual art museums in the browser, by [Naiam Studio](https://naiamstudio.com) — naiamstudio.com**

Live at **https://vanguardiart.com/** (primary domain since 2026-12-14;
https://vanguardiart.naiamstudio.com/ and the Cloudflare Pages origin
https://naiam-art-museum.pages.dev/ keep working as legacy/fallback).

Visitors land **straight inside the museum**: no start screen, no route builder.
Each room belongs to **one artist**; walk through the doors to visit the next
artist, stop at the rope in front of a painting for its card, and click it for
a close-up or the narrated audio guide. Desktop (WASD + mouse) and mobile
(joystick + drag) are both supported. The **Artists** button jumps straight
to any artist's room.

## Artist panel module (real backend)

`/panel` is the real user module (legacy `/admin` links redirect there, query string preserved), backed by Cloudflare:

- **Visitors** enter the museum directly, read-only — no account.
- **Admin** assigns one room per artist, invites users with one-time
  links, and manages all paintings.
- **Artist** signs in and manages only the paintings in their own room
  (add / edit / remove, image upload or https URL, real-world size).

Backend: Cloudflare Pages Functions API (`functions/api/`) + D1
(`naiam-art-museum`: users, rooms, artworks, sessions, invites) + image
storage (Workers KV today; R2-ready — R2 still needs one-time enablement
in the Cloudflare dashboard). Auth is email + password with hashed
sessions; Cloudflare Access is not enabled on the account yet and can be
layered in front of `/panel` later. Full details, API reference and
operating notes: [docs/cloudflare-architecture.md](docs/cloudflare-architecture.md).

First admin: created from a one-time setup invite link (no default
password). After that the admin invites artists from `/admin` →
**Users & invites** and sends them the link (email delivery is not wired
yet; links expire in 14 days and work once).

## Data

The museum loads its catalog live from `GET /api/catalog` (D1 metadata,
uploaded images served from `/api/images/*`), so paintings hung by
artists appear immediately. Only published rooms are shown, whoever is
signed in; hidden rooms preview explicitly from the panel
(`?preview=<roomId>`, badged). The bundled seed catalog
(`src/data/artworks.json`, 8 demo artist rooms, 35 public-domain
artworks, images in `public/artworks/`) remains only as the D1 seed
source (`db/seed.sql`) — never as a runtime fallback, so hidden rooms
cannot reappear.
No dependency on the upstream Sanity CMS.

## Run locally

```bash
npm install --ignore-scripts
npm run dev      # museum + /panel.html
npm run build    # typecheck + production build into dist/
```

## Credits & license

Built on **[OpenMuseum](https://github.com/zDarius21/OpenMuseum) by
zDarius21**, used under the MIT License (see [LICENSE](LICENSE), kept
unchanged). The walkable museum engine, guided tours and room generation
come from that project; Naiam Studio added direct entry, the
one-room-per-artist model, Naiam branding, the local catalog, the panel module and the
Cloudflare backend.

Artwork images are public-domain reproductions and are **not** covered by
the MIT license; each artwork card links to its source. Verify image rights
again before any commercial/client use, especially for later works.
