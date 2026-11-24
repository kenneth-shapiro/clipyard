/** Batch A: keyframes, colour & LUT, chroma key, masks, blurred backgrounds, export options, canvas shapes, file v3. */
import { describe, expect, it } from 'vitest';
import { audioGain, buildComposition, layerGeom, videoAlpha, wipeCut } from './composition';
import { createDoc, dimensionsFor, resolutionOf, resolutionOptions, sizeForShortSide } from './doc';
import { keyframeValue, scaleKeyframes, shiftKeyframes } from './keyframes';
import { curveParams, curveValue, keyParams, keyYuv, saturationMatrix, spillType, vignetteFactor, wbGains } from './look';
import * as ops from './ops';
import { parseProject, PROJECT_FILE_VERSION, serializeProject } from './projectFile';
import { buildRenderPlan, exportFrameCount, outputSettings, RENDER_PLAN_VERSION } from './renderPlan';
import { docWithAssets } from './testUtils';
import type { Clip, ProjectDoc } from './types';

const clipOf = (d: ProjectDoc, id: string): Clip => ops.getClip(d, id);

function oneClip(opts: Parameters<typeof docWithAssets>[1] = {}) {
  const { doc: d0, assets } = docWithAssets(1, { durationSec: 10, ...opts });
  const r = ops.addClip(d0, assets[0].id);
  return { doc: r.doc, id: r.clipId, asset: assets[0] };
}

describe('keyframe curves', () => {
  const track = [
    { t: 0, v: 1, ease: 'smooth' as const },
    { t: 30, v: 2, ease: 'linear' as const },
    { t: 60, v: 1.5, ease: 'linear' as const },
  ];
  it('hold before the first and after the last keyframe, ease or interpolate between', () => {
    expect(keyframeValue(track, -10)).toBe(1);
    expect(keyframeValue(track, 15)).toBe(1.5);
    expect(keyframeValue(track, 7.5)).toBeCloseTo(1.15625, 12);
    expect(keyframeValue(track, 45)).toBeCloseTo(1.75, 12);
    expect(keyframeValue(track, 600)).toBe(1.5);
  });
  it('shift and scale keep keyframes on the same content', () => {
    const kf = { x: track, y: [], scale: [], rotation: [], opacity: [], volume: [] };
    expect(shiftKeyframes(kf, -10).x.map((k) => k.t)).toEqual([-10, 20, 50]);
    expect(scaleKeyframes(kf, 0.5).x.map((k) => k.t)).toEqual([0, 15, 30]);
    // Keyframes landing on the same frame merge.
    expect(scaleKeyframes(kf, 0.01).x.map((k) => k.t)).toEqual([0, 1]);
  });
});

