/**
 * Small preview pictures for the Filters panel: a fixed sample scene with a look applied using the
 * same colour maths as the preview shader and the export (white balance, saturation, curve and
 * vignette; sharpening is too subtle to show at this size), plus a LUT when one is loaded.
 * Results are cached by look.
 */
import { curveParams, curveValue, effectiveAdjust, NEUTRAL_ADJUST, saturationFactor, saturationMatrix, vignetteAngle, vignetteFactor, wbGains } from '../model/look';
import type { ClipFilter, ColorAdjust } from '../model/types';
import type { LutTable } from '../render/effectsGL';

export const THUMB_W = 96;
export const THUMB_H = 64;

let scene: ImageData | null = null;
const cache = new Map<string, string>();

/** An original sample picture: sky, sun, hills, water and a figure, with skin-like and saturated tones. */
function sampleScene(): ImageData | null {
  if (scene) return scene;
  const c = document.createElement('canvas');
  c.width = THUMB_W;
  c.height = THUMB_H;
  const g = c.getContext('2d');
  if (!g) return null;
  const sky = g.createLinearGradient(0, 0, 0, THUMB_H * 0.62);
  sky.addColorStop(0, '#3f78c9');
  sky.addColorStop(0.7, '#9cc6ea');
  sky.addColorStop(1, '#f3d9a8');
  g.fillStyle = sky;
  g.fillRect(0, 0, THUMB_W, THUMB_H);
  g.fillStyle = '#ffe9a6';
  g.beginPath();
  g.arc(THUMB_W * 0.72, THUMB_H * 0.36, 7, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#5c7d4b';
  g.beginPath();
  g.moveTo(0, THUMB_H * 0.55);
  g.quadraticCurveTo(THUMB_W * 0.3, THUMB_H * 0.35, THUMB_W * 0.6, THUMB_H * 0.6);
  g.lineTo(THUMB_W, THUMB_H * 0.5);
  g.lineTo(THUMB_W, THUMB_H);
  g.lineTo(0, THUMB_H);
  g.fill();
  const water = g.createLinearGradient(0, THUMB_H * 0.68, 0, THUMB_H);
  water.addColorStop(0, '#2f6f8f');
  water.addColorStop(1, '#173b52');
  g.fillStyle = water;
  g.fillRect(0, THUMB_H * 0.7, THUMB_W, THUMB_H * 0.3);
  // A figure: warm skin tone, red top, dark hair.
  g.fillStyle = '#c8322f';
  g.fillRect(THUMB_W * 0.24, THUMB_H * 0.5, 12, 18);
  g.fillStyle = '#e2b48f';
  g.beginPath();
  g.arc(THUMB_W * 0.24 + 6, THUMB_H * 0.42, 5, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#2a1d16';
  g.fillRect(THUMB_W * 0.24 + 1, THUMB_H * 0.42 - 6, 10, 3);
  scene = g.getImageData(0, 0, THUMB_W, THUMB_H);
  return scene;
}

/** Trilinear lookup in a .cube table (red fastest), 0..255 in and out. */
function lutSample(t: LutTable, r: number, g: number, b: number): [number, number, number] {
  const n = t.size;
  const f = (v: number) => (v / 255) * (n - 1);
  const [x, y, z] = [f(r), f(g), f(b)];
  const [x0, y0, z0] = [Math.floor(x), Math.floor(y), Math.floor(z)];
  const [x1, y1, z1] = [Math.min(n - 1, x0 + 1), Math.min(n - 1, y0 + 1), Math.min(n - 1, z0 + 1)];
  const [dx, dy, dz] = [x - x0, y - y0, z - z0];
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const v = (i: number, j: number, k: number) => t.data[((k * n + j) * n + i) * 3 + c];
    const c00 = v(x0, y0, z0) * (1 - dx) + v(x1, y0, z0) * dx;
    const c10 = v(x0, y1, z0) * (1 - dx) + v(x1, y1, z0) * dx;
    const c01 = v(x0, y0, z1) * (1 - dx) + v(x1, y0, z1) * dx;
    const c11 = v(x0, y1, z1) * (1 - dx) + v(x1, y1, z1) * dx;
    out[c] = ((c00 * (1 - dy) + c10 * dy) * (1 - dz) + (c01 * (1 - dy) + c11 * dy) * dz) * 255;
  }
  return out;
}

/**
 * A data URL of the sample scene with `color` + `filter` (and a loaded LUT, keyed by its path)
 * applied; '' when canvases aren't available.
 */
export function lookThumb(color: ColorAdjust = NEUTRAL_ADJUST, filter: ClipFilter | null = null, lut: { path: string; table: LutTable } | null = null): string {
  const key = JSON.stringify([color, filter, lut?.path ?? null]);
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const src = sampleScene();
  if (!src) return '';
  const a = effectiveAdjust(color, filter);
  const wb = wbGains(a);
  const sf = saturationFactor(a);
  const m = sf === null ? null : saturationMatrix(sf);
  const cp = curveParams(a);
  const curve = cp ? Array.from({ length: 256 }, (_, i) => Math.round(curveValue(cp, i / 255) * 255)) : null;
  const angle = vignetteAngle(a);
  const out = new ImageData(THUMB_W, THUMB_H);
  const q = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  for (let y = 0; y < THUMB_H; y++) {
    for (let x = 0; x < THUMB_W; x++) {
      const i = (y * THUMB_W + x) * 4;
      let r = src.data[i];
      let gg = src.data[i + 1];
      let b = src.data[i + 2];
      if (lut) [r, gg, b] = lutSample(lut.table, r, gg, b).map(q) as [number, number, number];
      if (wb) {
        r = q(r * wb[0]);
        gg = q(gg * wb[1]);
        b = q(b * wb[2]);
      }
      if (m) {
        const [r0, g0, b0] = [r, gg, b];
        r = q(m[0] * r0 + m[1] * g0 + m[2] * b0);
        gg = q(m[3] * r0 + m[4] * g0 + m[5] * b0);
        b = q(m[6] * r0 + m[7] * g0 + m[8] * b0);
      }
      if (curve) {
        r = curve[r];
        gg = curve[gg];
        b = curve[b];
      }
      if (angle !== 0) {
        const f = vignetteFactor(angle, x + 0.5, y + 0.5, THUMB_W, THUMB_H);
        if (angle > 0) {
          r = q(r * f);
          gg = q(gg * f);
          b = q(b * f);
        } else {
          r = q(255 - (255 - r) * f);
          gg = q(255 - (255 - gg) * f);
          b = q(255 - (255 - b) * f);
        }
      }
      out.data[i] = r;
      out.data[i + 1] = gg;
      out.data[i + 2] = b;
      out.data[i + 3] = 255;
    }
  }
  const c = document.createElement('canvas');
  c.width = THUMB_W;
  c.height = THUMB_H;
  const g = c.getContext('2d');
  if (!g) return '';
  g.putImageData(out, 0, 0);
  const url = c.toDataURL('image/png');
  if (cache.size > 200) cache.clear();
  cache.set(key, url);
  return url;
}
