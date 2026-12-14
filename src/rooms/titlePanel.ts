import * as THREE from 'three';
import { artistRoomBio, artistRoomName, type ArtistRoom } from '../data/artists';
import { createTextureCanvas } from '../utils/textureCanvas';
import { WALL_AXES, type RoomBounds, type WallId } from '../scene/Room';

/**
 * Central title panel of an artist room, like the title plaque in the
 * "El despertar Ikira" preview: a framed dark panel standing in the
 * middle of the room, facing the entrance, with the exhibition title
 * large and the artist name below (artist name alone when no
 * exhibition title is set). The artist/exhibition is the focus:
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
  dispose: () => void;
}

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
  const redraw = () => {
    drawPanel(ctx, artist, part);
    texture.needsUpdate = true;
  };
  redraw();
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

function drawPanel(ctx: CanvasRenderingContext2D, artist: ArtistRoom, part: number | undefined): void {
  const { width, height } = ctx.canvas;
  ctx.fillStyle = '#0b0b14';
  ctx.fillRect(0, 0, width, height);

  // Naiam mint-to-violet accent line inside the frame.
  const gradient = ctx.createLinearGradient(0, 0, width, 0);
  gradient.addColorStop(0, '#2ee6c8');
  gradient.addColorStop(1, '#a78bfa');
  ctx.strokeStyle = gradient;
  ctx.lineWidth = 5;
  ctx.strokeRect(38, 38, width - 76, height - 76);

  ctx.textAlign = 'center';

  const artistName = artistRoomName(artist) + (part === undefined ? '' : ` ${['I', 'II', 'III', 'IV', 'V'][part] ?? part + 1}`);
  const exhibition = artist.exhibitionTitle?.trim();
  const title = exhibition || artistName;
  const subtitle = exhibition ? artistName : '';

  ctx.fillStyle = '#f4f4f8';
  const titleLines = wrapText(ctx, title, width - 260, (size) => `italic 600 ${size}px "Cormorant Garamond", Georgia, serif`, 150, 64);
  // Center the title in the area above the footer signature.
  let y = (height - FOOTER_HEIGHT) / 2 - ((titleLines.lines.length - 1) * titleLines.lineHeight) / 2 + titleLines.size * 0.35;
  for (const line of titleLines.lines) {
    ctx.fillText(line, width / 2, y);
    y += titleLines.lineHeight;
  }

  if (subtitle) {
    ctx.fillStyle = '#d8d8e6';
    ctx.font = '600 58px "Source Sans 3", system-ui, sans-serif';
    const lines = wrapText(ctx, subtitle, width - 300, () => ctx.font, 58, 40);
    let subY = y + 64;
    for (const line of lines.lines) {
      ctx.fillText(line, width / 2, subY);
      subY += lines.lineHeight;
    }
  } else {
    const bio = artistRoomBio(artist).trim();
    if (bio) {
      ctx.fillStyle = '#a7a7bd';
      ctx.font = '400 42px "Source Sans 3", system-ui, sans-serif';
      const lines = wrapText(ctx, bio, width - 340, () => ctx.font, 42, 34, 3);
      let bioY = y + 58;
      for (const line of lines.lines) {
        ctx.fillText(line, width / 2, bioY);
        bioY += lines.lineHeight;
      }
    }
  }

  drawFooter(ctx);
}

/**
 * Small footer signature: "Vanguardiart" in readable script, then
 * "by" and the Naiam Studio logo. Deliberately modest so the
 * artist/exhibition keeps the focus of the panel.
 */
function drawFooter(ctx: CanvasRenderingContext2D): void {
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
  ctx.fillStyle = 'rgba(232, 232, 244, 0.92)';
  ctx.font = signatureFont;
  ctx.fillText(signature, x, baseline);
  x += signatureWidth + gap;

  ctx.fillStyle = 'rgba(167, 167, 189, 0.9)';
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
