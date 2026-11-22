// Preview-vs-export parity: renders chosen frames of the sample project in the app's preview canvas
// and in the exported MP4, and writes side-by-side images for inspection.
//   node --experimental-websocket scripts/app-parity.mjs <clipyard.exe> <out-dir>
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [exe, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const child = spawn(exe, [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9345' }, stdio: 'ignore' });
let target;
for (let i = 0; i < 100 && !target; i++) {
  await sleep(300);
  try {
    target = (await (await fetch('http://127.0.0.1:9345/json')).json()).find((t) => t.type === 'page');
  } catch {}
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } };
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};
for (let i = 0; i < 60; i++) {
  if (await ev(`return !!window.__clipyard && window.__clipyard.store.get().ffmpeg.state === 'ok';`).catch(() => false)) break;
  await sleep(250);
}
if (!(await ev(`return !!window.__clipyard;`).catch(() => false))) {
  console.error('This Clipyard build has no test hooks. Build the test variant with `npm run app:build:test`.');
  process.exit(1);
}
await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1400, deviceScaleFactor: 1, mobile: false });
await ev(`await window.__clipyard.actions.loadSampleProject(); window.__clipyard.store.set({ toasts: [] }); return true;`);
const frames = [20, 142, 200];
for (const f of frames) {
  await ev(`window.__clipyard.actions.select(null); window.__clipyard.actions.seek(${f}); return true;`);
  await sleep(1200);
  const rect = await ev(`const r = document.querySelector('.preview-canvas').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height };`);
  const shot = await send('Page.captureScreenshot', { format: 'png', clip: { ...rect, scale: 1 } });
  writeFileSync(join(out, `preview-${f}.png`), Buffer.from(shot.result.data, 'base64'));
}
const mp4 = join(out, 'sample-export.mp4');
const res = await ev(`const j = await window.__clipyard.actions.startExport(${JSON.stringify(mp4)}, 'high'); return { state: j.state, v: j.verification };`);
console.log('export:', JSON.stringify(res));
await ev(`window.__clipyard.store.set({ history: null, screen: 'welcome' }); return true;`);
ws.close();
child.kill();

for (const f of frames) {
  const exportPng = join(out, `export-${f}.png`);
  execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-i', mp4, '-vf', `select=eq(n\\,${f})`, '-frames:v', '1', exportPng]);
  // Side by side at the same height: preview (left) | export (right).
  execFileSync('ffmpeg', [
    '-hide_banner', '-v', 'error', '-y', '-i', join(out, `preview-${f}.png`), '-i', exportPng,
    '-filter_complex', '[0:v]scale=-2:640[a];[1:v]scale=-2:640[b];[a][b]hstack=inputs=2', '-frames:v', '1', join(out, `parity-${f}.png`),
  ]);
}
console.log('wrote parity images to', out);
process.exit(0);
