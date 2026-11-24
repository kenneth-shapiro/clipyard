/** Speed, reverse, freeze frames, detached audio, transitions, look, gain, copy/paste and file v2. */
import { describe, expect, it } from 'vitest';
import { audioGain, buildComposition, layerOffset, videoAlpha, wipeCut } from './composition';
import * as ops from './ops';
import { parseProject, serializeProject } from './projectFile';
import { buildRenderPlan, outputSettings, RENDER_PLAN_VERSION, reversedAssetsNeeded } from './renderPlan';
import { docWithAssets, fakeAsset } from './testUtils';
import type { Clip, ProjectDoc } from './types';

const clipOf = (d: ProjectDoc, id: string): Clip => ops.getClip(d, id);
const valid = (d: ProjectDoc) => {
  for (const t of d.tracks) expect(ops.layoutProblem(ops.trackClips(d, t.id))).toBeNull();
};
const musicTrack = (d: ProjectDoc) => d.tracks.find((t) => t.kind === 'audio')!.id;

describe('speed', () => {
  it('changes the timeline length, ripples later clips and keeps every edit frame-exact', () => {
    const { doc: d0, assets } = docWithAssets(2, { durationSec: 4 }); // 120 ticks each
    const a = ops.addClip(d0, assets[0].id);
    const b = ops.addClip(a.doc, assets[1].id);
    let doc = ops.setSpeed(b.doc, a.clipId, 2);
    expect(ops.clipDuration(clipOf(doc, a.clipId))).toBe(60);
    expect(clipOf(doc, b.clipId).startTicks).toBe(60);
    doc = ops.setSpeed(doc, a.clipId, 0.5);
    expect(ops.clipDuration(clipOf(doc, a.clipId))).toBe(240);
    expect(clipOf(doc, b.clipId).startTicks).toBe(240);
    // A speed where source points become fractional: splits and trims still add up exactly.
    doc = ops.setSpeed(doc, a.clipId, 0.3);
    expect(ops.clipDuration(clipOf(doc, a.clipId))).toBe(400);
    const { doc: split, rightId } = ops.splitClip(doc, a.clipId, 137);
    const left = clipOf(split, a.clipId);
    const right = clipOf(split, rightId);
    expect(ops.clipDuration(left)).toBe(137);
    expect(ops.clipDuration(right)).toBe(263);
    expect(right.startTicks).toBe(137);
    expect(left.outTicks).toBeCloseTo(41.1, 5);
    expect(right.inTicks).toBeCloseTo(41.1, 5);
    expect(ops.sourceAt(left, 10)).toBeCloseTo(3, 6);
    valid(split);
    const trimmed = ops.trimClipEnd(split, rightId, 137 + 200);
    expect(ops.clipDuration(clipOf(trimmed, rightId))).toBe(200);
    valid(trimmed);
    // Many edits in a row never drift off whole frames.
    let d = trimmed;
    for (let i = 0; i < 200; i++) d = ops.trimClipStart(d, rightId, 137 + (i % 2 ? 0 : 1));
    valid(d);
    expect(() => ops.setSpeed(doc, a.clipId, 50)).not.toThrow();
    expect(clipOf(ops.setSpeed(doc, a.clipId, 50), a.clipId).speed).toBe(ops.MAX_SPEED);
  });

  it('maps speed into the composition', () => {
    const { doc: d0, assets } = docWithAssets(1, { durationSec: 4 });
    const a = ops.addClip(d0, assets[0].id);
    const doc = ops.setSpeed(ops.setClipSource(a.doc, a.clipId, 30, 120), a.clipId, 1.5);
    const comp = buildComposition(doc);
    expect(comp.video[0].rate).toBe(1.5);
    expect(comp.video[0].srcStartSec).toBe(1);
    expect(comp.audio[0].rate).toBe(1.5);
    expect(comp.video[0].endTicks).toBe(60);
  });
});

