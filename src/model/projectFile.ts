/**
 * Versioned project file (`*.clipyard`, JSON). Stores the edit decision list and REFERENCES to
 * media (absolute + relative path + content hash) — never media bytes.
 *
 * Version history:
 *   1 — initial format.
 *   2 — clip speed, freeze frames, reverse, opacity, rotation & mirroring, picture fades, detached
 *       audio, noise reduction, transition kinds with direction; waveform path for video assets.
 *   3 — keyframes, colour adjustments, LUTs, chroma key, masks, blurred backgrounds; more canvas shapes.
 *   4 — transitions play across the cut instead of overlapping their clips (old overlaps become
 *       cuts at their middle; nothing looks different).
 *   5 — preset clip animations (In / Out / Combo).
 *   6 — full text style for text and captions (font, italic, underline, case, spacing, outline,
 *       shadow, background), text animations (In / Out / Loop), caption word timings, word
 *       highlight and per-caption style changes.
 * To change the format: bump PROJECT_FILE_VERSION and add a step to MIGRATIONS that upgrades
 * the previous version's raw JSON in place.
 */
import { z } from 'zod';
import { animPreset, NO_ANIMATIONS } from './animations';
import { emptyKeyframes, KEYFRAME_PROPS, MAX_KEYFRAME_OFFSET, MAX_KEYFRAMES } from './keyframes';
import { filterById, NEUTRAL_ADJUST } from './look';
import {
  clipDefaults,
  clipDuration,
  computeDuration,
  DEFAULT_CANVAS,
  DEFAULT_TRANSFORM,
  MAX_ADJUSTMENTS,
  MAX_MASK_TEXT,
  KEYFRAME_RANGE,
  layoutProblem,
  MASK_SHAPES,
  MAX_GAIN,
  MAX_SPEED,
  MIN_SPEED,
  TRANSITION_DIRECTIONS,
  TRANSITION_KINDS,
  trackClips,
  trackKindFor,
} from './ops';
import { NO_TEXT_ANIMATIONS, textAnimPreset } from './textAnimations';
import { DEFAULT_SHADOW, defaultTextStyle, STYLE_LIMITS } from './textStyle';
import { durationSecToTicks, SUPPORTED_FPS } from './ticks';
import type { AnimSlot, KeyframeProp, ProjectDoc, TextAnimSlot, TextStyle } from './types';

export const PROJECT_FILE_FORMAT = 'clipyard.project';
export const PROJECT_FILE_VERSION = 6;
export const PROJECT_FILE_EXTENSION = 'clipyard';
export const MAX_PROJECT_BYTES = 50 * 1024 * 1024;

export class ProjectFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectFileError';
  }
}

type RawFile = { format?: unknown; version?: unknown; [k: string]: unknown };
type RawRecord = Record<string, unknown>;
const isRecord = (v: unknown): v is RawRecord => !!v && typeof v === 'object' && !Array.isArray(v);

