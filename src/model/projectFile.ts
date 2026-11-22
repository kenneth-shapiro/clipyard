/**
 * Versioned project file (`*.clipyard`, JSON). Stores the edit decision list and REFERENCES to
 * media (absolute + relative path + content hash) — never media bytes.
 *
 * Version history:
 *   1 — initial format.
 * To change the format: bump PROJECT_FILE_VERSION and add a step to MIGRATIONS that upgrades
 * the previous version's raw JSON in place.
 */
import { z } from 'zod';
import { computeDuration, layoutProblem, trackClips, trackKindFor } from './ops';
import { durationSecToTicks, SUPPORTED_FPS } from './ticks';
import type { ProjectDoc } from './types';

export const PROJECT_FILE_FORMAT = 'clipyard.project';
export const PROJECT_FILE_VERSION = 1;
export const PROJECT_FILE_EXTENSION = 'clipyard';
export const MAX_PROJECT_BYTES = 50 * 1024 * 1024;

export class ProjectFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectFileError';
  }
}

type RawFile = { format?: unknown; version?: unknown; [k: string]: unknown };
const MIGRATIONS: Record<number, (raw: RawFile) => RawFile> = {
  // e.g. 1: (raw) => ({ ...raw, version: 2, doc: upgradeDocV1toV2(raw.doc) }),
};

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
  aspect: z.enum(['9:16', '16:9', '1:1']),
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
});

const TrackSchema = z.object({
  id,
  projectId: id,
  kind: z.enum(['video', 'audio']),
  order: z.number().int().min(0).max(100),
  muted: z.boolean(),
  name: z.string().min(1).max(60),
});

const ClipSchema = z.object({
  id,
  trackId: id,
  assetId: id,
  startTicks: tick,
  inTicks: tick,
  outTicks: tick,
  transform: z.object({ x: frac(-1, 2), y: frac(-1, 2), scale: frac(0.05, 10) }),
  crop: z.object({ left: frac(0, 0.9), top: frac(0, 0.9), right: frac(0, 0.9), bottom: frac(0, 0.9) }),
  volume: frac(0, 1),
  muted: z.boolean(),
  fadeInTicks: tick,
  fadeOutTicks: tick,
  transitionIn: z.object({ kind: z.literal('crossfade'), durationTicks: tick.min(1) }).nullable(),
});

const TextSchema = z.object({
  id,
  text: z.string().min(1).max(500),
  startTicks: tick,
  endTicks: tick,
  x: frac(-0.5, 1.5),
  y: frac(-0.5, 1.5),
  fontSize: z.number().int().min(8).max(400),
  color: hex,
  bold: z.boolean(),
  align: z.enum(['left', 'center', 'right']),
  boxColor: hex.nullable(),
  boxOpacity: frac(0, 1),
});

const CueSchema = z.object({ id, startTicks: tick, endTicks: tick, text: z.string().min(1).max(500) });

const CaptionStyleSchema = z.object({
  enabled: z.boolean(),
  fontSize: z.number().int().min(8).max(300),
  color: hex,
  boxColor: hex.nullable(),
  boxOpacity: frac(0, 1),
  bottomMargin: frac(0, 0.9),
});

const DocSchema = z.object({
  project: ProjectSchema,
  assets: z.array(AssetSchema).max(2000),
  tracks: z.array(TrackSchema).min(1).max(12),
  clips: z.array(ClipSchema).max(10000),
  textOverlays: z.array(TextSchema).max(2000),
  captions: z.array(CueSchema).max(5000),
  captionStyle: CaptionStyleSchema,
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
  const all = [doc.project.id, ...doc.assets.map((a) => a.id), ...doc.tracks.map((t) => t.id), ...doc.clips.map((c) => c.id), ...doc.textOverlays.map((t) => t.id), ...doc.captions.map((c) => c.id)];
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
  for (const c of doc.clips) {
    const a = assets.get(c.assetId) ?? fail(`clip ${c.id} uses missing media ${c.assetId}.`);
    const t = tracks.get(c.trackId) ?? fail(`clip ${c.id} is on a missing track.`);
    if (t.kind !== trackKindFor(a.kind)) fail(`clip ${c.id} is on the wrong kind of track.`);
    if (c.outTicks <= c.inTicks) fail(`clip ${c.id} has no length.`);
    if (a.kind !== 'image' && c.outTicks > a.durationTicks + 1) fail(`clip ${c.id} extends past the end of its media.`);
    if (c.fadeInTicks + c.fadeOutTicks > c.outTicks - c.inTicks) fail(`clip ${c.id} has fades longer than the clip.`);
  }
  for (const t of doc.tracks) {
    const p = layoutProblem(trackClips(doc, t.id));
    if (p) fail(`track “${t.name}”: ${p}`);
  }
  for (const t of doc.textOverlays) if (t.endTicks <= t.startTicks) fail(`text ${t.id} has no length.`);
  for (const q of doc.captions) if (q.endTicks <= q.startTicks) fail(`caption ${q.id} has no length.`);
  doc.captions = [...doc.captions].sort((a, b) => a.startTicks - b.startTicks);
  const dur = computeDuration(doc);
  if (dur !== doc.project.durationTicks) {
    warnings.push('The saved duration was out of date and has been recalculated.');
    doc.project = { ...doc.project, durationTicks: dur };
  }
  return { doc, warnings };
}
