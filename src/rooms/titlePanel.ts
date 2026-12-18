import * as THREE from 'three';
import { artistRoomBio, artistRoomName, type ArtistRoom } from '../data/artists';
import { createTextureCanvas } from '../utils/textureCanvas';
import { WALL_AXES, type RoomBounds, type WallId } from '../scene/Room';
import { frameMaterial as frameSpec, isLightWall, type RoomThemeSelection } from '../scene/roomTheme';

/**
 * Central title panel of an artist room, like the title plaque in the
 * "El despertar Ikira" preview: a framed dark panel standing in the
 * middle of the room, facing the entrance, with the exhibition title
 * large and the artist name below (artist name alone when no
 * exhibition title is set). When the artist uploaded a profile photo,
 * the name splits into two lines (first name / last name) with the
 * photo in a circle at the right of that column; with no photo the
 * name stays on one centered line, exactly as before — nothing is
 * shown in the photo's place. The artist/exhibition is the focus:
 * branding lives only in a small footer signature at the bottom
 * ("Vanguardiart" in script, then "by" + the Naiam Studio logo),
 * like an artist signing the corner of a canvas. It is furniture,
 * not an artwork: it does not count toward artwork limits, has no
 * price/buy link, is not clickable and is not part of the guided tour.
 */

export interface TitlePanel {
  group: THREE.Group;
  collider: THREE.Box3;
  redraw: () => void;
  /** Recolor frame and face for the room theme (contrast by wall luminance). */
  setTheme: (selection: RoomThemeSelection) => void;
  dispose: () => void;
}

interface PanelPalette { bg: string; title: string; name: string; muted: string; signature: string }
const DARK_PALETTE: PanelPalette = {
  bg: '#0b0b14', title: '#f4f4f8', name: '#d8d8e6', muted: '#a7a7bd', signature: 'rgba(232, 232, 244, 0.92)',
};
const LIGHT_PALETTE: PanelPalette = {
  bg: '#faf5ea', title: '#221d16', name: '#3d362b', muted: '#6f6455', signature: 'rgba(34, 29, 22, 0.92)',
};

const PANEL_WIDTH = 2.6;
const PANEL_HEIGHT = 1.65;
const PANEL_CENTER_Y = 1.55;
const FRAME_DEPTH = 0.09;
/** Canvas-space height reserved for the footer signature row. */
const FOOTER_HEIGHT = 170;