describe('keyframe editing', () => {
  it('adds, edits at the playhead, eases and removes keyframes', () => {
    const { doc: d0, id } = oneClip();
    let doc = ops.toggleKeyframe(d0, id, 'scale', 0);
    expect(clipOf(doc, id).keyframes.scale).toEqual([{ t: 0, v: 1, ease: 'linear' }]);
    // Once animated, changing the value at another frame adds a keyframe there; the fixed value is untouched.
    doc = ops.updateClip(doc, id, { transform: { scale: 1.5 } }, 60);
    expect(clipOf(doc, id).keyframes.scale.map((k) => [k.t, k.v])).toEqual([
      [0, 1],
      [60, 1.5],
    ]);
    expect(clipOf(doc, id).transform.scale).toBe(1);
    expect(ops.propValueAt(clipOf(doc, id), 'scale', 30)).toBeCloseTo(1.25, 9);
    // Un-animated properties still change their fixed value.
    doc = ops.updateClip(doc, id, { transform: { x: 0.3 } }, 60);
    expect(clipOf(doc, id).transform.x).toBe(0.3);
    expect(clipOf(doc, id).keyframes.x).toEqual([]);
    doc = ops.setKeyframeEase(doc, id, 'scale', 0, 'smooth');
    expect(clipOf(doc, id).keyframes.scale[0].ease).toBe('smooth');
    doc = ops.removeKeyframe(doc, id, 'scale', 0);
    doc = ops.removeKeyframe(doc, id, 'scale', 60);
    expect(clipOf(doc, id).keyframes.scale).toEqual([]);
    // The last removed keyframe leaves its value.
    expect(clipOf(doc, id).transform.scale).toBe(1.5);
    expect(() => ops.setKeyframe(doc, id, 'opacity', 400)).toThrow(/playhead/);
  });

  it('keyframes stay with the content through trims, splits, speed changes and freezes', () => {
    const { doc: d0, id } = oneClip();
    let doc = ops.setKeyframe(d0, id, 'x', 30, 0.2);
    doc = ops.setKeyframe(doc, id, 'x', 90, 0.8);
    // Trim the start by 20 frames: keyframes keep their place on the timeline.
    doc = ops.trimClipStart(doc, id, 20);
    expect(clipOf(doc, id).keyframes.x.map((k) => k.t)).toEqual([10, 70]);
    expect(ops.propValueAt(clipOf(doc, id), 'x', 0)).toBe(0.2);
    // Split at timeline 60: the right part's keyframes are relative to its own start.
    const { doc: split, rightId } = ops.splitClip(doc, id, 60);
    expect(clipOf(split, rightId).keyframes.x.map((k) => k.t)).toEqual([-30, 30]);
    expect(ops.propValueAt(clipOf(split, rightId), 'x', 0)).toBeCloseTo(ops.propValueAt(clipOf(split, id), 'x', 40), 9);
    // Double the speed: keyframes come twice as soon.
    const fast = ops.setSpeed(doc, id, 2);
    expect(clipOf(fast, id).keyframes.x.map((k) => k.t)).toEqual([5, 35]);
    // Freeze frame: holds the animated value of that frame, without keyframes.
    const fr = ops.freezeFrame(doc, id, 50, 30);
    const freeze = clipOf(fr.doc, fr.freezeId);
    expect(freeze.keyframes.x).toEqual([]);
    expect(freeze.transform.x).toBeCloseTo(0.2 + 0.6 * (20 / 60), 6);
  });

  it('volume keyframes travel with detached sound and back', () => {
    const { doc: d0, id } = oneClip();
    let doc = ops.setKeyframe(d0, id, 'volume', 0, 0.2);
    doc = ops.setKeyframe(doc, id, 'volume', 30, 1);
    const { doc: det, audioClipId } = ops.detachAudio(doc, id);
    expect(clipOf(det, audioClipId).keyframes.volume.map((k) => k.v)).toEqual([0.2, 1]);
    const moved = ops.setKeyframe(det, audioClipId, 'volume', 60, 0.5);
    const back = ops.reattachAudio(moved, audioClipId);
    expect(clipOf(back, id).keyframes.volume.map((k) => k.t)).toEqual([0, 30, 60]);
  });
});

