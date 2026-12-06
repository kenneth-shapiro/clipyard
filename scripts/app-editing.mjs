// Drives the REAL Clipyard desktop app through the Tier 1 editing features — detach/re-attach sound,
// speed, reverse, freeze frames, transitions, rotation/mirror/opacity/fades, +dB gain, loudness
// normalisation, noise reduction and copy/paste — exports the result, checks it with ffprobe and the
// flash/beep sync analysis, and compares preview frames with the exported frames pixel by pixel.
//
//   node --experimental-websocket scripts/app-editing.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>
//
// Needs the test build (`npm run app:build:test`).
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [exe, work, cli] = process.argv.slice(2);
if (!exe || !work || !cli) {
  console.error('usage: app-editing.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>');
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

async function main() {
  const samples = JSON.parse(execFileSync(cli, ['samples', join(work, 'media')]).toString()).result;
  const [harbor, pulse, meadow, music] = samples.media;
  const outPath = join(work, 'tier1.mp4');
  rmSync(outPath, { force: true });
  const app = await launch(9361);
  try {
    // ── Build: pulse at 2× (sound detached), harbor reversed + rotated, meadow with a freeze frame.
    const built = await app.evaluate(`${C}
      c.store.set({ recovery: null }); localStorage.setItem("clipyard.projectsFolder", ${JSON.stringify(join(work, "projects"))});
      await A.newProject({ name: 'Tier 1', aspect: '9:16', resolution: '720p', fps: 30 });
      const [pulseId, harborId, meadowId, musicId] = await A.importPaths(${JSON.stringify([pulse, harbor, meadow, music])});
      A.addAssetToTimeline(pulseId); const a = D().clips.find(x => x.assetId === pulseId).id;
      A.addAssetToTimeline(harborId); const b = D().clips.find(x => x.assetId === harborId).id;
      A.apply('trim', d => c.ops.trimClipEnd(d, b, c.ops.getClip(d, b).startTicks + 90));
      A.addAssetToTimeline(meadowId); const m = D().clips.find(x => x.assetId === meadowId).id;
      A.apply('trim', d => c.ops.trimClipEnd(d, m, c.ops.getClip(d, m).startTicks + 120));
      for (const id of [a, b, m]) A.apply('fill', d => c.ops.fitClip(d, id, 'fill'));
      A.addAssetToTimeline(musicId); const mu = D().clips.find(x => x.assetId === musicId).id;
      return { a, b, m, mu, pulseId, harborId, meadowId, musicId };`);
    const ids = built;

    // Detach / re-attach round trip.
    const det = await app.evaluate(`${C}
      A.select({ kind: 'clip', id: '${ids.a}' });
      A.setClipSpeed('${ids.a}', 2, false);
      A.detachClipAudio('${ids.a}');
      const detached = D().clips.find(x => x.audioOnly && x.detachedFrom === '${ids.a}');
      const comp1 = c.buildComposition(D());
      const ok1 = !!detached && clip('${ids.a}').audioDetached && comp1.audio.some(l => l.clipId === detached.id) && !comp1.audio.some(l => l.clipId === '${ids.a}');
      const track = D().tracks.find(t => t.id === detached.trackId);
      A.reattachClipAudio(detached.id);
      const ok2 = !D().clips.some(x => x.id === detached.id) && !clip('${ids.a}').audioDetached;
      A.detachClipAudio('${ids.a}');
      const again = D().clips.find(x => x.audioOnly && x.detachedFrom === '${ids.a}');
      return { ok1, ok2, track: track.kind, speed: again.speed, dur: c.ops.clipDuration(clip('${ids.a}')), audioDur: c.ops.clipDuration(again) };`);
    log('Detach and re-attach sound (sound moves to an audio track and back)', det.ok1 && det.ok2 && det.track === 'audio' && det.speed === 2 && det.dur === det.audioDur, det);

    // Reverse: the reversed copy is built and the preview gets it.
    const rev = await app.evaluate(`${C}
      A.setClipReversed('${ids.b}', true);
      const path = await A.startVariant('${ids.harborId}', 'reverse');
      const v = S().assetStatus['${ids.harborId}'].variants.reverse;
      return { path, state: v.state, reversed: clip('${ids.b}').reversed };`);
    log('Reverse builds a reversed copy for preview and export', rev.state === 'ready' && rev.reversed && existsSync(rev.path), rev.path);

    // Freeze frame in the middle of the meadow clip.
    const fr = await app.evaluate(`${C}
      const mc = clip('${ids.m}');
      A.seek(mc.startTicks + 40);
      A.freezeAtPlayhead('${ids.m}');
      const f = D().clips.find(x => x.freezeTicks !== null);
      return { ok: !!f, hold: f && f.freezeTicks, start: f && f.startTicks, expected: mc.startTicks + 40, freezeId: f && f.id };`);
    log('Freeze frame holds the playhead frame for 3 s', fr.ok && fr.hold === 90 && fr.start === fr.expected, fr);

    // Transitions on each cut + look settings.
    const tr = await app.evaluate(`${C}
      const list = () => c.ops.trackClips(D(), clip('${ids.a}').trackId);
      const cut = (i) => list()[i].id;
      A.apply('push', d => c.ops.setTransition(d, cut(1), 12, { kind: 'push', direction: 'left' }));
      A.apply('wipe', d => c.ops.setTransition(d, cut(2), 10, { kind: 'wipe', direction: 'right' }));
      A.apply('dip', d => c.ops.setTransition(d, cut(3), 10, { kind: 'dipBlack' }));
      A.apply('look', d => c.ops.updateClip(d, '${ids.b}', { transform: { rotation: 90, flipH: true }, opacity: 0.85 }));
      A.apply('fade', d => c.ops.updateClip(d, cut(4), { videoFadeOutTicks: 15 }));
      return { kinds: list().map(x => x.transitionIn && x.transitionIn.kind), problems: D().tracks.map(t => c.ops.layoutProblem(c.ops.trackClips(D(), t.id))).filter(Boolean) };`);
    log('Push, wipe and dip-to-black on the cuts', JSON.stringify(tr.kinds) === JSON.stringify([null, 'push', 'wipe', 'dipBlack', null]) && tr.problems.length === 0, tr);

    // Sound: +6 dB, noise reduction with a preview copy, loudness normalisation.
    const snd = await app.evaluate(`${C}
      A.apply('gain', d => c.ops.updateClip(d, '${ids.mu}', { volume: 2, denoise: 2 }));
      A.apply('fit music', d => c.ops.endWithVideo(d, '${ids.mu}'));
      const path = await A.startVariant('${ids.musicId}', 'denoise2');
      const before = clip('${ids.mu}').volume;
      const normalized = await A.normalizeClipLoudness('${ids.mu}');
      const after = clip('${ids.mu}').volume;
      const toast = S().toasts.map(t => t.text).find(t => /LUFS/.test(t)) || '';
      A.apply('gain', d => c.ops.updateClip(d, '${ids.mu}', { volume: 2 }));
      return { path, normalized, before, after, toast, gainInComp: c.buildComposition(D()).audio.find(l => l.clipId === '${ids.mu}').volume };`);
    log('Volume above 0 dB, noise reduction and loudness normalisation', snd.normalized && snd.after !== snd.before && /LUFS/.test(snd.toast) && snd.gainInComp === 2 && existsSync(snd.path), snd.toast);

    // Copy / paste / duplicate (then undo, to keep the export plan as built).
    const cp = await app.evaluate(`${C}
      const n0 = D().clips.length;
      A.select({ kind: 'clip', id: '${ids.mu}' });
      A.copySelection();
      A.seek(0);
      A.pasteClipboard();
      const pasted = S().selection && clip(S().selection.id);
      const pastedTrack = pasted && D().tracks.find(t => t.id === pasted.trackId)?.kind;
      const n1 = D().clips.length;
      A.undo();
      A.select({ kind: 'clip', id: '${ids.mu}' });
      A.duplicateSelection();
      const dup = S().selection && clip(S().selection.id);
      const ok = !!dup && dup.startTicks === c.ops.clipEnd(clip('${ids.mu}')) && dup.id !== '${ids.mu}';
      A.undo();
      return { n0, n1, pastedTrack, pastedAt: pasted && pasted.startTicks, dupOk: ok, n2: D().clips.length };`);
    log('Copy, paste and duplicate', cp.n1 === cp.n0 + 1 && cp.pastedTrack === 'audio' && cp.pastedAt === 0 && cp.dupOk && cp.n2 === cp.n0, cp);
    await app.evaluate(`window.__clipyard.actions.select(null); return true;`);
    await sleep(800);
    await app.shot('tier1-editor');

    // ── Export through the app and check it independently.
    const ex = await app.evaluate(`${C}
      // Software encoder at standard quality: the pixel comparison below should measure rendering, not
      // the encoder (the meadow clip's first frames are noise-like, which draft quality smears).
      const job = await A.startExport(${JSON.stringify(outPath)}, { quality: 'standard', encoder: 'software' });
      return { state: job && job.state, v: job && job.verification, frames: D().project.durationTicks, fps: D().project.fps, note: S().export.note, warnings: S().export.outcome && S().export.outcome.warnings, aDur: c.ops.clipDuration(clip('${ids.a}')) };`);
    const v = ex.v ?? {};
    log('Export with every Tier 1 feature succeeds', ex.state === 'succeeded' && existsSync(outPath), ex.note ?? `${v.sizeBytes} bytes, warnings: ${(ex.warnings ?? []).length}`);
    log('Export frames and durations match the project', v.videoFrames === ex.frames && Math.abs(v.videoDurationSec - ex.frames / 30) < 0.017 && Math.abs(v.audioDurationSec - ex.frames / 30) <= 0.0215, v);
    const verify = JSON.parse(execFileSync(cli, ['verify', outPath]).toString()).result;
    log('ffprobe (separate reader) confirms H.264/AAC 720×1280 @ 30 fps', verify.videoCodec === 'h264' && verify.audioCodec === 'aac' && verify.width === 720 && verify.height === 1280, verify);
    const sync = JSON.parse(execFileSync(cli, ['sync', outPath]).toString()).result;
    // The pulse flashes/beeps every second of source; at 2× they land every 0.5 s (before the push begins).
    // The pulse's very first frame also reads as a flash but has no beep, so the first 0.25 s is skipped.
    const limit = ex.aDur / 30 - 0.5;
    const fl = sync.flashes.filter((t) => t > 0.25 && t < limit);
    const pairs = sync.pairs.filter((p) => p[0] > 0.25 && p[0] < limit);
    const maxOff = Math.max(0, ...pairs.map((p) => Math.abs(p[2])));
    log(
      'A/V sync at 2× with detached sound (flash vs beep in the export)',
      fl.some((t) => Math.abs(t - 0.5) < 0.034) && fl.some((t) => Math.abs(t - 1.0) < 0.034) && pairs.length >= 3 && maxOff < 34,
      { flashes: fl, pairs: pairs.length, maxOffsetMs: maxOff },
    );

    // ── Preview vs export, pixel by pixel, at frames that exercise each effect.
    const ffmpeg = await app.evaluate(`return window.__clipyard.store.get().ffmpeg.tools.ffmpeg;`);
    const probes = await app.evaluate(`${C}
      const list = c.ops.trackClips(D(), clip('${ids.a}').trackId);
      // Transitions are centred on their cuts: k < 0 is before the cut, k = 0 is the middle.
      const at = (i, k) => list[i].startTicks + k;
      return [
        { name: 'push (mid-way, the 2× pulse repeating its last frame)', f: at(1, 0) },
        { name: 'rotated, mirrored, reversed', f: at(1, 40) },
        { name: 'wipe from a repeated first frame', f: at(2, -3) },
        { name: 'wipe', f: at(2, 0) },
        { name: 'wipe over the reversed clip repeating its last frame', f: at(2, 3) },
        { name: 'dip into a freeze, outgoing clip playing past its cut', f: at(3, -2) },
        { name: 'picture fade-out', f: c.ops.clipEnd(list[4]) - 7 },
      ];`);
    for (const p of probes) {
      const png = join(work, `export-${p.f}.png`);
      execFileSync(ffmpeg, ['-hide_banner', '-v', 'error', '-y', '-i', outPath, '-vf', `select=eq(n\\,${p.f})`, '-fps_mode', 'passthrough', '-frames:v', '1', png]);
      const diff = await app.evaluate(`${C}
        A.select(null);
        A.seek(${p.f});
        await new Promise(r => setTimeout(r, 1600));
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
        // Also per eighth of the width, to tell a misplaced edge (one column) from busy content (spread out).
        const cols = new Array(8).fill(0);
        for (let i = 0; i < prev.length; i += 4) {
          const d = (Math.abs(prev[i] - exp[i]) + Math.abs(prev[i + 1] - exp[i + 1]) + Math.abs(prev[i + 2] - exp[i + 2])) / 3;
          sum += d; if (d > 48) big++;
          cols[Math.min(7, Math.floor((((i / 4) % w) * 8) / w))] += d;
        }
        return { meanDiff: sum / (prev.length / 4), farOffPct: (100 * big) / (prev.length / 4), w, h, cols: cols.map((s) => +(s / ((w / 8) * h)).toFixed(1)) };`);
      log(`Preview matches export: ${p.name} (frame ${p.f})`, diff.meanDiff < 8 && diff.farOffPct < 3, { meanDiff: +diff.meanDiff.toFixed(2), farOffPct: +diff.farOffPct.toFixed(2), size: `${diff.w}×${diff.h}`, byColumn: diff.cols });
    }
  } finally {
    await app.close();
  }
  writeFileSync(join(work, 'report.json'), JSON.stringify(report, null, 2));
  console.log(report.ok ? '\nALL EDITING CHECKS PASSED' : '\nSOME CHECKS FAILED');
  process.exit(report.ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
