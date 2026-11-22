import type { Ticks } from './types';

export const SUPPORTED_FPS = [24, 25, 30, 60] as const;
export const AUDIO_SAMPLE_RATE = 48000;

export function isTick(n: unknown): n is Ticks {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

/** Nearest tick for a time in seconds. */
export function secToTicks(sec: number, fps: number): Ticks {
  return Math.max(0, Math.round(sec * fps));
}

/** Whole ticks fully contained in a source duration (never rounds past the end of the media). */
export function durationSecToTicks(sec: number, fps: number): Ticks {
  return Math.max(0, Math.floor(sec * fps + 1e-6));
}

export function ticksToSec(t: Ticks, fps: number): number {
  return t / fps;
}

/** Audio samples at 48 kHz covered by `t` ticks. Exact for all supported frame rates. */
export function ticksToSamples(t: Ticks, fps: number): number {
  return Math.round((t * AUDIO_SAMPLE_RATE) / fps);
}

function pad(n: number, w = 2): string {
  return String(n).padStart(w, '0');
}

/** `MM:SS:FF` (or `H:MM:SS:FF` past an hour). */
export function formatTimecode(t: Ticks, fps: number): string {
  const neg = t < 0;
  let v = Math.abs(Math.round(t));
  const ff = v % fps;
  v = Math.floor(v / fps);
  const ss = v % 60;
  v = Math.floor(v / 60);
  const mm = v % 60;
  const hh = Math.floor(v / 60);
  const body = hh > 0 ? `${hh}:${pad(mm)}:${pad(ss)}:${pad(ff)}` : `${pad(mm)}:${pad(ss)}:${pad(ff)}`;
  return neg ? `-${body}` : body;
}

/** Human readable seconds, e.g. `12.4s` or `1:05.0`. */
export function formatSeconds(sec: number): string {
  if (!Number.isFinite(sec)) return '—';
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 2 : 1)}s`;
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}

/**
 * Parse a user-typed time into ticks. Accepts:
 *  - `MM:SS:FF`, `H:MM:SS:FF` (frames)
 *  - `SS.sss`, `MM:SS.sss`, `H:MM:SS.sss` (seconds)
 *  - `123f` (frame count)
 * Returns null when the text is not a valid time.
 */
export function parseTimecode(input: string, fps: number): Ticks | null {
  const s = input.trim();
  if (!s) return null;
  const frameOnly = /^(\d+)\s*f$/i.exec(s);
  if (frameOnly) return Number(frameOnly[1]);
  const parts = s.split(':');
  if (parts.length > 4) return null;
  const last = parts[parts.length - 1];
  const secondsForm = /^\d+\.\d+$/.test(last) || (parts.length === 1 && /^\d+$/.test(last));
  if (secondsForm) {
    // SS(.sss) | MM:SS.sss | H:MM:SS.sss
    if (parts.length > 3 || !parts.slice(0, -1).every((p) => /^\d+$/.test(p))) return null;
    const nums = parts.map(Number);
    if (nums.length > 1 && nums[nums.length - 1] >= 60) return null;
    if (nums.length === 3 && nums[1] >= 60) return null;
    let sec = 0;
    for (const n of nums) sec = sec * 60 + n;
    return secToTicks(sec, fps);
  }
  if (!parts.every((p) => /^\d+$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.length === 2) {
    const [mm, ss] = nums;
    return ss >= 60 ? null : (mm * 60 + ss) * fps;
  }
  if (nums.length === 3) {
    const [mm, ss, ff] = nums;
    return ss >= 60 || ff >= fps ? null : (mm * 60 + ss) * fps + ff;
  }
  if (nums.length === 4) {
    const [hh, mm, ss, ff] = nums;
    return mm >= 60 || ss >= 60 || ff >= fps ? null : ((hh * 60 + mm) * 60 + ss) * fps + ff;
  }
  return null;
}
