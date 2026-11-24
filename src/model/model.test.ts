import { describe, expect, it } from 'vitest';
import { audioGain, buildComposition, cropRect, isFrozenAt, placeRect, sourceTimeSec, videoAlpha } from './composition';
import { commit, createHistory, mapAll, redo, undo } from './history';
import * as ops from './ops';
import { parseProject, relativePath, resolveRelative, serializeProject } from './projectFile';
import { buildRenderPlan, exportProblems, outputSettings } from './renderPlan';
import { parseSrt, writeSrt } from './srt';
import { docWithAssets, fakeAsset } from './testUtils';
import { formatTimecode, parseTimecode, ticksToSamples } from './ticks';
import { EditError } from './types';

const main = (doc: ReturnType<typeof docWithAssets>['doc']) => doc.tracks.find((t) => t.kind === 'video' && t.order === 0)!.id;

describe('ticks', () => {
  it('formats and parses timecodes at 30 fps', () => {
    expect(formatTimecode(0, 30)).toBe('00:00:00');
    expect(formatTimecode(95, 30)).toBe('00:03:05');
    expect(formatTimecode(30 * 3600 + 1, 30)).toBe('1:00:00:01');
    expect(parseTimecode('00:03:05', 30)).toBe(95);
    expect(parseTimecode('1:00:00:01', 30)).toBe(108001);
    expect(parseTimecode('2.5', 30)).toBe(75);
    expect(parseTimecode('1:02.5', 30)).toBe(1875);
    expect(parseTimecode('12', 30)).toBe(360);
    expect(parseTimecode('45f', 30)).toBe(45);
    expect(parseTimecode('00:00:30', 30)).toBeNull(); // 30 frames is not a valid FF at 30 fps
    expect(parseTimecode('abc', 30)).toBeNull();
    expect(parseTimecode('', 30)).toBeNull();
  });
  it('maps ticks to exact 48 kHz sample counts', () => {
    expect(ticksToSamples(1, 30)).toBe(1600);
    expect(ticksToSamples(1, 24)).toBe(2000);
    expect(ticksToSamples(1, 25)).toBe(1920);
    expect(ticksToSamples(1, 60)).toBe(800);
  });
});

