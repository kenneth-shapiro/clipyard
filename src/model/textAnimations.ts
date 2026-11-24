/**
 * Text animations — CapCut's Text › Animation: an In animation as the text appears, an Out
 * animation as it goes, and a Loop that repeats in between. Clipyard's presets are its own.
 *
 * Movement presets are curves over normalised time (the clip animation format): `dx`/`dy` move by
 * multiples of the font size, so they look the same at any size; `scale` and `opacity` multiply;
 * `rotation` adds degrees. Reveal presets (typewriter, word by word) show part of the text.
 *
 * The preview draws text through `textMotionAt`/`revealAt`; the export turns the same curves into
 * keyframes (`textMotionTracks`), so both use the same maths.
 */
import { curveAt, mirror, type AnimCurve, type Pt } from './animations';
import type { Keyframe, KeyframeEase, TextAnimations, TextAnimSlot, Ticks } from './types';

export interface TextAnimPreset {
  id: string;
  slot: TextAnimSlot;
  name: string;
  curve: AnimCurve;
  /** Shows the text a letter or a word at a time (In: growing; Out: shrinking). */
  reveal?: 'char' | 'word';
  /** Default length (Loop: one cycle). */
  defaultSec: number;
}

const fade = (until: number): readonly Pt[] => [
  [0, 0],
  [until, 1],
];

type InDef = { id: string; name: string; outId: string; outName: string; curve: AnimCurve; reveal?: 'char' | 'word'; sec?: number };

const IN: InDef[] = [
  { id: 'tin-fade', name: 'Fade in', outId: 'tout-fade', outName: 'Fade out', curve: { opacity: fade(1) } },
  { id: 'tin-zoom', name: 'Zoom in', outId: 'tout-shrink', outName: 'Shrink', curve: { scale: [[0, 0.4, 'smooth'], [1, 1]], opacity: fade(0.5) } },
  { id: 'tin-settle', name: 'Zoom out', outId: 'tout-grow', outName: 'Grow', curve: { scale: [[0, 1.8, 'smooth'], [1, 1]], opacity: fade(0.5) } },
  { id: 'tin-pop', name: 'Pop', outId: 'tout-pop', outName: 'Pop out', curve: { scale: [[0, 0.1, 'smooth'], [0.6, 1.15, 'smooth'], [1, 1]], opacity: fade(0.25) } },
  { id: 'tin-left', name: 'Slide from left', outId: 'tout-left', outName: 'Slide to left', curve: { dx: [[0, -3, 'smooth'], [1, 0]], opacity: fade(0.6) } },
  { id: 'tin-right', name: 'Slide from right', outId: 'tout-right', outName: 'Slide to right', curve: { dx: [[0, 3, 'smooth'], [1, 0]], opacity: fade(0.6) } },
  { id: 'tin-up', name: 'Slide up', outId: 'tout-down', outName: 'Slide down', curve: { dy: [[0, 1.5, 'smooth'], [1, 0]], opacity: fade(0.6) } },
  { id: 'tin-down', name: 'Slide down', outId: 'tout-up', outName: 'Slide up', curve: { dy: [[0, -1.5, 'smooth'], [1, 0]], opacity: fade(0.6) } },
  { id: 'tin-rise', name: 'Rise', outId: 'tout-sink', outName: 'Sink', curve: { dy: [[0, 0.5, 'smooth'], [1, 0]], opacity: fade(0.7) } },
  {
    id: 'tin-drop',
    name: 'Drop',
    outId: 'tout-lift',
    outName: 'Lift off',
    curve: { dy: [[0, -2, 'smooth'], [0.55, 0.15, 'smooth'], [0.8, -0.06, 'smooth'], [1, 0]], opacity: fade(0.3) },
  },
  { id: 'tin-spin', name: 'Spin in', outId: 'tout-spin', outName: 'Spin out', curve: { rotation: [[0, -180, 'smooth'], [1, 0]], scale: [[0, 0.2, 'smooth'], [1, 1]], opacity: fade(0.3) } },
  {
    id: 'tin-swing',
    name: 'Swing in',
    outId: 'tout-swing',
    outName: 'Swing out',
    curve: { rotation: [[0, -25, 'smooth'], [0.55, 7, 'smooth'], [0.8, -3, 'smooth'], [1, 0]], opacity: fade(0.3) },
  },
  {
    id: 'tin-shake',
    name: 'Shake in',
    outId: 'tout-shake',
    outName: 'Shake out',
    curve: { dx: [[0, 0.4], [0.15, -0.35], [0.3, 0.28], [0.45, -0.2], [0.6, 0.12], [0.75, -0.05], [1, 0]], opacity: fade(0.2) },
  },
  { id: 'tin-type', name: 'Typewriter', outId: 'tout-type', outName: 'Erase', curve: {}, reveal: 'char', sec: 1 },
  { id: 'tin-words', name: 'Word by word', outId: 'tout-words', outName: 'Words away', curve: {}, reveal: 'word', sec: 1 },
];

