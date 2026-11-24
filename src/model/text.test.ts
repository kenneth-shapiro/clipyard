/** Rich text, text animations and auto captions: styles, presets, animation keyframes, caption building, editing rules and files. */
import { describe, expect, it } from 'vitest';
import { activeWordAt, buildCaptions, isFiller, retimeWords, type Transcript } from './autoCaptions';
import { CAPTION_TEMPLATES, matchesTemplate } from './captionTemplates';
import { buildComposition, overlayMotionAt, overlayRuns, overlayStateAt } from './composition';
import { keyframeValue } from './keyframes';
import * as ops from './ops';
import { parseProject, PROJECT_FILE_VERSION, serializeProject } from './projectFile';
import { buildRenderPlan, outputSettings } from './renderPlan';
import { textAnimWindows, textMotionTracks, textPresetsFor, TEXT_ANIM_PRESETS } from './textAnimations';
import { applyCase, clampTextStyle, defaultTextStyle, matchesPreset, textStyleProblem, TEXT_PRESETS } from './textStyle';
import { docWithAssets } from './testUtils';
import type { ProjectDoc } from './types';

const fps = 30;
function emptyDoc(): ProjectDoc {
  return docWithAssets(1, { durationSec: 20 }).doc;
}
function withText(text = 'Hello there') {
  const d0 = emptyDoc();
  const r = ops.addText(d0, 0, text);
  return { doc: r.doc, id: r.id };
}

describe('text styles', () => {
  it('checks and clamps every value, and applies letter case', () => {
    const s = defaultTextStyle(60);
    expect(textStyleProblem(s)).toBeNull();
    expect(textStyleProblem({ ...s, color: 'red' })).toMatch(/Colour/);
    expect(textStyleProblem({ ...s, font: 'Arial"; color: red' })).toMatch(/font/);
    expect(textStyleProblem({ ...s, stroke: { color: '#000000', width: Number.NaN } })).toMatch(/Outline/);
    const c = clampTextStyle({ ...s, fontSize: 9999, letterSpacing: -50, stroke: { color: '#ABCDEF', width: 99 }, background: { color: '#000000', opacity: 2, roundness: 3, padding: -4 } });
    expect(c.fontSize).toBe(400);
    expect(c.letterSpacing).toBe(-10);
    expect(c.stroke).toEqual({ color: '#abcdef', width: 25 });
    expect(c.background).toEqual({ color: '#000000', opacity: 1, roundness: 1, padding: 0 });
    expect(applyCase('hello wORLD, "quote" (aside)', 'upper')).toBe('HELLO WORLD, "QUOTE" (ASIDE)');
    expect(applyCase('hello wORLD, "quote" (aside)', 'title')).toBe('Hello World, "Quote" (Aside)');
    expect(applyCase('Hello', 'lower')).toBe('hello');
  });

  it('a preset changes the look but keeps the font and size; the matching tile is marked', () => {
    const { doc, id } = withText();
    const p = TEXT_PRESETS.find((x) => x.id === 'yellow-outline')!;
    const d1 = ops.updateText(doc, id, { style: { font: 'Impact', fontSize: 90 } });
    const d2 = ops.updateText(d1, id, { style: { ...p.look } });
    const st = d2.textOverlays[0].style;
    expect(st.font).toBe('Impact');
    expect(st.fontSize).toBe(90);
    expect(st.stroke).toEqual({ color: '#000000', width: 12 });
    expect(matchesPreset(st, p)).toBe(true);
    expect(TEXT_PRESETS.filter((x) => matchesPreset(st, x)).map((x) => x.id)).toEqual(['yellow-outline']);
    expect(() => ops.updateText(d2, id, { style: { color: 'nope' } })).toThrow(/Colour/);
  });

  it('builds the export at 4K with every size scaled', () => {
    const { doc, id } = withText();
    const d = ops.updateText(doc, id, { style: { fontSize: 50, stroke: { color: '#000000', width: 10 } } });
    const comp = buildComposition(d, { width: 2160, height: 3840 });
    expect(comp.overlays[0].spec.style.fontSize).toBe(Math.round(50 * 2));
    // Outline, shadow and padding are percentages of the font size, so they scale with it.
    expect(comp.overlays[0].spec.style.stroke!.width).toBe(10);
  });
});

