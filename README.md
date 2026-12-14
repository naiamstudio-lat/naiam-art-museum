# Naiam Art Museum

**An immersive 3D virtual art museum in the browser, by [Naiam Studio](https://naiamstudio.com) — naiamstudio.com**

Visitors land **straight inside the museum**: no start screen, no route builder.
Each room belongs to **one artist**; walk through the doors to visit the next
artist, stop at the rope in front of a painting for its card, and click it for
a close-up or the narrated audio guide. Desktop (WASD + mouse) and mobile
(joystick + drag) are both supported. The **Artists** button jumps straight
to any artist's room.

## Artist admin module (demo)

`admin.html` is a front-end prototype of the user module:

- **Admin** assigns one room per artist and manages all paintings.
- **Artist** manages only the paintings in their own room (add / edit /
  remove, image by URL or upload, real-world size in meters).
- **Visitors** are read-only in the museum.

This preview stores demo data in the browser's `localStorage` only — it is
**not** real authentication or multi-user storage. Production is designed
Cloudflare-native; see [docs/cloudflare-architecture.md](docs/cloudflare-architecture.md)
and the Worker API skeleton in [worker/](worker/).

## Data

The preview is fully self-contained: a local seed catalog
(`src/data/artworks.json`, 8 demo artist rooms, 35 public-domain artworks)
with images served from this site (`public/artworks/`). It does not depend
on the upstream Sanity CMS. In production the catalog comes from the
Cloudflare Worker API (D1 metadata + R2 images).

## Run locally

```bash
npm install --ignore-scripts
npm run dev      # museum + /admin.html
npm run build    # typecheck + production build into dist/
```

## Credits & license

Built on **[OpenMuseum](https://github.com/zDarius21/OpenMuseum) by
zDarius21**, used under the MIT License (see [LICENSE](LICENSE), kept
unchanged). The walkable museum engine, guided tours and room generation
come from that project; Naiam Studio added direct entry, the
one-room-per-artist model, Naiam branding, the local catalog and the admin
prototype.

Artwork images are public-domain reproductions and are **not** covered by
the MIT license; each artwork card links to its source. Verify image rights
again before any commercial/client use, especially for later works.