describe('reverse', () => {
  it('plays the same range backwards: splits and trims work from the other end', () => {
    const { doc: d0, assets } = docWithAssets(1, { durationSec: 10 });
    const a = ops.addClip(d0, assets[0].id);
    let doc = ops.setClipSource(a.doc, a.clipId, 30, 150);
    doc = ops.setReversed(doc, a.clipId, true);
    expect(ops.clipDuration(clipOf(doc, a.clipId))).toBe(120);
    const comp = buildComposition(doc);
    expect(comp.video[0].reversed).toBe(true);
    // The reversed copy runs backwards over the whole file: original 5 s (tick 150) is copy time 5 s.
    expect(comp.video[0].srcStartSec).toBe(10 - 150 / 30);
    const { doc: split, rightId } = ops.splitClip(doc, a.clipId, 40);
    expect(clipOf(split, a.clipId)).toMatchObject({ inTicks: 110, outTicks: 150 });
    expect(clipOf(split, rightId)).toMatchObject({ inTicks: 30, outTicks: 110 });
    const trimmed = ops.trimClipStart(split, a.clipId, 10);
    expect(clipOf(trimmed, a.clipId)).toMatchObject({ startTicks: 10, inTicks: 110, outTicks: 140 });
    expect(() => ops.setReversed(doc, a.clipId, true)).not.toThrow();
    expect(reversedAssetsNeeded(comp)).toEqual([assets[0].id]);
  });
});

describe('freeze frames', () => {
  it('splits the clip, holds the playhead frame and pushes the rest later', () => {
    const { doc: d0, assets } = docWithAssets(1, { durationSec: 4 });
    const a = ops.addClip(d0, assets[0].id);
    const { doc, freezeId } = ops.freezeFrame(a.doc, a.clipId, 45, 90);
    const f = clipOf(doc, freezeId);
    expect(f).toMatchObject({ startTicks: 45, inTicks: 45, outTicks: 46, freezeTicks: 90 });
    const parts = ops.trackClips(doc, f.trackId);
    expect(parts.map((c) => [c.startTicks, ops.clipDuration(c)])).toEqual([
      [0, 45],
      [45, 90],
      [135, 75],
    ]);
    valid(doc);
    const comp = buildComposition(doc);
    const layer = comp.video.find((l) => l.clipId === freezeId)!;
    expect(layer.rate).toBe(0);
    expect(layer.srcStartSec).toBe(1.5);
    expect(comp.audio.find((l) => l.clipId === freezeId)).toBeUndefined();
    const s = ops.splitClip(doc, freezeId, 60);
    expect(ops.clipDuration(clipOf(s.doc, freezeId))).toBe(15);
    expect(ops.clipDuration(clipOf(s.doc, s.rightId))).toBe(75);
    expect(() => ops.setSpeed(doc, freezeId, 2)).toThrow(/freeze frame/);
    expect(ops.clipDuration(clipOf(ops.trimClipEnd(doc, freezeId, 45 + 30), freezeId))).toBe(30);
  });
});

describe('detached audio', () => {
  it('moves the sound to an audio track and back', () => {
    const { doc: d0, assets } = docWithAssets(1, { durationSec: 4 });
    const a = ops.addClip(d0, assets[0].id);
    let doc = ops.updateClip(a.doc, a.clipId, { volume: 0.5 });
    const r = ops.detachAudio(doc, a.clipId);
    doc = r.doc;
    const audio = clipOf(doc, r.audioClipId);
    expect(audio).toMatchObject({ audioOnly: true, detachedFrom: a.clipId, trackId: musicTrack(doc), startTicks: 0, volume: 0.5 });
    expect(clipOf(doc, a.clipId).audioDetached).toBe(true);
    let comp = buildComposition(doc);
    expect(comp.audio.map((l) => l.clipId)).toEqual([r.audioClipId]);
    expect(() => ops.detachAudio(doc, a.clipId)).toThrow(/already detached/);
    // The detached sound moves on its own.
    doc = ops.moveClip(doc, r.audioClipId, 30);
    doc = ops.updateClip(doc, r.audioClipId, { volume: 2 });
    comp = buildComposition(doc);
    expect(comp.audio[0]).toMatchObject({ startTicks: 30, volume: 2 });
    // Re-attaching from the audio clip removes it and restores (and carries over) the sound settings.
    const back = ops.reattachAudio(doc, r.audioClipId);
    expect(back.clips.some((c) => c.id === r.audioClipId)).toBe(false);
    expect(clipOf(back, a.clipId)).toMatchObject({ audioDetached: false, volume: 2 });
    // Deleting the video leaves independent audio behind.
    const orphan = ops.deleteClips(doc, [a.clipId]);
    expect(clipOf(orphan, r.audioClipId).detachedFrom).toBeNull();
    expect(() => ops.reattachAudio(orphan, r.audioClipId)).toThrow(/deleted/);
  });

  it('uses a new audio track when the existing ones are busy, and refuses media without sound', () => {
    const { doc: d0, assets } = docWithAssets(1, { durationSec: 4 });
    const music = fakeAsset(d0, { kind: 'audio', durationSec: 10 });
    const image = fakeAsset(d0, { kind: 'image' });
    let doc: ProjectDoc = { ...d0, assets: [...d0.assets, music, image] };
    doc = ops.addClip(doc, music.id).doc;
    const v = ops.addClip(doc, assets[0].id);
    const r = ops.detachAudio(v.doc, v.clipId);
    const track = r.doc.tracks.find((t) => t.id === clipOf(r.doc, r.audioClipId).trackId)!;
    expect(track.name).toBe('Audio 2');
    const img = ops.addClip(r.doc, image.id, { trackId: r.doc.tracks.find((t) => t.name === 'Overlay')!.id });
    expect(() => ops.detachAudio(img.doc, img.clipId)).toThrow(/no sound/);
  });
});