const LOOP: TextAnimPreset[] = [
  { id: 'tloop-pulse', slot: 'loop', name: 'Pulse', defaultSec: 1, curve: { scale: [[0, 1, 'smooth'], [0.5, 1.1, 'smooth'], [1, 1]] } },
  { id: 'tloop-heartbeat', slot: 'loop', name: 'Heartbeat', defaultSec: 1, curve: { scale: [[0, 1, 'smooth'], [0.12, 1.14, 'smooth'], [0.24, 1, 'smooth'], [0.36, 1.1, 'smooth'], [0.5, 1]] } },
  { id: 'tloop-float', slot: 'loop', name: 'Float', defaultSec: 2, curve: { dy: [[0, 0, 'smooth'], [0.5, -0.25, 'smooth'], [1, 0]] } },
  { id: 'tloop-bounce', slot: 'loop', name: 'Bounce', defaultSec: 1, curve: { dy: [[0, 0, 'smooth'], [0.3, -0.45, 'smooth'], [0.6, 0, 'smooth'], [0.75, -0.12, 'smooth'], [0.9, 0]] } },
  { id: 'tloop-sway', slot: 'loop', name: 'Sway', defaultSec: 2, curve: { rotation: [[0, 0, 'smooth'], [0.25, 5, 'smooth'], [0.75, -5, 'smooth'], [1, 0]] } },
  { id: 'tloop-wobble', slot: 'loop', name: 'Wobble', defaultSec: 1, curve: { rotation: [[0, 0, 'smooth'], [0.2, 4, 'smooth'], [0.45, -4, 'smooth'], [0.7, 2, 'smooth'], [1, 0]] } },
  {
    id: 'tloop-shake',
    slot: 'loop',
    name: 'Shake',
    defaultSec: 0.6,
    curve: { dx: [[0, 0], [0.2, 0.1], [0.4, -0.08], [0.6, 0.06], [0.8, -0.1], [1, 0]], dy: [[0, 0], [0.2, -0.06], [0.4, 0.08], [0.6, -0.1], [0.8, 0.05], [1, 0]] },
  },
  { id: 'tloop-blink', slot: 'loop', name: 'Blink', defaultSec: 1, curve: { opacity: [[0, 1], [0.45, 1, 'smooth'], [0.55, 0.15, 'smooth'], [0.75, 1], [1, 1]] } },
  { id: 'tloop-spin', slot: 'loop', name: 'Spin', defaultSec: 2, curve: { rotation: [[0, 0], [1, 360]] } },
];

const mirrorCurve = (c: AnimCurve): AnimCurve => Object.fromEntries(Object.entries(c).map(([k, pts]) => [k, mirror(pts as readonly Pt[])])) as AnimCurve;