export function createTitlePanel(
  artist: ArtistRoom,
  part: number | undefined,
  bounds: RoomBounds,
  entrance: WallId,
  maxAnisotropy: number,
): TitlePanel {
  const group = new THREE.Group();
  group.name = 'title-panel';
  const centerX = (bounds.west + bounds.east) / 2;
  const centerZ = (bounds.south + bounds.north) / 2;
  group.position.set(centerX, 0, centerZ);
  // Face the entrance door so the title greets the visitor on entry.
  const facing = WALL_AXES[entrance].normal.clone().negate();
  group.rotation.y = Math.atan2(facing.x, facing.z);

  const frameMaterial = new THREE.MeshStandardMaterial({ color: 0x171724, metalness: 0.35, roughness: 0.45 });
  const frame = new THREE.Mesh(new THREE.BoxGeometry(PANEL_WIDTH + 0.14, PANEL_HEIGHT + 0.14, FRAME_DEPTH), frameMaterial);
  frame.position.y = PANEL_CENTER_Y;
  group.add(frame);

  // Two slim legs and a floor base, like a gallery exhibition wall.
  const legGeometry = new THREE.BoxGeometry(0.07, PANEL_CENTER_Y - PANEL_HEIGHT / 2, 0.07);
  for (const side of [-1, 1]) {
    const leg = new THREE.Mesh(legGeometry, frameMaterial);
    leg.position.set((side * PANEL_WIDTH) / 3, (PANEL_CENTER_Y - PANEL_HEIGHT / 2) / 2, 0);
    group.add(leg);
  }
  const base = new THREE.Mesh(new THREE.BoxGeometry(PANEL_WIDTH * 0.72, 0.05, 0.55), frameMaterial);
  base.position.y = 0.025;
  group.add(base);

  const ctx = createTextureCanvas(1536, 1024);
  const { canvas } = ctx;
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = maxAnisotropy;
  const faceMaterial = new THREE.MeshBasicMaterial({ map: texture });
  const faceGeometry = new THREE.PlaneGeometry(PANEL_WIDTH, PANEL_HEIGHT);
  const front = new THREE.Mesh(faceGeometry, faceMaterial);
  front.position.set(0, PANEL_CENTER_Y, FRAME_DEPTH / 2 + 0.006);
  const back = new THREE.Mesh(faceGeometry, faceMaterial);
  back.position.set(0, PANEL_CENTER_Y, -FRAME_DEPTH / 2 - 0.006);
  back.rotation.y = Math.PI;
  group.add(front, back);

  let disposed = false;
  let photoImage: HTMLImageElement | null = null;
  let palette: PanelPalette = artist.theme && isLightWall(artist.theme) ? LIGHT_PALETTE : DARK_PALETTE;
  if (artist.theme) frameMaterial.color.set(frameSpec(artist.theme.frame).color);
  const redraw = () => {
    drawPanel(ctx, artist, part, photoImage, palette);
    texture.needsUpdate = true;
  };
  const setTheme = (selection: RoomThemeSelection) => {
    palette = isLightWall(selection) ? LIGHT_PALETTE : DARK_PALETTE;
    frameMaterial.color.set(frameSpec(selection.frame).color);
    redraw();
  };
  redraw();
  // Artist profile photo loads async (same-origin API image); the sign
  // first draws the clean one-line name, then redraws in the two-line
  // name + photo layout once the photo arrives. A failed load keeps
  // the one-line layout — never a placeholder.
  if (artist.photo) {
    const image = new Image();
    image.onload = () => {
      photoImage = image;
      if (!disposed) redraw();
    };
    image.onerror = () => {
      photoImage = null;
    };
    image.src = artist.photo;
  }
  // Redraw once the signature font and the footer logo are ready, so
  // the footer never sticks with a fallback font or a missing logo.
  void footerAssetsReady().then(() => {
    if (!disposed) redraw();
  });

  // Soft spotlight from above so the panel sits in the room lighting.
  const spot = new THREE.SpotLight(0xfff2df, 14, 9, Math.PI / 5, 0.55, 1.6);
  spot.position.set(0, 4.2, 1.9);
  spot.target.position.set(0, PANEL_CENTER_Y, 0);
  group.add(spot, spot.target);

  group.updateMatrixWorld(true);
  const collider = new THREE.Box3().setFromObject(frame).expandByScalar(0.12);

  return {
    group,
    collider,
    redraw,
    setTheme,
    dispose: () => {
      disposed = true;
      texture.dispose();
      faceGeometry.dispose();
      faceMaterial.dispose();
      frameMaterial.dispose();
      frame.geometry.dispose();
      legGeometry.dispose();
      base.geometry.dispose();
    },
  };
}

function drawPanel(
  ctx: CanvasRenderingContext2D,
  artist: ArtistRoom,
  part: number | undefined,
  photo: HTMLImageElement | null,
  palette: PanelPalette = DARK_PALETTE,
): void {
  const { width, height } = ctx.canvas;
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, width, height);

  // Naiam mint-to-violet accent line inside the frame.
  const gradient = ctx.createLinearGradient(0, 0, width, 0);
  gradient.addColorStop(0, '#2ee6c8');
  gradient.addColorStop(1, '#a78bfa');
  ctx.strokeStyle = gradient;
  ctx.lineWidth = 5;
  ctx.strokeRect(38, 38, width - 76, height - 76);

  ctx.textAlign = 'center';

  const partSuffix = part === undefined ? '' : ` ${['I', 'II', 'III', 'IV', 'V'][part] ?? part + 1}`;
  const artistName = artistRoomName(artist) + partSuffix;
  const exhibition = artist.exhibitionTitle?.trim();
  const contentBottom = height - FOOTER_HEIGHT;

  if (exhibition) {
    // Exhibition title is the protagonist, centered in the upper area;
    // the artist block sits below it.
    ctx.fillStyle = palette.title;
    const titleLines = wrapText(ctx, exhibition, width - 260, (size) => `italic 600 ${size}px "Cormorant Garamond", Georgia, serif`, 150, 64);
    const titleBlockHeight = titleLines.lines.length * titleLines.lineHeight;
    const artistBlockHeight = photo ? 250 : 110;
    const totalHeight = titleBlockHeight + 56 + artistBlockHeight;
    let y = (contentBottom - totalHeight) / 2 + titleLines.size * 0.82;
    for (const line of titleLines.lines) {
      ctx.fillText(line, width / 2, y);
      y += titleLines.lineHeight;
    }
    const artistTop = y - titleLines.lineHeight + titleLines.size * 0.28 + 56;
    if (photo) {
      drawArtistBlockWithPhoto(ctx, artistName, photo, artistTop, 76, 236, palette);
    } else {
      // No photo: one centered line, exactly as before.
      ctx.fillStyle = palette.name;
      const lines = wrapText(ctx, artistName, width - 300, (size) => `600 ${size}px "Source Sans 3", system-ui, sans-serif`, 58, 40, 2);
      let subY = artistTop + lines.size * 0.82;
      for (const line of lines.lines) {
        ctx.fillText(line, width / 2, subY);
        subY += lines.lineHeight;
      }
    }
  } else if (photo) {
    // No exhibition title: the artist block is the protagonist, larger,
    // with a shortened bio below (full bio stays in the directory).
    const bio = artistRoomBio(artist).trim();
    const blockHeight = 340;
    const bioHeight = bio ? 118 : 0;
    const top = (contentBottom - blockHeight - bioHeight) / 2;
    drawArtistBlockWithPhoto(ctx, artistName, photo, top, 108, 330, palette);
    if (bio) drawBio(ctx, bio, top + blockHeight + 44, 2, palette);
  } else {
    // No exhibition title, no photo: name protagonist on one line + bio.
    ctx.fillStyle = palette.title;
    const titleLines = wrapText(ctx, artistName, width - 260, (size) => `italic 600 ${size}px "Cormorant Garamond", Georgia, serif`, 150, 64);
    let y = contentBottom / 2 - ((titleLines.lines.length - 1) * titleLines.lineHeight) / 2 + titleLines.size * 0.35;
    for (const line of titleLines.lines) {
      ctx.fillText(line, width / 2, y);
      y += titleLines.lineHeight;
    }
    const bio = artistRoomBio(artist).trim();
    if (bio) drawBio(ctx, bio, y + 16, 3, palette);
  }

  drawFooter(ctx, palette);
}

