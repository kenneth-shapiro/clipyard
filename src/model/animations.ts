/**
 * Preset clip animations — CapCut's Animation tab: an In animation at the clip start, an Out
 * animation at its end, or a Combo instead of both. Clipyard's presets are its own.
 *
 * Each preset is a short curve per property, over normalised time 0..1. They are merged into the
 * clip's keyframes when the composition is built (`animatedKeyframes`), so the preview and the export
 * draw them with the same keyframe maths (and FFmpeg expressions) as hand-made keyframes, and they
 * combine with any keyframes the clip already has.
 */
import { keyframeValue, MAX_KEYFRAMES } from './keyframes';
import type { AnimSlot, Clip, ClipAnimations, Keyframe, KeyframeEase, KeyframeProp, Keyframes, Ticks } from './types';

/** A curve point: normalised time, value, and the curve of the segment that starts here. */
export type Pt = readonly [u: number, v: number, ease?: KeyframeEase];

/** Offsets `dx`/`dy` are canvas fractions (added to the position); `scale`/`opacity` multiply. */
export interface AnimCurve {
  dx?: readonly Pt[];
  dy?: readonly Pt[];
  scale?: readonly Pt[];
  rotation?: readonly Pt[];
  opacity?: readonly Pt[];
}

export type AnimDirection = 'left' | 'right' | 'up' | 'down';

export interface AnimPreset {
  id: string;
  slot: AnimSlot;
  name: string;
  curve: AnimCurve;
  /**
   * `dx`/`dy` count in "just off the canvas" units towards this side (1 = the clip is fully off
   * canvas there), so slides work for any clip size and position.
   */
  off?: AnimDirection;
  /** Combos: the default length, `clip` for the whole clip. */
  defaultSec?: number | 'clip';
}

const fadeUp = (until: number): readonly Pt[] => [
  [0, 0],
  [until, 1],
];

/** In animations: each ends exactly at the clip's own placement. */
const IN: ReadonlyArray<Omit<AnimPreset, 'slot'> & { outId: string; outName: string }> = [
  { id: 'in-fade', name: 'Fade in', outId: 'out-fade', outName: 'Fade out', curve: { opacity: fadeUp(1) } },
  { id: 'in-zoom', name: 'Zoom in', outId: 'out-shrink', outName: 'Shrink', curve: { scale: [[0, 0.6, 'smooth'], [1, 1]], opacity: fadeUp(0.5) } },
  { id: 'in-settle', name: 'Zoom out', outId: 'out-grow', outName: 'Grow', curve: { scale: [[0, 1.6, 'smooth'], [1, 1]], opacity: fadeUp(0.4) } },
  ...(['left', 'right', 'up', 'down'] as const).map((d) => ({
    id: `in-slide-${d}`,
    name: `Slide from ${d === 'up' ? 'top' : d === 'down' ? 'bottom' : d}`,
    outId: `out-slide-${d}`,
    outName: `Slide to ${d === 'up' ? 'top' : d === 'down' ? 'bottom' : d}`,
    off: d,
    curve: { [d === 'left' || d === 'right' ? 'dx' : 'dy']: [[0, 1, 'smooth'], [0.7, 0.04, 'smooth'], [1, 0]] as readonly Pt[] },
  })),
  { id: 'in-rise', name: 'Rise', outId: 'out-sink', outName: 'Sink', curve: { dy: [[0, 0.12, 'smooth'], [1, 0]], opacity: fadeUp(0.6) } },
  {
    id: 'in-drop',
    name: 'Drop',
    outId: 'out-lift',
    outName: 'Lift off',
    curve: { dy: [[0, -0.25, 'smooth'], [0.55, 0.025, 'smooth'], [0.8, -0.01, 'smooth'], [1, 0]], opacity: fadeUp(0.3) },
  },
  { id: 'in-spin', name: 'Spin in', outId: 'out-spin', outName: 'Spin out', curve: { rotation: [[0, -180, 'smooth'], [1, 0]], scale: [[0, 0.2, 'smooth'], [1, 1]], opacity: fadeUp(0.3) } },
  { id: 'in-pop', name: 'Pop', outId: 'out-pop', outName: 'Pop out', curve: { scale: [[0, 0.05, 'smooth'], [0.6, 1.12, 'smooth'], [1, 1]], opacity: fadeUp(0.25) } },
  {
    id: 'in-swing',
    name: 'Swing in',
    outId: 'out-swing',
    outName: 'Swing out',
    curve: { rotation: [[0, -30, 'smooth'], [0.55, 8, 'smooth'], [0.8, -3, 'smooth'], [1, 0]], opacity: fadeUp(0.3) },
  },
  {
    id: 'in-shake',
    name: 'Shake in',
    outId: 'out-shake',
    outName: 'Shake out',
    curve: { dx: [[0, 0.06], [0.15, -0.05], [0.3, 0.04], [0.45, -0.03], [0.6, 0.02], [0.75, -0.01], [1, 0]], opacity: fadeUp(0.2) },
  },
];

