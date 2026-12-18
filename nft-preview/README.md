# Vanguardiart studio preview (feat/nft-preview)

Immersive artist studio preview deployed at https://nft.vanguardiart.com/
(separate Pages project `vanguardiart-nft-preview`, noindex, testnet banner).
Production vanguardiart.com and `main` are not touched.

What Ethan can try end to end, with local preview state only:
- Enter the room "El despertar Ikira" in studio mode: gold frames, status
  chips (published, change in review, draft), empty frame to add an artwork.
- Create an artwork with image upload and framed preview, send it to review.
- Switch to the platform view and approve, request changes or reject with a
  note, with the artwork shown in room context.
- Approved artworks publish in the room and unlock the NFT popup: contract
  generator with SHA-256 hash, recorded acceptance, wallet connect and real
  testnet mint on Avalanche Fuji / Base Sepolia (factory
  0xc0a619F595D0F7b45AE66e208Af18DAE6790Ea1B, 700 bps, 6:1 splitter,
  93/6/1 split). Without a wallet the mint is a clearly marked local demo.
- Edit a published artwork (change waits for review, published version stays),
  edit the room (title, photo, bio) through review, share the room link,
  mark sold, works wall view, visitor view.

State lives in the browser (localStorage). No production D1/KV writes,
no mainnet, no real money.
