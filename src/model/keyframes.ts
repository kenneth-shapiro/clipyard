/**
 * Keyframe curves. A property with keyframes takes the first keyframe's value before it, the last
 * one's after it, and between two keyframes moves from one value to the next — straight (`linear`)
 * or eased in and out (`smooth`, the same smoothstep the transitions use).
 *
 * `keyframeValue` is mirrored exactly by the FFmpeg expression the Rust side builds
 * (`filtergraph::kf_expr`): `if(lt(K,t0),v0,if(lt(K,t1),seg0,…,vn))`.
 */
import type { Keyframe, KeyframeEase, KeyframeProp, Keyframes } from './types';

export const KEYFRAME_PROPS: readonly KeyframeProp[] = ['x', 'y', 'scale', 'rotation', 'opacity', 'volume'];
export const MAX_KEYFRAMES = 60;
/** Keyframe times stay within ±this many frames of the clip start. */
export const MAX_KEYFRAME_OFFSET = 10_000_000;
/** Animated rotation may spin several turns (static rotation stays within ±180°). */
export const MAX_KEYFRAME_ROTATION = 3600;

export const emptyKeyframes = (): Keyframes => ({ x: [], y: [], scale: [], rotation: [], opacity: [], volume: [] });

export const easeCurve = (e: KeyframeEase, p: number): number => (e === 'smooth' ? p * p * (3 - 2 * p) : p);

/** Value of a (non-empty, sorted) keyframe list at clip frame `k` (fractional for sound). */
export function keyframeValue(track: readonly Keyframe[], k: number): number {
  const n = track.length;
  if (k < track[0].t) return track[0].v;
  for (let i = 0; i < n - 1; i++) {
    const a = track[i];
    const b = track[i + 1];
    if (k < b.t) return a.v + (b.v - a.v) * easeCurve(a.ease, (k - a.t) / (b.t - a.t));
  }
  return track[n - 1].v;
}

export const isAnimated = (kf: Keyframes, prop: KeyframeProp): boolean => kf[prop].length > 0;
export const hasAnyKeyframes = (kf: Keyframes): boolean => KEYFRAME_PROPS.some((p) => kf[p].length > 0);

/** Every keyframe time moved by `delta` frames (keeps the animation attached to the same content). */
export function shiftKeyframes(kf: Keyframes, delta: number): Keyframes {
  if (delta === 0 || !hasAnyKeyframes(kf)) return kf;
  const out = emptyKeyframes();
  for (const p of KEYFRAME_PROPS) out[p] = kf[p].map((k) => ({ ...k, t: k.t + delta }));
  return out;
}

/** Keyframe times scaled by `factor` (after a speed change), merging any that land on the same frame. */
export function scaleKeyframes(kf: Keyframes, factor: number): Keyframes {
  if (factor === 1 || !hasAnyKeyframes(kf)) return kf;
  const out = emptyKeyframes();
  for (const p of KEYFRAME_PROPS) {
    const list: Keyframe[] = [];
    for (const k of kf[p]) {
      const t = Math.round(k.t * factor);
      if (list.length && list[list.length - 1].t === t) list[list.length - 1] = { ...k, t };
      else list.push({ ...k, t });
    }
    out[p] = list;
  }
  return out;
}

/** Insert or replace the keyframe at `t`. */
export function upsertKeyframe(track: readonly Keyframe[], key: Keyframe): Keyframe[] {
  const list = track.filter((k) => k.t !== key.t);
  list.push(key);
  return list.sort((a, b) => a.t - b.t);
}

export function copyKeyframes(kf: Keyframes): Keyframes {
  const out = emptyKeyframes();
  for (const p of KEYFRAME_PROPS) out[p] = kf[p].map((k) => ({ ...k }));
  return out;
}

/** Smallest and largest value a curve reaches (both easings stay between neighbouring keyframes). */
export function keyframeRange(track: readonly Keyframe[]): { min: number; max: number } {
  let min = Infinity;
  let max = -Infinity;
  for (const k of track) {
    min = Math.min(min, k.v);
    max = Math.max(max, k.v);
  }
  return { min, max };
}