describe('text animations', () => {
  it('every In ends, and every Out starts, on the text as placed; ids are unique', () => {
    expect(textPresetsFor('in').length).toBe(textPresetsFor('out').length);
    expect(textPresetsFor('loop').length).toBeGreaterThanOrEqual(8);
    expect(new Set(TEXT_ANIM_PRESETS.map((p) => p.id)).size).toBe(TEXT_ANIM_PRESETS.length);
    const still = { dx: 0, dy: 0, scale: 1, rotation: 0, opacity: 1 } as Record<string, number>;
    for (const p of textPresetsFor('in')) for (const [k, pts] of Object.entries(p.curve)) expect(pts!.at(-1)![1], `${p.id} ${k}`).toBe(still[k]);
    for (const p of textPresetsFor('out')) for (const [k, pts] of Object.entries(p.curve)) expect(pts![0][1], `${p.id} ${k}`).toBe(still[k]);
  });

  it('In and Out shrink to fit short text; the loop plays between them', () => {
    const anim = { in: { kind: 'tin-pop', durationTicks: 30 }, out: { kind: 'tout-fade', durationTicks: 30 }, loop: { kind: 'tloop-pulse', durationTicks: 20 } };
    const w = textAnimWindows(anim, 40);
    expect(w.map((x) => [x.slot, x.start, x.len])).toEqual([
      ['in', 0, 20],
      ['out', 20, 20],
    ]);
    const w2 = textAnimWindows(anim, 120);
    expect(w2.map((x) => [x.slot, x.start, x.len])).toEqual([
      ['in', 0, 30],
      ['loop', 30, 60],
      ['out', 90, 30],
    ]);
  });

  it('a looping spin keeps turning across cycles (no snap back), as keyframes', () => {
    const w = textAnimWindows({ in: null, out: null, loop: { kind: 'tloop-spin', durationTicks: 30 } }, 90);
    const t = textMotionTracks(w)!;
    const rot = t.rotation!;
    const at = (k: number) => keyframeValue(rot, k);
    expect(at(0)).toBe(0);
    expect(at(15)).toBeCloseTo(180, 0);
    expect(at(29)).toBeCloseTo(348, 0);
    expect(at(30)).toBeCloseTo(0, 5);
    expect(at(45)).toBeCloseTo(180, 0);
  });

  it('the composition moves text in pixels of its own font size, and the export plan carries the same keyframes', () => {
    const { doc, id } = withText();
    const d = ops.setTextAnimation(ops.updateText(doc, id, { style: { fontSize: 100 } }), id, 'in', { kind: 'tin-left', durationTicks: 15 });
    const comp = buildComposition(d);
    const o = comp.overlays[0];
    expect(overlayMotionAt(o, 0).dx).toBeCloseTo(-300, 5);
    expect(overlayMotionAt(o, 15).dx).toBe(0);
    expect(overlayMotionAt(o, 0).opacity).toBe(0);
    const plan = buildRenderPlan(d, comp, new Map([[o.id, { box: { x: 0, y: 0, w: 100, h: 40 }, pngBase64: 'x' }]]), outputSettings('o.mp4', 'standard'));
    expect(plan.overlays[0].motion!.x).toEqual(o.motion!.x);
    expect(plan.overlays[0].motion!.originTicks).toBe(o.startTicks);
  });

  it('typewriter reveals one letter at a time, then everything', () => {
    const { doc, id } = withText('ab cd');
    const d = ops.setTextAnimation(doc, id, 'in', { kind: 'tin-type', durationTicks: 8 });
    const o = buildComposition(d).overlays[0];
    expect(overlayStateAt(o, 0).reveal).toEqual({ unit: 'char', count: 1 });
    expect(overlayStateAt(o, 7).reveal).toEqual({ unit: 'char', count: 4 });
    expect(overlayStateAt(o, 8).reveal).toBeNull();
    const { states, runs } = overlayRuns(o);
    expect(states.length).toBe(5);
    expect(runs[0]).toEqual([0, 0]);
    expect(runs.at(-1)).toEqual([8, 4]);
  });
});

const transcript = (words: Array<[number, number, string]>): Transcript => ({
  language: 'en',
  segments: [{ startMs: words[0][0], endMs: words.at(-1)![1], text: words.map((w) => w[2]).join(' '), words: words.map(([s, e, text]) => ({ startMs: s, endMs: e, text, p: 0.9 })) }],
});

