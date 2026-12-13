# Clipyard

A focused desktop editor for short-form or long-form video. Import your own clips, arrange and trim them on a
multitrack timeline, add text, captions and music, and render a verified MP4.

Clipyard is an original product (name, identity, layout and code). It is not affiliated with any
other video editor.

![Editor](docs/editor.png)

## What works

| Area | Implemented |
| --- | --- |
| Import & setup | Video, audio and image import (dialog, or drag-and-drop onto the window; files dropped on the timeline are also added where they land); probing of duration, size, codec, frame rate; SHA-256 fingerprint; poster thumbnails, filmstrips and waveforms; automatic **preview copies** for footage the preview can't play directly: H.264 in MKV (OBS recordings) is copied into MP4 with the picture untouched, so the preview shows the original pixels; footage over 2560×1600 or in other formats is re-encoded with a 1080 short side; copies made by older versions (540p) are rebuilt when a project opens (originals are never modified); projects in **9:16, 16:9, 1:1, 4:5, 3:4, 4:3, 21:9 and 2:1** at 720p, 1080p or 2K (1440p) and 24/25/30/60 fps |
| Timeline | Video, overlay and audio tracks; place clips (button, drag from the Media panel, or drop files from the computer onto the timeline): the **main track lines clips up** (a clip dropped on it joins the clip before the drop point, and the clips after it move along to make room), other tracks take the clip where it is dropped, and the timeline shows where it will land before you let go; trim with handles or Q/W; exact source in/out entry; split at playhead; move/reorder (drag or Ctrl+←/→), move between tracks; delete, ripple delete, remove gaps; **copy, cut, paste at the playhead and duplicate** (clips and text); visible snapping to edit points and playhead; zoomable ruler; per-clip and per-track mute; undo/redo (200 steps, drags coalesce into one step). All timeline positions are integer frame ticks. |
| Speed & time | **Speed 0.1×–10×** (keeps the original pitch by default, or lets it follow); later clips on the track move with the length change. **Reverse** (built from the original as a reversed copy in the background, with progress). **Freeze frame** at the playhead (3 s, adjustable). Source durations and timeline durations are shown side by side. |
| Composition | Crop, position, scale, Fit/Fill; **opacity, rotation, mirror/flip, picture fade in/out**; canvas background; text (see Text below). **Transitions** on any cut where clips touch: dissolve, dip to black, dip to white, slide, push and wipe (with direction and length, plus "apply to all cuts"); audio crossfades with them. A transition plays across the cut (half before, half after) without moving either clip, so the video keeps its length: each clip plays on into its footage past the cut, and where there is none its edge frame repeats (the transition panel says for how many frames). Preview and export are both generated from the same `Composition` model, including FFmpeg's own pixel rounding. |
| Keyframes | **Position, scale, rotation, opacity and volume** animate with keyframes: **◀ ◆ ▶** next to each property in the inspector jump to the previous keyframe, add or remove one at the playhead, and jump to the next; once a property is animated, changing its value (slider, number box or dragging on the canvas) sets a keyframe there. Linear or ease-in-and-out curves, keyframe marks on timeline clips (click to jump). Keyframes stay attached to the picture through trims, splits and speed changes; a freeze frame holds the animated values of its frame. |
| Animations | An **Animation** tab for video and image clips: **In** (fade, zoom in/out, slide from each side, rise, drop with a bounce, spin, pop, swing, shake), **Out** (the same played backwards: fade, shrink, grow, slide away, sink, lift off, spin, pop, swing, shake) and **Combo** (slow zoom in/out, pan left/right, sway, pulse, bounce, wobble, shake, spin), each with a **Duration** slider; tiles show the motion on hover. A clip has an In and an Out, or a Combo instead of both. The timeline marks how long each runs. Presets are merged into the clip's keyframes when the picture is built, so they combine with hand-made keyframes and the export matches the preview. |
| Left panel | Six sections: Media, Text, Captions, **Transitions** (15 animated previews: dissolve, dips, and slide/push/wipe in four directions), **Filters** (14 built-in looks with thumbnails rendered by the export's own colour maths) and **Adjustment** (custom adjustment layer, **My presets**, and a **LUT library** kept between projects). Click an item to apply it — to the selected clip or adjustment layer, the cut nearest the playhead, or a new adjustment layer at the playhead — or drag it onto a clip, a cut or an empty spot on the timeline. |
| Clip panel | Tabs for **Video** (Basic / Remove BG / Mask), **Audio**, **Speed**, **Animation** (In / Out / Combo), **Adjust**. Basic: scale with a **Uniform scale** switch (Scale X / Scale Y), **position in pixels** from the centre, rotation box and **dial**, six **align** buttons, Fit/Fill, mirror/flip, opacity, canvas and crop, each section with a reset button. Speed: an editable **Duration** box and **Change audio pitch**. Audio fades are sliders in seconds. Transitions and adjustment layers have their own inspector. |
| Colour & looks | **Adjust** tab in three groups — Colour (temp, tint, saturation), Lightness (exposure, contrast, highlight, shadow, **whites, blacks, brilliance**) and Effects (**sharpen, clarity, fade**, and a vignette that darkens or lightens) — plus a filter with intensity, a **LUT menu** (.cube, 3D, up to 65³) with intensity, **Save as preset** and "Apply to all clips on this track". **Adjustment layers** on their own timeline lane grade everything below them for their time range. |
| Cutout & canvas | **Remove BG**: chroma key with an eyedropper on the preview, strength, edge softness and green/blue spill removal. **Mask**: an "Add mask" gallery (line, mirror, circle, rectangle, star, heart, text) with **on-canvas handles** to move, resize, rotate and feather, plus round corners and invert — masks follow the clip as it moves. **Canvas** per clip: none, a **colour**, or a **blur** (light/medium/strong) behind clips that don't cover the frame, also for a whole track. |
| Player | Rotated selection box with a **rotate handle**, **snapping** to the canvas edges, centre and guides (Alt to move freely), **rulers and guides** (drag a guide out of a ruler, drag it off to remove it), a **safe zone** overlay, zoom (Fit, 25–200%) and a **Performance** quality that draws the preview at half resolution. |
| Text | A Text panel and inspector: **style tiles** add text with a look; **Text › Basic** has the font (installed fonts, checked on this computer), size, **bold / underline / italic**, **case** (TT / tt / Tt), colour, **character and line spacing**, alignment, **preset styles** (None plus 12) and your own (**Save as preset**), and the tick-box sections **Blend** (opacity), **Stroke**, **Background** (colour, opacity, roundness, padding) and **Shadow** (colour, opacity, blur, distance, angle). **Text › Animation**: **In** (fade, zoom in/out, pop, slide from each side, rise, drop, spin, swing, shake, **typewriter**, **word by word**), **Out** (the same backwards: fade, shrink, grow, slide away, sink, lift off, spin, swing, shake, erase, words away) and **Loop** (pulse, heartbeat, float, bounce, sway, wobble, shake, blink, spin) with a length / speed slider. One renderer draws text for the preview and the export; movement uses the same keyframes on both sides, and changing text (typewriter, word highlight) is exported as a sheet of states switched at exact frames. |
| Captions & sound | **Auto captions**: recognises the speech on the timeline **on this computer** with whisper.cpp (a one-time, checksum-checked download of the engine, a voice-activity model and a speech model — Fast 57 MB, Balanced 181 MB (default) or Most accurate 547 MB), with spoken language (or detect), caption length (short / medium / sentences), **Identify filler words** (leaves um, uh… out), Delete current captions, and names/words to expect; then **Generate**. **Caption templates**: 12 ready-made looks, most with the word highlight built in (yellow word, purple box, boxed…), applied to every caption in one click. Each word is timed (to within about a quarter of a second): the **word highlight** lights up the spoken word in a colour or on a box, and the timings follow trims and edits. Captions share the full text style (**Apply to all captions**, or untick it to change one caption) and In / Out / Loop animations. SRT import (tolerant, markup-stripped, untrusted text drawn not interpreted), editable wording/timing in the inspector or on the timeline, burn-in toggle, SRT export. **Detach a video's sound** onto an audio track (and re-attach it); volume in dB from silent to **+12 dB**, set in the inspector or by **dragging the volume line** on the clip in the timeline (video clips show their waveform under the filmstrip, sound clips across the clip; waveforms rise from the bottom, scaled so each file's loudest moment fills them, and shrink or grow with the volume; the level shows in dB while dragging, snaps to 0 dB, and follows keyframes and fades); **loudness normalisation** to −14 LUFS; **noise reduction** (light/medium/strong, previewed from a cleaned-up copy); fade in/out; "End with the video". |
| Export | One dialog with a **name and folder** and four parts you can tick together: **Video** (MP4 in H.264 or HEVC; **720p, 1080p, 2K or 4K**, rendered at that size so text stays sharp; 24/25/30/50/60 fps; bit rate Recommended / Higher / Lower / Custom), **Audio** (MP3, WAV or M4A), **GIF** (small/medium/large at 10/15/20 fps) and **Captions** (.srt) — with a **size estimate**. Under Advanced: the encoder — CPU (x264/x265) or the **graphics card** (NVIDIA NVENC, AMD AMF, Intel Quick Sync; Clipyard test-encodes once to see which actually work; "Automatic" picks a working one) — and **export just part of the timeline**. Every export has progress, ETA, cancellation, disk-space pre-check, temp-file-then-rename (no half-written files), error classification with recovery hints, and automatic read-back verification (frames, video/audio duration, size, fps) shown next to the project's values. "Play in system player" and "Show in folder" open the result outside Clipyard. |
| Persistence | Versioned `.clipyard` JSON project (references only — absolute + relative path + hash, never media bytes); every new project gets its own folder (`Videos\Clipyard Projects\<name>` by default, changeable under **Save in**) and is saved there at once; edits save themselves into the project file a moment later (the top bar shows Saving… / Saved, click it to show the file), so leaving or closing never asks about unsaved changes; atomic saves; crash recovery for a project without a file (the sample), and a recovery offer survives starting or closing other projects; missing-media detection on open (auto-finds media moved next to the project), relink with content-hash check; export blocked while media is offline; thumbnails, filmstrips and waveforms rebuilt automatically when the cache was cleared or the project came from another computer; recent projects. |
| Sample content | "Open sample project" synthesises original footage, music and captions locally with FFmpeg test sources into its own folder (`%APPDATA%\app.clipyard.editor\samples`). The sample project is badged and kept apart from user projects. |