function drawBio(ctx: CanvasRenderingContext2D, bio: string, top: number, maxLines: number, palette: PanelPalette = DARK_PALETTE): void {
  const { width } = ctx.canvas;
  ctx.fillStyle = palette.muted;
  ctx.textAlign = 'center';
  const lines = wrapText(ctx, bio, width - 340, (size) => `400 ${size}px "Source Sans 3", system-ui, sans-serif`, 42, 34, maxLines);
  let y = top + lines.size * 0.82;
  for (const line of lines.lines) {
    ctx.fillText(line, width / 2, y);
    y += lines.lineHeight;
  }
}

/**
 * Artist block when a profile photo exists: two columns — LEFT the name
 * split in two lines (first name / last name(s), left-aligned), RIGHT
 * the photo in a circle with a mint-to-violet ring, balanced against
 * the two name lines. The whole block is centered on the panel.
 */
function drawArtistBlockWithPhoto(
  ctx: CanvasRenderingContext2D,
  artistName: string,
  photo: HTMLImageElement,
  top: number,
  startSize: number,
  photoDiameter: number,
  palette: PanelPalette = DARK_PALETTE,
): void {
  const { width } = ctx.canvas;
  const [firstLine, secondLine] = splitArtistName(artistName);
  const nameLines = secondLine ? [firstLine, secondLine] : [firstLine];
  const gap = 54;
  const maxNameWidth = width - 260 - photoDiameter - gap;

  let size = startSize;
  const fontFor = (value: number) => `600 ${value}px "Source Sans 3", system-ui, sans-serif`;
  while (size > 36) {
    ctx.font = fontFor(size);
    if (Math.max(...nameLines.map((line) => ctx.measureText(line).width)) <= maxNameWidth) break;
    size -= 4;
  }
  ctx.font = fontFor(size);
  const nameWidth = Math.max(...nameLines.map((line) => ctx.measureText(line).width));
  const lineHeight = size * 1.22;
  const nameBlockHeight = nameLines.length * lineHeight;
  const blockHeight = Math.max(photoDiameter, nameBlockHeight);
  const blockLeft = (width - (nameWidth + gap + photoDiameter)) / 2;

  ctx.fillStyle = palette.title;
  ctx.textAlign = 'left';
  let baseline = top + (blockHeight - nameBlockHeight) / 2 + size * 0.82;
  for (const line of nameLines) {
    ctx.fillText(line, blockLeft, baseline);
    baseline += lineHeight;
  }
  ctx.textAlign = 'center';

  drawCircularPhoto(ctx, photo, blockLeft + nameWidth + gap + photoDiameter / 2, top + blockHeight / 2, photoDiameter / 2);
}

/** "Iván Faleschini" -> ["Iván", "Faleschini"]; single names stay one line. */
function splitArtistName(name: string): [string, string] {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return [name.trim(), ''];
  return [parts[0], parts.slice(1).join(' ')];
}

