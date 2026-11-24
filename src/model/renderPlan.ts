/**
 * Render plan: the frozen, platform-neutral instructions sent to the Rust render orchestrator.
 * It is compiled from the same Composition the preview draws. The Rust side validates it again
 * and turns it into an FFmpeg filter graph.
 */
import type { BlurFill, Composition, LayerEffects, LayerMotion, LayerTransition, Rect } from './composition';
import type { Keyframe, ProjectDoc } from './types';

export const RENDER_PLAN_VERSION = 3;
export const MAX_EXPORT_SEC = 3 * 60 * 60;

/** Mask image rasterised by the shared mask renderer at the layer's processing size. */
export interface PlanImage {
  pngBase64?: string;
  /** Alternative to `pngBase64` for headless/CLI renders. */
  pngPath?: string;
}

export interface PlanEffects extends Omit<LayerEffects, 'mask'> {
  mask: PlanImage | null;
}

export interface PlanVideoLayer {
  kind: 'video' | 'image' | 'solid' | 'color';
  /** Media file (the reversed copy for reversed clips); empty for solid and colour layers. */
  path: string;
  /** Solid / colour layer colour. */
  color: string | null;
  startTicks: number;
  endTicks: number;
  /** Media time at the layer start (seconds). */
  srcStartSec: number;
  /** Media seconds per timeline second; 0 = freeze frame. */
  rate: number;
  /** Frames at the layer start that repeat its first frame (a transition past the footage's start). */
  holdInTicks: number;
  crop: Rect;
  size: { w: number; h: number };
  rect: Rect;
  rotation: number;
  flipH: boolean;
  flipV: boolean;
  opacity: number;
  fadeInTicks: number;
  fadeOutTicks: number;
  transIn: LayerTransition | null;
  transOut: LayerTransition | null;
  motion: LayerMotion | null;
  effects: PlanEffects | null;
  blurFill: BlurFill | null;
}

export interface PlanAudioLayer {
  /** Media file (the reversed copy for reversed clips). */
  path: string;
  startTicks: number;
  endTicks: number;
  srcStartSec: number;
  rate: number;
  keepPitch: boolean;
  /** Linear gain 0..MAX_GAIN. */
  volume: number;
  fadeInTicks: number;
  fadeOutTicks: number;
  /** Noise reduction 0 (off) – 3 (strong). */
  denoise: number;
  /** Volume keyframes (replace `volume`), or null. */
  volumeKeys: Keyframe[] | null;
}

export interface PlanOverlay {
  id: string;
  startTicks: number;
  endTicks: number;
  x: number;
  y: number;
  w: number;
  h: number;
  /** PNG bytes (base64) rasterised by the shared text renderer. */
  pngBase64?: string;
  /** Alternative to `pngBase64` for headless/CLI renders. */
  pngPath?: string;
  /** The PNG is a sheet of states (word highlight, typewriter), switched at exact frames. */
  sprite?: PlanSprite | null;
  /** In / Out / Loop movement. */
  motion?: PlanOverlayMotion | null;
}

/** A sheet of equally sized cells, left to right then top to bottom. */
export interface PlanSprite {
  cols: number;
  cellW: number;
  cellH: number;
  /** `[frame, cell]`: from that frame of the overlay (0 first) the cell is shown. */
  runs: Array<[number, number]>;
}

/** Text movement: keyframes (frames from `originTicks`) of offsets in pixels, scale, degrees, opacity. */
export interface PlanOverlayMotion {
  x: Keyframe[] | null;
  y: Keyframe[] | null;
  scale: Keyframe[] | null;
  rotation: Keyframe[] | null;
  opacity: Keyframe[] | null;
  /** The cells are drawn at this scale (the largest the animation reaches). */
  sMax: number;
  /** Timeline frame the keyframe times count from (the text's start). */
  originTicks: number;
}

/** An adjustment layer's colour steps over a time range (applied to the finished video picture). */
export interface PlanAdjustLayer {
  startTicks: number;
  endTicks: number;
  effects: PlanEffects;
}

export type QualityPreset = 'high' | 'standard' | 'draft';
export type ExportFormat = 'mp4' | 'mp3' | 'wav' | 'm4a' | 'gif';
export const AUDIO_FORMATS: readonly ExportFormat[] = ['mp3', 'wav', 'm4a'];
export const isAudioOnly = (f: ExportFormat): boolean => AUDIO_FORMATS.includes(f);
/** Frame rates a GIF can be made at. */
export const GIF_FPS = [10, 15, 20] as const;

