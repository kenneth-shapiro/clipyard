/**
 * The composition is the single description of "what the viewer sees and hears at each frame".
 * The canvas preview draws it directly, and the export plan is compiled from it — so preview and
 * export share every timing, crop, placement, opacity, motion and gain decision made here.
 *
 * The per-frame helpers at the bottom (alpha, motion, wipe edge, gain) are written to produce the
 * same numbers as the FFmpeg filters the Rust side builds from the plan (`fade`, `overlay`
 * expressions, `crop` expressions, `afade`), including FFmpeg's integer rounding.
 */
import { animatedKeyframes } from './animations';
import { activeWordAt, splitWords } from './autoCaptions';
import { revealAt, textAnimWindows, textMotionTracks, type TextAnimWindow } from './textAnimations';
import { applyCase, mergeStyle } from './textStyle';
import { keyframeRange, keyframeValue, shiftKeyframes } from './keyframes';
import {
  clarityAmount,
  curveParams,
  effectiveAdjust,
  keyParams,
  saturationFactor,
  sharpenAmount,
  spillType,
  vignetteAngle,
  wbGains,
  type CurveParams,
} from './look';
import { clipDuration, clipEnd, clipHandles, MAX_GAIN, trackClips, transitionHalves } from './ops';
import type { Asset, CaptionHighlight, CaptionWord, Clip, ClipFilter, ClipLut, ColorAdjust, DenoiseLevel, Keyframe, Mask, ProjectDoc, Ticks, TextStyle, TransitionDirection, TransitionKind } from './types';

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
  /**
   * `solid`: a full-canvas colour (the dip of a dip-to-black/white transition). `color`: a clip's
   * canvas colour — full canvas, fading and moving with its clip like any picture layer.
   */
  kind: 'video' | 'image' | 'solid' | 'color';
  startTicks: Ticks;
  endTicks: Ticks;
  /** Media time (seconds) shown at the layer start — in the reversed copy when `reversed`. */
  srcStartSec: number;
  /** Media seconds per timeline second (the clip speed); 0 for a freeze frame. */
  rate: number;
  reversed: boolean;
  /**
   * Repeated edge frames: a transition plays across each cut, so the layer runs past its clip into
   * the footage beyond it; where that footage runs out, the first frame is held for `holdInTicks`
   * at the layer start and the last for `holdOutTicks` at its end (CapCut's "duplicate frames").
   */
  holdInTicks: Ticks;
  holdOutTicks: Ticks;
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
  /**
   * Keyframed animation, or null when nothing is animated. When position, scale or rotation are
   * animated, `size` is the largest size the content reaches and `rect` its box at the first frame;
   * use `layerGeom` for the placement at any frame.
   */
  motion: LayerMotion | null;
  /** Keying, colour, LUT, vignette and mask, or null for an untouched picture. */
  effects: LayerEffects | null;
  /** This layer is the blurred background fill of clip `fillOf` (it shares that clip's media timing). */
  fillOf: string | null;
  blurFill: BlurFill | null;
}

export interface LayerMotion {
  /** Values used by properties that have no keyframes. */
  base: { x: number; y: number; scale: number; rotation: number; opacity: number };
  x: Keyframe[] | null;
  y: Keyframe[] | null;
  scale: Keyframe[] | null;
  rotation: Keyframe[] | null;
  opacity: Keyframe[] | null;
  /** Largest scale reached (the content is processed at that size, then scaled down per frame). */
  sMax: number;
  /** Content size at `sMax` (even). */
  maxSize: { w: number; h: number };
  /** Box the rotated content occupies at `maxSize`: fixed while rotation animates (even). */
  maxBox: { w: number; h: number };
}

export interface LayerEffects {
  /** FFmpeg `chromakey` parameters (BT.601 YUV of the key colour); `spill` picks `despill`'s type. */
  key: { color: string; similarity: number; blend: number; spill: 'green' | 'blue' | null } | null;
  lut: { path: string; intensity: number } | null;
  gains: [number, number, number] | null;
  saturation: number | null;
  curve: CurveParams | null;
  /** Signed vignette lens angle in radians: + darkens, − lightens, 0 = off. */
  vignette: number;
  /** `unsharp` luma amounts (0 = off). */
  sharpen: number;
  clarity: number;
  mask: Mask | null;
}

/** An adjustment layer: colour steps applied to everything below (all video) for its time range. */
export interface AdjustLayer {
  id: string;
  startTicks: Ticks;
  endTicks: Ticks;
  effects: LayerEffects;
}

