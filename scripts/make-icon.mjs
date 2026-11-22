// Renders the original Clipyard mark (see src/ui/Logo.tsx) to a 1024×1024 PNG without dependencies.
// Usage: node scripts/make-icon.mjs app-icon.png   then   npx tauri icon app-icon.png
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const S = 1024;
const k = S / 64;
const px = new Uint8Array(S * S * 4);

const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

// Signed distance to a rounded rectangle (in 64-unit design space).
function sdRoundRect(x, y, rx, ry, w, h, r) {
  const cx = rx + w / 2;
  const cy = ry + h / 2;
  const qx = Math.abs(x - cx) - (w / 2 - r);
  const qy = Math.abs(y - cy) - (h / 2 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

const shapes = [
  { rect: [2, 2, 60, 60, 16], color: hex('#1a1c22') },
  { rect: [12, 15, 30, 9, 4.5], color: hex('#f5b841') },
  { rect: [20, 28, 32, 9, 4.5], color: hex('#5fd4c4') },
  { rect: [12, 41, 22, 9, 4.5], color: hex('#a78bfa') },
  { rect: [44, 12, 3, 40, 1.5], color: hex('#f5f6f8') },
];

for (let py = 0; py < S; py++) {
  for (let pxi = 0; pxi < S; pxi++) {
    const x = (pxi + 0.5) / k;
    const y = (py + 0.5) / k;
    let r = 0, g = 0, b = 0, a = 0;
    for (const s of shapes) {
      const d = sdRoundRect(x, y, ...s.rect);
      const cov = Math.min(1, Math.max(0, 0.5 - d * k)); // 1px anti-aliasing
      if (cov <= 0) continue;
      // "over" compositing
      const na = cov + a * (1 - cov);
      r = (s.color[0] * cov + r * a * (1 - cov)) / na;
      g = (s.color[1] * cov + g * a * (1 - cov)) / na;
      b = (s.color[2] * cov + b * a * (1 - cov)) / na;
      a = na;
    }
    const i = (py * S + pxi) * 4;
    px[i] = Math.round(r);
    px[i + 1] = Math.round(g);
    px[i + 2] = Math.round(b);
    px[i + 3] = Math.round(a * 255);
  }
}

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const byte of buf) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};
const raw = Buffer.alloc(S * (S * 4 + 1));
for (let y = 0; y < S; y++) {
  raw[y * (S * 4 + 1)] = 0;
  Buffer.from(px.buffer, y * S * 4, S * 4).copy(raw, y * (S * 4 + 1) + 1);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(S, 0);
ihdr.writeUInt32BE(S, 4);
ihdr[8] = 8;
ihdr[9] = 6;
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
writeFileSync(process.argv[2] ?? 'app-icon.png', png);
console.log('wrote', process.argv[2] ?? 'app-icon.png');
