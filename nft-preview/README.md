# Vanguardiart NFT preview (testnet, funcional)

Preview aislada en rama `feat/nft-preview`, desplegada en proyecto Pages separado
`vanguardiart-nft-preview` / https://nft.vanguardiart.com (noindex, sin link desde producción).

- Regalías 6% artista + 1% Vanguardiart = 700 bps al splitter, pesos 6:1, split de venta 93/6/1.
- Estados: sin NFT (sin insignia/hueco), certificado físico, licencia digital, mint diferido.
- Generador de contrato versionado con hash SHA-256, descarga/impresión PDF y aceptación
  registrada en localStorage (+ firma wallet si está conectada). Sin aceptación no hay mint.
- Wallet EIP-1193 real: conectar, cambiar/agregar Base Sepolia (84532) o Fuji (43113), saldo.
- Mint real testnet si se configura factory desplegada del SDK
  (`?factoryBase=0x…&factoryFuji=0x…&platform=0x…` o panel de config):
  `deployCollection(...,6,1,700,...)` + `mint(...)` con hashes y modelo.
  Sin factory: mint/listing/compra DEMO LOCAL claramente marcados, sin tx falsas.
- Reservoir: Base Sepolia tiene API testnet; Fuji no figura en Reservoir (Seaport directo).
  OpenSea cerró testnet: no se promete aparición allí.
- Sin escritura a D1/KV de producción; estado solo en el navegador.
