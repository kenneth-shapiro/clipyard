# Clipyard

A focused desktop editor for short-form video. Import your own clips, arrange and trim them on a
multitrack timeline, add text, captions and music, and render a verified MP4.

Clipyard is an original product (name, identity, layout and code). It is not affiliated with any
other video editor.

![Editor](docs/editor.png)

## What works

| Area | Implemented |
| --- | --- |
| Import & setup | Video, audio and image import (dialog, drag-and-drop onto the window); probing of duration, size, codec, frame rate; SHA-256 fingerprint; poster thumbnails, filmstrips and waveforms; automatic **low-res H.264 preview copies** for >1080p or browser-unplayable footage (originals are never modified); 9:16, 16:9 and 1:1 projects at 1080p/720p and 24/25/30/60 fps |
| Timeline | Video, overlay and audio tracks; place clips (button, or drag from the bin); trim with handles or Q/W; exact source in/out entry; split at playhead; move/reorder (drag or Ctrl+←/→), move between tracks; delete, ripple delete, remove gaps; **copy, cut, paste at the playhead and duplicate** (clips and text); visible snapping to edit points and playhead; zoomable ruler; per-clip and per-track mute; undo/redo (200 steps, drags coalesce into one step). All timeline positions are integer frame ticks. |
| Speed & time | **Speed 0.1×–10×** (keeps the original pitch by default, or lets it follow); later clips on the track move with the length change. **Reverse** (built from the original as a reversed copy in the background, with progress). **Freeze frame** at the playhead (3 s, adjustable). Source durations and timeline durations are shown side by side. |
| Composition | Crop, position, scale, Fit/Fill; **opacity, rotation, mirror/flip, picture fade in/out**; canvas background; editable text overlays (size, colour, bold, alignment, backing box, timing). **Transitions** on any cut where clips touch: dissolve, dip to black, dip to white, slide, push and wipe (with direction and length, plus "apply to all cuts"); audio crossfades with them. Preview and export are both generated from the same `Composition` model, including FFmpeg's own pixel rounding. |
| Captions & sound | SRT import (tolerant, markup-stripped, untrusted text drawn not interpreted), editable wording/timing in the inspector or on the timeline, caption style, burn-in toggle, SRT export. **Detach a video's sound** onto an audio track (and re-attach it); volume in dB from silent to **+12 dB**; **loudness normalisation** to −14 LUFS; **noise reduction** (light/medium/strong, previewed from a cleaned-up copy); fade in/out; "End with the video". |
| Export | MP4 · H.264 + AAC with progress, ETA, cancellation, disk-space pre-check, temp-file-then-rename (no half-written files), error classification with recovery hints, and automatic read-back verification (frames, video/audio duration, size, fps) shown next to the project's values. "Play in system player" and "Show in folder" open the result outside Clipyard. |
| Persistence | Versioned `.clipyard` JSON project (references only — absolute + relative path + hash, never media bytes); atomic saves; autosave/crash recovery; missing-media detection on open (auto-finds media moved next to the project), relink with content-hash check; export blocked while media is offline; thumbnails, filmstrips and waveforms rebuilt automatically when the cache was cleared or the project came from another computer; recent projects. |
| Sample content | "Open sample project" synthesises original footage, music and captions locally with FFmpeg test sources into its own folder (`%APPDATA%\app.clipyard.editor\samples`). The sample project is badged and kept apart from user projects. |

Not included by design: cloud sharing, licensed music, AI features/automatic transcription, colour grading, mobile editing.

## Requirements

- Windows 10/11 (x64) with the Microsoft Edge **WebView2** runtime (preinstalled on Windows 11).
- **FFmpeg** (external, not bundled): `ffmpeg.exe` and `ffprobe.exe`. Recommended:

  ```powershell
  winget install Gyan.FFmpeg.Essentials
  ```

  Clipyard searches, in order: a path you pick on the start screen ("Locate ffmpeg.exe…", saved in
  `%APPDATA%\app.clipyard.editor\settings.json`), the `CLIPYARD_FFMPEG` environment variable, `PATH`,
  and the winget install folders.
