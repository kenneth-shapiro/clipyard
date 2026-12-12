/** WebKit fallbacks: the pixel blur that stands in for canvas `filter: blur()`, per-glyph letter spacing, pitch. */
import { describe, expect, it } from 'vitest';
import { boxSizesForGauss, gaussianBlurRGBA, graphemes, setPreservesPitch, spacedOffsets } from './canvasCompat';

/** Exact Gaussian (transparent outside) of one channel, premultiplied — the reference. */
function referenceBlur(alpha: number[], w: number, h: number, sigma: number): number[] {
  const r = Math.ceil(sigma * 4);
  const k: number[] = [];
  let sum = 0;
  for (let i = -r; i <= r; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    k.push(v);
    sum += v;
  }
  const kn = k.map((v) => v / sum);
  const tmp = new Array(w * h).fill(0);
  const out = new Array(w * h).fill(0);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let i = -r; i <= r; i++) if (x + i >= 0 && x + i < w) s += alpha[y * w + x + i] * kn[i + r];
      tmp[y * w + x] = s;
    }
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let i = -r; i <= r; i++) if (y + i >= 0 && y + i < h) s += tmp[(y + i) * w + x] * kn[i + r];
      out[y * w + x] = s;
    }
  return out;
}

function whiteSquare(w: number, h: number, x0: number, y0: number, size: number): Uint8ClampedArray {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = y0; y < y0 + size; y++)
    for (let x = x0; x < x0 + size; x++) {
      const i = (y * w + x) * 4;
      d[i] = d[i + 1] = d[i + 2] = d[i + 3] = 255;
    }
  return d;
}

describe('pixel Gaussian blur (canvas filter fallback)', () => {
  it('three boxes add up to the Gaussian variance', () => {
    // (Below 3 a true Gaussian kernel is used instead.)
    for (const sigma of [3, 6, 20, 90]) {
      const sizes = boxSizesForGauss(sigma);
      expect(sizes).toHaveLength(3);
      for (const s of sizes) expect(s % 2).toBe(1);
      const variance = sizes.reduce((a, s) => a + (s * s - 1) / 12, 0);
      expect(Math.abs(Math.sqrt(variance) - sigma) / sigma).toBeLessThan(0.08);
    }
  });

  it.each([1, 2, 4, 7])('matches a true Gaussian blur (sigma %s) of a feathered mask closely', (sigma) => {
    const w = 64;
    const h = 48;
    const d = whiteSquare(w, h, 20, 14, 20);
    const ref = referenceBlur(Array.from({ length: w * h }, (_, i) => d[i * 4 + 3]), w, h, sigma);
    gaussianBlurRGBA(d, w, h, sigma);
    let worst = 0;
    for (let i = 0; i < w * h; i++) worst = Math.max(worst, Math.abs(d[i * 4 + 3] - ref[i]));
    // Within ~3% of full scale everywhere.
    expect(worst).toBeLessThan(8);
    // Coverage spreads out but the total is kept (nothing reaches the border at this size).
    let total = 0;
    for (let i = 0; i < w * h; i++) total += d[i * 4 + 3];
    expect(Math.abs(total - 400 * 255) / (400 * 255)).toBeLessThan(0.01);
  });

  it('keeps colours (premultiplied): a white shape stays white as it fades, never grey', () => {
    const w = 40;
    const h = 40;
    const d = whiteSquare(w, h, 10, 10, 20);
    gaussianBlurRGBA(d, w, h, 3);
    for (let i = 0; i < w * h; i++) {
      if (d[i * 4 + 3] > 8) expect(d[i * 4]).toBeGreaterThanOrEqual(250);
    }
    // The centre stays solid; the edge is half covered; far away stays clear.
    const at = (x: number, y: number) => d[(y * w + x) * 4 + 3];
    expect(at(20, 20)).toBe(255);
    expect(Math.abs((at(9, 20) + at(10, 20)) / 2 - 128)).toBeLessThan(6);
    expect(at(0, 0)).toBe(0);
  });

  it('an opaque picture fades at the canvas edge like the canvas filter (transparent outside)', () => {
    const w = 30;
    const h = 30;
    const d = new Uint8ClampedArray(w * h * 4).fill(255);
    gaussianBlurRGBA(d, w, h, 2);
    expect(d[(15 * w + 15) * 4 + 3]).toBe(255);
    expect(d[(15 * w + 0) * 4 + 3]).toBeLessThan(160);
    expect(d[(15 * w + 0) * 4]).toBeGreaterThanOrEqual(254);
  });

  it('does nothing for a negligible blur', () => {
    const d = whiteSquare(8, 8, 2, 2, 3);
    const before = Array.from(d);
    gaussianBlurRGBA(d, 8, 8, 0);
    gaussianBlurRGBA(d, 8, 8, 0.2);
    expect(Array.from(d)).toEqual(before);
  });
});

describe('per-glyph letter spacing (canvas letterSpacing fallback)', () => {
  const mono = (s: string) => s.length * 10;

  it('puts each character after the natural prefix plus the spacing so far', () => {
    expect(spacedOffsets(['a', 'b', 'c'], 5, mono)).toEqual([0, 15, 30]);
    expect(spacedOffsets(['a', 'b', 'c'], -2, mono)).toEqual([0, 8, 16]);
    // Kerning is kept: the prefix is measured whole, not glyph by glyph.
    const kerned = (s: string) => (s === 'AV' ? 17 : s.length * 10);
    expect(spacedOffsets(['A', 'V', 'A'], 4, kerned)[2]).toBe(17 + 8);
  });

  it('spaces user-perceived characters (emoji sequences stay whole)', () => {
    expect(graphemes('abc')).toEqual(['a', 'b', 'c']);
    expect(graphemes('éx')).toHaveLength(2);
    expect(graphemes('👍🏽!')).toHaveLength(2);
  });
});

describe('pitch on WebKit', () => {
  it('sets the standard and the webkit-prefixed property, whichever exists', () => {
    const std = { preservesPitch: true } as unknown as HTMLMediaElement;
    setPreservesPitch(std, false);
    expect(std.preservesPitch).toBe(false);
    const old = { webkitPreservesPitch: true } as unknown as HTMLMediaElement & { webkitPreservesPitch: boolean };
    setPreservesPitch(old, false);
    expect(old.webkitPreservesPitch).toBe(false);
    expect('preservesPitch' in old).toBe(false);
  });
});
