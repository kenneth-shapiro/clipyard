//! Headless acceptance checks against a real FFmpeg installation. Skipped (with a message) when
//! FFmpeg can't be found. Runs as one sequential test because some checks use process-wide
//! environment hooks.

use clipyard_core::plan::{
    AdjustLayer, AudioLayer, BlurFill, ChromaKey, Curve, Effects, Image, Keyframe, Lut, Motion, MotionBase, Output, Overlay, Rect, RenderPlan, Size, TickRange, Transition, VideoLayer,
    PLAN_VERSION,
};
use clipyard_core::{analysis, ffmpeg, media, project_io, render, samples};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

fn scratch() -> PathBuf {
    let d = std::env::temp_dir().join(format!("clipyard-e2e-{}", std::process::id()));
    std::fs::create_dir_all(&d).unwrap();
    d
}

const CROP_A: Rect = Rect { x: 0, y: 0, w: 1280, h: 720 };
const RECT_A: Rect = Rect { x: 0, y: 438, w: 720, h: 404 };

/// A plain 720×404 video layer (1280×720 source fitted to a 720-wide canvas).
fn vlayer(path: &str, start: u64, end: u64, src_sec: f64) -> VideoLayer {
    VideoLayer {
        kind: "video".into(),
        path: path.into(),
        color: None,
        start_ticks: start,
        end_ticks: end,
        src_start_sec: src_sec,
        rate: 1.0,
        hold_in_ticks: 0,
        crop: CROP_A,
        size: Size { w: RECT_A.w, h: RECT_A.h },
        rect: RECT_A,
        rotation: 0.0,
        flip_h: false,
        flip_v: false,
        opacity: 1.0,
        fade_in_ticks: 0,
        fade_out_ticks: 0,
        trans_in: None,
        trans_out: None,
        motion: None,
        effects: None,
        blur_fill: None,
    }
}

fn kf(t: i64, v: f64, ease: &str) -> Keyframe {
    Keyframe { t, v, ease: ease.into() }
}

fn alayer(path: &str, start: u64, end: u64, src_sec: f64, volume: f64) -> AudioLayer {
    AudioLayer {
        path: path.into(),
        start_ticks: start,
        end_ticks: end,
        src_start_sec: src_sec,
        rate: 1.0,
        keep_pitch: true,
        volume,
        fade_in_ticks: 0,
        fade_out_ticks: 0,
        denoise: 0,
        volume_keys: None,
    }
}

fn output(path: &Path) -> Output {
    Output {
        path: path.to_string_lossy().to_string(),
        format: "mp4".into(),
        encoder: "libx264".into(),
        quality: "standard".into(),
        bitrate_mbps: None,
        fps: 0,
        crf: 23,
        preset: "veryfast".into(),
        audio_bitrate_k: 160,
        range: None,
    }
}

fn trans(kind: &str, direction: &str, d: u64) -> Option<Transition> {
    Some(Transition { kind: kind.into(), direction: direction.into(), duration_ticks: d })
}

fn base_plan(out: &Path, pulse: &str, harbor: &str, music: &str, overlay_png: &Path) -> RenderPlan {
    // 30 fps, 9:16 720p. Clip A: sync-pulse source 0.5 s → 3.5 s at 0 s. Clip B: harbor 0 → 3 s at 3 s,
    // crossfading in over 15 frames (so it starts at 2.5 s). Music under everything with fades.
    let a = vlayer(pulse, 0, 90, 0.5);
    let mut b = vlayer(harbor, 75, 165, 0.0);
    b.trans_in = trans("crossfade", "left", 15);
    let mut pulse_audio = alayer(pulse, 0, 90, 0.5, 1.0);
    pulse_audio.fade_out_ticks = 15;
    let mut music_audio = alayer(music, 0, 165, 0.0, 0.3);
    music_audio.fade_in_ticks = 30;
    music_audio.fade_out_ticks = 45;
    RenderPlan {
        version: PLAN_VERSION,
        width: 720,
        height: 1280,
        fps: 30,
        duration_ticks: 165,
        background: "#101114".into(),
        video: vec![a, b],
        audio: vec![pulse_audio, music_audio],
        adjust: vec![],
        overlays: vec![Overlay { id: "title".into(), start_ticks: 10, end_ticks: 100, x: 160, y: 200, w: 400, h: 120, png_base64: None, png_path: Some(overlay_png.to_string_lossy().to_string()), sprite: None, motion: None }],
        output: output(out),
    }
}

