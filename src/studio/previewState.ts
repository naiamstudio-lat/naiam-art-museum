import type { Artwork } from '../artworks/artworksData';
import type { ArtistRoom } from '../data/artists';

/**
 * Local-only state for the nft.vanguardiart.com development preview.
 *
 * The preview is the real museum from main, fed with a local catalog
 * instead of the production API. Studio edits, review requests and NFT
 * records live in this browser only: nothing here writes production
 * D1/KV and no mainnet is involved.
 */
export type StudioArtworkStatus = 'published' | 'review' | 'draft' | 'rejected';
export type StudioRequestStatus = 'review' | 'approved' | 'rejected' | 'changes';
export type NftIntent = 'none' | 'certificate' | 'license';

export interface StudioArtwork {
  id: string;
  title: string;
  technique: string;
  year: string;
  desc: string;
  price: string;
  img: string;
  status: StudioArtworkStatus;
  sold: boolean;
  nftIntent: NftIntent;
  nft: { model: string; chain: string; tx: string | null; collection: string | null } | null;
  note: string;
  width: number;
  height: number;
}

export interface StudioRequest {
  id: string;
  type: 'artwork-new' | 'artwork-edit' | 'room-edit';
  artworkId: string | null;
  status: StudioRequestStatus;
  at: number;
  note: string;
  seen?: boolean;
  payload: Record<string, string> | null;
}

export interface StudioState {
  room: { title: string; artist: string; bio: string; photo: string };
  artworks: StudioArtwork[];
  requests: StudioRequest[];
}

export const STUDIO_STORE_KEY = 'vg-studio-preview-v2';
export const STUDIO_REOPEN_KEY = 'vg-studio-reopen-v1';
export const PREVIEW_ARTIST_ID = 'ivan-faleschini';

/** True on the development preview host, or with ?studioPreview=1 locally. */
export function isStudioPreview(): boolean {
  return (
    location.hostname === 'nft.vanguardiart.com' ||
    new URLSearchParams(location.search).get('studioPreview') === '1'
  );
}

function seed(): StudioState {
  return {
    room: {
      title: 'El despertar Ikira',
      artist: 'Iván Faleschini',
      bio: 'Pintura sobre papel y lienzo. Una sala sobre tormentas, mareas y guardianes.',
      photo: 'studio-preview/ivan-photo.jpg',
    },
    artworks: [
      {
        id: 'guardian',
        title: 'El guardián de las tormentas',
        technique: 'Pintura sobre papel',
        year: '2026',
        desc: 'El guardián que mira la tormenta de frente.',
        price: 'USD 1.200',
        img: 'studio-preview/el-guardian-de-las-tormentas.jpg',
        status: 'published',
        sold: false,
        nftIntent: 'certificate',
        nft: null,
        note: '',
        width: 1.4,
        height: 0.99,
      },
      {
        id: 'marea',
        title: 'Marea de pensamientos',
        technique: 'Óleo y acuarela sobre papel',
        year: '2026',
        desc: 'La marea como pensamiento que vuelve.',
        price: 'USD 900',
        img: 'studio-preview/marea-de-pensamientos.jpg',
        status: 'published',
        sold: false,
        nftIntent: 'none',
        nft: null,
        note: '',
        width: 1.4,
        height: 0.95,
      },
      {
        id: 'despertar',
        title: 'El despertar de la tormenta',
        technique: 'Técnica mixta sobre papel',
        year: '2026',
        desc: 'La tormenta despierta sobre el bosque.',
        price: 'USD 850',
        img: 'studio-preview/el-despertar-de-la-tormenta.jpg',
        status: 'published',
        sold: false,
        nftIntent: 'certificate',
        nft: null,
        note: '',
        width: 1.4,
        height: 0.94,
      },
      {
        id: 'ecos',
        title: 'Ecos de la invasión',
        technique: 'Técnica mixta sobre papel',
        year: '2026',
        desc: 'Ecos de una invasión que todavía resuena.',
        price: '',
        img: 'studio-preview/ecos-de-la-invasion.jpg',
        status: 'published',
        sold: false,
        nftIntent: 'none',
        nft: null,
        note: '',
        width: 1.4,
        height: 0.83,
      },
    ],
    requests: [
      {
        id: 'req-seed-edit',
        type: 'artwork-edit',
        artworkId: 'guardian',
        status: 'review',
        at: Date.now() - 86_400_000,
        note: '',
        payload: {
          title: 'El guardián de las tormentas',
          technique: 'Pintura sobre papel',
          year: '2026',
          desc: 'El guardián que mira la tormenta de frente.',
          price: 'USD 1.350',
          img: 'studio-preview/el-guardian-de-las-tormentas.jpg',
          nftIntent: 'certificate',
        },
      },
    ],
  };
}

export function loadStudioState(): StudioState {
  try {
    const parsed = JSON.parse(localStorage.getItem(STUDIO_STORE_KEY) ?? 'null') as StudioState | null;
    if (parsed?.room && Array.isArray(parsed.artworks) && Array.isArray(parsed.requests)) return parsed;
  } catch {
    // Corrupt or blocked storage: fall back to the seed preview room.
  }
  return seed();
}

export function saveStudioState(state: StudioState): boolean {
  try {
    localStorage.setItem(STUDIO_STORE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

/** Resolve a stored preview image path against the site base. */
export function studioImageUrl(img: string): string {
  if (!img) return '';
  if (/^(data:|blob:|https?:\/\/|\/)/.test(img)) return img;
  return import.meta.env.BASE_URL + img;
}

function parsePrice(price: string): { amount?: number; currency?: string } {
  const match = price.trim().match(/^([A-Za-z]{3})\s*([\d.,]+)$/);
  if (!match) return {};
  const amount = Number(match[2].replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(amount) ? { amount, currency: match[1].toUpperCase() } : {};
}

/**
 * The visitor catalog for the preview: published works only, exactly
 * like production. Drafts and works in review never hang for visitors;
 * they exist only inside studio mode.
 */
export function previewCatalog(state: StudioState): { artists: ArtistRoom[]; artworks: Artwork[] } {
  const artist: ArtistRoom = {
    id: PREVIEW_ARTIST_ID,
    name: { es: state.room.artist, en: state.room.artist },
    bio: { es: state.room.bio, en: state.room.bio },
    color: '#2ee6c8',
    wall: '#26262f',
    exhibitionTitle: state.room.title,
    slug: 'el-despertar-ikira',
    photo: state.room.photo ? studioImageUrl(state.room.photo) : undefined,
  };
  const artworks = state.artworks
    .filter((artwork) => artwork.status === 'published')
    .map((artwork): Artwork => {
      const price = parsePrice(artwork.price);
      return {
        id: artwork.id,
        artistId: PREVIEW_ARTIST_ID,
        year: artwork.year || undefined,
        image: studioImageUrl(artwork.img),
        width: artwork.width || 1.3,
        height: artwork.height || 0.95,
        priceAmount: price.amount,
        priceCurrency: price.currency,
        isSold: artwork.sold,
        texts: {
          es: {
            title: artwork.title,
            author: state.room.artist,
            technique: artwork.technique || undefined,
            description: artwork.desc || undefined,
          },
          en: {
            title: artwork.title,
            author: state.room.artist,
            technique: artwork.technique || undefined,
            description: artwork.desc || undefined,
          },
        },
      };
    });
  return { artists: [artist], artworks };
}
