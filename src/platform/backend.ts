/** Typed bridge to the Rust orchestration layer (Tauri commands, events and native dialogs). */
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { ask, message, open, save } from '@tauri-apps/plugin-dialog';
import type { Transcript } from '../model/autoCaptions';
import type { RenderPlan } from '../model/renderPlan';
import type { ExportVerification } from '../model/types';

export interface BackendError {
  kind: string;
  message: string;
}

export function isBackendError(e: unknown): e is BackendError {
  return !!e && typeof e === 'object' && 'kind' in e && 'message' in e;
}

export function errorMessage(e: unknown): string {
  if (isBackendError(e)) return e.message;
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  return 'Something went wrong.';
}

export function errorKind(e: unknown): string {
  return isBackendError(e) ? e.kind : 'unknown';
}

export interface FfmpegTools {
  ffmpeg: string;
  ffprobe: string;
  version: string;
  major: number;
  videoEncoder: string;
  hasLibx264: boolean;
}

export interface MediaInfo {
  path: string;
  name: string;
  kind: 'video' | 'audio' | 'image';
  durationSec: number;
  width: number;
  height: number;
  codec: string;
  audioCodec: string | null;
  hasVideo: boolean;
  hasAudio: boolean;
  sourceFps: number | null;
  sizeBytes: number;
  hash: string;
  needsProxy: boolean;
  proxyReason: string | null;
  thumbPath: string | null;
  stripPath: string | null;
  wavePath: string | null;
}

export type ImportResult = { status: 'ok'; info: MediaInfo } | { status: 'error'; path: string; kind: string; message: string };

export interface PathCheck {
  id: string;
  localPath: string;
  relativePath: string | null;
  projectDir: string | null;
  proxyPath: string | null;
  kind: 'video' | 'audio' | 'image';
  hasAudio: boolean;
  thumbPath: string | null;
  stripPath: string | null;
  wavePath: string | null;
}

export interface PathCheckResult {
  id: string;
  status: 'ok' | 'moved' | 'missing';
  resolvedPath: string | null;
  proxyOk: boolean;
  /** False when the cached poster/filmstrip/waveform is gone and should be rebuilt. */
  thumbsOk: boolean;
}

export interface ThumbRequest {
  id: string;
  path: string;
  kind: 'video' | 'audio' | 'image';
  hasAudio: boolean;
  durationSec: number;
  hash: string;
}

export interface ThumbResult {
  id: string;
  thumbPath: string | null;
  stripPath: string | null;
  wavePath: string | null;
}

export interface SampleSet {
  dir: string;
  media: string[];
  captions: string;
}

export interface RenderOutcome {
  outputPath: string;
  encoder: string;
  elapsedSec: number;
  verification: ExportVerification;
  /** Non-fatal problems FFmpeg reported (e.g. damaged frames in a source). */
  warnings: string[];
}

/** Export encoders that work on this machine. */
export interface EncoderSupport {
  video: string[];
  mp3: boolean;
}

/** A parsed .cube LUT (normalised 0..1, red fastest). */
export interface LutData {
  title: string | null;
  size: number;
  data: number[];
}

export interface AppInfo {
  version: string;
  cacheDir: string;
  dataDir: string;
  /** True only in debug builds and test builds (`npm run app:build:test`). */
  testHooks: boolean;
}

export const VIDEO_EXT = ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'mts', 'm2ts'];
export const AUDIO_EXT = ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus'];
export const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'webp', 'bmp'];
export const MEDIA_EXT = [...VIDEO_EXT, ...AUDIO_EXT, ...IMAGE_EXT];

export interface SpeechModelStatus {
  id: string;
  name: string;
  note: string;
  sizeBytes: number;
  installed: boolean;
}

/** The speech engine and models for auto captions (downloaded once into Clipyard's data folder). */
export interface SpeechStatus {
  engineInstalled: boolean;
  engineSizeBytes: number;
  models: SpeechModelStatus[];
  defaultModel: string;
}

export interface TranscribeOptions {
  model: string;
  language: string;
  hints: string;
}

export const isDesktop = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const asList = (r: string | string[] | null): string[] => (r === null ? [] : Array.isArray(r) ? r : [r]);

