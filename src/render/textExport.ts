/**
 * Text for the export: each text becomes one PNG (nothing changes inside it) or a sheet of its
 * states (word highlight, typewriter) that FFmpeg switches between at exact frames, drawn at the
 * largest scale its animation reaches. Very long changing text is split into several sheets.
 *
 * Captions come one after another, so runs of them share one sheet (one FFmpeg input for up to
 * 60 captions, with an empty cell between them): long videos with auto captions stay well inside
 * the export's input limit. Moving captions are drawn centred in their cell and placed by their
 * own keyframes, so they move about their own centre exactly as in the preview.
 */
import { overlayRuns, type OverlayItem, type OverlayMotion, type OverlayState, type Rect } from '../model/composition';
import { keyframeValue } from '../model/keyframes';
import { MAX_TEXT_KEYS } from '../model/textAnimations';
import type { PlanOverlay, PlanSprite, RasterizedOverlay } from '../model/renderPlan';
import type { Keyframe } from '../model/types';
import { drawText, layoutText, rasterizeOverlay, rasterizeSprite, SPRITE_MAX_SIDE, spriteCapacity, type TextLayout } from './textRaster';

export async function rasterizeForExport(o: OverlayItem): Promise<RasterizedOverlay> {
  const scale = o.motion ? Math.max(1, o.motion.sMax) : 1;
  const { states, runs } = overlayRuns(o);
  if (states.length <= 1 && scale === 1 && states[0]?.word === -1 && !states[0]?.reveal) return rasterizeOverlay(o.spec);
  const box = layoutText(o.spec).box;
  const capacity = spriteCapacity(Math.ceil(box.w * scale), Math.ceil(box.h * scale));
  // Pieces of consecutive runs, each using at most `capacity` distinct states.
  const pieces: Array<{ from: number; to: number; runs: Array<[number, number]> }> = [];
  let cur: Array<[number, number]> = [];
  let used = new Set<number>();
  const dur = o.endTicks - o.startTicks;
  for (const run of runs) {
    if (!used.has(run[1]) && used.size >= capacity) {
      pieces.push({ from: cur[0][0], to: run[0], runs: cur });
      cur = [];
      used = new Set();
    }
    used.add(run[1]);
    cur.push(run);
  }
  if (cur.length) pieces.push({ from: cur[0][0], to: dur, runs: cur });
  const sheets = [];
  for (const pc of pieces) {
    const order = [...new Set(pc.runs.map(([, s]) => s))];
    const cell = new Map(order.map((s, i) => [s, i]));
    const r = await rasterizeSprite(o, order.map((s) => states[s]), scale);
    const sprite: PlanSprite = { cols: r.cols, cellW: r.cellW, cellH: r.cellH, runs: pc.runs.map(([f, s]) => [f - pc.from, cell.get(s)!]) };
    sheets.push({ fromTicks: pc.from, toTicks: pc.to, pngBase64: r.pngBase64, sprite });
  }
  if (sheets.length === 1) return { box, pngBase64: sheets[0].pngBase64, sprite: sheets[0].sprite };
  return { box, pieces: sheets };
}

/** Captions on one sheet. */
export const CAPTIONS_PER_SHEET = 60;

interface Prepared {
  o: OverlayItem;
  layout: TextLayout;
  states: OverlayState[];
  runs: Array<[number, number]>;
}

/**
 * Rasterise every text and caption for the export. Captions that follow each other (no overlap)
 * share sheets; the first caption of a group carries the group's plan overlay, the others none.
 */
export async function rasterizeTextForExport(overlays: OverlayItem[]): Promise<Map<string, RasterizedOverlay>> {
  const out = new Map<string, RasterizedOverlay>();
  for (const o of overlays) if (o.kind !== 'caption') out.set(o.id, await rasterizeForExport(o));
  const captions = overlays.filter((o) => o.kind === 'caption').sort((a, b) => a.startTicks - b.startTicks);
  let group: Prepared[] = [];
  const flush = async () => {
    if (group.length === 1) out.set(group[0].o.id, await rasterizeForExport(group[0].o));
    else if (group.length > 1) {
      const plan = await rasterizeCaptionGroup(group);
      out.set(group[0].o.id, { box: group[0].layout.box, planOverlays: [plan] });
      for (const g of group.slice(1)) out.set(g.o.id, { box: g.layout.box, planOverlays: [] });
    }
    group = [];
  };
  for (const o of captions) {
    const p: Prepared = { o, layout: layoutText(o.spec), ...overlayRuns(o) };
    if (group.length) {
      const all = [...group, p];
      const scale = sheetScale(all);
      const cw = Math.ceil(Math.max(...all.map((g) => g.layout.box.w)) * scale);
      const ch = Math.ceil(Math.max(...all.map((g) => g.layout.box.h)) * scale);
      const cells = 1 + all.reduce((n, g) => n + g.states.length, 0);
      const keys = all.reduce((n, g) => n + motionKeyCount(g.o.motion), 0);
      const overlaps = o.startTicks < group[group.length - 1].o.endTicks;
      const sameMotion = !!o.motion === !!group[0].o.motion;
      if (overlaps || !sameMotion || all.length > CAPTIONS_PER_SHEET || cells > spriteCapacity(cw, ch) || keys > MAX_TEXT_KEYS - 4 * all.length) await flush();
    }
    group.push(p);
  }
  await flush();
  return out;
}

const sheetScale = (g: Prepared[]) => Math.max(1, ...g.map((p) => (p.o.motion ? p.o.motion.sMax : 1)));
const motionKeyCount = (m: OverlayMotion | null) => (m ? Math.max(...(['x', 'y', 'scale', 'rotation', 'opacity'] as const).map((k) => m[k]?.length ?? 0)) + 2 : 0);

