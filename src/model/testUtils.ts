import { createDoc, newId } from './doc';
import { durationSecToTicks } from './ticks';
import type { Asset, AssetKind, ProjectDoc } from './types';

export function fakeAsset(doc: ProjectDoc, opts: { kind?: AssetKind; durationSec?: number; width?: number; height?: number; name?: string; hasAudio?: boolean } = {}): Asset {
  const kind = opts.kind ?? 'video';
  const durationSec = kind === 'image' ? 0 : opts.durationSec ?? 10;
  const id = newId('ast');
  return {
    id,
    name: opts.name ?? `${kind}-${id}.mp4`,
    localPath: `C:\\media\\${id}.${kind === 'audio' ? 'm4a' : kind === 'image' ? 'png' : 'mp4'}`,
    relativePath: null,
    hash: `sha256p:${id}`,
    kind,
    durationSec,
    durationTicks: kind === 'image' ? 0 : durationSecToTicks(durationSec, doc.project.fps),
    width: kind === 'audio' ? 0 : opts.width ?? 1920,
    height: kind === 'audio' ? 0 : opts.height ?? 1080,
    codec: kind === 'audio' ? 'aac' : kind === 'image' ? 'png' : 'h264',
    audioCodec: kind === 'image' ? null : 'aac',
    hasVideo: kind !== 'audio',
    hasAudio: opts.hasAudio ?? kind !== 'image',
    sourceFps: kind === 'video' ? 30 : null,
    sizeBytes: 1000,
    proxyPath: null,
    thumbPath: null,
    stripPath: null,
    wavePath: null,
  };
}

export function docWithAssets(n: number, opts: Parameters<typeof fakeAsset>[1] = {}, fps = 30): { doc: ProjectDoc; assets: Asset[] } {
  let doc = createDoc({ name: 'Test', aspect: '9:16', resolution: '1080p', fps });
  const assets: Asset[] = [];
  for (let i = 0; i < n; i++) assets.push(fakeAsset(doc, opts));
  doc = { ...doc, assets };
  return { doc, assets };
}