describe('animated composition', () => {
  it('computes per-frame boxes the way the FFmpeg graph does', () => {
    const { doc: d0, id } = oneClip();
    let doc = ops.setKeyframe(d0, id, 'scale', 0, 0.5);
    doc = ops.setKeyframe(doc, id, 'scale', 60, 1.5);
    doc = ops.setKeyframe(doc, id, 'rotation', 0, 0);
    doc = ops.setKeyframe(doc, id, 'rotation', 60, 90);
    doc = ops.setKeyframe(doc, id, 'opacity', 0, 0);
    doc = ops.setKeyframe(doc, id, 'opacity', 30, 1);
    const comp = buildComposition(doc);
    const l = comp.video[0];
    expect(l.motion!.sMax).toBe(1.5);
    // 1920×1080 fitted to 1080 wide → 1080×608 at scale 1; 1.5× → 1620×912.
    expect(l.size).toEqual({ w: 1620, h: 912 });
    expect(l.motion!.maxBox).toEqual({ w: 1860, h: 1860 });
    const g0 = layerGeom(l, 0, 1080, 1920);
    const g60 = layerGeom(l, 60, 1080, 1920);
    expect(g0.boxW).toBe(620); // roundEven(1860 · 0.5 / 1.5)
    expect(g60.boxW).toBe(1860);
    expect(g0.x).toBe(540 - 310);
    expect(g60.rotation).toBe(90);
    expect(g0.w).toBeCloseTo((1620 * 620) / 1860, 9);
    expect(videoAlpha(l, 0)).toBe(0);
    expect(videoAlpha(l, 15)).toBeCloseTo(0.5, 9);
  });

  it('opacity-only animation keeps the placement static', () => {
    const { doc: d0, id } = oneClip();
    const doc = ops.setKeyframe(d0, id, 'opacity', 0, 0.5);
    const l = buildComposition(doc).video[0];
    expect(l.motion?.opacity).toHaveLength(1);
    expect(layerGeom(l, 10, 1080, 1920)).toMatchObject({ boxW: l.rect.w, x: l.rect.x, rx: 1 });
  });

  it('a wipe on an animated clip is measured in its processed box', () => {
    const { doc: d0, assets } = docWithAssets(2, { durationSec: 4 });
    const a = ops.addClip(d0, assets[0].id);
    const b = ops.addClip(a.doc, assets[1].id);
    let doc = ops.setTransition(b.doc, b.clipId, 10, { kind: 'wipe', direction: 'right' });
    doc = ops.setKeyframe(doc, b.clipId, 'scale', 0, 0.5);
    doc = ops.setKeyframe(doc, b.clipId, 'scale', 30, 1);
    const l = buildComposition(doc).video.find((v) => v.clipId === b.clipId)!;
    const f = l.startTicks + 5;
    const g = layerGeom(l, f, 1080, 1920);
    const cut = wipeCut(l, f, 1080, 1920, g)!;
    const p = 0.5 * 0.5 * (3 - 2 * 0.5);
    expect(cut.cut).toBe(2 * Math.floor(Math.min(g.procW, Math.max(0, (1080 * p - g.x) / g.rx)) / 2));
  });

  it('volume keyframes shape the gain with fades on top', () => {
    const { doc: d0, id } = oneClip();
    let doc = ops.setKeyframe(d0, id, 'volume', 0, 0);
    doc = ops.setKeyframe(doc, id, 'volume', 60, 2);
    doc = ops.updateClip(doc, id, { fadeOutTicks: 30 });
    const a = buildComposition(doc).audio[0];
    expect(a.volumeKeys).toHaveLength(2);
    expect(audioGain(a, 30)).toBeCloseTo(1, 9);
    expect(audioGain(a, 300 - 15)).toBeCloseTo(2 * 0.5, 9);
  });
});

