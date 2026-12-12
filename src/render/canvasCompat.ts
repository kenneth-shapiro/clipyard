/**
 * Canvas and media features that Chromium (WebView2, Windows) has and WebKit (WKWebView, macOS)
 * lacks or names differently, each with a fallback that draws the same result. The preview AND the
 * export's PNGs are drawn by this webview, so a fallback keeps both matching on a Mac. Chromium
 * keeps using its native path.
 */

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

// ───────────────────────────── canvas `filter: blur()` ─────────────────────────────

let filterOk: boolean | undefined;

/**
 * Whether `ctx.filter = 'blur(…)'` really blurs (Chromium yes; WebKit ignores the property).
 * Probed once by drawing: a property that reads back proves nothing in an engine that ignores it.
 */
export function canvasFilterSupported(): boolean {
  if (filterOk === undefined) {
    filterOk = false;
    try {
      const c = document.createElement('canvas');
      c.width = 8;
      c.height = 8;
      const x = c.getContext('2d', { willReadFrequently: true });
      if (x && 'filter' in x) {
        x.filter = 'blur(1px)';
        x.fillStyle = '#fff';
        x.fillRect(0, 0, 4, 8);
        // 1.5 px past the edge: ~7% coverage when blurred, nothing when the filter was ignored.
        filterOk = x.getImageData(5, 4, 1, 1).data[3] > 0;
      }
    } catch {
      filterOk = false;
    }
  }
  return filterOk;
}

/** Test hook: forget the probe result (or force one). */
export function setCanvasFilterSupportForTests(v: boolean | undefined): void {
  filterOk = v;
}

/**
 * Widths of `n` successive box blurs that together approximate a Gaussian of standard deviation
 * `sigma` (odd widths; W. Jarosz / I. Kutskir). Three boxes are within a few percent of a true
 * Gaussian — what Skia, behind Chromium's canvas blur, does for larger blurs too.
 */
export function boxSizesForGauss(sigma: number, n = 3): number[] {
  const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
  let wl = Math.floor(wIdeal);
  if (wl % 2 === 0) wl--;
  const wu = wl + 2;
  const mIdeal = (12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4);
  const m = Math.round(mIdeal);
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(i < m ? wl : wu);
  return out;
}

/** One box pass along rows (`horizontal`) or columns, outside the picture counted as 0. */
function boxPass(src: Float32Array, dst: Float32Array, w: number, h: number, r: number, horizontal: boolean) {
  const len = horizontal ? w : h;
  const lines = horizontal ? h : w;
  const step = horizontal ? 1 : w;
  const inv = 1 / (2 * r + 1);
  for (let l = 0; l < lines; l++) {
    const base = horizontal ? l * w : l;
    let sum = 0;
    for (let i = 0; i <= Math.min(r, len - 1); i++) sum += src[base + i * step];
    for (let i = 0; i < len; i++) {
      dst[base + i * step] = sum * inv;
      const add = i + r + 1;
      const sub = i - r;
      if (add < len) sum += src[base + add * step];
      if (sub >= 0) sum -= src[base + sub * step];
    }
  }
}

/** One pass of an explicit kernel (odd length) along rows or columns, outside counted as 0. */
function kernelPass(src: Float32Array, dst: Float32Array, w: number, h: number, k: Float32Array, horizontal: boolean) {
  const len = horizontal ? w : h;
  const lines = horizontal ? h : w;
  const step = horizontal ? 1 : w;
  const r = (k.length - 1) >> 1;
  for (let l = 0; l < lines; l++) {
    const base = horizontal ? l * w : l;
    for (let i = 0; i < len; i++) {
      let sum = 0;
      const lo = Math.max(-r, -i);
      const hi = Math.min(r, len - 1 - i);
      for (let j = lo; j <= hi; j++) sum += src[base + (i + j) * step] * k[j + r];
      dst[base + i * step] = sum;
    }
  }
}

/** Below this sigma a true Gaussian kernel is cheap, and boxes would be too coarse. */
const EXACT_SIGMA = 3;

