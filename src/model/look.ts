/**
 * Colour, keying and vignette maths shared by the preview (WebGL shader uniforms) and the export
 * plan (FFmpeg filter arguments). Every step is something an 8-bit FFmpeg filter does exactly:
 *
 *  1. chroma key — `chromakey` on BT.601 limited-range YUV computed from the RGB picture (alpha from
 *     the U/V distance to the key); only the alpha is merged back, so colours are untouched;
 *  2. sharpen / clarity — `unsharp` on the luma (picture + amount × (picture − box blur)), small and
 *     large radius;
 *  3. spill removal — `despill` (green or blue);
 *  4. LUT — `lut3d` with trilinear interpolation, blended by intensity (baked into the LUT);
 *  5. white balance — `colorchannelmixer` with per-channel gains;
 *  6. saturation — `colorchannelmixer` with a Rec.709-luma saturation matrix;
 *  7. exposure / contrast / highlights / shadows / whites / blacks / brilliance / fade — one
 *     per-channel curve (`lutrgb`);
 *  8. vignette — multiply by cos(a·d/dmax)⁴ to darken (FFmpeg's `vignette` formula), or screen with
 *     1 − cos⁴ to lighten, applied with `blend` because the `vignette` filter drops transparency.
 */
import type { ChromaKey, ClipFilter, ColorAdjust } from './types';

export const NEUTRAL_ADJUST: ColorAdjust = {
  temperature: 0,
  tint: 0,
  saturation: 0,
  exposure: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  whites: 0,
  blacks: 0,
  brilliance: 0,
  sharpen: 0,
  clarity: 0,
  fade: 0,
  vignette: 0,
};

export const ADJUST_KEYS = Object.keys(NEUTRAL_ADJUST) as (keyof ColorAdjust)[];

/** The Adjust tab's groups, in CapCut's order. */
export const ADJUST_GROUPS: ReadonlyArray<{ title: string; keys: (keyof ColorAdjust)[] }> = [
  { title: 'Colour', keys: ['temperature', 'tint', 'saturation'] },
  { title: 'Lightness', keys: ['exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks', 'brilliance'] },
  { title: 'Effects', keys: ['sharpen', 'clarity', 'fade', 'vignette'] },
];

/** Allowed range of each adjustment. */
export const adjustRange = (k: keyof ColorAdjust): [number, number] => (k === 'sharpen' || k === 'clarity' || k === 'fade' ? [0, 1] : [-1, 1]);

const EPS = 1e-6;
export const isNeutralAdjust = (a: ColorAdjust): boolean => ADJUST_KEYS.every((k) => Math.abs(a[k]) < EPS);

// ───────────────────────────── built-in filters ─────────────────────────────

export interface FilterPreset {
  id: string;
  name: string;
  /** Adjustments at 100% intensity (added to the clip's own adjustments). */
  adjust: Partial<ColorAdjust>;
}

