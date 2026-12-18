/**
 * Room aesthetics catalog: the closed set of materials an artist can
 * choose for their room (frames, walls, ceiling, floor). Four curated
 * themes apply instantly; a custom mix of catalog materials goes
 * through platform review. Never free colors: every id here is
 * validated again server-side (functions/api) with the same rules.
 */

export interface RoomThemeSelection {
  /** Curated theme id, or null for a custom material mix. */
  themeId: string | null;
  frame: string;
  wall: string;
  ceiling: string;
  floor: string;
}

export interface MaterialSpec {
  id: string;
  name: { es: string; en: string };
  /** Swatch / base color. */
  color: string;
  metalness: number;
  roughness: number;
  /** Floor only: keep the parquet texture (tinted) or go flat. */
  textured?: boolean;
}

export interface RoomTheme {
  id: string;
  name: { es: string; en: string };
  tagline: { es: string; en: string };
  selection: Omit<RoomThemeSelection, 'themeId'>;
  /** Spotlight / ambient temperature; ambientIntensity multiplies the museum ambient. */
  light: { spot: string; ambient: string; ambientIntensity: number };
  featured?: boolean;
}

export const FRAME_MATERIALS: readonly MaterialSpec[] = [
  { id: 'gold', name: { es: 'Dorado', en: 'Gold' }, color: '#c29a4c', metalness: 0.95, roughness: 0.32 },
  { id: 'brass', name: { es: 'Latón', en: 'Brass' }, color: '#a87f3f', metalness: 0.9, roughness: 0.38 },
  { id: 'black', name: { es: 'Negro fino', en: 'Slim black' }, color: '#17171c', metalness: 0.55, roughness: 0.45 },
  { id: 'wood', name: { es: 'Madera', en: 'Wood' }, color: '#6b4a2f', metalness: 0, roughness: 0.65 },
  { id: 'aluminum', name: { es: 'Aluminio', en: 'Aluminum' }, color: '#9aa0a6', metalness: 0.9, roughness: 0.35 },
];

export const WALL_MATERIALS: readonly MaterialSpec[] = [
  { id: 'graphite', name: { es: 'Grafito', en: 'Graphite' }, color: '#26262f', metalness: 0, roughness: 0.92 },
  { id: 'ivory', name: { es: 'Marfil', en: 'Ivory' }, color: '#f2ead9', metalness: 0, roughness: 0.95 },
  { id: 'cement', name: { es: 'Cemento', en: 'Cement' }, color: '#7f7d78', metalness: 0, roughness: 0.98 },
  { id: 'botanical', name: { es: 'Verde botánico', en: 'Botanical green' }, color: '#17352a', metalness: 0, roughness: 0.92 },
  { id: 'night-blue', name: { es: 'Azul noche', en: 'Night blue' }, color: '#1d2a44', metalness: 0, roughness: 0.92 },
];

export const CEILING_MATERIALS: readonly MaterialSpec[] = [
  { id: 'dark', name: { es: 'Oscuro', en: 'Dark' }, color: '#1c1c22', metalness: 0, roughness: 1 },
  { id: 'warm-white', name: { es: 'Blanco cálido', en: 'Warm white' }, color: '#f7f2e7', metalness: 0, roughness: 1 },
  { id: 'concrete', name: { es: 'Concreto', en: 'Concrete' }, color: '#6e6c67', metalness: 0, roughness: 1 },
  { id: 'botanical-dark', name: { es: 'Verde oscuro', en: 'Dark green' }, color: '#10251d', metalness: 0, roughness: 1 },
  { id: 'night', name: { es: 'Azul noche', en: 'Night blue' }, color: '#141d30', metalness: 0, roughness: 1 },
];

export const FLOOR_MATERIALS: readonly MaterialSpec[] = [
  { id: 'dark-wood', name: { es: 'Madera oscura', en: 'Dark wood' }, color: '#7a5a3c', metalness: 0, roughness: 0.5, textured: true },
  { id: 'light-oak', name: { es: 'Roble claro', en: 'Light oak' }, color: '#f0dcba', metalness: 0, roughness: 0.55, textured: true },
  { id: 'polished-gray', name: { es: 'Pulido gris', en: 'Polished gray' }, color: '#8b8d90', metalness: 0.1, roughness: 0.22 },
  { id: 'walnut', name: { es: 'Nogal', en: 'Walnut' }, color: '#c99e6d', metalness: 0, roughness: 0.5, textured: true },
  { id: 'stone', name: { es: 'Piedra', en: 'Stone' }, color: '#9a958c', metalness: 0, roughness: 0.85 },
];

