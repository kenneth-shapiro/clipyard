/**
 * The ONE mask renderer. The preview applies masks from this drawing, and export rasterises the
 * same drawing into a PNG (alpha = how much of the picture is kept) that FFmpeg multiplies into the
 * clip's transparency — so masks look identical in the preview and the exported file.
 *
 * Coordinates: the mask is drawn over the clip's cropped picture, `w`×`h` pixels.
 */
import type { Mask } from '../model/types';
import { blurContext, canvasFilterSupported, scratchContext } from './canvasCompat';
import { FONT_STACK } from './textRaster';

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Feather blur (standard deviation, pixels) for a mask drawn at `w`×`h`. */
export const maskFeatherPx = (mask: Mask, w: number, h: number): number => mask.feather * 0.12 * Math.min(w, h);

function shapePath(ctx: Ctx2D, mask: Mask, w: number, h: number) {
  const big = 4 * Math.hypot(w, h);
  const rw = mask.width * w;
  const rh = mask.height * h;
  ctx.beginPath();
  switch (mask.shape) {
    case 'rectangle': {
      const r = (mask.roundness * Math.min(rw, rh)) / 2;
      ctx.roundRect(-rw / 2, -rh / 2, rw, rh, r);
      break;
    }
    case 'ellipse':
      ctx.ellipse(0, 0, Math.max(0.5, rw / 2), Math.max(0.5, rh / 2), 0, 0, Math.PI * 2);
      break;
    case 'linear':
      // Everything below the line through the centre (before rotation).
      ctx.rect(-big, 0, 2 * big, big);
      break;
    case 'mirror':
      ctx.rect(-big, -rh / 2, 2 * big, rh);
      break;
    case 'star': {
      // Five points on the width × height ellipse, inner corners at 40%.
      for (let i = 0; i < 10; i++) {
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        const k = i % 2 === 0 ? 0.5 : 0.2;
        const px = Math.cos(a) * rw * k;
        const py = Math.sin(a) * rh * k;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      break;
    }
    case 'heart': {
      const w = rw / 2;
      const h = rh / 2;
      ctx.moveTo(0, h);
      ctx.bezierCurveTo(-w * 1.1, h * 0.2, -w * 1.05, -h * 0.95, -w * 0.5, -h * 0.95);
      ctx.bezierCurveTo(-w * 0.15, -h * 0.95, 0, -h * 0.6, 0, -h * 0.45);
      ctx.bezierCurveTo(0, -h * 0.6, w * 0.15, -h * 0.95, w * 0.5, -h * 0.95);
      ctx.bezierCurveTo(w * 1.05, -h * 0.95, w * 1.1, h * 0.2, 0, h);
      ctx.closePath();
      break;
    }
    case 'text':
      // Drawn with fillText in drawMask (a path can't hold glyphs).
      break;
  }
}

/** Fill the mask's text, fitted into the width × height box. */
function fillMaskText(ctx: Ctx2D, mask: Mask, w: number, h: number) {
  const rw = mask.width * w;
  const rh = mask.height * h;
  const text = mask.text.trim() || 'TEXT';
  ctx.font = `800 100px ${FONT_STACK}`;
  const m = ctx.measureText(text);
  const size = Math.max(1, Math.min((100 * rw) / Math.max(1, m.width), rh / 1.0));
  ctx.font = `800 ${size.toFixed(2)}px ${FONT_STACK}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 0, 0);
}

/** The shape itself, white, sharp, in the current transform. */
function paintShape(ctx: Ctx2D, mask: Mask, w: number, h: number) {
  ctx.fillStyle = '#ffffff';
  ctx.translate(mask.x * w, mask.y * h);
  ctx.rotate((mask.rotation * Math.PI) / 180);
  if (mask.shape === 'text') fillMaskText(ctx, mask, w, h);
  else {
    shapePath(ctx, mask, w, h);
    ctx.fill();
  }
}

/**
 * Draw the mask (white, alpha = coverage) into a cleared `w`×`h` context (pixels = mask units;
 * any transform already on `ctx` is replaced).
 */
export function drawMask(ctx: Ctx2D, mask: Mask, w: number, h: number): void {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const sigma = maskFeatherPx(mask, w, h);
  const feather = sigma >= 0.3;
  ctx.fillStyle = '#ffffff';
  if (mask.invert) {
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'destination-out';
  }
  if (feather && !canvasFilterSupported()) {
    // WebKit ignores ctx.filter: draw the sharp shape aside, blur its pixels, then use that.
    const sw = Math.max(1, Math.ceil(w));
    const sh = Math.max(1, Math.ceil(h));
    const s = scratchContext(sw, sh);
    paintShape(s, mask, w, h);
    blurContext(s, sigma);
    ctx.drawImage(s.canvas, 0, 0);
  } else {
    ctx.filter = feather ? `blur(${sigma.toFixed(2)}px)` : 'none';
    paintShape(ctx, mask, w, h);
  }
  ctx.restore();
}

export const maskKey = (mask: Mask, w: number, h: number): string => `${JSON.stringify(mask)}@${w}x${h}`;

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Rasterise a mask to a PNG of exactly `w`×`h` (export). */
export async function rasterizeMask(mask: Mask, w: number, h: number): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is unavailable for mask rendering.');
  drawMask(ctx, mask, w, h);
  const blob: Blob = await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode the mask image.'))), 'image/png'));
  return toBase64(await blob.arrayBuffer());
}
