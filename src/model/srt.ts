/** SubRip (.srt) parsing and writing. Cue text is treated as plain, untrusted text. */
import { formatTimecode } from './ticks';
import type { CaptionCue, Ticks } from './types';

export const MAX_SRT_BYTES = 5 * 1024 * 1024;
export const MAX_CUE_TEXT = 500;

export interface ParsedCue {
  startTicks: Ticks;
  endTicks: Ticks;
  text: string;
}

export interface SrtParseResult {
  cues: ParsedCue[];
  /** Human-readable notes about skipped blocks. */
  warnings: string[];
}

const TIME = /(\d{1,3}):(\d{1,2}):(\d{1,2})(?:[,.](\d{1,3}))?/;
const TIMING = new RegExp(`^\\s*${TIME.source}\\s*-->\\s*${TIME.source}`);

function toMs(h: string, m: string, s: string, frac: string | undefined): number {
  const ms = frac ? Number(frac.padEnd(3, '0')) : 0;
  return ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1000 + ms;
}

/** Strip simple markup tags (<i>, <b>, <font ...>, {\an8}) — the text is drawn, never interpreted. */
function cleanText(s: string): string {
  return s
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
}

export function parseSrt(input: string, fps: number): SrtParseResult {
  const warnings: string[] = [];
  const cues: ParsedCue[] = [];
  const text = input.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const blocks = text.split(/\n[ \t]*\n+/);
  blocks.forEach((raw, bi) => {
    const lines = raw.split('\n').filter((l, i, arr) => !(l.trim() === '' && (i === 0 || i === arr.length - 1)));
    if (!lines.length || lines.every((l) => !l.trim())) return;
    let i = 0;
    if (/^\s*\d+\s*$/.test(lines[0]) && lines.length > 1) i = 1;
    const m = TIMING.exec(lines[i] ?? '');
    if (!m) {
      warnings.push(`Block ${bi + 1}: missing or invalid timing line, skipped.`);
      return;
    }
    const startMs = toMs(m[1], m[2], m[3], m[4]);
    const endMs = toMs(m[5], m[6], m[7], m[8]);
    const body = cleanText(lines.slice(i + 1).join('\n'));
    if (!body) {
      warnings.push(`Block ${bi + 1}: empty caption text, skipped.`);
      return;
    }
    const startTicks = Math.round((startMs * fps) / 1000);
    let endTicks = Math.round((endMs * fps) / 1000);
    if (endMs <= startMs) {
      warnings.push(`Block ${bi + 1}: end time is not after start time, skipped.`);
      return;
    }
    if (endTicks <= startTicks) endTicks = startTicks + 1;
    let finalText = body;
    if (finalText.length > MAX_CUE_TEXT) {
      finalText = finalText.slice(0, MAX_CUE_TEXT);
      warnings.push(`Block ${bi + 1}: text was longer than ${MAX_CUE_TEXT} characters and was shortened.`);
    }
    cues.push({ startTicks, endTicks, text: finalText });
  });
  cues.sort((a, b) => a.startTicks - b.startTicks);
  return { cues, warnings };
}

function srtTime(ticks: Ticks, fps: number): string {
  const totalMs = Math.round((ticks * 1000) / fps);
  const ms = totalMs % 1000;
  const totalS = Math.floor(totalMs / 1000);
  const s = totalS % 60;
  const m = Math.floor(totalS / 60) % 60;
  const h = Math.floor(totalS / 3600);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)},${p(ms, 3)}`;
}

/** The cues inside a timeline range (end exclusive), cut to it and timed from its start. */
/** What a caption needs for SubRip: its timing and wording. */
type SrtCue = Pick<CaptionCue, 'startTicks' | 'endTicks' | 'text'>;

export function cuesInRange<C extends SrtCue>(cues: C[], range: { startTicks: number; endTicks: number } | null): C[] {
  if (!range) return cues;
  return cues
    .filter((c) => c.endTicks > range.startTicks && c.startTicks < range.endTicks)
    .map((c) => ({ ...c, startTicks: Math.max(c.startTicks, range.startTicks) - range.startTicks, endTicks: Math.min(c.endTicks, range.endTicks) - range.startTicks }));
}

export function writeSrt(cues: SrtCue[], fps: number): string {
  return (
    [...cues]
      .sort((a, b) => a.startTicks - b.startTicks)
      .map((c, i) => `${i + 1}\n${srtTime(c.startTicks, fps)} --> ${srtTime(c.endTicks, fps)}\n${c.text}`)
      .join('\n\n') + '\n'
  );
}

export const describeCue = (c: SrtCue, fps: number) => `${formatTimecode(c.startTicks, fps)} → ${formatTimecode(c.endTicks, fps)}`;