describe('transitions', () => {
  const twoClips = () => {
    const { doc: d0, assets } = docWithAssets(3, { durationSec: 2 }); // 60 ticks each
    const a = ops.addClip(d0, assets[0].id);
    const b = ops.addClip(a.doc, assets[1].id);
    const c = ops.addClip(b.doc, assets[2].id);
    return { doc: c.doc, a: a.clipId, b: b.clipId, c: c.clipId };
  };

  it('dip to black hides the outgoing clip at the midpoint behind a colour layer', () => {
    const { doc: d0, a, b } = twoClips();
    const doc = ops.setTransition(d0, b, 10, { kind: 'dipBlack' });
    // Nothing moves: the dip is centred on the cut at frame 60.
    expect(clipOf(doc, b).startTicks).toBe(60);
    const comp = buildComposition(doc);
    const la = comp.video.find((l) => l.clipId === a)!;
    const lb = comp.video.find((l) => l.clipId === b)!;
    const solid = comp.video.find((l) => l.kind === 'solid')!;
    expect(solid).toMatchObject({ startTicks: 55, endTicks: 65, color: '#000000' });
    expect(comp.video.indexOf(solid)).toBe(comp.video.indexOf(lb) + 1);
    expect([videoAlpha(lb, 55), videoAlpha(lb, 59), videoAlpha(lb, 60)]).toEqual([0, 0, 1]);
    expect([videoAlpha(la, 59), videoAlpha(la, 60)]).toEqual([1, 0]);
    expect(videoAlpha(solid, 55)).toBe(0);
    expect(videoAlpha(solid, 60)).toBe(1);
    expect(videoAlpha(solid, 64)).toBeCloseTo(0.2, 9);
    expect(() => ops.setTransition(d0, b, 1, { kind: 'dipWhite' })).toThrow(/2 frames/);
  });

  it('slide, push and wipe move or reveal with the same eased progress', () => {
    const { doc: d0, a, b } = twoClips();
    const slide = buildComposition(ops.setTransition(d0, b, 10, { kind: 'slide', direction: 'left' }));
    const lb = slide.video.find((l) => l.clipId === b)!;
    // The 10-frame window runs from 55 to 65, centred on the cut at 60.
    expect(layerOffset(lb, 55, 1080, 1920).dx).toBe(1080);
    expect(layerOffset(lb, 60, 1080, 1920).dx).toBe(540);
    expect(layerOffset(lb, 65, 1080, 1920).dx).toBe(0);
    const push = buildComposition(ops.setTransition(d0, b, 10, { kind: 'push', direction: 'up' }));
    const pa = push.video.find((l) => l.clipId === a)!;
    expect(layerOffset(pa, 60, 1080, 1920).dy).toBe(-960);
    const wipe = buildComposition(ops.setTransition(d0, b, 10, { kind: 'wipe', direction: 'right' }));
    const wb = wipe.video.find((l) => l.clipId === b)!;
    expect(wipeCut(wb, 60, 1080, 1920)).toEqual({ axis: 'x', keep: 'start', cut: 540 });
    expect(wipeCut(wb, 65, 1080, 1920)!.cut).toBe(1080);
    // Changing the kind keeps the length; the direction is kept when switching kinds.
    const changed = ops.setTransition(ops.setTransition(d0, b, 10, { kind: 'slide', direction: 'down' }), b, 10, { kind: 'wipe' });
    expect(clipOf(changed, b).transitionIn).toEqual({ kind: 'wipe', durationTicks: 10, direction: 'down' });
  });

  it('applies one transition to every touching cut of a track', () => {
    const { doc: d0, b, c } = twoClips();
    const r = ops.applyTransitionToTrack(d0, clipOf(d0, b).trackId, 10, { kind: 'push', direction: 'left' });
    expect(r).toMatchObject({ applied: 2, skipped: 0 });
    expect(clipOf(r.doc, c).startTicks).toBe(120);
    valid(r.doc);
  });

  it('audio clips only crossfade', () => {
    const { doc: d0 } = docWithAssets(0);
    const m1 = fakeAsset(d0, { kind: 'audio', durationSec: 2 });
    const m2 = fakeAsset(d0, { kind: 'audio', durationSec: 2 });
    let doc: ProjectDoc = { ...d0, assets: [m1, m2] };
    doc = ops.addClip(doc, m1.id).doc;
    const second = ops.addClip(doc, m2.id);
    expect(() => ops.setTransition(second.doc, second.clipId, 10, { kind: 'slide' })).toThrow(/only crossfade/);
    expect(() => ops.setTransition(second.doc, second.clipId, 10)).not.toThrow();
  });
});