function gaussKernel(sigma: number): Float32Array {
  const r = Math.max(1, Math.ceil(sigma * 3));
  const k = new Float32Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) sum += k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma));
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  return k;
}

function blurPlane(plane: Float32Array, tmp: Float32Array, w: number, h: number, sigma: number) {
  if (sigma < EXACT_SIGMA) {
    const k = gaussKernel(sigma);
    kernelPass(plane, tmp, w, h, k, true);
    kernelPass(tmp, plane, w, h, k, false);
    return;
  }
  for (const size of boxSizesForGauss(sigma)) {
    const r = (size - 1) >> 1;
    if (r <= 0) continue;
    boxPass(plane, tmp, w, h, r, true);
    boxPass(tmp, plane, w, h, r, false);
  }
}

/**
 * Gaussian blur of RGBA pixels (ImageData layout, straight alpha) in place, with transparent
 * surroundings — what canvas `filter: blur(sigma px)` does. Colours are blurred premultiplied, so
 * transparent pixels don't darken edges.
 */
export function gaussianBlurRGBA(data: Uint8ClampedArray, w: number, h: number, sigma: number): void {
  // Like the canvas filter, which rounds tiny blurs away.
  if (!(sigma >= 0.3) || w < 1 || h < 1 || data.length < w * h * 4) return;
  const n = w * h;
  const tmp = new Float32Array(n);
  const alpha = new Float32Array(n);
  const plane = new Float32Array(n);
  // Alpha is blurred too, even when opaque: the edges fade into the transparent surroundings.
  for (let i = 0; i < n; i++) alpha[i] = data[i * 4 + 3];
  blurPlane(alpha, tmp, w, h, sigma);
  for (let c = 0; c < 3; c++) {
    for (let i = 0; i < n; i++) plane[i] = (data[i * 4 + c] * data[i * 4 + 3]) / 255;
    blurPlane(plane, tmp, w, h, sigma);
    for (let i = 0; i < n; i++) {
      const a = alpha[i];
      data[i * 4 + c] = a > 0 ? Math.round(Math.min(255, (plane[i] * 255) / a)) : 0;
    }
  }
  for (let i = 0; i < n; i++) data[i * 4 + 3] = Math.round(alpha[i]);
}

/** Blur everything already drawn in `ctx` (device pixels) — the fallback for `filter: blur()`. */
export function blurContext(ctx: Ctx2D, sigma: number): void {
  const { width, height } = ctx.canvas;
  if (!(sigma > 0) || width < 1 || height < 1) return;
  const img = ctx.getImageData(0, 0, width, height);
  gaussianBlurRGBA(img.data, width, height, sigma);
  ctx.putImageData(img, 0, 0);
}

/** A scratch 2D canvas of `w`×`h` (OffscreenCanvas when there is one). */
export function scratchContext(w: number, h: number): Ctx2D {
  const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = c.getContext('2d', { willReadFrequently: true }) as Ctx2D | null;
  if (!ctx) throw new Error('Canvas is unavailable.');
  return ctx;
}

// ───────────────────────────── canvas letter spacing ─────────────────────────────

const spacingNative = new WeakMap<object, boolean>();

/**
 * Whether this kind of context applies `ctx.letterSpacing` (Chromium yes; WebKit has no such
 * property in the Safari 17/18 era). Probed once per context class by measuring.
 */
export function letterSpacingSupported(ctx: Ctx2D): boolean {
  const key = Object.getPrototypeOf(ctx) as object;
  let ok = spacingNative.get(key);
  if (ok === undefined) {
    ok = false;
    try {
      if ('letterSpacing' in ctx) {
        const c = ctx as Ctx2D & { letterSpacing: string };
        const prevFont = c.font;
        const prev = c.letterSpacing;
        c.font = '20px sans-serif';
        c.letterSpacing = '0px';
        const w0 = c.measureText('abc').width;
        c.letterSpacing = '10px';
        const w1 = c.measureText('abc').width;
        c.letterSpacing = prev;
        c.font = prevFont;
        ok = w1 - w0 > 15;
      }
    } catch {
      ok = false;
    }
    spacingNative.set(key, ok);
  }
  return ok;
}

