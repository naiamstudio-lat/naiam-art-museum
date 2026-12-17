/**
 * Per-room share-card (Open Graph) image, rendered in the panel browser.
 *
 * The card replicates the museum's generic og-image-v2.jpg composition —
 * dark gallery wall, gold-framed artworks under spotlights, floor in
 * perspective, "Vanguardiart by Naiam Studio" signature bottom-left,
 * exhibition name + artist bottom-right, mint→violet divider — but with
 * each room's own artworks and names. It is drawn on a 1200x630 canvas
 * and uploaded as JPEG to POST /api/artists/<id>/og, which stores it in
 * KV/R2 under the room's content hash; /room/<slug>/og.jpg?v=<hash>
 * then serves it to WhatsApp/Telegram crawlers.
 *
 * Why render here and not in the Worker: the account is on the
 * Workers/Pages free tier (10 ms CPU per invocation) and decoding
 * WebP/JPEG uploads + rasterizing this composition in wasm would need
 * far more CPU and a multi-MB bundle. The panel browser already has
 * the brand fonts (Fontsource, OFL: Dancing Script, Cormorant
 * Garamond, Source Sans 3) and same-origin access to the artwork
 * images, so generation is exact and automatic: main.ts calls this
 * whenever a published room's stored hash no longer matches its
 * content (artwork/title/name change, fresh publish), with no manual
 * step for the artist or admin.
 *
 * Only same-origin artwork images are drawn (uploaded /api/images/…
 * or seed /artworks/…): an external https image would taint the canvas
 * without CORS, and nothing here fetches arbitrary URLs. Rooms with
 * 2, 1 or 0 usable works get balanced layouts with no empty frames or
 * placeholders. Titles/names are drawn with fillText — inert text,
 * never markup — and long titles wrap/shrink inside the caption block
 * instead of overflowing or covering the artworks.
 */

import '@fontsource/cormorant-garamond/latin-600-italic.css';
import '@fontsource/source-sans-3/latin-600.css';

export interface OgArtist {
  id: string;
  name: string;
  exhibitionTitle?: string;
  isPublished?: boolean;
  ogHash?: string;
  ogReady?: boolean;
}

export interface OgArtwork {
  artistId: string;
  image?: string;
}

const W = 1200;
const H = 630;
const MINT = '#2ee6c8';
const VIOLET = '#a78bfa';
const CREAM = '#f6f1e7';

type Point = [number, number];

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = window.setTimeout(() => reject(new Error(`image timeout: ${src}`)), 20_000);
    img.onload = () => {
      window.clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      window.clearTimeout(timer);
      reject(new Error(`image failed: ${src}`));
    };
    img.src = src;
  });
}

async function loadImageRetry(src: string): Promise<HTMLImageElement | null> {
  try {
    return await loadImage(src);
  } catch {
    try {
      return await loadImage(src);
    } catch {
      return null;
    }
  }
}

async function ensureFonts(): Promise<void> {
  if (!('fonts' in document)) return;
  await Promise.allSettled([
    document.fonts.load('600 84px "Dancing Script"', 'Vanguardiart'),
    document.fonts.load('italic 600 34px "Cormorant Garamond"', 'Iván Faleschini'),
    document.fonts.load('600 25px "Source Sans 3"', 'EL DESPERTAR IKIRA'),
  ]);
}

/** Artwork in a gold frame with cream passepartout, cover-cropped. */
function framed(img: HTMLImageElement, w: number, h: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#18120c';
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#b08d57';
  ctx.lineWidth = 5;
  ctx.strokeRect(2.5, 2.5, w - 5, h - 5);
  ctx.strokeStyle = '#46341e';
  ctx.lineWidth = 3;
  ctx.strokeRect(9.5, 9.5, w - 19, h - 19);
  ctx.fillStyle = CREAM;
  ctx.fillRect(12, 12, w - 24, h - 24);
  // Cover-crop centered: fill the mat window without deforming the work.
  const tw = w - 44;
  const th = h - 44;
  const scale = Math.max(tw / img.naturalWidth, th / img.naturalHeight);
  const sw = tw / scale;
  const sh = th / scale;
  const sx = (img.naturalWidth - sw) / 2;
  const sy = (img.naturalHeight - sh) / 2;
  ctx.drawImage(img, sx, sy, sw, sh, 22, 22, tw, th);
  return canvas;
}