describe('looks, key, mask and background', () => {
  it('colour maths matches the FFmpeg filters', () => {
    expect(wbGains({ ...ops.clipDefaults().color, temperature: 0.5 })).toEqual([1.1, 1, 0.9]);
    const m = saturationMatrix(0);
    expect(m.slice(0, 3)).toEqual([0.2126, 0.7152, 0.0722]);
    const c = curveParams({ ...ops.clipDefaults().color, contrast: 1 })!;
    expect(curveValue(c, 0.75)).toBe(1);
    expect(curveValue(c, 0.5)).toBe(0.5);
    expect(curveParams(ops.clipDefaults().color)).toBeNull();
    expect(vignetteFactor(1, 50, 50, 100, 100)).toBe(1);
    expect(vignetteFactor(1, 0, 0, 100, 100)).toBeCloseTo(Math.cos(1) ** 4, 9);
  });

  it('key colour, strength and spill map to chromakey/despill settings', () => {
    // Same numbers as `filtergraph::key_yuv` (asserted on the Rust side too).
    expect(keyYuv('#00b140')).toEqual([111, 105, 58]);
    expect(keyParams({ strength: 0.5, softness: 1 })).toEqual({ similarity: 0.21, blend: 0.25 });
    expect(spillType('#00b140')).toBe('green');
    expect(spillType('#1030e0')).toBe('blue');
    expect(spillType('#ff0000')).toBeNull();
  });

  it('effects, masks and blurred backgrounds reach the composition and the plan', () => {
    const { doc: d0, id } = oneClip();
    let doc = ops.updateClip(d0, id, {
      color: { saturation: 0.4, vignette: 0.5 },
      lut: { path: 'C:\\luts\\warm.cube', name: 'warm', intensity: 0.6 },
      chromaKey: {},
      mask: { shape: 'ellipse', feather: 0.2 },
      canvas: { kind: 'blur', blur: 2 },
    });
    const comp = buildComposition(doc);
    expect(comp.video).toHaveLength(2);
    const [fill, main] = comp.video;
    expect(fill.fillOf).toBe(id);
    expect(fill.rect.w).toBeGreaterThanOrEqual(1080);
    expect(fill.blurFill!.small).toEqual({ w: Math.round(fill.size.w / 16) * 2, h: 240 });
    expect(main.effects!.key!.spill).toBe('green');
    expect(main.effects!.saturation).toBeCloseTo(1.4, 9);
    expect(main.effects!.lut).toEqual({ path: 'C:\\luts\\warm.cube', intensity: 0.6 });
    const plan = buildRenderPlan(doc, comp, new Map(), outputSettings('C:\\o.mp4', 'standard'), new Map(), new Map([[id, { pngBase64: 'iVBORw0KGgo=' }]]));
    expect(plan.version).toBe(RENDER_PLAN_VERSION);
    expect(plan.video[1].effects!.mask).toEqual({ pngBase64: 'iVBORw0KGgo=' });
    expect(() => buildRenderPlan(doc, comp, new Map(), outputSettings('C:\\o.mp4', 'standard'))).toThrow(/mask/);
    doc = ops.updateClip(doc, id, { mask: null, chromaKey: null });
    expect(buildComposition(doc).video[1].effects!.mask).toBeNull();
  });

  it('looks and backgrounds apply to the whole track', () => {
    const { doc: d0, assets } = docWithAssets(3, { durationSec: 2 });
    let doc = d0;
    const ids: string[] = [];
    for (const a of assets) {
      const r = ops.addClip(doc, a.id);
      doc = r.doc;
      ids.push(r.clipId);
    }
    doc = ops.updateClip(doc, ids[0], { color: { contrast: 0.3 }, canvas: { kind: 'blur', blur: 1 } });
    const look = ops.applyLookToTrack(doc, ids[0]);
    expect(look.count).toBe(2);
    expect(clipOf(look.doc, ids[2]).color.contrast).toBe(0.3);
    expect(clipOf(ops.applyBackgroundToTrack(look.doc, ids[0]).doc, ids[1]).canvas.blur).toBe(1);
  });
});