export const backend = {
  appInfo: () => invoke<AppInfo>('app_info'),
  ffmpegStatus: (refresh = false) => invoke<FfmpegTools>('ffmpeg_status', { refresh }),
  setFfmpegPath: (path: string) => invoke<FfmpegTools>('set_ffmpeg_path', { path }),
  /** Which video encoders (software / NVIDIA / AMD / Intel) work here; probed once and cached. */
  exportEncoders: () => invoke<EncoderSupport>('export_encoders'),
  loadLut: (path: string) => invoke<LutData>('load_lut', { path }),
  importMedia: (paths: string[]) => invoke<ImportResult[]>('import_media', { paths }),
  /** Make (or reuse) the copy the preview plays; null when the preview can play the original. */
  startProxy: (jobId: string, info: MediaInfo) => invoke<string | null>('start_proxy', { jobId, info }),
  cancelJob: (jobId: string) => invoke<boolean>('cancel_job', { jobId }),
  checkPaths: (items: PathCheck[]) => invoke<PathCheckResult[]>('check_paths', { items }),
  ensureThumbnails: (items: ThumbRequest[]) => invoke<ThumbResult[]>('ensure_thumbnails', { items }),
  /** Build (or reuse from the cache) a reversed or noise-reduced copy; resolves with its path. */
  startVariant: (jobId: string, info: MediaInfo, variant: string) => invoke<string>('start_variant', { jobId, info, variant }),
  /** Integrated loudness (LUFS) of a stretch of media, or null when it is silent. */
  measureLoudness: (path: string, startSec: number, durationSec: number) => invoke<number | null>('measure_loudness', { path, startSec, durationSec }),
  saveProject: (path: string, contents: string) => invoke<void>('save_project_file', { path, contents }),
  loadProject: (path: string) => invoke<string>('load_project_file', { path }),
  /** Where new projects go unless the user picked a folder (Videos\Clipyard Projects). */
  defaultProjectsFolder: () => invoke<string>('default_projects_folder'),
  /** Make `root\<name>` (numbered if taken) and return the project file path inside it. */
  createProjectFolder: (root: string, name: string) => invoke<string>('create_project_folder', { root, name }),
  revealProject: (path: string) => invoke<void>('reveal_project', { path }),
  writeAutosave: (contents: string) => invoke<void>('write_autosave', { contents }),
  readAutosave: () => invoke<string | null>('read_autosave'),
  clearAutosave: () => invoke<void>('clear_autosave'),
  readText: (path: string, maxBytes: number) => invoke<string>('read_text_file', { path, maxBytes }),
  writeText: (path: string, contents: string) => invoke<void>('write_text_file', { path, contents }),
  startRender: (jobId: string, plan: RenderPlan) => invoke<RenderOutcome>('start_render', { jobId, plan }),
  exportTargetsExist: (paths: string[]) => invoke<boolean[]>('export_targets_exist', { paths }),
  folderExists: (path: string) => invoke<boolean>('folder_exists', { path }),
  /** The user's Videos folder (the default export location), or null if the OS has none. */
  async videosFolder(): Promise<string | null> {
    try {
      const { videoDir } = await import('@tauri-apps/api/path');
      return await videoDir();
    } catch {
      return null;
    }
  },
  async pickFolder(title: string, defaultPath?: string): Promise<string | null> {
    const r = await open({ title, directory: true, defaultPath });
    return asList(r)[0] ?? null;
  },
  createSamples: () => invoke<SampleSet>('create_samples'),
  openOutput: (path: string) => invoke<void>('open_output', { path }),
  revealOutput: (path: string) => invoke<void>('reveal_output', { path }),

  onRenderProgress: (cb: (p: { jobId: string; progress: number }) => void): Promise<UnlistenFn> =>
    listen<{ jobId: string; progress: number }>('render-progress', (e) => cb(e.payload)),
  speechStatus: () => invoke<SpeechStatus>('speech_status'),
  /** Download the speech engine (if missing) and a model; progress on `onSpeechProgress`. */
  installSpeech: (jobId: string, model: string) => invoke<SpeechStatus>('install_speech', { jobId, model }),
  removeSpeechModel: (model: string) => invoke<SpeechStatus>('remove_speech_model', { model }),
  /** Mix the plan's sound and recognise the speech in it; progress on `onSpeechProgress`. */
  startTranscription: (jobId: string, plan: RenderPlan, options: TranscribeOptions) => invoke<Transcript>('start_transcription', { jobId, plan, options }),
  onSpeechProgress: (cb: (p: { jobId: string; progress: number }) => void): Promise<UnlistenFn> =>
    listen<{ jobId: string; progress: number }>('speech-progress', (e) => cb(e.payload)),
  onProxyProgress: (cb: (p: { jobId: string; progress: number }) => void): Promise<UnlistenFn> =>
    listen<{ jobId: string; progress: number }>('proxy-progress', (e) => cb(e.payload)),

  mediaUrl: (path: string) => convertFileSrc(path),

  async pickMedia(): Promise<string[]> {
    return asList(
      await open({
        multiple: true,
        title: 'Import media',
        filters: [
          { name: 'Video, audio and images', extensions: MEDIA_EXT },
          { name: 'Video', extensions: VIDEO_EXT },
          { name: 'Audio', extensions: AUDIO_EXT },
          { name: 'Images', extensions: IMAGE_EXT },
        ],
      }),
    );
  },
  async pickRelink(name: string): Promise<string | null> {
    return asList(await open({ multiple: false, title: `Find “${name}”`, filters: [{ name: 'Media', extensions: MEDIA_EXT }] }))[0] ?? null;
  },
  async pickProjectToOpen(): Promise<string | null> {
    return asList(await open({ multiple: false, title: 'Open project', filters: [{ name: 'Clipyard project', extensions: ['clipyard'] }] }))[0] ?? null;
  },
  pickProjectSavePath: (defaultName: string) =>
    save({ title: 'Save project', defaultPath: `${defaultName}.clipyard`, filters: [{ name: 'Clipyard project', extensions: ['clipyard'] }] }),
  pickExportPath: (defaultName: string, format: 'mp4' | 'mp3' | 'wav' | 'm4a' | 'gif' = 'mp4') => {
    const names = { mp4: 'MP4 video', mp3: 'MP3 audio', wav: 'WAV audio', m4a: 'M4A audio (AAC)', gif: 'Animated GIF' };
    return save({ title: format === 'mp4' ? 'Export video' : 'Export sound', defaultPath: `${defaultName}.${format}`, filters: [{ name: names[format], extensions: [format] }] });
  },
  async pickLut(): Promise<string | null> {
    return asList(await open({ multiple: false, title: 'Import a LUT', filters: [{ name: 'Cube LUT', extensions: ['cube'] }] }))[0] ?? null;
  },
  async pickSrt(): Promise<string | null> {
    return asList(await open({ multiple: false, title: 'Import captions', filters: [{ name: 'SubRip captions', extensions: ['srt'] }] }))[0] ?? null;
  },
  pickSrtSave: (defaultName: string) => save({ title: 'Export captions', defaultPath: `${defaultName}.srt`, filters: [{ name: 'SubRip captions', extensions: ['srt'] }] }),
  async pickFfmpeg(): Promise<string | null> {
    return asList(await open({ multiple: false, title: 'Locate ffmpeg.exe', filters: [{ name: 'FFmpeg', extensions: ['exe'] }] }))[0] ?? null;
  },
  confirm: (text: string, opts: { title?: string; okLabel?: string; cancelLabel?: string; kind?: 'info' | 'warning' | 'error' } = {}) =>
    ask(text, { title: opts.title ?? 'Clipyard', okLabel: opts.okLabel, cancelLabel: opts.cancelLabel, kind: opts.kind ?? 'warning' }),
  alert: (text: string, title = 'Clipyard') => message(text, { title, kind: 'error' }),

  /** Files dragged in from the computer. Positions are page (CSS) pixels; `null` hover = the drag left. */
  onFileDrop(cb: (paths: string[], at: { x: number; y: number }) => void, onHover: (at: { x: number; y: number } | null) => void): Promise<UnlistenFn> {
    // Tauri reports physical pixels from the webview's top-left corner.
    const css = (p: { x: number; y: number }) => ({ x: p.x / window.devicePixelRatio, y: p.y / window.devicePixelRatio });
    return getCurrentWebview().onDragDropEvent((e) => {
      const p = e.payload;
      if (p.type === 'enter' || p.type === 'over') onHover(css(p.position));
      else if (p.type === 'leave') onHover(null);
      else if (p.type === 'drop') {
        onHover(null);
        cb(p.paths, css(p.position));
      }
    });
  },
  onCloseRequested(handler: () => Promise<boolean>): Promise<UnlistenFn> {
    const win = getCurrentWindow();
    return win.onCloseRequested(async (event) => {
      event.preventDefault();
      if (await handler()) await win.destroy();
    });
  },
  setTitle: (title: string) => getCurrentWindow().setTitle(title),
};
