/**
 * The composition is the single description of "what the viewer sees and hears at each frame".
 * The canvas preview draws it directly, and the export plan is compiled from it — so preview and
 * export share every timing, crop, placement, opacity, motion and gain decision made here.
 *
 * The per-frame helpers at the bottom (alpha, motion, wipe edge, gain) are written to produce the
 * same numbers as the FFmpeg filters the Rust side builds from the plan (`fade`, `overlay`
 * expressions, `crop` expressions, `afade`), including FFmpeg's integer rounding.
 */
import { clipDuration, clipEnd, MAX_GAIN, trackClips } from './ops';
import type { Asset, Clip, DenoiseLevel, ProjectDoc, TextAlign, Ticks, TransitionDirection, TransitionKind } from './types';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LayerTransition {
  kind: TransitionKind;
  direction: TransitionDirection;
  durationTicks: Ticks;
}

export interface VideoLayer {
  clipId: string;
  /** Empty for solid colour layers. */
  assetId: string;
  trackId: string;
  /** `solid`: a full-canvas colour (the dip of a dip-to-black/white transition). */
  kind: 'video' | 'image' | 'solid';
  startTicks: Ticks;
  endTicks: Ticks;
  /** Media time (seconds) shown at the layer start — in the reversed copy when `reversed`. */
  srcStartSec: number;
  /** Media seconds per timeline second (the clip speed); 0 for a freeze frame. */
  rate: number;
  reversed: boolean;
  /** Crop rectangle in SOURCE pixels (even integers). */
  crop: Rect;
  /** Size the cropped source is scaled to, before rotation (even). */
  size: { w: number; h: number };
  /**
   * Box on the canvas the (rotated) picture occupies: even size and even position. Equal to the
   * placed rectangle when there is no rotation. May extend off-canvas.
   */
  rect: Rect;
  /** Degrees clockwise. */
  rotation: number;
  flipH: boolean;
  flipV: boolean;
  opacity: number;
  /** Picture fade in/out (ticks). */
  fadeInTicks: Ticks;
  fadeOutTicks: Ticks;
  /** Transition into this layer (at its start) and out of it (into the next clip, at its end). */
  transIn: LayerTransition | null;
  transOut: LayerTransition | null;
  /** Colour of a solid layer (`#rrggbb`). */
  color: string | null;
}

export interface AudioLayer {
  clipId: string;
  assetId: string;
  startTicks: Ticks;
  endTicks: Ticks;
  srcStartSec: number;
  rate: number;
  reversed: boolean;
  keepPitch: boolean;
  /** Linear gain 0..MAX_GAIN. */
  volume: number;
  fadeInTicks: Ticks;
  fadeOutTicks: Ticks;
  denoise: DenoiseLevel;
}

export interface TextSpec {
  text: string;
  /** Anchor point in canvas pixels. */
  anchorX: number;
  anchorY: number;
  /** `center`: box centred on the anchor. `bottom`: box bottom edge centred on the anchor. */
  anchor: 'center' | 'bottom';
  maxWidth: number;
  fontSize: number;
  color: string;
  bold: boolean;
  align: TextAlign;
  boxColor: string | null;
  boxOpacity: number;
}

export interface OverlayItem {
  id: string;
  kind: 'text' | 'caption';
  startTicks: Ticks;
  endTicks: Ticks;
  spec: TextSpec;
}

export interface Composition {
  width: number;
  height: number;
  fps: number;
  durationTicks: Ticks;
  background: string;
  /** Bottom to top. */
  video: VideoLayer[];
  audio: AudioLayer[];
  /** Drawn above all video, in order. */
  overlays: OverlayItem[];
}

export const roundEven = (v: number): number => 2 * Math.round(v / 2);

export function cropRect(asset: Pick<Asset, 'width' | 'height'>, crop: Clip['crop']): Rect {
  const W = Math.max(2, asset.width);
  const H = Math.max(2, asset.height);
  const x = Math.min(roundEven(crop.left * W), W - 2);
  const y = Math.min(roundEven(crop.top * H), H - 2);
  let w = roundEven(W * (1 - crop.left - crop.right));
  let h = roundEven(H * (1 - crop.top - crop.bottom));
  if (x + w > W) w = Math.floor((W - x) / 2) * 2;
  if (y + h > H) h = Math.floor((H - y) / 2) * 2;
  return { x, y, w: Math.max(2, w), h: Math.max(2, h) };
}

