import { textsOf, type Artwork } from '../artworks/artworksData';
import { artistRoomName, type ArtistRoom } from '../data/artists';
import { locale } from '../i18n/language';
import { t } from '../i18n/strings';

/** A room to build: its artist and the artist's artworks in date order. One room per artist. */
export interface RoomPlan {
  artist: ArtistRoom;
  /** Which part of the artist's room this is, from 0, if the works span several rooms. */
  part?: number;
  artworks: Artwork[];
}

const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];

/** The first year in a date string, e.g. 1599 for "1599-1600". */
export function yearOf(artwork: Artwork): number | null {
  if (typeof artwork.year === 'number') return artwork.year;
  const match = artwork.year?.match(/\d{4}/);
  return match ? Number(match[0]) : null;
}

/** The artist name in the chosen language. */
export function artistOf(artwork: Artwork): string {
  return textsOf(artwork).author?.trim() || t().artwork.unknownArtist;
}

/** Room title: the artist's name, with a roman numeral if the artist spans several rooms. */
export function roomTitle({ artist, part }: Pick<RoomPlan, 'artist' | 'part'>): string {
  const name = artistRoomName(artist);
  return part === undefined ? name : `${name} ${ROMAN[part] ?? part + 1}`;
}

/** The artists of a set of artworks, most works first, then alphabetically. */
export function artistsOf(artworks: readonly Artwork[]): string[] {
  const counts = new Map<string, number>();
  for (const artwork of artworks) counts.set(artistOf(artwork), (counts.get(artistOf(artwork)) ?? 0) + 1);
  return [...counts].sort(([a, countA], [b, countB]) => countB - countA || a.localeCompare(b, locale())).map(([name]) => name);
}

/**
 * The museum floor plan: one room per artist, in artist order. An artist with
 * more than `perRoom` artworks is split into several balanced rooms.
 */
export function planRooms(artworks: readonly Artwork[], artists: readonly ArtistRoom[], perRoom: number): RoomPlan[] {
  const rooms: RoomPlan[] = [];
  for (const artist of artists) {
    const chunks = chunkEvenly(sortByYear(artworks.filter((artwork) => artwork.artistId === artist.id)), perRoom);
    chunks.forEach((chunk, index) => rooms.push({ artist, part: chunks.length > 1 ? index : undefined, artworks: chunk }));
  }
  return rooms;
}

function sortByYear(artworks: readonly Artwork[]): Artwork[] {
  return [...artworks].sort(compareByYear);
}

/** Order by date; undated works last; ties broken by Italian title for stability. */
export function compareByYear(a: Artwork, b: Artwork): number {
  return (yearOf(a) ?? Infinity) - (yearOf(b) ?? Infinity) || a.texts.it.title.localeCompare(b.texts.it.title, 'it');
}

/** Split into groups of at most `size`, as even as possible: 13 works at 6 become 5 + 4 + 4. */
function chunkEvenly<T>(items: readonly T[], size: number): T[][] {
  if (items.length === 0) return [];
  const count = Math.ceil(items.length / size);
  const base = Math.floor(items.length / count);
  const extra = items.length % count;
  const chunks: T[][] = [];
  let start = 0;
  for (let index = 0; index < count; index++) {
    const length = base + (index < extra ? 1 : 0);
    chunks.push(items.slice(start, start + length));
    start += length;
  }
  return chunks;
}