describe('look and sound', () => {
  it('opacity, rotation, mirroring and picture fades', () => {
    const { doc: d0, assets } = docWithAssets(1, { durationSec: 2 });
    const a = ops.addClip(d0, assets[0].id);
    const doc = ops.updateClip(a.doc, a.clipId, { opacity: 0.5, transform: { rotation: 270, flipH: true }, videoFadeInTicks: 10, videoFadeOutTicks: 10 });
    expect(clipOf(doc, a.clipId).transform).toMatchObject({ rotation: -90, flipH: true, flipV: false });
    const l = buildComposition(doc).video[0];
    expect(l.size).toEqual({ w: 1080, h: 608 });
    expect(l.rect).toEqual({ x: 236, y: 420, w: 608, h: 1080 });
    expect(videoAlpha(l, 5)).toBeCloseTo(0.25, 9);
    expect(videoAlpha(l, 30)).toBeCloseTo(0.5, 9);
    expect(videoAlpha(l, 55)).toBeCloseTo(0.25, 9);
    expect(() => ops.updateClip(doc, a.clipId, { videoFadeInTicks: 40, videoFadeOutTicks: 30 })).toThrow(/longer than the clip/);
  });

  it('allows up to +12 dB of gain', () => {
    const { doc: d0, assets } = docWithAssets(1, { durationSec: 2 });
    const a = ops.addClip(d0, assets[0].id);
    const doc = ops.updateClip(a.doc, a.clipId, { volume: 10, denoise: 2 });
    expect(clipOf(doc, a.clipId).volume).toBeCloseTo(ops.MAX_GAIN, 9);
    const la = buildComposition(doc).audio[0];
    expect(audioGain(la, 30)).toBeCloseTo(3.981, 3);
    expect(la.denoise).toBe(2);
  });
});