describe('timeline edits', () => {
  it('appends clips back to back and tracks project duration (source vs project time)', () => {
    const { doc: d0, assets } = docWithAssets(2, { durationSec: 4 });
    const r1 = ops.addClip(d0, assets[0].id);
    const r2 = ops.addClip(r1.doc, assets[1].id);
    const [a, b] = ops.trackClips(r2.doc, main(r2.doc));
    expect(a.startTicks).toBe(0);
    expect(b.startTicks).toBe(120);
    expect(r2.doc.project.durationTicks).toBe(240);
    // Trimming the source shortens the project, not the asset.
    const trimmed = ops.trimClipEnd(r2.doc, a.id, 60);
    expect(ops.getClip(trimmed, a.id).outTicks).toBe(60);
    expect(trimmed.assets[0].durationTicks).toBe(120);
  });

  it('trims start by moving the in point and refuses to extend past the source', () => {
    const { doc: d0, assets } = docWithAssets(1, { durationSec: 4 });
    const { doc, clipId } = ops.addClip(d0, assets[0].id);
    const t1 = ops.trimClipStart(doc, clipId, 30);
    expect(ops.getClip(t1, clipId)).toMatchObject({ startTicks: 30, inTicks: 30, outTicks: 120 });
    // Cannot pull the start before source frame 0.
    const t2 = ops.trimClipStart(t1, clipId, 0);
    expect(ops.getClip(t2, clipId)).toMatchObject({ startTicks: 0, inTicks: 0 });
    // Cannot extend the end past the source duration.
    const t3 = ops.trimClipEnd(t2, clipId, 10_000);
    expect(ops.getClip(t3, clipId).outTicks).toBe(120);
  });

  it('splits at the playhead into two contiguous clips', () => {
    const { doc: d0, assets } = docWithAssets(1, { durationSec: 4 });
    const { doc, clipId } = ops.addClip(d0, assets[0].id);
    const { doc: s, rightId } = ops.splitClip(doc, clipId, 45);
    expect(ops.getClip(s, clipId)).toMatchObject({ startTicks: 0, inTicks: 0, outTicks: 45 });
    expect(ops.getClip(s, rightId)).toMatchObject({ startTicks: 45, inTicks: 45, outTicks: 120 });
    expect(s.project.durationTicks).toBe(120);
    expect(() => ops.splitClip(s, clipId, 0)).toThrow(EditError);
  });

  it('ripple deletes and removes gaps', () => {
    const { doc: d0, assets } = docWithAssets(3, { durationSec: 2 });
    let doc = d0;
    const ids: string[] = [];
    for (const a of assets) {
      const r = ops.addClip(doc, a.id);
      doc = r.doc;
      ids.push(r.clipId);
    }
    const rippled = ops.rippleDelete(doc, ids[1]);
    expect(ops.getClip(rippled, ids[2]).startTicks).toBe(60);
    const gapped = ops.deleteClips(doc, [ids[1]]);
    expect(ops.getClip(gapped, ids[2]).startTicks).toBe(120);
    const closed = ops.removeGaps(gapped);
    expect(ops.getClip(closed, ids[2]).startTicks).toBe(60);
  });

  it('moves clips without overlapping and snaps to the nearest free gap', () => {
    const { doc: d0, assets } = docWithAssets(2, { durationSec: 2 });
    const a = ops.addClip(d0, assets[0].id);
    const b = ops.addClip(a.doc, assets[1].id);
    // Try to drop clip B on top of A: it lands in the nearest legal spot.
    const moved = ops.moveClip(b.doc, b.clipId, 10);
    const clipB = ops.getClip(moved, b.clipId);
    expect(clipB.startTicks).toBe(60);
    const far = ops.moveClip(moved, b.clipId, 300);
    expect(ops.getClip(far, b.clipId).startTicks).toBe(300);
    expect(ops.layoutProblem(ops.trackClips(far, main(far)))).toBeNull();
  });

  it('reorders clips with the keyboard alternative', () => {
    const { doc: d0, assets } = docWithAssets(2, { durationSec: 2 });
    const a = ops.addClip(d0, assets[0].id);
    const b = ops.addClip(a.doc, assets[1].id);
    const reordered = ops.reorderClip(b.doc, b.clipId, -1);
    expect(ops.getClip(reordered, b.clipId).startTicks).toBe(0);
    expect(ops.getClip(reordered, a.clipId).startTicks).toBe(60);
    expect(() => ops.reorderClip(reordered, b.clipId, -1)).toThrow(EditError);
  });

  it('adds a crossfade across the cut without moving anything, and removes it again', () => {
    const { doc: d0, assets } = docWithAssets(2, { durationSec: 2 });
    const a = ops.addClip(d0, assets[0].id);
    const b = ops.addClip(a.doc, assets[1].id);
    const x = ops.setTransition(b.doc, b.clipId, 15);
    expect(ops.getClip(x, b.clipId).startTicks).toBe(60);
    expect(x.project.durationTicks).toBe(120);
    const comp = buildComposition(x);
    const la = comp.video.find((l) => l.clipId === a.clipId)!;
    const lb = comp.video.find((l) => l.clipId === b.clipId)!;
    expect(lb.transIn).toEqual({ kind: 'crossfade', direction: 'left', durationTicks: 15 });
    // 7 frames before the cut, 8 after. Both clips use their whole media, so each repeats its edge
    // frame past the cut ("duplicate frames").
    expect([la.startTicks, la.endTicks, la.holdInTicks, la.holdOutTicks]).toEqual([0, 68, 0, 8]);
    expect([lb.startTicks, lb.endTicks, lb.holdInTicks, lb.holdOutTicks]).toEqual([53, 120, 7, 0]);
    expect(ops.transitionDuplicateFrames(x, b.clipId)).toEqual({ outgoing: 8, incoming: 7 });
    expect(lb.fadeInTicks).toBe(0);
    expect(videoAlpha(lb, 53)).toBe(0);
    expect(videoAlpha(lb, 68)).toBe(1);
    // Sound has nothing past the cut to play, so it crossfades inside the clips.
    const aa = comp.audio.find((l) => l.clipId === a.clipId)!;
    const ab = comp.audio.find((l) => l.clipId === b.clipId)!;
    expect([aa.endTicks, aa.fadeOutTicks]).toEqual([60, 7]);
    expect([ab.startTicks, ab.fadeInTicks]).toEqual([60, 8]);
    // Edges joined by a crossfade are locked.
    expect(() => ops.trimClipEnd(x, a.clipId, 50)).toThrow(EditError);
    const removed = ops.setTransition(x, b.clipId, 0);
    expect(ops.getClip(removed, b.clipId).startTicks).toBe(60);
    expect(removed.project.durationTicks).toBe(120);
    expect(buildComposition(removed).video.find((l) => l.clipId === b.clipId)).toMatchObject({ startTicks: 60, holdInTicks: 0 });
    // A gap prevents crossfading.
    const gapped = ops.moveClip(b.doc, b.clipId, 90);
    expect(() => ops.setTransition(gapped, b.clipId, 10)).toThrow(/touch/);
  });

  it('plays the footage past the cut when the clips have it', () => {
    const { doc: d0, assets } = docWithAssets(2, { durationSec: 2 });
    const a = ops.addClip(d0, assets[0].id);
    const b = ops.addClip(a.doc, assets[1].id);
    // A ends 10 frames before its media does; B starts 10 frames into its media.
    let doc = ops.setClipSource(b.doc, a.clipId, 0, 50);
    doc = ops.moveClip(doc, b.clipId, 50);
    doc = ops.setClipSource(doc, b.clipId, 10, 60);
    doc = ops.setTransition(doc, b.clipId, 10);
    expect(ops.transitionDuplicateFrames(doc, b.clipId)).toEqual({ outgoing: 0, incoming: 0 });
    const comp = buildComposition(doc);
    const la = comp.video.find((l) => l.clipId === a.clipId)!;
    const lb = comp.video.find((l) => l.clipId === b.clipId)!;
    expect([la.endTicks, la.holdOutTicks]).toEqual([55, 0]);
    expect([lb.startTicks, lb.holdInTicks]).toEqual([45, 0]);
    expect(lb.srcStartSec).toBeCloseTo(5 / 30, 9);
    // B's media frame 5 shows 5 frames before the cut; A's frame 54 shows 4 frames after it.
    expect(sourceTimeSec(lb, 45, 30)).toBeCloseTo(5 / 30, 9);
    expect(sourceTimeSec(la, 54, 30)).toBeCloseTo(54 / 30, 9);
    // The sound crossfades over the same 10 frames, from each clip's own footage.
    const aa = comp.audio.find((l) => l.clipId === a.clipId)!;
    const ab = comp.audio.find((l) => l.clipId === b.clipId)!;
    expect([aa.endTicks, aa.fadeOutTicks, ab.startTicks, ab.fadeInTicks]).toEqual([55, 10, 45, 10]);
    expect(ab.srcStartSec).toBeCloseTo(5 / 30, 9);
    // Repeated frames hold the edge frame (a quarter of a frame in), and the layer counts as a still there.
    const x = buildComposition(ops.setTransition(ops.setClipSource(doc, b.clipId, 2, 52), b.clipId, 10));
    const lx = x.video.find((l) => l.clipId === b.clipId)!;
    expect([lx.holdInTicks, lx.srcStartSec]).toEqual([3, 0]);
    expect([isFrozenAt(lx, 45), isFrozenAt(lx, 47), isFrozenAt(lx, 48)]).toEqual([true, true, false]);
    expect(sourceTimeSec(lx, 45, 30)).toBeCloseTo(0.25 / 30, 9);
    expect(sourceTimeSec(lx, 48, 30)).toBeCloseTo(0, 9);
    // At 2× a timeline frame spans two media frames: the repeated last frame is the one the last
    // played timeline frame shows (media frame 2 × 29), held a quarter of a frame in.
    const two = docWithAssets(2, { durationSec: 2 });
    const fa = ops.addClip(two.doc, two.assets[0].id);
    const fb = ops.addClip(fa.doc, two.assets[1].id);
    const fast = ops.setTransition(ops.setSpeed(fb.doc, fa.clipId, 2), fb.clipId, 10);
    const lf = buildComposition(fast).video.find((l) => l.clipId === fa.clipId)!;
    expect([lf.startTicks, lf.endTicks, lf.holdOutTicks]).toEqual([0, 35, 5]);
    expect(sourceTimeSec(lf, 34, 30)).toBeCloseTo((2 * 29 + 0.25) / 30, 9);
    expect(sourceTimeSec(lf, 29, 30)).toBeCloseTo((2 * 29) / 30, 9);
  });

  it('limits a transition so each half fits its clip', () => {
    const { doc: d0, assets } = docWithAssets(3, { durationSec: 2 });
    const a = ops.addClip(d0, assets[0].id);
    const b = ops.addClip(a.doc, assets[1].id);
    let doc = ops.trimClipEnd(b.doc, b.clipId, 70); // B is 10 frames long
    expect(ops.maxTransitionTicks(doc, b.clipId)).toBe(20);
    doc = ops.setTransition(doc, b.clipId, 20);
    const c = ops.addClip(doc, assets[2].id);
    // B's first 10 frames already belong to the transition into it: nothing is left for another.
    expect(ops.maxTransitionTicks(c.doc, c.clipId)).toBe(1);
    expect(() => ops.setTransition(c.doc, c.clipId, 4)).toThrow(/too short/);
    // Splitting inside either half of a transition is refused.
    expect(() => ops.splitClip(doc, a.clipId, 55)).toThrow(/inside a transition/);
    expect(() => ops.splitClip(doc, a.clipId, 45)).not.toThrow();
  });

  it('mutes and fades audio, and track mute removes audio layers', () => {
    const { doc: d0, assets } = docWithAssets(1, { durationSec: 4 });
    const { doc, clipId } = ops.addClip(d0, assets[0].id);
    const faded = ops.updateClip(doc, clipId, { fadeInTicks: 30, fadeOutTicks: 30, volume: 0.5 });
    const layer = buildComposition(faded).audio[0];
    expect(audioGain(layer, 0)).toBe(0);
    expect(audioGain(layer, 15)).toBeCloseTo(0.25);
    expect(audioGain(layer, 60)).toBeCloseTo(0.5);
    expect(audioGain(layer, 105)).toBeCloseTo(0.25);
    expect(() => ops.updateClip(doc, clipId, { fadeInTicks: 100, fadeOutTicks: 100 })).toThrow(EditError);
    const muted = ops.setTrackMuted(faded, main(faded), true);
    expect(buildComposition(muted).audio).toHaveLength(0);
    expect(buildComposition(muted).video).toHaveLength(1);
  });

  it('trims a long music bed to end with the picture', () => {
    const { doc: d0 } = docWithAssets(0);
    const video = fakeAsset(d0, { durationSec: 4 });
    const music = fakeAsset(d0, { kind: 'audio', durationSec: 20 });
    let doc = { ...d0, assets: [video, music] };
    doc = ops.addClip(doc, video.id).doc;
    const m = ops.addClip(doc, music.id);
    expect(m.doc.project.durationTicks).toBe(600);
    const trimmed = ops.endWithVideo(m.doc, m.clipId);
    expect(trimmed.project.durationTicks).toBe(120);
    expect(() => ops.endWithVideo(trimmed, m.clipId)).toThrow(EditError);
  });

  it('refuses audio on video tracks', () => {
    const { doc: d0 } = docWithAssets(0);
    const audio = fakeAsset(d0, { kind: 'audio', durationSec: 5 });
    const doc = { ...d0, assets: [audio] };
    expect(() => ops.addClip(doc, audio.id, { trackId: main(doc) })).toThrow(EditError);
    const r = ops.addClip(doc, audio.id);
    expect(r.doc.tracks.find((t) => t.id === ops.getClip(r.doc, r.clipId).trackId)!.kind).toBe('audio');
  });

  it('relinks only to media long enough for its clips', () => {
    const { doc: d0, assets } = docWithAssets(1, { durationSec: 4 });
    const { doc } = ops.addClip(d0, assets[0].id);
    const short = fakeAsset(doc, { durationSec: 2 });
    expect(() => ops.relinkAsset(doc, assets[0].id, short)).toThrow(/too short/);
    const ok = fakeAsset(doc, { durationSec: 6 });
    const relinked = ops.relinkAsset(doc, assets[0].id, { ...ok, name: undefined });
    expect(relinked.assets[0].localPath).toBe(ok.localPath);
    expect(relinked.assets[0].id).toBe(assets[0].id);
  });
});

