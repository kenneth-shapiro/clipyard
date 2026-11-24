/**
 * Text styles (CapCut's Text › Basic): defaults, limits, letter case and the one-click preset
 * looks. Shared by text overlays and captions; drawn by the one text renderer (`textRaster.ts`).
 */
import type { TextAlign, TextBackground, TextCase, TextShadow, TextStroke, TextStyle } from './types';

export const TEXT_CASES: TextCase[] = ['none', 'upper', 'lower', 'title'];
export const TEXT_ALIGNS: TextAlign[] = ['left', 'center', 'right'];

/** Allowed ranges (inclusive). Percentages are of the font size. */
export const STYLE_LIMITS = {
  fontSize: [8, 400],
  opacity: [0, 1],
  letterSpacing: [-10, 100],
  lineSpacing: [-30, 150],
  strokeWidth: [1, 25],
  shadowBlur: [0, 50],
  shadowDistance: [0, 50],
  shadowAngle: [-180, 180],
  roundness: [0, 1],
  padding: [0, 100],
} as const satisfies Record<string, readonly [number, number]>;

export const DEFAULT_STROKE: TextStroke = { color: '#000000', width: 10 };
export const DEFAULT_SHADOW: TextShadow = { color: '#000000', opacity: 0.6, blur: 8, distance: 3, angle: 90 };
export const DEFAULT_BACKGROUND: TextBackground = { color: '#000000', opacity: 0.6, roundness: 0.25, padding: 30 };

export function defaultTextStyle(fontSize: number, over: Partial<TextStyle> = {}): TextStyle {
  return {
    font: '',
    fontSize: Math.round(fontSize),
    bold: true,
    italic: false,
    underline: false,
    textCase: 'none',
    color: '#ffffff',
    opacity: 1,
    letterSpacing: 0,
    lineSpacing: 0,
    align: 'center',
    stroke: null,
    shadow: { ...DEFAULT_SHADOW },
    background: null,
    ...over,
  };
}