/** The same curve played backwards (an Out animation from an In one). */
export function mirror(pts: readonly Pt[]): Pt[] {
  const n = pts.length - 1;
  return pts.map((_, j) => [1 - pts[n - j][0], pts[n - j][1], j < n ? pts[n - j - 1][2] : undefined] as Pt);
}

const mirrorCurve = (c: AnimCurve): AnimCurve => Object.fromEntries(Object.entries(c).map(([k, pts]) => [k, mirror(pts as readonly Pt[])])) as AnimCurve;

const COMBO: AnimPreset[] = [
  { id: 'combo-zoom-in', slot: 'combo', name: 'Slow zoom in', defaultSec: 'clip', curve: { scale: [[0, 1], [1, 1.15]] } },
  { id: 'combo-zoom-out', slot: 'combo', name: 'Slow zoom out', defaultSec: 'clip', curve: { scale: [[0, 1.15], [1, 1]] } },
  { id: 'combo-pan-left', slot: 'combo', name: 'Pan left', defaultSec: 'clip', curve: { scale: [[0, 1.12], [1, 1.12]], dx: [[0, 0.05], [1, -0.05]] } },
  { id: 'combo-pan-right', slot: 'combo', name: 'Pan right', defaultSec: 'clip', curve: { scale: [[0, 1.12], [1, 1.12]], dx: [[0, -0.05], [1, 0.05]] } },
  { id: 'combo-sway', slot: 'combo', name: 'Sway', defaultSec: 2, curve: { rotation: [[0, 0, 'smooth'], [0.25, 6, 'smooth'], [0.75, -6, 'smooth'], [1, 0]] } },
  {
    id: 'combo-pulse',
    slot: 'combo',
    name: 'Pulse',
    defaultSec: 2,
    curve: { scale: [[0, 1, 'smooth'], [0.25, 1.08, 'smooth'], [0.5, 1, 'smooth'], [0.75, 1.08, 'smooth'], [1, 1]] },
  },
  {
    id: 'combo-bounce',
    slot: 'combo',
    name: 'Bounce',
    defaultSec: 2,
    curve: { dy: [[0, 0, 'smooth'], [0.2, -0.06, 'smooth'], [0.4, 0, 'smooth'], [0.6, -0.035, 'smooth'], [0.8, 0, 'smooth'], [0.9, -0.012, 'smooth'], [1, 0]] },
  },
  {
    id: 'combo-wobble',
    slot: 'combo',
    name: 'Wobble',
    defaultSec: 2,
    curve: { rotation: [[0, 0, 'smooth'], [0.15, 4, 'smooth'], [0.35, -4, 'smooth'], [0.55, 3, 'smooth'], [0.75, -2, 'smooth'], [1, 0]] },
  },
  {
    id: 'combo-shake',
    slot: 'combo',
    name: 'Shake',
    defaultSec: 1,
    curve: {
      scale: [[0, 1.05], [1, 1.05]],
      dx: [[0, 0], [0.1, 0.012], [0.2, -0.01], [0.3, 0.008], [0.4, -0.012], [0.5, 0.01], [0.6, -0.008], [0.7, 0.012], [0.8, -0.01], [0.9, 0.006], [1, 0]],
      dy: [[0, 0], [0.1, -0.008], [0.2, 0.01], [0.3, -0.012], [0.4, 0.006], [0.5, -0.01], [0.6, 0.012], [0.7, -0.006], [0.8, 0.01], [0.9, -0.008], [1, 0]],
    },
  },
  { id: 'combo-spin', slot: 'combo', name: 'Spin', defaultSec: 2, curve: { rotation: [[0, 0], [1, 360]] } },
];