/** Unrotated placement of the cropped source (even size and position — FFmpeg places overlays on even pixels). */
export function placeRect(crop: Rect, transform: Pick<Clip['transform'], 'x' | 'y' | 'scale'>, W: number, H: number): Rect {
  const s = Math.min(W / crop.w, H / crop.h) * transform.scale;
  const w = Math.max(2, roundEven(crop.w * s));
  const h = Math.max(2, roundEven(crop.h * s));
  return { x: roundEven(transform.x * W - w / 2), y: roundEven(transform.y * H - h / 2), w, h };
}

/** Bounding box of `r` rotated `deg` degrees about its centre (even size and position). */
export function rotatedRect(r: Rect, deg: number): Rect {
  if (!deg) return r;
  const a = (deg * Math.PI) / 180;
  const c = Math.abs(Math.cos(a));
  const s = Math.abs(Math.sin(a));
  const w = Math.max(2, roundEven(r.w * c + r.h * s));
  const h = Math.max(2, roundEven(r.w * s + r.h * c));
  return { x: roundEven(r.x + r.w / 2 - w / 2), y: roundEven(r.y + r.h / 2 - h / 2), w, h };
}

/** Where in the media a clip starts and how fast it runs (see `VideoLayer.srcStartSec`/`rate`). */
export function mediaTiming(c: Clip, asset: Pick<Asset, 'durationSec'>, fps: number): { srcStartSec: number; rate: number } {
  if (c.freezeTicks !== null) return { srcStartSec: c.inTicks / fps, rate: 0 };
  // The reversed copy covers the whole media backwards: original time p is copy time (duration − p).
  if (c.reversed) return { srcStartSec: Math.max(0, asset.durationSec - c.outTicks / fps), rate: c.speed };
  return { srcStartSec: c.inTicks / fps, rate: c.speed };
}

const transitionOf = (c: Clip | undefined): LayerTransition | null =>
  c?.transitionIn ? { kind: c.transitionIn.kind, direction: c.transitionIn.direction, durationTicks: c.transitionIn.durationTicks } : null;

export const isDip = (k: TransitionKind): boolean => k === 'dipBlack' || k === 'dipWhite';

