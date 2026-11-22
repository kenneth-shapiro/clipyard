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

export function dimensionsFor(aspect: AspectPreset, res: ResolutionPreset): { width: number; height: number } {
  const short = res === '1080p' ? 1080 : 720;
  const long = res === '1080p' ? 1920 : 1280;
  switch (aspect) {
    case '9:16':
      return { width: short, height: long };
    case '16:9':
      return { width: long, height: short };
    case '1:1':
      return { width: short, height: short };
  }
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
  };
}