const MIGRATIONS: Record<number, (raw: RawFile) => RawFile> = {
  // 1 → 2: new clip fields take their defaults; crossfades gain a direction; assets gain wavePath.
  1: (raw) => {
    const doc = isRecord(raw.doc) ? { ...raw.doc } : raw.doc;
    if (isRecord(doc)) {
      if (Array.isArray(doc.clips)) {
        doc.clips = doc.clips.map((c: unknown) => {
          if (!isRecord(c)) return c;
          const transform = isRecord(c.transform) ? c.transform : {};
          const transitionIn = isRecord(c.transitionIn) ? { direction: 'left', ...c.transitionIn } : null;
          return { ...clipDefaults(), ...c, transform: { ...DEFAULT_TRANSFORM, ...transform }, transitionIn };
        });
      }
      if (Array.isArray(doc.assets)) doc.assets = doc.assets.map((a: unknown) => (isRecord(a) ? { wavePath: null, ...a } : a));
    }
    return { ...raw, version: 2, doc };
  },
  // 2 → 3: clips gain keyframes, a filter, colour, LUT, chroma key, mask, canvas fill and stretch
  // (all off); projects gain adjustment layers (none).
  2: (raw) => {
    const doc = isRecord(raw.doc) ? { ...raw.doc } : raw.doc;
    if (isRecord(doc)) {
      if (Array.isArray(doc.clips)) {
        doc.clips = doc.clips.map((c: unknown) =>
          isRecord(c)
            ? {
                ...c,
                transform: { ...(isRecord(c.transform) ? c.transform : {}), stretch: 1 },
                keyframes: emptyKeyframes(),
                filter: null,
                color: { ...NEUTRAL_ADJUST },
                lut: null,
                chromaKey: null,
                mask: null,
                canvas: { ...DEFAULT_CANVAS },
              }
            : c,
        );
      }
      doc.adjustments = [];
    }
    return { ...raw, version: 3, doc };
  },
  // 3 → 4: a transition no longer overlaps its clips; it plays across the cut. Each old overlap of
  // d frames becomes a cut at its middle with both clips trimmed back to it; the trimmed frames are
  // the footage the transition plays past the cut, so every frame shows exactly as before and the
  // timeline keeps its length.
  3: (raw) => {
    const doc = isRecord(raw.doc) ? { ...raw.doc } : raw.doc;
    if (isRecord(doc) && Array.isArray(doc.clips)) {
      const clips = doc.clips.map((c: unknown) => (isRecord(c) ? { ...c } : c));
      const byTrack = new Map<unknown, RawRecord[]>();
      for (const c of clips) {
        if (!isRecord(c) || !isNum(c.startTicks)) continue;
        byTrack.set(c.trackId, [...(byTrack.get(c.trackId) ?? []), c]);
      }
      for (const list of byTrack.values()) {
        list.sort((a, b) => (a.startTicks as number) - (b.startTicks as number));
        for (let i = 1; i < list.length; i++) {
          const t = list[i].transitionIn;
          if (!isRecord(t) || !isNum(t.durationTicks) || t.durationTicks < 1) continue;
          const before = Math.floor(t.durationTicks / 2);
          trimRawClip(list[i - 1], 'end', t.durationTicks - before);
          trimRawClip(list[i], 'start', before);
        }
      }
      doc.clips = clips;
    }
    return { ...raw, version: 4, doc };
  },
  // 4 → 5: clips gain preset animations (none).
  4: (raw) => {
    const doc = isRecord(raw.doc) ? { ...raw.doc } : raw.doc;
    if (isRecord(doc) && Array.isArray(doc.clips)) {
      doc.clips = doc.clips.map((c: unknown) => (isRecord(c) ? { ...c, anim: NO_ANIMATIONS() } : c));
    }
    return { ...raw, version: 5, doc };
  },
  // 5 → 6: text and captions get the full text style (CapCut's Text › Basic) and animations;
  // captions keep word timings and their own style changes. Old looks convert exactly: the
  // backing box becomes a background (40 % padding, 0.22 roundness), no box means the soft shadow.
  5: (raw) => {
    const doc = isRecord(raw.doc) ? { ...raw.doc } : raw.doc;
    if (isRecord(doc)) {
      const legacy = (o: Record<string, unknown>, bold: boolean): TextStyle =>
        defaultTextStyle(isNum(o.fontSize) ? o.fontSize : 48, {
          bold,
          color: typeof o.color === 'string' ? o.color : '#ffffff',
          align: o.align === 'left' || o.align === 'right' ? o.align : 'center',
          background: typeof o.boxColor === 'string' ? { color: o.boxColor, opacity: isNum(o.boxOpacity) ? o.boxOpacity : 0.6, roundness: 0.22, padding: 40 } : null,
          shadow: typeof o.boxColor === 'string' ? null : { ...DEFAULT_SHADOW },
        });
      if (Array.isArray(doc.textOverlays)) {
        doc.textOverlays = doc.textOverlays.map((t: unknown) => {
          if (!isRecord(t)) return t;
          const { fontSize: _f, color: _c, bold, align: _a, boxColor: _b, boxOpacity: _o, ...rest } = t;
          return { ...rest, style: legacy(t, bold !== false), anim: NO_TEXT_ANIMATIONS() };
        });
      }
      if (Array.isArray(doc.captions)) doc.captions = doc.captions.map((c: unknown) => (isRecord(c) ? { ...c, words: null, style: null } : c));
      if (isRecord(doc.captionStyle)) {
        const s = doc.captionStyle;
        doc.captionStyle = { enabled: s.enabled, bottomMargin: s.bottomMargin, style: legacy(s, true), highlight: null, anim: NO_TEXT_ANIMATIONS() };
      }
    }
    return { ...raw, version: 6, doc };
  },
};

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const r6 = (v: number) => Math.round(v * 1e6) / 1e6;

