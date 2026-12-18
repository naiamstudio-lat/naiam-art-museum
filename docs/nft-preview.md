# Vanguardiart NFT / studio preview

Branch `feat/nft-preview` is the development branch built **on top of
`main`**: it contains the complete immersive museum (direct entry into
the 3D room, walk/look, mobile joystick and onboarding, artwork
records, central sign, navbar, ES/EN, room sharing). It is deployed
only to the separate Cloudflare Pages project
`vanguardiart-nft-preview` at https://nft.vanguardiart.com/
(noindex, discreet preview/testnet banner). Production
vanguardiart.com, `main`, and the production D1/KV are not touched.

## Functional app with real user types

The preview is a working app, not a mockup. It runs the real Pages
Functions API against its **own** preview D1 database
(`vanguardiart-nft-preview`) and KV namespace
(`vanguardiart-nft-preview-images`), bound only in this project and in
this branch's `wrangler.toml`. Sessions are server-side (hashed
tokens, HttpOnly Secure SameSite cookies, CSRF header + own-host
Origin, Turnstile widget for the preview host, login rate limit).

Three states are detected from the session, never from the host:

- **Visitor (no login):** immersive museum, published catalog only,
  no studio button, no chips, no editing dock. Only Acceso.
- **Artist (signed in, assigned room):** Modo estudio over their own
  room only. Creating/editing artworks or the room sends a persisted
  review request; drafts and works in review never reach visitors.
- **Platform (admin role):** approval queue in room context;
  approve, request changes or reject with a note. Approving publishes
  the artwork for visitors and enables NFT creation.

Direct artwork/room edits by artists are blocked while
`STUDIO_MODERATION=1`; the review circuit is the only write path.
NFT is optional per artwork and only on approved works: generated
contract with SHA-256 hash, recorded acceptance persisted server-side,
wallet connect and real testnet mint on Avalanche Fuji / Base Sepolia
through the verified factory, royalties 6% artist + 1% platform
(700 bps, 6:1 weights, 93/6/1 sale split). Without a wallet the mint
is a clearly marked local demo.

Seed data: Iván Faleschini's room "El despertar Ikira" with its four
published works. Artist and platform access for testing is by
one-time invite links (`/panel?invite=...&next=/`), which create the
account password and return to the museum signed in.

Room aesthetics (artist, Modo estudio → Estética): four curated
themes (classic dark gallery, bright white museum, contemporary
concrete, deep botanical green) apply instantly and persist per room
in `room_themes`; a custom mix from the closed material catalog
(frames, walls, ceiling, floor) saves as draft and publishes only
after platform approval with before/after. Illegible combinations
(frame/wall same tone, polished floor with ivory walls, ceiling not
following the wall tone) are blocked in the UI and server-side.
Visitors always see the published selection; lighting temperature
and sign/panel contrast follow the theme and wall luminance.