/** Draw a framed picture warped into a parallelogram (side walls). */
function drawQuad(
  ctx: CanvasRenderingContext2D,
  pic: HTMLCanvasElement,
  [tl, tr, , bl]: [Point, Point, Point, Point],
): void {
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.65)';
  ctx.shadowBlur = 26;
  ctx.shadowOffsetY = 14;
  ctx.fillStyle = '#000';
  ctx.beginPath();
  ctx.moveTo(tl[0], tl[1]);
  ctx.lineTo(tr[0], tr[1]);
  ctx.lineTo(tr[0] + (bl[0] - tl[0]), tr[1] + (bl[1] - tl[1]));
  ctx.lineTo(bl[0], bl[1]);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.setTransform(
    (tr[0] - tl[0]) / pic.width,
    (tr[1] - tl[1]) / pic.width,
    (bl[0] - tl[0]) / pic.height,
    (bl[1] - tl[1]) / pic.height,
    tl[0],
    tl[1],
  );
  ctx.drawImage(pic, 0, 0);
  ctx.restore();
}

function drawFlat(
  ctx: CanvasRenderingContext2D,
  pic: HTMLCanvasElement,
  x: number,
  y: number,
): void {
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.65)';
  ctx.shadowBlur = 28;
  ctx.shadowOffsetY = 14;
  ctx.fillStyle = '#000';
  ctx.fillRect(x, y, pic.width, pic.height);
  ctx.restore();
  ctx.drawImage(pic, x, y);
}

/** Faint floor reflection under a flat center frame. */
function drawReflection(
  ctx: CanvasRenderingContext2D,
  pic: HTMLCanvasElement,
  x: number,
  floorY: number,
): void {
  const h = 90;
  const off = document.createElement('canvas');
  off.width = pic.width;
  off.height = h;
  const octx = off.getContext('2d')!;
  octx.save();
  octx.translate(0, h);
  octx.scale(1, -1);
  octx.drawImage(pic, 0, pic.height - h, pic.width, h, 0, 0, pic.width, h);
  octx.restore();
  octx.globalCompositeOperation = 'destination-in';
  const fade = octx.createLinearGradient(0, 0, 0, h);
  fade.addColorStop(0, 'rgba(0,0,0,0.16)');
  fade.addColorStop(1, 'rgba(0,0,0,0)');
  octx.fillStyle = fade;
  octx.fillRect(0, 0, pic.width, h);
  ctx.save();
  ctx.filter = 'blur(5px)';
  ctx.drawImage(off, x, floorY);
  ctx.restore();
}

function drawBackdrop(ctx: CanvasRenderingContext2D): void {
  const wall = ctx.createLinearGradient(0, 0, 0, 452);
  wall.addColorStop(0, '#100e1c');
  wall.addColorStop(1, '#1d1b2e');
  ctx.fillStyle = wall;
  ctx.fillRect(0, 0, W, 452);
  const floor = ctx.createLinearGradient(0, 452, 0, H);
  floor.addColorStop(0, '#16121e');
  floor.addColorStop(1, '#050509');
  ctx.fillStyle = floor;
  ctx.fillRect(0, 452, W, H - 452);
  // Side-wall shading.
  ctx.fillStyle = 'rgba(0,0,0,0.27)';
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(150, 60);
  ctx.lineTo(150, 452);
  ctx.lineTo(0, 520);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(W, 0);
  ctx.lineTo(1050, 60);
  ctx.lineTo(1050, 452);
  ctx.lineTo(W, 520);
  ctx.closePath();
  ctx.fill();
  // Floor line + perspective boards.
  ctx.strokeStyle = 'rgba(255,255,255,0.11)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, 452);
  ctx.lineTo(W, 452);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255,255,255,0.04)';
  for (let i = -6; i <= 6; i++) {
    ctx.beginPath();
    ctx.moveTo(600 + i * 90, 452);
    ctx.lineTo(600 + i * 260, H);
    ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(255,255,255,0.03)';
  for (const yy of [486, 528, 580]) {
    ctx.beginPath();
    ctx.moveTo(0, yy);
    ctx.lineTo(W, yy);
    ctx.stroke();
  }
}