Not included (yet): automatic background removal (without a green screen), text templates and bubbles, translated captions; cloud sharing, licensed music and templates, advanced colour grading (wheels, curves, scopes) and mobile editing are out of scope.

## Requirements

- Windows 10/11 (x64) with the Microsoft Edge **WebView2** runtime (preinstalled on Windows 11).
- **FFmpeg**: `ffmpeg.exe` and `ffprobe.exe`. The Windows installer ships them; the bare
  `Clipyard.exe` needs them installed. Recommended:

  ```powershell
  winget install Gyan.FFmpeg.Essentials
  ```

  Clipyard searches, in order: a path you pick on the start screen ("Locate ffmpeg.exe…", saved in
  `%APPDATA%\app.clipyard.editor\settings.json`), the `CLIPYARD_FFMPEG` environment variable, the
  `ffmpeg` folder next to `Clipyard.exe` (where the installer puts it), `PATH`, and the winget install
  folders.
- **Auto captions** download their speech recognition the first time you use them (from the Captions
  panel): whisper.cpp's Windows build from its GitHub releases and the models from its Hugging Face
  page, each pinned to a SHA-256 and checked before use, into `%LOCALAPPDATA%\app.clipyard.editor\speech`.
  Recognition runs on this computer; no sound is uploaded.
