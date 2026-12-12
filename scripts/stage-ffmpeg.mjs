// Stages FFmpeg into src-tauri/ffmpeg/ so `npm run app:bundle` (Windows) and
// `npm run app:bundle:mac` (macOS, Apple Silicon) can ship it inside the app. The folder is git-ignored.
//
// Windows: copies this PC's ffmpeg.exe, ffprobe.exe and license.
//   Source: CLIPYARD_FFMPEG (file or folder), else ffmpeg on PATH, else the winget package folder.
// macOS: downloads the pinned static arm64 build from ffmpeg.martin-riedl.de (GPL, with libx264),
//   checks its SHA-256 and unpacks it. Nothing else is trusted: a changed file fails the build.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'src-tauri', 'ffmpeg');


// ---- macOS (Apple Silicon): pinned static build -------------------------------------------------
const MAC_BUILD = 'https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1';
const MAC_FFMPEG = {
  url: `${MAC_BUILD}/ffmpeg.zip`,
  sha256: '1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1',
};
const MAC_FFPROBE = {
  url: `${MAC_BUILD}/ffprobe.zip`,
  sha256: '6ef2df5f575042923a28537ab37adf936f28bf3e7b85de23a1447ed447ec1dbd',
};
// The zips hold only the binary, so the GPLv3 text comes from the FFmpeg source tree at tag n9.1.
const MAC_LICENSE = {
  url: 'https://raw.githubusercontent.com/FFmpeg/FFmpeg/n9.1/COPYING.GPLv3',
  sha256: '8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903',
};

async function fetchVerified({ url, sha256 }) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Download failed (${res.status}): ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const got = createHash('sha256').update(buf).digest('hex');
  if (got !== sha256) throw new Error(`SHA-256 mismatch for ${url}\n  expected ${sha256}\n  got      ${got}`);
  return buf;
}

async function stageMac() {
  if (process.arch !== 'arm64') {
    throw new Error('The macOS FFmpeg build is Apple Silicon (arm64) only; this Mac reports ' + process.arch + '.');
  }
  const tmp = mkdtempSync(join(tmpdir(), 'clipyard-ffmpeg-'));
  try {
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    for (const [name, pin] of [['ffmpeg', MAC_FFMPEG], ['ffprobe', MAC_FFPROBE]]) {
      const zip = join(tmp, `${name}.zip`);
      writeFileSync(zip, await fetchVerified(pin));
      execFileSync('unzip', ['-o', '-q', zip, name, '-d', out], { stdio: 'inherit' });
      chmodSync(join(out, name), 0o755);
    }
    writeFileSync(join(out, 'LICENSE.txt'), await fetchVerified(MAC_LICENSE));

    // Make sure the staged binary runs on this Mac and has the encoder Clipyard exports with.
    const first = execFileSync(join(out, 'ffmpeg'), ['-version'], { encoding: 'utf8' });
    const version = first.split(/\r?\n/)[0];
    if (!/--enable-libx264/.test(first)) throw new Error('Staged FFmpeg has no libx264.');
    execFileSync(join(out, 'ffprobe'), ['-version'], { stdio: 'ignore' });
    const links = execFileSync('otool', ['-L', join(out, 'ffmpeg')], { encoding: 'utf8' });
    if (/\/(opt\/homebrew|usr\/local)\//.test(links)) throw new Error('Staged FFmpeg links Homebrew libraries:\n' + links);

    writeFileSync(
      join(out, 'README.txt'),
      [
        'FFmpeg, bundled with Clipyard',
        '',
        `Version: ${version}`,
        'FFmpeg is free software licensed under the GNU GPL version 3 (see LICENSE.txt; this build enables',
        'GPL components such as libx264 and libx265). It is a separate program; Clipyard runs it to read',
        'and export video.',
        '',
        'macOS build (Apple Silicon, static): https://ffmpeg.martin-riedl.de/',
        `  ${MAC_FFMPEG.url}`,
        `  ${MAC_FFPROBE.url}`,
        'Build script: https://git.martin-riedl.de/ffmpeg/build-script',
        'FFmpeg source code: https://ffmpeg.org/download.html and https://github.com/FFmpeg/FFmpeg (tag n9.1)',
        'x264 source: https://code.videolan.org/videolan/x264',
        '',
      ].join('\n'),
    );
    console.log(`Staged FFmpeg (pinned download)\n  ${version}\n  -> ${out}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---- Windows: this PC's FFmpeg --------------------------------------------------------------------
function stageWindows() {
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
}

if (process.platform === 'darwin') await stageMac();
else stageWindows();