function drawSpotlights(ctx: CanvasRenderingContext2D, lamps: { cx: number; spread: number }[]): void {
  for (const { cx, spread } of lamps) {
    const cone = ctx.createLinearGradient(0, 18, 0, 430);
    cone.addColorStop(0, 'rgba(255,240,200,0.10)');
    cone.addColorStop(1, 'rgba(255,240,200,0.02)');
    ctx.fillStyle = cone;
    ctx.beginPath();
    ctx.moveTo(cx - 14, 18);
    ctx.lineTo(cx + 14, 18);
    ctx.lineTo(cx + spread, 430);
    ctx.lineTo(cx - spread, 430);
    ctx.closePath();
    ctx.fill();
    const glow = ctx.createRadialGradient(cx, 19, 2, cx, 19, 30);
    glow.addColorStop(0, 'rgba(255,244,210,0.55)');
    glow.addColorStop(1, 'rgba(255,244,210,0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.ellipse(cx, 19, 30, 14, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  // Ceiling rail + lamp heads.
  ctx.fillStyle = 'rgba(0,0,0,0.63)';
  ctx.fillRect(90, 14, 1020, 6);
  for (const { cx } of lamps) {
    ctx.beginPath();
    ctx.ellipse(cx, 19, 9, 9, 0, 0, Math.PI * 2);
    ctx.fillStyle = '#14141c';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,240,200,0.8)';
    ctx.lineWidth = 2;
    ctx.stroke();
  }
}

/** Wrap text to at most maxLines lines within maxWidth, shrinking first. */
function fitLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  font: (size: number) => string,
  startSize: number,
  minSize: number,
  maxWidth: number,
  maxLines: number,
): { lines: string[]; size: number } {
  const words = text.split(/\s+/).filter(Boolean);
  for (let size = startSize; size >= minSize; size -= 1) {
    ctx.font = font(size);
    const lines: string[] = [];
    let line = '';
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth || !line) {
        line = candidate;
      } else {
        lines.push(line);
        line = word;
      }
    }
    if (line) lines.push(line);
    if (lines.length <= maxLines && lines.every((l) => ctx.measureText(l).width <= maxWidth)) {
      return { lines, size };
    }
    if (size === minSize) {
      // Last resort: keep maxLines, ellipsize the overflow.
      const kept = lines.slice(0, maxLines);
      let last = kept[maxLines - 1] ?? '';
      while (last && ctx.measureText(`${last}…`).width > maxWidth) {
        last = last.slice(0, -1).trimEnd();
      }
      kept[maxLines - 1] = last ? `${last}…` : '…';
      return { lines: kept, size };
    }
  }
  return { lines: [text], size: minSize };
}

function drawBrand(ctx: CanvasRenderingContext2D, logo: HTMLImageElement | null): void {
  const divider = ctx.createLinearGradient(56, 0, 486, 0);
  divider.addColorStop(0, MINT);
  divider.addColorStop(1, VIOLET);
  ctx.fillStyle = divider;
  ctx.fillRect(56, 470, 430, 3);

  ctx.fillStyle = '#ffffff';
  ctx.font = '600 84px "Dancing Script", cursive';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText('Vanguardiart', 54, 578);
  const sigWidth = ctx.measureText('Vanguardiart').width;

  ctx.font = 'italic 600 34px "Cormorant Garamond", serif';
  ctx.fillStyle = '#bebecd';
  ctx.fillText('by', 62 + sigWidth, 570);

  const logoX = 112 + sigWidth;
  if (logo) {
    const logoW = 150;
    const logoH = Math.round((logoW * logo.naturalHeight) / logo.naturalWidth);
    ctx.drawImage(logo, logoX, 578 - logoH + 2, logoW, logoH);
  } else {
    ctx.font = '600 30px "Source Sans 3", sans-serif';
    ctx.fillStyle = '#ffffff';
    ctx.fillText('NAIAM', logoX, 548);
    ctx.fillStyle = MINT;
    ctx.fillText('STUDIO', logoX, 580);
  }
}

function drawCaption(
  ctx: CanvasRenderingContext2D,
  exhibitionTitle: string,
  artistName: string,
): void {
  const right = W - 56;
  const maxWidth = 470;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'alphabetic';

  const titleText = (exhibitionTitle || artistName).toUpperCase();
  const { lines, size } = fitLines(
    ctx,
    titleText,
    (s) => `600 ${s}px "Source Sans 3", sans-serif`,
    25,
    17,
    maxWidth,
    2,
  );
  ctx.font = `600 ${size}px "Source Sans 3", sans-serif`;
  ctx.fillStyle = '#ececf4';
  const lineHeight = size + 6;
  const titleBottom = exhibitionTitle ? 538 : 566;
  lines.forEach((line, index) => {
    ctx.fillText(line, right, titleBottom - (lines.length - 1 - index) * lineHeight);
  });

  if (exhibitionTitle) {
    const artist = fitLines(
      ctx,
      artistName,
      (s) => `italic 600 ${s}px "Cormorant Garamond", serif`,
      34,
      22,
      maxWidth,
      1,
    );
    ctx.font = `italic 600 ${artist.size}px "Cormorant Garamond", serif`;
    ctx.fillStyle = '#b7b7c8';
    ctx.fillText(artist.lines[0], right, 580);
  }
}