export interface BlurFill {
  /** The cover-sized picture is shrunk to this size, blurred, and scaled back up. */
  small: { w: number; h: number };
  /** Gaussian standard deviation in `small` pixels. */
  sigma: number;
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
  /** Volume keyframes (replace `volume`), or null. */
  volumeKeys: Keyframe[] | null;
}

export interface TextSpec {
  /** The text as drawn (letter case applied). */
  text: string;
  /** Anchor point in canvas pixels. */
  anchorX: number;
  anchorY: number;
  /** `center`: box centred on the anchor. `bottom`: box bottom edge centred on the anchor. */
  anchor: 'center' | 'bottom';
  maxWidth: number;
  /** Sizes in canvas pixels (the font size is scaled for the export resolution). */
  style: TextStyle;
}

/** What changes inside the text over time: the highlighted word (-1 = none) and how much is revealed. */
export interface OverlayState {
  word: number;
  reveal: { unit: 'char' | 'word'; count: number } | null;
}

export const FULL_STATE: OverlayState = { word: -1, reveal: null };

/**
 * Text movement as keyframes (frames from the text's start): `x`/`y` are offsets in canvas
 * pixels, `scale` and `opacity` factors, `rotation` degrees. The export turns the same
 * keyframes into FFmpeg expressions.
 */
export interface OverlayMotion {
  x: Keyframe[] | null;
  y: Keyframe[] | null;
  scale: Keyframe[] | null;
  rotation: Keyframe[] | null;
  opacity: Keyframe[] | null;
  /** Largest scale reached (the text is drawn at that size and scaled down per frame). */
  sMax: number;
}