export function buildComposition(doc: ProjectDoc): Composition {
  const { width: W, height: H, fps } = doc.project;
  const assets = new Map(doc.assets.map((a) => [a.id, a]));
  const video: VideoLayer[] = [];
  const audio: AudioLayer[] = [];

  const videoTracks = doc.tracks.filter((t) => t.kind === 'video').sort((a, b) => a.order - b.order);
  const audioTracks = doc.tracks.filter((t) => t.kind === 'audio').sort((a, b) => a.order - b.order);

  const pushAudio = (c: Clip, asset: Asset, trackMuted: boolean, extraIn: Ticks, extraOut: Ticks) => {
    if (!asset.hasAudio || c.muted || trackMuted || c.volume <= 0 || c.freezeTicks !== null) return;
    const dur = clipDuration(c);
    const timing = mediaTiming(c, asset, fps);
    audio.push({
      clipId: c.id,
      assetId: asset.id,
      startTicks: c.startTicks,
      endTicks: clipEnd(c),
      srcStartSec: timing.srcStartSec,
      rate: timing.rate,
      reversed: c.reversed,
      keepPitch: c.keepPitch,
      volume: c.volume,
      fadeInTicks: Math.min(dur, Math.max(c.fadeInTicks, extraIn)),
      fadeOutTicks: Math.min(dur, Math.max(c.fadeOutTicks, extraOut)),
      denoise: c.denoise,
    });
  };

  for (const track of videoTracks) {
    const clips = trackClips(doc, track.id);
    clips.forEach((c, i) => {
      const asset = assets.get(c.assetId);
      if (!asset || asset.kind === 'audio' || c.audioOnly) return;
      const crop = cropRect(asset, c.crop);
      const placed = placeRect(crop, c.transform, W, H);
      const transIn = transitionOf(c);
      const transOut = transitionOf(clips[i + 1]);
      const timing = mediaTiming(c, asset, fps);
      video.push({
        clipId: c.id,
        assetId: asset.id,
        trackId: track.id,
        kind: asset.kind === 'image' ? 'image' : 'video',
        startTicks: c.startTicks,
        endTicks: clipEnd(c),
        srcStartSec: timing.srcStartSec,
        rate: asset.kind === 'image' ? 1 : timing.rate,
        reversed: c.reversed && asset.kind !== 'image',
        crop,
        size: { w: placed.w, h: placed.h },
        rect: rotatedRect(placed, c.transform.rotation),
        rotation: c.transform.rotation,
        flipH: c.transform.flipH,
        flipV: c.transform.flipV,
        opacity: c.opacity,
        fadeInTicks: c.videoFadeInTicks,
        fadeOutTicks: c.videoFadeOutTicks,
        transIn,
        transOut,
        color: null,
      });
      if (transIn && isDip(transIn.kind)) {
        // The colour sits right above the incoming clip, so tracks above stay on top of the dip.
        video.push({
          clipId: `${c.id}:dip`,
          assetId: '',
          trackId: track.id,
          kind: 'solid',
          startTicks: c.startTicks,
          endTicks: c.startTicks + transIn.durationTicks,
          srcStartSec: 0,
          rate: 0,
          reversed: false,
          crop: { x: 0, y: 0, w: W, h: H },
          size: { w: W, h: H },
          rect: { x: 0, y: 0, w: W, h: H },
          rotation: 0,
          flipH: false,
          flipV: false,
          opacity: 1,
          fadeInTicks: 0,
          fadeOutTicks: 0,
          transIn,
          transOut: null,
          color: transIn.kind === 'dipWhite' ? '#ffffff' : '#000000',
        });
      }
      if (!c.audioDetached) pushAudio(c, asset, track.muted, transIn?.durationTicks ?? 0, transOut?.durationTicks ?? 0);
    });
  }
  for (const track of audioTracks) {
    const clips = trackClips(doc, track.id);
    clips.forEach((c, i) => {
      const asset = assets.get(c.assetId);
      if (!asset) return;
      const next = clips[i + 1];
      pushAudio(c, asset, track.muted, c.transitionIn?.durationTicks ?? 0, next?.transitionIn?.durationTicks ?? 0);
    });
  }

  const overlays: OverlayItem[] = [];
  const maxWidth = Math.round(W * 0.9);
  for (const t of doc.textOverlays) {
    overlays.push({
      id: t.id,
      kind: 'text',
      startTicks: t.startTicks,
      endTicks: t.endTicks,
      spec: {
        text: t.text,
        anchorX: Math.round(t.x * W),
        anchorY: Math.round(t.y * H),
        anchor: 'center',
        maxWidth,
        fontSize: t.fontSize,
        color: t.color,
        bold: t.bold,
        align: t.align,
        boxColor: t.boxColor,
        boxOpacity: t.boxOpacity,
      },
    });
  }
  if (doc.captionStyle.enabled) {
    const s = doc.captionStyle;
    for (const q of doc.captions) {
      overlays.push({
        id: q.id,
        kind: 'caption',
        startTicks: q.startTicks,
        endTicks: q.endTicks,
        spec: {
          text: q.text,
          anchorX: Math.round(W / 2),
          anchorY: Math.round(H * (1 - s.bottomMargin)),
          anchor: 'bottom',
          maxWidth: Math.round(W * 0.86),
          fontSize: s.fontSize,
          color: s.color,
          bold: true,
          align: 'center',
          boxColor: s.boxColor,
          boxOpacity: s.boxOpacity,
        },
      });
    }
  }

  return { width: W, height: H, fps, durationTicks: doc.project.durationTicks, background: doc.project.background, video, audio, overlays };
}

export const isActive = (l: { startTicks: Ticks; endTicks: Ticks }, f: number): boolean => f >= l.startTicks && f < l.endTicks;

// ───────────────────────────── per-frame helpers (shared with the FFmpeg graph) ─────────────────────────────

/** First half of a dip (colour fades in); the incoming clip appears from this frame on. */
export const dipHalf = (d: Ticks): Ticks => Math.max(1, Math.floor(d / 2));

/** Smoothstep easing used by every moving transition (same expression in the FFmpeg graph). */
export const ease = (p: number): number => p * p * (3 - 2 * p);

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/** FFmpeg `fade=t=in:s=S:n=N`: factor at frame k. */
const fadeIn = (k: number, s: number, n: number): number => (k < s ? 0 : k >= s + n ? 1 : (k - s) / n);
/** FFmpeg `fade=t=out:s=S:n=N`: factor at frame k. */
const fadeOut = (k: number, s: number, n: number): number => (k < s ? 1 : k >= s + n ? 0 : 1 - (k - s) / n);

/**
 * Opacity of a video layer at (possibly fractional) project frame `f`: clip opacity × picture fades ×
 * transition. Each factor is the one the matching FFmpeg filter applies.
 */
