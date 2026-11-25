/** Dropping media on the timeline: the main track lines clips up, other tracks take the drop point. */
import { describe, expect, it } from 'vitest';
import * as ops from './ops';
import { fakeAsset } from './testUtils';
import { createDoc } from './doc';
import type { Asset, ProjectDoc } from './types';

/** A 30 fps project with the given assets (seconds; audio when `a` is prefixed). */
function project(...specs: Array<number | string>): { doc: ProjectDoc; assets: Asset[] } {
  let doc = createDoc({ name: 'Drop', aspect: '16:9', resolution: '1080p', fps: 30 });
  const assets = specs.map((s) =>
    typeof s === 'number' ? fakeAsset(doc, { durationSec: s }) : fakeAsset(doc, { kind: 'audio', durationSec: Number(s.slice(1)) }),
  );
  doc = { ...doc, assets };
  return { doc, assets };
}

const track = (d: ProjectDoc, name: string) => d.tracks.find((t) => t.name === name)!.id;
const starts = (d: ProjectDoc, trackId: string) => ops.trackClips(d, trackId).map((c) => [c.assetId, c.startTicks]);

/** Main track: A [0,300) B [300,600); plus a 5 s clip to drop. */
function abOnMain() {
  const { doc, assets } = project(10, 10, 5, 'a8');
  const [a, b, c, music] = assets;
  const main = track(doc, 'Main');
  let d = ops.addClip(doc, a.id, { trackId: main }).doc;
  d = ops.addClip(d, b.id, { trackId: main }).doc;
  return { d, a, b, c, music, main };
}

describe('main track', () => {
  it('is the bottom video track', () => {
    const { d } = abOnMain();
    expect(ops.mainTrackId(d)).toBe(track(d, 'Main'));
  });

  it('a clip dropped after the last clip lines up with it instead of leaving a gap', () => {
    const { d, a, b, c, main } = abOnMain();
    const r = ops.dropAssets(d, [c.id], { trackId: main, atTicks: 2000 });
    expect(starts(r.doc, main)).toEqual([[a.id, 0], [b.id, 300], [c.id, 600]]);
  });

  it('dropped on the second half of a clip, it goes after that clip and the rest move along', () => {
    const { d, a, b, c, main } = abOnMain();
    const r = ops.dropAssets(d, [c.id], { trackId: main, atTicks: 200 });
    expect(starts(r.doc, main)).toEqual([[a.id, 0], [c.id, 300], [b.id, 450]]);
  });

  it('dropped on the first half of the first clip, it goes to the start', () => {
    const { d, a, b, c, main } = abOnMain();
    const r = ops.dropAssets(d, [c.id], { trackId: main, atTicks: 100 });
    expect(starts(r.doc, main)).toEqual([[c.id, 0], [a.id, 150], [b.id, 450]]);
  });

  it('an empty main track starts at 0 wherever the drop is', () => {
    const { doc, assets } = project(4);
    const main = track(doc, 'Main');
    const r = ops.dropAssets(doc, [assets[0].id], { trackId: main, atTicks: 900 });
    expect(starts(r.doc, main)).toEqual([[assets[0].id, 0]]);
  });

  it('fills a gap that is long enough without moving the clip after it', () => {
    const { d, a, b, c, main } = abOnMain();
    const spaced = ops.moveClip(d, ops.trackClips(d, main)[1].id, 900);
    const r = ops.dropAssets(spaced, [c.id], { trackId: main, atTicks: 700 });
    expect(starts(r.doc, main)).toEqual([[a.id, 0], [c.id, 300], [b.id, 900]]);
  });

  it('a transition between the two clips it goes between is removed; later ones stay', () => {
    const { doc, assets } = project(10, 10, 10, 5);
    const [a, b, e, c] = assets;
    const main = track(doc, 'Main');
    let d = ops.addClip(doc, a.id, { trackId: main }).doc;
    d = ops.addClip(d, b.id, { trackId: main }).doc;
    d = ops.addClip(d, e.id, { trackId: main }).doc;
    const [, cb, ce] = ops.trackClips(d, main);
    d = ops.setTransition(d, cb.id, 20);
    d = ops.setTransition(d, ce.id, 20);
    const r = ops.dropAssets(d, [c.id], { trackId: main, atTicks: 200 });
    expect(ops.getClip(r.doc, cb.id).transitionIn).toBeNull();
    expect(ops.getClip(r.doc, ce.id).transitionIn?.durationTicks).toBe(20);
    expect(starts(r.doc, main)).toEqual([[a.id, 0], [c.id, 300], [b.id, 450], [e.id, 750]]);
  });

  it('several files land one after another in the order dropped', () => {
    const { doc, assets } = project(10, 10, 4, 6);
    const [a, b, x, y] = assets;
    const main = track(doc, 'Main');
    let d = ops.addClip(doc, a.id, { trackId: main }).doc;
    d = ops.addClip(d, b.id, { trackId: main }).doc;
    const r = ops.dropAssets(d, [x.id, y.id], { trackId: main, atTicks: 250 });
    expect(starts(r.doc, main)).toEqual([[a.id, 0], [x.id, 300], [y.id, 420], [b.id, 600]]);
    expect(r.clipIds).toHaveLength(2);
  });
});

describe('other tracks', () => {
  it('a clip dropped on the overlay track starts at the drop point, and main does not move', () => {
    const { d, a, b, c, main } = abOnMain();
    const overlay = track(d, 'Overlay');
    const r = ops.dropAssets(d, [c.id], { trackId: overlay, atTicks: 450 });
    expect(starts(r.doc, overlay)).toEqual([[c.id, 450]]);
    expect(starts(r.doc, main)).toEqual([[a.id, 0], [b.id, 300]]);
  });

  it('audio dropped on the main track goes on the music track at the drop point', () => {
    const { d, music, main } = abOnMain();
    const r = ops.dropAssets(d, [music.id], { trackId: main, atTicks: 200 });
    expect(starts(r.doc, track(d, 'Music'))).toEqual([[music.id, 200]]);
    expect(ops.trackClips(r.doc, main)).toHaveLength(2);
  });

  it('video dropped on an audio track (or off the tracks) goes on the main track, lined up', () => {
    const { d, a, b, c, main } = abOnMain();
    const r = ops.dropAssets(d, [c.id], { trackId: track(d, 'Music'), atTicks: 5000 });
    expect(starts(r.doc, main)).toEqual([[a.id, 0], [b.id, 300], [c.id, 600]]);
    const off = ops.dropAssets(d, [c.id], { trackId: null, atTicks: 5000 });
    expect(starts(off.doc, main)).toEqual([[a.id, 0], [b.id, 300], [c.id, 600]]);
  });

  it('a video and a song dropped together: the video lines up on main, the song starts at the drop point', () => {
    const { d, c, music, main } = abOnMain();
    const r = ops.dropAssets(d, [c.id, music.id], { trackId: main, atTicks: 900 });
    expect(ops.trackClips(r.doc, main).at(-1)!.startTicks).toBe(600);
    expect(starts(r.doc, track(d, 'Music'))).toEqual([[music.id, 900]]);
  });
});
