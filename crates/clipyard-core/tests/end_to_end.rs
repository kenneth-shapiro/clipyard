//! Headless acceptance checks against a real FFmpeg installation. Skipped (with a message) when
//! FFmpeg can't be found. Runs as one sequential test because some checks use process-wide
//! environment hooks.

use clipyard_core::plan::{AudioLayer, Output, Overlay, Rect, RenderPlan, VideoLayer};
use clipyard_core::{analysis, ffmpeg, media, project_io, render, samples};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

fn scratch() -> PathBuf {
    let d = std::env::temp_dir().join(format!("clipyard-e2e-{}", std::process::id()));
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn base_plan(out: &Path, pulse: &str, harbor: &str, music: &str, overlay_png: &Path) -> RenderPlan {
    // 30 fps, 9:16 720p. Clip A: sync-pulse source 0.5 s → 3.5 s at 0 s. Clip B: harbor 0 → 3 s at 3 s,
    // crossfading in over 15 frames (so it starts at 2.5 s). Music under everything with fades.
    let crop_a = Rect { x: 0, y: 0, w: 1280, h: 720 };
    let rect_a = Rect { x: 0, y: 438, w: 720, h: 404 };
    RenderPlan {
        version: 1,
        width: 720,
        height: 1280,
        fps: 30,
        duration_ticks: 165,
        background: "#101114".into(),
        video: vec![
            VideoLayer { kind: "video".into(), path: pulse.into(), start_ticks: 0, end_ticks: 90, in_ticks: 15, crop: crop_a, rect: rect_a, fade_in_ticks: 0 },
            VideoLayer { kind: "video".into(), path: harbor.into(), start_ticks: 75, end_ticks: 165, in_ticks: 0, crop: crop_a, rect: rect_a, fade_in_ticks: 15 },
        ],
        audio: vec![
            AudioLayer { path: pulse.into(), start_ticks: 0, end_ticks: 90, in_ticks: 15, volume: 1.0, fade_in_ticks: 0, fade_out_ticks: 15 },
            AudioLayer { path: music.into(), start_ticks: 0, end_ticks: 165, in_ticks: 0, volume: 0.3, fade_in_ticks: 30, fade_out_ticks: 45 },
        ],
        overlays: vec![Overlay { id: "title".into(), start_ticks: 10, end_ticks: 100, x: 160, y: 200, w: 400, h: 120, png_base64: None, png_path: Some(overlay_png.to_string_lossy().to_string()) }],
        output: Output { path: out.to_string_lossy().to_string(), crf: 23, preset: "veryfast".into(), audio_bitrate_k: 160 },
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
    long.video = vec![VideoLayer {
        kind: "image".into(),
        path: set.media[4].clone(),
        start_ticks: 0,
        end_ticks: 30 * 120,
        in_ticks: 0,
        crop: Rect { x: 0, y: 0, w: 1920, h: 1080 },
        rect: Rect { x: -1167, y: 0, w: 3414, h: 1920 },
        fade_in_ticks: 0,
    }];
    long.audio = vec![AudioLayer { path: music.clone(), start_ticks: 0, end_ticks: 600, in_ticks: 0, volume: 0.5, fade_in_ticks: 0, fade_out_ticks: 0 }];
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

    // ── Proxy for large footage leaves the original untouched.
    let big = dir.join("big-1440p.mp4");
    let ok = ffmpeg::command(&tools.ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=2560x1440:r=30:d=2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"])
        .arg(&big)
        .status()
        .unwrap()
        .success();
    assert!(ok);
    let before = std::fs::read(&big).unwrap();
    let big_info = media::probe(&tools, &big).unwrap();
    assert!(big_info.needs_proxy, "1440p footage needs a preview copy");
    let proxy = media::make_proxy(&tools, &big_info, &cache, &AtomicBool::new(false), |_| {}).unwrap();
    let pinfo = media::probe(&tools, &proxy).unwrap();
    assert_eq!(pinfo.height, 540);
    assert!((pinfo.duration_sec - big_info.duration_sec).abs() < 0.05, "proxy keeps timing");
    assert_eq!(std::fs::read(&big).unwrap(), before, "original unchanged");

    let _ = std::fs::remove_dir_all(&dir);
}
