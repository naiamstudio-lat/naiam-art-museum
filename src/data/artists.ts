import { language, type Language } from '../i18n/language';

/**
 * One room per artist: the core Naiam Art Museum model.
 * In production (Cloudflare) each artist is a user assigned to exactly one
 * room by an admin, and can only manage the artworks in that room.
 * See docs/cloudflare-architecture.md.
 */
export interface ArtistRoom {
  /** Stable artist id; artworks reference it through `artistId`. */
  id: string;
  name: Record<Language, string>;
  /** Short bio shown in the room announcement and the artist directory. */
  bio: Record<Language, string>;
  /** Accent color for UI markers. */
  color: string;
  /** Wall color of the artist's room (dark Naiam showroom palette). */
  wall: string;
}

const WALLS = { charcoal: '#26262f', deepTeal: '#1e2e2c', deepViolet: '#2b2138' } as const;

/**
 * Demo artists seeded for the preview, with public-domain artworks.
 * They stand in for real registered artists until the Cloudflare
 * admin/user module (D1 + R2 + Access) is provisioned.
 */
export const ARTIST_ROOMS: readonly ArtistRoom[] = [
  {
    id: 'leonardo-da-vinci',
    name: { en: 'Leonardo da Vinci', it: 'Leonardo da Vinci' },
    bio: {
      en: 'Renaissance master of painting, anatomy and invention. Demo room with public-domain works.',
      it: 'Maestro rinascimentale di pittura, anatomia e invenzione. Sala demo con opere di dominio pubblico.',
    },
    color: '#2ee6c8',
    wall: WALLS.charcoal,
  },
  {
    id: 'caravaggio',
    name: { en: 'Caravaggio', it: 'Caravaggio' },
    bio: {
      en: 'Baroque painter of dramatic light and shadow. Demo room with public-domain works.',
      it: 'Pittore barocco di luci e ombre drammatiche. Sala demo con opere di dominio pubblico.',
    },
    color: '#a78bfa',
    wall: WALLS.deepViolet,
  },
  {
    id: 'rembrandt',
    name: { en: 'Rembrandt', it: 'Rembrandt' },
    bio: {
      en: 'Dutch Golden Age master of portraiture and etching. Demo room with public-domain works.',
      it: "Maestro olandese del ritratto e dell'incisione. Sala demo con opere di dominio pubblico.",
    },
    color: '#2ee6c8',
    wall: WALLS.deepTeal,
  },
  {
    id: 'johannes-vermeer',
    name: { en: 'Johannes Vermeer', it: 'Johannes Vermeer' },
    bio: {
      en: 'Painter of quiet interiors and luminous daylight. Demo room with public-domain works.',
      it: 'Pittore di interni silenziosi e luce luminosa. Sala demo con opere di dominio pubblico.',
    },
    color: '#a78bfa',
    wall: WALLS.charcoal,
  },
  {
    id: 'francisco-goya',
    name: { en: 'Francisco Goya', it: 'Francisco Goya' },
    bio: {
      en: 'Spanish painter between court portraiture and dark imagination. Demo room with public-domain works.',
      it: 'Pittore spagnolo tra ritratto di corte e immaginazione oscura. Sala demo con opere di dominio pubblico.',
    },
    color: '#2ee6c8',
    wall: WALLS.deepViolet,
  },
  {
    id: 'claude-monet',
    name: { en: 'Claude Monet', it: 'Claude Monet' },
    bio: {
      en: 'Founder of Impressionism, painter of light and water. Demo room with public-domain works.',
      it: "Fondatore dell'Impressionismo, pittore di luce e acqua. Sala demo con opere di dominio pubblico.",
    },
    color: '#a78bfa',
    wall: WALLS.deepTeal,
  },
  {
    id: 'vincent-van-gogh',
    name: { en: 'Vincent van Gogh', it: 'Vincent van Gogh' },
    bio: {
      en: 'Post-Impressionist of expressive color and movement. Demo room with public-domain works.',
      it: 'Postimpressionista del colore espressivo e del movimento. Sala demo con opere di dominio pubblico.',
    },
    color: '#2ee6c8',
    wall: WALLS.charcoal,
  },
  {
    id: 'gustav-klimt',
    name: { en: 'Gustav Klimt', it: 'Gustav Klimt' },
    bio: {
      en: 'Vienna Secession painter of gold and ornament. Demo room with public-domain works.',
      it: 'Pittore della Secessione viennese, tra oro e ornamento. Sala demo con opere di dominio pubblico.',
    },
    color: '#a78bfa',
    wall: WALLS.deepViolet,
  },
];

export function artistRoomName(artist: ArtistRoom): string {
  return artist.name[language()];
}

export function artistRoomBio(artist: ArtistRoom): string {
  return artist.bio[language()];
}