describe('auto captions', () => {
  const t = transcript([
    [0, 300, 'What'],
    [300, 500, 'is'],
    [500, 800, 'up,'],
    [800, 1100, 'um,'],
    [1100, 1500, 'everyone.'],
    [1600, 1900, 'Welcome'],
    [1900, 2100, 'back'],
    [3500, 3800, 'today'],
  ]);

  it('breaks at sentence ends and pauses, keeps word timings, and can drop filler words', () => {
    const cues = buildCaptions(t, { fps, offsetTicks: 0, length: 'medium', removeFillers: true, maxTicks: 600 });
    expect(cues.map((c) => c.text)).toEqual(['What is up, everyone.', 'Welcome back', 'today']);
    expect(cues[0].startTicks).toBe(0);
    // Captions close together join up; a pause leaves a gap after a short hold.
    expect(cues[0].endTicks).toBe(cues[1].startTicks);
    expect(cues[1].endTicks).toBe(Math.round(2.1 * fps) + Math.round(0.25 * fps));
    expect(cues[0].words!.map((w) => [w.start, w.text])).toEqual([
      [0, 'What'],
      [9, 'is'],
      [15, 'up,'],
      [33, 'everyone.'],
    ]);
    const kept = buildCaptions(t, { fps, offsetTicks: 0, length: 'medium', removeFillers: false, maxTicks: 600 });
    expect(kept[0].text).toBe('What is up, um, everyone.');
    expect(isFiller('Um,')).toBe(true);
    expect(isFiller('like')).toBe(false);
  });

  it('short captions have at most three words; times are offset and cut at the timeline end', () => {
    const cues = buildCaptions(t, { fps, offsetTicks: 30, length: 'short', removeFillers: false, maxTicks: 100 });
    expect(cues.every((c) => c.text.split(' ').length <= 3)).toBe(true);
    expect(cues[0].startTicks).toBe(30);
    expect(cues.every((c) => c.endTicks <= 100)).toBe(true);
    expect(cues.some((c) => c.text === 'today')).toBe(false);
  });

  it('the highlight follows the spoken word; edited wording keeps or shares out the timings', () => {
    const words = [
      { start: 0, end: 9, text: 'What' },
      { start: 9, end: 15, text: 'is' },
      { start: 15, end: 24, text: 'up' },
    ];
    expect([0, 8, 9, 30].map((k) => activeWordAt(words, k))).toEqual([0, 0, 1, 2]);
    expect(retimeWords(words, 'Wat iz up', 24)!.map((w) => [w.start, w.text])).toEqual([
      [0, 'Wat'],
      [9, 'iz'],
      [15, 'up'],
    ]);
    const shared = retimeWords(words, 'What is going on here', 24)!;
    expect(shared.length).toBe(5);
    expect(shared[0].start).toBe(0);
    expect(shared.at(-1)!.end).toBe(24);
  });

  it('captions keep their words through trims and edits; the word highlight makes one state per word', () => {
    let d = emptyDoc();
    const cues = buildCaptions(t, { fps, offsetTicks: 0, length: 'medium', removeFillers: true, maxTicks: 600 });
    d = ops.importCaptions(d, cues, 'replace');
    const id = d.captions[0].id;
    d = ops.trimTimed(d, 'caption', id, 'start', 9);
    expect(d.captions[0].words!.map((w) => [w.start, w.text])).toEqual([
      [0, 'What'],
      [0, 'is'],
      [6, 'up,'],
      [24, 'everyone.'],
    ]);
    d = ops.setCaptionStyle(d, { highlight: { mode: 'color', color: '#ffd400' } });
    const o = buildComposition(d).overlays.find((x) => x.id === id)!;
    const { states } = overlayRuns(o);
    expect(states.map((s) => s.word)).toEqual([1, 2, 3]);
  });

  it('style changes apply to all captions, or to one; applying to all replaces that field everywhere', () => {
    let d = emptyDoc();
    d = ops.importCaptions(
      d,
      [
        { startTicks: 0, endTicks: 30, text: 'One' },
        { startTicks: 30, endTicks: 60, text: 'Two' },
      ],
      'replace',
    );
    const [a, b] = d.captions.map((c) => c.id);
    d = ops.setCueStyle(d, b, { color: '#ff0000', italic: true });
    expect(d.captions[1].style).toEqual({ color: '#ff0000', italic: true });
    d = ops.setCaptionStyle(d, { style: { color: '#00ff00' } });
    expect(d.captionStyle.style.color).toBe('#00ff00');
    expect(d.captions[1].style).toEqual({ italic: true });
    const comp = buildComposition(d);
    expect(comp.overlays.find((o) => o.id === a)!.spec.style.italic).toBe(false);
    expect(comp.overlays.find((o) => o.id === b)!.spec.style.italic).toBe(true);
    d = ops.setCueStyle(d, b, null);
    expect(d.captions[1].style).toBeNull();
  });
});