- To build: Node.js 20+, Rust stable (MSVC toolchain), Visual Studio C++ build tools (2019 or later).
- **macOS** (Apple Silicon, macOS 13 or later): the `.dmg` is self-contained, with a static FFmpeg and
  whisper.cpp inside, so there is nothing to install. To build it you also need Xcode command line tools
  (`xcode-select --install`) and CMake (`brew install cmake`). The Mac app is built from source and by CI; it is
  not yet tested as thoroughly as the Windows one. Auto captions on the Mac use the bundled whisper.cpp
  (Metal) and download only the models.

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

Windows installer with FFmpeg bundled — one file to share, written to
`<target>\release\bundle\nsis\Clipyard_<version>_x64-setup.exe` (about 57 MB). It first copies this PC's
FFmpeg and its GPL license into `src-tauri/ffmpeg/` (git-ignored; set `CLIPYARD_FFMPEG` to pick a
different copy), then builds the NSIS installer (downloads the NSIS tooling on first run). It installs
per user, with no admin prompt, into `%LOCALAPPDATA%\Clipyard`, adds a Start-menu shortcut and an
uninstaller. It is unsigned, so SmartScreen asks for **More info → Run anyway** the first time:

```powershell
npm run app:bundle
```

### macOS

On an Apple Silicon Mac, with Node.js 20+, Rust stable, Xcode command line tools and CMake:

