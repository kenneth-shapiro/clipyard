/** Preset clip animations (In / Out / Combo): presets, editing rules, merging into keyframes, files. */
import { describe, expect, it } from 'vitest';
import { ANIM_PRESETS, presetsFor } from './animations';
import { buildComposition, layerGeom, videoAlpha } from './composition';
import * as ops from './ops';
import { parseProject, serializeProject } from './projectFile';
import { buildRenderPlan, outputSettings } from './renderPlan';
import { docWithAssets, fakeAsset } from './testUtils';
import type { ProjectDoc } from './types';

/** A 10 s (300-frame) 1920×1080 clip on a 1080×1920 canvas: fitted full width, 608 high, centred. */
function oneClip() {
  const { doc: d0, assets } = docWithAssets(1, { durationSec: 10 });
  const r = ops.addClip(d0, assets[0].id);
  return { doc: r.doc, id: r.clipId };
}
const animOf = (d: ProjectDoc, id: string) => ops.getClip(d, id).anim;
const IDENTITY = { dx: 0, dy: 0, scale: 1, rotation: 0, opacity: 1 } as const;

describe('preset animations', () => {
  it('every In has an Out that plays it backwards; Ins end, and Outs start, on the clip itself', () => {
    const ins = presetsFor('in');
    const outs = presetsFor('out');
    expect(ins.length).toBeGreaterThanOrEqual(13);
    expect(outs.length).toBe(ins.length);
    expect(presetsFor('combo').length).toBe(10);
    expect(new Set(ANIM_PRESETS.map((p) => p.id)).size).toBe(ANIM_PRESETS.length);
    for (const p of ins) for (const [k, pts] of Object.entries(p.curve)) expect(pts.at(-1)![1], `${p.id} ${k}`).toBe(IDENTITY[k as keyof typeof IDENTITY]);
    for (const p of outs) for (const [k, pts] of Object.entries(p.curve)) expect(pts[0][1], `${p.id} ${k}`).toBe(IDENTITY[k as keyof typeof IDENTITY]);
  });

  it('follows CapCut’s rules: a combo replaces In and Out, In + Out fit the clip', () => {
    const { doc, id } = oneClip();
    let d = ops.setClipAnimation(doc, id, 'in', { kind: 'in-fade' });
    expect(animOf(d, id).in).toEqual({ kind: 'in-fade', durationTicks: 15 });
    d = ops.setClipAnimation(d, id, 'out', { kind: 'out-pop', durationTicks: 290 });
    expect(animOf(d, id).in!.durationTicks).toBe(10);
    // Another preset keeps the length.
    d = ops.setClipAnimation(d, id, 'in', { kind: 'in-zoom' });
    expect(animOf(d, id).in).toEqual({ kind: 'in-zoom', durationTicks: 10 });
    const combo = ops.setClipAnimation(d, id, 'combo', { kind: 'combo-zoom-in' });
    expect(animOf(combo, id)).toEqual({ in: null, out: null, combo: { kind: 'combo-zoom-in', durationTicks: 300 } });
    expect(animOf(ops.setClipAnimation(doc, id, 'combo', { kind: 'combo-sway' }), id).combo!.durationTicks).toBe(60);
    const back = ops.setClipAnimation(combo, id, 'in', { kind: 'in-fade' });
    expect(animOf(back, id)).toEqual({ in: { kind: 'in-fade', durationTicks: 15 }, out: null, combo: null });
    expect(animOf(ops.setClipAnimation(d, id, 'in', null), id).in).toBeNull();
    expect(() => ops.setClipAnimation(doc, id, 'in', { kind: 'out-fade' })).toThrow(/Unknown animation/);
    expect(() => ops.setClipAnimation(doc, id, 'in', { kind: 'in-fade', durationTicks: 0 })).toThrow(/at least one frame/);
    // Lengths stay within the clip.
    expect(animOf(ops.setClipAnimation(doc, id, 'in', { kind: 'in-fade', durationTicks: 999 }), id).in!.durationTicks).toBe(300);
    const m = fakeAsset(doc, { kind: 'audio', durationSec: 2 });
    const a = ops.addClip({ ...doc, assets: [...doc.assets, m] }, m.id);
    expect(() => ops.setClipAnimation(a.doc, a.clipId, 'in', { kind: 'in-fade' })).toThrow(/video and image/);
  });

  it('a fade in becomes opacity keyframes, merged with the clip’s own', () => {
    const { doc, id } = oneClip();
    let d = ops.setClipAnimation(doc, id, 'in', { kind: 'in-fade', durationTicks: 10 });
    const l = buildComposition(d).video[0];
    expect(l.motion?.opacity).toEqual([
      { t: 0, v: 0, ease: 'linear' },
      { t: 10, v: 1, ease: 'linear' },
    ]);
    expect([videoAlpha(l, 0), videoAlpha(l, 5), videoAlpha(l, 10)]).toEqual([0, 0.5, 1]);
    // The clip's own opacity curve multiplies with it.
    d = ops.setKeyframe(d, id, 'opacity', 0, 0.5);
    d = ops.setKeyframe(d, id, 'opacity', 20, 1);
    expect(buildComposition(d).video[0].motion?.opacity?.map((k) => [k.t, k.v])).toEqual([
      [0, 0],
      [10, 0.75],
      [20, 1],
    ]);
    // The document itself is untouched: the animation lives in the composition.
    expect(ops.getClip(d, id).keyframes.opacity).toHaveLength(2);
  });

  it('slides start fully off the canvas and end where the clip sits', () => {
    const { doc, id } = oneClip();
    const d = ops.setClipAnimation(ops.setClipAnimation(doc, id, 'in', { kind: 'in-slide-left', durationTicks: 15 }), id, 'out', { kind: 'out-slide-down', durationTicks: 15 });
    const l = buildComposition(d).video[0];
    const g0 = layerGeom(l, 0, 1080, 1920);
    expect(g0.x + g0.boxW).toBeLessThanOrEqual(0);
    expect(layerGeom(l, 15, 1080, 1920)).toMatchObject({ x: 0, y: 656 });
    expect(layerGeom(l, 284, 1080, 1920).y).toBeCloseTo(656, 6);
    // The last keyframe (the clip's end) is fully below the canvas.
    const last = l.motion!.y!.at(-1)!;
    expect(last.t).toBe(300);
    expect(last.v * 1920 - 608 / 2).toBeGreaterThanOrEqual(1920);
  });

  it('pop overshoots, and the content is processed at the largest size it reaches', () => {
    const { doc, id } = oneClip();
    const l = buildComposition(ops.setClipAnimation(doc, id, 'in', { kind: 'in-pop', durationTicks: 15 })).video[0];
    expect(l.motion!.scale!.map((k) => [k.t, k.v])).toEqual([
      [0, 0.05],
      [9, 1.12],
      [15, 1],
    ]);
    expect(l.motion!.sMax).toBe(1.12);
    expect(l.motion!.maxSize.w).toBe(1210);
  });

  it('every preset exports within the render plan’s limits', () => {
    const { doc, id } = oneClip();
    for (const p of ANIM_PRESETS) {
      const d = ops.setClipAnimation(doc, id, p.slot, { kind: p.id });
      const plan = buildRenderPlan(d, buildComposition(d), new Map(), outputSettings('C:\\o.mp4', 'draft'));
      const m = plan.video[0].motion!;
      expect(m, p.id).toBeTruthy();
      for (const track of [m.x, m.y, m.scale, m.rotation, m.opacity]) {
        if (!track) continue;
        expect(track.length, p.id).toBeLessThanOrEqual(60);
        expect(track.every((k, i) => Number.isInteger(k.t) && (i === 0 || k.t > track[i - 1].t)), p.id).toBe(true);
      }
      for (const k of [...(m.x ?? []), ...(m.y ?? [])]) expect(k.v >= -10 && k.v <= 11, p.id).toBe(true);
      for (const k of m.scale ?? []) expect(k.v >= 0.05 && k.v <= 10, p.id).toBe(true);
    }
  });

  it('works on images, and splitting keeps the In on the left and the Out on the right', () => {
    const { doc: d0 } = docWithAssets(0);
    const img = fakeAsset(d0, { kind: 'image' });
    const r = ops.addClip({ ...d0, assets: [img] }, img.id);
    let d = ops.setClipAnimation(r.doc, r.clipId, 'in', { kind: 'in-spin' });
    d = ops.setClipAnimation(d, r.clipId, 'out', { kind: 'out-fade' });
    expect(buildComposition(d).video[0].motion?.rotation?.[0].v).toBe(-180);
    const s = ops.splitClip(d, r.clipId, 45);
    expect(animOf(s.doc, r.clipId)).toEqual({ in: { kind: 'in-spin', durationTicks: 15 }, out: null, combo: null });
    expect(animOf(s.doc, s.rightId)).toEqual({ in: null, out: { kind: 'out-fade', durationTicks: 15 }, combo: null });
  });

  it('saves and reopens animations; version 4 files open with none', () => {
    const { doc, id } = oneClip();
    const d = ops.setClipAnimation(ops.setClipAnimation(doc, id, 'in', { kind: 'in-drop', durationTicks: 12 }), id, 'out', { kind: 'out-sink' });
    const text = serializeProject(d, null);
    const back = parseProject(text).doc;
    expect(ops.getClip(back, id).anim).toEqual(ops.getClip(d, id).anim);
    expect(JSON.stringify(back.clips)).toBe(JSON.stringify(d.clips));
    const v4 = JSON.parse(text);
    v4.version = 4;
    for (const c of v4.doc.clips) delete c.anim;
    expect(ops.getClip(parseProject(JSON.stringify(v4)).doc, id).anim).toEqual({ in: null, out: null, combo: null });
    const bad = JSON.parse(text);
    bad.doc.clips[0].anim.in.kind = 'combo-spin';
    expect(() => parseProject(JSON.stringify(bad))).toThrow(/unknown in animation/);
  });
});