describe('history', () => {
  it('undoes, redoes and coalesces rapid edits with the same key', () => {
    let h = createHistory(0);
    h = commit(h, 1, 'one', null, 1000);
    h = commit(h, 2, 'drag', 'k', 2000);
    h = commit(h, 3, 'drag', 'k', 2500);
    expect(h.past).toHaveLength(2);
    h = undo(h);
    expect(h.present).toBe(1);
    h = redo(h);
    expect(h.present).toBe(3);
    h = undo(undo(h));
    expect(h.present).toBe(0);
    h = commit(h, 9, 'new', null, 9000);
    expect(h.future).toHaveLength(0);
    const mapped = mapAll(h, (s) => s * 10);
    expect(mapped.present).toBe(90);
    expect(mapped.past[0].state).toBe(0);
  });
});

describe('composition geometry', () => {
  it('fits, crops and positions with even pixel sizes', () => {
    const crop = cropRect({ width: 1920, height: 1080 }, { left: 0.25, top: 0, right: 0.25, bottom: 0 });
    expect(crop).toEqual({ x: 480, y: 0, w: 960, h: 1080 });
    const rect = placeRect(crop, { x: 0.5, y: 0.5, scale: 1 }, 1080, 1920);
    expect(rect.w % 2).toBe(0);
    expect(rect.h % 2).toBe(0);
    expect(rect).toEqual({ x: 0, y: 352, w: 1080, h: 1216 });
    const odd = cropRect({ width: 853, height: 480 }, { left: 0, top: 0, right: 0, bottom: 0 });
    expect(odd.w).toBe(852);
  });

  it('fill scales a landscape clip to cover a vertical canvas', () => {
    const { doc: d0, assets } = docWithAssets(1, { width: 1920, height: 1080 });
    const { doc, clipId } = ops.addClip(d0, assets[0].id);
    const filled = ops.fitClip(doc, clipId, 'fill');
    const l = buildComposition(filled).video[0];
    expect(l.rect.h).toBeGreaterThanOrEqual(1920);
    expect(l.rect.w).toBeGreaterThanOrEqual(1080);
  });
});

