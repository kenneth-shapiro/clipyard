// macOS only: builds whisper.cpp (tag b5907) from its pinned source tarball and copies the two tools
// Clipyard's auto captions run, whisper-cli and whisper-vad-speech-segments, into src-tauri/whisper/
// so `npm run app:bundle:mac` can ship them. The folder is git-ignored.
// Static libraries, Metal on with the shader library embedded in the binary, Release, Apple Silicon.
// Needs Xcode command line tools and CMake (brew install cmake).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TAG = 'b5907';
const SOURCE = {
  url: `https://github.com/ggml-org/whisper.cpp/archive/refs/tags/${TAG}.tar.gz`,
  sha256: '6896da37782405144d9c26160d51bac9eca265dfe6b15c744b25342aa46fd56b',
};
// Same floor as src-tauri/tauri.bundle.macos.json (bundle.macOS.minimumSystemVersion).
const DEPLOYMENT_TARGET = '13.0';
const TOOLS = ['whisper-cli', 'whisper-vad-speech-segments'];

if (process.platform !== 'darwin') {
  console.error('stage-whisper.mjs builds whisper.cpp with Metal and only runs on macOS (Apple Silicon).');
  console.error('On Windows the app downloads whisper.cpp\'s release build the first time you use Auto captions.');
  process.exit(1);
}
if (process.arch !== 'arm64') {
  console.error(`The macOS build targets Apple Silicon (arm64); this Mac reports ${process.arch}.`);
  process.exit(1);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'src-tauri', 'whisper');
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });

try {
  run('cmake', ['--version'], { stdio: 'ignore' });
} catch {
  console.error('CMake not found. Install it with: brew install cmake');
  process.exit(1);
}

const tmp = mkdtempSync(join(tmpdir(), 'clipyard-whisper-'));
try {
  const res = await fetch(SOURCE.url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Download failed (${res.status}): ${SOURCE.url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const got = createHash('sha256').update(buf).digest('hex');
  if (got !== SOURCE.sha256) {
    throw new Error(`SHA-256 mismatch for ${SOURCE.url}\n  expected ${SOURCE.sha256}\n  got      ${got}`);
  }
  const tarball = join(tmp, `whisper.cpp-${TAG}.tar.gz`);
  writeFileSync(tarball, buf);
  run('tar', ['-xzf', tarball, '-C', tmp]);
  const src = join(tmp, `whisper.cpp-${TAG}`);
  if (!existsSync(join(src, 'CMakeLists.txt'))) throw new Error(`Unexpected archive layout: no ${src}/CMakeLists.txt`);

  const build = join(tmp, 'build');
  run('cmake', [
    '-S', src,
    '-B', build,
    '-DCMAKE_BUILD_TYPE=Release',
    '-DCMAKE_OSX_ARCHITECTURES=arm64',
    `-DCMAKE_OSX_DEPLOYMENT_TARGET=${DEPLOYMENT_TARGET}`,
    '-DBUILD_SHARED_LIBS=OFF',
    '-DGGML_METAL=ON',
    '-DGGML_METAL_EMBED_LIBRARY=ON',
    '-DGGML_NATIVE=OFF', // do not tune for the build machine's exact CPU
    '-DWHISPER_BUILD_TESTS=OFF',
    '-DWHISPER_BUILD_SERVER=OFF',
  ]);
  run('cmake', ['--build', build, '--config', 'Release', '--parallel', '--target', ...TOOLS]);

  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const tool of TOOLS) {
    const bin = join(build, 'bin', tool);
    if (!existsSync(bin)) throw new Error(`Build finished but ${bin} is missing.`);
    copyFileSync(bin, join(out, tool));
    chmodSync(join(out, tool), 0o755);
    run('codesign', ['--force', '--sign', '-', join(out, tool)]); // ad-hoc, so Apple Silicon will run it
    const links = execFileSync('otool', ['-L', join(out, tool)], { encoding: 'utf8' });
    if (/\/(opt\/homebrew|usr\/local)\/|@rpath\/lib(whisper|ggml)/.test(links)) {
      throw new Error(`${tool} depends on a library outside the system:\n${links}`);
    }
  }
  copyFileSync(join(src, 'LICENSE'), join(out, 'LICENSE.txt'));
  console.log(`Staged whisper.cpp ${TAG}\n  ${TOOLS.join(', ')}\n  -> ${out}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