describe('copy and paste', () => {
  it('pastes at the playhead, on another track when the original is busy', () => {
    const { doc: d0, assets } = docWithAssets(1, { durationSec: 2 });
    const a = ops.addClip(d0, assets[0].id);
    const payload = ops.copyItems(a.doc, [a.clipId]);
    const p1 = ops.pasteItems(a.doc, payload, 30);
    const c1 = clipOf(p1.doc, p1.clipIds[0]);
    expect(c1.startTicks).toBe(30);
    expect(p1.doc.tracks.find((t) => t.id === c1.trackId)!.name).toBe('Overlay');
    const p2 = ops.pasteItems(a.doc, payload, 200);
    expect(clipOf(p2.doc, p2.clipIds[0])).toMatchObject({ startTicks: 200, trackId: clipOf(a.doc, a.clipId).trackId });
    expect(() => ops.pasteItems(a.doc, { ...payload, fps: 25 }, 0)).toThrow(/frame rate/);
  });

  it('keeps a detached pair linked, and gives a lone copy its sound back', () => {
    const { doc: d0, assets } = docWithAssets(1, { durationSec: 2 });
    const a = ops.addClip(d0, assets[0].id);
    const r = ops.detachAudio(a.doc, a.clipId);
    const pair = ops.pasteItems(r.doc, ops.copyItems(r.doc, [a.clipId, r.audioClipId]), 300);
    const [v, s] = pair.clipIds.map((id) => clipOf(pair.doc, id));
    expect(v.audioDetached).toBe(true);
    expect(s).toMatchObject({ audioOnly: true, detachedFrom: v.id, startTicks: 300 });
    const lone = ops.pasteItems(r.doc, ops.copyItems(r.doc, [a.clipId]), 300);
    expect(clipOf(lone.doc, lone.clipIds[0]).audioDetached).toBe(false);
  });

  it('pastes text too', () => {
    const { doc: d0 } = docWithAssets(0);
    const t = ops.addText(d0, 0, 'Hello');
    const p = ops.pasteItems(t.doc, ops.copyItems(t.doc, [], [t.id]), 100);
    expect(p.doc.textOverlays.find((x) => x.id === p.textIds[0])).toMatchObject({ text: 'Hello', startTicks: 100, endTicks: 190 });
  });
});

describe('project file v2', () => {
  it('upgrades version 1 files with defaults', () => {
    const { doc: d0, assets } = docWithAssets(2, { durationSec: 2 });
    const a = ops.addClip(d0, assets[0].id);
    const b = ops.addClip(a.doc, assets[1].id);
    const doc = ops.setTransition(b.doc, b.clipId, 10);
    const raw = JSON.parse(serializeProject(doc, null));
    raw.version = 1;
    for (const c of raw.doc.clips) {
      for (const k of ['speed', 'keepPitch', 'freezeTicks', 'reversed', 'opacity', 'videoFadeInTicks', 'videoFadeOutTicks', 'denoise', 'audioDetached', 'audioOnly', 'detachedFrom']) delete c[k];
      c.transform = { x: c.transform.x, y: c.transform.y, scale: c.transform.scale };
      if (c.transitionIn) {
        c.transitionIn = { kind: 'crossfade', durationTicks: c.transitionIn.durationTicks };
        // Back then a crossfade overlapped the clips: B started 10 frames before A ended.
        c.startTicks -= 10;
      }
    }
    for (const x of raw.doc.assets) delete x.wavePath;
    const { doc: back } = parseProject(JSON.stringify(raw));
    // The overlap becomes a cut at its middle (frame 55), both clips trimmed back to it.
    const at55 = (c: (typeof doc.clips)[number]) => (c.id === a.clipId ? { ...c, outTicks: 55 } : c.id === b.clipId ? { ...c, startTicks: 55, inTicks: 5 } : c);
    expect(back.clips).toEqual(doc.clips.map(at55));
    expect(back.assets.every((x) => x.wavePath === null)).toBe(true);
  });

  it('upgrades version 3 transitions without changing a single frame', () => {
    const { doc: d0, assets } = docWithAssets(3, { durationSec: 4 }); // 120 frames of media each
    let doc = d0;
    const ids: string[] = [];
    for (const asset of assets) {
      const r = ops.addClip(doc, asset.id);
      ids.push(r.clipId);
      doc = r.doc;
    }
    // Every clip keeps footage past its cut points; the middle one plays backwards at 2×.
    doc = ops.setClipSource(doc, ids[0], 0, 90);
    doc = ops.setClipSource(doc, ids[1], 20, 100);
    doc = ops.setClipSource(doc, ids[2], 20, 110);
    doc = ops.removeGaps(doc);
    doc = ops.setReversed(ops.setSpeed(doc, ids[1], 2), ids[1], true);
    doc = ops.setTransition(doc, ids[1], 12, { kind: 'push', direction: 'up' });
    doc = ops.setTransition(doc, ids[2], 9, { kind: 'dipWhite' });
    expect(ops.transitionDuplicateFrames(doc, ids[1])).toEqual({ outgoing: 0, incoming: 0 });
    expect(ops.transitionDuplicateFrames(doc, ids[2])).toEqual({ outgoing: 0, incoming: 0 });
    const now = buildComposition(doc);
    // The same edit in a version-3 file: each clip after a transition started `d` frames early,
    // overlapping its predecessor, with the overlapped footage part of both clips.
    const old = JSON.parse(serializeProject(doc, null));
    old.version = 3;
    const byId = (id: string) => old.doc.clips.find((c: { id: string }) => c.id === id);
    const extend = (id: string, end: 'start' | 'end', n: number) => {
      const c = byId(id);
      if ((end === 'start') !== c.reversed) c.inTicks -= n * c.speed;
      else c.outTicks += n * c.speed;
      if (end === 'start') c.startTicks -= n;
    };
    for (const [id, d] of [[ids[1], 12], [ids[2], 9]] as const) {
      extend(ids[ids.indexOf(id) - 1], 'end', d - Math.floor(d / 2));
      extend(id, 'start', Math.floor(d / 2));
    }
    expect(byId(ids[1]).startTicks).toBe(84);
    const { doc: back } = parseProject(JSON.stringify(old));
    expect(back.clips).toEqual(doc.clips);
    expect(buildComposition(back)).toEqual(now);
  });

  it('round-trips every new clip setting', () => {
    const { doc: d0, assets } = docWithAssets(2, { durationSec: 4 });
    const a = ops.addClip(d0, assets[0].id);
    const b = ops.addClip(a.doc, assets[1].id);
    let doc = ops.setSpeed(b.doc, a.clipId, 1.5);
    doc = ops.setReversed(doc, b.clipId, true);
    doc = ops.updateClip(doc, b.clipId, { opacity: 0.7, transform: { rotation: 15, flipV: true }, denoise: 3, volume: 2 });
    doc = ops.detachAudio(doc, a.clipId).doc;
    doc = ops.setTransition(doc, b.clipId, 8, { kind: 'wipe', direction: 'up' });
    doc = ops.freezeFrame(doc, b.clipId, ops.clipEnd(clipOf(doc, b.clipId)) - 10, 20).doc;
    const { doc: back, warnings } = parseProject(serializeProject(doc, 'C:\\p\\x.clipyard'));
    expect(warnings).toEqual([]);
    expect(back.clips).toEqual(doc.clips);
    // Same key order too, so a reloaded project serialises byte-for-byte like the original.
    expect(JSON.stringify(back.clips)).toBe(JSON.stringify(doc.clips));
  });
});

