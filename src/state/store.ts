/**
 * Editor state and actions. The ProjectDoc lives in an undo history; every edit goes through
 * `apply()` which runs a pure model operation and reports `EditError`s as toasts.
 */
import { useSyncExternalStore } from 'react';
import { buildComposition } from '../model/composition';
import { createDoc, newId, sizeForShortSide, type NewProjectOptions } from '../model/doc';
import { commit, createHistory, mapAll, redo as historyRedo, undo as historyUndo, undoLabel, redoLabel, type History } from '../model/history';
import * as ops from '../model/ops';
import { baseName, dirName, parseProject, ProjectFileError, serializeProject } from '../model/projectFile';
import {
  buildRenderPlan,
  exportFrameCount,
  exportProblems,
  isAudioOnly,
  outputSettings,
  reversedAssetsNeeded,
  type ExportFormat,
  type PlanImage,
  type QualityPreset,
  type RasterizedOverlay,
} from '../model/renderPlan';
import { buildCaptions, type CaptionLength } from '../model/autoCaptions';
import { cuesInRange, MAX_SRT_BYTES, parseSrt, writeSrt } from '../model/srt';
import { durationSecToTicks, formatTimecode } from '../model/ticks';
import {
  EditError,
  type Asset,
  type Clip,
  type ClipLut,
  type ColorAdjust,
  type KeyframeProp,
  type ProjectDoc,
  type RenderJob,
  type Ticks,
  type TransitionDirection,
  type TextStyle,
  type TransitionKind,
} from '../model/types';
import { backend, errorKind, errorMessage, isDesktop, type EncoderSupport, type FfmpegTools, type MediaInfo, type RenderOutcome, type SpeechStatus } from '../platform/backend';
import type { LutTable } from '../render/effectsGL';
import { rasterizeMask } from '../render/maskRaster';
import type { PreviewEngine } from '../render/previewEngine';
import { rasterizeTextForExport } from '../render/textExport';
import { shortcut } from '../ui/platform';
import { loadLookPresets, loadLutLibrary, loadProjectsFolder, saveLookPresets, saveLutLibrary, type LookPreset } from '../ui/prefs';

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

/** `transition`: the transition INTO clip `id`; `adjust`: an adjustment layer. */
export type SelectionKind = 'clip' | 'text' | 'caption' | 'adjust' | 'transition';
export interface Selection {
  kind: SelectionKind;
  id: string;
}

/** Something being dragged from the left panel onto the timeline. */
export interface PanelDrag {
  kind: 'asset' | 'transition' | 'filter' | 'preset' | 'lut' | 'adjustment';
  /** Asset id, transition kind, filter id, saved preset id, LUT file path or 'custom'. */
  id: string;
  direction?: TransitionDirection;
  name: string;
  x: number;
  y: number;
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
  binDrag: PanelDrag | null;
  /** Files from the computer being dragged over the window (page pixels), or null. */
  fileDrag: { x: number; y: number } | null;
  timelineHeight: number;
  leftTab: LeftTab;
  /** Player view (not project data): zoom (0 = fit), half-resolution preview, rulers and guides. */
  player: PlayerView;
  /** Something has been copied (enables Paste). */
  clipboardReady: boolean;
  /** LUT files the project uses, by path (the tables themselves live in `lutTables`). */
  lutStatus: Record<string, { state: 'loading' | 'ready' | 'failed'; error: string | null }>;
  /** Eyedropper: the next click on the preview picks the key colour for this clip. */
  picking: { clipId: string } | null;
  /** Export encoders that work on this machine (probed when the export dialog opens). */
  encoders: EncoderSupport | null;
  /** Adjustment presets the user saved. */
  presets: LookPreset[];
  /** LUT files the user imported into the Adjustment panel (kept between sessions). */
  lutLibrary: Array<{ path: string; name: string }>;
  /** The clip whose Mask panel is open: the preview shows that mask's handles. */
  maskEditing: string | null;
  /** A guide being dragged out of a ruler (project pixels). */
  guideDraft: { axis: 'x' | 'y'; v: number } | null;
  /** Auto captions: what is installed, and a download or transcription in progress. */
  speech: SpeechState;
}

export interface SpeechState {
  status: SpeechStatus | null;
  job: { kind: 'install' | 'transcribe'; id: string; progress: number; note: string } | null;
  error: string | null;
}

export type LeftTab = 'media' | 'text' | 'captions' | 'transitions' | 'filters' | 'adjustment';

export interface PlayerView {
  /** Preview zoom (1 = 100% of the project size); 0 fits the canvas to the player. */
  zoom: number;
  /** Draw the preview at half resolution (smoother on slow machines). */
  half: boolean;
  rulers: boolean;
  /** Guide lines, in project pixels. */
  guides: { x: number[]; y: number[] };
  /** Show the title-safe area and centre lines. */
  safeZone: boolean;
}

const idleExport: ExportState = { phase: 'idle', job: null, note: null, errorKind: null, outcome: null, startedAt: 0 };

/** Loaded LUT tables by file path (kept out of the store state: they can be large). */
export const lutTables = new Map<string, LutTable>();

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
  fileDrag: null,
  timelineHeight: typeof window === 'undefined' ? 300 : Math.max(220, Math.min(330, Math.round(window.innerHeight * 0.36))),
  leftTab: 'media',
  player: { zoom: 0, half: false, rulers: false, guides: { x: [], y: [] }, safeZone: false },
  clipboardReady: false,
  lutStatus: {},
  picking: null,
  encoders: null,
  presets: typeof window === 'undefined' ? [] : loadLookPresets(),
  lutLibrary: typeof window === 'undefined' ? [] : loadLutLibrary(),
  maskEditing: null,
  guideDraft: null,
  speech: { status: null, job: null, error: null },
});

/** Playhead lives in its own store so 60 fps updates don't re-render the whole editor. */
export const playheadStore = new Store<{ frame: number }>({ frame: 0 });