export interface OverlayItem {
  id: string;
  kind: 'text' | 'caption';
  startTicks: Ticks;
  endTicks: Ticks;
  spec: TextSpec;
  /** Word timings that drive the highlight (frames from the start), or null. */
  words: CaptionWord[] | null;
  highlight: CaptionHighlight | null;
  /** In / Out / Loop animations placed in the text's time. */
  windows: TextAnimWindow[];
  motion: OverlayMotion | null;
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
  /** Applied, in order, to the finished video picture (before text and captions). */
  adjust: AdjustLayer[];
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
export function placeRect(crop: Rect, transform: Pick<Clip['transform'], 'x' | 'y' | 'scale'> & { stretch?: number }, W: number, H: number): Rect {
  const s = Math.min(W / crop.w, H / crop.h) * transform.scale;
  const w = Math.max(2, roundEven(crop.w * s));
  const h = Math.max(2, roundEven(crop.h * s * (transform.stretch ?? 1)));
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

const copyTrack = (t: Keyframe[]): Keyframe[] | null => (t.length ? t.map((k) => ({ ...k })) : null);

/** Keyframed motion of a clip on a `W`×`H` canvas, or null when nothing is animated. */
export function motionOf(c: Clip, crop: Rect, W: number, H: number): LayerMotion | null {
  const kf = c.keyframes;
  const x = copyTrack(kf.x);
  const y = copyTrack(kf.y);
  const scale = copyTrack(kf.scale);
  const rotation = copyTrack(kf.rotation);
  const opacity = copyTrack(kf.opacity);
  if (!x && !y && !scale && !rotation && !opacity) return null;
  const fit = Math.min(W / crop.w, H / crop.h);
  const sMax = scale ? keyframeRange(scale).max : c.transform.scale;
  const maxSize = { w: Math.max(2, roundEven(crop.w * fit * sMax)), h: Math.max(2, roundEven(crop.h * fit * sMax * c.transform.stretch)) };
  let maxBox: { w: number; h: number };
  if (rotation) {
    const d = 2 * Math.ceil(Math.hypot(maxSize.w, maxSize.h) / 2);
    maxBox = { w: d, h: d };
  } else {
    const r = rotatedRect({ x: 0, y: 0, ...maxSize }, c.transform.rotation);
    maxBox = { w: r.w, h: r.h };
  }
  return {
    base: { x: c.transform.x, y: c.transform.y, scale: c.transform.scale, rotation: c.transform.rotation, opacity: c.opacity },
    x,
    y,
    scale,
    rotation,
    opacity,
    sMax,
    maxSize,
    maxBox,
  };
}

/** Position, scale or rotation is animated (opacity alone keeps the layer's placement static). */
export const geometryAnimated = (m: LayerMotion | null): m is LayerMotion => !!m && !!(m.x || m.y || m.scale || m.rotation);

/** The colour steps of a look (adjustments + filter + LUT), or null when it changes nothing. */
export function lookEffects(color: ColorAdjust, filter: ClipFilter | null, clipLut: ClipLut | null): Omit<LayerEffects, 'key' | 'mask'> | null {
  const a = effectiveAdjust(color, filter);
  const lut = clipLut && clipLut.intensity > 0 ? { path: clipLut.path, intensity: clipLut.intensity } : null;
  const fx = {
    lut,
    gains: wbGains(a),
    saturation: saturationFactor(a),
    curve: curveParams(a),
    vignette: vignetteAngle(a),
    sharpen: sharpenAmount(a),
    clarity: clarityAmount(a),
  };
  if (!fx.lut && !fx.gains && fx.saturation === null && !fx.curve && !fx.vignette && !fx.sharpen && !fx.clarity) return null;
  return fx;
}

export function effectsOf(c: Clip): LayerEffects | null {
  const k = c.chromaKey;
  const key = k ? { color: k.color, ...keyParams(k), spill: k.despill ? spillType(k.color) : null } : null;
  const look = lookEffects(c.color, c.filter, c.lut);
  const mask = c.mask ? { ...c.mask } : null;
  if (!key && !look && !mask) return null;
  return { key, lut: null, gains: null, saturation: null, curve: null, vignette: 0, sharpen: 0, clarity: 0, ...look, mask };
}

/** Blur strength of each background level, as a fraction of the shrunk picture's short side. */
export const BLUR_LEVELS = [0, 0.025, 0.05, 0.1] as const;

export interface CompositionOptions {
  /** Build at another resolution of the same shape (export at 4K etc.); text scales with it. */
  width?: number;
  height?: number;
}

export function buildComposition(doc: ProjectDoc, opts: CompositionOptions = {}): Composition {
  const { fps } = doc.project;
  const W = opts.width ?? doc.project.width;
  const H = opts.height ?? doc.project.height;
  const k = W / doc.project.width;
  const assets = new Map(doc.assets.map((a) => [a.id, a]));
  const video: VideoLayer[] = [];
  const audio: AudioLayer[] = [];

  const videoTracks = doc.tracks.filter((t) => t.kind === 'video').sort((a, b) => a.order - b.order);
  const audioTracks = doc.tracks.filter((t) => t.kind === 'audio').sort((a, b) => a.order - b.order);

  /**
   * A clip's sound. Across a transition it crossfades with its neighbour, running past the cut into
   * the clip's footage for the transition's half (as far as there is footage: sound repeats nothing).
   */
  const pushAudio = (c: Clip, asset: Asset, trackMuted: boolean, tIn: LayerTransition | null, tOut: LayerTransition | null) => {
    const keys = copyTrack(c.keyframes.volume);
    if (!asset.hasAudio || c.muted || trackMuted || (!keys && c.volume <= 0) || c.freezeTicks !== null) return;
    const dur = clipDuration(c);
    const timing = mediaTiming(c, asset, fps);
    const handles = clipHandles(c, asset);
    const hIn = tIn ? transitionHalves(tIn.durationTicks) : null;
    const hOut = tOut ? transitionHalves(tOut.durationTicks) : null;
    const pre = hIn ? Math.min(hIn.before, handles.pre) : 0;
    const post = hOut ? Math.min(hOut.after, handles.post) : 0;
    const len = dur + pre + post;
    const fadeIn = Math.min(len, Math.max(c.fadeInTicks, hIn ? pre + hIn.after : 0));
    const fadeOut = Math.min(len - fadeIn, Math.max(c.fadeOutTicks, hOut ? hOut.before + post : 0));
    audio.push({
      clipId: c.id,
      assetId: asset.id,
      startTicks: c.startTicks - pre,
      endTicks: clipEnd(c) + post,
      srcStartSec: Math.max(0, timing.srcStartSec - (pre * timing.rate) / fps),
      rate: timing.rate,
      reversed: c.reversed,
      keepPitch: c.keepPitch,
      volume: c.volume,
      fadeInTicks: fadeIn,
      fadeOutTicks: fadeOut,
      denoise: c.denoise,
      volumeKeys: keys && pre ? keys.map((k) => ({ ...k, t: k.t + pre })) : keys,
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
      // Each transition plays across its cut: the layer starts early / ends late by the transition's
      // half, showing the footage beyond the clip's edges and holding the edge frame where it runs out.
      const inHalf = transIn ? transitionHalves(transIn.durationTicks).before : 0;
      const outHalf = transOut ? transitionHalves(transOut.durationTicks).after : 0;
      const handles = clipHandles(c, asset);
      const holdIn = Math.max(0, inHalf - handles.pre);
      const holdOut = Math.max(0, outHalf - handles.post);
      const timing = mediaTiming(c, asset, fps);
      const srcStartSec = asset.kind === 'video' && timing.rate > 0 ? Math.max(0, timing.srcStartSec - ((inHalf - holdIn) * timing.rate) / fps) : timing.srcStartSec;
      // Preset animations become keyframes (merged with the clip's own); times count from the layer start.
      const box = rotatedRect(placed, c.transform.rotation);
      const keyframes = animatedKeyframes(c, clipDuration(c), { boxW: box.w / W, boxH: box.h / H });
      const motion = motionOf({ ...c, keyframes: inHalf ? shiftKeyframes(keyframes, inHalf) : keyframes }, crop, W, H);
      const common = {
        assetId: asset.id,
        trackId: track.id,
        kind: asset.kind === 'image' ? ('image' as const) : ('video' as const),
        startTicks: c.startTicks - inHalf,
        endTicks: clipEnd(c) + outHalf,
        srcStartSec,
        rate: asset.kind === 'image' ? 1 : timing.rate,
        reversed: c.reversed && asset.kind !== 'image',
        // Stills have unlimited footage (no holds).
        holdInTicks: holdIn,
        holdOutTicks: holdOut,
        crop,
        flipH: c.transform.flipH,
        flipV: c.transform.flipV,
        opacity: c.opacity,
        fadeInTicks: c.videoFadeInTicks,
        fadeOutTicks: c.videoFadeOutTicks,
        transIn,
        transOut,
        color: null,
      };
      // Canvas fill right below the clip (it fades and moves with it): a colour, or a blurred copy.
      const fillMotion = motion?.opacity ? { ...motion, x: null, y: null, scale: null, rotation: null } : null;
      if (c.canvas.kind === 'blur') {
        const cover = Math.max(W / crop.w, H / crop.h);
        const size = { w: Math.max(2, roundEven(crop.w * cover)), h: Math.max(2, roundEven(crop.h * cover)) };
        const small = { w: Math.max(2, roundEven(size.w / 8)), h: Math.max(2, roundEven(size.h / 8)) };
        video.push({
          ...common,
          clipId: `${c.id}:fill`,
          size,
          rect: { x: roundEven((W - size.w) / 2), y: roundEven((H - size.h) / 2), w: size.w, h: size.h },
          rotation: 0,
          motion: fillMotion,
          effects: null,
          fillOf: c.id,
          blurFill: { small, sigma: BLUR_LEVELS[c.canvas.blur] * Math.min(small.w, small.h) },
        });
      } else if (c.canvas.kind === 'color') {
        video.push({
          ...common,
          kind: 'color',
          clipId: `${c.id}:fill`,
          srcStartSec: 0,
          rate: 1,
          reversed: false,
          holdInTicks: 0,
          holdOutTicks: 0,
          crop: { x: 0, y: 0, w: W, h: H },
          flipH: false,
          flipV: false,
          size: { w: W, h: H },
          rect: { x: 0, y: 0, w: W, h: H },
          rotation: 0,
          color: c.canvas.color,
          motion: fillMotion,
          effects: null,
          fillOf: c.id,
          blurFill: null,
        });
      }
      let size = { w: placed.w, h: placed.h };
      let rect = rotatedRect(placed, c.transform.rotation);
      if (geometryAnimated(motion)) {
        size = { ...motion.maxSize };
        const g0 = geomOf(motion, 0, W, H);
        rect = { x: roundEven(g0.x), y: roundEven(g0.y), w: g0.boxW, h: g0.boxH };
      }
      video.push({
        ...common,
        clipId: c.id,
        size,
        rect,
        rotation: c.transform.rotation,
        motion,
        effects: effectsOf(c),
        fillOf: null,
        blurFill: null,
      });
      if (transIn && isDip(transIn.kind)) {
        // The colour sits right above the incoming clip, so tracks above stay on top of the dip.
        video.push({
          clipId: `${c.id}:dip`,
          assetId: '',
          trackId: track.id,
          kind: 'solid',
          startTicks: c.startTicks - inHalf,
          endTicks: c.startTicks - inHalf + transIn.durationTicks,
          srcStartSec: 0,
          rate: 0,
          reversed: false,
          holdInTicks: 0,
          holdOutTicks: 0,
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
          motion: null,
          effects: null,
          fillOf: null,
          blurFill: null,
        });
      }
      if (!c.audioDetached) pushAudio(c, asset, track.muted, transIn, transOut);
    });
  }
  for (const track of audioTracks) {
    const clips = trackClips(doc, track.id);
    clips.forEach((c, i) => {
      const asset = assets.get(c.assetId);
      if (!asset) return;
      pushAudio(c, asset, track.muted, transitionOf(c), transitionOf(clips[i + 1]));
    });
  }

  const overlays: OverlayItem[] = [];
  const maxWidth = Math.round(W * 0.9);
  const sized = (st: TextStyle): TextStyle => (k === 1 ? st : { ...st, fontSize: Math.max(1, Math.round(st.fontSize * k)) });
  for (const t of doc.textOverlays) {
    const style = sized(t.style);
    const windows = textAnimWindows(t.anim, t.endTicks - t.startTicks);
    overlays.push({
      id: t.id,
      kind: 'text',
      startTicks: t.startTicks,
      endTicks: t.endTicks,
      spec: { text: applyCase(t.text, style.textCase), anchorX: Math.round(t.x * W), anchorY: Math.round(t.y * H), anchor: 'center', maxWidth, style },
      words: null,
      highlight: null,
      windows,
      motion: overlayMotion(windows, style.fontSize),
    });
  }
  if (doc.captionStyle.enabled) {
    const s = doc.captionStyle;
    for (const q of doc.captions) {
      const style = sized(mergeStyle(s.style, q.style));
      const windows = textAnimWindows(s.anim, q.endTicks - q.startTicks);
      overlays.push({
        id: q.id,
        kind: 'caption',
        startTicks: q.startTicks,
        endTicks: q.endTicks,
        spec: {
          text: applyCase(q.text, style.textCase),
          anchorX: Math.round(W / 2),
          anchorY: Math.round(H * (1 - s.bottomMargin)),
          anchor: 'bottom',
          maxWidth: Math.round(W * 0.86),
          style,
        },
        words: s.highlight && q.words?.length ? q.words : null,
        highlight: q.words?.length ? s.highlight : null,
        windows,
        motion: overlayMotion(windows, style.fontSize),
      });
    }
  }

  const adjust: AdjustLayer[] = [];
  for (const a of [...doc.adjustments].sort((x, y) => x.startTicks - y.startTicks)) {
    const look = lookEffects(a.color, a.filter, a.lut);
    if (!look) continue;
    adjust.push({ id: a.id, startTicks: a.startTicks, endTicks: a.endTicks, effects: { key: null, mask: null, ...look } });
  }

  return { width: W, height: H, fps, durationTicks: doc.project.durationTicks, background: doc.project.background, video, audio, adjust, overlays };
}

export const isActive = (l: { startTicks: Ticks; endTicks: Ticks }, f: number): boolean => f >= l.startTicks && f < l.endTicks;

/** Text movement keyframes in canvas pixels for text drawn at `fontPx`, or null when it doesn't move. */
function overlayMotion(windows: TextAnimWindow[], fontPx: number): OverlayMotion | null {
  const t = textMotionTracks(windows);
  if (!t) return null;
  const px = (track: Keyframe[] | undefined) => (track ? track.map((kf) => ({ ...kf, v: Math.round(kf.v * fontPx * 100) / 100 })) : null);
  const scale = t.scale ?? null;
  return {
    x: px(t.dx),
    y: px(t.dy),
    scale,
    rotation: t.rotation ?? null,
    opacity: t.opacity ?? null,
    sMax: scale ? Math.max(1, ...scale.map((kf) => kf.v)) : 1,
  };
}

/** Letters (not spaces) and words in drawn text, as the typewriter and word reveals count them. */
export function textUnits(text: string): { letters: number; words: number } {
  return { letters: Array.from(text.replace(/\s+/g, '')).length, words: splitWords(text).length };
}

/** The highlighted word and the revealed part at text frame `k`. */
export function overlayStateAt(o: OverlayItem, k: number): OverlayState {
  const word = o.highlight && o.words ? activeWordAt(o.words, k) : -1;
  if (!o.windows.some((w) => w.preset.reveal)) return word < 0 ? FULL_STATE : { word, reveal: null };
  const u = textUnits(o.spec.text);
  return { word, reveal: revealAt(o.windows, k, u.letters, u.words) };
}

/** Movement at text frame `k` (fractional frames allowed), from the same keyframes the export uses. */
export function overlayMotionAt(o: OverlayItem, k: number): { dx: number; dy: number; scale: number; rotation: number; opacity: number } {
  const m = o.motion;
  if (!m) return { dx: 0, dy: 0, scale: 1, rotation: 0, opacity: 1 };
  const kk = Math.floor(k);
  return {
    dx: m.x ? keyframeValue(m.x, kk) : 0,
    dy: m.y ? keyframeValue(m.y, kk) : 0,
    scale: m.scale ? keyframeValue(m.scale, kk) : 1,
    rotation: m.rotation ? keyframeValue(m.rotation, kk) : 0,
    opacity: m.opacity ? clamp01(keyframeValue(m.opacity, kk)) : 1,
  };
}

const stateKey = (s: OverlayState): string => `${s.word}|${s.reveal ? s.reveal.unit + s.reveal.count : ''}`;

/**
 * The text's look over its frames as runs of unchanging states: the export draws each distinct
 * state once and switches between them at exactly these frames.
 */
export function overlayRuns(o: OverlayItem): { states: OverlayState[]; runs: Array<[frame: number, state: number]> } {
  const states: OverlayState[] = [];
  const index = new Map<string, number>();
  const runs: Array<[number, number]> = [];
  const dur = o.endTicks - o.startTicks;
  for (let k = 0; k < dur; k++) {
    const s = overlayStateAt(o, k);
    const key = stateKey(s);
    let i = index.get(key);
    if (i === undefined) {
      i = states.length;
      states.push(s);
      index.set(key, i);
    }
    if (!runs.length || runs[runs.length - 1][1] !== i) runs.push([k, i]);
  }
  return { states, runs };
}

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

/** Placement of a layer at one frame. */
export interface FrameGeom {
  /** Drawn content size before rotation (canvas pixels; fractional while scale animates). */
  w: number;
  h: number;
  /** Box the rotated content occupies (even) and its top-left before FFmpeg's overlay rounding. */
  boxW: number;
  boxH: number;
  x: number;
  y: number;
  /** Degrees clockwise. */
  rotation: number;
  /** Box size relative to the box the content is processed in (1 unless scale animates). */
  rx: number;
  ry: number;
  /** Width/height of the box the content is processed in (before any per-frame scaling). */
  procW: number;
  procH: number;
}

function geomOf(m: LayerMotion, k: number, W: number, H: number): FrameGeom {
  const s = m.scale ? keyframeValue(m.scale, k) : m.base.scale;
  // FFmpeg: scale=w='max(2,2*floor(MBW*S/SMAX/2+0.5))' — the same rounding as roundEven.
  const boxW = m.scale ? Math.max(2, roundEven((m.maxBox.w * s) / m.sMax)) : m.maxBox.w;
  const boxH = m.scale ? Math.max(2, roundEven((m.maxBox.h * s) / m.sMax)) : m.maxBox.h;
  const rx = boxW / m.maxBox.w;
  const ry = boxH / m.maxBox.h;
  const cx = (m.x ? keyframeValue(m.x, k) : m.base.x) * W;
  const cy = (m.y ? keyframeValue(m.y, k) : m.base.y) * H;
  return {
    w: m.maxSize.w * rx,
    h: m.maxSize.h * ry,
    boxW,
    boxH,
    x: cx - boxW / 2,
    y: cy - boxH / 2,
    rotation: m.rotation ? keyframeValue(m.rotation, k) : m.base.rotation,
    rx,
    ry,
    procW: m.maxBox.w,
    procH: m.maxBox.h,
  };
}

/** Where a layer sits at project frame `f` (static layers: their fixed rectangle). */
export function layerGeom(l: VideoLayer, f: number, W: number, H: number): FrameGeom {
  if (geometryAnimated(l.motion)) return geomOf(l.motion, Math.floor(f) - l.startTicks, W, H);
  return { w: l.size.w, h: l.size.h, boxW: l.rect.w, boxH: l.rect.h, x: l.rect.x, y: l.rect.y, rotation: l.rotation, rx: 1, ry: 1, procW: l.rect.w, procH: l.rect.h };
}

/** Clip opacity at layer frame `k` (keyframed or static). */
export function layerOpacity(l: VideoLayer, k: number): number {
  return l.motion?.opacity ? clamp01(keyframeValue(l.motion.opacity, k)) : l.opacity;
}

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
  let a = layerOpacity(l, k);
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
 * Wipe edge for a layer at frame `f`, in the pixels of the box the content is processed in (the layer
 * box itself unless scale animates): the visible part is `[0, cut)` (`keep: 'start'`) or `[cut, size)`
 * (`keep: 'end'`) along `axis`. Null when the layer isn't being wiped in.
 */
export function wipeCut(l: VideoLayer, f: number, W: number, H: number, g: FrameGeom = layerGeom(l, f, W, H)): { axis: 'x' | 'y'; keep: 'start' | 'end'; cut: number } | null {
  const ti = l.transIn;
  if (!ti || ti.kind !== 'wipe') return null;
  const k = Math.floor(f) - l.startTicks;
  const p = progress(k, 0, ti.durationTicks);
  const even = (v: number) => 2 * Math.floor(v / 2);
  // Canvas edge position → processed-box pixels (rx = ry = 1 and procW = rect.w for static layers).
  const cx = (edge: number) => even(Math.min(g.procW, Math.max(0, (edge - g.x) / g.rx)));
  const cy = (edge: number) => even(Math.min(g.procH, Math.max(0, (edge - g.y) / g.ry)));
  switch (ti.direction) {
    case 'right':
      return { axis: 'x', keep: 'start', cut: cx(W * p) };
    case 'left':
      return { axis: 'x', keep: 'end', cut: cx(W * (1 - p)) };
    case 'down':
      return { axis: 'y', keep: 'start', cut: cy(H * p) };
    case 'up':
      return { axis: 'y', keep: 'end', cut: cy(H * (1 - p)) };
  }
}

/** FFmpeg's overlay position rounding on a 4:2:0 canvas: truncate, then clear the lowest bit. */
export const overlayPos = (v: number): number => Math.trunc(v) & ~1;

/** Linear gain of an audio layer at time `f` (fractional frames). Matches FFmpeg `afade` (curve=tri). */
export function audioGain(l: AudioLayer, f: number): number {
  if (f < l.startTicks || f >= l.endTicks) return 0;
  // FFmpeg: volume='KF(t*fps)':eval=frame, then the afades.
  let g = l.volumeKeys ? keyframeValue(l.volumeKeys, f - l.startTicks) : l.volume;
  const fromStart = f - l.startTicks;
  const toEnd = l.endTicks - f;
  if (l.fadeInTicks > 0 && fromStart < l.fadeInTicks) g *= fromStart / l.fadeInTicks;
  if (l.fadeOutTicks > 0 && toEnd < l.fadeOutTicks) g *= toEnd / l.fadeOutTicks;
  return Math.max(0, Math.min(MAX_GAIN, g));
}

type Timed = { startTicks: Ticks; endTicks: Ticks; srcStartSec: number; rate: number; holdInTicks?: Ticks; holdOutTicks?: Ticks };

/**
 * Media time (seconds) a layer shows at project frame `f`. Through repeated edge frames it holds the
 * frame the export repeats — the first or the last one it plays — a quarter of a frame in, so a seek
 * can't land on the neighbouring frame (at 2× a timeline frame spans two media frames).
 */
export function sourceTimeSec(l: Timed, f: number, fps: number): number {
  const holdIn = l.holdInTicks ?? 0;
  const holdOut = l.holdOutTicks ?? 0;
  const k = f - l.startTicks - holdIn;
  const played = l.endTicks - l.startTicks - holdIn - holdOut;
  if (holdIn > 0 && k < 0) return l.srcStartSec + 0.25 / fps;
  if (holdOut > 0 && k >= played) return l.srcStartSec + ((played - 1) * l.rate + 0.25) / fps;
  return l.srcStartSec + (k * l.rate) / fps;
}

/** The layer shows a still at frame `f`: a freeze frame, or a repeated edge frame of a transition. */
export function isFrozenAt(l: Timed, f: number): boolean {
  if (l.rate === 0) return true;
  if ((l.holdInTicks ?? 0) > 0 && f < l.startTicks + l.holdInTicks!) return true;
  return (l.holdOutTicks ?? 0) > 0 && f >= l.endTicks - l.holdOutTicks!;
}