export function videoAlpha(l: VideoLayer, f: number): number {
  const k = Math.floor(f) - l.startTicks;
  const frames = l.endTicks - l.startTicks;
  if (l.kind === 'solid') {
    const d = frames;
    const h = dipHalf(d);
    return fadeIn(k, 0, h) * fadeOut(k, h, d - h);
  }
  let a = l.opacity;
  if (l.fadeInTicks > 0) a *= fadeIn(k, 0, l.fadeInTicks);
  if (l.fadeOutTicks > 0) a *= fadeOut(k, frames - l.fadeOutTicks, l.fadeOutTicks);
  const ti = l.transIn;
  if (ti) {
    if (ti.kind === 'crossfade') a *= fadeIn(k, 0, ti.durationTicks);
    else if (isDip(ti.kind)) a *= fadeIn(k, dipHalf(ti.durationTicks) - 1, 1);
  }
  const to = l.transOut;
  if (to && isDip(to.kind)) a *= fadeOut(k, frames - to.durationTicks + dipHalf(to.durationTicks) - 1, 1);
  return a;
}

/** Progress (eased, 0..1) of a transition window starting at layer frame `k0`. */
const progress = (k: number, k0: number, d: number): number => ease(clamp01((k - k0) / d));

/** Motion offset (canvas pixels, before FFmpeg's rounding) from slide/push transitions. */
export function layerOffset(l: VideoLayer, f: number, W: number, H: number): { dx: number; dy: number } {
  const k = Math.floor(f) - l.startTicks;
  const frames = l.endTicks - l.startTicks;
  let dx = 0;
  let dy = 0;
  const ti = l.transIn;
  if (ti && (ti.kind === 'slide' || ti.kind === 'push')) {
    const rest = 1 - progress(k, 0, ti.durationTicks);
    if (ti.direction === 'left') dx += W * rest;
    else if (ti.direction === 'right') dx -= W * rest;
    else if (ti.direction === 'up') dy += H * rest;
    else dy -= H * rest;
  }
  const to = l.transOut;
  if (to && to.kind === 'push') {
    const p = progress(k, frames - to.durationTicks, to.durationTicks);
    if (to.direction === 'left') dx -= W * p;
    else if (to.direction === 'right') dx += W * p;
    else if (to.direction === 'up') dy -= H * p;
    else dy += H * p;
  }
  return { dx, dy };
}

/**
 * Wipe edge for a layer at frame `f`, in layer-box pixels: the visible part is `[0, cut)` (`keep:
 * 'start'`) or `[cut, size)` (`keep: 'end'`) along `axis`. Null when the layer isn't being wiped in.
 */
export function wipeCut(l: VideoLayer, f: number, W: number, H: number): { axis: 'x' | 'y'; keep: 'start' | 'end'; cut: number } | null {
  const ti = l.transIn;
  if (!ti || ti.kind !== 'wipe') return null;
  const k = Math.floor(f) - l.startTicks;
  const p = progress(k, 0, ti.durationTicks);
  const even = (v: number) => 2 * Math.floor(v / 2);
  const r = l.rect;
  switch (ti.direction) {
    case 'right':
      return { axis: 'x', keep: 'start', cut: even(Math.min(r.w, Math.max(0, W * p - r.x))) };
    case 'left':
      return { axis: 'x', keep: 'end', cut: even(Math.min(r.w, Math.max(0, W * (1 - p) - r.x))) };
    case 'down':
      return { axis: 'y', keep: 'start', cut: even(Math.min(r.h, Math.max(0, H * p - r.y))) };
    case 'up':
      return { axis: 'y', keep: 'end', cut: even(Math.min(r.h, Math.max(0, H * (1 - p) - r.y))) };
  }
}

/** FFmpeg's overlay position rounding on a 4:2:0 canvas: truncate, then clear the lowest bit. */
export const overlayPos = (v: number): number => Math.trunc(v) & ~1;

/** Linear gain of an audio layer at time `f` (fractional frames). Matches FFmpeg `afade` (curve=tri). */
export function audioGain(l: AudioLayer, f: number): number {
  if (f < l.startTicks || f >= l.endTicks) return 0;
  let g = l.volume;
  const fromStart = f - l.startTicks;
  const toEnd = l.endTicks - f;
  if (l.fadeInTicks > 0 && fromStart < l.fadeInTicks) g *= fromStart / l.fadeInTicks;
  if (l.fadeOutTicks > 0 && toEnd < l.fadeOutTicks) g *= toEnd / l.fadeOutTicks;
  return Math.max(0, Math.min(MAX_GAIN, g));
}

/** Media time (seconds) a layer shows at project frame `f`. */
export function sourceTimeSec(l: { startTicks: Ticks; srcStartSec: number; rate: number }, f: number, fps: number): number {
  return l.srcStartSec + ((f - l.startTicks) * l.rate) / fps;
}