export const TEXT_ANIM_PRESETS: readonly TextAnimPreset[] = [
  ...IN.map((p) => ({ id: p.id, slot: 'in' as const, name: p.name, curve: p.curve, reveal: p.reveal, defaultSec: p.sec ?? 0.5 })),
  ...IN.map((p) => ({ id: p.outId, slot: 'out' as const, name: p.outName, curve: mirrorCurve(p.curve), reveal: p.reveal, defaultSec: p.sec ?? 0.5 })),
  ...LOOP,
];

const BY_ID = new Map(TEXT_ANIM_PRESETS.map((p) => [p.id, p]));
export const textAnimPreset = (id: string): TextAnimPreset | undefined => BY_ID.get(id);
export const textPresetsFor = (slot: TextAnimSlot): TextAnimPreset[] => TEXT_ANIM_PRESETS.filter((p) => p.slot === slot);

export const NO_TEXT_ANIMATIONS = (): TextAnimations => ({ in: null, out: null, loop: null });
export const hasTextAnimations = (a: TextAnimations): boolean => !!(a.in || a.out || a.loop);

export interface TextAnimWindow {
  slot: TextAnimSlot;
  preset: TextAnimPreset;
  start: Ticks;
  len: Ticks;
  /** Loop: one cycle's length; the loop runs from `start` for `len` frames. */
  cycle: Ticks;
}

/**
 * Where each animation plays in text lasting `dur` frames: In at the start, Out at the end (In and
 * Out shortened to fit together), the Loop in between.
 */
export function textAnimWindows(anim: TextAnimations, dur: Ticks): TextAnimWindow[] {
  const get = (slot: TextAnimSlot) => {
    const a = anim[slot];
    const p = a && textAnimPreset(a.kind);
    return a && p && p.slot === slot ? { a, p } : null;
  };
  const inA = get('in');
  const outA = get('out');
  const loopA = get('loop');
  let inLen = inA ? Math.max(1, inA.a.durationTicks) : 0;
  let outLen = outA ? Math.max(1, outA.a.durationTicks) : 0;
  if (inLen + outLen > dur) {
    const k = dur / (inLen + outLen);
    inLen = inA ? Math.max(1, Math.floor(inLen * k)) : 0;
    outLen = outA ? Math.max(0, Math.min(dur - inLen, Math.floor(outLen * k))) : 0;
  }
  const out: TextAnimWindow[] = [];
  if (inA && inLen > 0) out.push({ slot: 'in', preset: inA.p, start: 0, len: inLen, cycle: inLen });
  if (loopA && dur - inLen - outLen > 0) out.push({ slot: 'loop', preset: loopA.p, start: inLen, len: dur - inLen - outLen, cycle: Math.max(2, loopA.a.durationTicks) });
  if (outA && outLen > 0) out.push({ slot: 'out', preset: outA.p, start: dur - outLen, len: outLen, cycle: outLen });
  return out;
}

/** Movement at a moment: offsets in font sizes, factors, degrees. */
export interface TextMotion {
  dx: number;
  dy: number;
  scale: number;
  rotation: number;
  opacity: number;
}

export const STILL: TextMotion = { dx: 0, dy: 0, scale: 1, rotation: 0, opacity: 1 };

/** Normalised time of a window at frame `k` (loops wrap each cycle). */
function phase(w: TextAnimWindow, k: number): number | null {
  if (k < w.start || k >= w.start + w.len) return null;
  if (w.slot === 'loop') return ((k - w.start) % w.cycle) / w.cycle;
  return w.len <= 1 ? 1 : (k - w.start) / w.len;
}

/** Movement of the text at frame `k` (from its start), fractional frames allowed. */
export function textMotionAt(windows: TextAnimWindow[], k: number): TextMotion {
  const m = { ...STILL };
  for (const w of windows) {
    const u = phase(w, k);
    if (u === null) continue;
    const c = w.preset.curve;
    if (c.dx) m.dx += curveAt(c.dx, u);
    if (c.dy) m.dy += curveAt(c.dy, u);
    if (c.scale) m.scale *= curveAt(c.scale, u);
    if (c.rotation) m.rotation += curveAt(c.rotation, u);
    if (c.opacity) m.opacity *= curveAt(c.opacity, u);
  }
  return m;
}

