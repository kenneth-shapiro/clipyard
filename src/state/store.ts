/**
 * Editor state and actions. The ProjectDoc lives in an undo history; every edit goes through
 * `apply()` which runs a pure model operation and reports `EditError`s as toasts.
 */
import { useSyncExternalStore } from 'react';
import { buildComposition } from '../model/composition';
import { createDoc, newId, type NewProjectOptions } from '../model/doc';
import { commit, createHistory, mapAll, redo as historyRedo, undo as historyUndo, undoLabel, redoLabel, type History } from '../model/history';
import * as ops from '../model/ops';
import { baseName, dirName, parseProject, ProjectFileError, serializeProject } from '../model/projectFile';
import { buildRenderPlan, exportProblems, outputSettings, reversedAssetsNeeded, type QualityPreset, type RasterizedOverlay } from '../model/renderPlan';
import { MAX_SRT_BYTES, parseSrt, writeSrt } from '../model/srt';
import { durationSecToTicks, formatTimecode } from '../model/ticks';
import { EditError, type Asset, type ProjectDoc, type RenderJob, type Ticks } from '../model/types';
import { backend, errorKind, errorMessage, isDesktop, type FfmpegTools, type MediaInfo, type RenderOutcome } from '../platform/backend';
import type { PreviewEngine } from '../render/previewEngine';
import { rasterizeOverlay } from '../render/textRaster';

// ───────────────────────────── tiny store ─────────────────────────────

type Listener = () => void;
class Store<T extends object> {
  private s: T;
  private ls = new Set<Listener>();
  constructor(initial: T) {
    this.s = initial;
  }
  get = (): T => this.s;
  set = (patch: Partial<T> | ((s: T) => Partial<T>)): void => {
    const p = typeof patch === 'function' ? patch(this.s) : patch;
    this.s = { ...this.s, ...p };
    this.ls.forEach((l) => l());
  };
  subscribe = (l: Listener): (() => void) => {
    this.ls.add(l);
    return () => this.ls.delete(l);
  };
}

export type SelectionKind = 'clip' | 'text' | 'caption';
export interface Selection {
  kind: SelectionKind;
  id: string;
}
export type ProxyState = 'none' | 'running' | 'ready' | 'failed';
/** Derived media built on demand from the original: a reversed copy, or noise-reduced sound. */
export type VariantKind = 'reverse' | 'denoise1' | 'denoise2' | 'denoise3';
export interface VariantStatus {
  state: 'running' | 'ready' | 'failed';
  progress: number;
  path: string | null;
  jobId: string | null;
  error: string | null;
}
export interface AssetStatus {
  offline: boolean;
  needsProxy: boolean;
  proxyReason: string | null;
  proxy: ProxyState;
  proxyProgress: number;
  proxyError: string | null;
  jobId: string | null;
  variants: Partial<Record<VariantKind, VariantStatus>>;
}
export interface Toast {
  id: number;
  kind: 'info' | 'success' | 'error';
  text: string;
  action?: { label: string; run: () => void };
}
export type ExportPhase = 'idle' | 'preparing' | 'running' | 'done' | 'failed' | 'cancelled';
export interface ExportState {
  phase: ExportPhase;
  job: RenderJob | null;
  note: string | null;
  errorKind: string | null;
  outcome: RenderOutcome | null;
  startedAt: number;
}
export interface Recovery {
  text: string;
  savedAt: string;
  name: string;
  projectPath: string | null;
}
export interface EditorState {
  screen: 'welcome' | 'editor';
  history: History<ProjectDoc> | null;
  projectPath: string | null;
  savedRev: number;
  assetStatus: Record<string, AssetStatus>;
  selection: Selection | null;
  playing: boolean;
  /** Timeline zoom in pixels per second. */
  zoom: number;
  snapping: boolean;
  ffmpeg: { state: 'checking' | 'ok' | 'missing'; tools: FfmpegTools | null; error: string | null };
  importing: { total: number; done: number } | null;
  busy: string | null;
  toasts: Toast[];
  exportOpen: boolean;
  export: ExportState;
  recovery: Recovery | null;
  autosaveError: string | null;
  shortcutsOpen: boolean;
  binDrag: { assetId: string; name: string; x: number; y: number } | null;
  dropHover: boolean;
  timelineHeight: number;
  leftTab: 'media' | 'text' | 'captions';
  /** Something has been copied (enables Paste). */
  clipboardReady: boolean;
}

const idleExport: ExportState = { phase: 'idle', job: null, note: null, errorKind: null, outcome: null, startedAt: 0 };

export const store = new Store<EditorState>({
  screen: 'welcome',
  history: null,
  projectPath: null,
  savedRev: -1,
  assetStatus: {},
  selection: null,
  playing: false,
  zoom: 80,
  snapping: true,
  ffmpeg: { state: 'checking', tools: null, error: null },
  importing: null,
  busy: null,
  toasts: [],
  exportOpen: false,
  export: idleExport,
  recovery: null,
  autosaveError: null,
  shortcutsOpen: false,
  binDrag: null,
  dropHover: false,
  timelineHeight: typeof window === 'undefined' ? 300 : Math.max(220, Math.min(330, Math.round(window.innerHeight * 0.36))),
  leftTab: 'media',
  clipboardReady: false,
});

/** Playhead lives in its own store so 60 fps updates don't re-render the whole editor. */
export const playheadStore = new Store<{ frame: number }>({ frame: 0 });

export function useEditor<R>(sel: (s: EditorState) => R): R {
  return useSyncExternalStore(store.subscribe, () => sel(store.get()));
}
export function usePlayhead(): number {
  return useSyncExternalStore(playheadStore.subscribe, () => playheadStore.get().frame);
}

// ───────────────────────────── revisions (dirty tracking) ─────────────────────────────

const revs = new WeakMap<ProjectDoc, number>();
let revCounter = 0;
export function revOf(d: ProjectDoc): number {
  let r = revs.get(d);
  if (r === undefined) {
    r = ++revCounter;
    revs.set(d, r);
  }
  return r;
}

export const docOf = (s: EditorState): ProjectDoc | null => s.history?.present ?? null;
export function currentDoc(): ProjectDoc {
  const d = docOf(store.get());
  if (!d) throw new EditError('No project is open.');
  return d;
}
export const isDirty = (s: EditorState): boolean => !!s.history && revOf(s.history.present) !== s.savedRev;

/** Apply a non-edit change to every history state (keeps undo from reverting it, keeps dirty state). */
function mapDocs(fn: (d: ProjectDoc) => ProjectDoc) {
  const h = store.get().history;
  if (!h) return;
  const wrapped = (d: ProjectDoc) => {
    const n = fn(d);
    if (n !== d) revs.set(n, revOf(d));
    return n;
  };
  store.set({ history: mapAll(h, wrapped) });
}

// ───────────────────────────── engine & playhead ─────────────────────────────

let engine: PreviewEngine | null = null;
export function attachEngine(e: PreviewEngine | null) {
  engine = e;
}
export function getEngine(): PreviewEngine | null {
  return engine;
}

export function playhead(): Ticks {
  return Math.round(playheadStore.get().frame);
}

export function seek(frame: number) {
  const d = docOf(store.get());
  const max = d?.project.durationTicks ?? 0;
  const f = Math.max(0, Math.min(Math.round(frame), max));
  if (engine) engine.seek(f);
  else playheadStore.set({ frame: f });
}

export function togglePlay() {
  engine?.toggle();
}

export function stepFrames(n: number) {
  if (engine?.isPlaying) engine.pause();
  seek(playhead() + n);
}

