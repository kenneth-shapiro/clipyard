// Drives the REAL Clipyard desktop app through the Tier 2 batch A features — keyframes (position,
// scale, rotation, opacity, volume), colour adjustments and a .cube LUT, chroma key with the
// eyedropper, masks, blurred backgrounds, the clip inspector tabs, and the new export options
// (resolution, frame rate, HEVC on a graphics card, range, sound-only) — then compares preview
// frames with exported frames pixel by pixel.
//
//   node --experimental-websocket scripts/app-batchA.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>
//
// Needs the test build (`npm run app:build:test`).
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [exe, work, cli] = process.argv.slice(2);
if (!exe || !work || !cli) {
  console.error('usage: app-batchA.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>');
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
  // A fixed page size, never bigger than the real window (a bigger page is cropped on screen).
  const real = await evaluate(`return { w: window.innerWidth, h: window.innerHeight };`);
  await send('Emulation.setDeviceMetricsOverride', { width: Math.min(1600, real.w), height: Math.min(1000, real.h), deviceScaleFactor: 1, mobile: false });
  return {
    evaluate,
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

const C = 'const c = window.__clipyard; const A = c.actions; const S = () => c.store.get(); const D = () => S().history.present; const clip = (id) => D().clips.find(x => x.id === id);';

/** Mean difference between the preview canvas at frame `f` and the exported frame `n` of `file`. */
async function parity(app, ffmpeg, file, f, n = f) {
  const png = join(work, `frame-${n}-${Date.now()}.png`);
  execFileSync(ffmpeg, ['-hide_banner', '-v', 'error', '-y', '-i', file, '-vf', `select=eq(n\\,${n})`, '-fps_mode', 'passthrough', '-frames:v', '1', png]);
  return app.evaluate(`${C}
    A.select(null);
    A.seek(${f});
    await new Promise(r => setTimeout(r, 1800));
    const pc = document.querySelector('.preview-canvas');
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
  const app = await launch(9371);
  try {
    const ffmpeg = await app.evaluate(`return window.__clipyard.store.get().ffmpeg.tools.ffmpeg;`);
    // A green-screen clip (a grey box moving across chroma green) and a warm 3×3×3 LUT.
    const green = join(work, 'greenscreen.mp4');
    execFileSync(ffmpeg, [
      '-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=0x00b140:s=1280x720:r=30:d=4',
      '-f', 'lavfi', '-i', 'color=c=0x9a8f86:s=360x360:r=30:d=4',
      '-filter_complex', "[0][1]overlay=x='200+120*t':y=180:shortest=1",
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', green,
    ]);
    const lut = join(work, 'warm.cube');
    let cube = 'TITLE "Warm"\nLUT_3D_SIZE 3\n';
    for (let b = 0; b < 3; b++) for (let g = 0; g < 3; g++) for (let r = 0; r < 3; r++) cube += `${Math.min(1, (r / 2) * 1.08 + 0.03).toFixed(4)} ${((g / 2) * 0.98).toFixed(4)} ${((b / 2) * 0.82).toFixed(4)}\n`;
    writeFileSync(lut, cube);

    // ── Build: animated meadow over a blurred background; graded harbor with a keyed, masked
    // green-screen clip above it; an animated pulse that wipes in; music with a volume curve.
    const ids = await app.evaluate(`${C}
      c.store.set({ recovery: null }); localStorage.setItem("clipyard.projectsFolder", ${JSON.stringify(join(work, "projects"))});
      await A.newProject({ name: 'Batch A', aspect: '9:16', resolution: '720p', fps: 30 });
      const [meadowId, harborId, pulseId, greenId, musicId] = await A.importPaths(${JSON.stringify([meadow, harbor, pulse, green, music])});
      A.addAssetToTimeline(meadowId); const a = D().clips.find(x => x.assetId === meadowId).id;
      A.apply('trim', d => c.ops.trimClipEnd(d, a, 90));
      A.addAssetToTimeline(harborId); const b = D().clips.find(x => x.assetId === harborId).id;
      A.apply('trim', d => c.ops.trimClipEnd(d, b, 180));
      A.apply('fill', d => c.ops.fitClip(d, b, 'fill'));
      A.addAssetToTimeline(pulseId); const p = D().clips.find(x => x.assetId === pulseId).id;
      A.apply('trim', d => c.ops.trimClipEnd(d, p, 270));
      const overlay = D().tracks.find(t => t.kind === 'video' && t.order === 1).id;
      A.addAssetToTimeline(greenId, { trackId: overlay, atTicks: 90 }); const g = D().clips.find(x => x.assetId === greenId).id;
      A.apply('trim', d => c.ops.trimClipEnd(d, g, 180));
      A.addAssetToTimeline(musicId); const mu = D().clips.find(x => x.assetId === musicId).id;
      A.apply('end', d => c.ops.endWithVideo(d, mu));
      return { a, b, p, g, mu, greenId };`);

    // Keyframes through the same paths the inspector uses: the diamond, then edits at the playhead.
    const kf = await app.evaluate(`${C}
      A.select({ kind: 'clip', id: '${ids.a}' });
      A.seek(0);
      for (const prop of ['scale', 'x', 'rotation', 'opacity']) A.toggleKeyframeAtPlayhead('${ids.a}', prop);
      A.apply('kf', d => c.ops.updateClip(d, '${ids.a}', { transform: { scale: 0.6, x: 0.3, rotation: -15 }, opacity: 0.4 }, 0));
      A.seek(80);
      A.apply('kf', d => c.ops.updateClip(d, '${ids.a}', { transform: { scale: 1.3, x: 0.7, rotation: 15 }, opacity: 1 }, 80));
      A.apply('ease', d => c.ops.setKeyframeEase(d, '${ids.a}', 'scale', 0, 'smooth'));
      A.apply('bg', d => c.ops.updateClip(d, '${ids.a}', { canvas: { kind: 'blur', blur: 2 } }));
      A.seek(40);
      A.jumpToKeyframe('${ids.a}', 1);
      const jumped = Math.round(c.playheadStore.get().frame);
      const cl = clip('${ids.a}');
      return { scale: cl.keyframes.scale.map(k => [k.t, k.v, k.ease]), x: cl.keyframes.x.length, op: cl.keyframes.opacity.length, fixedScale: cl.transform.scale, jumped };`);
    log('Keyframes: diamond adds one, edits at the playhead add more, curves and navigation', JSON.stringify(kf.scale) === JSON.stringify([[0, 0.6, 'smooth'], [80, 1.3, 'linear']]) && kf.x === 2 && kf.op === 2 && kf.jumped === 80, kf);

    // Pulse: scale animation plus a wipe in from harbor (an animated clip being wiped).
    await app.evaluate(`${C}
      A.apply('wipe', d => c.ops.setTransition(d, '${ids.p}', 12, { kind: 'wipe', direction: 'right' }));
      const st = clip('${ids.p}').startTicks;
      A.seek(st);
      A.toggleKeyframeAtPlayhead('${ids.p}', 'scale');
      A.apply('kf', d => c.ops.updateClip(d, '${ids.p}', { transform: { scale: 0.7 } }, 0));
      A.apply('kf', d => c.ops.setKeyframe(d, '${ids.p}', 'scale', 60, 1.2));
      A.apply('vol', d => c.ops.setKeyframe(d, '${ids.mu}', 'volume', 0, 0.2));
      A.apply('vol', d => c.ops.setKeyframe(d, '${ids.mu}', 'volume', 90, 1));
      return true;`);

    // Colour and LUT on harbor.
    const look = await app.evaluate(`${C}
      const ok = await A.loadLutTable(${JSON.stringify(lut)});
      A.apply('look', d => c.ops.updateClip(d, '${ids.b}', { color: { contrast: 0.3, saturation: 0.35, temperature: 0.4, shadows: 0.2, vignette: 0.6 }, lut: { path: ${JSON.stringify(lut)}, name: 'warm', intensity: 0.7 } }));
      return { ok, status: S().lutStatus[${JSON.stringify(lut)}], table: c.lutTables.get(${JSON.stringify(lut)})?.size };`);
    log('LUT loads (3×3×3) and applies with intensity', look.ok && look.status.state === 'ready' && look.table === 3, look);

    // Chroma key: the eyedropper picks the green from the preview; then a feathered ellipse mask.
    const key = await app.evaluate(`${C}
      A.apply('key', d => c.ops.updateClip(d, '${ids.g}', { chromaKey: { color: '#ff00ff' } }));
      A.seek(100);
      await new Promise(r => setTimeout(r, 1500));
      A.startPicking('${ids.g}');
      const picking = !!S().picking;
      const comp = c.buildComposition(D());
      // Top-left corner of the green clip (fit inside the 720×1280 canvas): always background green.
      const l = comp.video.find(v => v.clipId === '${ids.g}');
      const ok = A.pickKeyColorAt(l.rect.x + 12, l.rect.y + 12);
      A.apply('mask', d => c.ops.updateClip(d, '${ids.g}', { mask: { shape: 'ellipse', width: 0.7, height: 0.9, feather: 0.15 } }));
      return { picking, ok, color: clip('${ids.g}').chromaKey.color, after: S().picking };`);
    const [kr, kg, kb] = [1, 3, 5].map((i) => parseInt(key.color.slice(i, i + 2), 16));
    log('Eyedropper picks the green-screen colour from the preview', key.picking && key.ok && !key.after && kr < 30 && kg > 150 && kg < 200 && kb > 40 && kb < 90, key);

    // Inspector: tabs and keyframe diamonds.
    // Tabs follow CapCut: Video (Basic / Remove BG / Mask), Audio, Speed, Animation, Adjust.
    const tab = (sel, name) => `[...document.querySelectorAll('${sel} [role=tab]')].find(b => b.textContent === '${name}').click(); await new Promise(r => setTimeout(r, 300));`;
    const ui = await app.evaluate(`${C}
      A.select({ kind: 'clip', id: '${ids.a}' });
      A.seek(80);
      await new Promise(r => setTimeout(r, 400));
      ${tab('.insp-tabs', 'Video')} ${tab('.sub-tabs', 'Basic')}
      const tabs = [...document.querySelectorAll('.insp-tabs [role=tab]')].map(t => t.textContent);
      const subs = [...document.querySelectorAll('.sub-tabs [role=tab]')].map(t => t.textContent);
      const diamonds = document.querySelectorAll('.kf-btn').length;
      const filled = document.querySelectorAll('.kf-btn.on').length;
      const nav = document.querySelectorAll('.kf-nav').length;
      const bar = !!document.querySelector('.kf-bar');
      return { tabs, subs, diamonds, filled, nav, bar };`);
    log(
      'Inspector shows Video / Audio / Speed / Animation / Adjust tabs, Basic / Remove BG / Mask, and ◀◆▶ keyframe controls',
      JSON.stringify(ui.tabs) === JSON.stringify(['Video', 'Audio', 'Speed', 'Animation', 'Adjust']) && JSON.stringify(ui.subs) === JSON.stringify(['Basic', 'Remove BG', 'Mask']) && ui.diamonds === 4 && ui.filled === 4 && ui.nav === 8 && ui.bar,
      ui,
    );
    await app.shot('batchA-video-tab');
    for (const [id, main, sub, shot] of [[ids.g, 'Video', 'Remove BG', 'removebg'], [ids.g, 'Video', 'Mask', 'mask'], [ids.b, 'Adjust', null, 'adjust']]) {
      await app.evaluate(`${C} A.select({ kind: 'clip', id: '${id}' }); A.seek(clip('${id}').startTicks + 20); await new Promise(r => setTimeout(r, 300)); ${tab('.insp-tabs', main)} ${sub ? tab('.sub-tabs', sub) : ''} return true;`);
      await app.shot(`batchA-${shot}-tab`);
    }
    await app.evaluate(`${C} ${tab('.insp-tabs', 'Video')} ${tab('.sub-tabs', 'Basic')} A.select(null); return true;`);

    // ── Export 1: everything, software H.264 at project size, for the pixel comparison.
    const out1 = join(work, 'batchA.mp4');
    rmSync(out1, { force: true });
    const ex1 = await app.evaluate(`${C}
      const job = await A.startExport(${JSON.stringify(out1)}, { quality: 'standard', encoder: 'software' });
      return { state: job && job.state, v: job && job.verification, frames: D().project.durationTicks, note: S().export.note, warnings: S().export.outcome && S().export.outcome.warnings };`);
    const v1 = ex1.v ?? {};
    log('Export with keyframes, looks, LUT, key, mask and blurred background succeeds', ex1.state === 'succeeded' && existsSync(out1) && (ex1.warnings ?? []).length === 0, ex1.note ?? `${v1.sizeBytes} bytes`);
    log('Export frames match the project', v1.videoFrames === ex1.frames && Math.abs(v1.audioDurationSec - ex1.frames / 30) <= 0.0215, v1);

    const probes = await app.evaluate(`${C}
      const st = (id) => clip(id).startTicks;
      return [
        { name: 'keyframes start (small, faded, blurred background)', f: 4 },
        { name: 'keyframes mid-animation', f: 45 },
        { name: 'keyframes end', f: 85 },
        { name: 'graded + LUT + vignette under a keyed, masked clip', f: 130 },
        { name: 'wipe into an animated clip, before the cut', f: st('${ids.p}') - 3 },
        { name: 'wipe into an animated clip, after the cut', f: st('${ids.p}') + 3 },
        { name: 'scale keyframes after the wipe', f: st('${ids.p}') + 40 },
      ];`);
    for (const p of probes) {
      const d = await parity(app, ffmpeg, out1, p.f);
      log(`Preview matches export: ${p.name} (frame ${p.f})`, d.meanDiff < 8 && d.farOffPct < 3, d);
    }
    // The key removes the green but keeps the grey subject: sample the export where the box is at frame 130.
    const keyed = await app.evaluate(`${C}
      const l = c.buildComposition(D()).video.find(v => v.clipId === '${ids.g}');
      const t = (130 - l.startTicks) / 30;
      const sx = l.rect.w / 1280;
      // Subject: the box centre. Background: green inside the mask, right of the box.
      return { bx: Math.round(l.rect.x + (200 + 120 * t + 180) * sx), by: Math.round(l.rect.y + 360 * sx), gx: Math.round(l.rect.x + 1000 * sx), gy: Math.round(l.rect.y + 360 * sx) };`);
    const px = (x, y) => [...execFileSync(ffmpeg, ['-hide_banner', '-v', 'error', '-i', out1, '-vf', `select=eq(n\\,130),format=rgb24,crop=1:1:${x}:${y}`, '-fps_mode', 'passthrough', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])];
    const box = px(keyed.bx, keyed.by);
    const bg = px(keyed.gx, keyed.gy);
    const far = (c, ref) => Math.abs(c[0] - ref[0]) + Math.abs(c[1] - ref[1]) + Math.abs(c[2] - ref[2]) > 60;
    const keyGreen = [[0, 177, 64], [0, 153, 62]];
    log(
      'Chroma key keeps the subject and removes the green (export)',
      Math.abs(box[0] - 154) + Math.abs(box[1] - 143) + Math.abs(box[2] - 134) < 45 && keyGreen.every((g) => far(bg, g)),
      { subject: box, background: bg },
    );
    await app.evaluate(`${C} A.seek(130); return true;`);
    await sleep(1200);
    await app.shot('batchA-keyed-preview');

    // ── Export 2: HEVC on the graphics card (when there is one), 1080p, 60 fps, a range.
    const enc = await app.evaluate(`${C} return await A.loadEncoders();`);
    const gpu = (enc?.video ?? []).find((e) => /^hevc_(nvenc|amf|qsv)$/.test(e)) ?? null;
    log('Encoder probe lists what works here', Array.isArray(enc?.video) && enc.video.includes('libx264'), enc);
    const out2 = join(work, 'range-hevc.mp4');
    rmSync(out2, { force: true });
    const ex2 = await app.evaluate(`${C}
      const job = await A.startExport(${JSON.stringify(out2)}, { quality: 'standard', codec: 'hevc', encoder: 'auto', resolution: 1080, fps: 60, range: { startTicks: 30, endTicks: 150 } });
      return { state: job && job.state, v: job && job.verification, note: S().export.note, encoder: S().export.outcome && S().export.outcome.encoder };`);
    const v2 = ex2.v ?? {};
    log(
      `Range export at 1080p / 60 fps in HEVC${gpu ? ` on the graphics card (${gpu})` : ' (software)'}`,
      ex2.state === 'succeeded' && v2.videoCodec === 'hevc' && v2.videoFrames === 240 && v2.width === 1080 && v2.height === 1920 && Math.abs(v2.fps - 60) < 0.01 && (!gpu || ex2.encoder === gpu),
      { ...v2, encoder: ex2.encoder, note: ex2.note },
    );

    // ── Export 3: sound only.
    const out3 = join(work, 'sound.mp3');
    rmSync(out3, { force: true });
    const ex3 = await app.evaluate(`${C}
      const job = await A.startExport(${JSON.stringify(out3)}, { format: 'mp3' });
      return { state: job && job.state, v: job && job.verification, frames: D().project.durationTicks, note: S().export.note };`);
    log('Sound-only MP3 export', ex3.state === 'succeeded' && ex3.v?.audioCodec === 'mp3' && ex3.v?.videoFrames === null && Math.abs(ex3.v.audioDurationSec - ex3.frames / 30) < 0.06, ex3.v ?? ex3.note);

    // ── Save and reopen: every batch A setting survives.
    const proj = join(work, 'batchA.clipyard');
    const rt = await app.evaluate(`${C}
      await A.writeProject(${JSON.stringify(proj)});
      const before = c.serialize();
      await A.openProjectPath(${JSON.stringify(proj)});
      const after = c.serialize();
      if (before !== after) {
        const a = before.split('\\n'), b = after.split('\\n');
        const i = a.findIndex((l, k) => l !== b[k]);
        if (i >= 0 && !/savedAt/.test(a[i])) return { same: false, at: i, before: a[i], after: b[i] };
      }
      const strip = (s) => s.replace(/"savedAt": "[^"]+"/, '');
      const g = D().clips.find(x => x.chromaKey);
      return { same: strip(before) === strip(after), key: !!g, mask: g && g.mask && g.mask.shape, kfs: D().clips.reduce((n, x) => n + Object.values(x.keyframes).reduce((m, t) => m + t.length, 0), 0) };`);
    log('Save → reopen keeps keyframes, looks, key and mask', rt.same && rt.key && rt.mask === 'ellipse' && rt.kfs === 12, rt);
  } finally {
    await app.close();
  }
  writeFileSync(join(work, 'report.json'), JSON.stringify(report, null, 2));
  console.log(report.ok ? '\nALL BATCH A CHECKS PASSED' : '\nSOME CHECKS FAILED');
  process.exit(report.ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