export interface RenderOutput {
  path: string;
  format: ExportFormat;
  /** FFmpeg video encoder (`libx264`, `libx265`, `h264_nvenc`, `hevc_amf`, …); unused for audio-only. */
  encoder: string;
  quality: QualityPreset;
  /** Target video bitrate in Mbit/s, or null to encode at the quality preset. */
  bitrateMbps: number | null;
  /** Output frame rate; 0 = the project rate. */
  fps: number;
  /** x264 constant rate factor of the quality preset (lower = better quality). */
  crf: number;
  preset: 'veryfast' | 'faster' | 'medium';
  audioBitrateK: number;
  /** Export only this part of the timeline (project frames, end exclusive). */
  range: { startTicks: number; endTicks: number } | null;
}

export interface RenderPlan {
  version: typeof RENDER_PLAN_VERSION;
  width: number;
  height: number;
  /** Project frame rate (timeline ticks). */
  fps: number;
  durationTicks: number;
  background: string;
  video: PlanVideoLayer[];
  audio: PlanAudioLayer[];
  adjust: PlanAdjustLayer[];
  overlays: PlanOverlay[];
  output: RenderOutput;
}

export interface RasterizedOverlay {
  box: Rect;
  pngBase64?: string;
  pngPath?: string;
  sprite?: PlanSprite | null;
  /** Long changing text drawn as several sheets, each for its own stretch of frames (from the text's start). */
  pieces?: Array<{ fromTicks: number; toTicks: number; pngBase64: string; sprite: PlanSprite }>;
  /** Ready-made plan overlays to use instead (captions sharing a sheet: the group's first caption carries it, the others none). */
  planOverlays?: PlanOverlay[];
}

const X264: Record<QualityPreset, { crf: number; preset: RenderOutput['preset']; audioBitrateK: number }> = {
  high: { crf: 18, preset: 'medium', audioBitrateK: 192 },
  standard: { crf: 21, preset: 'faster', audioBitrateK: 192 },
  draft: { crf: 28, preset: 'veryfast', audioBitrateK: 128 },
};

/** Output settings for a quality preset (H.264 MP4 at the project rate unless `extra` says otherwise). */
export function outputSettings(path: string, q: QualityPreset, extra: Partial<RenderOutput> = {}): RenderOutput {
  return { path, format: 'mp4', encoder: 'libx264', quality: q, bitrateMbps: null, fps: 0, range: null, ...X264[q], ...extra };
}

/** Frames the exported file will have. */
export function exportFrameCount(plan: Pick<RenderPlan, 'fps' | 'durationTicks' | 'output'>): number {
  const r = plan.output.range;
  const len = r ? r.endTicks - r.startTicks : plan.durationTicks;
  const out = plan.output.fps || plan.fps;
  return out === plan.fps ? len : Math.max(1, Math.round((len * out) / plan.fps));
}

/** Problems that block export, as user-facing sentences. */
export function exportProblems(doc: ProjectDoc, offlineAssetIds: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  if (doc.project.durationTicks <= 0) problems.push('The timeline is empty. Add at least one clip, text or caption.');
  if (doc.project.durationTicks / doc.project.fps > MAX_EXPORT_SEC) problems.push('Exports are limited to 3 hours.');
  const used = new Set(doc.clips.map((c) => c.assetId));
  const offline = doc.assets.filter((a) => used.has(a.id) && offlineAssetIds.has(a.id));
  if (offline.length) {
    problems.push(`${offline.length === 1 ? 'One media file is' : `${offline.length} media files are`} offline (${offline
      .map((a) => a.name)
      .slice(0, 3)
      .join(', ')}${offline.length > 3 ? '…' : ''}). Relink before exporting.`);
  }
  return problems;
}

/** Assets whose reversed copy the export needs (one per asset, shared by every reversed clip). */
export function reversedAssetsNeeded(comp: Composition): string[] {
  const ids = new Set<string>();
  for (const l of comp.video) if (l.reversed) ids.add(l.assetId);
  for (const l of comp.audio) if (l.reversed) ids.add(l.assetId);
  return [...ids];
}

