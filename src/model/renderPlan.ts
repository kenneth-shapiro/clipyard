/**
 * Render plan: the frozen, platform-neutral instructions sent to the Rust render orchestrator.
 * It is compiled from the same Composition the preview draws. The Rust side validates it again
 * and turns it into an FFmpeg filter graph.
 */
import type { Composition, LayerTransition, Rect } from './composition';
import type { ProjectDoc } from './types';

export const RENDER_PLAN_VERSION = 2;
export const MAX_EXPORT_SEC = 3 * 60 * 60;

export interface PlanVideoLayer {
  kind: 'video' | 'image' | 'solid';
  /** Media file (the reversed copy for reversed clips); empty for solid layers. */
  path: string;
  /** Solid layer colour. */
  color: string | null;
  startTicks: number;
  endTicks: number;
  /** Media time at the layer start (seconds). */
  srcStartSec: number;
  /** Media seconds per timeline second; 0 = freeze frame. */
  rate: number;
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
}

export interface RenderOutput {
  path: string;
  /** x264 constant rate factor (lower = better quality). */
  crf: number;
  preset: 'veryfast' | 'faster' | 'medium';
  audioBitrateK: number;
}

export interface RenderPlan {
  version: typeof RENDER_PLAN_VERSION;
  width: number;
  height: number;
  fps: number;
  durationTicks: number;
  background: string;
  video: PlanVideoLayer[];
  audio: PlanAudioLayer[];
  overlays: PlanOverlay[];
  output: RenderOutput;
}

export interface RasterizedOverlay {
  box: Rect;
  pngBase64?: string;
  pngPath?: string;
}

export type QualityPreset = 'high' | 'standard' | 'draft';

export function outputSettings(path: string, q: QualityPreset): RenderOutput {
  switch (q) {
    case 'high':
      return { path, crf: 18, preset: 'medium', audioBitrateK: 192 };
    case 'standard':
      return { path, crf: 21, preset: 'faster', audioBitrateK: 192 };
    case 'draft':
      return { path, crf: 28, preset: 'veryfast', audioBitrateK: 128 };
  }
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
  const overlays: PlanOverlay[] = [];
  for (const o of comp.overlays) {
    const r = rasterized.get(o.id);
    if (!r) throw new Error(`Overlay ${o.id} was not rasterised.`);
    if (r.box.w < 1 || r.box.h < 1) continue;
    overlays.push({
      id: o.id,
      startTicks: o.startTicks,
      endTicks: o.endTicks,
      x: r.box.x,
      y: r.box.y,
      w: r.box.w,
      h: r.box.h,
      pngBase64: r.pngBase64,
      pngPath: r.pngPath,
    });
  }
  return {
    version: RENDER_PLAN_VERSION,
    width: comp.width,
    height: comp.height,
    fps: comp.fps,
    durationTicks: comp.durationTicks,
    background: comp.background,
    video: comp.video.map((l) => ({
      kind: l.kind,
      path: l.kind === 'solid' ? '' : pathOf(l.assetId, l.reversed),
      color: l.color,
      startTicks: l.startTicks,
      endTicks: l.endTicks,
      srcStartSec: l.srcStartSec,
      rate: l.rate,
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
    })),
    audio: comp.audio.map((l) => ({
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
    })),
    overlays,
    output,
  };
}