export const ANIM_PRESETS: readonly AnimPreset[] = [
  ...IN.map(({ outId: _o, outName: _n, ...p }) => ({ ...p, slot: 'in' as const })),
  ...IN.map((p) => ({ id: p.outId, slot: 'out' as const, name: p.outName, off: p.off, curve: mirrorCurve(p.curve) })),
  ...COMBO,
];

const BY_ID = new Map(ANIM_PRESETS.map((p) => [p.id, p]));
export const animPreset = (id: string): AnimPreset | undefined => BY_ID.get(id);
export const presetsFor = (slot: AnimSlot): AnimPreset[] => ANIM_PRESETS.filter((p) => p.slot === slot);

export const NO_ANIMATIONS = (): ClipAnimations => ({ in: null, out: null, combo: null });
export const hasAnimations = (a: ClipAnimations): boolean => !!(a.in || a.out || a.combo);

/** Default In/Out length, like CapCut's. */
export const DEFAULT_ANIM_SEC = 0.5;

/** Value of a curve at normalised time `u` (held before the first point and after the last). */
export function curveAt(pts: readonly Pt[], u: number): number {
  if (u <= pts[0][0]) return pts[0][1];
  for (let i = 0; i < pts.length - 1; i++) {
    const [u0, v0, e] = pts[i];
    const [u1, v1] = pts[i + 1];
    if (u < u1) {
      const p = (u - u0) / (u1 - u0);
      return v0 + (v1 - v0) * (e === 'smooth' ? p * p * (3 - 2 * p) : p);
    }
  }
  return pts[pts.length - 1][1];
}

/** Where each animation plays within a clip of `dur` frames (lengths clamped to the clip). */
export function animWindows(anim: ClipAnimations, dur: Ticks): Array<{ slot: AnimSlot; preset: AnimPreset; start: Ticks; len: Ticks }> {
  const out: Array<{ slot: AnimSlot; preset: AnimPreset; start: Ticks; len: Ticks }> = [];
  for (const slot of ['combo', 'in', 'out'] as const) {
    const a = anim[slot];
    const preset = a && animPreset(a.kind);
    if (!a || !preset || preset.slot !== slot) continue;
    const len = Math.max(1, Math.min(a.durationTicks, dur));
    out.push({ slot, preset, start: slot === 'out' ? dur - len : 0, len });
  }
  return out;
}

const PROP: Record<keyof AnimCurve, Exclude<KeyframeProp, 'volume'>> = { dx: 'x', dy: 'y', scale: 'scale', rotation: 'rotation', opacity: 'opacity' };
const MULTIPLY = new Set<KeyframeProp>(['scale', 'opacity']);
/** Limits for merged values (the export plan accepts positions well off the canvas). */
const LIMIT: Record<Exclude<KeyframeProp, 'volume'>, [number, number]> = { x: [-10, 11], y: [-10, 11], scale: [0.05, 10], rotation: [-3600, 3600], opacity: [0, 1] };

export interface AnimGeometry {
  /** The clip's box on the canvas, as fractions of the canvas (for slides off the edge). */
  boxW: number;
  boxH: number;
}

