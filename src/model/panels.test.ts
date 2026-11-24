/** Panels & canvas: adjustment layers, filters, canvas colour, non-uniform scale, mask shapes, captions for export. */
import { describe, expect, it } from 'vitest';
import { buildComposition, placeRect } from './composition';
import { ADJUST_GROUPS, ADJUST_KEYS, adjustRange, effectiveAdjust, FILTERS, filterById, NEUTRAL_ADJUST } from './look';
import * as ops from './ops';
import { parseProject, serializeProject } from './projectFile';
import { buildRenderPlan, outputSettings } from './renderPlan';
import { cuesInRange, writeSrt } from './srt';
import { docWithAssets } from './testUtils';
import type { CaptionCue, ProjectDoc } from './types';

function oneClip() {
  const { doc: d0, assets } = docWithAssets(1, { durationSec: 10 });
  const r = ops.addClip(d0, assets[0].id);
  return { doc: r.doc, id: r.clipId };
}
const clipOf = (d: ProjectDoc, id: string) => ops.getClip(d, id);

describe('adjust groups and filters', () => {
  it('every adjustment is in exactly one group, in range', () => {
    const grouped = ADJUST_GROUPS.flatMap((g) => g.keys);
    expect([...grouped].sort()).toEqual([...ADJUST_KEYS].sort());
    for (const f of FILTERS) {
      expect(filterById(f.id)).toBe(f);
      for (const [k, v] of Object.entries(f.adjust)) {
        const [lo, hi] = adjustRange(k as keyof typeof NEUTRAL_ADJUST);
        expect(v).toBeGreaterThanOrEqual(lo);
        expect(v).toBeLessThanOrEqual(hi);
      }
    }
  });

  it('a filter adds to the clip adjustments by its intensity and stays in range', () => {
    const own = { ...NEUTRAL_ADJUST, saturation: 0.8, contrast: 0.1 };
    const half = effectiveAdjust(own, { id: 'punch', intensity: 0.5 });
    expect(half.saturation).toBeCloseTo(1, 9); // 0.8 + 0.45 × 0.5 = 1.025, clamped to 1
    expect(half.contrast).toBeCloseTo(0.225, 9);
    expect(half.clarity).toBeCloseTo(0.15, 9);
    expect(effectiveAdjust(own, null)).toBe(own);
    expect(effectiveAdjust(own, { id: 'punch', intensity: 0 })).toBe(own);
  });

  it('a clip filter reaches the composition; unknown filters are refused', () => {
    const { doc: d0, id } = oneClip();
    const doc = ops.updateClip(d0, id, { filter: { id: 'noir', intensity: 1 } });
    const fx = buildComposition(doc).video[0].effects!;
    expect(fx.saturation).toBeCloseTo(0, 9);
    expect(fx.vignette).toBeGreaterThan(0);
    expect(ops.updateClip(doc, id, { filterIntensity: 0.25 }).clips[0].filter).toEqual({ id: 'noir', intensity: 0.25 });
    expect(() => ops.updateClip(doc, id, { filter: { id: 'nope', intensity: 1 } })).toThrow(/filter/i);
  });
});

describe('adjustment layers', () => {
  it('are added with a filter, a look or a LUT, named after what they carry', () => {
    const { doc: d0 } = oneClip();
    const a = ops.addAdjustment(d0, 30, { filter: { id: 'golden', intensity: 1 } });
    expect(a.doc.adjustments[0]).toMatchObject({ name: 'Golden Hour', startTicks: 30, endTicks: 30 + 90 });
    const b = ops.addAdjustment(a.doc, 0, { lut: { path: 'C:\\luts\\teal.cube', name: 'teal', intensity: 0.7 } });
    expect(b.doc.adjustments[1]).toMatchObject({ name: 'teal', lut: { intensity: 0.7 } });
    const c = ops.addAdjustment(b.doc, 0, { color: { contrast: 0.4 }, name: '  My grade ' });
    expect(c.doc.adjustments[2].name).toBe('My grade');
    expect(c.doc.adjustments[2].color.contrast).toBe(0.4);
    expect(ops.addAdjustment(d0, 0).doc.adjustments[0].name).toBe('Adjustment');
  });

  it('edit, time, reach the composition and the plan, and delete', () => {
    const { doc: d0 } = oneClip();
    let { doc, id } = ops.addAdjustment(d0, 30, { lengthTicks: 60 });
    // A neutral layer changes nothing, so it isn't drawn.
    expect(buildComposition(doc).adjust).toHaveLength(0);
    doc = ops.updateAdjustment(doc, id, { color: { saturation: -1 }, startTicks: 10, endTicks: 70, name: 'Grey' });
    const comp = buildComposition(doc);
    expect(comp.adjust).toEqual([expect.objectContaining({ id, startTicks: 10, endTicks: 70 })]);
    expect(comp.adjust[0].effects.saturation).toBeCloseTo(0, 9);
    const plan = buildRenderPlan(doc, comp, new Map(), outputSettings('C:\\o.mp4', 'standard'));
    expect(plan.adjust).toHaveLength(1);
    expect(() => ops.updateAdjustment(doc, id, { startTicks: 80 })).toThrow();
    expect(ops.deleteAdjustments(doc, [id]).adjustments).toEqual([]);
    expect(() => ops.updateAdjustment(doc, 'missing', { name: 'x' })).toThrow(/no longer exists/);
  });

  it('move and trim on the timeline like text', () => {
    const { doc: d0 } = oneClip();
    const { doc, id } = ops.addAdjustment(d0, 30, { lengthTicks: 60 });
    const moved = ops.moveTimed(doc, 'adjust', id, 100);
    expect(moved.adjustments[0]).toMatchObject({ startTicks: 100, endTicks: 160 });
    const trimmed = ops.trimTimed(moved, 'adjust', id, 'end', 120);
    expect(trimmed.adjustments[0].endTicks).toBe(120);
  });

  it('survive saving and reopening', () => {
    const { doc: d0 } = oneClip();
    const { doc } = ops.addAdjustment(d0, 0, { filter: { id: 'matte', intensity: 0.6 }, lut: { path: 'C:\\l.cube', name: 'l', intensity: 1 } });
    const back = parseProject(serializeProject(doc, null)).doc;
    expect(back.adjustments).toEqual(doc.adjustments);
  });
});

