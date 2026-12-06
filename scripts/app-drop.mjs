// Drives the REAL Clipyard desktop app through dropping media on the timeline: real pointer drags
// from the Media panel (lined up on the main track, at the drop point on other tracks, with the
// preview of where the clip lands) and files dropped from the computer (imported, then added where
// they were dropped; already-imported files are reused; dropped off the timeline they are only
// imported).
//
//   node --experimental-websocket scripts/app-drop.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>
//
// Needs the test build (`npm run app:build:test`). Files dropped from the computer arrive through
// Tauri's drag-and-drop event, which a script can't produce; the suite calls the same handler with
// the drop point.
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [exe, work, cli] = process.argv.slice(2);
if (!exe || !work || !cli) {
  console.error('usage: app-drop.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>');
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
  // A fixed page size, never bigger than the real window.
  const real = await evaluate(`return { w: window.innerWidth, h: window.innerHeight };`);
  const size = { w: Math.min(1600, real.w), h: Math.min(1000, real.h) };
  await send('Emulation.setDeviceMetricsOverride', { width: size.w, height: size.h, deviceScaleFactor: 1, mobile: false });
  /** One raw mouse event (pointer events, as a person would make them). */
  const mouse = async (type, p, buttons = 0) => {
    await send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 });
    await sleep(40);
  };
  return {
    evaluate,
    mouse,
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

// Shared helpers inside the page.
const C = `const c = window.__clipyard; const A = c.actions; const S = () => c.store.get(); const D = () => S().history.present;
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const q = (sel) => document.querySelector(sel);
  const qa = (sel) => [...document.querySelectorAll(sel)];
  const track = (name) => D().tracks.find(t => t.name === name).id;
  const onTrack = (name) => c.ops.trackClips(D(), track(name)).map(x => ({ id: x.id, asset: x.assetId, start: x.startTicks, end: c.ops.clipEnd(x) }));
  const ppt = () => S().zoom / D().project.fps;
  /** Page point over a track's row at time t (scrolled into view first). */
  const at = (name, t) => { const el = q('[data-lane="' + track(name) + '"]'); el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); return { x: r.left + t * ppt(), y: r.top + r.height / 2 }; };
  const row = (path) => { const li = qa('.asset-list .asset').find(x => x.title === path); li.scrollIntoView({ block: 'nearest' }); const r = li.getBoundingClientRect(); return { x: r.left + 40, y: r.top + r.height / 2 }; };`;

async function main() {
  const samples = JSON.parse(execFileSync(cli, ['samples', join(work, 'media')]).toString()).result;
  const [harbor, pulse, meadow, music] = samples.media;
  const fresh = join(work, 'media', 'pulse-copy.mp4');
  copyFileSync(pulse, fresh);
  const app = await launch(9381);
  try {
    // ── Main track: harbor | pulse. Meadow stays on the computer for the file-drop checks.
    const base = await app.evaluate(`${C}
      c.store.set({ recovery: null }); localStorage.setItem("clipyard.projectsFolder", ${JSON.stringify(join(work, "projects"))});
      await A.newProject({ name: 'Drops', aspect: '16:9', resolution: '720p', fps: 30 });
      const [harborId, pulseId, musicId] = await A.importPaths(${JSON.stringify([harbor, pulse, music])});
      A.addAssetToTimeline(harborId); A.addAssetToTimeline(pulseId);
      c.store.set({ leftTab: 'media' });
      await wait(300);
      // About 60 % of the timeline's width shows the edit, so there is room after it.
      const view = q('.tl-scroll').clientWidth - 132;
      c.store.set({ zoom: (view * 0.6) / (D().project.durationTicks / D().project.fps) });
      A.select(null);
      await wait(300);
      const [h, p] = onTrack('Main');
      return { harborId, pulseId, musicId, H: h.end, P: p.end - p.start, pulseClip: p.id, ppt: ppt() };`);
    const { H, P, ppt } = base;
    const near = (a, b, tol = 1) => Math.abs(a - b) <= tol;

    // A real drag from the Media panel, holding over the target to look at the preview, then letting go.
    const dragRow = async (path, lane, t, look = '', shot = '') => {
      const from = await app.evaluate(`${C} return row(${JSON.stringify(path)});`);
      const to = await app.evaluate(`${C} return at(${JSON.stringify(lane)}, ${t});`);
      await app.mouse('mouseMoved', from);
      await app.mouse('mousePressed', from, 1);
      for (let i = 1; i <= 12; i++) await app.mouse('mouseMoved', { x: from.x + ((to.x - from.x) * i) / 12, y: from.y + ((to.y - from.y) * i) / 12 }, 1);
      await sleep(150);
      const seen = look ? await app.evaluate(`${C} ${look}`) : null;
      if (shot) await app.shot(shot);
      await app.mouse('mouseReleased', to, 0);
      await sleep(300);
      return seen;
    };
    const lookPreview = `const main = q('[data-lane="' + track('Main') + '"]'); const ghost = q('.drop-ghost'); const lane = ghost && ghost.closest('[data-lane]');
      return { ghostLeft: ghost ? parseFloat(ghost.style.left) : null, ghostTrack: lane ? D().tracks.find(t => t.id === lane.dataset.lane).name : null,
        here: qa('.tl-lane.drop-here').map(l => D().tracks.find(t => t.id === l.dataset.lane).name),
        pulseLeft: parseFloat(main.querySelector('[data-clip="${base.pulseClip}"]')?.style.left ?? 'NaN') };`;

    // ── 1. Dropped on main past the end: lines up with the last clip.
    const p1 = await dragRow(pulse, 'Main', H + P + 60, lookPreview, 'drop-preview-end');
    const r1 = await app.evaluate(`${C} const m = onTrack('Main'); const sel = S().selection; A.undo(); await wait(200); return { main: m, sel, after: onTrack('Main').length };`);
    log(
      'Panel → main, past the end: the preview and the clip line up with the last clip (no gap)',
      r1.main.length === 3 && r1.main[2].start === H + P && r1.main[2].asset === base.pulseId && r1.sel?.id === r1.main[2].id && near(p1.ghostLeft, (H + P) * ppt, 1.5) && p1.ghostTrack === 'Main' && p1.here.join() === 'Main' && r1.after === 2,
      { H, P, preview: p1, main: r1.main },
    );

    // ── 2. Dropped on the second half of the first clip: goes after it; the rest move along.
    const p2 = await dragRow(pulse, 'Main', Math.round(H * 0.75), lookPreview, 'drop-preview-insert');
    const r2 = await app.evaluate(`${C} const m = onTrack('Main'); A.undo(); await wait(200); return { main: m, back: onTrack('Main') };`);
    log(
      'Panel → main, over the second half of a clip: inserted after it, later clips move along (and the preview shows it)',
      r2.main.map((x) => x.start).join() === `0,${H},${H + P}` && r2.main[1].asset === base.pulseId && r2.main[2].id === base.pulseClip && near(p2.ghostLeft, H * ppt, 1.5) && near(p2.pulseLeft, (H + P) * ppt, 1.5) && r2.back.map((x) => x.start).join() === `0,${H}`,
      { preview: p2, main: r2.main },
    );

    // ── 3. Dropped on the overlay track: starts where it was dropped; main doesn't move.
    const t3 = Math.round(H * 0.5);
    const p3 = await dragRow(pulse, 'Overlay', t3, lookPreview);
    const r3 = await app.evaluate(`${C} const o = onTrack('Overlay'); const m = onTrack('Main'); A.undo(); await wait(200); return { overlay: o, main: m };`);
    log(
      'Panel → overlay track: the clip starts at the drop point and main stays put',
      r3.overlay.length === 1 && near(r3.overlay[0].start, t3) && r3.main.map((x) => x.start).join() === `0,${H}` && p3.ghostTrack === 'Overlay' && near(p3.ghostLeft, r3.overlay[0].start * ppt, 1.5),
      { t: t3, preview: p3, overlay: r3.overlay },
    );

    // ── 4. Music dropped on the main row goes on the music track at the drop point.
    const t4 = Math.round(H * 0.4);
    await dragRow(music, 'Main', t4);
    const r4 = await app.evaluate(`${C} const mu = onTrack('Music'); const m = onTrack('Main'); A.undo(); await wait(200); return { music: mu, main: m.length };`);
    log('Panel → main with a song: it goes on the music track at the drop point', r4.music.length === 1 && near(r4.music[0].start, t4) && r4.main === 2, r4);

    // ── 5. Hovering files from the computer: a marker shows where they'll start; the overlay steps aside.
    const onTl = await app.evaluate(`${C}
      c.store.set({ fileDrag: at('Main', ${H + P + 60}) }); await wait(200);
      const m = q('.drop-marker'); const lane = m && m.closest('[data-lane]');
      return { left: m ? parseFloat(m.style.left) : null, track: lane ? D().tracks.find(t => t.id === lane.dataset.lane).name : null, overlay: !!q('.drop-overlay'), here: qa('.tl-lane.drop-here').length };`);
    await app.shot('drop-hover-timeline');
    const hover = await app.evaluate(`${C}
      const onTl = ${JSON.stringify(onTl)};
      const pv = q('.preview-canvas').getBoundingClientRect();
      c.store.set({ fileDrag: { x: pv.left + pv.width / 2, y: pv.top + pv.height / 2 } }); await wait(200);
      const off = { marker: !!q('.drop-marker'), overlay: !!q('.drop-overlay'), text: q('.drop-overlay')?.textContent ?? '' };
      return { onTl, off };`);
    await app.shot('drop-hover-player');
    await app.evaluate(`${C} c.store.set({ fileDrag: null }); return true;`);
    log(
      'Files dragged over the timeline show an "Add here" marker where they will land; elsewhere the import overlay shows',
      hover.onTl.track === 'Main' && near(hover.onTl.left, (H + P) * ppt, 1.5) && !hover.onTl.overlay && hover.onTl.here === 1 && !hover.off.marker && hover.off.overlay && /timeline/.test(hover.off.text),
      hover,
    );

    // ── 6. A file from the computer dropped on main: imported, then lined up with the last clip.
    const r6 = await app.evaluate(`${C}
      const before = D().assets.length;
      await A.dropFiles(${JSON.stringify([meadow])}, at('Main', ${H + P + 90}));
      await wait(300);
      const m = onTrack('Main'); const asset = D().assets.find(a => a.localPath === ${JSON.stringify(meadow)});
      const sel = S().selection;
      A.undo(); await wait(200);
      return { added: D().assets.length - before, main: m, assetId: asset && asset.id, sel, afterUndo: { clips: onTrack('Main').length, kept: D().assets.some(a => a.localPath === ${JSON.stringify(meadow)}) } };`);
    log(
      'A file dropped from the computer on main is imported and lined up with the last clip; undo removes the clip, the import stays',
      r6.added === 1 && r6.main.length === 3 && r6.main[2].start === H + P && r6.main[2].asset === r6.assetId && r6.sel?.id === r6.main[2].id && r6.afterUndo.clips === 2 && r6.afterUndo.kept,
      r6,
    );

    // ── 7. An already-imported file dropped on the overlay track: reused, placed at the drop point, no notice.
    const t7 = Math.round(H * 0.3);
    const r7 = await app.evaluate(`${C}
      const before = D().assets.length; const toasts = S().toasts.length;
      await A.dropFiles(${JSON.stringify([harbor])}, at('Overlay', ${t7}));
      await wait(300);
      const o = onTrack('Overlay');
      const notes = S().toasts.slice(toasts).map(t => t.text ?? t.message ?? '');
      A.undo(); await wait(200);
      return { added: D().assets.length - before, overlay: o, notes, harbor: ${JSON.stringify(base.harborId)} };`);
    log(
      'An already-imported file dropped on the overlay track is reused and starts at the drop point',
      r7.added === 0 && r7.overlay.length === 1 && r7.overlay[0].asset === r7.harbor && near(r7.overlay[0].start, t7) && !r7.notes.some((n) => /already/.test(n)),
      r7,
    );

    // ── 8. Dropped on the player (not the timeline): imported only.
    const r8 = await app.evaluate(`${C}
      const before = D().assets.length; const clips = D().clips.length;
      const pv = q('.preview-canvas').getBoundingClientRect();
      await A.dropFiles(${JSON.stringify([fresh])}, { x: pv.left + pv.width / 2, y: pv.top + pv.height / 2 });
      await wait(300);
      return { added: D().assets.length - before, clips: D().clips.length - clips };`);
    log('A file dropped off the timeline is only imported', r8.added === 1 && r8.clips === 0, r8);

    // ── 9. Lined-up clips play across their cut with a picture on every frame. The next clip is
    // started a moment early; when the start-up estimate then shrank, it used to be paused and
    // restarted at the cut with a seek, and on large footage the background showed through (a gray
    // flash). Small sample files seek too fast to show it, so the check also watches the next clip's
    // video: once started early it must not be paused again before its cut. A high starting
    // estimate makes it shrink during the play.
    const r9 = await app.evaluate(`${C}
      const e = c.engine(); const res = [];
      const url = e.sources.get(${JSON.stringify(base.pulseId)}).url;
      const proto = HTMLMediaElement.prototype; const play = proto.play, pause = proto.pause; let events = [];
      proto.play = function () { if (this.src === url) events.push({ what: 'play', f: e.currentFrame }); return play.call(this); };
      proto.pause = function () { if (this.src === url && !this.paused) events.push({ what: 'pause', f: e.currentFrame }); return pause.call(this); };
      try {
        A.select(null);
        for (let i = 0; i < 4; i++) {
          e.pause(); A.seek(${H} - 30); await wait(1000);
          events = []; e.resetStats(); e.startLatency = 0.3; e.play(); await wait(1800); e.pause();
          const before = events.filter(x => x.f < ${H});
          const started = before.findIndex(x => x.what === 'play');
          const s = e.getStats();
          res.push({ blank: s.blankFrames, held: s.heldFrames, restarts: started < 0 ? 0 : before.slice(started).filter(x => x.what === 'pause').length, earlyStart: started >= 0 });
        }
      } finally { proto.play = play; proto.pause = pause; }
      return res;`);
    log(
      'Lined-up clips play across the cut with a picture on every frame; the next clip, started early, keeps running into its cut',
      r9.every((x) => x.blank === 0 && x.restarts === 0) && r9.some((x) => x.earlyStart),
      r9,
    );
  } finally {
    await app.close();
  }
  writeFileSync(join(work, 'report.json'), JSON.stringify(report, null, 2));
  console.log(report.ok ? '\nALL DROP CHECKS PASSED' : '\nSOME CHECKS FAILED');
  process.exit(report.ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
