/**
 * The ONE text renderer. The preview draws text with `drawOverlay`, and the export rasterises the
 * very same drawing into PNGs (`rasterizeOverlay`, `rasterizeSprite`) that FFmpeg composites — so
 * text in the exported file matches the preview at project resolution: font, outline, shadow,
 * background, word highlight and typewriter reveal are drawn here; movement (In / Out / Loop) is
 * applied from the same keyframes on both sides.
 */
import { FULL_STATE, overlayMotionAt, overlayStateAt, type OverlayItem, type OverlayState, type Rect, type TextSpec } from '../model/composition';
import type { TextStyle } from '../model/types';
import { fillTextSpaced, measureSpaced, setLetterSpacing, strokeTextSpaced } from './canvasCompat';

export const FONT_STACK = '"Segoe UI", "Segoe UI Variable", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif';

export const fontFamily = (font: string): string => (font ? `"${font.replace(/["\\]/g, '')}", ${FONT_STACK}` : FONT_STACK);

export function fontFor(style: Pick<TextStyle, 'bold' | 'italic' | 'fontSize' | 'font'>): string {
  return `${style.italic ? 'italic ' : ''}${style.bold ? 700 : 500} ${style.fontSize}px ${fontFamily(style.font)}`;
}

export interface TextLayout {
  lines: string[];
  /** Everything drawn stays inside this box (canvas pixels). */
  box: Rect;
  /** The background rectangle, when there is one. */
  bg: Rect | null;
  font: string;
  lineHeight: number;
  /** Where the text block starts inside the box. */
  textX: number;
  textY: number;
  /** Width the lines are aligned within. */
  textW: number;
  letterSpacing: number;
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

function setFont(ctx: Ctx2D, font: string, letterSpacing: number) {
  ctx.font = font;
  // Native canvas letter spacing where the engine has it (Chromium); drawn glyph by glyph elsewhere (WebKit).
  setLetterSpacing(ctx, letterSpacing);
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
      if (measureSpaced(ctx, candidate) <= maxWidth) {
        line = candidate;
        continue;
      }
      if (line) out.push(line);
      // Break a single over-long word by characters.
      if (measureSpaced(ctx, word) > maxWidth) {
        let chunk = '';
        for (const ch of word) {
          if (measureSpaced(ctx, chunk + ch) > maxWidth && chunk) {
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

/** Pixel sizes of a style's effects. */
function effectPx(s: TextStyle) {
  const fs = s.fontSize;
  return {
    stroke: s.stroke ? Math.max(1, Math.round((fs * s.stroke.width) / 100)) : 0,
    shadowBlur: s.shadow ? Math.round((fs * s.shadow.blur) / 100) : 0,
    shadowDist: s.shadow ? Math.round((fs * s.shadow.distance) / 100) : 0,
    padX: s.background ? Math.round((fs * s.background.padding) / 100) : 0,
    padY: s.background ? Math.round((fs * s.background.padding * 0.625) / 100) : 0,
    radius: s.background ? s.background.roundness * fs : 0,
    letterSpacing: (fs * s.letterSpacing) / 100,
  };
}

export function layoutText(spec: TextSpec): TextLayout {
  const s = spec.style;
  const ctx = measurer();
  const font = fontFor(s);
  const e = effectPx(s);
  setFont(ctx, font, e.letterSpacing);
  const fs = s.fontSize;
  // Space around the text: the background's padding, or a fifth of the font size.
  const padX = s.background ? e.padX : Math.round(fs * 0.2);
  const padY = s.background ? e.padY : Math.round(fs * 0.2);
  // Outline, shadow, italic lean and the highlight box can reach past that: widen the box for them.
  const reach = e.stroke / 2 + (s.shadow ? e.shadowBlur + e.shadowDist : 0) + (s.italic ? fs * 0.12 : 0);
  const margin = Math.ceil(Math.max(0, reach - Math.min(padX, padY), fs * 0.14 - Math.min(padX, padY)));
  const lines = wrap(ctx, spec.text, Math.max(fs, spec.maxWidth - padX * 2 - margin * 2));
  const lineHeight = Math.round(fs * (1.22 + s.lineSpacing / 100));
  const textW = Math.max(1, ...lines.map((l) => measureSpaced(ctx, l)));
  const w = Math.ceil(textW) + padX * 2 + margin * 2;
  const h = Math.max(1, lines.length * lineHeight + padY * 2 + margin * 2);
  const x = Math.round(spec.anchorX - w / 2);
  const y = spec.anchor === 'center' ? Math.round(spec.anchorY - h / 2) : Math.round(spec.anchorY - h);
  const bg = s.background ? { x: x + margin, y: y + margin, w: w - margin * 2, h: h - margin * 2 } : null;
  return { lines, box: { x, y, w, h }, bg, font, lineHeight, textX: x + margin + padX, textY: y + margin + padY, textW: Math.ceil(textW), letterSpacing: e.letterSpacing };
}

export function hexToRgba(hex: string, alpha: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function roundRect(ctx: Ctx2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/** A piece of a line drawn on its own: a word (for the highlight) or the revealed part. */
interface Piece {
  text: string;
  x: number;
  w: number;
  word: number;
}

/** Split each line into its words with their positions (words counted across lines). */
function linePieces(ctx: Ctx2D, layout: TextLayout, align: TextStyle['align']): Piece[][] {
  let word = 0;
  return layout.lines.map((line) => {
    const lw = measureSpaced(ctx, line);
    const x0 = align === 'left' ? layout.textX : align === 'right' ? layout.textX + layout.textW - lw : layout.textX + (layout.textW - lw) / 2;
    const out: Piece[] = [];
    for (const m of line.matchAll(/\S+/g)) {
      const before = measureSpaced(ctx, line.slice(0, m.index));
      out.push({ text: m[0], x: x0 + before, w: measureSpaced(ctx, m[0]), word: word++ });
    }
    return out;
  });
}

/**
 * Draw laid-out text in PROJECT coordinates (everything stays inside `layout.box`), in `state`:
 * the highlighted word, and the revealed part for typewriter / word-by-word animations.
 */
export function drawText(ctx: Ctx2D, spec: TextSpec, layout: TextLayout, state: OverlayState = FULL_STATE, highlight: { mode: 'color' | 'box'; color: string } | null = null): void {
  const s = spec.style;
  const e = effectPx(s);
  const fs = s.fontSize;
  ctx.save();
  ctx.globalAlpha *= s.opacity;
  if (layout.bg && s.background && s.background.opacity > 0) {
    ctx.fillStyle = hexToRgba(s.background.color, s.background.opacity);
    roundRect(ctx, layout.bg.x, layout.bg.y, layout.bg.w, layout.bg.h, e.radius);
    ctx.fill();
  }
  setFont(ctx, layout.font, layout.letterSpacing);
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
  const pieces = linePieces(ctx, layout, s.align);
  const plain = state.word < 0 && !state.reveal;
  const lineY = (i: number) => layout.textY + layout.lineHeight * (i + 0.5);

  // What is visible: whole lines, or (revealing) the first letters / words.
  let budget = state.reveal ? state.reveal.count : Infinity;
  const visible: Array<{ text: string; x: number; y: number; w: number; word: number }> = [];
  layout.lines.forEach((line, i) => {
    if (plain) {
      const lw = measureSpaced(ctx, line);
      const x = s.align === 'left' ? layout.textX : s.align === 'right' ? layout.textX + layout.textW - lw : layout.textX + (layout.textW - lw) / 2;
      visible.push({ text: line, x, y: lineY(i), w: lw, word: -1 });
      return;
    }
    for (const p of pieces[i]) {
      if (budget <= 0) return;
      let text = p.text;
      if (state.reveal?.unit === 'char') {
        const chars = Array.from(text);
        if (chars.length > budget) text = chars.slice(0, budget).join('');
        budget -= Array.from(text).length;
      } else if (state.reveal?.unit === 'word') budget -= 1;
      visible.push({ text, x: p.x, y: lineY(i), w: text === p.text ? p.w : measureSpaced(ctx, text), word: p.word });
    }
  });

  // The highlighted word's box sits behind everything else.
  if (highlight?.mode === 'box' && state.word >= 0) {
    const v = visible.find((p) => p.word === state.word);
    if (v) {
      ctx.fillStyle = highlight.color;
      const px = fs * 0.14;
      roundRect(ctx, v.x - px, v.y - fs * 0.62, v.w + px * 2, fs * 1.24, fs * 0.2);
      ctx.fill();
    }
  }
  const colorOf = (word: number) => (highlight?.mode === 'color' && word === state.word && word >= 0 ? highlight.color : s.color);
  const underline = (v: (typeof visible)[number]) => {
    const t = Math.max(1, Math.round(fs * 0.06));
    ctx.fillRect(v.x, v.y + fs * 0.42, v.w, t);
  };
  // Outline (with the shadow), then the letters on top.
  if (s.shadow && s.shadow.opacity > 0) {
    ctx.shadowColor = hexToRgba(s.shadow.color, s.shadow.opacity);
    ctx.shadowBlur = e.shadowBlur;
    const a = (s.shadow.angle * Math.PI) / 180;
    ctx.shadowOffsetX = Math.round(Math.cos(a) * e.shadowDist);
    ctx.shadowOffsetY = Math.round(Math.sin(a) * e.shadowDist);
  }
  if (s.stroke) {
    ctx.strokeStyle = s.stroke.color;
    ctx.lineWidth = e.stroke;
    for (const v of visible) {
      strokeTextSpaced(ctx, v.text, v.x, v.y);
      if (s.underline) ctx.strokeRect(v.x, v.y + fs * 0.42, v.w, Math.max(1, Math.round(fs * 0.06)));
    }
    ctx.shadowColor = 'transparent';
  }
  for (const v of visible) {
    ctx.fillStyle = colorOf(v.word);
    fillTextSpaced(ctx, v.text, v.x, v.y);
    if (s.underline) underline(v);
  }
  ctx.restore();
}

/**
 * Draw an overlay at text frame `k` the way the export shows it: its state (highlight, reveal)
 * and its movement (offset, scale and rotation about the box centre, opacity).
 */
export function drawOverlay(ctx: Ctx2D, o: OverlayItem, layout: TextLayout, k: number): void {
  const m = overlayMotionAt(o, k);
  const state = overlayStateAt(o, Math.floor(k));
  if (m.opacity <= 0) return;
  ctx.save();
  if (o.motion) {
    const b = layout.box;
    const cx = b.x + b.w / 2 + m.dx;
    const cy = b.y + b.h / 2 + m.dy;
    ctx.translate(cx, cy);
    if (m.rotation) ctx.rotate((m.rotation * Math.PI) / 180);
    if (m.scale !== 1) ctx.scale(m.scale, m.scale);
    ctx.translate(-(b.x + b.w / 2), -(b.y + b.h / 2));
    ctx.globalAlpha *= m.opacity;
  }
  drawText(ctx, o.spec, layout, state, o.highlight);
  ctx.restore();
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function pngOf(canvas: HTMLCanvasElement): Promise<string> {
  const blob: Blob = await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode text image.'))), 'image/png'));
  return toBase64(await blob.arrayBuffer());
}

/** Rasterise one overlay (as it looks with nothing changing) to a transparent PNG covering exactly its box. */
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
  return { box, pngBase64: await pngOf(canvas) };
}

/** Largest picture side the export draws text sheets at. */
export const SPRITE_MAX_SIDE = 16000;

/** How many states fit on one sheet for cells of this size. */
export function spriteCapacity(cellW: number, cellH: number): number {
  const cols = Math.max(1, Math.floor(SPRITE_MAX_SIDE / cellW));
  const rows = Math.max(1, Math.floor(SPRITE_MAX_SIDE / cellH));
  return Math.max(1, Math.min(cols * rows, Math.floor(200_000_000 / (cellW * cellH))));
}

/**
 * Rasterise several states of one overlay into a grid (left to right, top to bottom), each cell
 * the overlay's box drawn at `scale` (the largest scale its animation reaches, so FFmpeg only ever
 * shrinks it).
 */
export async function rasterizeSprite(o: OverlayItem, states: OverlayState[], scale: number): Promise<{ box: Rect; cols: number; cellW: number; cellH: number; pngBase64: string }> {
  const layout = layoutText(o.spec);
  const { box } = layout;
  const cellW = Math.max(1, Math.ceil(box.w * scale));
  const cellH = Math.max(1, Math.ceil(box.h * scale));
  const cols = Math.max(1, Math.min(states.length, Math.floor(SPRITE_MAX_SIDE / cellW)));
  const rows = Math.ceil(states.length / cols);
  const canvas = document.createElement('canvas');
  canvas.width = cellW * cols;
  canvas.height = cellH * rows;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is unavailable for text rendering.');
  states.forEach((st, i) => {
    ctx.save();
    ctx.translate((i % cols) * cellW, Math.floor(i / cols) * cellH);
    ctx.beginPath();
    ctx.rect(0, 0, cellW, cellH);
    ctx.clip();
    ctx.scale(scale, scale);
    ctx.translate(-box.x, -box.y);
    drawText(ctx, o.spec, layout, st, o.highlight);
    ctx.restore();
  });
  return { box, cols, cellW, cellH, pngBase64: await pngOf(canvas) };
}
