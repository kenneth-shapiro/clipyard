/**
 * Caption style templates (the Captions panel's Templates): ready-made caption looks, most with the
 * word highlight built in, applied to every caption in one click. Clipyard's own designs.
 */
import { DEFAULT_SHADOW } from './textStyle';
import type { CaptionHighlight, TextShadow, TextStroke, TextStyle } from './types';

export type TemplateLook = Pick<TextStyle, 'color' | 'stroke' | 'shadow' | 'background' | 'bold' | 'textCase'>;

export interface CaptionTemplate {
  id: string;
  name: string;
  look: TemplateLook;
  highlight: CaptionHighlight | null;
}

const OUTLINE: TextStroke = { color: '#000000', width: 14 };
const SOFT: TextShadow = { ...DEFAULT_SHADOW };
const HARD: TextShadow = { color: '#000000', opacity: 1, blur: 0, distance: 6, angle: 45 };
const bold = (look: Omit<TemplateLook, 'bold'>): TemplateLook => ({ bold: true, ...look });

export const CAPTION_TEMPLATES: CaptionTemplate[] = [
  { id: 'classic', name: 'Classic', look: bold({ color: '#ffffff', stroke: OUTLINE, shadow: null, background: null, textCase: 'none' }), highlight: null },
  { id: 'yellow-word', name: 'Yellow word', look: bold({ color: '#ffffff', stroke: OUTLINE, shadow: null, background: null, textCase: 'upper' }), highlight: { mode: 'color', color: '#ffd400' } },
  { id: 'green-word', name: 'Green word', look: bold({ color: '#ffffff', stroke: OUTLINE, shadow: null, background: null, textCase: 'upper' }), highlight: { mode: 'color', color: '#3dff6e' } },
  { id: 'blue-word', name: 'Blue word', look: bold({ color: '#ffffff', stroke: OUTLINE, shadow: null, background: null, textCase: 'none' }), highlight: { mode: 'color', color: '#39a0ff' } },
  { id: 'purple-box', name: 'Purple box', look: bold({ color: '#ffffff', stroke: null, shadow: SOFT, background: null, textCase: 'upper' }), highlight: { mode: 'box', color: '#7c4dff' } },
  { id: 'red-box', name: 'Red box', look: bold({ color: '#ffffff', stroke: null, shadow: SOFT, background: null, textCase: 'upper' }), highlight: { mode: 'box', color: '#ff3b3b' } },
  {
    id: 'boxed',
    name: 'Boxed',
    look: bold({ color: '#ffffff', stroke: null, shadow: null, background: { color: '#000000', opacity: 0.7, roundness: 0.25, padding: 30 }, textCase: 'none' }),
    highlight: null,
  },
  {
    id: 'boxed-yellow',
    name: 'Boxed, yellow word',
    look: bold({ color: '#ffffff', stroke: null, shadow: null, background: { color: '#000000', opacity: 0.7, roundness: 0.25, padding: 30 }, textCase: 'none' }),
    highlight: { mode: 'color', color: '#ffd400' },
  },
  {
    id: 'white-card',
    name: 'Black on white',
    look: bold({ color: '#111111', stroke: null, shadow: null, background: { color: '#ffffff', opacity: 1, roundness: 0.25, padding: 30 }, textCase: 'none' }),
    highlight: { mode: 'box', color: '#ffd400' },
  },
  { id: 'comic', name: 'Comic', look: bold({ color: '#ffd400', stroke: { color: '#000000', width: 16 }, shadow: HARD, background: null, textCase: 'upper' }), highlight: { mode: 'color', color: '#ffffff' } },
  {
    id: 'glow',
    name: 'Glow',
    look: bold({ color: '#c8fff1', stroke: null, shadow: { color: '#00ffb3', opacity: 1, blur: 30, distance: 0, angle: 90 }, background: null, textCase: 'none' }),
    highlight: { mode: 'color', color: '#ffffff' },
  },
  { id: 'clean', name: 'Clean', look: { bold: false, color: '#ffffff', stroke: null, shadow: SOFT, background: null, textCase: 'none' }, highlight: null },
];

export const captionTemplate = (id: string): CaptionTemplate | undefined => CAPTION_TEMPLATES.find((t) => t.id === id);

/** Is the shared caption style exactly this template? (Marks the selected tile.) */
export function matchesTemplate(style: TextStyle, highlight: CaptionHighlight | null, t: CaptionTemplate): boolean {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  return (Object.keys(t.look) as Array<keyof TemplateLook>).every((k) => same(style[k], t.look[k])) && same(highlight, t.highlight);
}