/**
 * Remove `n` frames from one end of a clip in a raw (pre-validation) project, the way the trim
 * tools do: the source point under that end moves (the in-point for a reversed clip's end), a freeze
 * frame gets shorter, keyframes stay on their content, and fades shrink to fit.
 */
function trimRawClip(c: RawRecord, end: 'start' | 'end', n: number) {
  if (n <= 0) return;
  const speed = isNum(c.speed) && c.speed > 0 ? c.speed : 1;
  if (isNum(c.freezeTicks)) c.freezeTicks -= n;
  else if (isNum(c.inTicks) && isNum(c.outTicks)) {
    // Start: forward clips move their in-point, reversed ones their out-point; the end mirrors it.
    if ((end === 'start') !== (c.reversed === true)) c.inTicks = r6(c.inTicks + n * speed);
    else c.outTicks = r6(c.outTicks - n * speed);
  }
  if (end === 'start') {
    if (isNum(c.startTicks)) c.startTicks += n;
    if (isRecord(c.keyframes)) {
      const kf: RawRecord = {};
      for (const [p, list] of Object.entries(c.keyframes)) {
        kf[p] = Array.isArray(list) ? list.map((k: unknown) => (isRecord(k) && isNum(k.t) ? { ...k, t: k.t - n } : k)) : list;
      }
      c.keyframes = kf;
    }
  }
  const dur = isNum(c.freezeTicks) ? c.freezeTicks : isNum(c.inTicks) && isNum(c.outTicks) ? Math.round((c.outTicks - c.inTicks) / speed) : null;
  if (dur === null) return;
  for (const [a, b] of [['fadeInTicks', 'fadeOutTicks'], ['videoFadeInTicks', 'videoFadeOutTicks']] as const) {
    if (!isNum(c[a]) || !isNum(c[b])) continue;
    c[a] = Math.min(c[a] as number, dur);
    c[b] = Math.min(c[b] as number, dur - (c[a] as number));
  }
}

const tick = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const id = z.string().min(1).max(80).regex(/^[A-Za-z0-9_-]+$/);
const path = z.string().max(4096);
const frac = (lo: number, hi: number) => z.number().finite().min(lo).max(hi);

const ProjectSchema = z.object({
  id,
  name: z.string().min(1).max(120),
  width: z.number().int().min(16).max(7680),
  height: z.number().int().min(16).max(7680),
  fps: z.number().int().refine((v) => (SUPPORTED_FPS as readonly number[]).includes(v), 'Unsupported frame rate'),
  durationTicks: tick,
  aspect: z.enum(['9:16', '16:9', '1:1', '4:5', '4:3', '3:4', '21:9', '2:1']),
  background: hex,
  createdAt: z.string().max(64),
  isSample: z.boolean(),
});