describe('export options and canvas shapes', () => {
  it('sizes every canvas shape with even sides', () => {
    expect(dimensionsFor('4:5', '1080p')).toEqual({ width: 1080, height: 1350 });
    expect(dimensionsFor('21:9', '720p')).toEqual({ width: 1680, height: 720 });
    expect(sizeForShortSide('9:16', 2160)).toEqual({ width: 2160, height: 3840 });
    expect(sizeForShortSide('3:4', 1440)).toEqual({ width: 1440, height: 1920 });
  });

  it('offers a 2K (1440p) project canvas', () => {
    expect(dimensionsFor('16:9', '1440p')).toEqual({ width: 2560, height: 1440 });
    expect(dimensionsFor('9:16', '1440p')).toEqual({ width: 1440, height: 2560 });
    expect(resolutionOptions('16:9').map((o) => [o.label, o.title])).toEqual([
      ['720p', '1280×720'],
      ['1080p', '1920×1080'],
      ['2K', '2560×1440'],
    ]);
    const doc = createDoc({ name: '2K', aspect: '16:9', resolution: '1440p', fps: 30 });
    expect([doc.project.width, doc.project.height]).toEqual([2560, 1440]);
    expect(resolutionOf(doc)).toBe('1440p');
    expect(resolutionOf(createDoc({ name: 'HD', aspect: '1:1', resolution: '1080p', fps: 30 }))).toBe('1080p');
    expect(resolutionOf(createDoc({ name: 'SD', aspect: '21:9', resolution: '720p', fps: 30 }))).toBe('720p');
  });

  it('builds at export resolution with text scaled to match', () => {
    const { doc: d0 } = oneClip();
    const t = ops.addText(d0, 0, 'Hi');
    const comp = buildComposition(t.doc, { width: 2160, height: 3840 });
    expect(comp.width).toBe(2160);
    expect(comp.overlays[0].spec.style.fontSize).toBe(Math.round(t.doc.textOverlays[0].style.fontSize * 2));
    expect(comp.video[0].size.w).toBe(2160);
  });

  it('range exports drop layers outside the range; audio-only drops the picture', () => {
    const { doc: d0, assets } = docWithAssets(2, { durationSec: 4 });
    const a = ops.addClip(d0, assets[0].id);
    const b = ops.addClip(a.doc, assets[1].id);
    const comp = buildComposition(b.doc);
    const ranged = buildRenderPlan(b.doc, comp, new Map(), outputSettings('C:\\o.mp4', 'draft', { range: { startTicks: 150, endTicks: 200 }, fps: 60 }));
    expect(ranged.video).toHaveLength(1);
    expect(exportFrameCount(ranged)).toBe(100);
    const sound = buildRenderPlan(b.doc, comp, new Map(), outputSettings('C:\\o.mp3', 'standard', { format: 'mp3' }));
    expect(sound.video).toHaveLength(0);
    expect(sound.audio).toHaveLength(2);
    expect(sound.output.fps).toBe(30);
  });
});

describe('project file v3', () => {
  it('round-trips every new setting and upgrades v2 files', () => {
    const { doc: d0, id } = oneClip();
    let doc = ops.setKeyframe(d0, id, 'x', 0, 0.3);
    doc = ops.setKeyframe(doc, id, 'x', 30, 0.7, 'smooth');
    doc = ops.updateClip(doc, id, { color: { exposure: 0.2 }, lut: { path: 'C:\\l.cube', name: 'l', intensity: 1 }, chromaKey: { color: '#00ff00' }, mask: { shape: 'mirror' }, canvas: { kind: 'color', color: '#112233' } });
    doc = ops.setCanvas(doc, '4:5', 1080, 1350);
    const text = serializeProject(doc, null);
    const back = parseProject(text).doc;
    expect(serializeProject(back, null).replace(/"savedAt": "[^"]+"/, '')).toBe(text.replace(/"savedAt": "[^"]+"/, ''));
    expect(PROJECT_FILE_VERSION).toBe(6);
    // A version-2 file (no batch A fields) opens with everything off.
    const v2 = JSON.parse(text);
    v2.version = 2;
    for (const c of v2.doc.clips) for (const k of ['keyframes', 'color', 'lut', 'chromaKey', 'mask', 'canvas', 'filter']) delete c[k];
    v2.doc.project.aspect = '9:16';
    v2.doc.project.height = 1920;
    const up = parseProject(JSON.stringify(v2)).doc.clips[0];
    expect(up.keyframes.x).toEqual([]);
    expect(up.mask).toBeNull();
    expect(up.color.exposure).toBe(0);
    // Damaged keyframes are rejected with a clear message.
    const bad = JSON.parse(text);
    bad.doc.clips[0].keyframes.x = [{ t: 30, v: 0.5, ease: 'linear' }, { t: 10, v: 0.5, ease: 'linear' }];
    expect(() => parseProject(JSON.stringify(bad))).toThrow(/keyframes must be in time order/);
  });
});