export function useEditor<R>(sel: (s: EditorState) => R): R {
  return useSyncExternalStore(store.subscribe, () => sel(store.get()));
}
export function usePlayhead(): number {
  return useSyncExternalStore(playheadStore.subscribe, () => playheadStore.get().frame);
}
/** Whole playhead frame while paused (-1 during playback, so panels don't re-render 30 times a second). */
export function usePausedFrame(): number {
  return useSyncExternalStore(playheadStore.subscribe, () => (store.get().playing ? -1 : Math.floor(playheadStore.get().frame)));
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
      (sel.kind === 'caption' && d.captions.some((c) => c.id === sel.id)) ||
      (sel.kind === 'adjust' && d.adjustments.some((a) => a.id === sel.id)) ||
      (sel.kind === 'transition' && d.clips.some((c) => c.id === sel.id && c.transitionIn));
    if (!exists) store.set({ selection: null });
  }
  if (playhead() > d.project.durationTicks) seek(d.project.durationTicks);
  if (s.picking && !d.clips.some((c) => c.id === s.picking!.clipId)) store.set({ picking: null });
  scheduleAutosave();
  ensureVariants();
  ensureLuts();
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

/**
 * Keep edits safe without the user pressing Save. A project with a file (every new project gets
 * one in its own folder) is saved straight into that file. One without a file (the sample, or a
 * project whose file couldn't be written) goes to the recovery file, offered on the start screen.
 * Runs one at a time, each writing the latest state, so an older edit never lands after a newer one.
 */
let autosaveChain: Promise<void> = Promise.resolve();
function runAutosave(): Promise<void> {
  autosaveChain = autosaveChain.then(autosaveNow, autosaveNow);
  return autosaveChain;
}

async function autosaveNow() {
  const s = store.get();
  const d = docOf(s);
  if (!d) return;
  const path = s.projectPath;
  if (isDirty(s) && path) {
    try {
      await backend.saveProject(path, serializeProject(d, path));
      const now = store.get();
      if (now.history && now.projectPath === path) store.set({ savedRev: revOf(d), autosaveError: null });
      await clearRecoveryFile();
      return;
    } catch (e) {
      try {
        await writeRecoveryFile(d, path);
        store.set({
          autosaveError: `Couldn't save to “${baseName(path)}”: ${errorMessage(e)} Your edits are kept in a recovery copy — use Save as (${shortcut('Ctrl+Shift+S')}) to save them somewhere else.`,
        });
      } catch {
        store.set({ autosaveError: `Autosave failed: ${errorMessage(e)} Your edits are still open — save the project to keep them.` });
      }
      return;
    }
  }
  try {
    if (!isDirty(s)) await clearRecoveryFile();
    else await writeRecoveryFile(d, path);
    if (store.get().autosaveError) store.set({ autosaveError: null });
  } catch (e) {
    store.set({ autosaveError: `Autosave failed: ${errorMessage(e)} Your edits are still open — save the project to keep them.` });
  }
}

function writeRecoveryFile(d: ProjectDoc, projectPath: string | null) {
  return backend.writeAutosave(
    JSON.stringify({
      format: AUTOSAVE_FORMAT,
      version: 1,
      savedAt: new Date().toISOString(),
      projectPath,
      name: d.project.name,
      project: serializeProject(d, projectPath),
    }),
  );
}

/**
 * Delete the recovery file, unless the start screen is still offering it: edits from a crash
 * that the user hasn't restored or discarded must survive starting, opening or closing projects.
 */
async function clearRecoveryFile() {
  if (store.get().recovery) return;
  await backend.clearAutosave().catch(() => {});
}

/** Save now instead of when the autosave timer fires. True when nothing is left unsaved. */
async function flushAutosave(): Promise<boolean> {
  const s = store.get();
  if (!isDirty(s)) return true;
  if (!s.projectPath || !isDesktop()) return false;
  window.clearTimeout(autosaveTimer);
  await runAutosave();
  return !isDirty(store.get());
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
    // A project with a file gets the restored edits saved into it by autosave.
    toast('success', r.projectPath ? `Unsaved changes restored into “${baseName(r.projectPath)}”.` : 'Unsaved changes restored. Save the project to keep them.');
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
  // A project with a file saves its last edits now rather than asking.
  if (await flushAutosave()) return true;
  const s = store.get();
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
  const staleProxies: string[] = [];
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
      // A preview copy that's gone, or was made with older rules (540p), is rebuilt.
      if (a.proxyPath && !c.proxyOk) {
        staleProxies.push(c.id);
        if (c.status !== 'missing') regen.push(c.id);
      }
      if (a.proxyPath && c.proxyOk) assetStatus[c.id] = { ...assetStatus[c.id], needsProxy: true, proxy: 'ready', proxyProgress: 1 };
      if (c.status !== 'missing' && !c.thumbsOk) thumbRegen.push(c.id);
    }
    if (moved) toast('info', `Found ${moved} moved media file${moved > 1 ? 's' : ''} next to the project.`);
    const missing = checks.filter((c) => c.status === 'missing').length;
    if (missing) toast('error', `${missing} media file${missing > 1 ? 's are' : ' is'} offline. Use “Relink” in the media bin to find ${missing > 1 ? 'them' : 'it'}.`);
  }
  // Thumbnails and preview copies missing from the cache are rebuilt in the background; until then
  // the bin and timeline show the kind icon and the preview says it's building the copy. That's
  // display state, so it never counts as an unsaved change.
  let shown = working;
  for (const id of thumbRegen) shown = ops.patchAsset(shown, id, { thumbPath: null, stripPath: null, wavePath: null });
  for (const id of staleProxies) shown = ops.patchAsset(shown, id, { proxyPath: null });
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
    picking: null,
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
  ensureLuts();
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

/** The folder new projects are created in: the one the user picked, else Videos\Clipyard Projects. */
export async function projectsFolder(): Promise<string> {
  return loadProjectsFolder() ?? (await backend.defaultProjectsFolder());
}

/**
 * Start a project. On the desktop it gets its own folder, `<projects folder>\<name>`, and is saved
 * there at once, so it's never "not saved yet": autosave keeps the file current from then on.
 * Returns false when nothing was started (the user kept their edits, or the folder couldn't be made).
 */
export async function newProject(opts: NewProjectOptions, folder?: string | null): Promise<boolean> {
  if (!(await confirmDiscard('Start a new project'))) return false;
  const doc = createDoc(opts);
  if (!isDesktop()) {
    await openDoc(doc, null);
    return true;
  }
  let path: string;
  try {
    path = await backend.createProjectFolder(folder ?? (await projectsFolder()), opts.name);
    await backend.saveProject(path, serializeProject(doc, path));
  } catch (e) {
    toast('error', `Couldn't create the project: ${errorMessage(e)} Pick another folder under “Save in”.`);
    return false;
  }
  await openDoc(doc, path);
  addRecent(path, doc.project.name);
  void clearRecoveryFile();
  return true;
}