describe('render plan v2', () => {
  it('carries speed, look and transitions, and uses the reversed copy for reversed clips', () => {
    const { doc: d0, assets } = docWithAssets(2, { durationSec: 4 });
    const a = ops.addClip(d0, assets[0].id);
    const b = ops.addClip(a.doc, assets[1].id);
    let doc = ops.setReversed(ops.setSpeed(b.doc, a.clipId, 2), a.clipId, true);
    doc = ops.setTransition(doc, b.clipId, 10, { kind: 'dipWhite' });
    const comp = buildComposition(doc);
    const out = outputSettings('C:\\out.mp4', 'draft');
    expect(() => buildRenderPlan(doc, comp, new Map(), out)).toThrow(/reversed copy/);
    const plan = buildRenderPlan(doc, comp, new Map(), out, new Map([[assets[0].id, 'C:\\cache\\rev.mp4']]));
    expect(plan.version).toBe(RENDER_PLAN_VERSION);
    expect(plan.video[0]).toMatchObject({ path: 'C:\\cache\\rev.mp4', rate: 2, srcStartSec: 0, transOut: { kind: 'dipWhite', durationTicks: 10, direction: 'left' } });
    expect(plan.audio[0]).toMatchObject({ path: 'C:\\cache\\rev.mp4', rate: 2, keepPitch: true });
    const solid = plan.video.find((l) => l.kind === 'solid')!;
    expect(solid).toMatchObject({ path: '', color: '#ffffff', endTicks: solid.startTicks + 10 });
    expect(plan.video.every((l) => l.rect.x % 2 === 0 && l.rect.y % 2 === 0)).toBe(true);
  });
});
