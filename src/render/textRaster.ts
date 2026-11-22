/**
 * The ONE text renderer. The preview draws overlays with `drawText`, and export rasterises the
 * very same drawing into PNGs (`rasterizeOverlay`) that FFmpeg composites — so text in the
 * exported file is pixel-identical to the preview at project resolution.
 */
import type { Rect, TextSpec } from '../model/composition';

export const FONT_STACK = '"Segoe UI", "Segoe UI Variable", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif';

export interface TextLayout {
  lines: string[];
  box: Rect;
  font: string;
  lineHeight: number;
  padX: number;
  padY: number;
}

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

let measureCtx: Ctx2D | null = null;
function measurer(): Ctx2D {
  if (!measureCtx) {
    const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(8, 8) : document.createElement('canvas');
    measureCtx = c.getContext('2d') as Ctx2D;
  }
  return measureCtx;
}

export function fontFor(spec: Pick<TextSpec, 'bold' | 'fontSize'>): string {
  return `${spec.bold ? 700 : 500} ${spec.fontSize}px ${FONT_STACK}`;
}

function wrap(ctx: Ctx2D, text: string, maxWidth: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    const words = para.split(/\s+/).filter(Boolean);
    if (!words.length) {
      out.push('');
      continue;
    }
    let line = '';
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth) {
        line = candidate;
        continue;
      }
      if (line) out.push(line);
      // Break a single over-long word by characters.
      if (ctx.measureText(word).width > maxWidth) {
        let chunk = '';
        for (const ch of word) {
          if (ctx.measureText(chunk + ch).width > maxWidth && chunk) {
            out.push(chunk);
            chunk = ch;
          } else chunk += ch;
        }
        line = chunk;
      } else line = word;
    }
    out.push(line);
  }
  return out;
}

export function layoutText(spec: TextSpec): TextLayout {
  const ctx = measurer();
  const font = fontFor(spec);
  ctx.font = font;
  const hasBox = !!spec.boxColor && spec.boxOpacity > 0;
  const padX = Math.round(spec.fontSize * (hasBox ? 0.4 : 0.2));
  const padY = Math.round(spec.fontSize * (hasBox ? 0.25 : 0.2));
  const lines = wrap(ctx, spec.text, Math.max(spec.fontSize, spec.maxWidth - padX * 2));
  const lineHeight = Math.round(spec.fontSize * 1.22);
  const textW = Math.max(1, ...lines.map((l) => ctx.measureText(l).width));
  const w = Math.ceil(textW) + padX * 2;
  const h = lines.length * lineHeight + padY * 2;
  const x = Math.round(spec.anchorX - w / 2);
  const y = spec.anchor === 'center' ? Math.round(spec.anchorY - h / 2) : Math.round(spec.anchorY - h);
  return { lines, box: { x, y, w, h }, font, lineHeight, padX, padY };
}

export function hexToRgba(hex: string, alpha: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function roundRect(ctx: Ctx2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/** Draw a laid-out overlay in PROJECT coordinates. Everything drawn stays inside `layout.box`. */
export function drawText(ctx: Ctx2D, spec: TextSpec, layout: TextLayout): void {
  const { box, lines, lineHeight, padX, padY } = layout;
  ctx.save();
  const hasBox = !!spec.boxColor && spec.boxOpacity > 0;
  if (hasBox) {
    ctx.fillStyle = hexToRgba(spec.boxColor!, spec.boxOpacity);
    roundRect(ctx, box.x, box.y, box.w, box.h, spec.fontSize * 0.22);
    ctx.fill();
  } else {
    ctx.shadowColor = 'rgba(0, 0, 0, 0.6)';
    ctx.shadowBlur = Math.round(spec.fontSize * 0.08);
    ctx.shadowOffsetY = Math.round(spec.fontSize * 0.03);
  }
  ctx.font = layout.font;
  ctx.fillStyle = spec.color;
  ctx.textBaseline = 'middle';
  ctx.textAlign = spec.align;
  const tx = spec.align === 'left' ? box.x + padX : spec.align === 'right' ? box.x + box.w - padX : box.x + box.w / 2;
  lines.forEach((line, i) => {
    ctx.fillText(line, tx, box.y + padY + lineHeight * (i + 0.5));
  });
  ctx.restore();
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Rasterise one overlay to a transparent PNG covering exactly its box. */
export async function rasterizeOverlay(spec: TextSpec): Promise<{ box: Rect; pngBase64: string }> {
  const layout = layoutText(spec);
  const { box } = layout;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, box.w);
  canvas.height = Math.max(1, box.h);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is unavailable for text rendering.');
  ctx.translate(-box.x, -box.y);
  drawText(ctx, spec, layout);
  const blob: Blob = await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode text image.'))), 'image/png'));
  return { box, pngBase64: toBase64(await blob.arrayBuffer()) };
}
