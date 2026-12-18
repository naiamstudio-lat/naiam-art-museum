# Vanguardiart NFT / studio preview

Branch `feat/nft-preview` is the development branch built **on top of
`main`**: it contains the complete immersive museum (direct entry into
the 3D room, walk/look, mobile joystick and onboarding, artwork
records, central sign, navbar, ES/EN, room sharing). It is deployed
only to the separate Cloudflare Pages project
`vanguardiart-nft-preview` at https://nft.vanguardiart.com/
(noindex, discreet preview/testnet banner). Production
vanguardiart.com, `main`, and the production D1/KV are not touched.

Default entry is the visitor museum, exactly like production. On the
preview host only, the navbar adds **Modo estudio** (Acceso opens it
too). Studio mode is an editing layer inside the real room:

- Floating dock, projected status chips and a tappable free frame in
  the 3D room; popups for create/edit artwork, edit room, requests
  and NFT, without leaving the environment.
- Creating an artwork sends it for review; the platform view approves,
  requests changes or rejects in room context. Editing a published
  artwork never takes it down.
- NFT only on an approved artwork: generated contract with SHA-256
  hash and download, recorded acceptance, wallet connect and real
  testnet mint on Avalanche Fuji / Base Sepolia through the verified
  factory, royalties 6% artist + 1% platform (700 bps, 6:1 weights,
  93/6/1 sale split). Without a wallet the mint is a clearly marked
  local demo.
- Preview state is local to the browser (`vg-studio-preview-v2` in
  localStorage); the preview catalog never reads or writes the
  production API/D1/KV. Approving reloads the preview so the work
  hangs in the real published catalog of the preview room.

Local test: `npm run dev` and open `/?studioPreview=1`.