/**
 * The clip's keyframes with its preset animations merged in (clip frames from its start). Each
 * animated property gets keyframes at the presets' curve points (and its own keyframes, if any):
 * offsets add to the position and rotation, factors multiply scale and opacity. Properties the
 * presets don't touch keep their keyframes unchanged.
 */
export function animatedKeyframes(c: Clip, dur: Ticks, g: AnimGeometry): Keyframes {
  const windows = animWindows(c.anim, dur);
  if (!windows.length) return c.keyframes;
  const out: Keyframes = { ...c.keyframes };
  const base: Record<Exclude<KeyframeProp, 'volume'>, number> = {
    x: c.transform.x,
    y: c.transform.y,
    scale: c.transform.scale,
    rotation: c.transform.rotation,
    opacity: c.opacity,
  };
  // "Off the canvas" distances for slides, from the clip's static placement.
  const offBy: Record<AnimDirection, number> = {
    left: -(base.x + g.boxW / 2) - 0.01,
    right: 1 - base.x + g.boxW / 2 + 0.01,
    up: -(base.y + g.boxH / 2) - 0.01,
    down: 1 - base.y + g.boxH / 2 + 0.01,
  };
  for (const key of Object.keys(PROP) as Array<keyof AnimCurve>) {
    const prop = PROP[key];
    const parts = windows
      .filter((w) => w.preset.curve[key])
      .map((w) => {
        const scaleBy = (key === 'dx' || key === 'dy') && w.preset.off ? offBy[w.preset.off] : 1;
        const pts = w.preset.curve[key]!;
        return { ...w, pts, scaleBy, times: pts.map(([u]) => w.start + Math.round(u * w.len)) };
      });
    if (!parts.length) continue;
    const own = c.keyframes[prop];
    const times = [...new Set([...parts.flatMap((p) => p.times), ...own.map((k) => k.t)])].sort((a, b) => a - b);
    const valueAt = (t: number): number => {
      let v = own.length ? keyframeValue(own, t) : base[prop];
      for (const p of parts) {
        const f = curveAt(p.pts, (t - p.start) / p.len) * p.scaleBy;
        v = MULTIPLY.has(prop) ? v * f : v + f;
      }
      const [lo, hi] = LIMIT[prop];
      const c2 = Math.min(hi, Math.max(lo, v));
      return prop === 'rotation' ? Math.round(c2 * 100) / 100 : Math.round(c2 * 1e6) / 1e6;
    };
    const easeAt = (t: number, next: number | undefined): KeyframeEase => {
      for (const p of parts) {
        const i = p.times.indexOf(t);
        if (i >= 0 && i < p.pts.length - 1 && p.times[i + 1] === next) return p.pts[i][2] ?? 'linear';
      }
      return own.find((k) => k.t === t)?.ease ?? 'linear';
    };
    const list: Keyframe[] = times.map((t, i) => ({ t, v: valueAt(t), ease: easeAt(t, times[i + 1]) }));
    // Too many points to merge with the clip's own curve: keep the clip's keyframes for this property.
    if (list.length <= MAX_KEYFRAMES) out[prop] = list;
  }
  return out;
}

/** Sampled values (0..1 time) for drawing a preset's preview with CSS transforms. */
export function previewFrames(p: AnimPreset, steps = 24): Array<{ u: number; dx: number; dy: number; scale: number; rotation: number; opacity: number }> {
  const sign = p.off === 'left' || p.off === 'up' ? -1 : 1;
  const at = (k: keyof AnimCurve, u: number, dflt: number) => (p.curve[k] ? curveAt(p.curve[k]!, u) : dflt);
  return Array.from({ length: steps + 1 }, (_, i) => {
    const u = i / steps;
    const off = (k: 'dx' | 'dy') => (p.off ? sign * at(k, u, 0) * 1.05 : at(k, u, 0));
    return { u, dx: off('dx'), dy: off('dy'), scale: at('scale', u, 1), rotation: at('rotation', u, 0), opacity: at('opacity', u, 1) };
  });
}