export function jumpEdit(dir: -1 | 1) {
  const d = docOf(store.get());
  if (!d) return;
  const pts = [...ops.editPoints(d), d.project.durationTicks];
  const ph = playhead();
  const target = dir > 0 ? pts.find((p) => p > ph) : [...pts].reverse().find((p) => p < ph);
  if (target !== undefined) seek(target);
}

// ───────────────────────────── toasts ─────────────────────────────

let toastId = 0;
export function toast(kind: Toast['kind'], text: string, action?: Toast['action'], ms = kind === 'error' ? 8000 : 4000) {
  const id = ++toastId;
  store.set((s) => ({ toasts: [...s.toasts.slice(-4), { id, kind, text, action }] }));
  window.setTimeout(() => dismissToast(id), ms);
}
export function dismissToast(id: number) {
  store.set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

// ───────────────────────────── editing ─────────────────────────────

export function apply(label: string, fn: (d: ProjectDoc) => ProjectDoc, coalesceKey: string | null = null): boolean {
  const s = store.get();
  if (!s.history) return false;
  let next: ProjectDoc;
  try {
    next = fn(s.history.present);
  } catch (e) {
    if (e instanceof EditError) {
      toast('error', e.message);
      return false;
    }
    throw e;
  }
  if (next === s.history.present) return true;
  store.set({ history: commit(s.history, next, label, coalesceKey) });
  afterChange();
  return true;
}

function afterChange() {
  const s = store.get();
  const d = docOf(s);
  if (!d) return;
  const sel = s.selection;
  if (sel) {
    const exists =
      (sel.kind === 'clip' && d.clips.some((c) => c.id === sel.id)) ||
      (sel.kind === 'text' && d.textOverlays.some((t) => t.id === sel.id)) ||
      (sel.kind === 'caption' && d.captions.some((c) => c.id === sel.id));
    if (!exists) store.set({ selection: null });
  }
  if (playhead() > d.project.durationTicks) seek(d.project.durationTicks);
  scheduleAutosave();
  ensureVariants();
}

export function undo() {
  const h = store.get().history;
  if (!h?.past.length) return;
  const label = undoLabel(h);
  store.set({ history: historyUndo(h) });
  afterChange();
  toast('info', `Undid ${label?.toLowerCase() ?? 'edit'}`, undefined, 1800);
}

export function redo() {
  const h = store.get().history;
  if (!h?.future.length) return;
  const label = redoLabel(h);
  store.set({ history: historyRedo(h) });
  afterChange();
  toast('info', `Redid ${label?.toLowerCase() ?? 'edit'}`, undefined, 1800);
}

export function select(sel: Selection | null) {
  store.set({ selection: sel });
}

// ───────────────────────────── autosave & recovery ─────────────────────────────

const AUTOSAVE_FORMAT = 'clipyard.autosave';
let autosaveTimer = 0;

export function scheduleAutosave() {
  if (!isDesktop()) return;
  window.clearTimeout(autosaveTimer);
  autosaveTimer = window.setTimeout(() => void runAutosave(), 1200);
}

async function runAutosave() {
  const s = store.get();
  const d = docOf(s);
  if (!d) return;
  try {
    if (!isDirty(s)) {
      await backend.clearAutosave();
    } else {
      const payload = JSON.stringify({
        format: AUTOSAVE_FORMAT,
        version: 1,
        savedAt: new Date().toISOString(),
        projectPath: s.projectPath,
        name: d.project.name,
        project: serializeProject(d, s.projectPath),
      });
      await backend.writeAutosave(payload);
    }
    if (store.get().autosaveError) store.set({ autosaveError: null });
  } catch (e) {
    store.set({ autosaveError: `Autosave failed: ${errorMessage(e)} Your edits are still open — save the project to keep them.` });
  }
}

export async function checkRecovery() {
  try {
    const text = await backend.readAutosave();
    if (!text) return;
    const raw = JSON.parse(text);
    if (raw?.format !== AUTOSAVE_FORMAT || typeof raw.project !== 'string') return;
    store.set({ recovery: { text: raw.project, savedAt: raw.savedAt, name: raw.name ?? 'Untitled', projectPath: raw.projectPath ?? null } });
  } catch {
    /* unreadable recovery file: ignore */
  }
}

export async function restoreRecovery() {
  const r = store.get().recovery;
  if (!r) return;
  try {
    const { doc } = parseProject(r.text);
    await openDoc(doc, r.projectPath, { dirty: true });
    store.set({ recovery: null });
    toast('success', 'Unsaved changes restored. Save the project to keep them.');
  } catch (e) {
    toast('error', `The recovery file couldn't be restored: ${errorMessage(e)}`);
  }
}

export async function discardRecovery() {
  store.set({ recovery: null });
  try {
    await backend.clearAutosave();
  } catch {
    /* ignore */
  }
}

// ───────────────────────────── recents ─────────────────────────────

export interface RecentProject {
  path: string;
  name: string;
  openedAt: string;
}
const RECENT_KEY = 'clipyard.recent.v1';
export function recentProjects(): RecentProject[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x?.path === 'string').slice(0, 8) : [];
  } catch {
    return [];
  }
}
function addRecent(path: string, name: string) {
  try {
    const list = recentProjects().filter((r) => r.path.toLowerCase() !== path.toLowerCase());
    list.unshift({ path, name, openedAt: new Date().toISOString() });
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 8)));
  } catch {
    /* storage unavailable */
  }
}
export function forgetRecent(path: string) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(recentProjects().filter((r) => r.path !== path)));
  } catch {
    /* ignore */
  }
}

// ───────────────────────────── projects ─────────────────────────────

function statusFor(): AssetStatus {
  return { offline: false, needsProxy: false, proxyReason: null, proxy: 'none', proxyProgress: 0, proxyError: null, jobId: null, variants: {} };
}

async function confirmDiscard(action: string): Promise<boolean> {
  const s = store.get();
  if (!isDirty(s)) return true;
  return backend.confirm(`“${docOf(s)?.project.name}” has unsaved changes. ${action} without saving?`, {
    title: 'Unsaved changes',
    okLabel: 'Discard changes',
    cancelLabel: 'Keep editing',
  });
}