export function buildRenderPlan(
  doc: ProjectDoc,
  comp: Composition,
  rasterized: ReadonlyMap<string, RasterizedOverlay>,
  output: RenderOutput,
  reversedPaths: ReadonlyMap<string, string> = new Map(),
  masks: ReadonlyMap<string, PlanImage> = new Map(),
): RenderPlan {
  const assets = new Map(doc.assets.map((a) => [a.id, a]));
  const pathOf = (id: string, reversed = false) => {
    const a = assets.get(id);
    if (!a) throw new Error(`Asset ${id} is missing from the project.`);
    if (reversed) {
      const p = reversedPaths.get(id);
      if (!p) throw new Error(`The reversed copy of “${a.name}” is not ready yet.`);
      return p;
    }
    return a.localPath; // export always uses the original, never the proxy
  };
  const range = output.range;
  // Layers entirely outside the exported range are left out (they would only cost decoding time).
  const inRange = (l: { startTicks: number; endTicks: number }) => !range || (l.endTicks > range.startTicks && l.startTicks < range.endTicks);
  const audioOnly = isAudioOnly(output.format);
  const overlays: PlanOverlay[] = [];
  for (const o of audioOnly ? [] : comp.overlays) {
    if (!inRange(o)) continue;
    const r = rasterized.get(o.id);
    if (!r) throw new Error(`Overlay ${o.id} was not rasterised.`);
    if (r.planOverlays) {
      for (const po of r.planOverlays) if (inRange(po)) overlays.push(po);
      continue;
    }
    if (r.box.w < 1 || r.box.h < 1) continue;
    const motion: PlanOverlayMotion | null = o.motion ? { ...o.motion, originTicks: o.startTicks } : null;
    const base = { x: r.box.x, y: r.box.y, w: r.box.w, h: r.box.h, motion };
    if (r.pieces?.length) {
      r.pieces.forEach((pc, i) => {
        const piece = { startTicks: o.startTicks + pc.fromTicks, endTicks: o.startTicks + pc.toTicks };
        if (inRange(piece)) overlays.push({ id: `${o.id}.${i}`, ...piece, ...base, pngBase64: pc.pngBase64, sprite: pc.sprite });
      });
      continue;
    }
    overlays.push({ id: o.id, startTicks: o.startTicks, endTicks: o.endTicks, ...base, pngBase64: r.pngBase64, pngPath: r.pngPath, sprite: r.sprite ?? null });
  }
  return {
    version: RENDER_PLAN_VERSION,
    width: comp.width,
    height: comp.height,
    fps: comp.fps,
    durationTicks: comp.durationTicks,
    background: comp.background,
    video: (audioOnly ? [] : comp.video.filter(inRange)).map((l) => {
      let effects: PlanEffects | null = null;
      if (l.effects) {
        const { mask, ...rest } = l.effects;
        let image: PlanImage | null = null;
        if (mask) {
          image = masks.get(l.clipId) ?? null;
          if (!image) throw new Error(`The mask of clip ${l.clipId} was not rasterised.`);
        }
        effects = { ...rest, mask: image };
      }
      return {
        kind: l.kind,
        path: l.kind === 'solid' || l.kind === 'color' ? '' : pathOf(l.assetId, l.reversed),
        color: l.color,
        startTicks: l.startTicks,
        endTicks: l.endTicks,
        srcStartSec: l.srcStartSec,
        rate: l.rate,
        // Repeats at the end need nothing: the graph clones the last frame once the footage ends.
        holdInTicks: l.holdInTicks,
        crop: l.crop,
        size: l.size,
        rect: l.rect,
        rotation: l.rotation,
        flipH: l.flipH,
        flipV: l.flipV,
        opacity: l.opacity,
        fadeInTicks: l.fadeInTicks,
        fadeOutTicks: l.fadeOutTicks,
        transIn: l.transIn,
        transOut: l.transOut,
        motion: l.motion,
        effects,
        blurFill: l.blurFill,
      };
    }),
    adjust: (audioOnly ? [] : comp.adjust.filter(inRange)).map((a) => ({ startTicks: a.startTicks, endTicks: a.endTicks, effects: { ...a.effects, key: null, mask: null } })),
    audio: (output.format === 'gif' ? [] : comp.audio.filter(inRange)).map((l) => ({
      path: pathOf(l.assetId, l.reversed),
      startTicks: l.startTicks,
      endTicks: l.endTicks,
      srcStartSec: l.srcStartSec,
      rate: l.rate,
      keepPitch: l.keepPitch,
      volume: l.volume,
      fadeInTicks: l.fadeInTicks,
      fadeOutTicks: l.fadeOutTicks,
      denoise: l.denoise,
      volumeKeys: l.volumeKeys,
    })),
    overlays,
    output: { ...output, fps: output.fps > 0 ? output.fps : comp.fps },
  };
}