/** Show the open project's file in File Explorer. */
export async function revealProject() {
  const path = store.get().projectPath;
  if (!path) return;
  try {
    await backend.revealProject(path);
  } catch (e) {
    toast('error', errorMessage(e));
  }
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
    void clearRecoveryFile();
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
    void clearRecoveryFile();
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
  void clearRecoveryFile();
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
  // A project with a file saves its last edits now; only one without a file needs asking.
  if (await flushAutosave()) {
    if (s.history) await clearRecoveryFile();
    return true;
  }
  const ok = await backend.confirm(`“${docOf(s)?.project.name}” has unsaved changes. Close without saving?`, {
    title: 'Unsaved changes',
    okLabel: 'Close without saving',
    cancelLabel: 'Keep editing',
  });
  if (ok) await clearRecoveryFile();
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

/**
 * Import files into the open project. Returns the asset ids in input order (files already in the
 * project give their existing id). `forTimeline`: the files are being dropped on the timeline, so
 * files already in the project are fine and need no notice.
 */
export async function importPaths(paths: string[], opts: { forTimeline?: boolean } = {}): Promise<string[]> {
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
    else if (!opts.forTimeline) toast('info', 'Those files are already in the project.');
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
    // null: the preview plays the original (e.g. 1440p MP4 that older versions copied at 540p).
    setStatus(path ? { proxy: 'ready', proxyProgress: 1, jobId: null } : { proxy: 'none', proxyProgress: 0, jobId: null, needsProxy: false, proxyReason: null });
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

// ───────────────────────────── LUTs ─────────────────────────────

/** Load a LUT table for the preview (shared by every clip using that file). */
export async function loadLutTable(path: string): Promise<boolean> {
  store.set((s) => ({ lutStatus: { ...s.lutStatus, [path]: { state: 'loading', error: null } } }));
  try {
    const lut = await backend.loadLut(path);
    lutTables.set(path, { size: lut.size, data: Float32Array.from(lut.data) });
    store.set((s) => ({ lutStatus: { ...s.lutStatus, [path]: { state: 'ready', error: null } } }));
    return true;
  } catch (e) {
    lutTables.delete(path);
    store.set((s) => ({ lutStatus: { ...s.lutStatus, [path]: { state: 'failed', error: errorMessage(e) } } }));
    return false;
  }
}

/** Load every LUT the project uses that isn't loaded yet. */
export function ensureLuts() {
  const s = store.get();
  const d = docOf(s);
  if (!d || !isDesktop()) return;
  for (const item of [...d.clips, ...d.adjustments]) {
    const p = item.lut?.path;
    if (p && !s.lutStatus[p]) void loadLutTable(p);
  }
}

/** The Adjustment panel's LUT list: the user's library, then LUTs this project uses or that were loaded this session. */
export function knownLuts(): Array<{ path: string; name: string }> {
  const s = store.get();
  const d = docOf(s);
  const out = new Map<string, string>();
  for (const l of s.lutLibrary) out.set(l.path, l.name);
  for (const item of [...(d?.clips ?? []), ...(d?.adjustments ?? [])]) if (item.lut && !out.has(item.lut.path)) out.set(item.lut.path, item.lut.name);
  for (const [path, st] of Object.entries(s.lutStatus)) if (st.state === 'ready' && !out.has(path)) out.set(path, baseName(path).replace(/\.cube$/i, ''));
  return [...out].map(([path, name]) => ({ path, name }));
}

/** Choose a .cube file, load it and add it to the LUT library (returns it for applying); the project is unchanged. */
export async function pickLut(): Promise<ClipLut | null> {
  const path = await backend.pickLut();
  if (!path) return null;
  if (!(await loadLutTable(path))) {
    toast('error', store.get().lutStatus[path]?.error ?? 'That LUT file could not be read.');
    return null;
  }
  const name = baseName(path).replace(/\.cube$/i, '');
  const lutLibrary = [...store.get().lutLibrary.filter((l) => l.path !== path), { path, name }];
  store.set({ lutLibrary });
  saveLutLibrary(lutLibrary);
  return { path, name, intensity: 1 };
}

/** Take a LUT out of the library (projects that use it keep it). */
export function forgetLut(path: string) {
  const lutLibrary = store.get().lutLibrary.filter((l) => l.path !== path);
  store.set({ lutLibrary });
  saveLutLibrary(lutLibrary);
}

// ───────────────────────────── filters, adjustment layers, presets ─────────────────────────────

/** Put a built-in filter on a clip at full strength (replaces its previous filter). */
export function applyFilterToClip(clipId: string, filterId: string | null) {
  if (apply(filterId ? 'Apply filter' : 'Remove filter', (d) => ops.updateClip(d, clipId, { filter: filterId ? { id: filterId, intensity: 1 } : null }))) select({ kind: 'clip', id: clipId });
}

/** Add an adjustment layer at the playhead (optionally carrying a filter) and select it. */
export function addAdjustmentAt(
  at = Math.floor(playhead()),
  filterId: string | null = null,
  look: { color?: ColorAdjust; lut?: ClipLut | null; name?: string } = {},
): string | null {
  let id = '';
  if (look.lut && !lutTables.has(look.lut.path)) void loadLutTable(look.lut.path);
  const ok = apply('Add adjustment layer', (d) => {
    const r = ops.addAdjustment(d, at, { filter: filterId ? { id: filterId, intensity: 1 } : null, color: look.color, lut: look.lut ?? null, name: look.name });
    id = r.id;
    return r.doc;
  });
  if (!ok) return null;
  select({ kind: 'adjust', id });
  return id;
}

export function savePreset(name: string, look: { color: ColorAdjust; lut: ClipLut | null; filter: LookPreset['filter'] }) {
  const n = name.trim().slice(0, 40) || 'My look';
  const presets = [...store.get().presets.filter((p) => p.name !== n), { id: newId('look'), name: n, color: { ...look.color }, lut: look.lut ? { ...look.lut } : null, filter: look.filter ? { ...look.filter } : null }];
  store.set({ presets });
  saveLookPresets(presets);
  toast('success', `Saved “${n}”. Find it under My presets in the Adjustment panel.`);
}

export function deletePreset(id: string) {
  const before = store.get().presets;
  const gone = before.find((p) => p.id === id);
  if (!gone) return;
  const presets = before.filter((p) => p.id !== id);
  store.set({ presets });
  saveLookPresets(presets);
  toast('info', `Deleted the preset “${gone.name}”.`, {
    label: 'Undo',
    run: () => {
      const back = [...store.get().presets.filter((p) => p.id !== id), gone];
      store.set({ presets: back });
      saveLookPresets(back);
    },
  });
}

/** Apply a saved look to a clip or an adjustment layer. */
export function applyPreset(target: Selection, presetId: string) {
  const p = store.get().presets.find((x) => x.id === presetId);
  if (!p) return;
  if (p.lut) void loadLutTable(p.lut.path);
  const patch = { color: { ...p.color }, lut: p.lut ? { ...p.lut } : null, filter: p.filter ? { ...p.filter } : null };
  if (target.kind === 'clip') apply(`Apply ${p.name}`, (d) => ops.updateClip(d, target.id, patch));
  else if (target.kind === 'adjust') apply(`Apply ${p.name}`, (d) => ops.updateAdjustment(d, target.id, patch));
}

/** Put a LUT (already loaded, or loading) on a clip or an adjustment layer at full intensity. */
export function applyLutTo(target: Selection, lut: { path: string; name: string }) {
  if (!lutTables.has(lut.path)) void loadLutTable(lut.path);
  const value = { path: lut.path, name: lut.name, intensity: 1 };
  if (target.kind === 'clip') apply('Apply LUT', (d) => ops.updateClip(d, target.id, { lut: value }));
  else if (target.kind === 'adjust') apply('Apply LUT', (d) => ops.updateAdjustment(d, target.id, { lut: value }));
}

/** The selected clip (with a picture) or adjustment layer, which a look from the left panel's "+" goes on. */
export function lookTarget(): Selection | null {
  const s = store.get();
  const d = docOf(s);
  const sel = s.selection;
  if (!d || !sel) return null;
  if (sel.kind === 'adjust' && d.adjustments.some((a) => a.id === sel.id)) return sel;
  if (sel.kind === 'clip') {
    const c = d.clips.find((x) => x.id === sel.id);
    if (c && !c.audioOnly && d.assets.find((a) => a.id === c.assetId)?.kind !== 'audio') return sel;
  }
  return null;
}

/**
 * Apply something from the Filters or Adjustment panel to `target` (or, when that is null, to a new
 * adjustment layer starting at `at`). One undo step either way.
 */
export function applyLook(target: Selection | null, look: { filter?: string; preset?: string; lut?: { path: string; name: string }; custom?: boolean }, at = Math.floor(playhead())) {
  const preset = look.preset ? store.get().presets.find((p) => p.id === look.preset) : undefined;
  if (look.preset && !preset) return;
  if (!target) {
    if (look.custom) addAdjustmentAt(at);
    else if (look.filter) addAdjustmentAt(at, look.filter);
    else if (preset) addAdjustmentAt(at, preset.filter?.id ?? null, { color: preset.color, lut: preset.lut, name: preset.name });
    else if (look.lut) addAdjustmentAt(at, null, { lut: { ...look.lut, intensity: 1 } });
    return;
  }
  if (look.filter) {
    if (target.kind === 'clip') applyFilterToClip(target.id, look.filter);
    else apply('Apply filter', (d) => ops.updateAdjustment(d, target.id, { filter: { id: look.filter!, intensity: 1 } }));
  } else if (preset) applyPreset(target, preset.id);
  else if (look.lut) applyLutTo(target, look.lut);
  else if (look.custom) addAdjustmentAt(at);
}

// ───────────────────────────── transitions from the panel ─────────────────────────────

/**
 * A transition that runs past the footage repeats edge frames ("duplicate frames"): say so,
 * with how many. Clip lengths never change.
 */
export function noteDuplicateFrames(clipId: string) {
  const d = currentDoc();
  if (!d.clips.some((c) => c.id === clipId)) return;
  const { outgoing, incoming } = ops.transitionDuplicateFrames(d, clipId);
  const n = outgoing + incoming;
  if (n > 0) {
    toast('info', `Not enough footage past the cut, so the transition repeats ${n} edge frame${n === 1 ? '' : 's'}. Clip lengths stay the same.`);
  }
}

/** Put a transition on the cut into `clipId` (half a second, or shorter when the clips are short). */
export function applyTransitionToClip(clipId: string, kind: TransitionKind, direction: TransitionDirection = 'left'): boolean {
  const d = currentDoc();
  const clip = d.clips.find((c) => c.id === clipId);
  if (!clip) return false;
  const fps = d.project.fps;
  const list = ops.trackClips(d, clip.trackId);
  const prev = list[list.findIndex((c) => c.id === clipId) - 1];
  if (!prev) {
    toast('info', 'Transitions go on a cut: drop it where two clips meet.');
    return false;
  }
  const dip = kind === 'dipBlack' || kind === 'dipWhite';
  const max = ops.maxTransitionTicks(d, clipId);
  if (max < (dip ? 2 : 1)) {
    toast('info', ops.clipEnd(prev) !== clip.startTicks ? 'Transitions go where two clips touch. Close the gap first.' : 'These clips are too short for a transition.');
    return false;
  }
  const len = Math.max(dip ? 2 : 1, Math.min(clip.transitionIn?.durationTicks ?? Math.round(fps / 2), max));
  const ok = apply(clip.transitionIn ? 'Change transition' : 'Add transition', (x) => ops.setTransition(x, clipId, len, { kind, direction }));
  if (ok) {
    select({ kind: 'transition', id: clipId });
    noteDuplicateFrames(clipId);
  }
  return ok;
}

/**
 * The cut nearest the playhead — on the selected clip's track, or on any video track when no clip
 * is selected: the clip after it.
 */
export function cutNearPlayhead(): string | null {
  const d = currentDoc();
  const sel = store.get().selection;
  const selClip = sel?.kind === 'clip' || sel?.kind === 'transition' ? d.clips.find((c) => c.id === sel.id) : undefined;
  const tracks = selClip ? [selClip.trackId] : d.tracks.filter((t) => t.kind === 'video').map((t) => t.id);
  const ph = playhead();
  let best: string | null = null;
  let dist = Infinity;
  for (const track of tracks) {
    const list = ops.trackClips(d, track);
    list.forEach((c, i) => {
      if (i === 0) return;
      if (!c.transitionIn && ops.clipEnd(list[i - 1]) !== c.startTicks) return;
      const dd = Math.abs(c.startTicks - ph);
      if (dd < dist) {
        dist = dd;
        best = c.id;
      }
    });
  }
  return best;
}

/** "+" on a transition: apply it to the cut nearest the playhead. */
export function applyTransitionNearPlayhead(kind: TransitionKind, direction: TransitionDirection = 'left') {
  const id = cutNearPlayhead();
  if (!id) {
    toast('info', 'There is no cut to put a transition on. Place two clips next to each other first.');
    return;
  }
  applyTransitionToClip(id, kind, direction);
}

// ───────────────────────────── player view ─────────────────────────────

export function setPlayerView(patch: Partial<PlayerView>) {
  store.set((s) => ({ player: { ...s.player, ...patch } }));
}

/** Choose a .cube file and apply it to a clip at full intensity. */
export async function importLutForClip(clipId: string) {
  const path = await backend.pickLut();
  if (!path) return;
  if (!(await loadLutTable(path))) {
    toast('error', store.get().lutStatus[path]?.error ?? 'That LUT file could not be read.');
    return;
  }
  const name = baseName(path).replace(/\.cube$/i, '');
  apply('Apply LUT', (d) => ops.updateClip(d, clipId, { lut: { path, name, intensity: 1 } }));
}

export function applyLookToTrack(clipId: string) {
  let count = 0;
  if (apply('Apply look to track', (d) => {
    const r = ops.applyLookToTrack(d, clipId);
    count = r.count;
    return r.doc;
  }))
    toast('success', `Applied this look to ${count} more clip${count === 1 ? '' : 's'}.`);
}

export function applyBackgroundToTrack(clipId: string) {
  let count = 0;
  if (apply('Apply background to track', (d) => {
    const r = ops.applyBackgroundToTrack(d, clipId);
    count = r.count;
    return r.doc;
  }))
    toast('success', `Applied this background to ${count} more clip${count === 1 ? '' : 's'}.`);
}

// ───────────────────────────── chroma key eyedropper ─────────────────────────────

export function startPicking(clipId: string) {
  engine?.pause();
  store.set({ picking: { clipId } });
}

export function stopPicking() {
  store.set({ picking: null });
}

/** Pick the key colour under a canvas point (project pixels). */
export function pickKeyColorAt(px: number, py: number): boolean {
  const p = store.get().picking;
  if (!p) return false;
  const color = engine?.pickColor(p.clipId, px, py) ?? null;
  if (!color) {
    toast('info', 'Click on the clip’s picture to pick the colour to remove.');
    return false;
  }
  store.set({ picking: null });
  return apply('Pick key colour', (d) => ops.updateClip(d, p.clipId, { chromaKey: { color } }));
}

// ───────────────────────────── keyframes ─────────────────────────────

/** Clip frame under the playhead, or null when the playhead isn't over the clip. */
export function clipFrameAtPlayhead(clip: Clip): number | null {
  const k = Math.floor(playhead()) - clip.startTicks;
  return k >= 0 && k < ops.clipDuration(clip) ? k : null;
}

/**
 * Keyframe button: add/remove a keyframe at the playhead. With several properties (Position is
 * X and Y) they go together: if any has a keyframe here, all lose theirs; otherwise all get one.
 */
export function toggleKeyframeAtPlayhead(clipId: string, prop: KeyframeProp | readonly KeyframeProp[]) {
  const props = typeof prop === 'string' ? [prop] : prop;
  const d = currentDoc();
  const clip = ops.getClip(d, clipId);
  const k = clipFrameAtPlayhead(clip);
  if (k === null) {
    toast('info', 'Move the playhead over the clip to add a keyframe there.');
    return;
  }
  const had = props.some((p) => clip.keyframes[p].some((x) => x.t === k));
  apply(had ? 'Remove keyframe' : 'Add keyframe', (doc) => {
    let out = doc;
    for (const p of props) if (ops.getClip(out, clipId).keyframes[p].some((x) => x.t === k) === had) out = ops.toggleKeyframe(out, clipId, p, k);
    return out;
  });
}

/** Section reset: stop animating `props` and set the given static values (one undo step). */
export function resetClipProps(clipId: string, label: string, props: readonly KeyframeProp[], patch: ops.ClipPatch) {
  apply(label, (doc) => {
    let out = doc;
    for (const p of props) out = ops.clearKeyframes(out, clipId, p);
    return ops.updateClip(out, clipId, patch);
  });
}

/** Move the playhead to the previous/next keyframe of a clip (any property, or one property). */
export function jumpToKeyframe(clipId: string, dir: -1 | 1, props?: KeyframeProp[]) {
  const clip = ops.getClip(currentDoc(), clipId);
  const times = ops.keyframeTimes(clip, props);
  const k = Math.floor(playhead()) - clip.startTicks;
  const t = dir < 0 ? [...times].reverse().find((x) => x < k) : times.find((x) => x > k);
  if (t !== undefined) seek(clip.startTicks + t);
}

/**
 * Add media dropped on the timeline (from the Media panel or the computer): lined up on the main
 * track, at the drop point elsewhere. Selects the first new clip.
 */
export function dropAssetsOnTimeline(assetIds: string[], at: ops.DropPoint): boolean {
  if (!assetIds.length) return false;
  let clipIds: string[] = [];
  const ok = apply(assetIds.length > 1 ? `Add ${assetIds.length} clips` : 'Add clip', (d) => {
    const r = ops.dropAssets(d, assetIds, at);
    clipIds = r.clipIds;
    return r.doc;
  });
  if (ok && clipIds.length) select({ kind: 'clip', id: clipIds[0] });
  return ok;
}

/** The timeline answers "what is under this point?" (page pixels); null = not over the timeline. */
let timelineDropPoint: ((x: number, y: number) => ops.DropPoint | null) | null = null;
export function setTimelineDropPoint(fn: typeof timelineDropPoint) {
  timelineDropPoint = fn;
}

/**
 * Files dropped from the computer at page point `at`: a project file opens; anything else is
 * imported, and when dropped on the timeline it is also added there.
 */
export async function dropFiles(paths: string[], at: { x: number; y: number } | null) {
  const proj = paths.find((p) => p.toLowerCase().endsWith('.clipyard'));
  if (store.get().screen !== 'editor') {
    if (proj) void openProjectPath(proj);
    else toast('info', 'Create or open a project first, then drop media onto it.');
    return;
  }
  if (proj) return void openProjectPath(proj);
  const point = at && timelineDropPoint ? timelineDropPoint(at.x, at.y) : null;
  const ids = await importPaths(paths, { forTimeline: !!point });
  // Only the files that became media (not .srt captions or files that failed to import).
  const d = docOf(store.get());
  const media = d ? ids.filter((id) => d.assets.some((a) => a.id === id)) : [];
  if (point && media.length) dropAssetsOnTimeline(media, point);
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
  } else if (sel.kind === 'adjust') {
    if (apply('Delete adjustment layer', (d) => ops.deleteAdjustments(d, [sel.id]))) toast('info', 'Adjustment layer deleted.', { label: 'Undo', run: undo });
  } else if (sel.kind === 'transition') {
    if (apply('Remove transition', (d) => ops.setTransition(d, sel.id, 0))) toast('info', 'Transition removed.', { label: 'Undo', run: undo });
  } else if (apply('Delete caption', (d) => ops.deleteCues(d, [sel.id]))) toast('info', 'Caption deleted.', { label: 'Undo', run: undo });
  select(null);
}

/** Timed-item kind of a selection (text, caption or adjustment layer), else null. */
const timedKind = (sel: Selection): ops.TimedKind | null => (sel.kind === 'text' || sel.kind === 'caption' || sel.kind === 'adjust' ? sel.kind : null);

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
    const kind = timedKind(sel);
    if (!kind) return;
    const item = [...d.textOverlays, ...d.captions, ...d.adjustments].find((t) => t.id === sel.id);
    if (item) apply('Move', (x) => ops.moveTimed(x, kind, sel.id, item.startTicks + delta), `nudge:${sel.id}`);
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
  else {
    const kind = timedKind(sel);
    if (kind) apply(edge === 'start' ? 'Trim start' : 'Trim end', (d) => ops.trimTimed(d, kind, sel.id, edge, at));
  }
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

/**
 * Add text at the playhead: plain, a title, a lower third, or (text styles) plain text
 * with a preset look.
 */
export function addTextAtPlayhead(preset: 'title' | 'lower' | 'plain' = 'plain', look?: Partial<TextStyle>) {
  let id = '';
  apply('Add text', (d) => {
    const r = ops.addText(d, playhead(), preset === 'title' ? 'Your title' : preset === 'lower' ? 'Name · Place' : 'Your text here');
    id = r.id;
    const s = Math.min(d.project.width, d.project.height);
    if (preset === 'lower') {
      return ops.updateText(r.doc, id, { y: 0.78, style: { fontSize: Math.round(s * 0.05), bold: false, shadow: null, background: { color: '#111216', opacity: 0.7, roundness: 0.22, padding: 40 } } });
    }
    if (preset === 'title') return ops.updateText(r.doc, id, { y: 0.4, style: { fontSize: Math.round(s * 0.1), ...look } });
    return look ? ops.updateText(r.doc, id, { style: look }) : r.doc;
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

/** 240–480 are GIF sizes; the rest are video sizes (short side in pixels). */
export type ExportResolution = 'project' | 240 | 320 | 480 | 720 | 1080 | 1440 | 2160;
export type EncoderChoice = 'auto' | 'software' | 'nvidia' | 'amd' | 'intel' | 'apple';

export interface ExportOptions {
  format: ExportFormat;
  quality: QualityPreset;
  resolution: ExportResolution;
  /** 0 = the project rate. */
  fps: number;
  codec: 'h264' | 'hevc';
  encoder: EncoderChoice;
  /** Target bitrate (Mbit/s); null = the quality preset. */
  bitrateMbps: number | null;
  /** Timeline part to export (end exclusive); null = everything. */
  range: { startTicks: number; endTicks: number } | null;
}

export const DEFAULT_EXPORT: ExportOptions = { format: 'mp4', quality: 'standard', resolution: 'project', fps: 0, codec: 'h264', encoder: 'auto', bitrateMbps: null, range: null };

const ENCODER_NAMES: Record<Exclude<EncoderChoice, 'auto'>, Record<'h264' | 'hevc', string>> = {
  software: { h264: 'libx264', hevc: 'libx265' },
  nvidia: { h264: 'h264_nvenc', hevc: 'hevc_nvenc' },
  amd: { h264: 'h264_amf', hevc: 'hevc_amf' },
  intel: { h264: 'h264_qsv', hevc: 'hevc_qsv' },
  apple: { h264: 'h264_videotoolbox', hevc: 'hevc_videotoolbox' },
};

/** Concrete FFmpeg encoder for a codec and choice: `auto` prefers a working GPU encoder. */
export function resolveEncoder(codec: 'h264' | 'hevc', choice: EncoderChoice, support: EncoderSupport | null): string {
  const works = (e: string) => !support || support.video.includes(e);
  if (choice !== 'auto') return ENCODER_NAMES[choice][codec];
  for (const c of ['nvidia', 'amd', 'intel', 'apple'] as const) {
    const e = ENCODER_NAMES[c][codec];
    if (support?.video.includes(e)) return e;
  }
  return works(ENCODER_NAMES.software[codec]) ? ENCODER_NAMES.software[codec] : 'libx264';
}

/** Canvas size the export renders at. */
export function exportSize(d: ProjectDoc, res: ExportResolution): { width: number; height: number } {
  if (res === 'project') return { width: d.project.width, height: d.project.height };
  return sizeForShortSide(d.project.aspect, res);
}

/** Typical H.264 bits per pixel per frame for each quality preset (HEVC needs about two thirds). */
const TYPICAL_BPP: Record<QualityPreset, number> = { high: 0.12, standard: 0.075, draft: 0.04 };

/** The bitrate (Mbit/s) the "Recommended" setting usually lands near, for a starting custom value. */
export function recommendedMbps(d: ProjectDoc, o: Pick<ExportOptions, 'resolution' | 'fps' | 'codec'>): number {
  const { width, height } = exportSize(d, o.resolution);
  const bps = width * height * (o.fps || d.project.fps) * TYPICAL_BPP.standard * (o.codec === 'hevc' ? 0.65 : 1);
  return Math.max(0.5, Math.round(bps / 5e5) / 2);
}

/** Rough size of an export in bytes (for the dialog; real files vary with the footage). */
export function estimateExportBytes(d: ProjectDoc, o: ExportOptions): number {
  const frames = o.range ? o.range.endTicks - o.range.startTicks : d.project.durationTicks;
  const sec = frames / d.project.fps;
  if (o.format === 'wav') return sec * 48000 * 2 * 2;
  if (isAudioOnly(o.format)) return (sec * 192000) / 8;
  const { width, height } = exportSize(d, o.resolution);
  const fps = o.fps || d.project.fps;
  if (o.format === 'gif') return width * height * fps * sec * 0.25;
  const vbps = o.bitrateMbps !== null ? o.bitrateMbps * 1e6 : width * height * fps * TYPICAL_BPP[o.quality] * (o.codec === 'hevc' ? 0.65 : 1);
  return ((vbps + 192000) * sec) / 8;
}

/** The project's captions as SubRip text; with a range, only the part in it, timed from its start. */
export function captionsSrt(d: ProjectDoc, range: ExportOptions['range'] = null): string {
  return writeSrt(cuesInRange(d.captions, range), d.project.fps);
}

/** Write the captions next to an export (the export dialog's Captions option). */
export async function exportCaptionsTo(path: string, range: ExportOptions['range'] = null): Promise<void> {
  await backend.writeText(path, captionsSrt(currentDoc(), range));
}

export async function loadEncoders(): Promise<EncoderSupport | null> {
  const cur = store.get().encoders;
  if (cur || !isDesktop()) return cur;
  try {
    const e = await backend.exportEncoders();
    store.set({ encoders: e });
    return e;
  } catch {
    return null;
  }
}

export async function startExport(outputPath: string, options: QualityPreset | Partial<ExportOptions> = {}): Promise<RenderJob | null> {
  const opts: ExportOptions = { ...DEFAULT_EXPORT, ...(typeof options === 'string' ? { quality: options } : options) };
  const d = currentDoc();
  if (!requireFfmpeg()) return null;
  const problems = exportProblems(d, offlineAssetIds());
  if (opts.range && (opts.range.endTicks <= opts.range.startTicks || opts.range.endTicks > d.project.durationTicks)) problems.push('The export range is empty or runs past the end.');
  if (opts.format === 'mp3' && store.get().encoders && !store.get().encoders!.mp3) problems.push('This FFmpeg build cannot write MP3. Choose WAV or M4A.');
  if (problems.length) {
    store.set({ export: { ...idleExport, phase: 'failed', note: problems.join(' '), errorKind: 'invalid' } });
    return null;
  }
  const startedAt = Date.now();
  const audioOnly = isAudioOnly(opts.format);
  store.set({ export: { ...idleExport, phase: 'preparing', note: 'Preparing text and captions…', startedAt } });
  try {
    const comp = buildComposition(d, exportSize(d, opts.resolution));
    // Reversed clips export from a reversed copy of the original (built now if the cache lost it).
    const reversedPaths = new Map<string, string>();
    const needed = reversedAssetsNeeded(comp);
    for (const [i, id] of needed.entries()) {
      store.set({ export: { ...idleExport, phase: 'preparing', note: `Preparing reversed clips (${i + 1} of ${needed.length})…`, startedAt } });
      reversedPaths.set(id, await startVariant(id, 'reverse'));
    }
    store.set({ export: { ...idleExport, phase: 'preparing', note: 'Preparing text, captions and masks…', startedAt } });
    const raster = new Map<string, RasterizedOverlay>();
    const masks = new Map<string, PlanImage>();
    if (!audioOnly) {
      for (const [id, r] of await rasterizeTextForExport(comp.overlays)) raster.set(id, r);
      // Masks are drawn by the same renderer the preview uses, at the size the export processes the clip.
      for (const l of comp.video) if (l.effects?.mask) masks.set(l.clipId, { pngBase64: await rasterizeMask(l.effects.mask, l.size.w, l.size.h) });
    }
    const encoders = audioOnly ? null : await loadEncoders();
    const output = outputSettings(outputPath, opts.quality, {
      format: opts.format,
      encoder: resolveEncoder(opts.codec, opts.encoder, encoders),
      bitrateMbps: opts.bitrateMbps,
      fps: opts.fps,
      range: opts.range,
    });
    const plan = buildRenderPlan(d, comp, raster, output, reversedPaths, masks);
    const job: RenderJob = {
      id: newId('render'),
      snapshot: {
        ...plan,
        overlays: plan.overlays.map(({ pngBase64: _b, ...o }) => o),
        video: plan.video.map((l) => (l.effects?.mask ? { ...l, effects: { ...l.effects, mask: { pngPath: 'mask' } } } : l)),
      },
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
  const snap = job.snapshot;
  const { width, height } = snap;
  const fps = snap.output.fps || snap.fps;
  const frames = exportFrameCount(snap);
  const expected = frames / fps;
  const audio: VerificationCheck = {
    label: 'Audio duration',
    expected: `${expected.toFixed(3)} s`,
    actual: v.audioDurationSec !== null ? `${v.audioDurationSec.toFixed(3)} s` : 'no audio',
    // AAC/MP3 frames are up to 1152 samples (24 ms at 48 kHz); allow one frame of padding.
    ok: v.audioDurationSec !== null && Math.abs(v.audioDurationSec - expected) <= (snap.output.format === 'mp4' ? 0.0215 : 0.06),
  };
  if (isAudioOnly(snap.output.format)) {
    return [audio, { label: 'Format', expected: snap.output.format.toUpperCase(), actual: v.audioCodec ?? '?', ok: !!v.audioCodec }];
  }
  const gif = snap.output.format === 'gif';
  // ffprobe's average rate for a GIF comes from its centisecond delays (15 fps reads as 16.67);
  // frames over duration is the rate a player shows.
  const fileFps = gif && v.videoFrames && v.videoDurationSec ? v.videoFrames / v.videoDurationSec : v.fps;
  const checks: VerificationCheck[] = [
    { label: 'Frames', expected: `${frames}`, actual: `${v.videoFrames ?? '?'}`, ok: v.videoFrames === frames },
    {
      label: 'Video duration',
      expected: `${expected.toFixed(3)} s`,
      actual: v.videoDurationSec !== null ? `${v.videoDurationSec.toFixed(3)} s` : '?',
      // GIF frame delays are in hundredths of a second, so allow a frame's rounding.
      ok: v.videoDurationSec !== null && Math.abs(v.videoDurationSec - expected) <= (gif ? 1 : 0.5) / fps,
    },
    // A GIF has no sound.
    ...(gif ? [] : [audio]),
    { label: 'Size', expected: `${width}×${height}`, actual: `${v.width}×${v.height}`, ok: v.width === width && v.height === height },
    { label: 'Frame rate', expected: `${fps} fps`, actual: fileFps ? `${Math.round(fileFps * 100) / 100} fps` : '?', ok: !!fileFps && Math.abs(fileFps - fps) < (gif ? 0.2 : 0.01) },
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
    // Start half a second in, so the crossfade has meadow footage before the cut to play.
    doc = ops.setClipSource(doc, c2.clipId, fps / 2, fps / 2 + 4 * fps);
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

// ───────────────────────────── auto captions ─────────────────────────────

const setSpeech = (patch: Partial<SpeechState>) => store.set({ speech: { ...store.get().speech, ...patch } });

export async function loadSpeechStatus(): Promise<SpeechStatus | null> {
  if (!isDesktop()) return null;
  try {
    const status = await backend.speechStatus();
    setSpeech({ status });
    return status;
  } catch (e) {
    setSpeech({ error: errorMessage(e) });
    return null;
  }
}

/** Download the speech engine (when missing) and a speech model, with progress and Cancel. */
export async function installSpeech(model: string): Promise<boolean> {
  if (store.get().speech.job) return false;
  const id = newId('speech');
  setSpeech({ job: { kind: 'install', id, progress: 0, note: 'Downloading speech recognition…' }, error: null });
  try {
    const status = await backend.installSpeech(id, model);
    setSpeech({ status, job: null });
    toast('info', 'Speech recognition is ready.');
    return true;
  } catch (e) {
    setSpeech({ job: null, error: errorKind(e) === 'cancelled' ? null : errorMessage(e) });
    return false;
  }
}

export async function removeSpeechModel(model: string): Promise<void> {
  try {
    setSpeech({ status: await backend.removeSpeechModel(model) });
  } catch (e) {
    toast('error', errorMessage(e));
  }
}

export async function cancelSpeechJob(): Promise<void> {
  const job = store.get().speech.job;
  if (job) await backend.cancelJob(job.id);
}

export interface AutoCaptionOptions {
  model: string;
  language: string;
  hints: string;
  length: CaptionLength;
  removeFillers: boolean;
  /** Replace the captions there are ("Delete current captions"); otherwise add to them. */
  replace: boolean;
}

/**
 * Auto captions: mix the timeline's sound, recognise the speech on this computer, and
 * turn it into captions (one undo step). The word timings are kept for the word highlight.
 */
export async function autoCaptions(o: AutoCaptionOptions): Promise<number> {
  const d = currentDoc();
  if (store.get().speech.job || !requireFfmpeg()) return 0;
  const missing = exportProblems(d, offlineAssetIds());
  if (missing.length) {
    setSpeech({ error: missing.join(' ') });
    return 0;
  }
  const id = newId('speech');
  setSpeech({ job: { kind: 'transcribe', id, progress: 0, note: 'Preparing the sound…' }, error: null });
  try {
    const comp = buildComposition(d, exportSize(d, DEFAULT_EXPORT.resolution));
    if (!comp.audio.length) throw new EditError('There is no sound on the timeline to turn into captions.');
    const reversedPaths = new Map<string, string>();
    for (const assetId of reversedAssetsNeeded(comp)) reversedPaths.set(assetId, await startVariant(assetId, 'reverse'));
    const plan = buildRenderPlan(d, comp, new Map(), outputSettings('timeline.wav', 'standard', { format: 'wav' }), reversedPaths);
    setSpeech({ job: { kind: 'transcribe', id, progress: 0, note: 'Recognising speech…' } });
    const t = await backend.startTranscription(id, plan, { model: o.model, language: o.language, hints: o.hints });
    const cues = buildCaptions(t, { fps: d.project.fps, offsetTicks: 0, length: o.length, removeFillers: o.removeFillers, maxTicks: d.project.durationTicks });
    setSpeech({ job: null });
    if (!cues.length) {
      toast('info', 'No speech was found on the timeline.');
      return 0;
    }
    apply('Auto captions', (doc) => {
      const next = ops.importCaptions(doc, cues, o.replace ? 'replace' : 'append');
      return next.captionStyle.enabled ? next : ops.setCaptionStyle(next, { enabled: true });
    });
    const first = currentDoc().captions.find((c) => c.startTicks === cues[0].startTicks && c.words);
    if (first) select({ kind: 'caption', id: first.id });
    toast('info', `Added ${cues.length} caption${cues.length > 1 ? 's' : ''}${t.language ? ` (${t.language.toUpperCase()})` : ''}.`);
    return cues.length;
  } catch (e) {
    setSpeech({ job: null, error: errorKind(e) === 'cancelled' ? null : errorMessage(e) });
    return 0;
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
  void backend.onSpeechProgress(({ jobId, progress }) => {
    const sp = store.get().speech;
    if (sp.job?.id === jobId) store.set({ speech: { ...sp, job: { ...sp.job, progress } } });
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
    (paths, at) => void dropFiles(paths, at),
    (at) => store.set({ fileDrag: at }),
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
      dropFiles,
      dropAssetsOnTimeline,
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
      loadLutTable,
      toggleKeyframeAtPlayhead,
      jumpToKeyframe,
      startPicking,
      pickKeyColorAt,
      applyLookToTrack,
      loadEncoders,
      applyFilterToClip,
      addAdjustmentAt,
      applyTransitionToClip,
      applyTransitionNearPlayhead,
      savePreset,
      deletePreset,
      applyPreset,
      applyLook,
      applyLutTo,
      lookTarget,
      setPlayerView,
      deleteSelection,
      resetClipProps,
      estimateExportBytes,
      exportCaptionsTo,
      verificationChecks,
      openExport,
      closeExport,
      addTextAtPlayhead,
      loadSpeechStatus,
      installSpeech,
      autoCaptions,
      cancelSpeechJob,
    },
    lutTables,
    engine: () => engine,
    /** What closing the window would do (true = it may close); doesn't close it. */
    handleWindowClose,
    isDirty: () => isDirty(store.get()),
    serialize: () => {
      const s = store.get();
      return s.history ? serializeProject(s.history.present, s.projectPath) : null;
    },
  };
}
