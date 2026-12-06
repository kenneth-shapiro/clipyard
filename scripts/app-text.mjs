// Drives the REAL Clipyard desktop app through rich text and auto captions: CapCut-style text
// tiles, Text › Basic (pattern, case, fonts, outline / background / shadow, preset styles),
// Text › Animation (In / Out / Loop), auto captions on a sentence spoken by Windows' text-to-speech
// (downloading speech recognition once if needed), caption styles for all or one, word highlight
// and caption animation — then compares preview frames with exported frames pixel by pixel.
//
//   node --experimental-websocket scripts/app-text.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>
//
// Needs the test build (`npm run app:build:test`).
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [exe, work, cli] = process.argv.slice(2);
if (!exe || !work || !cli) {
  console.error('usage: app-text.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>');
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
  // A fixed page size for repeatable measurements, never bigger than the real window.
  const real = await evaluate(`return { w: window.innerWidth, h: window.innerHeight };`);
  const size = { w: Math.min(1600, real.w), h: Math.min(1000, real.h) };
  await send('Emulation.setDeviceMetricsOverride', { width: size.w, height: size.h, deviceScaleFactor: 1, mobile: false });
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

// Shared helpers inside the page: the store, the document, DOM clicks and React-safe input typing.
const C = `const c = window.__clipyard; const A = c.actions; const S = () => c.store.get(); const D = () => S().history.present;
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const q = (sel) => document.querySelector(sel);
  const qa = (sel) => [...document.querySelectorAll(sel)];
  const byLabel = (label) => q('[aria-label="' + label + '"]');
  const tab = async (sel, name) => { qa(sel + ' [role=tab]').find(b => b.textContent.replace('(on)', '') === name).click(); await wait(250); };`;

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
  const [harbor] = samples.media;
  // A sentence spoken by Windows' own text-to-speech; a second of silence is put in front of it below.
  const said = join(work, 'said.wav');
  const speech = join(work, 'speech.wav');
  execFileSync('powershell', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile('${said}'); $s.Speak('Welcome back to the channel. Today we are testing automatic captions.'); $s.Dispose()`,
  ]);
  const app = await launch(9381);
  try {
    const ffmpeg = await app.evaluate(`return window.__clipyard.store.get().ffmpeg.tools.ffmpeg;`);
    execFileSync(ffmpeg, ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=22050:cl=mono:d=1', '-i', said, '-filter_complex', '[0:a][1:a]concat=n=2:v=0:a=1[a]', '-map', '[a]', speech]);

    // ── A 9:16 project: harbor footage, and the spoken sentence on an audio track.
    await app.evaluate(`${C}
      c.store.set({ recovery: null }); localStorage.setItem("clipyard.projectsFolder", ${JSON.stringify(join(work, "projects"))});
      try { localStorage.removeItem('clipyard.textPresets'); } catch {}
      await A.newProject({ name: 'Text', aspect: '9:16', resolution: '720p', fps: 30 });
      const [h, sp] = await A.importPaths(${JSON.stringify([harbor, speech])});
      A.addAssetToTimeline(h); A.addAssetToTimeline(sp);
      A.select(null); A.seek(0); await wait(400);
      return true;`);

    // ── Text panel: CapCut-style tiles add text with a look.
    const add = await app.evaluate(`${C}
      await tab('.left-panel .tabs', 'Text');
      const tiles = qa('.add-text .tile').length;
      byLabel('Add text: Yellow, black outline').click(); await wait(300);
      const t = D().textOverlays[0];
      const head = q('.inspector .insp-kind')?.textContent;
      const tabs = qa('.inspector .insp-tabs [role=tab]').map(b => b.textContent);
      return { tiles, n: D().textOverlays.length, color: t.style.color, stroke: t.style.stroke, head, tabs };`);
    log(
      'Text panel: style tiles add text with that look, and the inspector shows Text / Animation tabs',
      add.tiles === 13 && add.n === 1 && add.color === '#ffd400' && add.stroke?.color === '#000000' && add.head === 'Text' && add.tabs.join() === 'Text,Animation',
      add,
    );

    // ── Text › Basic: pattern buttons, case, font, outline / background / shadow, preset styles.
    const basic = await app.evaluate(`${C}
      const t0 = () => D().textOverlays[0];
      await tab('.inspector .insp-tabs', 'Text');
      q('.inspector [title=Italic]').click(); await wait(150);
      q('.inspector [title=Underline]').click(); await wait(150);
      q('.inspector [title="ALL CAPS"]').click(); await wait(150);
      const pattern = qa('.inspector [role=group][aria-label=Pattern] button').map(b => b.title).join();
      const cases = qa('.inspector [role=group][aria-label=Case] button').map(b => b.textContent).join();
      const sel = q('.inspector select[id^=font-]');
      const fonts = [...sel.options].map(o => o.value).filter(Boolean);
      const pick = fonts.includes('Impact') ? 'Impact' : fonts[0] ?? '';
      if (pick) {
        const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        set.call(sel, pick); sel.dispatchEvent(new Event('change', { bubbles: true })); await wait(150);
      }
      const sections = qa('.inspector .check-head span').map(s => s.textContent);
      const shadowBox = qa('.inspector .check-head').find(l => l.textContent === 'Shadow').querySelector('input');
      if (!shadowBox.checked) { shadowBox.click(); await wait(150); }
      const presets = qa('.inspector .preset-gallery .tile').length;
      const s = t0().style;
      return { italic: s.italic, underline: s.underline, textCase: s.textCase, font: s.font, pick, fonts: fonts.length, sections, shadow: !!s.shadow, presets, pattern, cases, none: !!byLabel('No preset style'), save: qa('.inspector button').some(b => b.textContent === 'Save as preset') };`);
    log(
      'Text › Basic, laid out like CapCut: B / U / I, Case TT / tt / Tt, installed fonts, a None preset style first, Blend / Stroke / Background / Shadow sections you tick on, Save as preset',
      basic.italic && basic.underline && basic.textCase === 'upper' && basic.font === basic.pick && basic.fonts > 3 && basic.sections.join() === 'Blend,Stroke,Background,Shadow' && basic.shadow && basic.presets === 13 && basic.pattern === 'Bold,Underline,Italic' && basic.cases === 'TT,tt,Tt' && basic.none && basic.save,
      basic,
    );

    // ── Text › Animation: In / Out / Loop galleries.
    const anim = await app.evaluate(`${C}
      await tab('.inspector .insp-tabs', 'Animation');
      const tabs = qa('.inspector .sub-tabs [role=tab]').map(b => b.textContent.replace('(on)', ''));
      await tab('.inspector .sub-tabs', 'In');
      byLabel('Use Pop').click(); await wait(200);
      await tab('.inspector .sub-tabs', 'Loop');
      const loops = qa('.inspector .anim-gallery .tile').length - 1;
      byLabel('Use Pulse').click(); await wait(200);
      const a = D().textOverlays[0].anim;
      const slider = qa('.inspector .slider-field label').some(l => /one cycle/.test(l.textContent));
      return { tabs, loops, inKind: a.in?.kind, inLen: a.in?.durationTicks, loop: a.loop?.kind, slider };`);
    log('Text › Animation: In / Out / Loop; Pop in and a Pulse loop are set with their lengths', anim.tabs.join() === 'In,Out,Loop' && anim.loops >= 8 && anim.inKind === 'tin-pop' && anim.inLen === 15 && anim.loop === 'tloop-pulse' && anim.slider, anim);
    await app.shot('text-animation');

    // ── Auto captions: download speech recognition once (if needed), then create captions.
    const before = await app.evaluate(`${C}
      A.select(null);
      await tab('.left-panel .tabs', 'Captions');
      await A.loadSpeechStatus(); await wait(300);
      const st = S().speech.status;
      return { engine: st?.engineInstalled, small: st?.models.find(m => m.id === 'small')?.installed };`);
    if (!before.engine || !before.small) {
      const done = await app.evaluate(`${C}
        qa('.auto-captions button').find(b => /^Download/.test(b.textContent)).click();
        let seen = 0;
        for (let i = 0; i < 2400 && (S().speech.job || i < 4); i++) { if (S().speech.job) seen = Math.max(seen, S().speech.job.progress); await wait(250); }
        const st = S().speech.status;
        return { engine: st?.engineInstalled, small: st?.models.find(m => m.id === 'small')?.installed, seen, error: S().speech.error };`);
      log('Auto captions: the one-time download of speech recognition completes, with progress', !!(done.engine && done.small && done.seen > 0), done);
    } else {
      log('Auto captions: speech recognition is already installed', true, before);
    }
    const ac = await app.evaluate(`${C}
      await wait(300);
      const btn = qa('.auto-captions button').find(b => b.textContent === 'Generate');
      if (!btn) return { error: 'no Create button', html: q('.auto-captions')?.textContent };
      btn.click();
      let seen = 0;
      for (let i = 0; i < 600 && (S().speech.job || i < 4); i++) { if (S().speech.job) seen = Math.max(seen, S().speech.job.progress); await wait(250); }
      const caps = D().captions;
      const words = caps.flatMap(c => (c.words ?? []).map(w => ({ t: c.startTicks + w.start, text: w.text })));
      return { n: caps.length, text: caps.map(c => c.text).join(' | '), first: caps[0]?.startTicks, words, sel: S().selection, seen, error: S().speech.error, burned: D().captionStyle.enabled };`);
    const heard = ac.text?.toLowerCase() ?? '';
    const today = ac.words?.find((w) => /^today/i.test(w.text));
    log(
      'Auto captions: the spoken sentence becomes captions with each word timed to within 0.35 s (the voice starts at 1.09 s, “today” at 3.37 s)',
      ac.n >= 2 && ['welcome', 'channel', 'testing', 'captions'].every((w) => heard.includes(w)) && ac.first >= 22 && ac.first <= 43 && !!today && today.t >= 91 && today.t <= 112 && ac.sel?.kind === 'caption' && ac.burned,
      { ...ac, words: ac.words?.map((w) => `${w.text}@${w.t}`).join(' ') },
    );

    // ── Caption templates (CapCut's): one click styles every caption, with the word highlight.
    const tpl = await app.evaluate(`${C}
      const tiles = qa('.caption-templates .tile').length;
      q('[data-caption-template="yellow-word"]').click(); await wait(200);
      const cs = D().captionStyle;
      const marked = qa('.caption-templates .tile.on').map(t => t.querySelector('button').title);
      return { tiles, hl: cs.highlight, textCase: cs.style.textCase, stroke: cs.style.stroke, marked };`);
    log('Caption templates: a click gives every caption the look and the word highlight; the tile is marked', tpl.tiles === 12 && tpl.hl?.color === '#ffd400' && tpl.textCase === 'upper' && tpl.stroke?.width === 14 && tpl.marked.join() === 'Yellow word', tpl);

    // ── Caption inspector: style all captions, word highlight, caption animation.
    const cap = await app.evaluate(`${C}
      await tab('.inspector .insp-tabs', 'Text');
      const tabs = qa('.inspector .insp-tabs [role=tab]').map(b => b.textContent);
      const allBox = () => qa('.inspector .check-inline').find(l => /Apply to all captions/.test(l.textContent)).querySelector('input');
      const allOn = allBox().checked;
      q('.inspector [title=Bold]').click(); await wait(150);
      const sharedBold = D().captionStyle.style.bold;
      qa('.inspector [role=radiogroup][aria-label="Spoken word"] [role=radio]').find(b => b.textContent === 'Colour').click(); await wait(150);
      const hl = D().captionStyle.highlight;
      allBox().click(); await wait(150);
      q('.inspector [title=Italic]').click(); await wait(150);
      const own = D().captions.find(x => x.id === S().selection.id).style;
      allBox().click(); await wait(150);
      await tab('.inspector .insp-tabs', 'Animation');
      await tab('.inspector .sub-tabs', 'In');
      byLabel('Use Fade in').click(); await wait(200);
      return { tabs, allOn, sharedBold, hl, own, anim: D().captionStyle.anim.in?.kind };`);
    log(
      'Captions: Text / Animation tabs; changes apply to all captions or (unticked) to one; word highlight and caption animation are set',
      cap.tabs.join() === 'Text,Animation' && cap.allOn && cap.sharedBold === false && cap.hl?.mode === 'color' && cap.own?.italic === true && cap.anim === 'tin-fade',
      cap,
    );
    await app.shot('text-captions');

    // ── Export, then compare preview frames with exported frames.
    const out = join(work, 'text.mp4');
    rmSync(out, { force: true });
    const ex = await app.evaluate(`${C}
      const job = await A.startExport(${JSON.stringify(out)}, { quality: 'high', encoder: 'software' });
      return { state: job && job.state, frames: D().project.durationTicks, v: job && job.verification, note: S().export.note };`);
    log('Export with styled, animated text and highlighted captions succeeds', ex.state === 'succeeded' && ex.v?.videoFrames === ex.frames, ex.v ?? ex.note);
    const probes = await app.evaluate(`${C}
      const c0 = D().captions[0];
      const w1 = c0.words?.[1];
      return [
        { name: 'text popping in', f: 6 },
        { name: 'text pulsing (loop)', f: 40 },
        { name: 'caption fading in', f: c0.startTicks + 4 },
        { name: 'caption with its second word highlighted', f: c0.startTicks + (w1 ? w1.start + 2 : 10) },
      ];`);
    for (const p of probes) {
      const d = await parity(app, ffmpeg, out, p.f);
      log(`Preview matches export: ${p.name} (frame ${p.f})`, d.meanDiff < 8 && d.farOffPct < 3, d);
    }

    // ── Save and reopen: text styles, animations, words and the highlight survive.
    const proj = join(work, 'text.clipyard');
    const rt = await app.evaluate(`${C}
      await A.writeProject(${JSON.stringify(proj)});
      const before = c.serialize();
      await A.openProjectPath(${JSON.stringify(proj)});
      const strip = (s) => s.replace(/"savedAt": "[^"]+"/, '');
      return { same: strip(before) === strip(c.serialize()), words: D().captions[0]?.words?.length ?? 0 };`);
    log('Save → reopen keeps text styles, animations, caption words and the highlight', rt.same && rt.words > 0, rt);

    // ── Many captions (a long video with auto captions): they share sheets, so the export stays
    // far inside its input limit, and still matches the preview.
    const manyOut = join(work, 'many.mp4');
    rmSync(manyOut, { force: true });
    const many = await app.evaluate(`${C}
      A.apply('many', d => c.ops.importCaptions(d, Array.from({ length: 150 }, (_, i) => ({ startTicks: i, endTicks: i + 1, text: 'Caption ' + (i + 1) })), 'replace'));
      await wait(300);
      const job = await A.startExport(${JSON.stringify(manyOut)}, { quality: 'high', encoder: 'software', range: { startTicks: 0, endTicks: 160 } });
      return { state: job && job.state, captions: D().captions.length, overlays: job?.snapshot.overlays.length, note: S().export.note };`);
    log('150 captions export through a handful of inputs (shared caption sheets)', many.state === 'succeeded' && many.captions === 150 && many.overlays <= 5, many);
    for (const f of [61, 133]) {
      const d = await parity(app, ffmpeg, manyOut, f);
      log(`Preview matches export with shared caption sheets (frame ${f})`, d.meanDiff < 8 && d.farOffPct < 3, d);
    }
  } finally {
    await app.close();
  }
  writeFileSync(join(work, 'report.json'), JSON.stringify(report, null, 2));
  console.log(report.ok ? '\nALL TEXT CHECKS PASSED' : '\nSOME CHECKS FAILED');
  process.exit(report.ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
