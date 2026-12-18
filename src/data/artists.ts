import { language, type Language } from '../i18n/language';
import type { RoomThemeSelection } from '../scene/roomTheme';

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
  /** Optional exhibition title shown on the room's central title panel. */
  exhibitionTitle?: string;
  /**
   * Stable share slug for the direct room link
   * (https://vanguardiart.com/room/<slug>), assigned server-side once
   * and never changed by later title/name edits.
   */
  slug?: string;
  /**
   * Optional artist profile photo URL, shown on the central sign to the
   * right of the two-line artist name. Absent = nothing is shown in its
   * place (no placeholder, no gap).
   */
  photo?: string;
  /** Artist-chosen room aesthetics; absent = classic dark gallery. */
  theme?: RoomThemeSelection;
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
    name: { en: 'Leonardo da Vinci', es: 'Leonardo da Vinci' },
    bio: {
      en: 'Renaissance master of painting, anatomy and invention. Demo room with public-domain works.',
      es: 'Maestro renacentista de la pintura, la anatomía y la invención. Sala demo con obras de dominio público.',
    },
    color: '#2ee6c8',
    wall: WALLS.charcoal,
  },
  {
    id: 'caravaggio',
    name: { en: 'Caravaggio', es: 'Caravaggio' },
    bio: {
      en: 'Baroque painter of dramatic light and shadow. Demo room with public-domain works.',
      es: 'Pintor barroco de luces y sombras dramáticas. Sala demo con obras de dominio público.',
    },
    color: '#a78bfa',
    wall: WALLS.deepViolet,
  },
  {
    id: 'rembrandt',
    name: { en: 'Rembrandt', es: 'Rembrandt' },
    bio: {
      en: 'Dutch Golden Age master of portraiture and etching. Demo room with public-domain works.',
      es: "Maestro holandés del retrato y el grabado. Sala demo con obras de dominio público.",
    },
    color: '#2ee6c8',
    wall: WALLS.deepTeal,
  },
  {
    id: 'johannes-vermeer',
    name: { en: 'Johannes Vermeer', es: 'Johannes Vermeer' },
    bio: {
      en: 'Painter of quiet interiors and luminous daylight. Demo room with public-domain works.',
      es: 'Pintor de interiores silenciosos y luz luminosa. Sala demo con obras de dominio público.',
    },
    color: '#a78bfa',
    wall: WALLS.charcoal,
  },
  {
    id: 'francisco-goya',
    name: { en: 'Francisco Goya', es: 'Francisco Goya' },
    bio: {
      en: 'Spanish painter between court portraiture and dark imagination. Demo room with public-domain works.',
      es: 'Pintor español entre el retrato de corte y la imaginación oscura. Sala demo con obras de dominio público.',
    },
    color: '#2ee6c8',
    wall: WALLS.deepViolet,
  },
  {
    id: 'claude-monet',
    name: { en: 'Claude Monet', es: 'Claude Monet' },
    bio: {
      en: 'Founder of Impressionism, painter of light and water. Demo room with public-domain works.',
      es: "Fundador del impresionismo, pintor de la luz y el agua. Sala demo con obras de dominio público.",
    },
    color: '#a78bfa',
    wall: WALLS.deepTeal,
  },
  {
    id: 'vincent-van-gogh',
    name: { en: 'Vincent van Gogh', es: 'Vincent van Gogh' },
    bio: {
      en: 'Post-Impressionist of expressive color and movement. Demo room with public-domain works.',
      es: 'Postimpresionista del color expresivo y el movimiento. Sala demo con obras de dominio público.',
    },
    color: '#2ee6c8',
    wall: WALLS.charcoal,
  },
  {
    id: 'gustav-klimt',
    name: { en: 'Gustav Klimt', es: 'Gustav Klimt' },
    bio: {
      en: 'Vienna Secession painter of gold and ornament. Demo room with public-domain works.',
      es: 'Pintor de la Secesión vienesa, entre el oro y el ornamento. Sala demo con obras de dominio público.',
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