describe('SRT captions', () => {
  it('parses cues, tolerates junk and strips markup', () => {
    const srt = '\uFEFF1\r\n00:00:01,000 --> 00:00:02,500\r\n<i>Hello</i> there\r\n\r\n2\r\n00:00:03,000 --> 00:00:02,000\r\nbackwards\r\n\r\nnot a cue\r\n\r\n3\r\n00:00:04.000 --> 00:00:05.000 X1:0\r\nLine one\r\nLine two\r\n';
    const { cues, warnings } = parseSrt(srt, 30);
    expect(cues).toEqual([
      { startTicks: 30, endTicks: 75, text: 'Hello there' },
      { startTicks: 120, endTicks: 150, text: 'Line one\nLine two' },
    ]);
    expect(warnings).toHaveLength(2);
  });
  it('round-trips through writeSrt', () => {
    const cues = [{ id: 'a', startTicks: 30, endTicks: 75, text: 'Hi' }];
    expect(parseSrt(writeSrt(cues, 30), 30).cues[0]).toEqual({ startTicks: 30, endTicks: 75, text: 'Hi' });
  });
});

describe('project file', () => {
  it('saves and reopens a project without loss, storing relative media paths', () => {
    const { doc: d0, assets } = docWithAssets(2, { durationSec: 3 });
    let doc = ops.addClip(d0, assets[0].id).doc;
    doc = ops.addClip(doc, assets[1].id).doc;
    doc = ops.addText(doc, 15, 'Title').doc;
    doc = ops.importCaptions(doc, [{ startTicks: 0, endTicks: 30, text: 'cap' }], 'replace');
    const text = serializeProject(doc, 'C:\\projects\\demo\\demo.clipyard');
    const { doc: back, warnings } = parseProject(text);
    expect(warnings).toEqual([]);
    expect(back.clips).toEqual(doc.clips);
    expect(back.textOverlays).toEqual(doc.textOverlays);
    expect(back.project.durationTicks).toBe(doc.project.durationTicks);
    expect(back.assets[0].relativePath).toBe(`../../media/${assets[0].localPath.split('\\').pop()}`);
    expect(text).not.toMatch(/base64/);
  });

  it('rejects damaged, foreign and future files with clear messages', () => {
    expect(() => parseProject('{nope')).toThrow(/not valid JSON/);
    expect(() => parseProject('{"format":"other"}')).toThrow(/not a Clipyard project/);
    expect(() => parseProject('{"format":"clipyard.project","version":99}')).toThrow(/newer version/);
    const { doc: d0, assets } = docWithAssets(1);
    const doc = ops.addClip(d0, assets[0].id).doc;
    const raw = JSON.parse(serializeProject(doc, null));
    raw.doc.clips[0].assetId = 'ast_missing';
    expect(() => parseProject(JSON.stringify(raw))).toThrow(/missing media/);
    raw.doc.clips[0].assetId = assets[0].id;
    raw.doc.clips[0].startTicks = 1.5;
    expect(() => parseProject(JSON.stringify(raw))).toThrow(/damaged/);
  });

  it('computes relative paths across folders and drives', () => {
    expect(relativePath('C:\\a\\b', 'C:\\a\\c\\x.mp4')).toBe('../c/x.mp4');
    expect(relativePath('C:\\a', 'D:\\x.mp4')).toBeNull();
    expect(resolveRelative('C:\\a\\b', '../c/x.mp4')).toBe('C:\\a\\c\\x.mp4');
  });
});

describe('render plan', () => {
  it('compiles the composition with original media paths and blocks offline media', () => {
    const { doc: d0, assets } = docWithAssets(1, { durationSec: 3 });
    const withProxy = { ...d0, assets: [{ ...assets[0], proxyPath: 'C:\\cache\\proxy.mp4' }] };
    let doc = ops.addClip(withProxy, assets[0].id).doc;
    const t = ops.addText(doc, 0, 'Hi');
    doc = t.doc;
    const comp = buildComposition(doc);
    const raster = new Map([[t.id, { box: { x: 10, y: 20, w: 100, h: 40 }, pngBase64: 'AAAA' }]]);
    const plan = buildRenderPlan(doc, comp, raster, outputSettings('C:\\out.mp4', 'standard'));
    expect(plan.video[0].path).toBe(assets[0].localPath);
    expect(plan.overlays[0]).toMatchObject({ x: 10, y: 20, w: 100, h: 40 });
    expect(plan.durationTicks).toBe(90);
    expect(exportProblems(doc, new Set([assets[0].id]))[0]).toMatch(/offline/);
    expect(exportProblems(doc, new Set())).toEqual([]);
  });
});