describe('canvas, non-uniform scale and masks', () => {
  it('a colour canvas fills the frame behind the clip while it is on screen', () => {
    const { doc: d0, id } = oneClip();
    const doc = ops.updateClip(d0, id, { canvas: { kind: 'color', color: '#2040ff' }, transform: { scale: 0.5 } });
    const [fill, main] = buildComposition(doc).video;
    expect(fill).toMatchObject({ kind: 'color', fillOf: id, color: '#2040ff', rect: { x: 0, y: 0, w: 1080, h: 1920 } });
    expect(main.clipId).toBe(id);
    const plan = buildRenderPlan(doc, buildComposition(doc), new Map(), outputSettings('C:\\o.mp4', 'standard'));
    expect(plan.video[0].kind).toBe('color');
  });

  it('stretch changes only the height; fit and fill account for it', () => {
    const r = placeRect({ x: 0, y: 0, w: 1920, h: 1080 }, { x: 0.5, y: 0.5, scale: 1, stretch: 2 }, 1080, 1920);
    expect(r.w).toBe(1080);
    expect(r.h).toBe(1216); // 608 × 2
    const { doc: d0, id } = oneClip();
    let doc = ops.updateClip(d0, id, { transform: { stretch: 3 } });
    doc = ops.fitClip(doc, id, 'fit');
    const box = buildComposition(doc).video[0].rect;
    expect(box.h).toBeLessThanOrEqual(1920);
    expect(box.w).toBeLessThanOrEqual(1080);
    expect(Math.max(box.w / 1080, box.h / 1920)).toBeGreaterThan(0.99);
    expect(clipOf(ops.updateClip(doc, id, { transform: { stretch: 50 } }), id).transform.stretch).toBe(10);
  });

  it('every mask shape has a default; text masks keep at most 40 characters', () => {
    for (const s of ops.MASK_SHAPES) expect(ops.defaultMask(s).shape).toBe(s);
    const { doc: d0, id } = oneClip();
    let doc = ops.updateClip(d0, id, { mask: { shape: 'star' } });
    expect(clipOf(doc, id).mask).toMatchObject({ shape: 'star', width: 0.6 });
    doc = ops.updateClip(doc, id, { mask: { shape: 'text', text: 'x'.repeat(80) } });
    expect(clipOf(doc, id).mask!.text).toHaveLength(ops.MAX_MASK_TEXT);
    expect(parseProject(serializeProject(doc, null)).doc.clips[0].mask).toEqual(clipOf(doc, id).mask);
  });
});

describe('captions for export', () => {
  const cue = (id: string, s: number, e: number): CaptionCue => ({ id, startTicks: s, endTicks: e, text: id, words: null, style: null });
  it('a range keeps the captions inside it, cut and timed from its start', () => {
    const cues = [cue('a', 0, 30), cue('b', 40, 90), cue('c', 100, 130)];
    expect(cuesInRange(cues, null)).toBe(cues);
    expect(cuesInRange(cues, { startTicks: 60, endTicks: 110 })).toEqual([cue('b', 0, 30), { ...cue('c', 40, 50) }]);
    expect(writeSrt(cuesInRange(cues, { startTicks: 60, endTicks: 110 }), 30)).toContain('00:00:00,000 --> 00:00:01,000');
  });
});