const AssetSchema = z.object({
  id,
  name: z.string().min(1).max(260),
  localPath: path.min(1),
  relativePath: path.nullable(),
  hash: z.string().max(200),
  kind: z.enum(['video', 'audio', 'image']),
  durationSec: z.number().finite().nonnegative(),
  durationTicks: tick,
  width: z.number().int().nonnegative().max(16384),
  height: z.number().int().nonnegative().max(16384),
  codec: z.string().max(64),
  audioCodec: z.string().max(64).nullable(),
  hasVideo: z.boolean(),
  hasAudio: z.boolean(),
  sourceFps: z.number().finite().positive().nullable(),
  sizeBytes: z.number().nonnegative(),
  proxyPath: path.nullable(),
  thumbPath: path.nullable(),
  stripPath: path.nullable(),
  wavePath: path.nullable(),
});

const TrackSchema = z.object({
  id,
  projectId: id,
  kind: z.enum(['video', 'audio']),
  order: z.number().int().min(0).max(100),
  muted: z.boolean(),
  name: z.string().min(1).max(60),
});

const sourcePoint = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER);

const keyframeTrack = (prop: KeyframeProp) =>
  z
    .array(
      z.object({
        t: z.number().int().min(-MAX_KEYFRAME_OFFSET).max(MAX_KEYFRAME_OFFSET),
        v: frac(KEYFRAME_RANGE[prop][0], KEYFRAME_RANGE[prop][1] + 1e-9),
        ease: z.enum(['linear', 'smooth']),
      }),
    )
    .max(MAX_KEYFRAMES)
    .refine((list) => list.every((k, i) => i === 0 || k.t > list[i - 1].t), 'keyframes must be in time order');

const KeyframesSchema = z.object(Object.fromEntries(KEYFRAME_PROPS.map((p) => [p, keyframeTrack(p)])) as Record<KeyframeProp, ReturnType<typeof keyframeTrack>>);

const unit = frac(-1, 1);
const ColorSchema = z.object({
  temperature: unit,
  tint: unit,
  saturation: unit,
  exposure: unit,
  contrast: unit,
  highlights: unit,
  shadows: unit,
  whites: unit,
  blacks: unit,
  brilliance: unit,
  sharpen: frac(0, 1),
  clarity: frac(0, 1),
  fade: frac(0, 1),
  vignette: unit,
});
const FilterSchema = z
  .object({ id: z.string().min(1).max(40).refine((v) => !!filterById(v), 'unknown filter'), intensity: frac(0, 1) })
  .nullable();
const LutSchema = z.object({ path: path.min(1), name: z.string().min(1).max(120), intensity: frac(0, 1) }).nullable();

/** One animation slot: a known preset for that slot, at least a frame long. */
const animSchema = (slot: AnimSlot) =>
  z
    .object({
      kind: z.string().refine((k) => animPreset(k)?.slot === slot, `unknown ${slot} animation`),
      durationTicks: tick.min(1),
    })
    .nullable();

