/**
 * Auto captions: turn recognised speech (words with times) into caption lines, CapCut-style —
 * short lines that break at pauses, at the end of sentences and at a length limit — and keep each
 * word's timing for the word highlight.
 */
import type { CaptionCue, CaptionWord, Ticks } from './types';

export interface TranscriptWord {
  startMs: number;
  endMs: number;
  text: string;
  p: number;
}

export interface Transcript {
  language: string;
  segments: Array<{ startMs: number; endMs: number; text: string; words: TranscriptWord[] }>;
}

export type CaptionLength = 'short' | 'medium' | 'long';

/** Most letters, words and seconds in one caption. */
export const CAPTION_LENGTHS: Record<CaptionLength, { label: string; chars: number; words: number; sec: number }> = {
  short: { label: 'Short (1–3 words)', chars: 18, words: 3, sec: 1.8 },
  medium: { label: 'Medium', chars: 34, words: 7, sec: 3.5 },
  long: { label: 'Long (sentences)', chars: 70, words: 14, sec: 6 },
};

/** Filler sounds (CapCut's "Identify filler words"); words like "like" are left alone, they are often meant. */
const FILLERS = new Set(['um', 'umm', 'ummm', 'uh', 'uhh', 'uhm', 'uhmm', 'er', 'erm', 'ah', 'ahh', 'hmm', 'hm', 'mm', 'mmm', 'mhm', 'eh']);

export function isFiller(word: string): boolean {
  return FILLERS.has(word.toLowerCase().replace(/[^\p{L}]/gu, ''));
}

const SENTENCE_END = /[.!?…]["')\]]*$/;
/** A gap this long between words starts a new caption. */
const PAUSE_MS = 700;
const MIN_CAPTION_SEC = 0.4;
/** Captions this close together join up (no flicker between them). */
const JOIN_GAP_SEC = 0.3;
/** How long a caption stays after its last word when nothing follows straight away. */
const HOLD_SEC = 0.25;

export interface BuildOptions {
  fps: number;
  /** Timeline frame where the transcribed audio starts. */
  offsetTicks: Ticks;
  length: CaptionLength;
  removeFillers: boolean;
  /** Timeline length: captions are cut off here. */
  maxTicks: Ticks;
}

export function buildCaptions(t: Transcript, o: BuildOptions): Array<Omit<CaptionCue, 'id'>> {
  const lim = CAPTION_LENGTHS[o.length];
  const words = t.segments
    .flatMap((s) => s.words)
    .map((w) => ({ ...w, text: w.text.trim() }))
    .filter((w) => w.text && !(o.removeFillers && isFiller(w.text)))
    .sort((a, b) => a.startMs - b.startMs);
  const groups: TranscriptWord[][] = [];
  let cur: TranscriptWord[] = [];
  let chars = 0;
  for (const w of words) {
    const prev = cur[cur.length - 1];
    const breakHere =
      prev &&
      (w.startMs - prev.endMs > PAUSE_MS ||
        SENTENCE_END.test(prev.text) ||
        chars + 1 + w.text.length > lim.chars ||
        cur.length >= lim.words ||
        w.endMs - cur[0].startMs > lim.sec * 1000);
    if (breakHere) {
      groups.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(w);
    chars += (cur.length > 1 ? 1 : 0) + w.text.length;
  }
  if (cur.length) groups.push(cur);

  const tick = (ms: number) => o.offsetTicks + Math.round((ms * o.fps) / 1000);
  const cues = groups.map((g) => ({ start: tick(g[0].startMs), end: Math.max(tick(g[g.length - 1].endMs), tick(g[0].startMs) + Math.round(MIN_CAPTION_SEC * o.fps)), g }));
  const out: Array<Omit<CaptionCue, 'id'>> = [];
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    const next = cues[i + 1];
    let start = Math.max(0, c.start, out.length ? out[out.length - 1].endTicks : 0);
    if (start >= o.maxTicks) break;
    let end = c.end;
    if (next) {
      end = next.start - end <= Math.round(JOIN_GAP_SEC * o.fps) ? next.start : Math.min(end + Math.round(HOLD_SEC * o.fps), next.start);
    } else {
      end += Math.round(HOLD_SEC * o.fps);
    }
    end = Math.min(end, o.maxTicks);
    start = Math.min(start, end - 1);
    if (start < 0 || end <= start) continue;
    const dur = end - start;
    const cw: CaptionWord[] = c.g.map((w) => {
      const ws = Math.min(dur - 1, Math.max(0, tick(w.startMs) - start));
      return { start: ws, end: Math.min(dur, Math.max(ws + 1, tick(w.endMs) - start)), text: w.text };
    });
    out.push({ startTicks: start, endTicks: end, text: cw.map((w) => w.text).join(' '), words: cw, style: null });
  }
  return out;
}

/** Words of a caption's text, as the highlight and reveal count them. */
export const splitWords = (text: string): string[] => text.split(/\s+/).filter(Boolean);

/**
 * Word timings after a caption's text was edited: the same timings when the word count is
 * unchanged, otherwise the caption's length shared out by word length.
 */
export function retimeWords(old: CaptionWord[] | null, text: string, dur: Ticks): CaptionWord[] | null {
  if (!old) return null;
  const parts = splitWords(text);
  if (!parts.length) return null;
  if (parts.length === old.length) return old.map((w, i) => ({ ...w, text: parts[i], end: Math.min(w.end, dur), start: Math.min(w.start, Math.max(0, dur - 1)) }));
  const weights = parts.map((p) => p.length + 2);
  const total = weights.reduce((a, b) => a + b, 0);
  let acc = 0;
  return parts.map((p, i) => {
    const start = Math.round((acc / total) * dur);
    acc += weights[i];
    const end = Math.max(start + 1, Math.round((acc / total) * dur));
    return { start: Math.min(start, dur - 1), end: Math.min(end, dur), text: p };
  });
}

/** Index of the word being spoken at caption frame `k`, or -1 before the first word. */
export function activeWordAt(words: CaptionWord[], k: number): number {
  let idx = -1;
  for (let i = 0; i < words.length; i++) {
    if (k >= words[i].start) idx = i;
    else break;
  }
  return idx;
}

/** Spoken languages offered for auto captions (whisper's codes). */
export const SPEECH_LANGUAGES: Array<{ code: string; name: string }> = [
  { code: 'auto', name: 'Detect automatically' },
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Spanish' },
  { code: 'pt', name: 'Portuguese' },
  { code: 'fr', name: 'French' },
  { code: 'de', name: 'German' },
  { code: 'it', name: 'Italian' },
  { code: 'nl', name: 'Dutch' },
  { code: 'pl', name: 'Polish' },
  { code: 'sv', name: 'Swedish' },
  { code: 'tr', name: 'Turkish' },
  { code: 'ru', name: 'Russian' },
  { code: 'uk', name: 'Ukrainian' },
  { code: 'ar', name: 'Arabic' },
  { code: 'hi', name: 'Hindi' },
  { code: 'id', name: 'Indonesian' },
  { code: 'vi', name: 'Vietnamese' },
  { code: 'th', name: 'Thai' },
  { code: 'tl', name: 'Filipino' },
  { code: 'ja', name: 'Japanese' },
  { code: 'ko', name: 'Korean' },
  { code: 'zh', name: 'Chinese' },
];
