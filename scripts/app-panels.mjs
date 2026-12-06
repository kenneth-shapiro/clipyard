// Drives the REAL Clipyard desktop app through the "Panels & canvas" work — the left panel's
// Transitions, Filters and Adjustment galleries (clicks and real pointer drags onto the timeline),
// adjustment layers and saved presets, the reorganised clip panel (Basic / Remove BG / Mask, pixel
// position, align, uniform scale, rotation, Duration box, fade sliders), the player (rulers, guides,
// safe zone, zoom, performance quality, rotate handle, snapping, mask handles) and the new export
// dialog (name + folder, Video + GIF + Captions in one go) — then compares preview frames with
// exported frames pixel by pixel.
//
//   node --experimental-websocket scripts/app-panels.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>
//
// Needs the test build (`npm run app:build:test`).
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [exe, work, cli] = process.argv.slice(2);
if (!exe || !work || !cli) {
  console.error('usage: app-panels.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>');
  process.exit(1);
}
mkdirSync(work, { recursive: true });
const report = { steps: [], ok: true };
const log = (name, ok, detail) => {
  report.steps.push({ name, ok, detail });
  if (!ok) report.ok = false;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch(port) {
  const child = spawn(exe, [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` }, stdio: 'ignore' });
  let target;
  for (let i = 0; i < 100 && !target; i++) {
    await sleep(300);
    try {
      target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page' && /tauri\.localhost|localhost:1420/.test(t.url));
    } catch {
      /* not up yet */
    }
  }
  if (!target) throw new Error('Could not attach to the Clipyard webview.');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((res) => {
      const mid = ++id;
      pending.set(mid, res);
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? JSON.stringify(r.result.exceptionDetails));
    return r.result?.result?.value;
  };
  for (let i = 0; i < 60; i++) {
    if (await evaluate(`return !!window.__clipyard && window.__clipyard.store.get().ffmpeg.state !== 'checking';`).catch(() => false)) break;
    await sleep(250);
  }
  if (!(await evaluate(`return !!window.__clipyard;`).catch(() => false))) throw new Error('This Clipyard build has no test hooks. Build the test variant with `npm run app:build:test`.');
  // A fixed page size for repeatable measurements, never bigger than the real window (a bigger page
  // would be cropped on screen while the test runs).
  const real = await evaluate(`return { w: window.innerWidth, h: window.innerHeight };`);
  const size = { w: Math.min(1600, real.w), h: Math.min(1000, real.h) };
  const setSize = (w, h = size.h) => send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await setSize(size.w);
  /** A real mouse drag (pointer events, as a person would make them). Alt = modifiers 1. */
  const drag = async (from, to, modifiers = 0, steps = 10) => {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, modifiers });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1, modifiers });
    for (let i = 1; i <= steps; i++) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps, button: 'left', buttons: 1, modifiers });
      await sleep(25);
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1, modifiers });
    await sleep(250);
  };
  /** One raw mouse event (for checking the screen in the middle of a drag). */
  const mouse = async (type, p, buttons = 0, modifiers = 0) => {
    await send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1, modifiers });
    await sleep(60);
  };
  return {
    evaluate,
    drag,
    mouse,
    size,
    setSize,
    shot: async (name) => {
      const r = await send('Page.captureScreenshot', { format: 'png' });
      if (r.result?.data) writeFileSync(join(work, `${name}.png`), Buffer.from(r.result.data, 'base64'));
    },
    close: async () => {
      await evaluate(`window.__clipyard.store.set({ history: null, screen: 'welcome' }); await window.__TAURI_INTERNALS__.invoke('clear_autosave'); return true;`).catch(() => {});
      ws.close();
      child.kill();
      await sleep(800);
    },
  };
}

// Shared helpers inside the page: the store, the document, DOM clicks and React-safe input typing.
const C = `const c = window.__clipyard; const A = c.actions; const S = () => c.store.get(); const D = () => S().history.present; const clip = (id) => D().clips.find(x => x.id === id);
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const q = (sel) => document.querySelector(sel);
  const qa = (sel) => [...document.querySelectorAll(sel)];
  const byLabel = (label) => q('[aria-label="' + label + '"]');
  const centre = (el) => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; };
  const type = async (el, v) => { const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set; set.call(el, String(v)); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); el.blur(); await wait(150); };
  const tab = async (sel, name) => { qa(sel + ' [role=tab]').find(b => b.textContent === name).click(); await wait(250); };`;

/** Mean difference between the preview canvas at frame `f` and the exported frame `n` of `file`. */
async function parity(app, ffmpeg, file, f, n = f) {
  const png = join(work, `frame-${n}-${Date.now()}.png`);
  execFileSync(ffmpeg, ['-hide_banner', '-v', 'error', '-y', '-i', file, '-vf', `select=eq(n\\,${n})`, '-fps_mode', 'passthrough', '-frames:v', '1', png]);
  return app.evaluate(`${C}
    A.select(null);
    A.seek(${f});
    await wait(1800);
    const pc = q('.preview-canvas');
    const w = pc.width, h = pc.height;
    const prev = pc.getContext('2d').getImageData(0, 0, w, h).data;
    await window.__TAURI_INTERNALS__.invoke('check_paths', { items: [{ id: 'x', localPath: ${JSON.stringify(png)}, relativePath: null, projectDir: null, proxyPath: null, kind: null, hasAudio: false, thumbPath: null, stripPath: null, wavePath: null }] });
    const img = new Image(); img.crossOrigin = 'anonymous';
    await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('export frame did not load')); img.src = window.__TAURI_INTERNALS__.convertFileSrc(${JSON.stringify(png)}, 'asset') + '?v=' + Date.now(); });
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    const cx = cv.getContext('2d'); cx.imageSmoothingQuality = 'high'; cx.drawImage(img, 0, 0, w, h);
    const exp = cx.getImageData(0, 0, w, h).data;
    let sum = 0, big = 0;
    for (let i = 0; i < prev.length; i += 4) {
      const d = (Math.abs(prev[i] - exp[i]) + Math.abs(prev[i + 1] - exp[i + 1]) + Math.abs(prev[i + 2] - exp[i + 2])) / 3;
      sum += d; if (d > 48) big++;
    }
    return { meanDiff: +(sum / (prev.length / 4)).toFixed(2), farOffPct: +((100 * big) / (prev.length / 4)).toFixed(2), size: w + '×' + h };`);
}

async function main() {
  const samples = JSON.parse(execFileSync(cli, ['samples', join(work, 'media')]).toString()).result;
  const [harbor, pulse, meadow, music] = samples.media;
  const app = await launch(9373);
  try {
    const ffmpeg = await app.evaluate(`return window.__clipyard.store.get().ffmpeg.tools.ffmpeg;`);
    const ffprobe = await app.evaluate(`return window.__clipyard.store.get().ffmpeg.tools.ffprobe;`);

    // ── Build: meadow | harbor | pulse on the main track, music, two captions.
    const ids = await app.evaluate(`${C}
      c.store.set({ recovery: null }); localStorage.setItem("clipyard.projectsFolder", ${JSON.stringify(join(work, "projects"))});
      try { localStorage.removeItem('clipyard.lookPresets'); localStorage.removeItem('clipyard.lutLibrary'); } catch {}
      c.store.set({ presets: [], lutLibrary: [] });
      await A.newProject({ name: 'Panels', aspect: '9:16', resolution: '720p', fps: 30 });
      const [meadowId, harborId, pulseId, musicId] = await A.importPaths(${JSON.stringify([meadow, harbor, pulse, music])});
      const add = (asset, end) => { A.addAssetToTimeline(asset); const id = D().clips.filter(x => x.assetId === asset).at(-1).id; A.apply('trim', d => c.ops.trimClipEnd(d, id, end)); return id; };
      const m = add(meadowId, 90), h = add(harborId, 180), p = add(pulseId, 270);
      A.addAssetToTimeline(musicId); const mu = D().clips.find(x => x.assetId === musicId).id;
      A.apply('end', d => c.ops.endWithVideo(d, mu));
      A.apply('cue', d => c.ops.addCue(d, 30).doc);
      A.apply('cue', d => c.ops.addCue(d, 120).doc);
      A.select(null);
      await wait(400);
      return { m, h, p, mu };`);

    // ── Left panel: six sections, icon over label.
    const tabs = await app.evaluate(`${C} return qa('.left-panel .tabs [role=tab]').map(t => t.textContent);`);
    log('Left panel has Media / Text / Captions / Transitions / Filters / Adjustment', JSON.stringify(tabs) === JSON.stringify(['Media', 'Text', 'Captions', 'Transitions', 'Filters', 'Adjustment']), tabs);

    // ── Transitions: click "+" near the playhead, then drag one onto the other cut.
    const tr = await app.evaluate(`${C}
      await tab('.left-panel .tabs', 'Transitions');
      const tiles = qa('.gallery-panel .tile').length;
      const durBefore = D().project.durationTicks;
      A.seek(92); await wait(200);
      byLabel('Add Push right').click(); await wait(300);
      const h = clip('${ids.h}');
      const sel = S().selection;
      const head = q('.inspector .insp-kind')?.textContent;
      // CapCut-style: nothing moves; the chip sits on the cut and the marked span straddles it.
      const chip = q('[data-clip="${ids.h}"] .tr-chip').getBoundingClientRect();
      const band = q('[data-clip="${ids.h}"] .xfade').getBoundingClientRect();
      const left = q('[data-clip="${ids.h}"]').getBoundingClientRect().left;
      const note = q('.inspector .dup-note')?.textContent ?? '';
      const toastText = S().toasts.map(t => t.text).find(t => /repeats/.test(t)) ?? '';
      return { tiles, kind: h.transitionIn?.kind, dir: h.transitionIn?.direction, len: h.transitionIn?.durationTicks, sel, head,
        start: h.startTicks, durBefore, durAfter: D().project.durationTicks,
        chipOff: Math.round(chip.left + chip.width / 2 - left), bandLeft: Math.round(band.left - left), bandRight: Math.round(band.right - left), note, toastText };`);
    log(
      'Transitions: 15 tiles; clicking one adds it to the cut nearest the playhead and selects it',
      tr.tiles === 15 && tr.kind === 'push' && tr.dir === 'right' && tr.len === 15 && tr.sel?.kind === 'transition' && tr.head === 'Transition',
      tr,
    );
    log(
      'A transition plays across the cut: clips stay put, the video keeps its length, the chip sits on the join',
      tr.start === 90 && tr.durAfter === tr.durBefore && Math.abs(tr.chipOff) <= 1 && tr.bandLeft < 0 && tr.bandRight > 0,
      { start: tr.start, durBefore: tr.durBefore, durAfter: tr.durAfter, chipOff: tr.chipOff, band: [tr.bandLeft, tr.bandRight] },
    );
    // Harbor starts at the very beginning of its media: its half of the push repeats its first frame.
    log(
      'Too little footage before the cut: the first frame repeats, and the panel and a notice say so',
      /first frame repeats for 7 frames/.test(tr.note) && /repeats 7 edge frames/.test(tr.toastText),
      { note: tr.note, toast: tr.toastText },
    );
    await app.shot('panels-transitions');
    const cutPts = await app.evaluate(`${C}
      A.select(null); await wait(200);
      const tile = qa('.gallery-panel .tile').find(t => t.querySelector('[aria-label="Add Dip to black"]'));
      const pr = q('[data-clip="${ids.p}"]').getBoundingClientRect();
      return { from: centre(tile), to: { x: pr.x + 2, y: pr.y + pr.height / 2 } };`);
    await app.drag(cutPts.from, cutPts.to);
    const dropped = await app.evaluate(`${C} return clip('${ids.p}').transitionIn;`);
    log('Dragging a transition onto a cut puts it there', dropped?.kind === 'dipBlack', dropped);

    // ── Filters: thumbnails, click with a clip selected, click with nothing selected, drag onto a clip.
    const fl = await app.evaluate(`${C}
      await tab('.left-panel .tabs', 'Filters');
      const thumbs = qa('.gallery-panel .tile img').filter(i => i.src.startsWith('data:image/png')).length;
      A.select({ kind: 'clip', id: '${ids.h}' }); await wait(200);
      const target = q('.target-line strong')?.textContent;
      byLabel('Apply the Noir filter').click(); await wait(250);
      const onTile = !!qa('.gallery-panel .tile.on').length;
      A.select(null); A.seek(20); await wait(200);
      byLabel('Apply the Golden Hour filter').click(); await wait(250);
      const layer = D().adjustments[0];
      return { thumbs, target, noir: clip('${ids.h}').filter, onTile, layer: layer && { name: layer.name, start: layer.startTicks, end: layer.endTicks, filter: layer.filter?.id }, sel: S().selection?.kind };`);
    log(
      'Filters: 14 rendered thumbnails; click applies to the selected clip, or adds a filter layer at the playhead',
      fl.thumbs === 14 && /harbor/i.test(fl.target ?? '') && fl.noir?.id === 'noir' && fl.onTile && fl.layer?.filter === 'golden' && fl.layer.start === 20 && fl.sel === 'adjust',
      fl,
    );
    await app.shot('panels-filters');
    const fdrag = await app.evaluate(`${C}
      A.select(null); await wait(200);
      const tile = qa('.gallery-panel .tile').find(t => t.querySelector('[aria-label="Apply the Retro filter"]'));
      return { from: centre(tile), to: centre(q('[data-clip="${ids.m}"]')) };`);
    await app.drag(fdrag.from, fdrag.to);
    const retro = await app.evaluate(`${C} return clip('${ids.m}').filter;`);
    log('Dragging a filter onto a clip applies it to that clip', retro?.id === 'retro', retro);

    // ── Adjustment panel: custom layer, the adjustment-layer inspector, saved presets.
    const adj = await app.evaluate(`${C}
      await tab('.left-panel .tabs', 'Adjustment');
      A.seek(185); await wait(150);
      byLabel('Add an adjustment layer at the playhead').click(); await wait(300);
      const sel = S().selection;
      const head = q('.inspector .insp-kind')?.textContent;
      const groups = qa('.inspector .insp-section h3 > span:first-child').map(s => s.textContent);
      A.apply('grade', d => c.ops.updateAdjustment(d, sel.id, { color: { saturation: -1, contrast: 0.2 }, endTicks: 215, name: 'Grey' }));
      A.savePreset('Cool test', { color: { ...clip('${ids.p}').color, temperature: -0.6, tint: 0.2, contrast: 0.15 }, lut: null, filter: null });
      await wait(250);
      const presetTile = !!byLabel('Apply the preset Cool test');
      A.select({ kind: 'clip', id: '${ids.p}' }); await wait(200);
      byLabel('Apply the preset Cool test').click(); await wait(250);
      const cool = clip('${ids.p}').color;
      return { sel, head, groups, presetTile, cool: { t: cool.temperature, tint: cool.tint }, layers: D().adjustments.length };`);
    log(
      'Adjustment: a custom layer opens its own inspector (Layer, Filter, LUT, Colour, Lightness, Effects); a saved preset applies with one click',
      adj.sel?.kind === 'adjust' &&
        adj.head === 'Adjustment layer' &&
        ['Layer', 'Filter', 'LUT', 'Colour', 'Lightness', 'Effects'].every((g) => adj.groups.includes(g)) &&
        adj.presetTile &&
        adj.cool.t === -0.6 &&
        adj.cool.tint === 0.2 &&
        adj.layers === 2,
      adj,
    );
    await app.shot('panels-adjustment');
    const del = await app.evaluate(`${C}
      byLabel('Delete the preset Cool test').click(); await wait(200);
      const gone = S().presets.length === 0;
      const undo = S().toasts.at(-1)?.action; undo?.run(); await wait(100);
      return { gone, back: S().presets.length };`);
    log('Deleting a preset can be undone from the toast', del.gone && del.back === 1, del);

    // ── Clip panel, Video › Basic: pixel position, align, uniform scale, rotation, section reset.
    const basic = await app.evaluate(`${C}
      A.select({ kind: 'clip', id: '${ids.m}' }); A.seek(40); await wait(300);
      await tab('.insp-tabs', 'Video'); await tab('.sub-tabs', 'Basic');
      await type(byLabel('Horizontal position in pixels from the centre'), 100);
      const x100 = clip('${ids.m}').transform.x;
      await type(byLabel('Vertical position in pixels from the centre (up is positive)'), 64);
      const y64 = clip('${ids.m}').transform.y;
      byLabel('Centre horizontally').click(); await wait(150);
      byLabel('Align top').click(); await wait(150);
      const aligned = { ...clip('${ids.m}').transform };
      const box = c.buildComposition(D()).video.find(v => v.clipId === '${ids.m}').rect;
      qa('.toggle').find(t => t.textContent.includes('Uniform scale')).querySelector('input').click(); await wait(200);
      await type(byLabel('Scale Y value'), 80);
      const stretch = clip('${ids.m}').transform.stretch;
      await type(byLabel('Rotation in degrees'), 30);
      const rot = clip('${ids.m}').transform.rotation;
      const dial = byLabel('Rotation dial'); dial.focus();
      dial.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true })); await wait(150);
      const rot2 = clip('${ids.m}').transform.rotation;
      byLabel('Reset transform').click(); await wait(200);
      const reset = clip('${ids.m}').transform;
      return { x100, y64, aligned, boxTop: box.y, stretch, rot, rot2, reset };`);
    log(
      'Basic: X/Y in pixels from the centre (Y up), align buttons, Scale X/Y without uniform scale, rotation box and dial, section reset',
      Math.abs(basic.x100 - (0.5 + 100 / 720)) < 1e-6 &&
        Math.abs(basic.y64 - (0.5 - 64 / 1280)) < 1e-6 &&
        basic.aligned.x === 0.5 &&
        basic.boxTop === 0 &&
        Math.abs(basic.stretch - 0.8) < 1e-3 &&
        basic.rot === 30 &&
        basic.rot2 === 45 &&
        basic.reset.x === 0.5 && basic.reset.y === 0.5 && basic.reset.rotation === 0 && basic.reset.stretch === 1 && basic.reset.scale === 1,
      basic,
    );
    await app.shot('panels-basic');

    // ── Mask: the "Add mask" gallery and on-canvas handles.
    const mk = await app.evaluate(`${C}
      const st = clip('${ids.p}').startTicks;
      A.select({ kind: 'clip', id: '${ids.p}' }); A.seek(st + 40); await wait(400);
      await tab('.insp-tabs', 'Video'); await tab('.sub-tabs', 'Mask');
      const shapes = qa('.mask-tile').map(t => t.textContent);
      qa('.mask-tile').find(t => t.textContent === 'Star').click(); await wait(400);
      const handles = !!q('.mask-handles');
      const centreHandle = q('.mask-handle.centre');
      return { shapes, star: clip('${ids.p}').mask?.shape, handles, from: centreHandle && centre(centreHandle), x0: clip('${ids.p}').mask?.x };`);
    log('Mask gallery lists None, Line, Mirror, Circle, Rectangle, Star, Heart, Text; picking one shows handles in the preview', mk.shapes.join() === 'None,Line,Mirror,Circle,Rectangle,Star,Heart,Text' && mk.star === 'star' && mk.handles, mk);
    if (mk.from) await app.drag(mk.from, { x: mk.from.x + 30, y: mk.from.y });
    const mk2 = await app.evaluate(`${C} return { x: clip('${ids.p}').mask.x };`);
    log('Dragging the mask centre handle moves the mask', mk2.x > mk.x0 + 0.02, { before: mk.x0, after: mk2.x });
    await app.shot('panels-mask-handles');
    const mk3 = await app.evaluate(`${C} await tab('.sub-tabs', 'Basic'); await wait(200); return !!q('.mask-handles');`);
    log('Mask handles only show while the Mask panel is open', mk3 === false);

    // ── Layout at common window widths: nothing cut off or truncated.
    const widths = [...new Set([1100, 1280, 1440, app.size.w])].filter((w) => w <= app.size.w).sort((a, b) => a - b);
    const layout = [];
    for (const w of widths) {
      await app.setSize(w);
      await sleep(400);
      for (const sub of ['Basic', 'Mask']) {
        layout.push(
          await app.evaluate(`${C}
            await tab('.insp-tabs', 'Video'); await tab('.sub-tabs', '${sub}'); await wait(250);
            const ins = q('.inspector').getBoundingClientRect();
            const prev = q('.preview').getBoundingClientRect();
            const cut = (els, box) => els.filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.right > box.right + 1; }).map(e => (e.getAttribute('aria-label') || e.textContent).trim().slice(0, 24));
            return {
              width: ${w}, panel: '${sub}',
              truncatedTabs: qa('.tab-label').filter(l => l.scrollWidth > l.clientWidth + 1).map(l => l.textContent),
              pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
              inspectorOverflow: q('.inspector').scrollWidth - q('.inspector').clientWidth,
              cutInInspector: cut(qa('.inspector button, .inspector input, .inspector select, .inspector .dial'), ins),
              cutInPlayer: cut(qa('.transport button, .transport select'), prev),
            };`),
        );
      }
    }
    await app.setSize(app.size.w);
    const bad = layout.filter((l) => l.truncatedTabs.length || l.pageOverflow > 0 || l.inspectorOverflow > 1 || l.cutInInspector.length || l.cutInPlayer.length);
    log(`Layout fits at ${widths.join(', ')} px: no truncated tabs, nothing cut off in the inspector or player`, bad.length === 0, bad.length ? bad : `${layout.length} layouts checked`);

    // ── Speed: Duration box and Change audio pitch. Audio: fades in seconds.
    const sp = await app.evaluate(`${C}
      A.select({ kind: 'clip', id: '${ids.h}' }); A.seek(clip('${ids.h}').startTicks + 30); await wait(300);
      await tab('.insp-tabs', 'Speed');
      await type(byLabel('Length on the timeline in seconds (changes the speed)'), 1.5);
      const speed = clip('${ids.h}').speed;
      const pitch = qa('.toggle').find(t => t.textContent.includes('Change audio pitch'));
      pitch.querySelector('input').click(); await wait(150);
      const keep = clip('${ids.h}').keepPitch;
      A.undo(); A.undo(); await wait(200);
      await tab('.insp-tabs', 'Audio');
      await type(byLabel('Fade in value'), 0.5);
      return { speed, keep, after: clip('${ids.h}').speed, fade: clip('${ids.h}').fadeInTicks };`);
    log('Speed: typing a duration sets the speed; Change audio pitch is the inverse of keep pitch; audio fades are in seconds', sp.speed === 2 && sp.keep === false && sp.after === 1 && sp.fade === 15, sp);

    // ── Volume line on timeline clips (CapCut's): drag it up or down, see the dB while dragging.
    const vl = await app.evaluate(`${C}
      A.select(null); await wait(200);
      const el = q('[data-clip="${ids.h}"]');
      const hit = el.querySelector('.vol-hit');
      const band = el.querySelector('.vol-band.kind-video');
      const wave = !!el.querySelector('.vol-wave') && getComputedStyle(el.querySelector('.vol-wave')).backgroundImage.startsWith('url');
      const r = hit.getBoundingClientRect();
      return { band: !!band, wave, at: { x: r.x + r.width / 2, y: r.y + r.height / 2 }, vol: clip('${ids.h}').volume, audioBand: !!q('[data-clip="${ids.mu}"] .vol-band.kind-audio') };`);
    await app.mouse('mouseMoved', vl.at);
    await app.mouse('mousePressed', vl.at, 1);
    await app.mouse('mouseMoved', { x: vl.at.x, y: vl.at.y - 1 }, 1);
    const volSnap = await app.evaluate(`${C} return { vol: clip('${ids.h}').volume, tip: q('.vol-tip')?.textContent };`);
    await app.mouse('mouseMoved', { x: vl.at.x, y: vl.at.y - 3 }, 1);
    await app.mouse('mouseMoved', { x: vl.at.x + 20, y: vl.at.y - 6 }, 1);
    const mid = await app.evaluate(`${C} return { vol: clip('${ids.h}').volume, tip: q('.vol-tip')?.textContent, sel: S().selection };`);
    await app.mouse('mouseReleased', { x: vl.at.x + 20, y: vl.at.y - 6 }, 0);
    const up = await app.evaluate(`${C}
      await wait(150);
      const after = clip('${ids.h}').volume; const tipGone = !q('.vol-tip');
      A.undo(); await wait(150);
      return { after, tipGone, undone: clip('${ids.h}').volume };`);
    await app.drag(vl.at, { x: vl.at.x, y: vl.at.y + 90 });
    const silent = await app.evaluate(`${C} const v = clip('${ids.h}').volume; A.undo(); await wait(100); return v;`);
    log(
      'Volume line: video clips get a waveform strip with the line; dragging it shows the dB, snaps to 0 dB, sets the volume in one undo step; to the bottom is silent',
      vl.band && vl.wave && vl.audioBand && vl.vol === 1 && volSnap.vol === 1 && volSnap.tip === '0.0 dB' && mid.vol > 1.2 && /^\+\d+\.\d dB$/.test(mid.tip ?? '') && mid.sel?.kind === 'clip' && mid.sel?.id === ids.h && up.tipGone && up.after === mid.vol && up.undone === 1 && silent === 0,
      { ...vl, volSnap, mid, up, silent },
    );
    // Waveforms: the current (CapCut-style) pictures, under video clips and across sound clips; a
    // sound clip's waveform is lined up with its trim (not stretched over the clip body), and the
    // waves shrink when the clip is turned down.
    const wv = await app.evaluate(`${C}
      const w = () => q('[data-clip="${ids.h}"] .vol-wave');
      const at0db = +w().dataset.waveScale; const url = getComputedStyle(w()).backgroundImage;
      A.apply('vol', d => c.ops.updateClip(d, '${ids.h}', { volume: 0.5 })); await wait(150);
      const half = +w().dataset.waveScale; A.undo(); await wait(150);
      const mu = q('[data-clip="${ids.mu}"]'); const muWave = mu.querySelector('.vol-wave');
      return {
        at0db, half, current: url.includes('_wave_v2.png'),
        muWave: !!muWave && getComputedStyle(muWave).backgroundImage.includes('_wave_v2.png'),
        muBody: getComputedStyle(mu.querySelector('.clip-body')).backgroundImage, muPos: muWave?.style.backgroundPosition ?? null,
      };`);
    log(
      'Waveforms: current pictures under video clips and across sound clips (lined up with the trim), shrinking when the clip is turned down',
      wv.current && Math.abs(wv.at0db - 0.75) < 0.01 && Math.abs(wv.half - 0.375) < 0.01 && wv.muWave && wv.muBody === 'none' && /px 0px$/.test(wv.muPos ?? ''),
      wv,
    );
    await app.evaluate(`${C} A.seek(clip('${ids.h}').startTicks + 30); A.select({ kind: 'clip', id: '${ids.h}' }); await wait(300); return true;`);
    await app.shot('panels-volume-line');
    // Keyframed volume: the line follows the curve, and dragging sets the keyframe at the playhead.
    const kv = await app.evaluate(`${C}
      const st = clip('${ids.h}').startTicks;
      A.apply('kf', d => c.ops.setKeyframe(c.ops.setKeyframe(d, '${ids.h}', 'volume', 20, 0.5), '${ids.h}', 'volume', 60, 1));
      A.seek(st + 40); await wait(300);
      // A point on the drawn curve at clip frame 40 (where the playhead is).
      const el = q('[data-clip="${ids.h}"]'); const hit = el.querySelector('.vol-hit');
      const pxPerTick = el.getBoundingClientRect().width / c.ops.clipDuration(clip('${ids.h}'));
      const pts = hit.getAttribute('points').split(' ').map(p => p.split(',').map(Number));
      const [px, py] = pts.reduce((b, p) => Math.abs(p[0] - 40 * pxPerTick) < Math.abs(b[0] - 40 * pxPerTick) ? p : b);
      const sr = el.querySelector('.vol-band svg').getBoundingClientRect();
      return { pts: pts.length, before: c.ops.propValueAt(clip('${ids.h}'), 'volume', 40), from: { x: sr.left + px, y: sr.top + py } };`);
    await app.drag(kv.from, { x: kv.from.x, y: kv.from.y - 4 });
    const kv2 = await app.evaluate(`${C} const cl = clip('${ids.h}'); const r = { keys: cl.keyframes.volume.map(k => [k.t, +k.v.toFixed(3)]) }; A.undo(); A.undo(); await wait(150); return r;`);
    log('Volume line follows keyframed volume, and dragging it sets a keyframe at the playhead', kv.pts > 10 && kv2.keys.length === 3 && kv2.keys.some(([t, v]) => t === 40 && v > kv.before), { ...kv, ...kv2 });

    // ── Player: rulers, a guide dragged out of the ruler, safe zone, zoom, performance quality.
    const pv = await app.evaluate(`${C}
      A.select(null); A.setPlayerView({ rulers: true, safeZone: true }); await wait(300);
      const ruler = q('.ruler.top'); const canvas = q('.preview-canvas');
      return { ruler: !!ruler, safe: !!q('.safe-zone'), from: { x: centre(ruler).x, y: centre(ruler).y }, to: centre(canvas) };`);
    await app.drag(pv.from, pv.to);
    const pv2 = await app.evaluate(`${C}
      const guides = S().player.guides;
      A.setPlayerView({ zoom: 0.5 }); await wait(400);
      const cssW = q('.preview-canvas').getBoundingClientRect().width;
      A.setPlayerView({ half: true }); await wait(300);
      const backing = q('.preview-canvas').width;
      A.setPlayerView({ zoom: 0, half: false, safeZone: false }); await wait(300);
      return { guides, cssW, backing, guideEls: qa('.guide.h').length };`);
    log('Player: rulers, a guide dragged from the ruler, safe zone, 50% zoom and half-resolution preview', pv.ruler && pv.safe && pv2.guides.y.length === 1 && Math.abs(pv2.guides.y[0] - 640) < 40 && pv2.cssW === 360 && pv2.backing === 180 && pv2.guideEls === 1, { ...pv, ...pv2 });
    await app.shot('panels-player-rulers');

    // ── Rotate handle and snapping on the canvas.
    const sb = await app.evaluate(`${C}
      A.setPlayerView({ rulers: false, guides: { x: [], y: [] } });
      A.apply('scale', d => c.ops.updateClip(d, '${ids.m}', { transform: { scale: 0.6 } }));
      A.select({ kind: 'clip', id: '${ids.m}' }); A.seek(40); await wait(500);
      return { handle: centre(q('.rot-handle')), box: centre(q('.sel-box')) };`);
    await app.drag(sb.box, { x: sb.box.x + 4, y: sb.box.y + 3 });
    const snapped = await app.evaluate(`${C} return { ...clip('${ids.m}').transform };`);
    await app.drag(sb.box, { x: sb.box.x + 4, y: sb.box.y }, 1);
    const free = await app.evaluate(`${C} return { ...clip('${ids.m}').transform };`);
    await app.evaluate(`${C} A.apply('centre', d => c.ops.updateClip(d, '${ids.m}', { transform: { x: 0.5, y: 0.5 } })); await wait(300); return true;`);
    const rh = await app.evaluate(`${C} return centre(q('.rot-handle'));`);
    await app.drag(rh, { x: rh.x + 80, y: rh.y - 30 });
    const rotated = await app.evaluate(`${C} const r = clip('${ids.m}').transform.rotation; A.apply('r0', d => c.ops.updateClip(d, '${ids.m}', { transform: { rotation: 0 } })); return r;`);
    log('Canvas: moving near the centre snaps to it (Alt turns snapping off); the round handle rotates', snapped.x === 0.5 && snapped.y === 0.5 && free.x > 0.5 && Math.abs(rotated) > 10, { snapped, free: free.x, rotated });

    // ── Animation tab (CapCut's In / Out / Combo): galleries, moving previews, duration, timeline bands.
    const an = await app.evaluate(`${C}
      A.select({ kind: 'clip', id: '${ids.m}' }); await wait(300);
      await tab('.insp-tabs', 'Animation');
      const tabs = qa('.insp-tabs [role=tab]').map(t => t.textContent);
      const subs = qa('.anim-panel').length ? qa('.sub-tabs [role=tab]').map(t => t.textContent) : [];
      const inTiles = qa('.anim-gallery .tile').length;
      byLabel('Use Slide from left').focus(); await wait(200);
      const moving = q('[data-anim="in-slide-left"] .anim-stage').getAnimations().length;
      byLabel('Use Slide from left').click(); await wait(250);
      await tab('.sub-tabs', 'Out');
      byLabel('Use Fade out').click(); await wait(250);
      await type(byLabel('Duration value'), '0.8');
      const afterOut = { ...clip('${ids.m}').anim };
      const bands = qa('[data-clip="${ids.m}"] .anim-band').map(b => ({ cls: b.className, w: Math.round(b.getBoundingClientRect().width) }));
      const clipW = Math.round(q('[data-clip="${ids.m}"]').getBoundingClientRect().width);
      await tab('.sub-tabs', 'Combo');
      byLabel('Use Sway').click(); await wait(250);
      const combo = { ...clip('${ids.m}').anim };
      A.undo(); await wait(200);
      const undone = { ...clip('${ids.m}').anim };
      await tab('.sub-tabs', 'In');
      return { tabs, subs, inTiles, moving, afterOut, bands, clipW, combo, undone };`);
    log(
      'Animation tab: In / Out / Combo galleries; tiles move on hover; choosing one sets it',
      JSON.stringify(an.tabs) === JSON.stringify(['Video', 'Audio', 'Speed', 'Animation', 'Adjust']) &&
        JSON.stringify(an.subs) === JSON.stringify(['In', 'Out', 'Combo']) &&
        an.inTiles === 14 &&
        an.moving === 1 &&
        an.afterOut.in?.kind === 'in-slide-left' &&
        an.afterOut.in?.durationTicks === 15 &&
        an.afterOut.out?.kind === 'out-fade' &&
        an.afterOut.out?.durationTicks === 24,
      an,
    );
    log(
      'Animation lengths show on the clip; a combo replaces In and Out, and Undo brings them back',
      an.bands.length === 2 &&
        an.bands.some((b) => /in/.test(b.cls) && Math.abs(b.w - (an.clipW * 15) / 90) <= 2) &&
        an.bands.some((b) => /out/.test(b.cls) && Math.abs(b.w - (an.clipW * 24) / 90) <= 2) &&
        an.combo.combo?.kind === 'combo-sway' &&
        !an.combo.in &&
        !an.combo.out &&
        an.undone.in?.kind === 'in-slide-left' &&
        an.undone.out?.kind === 'out-fade',
      { bands: an.bands, clipW: an.clipW, combo: an.combo, undone: an.undone },
    );
    await app.shot('panels-animation');
    // For the pixel comparison: meadow keeps its slide-in (not the fade-out, so the push stays
    // visible); harbor spins out before its dip into pulse.
    await app.evaluate(`${C}
      A.apply('no fade', d => c.ops.setClipAnimation(d, '${ids.m}', 'out', null));
      A.apply('spin', d => c.ops.setClipAnimation(d, '${ids.h}', 'out', { kind: 'out-spin', durationTicks: 20 }));
      await tab('.insp-tabs', 'Video'); return true;`);

    // ── Looks for the pixel comparison: canvas colour, the new sliders, adjustment layers.
    await app.evaluate(`${C}
      A.apply('canvas', d => c.ops.updateClip(d, '${ids.m}', { canvas: { kind: 'color', color: '#2040ff' } }));
      A.apply('sliders', d => c.ops.updateClip(d, '${ids.h}', { color: { whites: 0.35, blacks: -0.25, brilliance: 0.4, fade: 0.2, sharpen: 0.6, clarity: 0.5, vignette: -0.5 } }));
      A.select(null); return true;`);

    // ── Export dialog: name + folder, Video + GIF + Captions in one go.
    const outDir = join(work, 'dialog');
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    const dlg = await app.evaluate(`${C}
      A.openExport(); await wait(500);
      await type(q('#ex-name'), 'panels-dialog');
      await type(q('#ex-folder'), ${JSON.stringify(outDir)});
      const box = (title) => qa('.export-section').find(s => s.querySelector('.export-section-title').textContent === title).querySelector('input[type=checkbox]');
      if (!box('Video').checked) box('Video').click();
      if (!box('GIF').checked) box('GIF').click();
      if (!box('Captions').checked) box('Captions').click();
      if (box('Audio').checked) box('Audio').click();
      await wait(300);
      const summary = q('.export-summary').textContent;
      const sections = qa('.export-section-title').map(s => s.textContent);
      q('.modal-foot .btn.primary').click();
      for (let i = 0; i < 600 && !q('.export-done'); i++) await wait(500);
      const rows = qa('.done-list > li').map(li => ({ kind: li.querySelector('.done-kind').textContent, name: li.querySelector('.done-name').textContent, open: !!li.querySelector('.done-checks[open]') }));
      return { summary, sections, rows, note: S().export.note };`);
    await app.shot('panels-export-done');
    const gifPath = join(outDir, 'panels-dialog.gif');
    const srtPath = join(outDir, 'panels-dialog.srt');
    const gifFrames = existsSync(gifPath) ? Number(execFileSync(ffprobe, ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', gifPath]).toString().trim()) : 0;
    const srt = existsSync(srtPath) ? readFileSync(srtPath, 'utf8') : '';
    const projFrames = await app.evaluate(`${C} return D().project.durationTicks;`);
    log(
      'Export dialog: name + folder fields, Video/Audio/GIF/Captions sections, size estimate; exports MP4 + GIF + SRT together, all checks match',
      dlg.sections.join() === 'Video,Audio,GIF,Captions' &&
        /Size about/.test(dlg.summary) &&
        dlg.rows.map((r) => r.kind).join() === 'Video,GIF,Captions' &&
        dlg.rows.every((r) => !r.open) &&
        existsSync(join(outDir, 'panels-dialog.mp4')) &&
        gifFrames === Math.round((projFrames / 30) * 15) &&
        (srt.match(/-->/g) ?? []).length === 2,
      { ...dlg, gifFrames, projFrames, srtCues: (srt.match(/-->/g) ?? []).length },
    );
    await app.evaluate(`${C} A.closeExport(); return true;`);

    // ── Pixel comparison with a software H.264 export. High quality: Noir's strong contrast
    // magnifies compression noise, and this compares looks, not the encoder.
    const out = join(work, 'panels.mp4');
    rmSync(out, { force: true });
    const ex = await app.evaluate(`${C}
      const job = await A.startExport(${JSON.stringify(out)}, { quality: 'high', encoder: 'software' });
      return { state: job && job.state, frames: D().project.durationTicks, v: job && job.verification, note: S().export.note };`);
    log('Software export for the comparison succeeds', ex.state === 'succeeded' && ex.v?.videoFrames === ex.frames, ex.v ?? ex.note);
    const probes = await app.evaluate(`${C}
      const st = (id) => clip(id).startTicks;
      const grey = D().adjustments.find(a => a.name === 'Grey');
      return [
        { name: 'slide-in animation over a colour canvas', f: 7 },
        { name: 'colour canvas behind a scaled clip, Retro filter, Golden Hour layer', f: 40 },
        { name: 'spin-out animation', f: st('${ids.h}') + 78 },
        { name: 'Noir filter + whites/blacks/brilliance/fade/sharpen/clarity + lightening vignette', f: st('${ids.h}') + 40 },
        { name: 'push in from a repeated first frame, under the Golden Hour layer', f: st('${ids.h}') - 2 },
        { name: 'push, outgoing clip playing past its cut', f: st('${ids.h}') + 4 },
        { name: 'dip to black', f: st('${ids.p}') + 4 },
        { name: 'grey adjustment layer over a star-masked clip with a preset look', f: grey.startTicks + 15 },
        { name: 'star mask after the grey layer', f: grey.endTicks + 5 },
      ];`);
    for (const p of probes) {
      const d = await parity(app, ffmpeg, out, p.f);
      log(`Preview matches export: ${p.name} (frame ${p.f})`, d.meanDiff < 8 && d.farOffPct < 3, d);
    }

    // ── Save and reopen: adjustment layers, filters, canvas and masks survive.
    const proj = join(work, 'panels.clipyard');
    const rt = await app.evaluate(`${C}
      await A.writeProject(${JSON.stringify(proj)});
      const before = c.serialize();
      await A.openProjectPath(${JSON.stringify(proj)});
      const strip = (s) => s.replace(/"savedAt": "[^"]+"/, '');
      return { same: strip(before) === strip(c.serialize()), layers: D().adjustments.length, filters: D().clips.filter(x => x.filter).length };`);
    log('Save → reopen keeps adjustment layers, filters, canvas colour and masks', rt.same && rt.layers === 2 && rt.filters === 2, rt);

    // ── 2K canvas: the New project form offers 720p / 1080p / 2K; a 16:9 2K project exports at 2560×1440.
    const k2 = await app.evaluate(`${C}
      await A.closeProject(); await wait(500);
      const radios = () => qa('[role=radiogroup][aria-label=Resolution] [role=radio]');
      const labels = radios().map(b => b.textContent);
      qa('.aspect-tile').find(b => b.querySelector('.aspect-label').textContent === '16:9').click(); await wait(150);
      radios().find(b => b.textContent === '2K').click(); await wait(150);
      const title = radios().find(b => b.textContent === '2K').title;
      const hint = qa('.field-hint').map(p => p.textContent).find(t => /canvas/.test(t));
      await type(q('#np-name'), '2K canvas');
      qa('button').find(b => b.textContent === 'Create project').click();
      for (let i = 0; i < 40 && S().screen !== 'editor'; i++) await wait(250);
      await wait(400);
      const picked = q('.inspector [aria-label=Resolution] [aria-checked=true]')?.textContent;
      const [harborId] = await A.importPaths(${JSON.stringify([harbor])});
      A.addAssetToTimeline(harborId); await wait(300);
      return { labels, title, hint, picked, size: [D().project.width, D().project.height] };`);
    const k2Out = join(work, 'panels-2k.mp4');
    rmSync(k2Out, { force: true });
    const k2Job = await app.evaluate(`${C}
      const job = await A.startExport(${JSON.stringify(k2Out)}, { quality: 'draft', encoder: 'software', range: { startTicks: 0, endTicks: 30 } });
      return { state: job && job.state, note: S().export.note };`);
    const k2Probe = existsSync(k2Out) ? execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', k2Out]).toString().trim() : '';
    log(
      'New project offers 720p / 1080p / 2K; a 16:9 2K project is 2560×1440 and exports at that size',
      k2.labels.join() === '720p,1080p,2K' && k2.title === '2560×1440' && /^2560×1440 canvas/.test(k2.hint ?? '') && k2.picked === '2K' && k2.size.join() === '2560,1440' && k2Job.state === 'succeeded' && k2Probe === '2560,1440',
      { ...k2, job: k2Job, probe: k2Probe },
    );
    await app.shot('panels-2k');
  } finally {
    await app.close();
  }
  writeFileSync(join(work, 'report.json'), JSON.stringify(report, null, 2));
  console.log(report.ok ? '\nALL PANELS CHECKS PASSED' : '\nSOME CHECKS FAILED');
  process.exit(report.ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
