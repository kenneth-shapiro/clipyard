import type { AspectPreset, CaptionStyle, ProjectDoc, Track, TrackKind } from './types';

export type ResolutionPreset = '1080p' | '720p';

let counter = 0;
/** Short unique id with a readable prefix. Uses crypto randomness where available. */
export function newId(prefix: string): string {
  counter = (counter + 1) % 0xffff;
  const g = globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } };
  let rand = '';
  if (g.crypto?.getRandomValues) {
    const bytes = g.crypto.getRandomValues(new Uint8Array(6));
    rand = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  } else {
    rand = Math.random().toString(16).slice(2, 14).padEnd(12, '0');
  }
  return `${prefix}_${rand}${counter.toString(16).padStart(4, '0')}`;
}

/** Width : height of each canvas shape. */
export const ASPECT_RATIOS: Record<AspectPreset, [number, number]> = {
  '9:16': [9, 16],
  '16:9': [16, 9],
  '1:1': [1, 1],
  '4:5': [4, 5],
  '4:3': [4, 3],
  '3:4': [3, 4],
  '21:9': [21, 9],
  '2:1': [2, 1],
};

/** Canvas shapes in the order the pickers show them, with what each is usually for. */
export const ASPECTS: ReadonlyArray<{ value: AspectPreset; label: string; hint: string }> = [
  { value: '9:16', label: '9:16', hint: 'TikTok, Reels, Shorts' },
  { value: '16:9', label: '16:9', hint: 'YouTube, widescreen' },
  { value: '1:1', label: '1:1', hint: 'Square posts' },
  { value: '4:5', label: '4:5', hint: 'Instagram feed' },
  { value: '3:4', label: '3:4', hint: 'Portrait' },
  { value: '4:3', label: '4:3', hint: 'Classic TV' },
  { value: '21:9', label: '21:9', hint: 'Cinematic' },
  { value: '2:1', label: '2:1', hint: 'Wide banner' },
];

const even = (v: number) => 2 * Math.round(v / 2);

/** Canvas size for a shape whose short side is `short` pixels (both sides even). */
export function sizeForShortSide(aspect: AspectPreset, short: number): { width: number; height: number } {
  const [a, b] = ASPECT_RATIOS[aspect];
  return a <= b ? { width: short, height: even((short * b) / a) } : { width: even((short * a) / b), height: short };
}

export function dimensionsFor(aspect: AspectPreset, res: ResolutionPreset): { width: number; height: number } {
  return sizeForShortSide(aspect, res === '1080p' ? 1080 : 720);
}

export function resolutionOf(doc: ProjectDoc): ResolutionPreset {
  return Math.min(doc.project.width, doc.project.height) >= 1080 ? '1080p' : '720p';
}

export function defaultCaptionStyle(height: number): CaptionStyle {
  return {
    enabled: true,
    fontSize: Math.round(height * 0.035),
    color: '#ffffff',
    boxColor: '#000000',
    boxOpacity: 0.55,
    bottomMargin: 0.12,
  };
}

export function makeTrack(projectId: string, kind: TrackKind, order: number, name: string): Track {
  return { id: newId('trk'), projectId, kind, order, muted: false, name };
}

export interface NewProjectOptions {
  name: string;
  aspect: AspectPreset;
  resolution: ResolutionPreset;
  fps: number;
  isSample?: boolean;
}

export function createDoc(opts: NewProjectOptions): ProjectDoc {
  const id = newId('prj');
  const { width, height } = dimensionsFor(opts.aspect, opts.resolution);
  return {
    project: {
      id,
      name: opts.name.trim() || 'Untitled project',
      width,
      height,
      fps: opts.fps,
      durationTicks: 0,
      aspect: opts.aspect,
      background: '#101114',
      createdAt: new Date().toISOString(),
      isSample: opts.isSample ?? false,
    },
    assets: [],
    tracks: [
      makeTrack(id, 'video', 0, 'Main'),
      makeTrack(id, 'video', 1, 'Overlay'),
      makeTrack(id, 'audio', 0, 'Music'),
    ],
    clips: [],
    textOverlays: [],
    captions: [],
    captionStyle: defaultCaptionStyle(height),
    adjustments: [],
  };
}