- To build: Node.js 20+, Rust stable (MSVC toolchain), Visual Studio C++ build tools (2019 or later).

## Run and build

A ready-built executable is in `app/Clipyard.exe` (needs WebView2 and FFmpeg as above). To build it
yourself:

```powershell
npm install
```

Long project paths: the VS2019 linker fails on paths over 260 characters. If your checkout lives in a
deep folder, point Cargo's output somewhere short first:

```powershell
$env:CARGO_TARGET_DIR = "$env:LOCALAPPDATA\clipyard-target"
```

Development (hot-reloading UI inside the desktop shell):

```powershell
npm run app:dev
```

Release executable (no installer) — written to `<target>\release\clipyard.exe`:

```powershell
npm run app:build
```

Test build for the automated checks. It is the same app plus the automation hooks and the full-disk
switches described under [Tests](#tests-and-acceptance-results). It writes to the same output path, so
rebuild with `npm run app:build` before shipping:

```powershell
npm run app:build:test
```

Windows installer (NSIS; downloads the NSIS tooling on first run):

```powershell
npm run app:bundle
```

## Output format and media engine

- **Container/codecs:** MP4, H.264 High profile via **libx264** (`yuv420p`, constant frame rate at the
  project rate, CRF 18/21/28 for High/Standard/Draft), **AAC-LC** 48 kHz stereo (192 kbps, 128 for
  Draft), `+faststart` for streaming. If the installed FFmpeg lacks libx264, Clipyard falls back to
  MPEG-4 Part 2 (`mpeg4`) and says so on the start screen and in the export dialog.
- **Engine:** an external FFmpeg installation driven as a separate process. Clipyard contains no codec
  code and does not distribute FFmpeg. The recommended gyan.dev builds are GPL-licensed because they
  include libx264; check the licence of whatever build you install before redistributing it.
- **Exact timing:** the canvas is a `color` source trimmed to exactly `durationTicks` frames; every
  layer is retimed by its speed (`setpts`), normalised to the project rate and trimmed to its exact
  frame count; audio is time-stretched (`atempo`, or `asetrate` when pitch follows speed), resampled
  to 48 kHz, trimmed to an exact sample count, delayed by an exact number of samples and mixed over a
  silent bed of the full duration.
- **Effects** are per-frame formulas shared with the preview (`src/model/composition.ts`): opacity and
  fades are `fade`/`colorchannelmixer` factors, rotation is `rotate` into an even-sized box, slide and
  push are `overlay` position expressions, a wipe crops a padded frame, a dip is a colour layer, all
  driven by the same smoothstep of the frame number. Noise reduction is FFmpeg's `afftdn`.
- **Derived copies:** reversed clips play from a reversed copy of the whole original (built in 2 s
  chunks so long files never have to fit in memory, one AAC encode, H.264 CRF 16), and noise
  reduction previews from an `afftdn`-processed copy of the sound. Both live in the cache, named by
  content hash, are rebuilt on demand, and are never written to the project file.
- **Text & captions** are rasterised by the same canvas code the preview uses (`src/render/textRaster.ts`)
  and composited by FFmpeg as PNGs, so exported text matches the preview pixel for pixel.

## Architecture

```
src/model/        UI-independent timeline model (pure TypeScript, unit-tested)
  types.ts        Project, Asset, Track, Clip, TextOverlay, CaptionCue, RenderJob …
  ops.ts          every edit as a pure function (throws EditError with a user message)
  history.ts      undo/redo        srt.ts  SubRip parse/write      ticks.ts  frame-tick math
  composition.ts  what is seen/heard at each frame — shared by preview and export
  renderPlan.ts   frozen export instructions compiled from the composition
  projectFile.ts  versioned file format, validation (zod), migrations, relative paths
src/render/       canvas preview engine + the shared text rasteriser
src/state/        editor store (history, autosave, import, proxies, export jobs)
src/ui/           React components (media bin, preview, inspector, timeline, dialogs)
crates/clipyard-core/   Rust orchestration, no Tauri dependency
  ffmpeg.rs  media.rs  plan.rs  filtergraph.rs  render.rs  project_io.rs  samples.rs  analysis.rs
  src/bin/clipyard-cli.rs   headless probe/render/verify/sync tools
src-tauri/        Tauri shell: validating commands, asset-protocol scoping, dialogs
```

The webview can only read media the user imported or opened, plus the thumbnails and preview copies
Clipyard made for it (asset-protocol access is granted file by file). File writes go through
Clipyard's own commands, which check extensions and sizes. Cache file names come only from validated
content hashes, so a hand-edited project file can't steer where thumbnails or preview copies are
written.

## Tests and acceptance results

```powershell
npm test                                   # 40 model tests (edits, speed/reverse/freeze, transitions, undo, SRT, file format, render plan)
cargo test -p clipyard-core                # 10 unit tests + end-to-end test against real FFmpeg
npm run app:build:test                     # test build for the next two commands
node --experimental-websocket scripts/app-acceptance.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>
node --experimental-websocket scripts/app-editing.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>
```

The last two commands drive the **real desktop app** through the WebView2 DevTools protocol, calling the
same store actions the UI buttons call. They need the test build (`npm run app:build:test`); a regular
build has no automation hooks and the scripts say so. `app-editing.mjs` builds an edit with every
editing feature (detached sound, 2× speed, reverse, freeze frame, push/wipe/dip, rotation, mirror,
opacity, picture fade, +6 dB, noise reduction, normalisation, copy/paste), exports it, checks it with
ffprobe and the flash/beep sync analysis, and compares preview frames with exported frames pixel by
pixel. `scripts/app-screens.mjs` captures the UI at several window
sizes with a keyboard-focus walk, and `scripts/app-parity.mjs` puts preview and exported frames side
by side (see `docs/preview-vs-export-crossfade.png`). Results from the final run (23 of 23 checks
passing on the test build) on this machine (Windows 11, FFmpeg 9.0.2):

| Check | Result |
| --- | --- |
| Two clips + text overlay + music with fades at 30 fps, saved, closed and reopened | identical edit after reopen, not dirty |
| Preview duration | played 180 frames in 6.01–6.06 s (project 6.00 s) |
| Preview A/V sync (media clock vs. timeline clock) | p95 drift 6–12 ms, max under 13 ms — including pressing play the moment a project opens (5 of 5 launches); previously ~0.25 s on that first play (issue #1), fixed by keeping preview media unmuted and doing all gain in Web Audio |
| Export frames / durations | 180 frames; video 6.000 s; audio 6.000 s; 720×1280 @ 30 fps |
| Export A/V sync (white-flash vs 1 kHz-beep detection on the file) | flashes at 0.5/1.5/2.5 s, max offset 0.6 ms |
| Independent reader | ffprobe reports H.264/AAC; full decode with `ffmpeg -xerror` passes |
| Export cancellation | cancelled at ~2%, no output or partial file left, next export succeeds |
| Malformed media (random bytes, empty, text-as-video) | rejected with a readable message, nothing added |
| Truncated source | export completes but surfaces FFmpeg's decode warnings in the result |
| Missing source | detected on reopen, export blocked, relink to the moved file (hash verified) |
| Storage exhaustion (simulated) | export refuses before writing; save fails, edits stay open and marked unsaved; previous project file intact |
| Crash recovery | edits made, app killed after autosave, relaunched: the start screen offers the edits back and restoring them gives the same timeline, marked unsaved |
| Reload recovery | reloading the window mid-edit offers the unsaved edits back the same way |
| Thumbnail cache cleared | reopening rebuilds every poster, filmstrip and waveform; they display, with no undo step and no unsaved-changes mark |
| Release build | `npm run app:build` output has no `window.__clipyard`, reports no test hooks, and saves normally even with `CLIPYARD_SIMULATE_DISK_FULL=1` set |
| Proxies | 1440p source gets a 540p preview copy with identical duration; original bytes unchanged |
| Keyboard | frame step, ±1 s, Home, split (S), undo (Ctrl+Z), next edit (↓) |
| Editing features (`app-editing.mjs`, 15 of 15 passing) | detach/re-attach sound; reversed copy built and used; freeze frame at the playhead; push, wipe and dip on the cuts; +6 dB, noise reduction and normalisation (measured −22.2 LUFS, set +8.2 dB); copy/paste/duplicate; the export of all of it has exact frames and durations, passes ffprobe, and keeps A/V in sync at 2× with detached sound (max 14 ms) |
| Preview vs export, pixel by pixel | mid-push, rotated + mirrored + reversed, mid-wipe, freeze + dip and picture fade-out frames: mean difference 1.8–6.3 of 255, at most 0.4% of pixels noticeably different |
| Native dialogs, by hand (mouse and keyboard on the real windows) | Import media, Save project as, Open project, export Save as and Relink pickers all work; relinking a moved file updates both the absolute and the relative path in the saved project |
| Separate player, by hand | the sample export (255 frames, 8.5 s, 1080×1920) opened from "Play in system player" plays start to finish in Windows Media Player with the title, captions and crossfade intact (`docs/media-player-title.jpg`, `docs/media-player-meadow.jpg`) |

Test hooks exist only in debug builds and the test build, never in `npm run app:build` output:
`window.__clipyard` (the automation entry point), `CLIPYARD_TEST_FREE_BYTES=<n>` (overrides the
free-space reading) and `CLIPYARD_SIMULATE_DISK_FULL=1` (makes project, settings and autosave writes
fail as a full disk would). A release build ignores those variables entirely.

## Keyboard

Space play/pause · ←/→ frame (Shift: 1 s) · ↑/↓ previous/next edit · Home/End · S split ·
Q/W trim start/end to playhead · , / . nudge (Shift: 10 frames) · Ctrl+←/→ swap with neighbour ·
Alt+↑/↓ move to track · Delete / Shift+Delete ripple · G remove gaps · F freeze frame · N snapping ·
T add text · +/− zoom · Ctrl+C / Ctrl+X / Ctrl+V copy, cut, paste · Ctrl+D duplicate ·
Ctrl+Shift+D detach / re-attach sound · Ctrl+Z / Ctrl+Shift+Z · Ctrl+I import · Ctrl+S / Ctrl+Shift+S ·
Ctrl+E export · ? shortcuts.
Single-key shortcuts can be turned off in the shortcuts dialog. Every timeline/canvas drag has a
keyboard or inspector alternative.

## Known limits

- Windows only has been built and tested. macOS/Linux should build with Tauri but are unverified.
- Storage exhaustion is verified with the simulation hooks, not by filling a real disk.
- Playback in Media Player was checked by watching the picture; audio there was confirmed by ffprobe
  and the sync analysis, not by ear.
- Transitions need the two clips to touch; the incoming clip overlaps the outgoing one, so the
  project gets shorter by the transition length. One transition per cut.
- At speeds below 0.25× or above 4× the preview plays silently (a browser-engine limit); the export
  keeps the sound. A reversed clip with noise reduction previews without the noise reduction; the
  export applies it.
- Reversing builds a high-quality reversed copy of the whole media file in the cache; long or
  high-resolution files take a while and need disk space (shown as progress, cancellable).
- Detached sound moves independently of its video (no linked moving); re-attach to put it back.
- No keyframes, speed curves or colour management yet. Untagged sources can show slightly different
  colours in the preview than in the export.
- Animated GIF and TIFF are not supported; anamorphic (non-square-pixel) video is treated as square.
- Exports are limited to 400 layers (clips + captions + text) and 3 hours.