const ClipSchema = z.object({
  id,
  trackId: id,
  assetId: id,
  startTicks: tick,
  inTicks: sourcePoint,
  outTicks: sourcePoint,
  speed: frac(MIN_SPEED, MAX_SPEED),
  keepPitch: z.boolean(),
  freezeTicks: tick.min(1).nullable(),
  reversed: z.boolean(),
  transform: z.object({
    x: frac(-1, 2),
    y: frac(-1, 2),
    scale: frac(0.05, 10),
    rotation: frac(-180, 180),
    flipH: z.boolean(),
    flipV: z.boolean(),
    stretch: frac(0.1, 10),
  }),
  crop: z.object({ left: frac(0, 0.9), top: frac(0, 0.9), right: frac(0, 0.9), bottom: frac(0, 0.9) }),
  opacity: frac(0, 1),
  videoFadeInTicks: tick,
  videoFadeOutTicks: tick,
  volume: frac(0, MAX_GAIN + 1e-9),
  muted: z.boolean(),
  fadeInTicks: tick,
  fadeOutTicks: tick,
  denoise: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
  audioDetached: z.boolean(),
  audioOnly: z.boolean(),
  detachedFrom: id.nullable(),
  transitionIn: z
    .object({
      kind: z.enum(TRANSITION_KINDS as [string, ...string[]]),
      durationTicks: tick.min(1),
      direction: z.enum(TRANSITION_DIRECTIONS as [string, ...string[]]),
    })
    .nullable(),
  keyframes: KeyframesSchema,
  filter: FilterSchema,
  color: ColorSchema,
  lut: LutSchema,
  chromaKey: z.object({ color: hex, strength: frac(0, 1), softness: frac(0, 1), despill: z.boolean() }).nullable(),
  mask: z
    .object({
      shape: z.enum(MASK_SHAPES as [string, ...string[]]),
      text: z.string().max(MAX_MASK_TEXT),
      x: frac(-0.5, 1.5),
      y: frac(-0.5, 1.5),
      width: frac(0.01, 3),
      height: frac(0.01, 3),
      rotation: frac(-180, 180),
      feather: frac(0, 1),
      roundness: frac(0, 1),
      invert: z.boolean(),
    })
    .nullable(),
  canvas: z.object({ kind: z.enum(['none', 'color', 'blur']), color: hex, blur: z.union([z.literal(1), z.literal(2), z.literal(3)]) }),
  anim: z.object({ in: animSchema('in'), out: animSchema('out'), combo: animSchema('combo') }),
});

const AdjustmentSchema = z.object({
  id,
  name: z.string().min(1).max(60),
  startTicks: tick,
  endTicks: tick,
  filter: FilterSchema,
  color: ColorSchema,
  lut: LutSchema,
});

const range = (k: keyof typeof STYLE_LIMITS) => frac(STYLE_LIMITS[k][0], STYLE_LIMITS[k][1]);