/** One sheet (and plan overlay) for consecutive captions, with an empty cell for the gaps between them. */
async function rasterizeCaptionGroup(group: Prepared[]): Promise<PlanOverlay> {
  const g0 = group[0].o.startTicks;
  const end = group[group.length - 1].o.endTicks;
  const moving = !!group[0].o.motion;
  const scale = sheetScale(group);
  const cellW0 = Math.max(...group.map((g) => g.layout.box.w));
  const cellH0 = Math.max(...group.map((g) => g.layout.box.h));
  // Captions share their anchor: centred across, bottom on the same line.
  const spec = group[0].o.spec;
  const cell: Rect = { x: Math.round(spec.anchorX - cellW0 / 2), y: Math.round(spec.anchorY - cellH0), w: cellW0, h: cellH0 };
  const cx = cell.x + cell.w / 2;
  const cy = cell.y + cell.h / 2;
  // Where each caption's box sits in the cell: as placed (still captions), or centred (moving ones).
  const place = (b: Rect) => (moving ? { x: (cellW0 - b.w) / 2, y: (cellH0 - b.h) / 2 } : { x: b.x - cell.x, y: b.y - cell.y });

  // Cells: 0 is empty, then every caption's states.
  const cells: Array<{ g: Prepared; state: OverlayState } | null> = [null];
  const runs: Array<[number, number]> = [];
  const push = (frame: number, c: number) => {
    if (runs.length && runs[runs.length - 1][0] === frame) runs[runs.length - 1][1] = c;
    else if (!runs.length || runs[runs.length - 1][1] !== c) runs.push([frame, c]);
  };
  push(0, 0);
  for (const g of group) {
    const first = cells.length;
    g.states.forEach((state) => cells.push({ g, state }));
    const off = g.o.startTicks - g0;
    for (const [k, s] of g.runs) push(off + k, first + s);
    if (g.o.endTicks < end) push(g.o.endTicks - g0, 0);
  }

  // Movement: each caption's own keyframes, shifted to the group's time and offset to its place.
  let motion: PlanOverlay['motion'] = null;
  if (moving) {
    const props = ['x', 'y', 'scale', 'rotation', 'opacity'] as const;
    const still = { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 };
    const tracks: Record<(typeof props)[number], Keyframe[]> = { x: [], y: [], scale: [], rotation: [], opacity: [] };
    for (const g of group) {
      const m = g.o.motion!;
      const off = g.o.startTicks - g0;
      const dur = g.o.endTicks - g.o.startTicks;
      const b = g.layout.box;
      const shift = { x: b.x + b.w / 2 - cx, y: b.y + b.h / 2 - cy };
      for (const prop of props) {
        const own = m[prop];
        const add = prop === 'x' || prop === 'y' ? shift[prop] : 0;
        const at = (k: number) => (own ? keyframeValue(own, k) : still[prop]) + add;
        const keys = new Map<number, Keyframe>();
        keys.set(0, { t: 0, v: at(0), ease: own?.find((kf) => kf.t === 0)?.ease ?? 'linear' });
        for (const kf of own ?? []) if (kf.t > 0 && kf.t < dur - 1) keys.set(kf.t, { ...kf, v: kf.v + add });
        if (dur > 1) keys.set(dur - 1, { t: dur - 1, v: at(dur - 1), ease: 'linear' });
        for (const kf of [...keys.values()].sort((a, b2) => a.t - b2.t)) tracks[prop].push({ ...kf, t: kf.t + off, v: Math.round(kf.v * 100) / 100 });
      }
    }
    const used = (k: (typeof props)[number]) => tracks[k].some((kf) => kf.v !== still[k]);
    motion = {
      x: used('x') ? tracks.x : null,
      y: used('y') ? tracks.y : null,
      scale: used('scale') ? tracks.scale : null,
      rotation: used('rotation') ? tracks.rotation : null,
      opacity: used('opacity') ? tracks.opacity : null,
      sMax: scale,
      originTicks: g0,
    };
    if (!motion.x && !motion.y && !motion.scale && !motion.rotation && !motion.opacity) motion = null;
  }

  // Draw the sheet.
  const cellW = Math.max(1, Math.ceil(cellW0 * scale));
  const cellH = Math.max(1, Math.ceil(cellH0 * scale));
  const cols = Math.max(1, Math.min(cells.length, Math.floor(SPRITE_MAX_SIDE / cellW)));
  const canvas = document.createElement('canvas');
  canvas.width = cellW * cols;
  canvas.height = cellH * Math.ceil(cells.length / cols);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is unavailable for text rendering.');
  cells.forEach((c, i) => {
    if (!c) return;
    const b = c.g.layout.box;
    const at = place(b);
    ctx.save();
    ctx.translate((i % cols) * cellW, Math.floor(i / cols) * cellH);
    ctx.beginPath();
    ctx.rect(0, 0, cellW, cellH);
    ctx.clip();
    ctx.scale(scale, scale);
    ctx.translate(at.x - b.x, at.y - b.y);
    drawText(ctx, c.g.o.spec, c.g.layout, c.state, c.g.o.highlight);
    ctx.restore();
  });
  const blob: Blob = await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode caption sheet.'))), 'image/png'));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return {
    id: `${group[0].o.id}+${group.length}`,
    startTicks: g0,
    endTicks: end,
    ...cell,
    pngBase64: btoa(bin),
    sprite: { cols, cellW, cellH, runs },
    motion,
  };
}