/** Clipyard's own looks, made only of the adjustments above (so preview and export match exactly). */
export const FILTERS: readonly FilterPreset[] = [
  { id: 'golden', name: 'Golden Hour', adjust: { temperature: 0.45, tint: 0.05, saturation: 0.15, contrast: 0.1, fade: 0.05 } },
  { id: 'blue-hour', name: 'Blue Hour', adjust: { temperature: -0.45, saturation: -0.05, contrast: 0.1, shadows: 0.1 } },
  { id: 'punch', name: 'Punch', adjust: { saturation: 0.45, contrast: 0.25, clarity: 0.3 } },
  { id: 'crisp', name: 'Crisp', adjust: { sharpen: 0.45, clarity: 0.35, contrast: 0.15, whites: 0.1 } },
  { id: 'silver', name: 'Silver', adjust: { saturation: -1, contrast: 0.15, brilliance: 0.1 } },
  { id: 'noir', name: 'Noir', adjust: { saturation: -1, contrast: 0.6, blacks: -0.3, vignette: 0.45 } },
  { id: 'faded', name: 'Faded Film', adjust: { fade: 0.5, saturation: -0.25, contrast: -0.15, temperature: 0.1 } },
  { id: 'matte', name: 'Matte', adjust: { fade: 0.35, contrast: -0.1, shadows: 0.2 } },
  { id: 'lagoon', name: 'Lagoon', adjust: { temperature: -0.25, tint: -0.15, saturation: 0.2, highlights: -0.1 } },
  { id: 'rose', name: 'Rosé', adjust: { tint: 0.3, temperature: 0.15, saturation: 0.1, fade: 0.15 } },
  { id: 'dusk', name: 'Dusk', adjust: { temperature: 0.3, tint: 0.2, exposure: -0.15, contrast: 0.2, vignette: 0.35 } },
  { id: 'glow', name: 'Soft Glow', adjust: { highlights: 0.25, contrast: -0.2, brilliance: 0.3, vignette: -0.25 } },
  { id: 'retro', name: 'Retro', adjust: { temperature: 0.3, saturation: -0.35, fade: 0.3, vignette: 0.35 } },
  { id: 'bright', name: 'Bright & Airy', adjust: { exposure: 0.2, shadows: 0.25, saturation: -0.1, temperature: 0.1, blacks: 0.15 } },
];

export const filterById = (id: string): FilterPreset | undefined => FILTERS.find((f) => f.id === id);

/** The clip's adjustments with its filter added on top (each value clamped to its range). */
export function effectiveAdjust(color: ColorAdjust, filter: ClipFilter | null): ColorAdjust {
  const preset = filter ? filterById(filter.id) : undefined;
  if (!preset || filter!.intensity <= 0) return color;
  const out = { ...color };
  for (const k of ADJUST_KEYS) {
    const add = preset.adjust[k];
    if (add === undefined) continue;
    const [lo, hi] = adjustRange(k);
    out[k] = Math.min(hi, Math.max(lo, Math.round((color[k] + add * filter!.intensity) * 1e6) / 1e6));
  }
  return out;
}

// ───────────────────────────── colour steps ─────────────────────────────

/** Rec.709 luma weights (used by the saturation matrix). */
export const LUMA = [0.2126, 0.7152, 0.0722] as const;

/** White-balance gains [r, g, b], or null when neutral. */
export function wbGains(a: ColorAdjust): [number, number, number] | null {
  if (Math.abs(a.temperature) < EPS && Math.abs(a.tint) < EPS) return null;
  return [1 + 0.2 * a.temperature, 1 - 0.2 * a.tint, 1 - 0.2 * a.temperature];
}

/** Saturation factor (0..2), or null when unchanged. */
export const saturationFactor = (a: ColorAdjust): number | null => (Math.abs(a.saturation) < EPS ? null : 1 + a.saturation);

/** Row-major 3×3 saturation matrix for factor `s` (rows: r, g, b outputs). */
export function saturationMatrix(s: number): number[] {
  const m: number[] = [];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) m.push((1 - s) * LUMA[j] + (i === j ? s : 0));
  return m;
}

export interface CurveParams {
  /** Exposure gain (2^exposure). */
  gain: number;
  /** Contrast factor around mid-grey (2^contrast). */
  contrast: number;
  /** Lift (+) or pull (−) of the bright half. */
  highlights: number;
  /** Lift (+) or pull (−) of the dark half. */
  shadows: number;
  /** Lift (+) or pull (−) of the brightest quarter. */
  whites: number;
  /** Lift (+) or pull (−) of the darkest quarter. */
  blacks: number;
  /** Mid-tone lift (+) or pull (−). */
  brilliance: number;
  /** Raised black point / lowered white point (0..1). */
  fade: number;
}