```sh
npm install
npm run app:bundle:mac
```

It downloads a pinned static FFmpeg build (ffmpeg.martin-riedl.de, SHA-256 checked) into
`src-tauri/ffmpeg/`, builds whisper.cpp `b5907` from its pinned source archive (static, Metal) into
`src-tauri/whisper/` (both git-ignored), then writes `Clipyard.app` and a `.dmg` under
`target/aarch64-apple-darwin/release/bundle/` (`macos/` and `dmg/`). Inside the app,
`Contents/Resources/ffmpeg/` holds `ffmpeg`, `ffprobe`, the GPL license and a README with source links, and
`Contents/Resources/whisper/` holds `whisper-cli` and `whisper-vad-speech-segments`. `npm run app:dev` and
`npm run app:build` work as on Windows, with FFmpeg from `PATH` (`brew install ffmpeg`).

The app is only ad-hoc signed, not notarized, so Gatekeeper blocks it the first time ("Clipyard can't be
opened because Apple cannot check it for malicious software"). Drag it to Applications, try to open it once,
then go to **System Settings → Privacy & Security**, scroll to the message about Clipyard and click **Open
Anyway**. Alternatively, run `xattr -dr com.apple.quarantine /Applications/Clipyard.app`. This is needed
once per download. What to check on a real Mac is listed in [docs/mac-testing.md](docs/mac-testing.md).

### Continuous integration

`.github/workflows/build.yml` runs on every push and pull request to `main`, on Windows and on an Apple
Silicon Mac runner: type check, `vitest`, `cargo test -p clipyard-core`, then the installer (`app:bundle`) and
the dmg (`app:bundle:mac`), uploaded as workflow artifacts. Pushing a tag such as `v0.1.0` also attaches both
to a draft GitHub release for that tag. The speech end-to-end test skips itself in CI (it needs
`CLIPYARD_SPEECH_DIR`).

## Output format and media engine

- **Container/codecs:** MP4 with H.264 High profile (**libx264**, CRF 18/21/28 for High/Standard/Draft)
  or HEVC (**libx265**, tagged `hvc1`), or the GPU encoders `h264/hevc_nvenc`, `_amf` and `_qsv` at
  matching quality levels or a target bitrate; `yuv420p` at a constant frame rate; **AAC-LC** 48 kHz
  stereo (192 kbps, 128 for Draft), `+faststart` for streaming. Sound-only exports are MP3
  (libmp3lame), 16-bit WAV or AAC in M4A. If the installed FFmpeg lacks libx264, Clipyard falls back to
  MPEG-4 Part 2 (`mpeg4`) and says so on the start screen and in the export dialog.
- **Resolution, frame rate and range:** the composition is rebuilt at the export size (text scales
  with it); a different frame rate drops or repeats frames from the project rate and is trimmed to an
  exact frame count; a range export trims the finished picture and sound to exact frames and samples.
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
- **Keyframes** compile to the same piecewise curve on both sides (`keyframeValue` in
  `src/model/keyframes.ts` ↔ `kf_expr` in `filtergraph.rs`): position is an `overlay` expression,
  rotation a per-frame `rotate` angle, scale a per-frame `scale` (`eval=frame`) of a picture processed
  once at its largest size, opacity a `colorchannelmixer` driven by `sendcmd`, volume a per-frame
  `volume` expression.
- **Looks, keys and masks** (`src/model/look.ts`): chroma key is `chromakey` on a BT.601 copy made from
  the RGB picture (only its alpha is merged back), spill removal `despill`, LUTs `lut3d` (trilinear,
  with the intensity baked into a temporary table), white balance and saturation `colorchannelmixer`,
  the tone curve `lutrgb` (exposure, contrast, highlights, shadows, whites, blacks, brilliance, fade),
  sharpen and clarity `unsharp` on the luma (5×5 and 13×13), and the vignette a multiply against
  `cos(a·d)⁴` — or a screen with its inverse to lighten (FFmpeg's `vignette` filter drops
  transparency). Filters are sets of these same adjustments, so they need nothing extra. Adjustment
  layers run the same steps on the finished picture with `enable` set to their frames; the RGB
  conversion around them uses accurate rounding, because swscale's default round trip darkens every
  frame by about half a level. The preview runs the same steps in one WebGL2 shader
  (`src/render/effectsGL.ts`), quantising to 8 bits between steps the way FFmpeg's filters do. Masks are
  drawn by one shared renderer (`src/render/maskRaster.ts`) — on screen for the preview, as a PNG for
  FFmpeg's `maskedmerge`. Blurred backgrounds are shrink → Gaussian blur → enlarge on both sides.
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
  keyframes.ts    keyframe curves        look.ts  colour / key / vignette maths
  renderPlan.ts   frozen export instructions compiled from the composition
  projectFile.ts  versioned file format, validation (zod), migrations, relative paths
src/render/       canvas preview engine, WebGL2 effects pass, shared text and mask renderers
src/state/        editor store (history, autosave, import, proxies, LUTs, export jobs)
src/ui/           React components (media bin, preview, inspector tabs, timeline, dialogs)
crates/clipyard-core/   Rust orchestration, no Tauri dependency
  ffmpeg.rs  media.rs  plan.rs  filtergraph.rs  render.rs  lut.rs  project_io.rs  samples.rs  analysis.rs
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
npm test                                   # 108 model tests (edits, drops, keyframes, looks, text, captions, file format, render plan …)
cargo test -p clipyard-core                # 30 unit tests + end-to-end tests against real FFmpeg (and speech recognition, when installed)
npm run app:build:test                     # test build for the next six commands
node --experimental-websocket scripts/app-acceptance.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>
node --experimental-websocket scripts/app-editing.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>
node --experimental-websocket scripts/app-batchA.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>
node --experimental-websocket scripts/app-panels.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>
node --experimental-websocket scripts/app-text.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>
node --experimental-websocket scripts/app-drop.mjs <clipyard.exe> <work-dir> <clipyard-cli.exe>
```

The end-to-end Rust test renders, through FFmpeg, a keyframed clip (position, scale, rotation,
opacity) being wiped in, a keyed and graded clip with a LUT, vignette and mask, a blurred background,
volume keyframes, an adjustment layer, a colour canvas, a range at 60 fps in HEVC, a GIF and
MP3/WAV/M4A sound-only files, and checks each result. It also checks that a quiet recording (a
−30 dB tone) gets a waveform that fills its strip, with bars rising from the bottom. `text_e2e` exports
a text sheet that switches state at an exact frame while sliding and fading in, and checks the pixels;
`speech_e2e` (run with `CLIPYARD_SPEECH_DIR` pointing at an installed speech folder) recognises a
sentence spoken by Windows' text-to-speech and checks each word and its timing.

The last six commands drive the **real desktop app** through the WebView2 DevTools protocol, calling the
same store actions the UI buttons call (`app-panels.mjs` and `app-drop.mjs` also click the panels and make real pointer
drags). They need the test build (`npm run app:build:test`); a regular
build has no automation hooks and the scripts say so. The test build keeps its own browser storage
(`test-profile` in the app's local data folder) and its own recovery file, so a run never touches
your recent projects, presets or crash recovery, and can run while your own Clipyard is open. `app-editing.mjs` builds an edit with every
editing feature (detached sound, 2× speed, reverse, freeze frame, push/wipe/dip, rotation, mirror,
opacity, picture fade, +6 dB, noise reduction, normalisation, copy/paste), exports it, checks it with
ffprobe and the flash/beep sync analysis, and compares preview frames with exported frames pixel by
pixel. `app-text.mjs` adds text from the style tiles, uses Text › Basic (pattern, case, an installed
font, the shadow section) and Text › Animation (Pop in, Pulse loop), runs auto captions on a sentence
spoken by Windows' text-to-speech (downloading speech recognition first if it isn't installed),
styles captions for all and for one, turns on the word highlight and a caption animation, exports,
compares preview and export while text pops in, pulses, fades in and highlights a word, and checks
save → reopen. `app-drop.mjs` drags media from the Media panel onto the main track (past the end and
over the middle of a clip), the overlay track and the main row with a song, checking the preview of
where each lands, and drops files as if from the computer (a new file on main, an already-imported
one on the overlay track, one on the player); Tauri's own drop event can't be produced by a script,
so it calls the handler that event calls, with the drop point. It also plays across a cut between
lined-up clips and checks that every frame has a picture and that the next clip, started a moment
early, keeps running into its cut. `scripts/app-screens.mjs` captures the UI at several window
sizes with a keyboard-focus walk, and `scripts/app-parity.mjs` puts preview and exported frames side
by side (see `docs/preview-vs-export-crossfade.png`). Results from the final run (26 of 26 checks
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
| Project folders and autosave | a new project makes `<projects folder>\<name>\<name>.clipyard` at once; edits land in that file about a second later with no Save; going Home right after an edit saves it without a prompt; a taken name gets `<name> (2)` |
| Crash after editing a project with a file | app killed after autosave, relaunched: reopening the project has every edit and nothing needs recovering |
| Crash recovery (project with no file) | app killed after autosave, relaunched: the start screen offers the edits back and restoring them gives the same timeline, marked unsaved; the offer survives starting and closing another project and closing the window |
| Reload recovery | reloading the window mid-edit offers the unsaved edits back the same way |
| Thumbnail cache cleared | reopening rebuilds every poster, filmstrip and waveform; they display, with no undo step and no unsaved-changes mark |
| Release build | `npm run app:build` output has no `window.__clipyard`, reports no test hooks, and saves normally even with `CLIPYARD_SIMULATE_DISK_FULL=1` set |
| Preview copies | 1440p H.264 MP4 plays directly; a 1440p60 H.264 MKV gets an MP4 copy whose decoded frames are identical to the source (the preview decodes 2560×1440 and matches the source frame); a portrait 4K clip gets a 1080×1920 copy; durations identical, original bytes unchanged; a project pointing at an old 540p copy rebuilds it at full size on open, deletes the old one and isn't marked unsaved |
| Keyboard | frame step, ±1 s, Home, split (S), undo (Ctrl+Z), next edit (↓) |
| Editing features (`app-editing.mjs`, 17 of 17 passing) | detach/re-attach sound; reversed copy built and used; freeze frame at the playhead; push, wipe and dip played across the cuts (clips that run out of footage repeat their edge frame); +6 dB, noise reduction and normalisation (measured −22.2 LUFS, set +8.2 dB); copy/paste/duplicate; the export of all of it has exact frames and durations, passes ffprobe, and keeps A/V in sync at 2× with detached sound (max 14 ms) |
| Preview vs export, pixel by pixel | mid-push with the outgoing clip repeating its last frame, rotated + mirrored + reversed, a wipe before, at and after its cut (from a repeated first frame, over a reversed clip repeating its last frame), a dip into a freeze with the outgoing clip playing past its cut, and a picture fade-out: mean difference 1.5–7.0 of 255, at most 2.8% of pixels noticeably different. The largest is the mid-wipe frame, where half the picture is the meadow's first frame, noise-like cells that compare poorly after both are shrunk: the difference is spread evenly over that half, not at the wipe edge |
| Batch A features (`app-batchA.mjs`, 18 of 18 passing) | keyframes via the ◆ button and edits at the playhead, curves and keyframe navigation; a 3×3×3 LUT loaded and applied; the eyedropper picks the green from the preview; inspector tabs (Video / Audio / Speed / Animation / Adjust, with Basic / Remove BG / Mask) and ◀ ◆ ▶ keyframe controls; export of everything with exact frames; the key keeps the grey subject and removes the green; a 1080p / 60 fps HEVC range export on the graphics card (hevc_nvenc, 240 frames); an MP3 sound-only export; save → reopen keeps all 12 keyframes, the look, key and mask |
| Batch A preview vs export | keyframed scale/position/rotation/opacity over a blurred background (start, middle, end), a graded + LUT + vignette clip under a keyed, masked clip, a wipe into an animated clip before and after its cut: mean difference 2.8–4.7 of 255, at most 1.9% of pixels noticeably different |
| Panels & canvas (`app-panels.mjs`, 34 of 34 passing) | the **Animation** tab's In / Out / Combo galleries (tiles move on hover), a slide-in and a fade-out set by clicking, the Duration box, bands on the timeline clip as long as each animation, a combo replacing both and Undo bringing them back; a 16:9 2K project made from the New project form and exported at 2560×1440; dragging the timeline volume line (dB shown while dragging, 0 dB snap, one undo step, silent at the bottom, a keyframe at the playhead when the volume is animated); waveforms under video clips and across sound clips, lined up with the trim and shrinking when the clip is turned down; six left-panel sections; a transition clicked onto the cut nearest the playhead and another **dragged** onto a cut; the transition plays across the cut (nothing moves, the length stays, its chip sits on the join) and, with no footage before the cut, the panel and a notice say the first frame repeats for 7 frames; 14 filter thumbnails; a filter clicked onto the selected clip, clicked with nothing selected (adds a filter layer at the playhead) and **dragged** onto a clip; a custom adjustment layer with its own inspector; a saved preset applied with one click, deleted and restored with Undo; pixel position (Y up), align, Scale X/Y, rotation box and dial, section reset; the mask gallery and **dragging the mask's centre handle**; Duration box, Change audio pitch, fades in seconds; rulers with a **guide dragged out**, safe zone, 50% zoom, half-resolution preview; **snapping** to the centre (and not with Alt), the **rotate handle**; the export dialog writing MP4 + GIF (135 frames at 15 fps) + SRT together with every check matching; nothing truncated or cut off at 1100, 1280 and 1440 px; save → reopen keeps adjustment layers, filters, canvas and masks |
| Panels & canvas preview vs export | a slide-in animation over a colour canvas, a spin-out animation, colour canvas behind a scaled clip with a filter and a filter layer, Noir + whites/blacks/brilliance/fade/sharpen/clarity + a lightening vignette, a push under a filter layer (from a repeated first frame, and with the outgoing clip playing past its cut), a dip to black, a grey adjustment layer over a star-masked clip, the star mask alone: mean difference 0.4–7.0 of 255, at most 0.9% of pixels noticeably different |
| Timeline drops (`app-drop.mjs`, 9 of 9 passing) | real pointer drags from the Media panel: onto the main track past the end (lined up with the last clip, no gap), over the second half of a clip (inserted after it, the next clip moving along), onto the overlay track (at the drop point, main untouched) and a song onto the main row (onto the music track at the drop point), each previewed on the timeline before the drop exactly where it lands; files dragged over the timeline show an "Add here" marker (the import overlay steps aside) and elsewhere the overlay says the timeline adds them; a new file dropped on main is imported and lined up (one undo removes the clip, the import stays); an already-imported file dropped on the overlay track is reused without a notice; a file dropped on the player is only imported; playing across the cut, every frame has a picture and the next clip, started early, is never paused and restarted before its cut (the old behaviour, 3–4 restarts per play when the start-up estimate shrank, failed this check) |
| Gray flash at cuts (a 2560×1440 project of 1440p60 OBS recordings and a 4K intro, 7 cuts including one made by split + ripple delete, 3 plays each) | before: 20–40 draws per cut showed the background while the next clip seeked to its first frame; after: 0 |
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

- Windows is built and tested end to end. The macOS build (Apple Silicon) is built and unit-tested in CI
  but hasn't been run on a real Mac yet — see [docs/mac-testing.md](docs/mac-testing.md). Linux is unverified.
- Storage exhaustion is verified with the simulation hooks, not by filling a real disk.
- Playback in Media Player was checked by watching the picture; audio there was confirmed by ffprobe
  and the sync analysis, not by ear.
- Transitions need the two clips to touch. One transition per cut. Projects saved before format 4
  (when the incoming clip overlapped the outgoing one) open with each overlap turned into a cut at
  its middle, so they look exactly as before.
- At speeds below 0.25× or above 4× the preview plays silently (a browser-engine limit); the export
  keeps the sound. A reversed clip with noise reduction previews without the noise reduction; the
  export applies it.
- Reversing builds a high-quality reversed copy of the whole media file in the cache; long or
  high-resolution files take a while and need disk space (shown as progress, cancellable).
- Detached sound moves independently of its video (no linked moving); re-attach to put it back.
- Keyframes cover position, scale, rotation, opacity and volume; colour adjustments, masks and the
  key are not animatable yet, and there are no speed curves. Masks have no brush or pen shape.
- Scale X / Scale Y: the height ratio (stretch) is one fixed value, so with animated scale both
  sides grow together.
- GIF frame delays are stored in hundredths of a second, so a 15 fps GIF alternates 7 and 6.
- No colour management: untagged sources can show slightly different colours in the preview than in
  the export (the browser decodes them as BT.709, FFmpeg as BT.601).
- Colour, key, LUT and mask effects preview through WebGL2; without it the preview shows the clip
  untouched (and says so) while the export still applies them.
- GPU encoders make larger files than x264/x265 at the same visual quality; choose "Software" in the
  export dialog when file size matters more than speed. HEVC files need a device or player that
  supports HEVC.
- Animated GIF and TIFF can't be imported (GIF export works); anamorphic (non-square-pixel) video is
  treated as square.
- Exports are limited to 400 layers (clips + captions + text) and 3 hours.

## License

Clipyard is released under the [MIT License](LICENSE). The Windows installer also ships FFmpeg, a
separate program under the GNU GPL; its license and source links are installed next to it in the
`ffmpeg` folder. The Mac app ships a static FFmpeg build (GPL, with libx264) the same way, in
`Contents/Resources/ffmpeg`, and whisper.cpp (MIT, `whisper-cli` and `whisper-vad-speech-segments`) in
`Contents/Resources/whisper` with its license.