/** Cover-cropped circular photo with a thin mint-to-violet ring. */
function drawCircularPhoto(
  ctx: CanvasRenderingContext2D,
  photo: HTMLImageElement,
  centerX: number,
  centerY: number,
  radius: number,
): void {
  const sourceSize = Math.min(photo.naturalWidth, photo.naturalHeight);
  const sourceX = (photo.naturalWidth - sourceSize) / 2;
  const sourceY = (photo.naturalHeight - sourceSize) / 2;
  ctx.save();
  ctx.beginPath();
  ctx.arc(centerX, centerY, radius, 0, Math.PI * 2);
  ctx.clip();
  ctx.drawImage(photo, sourceX, sourceY, sourceSize, sourceSize, centerX - radius, centerY - radius, radius * 2, radius * 2);
  ctx.restore();

  const ring = ctx.createLinearGradient(centerX - radius, centerY - radius, centerX + radius, centerY + radius);
  ring.addColorStop(0, '#2ee6c8');
  ring.addColorStop(1, '#a78bfa');
  ctx.strokeStyle = ring;
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.arc(centerX, centerY, radius + 3, 0, Math.PI * 2);
  ctx.stroke();
}

/**
 * Small footer signature: "Vanguardiart" in readable script, then
 * "by" and the Naiam Studio logo. Deliberately modest so the
 * artist/exhibition keeps the focus of the panel.
 */
function drawFooter(ctx: CanvasRenderingContext2D, palette: PanelPalette = DARK_PALETTE): void {
  const { width, height } = ctx.canvas;
  const footerTop = height - FOOTER_HEIGHT;

  // Subtle divider above the footer.
  const gradient = ctx.createLinearGradient(width * 0.32, 0, width * 0.68, 0);
  gradient.addColorStop(0, 'rgba(46, 230, 200, 0)');
  gradient.addColorStop(0.5, 'rgba(120, 200, 230, 0.45)');
  gradient.addColorStop(1, 'rgba(167, 139, 250, 0)');
  ctx.strokeStyle = gradient;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(width * 0.32, footerTop + 18);
  ctx.lineTo(width * 0.68, footerTop + 18);
  ctx.stroke();

  const signature = 'Vanguardiart';
  const signatureFont = '600 76px "Dancing Script", "Segoe Script", cursive';
  const byFont = 'italic 400 36px "Cormorant Garamond", Georgia, serif';
  const logoHeight = 56;
  const gap = 26;

  ctx.font = signatureFont;
  const signatureWidth = ctx.measureText(signature).width;
  ctx.font = byFont;
  const byWidth = ctx.measureText('by').width;
  const logo = footerLogo;
  const logoWidth = logo ? (logo.naturalWidth / logo.naturalHeight) * logoHeight : 0;

  const totalWidth = signatureWidth + gap + byWidth + (logo ? gap + logoWidth : 0);
  let x = (width - totalWidth) / 2;
  const baseline = footerTop + 100;

  ctx.textAlign = 'left';
  ctx.fillStyle = palette.signature;
  ctx.font = signatureFont;
  ctx.fillText(signature, x, baseline);
  x += signatureWidth + gap;

  ctx.fillStyle = palette.muted;
  ctx.font = byFont;
  ctx.fillText('by', x, baseline - 6);
  x += byWidth + gap;

  if (logo) {
    ctx.globalAlpha = 0.95;
    ctx.drawImage(logo, x, baseline - logoHeight + 10, logoWidth, logoHeight);
    ctx.globalAlpha = 1;
  }
  ctx.textAlign = 'center';
}

/** Footer logo, loaded once and shared by every room panel. */
let footerLogo: HTMLImageElement | null = null;
let footerAssetsPromise: Promise<void> | null = null;

function footerAssetsReady(): Promise<void> {
  footerAssetsPromise ??= (async () => {
    const logoReady = new Promise<void>((resolve) => {
      const image = new Image();
      image.onload = () => {
        footerLogo = image;
        resolve();
      };
      image.onerror = () => resolve();
      image.src = `${import.meta.env.BASE_URL}naiam-logo-transparent.png`;
    });
    const fontReady = document.fonts
      ? document.fonts.load('600 76px "Dancing Script"', 'Vanguardiart').then(
          () => undefined,
          () => undefined,
        )
      : Promise.resolve();
    await Promise.all([logoReady, fontReady]);
  })();
  return footerAssetsPromise;
}

/** Wrap text to a max width, shrinking the font until it fits (accents/ñ safe). */
function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  fontFor: (size: number) => string,
  startSize: number,
  minSize: number,
  maxLines = 3,
): { lines: string[]; size: number; lineHeight: number } {
  for (let size = startSize; size >= minSize; size -= 6) {
    ctx.font = fontFor(size);
    const lines = splitLines(ctx, text, maxWidth);
    if (lines.length <= maxLines) return { lines, size, lineHeight: size * 1.18 };
  }
  ctx.font = fontFor(minSize);
  return { lines: splitLines(ctx, text, maxWidth).slice(0, maxLines), size: minSize, lineHeight: minSize * 1.18 };
}

function splitLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth || !line) line = candidate;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [text];
}