async function openDoc(doc: ProjectDoc, projectPath: string | null, opts: { dirty?: boolean } = {}) {
  engine?.pause();
  const assetStatus: Record<string, AssetStatus> = {};
  for (const a of doc.assets) assetStatus[a.id] = statusFor();
  let working = doc;
  const regen: string[] = [];
  const thumbRegen: string[] = [];
  if (isDesktop() && doc.assets.length) {
    const checks = await backend.checkPaths(
      doc.assets.map((a) => ({
        id: a.id,
        localPath: a.localPath,
        relativePath: a.relativePath,
        projectDir: projectPath ? dirName(projectPath) : null,
        proxyPath: a.proxyPath,
        kind: a.kind,
        hasAudio: a.hasAudio,
        thumbPath: a.thumbPath,
        stripPath: a.stripPath,
        wavePath: a.wavePath,
      })),
    );
    let moved = 0;
    for (const c of checks) {
      const a = working.assets.find((x) => x.id === c.id)!;
      if (c.status === 'missing') assetStatus[c.id].offline = true;
      if (c.status === 'moved' && c.resolvedPath) {
        moved++;
        working = { ...working, assets: working.assets.map((x) => (x.id === c.id ? { ...x, localPath: c.resolvedPath! } : x)) };
      }
      if (a.proxyPath && !c.proxyOk) {
        working = ops.patchAsset(working, c.id, { proxyPath: null });
        if (c.status !== 'missing') regen.push(c.id);
      }
      if (a.proxyPath && c.proxyOk) assetStatus[c.id] = { ...assetStatus[c.id], needsProxy: true, proxy: 'ready', proxyProgress: 1 };
      if (c.status !== 'missing' && !c.thumbsOk) thumbRegen.push(c.id);
    }
    if (moved) toast('info', `Found ${moved} moved media file${moved > 1 ? 's' : ''} next to the project.`);
    const missing = checks.filter((c) => c.status === 'missing').length;
    if (missing) toast('error', `${missing} media file${missing > 1 ? 's are' : ' is'} offline. Use “Relink” in the media bin to find ${missing > 1 ? 'them' : 'it'}.`);
  }
  // Thumbnails missing from the cache are rebuilt in the background; until then the bin and
  // timeline show the kind icon. That's display state, so it never counts as an unsaved change.
  let shown = working;
  for (const id of thumbRegen) shown = ops.patchAsset(shown, id, { thumbPath: null, stripPath: null, wavePath: null });
  if (shown !== working) revs.set(shown, revOf(working));
  const history = createHistory(shown);
  // Recovered edits and auto-fixed paths (moved media) count as unsaved changes.
  const savedRev = opts.dirty ? -1 : working !== doc ? revOf(doc) : revOf(working);
  store.set({
    screen: 'editor',
    history,
    projectPath,
    savedRev,
    assetStatus,
    selection: null,
    export: idleExport,
    exportOpen: false,
    leftTab: 'media',
  });
  playheadStore.set({ frame: 0 });
  engine?.seek(0);
  updateTitle();
  for (const id of regen) {
    store.set((s) => ({ assetStatus: { ...s.assetStatus, [id]: { ...s.assetStatus[id], needsProxy: true } } }));
    void startProxy(id);
  }
  if (thumbRegen.length) void rebuildThumbnails(thumbRegen);
  ensureVariants();
  if (opts.dirty) scheduleAutosave();
}

/** Recreate missing thumbnails and patch their paths in without an undo step or unsaved changes. */
async function rebuildThumbnails(ids: string[]) {
  const d = docOf(store.get());
  if (!d) return;
  const items = d.assets
    .filter((a) => ids.includes(a.id))
    .map((a) => ({ id: a.id, path: a.localPath, kind: a.kind, hasAudio: a.hasAudio, durationSec: a.durationSec, hash: a.hash }));
  try {
    const results = await backend.ensureThumbnails(items);
    mapDocs((x) => results.reduce((n, r) => ops.patchAsset(n, r.id, { thumbPath: r.thumbPath, stripPath: r.stripPath, wavePath: r.wavePath }), x));
  } catch {
    /* thumbnails are cosmetic: the bin keeps showing the kind icon */
  }
}

export function updateTitle() {
  const s = store.get();
  const d = docOf(s);
  const title = d ? `${isDirty(s) ? '• ' : ''}${d.project.name} — Clipyard` : 'Clipyard';
  if (isDesktop()) void backend.setTitle(title).catch(() => {});
  else document.title = title;
}
let lastTitleKey = '';
store.subscribe(() => {
  const s = store.get();
  const key = `${s.history?.present.project.name}|${isDirty(s)}`;
  if (key !== lastTitleKey) {
    lastTitleKey = key;
    updateTitle();
  }
});

export async function newProject(opts: NewProjectOptions) {
  if (!(await confirmDiscard('Start a new project'))) return;
  await openDoc(createDoc(opts), null);
  void backend.clearAutosave().catch(() => {});
}

export async function openProjectDialog() {
  const path = await backend.pickProjectToOpen();
  if (path) await openProjectPath(path);
}

export async function openProjectPath(path: string) {
  if (!(await confirmDiscard('Open another project'))) return;
  store.set({ busy: 'Opening project…' });
  try {
    const text = await backend.loadProject(path);
    const { doc, warnings } = parseProject(text);
    await openDoc(doc, path);
    addRecent(path, doc.project.name);
    void backend.clearAutosave().catch(() => {});
    warnings.forEach((w) => toast('info', w));
  } catch (e) {
    if (errorKind(e) === 'notFound') forgetRecent(path);
    toast('error', e instanceof ProjectFileError ? e.message : `Couldn't open the project: ${errorMessage(e)}`);
  } finally {
    store.set({ busy: null });
  }
}

export async function saveProject(): Promise<boolean> {
  const s = store.get();
  if (!s.history) return false;
  if (!s.projectPath) return saveProjectAs();
  return writeProject(s.projectPath);
}

