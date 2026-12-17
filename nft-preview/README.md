# Vanguardiart NFT preview (testnet, funcional)

Preview aislada en rama `feat/nft-preview`, desplegada en proyecto Pages separado
`vanguardiart-nft-preview` / https://nft.vanguardiart.com (noindex, sin link desde producción).

- Regalías 6% artista + 1% Vanguardiart = 700 bps al splitter, pesos 6:1, split de venta 93/6/1.
- Estados: sin NFT (sin insignia/hueco), certificado físico, licencia digital, mint diferido.
- Generador de contrato versionado con hash SHA-256, descarga/impresión PDF y aceptación
  registrada en localStorage (+ firma wallet si está conectada). Sin aceptación no hay mint.
- Wallet EIP-1193 real: conectar, cambiar/agregar Base Sepolia (84532) o Fuji (43113), saldo.
- Mint real testnet en Avalanche Fuji y Base Sepolia por defecto: factory
  `0xc0a619F595D0F7b45AE66e208Af18DAE6790Ea1B` (misma dirección en ambas)
  desplegada y source-verified en Snowtrace y Blockscout el 2026-12-17,
  recipient plataforma testnet preconfigurado (editable). Smoke tests reales
  en ambas redes: colección + mint + royaltyInfo 700 bps al splitter 6:1
  verificados on-chain.
- Reservoir: Base Sepolia tiene API testnet; Fuji no figura en Reservoir (Seaport directo).
  OpenSea cerró testnet: no se promete aparición allí.
- Sin escritura a D1/KV de producción; estado solo en el navegador.