export function curveParams(a: ColorAdjust): CurveParams | null {
  if ([a.exposure, a.contrast, a.highlights, a.shadows, a.whites, a.blacks, a.brilliance, a.fade].every((v) => Math.abs(v) < EPS)) return null;
  return {
    gain: 2 ** a.exposure,
    contrast: 2 ** a.contrast,
    highlights: 0.25 * a.highlights,
    shadows: 0.25 * a.shadows,
    whites: 0.2 * a.whites,
    blacks: 0.2 * a.blacks,
    brilliance: 0.15 * a.brilliance,
    fade: a.fade,
  };
}

const sstep = (e0: number, e1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/** The curve for one channel value 0..1 (FFmpeg: the `lutrgb` expression built from the same numbers). */
export function curveValue(p: CurveParams, v: number): number {
  let x = v * p.gain;
  x = (x - 0.5) * p.contrast + 0.5;
  x += p.highlights * sstep(0.5, 1, x);
  x += p.shadows * (1 - sstep(0, 0.5, x));
  x += p.whites * sstep(0.75, 1, x);
  x += p.blacks * (1 - sstep(0, 0.25, x));
  const y = Math.min(1, Math.max(0, x));
  x += p.brilliance * 4 * y * (1 - y);
  x = x * (1 - 0.25 * p.fade) + 0.12 * p.fade;
  return Math.min(1, Math.max(0, x));
}

/** Signed vignette lens angle (radians): + darkens the edges, − lightens them, 0 = off. */
export const vignetteAngle = (a: ColorAdjust): number => (Math.abs(a.vignette) < EPS ? 0 : 1.1 * Math.max(-1, Math.min(1, a.vignette)));

/** Vignette factor at a pixel (FFmpeg `vignette`: cos(angle · distance / max distance)⁴). */
export function vignetteFactor(angle: number, x: number, y: number, w: number, h: number): number {
  const d = Math.hypot(x - w / 2, y - h / 2) / Math.hypot(w / 2, h / 2);
  return Math.cos(Math.abs(angle) * d) ** 4;
}

/** `unsharp` amounts (luma) for sharpen (5×5) and clarity (13×13); 0 = off. */
export const sharpenAmount = (a: ColorAdjust): number => Math.round(1.5 * a.sharpen * 1e4) / 1e4;
export const clarityAmount = (a: ColorAdjust): number => Math.round(0.8 * a.clarity * 1e4) / 1e4;
export const SHARPEN_SIZE = 5;
export const CLARITY_SIZE = 13;

// ───────────────────────────── chroma key ─────────────────────────────

export const DEFAULT_KEY_COLOR = '#00b140';

/** FFmpeg `chromakey` similarity/blend for a key's strength and softness. */
export function keyParams(k: Pick<ChromaKey, 'strength' | 'softness'>): { similarity: number; blend: number } {
  return { similarity: 0.02 + 0.38 * Math.min(1, Math.max(0, k.strength)), blend: 0.25 * Math.min(1, Math.max(0, k.softness)) };
}

export const hexToRgb = (hex: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];

/** BT.601 limited-range Y, U, V (0..255, unrounded) of an 8-bit RGB colour — what the key compares. */
export function rgbToYuv601(r: number, g: number, b: number): [number, number, number] {
  const [R, G, B] = [r / 255, g / 255, b / 255];
  const y = 0.299 * R + 0.587 * G + 0.114 * B;
  return [16 + 219 * y, 128 + (224 * (B - y)) / 1.772, 128 + (224 * (R - y)) / 1.402];
}

/** The key colour as FFmpeg receives it (`chromakey=color=0xYYUUVV:yuv=1`): rounded, clamped. */
export function keyYuv(hex: string): [number, number, number] {
  return rgbToYuv601(...hexToRgb(hex)).map((v) => Math.min(255, Math.max(0, Math.round(v)))) as [number, number, number];
}

/** Which spill a key colour causes (`despill` handles green and blue), or null for other colours. */
export function spillType(hex: string): 'green' | 'blue' | null {
  const [r, g, b] = hexToRgb(hex);
  if (g >= r && g >= b && g > 0) return 'green';
  if (b > r && b > g) return 'blue';
  return null;
}
