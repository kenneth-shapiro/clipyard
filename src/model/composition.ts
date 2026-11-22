/**
 * The composition is the single description of "what the viewer sees and hears at each frame".
 * The canvas preview draws it directly, and the export plan is compiled from it — so preview and
 * export share every timing, crop, placement, opacity and gain decision made here.
 */
import { clipDuration, clipEnd, trackClips } from './ops';
import type { Asset, Clip, ProjectDoc, TextAlign, Ticks } from './types';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface VideoLayer {
  clipId: string;
  assetId: string;
  trackId: string;
  kind: 'video' | 'image';
  startTicks: Ticks;
  endTicks: Ticks;
  inTicks: Ticks;
  /** Crop rectangle in SOURCE pixels (even integers). */
  crop: Rect;
  /** Destination rectangle in CANVAS pixels (even width/height; may extend off-canvas). */
  rect: Rect;
  /** Opacity ramps 0→1 over this many ticks from the layer start (crossfade in). */
  fadeInTicks: Ticks;
}

export interface AudioLayer {
  clipId: string;
  assetId: string;
  startTicks: Ticks;
  endTicks: Ticks;
  inTicks: Ticks;
  volume: number;
  fadeInTicks: Ticks;
  fadeOutTicks: Ticks;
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

export function placeRect(crop: Rect, transform: Clip['transform'], W: number, H: number): Rect {
  const s = Math.min(W / crop.w, H / crop.h) * transform.scale;
  const w = Math.max(2, roundEven(crop.w * s));
  const h = Math.max(2, roundEven(crop.h * s));
  return { x: Math.round(transform.x * W - w / 2), y: Math.round(transform.y * H - h / 2), w, h };
}

export function buildComposition(doc: ProjectDoc): Composition {
  const { width: W, height: H, fps } = doc.project;
  const assets = new Map(doc.assets.map((a) => [a.id, a]));
  const video: VideoLayer[] = [];
  const audio: AudioLayer[] = [];

  const videoTracks = doc.tracks.filter((t) => t.kind === 'video').sort((a, b) => a.order - b.order);
  const audioTracks = doc.tracks.filter((t) => t.kind === 'audio').sort((a, b) => a.order - b.order);

  const pushAudio = (c: Clip, asset: Asset, trackMuted: boolean, extraIn: Ticks, extraOut: Ticks) => {
    if (!asset.hasAudio || c.muted || trackMuted || c.volume <= 0) return;
    const dur = clipDuration(c);
    audio.push({
      clipId: c.id,
      assetId: asset.id,
      startTicks: c.startTicks,
      endTicks: clipEnd(c),
      inTicks: c.inTicks,
      volume: c.volume,
      fadeInTicks: Math.min(dur, Math.max(c.fadeInTicks, extraIn)),
      fadeOutTicks: Math.min(dur, Math.max(c.fadeOutTicks, extraOut)),
    });
  };

  for (const track of videoTracks) {
    const clips = trackClips(doc, track.id);
    clips.forEach((c, i) => {
      const asset = assets.get(c.assetId);
      if (!asset || asset.kind === 'audio') return;
      const crop = cropRect(asset, c.crop);
      const next = clips[i + 1];
      const crossIn = c.transitionIn?.durationTicks ?? 0;
      const crossOut = next?.transitionIn?.durationTicks ?? 0;
      video.push({
        clipId: c.id,
        assetId: asset.id,
        trackId: track.id,
        kind: asset.kind === 'image' ? 'image' : 'video',
        startTicks: c.startTicks,
        endTicks: clipEnd(c),
        inTicks: c.inTicks,
        crop,
        rect: placeRect(crop, c.transform, W, H),
        fadeInTicks: crossIn,
      });
      pushAudio(c, asset, track.muted, crossIn, crossOut);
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

/** Opacity of a video layer at (possibly fractional) frame `f`. Matches FFmpeg `fade=t=in:s=0:n=D:alpha=1`. */
export function videoAlpha(l: VideoLayer, f: number): number {
  if (l.fadeInTicks <= 0) return 1;
  const k = Math.floor(f) - l.startTicks;
  if (k >= l.fadeInTicks) return 1;
  return Math.max(0, k / l.fadeInTicks);
}

/** Linear gain of an audio layer at time `f` (fractional frames). Matches FFmpeg `afade` (curve=tri). */
export function audioGain(l: AudioLayer, f: number): number {
  if (f < l.startTicks || f >= l.endTicks) return 0;
  let g = l.volume;
  const fromStart = f - l.startTicks;
  const toEnd = l.endTicks - f;
  if (l.fadeInTicks > 0 && fromStart < l.fadeInTicks) g *= fromStart / l.fadeInTicks;
  if (l.fadeOutTicks > 0 && toEnd < l.fadeOutTicks) g *= toEnd / l.fadeOutTicks;
  return Math.max(0, Math.min(1, g));
}

/** Source media time (seconds) shown by a layer at project frame `f`. */
export function sourceTimeSec(l: { startTicks: Ticks; inTicks: Ticks }, f: number, fps: number): number {
  return (l.inTicks + (f - l.startTicks)) / fps;
}