/** Letter spacing the per-glyph fallback applies, per context (set by `setLetterSpacing`). */
const fallbackSpacing = new WeakMap<object, number>();

/** Set letter spacing (px): natively where the engine has it, else remembered for the fallback. */
export function setLetterSpacing(ctx: Ctx2D, px: number): void {
  if (letterSpacingSupported(ctx)) {
    (ctx as { letterSpacing?: string }).letterSpacing = `${px}px`;
    fallbackSpacing.delete(ctx);
  } else if (px) fallbackSpacing.set(ctx, px);
  else fallbackSpacing.delete(ctx);
}

let segmenter: { segment(s: string): Iterable<{ segment: string }> } | null | undefined;

/** The user-perceived characters of `text` (letter spacing goes after each). */
export function graphemes(text: string): string[] {
  if (segmenter === undefined) {
    const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment(s: string): Iterable<{ segment: string }> } }).Segmenter;
    segmenter = Seg ? new Seg(undefined, { granularity: 'grapheme' }) : null;
  }
  return segmenter ? Array.from(segmenter.segment(text), (s) => s.segment) : Array.from(text);
}

/**
 * Width of `text` with the context's letter spacing — like Chromium, the spacing follows every
 * character, the last one included.
 */
export function measureSpaced(ctx: Ctx2D, text: string): number {
  const ls = fallbackSpacing.get(ctx);
  const w = ctx.measureText(text).width;
  return ls ? w + ls * graphemes(text).length : w;
}

/**
 * x of each character of `text` drawn from 0 with spacing `ls`: the natural prefix width (kerning
 * kept) plus the spacing so far. Exported for tests with a fake measure.
 */
export function spacedOffsets(chars: string[], ls: number, measure: (s: string) => number): number[] {
  const out: number[] = [];
  let prefix = '';
  chars.forEach((ch, i) => {
    out.push((prefix ? measure(prefix) : 0) + ls * i);
    prefix += ch;
  });
  return out;
}

function drawSpaced(ctx: Ctx2D, text: string, x: number, y: number, stroke: boolean) {
  const ls = fallbackSpacing.get(ctx);
  const draw = (s: string, px: number) => (stroke ? ctx.strokeText(s, px, y) : ctx.fillText(s, px, y));
  if (!ls) return draw(text, x);
  const chars = graphemes(text);
  const align = ctx.textAlign;
  // Per-glyph drawing works from the left edge; convert other alignments to it.
  const total = measureSpaced(ctx, text);
  const left = align === 'center' ? x - total / 2 : align === 'right' || align === 'end' ? x - total : x;
  ctx.textAlign = 'left';
  const xs = spacedOffsets(chars, ls, (s) => ctx.measureText(s).width);
  chars.forEach((ch, i) => draw(ch, left + xs[i]));
  ctx.textAlign = align;
}

/** `fillText` with the context's letter spacing (per glyph where the engine lacks it). */
export function fillTextSpaced(ctx: Ctx2D, text: string, x: number, y: number): void {
  drawSpaced(ctx, text, x, y, false);
}

/** `strokeText` with the context's letter spacing (per glyph where the engine lacks it). */
export function strokeTextSpaced(ctx: Ctx2D, text: string, x: number, y: number): void {
  drawSpaced(ctx, text, x, y, true);
}

// ───────────────────────────── media elements ─────────────────────────────

/** Keep (or let go of) the pitch when the rate changes — `webkitPreservesPitch` in older WebKit. */
export function setPreservesPitch(el: HTMLMediaElement, keep: boolean): void {
  const m = el as HTMLMediaElement & { webkitPreservesPitch?: boolean };
  if ('preservesPitch' in m) m.preservesPitch = keep;
  if ('webkitPreservesPitch' in m) m.webkitPreservesPitch = keep;
}
