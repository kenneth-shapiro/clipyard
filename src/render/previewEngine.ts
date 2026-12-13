/**
 * Canvas preview of a Composition. Draws exactly the layers, crops, rectangles, opacities, motion
 * and text that the export plan is compiled from; media elements are only used as frame/sample
 * sources. Sound goes through Web Audio so gain above 100% previews the way it exports.
 */
import {
  audioGain,
  isActive,
  isFrozenAt,
  layerGeom,
  layerOffset,
  overlayPos,
  sourceTimeSec,
  videoAlpha,
  wipeCut,
  type AudioLayer,
  type Composition,
  type FrameGeom,
  type VideoLayer,
} from '../model/composition';
import { blurContext, canvasFilterSupported, setPreservesPitch } from './canvasCompat';
import { EffectsRenderer, type LutTable } from './effectsGL';
import { drawMask, maskKey } from './maskRaster';
import { drawOverlay, layoutText, type TextLayout } from './textRaster';

export interface PreviewSource {
  /** URL the webview can load (proxy if ready, else original) or null when offline. */
  url: string | null;
  /** Reversed copy, once built. */
  reversedUrl: string | null;
  /** Noise-reduced copies of the sound by level, once built. */
  denoisedUrls: Partial<Record<1 | 2 | 3, string>>;
  offline: boolean;
  /** Shown instead of the picture while a preview copy is being built for unplayable media. */
  pending: string | null;
  /** Shown instead of a reversed clip while its reversed copy is being built. */
  reversePending: string | null;
  /** Source dimensions the composition's crop rectangle refers to. */
  width: number;
  height: number;
  name: string;
}

type MediaEl = HTMLVideoElement | HTMLAudioElement;

interface Entry {
  el: MediaEl | HTMLImageElement;
  url: string;
  failed: boolean;
  disposed: boolean;
  gain: GainNode | null;
}

interface MediaLayer {
  key: string;
  /** Timing (start, source time, rate) of the media this element plays. */
  layer: VideoLayer | AudioLayer;
  /** Sound this element carries, if any. */
  audio: AudioLayer | null;
  url: string | null;
  kind: 'v' | 'a';
}

export interface PreviewStats {
  /** Largest |media time − expected time| seen during playback (seconds), after settling. */
  maxDriftSec: number;
  /** 95th percentile of the same measurement. */
  p95DriftSec: number;
  samples: number;
  playedFrames: number;
  playedWallSec: number;
  /** Frames drawn during playback where a clip's picture wasn't ready (the background showed through). */
  blankFrames: number;
  /** Draws skipped to keep the last picture on screen while a clip's picture wasn't ready. */
  heldFrames: number;
  /** The first few of those: what the clip's video element was doing. */
  blanks: Array<{ frame: number; clipId: string; readyState: number; seeking: boolean; paused: boolean; currentTime: number }>;
}

const HARD_SEEK_SEC = 0.3;
/** Longest the preview keeps showing the last picture while a clip's video is still finding its frame. */
const HOLD_MAX_MS = 500;
const SETTLE_SEC = 0.35;
const MIN_RATE = 0.0625;
const MAX_RATE = 16;

let sharedAudio: AudioContext | null | undefined;
function audioContext(): AudioContext | null {
  if (sharedAudio === undefined) {
    try {
      sharedAudio = new AudioContext();
    } catch {
      sharedAudio = null;
    }
  }
  return sharedAudio;
}

const clampRate = (r: number): number => Math.min(MAX_RATE, Math.max(MIN_RATE, r));

function naturalSize(el: HTMLMediaElement | HTMLImageElement): { w: number; h: number } | null {
  if (el instanceof HTMLImageElement) return el.complete && el.naturalWidth ? { w: el.naturalWidth, h: el.naturalHeight } : null;
  if (el instanceof HTMLVideoElement) return el.readyState >= 2 ? { w: el.videoWidth, h: el.videoHeight } : null;
  return null;
}

export class PreviewEngine {
  private ctx: CanvasRenderingContext2D;
  private comp: Composition | null = null;
  private sources = new Map<string, PreviewSource>();
  private entries = new Map<string, Entry>();
  private layouts = new Map<string, { key: string; layout: TextLayout }>();
  private frame = 0;
  private playing = false;
  private raf = 0;
  private clockStart = 0;
  private frameAtStart = 0;
  private settleUntil = new Map<string, number>();
  /** Upcoming clips already started early so they are running when they begin (see `tick`). */
  private prerolled = new Set<string>();
  /** When the preview started keeping the last picture (null: not holding). */
  private holdSince: number | null = null;
  /** Canvas size of the last complete picture ('' = none; resizing a canvas clears it). */
  private drawnSize = '';
  /** Measured delay between `play()` and real playback (seconds, smoothed). */
  private startLatency = 0.12;
  private startToken = 0;
  private stats: PreviewStats = { maxDriftSec: 0, p95DriftSec: 0, samples: 0, playedFrames: 0, playedWallSec: 0, blankFrames: 0, heldFrames: 0, blanks: [] };
  private driftSamples: number[] = [];
  private onError: (msg: string) => void;
  /** GPU effects pass; null when WebGL2 is unavailable (effects then preview untouched). */
  private fx: EffectsRenderer | null | undefined;
  private luts = new Map<string, LutTable>();
  private masks = new Map<string, HTMLCanvasElement>();
  private fillA = document.createElement('canvas');
  private fillB = document.createElement('canvas');
  onFrame: (frame: number) => void = () => {};
  onPlayState: (playing: boolean) => void = () => {};