const HEX = /^#[0-9a-fA-F]{6}$/;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const clampTo = (v: number, [lo, hi]: readonly [number, number]) => Math.min(hi, Math.max(lo, v));
/** Font family names: letters, digits, spaces and a few punctuation marks (they end up in a CSS font string). */
const FONT_NAME = /^[\p{L}\p{N} ._'&()-]{0,64}$/u;

/** Why a style can't be used, or null when it can. */
export function textStyleProblem(s: TextStyle): string | null {
  if (typeof s.font !== 'string' || !FONT_NAME.test(s.font)) return 'That font name is not allowed.';
  if (!finite(s.fontSize) || !finite(s.opacity) || !finite(s.letterSpacing) || !finite(s.lineSpacing)) return 'Text style values must be numbers.';
  if (!HEX.test(s.color)) return 'Colour must look like #RRGGBB.';
  if (!TEXT_CASES.includes(s.textCase)) return 'Unknown letter case.';
  if (!TEXT_ALIGNS.includes(s.align)) return 'Unknown alignment.';
  if (s.stroke && (!HEX.test(s.stroke.color) || !finite(s.stroke.width))) return 'Outline needs a #RRGGBB colour and a width.';
  if (s.shadow && (!HEX.test(s.shadow.color) || ![s.shadow.opacity, s.shadow.blur, s.shadow.distance, s.shadow.angle].every(finite))) return 'Shadow needs a #RRGGBB colour and numbers.';
  if (s.background && (!HEX.test(s.background.color) || ![s.background.opacity, s.background.roundness, s.background.padding].every(finite))) return 'Background needs a #RRGGBB colour and numbers.';
  return null;
}

/** The style with every number inside its range (call after `textStyleProblem` returns null). */
export function clampTextStyle(s: TextStyle): TextStyle {
  const L = STYLE_LIMITS;
  return {
    font: s.font.trim(),
    fontSize: Math.round(clampTo(s.fontSize, L.fontSize)),
    bold: !!s.bold,
    italic: !!s.italic,
    underline: !!s.underline,
    textCase: s.textCase,
    color: s.color.toLowerCase(),
    opacity: clampTo(s.opacity, L.opacity),
    letterSpacing: clampTo(s.letterSpacing, L.letterSpacing),
    lineSpacing: clampTo(s.lineSpacing, L.lineSpacing),
    align: s.align,
    stroke: s.stroke ? { color: s.stroke.color.toLowerCase(), width: clampTo(s.stroke.width, L.strokeWidth) } : null,
    shadow: s.shadow
      ? {
          color: s.shadow.color.toLowerCase(),
          opacity: clampTo(s.shadow.opacity, L.opacity),
          blur: clampTo(s.shadow.blur, L.shadowBlur),
          distance: clampTo(s.shadow.distance, L.shadowDistance),
          angle: clampTo(s.shadow.angle, L.shadowAngle),
        }
      : null,
    background: s.background
      ? {
          color: s.background.color.toLowerCase(),
          opacity: clampTo(s.background.opacity, L.opacity),
          roundness: clampTo(s.background.roundness, L.roundness),
          padding: clampTo(s.background.padding, L.padding),
        }
      : null,
  };
}

/** A caption's look: the shared caption style with the caption's own changes on top. */
export function mergeStyle(base: TextStyle, over: Partial<TextStyle> | null | undefined): TextStyle {
  return over ? { ...base, ...over } : base;
}

/** The text as drawn with a letter case applied. */
export function applyCase(text: string, c: TextCase): string {
  switch (c) {
    case 'upper':
      return text.toLocaleUpperCase();
    case 'lower':
      return text.toLocaleLowerCase();
    case 'title':
      return text.toLocaleLowerCase().replace(/(^|[\s"'([{¿¡-])(\p{L})/gu, (_m, pre: string, ch: string) => pre + ch.toLocaleUpperCase());
    default:
      return text;
  }
}

/** One of CapCut's preset looks: it changes colours and effects, never the font or size. */
export interface TextPreset {
  id: string;
  name: string;
  look: Pick<TextStyle, 'color' | 'stroke' | 'shadow' | 'background'>;
}

const SOFT: TextShadow = { ...DEFAULT_SHADOW };
const HARD = (color: string): TextShadow => ({ color, opacity: 1, blur: 0, distance: 6, angle: 45 });

export const TEXT_PRESETS: TextPreset[] = [
  { id: 'white', name: 'White', look: { color: '#ffffff', stroke: null, shadow: SOFT, background: null } },
  { id: 'white-outline', name: 'White, black outline', look: { color: '#ffffff', stroke: { color: '#000000', width: 12 }, shadow: null, background: null } },
  { id: 'yellow-outline', name: 'Yellow, black outline', look: { color: '#ffd400', stroke: { color: '#000000', width: 12 }, shadow: null, background: null } },
  { id: 'black-outline', name: 'Black, white outline', look: { color: '#111111', stroke: { color: '#ffffff', width: 12 }, shadow: null, background: null } },
  { id: 'dark-box', name: 'White on a dark box', look: { color: '#ffffff', stroke: null, shadow: null, background: { color: '#000000', opacity: 0.7, roundness: 0.25, padding: 30 } } },
  { id: 'white-box', name: 'Black on a white box', look: { color: '#111111', stroke: null, shadow: null, background: { color: '#ffffff', opacity: 1, roundness: 0.25, padding: 30 } } },
  { id: 'yellow-box', name: 'Black on yellow', look: { color: '#111111', stroke: null, shadow: null, background: { color: '#ffd400', opacity: 1, roundness: 0.15, padding: 30 } } },
  { id: 'red-pill', name: 'White on a red pill', look: { color: '#ffffff', stroke: null, shadow: null, background: { color: '#ff3b3b', opacity: 1, roundness: 1, padding: 40 } } },
  { id: 'comic', name: 'Comic', look: { color: '#ffd400', stroke: { color: '#000000', width: 14 }, shadow: HARD('#000000'), background: null } },
  { id: 'blue-pop', name: 'Blue pop', look: { color: '#ffffff', stroke: null, shadow: HARD('#2a6cff'), background: null } },
  { id: 'pink-outline', name: 'Pink, white outline', look: { color: '#ff4fa3', stroke: { color: '#ffffff', width: 12 }, shadow: null, background: null } },
  { id: 'neon', name: 'Neon glow', look: { color: '#c8fff1', stroke: null, shadow: { color: '#00ffb3', opacity: 1, blur: 30, distance: 0, angle: 90 }, background: null } },
];

export const textPreset = (id: string): TextPreset | undefined => TEXT_PRESETS.find((p) => p.id === id);

/** Does `s` look exactly like preset `p`? (Marks the selected tile.) */
export function matchesPreset(s: TextStyle, p: TextPreset): boolean {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  return s.color === p.look.color && same(s.stroke, p.look.stroke) && same(s.shadow, p.look.shadow) && same(s.background, p.look.background);
}
