# Testing the Mac build

The Mac version is built by GitHub Actions (`.github/workflows/build.yml`, job "macOS (Apple
Silicon)") and has not yet been run on a real Mac. This list covers everything that can only be
checked there. It needs an Apple Silicon Mac (M1 or later) on macOS 13 or later.

## Get the app

1. Open the repo's **Actions** tab, pick the latest green **Build** run on `main`, and download the
   **clipyard-macos** artifact (needs a GitHub login). Unzip it to get `Clipyard_<version>_aarch64.dmg`.
   Tagged releases also carry the dmg.
2. Open the dmg and drag **Clipyard** to Applications.
3. The app isn't notarized, so the first launch is blocked. Open it once, then go to **System
   Settings → Privacy & Security**, scroll down to the Clipyard message and click **Open Anyway**.
   (Or in Terminal: `xattr -dr com.apple.quarantine /Applications/Clipyard.app`.)

## Checklist

Write down anything that looks wrong, with a screenshot if you can.

### Start and setup
- [ ] Clipyard opens to the start screen, with no FFmpeg warning: the bundled FFmpeg is found.
- [ ] New project → the "Save in" folder defaults to `~/Movies/Clipyard Projects`; the project
      folder and file appear there right away.
- [ ] ⌘Q quits; ⌘W closes the window; ⌘M minimises.

### Import and playback
- [ ] An iPhone video (HEVC `.mov`, including an HDR one) plays straight away with no "preparing
      preview" copy.
- [ ] An OBS `.mkv` gets a quick preview copy and then plays.
- [ ] A `.webm` (VP9) gets a preview copy and plays.
- [ ] Sound plays when you press Play (including a clip turned up above 0 dB).
- [ ] Scrubbing and playing a 1440p or 4K clip is smooth.
- [ ] Speed 2× with **Change audio pitch** off keeps the voice's pitch; with it on, the pitch rises.

### Editing
- [ ] With no text box focused: ⌘Z / ⇧⌘Z undo and redo, ⌘C / ⌘X / ⌘V copy, cut and paste clips,
      ⌘D duplicates, ⌘S saves, ⌘E opens Export, ⌘I imports.
- [ ] Inside a text box, ⌘Z / ⌘C / ⌘V / ⌘A act on the text instead.
- [ ] Tooltips and the Keyboard shortcuts dialog show ⌘ / ⇧ / ⌥ instead of Ctrl / Shift / Alt.
- [ ] Pinch on the trackpad zooms the timeline.

### Looks that use the new Mac drawing code
- [ ] **Masks:** rectangle, ellipse and text masks with Feather about 0.3, normal and inverted. The
      edge is soft in the preview, and the exported MP4 matches it.
- [ ] A mask on a full-frame 1080p clip sits in the same place in the preview and the export.
- [ ] **Blurred background:** a vertical clip on a 16:9 canvas with a blurred canvas fill looks
      blurred in the preview and the export.
- [ ] **Text:** Character spacing at +30 and at −5, with outline, shadow, word highlight and
      typewriter. The preview matches the export.
- [ ] The font list starts with "System (default)" and includes Mac fonts (Avenir, Futura, …).
- [ ] The chroma-key eyedropper picks a colour from the picture.

### Captions
- [ ] Auto captions: only the small voice-detection model (about 1 MB) and the speech model download;
      **Generate** works and the words are timed.

### Export
- [ ] Export an MP4 with the default settings; it plays in QuickTime and matches the preview.
- [ ] In the export dialog's encoder choice, **Apple (VideoToolbox)** is offered; an export with it
      finishes and plays (H.264 and HEVC).
- [ ] Export a GIF and an MP3.

## When something fails

Note which item, what you expected, and what happened. Logs:
`~/Library/Logs/app.clipyard.editor/` if present, and the app's data in
`~/Library/Application Support/app.clipyard.editor/`.