export const ROOM_THEMES: readonly RoomTheme[] = [
  {
    id: 'classic-dark',
    name: { es: 'Galería clásica oscura', en: 'Classic dark gallery' },
    tagline: { es: 'Grafito y marcos dorados, la identidad de siempre.', en: 'Graphite and gold frames, the house identity.' },
    selection: { frame: 'gold', wall: 'graphite', ceiling: 'dark', floor: 'dark-wood' },
    light: { spot: '#ffe3b3', ambient: '#fffaf2', ambientIntensity: 1 },
  },
  {
    id: 'white-museum',
    name: { es: 'Museo blanco luminoso', en: 'Bright white museum' },
    tagline: { es: 'Marfil, roble claro y marcos negros finos.', en: 'Ivory, light oak and slim black frames.' },
    selection: { frame: 'black', wall: 'ivory', ceiling: 'warm-white', floor: 'light-oak' },
    light: { spot: '#ffffff', ambient: '#ffffff', ambientIntensity: 1.35 },
  },
  {
    id: 'concrete',
    name: { es: 'Concreto contemporáneo', en: 'Contemporary concrete' },
    tagline: { es: 'Cemento, piso pulido y marcos de aluminio.', en: 'Cement, polished floor and aluminum frames.' },
    selection: { frame: 'aluminum', wall: 'cement', ceiling: 'concrete', floor: 'polished-gray' },
    light: { spot: '#f4f6ff', ambient: '#eef1f6', ambientIntensity: 1.15 },
  },
  {
    id: 'botanical',
    name: { es: 'Verde botánico profundo', en: 'Deep botanical green' },
    tagline: { es: 'Verde noche, nogal cálido y marcos de latón.', en: 'Night green, warm walnut and brass frames.' },
    selection: { frame: 'brass', wall: 'botanical', ceiling: 'botanical-dark', floor: 'walnut' },
    light: { spot: '#ffe0ae', ambient: '#fdf6ec', ambientIntensity: 1 },
    featured: true,
  },
];

export const DEFAULT_ROOM_THEME: RoomThemeSelection = {
  themeId: 'classic-dark',
  ...ROOM_THEMES[0].selection,
};

const byId = (list: readonly MaterialSpec[], id: string): MaterialSpec | undefined =>
  list.find((material) => material.id === id);

export function frameMaterial(id: string): MaterialSpec {
  return byId(FRAME_MATERIALS, id) ?? FRAME_MATERIALS[0];
}
export function wallMaterial(id: string): MaterialSpec {
  return byId(WALL_MATERIALS, id) ?? WALL_MATERIALS[0];
}
export function ceilingMaterial(id: string): MaterialSpec {
  return byId(CEILING_MATERIALS, id) ?? CEILING_MATERIALS[0];
}
export function floorMaterial(id: string): MaterialSpec {
  return byId(FLOOR_MATERIALS, id) ?? FLOOR_MATERIALS[0];
}
export function roomTheme(id: string | null | undefined): RoomTheme | undefined {
  return ROOM_THEMES.find((theme) => theme.id === id);
}

/** Relative luminance (WCAG) of a #rrggbb color, 0..1. */
export function luminance(hex: string): number {
  const channel = (value: number) => {
    const srgb = value / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const n = Number.parseInt(hex.replace('#', ''), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

/** True when UI over this wall needs its light (dark-text) variant. */
export function isLightWall(selection: RoomThemeSelection): boolean {
  return luminance(wallMaterial(selection.wall).color) > 0.35;
}

/**
 * Legibility rules for a custom mix. Returns the blocking reason in
 * both languages, or null when the combination is allowed. The server
 * enforces the same rules; this copy only explains them in the UI.
 */
export function themeProblem(
  selection: Omit<RoomThemeSelection, 'themeId'>,
): { es: string; en: string } | null {
  const frame = byId(FRAME_MATERIALS, selection.frame);
  const wall = byId(WALL_MATERIALS, selection.wall);
  const ceiling = byId(CEILING_MATERIALS, selection.ceiling);
  const floor = byId(FLOOR_MATERIALS, selection.floor);
  if (!frame || !wall || !ceiling || !floor) {
    return { es: 'Material fuera del catálogo.', en: 'Material outside the catalog.' };
  }
  if (Math.abs(luminance(frame.color) - luminance(wall.color)) < 0.1) {
    return {
      es: 'El marco y la pared quedan del mismo tono y la obra se pierde. Elegí un marco con más contraste.',
      en: 'Frame and wall end up the same tone and the artwork gets lost. Pick a frame with more contrast.',
    };
  }
  if (floor.id === 'polished-gray' && wall.id === 'ivory') {
    return {
      es: 'El piso pulido con pared marfil rebota la luz y lava las obras.',
      en: 'A polished floor with ivory walls bounces light and washes out the artworks.',
    };
  }
  const wallLum = luminance(wall.color);
  const ceilingLum = luminance(ceiling.color);
  if ((wallLum < 0.1 && ceilingLum > 0.25) || (wallLum > 0.5 && ceilingLum < 0.35)) {
    return {
      es: 'El techo tiene que acompañar el tono de la pared, sin un corte brusco de luz.',
      en: 'The ceiling must follow the wall tone, without an abrupt light break.',
    };
  }
  return null;
}

/** Normalize an untrusted selection (API payload) to the catalog. */
export function parseRoomTheme(value: unknown): RoomThemeSelection {
  if (typeof value !== 'object' || value === null) return { ...DEFAULT_ROOM_THEME };
  const fields = value as Record<string, unknown>;
  const pick = (list: readonly MaterialSpec[], raw: unknown, fallback: string): string =>
    typeof raw === 'string' && byId(list, raw) ? raw : fallback;
  const theme = roomTheme(typeof fields.themeId === 'string' ? fields.themeId : null);
  const base = theme ? theme.selection : DEFAULT_ROOM_THEME;
  return {
    themeId: theme ? theme.id : null,
    frame: pick(FRAME_MATERIALS, fields.frame, base.frame),
    wall: pick(WALL_MATERIALS, fields.wall, base.wall),
    ceiling: pick(CEILING_MATERIALS, fields.ceiling, base.ceiling),
    floor: pick(FLOOR_MATERIALS, fields.floor, base.floor),
  };
}

export function sameSelection(
  a: Omit<RoomThemeSelection, 'themeId'>,
  b: Omit<RoomThemeSelection, 'themeId'>,
): boolean {
  return a.frame === b.frame && a.wall === b.wall && a.ceiling === b.ceiling && a.floor === b.floor;
}