describe('caption templates', () => {
  it('every template is a valid look; applying one styles all captions, sets the highlight and marks only itself', () => {
    expect(new Set(CAPTION_TEMPLATES.map((t) => t.id)).size).toBe(CAPTION_TEMPLATES.length);
    let d = ops.importCaptions(emptyDoc(), [{ startTicks: 0, endTicks: 30, text: 'One two' }], 'replace');
    d = ops.setCueStyle(d, d.captions[0].id, { color: '#ff0000', italic: true });
    for (const t of CAPTION_TEMPLATES) {
      const next = ops.setCaptionStyle(d, { style: { ...t.look }, highlight: t.highlight });
      expect(next.captionStyle.highlight).toEqual(t.highlight);
      expect(CAPTION_TEMPLATES.filter((x) => matchesTemplate(next.captionStyle.style, next.captionStyle.highlight, x)).map((x) => x.id)).toEqual([t.id]);
      // The template's colour replaces the caption's own; its other own changes stay.
      expect(next.captions[0].style).toEqual({ italic: true });
    }
  });
});

describe('project file v6', () => {
  it('round-trips styles, animations, words and highlight', () => {
    const { doc, id } = withText();
    let d = ops.updateText(doc, id, { style: { font: 'Impact', italic: true, textCase: 'upper', stroke: { color: '#000000', width: 9 }, letterSpacing: 5 } });
    d = ops.setTextAnimation(d, id, 'loop', { kind: 'tloop-sway' });
    d = ops.importCaptions(d, [{ startTicks: 0, endTicks: 30, text: 'Hi there', words: [{ start: 0, end: 10, text: 'Hi' }, { start: 10, end: 30, text: 'there' }] }], 'replace');
    d = ops.setCaptionStyle(d, { highlight: { mode: 'box', color: '#7c4dff' } });
    d = ops.setTextAnimation(d, 'captions', 'in', { kind: 'tin-pop' });
    const back = parseProject(serializeProject(d, null)).doc;
    expect(back.textOverlays[0].style).toEqual(d.textOverlays[0].style);
    expect(back.textOverlays[0].anim).toEqual(d.textOverlays[0].anim);
    expect(back.captions[0].words).toEqual(d.captions[0].words);
    expect(back.captionStyle).toEqual(d.captionStyle);
  });

  it('upgrades a v5 file with exactly the old look', () => {
    const { doc } = withText();
    const raw = JSON.parse(serializeProject(doc, null));
    expect(raw.version).toBe(PROJECT_FILE_VERSION);
    raw.version = 5;
    raw.doc.textOverlays = [{ id: 't1', text: 'Old', startTicks: 0, endTicks: 30, x: 0.5, y: 0.5, fontSize: 64, color: '#ffeeaa', bold: false, align: 'left', boxColor: '#111216', boxOpacity: 0.7 }];
    raw.doc.captions = [{ id: 'c1', startTicks: 0, endTicks: 30, text: 'Cap' }];
    raw.doc.captionStyle = { enabled: true, fontSize: 40, color: '#ffffff', boxColor: null, boxOpacity: 0.55, bottomMargin: 0.1 };
    const d = parseProject(JSON.stringify(raw)).doc;
    const t = d.textOverlays[0];
    expect(t.style).toMatchObject({ font: '', fontSize: 64, bold: false, italic: false, color: '#ffeeaa', align: 'left', stroke: null, shadow: null, letterSpacing: 0, lineSpacing: 0 });
    expect(t.style.background).toEqual({ color: '#111216', opacity: 0.7, roundness: 0.22, padding: 40 });
    expect(t.anim).toEqual({ in: null, out: null, loop: null });
    expect(d.captions[0]).toMatchObject({ words: null, style: null });
    expect(d.captionStyle.style).toMatchObject({ fontSize: 40, bold: true, background: null });
    expect(d.captionStyle.style.shadow).toEqual({ color: '#000000', opacity: 0.6, blur: 8, distance: 3, angle: 90 });
    expect(d.captionStyle.bottomMargin).toBe(0.1);
  });
});
