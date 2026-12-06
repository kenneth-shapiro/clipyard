// Copies this PC's FFmpeg (ffmpeg.exe, ffprobe.exe and its license) into src-tauri/ffmpeg/ so
// `npm run app:bundle` can ship it inside the installer. The folder is git-ignored.
// Source: CLIPYARD_FFMPEG (file or folder), else ffmpeg on PATH, else the winget package folder.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'src-tauri', 'ffmpeg');

const hasPair = (d) => d && existsSync(join(d, 'ffmpeg.exe')) && existsSync(join(d, 'ffprobe.exe'));

function findBin() {
  const env = process.env.CLIPYARD_FFMPEG;
  if (env) {
    const d = existsSync(env) && statSync(env).isFile() ? dirname(env) : env;
    if (hasPair(d)) return d;
    throw new Error(`CLIPYARD_FFMPEG=${env} has no ffmpeg.exe + ffprobe.exe`);
  }
  try {
    const hit = execFileSync('where', ['ffmpeg'], { encoding: 'utf8' }).split(/\r?\n/).find(Boolean);
    if (hit && hasPair(dirname(hit))) return dirname(hit);
  } catch {}
  const pkgs = join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Packages');
  if (existsSync(pkgs)) {
    for (const p of readdirSync(pkgs).filter((n) => /ffmpeg/i.test(n))) {
      for (const inner of readdirSync(join(pkgs, p))) {
        const d = join(pkgs, p, inner, 'bin');
        if (hasPair(d)) return d;
      }
    }
  }
  throw new Error('FFmpeg not found. Install it (winget install Gyan.FFmpeg.Essentials) or set CLIPYARD_FFMPEG.');
}

const bin = findBin();
const version = execFileSync(join(bin, 'ffmpeg.exe'), ['-version'], { encoding: 'utf8' }).split(/\r?\n/)[0];
const license = [join(bin, '..', 'LICENSE'), join(bin, '..', 'LICENSE.txt'), join(bin, 'LICENSE')].find(existsSync);
if (!license) throw new Error(`No FFmpeg LICENSE file found near ${bin}; it must ship with the binaries.`);

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const f of ['ffmpeg.exe', 'ffprobe.exe']) copyFileSync(join(bin, f), join(out, f));
copyFileSync(license, join(out, 'LICENSE.txt'));
writeFileSync(
  join(out, 'README.txt'),
  [
    'FFmpeg, bundled with Clipyard',
    '',
    `Version: ${version}`,
    'FFmpeg is free software licensed under the GNU GPL (see LICENSE.txt). It is a separate program;',
    'Clipyard runs it to read and export video.',
    'Windows builds: https://www.gyan.dev/ffmpeg/builds/',
    'Source code: https://ffmpeg.org/download.html and https://github.com/FFmpeg/FFmpeg',
    '',
  ].join('\r\n'),
);
console.log(`Staged FFmpeg from ${bin}\n  ${version}\n  -> ${out}`);