/** How much of the text shows at frame `k`: null = all, else a count of letters or words. */
export function revealAt(windows: TextAnimWindow[], k: number, letters: number, words: number): { unit: 'char' | 'word'; count: number } | null {
  for (const w of windows) {
    if (!w.preset.reveal || w.slot === 'loop') continue;
    const u = phase(w, Math.floor(k));
    if (u === null) continue;
    const total = w.preset.reveal === 'char' ? letters : words;
    const shown = w.slot === 'in' ? Math.floor(u * total) + 1 : Math.ceil((1 - u) * total);
    return { unit: w.preset.reveal, count: Math.max(0, Math.min(total, shown)) };
  }
  return null;
}

type Prop = 'dx' | 'dy' | 'scale' | 'rotation' | 'opacity';
const PROPS: Prop[] = ['dx', 'dy', 'scale', 'rotation', 'opacity'];
/** Keyframes per property in the export (loops repeat their cycle's points). */
export const MAX_TEXT_KEYS = 600;

/**
 * The movement as keyframes per property (text frames from its start), for the export: the
 * points of each window's curve (each loop cycle repeated), with values from `textMotionAt`.
 * Properties that never move are left out. Null when the text doesn't move at all.
 */
export function textMotionTracks(windows: TextAnimWindow[]): Partial<Record<Prop, Keyframe[]>> | null {
  const out: Partial<Record<Prop, Keyframe[]>> = {};
  for (const prop of PROPS) {
    const parts = windows.filter((w) => w.preset.curve[prop]);
    if (!parts.length) continue;
    const marks = new Map<number, KeyframeEase>();
    for (const w of parts) {
      const pts = w.preset.curve[prop]!;
      const cycles = w.slot === 'loop' ? Math.ceil(w.len / w.cycle) : 1;
      for (let c = 0; c < cycles; c++) {
        const t0 = w.start + c * w.cycle;
        for (const [u, , ease] of pts) {
          const t = t0 + Math.round(u * w.cycle);
          if (t > w.start + w.len) break;
          if (!marks.has(t) || ease === 'smooth') marks.set(t, ease ?? 'linear');
        }
        // A loop's last frame before it wraps (a spin reaches 359°, not back to 0°).
        const last = t0 + w.cycle - 1;
        if (w.slot === 'loop' && last < w.start + w.len && !marks.has(last)) marks.set(last, 'linear');
      }
      // The animation's own edges, so neighbouring windows don't blend into each other.
      marks.set(w.start, marks.get(w.start) ?? 'linear');
      marks.set(w.start + w.len, marks.get(w.start + w.len) ?? 'linear');
      if (w.start + w.len - 1 > w.start) marks.set(w.start + w.len - 1, marks.get(w.start + w.len - 1) ?? 'linear');
    }
    const times = [...marks.keys()].sort((a, b) => a - b).slice(0, MAX_TEXT_KEYS);
    out[prop] = times.map((t) => {
      const v = textMotionAt(windows, t)[prop];
      return { t, v: prop === 'rotation' ? Math.round(v * 100) / 100 : Math.round(v * 1e6) / 1e6, ease: marks.get(t)! };
    });
  }
  return Object.keys(out).length ? out : null;
}

/** Sampled movement (0..1 time) for a preset's preview tile. */
export function textPreviewFrames(p: TextAnimPreset, steps = 24): TextMotion[] {
  const w: TextAnimWindow = { slot: p.slot, preset: p, start: 0, len: steps, cycle: steps };
  return Array.from({ length: steps + 1 }, (_, i) => textMotionAt([w], Math.min(i, steps - 0.0001)));
}
