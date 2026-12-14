# NFT roadmap — Naiam Art Museum (future, not built)

Status: **roadmap only, documented 2026-12-14 at Ethan's request. Nothing
here is implemented.** Today an artist can set a price and paste a
purchase link (OpenSea, Rarible, Foundation, or any https shop) on each
painting; the museum shows the price and a "Buy on …" button with the
marketplace's icon. Minting inside the app comes later.

## Ethan's vision

- The app itself can **create NFTs for artists** so they can publish
  directly from their museum room, without leaving Naiam.
- **Multi-standard compatibility** to make direct publishing easy across
  marketplaces and chains.
- **Resale royalties on every future sale:** **6% to the artist** and
  **1% to the Naiam app** (7% total), enforced as far as the standards
  and marketplaces allow.

## Standards to evaluate

| Piece | Standard | Notes |
|---|---|---|
| Unique artwork token | **ERC-721** | The default for 1/1 art; supported by OpenSea, Rarible, Foundation. |
| Editions / multiples | **ERC-1155** | One contract, many editions; cheaper batch minting. |
| Royalties | **EIP-2981** | `royaltyInfo()` declares receiver + amount per token. Supports a single receiver per token, so the 6%/1% split needs either a splitter contract (e.g. OpenZeppelin PaymentSplitter) as receiver, or marketplace-specific fee config. |
| Metadata | OpenSea metadata standard (name, description, image, attributes, animation_url) + IPFS/Arweave pinning | Image + metadata must outlive the app; pinning service or Arweave permanence decision needed. |
| Chains | Ethereum mainnet (Foundation/OpenSea prestige, high gas), Base/Polygon (cheap, OpenSea/Rarible support), Solana (Metaplex, different standard stack) | Start with one EVM L2 for cost; keep contracts chain-agnostic. |
| Wallets | Artist-owned wallet (self-custody) vs embedded/custodial wallet | Self-custody avoids holding artist funds/keys; embedded wallets lower friction but add custody, KYC and liability questions. |
| Minting model | Lazy minting (mint on first sale, marketplace-supported) vs upfront mint | Lazy minting removes gas cost for unsold works. |

## Royalty split design (6% artist + 1% Naiam)

1. Contract implements EIP-2981 with `royaltyInfo` returning 7% to a
   **splitter contract** configured 6/7 artist, 1/7 Naiam (or fixed
   shares per artist collection).
2. Where a marketplace supports creator-fee configuration in its own UI
   (OpenSea collection settings, Rarible), set the same 6% + 1% there.
3. Primary sale: price set by the artist; decide whether Naiam also
   takes a primary-sale commission (not specified yet — Ethan to decide).

## Honest caveats

- **Royalties are not guaranteed on-chain.** EIP-2981 only *signals*
  the royalty; marketplaces choose whether to honor it. Several major
  marketplaces made creator fees optional in 2023, so the 6% + 1% is a
  policy the contract declares, not a law the chain enforces. Truly
  enforced royalties require transfer-restricted contracts (e.g.
  ERC-721C-style allowlists), which reduce compatibility.
- **Costs:** contract deployment, minting gas, IPFS/Arweave pinning,
  marketplace listing, and a **smart-contract security audit** before
  real money flows.
- **Legal/tax:** selling NFTs can trigger consumer, securities, VAT and
  income-tax obligations depending on the artist's and buyer's country;
  terms of service and artist agreements need legal review.
- **Keys and custody:** whoever holds the contract owner key controls
  royalties and metadata; key management (multisig) is part of the
  design, not an afterthought.
- **Rights:** minting must check the artist actually owns the rights to
  the work; demo/public-domain works must never be minted as originals.

## Suggested phases

1. **Now (shipped):** price + external purchase link per artwork,
   marketplace auto-recognition (OpenSea, Rarible, Foundation).
2. **Phase 2:** artist wallet linking + lazy minting on one EVM chain,
   EIP-2981 7% to a 6/1 splitter, metadata pinned to IPFS.
3. **Phase 3:** editions (ERC-1155), more chains, in-museum checkout,
   sales/royalty reporting in the admin panel.