#[test]
fn end_to_end_acceptance() {
    let tools = match ffmpeg::locate(None) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("SKIPPED: {e}");
            return;
        }
    };
    let dir = scratch();
    let set = samples::ensure_samples(&tools, &dir.join("samples")).expect("samples");
    let (harbor, pulse, music) = (&set.media[0], &set.media[1], &set.media[3]);
    let cache = dir.join("cache");

    // ── Probe + thumbnails
    let info = media::import(&tools, Path::new(harbor), &cache).expect("probe harbor");
    assert_eq!((info.kind.as_str(), info.width, info.height), ("video", 1280, 720));
    assert!((info.duration_sec - 8.0).abs() < 0.05);
    assert!(info.thumb_path.is_some() && info.strip_path.is_some());
    assert!(!info.needs_proxy);

    // ── Overlay PNG fixture (the app rasterises text with the canvas renderer; here a plain box).
    let png = dir.join("overlay.png");
    let ok = ffmpeg::command(&tools.ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=0x8040ff@0.6:s=400x120,format=rgba", "-frames:v", "1"])
        .arg(&png)
        .status()
        .unwrap()
        .success();
    assert!(ok);

    // ── Two clips + overlay + faded music at 30 fps → exact duration and A/V sync
    let out = dir.join("acceptance.mp4");
    let plan = base_plan(&out, pulse, harbor, music, &png);
    let cancel = AtomicBool::new(false);
    let mut last = 0.0;
    let outcome = render::render(&tools, &plan, &dir.join("job1"), &cancel, |p| last = p).expect("render");
    assert_eq!(last, 1.0);
    let v = &outcome.verification;
    eprintln!("verification: {v:?}");
    assert_eq!(v.video_frames, Some(165), "exact frame count");
    assert!((v.video_duration_sec.unwrap() - 5.5).abs() < 0.5 / 30.0, "video duration");
    assert!((v.audio_duration_sec.unwrap() - 5.5).abs() <= 0.0215, "audio duration within one AAC frame");
    assert_eq!((v.width, v.height), (720, 1280));
    assert!(outcome.warnings.is_empty(), "clean sources produce no warnings: {:?}", outcome.warnings);
    assert!(!render::partial_path(&out).exists(), "partial file removed");
    let sync = analysis::sync_report(&tools, &out).expect("sync");
    eprintln!("sync: {sync:?}");
    // Source flashes at 1 s and 2 s (+ in-point 0.5 s) land at 0.5 s and 1.5 s on the timeline.
    let flashes: Vec<f64> = sync.flashes.iter().copied().filter(|t| *t < 2.4).collect();
    assert!(flashes.iter().any(|t| (t - 0.5).abs() < 0.034), "flash at 0.5 s: {flashes:?}");
    assert!(flashes.iter().any(|t| (t - 1.5).abs() < 0.034), "flash at 1.5 s: {flashes:?}");
    assert!(sync.pairs.len() >= 2, "beeps paired with flashes");
    assert!(sync.max_abs_offset_ms < 34.0, "A/V offset under one frame: {} ms", sync.max_abs_offset_ms);

    // ── Missing source
    let mut missing = plan.clone();
    missing.video[0].path = dir.join("nope.mp4").to_string_lossy().to_string();
    let e = render::render(&tools, &missing, &dir.join("job2"), &cancel, |_| {}).unwrap_err();
    assert_eq!(e.kind(), "notFound");

    // ── Malformed media
    let junk = dir.join("junk.mp4");
    std::fs::write(&junk, (0..200_000u32).map(|i| (i.wrapping_mul(2654435761) >> 13) as u8).collect::<Vec<_>>()).unwrap();
    assert_eq!(media::probe(&tools, &junk).unwrap_err().kind(), "media");
    let empty = dir.join("empty.mov");
    std::fs::write(&empty, b"").unwrap();
    assert_eq!(media::probe(&tools, &empty).unwrap_err().kind(), "media");
    let text = dir.join("notes.mov");
    std::fs::write(&text, b"this is not a video").unwrap();
    assert_eq!(media::probe(&tools, &text).unwrap_err().kind(), "media");
    // Truncated file: header intact, data cut off. Rendering must either fail clearly or warn.
    let bytes = std::fs::read(harbor).unwrap();
    let trunc = dir.join("truncated.mp4");
    std::fs::write(&trunc, &bytes[..bytes.len() / 3]).unwrap();
    match media::probe(&tools, &trunc) {
        Err(e) => assert_eq!(e.kind(), "media"),
        Ok(_) => {
            let mut p = plan.clone();
            p.video[1].path = trunc.to_string_lossy().to_string();
            p.output.path = dir.join("trunc-out.mp4").to_string_lossy().to_string();
            match render::render(&tools, &p, &dir.join("job3"), &cancel, |_| {}) {
                Ok(o) => {
                    eprintln!("truncated source warnings: {:?}", o.warnings);
                    assert!(!o.warnings.is_empty(), "a truncated source must surface warnings");
                }
                Err(e) => assert!(["media", "render"].contains(&e.kind()), "unexpected {}", e.kind()),
            }
        }
    }

    // ── Cancellation: long render, cancel after ~0.7 s → no output, no partial file.
    let long_out = dir.join("long.mp4");
    let mut long = base_plan(&long_out, pulse, harbor, music, &png);
    long.width = 1080;
    long.height = 1920;
    long.duration_ticks = 30 * 120;
    long.output.preset = "medium".into();
    long.output.crf = 16;
    let mut still = vlayer(&set.media[4], 0, 30 * 120, 0.0);
    still.kind = "image".into();
    still.crop = Rect { x: 0, y: 0, w: 1920, h: 1080 };
    still.size = Size { w: 3414, h: 1920 };
    still.rect = Rect { x: -1168, y: 0, w: 3414, h: 1920 };
    long.video = vec![still];
    long.audio = vec![alayer(music, 0, 600, 0.0, 0.5)];
    long.overlays.clear();
    let flag = Arc::new(AtomicBool::new(false));
    let f2 = flag.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(700));
        f2.store(true, Ordering::SeqCst);
    });
    let started = std::time::Instant::now();
    let e = render::render(&tools, &long, &dir.join("job4"), &flag, |_| {}).unwrap_err();
    assert_eq!(e.kind(), "cancelled");
    assert!(started.elapsed().as_secs_f64() < 10.0, "cancel is prompt");
    assert!(!long_out.exists() && !render::partial_path(&long_out).exists(), "nothing left behind");
    assert!(!dir.join("job4").exists(), "temp job folder cleaned");

    // ── Storage exhaustion (simulated free space) → refuses before writing.
    // The switches only exist in debug/test builds, so `cargo test --release` skips this part.
    if clipyard_core::testing::ENABLED {
        std::env::set_var("CLIPYARD_TEST_FREE_BYTES", "1000");
        let full_out = dir.join("full.mp4");
        let mut p = plan.clone();
        p.output.path = full_out.to_string_lossy().to_string();
        let e = render::render(&tools, &p, &dir.join("job5"), &cancel, |_| {}).unwrap_err();
        std::env::remove_var("CLIPYARD_TEST_FREE_BYTES");
        assert_eq!(e.kind(), "diskFull");
        assert!(e.to_string().contains("Not enough disk space"));
        assert!(!full_out.exists());
        // Project save on a full disk keeps the previous file intact.
        let proj = dir.join("p.clipyard");
        project_io::write_atomic(&proj, b"v1", "save the project").unwrap();
        std::env::set_var("CLIPYARD_SIMULATE_DISK_FULL", "1");
        let e = project_io::write_atomic(&proj, b"v2", "save the project").unwrap_err();
        std::env::remove_var("CLIPYARD_SIMULATE_DISK_FULL");
        assert_eq!(e.kind(), "diskFull");
        assert_eq!(std::fs::read(&proj).unwrap(), b"v1");
    }

    // ── Preview copies. Each source is made with FFmpeg; originals must stay byte-for-byte unchanged.
    let make = |name: &str, args: &[&str]| -> PathBuf {
        let p = dir.join(name);
        let ok = ffmpeg::command(&tools.ffmpeg).args(["-hide_banner", "-loglevel", "error", "-y"]).args(args).arg(&p).status().unwrap().success();
        assert!(ok, "make {name}");
        p
    };
    let pix_md5 = |p: &Path| -> String {
        let o = ffmpeg::command(&tools.ffmpeg).args(["-hide_banner", "-loglevel", "error", "-i"]).arg(p).args(["-map", "0:v:0", "-f", "md5", "-"]).output().unwrap();
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    };
    let x264 = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"];
    // 1440p H.264 MP4: the preview plays the original (it used to get a 540p copy).
    let mp4_1440 = make("big-1440p.mp4", &[&["-f", "lavfi", "-i", "testsrc2=s=2560x1440:r=30:d=2"][..], &x264[..]].concat());
    let info_1440 = media::probe(&tools, &mp4_1440).unwrap();
    assert!(!info_1440.needs_proxy, "1440p H.264 MP4 plays directly");
    assert!(media::make_proxy(&tools, &info_1440, &cache, &AtomicBool::new(false), |_| {}).unwrap().is_none());
    // 1440p60 H.264 in MKV with FLAC sound (like an OBS recording): the picture is copied untouched,
    // so every decoded frame is identical; the sound becomes AAC. An old 540p copy is removed.
    let mkv = make(
        "obs-1440p60.mkv",
        &[&["-f", "lavfi", "-i", "testsrc2=s=2560x1440:r=60:d=2", "-f", "lavfi", "-i", "sine=frequency=440:duration=2"][..], &x264[..], &["-c:a", "flac"][..]].concat(),
    );
    let mkv_before = std::fs::read(&mkv).unwrap();
    let mkv_info = media::probe(&tools, &mkv).unwrap();
    assert_eq!(mkv_info.proxy_reason.as_deref(), Some("Container can't be previewed directly"));
    let legacy = cache.join("proxies").join(media::proxy_path(&mkv_info, &cache).file_name().unwrap().to_string_lossy().replace("_preview_v2.mp4", "_preview.mp4"));
    std::fs::create_dir_all(legacy.parent().unwrap()).unwrap();
    std::fs::write(&legacy, b"old 540p copy").unwrap();
    let copy = media::make_proxy(&tools, &mkv_info, &cache, &AtomicBool::new(false), |_| {}).unwrap().expect("MKV needs a copy");
    assert!(media::is_current_proxy(&copy));
    let cinfo = media::probe(&tools, &copy).unwrap();
    assert!(!cinfo.needs_proxy, "the copy plays directly: {:?}", cinfo.proxy_reason);
    assert_eq!((cinfo.width, cinfo.height, cinfo.audio_codec.as_deref()), (2560, 1440, Some("aac")));
    assert!((cinfo.duration_sec - mkv_info.duration_sec).abs() < 0.05, "the copy keeps timing");
    assert_eq!(pix_md5(&copy), pix_md5(&mkv), "the remuxed picture is identical to the original");
    assert!(!legacy.exists(), "the old 540p copy is removed");
    assert_eq!(std::fs::read(&mkv).unwrap(), mkv_before, "original unchanged");
    // Portrait 4K: re-encoded with a 1080 short side (the old rule made portrait copies 304×540).
    let tall = make("tall-2160x3840.mp4", &[&["-f", "lavfi", "-i", "testsrc2=s=2160x3840:r=30:d=1"][..], &x264[..]].concat());
    let tall_info = media::probe(&tools, &tall).unwrap();
    assert_eq!(tall_info.proxy_reason.as_deref(), Some("Large footage (2160×3840)"));
    let tcopy = media::make_proxy(&tools, &tall_info, &cache, &AtomicBool::new(false), |_| {}).unwrap().expect("4K needs a copy");
    let tinfo = media::probe(&tools, &tcopy).unwrap();
    assert_eq!((tinfo.width, tinfo.height), (1080, 1920));
    assert!((tinfo.duration_sec - tall_info.duration_sec).abs() < 0.05, "the copy keeps timing");

    // ── Video with sound gets a waveform too (shown when its sound is detached).
    let pulse_info = media::import(&tools, Path::new(pulse), &cache).expect("probe pulse");
    assert!(pulse_info.has_audio && pulse_info.wave_path.as_deref().map(|p| Path::new(p).is_file()).unwrap_or(false), "waveform for video sound");

    // ── A quiet recording (a −30 dB tone, like game footage with a soft voice) still gets a waveform
    // you can see: bars rising from the bottom, the loudest moment reaching the top. The thin
    // picture older versions drew is replaced.
    let quiet = make(
        "quiet-tone.mkv",
        // FFmpeg's tone is −18 dB to begin with; another −12 dB makes it −30 dB.
        &[&["-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=2", "-f", "lavfi", "-i", "sine=frequency=440:duration=2,volume=-12dB"][..], &x264[..], &["-c:a", "aac"][..]].concat(),
    );
    let quiet_info = media::import(&tools, &quiet, &cache).expect("import the quiet recording");
    let wave = PathBuf::from(quiet_info.wave_path.clone().expect("waveform for the quiet recording"));
    assert!(media::is_current_wave(&wave));
    let legacy_wave = wave.with_file_name(wave.file_name().unwrap().to_string_lossy().replace("_wave_v2.png", "_wave.png"));
    std::fs::write(&legacy_wave, b"old thin waveform").unwrap();
    std::fs::remove_file(&wave).unwrap();
    let redrawn = media::ensure_thumbnails(&tools, &quiet, "video", true, quiet_info.duration_sec, &quiet_info.hash, &cache);
    assert_eq!(redrawn.wave_path.as_deref().map(PathBuf::from), Some(wave.clone()), "the waveform is redrawn");
    assert!(!legacy_wave.exists(), "the old waveform is removed");
    let alpha = ffmpeg::command(&tools.ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-i"])
        .arg(&wave)
        .args(["-vf", "alphaextract", "-f", "rawvideo", "-pix_fmt", "gray", "-"])
        .output()
        .unwrap()
        .stdout;
    let (ww, wh) = (1200usize, 72usize);
    assert_eq!(alpha.len(), ww * wh, "a 1200×72 picture");
    // Height of each column's bar, measured from the bottom.
    let heights: Vec<usize> = (0..ww).map(|x| (0..wh).find(|&y| alpha[y * ww + x] > 128).map(|y| wh - y).unwrap_or(0)).collect();
    let bottom_filled = (0..ww).filter(|&x| alpha[(wh - 1) * ww + x] > 128).count();
    assert!(bottom_filled > ww * 9 / 10, "bars rise from the bottom edge ({bottom_filled} of {ww} columns)");
    assert!(heights.iter().max().copied().unwrap_or(0) >= wh * 9 / 10, "the loudest moment reaches the top: {:?}", heights.iter().max());
    let tall = heights.iter().filter(|&&h| h >= wh / 2).count();
    assert!(tall > ww * 8 / 10, "a steady quiet tone shows as tall bars, not a sliver ({tall} of {ww} columns at half height)");

    // ── Speed 2× (pitch kept), freeze frame, rotation, mirror, opacity, picture fades, +9.5 dB.
    // The pulse flashes and beeps every second; at 2× they land every 0.5 s and must stay in sync.
    let speed_out = dir.join("speed.mp4");
    let mut sp = base_plan(&speed_out, pulse, harbor, music, &png);
    sp.duration_ticks = 120;
    let mut fast = vlayer(pulse, 0, 90, 0.0);
    fast.rate = 2.0;
    fast.rotation = 90.0;
    fast.rect = Rect { x: 158, y: 280, w: 404, h: 720 };
    fast.flip_h = true;
    fast.opacity = 0.85;
    fast.fade_in_ticks = 6;
    fast.fade_out_ticks = 6;
    let mut freeze = vlayer(pulse, 90, 120, 2.0);
    freeze.rate = 0.0;
    sp.video = vec![fast, freeze];
    let mut fast_audio = alayer(pulse, 0, 90, 0.0, 3.0);
    fast_audio.rate = 2.0;
    sp.audio = vec![fast_audio];
    sp.overlays.clear();
    let o = render::render(&tools, &sp, &dir.join("job6"), &cancel, |_| {}).expect("speed render");
    let v = &o.verification;
    assert_eq!(v.video_frames, Some(120), "speed + freeze: exact frames");
    assert!((v.audio_duration_sec.unwrap() - 4.0).abs() <= 0.0215, "audio duration {:?}", v.audio_duration_sec);
    let sync = analysis::sync_report(&tools, &speed_out).expect("sync at 2x");
    eprintln!("2x sync: {sync:?}");
    let fl: Vec<f64> = sync.flashes.iter().copied().filter(|t| *t < 2.9).collect();
    assert!(fl.iter().any(|t| (t - 0.5).abs() < 0.034) && fl.iter().any(|t| (t - 1.0).abs() < 0.034), "flashes every 0.5 s at 2x: {fl:?}");
    assert!(sync.pairs.len() >= 3 && sync.max_abs_offset_ms < 34.0, "A/V stays in sync at 2x: {} ms", sync.max_abs_offset_ms);

    // ── Transitions: push, wipe and dip-to-black render with exact timing.
    let tr_out = dir.join("transitions.mp4");
    let mut tp = base_plan(&tr_out, pulse, harbor, music, &png);
    tp.duration_ticks = 210;
    let mut a = vlayer(pulse, 0, 60, 0.0);
    a.trans_out = trans("push", "left", 12);
    let mut b = vlayer(harbor, 48, 120, 0.0);
    b.trans_in = trans("push", "left", 12);
    let mut c = vlayer(pulse, 110, 170, 1.0);
    c.trans_in = trans("wipe", "right", 10);
    c.trans_out = trans("dipBlack", "left", 10);
    let mut d = vlayer(harbor, 160, 210, 2.0);
    d.trans_in = trans("dipBlack", "left", 10);
    let mut dip = vlayer("", 160, 170, 0.0);
    dip.kind = "solid".into();
    dip.color = Some("#000000".into());
    dip.rect = Rect { x: 0, y: 0, w: 720, h: 1280 };
    dip.size = Size { w: 720, h: 1280 };
    dip.trans_in = trans("dipBlack", "left", 10);
    tp.video = vec![a, b, c, d, dip];
    let mut music_dn = alayer(music, 0, 210, 0.0, 1.0);
    music_dn.denoise = 2;
    tp.audio = vec![music_dn];
    tp.overlays.clear();
    let o = render::render(&tools, &tp, &dir.join("job7"), &cancel, |_| {}).expect("transitions render");
    assert_eq!(o.verification.video_frames, Some(210), "transitions: exact frames");
    assert!(o.warnings.is_empty(), "transition expressions are accepted: {:?}", o.warnings);

    // ── Reversed copy: same length, picture and sound; a reversed clip renders exactly.
    let rev = media::make_variant(&tools, &pulse_info, &cache, "reverse", &AtomicBool::new(false), |_| {}).expect("reverse");
    let rinfo = media::probe(&tools, &rev).unwrap();
    assert!(rinfo.has_video && rinfo.has_audio);
    assert!((rinfo.duration_sec - pulse_info.duration_sec).abs() < 0.1, "reversed copy keeps the length: {} vs {}", rinfo.duration_sec, pulse_info.duration_sec);
    let again = media::make_variant(&tools, &pulse_info, &cache, "reverse", &AtomicBool::new(false), |_| {}).unwrap();
    assert_eq!(again, rev, "a built copy is reused");
    let rev_out = dir.join("reversed.mp4");
    let mut rp = base_plan(&rev_out, pulse, harbor, music, &png);
    rp.duration_ticks = 90;
    rp.video = vec![vlayer(&rev.to_string_lossy(), 0, 90, 1.0)];
    rp.audio = vec![alayer(&rev.to_string_lossy(), 0, 90, 1.0, 1.0)];
    rp.overlays.clear();
    let o = render::render(&tools, &rp, &dir.join("job8"), &cancel, |_| {}).expect("reversed render");
    assert_eq!(o.verification.video_frames, Some(90));

    // ── Noise-reduced copy of the sound, same length.
    let music_info = media::probe(&tools, Path::new(music)).unwrap();
    let dn = media::make_variant(&tools, &music_info, &cache, "denoise2", &AtomicBool::new(false), |_| {}).expect("denoise");
    let dinfo = media::probe(&tools, &dn).unwrap();
    assert!(dinfo.has_audio && !dinfo.has_video);
    assert!((dinfo.duration_sec - music_info.duration_sec).abs() < 0.1);

    // ── Loudness: music measures in a plausible range; silence measures as None.
    let lufs = media::measure_loudness(&tools, Path::new(music), 0.0, 5.0).unwrap().expect("music is not silent");
    assert!((-40.0..0.0).contains(&lufs), "music loudness {lufs} LUFS");
    let silent = dir.join("silent.wav");
    assert!(ffmpeg::command(&tools.ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", "2"])
        .arg(&silent)
        .status()
        .unwrap()
        .success());
    assert_eq!(media::measure_loudness(&tools, &silent, 0.0, 2.0).unwrap(), None);

    // ── Batch A: keyframes (position, scale, rotation, opacity, volume) with a wipe, a keyed and
    // graded clip with LUT, vignette and mask, and a blurred background fill.
    let lut_path = dir.join("warm.cube");
    let mut cube = String::from("TITLE \"Warm\"\nLUT_3D_SIZE 2\n");
    for b in 0..2 {
        for g in 0..2 {
            for r in 0..2 {
                cube.push_str(&format!("{} {} {}\n", (r as f64 * 0.9 + 0.1).min(1.0), g as f64 * 0.95, b as f64 * 0.8));
            }
        }
    }
    std::fs::write(&lut_path, cube).unwrap();
    let mask_png = dir.join("mask.png");
    assert!(ffmpeg::command(&tools.ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=white:s=720x404,format=rgba,geq=r=255:g=255:b=255:a='if(lt(X,360),255,0)'", "-frames:v", "1"])
        .arg(&mask_png)
        .status()
        .unwrap()
        .success());
    let fx_out = dir.join("batch-a.mp4");
    let mut fp = base_plan(&fx_out, pulse, harbor, music, &png);
    fp.duration_ticks = 150;
    let mut fill = vlayer(harbor, 0, 90, 0.0);
    fill.size = Size { w: 2276, h: 1280 };
    fill.rect = Rect { x: -778, y: 0, w: 2276, h: 1280 };
    fill.blur_fill = Some(BlurFill { small: Size { w: 284, h: 160 }, sigma: 8.0 });
    let mut anim = vlayer(harbor, 0, 90, 0.0);
    anim.size = Size { w: 1080, h: 606 };
    anim.motion = Some(Motion {
        base: MotionBase { x: 0.5, y: 0.5, scale: 1.0, rotation: 0.0, opacity: 1.0 },
        x: Some(vec![kf(0, 0.3, "smooth"), kf(89, 0.7, "linear")]),
        y: None,
        scale: Some(vec![kf(0, 0.6, "linear"), kf(89, 1.5, "linear")]),
        rotation: Some(vec![kf(0, -20.0, "linear"), kf(89, 20.0, "linear")]),
        opacity: Some(vec![kf(0, 0.2, "linear"), kf(30, 1.0, "linear")]),
        s_max: 1.5,
        max_size: Size { w: 1080, h: 606 },
        max_box: Size { w: 1240, h: 1240 },
    });
    let mut keyed = vlayer(pulse, 75, 150, 1.0);
    keyed.trans_in = trans("wipe", "right", 15);
    keyed.effects = Some(Effects {
        key: Some(ChromaKey { color: "#ffffff".into(), similarity: 0.1, blend: 0.05, spill: None }),
        lut: Some(Lut { path: lut_path.to_string_lossy().to_string(), intensity: 0.8 }),
        gains: Some([1.1, 1.0, 0.9]),
        saturation: Some(1.3),
        curve: Some(Curve { gain: 1.2, contrast: 1.1, highlights: -0.05, shadows: 0.05, whites: 0.05, blacks: -0.05, brilliance: 0.1, fade: 0.1 }),
        vignette: 0.6,
        sharpen: 0.8,
        clarity: 0.3,
        mask: Some(Image { png_base64: None, png_path: Some(mask_png.to_string_lossy().to_string()) }),
    });
    fp.video = vec![fill, anim, keyed];
    let mut ducked = alayer(music, 0, 150, 0.0, 1.0);
    ducked.volume_keys = Some(vec![kf(0, 0.2, "linear"), kf(60, 1.0, "smooth"), kf(120, 0.5, "linear")]);
    fp.audio = vec![ducked];
    fp.overlays.clear();
    let o = render::render(&tools, &fp, &dir.join("job9"), &cancel, |_| {}).expect("batch A render");
    assert_eq!(o.verification.video_frames, Some(150), "batch A: exact frames");
    assert!(o.warnings.is_empty(), "batch A filters are accepted: {:?}", o.warnings);
    // The animated clip grows: its box at the last frame is wider than at the first.
    let grab = |n: u32| -> Vec<u8> {
        ffmpeg::command(&tools.ffmpeg)
            .args(["-hide_banner", "-v", "error", "-i"])
            .arg(&fx_out)
            .args(["-vf", &format!("select=eq(n\\,{n})"), "-fps_mode", "passthrough", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"])
            .output()
            .unwrap()
            .stdout
    };
    let (f0, f70) = (grab(0), grab(70));
    assert_eq!(f0.len(), 720 * 1280);
    let differs = f0.iter().zip(&f70).filter(|(a, b)| (**a as i32 - **b as i32).abs() > 24).count();
    assert!(differs > 720 * 1280 / 20, "the animation changes the picture ({differs} pixels)");

    // ── Export options: a range at another frame rate with HEVC, then sound-only files.
    let hevc_out = dir.join("range-hevc.mp4");
    let mut hp = base_plan(&hevc_out, pulse, harbor, music, &png);
    hp.output.encoder = "libx265".into();
    hp.output.fps = 60;
    hp.output.range = Some(TickRange { start_ticks: 30, end_ticks: 120 });
    let o = render::render(&tools, &hp, &dir.join("job10"), &cancel, |_| {}).expect("range + 60 fps + HEVC");
    let v = &o.verification;
    assert_eq!(v.video_codec, "hevc");
    assert_eq!(v.video_frames, Some(180), "90 frames at 30 fps → 180 at 60 fps");
    assert!((v.fps.unwrap() - 60.0).abs() < 0.01);
    assert!((v.audio_duration_sec.unwrap() - 3.0).abs() <= 0.0215, "range sound length {:?}", v.audio_duration_sec);
    assert!(o.warnings.is_empty(), "x265 is quiet: {:?}", o.warnings);
    for fmt in ["mp3", "wav", "m4a"] {
        let a_out = dir.join(format!("sound.{fmt}"));
        let mut ap = base_plan(&a_out, pulse, harbor, music, &png);
        ap.output.format = fmt.into();
        ap.video.clear();
        ap.overlays.clear();
        let o = render::render(&tools, &ap, &dir.join(format!("job-{fmt}")), &cancel, |_| {}).unwrap_or_else(|e| panic!("{fmt} export: {e}"));
        let v = &o.verification;
        assert!(v.video_frames.is_none() && v.audio_codec.is_some(), "{fmt}: sound only");
        assert!((v.audio_duration_sec.unwrap() - 5.5).abs() < 0.06, "{fmt} length {:?}", v.audio_duration_sec);
        assert!(!render::partial_path(&a_out).exists());
    }

    // ── Panels & canvas: an adjustment layer (with LUT and a lightening vignette) over part of the
    // timeline, a clip with a colour canvas behind it, and a GIF of the result.
    let adj_out = dir.join("adjust.mp4");
    let mut ap = base_plan(&adj_out, pulse, harbor, music, &png);
    let mut colour = vlayer("", 75, 165, 0.0);
    colour.kind = "color".into();
    colour.color = Some("#2050ff".into());
    colour.rect = Rect { x: 0, y: 0, w: 720, h: 1280 };
    colour.size = Size { w: 720, h: 1280 };
    colour.trans_in = trans("crossfade", "left", 15);
    ap.video.insert(1, colour);
    ap.adjust = vec![AdjustLayer {
        start_ticks: 30,
        end_ticks: 120,
        effects: Effects {
            key: None,
            lut: Some(Lut { path: lut_path.to_string_lossy().to_string(), intensity: 1.0 }),
            gains: None,
            saturation: Some(0.0),
            curve: None,
            vignette: -0.8,
            sharpen: 0.0,
            clarity: 0.5,
            mask: None,
        },
    }];
    let o = render::render(&tools, &ap, &dir.join("job11"), &cancel, |_| {}).expect("adjustment layer render");
    assert_eq!(o.verification.video_frames, Some(165));
    assert!(o.warnings.is_empty(), "adjustment filters are accepted: {:?}", o.warnings);
    // Inside the adjustment layer the picture is black and white; outside it isn't.
    let rgb_at = |file: &Path, n: u32, x: u32, y: u32| -> Vec<u8> {
        ffmpeg::command(&tools.ffmpeg)
            .args(["-hide_banner", "-v", "error", "-i"])
            .arg(file)
            .args(["-vf", &format!("select=eq(n\\,{n}),format=rgb24,crop=1:1:{x}:{y}"), "-fps_mode", "passthrough", "-frames:v", "1", "-f", "rawvideo", "-"])
            .output()
            .unwrap()
            .stdout
    };
    let spread = |p: &[u8]| (*p.iter().max().unwrap() as i32 - *p.iter().min().unwrap() as i32).abs();
    let inside = rgb_at(&adj_out, 60, 360, 640);
    let outside = rgb_at(&adj_out, 10, 360, 640);
    assert!(spread(&inside) <= 12, "grey inside the adjustment layer: {inside:?}");
    assert!(spread(&outside) > 30, "colour outside it: {outside:?}");
    // The colour canvas fills the area around harbor (letterbox) after the adjustment layer ends.
    let canvas_px = rgb_at(&adj_out, 150, 360, 100);
    assert!(canvas_px[2] > 180 && canvas_px[0] < 80, "blue canvas behind the clip: {canvas_px:?}");

    let gif_out = dir.join("clip.gif");
    let mut gp = base_plan(&gif_out, pulse, harbor, music, &png);
    gp.output.format = "gif".into();
    gp.output.fps = 15;
    gp.audio.clear();
    let o = render::render(&tools, &gp, &dir.join("job12"), &cancel, |_| {}).expect("GIF render");
    let v = &o.verification;
    assert_eq!(v.video_codec, "gif");
    assert_eq!(v.video_frames, Some(83), "165 frames at 30 fps → 83 at 15 fps");
    assert!(v.audio_codec.is_none());

    let _ = std::fs::remove_dir_all(&dir);
}
