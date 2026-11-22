// Screenshots + keyboard-focus walk of the real app at several viewport sizes.
//   node --experimental-websocket scripts/app-screens.mjs <clipyard.exe> <out-dir>
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [exe, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const child = spawn(exe, [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9340' }, stdio: 'ignore' });
let target;
for (let i = 0; i < 100 && !target; i++) {
  await sleep(300);
  try {
    target = (await (await fetch('http://127.0.0.1:9340/json')).json()).find((t) => t.type === 'page');
  } catch {
    /* starting */
  }
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
};
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};
const shot = async (name) => {
  await sleep(500);
  const r = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(out, `${name}.png`), Buffer.from(r.result.data, 'base64'));
};
const size = (w, h) => send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });

for (let i = 0; i < 60; i++) {
  if (await ev(`return !!window.__clipyard && window.__clipyard.store.get().ffmpeg.state === 'ok';`).catch(() => false)) break;
  await sleep(250);
}
if (!(await ev(`return !!window.__clipyard;`).catch(() => false))) {
  console.error('This Clipyard build has no test hooks. Build the test variant with `npm run app:build:test`.');
  process.exit(1);
}
await size(1440, 900);
await shot('a-welcome-1440');
await ev(`await window.__clipyard.actions.loadSampleProject(); return true;`);
await ev(`const c = window.__clipyard; c.actions.seek(50); return true;`);
await sleep(1500);
await shot('b-editor-1440');

// Select the first video clip and the title text.
await ev(`const c = window.__clipyard; const d = c.store.get().history.present; c.actions.select({ kind: 'clip', id: d.clips[0].id }); return true;`);
await shot('c-clip-selected-1440');
// The clip inspector is long: capture it scrolled to the middle and to the end too.
for (const [name, top] of [['c2-clip-inspector-middle', 640], ['c3-clip-inspector-end', 99999]]) {
  await ev(`document.querySelector('.inspector').scrollTop = ${top}; return true;`);
  await sleep(200);
  await shot(`${name}-1440`);
}
await ev(`document.querySelector('.inspector').scrollTop = 0; return true;`);
await ev(`const c = window.__clipyard; const d = c.store.get().history.present; c.actions.seek(20); c.actions.select({ kind: 'text', id: d.textOverlays[0].id }); c.store.set({ leftTab: 'text' }); return true;`);
await shot('d-text-selected-1440');
await ev(`const c = window.__clipyard; const d = c.store.get().history.present; c.actions.seek(30); c.actions.select({ kind: 'caption', id: d.captions[0].id }); c.store.set({ leftTab: 'captions' }); return true;`);
await shot('e-caption-selected-1440');
await ev(`const c = window.__clipyard; c.actions.select(null); c.store.set({ leftTab: 'media' }); return true;`);
await shot('f-project-inspector-1440');

for (const [w, h] of [[1024, 680], [1280, 800], [1920, 1080]]) {
  await size(w, h);
  await shot(`g-editor-${w}x${h}`);
}
await size(1440, 900);
await ev(`window.__clipyard.store.set({ shortcutsOpen: true }); return true;`);
await shot('h-shortcuts');
await ev(`window.__clipyard.store.set({ shortcutsOpen: false, exportOpen: true }); return true;`);
await shot('i-export-dialog');
await ev(`window.__clipyard.store.set({ exportOpen: false }); return true;`);

// Keyboard focus walk: Tab through the first 45 stops and record what receives focus.
const focus = await ev(`
  document.body.focus();
  const stops = [];
  for (let i = 0; i < 45; i++) {
    const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true });
    // Move focus the way the browser would (sequential focus navigation).
    const all = Array.from(document.querySelectorAll('button, [href], input, select, textarea, [tabindex]')).filter(el => el.tabIndex >= 0 && !el.disabled && el.offsetParent !== null);
    const idx = all.indexOf(document.activeElement);
    const next = all[(idx + 1) % all.length]; next.focus(); document.dispatchEvent(e);
    const name = next.getAttribute('aria-label') || next.textContent.trim().slice(0, 40) || next.getAttribute('title') || next.tagName;
    const cs = getComputedStyle(next); const visible = cs.outlineStyle !== 'none' || cs.boxShadow !== 'none';
    stops.push({ i, tag: next.tagName.toLowerCase(), role: next.getAttribute('role'), name, focusVisibleStyle: visible });
  }
  return stops;`);
writeFileSync(join(out, 'focus-walk.json'), JSON.stringify(focus, null, 2));
const unnamed = focus.filter((s) => !s.name || s.name === s.tag.toUpperCase());
console.log(`focus stops: ${focus.length}, unnamed: ${unnamed.length}`);
console.log(focus.map((s) => `${s.i}:${s.tag}${s.role ? `[${s.role}]` : ''} ${s.name}`).join('\n'));

// Reduced motion respected?
await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
const rm = await ev(`const el = document.createElement('div'); el.className = 'spinner'; document.body.appendChild(el); const d = getComputedStyle(el).animationDuration; el.remove(); return d;`);
console.log('spinner animation-duration with reduced motion:', rm);

await ev(`window.__clipyard.store.set({ history: null, screen: 'welcome' }); return true;`);
ws.close();
child.kill();
process.exit(0);