  constructor(private canvas: HTMLCanvasElement, onError: (msg: string) => void) {
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('This system cannot draw the preview (no 2D canvas).');
    this.ctx = ctx;
    this.onError = onError;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get currentFrame(): number {
    return this.frame;
  }

  getStats(): PreviewStats {
    const sorted = [...this.driftSamples].sort((a, b) => a - b);
    const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
    return { ...this.stats, p95DriftSec: p95 };
  }

  resetStats(): void {
    this.stats = { maxDriftSec: 0, p95DriftSec: 0, samples: 0, playedFrames: 0, playedWallSec: 0, blankFrames: 0, heldFrames: 0, blanks: [] };
    this.driftSamples = [];
  }

  /** Internal pixel size of the canvas (project size × scale). */
  resize(cssW: number, cssH: number): void {
    if (!this.comp) return;
    const dpr = window.devicePixelRatio || 1;
    const scale = Math.min(1, (cssW * dpr) / this.comp.width);
    const w = Math.max(2, Math.round(this.comp.width * scale));
    const h = Math.max(2, Math.round(this.comp.height * scale));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    void cssH;
    this.draw();
  }

  /** LUT tables by file path (loaded by the store); clips whose LUT isn't loaded preview without it. */
  setLuts(luts: Map<string, LutTable>): void {
    this.luts = luts;
    this.draw();
  }

  setComposition(comp: Composition, sources: Map<string, PreviewSource>): void {
    const sizeChanged = !this.comp || this.comp.width !== comp.width || this.comp.height !== comp.height;
    this.comp = comp;
    this.sources = sources;
    this.reconcile();
    if (sizeChanged) this.resize(this.canvas.clientWidth || 360, this.canvas.clientHeight || 640);
    if (this.frame > comp.durationTicks) this.frame = comp.durationTicks;
    if (!this.playing) this.syncPaused();
    this.draw();
  }

  private keyFor(kind: 'v' | 'a' | 'i', id: string) {
    return `${kind}:${id}`;
  }

  /** URL of the media a layer needs: the reversed copy, a noise-reduced copy, or the normal source. */
  private urlFor(assetId: string, reversed: boolean, denoise = 0): string | null {
    const s = this.sources.get(assetId);
    if (!s || s.offline) return null;
    if (reversed) return s.reversedUrl;
    if (denoise > 0) return s.denoisedUrls[denoise as 1 | 2 | 3] ?? s.url;
    return s.url;
  }

  /** A noise-reduced copy is ready for this sound (it then plays from its own element). */
  private hasDenoised(a: AudioLayer): boolean {
    return a.denoise > 0 && !a.reversed && !!this.sources.get(a.assetId)?.denoisedUrls[a.denoise as 1 | 2 | 3];
  }

  private mediaLayers(): MediaLayer[] {
    if (!this.comp) return [];
    const audioByClip = new Map(this.comp.audio.map((a) => [a.clipId, a]));
    const out: MediaLayer[] = [];
    const claimed = new Set<string>();
    for (const l of this.comp.video) {
      // A blurred background shares its clip's element.
      if (l.kind !== 'video' || l.fillOf) continue;
      const a = audioByClip.get(l.clipId) ?? null;
      const carries = a && !this.hasDenoised(a) ? a : null;
      if (carries) claimed.add(carries.clipId);
      out.push({ key: this.keyFor('v', l.clipId), layer: l, audio: carries, url: this.urlFor(l.assetId, l.reversed), kind: 'v' });
    }
    for (const a of this.comp.audio) {
      if (claimed.has(a.clipId)) continue;
      out.push({ key: this.keyFor('a', a.clipId), layer: a, audio: a, url: this.urlFor(a.assetId, a.reversed, a.denoise), kind: 'a' });
    }
    return out;
  }

  private reconcile(): void {
    const want = new Map<string, { kind: 'v' | 'a' | 'i'; url: string; name: string; pending: boolean }>();
    for (const m of this.mediaLayers()) {
      if (!m.url) continue;
      const src = this.sources.get(m.layer.assetId);
      want.set(m.key, { kind: m.kind, url: m.url, name: src?.name ?? 'Media', pending: !!src?.pending });
    }
    for (const l of this.comp?.video ?? []) {
      if (l.kind !== 'image') continue;
      const url = this.urlFor(l.assetId, false);
      const src = this.sources.get(l.assetId);
      if (url) want.set(this.keyFor('i', l.assetId), { kind: 'i', url, name: src?.name ?? 'Image', pending: false });
    }
    for (const [key, entry] of this.entries) {
      const w = want.get(key);
      if (!w || w.url !== entry.url) {
        this.dispose(entry);
        this.entries.delete(key);
      }
    }
    for (const [key, w] of want) {
      if (this.entries.has(key)) continue;
      let el: MediaEl | HTMLImageElement;
      let gain: GainNode | null = null;
      if (w.kind === 'i') {
        const img = new Image();
        img.decoding = 'async';
        // CORS mode keeps the canvas readable (frame grabs, parity checks).
        img.crossOrigin = 'anonymous';
        img.onload = () => this.draw();
        el = img;
      } else {
        const m = document.createElement(w.kind === 'v' ? 'video' : 'audio') as MediaEl;
        m.preload = 'auto';
        // CORS mode lets the element feed Web Audio (gain above 100%).
        m.crossOrigin = 'anonymous';
        if (m instanceof HTMLVideoElement) {
          m.playsInline = true;
          m.disablePictureInPicture = true;
        }
        m.muted = true;
        const ac = audioContext();
        if (ac) {
          try {
            gain = ac.createGain();
            gain.gain.value = 0;
            ac.createMediaElementSource(m).connect(gain);
            gain.connect(ac.destination);
            m.muted = false;
            m.volume = 1;
          } catch {
            gain = null;
            m.muted = true;
          }
        }
        m.addEventListener('seeked', () => !this.playing && this.draw());
        m.addEventListener('loadeddata', () => {
          if (!this.playing) {
            this.syncPaused();
            this.draw();
          }
        });
        el = m;
      }
      const entry: Entry = { el, url: w.url, failed: false, disposed: false, gain };
      el.addEventListener('error', () => {
        if (entry.disposed) return;
        entry.failed = true;
        this.draw();
        this.onError(`Preview can't play “${w.name}”. ${w.pending ? '' : 'A preview copy may be needed.'}`.trim());
      });
      el.src = w.url;
      this.entries.set(key, entry);
    }
  }

  private dispose(entry: Entry) {
    entry.disposed = true;
    const el = entry.el;
    if (el instanceof HTMLMediaElement) {
      el.pause();
      el.removeAttribute('src');
      el.load();
      try {
        entry.gain?.disconnect();
      } catch {
        /* already disconnected */
      }
    } else el.src = '';
  }

  destroy(): void {
    this.pause();
    for (const e of this.entries.values()) this.dispose(e);
    this.entries.clear();
  }

  /** Apply a clip's gain (0..MAX_GAIN) to its element. */
  private setGain(e: Entry, g: number) {
    const el = e.el as MediaEl;
    if (e.gain) {
      e.gain.gain.value = g;
    } else {
      el.muted = g <= 0;
      el.volume = Math.max(0, Math.min(1, g));
    }
  }

  // ───────── transport ─────────

  seek(frame: number): void {
    if (!this.comp) return;
    // The caller clamps against the current document; the engine's composition may lag one render behind.
    this.frame = Math.max(0, Math.round(frame));
    if (this.playing) {
      // Restart playback from the new position so the clock re-aligns with the media.
      this.stopLoop();
      for (const e of this.entries.values()) if (e.el instanceof HTMLMediaElement) e.el.pause();
      this.startFrom(this.frame);
    } else this.syncPaused();
    this.draw();
    this.onFrame(this.frame);
  }

  play(): void {
    if (!this.comp || this.playing || this.comp.durationTicks <= 0) return;
    if (this.frame >= this.comp.durationTicks - 1) this.frame = 0;
    void audioContext()?.resume().catch(() => {});
    this.playing = true;
    this.onPlayState(true);
    this.startFrom(this.frame);
  }

  /**
   * Media time of a still at frame `f` — a freeze frame, or a transition's repeated edge frame
   * (mid-frame time avoids boundary ambiguity).
   */
  private stillTime(layer: VideoLayer | AudioLayer, f: number): number {
    return layer.rate === 0 ? layer.srcStartSec + 0.5 / this.comp!.fps : sourceTimeSec(layer, f, this.comp!.fps);
  }

  /** Park an element on a still (see `stillTime`). */
  private park(el: HTMLMediaElement, target: number) {
    if (!el.paused) el.pause();
    if (el.readyState >= 1 && Math.abs(el.currentTime - target) > 0.25 / this.comp!.fps && !el.seeking) el.currentTime = target;
  }

  /**
   * Start every media element active at `f0`, wait until they are actually playing, then start
   * the clock aligned to where the media really is. This removes the start-up lag of `play()`.
   */
  private startFrom(f0: number) {
    const comp = this.comp!;
    const token = ++this.startToken;
    const actives: HTMLMediaElement[] = [];
    let ref: { el: HTMLMediaElement; target: number; rate: number } | null = null;
    for (const { key, layer, audio } of this.mediaLayers()) {
      const e = this.entries.get(key);
      if (!e || !(e.el instanceof HTMLMediaElement) || e.failed || !isActive(layer, f0)) continue;
      if (isFrozenAt(layer, f0)) {
        this.park(e.el, this.stillTime(layer, f0));
        this.setGain(e, 0);
        continue;
      }
      const target = sourceTimeSec(layer, f0, comp.fps);
      e.el.currentTime = target;
      e.el.playbackRate = clampRate(layer.rate);
      setPreservesPitch(e.el, audio ? audio.keepPitch : true);
      this.setGain(e, audio ? audioGain(audio, f0) : 0);
      actives.push(e.el);
      if (!ref) ref = { el: e.el, target, rate: layer.rate };
      this.playMeasured(e.el);
    }
    const go = () => {
      if (!this.playing || token !== this.startToken) return;
      const lead = ref ? Math.max(0, Math.min(0.5, (ref.el.currentTime - ref.target) / ref.rate)) : 0;
      this.clockStart = performance.now() - lead * 1000;
      this.frameAtStart = f0;
      this.settleAll();
      const loop = () => {
        if (!this.playing || token !== this.startToken) return;
        this.tick();
        this.raf = requestAnimationFrame(loop);
      };
      this.raf = requestAnimationFrame(loop);
    };
    if (!actives.length) return go();
    let pending = actives.length;
    const done = () => {
      if (--pending === 0) go();
    };
    for (const el of actives) {
      // `paused` flips to false synchronously on play(); only the 'playing' event means frames are moving.
      let fired = false;
      const once = () => {
        if (fired) return;
        fired = true;
        el.removeEventListener('playing', once);
        done();
      };
      el.addEventListener('playing', once);
      window.setTimeout(once, 600);
    }
  }

  /** `play()` while measuring how long the element takes to actually start (used for pre-roll). */
  private playMeasured(el: HTMLMediaElement) {
    const t0 = performance.now();
    const onPlaying = () => {
      el.removeEventListener('playing', onPlaying);
      const dt = (performance.now() - t0) / 1000;
      this.startLatency = Math.max(0.03, Math.min(0.3, this.startLatency * 0.6 + dt * 0.4));
    };
    el.addEventListener('playing', onPlaying);
    void el.play().catch(() => el.removeEventListener('playing', onPlaying));
  }

  private stopLoop() {
    this.startToken++;
    cancelAnimationFrame(this.raf);
    this.prerolled.clear();
  }

  pause(): void {
    if (!this.playing) return;
    this.playing = false;
    this.stopLoop();
    for (const e of this.entries.values()) if (e.el instanceof HTMLMediaElement) e.el.pause();
    this.frame = Math.round(this.frame);
    this.syncPaused();
    this.draw();
    this.onFrame(this.frame);
    this.onPlayState(false);
  }

  toggle(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  private settleAll() {
    const until = performance.now() / 1000 + SETTLE_SEC;
    for (const k of this.entries.keys()) this.settleUntil.set(k, until);
  }

  /** While paused: park every active element on the exact frame (mid-frame time avoids boundary ambiguity). */
  private syncPaused() {
    if (!this.comp) return;
    const fps = this.comp.fps;
    for (const { key, layer } of this.mediaLayers()) {
      const e = this.entries.get(key);
      if (!e || !(e.el instanceof HTMLMediaElement) || e.el.readyState < 1) continue;
      const f = isActive(layer, this.frame) ? this.frame : layer.startTicks;
      const target = isFrozenAt(layer, f) ? this.stillTime(layer, f) : sourceTimeSec(layer, f + 0.5, fps);
      if (Math.abs(e.el.currentTime - target) > 0.25 / fps) e.el.currentTime = target;
    }
  }

  private tick() {
    const comp = this.comp!;
    const now = performance.now();
    const f = this.frameAtStart + ((now - this.clockStart) / 1000) * comp.fps;
    if (f >= comp.durationTicks) {
      this.frame = comp.durationTicks;
      this.stats.playedFrames += comp.durationTicks - this.frameAtStart;
      this.stats.playedWallSec += (now - this.clockStart) / 1000;
      this.pause();
      return;
    }
    this.frame = f;
    const nowSec = now / 1000;
    for (const { key, layer, audio } of this.mediaLayers()) {
      const e = this.entries.get(key);
      if (!e || !(e.el instanceof HTMLMediaElement) || e.failed) continue;
      const el = e.el;
      const rate = layer.rate;
      if (isActive(layer, f)) {
        this.prerolled.delete(key);
        if (isFrozenAt(layer, f)) {
          this.park(el, this.stillTime(layer, f));
          this.setGain(e, 0);
          continue;
        }
        const target = sourceTimeSec(layer, f, comp.fps);
        this.setGain(e, audio ? audioGain(audio, f) : 0);
        setPreservesPitch(el, audio ? audio.keepPitch : true);
        if (el.paused) {
          // Pre-roll was missed (e.g. after a seek): start now, a little ahead to absorb start-up lag.
          el.currentTime = target + this.startLatency * rate;
          el.playbackRate = clampRate(rate);
          this.settleUntil.set(key, nowSec + SETTLE_SEC);
          this.playMeasured(el);
        } else {
          const drift = el.currentTime - target;
          if (Math.abs(drift) > HARD_SEEK_SEC * Math.max(1, rate)) {
            el.currentTime = target + (drift < 0 ? this.startLatency * 0.5 * rate : 0);
            this.settleUntil.set(key, nowSec + SETTLE_SEC);
          } else if (Math.abs(drift) > 0.012 * Math.max(1, rate)) {
            el.playbackRate = clampRate(Math.max(rate * 0.9, Math.min(rate * 1.1, rate - drift * 2.5)));
          } else el.playbackRate = clampRate(rate);
          if (nowSec > (this.settleUntil.get(key) ?? 0)) {
            // Drift in timeline seconds, comparable across speeds.
            const d = Math.abs(drift) / Math.max(rate, 1e-6);
            this.stats.maxDriftSec = Math.max(this.stats.maxDriftSec, d);
            this.stats.samples++;
            if (this.driftSamples.length < 50000) this.driftSamples.push(d);
          }
        }
      } else {
        const startsIn = (layer.startTicks - f) / comp.fps;
        const startsStill = isFrozenAt(layer, layer.startTicks);
        const t0 = startsStill ? this.stillTime(layer, layer.startTicks) : layer.srcStartSec;
        // Once started early it keeps running: the start-up estimate moves as plays are measured, and
        // pausing it again would restart it at the cut with a seek, leaving no picture for a moment.
        const rolling = this.prerolled.has(key) && startsIn > 0 && startsIn < 1.0;
        if (!startsStill && startsIn > 0 && (startsIn <= this.startLatency || rolling)) {
          // Start the element just early enough that it is really playing when its clip begins.
          if (!rolling && el.paused && el.readyState >= 2) {
            this.setGain(e, 0);
            el.playbackRate = clampRate(rate);
            if (Math.abs(el.currentTime - t0) > 0.02) el.currentTime = t0;
            this.settleUntil.set(key, nowSec + startsIn + SETTLE_SEC);
            this.prerolled.add(key);
            this.playMeasured(el);
          }
        } else {
          this.prerolled.delete(key);
          if (!el.paused) el.pause();
          // Park upcoming clips on their first frame shortly before they start.
          if (startsIn > 0 && startsIn < 1.0 && Math.abs(el.currentTime - t0) > 0.05 && !el.seeking) el.currentTime = t0;
        }
      }
    }
    this.draw();
    this.onFrame(f);
  }

  // ───────── drawing ─────────

  draw(): void {
    const comp = this.comp;
    const ctx = this.ctx;
    if (!comp) return;
    const f = Math.floor(this.frame);
    // A clip whose video is still moving to its frame has no picture to give. Keep the last picture
    // on screen for a moment rather than letting the background show through (a flash at a cut).
    const size = `${this.canvas.width}x${this.canvas.height}`;
    if (this.drawnSize === size && this.waitingForPicture(f)) {
      const now = performance.now();
      this.holdSince ??= now;
      if (now - this.holdSince < HOLD_MAX_MS) {
        if (this.playing) this.stats.heldFrames++;
        return;
      }
    } else this.holdSince = null;
    this.drawnSize = size;
    const s = this.canvas.width / comp.width;
    ctx.setTransform(s, 0, 0, s, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = comp.background;
    ctx.fillRect(0, 0, comp.width, comp.height);
    const W = comp.width;
    const H = comp.height;
    for (const layer of comp.video) {
      if (!isActive(layer, f)) continue;
      const alpha = videoAlpha(layer, f);
      if (alpha <= 0) continue;
      if (layer.kind === 'solid') {
        ctx.globalAlpha = alpha;
        ctx.fillStyle = layer.color ?? '#000000';
        ctx.fillRect(0, 0, W, H);
        ctx.globalAlpha = 1;
        continue;
      }
      if (layer.kind === 'color') {
        // A clip's canvas colour: placed, faded and wiped exactly like its clip.
        const { g, ox, oy, wipe } = this.placement(layer, f);
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.beginPath();
        if (wipe?.axis === 'x') ctx.rect(wipe.keep === 'start' ? ox : ox + wipe.cut, oy, wipe.keep === 'start' ? wipe.cut : g.boxW - wipe.cut, g.boxH);
        else if (wipe) ctx.rect(ox, wipe.keep === 'start' ? oy : oy + wipe.cut, g.boxW, wipe.keep === 'start' ? wipe.cut : g.boxH - wipe.cut);
        else ctx.rect(ox, oy, g.boxW, g.boxH);
        ctx.fillStyle = layer.color ?? '#000000';
        ctx.fill();
        ctx.restore();
        continue;
      }
      const src = this.sources.get(layer.assetId);
      const entry = this.entryFor(layer);
      if (!src || src.offline || !src.url) {
        this.placeholder(layer, src?.name ?? 'Media', 'Media offline — relink to preview');
        continue;
      }
      if (layer.reversed && !src.reversedUrl) {
        this.placeholder(layer, src.name, src.reversePending ?? 'Building the reversed copy…');
        continue;
      }
      if (src.pending && (!entry || entry.failed)) {
        this.placeholder(layer, src.name, src.pending);
        continue;
      }
      if (!entry || entry.failed) {
        this.placeholder(layer, src.name, "Can't preview this file");
        continue;
      }
      const el = entry.el as HTMLVideoElement | HTMLImageElement;
      const nat = naturalSize(el);
      if (!nat) {
        if (this.playing && el instanceof HTMLVideoElement) {
          this.stats.blankFrames++;
          if (this.stats.blanks.length < 60) this.stats.blanks.push({ frame: f, clipId: layer.clipId, readyState: el.readyState, seeking: el.seeking, paused: el.paused, currentTime: el.currentTime });
        }
        continue;
      }
      // Crop is in source pixels; proxies are smaller, so scale the crop to the element's pixels.
      const kx = nat.w / Math.max(1, src.width);
      const ky = nat.h / Math.max(1, src.height);
      const crop = { x: layer.crop.x * kx, y: layer.crop.y * ky, w: layer.crop.w * kx, h: layer.crop.h * ky };
      const pl = this.placement(layer, f);
      const { g, ox, oy, wipe } = pl;
      ctx.save();
      ctx.globalAlpha = alpha;
      if (wipe) {
        // The export crops a doubled (padded) frame in the processed box; the visible part, in canvas pixels:
        ctx.beginPath();
        if (wipe.axis === 'x') {
          if (wipe.keep === 'start') ctx.rect(ox, oy, wipe.cut * g.rx, g.boxH);
          else ctx.rect(ox + wipe.cut * g.rx, oy, (g.procW - wipe.cut) * g.rx, g.boxH);
        } else if (wipe.keep === 'start') ctx.rect(ox, oy, g.boxW, wipe.cut * g.ry);
        else ctx.rect(ox, oy + wipe.cut * g.ry, g.boxW, (g.procH - wipe.cut) * g.ry);
        ctx.clip();
      }
      ctx.translate(ox + g.boxW / 2, oy + g.boxH / 2);
      if (g.rotation) ctx.rotate((g.rotation * Math.PI) / 180);
      try {
        if (layer.blurFill) {
          if (layer.flipH || layer.flipV) ctx.scale(layer.flipH ? -1 : 1, layer.flipV ? -1 : 1);
          this.drawBlurFill(ctx, el, crop, layer, g);
        } else if (layer.effects && this.effects()) {
          const s = this.canvas.width / comp.width;
          const m = layer.effects.mask;
          const out = this.fx!.render({
            source: el,
            crop,
            srcW: nat.w,
            srcH: nat.h,
            flipH: layer.flipH,
            flipV: layer.flipV,
            outW: g.w * s,
            outH: g.h * s,
            layerW: layer.size.w,
            layerH: layer.size.h,
            effects: layer.effects,
            lut: layer.effects.lut ? (this.luts.get(layer.effects.lut.path) ?? null) : null,
            lutKey: layer.effects.lut?.path ?? null,
            mask: m ? this.maskCanvas(m, layer.size.w, layer.size.h) : null,
            maskKey: m ? maskKey(m, layer.size.w, layer.size.h) : null,
          });
          ctx.drawImage(out, -g.w / 2, -g.h / 2, g.w, g.h);
        } else {
          if (layer.flipH || layer.flipV) ctx.scale(layer.flipH ? -1 : 1, layer.flipV ? -1 : 1);
          ctx.drawImage(el, crop.x, crop.y, crop.w, crop.h, -g.w / 2, -g.h / 2, g.w, g.h);
        }
      } catch {
        /* frame not decodable yet */
      }
      ctx.restore();
    }
    // Adjustment layers: the same colour steps on the finished video picture (before text and captions).
    for (const a of comp.adjust) {
      if (!isActive(a, f) || !this.effects()) continue;
      const lut = a.effects.lut ? (this.luts.get(a.effects.lut.path) ?? null) : null;
      const out = this.fx!.render({
        source: this.canvas,
        crop: { x: 0, y: 0, w: this.canvas.width, h: this.canvas.height },
        srcW: this.canvas.width,
        srcH: this.canvas.height,
        flipH: false,
        flipV: false,
        outW: this.canvas.width,
        outH: this.canvas.height,
        layerW: W,
        layerH: H,
        effects: a.effects,
        lut,
        lutKey: a.effects.lut?.path ?? null,
        mask: null,
        maskKey: null,
      });
      ctx.save();
      ctx.globalAlpha = 1;
      ctx.drawImage(out, 0, 0, W, H);
      ctx.restore();
    }
    for (const o of comp.overlays) {
      if (!isActive(o, f)) continue;
      const key = JSON.stringify(o.spec);
      let cached = this.layouts.get(o.id);
      if (!cached || cached.key !== key) {
        cached = { key, layout: layoutText(o.spec) };
        this.layouts.set(o.id, cached);
      }
      drawOverlay(ctx, o, cached.layout, f - o.startTicks);
    }
  }

  /** A visible clip at frame `f` whose picture should come but isn't ready yet. */
  private waitingForPicture(f: number): boolean {
    for (const layer of this.comp!.video) {
      if ((layer.kind !== 'video' && layer.kind !== 'image') || !isActive(layer, f) || videoAlpha(layer, f) <= 0) continue;
      const src = this.sources.get(layer.assetId);
      if (!src || src.offline || !src.url || (layer.reversed && !src.reversedUrl)) continue;
      const entry = this.entryFor(layer);
      if (entry && !entry.failed && !naturalSize(entry.el as HTMLVideoElement | HTMLImageElement)) return true;
    }
    return false;
  }

  private entryFor(layer: VideoLayer): Entry | undefined {
    if (layer.kind === 'color' || layer.kind === 'solid') return undefined;
    const key = layer.kind === 'image' ? this.keyFor('i', layer.assetId) : this.keyFor('v', layer.fillOf ?? layer.clipId);
    return this.entries.get(key);
  }

  private effects(): boolean {
    if (this.fx === undefined) {
      try {
        this.fx = new EffectsRenderer();
      } catch (e) {
        this.fx = null;
        this.onError(`The preview can't show colour, key and mask effects on this computer (${e instanceof Error ? e.message : 'no GPU'}). The export still applies them.`);
      }
    }
    return !!this.fx;
  }

  /** The shared mask drawing at the layer's processing size (cached until the mask changes). */
  private maskCanvas(mask: NonNullable<NonNullable<VideoLayer['effects']>['mask']>, w: number, h: number): HTMLCanvasElement {
    const key = maskKey(mask, w, h);
    let c = this.masks.get(key);
    if (!c) {
      c = document.createElement('canvas');
      // A preview-sized copy is enough (the GPU samples it); the export rasterises at full size.
      const k = Math.min(1, 1024 / Math.max(w, h));
      c.width = Math.max(2, Math.round(w * k));
      c.height = Math.max(2, Math.round(h * k));
      // drawMask works in its own pixels (it resets the transform), so draw it at the copy's size:
      // the mask is defined in fractions of the picture, its feather in a fraction of the short side.
      drawMask(c.getContext('2d')!, mask, c.width, c.height);
      if (this.masks.size > 24) this.masks.clear();
      this.masks.set(key, c);
    }
    return c;
  }

  /**
   * Blurred background: shrink the picture, blur it (edges extended, like FFmpeg's clamped blur) and
   * scale it back up to cover the canvas — the same steps as the export's scale→gblur→scale.
   */
  private drawBlurFill(ctx: CanvasRenderingContext2D, el: CanvasImageSource, crop: { x: number; y: number; w: number; h: number }, layer: VideoLayer, g: FrameGeom) {
    const { small, sigma } = layer.blurFill!;
    const m = Math.ceil(sigma * 3);
    const A = this.fillA;
    const B = this.fillB;
    A.width = small.w + 2 * m;
    A.height = small.h + 2 * m;
    B.width = A.width;
    B.height = A.height;
    const a = A.getContext('2d')!;
    a.imageSmoothingQuality = 'high';
    a.drawImage(el, crop.x, crop.y, crop.w, crop.h, m, m, small.w, small.h);
    const { w, h } = small;
    // Extend the edges outwards so the blur sees the edge colours, not transparency.
    a.drawImage(A, m, m, 1, h, 0, m, m, h);
    a.drawImage(A, m + w - 1, m, 1, h, m + w, m, m, h);
    a.drawImage(A, 0, m, w + 2 * m, 1, 0, 0, w + 2 * m, m);
    a.drawImage(A, 0, m + h - 1, w + 2 * m, 1, 0, m + h, w + 2 * m, m);
    const b = B.getContext('2d')!;
    if (canvasFilterSupported()) {
      b.filter = `blur(${sigma.toFixed(2)}px)`;
      b.drawImage(A, 0, 0);
      b.filter = 'none';
    } else {
      // WebKit ignores ctx.filter: blur the pixels instead (unblurred if the frame can't be read).
      b.drawImage(A, 0, 0);
      try {
        blurContext(b, sigma);
      } catch {
        /* tainted frame */
      }
    }
    ctx.imageSmoothingQuality = 'low';
    ctx.drawImage(B, m, m, w, h, -g.w / 2, -g.h / 2, g.w, g.h);
    ctx.imageSmoothingQuality = 'high';
  }

  /** Where a layer is drawn at frame `f`: its geometry, wipe, and the top-left after FFmpeg's overlay rounding. */
  private placement(layer: VideoLayer, f: number) {
    const comp = this.comp!;
    const g = layerGeom(layer, f, comp.width, comp.height);
    const { dx, dy } = layerOffset(layer, f, comp.width, comp.height);
    const wipe = wipeCut(layer, f, comp.width, comp.height, g);
    // A wipe crops a doubled (padded) frame, which shifts where FFmpeg places it.
    let adjX = 0;
    let adjY = 0;
    if (wipe) {
      if (wipe.axis === 'x') adjX = (wipe.keep === 'start' ? wipe.cut - g.procW : wipe.cut) * g.rx;
      else adjY = (wipe.keep === 'start' ? wipe.cut - g.procH : wipe.cut) * g.ry;
    }
    return { g, wipe, ox: overlayPos(g.x + dx + adjX) - adjX, oy: overlayPos(g.y + dy + adjY) - adjY };
  }

  /** Box a clip occupies on the canvas at the current frame (selection outline). */
  clipBox(clipId: string): { x: number; y: number; w: number; h: number } | null {
    const l = this.comp?.video.find((v) => v.clipId === clipId);
    const f = Math.floor(this.frame);
    if (!l || !isActive(l, f)) return null;
    const p = this.placement(l, f);
    return { x: p.ox, y: p.oy, w: p.g.boxW, h: p.g.boxH };
  }

  /**
   * The clip's picture on the canvas at the current frame: centre, size before rotation and rotation
   * (degrees clockwise) — for the rotated selection outline and the mask handles.
   */
  clipFrame(clipId: string): { cx: number; cy: number; w: number; h: number; rotation: number } | null {
    const l = this.comp?.video.find((v) => v.clipId === clipId);
    const f = Math.floor(this.frame);
    if (!l || !isActive(l, f)) return null;
    const p = this.placement(l, f);
    return { cx: p.ox + p.g.boxW / 2, cy: p.oy + p.g.boxH / 2, w: p.g.w, h: p.g.h, rotation: p.g.rotation };
  }

  /**
   * Colour of the clip's ORIGINAL picture (before key and colour effects) under a canvas point —
   * the eyedropper for the chroma key. Null when the point isn't on the clip.
   */
  pickColor(clipId: string, px: number, py: number): string | null {
    const l = this.comp?.video.find((v) => v.clipId === clipId);
    const f = Math.floor(this.frame);
    if (!l || l.kind === 'solid') return null;
    const entry = this.entryFor(l);
    const src = this.sources.get(l.assetId);
    if (!entry || entry.failed || !src) return null;
    const nat = naturalSize(entry.el);
    if (!nat) return null;
    const { g, ox, oy } = this.placement(l, isActive(l, f) ? f : l.startTicks);
    const a = (-g.rotation * Math.PI) / 180;
    const rx = px - (ox + g.boxW / 2);
    const ry = py - (oy + g.boxH / 2);
    let u = (rx * Math.cos(a) - ry * Math.sin(a)) / g.w + 0.5;
    let v = (rx * Math.sin(a) + ry * Math.cos(a)) / g.h + 0.5;
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    if (l.flipH) u = 1 - u;
    if (l.flipV) v = 1 - v;
    const kx = nat.w / Math.max(1, src.width);
    const ky = nat.h / Math.max(1, src.height);
    const sx = (l.crop.x + u * l.crop.w) * kx;
    const sy = (l.crop.y + v * l.crop.h) * ky;
    const c = document.createElement('canvas');
    c.width = 3;
    c.height = 3;
    const cx = c.getContext('2d', { willReadFrequently: true })!;
    try {
      cx.drawImage(entry.el as HTMLVideoElement | HTMLImageElement, Math.max(0, sx - 1.5), Math.max(0, sy - 1.5), 3, 3, 0, 0, 3, 3);
      const d = cx.getImageData(0, 0, 3, 3).data;
      let r = 0;
      let gg = 0;
      let b = 0;
      for (let i = 0; i < d.length; i += 4) {
        r += d[i];
        gg += d[i + 1];
        b += d[i + 2];
      }
      const hex = (n: number) => Math.round(n / 9).toString(16).padStart(2, '0');
      return `#${hex(r)}${hex(gg)}${hex(b)}`;
    } catch {
      return null;
    }
  }

  private placeholder(layer: VideoLayer, name: string, note: string) {
    const ctx = this.ctx;
    const { x, y, w, h } = layer.rect;
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#1c1d22';
    ctx.fillRect(x, y, w, h);
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.strokeStyle = 'rgba(245, 184, 65, 0.18)';
    ctx.lineWidth = Math.max(8, w / 40);
    for (let i = -h; i < w; i += ctx.lineWidth * 4) {
      ctx.beginPath();
      ctx.moveTo(x + i, y + h);
      ctx.lineTo(x + i + h, y);
      ctx.stroke();
    }
    const fs = Math.max(18, Math.round(Math.min(w, h) / 16));
    ctx.fillStyle = '#f5f6f8';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `600 ${fs}px "Segoe UI", system-ui, sans-serif`;
    ctx.fillText(name.length > 40 ? `${name.slice(0, 38)}…` : name, x + w / 2, y + h / 2 - fs * 0.7);
    ctx.font = `400 ${Math.round(fs * 0.8)}px "Segoe UI", system-ui, sans-serif`;
    ctx.fillStyle = '#f5b841';
    ctx.fillText(note, x + w / 2, y + h / 2 + fs * 0.7);
    ctx.restore();
  }

  /** Topmost layer (text first, then video) under a point in project pixels. */
  hitTest(px: number, py: number): { kind: 'text' | 'caption' | 'clip'; id: string } | null {
    const comp = this.comp;
    if (!comp) return null;
    const f = Math.floor(this.frame);
    for (let i = comp.overlays.length - 1; i >= 0; i--) {
      const o = comp.overlays[i];
      if (!isActive(o, f)) continue;
      const b = (this.layouts.get(o.id)?.layout ?? layoutText(o.spec)).box;
      if (px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) return { kind: o.kind, id: o.id };
    }
    for (let i = comp.video.length - 1; i >= 0; i--) {
      const l = comp.video[i];
      if (l.kind === 'solid' || l.fillOf || !isActive(l, f)) continue;
      const r = this.clipBox(l.clipId) ?? l.rect;
      if (px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h) return { kind: 'clip', id: l.clipId };
    }
    return null;
  }

  textBox(id: string): { x: number; y: number; w: number; h: number } | null {
    const o = this.comp?.overlays.find((x) => x.id === id);
    if (!o) return null;
    return (this.layouts.get(o.id)?.layout ?? layoutText(o.spec)).box;
  }
}