export async function saveProjectAs(): Promise<boolean> {
  const d = docOf(store.get());
  if (!d) return false;
  const path = await backend.pickProjectSavePath(d.project.name.replace(/[\\/:*?"<>|]/g, '_'));
  if (!path) return false;
  return writeProject(path);
}

async function writeProject(path: string): Promise<boolean> {
  let d = docOf(store.get())!;
  if (d.project.isSample) {
    // Once saved by the user it is their project (the sample media stay in the samples folder).
    mapDocs((x) => ({ ...x, project: { ...x.project, isSample: false } }));
    d = docOf(store.get())!;
  }
  try {
    await backend.saveProject(path, serializeProject(d, path));
    store.set({ projectPath: path, savedRev: revOf(d), autosaveError: null });
    addRecent(path, d.project.name);
    void backend.clearAutosave().catch(() => {});
    toast('success', `Saved “${baseName(path)}”.`);
    return true;
  } catch (e) {
    toast('error', `Couldn't save: ${errorMessage(e)}`, { label: 'Save as…', run: () => void saveProjectAs() });
    return false;
  }
}

export async function closeProject() {
  if (!(await confirmDiscard('Close the project'))) return;
  engine?.pause();
  void backend.clearAutosave().catch(() => {});
  store.set({ screen: 'welcome', history: null, projectPath: null, selection: null, assetStatus: {}, exportOpen: false, export: idleExport });
  playheadStore.set({ frame: 0 });
}

export async function handleWindowClose(): Promise<boolean> {
  const s = store.get();
  if (store.get().export.phase === 'running') {
    const ok = await backend.confirm('An export is still running. Cancel it and close Clipyard?', { okLabel: 'Cancel export and close', cancelLabel: 'Keep exporting' });
    if (!ok) return false;
    await cancelExport();
  }
  if (!isDirty(s)) {
    await backend.clearAutosave().catch(() => {});
    return true;
  }
  const ok = await backend.confirm(`“${docOf(s)?.project.name}” has unsaved changes. Close without saving?`, {
    title: 'Unsaved changes',
    okLabel: 'Close without saving',
    cancelLabel: 'Keep editing',
  });
  if (ok) await backend.clearAutosave().catch(() => {});
  return ok;
}

// ───────────────────────────── FFmpeg ─────────────────────────────

export async function checkFfmpeg(refresh = false) {
  if (!isDesktop()) {
    store.set({ ffmpeg: { state: 'missing', tools: null, error: 'Clipyard must run as the desktop app to use FFmpeg.' } });
    return;
  }
  store.set((s) => ({ ffmpeg: { ...s.ffmpeg, state: 'checking' } }));
  try {
    const tools = await backend.ffmpegStatus(refresh);
    store.set({ ffmpeg: { state: 'ok', tools, error: null } });
  } catch (e) {
    store.set({ ffmpeg: { state: 'missing', tools: null, error: errorMessage(e) } });
  }
}

export async function locateFfmpeg() {
  const p = await backend.pickFfmpeg();
  if (!p) return;
  try {
    const tools = await backend.setFfmpegPath(p);
    store.set({ ffmpeg: { state: 'ok', tools, error: null } });
    toast('success', `Using FFmpeg ${tools.version}.`);
  } catch (e) {
    toast('error', errorMessage(e));
  }
}

function requireFfmpeg(): boolean {
  if (store.get().ffmpeg.state === 'ok') return true;
  toast('error', store.get().ffmpeg.error ?? 'FFmpeg is required for this. Install it or locate ffmpeg.exe on the start screen.');
  return false;
}

// ───────────────────────────── media ─────────────────────────────

export function mediaInfoToAsset(info: MediaInfo, fps: number, id = newId('ast')): Asset {
  return {
    id,
    name: info.name,
    localPath: info.path,
    relativePath: null,
    hash: info.hash,
    kind: info.kind,
    durationSec: info.durationSec,
    durationTicks: info.kind === 'image' ? 0 : durationSecToTicks(info.durationSec, fps),
    width: info.width,
    height: info.height,
    codec: info.codec,
    audioCodec: info.audioCodec,
    hasVideo: info.hasVideo,
    hasAudio: info.hasAudio,
    sourceFps: info.sourceFps,
    sizeBytes: info.sizeBytes,
    proxyPath: null,
    thumbPath: info.thumbPath,
    stripPath: info.stripPath,
    wavePath: info.wavePath,
  };
}

function assetToMediaInfo(a: Asset, reason: string | null): MediaInfo {
  return {
    path: a.localPath,
    name: a.name,
    kind: a.kind,
    durationSec: a.durationSec,
    width: a.width,
    height: a.height,
    codec: a.codec,
    audioCodec: a.audioCodec,
    hasVideo: a.hasVideo,
    hasAudio: a.hasAudio,
    sourceFps: a.sourceFps,
    sizeBytes: a.sizeBytes,
    hash: a.hash,
    needsProxy: true,
    proxyReason: reason,
    thumbPath: a.thumbPath,
    stripPath: a.stripPath,
    wavePath: a.wavePath,
  };
}

export async function importDialog() {
  if (!requireFfmpeg()) return;
  const paths = await backend.pickMedia();
  if (paths.length) await importPaths(paths);
}

/** Import files into the open project. Returns the asset ids that were added (in order). */
export async function importPaths(paths: string[]): Promise<string[]> {
  if (!store.get().history) return [];
  if (!requireFfmpeg()) return [];
  const srt = paths.filter((p) => p.toLowerCase().endsWith('.srt'));
  const media = paths.filter((p) => !p.toLowerCase().endsWith('.srt'));
  for (const s of srt) await importSrtPath(s);
  if (!media.length) return [];
  store.set({ importing: { total: media.length, done: 0 } });
  const fps = currentDoc().project.fps;
  const assets: Asset[] = [];
  const statuses: Record<string, AssetStatus> = {};
  const errors: string[] = [];
  try {
    for (let i = 0; i < media.length; i += 4) {
      const batch = media.slice(i, i + 4);
      const results = await backend.importMedia(batch);
      for (const r of results) {
        if (r.status === 'ok') {
          const a = mediaInfoToAsset(r.info, fps);
          assets.push(a);
          statuses[a.id] = { ...statusFor(), needsProxy: r.info.needsProxy, proxyReason: r.info.proxyReason };
        } else errors.push(`${baseName(r.path)}: ${r.message}`);
      }
      store.set({ importing: { total: media.length, done: Math.min(media.length, i + batch.length) } });
    }
  } catch (e) {
    errors.push(errorMessage(e));
  } finally {
    store.set({ importing: null });
  }
  let ids: string[] = [];
  if (assets.length) {
    apply(`Import ${assets.length} file${assets.length > 1 ? 's' : ''}`, (d) => {
      const r = ops.addAssets(d, assets);
      ids = r.ids;
      return r.doc;
    });
    store.set((s) => ({ assetStatus: { ...statuses, ...s.assetStatus } }));
    const added = assets.filter((a) => store.get().history!.present.assets.some((x) => x.id === a.id));
    if (added.length) toast('success', `Imported ${added.length} file${added.length > 1 ? 's' : ''}.`);
    else toast('info', 'Those files are already in the project.');
    for (const a of added) if (statuses[a.id].needsProxy) void startProxy(a.id);
  }
  if (errors.length) toast('error', `Couldn't import ${errors.length} file${errors.length > 1 ? 's' : ''}. ${errors.slice(0, 2).join(' · ')}`, undefined, 12000);
  return ids;
}

export async function startProxy(assetId: string) {
  const d = docOf(store.get());
  const a = d?.assets.find((x) => x.id === assetId);
  if (!a) return;
  const st = store.get().assetStatus[assetId] ?? statusFor();
  if (st.proxy === 'running') return;
  const jobId = newId('proxy');
  const setStatus = (patch: Partial<AssetStatus>) =>
    store.set((s) => ({ assetStatus: { ...s.assetStatus, [assetId]: { ...(s.assetStatus[assetId] ?? statusFor()), ...patch } } }));
  setStatus({ proxy: 'running', proxyProgress: 0, proxyError: null, jobId, needsProxy: true });
  try {
    const path = await backend.startProxy(jobId, assetToMediaInfo(a, st.proxyReason));
    mapDocs((x) => ops.patchAsset(x, assetId, { proxyPath: path }));
    setStatus({ proxy: 'ready', proxyProgress: 1, jobId: null });
    scheduleAutosave();
  } catch (e) {
    if (errorKind(e) === 'cancelled') setStatus({ proxy: 'none', jobId: null, proxyProgress: 0 });
    else {
      setStatus({ proxy: 'failed', jobId: null, proxyError: errorMessage(e) });
      toast('error', `Preview copy for “${a.name}” failed: ${errorMessage(e)}`);
    }
  }
}

export async function cancelProxy(assetId: string) {
  const job = store.get().assetStatus[assetId]?.jobId;
  if (job) await backend.cancelJob(job);
}

// ───────────────────────────── derived media (reversed / noise-reduced copies) ─────────────────────────────

const variantJobs = new Map<string, Promise<string>>();

function setVariant(assetId: string, kind: VariantKind, patch: Partial<VariantStatus>) {
  store.set((s) => {
    const st = s.assetStatus[assetId] ?? statusFor();
    const cur: VariantStatus = st.variants[kind] ?? { state: 'running', progress: 0, path: null, jobId: null, error: null };
    return { assetStatus: { ...s.assetStatus, [assetId]: { ...st, variants: { ...st.variants, [kind]: { ...cur, ...patch } } } } };
  });
}

/**
 * Build (or find in the cache) a derived copy of an asset. Concurrent requests share one job.
 * Resolves with the copy's path; rejects when the job fails or is cancelled.
 */
export function startVariant(assetId: string, kind: VariantKind): Promise<string> {
  const key = `${assetId}:${kind}`;
  const running = variantJobs.get(key);
  if (running) return running;
  const a = docOf(store.get())?.assets.find((x) => x.id === assetId);
  if (!a) return Promise.reject(new Error('That media item no longer exists.'));
  const jobId = newId('variant');
  setVariant(assetId, kind, { state: 'running', progress: 0, jobId, error: null });
  const job = backend
    .startVariant(jobId, assetToMediaInfo(a, null), kind)
    .then((path) => {
      setVariant(assetId, kind, { state: 'ready', progress: 1, path, jobId: null });
      return path;
    })
    .catch((e) => {
      const cancelled = errorKind(e) === 'cancelled';
      setVariant(assetId, kind, { state: 'failed', jobId: null, error: cancelled ? 'Cancelled.' : errorMessage(e) });
      if (!cancelled) toast('error', `Couldn't build the ${kind === 'reverse' ? 'reversed' : 'noise-reduced'} copy of “${a.name}”: ${errorMessage(e)}`);
      throw e;
    })
    .finally(() => variantJobs.delete(key));
  variantJobs.set(key, job);
  return job;
}

/** Start building every derived copy the current edit needs for preview (no-op when already built or running). */
export function ensureVariants() {
  const s = store.get();
  const d = docOf(s);
  if (!d || !isDesktop()) return;
  const assets = new Map(d.assets.map((a) => [a.id, a]));
  const needed = new Set<string>();
  for (const c of d.clips) {
    const a = assets.get(c.assetId);
    if (!a || s.assetStatus[a.id]?.offline || c.freezeTicks !== null) continue;
    if (c.reversed && a.kind !== 'image') needed.add(`${a.id}:reverse`);
    if (c.denoise > 0 && a.hasAudio && !c.reversed && !c.audioDetached) needed.add(`${a.id}:denoise${c.denoise}`);
  }
  for (const key of needed) {
    const [assetId, kind] = key.split(':') as [string, VariantKind];
    const v = s.assetStatus[assetId]?.variants[kind];
    if (v && (v.state === 'running' || v.state === 'ready' || v.state === 'failed')) continue;
    void startVariant(assetId, kind).catch(() => {});
  }
}

export async function cancelVariant(assetId: string, kind: VariantKind) {
  const job = store.get().assetStatus[assetId]?.variants[kind]?.jobId;
  if (job) await backend.cancelJob(job);
}

/** Try a failed copy again. */
export function retryVariant(assetId: string, kind: VariantKind) {
  void startVariant(assetId, kind).catch(() => {});
}

export function addAssetToTimeline(assetId: string, opts: ops.AddClipOptions = {}) {
  let clipId = '';
  const ok = apply('Add clip', (d) => {
    const r = ops.addClip(d, assetId, opts);
    clipId = r.clipId;
    return r.doc;
  });
  if (ok && clipId) select({ kind: 'clip', id: clipId });
}

export async function removeAssetConfirmed(assetId: string) {
  const d = currentDoc();
  const a = d.assets.find((x) => x.id === assetId);
  if (!a) return;
  const n = ops.assetUsage(d, assetId);
  if (n > 0) {
    const ok = await backend.confirm(`Remove “${a.name}” and the ${n} clip${n > 1 ? 's' : ''} that use it? You can undo this.`, {
      okLabel: 'Remove',
      cancelLabel: 'Cancel',
    });
    if (!ok) return;
  }
  if (apply('Remove media', (x) => ops.removeAsset(x, assetId))) toast('info', `Removed “${a.name}”.`, { label: 'Undo', run: undo });
}

export async function relink(assetId: string) {
  const d = currentDoc();
  const a = d.assets.find((x) => x.id === assetId);
  if (!a || !requireFfmpeg()) return;
  const path = await backend.pickRelink(a.name);
  if (!path) return;
  store.set({ busy: `Checking ${baseName(path)}…` });
  try {
    const [r] = await backend.importMedia([path]);
    if (r.status === 'error') {
      toast('error', `Couldn't use that file: ${r.message}`);
      return;
    }
    const info = mediaInfoToAsset(r.info, d.project.fps, a.id);
    if (r.info.hash !== a.hash) {
      const ok = await backend.confirm(`“${r.info.name}” doesn't match the original file's content. Relink anyway? Edits may land on different frames.`, {
        okLabel: 'Relink anyway',
        cancelLabel: 'Cancel',
      });
      if (!ok) return;
    }
    const { id: _id, name: _n, ...rest } = info;
    void _id;
    void _n;
    if (apply('Relink media', (x) => ops.relinkAsset(x, assetId, { ...rest, name: r.info.name }))) {
      store.set((s) => ({
        assetStatus: { ...s.assetStatus, [assetId]: { ...statusFor(), needsProxy: r.info.needsProxy, proxyReason: r.info.proxyReason } },
      }));
      toast('success', `Relinked to “${r.info.name}”.`);
      if (r.info.needsProxy) void startProxy(assetId);
    }
  } catch (e) {
    toast('error', errorMessage(e));
  } finally {
    store.set({ busy: null });
  }
}

// ───────────────────────────── captions ─────────────────────────────

export async function importSrtDialog() {
  const p = await backend.pickSrt();
  if (p) await importSrtPath(p);
}

export async function importSrtPath(path: string) {
  const d = docOf(store.get());
  if (!d) return;
  try {
    const text = await backend.readText(path, MAX_SRT_BYTES);
    const { cues, warnings } = parseSrt(text, d.project.fps);
    if (!cues.length) {
      toast('error', `No captions found in “${baseName(path)}”.${warnings.length ? ` ${warnings[0]}` : ''}`);
      return;
    }
    let mode: 'replace' | 'append' = 'replace';
    if (d.captions.length) {
      const replace = await backend.confirm(`This project already has ${d.captions.length} captions. Replace them with the ${cues.length} from “${baseName(path)}”? Choose “Add” to keep both.`, {
        okLabel: 'Replace',
        cancelLabel: 'Add',
        kind: 'info',
      });
      mode = replace ? 'replace' : 'append';
    }
    if (apply('Import captions', (x) => ops.importCaptions(x, cues, mode))) {
      store.set({ leftTab: 'captions' });
      toast('success', `Imported ${cues.length} caption${cues.length > 1 ? 's' : ''}.${warnings.length ? ` Skipped ${warnings.length} problem block${warnings.length > 1 ? 's' : ''}.` : ''}`);
    }
  } catch (e) {
    toast('error', `Couldn't import captions: ${errorMessage(e)}`);
  }
}

export async function exportSrt() {
  const d = currentDoc();
  if (!d.captions.length) return;
  const path = await backend.pickSrtSave(d.project.name.replace(/[\\/:*?"<>|]/g, '_'));
  if (!path) return;
  try {
    await backend.writeText(path, writeSrt(d.captions, d.project.fps));
    toast('success', `Saved captions to “${baseName(path)}”.`);
  } catch (e) {
    toast('error', `Couldn't save captions: ${errorMessage(e)}`);
  }
}

// ───────────────────────────── timeline commands ─────────────────────────────

export function splitAtPlayhead() {
  const sel = store.get().selection;
  const at = playhead();
  apply('Split', (d) => ops.splitAt(d, at, sel?.kind === 'clip' ? [sel.id] : undefined).doc);
}

export function deleteSelection(ripple = false) {
  const sel = store.get().selection;
  if (!sel) return;
  if (sel.kind === 'clip') {
    if (apply(ripple ? 'Ripple delete' : 'Delete clip', (d) => (ripple ? ops.rippleDelete(d, sel.id) : ops.deleteClips(d, [sel.id]))))
      toast('info', ripple ? 'Clip deleted and gap closed.' : 'Clip deleted.', { label: 'Undo', run: undo });
  } else if (sel.kind === 'text') {
    if (apply('Delete text', (d) => ops.deleteText(d, sel.id))) toast('info', 'Text deleted.', { label: 'Undo', run: undo });
  } else if (apply('Delete caption', (d) => ops.deleteCues(d, [sel.id]))) toast('info', 'Caption deleted.', { label: 'Undo', run: undo });
  select(null);
}

export function removeGaps() {
  const sel = store.get().selection;
  const d = currentDoc();
  const track = sel?.kind === 'clip' ? d.clips.find((c) => c.id === sel.id)?.trackId : undefined;
  if (apply('Remove gaps', (x) => ops.removeGaps(x, track ? [track] : undefined))) toast('info', track ? 'Closed gaps on this track.' : 'Closed gaps on all tracks.');
}

export function nudgeSelection(delta: number) {
  const sel = store.get().selection;
  if (!sel) return;
  const d = currentDoc();
  if (sel.kind === 'clip') apply('Nudge clip', (x) => ops.nudgeClip(x, sel.id, delta), `nudge:${sel.id}`);
  else {
    const item = sel.kind === 'text' ? d.textOverlays.find((t) => t.id === sel.id) : d.captions.find((c) => c.id === sel.id);
    if (item) apply('Move', (x) => ops.moveTimed(x, sel.kind === 'text' ? 'text' : 'caption', sel.id, item.startTicks + delta), `nudge:${sel.id}`);
  }
}

export function trimSelectionToPlayhead(edge: 'start' | 'end') {
  const sel = store.get().selection;
  if (!sel) {
    toast('info', 'Select a clip, text or caption first.');
    return;
  }
  const at = playhead();
  if (sel.kind === 'clip') apply(edge === 'start' ? 'Trim start' : 'Trim end', (d) => (edge === 'start' ? ops.trimClipStart(d, sel.id, at) : ops.trimClipEnd(d, sel.id, at)));
  else apply(edge === 'start' ? 'Trim start' : 'Trim end', (d) => ops.trimTimed(d, sel.kind === 'text' ? 'text' : 'caption', sel.id, edge, at));
}

export function reorderSelection(dir: -1 | 1) {
  const sel = store.get().selection;
  if (sel?.kind !== 'clip') return;
  apply(dir < 0 ? 'Move clip earlier' : 'Move clip later', (d) => ops.reorderClip(d, sel.id, dir));
}

export function moveSelectionToTrack(dir: -1 | 1) {
  const sel = store.get().selection;
  if (sel?.kind !== 'clip') return;
  const d = currentDoc();
  const clip = d.clips.find((c) => c.id === sel.id);
  if (!clip) return;
  const tracks = ops.sortedTracks(d);
  const kind = d.tracks.find((t) => t.id === clip.trackId)!.kind;
  const same = tracks.filter((t) => t.kind === kind);
  const i = same.findIndex((t) => t.id === clip.trackId);
  const target = same[i + dir];
  if (!target) {
    toast('info', dir < 0 ? 'Already on the top track.' : 'Already on the bottom track.');
    return;
  }
  apply('Move to track', (x) => ops.moveClip(x, clip.id, clip.startTicks, target.id));
}

function selectedClipId(action: string): string | null {
  const sel = store.get().selection;
  if (sel?.kind === 'clip') return sel.id;
  toast('info', `Select a clip to ${action}.`);
  return null;
}

export function setClipSpeed(clipId: string, speed: number, coalesce = true) {
  apply('Speed', (d) => ops.setSpeed(d, clipId, speed), coalesce ? `speed:${clipId}` : null);
}

export function setClipReversed(clipId: string, reversed: boolean) {
  if (apply(reversed ? 'Reverse clip' : 'Play clip forwards', (d) => ops.setReversed(d, clipId, reversed)) && reversed) {
    toast('info', 'Building a reversed copy for this clip. It plays backwards as soon as the copy is ready.');
  }
}

export function freezeAtPlayhead(clipId?: string) {
  const id = clipId ?? selectedClipId('freeze a frame');
  if (!id) return;
  const at = Math.floor(playhead());
  let freezeId = '';
  const ok = apply('Freeze frame', (d) => {
    const r = ops.freezeFrame(d, id, at, ops.DEFAULT_FREEZE_SEC * d.project.fps);
    freezeId = r.freezeId;
    return r.doc;
  });
  if (ok && freezeId) select({ kind: 'clip', id: freezeId });
}

export function detachClipAudio(clipId?: string) {
  const id = clipId ?? selectedClipId('detach its sound');
  if (!id) return;
  let audioId = '';
  const ok = apply('Detach audio', (d) => {
    const r = ops.detachAudio(d, id);
    audioId = r.audioClipId;
    return r.doc;
  });
  if (ok) toast('success', 'Sound detached onto an audio track.', { label: 'Select it', run: () => select({ kind: 'clip', id: audioId }) });
}

export function reattachClipAudio(clipId?: string) {
  const id = clipId ?? selectedClipId('re-attach its sound');
  if (!id) return;
  const d = currentDoc();
  const clip = d.clips.find((c) => c.id === id);
  const videoId = clip?.audioOnly ? clip.detachedFrom : id;
  if (apply('Re-attach audio', (x) => ops.reattachAudio(x, id)) && videoId) select({ kind: 'clip', id: videoId });
}

/** Detach the selected video clip's sound, or re-attach it (from either the video or the detached audio). */
export function toggleDetachSelection() {
  const id = selectedClipId('detach or re-attach its sound');
  if (!id) return;
  const clip = currentDoc().clips.find((c) => c.id === id);
  if (!clip) return;
  if (clip.audioOnly || clip.audioDetached) reattachClipAudio(id);
  else detachClipAudio(id);
}

/** Target integrated loudness for "Normalize": the common level for short-form platforms. */
export const NORMALIZE_TARGET_LUFS = -14;

/** Measure a clip's loudness and set its volume so it plays at NORMALIZE_TARGET_LUFS. */
export async function normalizeClipLoudness(clipId: string): Promise<boolean> {
  const d = currentDoc();
  const clip = d.clips.find((c) => c.id === clipId);
  const asset = clip && d.assets.find((a) => a.id === clip.assetId);
  if (!clip || !asset || !asset.hasAudio) return false;
  if (!requireFfmpeg()) return false;
  const fps = d.project.fps;
  const lo = Math.min(clip.inTicks, clip.outTicks);
  const span = Math.abs(clip.outTicks - clip.inTicks);
  store.set({ busy: 'Measuring loudness…' });
  try {
    const lufs = await backend.measureLoudness(asset.localPath, lo / fps, span / fps);
    if (lufs === null) {
      toast('info', 'This clip is silent, so there is nothing to normalise.');
      return false;
    }
    const gain = Math.min(ops.MAX_GAIN, 10 ** ((NORMALIZE_TARGET_LUFS - lufs) / 20));
    const ok = apply('Normalize loudness', (x) => ops.updateClip(x, clipId, { volume: gain, muted: false }));
    if (ok) {
      const db = 20 * Math.log10(gain);
      const capped = gain >= ops.MAX_GAIN - 1e-6;
      toast('success', `Measured ${lufs.toFixed(1)} LUFS; volume set to ${db >= 0 ? '+' : ''}${db.toFixed(1)} dB${capped ? ' (the maximum boost)' : ''}.`);
    }
    return ok;
  } catch (e) {
    toast('error', `Couldn't measure loudness: ${errorMessage(e)}`);
    return false;
  } finally {
    store.set({ busy: null });
  }
}

export function applyTransitionToTrack(clipId: string) {
  const d = currentDoc();
  const clip = d.clips.find((c) => c.id === clipId);
  const t = clip?.transitionIn;
  if (!clip || !t) return;
  let result = { applied: 0, skipped: 0 };
  const ok = apply('Apply transition to all', (x) => {
    const r = ops.applyTransitionToTrack(x, clip.trackId, t.durationTicks, { kind: t.kind, direction: t.direction });
    result = r;
    return r.doc;
  });
  if (ok) toast('info', `Transition applied to ${result.applied} cut${result.applied === 1 ? '' : 's'}${result.skipped ? `; ${result.skipped} skipped (gaps or clips too short)` : ''}.`);
}

// ── clipboard ──

let clipboard: ops.ClipboardPayload | null = null;

export function hasClipboard(): boolean {
  return !!clipboard;
}

/** The selected clip (with its detached sound, if any) or text, ready to paste. */
function selectionPayload(): ops.ClipboardPayload | null {
  const sel = store.get().selection;
  const d = docOf(store.get());
  if (!sel || !d || sel.kind === 'caption') return null;
  if (sel.kind === 'text') return d.textOverlays.some((t) => t.id === sel.id) ? ops.copyItems(d, [], [sel.id]) : null;
  if (!d.clips.some((c) => c.id === sel.id)) return null;
  const ids = [sel.id, ...d.clips.filter((c) => c.audioOnly && c.detachedFrom === sel.id).map((c) => c.id)];
  return ops.copyItems(d, ids);
}

export function copySelection(): boolean {
  const payload = selectionPayload();
  if (!payload) {
    toast('info', 'Select a clip or text to copy.');
    return false;
  }
  clipboard = payload;
  store.set({ clipboardReady: true });
  toast('info', payload.texts.length ? 'Text copied.' : 'Clip copied.');
  return true;
}

export function cutSelection() {
  if (!copySelection()) return;
  deleteSelection(false);
}

function pastePayload(payload: ops.ClipboardPayload, at: Ticks, label: string) {
  let first: Selection | null = null;
  const ok = apply(label, (d) => {
    const r = ops.pasteItems(d, payload, at);
    first = r.clipIds.length ? { kind: 'clip', id: r.clipIds[0] } : r.textIds.length ? { kind: 'text', id: r.textIds[0] } : null;
    return r.doc;
  });
  if (ok && first) select(first);
}

/** Paste at the playhead (or `at`). */
export function pasteClipboard(at = Math.floor(playhead())) {
  if (!clipboard) {
    toast('info', 'Copy a clip or text first.');
    return;
  }
  pastePayload(clipboard, at, 'Paste');
}

/** Place a copy of the selection right after itself (the clipboard is left alone). */
export function duplicateSelection() {
  const payload = selectionPayload();
  if (!payload) {
    toast('info', 'Select a clip or text to duplicate.');
    return;
  }
  const first = payload.clips.find((c) => !c.audioOnly) ?? payload.clips[0];
  const end = first ? ops.clipEnd(first) : payload.texts[0].endTicks;
  pastePayload(payload, end, 'Duplicate');
}

export function addTextAtPlayhead(preset: 'title' | 'lower' | 'plain' = 'plain') {
  let id = '';
  apply('Add text', (d) => {
    const r = ops.addText(d, playhead(), preset === 'title' ? 'Your title' : preset === 'lower' ? 'Name · Place' : 'Your text here');
    id = r.id;
    if (preset === 'lower') {
      const s = Math.min(d.project.width, d.project.height);
      return ops.updateText(r.doc, id, { y: 0.78, fontSize: Math.round(s * 0.05), boxColor: '#111216', boxOpacity: 0.7, bold: false });
    }
    if (preset === 'title') return ops.updateText(r.doc, id, { y: 0.4, fontSize: Math.round(Math.min(d.project.width, d.project.height) * 0.1) });
    return r.doc;
  });
  if (id) {
    select({ kind: 'text', id });
    store.set({ leftTab: 'text' });
  }
}

export function addCaptionAtPlayhead() {
  let id = '';
  if (apply('Add caption', (d) => {
    const r = ops.addCue(d, playhead());
    id = r.id;
    return r.doc;
  }))
    select({ kind: 'caption', id });
}

export function setZoom(z: number) {
  store.set({ zoom: Math.max(8, Math.min(600, z)) });
}

// ───────────────────────────── export ─────────────────────────────

export function offlineAssetIds(): Set<string> {
  const st = store.get().assetStatus;
  return new Set(Object.entries(st).filter(([, v]) => v.offline).map(([k]) => k));
}

export function openExport() {
  const s = store.get();
  if (!s.history) return;
  engine?.pause();
  if (s.export.phase !== 'running' && s.export.phase !== 'preparing') store.set({ export: idleExport });
  store.set({ exportOpen: true });
}

export function closeExport() {
  const p = store.get().export.phase;
  if (p === 'running' || p === 'preparing') return;
  store.set({ exportOpen: false });
}

export async function startExport(outputPath: string, quality: QualityPreset): Promise<RenderJob | null> {
  const d = currentDoc();
  if (!requireFfmpeg()) return null;
  const problems = exportProblems(d, offlineAssetIds());
  if (problems.length) {
    store.set({ export: { ...idleExport, phase: 'failed', note: problems.join(' '), errorKind: 'invalid' } });
    return null;
  }
  const startedAt = Date.now();
  store.set({ export: { ...idleExport, phase: 'preparing', note: 'Preparing text and captions…', startedAt } });
  try {
    const comp = buildComposition(d);
    // Reversed clips export from a reversed copy of the original (built now if the cache lost it).
    const reversedPaths = new Map<string, string>();
    const needed = reversedAssetsNeeded(comp);
    for (const [i, id] of needed.entries()) {
      store.set({ export: { ...idleExport, phase: 'preparing', note: `Preparing reversed clips (${i + 1} of ${needed.length})…`, startedAt } });
      reversedPaths.set(id, await startVariant(id, 'reverse'));
    }
    store.set({ export: { ...idleExport, phase: 'preparing', note: 'Preparing text and captions…', startedAt } });
    const raster = new Map<string, RasterizedOverlay>();
    for (const o of comp.overlays) raster.set(o.id, await rasterizeOverlay(o.spec));
    const plan = buildRenderPlan(d, comp, raster, outputSettings(outputPath, quality), reversedPaths);
    const job: RenderJob = {
      id: newId('render'),
      snapshot: { ...plan, overlays: plan.overlays.map(({ pngBase64: _b, ...o }) => o) },
      state: 'running',
      progress: 0,
      error: null,
      outputPath,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: null,
      verification: null,
    };
    store.set({ export: { ...idleExport, phase: 'running', job, startedAt } });
    try {
      const outcome = await backend.startRender(job.id, plan);
      const done: RenderJob = { ...job, state: 'succeeded', progress: 1, finishedAt: new Date().toISOString(), verification: outcome.verification };
      store.set({ export: { ...idleExport, phase: 'done', job: done, outcome, startedAt } });
      return done;
    } catch (e) {
      const cancelled = errorKind(e) === 'cancelled';
      const failed: RenderJob = { ...job, state: cancelled ? 'cancelled' : 'failed', error: cancelled ? null : errorMessage(e), finishedAt: new Date().toISOString() };
      store.set({
        export: { ...idleExport, phase: cancelled ? 'cancelled' : 'failed', job: failed, note: cancelled ? null : errorMessage(e), errorKind: errorKind(e), startedAt },
      });
      return failed;
    }
  } catch (e) {
    store.set({ export: { ...idleExport, phase: 'failed', note: errorMessage(e), errorKind: errorKind(e), startedAt } });
    return null;
  }
}

export async function cancelExport() {
  const job = store.get().export.job;
  if (job && store.get().export.phase === 'running') await backend.cancelJob(job.id);
}

export interface VerificationCheck {
  label: string;
  expected: string;
  actual: string;
  ok: boolean;
}

/** Compare the exported file (as read back by ffprobe) with the project the preview plays. */
export function verificationChecks(job: RenderJob): VerificationCheck[] {
  const v = job.verification;
  if (!v) return [];
  const { fps, durationTicks, width, height } = job.snapshot;
  const expected = durationTicks / fps;
  const checks: VerificationCheck[] = [
    { label: 'Frames', expected: `${durationTicks}`, actual: `${v.videoFrames ?? '?'}`, ok: v.videoFrames === durationTicks },
    {
      label: 'Video duration',
      expected: `${expected.toFixed(3)} s`,
      actual: v.videoDurationSec !== null ? `${v.videoDurationSec.toFixed(3)} s` : '?',
      ok: v.videoDurationSec !== null && Math.abs(v.videoDurationSec - expected) <= 0.5 / fps,
    },
    {
      label: 'Audio duration',
      expected: `${expected.toFixed(3)} s`,
      actual: v.audioDurationSec !== null ? `${v.audioDurationSec.toFixed(3)} s` : 'no audio',
      // AAC frames are 1024 samples (21.3 ms at 48 kHz); allow one frame of padding.
      ok: v.audioDurationSec !== null && Math.abs(v.audioDurationSec - expected) <= 0.0215,
    },
    { label: 'Size', expected: `${width}×${height}`, actual: `${v.width}×${v.height}`, ok: v.width === width && v.height === height },
    { label: 'Frame rate', expected: `${fps} fps`, actual: v.fps ? `${Math.round(v.fps * 100) / 100} fps` : '?', ok: !!v.fps && Math.abs(v.fps - fps) < 0.01 },
  ];
  return checks;
}

export async function openExportedFile() {
  const out = store.get().export.outcome;
  if (!out) return;
  try {
    await backend.openOutput(out.outputPath);
  } catch (e) {
    toast('error', errorMessage(e));
  }
}

export async function revealExportedFile() {
  const out = store.get().export.outcome;
  if (!out) return;
  try {
    await backend.revealOutput(out.outputPath);
  } catch (e) {
    toast('error', errorMessage(e));
  }
}

// ───────────────────────────── sample project ─────────────────────────────

export async function loadSampleProject() {
  if (!requireFfmpeg()) return;
  if (!(await confirmDiscard('Open the sample project'))) return;
  store.set({ busy: 'Generating original sample footage…' });
  try {
    const set = await backend.createSamples();
    const results = await backend.importMedia(set.media);
    const failed = results.find((r) => r.status === 'error');
    if (failed && failed.status === 'error') throw new Error(failed.message);
    let doc = createDoc({ name: 'Sample — Harbor to meadow', aspect: '9:16', resolution: '1080p', fps: 30, isSample: true });
    const fps = doc.project.fps;
    const assets = results.map((r) => (r.status === 'ok' ? mediaInfoToAsset(r.info, fps) : null)).filter((a): a is Asset => !!a);
    doc = ops.addAssets(doc, assets).doc;
    const [harbor, , meadow, music] = assets;
    const c1 = ops.addClip(doc, harbor.id);
    doc = ops.trimClipEnd(c1.doc, c1.clipId, 5 * fps);
    doc = ops.fitClip(doc, c1.clipId, 'fill');
    const c2 = ops.addClip(doc, meadow.id);
    doc = ops.trimClipEnd(c2.doc, c2.clipId, 5 * fps + 4 * fps);
    doc = ops.setTransition(doc, c2.clipId, 15);
    const t = ops.addText(doc, 0, 'Harbor → Meadow');
    doc = ops.updateText(t.doc, t.id, { endTicks: 3 * fps, y: 0.2 });
    const m = ops.addClip(doc, music.id);
    doc = ops.trimClipEnd(m.doc, m.clipId, doc.project.durationTicks);
    doc = ops.updateClip(doc, m.clipId, { volume: 0.5, fadeInTicks: fps, fadeOutTicks: Math.round(1.5 * fps) });
    const srt = await backend.readText(set.captions, MAX_SRT_BYTES);
    doc = ops.importCaptions(doc, parseSrt(srt, fps).cues, 'replace');
    await openDoc(doc, null);
    toast('success', 'Sample project ready. Its footage was generated on this computer and is free to use.');
  } catch (e) {
    toast('error', `Couldn't create the sample project: ${errorMessage(e)}`);
  } finally {
    store.set({ busy: null });
  }
}

// ───────────────────────────── startup ─────────────────────────────

let started = false;
export async function initApp() {
  if (started) return;
  started = true;
  void enableTestHooks();
  if (!isDesktop()) {
    await checkFfmpeg();
    return;
  }
  await Promise.all([checkFfmpeg(), checkRecovery()]);
  void backend.onRenderProgress(({ jobId, progress }) => {
    const ex = store.get().export;
    if (ex.job?.id === jobId && ex.phase === 'running') store.set({ export: { ...ex, job: { ...ex.job, progress } } });
  });
  void backend.onProxyProgress(({ jobId, progress }) => {
    const st = store.get().assetStatus;
    const entry = Object.entries(st).find(([, v]) => v.jobId === jobId);
    if (entry) {
      store.set({ assetStatus: { ...st, [entry[0]]: { ...entry[1], proxyProgress: progress } } });
      return;
    }
    // Derived copies (reversed / noise-reduced) report on the same channel.
    for (const [assetId, v] of Object.entries(st)) {
      for (const [kind, vs] of Object.entries(v.variants)) {
        if (vs?.jobId === jobId) setVariant(assetId, kind as VariantKind, { progress });
      }
    }
  });
  void backend.onFileDrop(
    (paths) => {
      if (store.get().screen !== 'editor') {
        const proj = paths.find((p) => p.toLowerCase().endsWith('.clipyard'));
        if (proj) void openProjectPath(proj);
        else toast('info', 'Create or open a project first, then drop media onto it.');
        return;
      }
      const proj = paths.find((p) => p.toLowerCase().endsWith('.clipyard'));
      if (proj) void openProjectPath(proj);
      else void importPaths(paths);
    },
    (over) => store.set({ dropHover: over }),
  );
  void backend.onCloseRequested(handleWindowClose);
}

/**
 * The acceptance scripts drive the app through `window.__clipyard`. It exists only in dev builds
 * and in test builds (`npm run app:build:test`); a regular release build never exposes it.
 */
async function enableTestHooks() {
  if (import.meta.env.DEV) return exposeTestHooks();
  if (!isDesktop()) return;
  try {
    if ((await backend.appInfo()).testHooks) exposeTestHooks();
  } catch {
    /* no hooks */
  }
}

/** Read-mostly automation hooks used by the acceptance tests (drive the real UI code paths). */
function exposeTestHooks() {
  (window as unknown as { __clipyard: unknown }).__clipyard = {
    store,
    playheadStore,
    ops,
    buildComposition,
    formatTimecode,
    actions: {
      newProject,
      openProjectPath,
      importPaths,
      addAssetToTimeline,
      apply,
      undo,
      redo,
      seek,
      select,
      splitAtPlayhead,
      startExport,
      cancelExport,
      loadSampleProject,
      writeProject,
      importSrtPath,
      closeProject,
      restoreRecovery,
      discardRecovery,
      setClipSpeed,
      setClipReversed,
      freezeAtPlayhead,
      detachClipAudio,
      reattachClipAudio,
      normalizeClipLoudness,
      applyTransitionToTrack,
      copySelection,
      cutSelection,
      pasteClipboard,
      duplicateSelection,
      startVariant,
    },
    engine: () => engine,
    isDirty: () => isDirty(store.get()),
    serialize: () => {
      const s = store.get();
      return s.history ? serializeProject(s.history.present, s.projectPath) : null;
    },
  };
}