const TextStyleFields = {
  font: z.string().max(64).regex(/^[\p{L}\p{N} ._'&()-]*$/u),
  fontSize: z.number().int().min(STYLE_LIMITS.fontSize[0]).max(STYLE_LIMITS.fontSize[1]),
  bold: z.boolean(),
  italic: z.boolean(),
  underline: z.boolean(),
  textCase: z.enum(['none', 'upper', 'lower', 'title']),
  color: hex,
  opacity: range('opacity'),
  letterSpacing: range('letterSpacing'),
  lineSpacing: range('lineSpacing'),
  align: z.enum(['left', 'center', 'right']),
  stroke: z.object({ color: hex, width: range('strokeWidth') }).nullable(),
  shadow: z.object({ color: hex, opacity: range('opacity'), blur: range('shadowBlur'), distance: range('shadowDistance'), angle: range('shadowAngle') }).nullable(),
  background: z.object({ color: hex, opacity: range('opacity'), roundness: range('roundness'), padding: range('padding') }).nullable(),
};
const TextStyleSchema = z.object(TextStyleFields);

const textAnimSchema = (slot: TextAnimSlot) =>
  z
    .object({ kind: z.string().max(40), durationTicks: tick.min(1) })
    .refine((a) => textAnimPreset(a.kind)?.slot === slot, { message: `unknown ${slot} text animation` })
    .nullable();
const TextAnimSchema = z.object({ in: textAnimSchema('in'), out: textAnimSchema('out'), loop: textAnimSchema('loop') });

const TextSchema = z.object({
  id,
  text: z.string().min(1).max(500),
  startTicks: tick,
  endTicks: tick,
  x: frac(-0.5, 1.5),
  y: frac(-0.5, 1.5),
  style: TextStyleSchema,
  anim: TextAnimSchema,
});

const CueSchema = z.object({
  id,
  startTicks: tick,
  endTicks: tick,
  text: z.string().min(1).max(500),
  words: z
    .array(z.object({ start: tick, end: tick, text: z.string().min(1).max(200) }))
    .max(500)
    .nullable(),
  style: z.object(TextStyleFields).partial().nullable(),
});

const CaptionStyleSchema = z.object({
  enabled: z.boolean(),
  style: TextStyleSchema,
  bottomMargin: frac(0, 0.9),
  highlight: z.object({ mode: z.enum(['color', 'box']), color: hex }).nullable(),
  anim: TextAnimSchema,
});

const DocSchema = z.object({
  project: ProjectSchema,
  assets: z.array(AssetSchema).max(2000),
  tracks: z.array(TrackSchema).min(1).max(12),
  clips: z.array(ClipSchema).max(10000),
  textOverlays: z.array(TextSchema).max(2000),
  captions: z.array(CueSchema).max(5000),
  captionStyle: CaptionStyleSchema,
  adjustments: z.array(AdjustmentSchema).max(MAX_ADJUSTMENTS),
});

const FileSchema = z.object({
  format: z.literal(PROJECT_FILE_FORMAT),
  version: z.literal(PROJECT_FILE_VERSION),
  savedAt: z.string().max(64),
  app: z.string().max(64),
  doc: DocSchema,
});

// ───────────────────────────── paths ─────────────────────────────

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');

export function dirName(p: string): string {
  const n = norm(p);
  const i = n.lastIndexOf('/');
  return i <= 0 ? n : n.slice(0, i);
}

export function baseName(p: string): string {
  const n = norm(p);
  return n.slice(n.lastIndexOf('/') + 1);
}

/** Relative path from `fromDir` to `target` using `/`, or null when on different roots. */
export function relativePath(fromDir: string, target: string): string | null {
  const a = norm(fromDir).split('/');
  const b = norm(target).split('/');
  if (!a.length || !b.length || a[0].toLowerCase() !== b[0].toLowerCase()) return null;
  let i = 0;
  while (i < a.length && i < b.length && a[i].toLowerCase() === b[i].toLowerCase()) i++;
  const up = a.slice(i).map(() => '..');
  return [...up, ...b.slice(i)].join('/') || '.';
}

export function resolveRelative(fromDir: string, rel: string): string {
  const parts = norm(fromDir).split('/');
  for (const seg of rel.replace(/\\/g, '/').split('/')) {
    if (seg === '..') parts.pop();
    else if (seg && seg !== '.') parts.push(seg);
  }
  const joined = parts.join('/');
  return /^[A-Za-z]:/.test(joined) ? joined.replace(/\//g, '\\') : joined;
}

// ───────────────────────────── save / load ─────────────────────────────

export function serializeProject(doc: ProjectDoc, projectFilePath: string | null, appVersion = '0.1.0'): string {
  const dir = projectFilePath ? dirName(projectFilePath) : null;
  const assets = doc.assets.map((a) => ({ ...a, relativePath: dir ? relativePath(dir, a.localPath) : a.relativePath }));
  const file = {
    format: PROJECT_FILE_FORMAT,
    version: PROJECT_FILE_VERSION,
    savedAt: new Date().toISOString(),
    app: `Clipyard ${appVersion}`,
    doc: { ...doc, assets, project: { ...doc.project, durationTicks: computeDuration(doc) } },
  };
  return JSON.stringify(file, null, 2);
}

export interface ParsedProject {
  doc: ProjectDoc;
  warnings: string[];
}

export function parseProject(text: string): ParsedProject {
  if (text.length > MAX_PROJECT_BYTES) throw new ProjectFileError('This project file is too large to be a Clipyard project.');
  let raw: RawFile;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ProjectFileError('This file is not a Clipyard project (it is not valid JSON).');
  }
  if (!raw || typeof raw !== 'object' || raw.format !== PROJECT_FILE_FORMAT) {
    throw new ProjectFileError('This file is not a Clipyard project.');
  }
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) {
    throw new ProjectFileError('This project file has an unknown version.');
  }
  if (raw.version > PROJECT_FILE_VERSION) {
    throw new ProjectFileError(`This project was saved by a newer version of Clipyard (format ${raw.version}). Update Clipyard to open it.`);
  }
  while ((raw.version as number) < PROJECT_FILE_VERSION) {
    const step = MIGRATIONS[raw.version as number];
    if (!step) throw new ProjectFileError(`Cannot upgrade project format ${raw.version}.`);
    raw = step(raw);
  }
  const parsed = FileSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ProjectFileError(`The project file is damaged: ${issue.path.join('.') || 'file'} — ${issue.message}.`);
  }
  const doc = parsed.data.doc as ProjectDoc;
  const warnings: string[] = [];
  const fail = (m: string): never => {
    throw new ProjectFileError(`The project file is damaged: ${m}`);
  };

  const ids = new Set<string>();
  const all = [
    doc.project.id,
    ...doc.assets.map((a) => a.id),
    ...doc.tracks.map((t) => t.id),
    ...doc.clips.map((c) => c.id),
    ...doc.textOverlays.map((t) => t.id),
    ...doc.captions.map((c) => c.id),
    ...doc.adjustments.map((a) => a.id),
  ];
  for (const i of all) {
    if (ids.has(i)) fail(`duplicate id ${i}.`);
    ids.add(i);
  }
  const assets = new Map(doc.assets.map((a) => [a.id, a]));
  const tracks = new Map(doc.tracks.map((t) => [t.id, t]));
  // Source durations are re-derived from the exact probed seconds for the project frame rate.
  doc.assets = doc.assets.map((a) => ({ ...a, durationTicks: a.kind === 'image' ? 0 : durationSecToTicks(a.durationSec, doc.project.fps) }));
  for (const a of doc.assets) assets.set(a.id, a);
  doc.tracks = doc.tracks.map((t) => (t.projectId === doc.project.id ? t : { ...t, projectId: doc.project.id }));
  const clipIds = new Set(doc.clips.map((c) => c.id));
  for (const c of doc.clips) {
    const a = assets.get(c.assetId) ?? fail(`clip ${c.id} uses missing media ${c.assetId}.`);
    const t = tracks.get(c.trackId) ?? fail(`clip ${c.id} is on a missing track.`);
    if (c.audioOnly && (a.kind !== 'video' || !a.hasAudio)) fail(`clip ${c.id} is detached audio from media without sound.`);
    if (t.kind !== (c.audioOnly ? 'audio' : trackKindFor(a.kind))) fail(`clip ${c.id} is on the wrong kind of track.`);
    if (c.outTicks <= c.inTicks) fail(`clip ${c.id} has no length.`);
    if (a.kind !== 'image' && c.outTicks > a.durationTicks + 1) fail(`clip ${c.id} extends past the end of its media.`);
    const dur = clipDuration(c);
    if (c.fadeInTicks + c.fadeOutTicks > dur || c.videoFadeInTicks + c.videoFadeOutTicks > dur) fail(`clip ${c.id} has fades longer than the clip.`);
  }
  // Links to clips that no longer exist are dropped rather than rejected.
  doc.clips = doc.clips.map((c) => (c.detachedFrom && !clipIds.has(c.detachedFrom) ? { ...c, detachedFrom: null } : c));
  for (const t of doc.tracks) {
    const p = layoutProblem(trackClips(doc, t.id));
    if (p) fail(`track “${t.name}”: ${p}`);
  }
  for (const t of doc.textOverlays) if (t.endTicks <= t.startTicks) fail(`text ${t.id} has no length.`);
  for (const q of doc.captions) if (q.endTicks <= q.startTicks) fail(`caption ${q.id} has no length.`);
  for (const a of doc.adjustments) if (a.endTicks <= a.startTicks) fail(`adjustment layer ${a.id} has no length.`);
  doc.captions = [...doc.captions].sort((a, b) => a.startTicks - b.startTicks);
  const dur = computeDuration(doc);
  if (dur !== doc.project.durationTicks) {
    warnings.push('The saved duration was out of date and has been recalculated.');
    doc.project = { ...doc.project, durationTicks: dur };
  }
  return { doc, warnings };
}