/** Centered title treatment for a room with no usable artworks. */
function drawEmptyRoomTitle(
  ctx: CanvasRenderingContext2D,
  exhibitionTitle: string,
  artistName: string,
): void {
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  const title = fitLines(
    ctx,
    exhibitionTitle || artistName,
    (s) => `italic 600 ${s}px "Cormorant Garamond", serif`,
    72,
    40,
    920,
    2,
  );
  ctx.font = `italic 600 ${title.size}px "Cormorant Garamond", serif`;
  ctx.fillStyle = '#f2f0fa';
  const startY = title.lines.length > 1 ? 252 : 292;
  title.lines.forEach((line, index) => {
    ctx.fillText(line, W / 2, startY + index * (title.size + 10));
  });
  if (exhibitionTitle) {
    ctx.font = '600 24px "Source Sans 3", sans-serif';
    ctx.fillStyle = '#b7b7c8';
    const artist = fitLines(
      ctx,
      artistName.toUpperCase(),
      (s) => `600 ${s}px "Source Sans 3", sans-serif`,
      24,
      16,
      920,
      1,
    );
    ctx.font = `600 ${artist.size}px "Source Sans 3", sans-serif`;
    ctx.fillText(artist.lines[0], W / 2, startY + title.lines.length * (title.size + 10) + 26);
  }
}

/**
 * Render the room's share card as a 1200x630 JPEG blob.
 * `base` is the app base URL (for the Naiam logo asset).
 */
export async function renderRoomOgImage(
  artist: OgArtist,
  artworks: readonly OgArtwork[],
  base: string,
): Promise<Blob> {
  await ensureFonts();
  const exhibitionTitle = artist.exhibitionTitle?.trim() ?? '';

  // First three same-origin works, room order — the same selection the
  // server hashes (external https images are skipped, never fetched).
  const selected = artworks
    .filter((work) => work.artistId === artist.id && work.image?.startsWith('/'))
    .slice(0, 3);
  const images: HTMLImageElement[] = [];
  for (const work of selected) {
    const img = await loadImageRetry(work.image!);
    if (img) images.push(img);
  }
  const logo = await loadImageRetry(`${base}naiam-logo-transparent.png`);

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  drawBackdrop(ctx);

  let lamps: { cx: number; spread: number }[];
  if (images.length >= 3) {
    // Reference composition: center work largest, sides in perspective.
    drawQuad(ctx, framed(images[1], 330, 250), [
      [58, 118],
      [352, 92],
      [352, 372],
      [58, 398],
    ]);
    drawQuad(ctx, framed(images[2], 330, 250), [
      [848, 92],
      [1142, 118],
      [1142, 398],
      [848, 372],
    ]);
    const center = framed(images[0], 452, 336);
    drawFlat(ctx, center, 374, 62);
    drawReflection(ctx, center, 374, 452);
    lamps = [
      { cx: 205, spread: 190 },
      { cx: 600, spread: 300 },
      { cx: 995, spread: 190 },
    ];
  } else if (images.length === 2) {
    drawQuad(ctx, framed(images[0], 430, 320), [
      [92, 108],
      [522, 84],
      [522, 404],
      [92, 428],
    ]);
    drawQuad(ctx, framed(images[1], 430, 320), [
      [678, 84],
      [1108, 108],
      [1108, 428],
      [678, 404],
    ]);
    lamps = [
      { cx: 307, spread: 250 },
      { cx: 893, spread: 250 },
    ];
  } else if (images.length === 1) {
    // A single vertical work gets a portrait frame instead of a heavy
    // landscape cover-crop; landscape works keep the wide frame.
    const portrait = images[0].naturalWidth / images[0].naturalHeight < 0.9;
    const center = portrait ? framed(images[0], 330, 410) : framed(images[0], 560, 380);
    const x = Math.round((W - center.width) / 2);
    drawFlat(ctx, center, x, portrait ? 26 : 52);
    drawReflection(ctx, center, x, 452);
    lamps = [{ cx: 600, spread: 340 }];
  } else {
    lamps = [
      { cx: 205, spread: 190 },
      { cx: 600, spread: 300 },
      { cx: 995, spread: 190 },
    ];
  }
  drawSpotlights(ctx, lamps);

  drawBrand(ctx, logo);
  if (images.length === 0) {
    drawEmptyRoomTitle(ctx, exhibitionTitle, artist.name);
  } else {
    drawCaption(ctx, exhibitionTitle, artist.name);
  }

  for (const quality of [0.87, 0.75, 0.6]) {
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', quality),
    );
    if (blob && (blob.size <= 900_000 || quality === 0.6)) return blob;
  }
  throw new Error('could not encode room share card');
}
