/**
 * Canvas preview of a Composition. Draws exactly the layers, crops, rectangles, opacities and text
 * that the export plan is compiled from; media elements are only used as frame/sample sources.
 */
import { audioGain, isActive, sourceTimeSec, videoAlpha, type AudioLayer, type Composition, type VideoLayer } from '../model/composition';
import { drawText, layoutText, type TextLayout } from './textRaster';

export interface PreviewSource {
  /** URL the webview can load (proxy if ready, else original) or null when offline. */
  url: string | null;
  offline: boolean;
  /** Shown instead of the picture while a preview copy is being built for unplayable media. */
  pending: string | null;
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
}

export interface PreviewStats {
  /** Largest |media time − expected time| seen during playback (seconds), after settling. */
  maxDriftSec: number;
  /** 95th percentile of the same measurement. */
  p95DriftSec: number;
  samples: number;
  playedFrames: number;
  playedWallSec: number;
}

const HARD_SEEK_SEC = 0.3;
const SETTLE_SEC = 0.35;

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
  /** Measured delay between `play()` and real playback (seconds, smoothed). */
  private startLatency = 0.12;
  private startToken = 0;
  private stats: PreviewStats = { maxDriftSec: 0, p95DriftSec: 0, samples: 0, playedFrames: 0, playedWallSec: 0 };
  private driftSamples: number[] = [];
  private onError: (msg: string) => void;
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
    this.stats = { maxDriftSec: 0, p95DriftSec: 0, samples: 0, playedFrames: 0, playedWallSec: 0 };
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

  private wanted(): Map<string, { kind: 'v' | 'a' | 'i'; assetId: string }> {
    const want = new Map<string, { kind: 'v' | 'a' | 'i'; assetId: string }>();
    if (!this.comp) return want;
    const videoClipIds = new Set<string>();
    for (const l of this.comp.video) {
      if (l.kind === 'image') want.set(this.keyFor('i', l.assetId), { kind: 'i', assetId: l.assetId });
      else {
        want.set(this.keyFor('v', l.clipId), { kind: 'v', assetId: l.assetId });
        videoClipIds.add(l.clipId);
      }
    }
    for (const a of this.comp.audio) {
      if (!videoClipIds.has(a.clipId)) want.set(this.keyFor('a', a.clipId), { kind: 'a', assetId: a.assetId });
    }
    return want;
  }

  private reconcile(): void {
    const want = this.wanted();
    for (const [key, entry] of this.entries) {
      const w = want.get(key);
      const url = w ? this.sources.get(w.assetId)?.url ?? null : null;
      if (!w || url !== entry.url) {
        this.dispose(entry);
        this.entries.delete(key);
      }
    }
    for (const [key, w] of want) {
      if (this.entries.has(key)) continue;
      const src = this.sources.get(w.assetId);
      if (!src?.url) continue;
      let el: MediaEl | HTMLImageElement;
      if (w.kind === 'i') {
        const img = new Image();
        img.decoding = 'async';
        img.onload = () => this.draw();
        el = img;
      } else {
        const m = document.createElement(w.kind === 'v' ? 'video' : 'audio') as MediaEl;
        m.preload = 'auto';
        if (m instanceof HTMLVideoElement) {
          m.playsInline = true;
          m.disablePictureInPicture = true;
        }
        m.muted = true;
        m.addEventListener('seeked', () => !this.playing && this.draw());
        m.addEventListener('loadeddata', () => {
          if (!this.playing) {
            this.syncPaused();
            this.draw();
          }
        });
        el = m;
      }
      const entry: Entry = { el, url: src.url, failed: false, disposed: false };
      el.addEventListener('error', () => {
        if (entry.disposed) return;
        entry.failed = true;
        this.draw();
        this.onError(`Preview can't play “${src.name}”. ${src.pending ? '' : 'A preview copy may be needed.'}`.trim());
      });
      el.src = src.url;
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
    } else el.src = '';
  }

  destroy(): void {
    this.pause();
    for (const e of this.entries.values()) this.dispose(e);
    this.entries.clear();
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
    this.playing = true;
    this.onPlayState(true);
    this.startFrom(this.frame);
  }

  /**
   * Start every media element active at `f0`, wait until they are actually playing, then start
   * the clock aligned to where the media really is. This removes the start-up lag of `play()`.
   */
  private startFrom(f0: number) {
    const comp = this.comp!;
    const token = ++this.startToken;
    const actives: HTMLMediaElement[] = [];
    let ref: { el: HTMLMediaElement; target: number } | null = null;
    for (const { key, layer, audio } of this.mediaLayers()) {
      const e = this.entries.get(key);
      if (!e || !(e.el instanceof HTMLMediaElement) || e.failed || !isActive(layer, f0)) continue;
      const target = sourceTimeSec(layer, f0, comp.fps);
      e.el.currentTime = target;
      e.el.playbackRate = 1;
      e.el.muted = !audio;
      e.el.volume = audio ? Math.max(0, Math.min(1, audioGain(audio, f0))) : 0;
      actives.push(e.el);
      if (!ref) ref = { el: e.el, target };
      this.playMeasured(e.el);
    }
    const go = () => {
      if (!this.playing || token !== this.startToken) return;
      const lead = ref ? Math.max(0, Math.min(0.5, ref.el.currentTime - ref.target)) : 0;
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

  private mediaLayers(): Array<{ key: string; layer: VideoLayer | AudioLayer; audio: AudioLayer | null }> {
    if (!this.comp) return [];
    const audioByClip = new Map(this.comp.audio.map((a) => [a.clipId, a]));
    const out: Array<{ key: string; layer: VideoLayer | AudioLayer; audio: AudioLayer | null }> = [];
    for (const l of this.comp.video) if (l.kind === 'video') out.push({ key: this.keyFor('v', l.clipId), layer: l, audio: audioByClip.get(l.clipId) ?? null });
    const vids = new Set(this.comp.video.map((v) => v.clipId));
    for (const a of this.comp.audio) if (!vids.has(a.clipId)) out.push({ key: this.keyFor('a', a.clipId), layer: a, audio: a });
    return out;
  }

  /** While paused: park every active element on the exact frame (mid-frame time avoids boundary ambiguity). */
  private syncPaused() {
    if (!this.comp) return;
    const fps = this.comp.fps;
    for (const { key, layer } of this.mediaLayers()) {
      const e = this.entries.get(key);
      if (!e || !(e.el instanceof HTMLMediaElement) || e.el.readyState < 1) continue;
      const f = isActive(layer, this.frame) ? this.frame : layer.startTicks;
      const target = sourceTimeSec(layer, f + 0.5, fps);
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
      if (isActive(layer, f)) {
        const target = sourceTimeSec(layer, f, comp.fps);
        const gain = audio ? audioGain(audio, f) : 0;
        el.muted = !audio;
        el.volume = Math.max(0, Math.min(1, gain));
        if (el.paused) {
          // Pre-roll was missed (e.g. after a seek): start now, a little ahead to absorb start-up lag.
          el.currentTime = target + this.startLatency;
          el.playbackRate = 1;
          this.settleUntil.set(key, nowSec + SETTLE_SEC);
          this.playMeasured(el);
        } else {
          const drift = el.currentTime - target;
          if (Math.abs(drift) > HARD_SEEK_SEC) {
            el.currentTime = target + (drift < 0 ? this.startLatency * 0.5 : 0);
            this.settleUntil.set(key, nowSec + SETTLE_SEC);
          } else if (Math.abs(drift) > 0.012) {
            el.playbackRate = Math.max(0.9, Math.min(1.1, 1 - drift * 2.5));
          } else el.playbackRate = 1;
          if (nowSec > (this.settleUntil.get(key) ?? 0)) {
            this.stats.maxDriftSec = Math.max(this.stats.maxDriftSec, Math.abs(drift));
            this.stats.samples++;
            if (this.driftSamples.length < 50000) this.driftSamples.push(Math.abs(drift));
          }
        }
      } else {
        const startsIn = (layer.startTicks - f) / comp.fps;
        const t0 = layer.inTicks / comp.fps;
        if (startsIn > 0 && startsIn <= this.startLatency) {
          // Start the element just early enough that it is really playing when its clip begins.
          if (el.paused && el.readyState >= 2) {
            el.muted = true;
            el.playbackRate = 1;
            if (Math.abs(el.currentTime - t0) > 0.02) el.currentTime = t0;
            this.settleUntil.set(key, nowSec + startsIn + SETTLE_SEC);
            this.playMeasured(el);
          }
        } else {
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
    const s = this.canvas.width / comp.width;
    ctx.setTransform(s, 0, 0, s, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = comp.background;
    ctx.fillRect(0, 0, comp.width, comp.height);
    const f = Math.floor(this.frame);
    for (const layer of comp.video) {
      if (!isActive(layer, f)) continue;
      const src = this.sources.get(layer.assetId);
      const key = layer.kind === 'image' ? this.keyFor('i', layer.assetId) : this.keyFor('v', layer.clipId);
      const entry = this.entries.get(key);
      if (!src || src.offline || !src.url) {
        this.placeholder(layer, src?.name ?? 'Media', 'Media offline — relink to preview');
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
      const el = entry.el;
      let natW = 0;
      let natH = 0;
      if (el instanceof HTMLImageElement) {
        if (!el.complete || !el.naturalWidth) continue;
        natW = el.naturalWidth;
        natH = el.naturalHeight;
      } else if (el instanceof HTMLVideoElement) {
        if (el.readyState < 2) continue;
        natW = el.videoWidth;
        natH = el.videoHeight;
      } else continue;
      // Crop is in source pixels; proxies are smaller, so scale the crop to the element's pixels.
      const kx = natW / Math.max(1, src.width);
      const ky = natH / Math.max(1, src.height);
      ctx.globalAlpha = videoAlpha(layer, f);
      try {
        ctx.drawImage(el, layer.crop.x * kx, layer.crop.y * ky, layer.crop.w * kx, layer.crop.h * ky, layer.rect.x, layer.rect.y, layer.rect.w, layer.rect.h);
      } catch {
        /* frame not decodable yet */
      }
      ctx.globalAlpha = 1;
    }
    for (const o of comp.overlays) {
      if (!isActive(o, f)) continue;
      const key = JSON.stringify(o.spec);
      let cached = this.layouts.get(o.id);
      if (!cached || cached.key !== key) {
        cached = { key, layout: layoutText(o.spec) };
        this.layouts.set(o.id, cached);
      }
      drawText(ctx, o.spec, cached.layout);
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
      if (!isActive(l, f)) continue;
      const r = l.rect;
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
