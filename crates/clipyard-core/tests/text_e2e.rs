//! Text in a real export: a sheet of states switched at exact frames (word highlight, typewriter)
//! and keyframed movement (In / Out / Loop), checked on the exported pixels. Skipped (with a
//! message) when FFmpeg can't be found.

use clipyard_core::plan::{Keyframe, Output, Overlay, OverlayMotion, RenderPlan, Sprite, PLAN_VERSION};
use clipyard_core::{ffmpeg, render};
use std::path::Path;
use std::sync::atomic::AtomicBool;

fn kf(t: i64, v: f64) -> Keyframe {
    Keyframe { t, v, ease: "linear".into() }
}

/// RGB of one pixel of frame `n`.
fn pixel(tools: &ffmpeg::FfmpegTools, file: &Path, n: u32, x: u32, y: u32) -> [u8; 3] {
    let o = ffmpeg::command(&tools.ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-i"])
        .arg(file)
        .args(["-vf", &format!("select=eq(n\\,{n}),format=rgb24,crop=1:1:{x}:{y}"), "-fps_mode", "passthrough", "-frames:v", "1", "-f", "rawvideo", "-"])
        .output()
        .unwrap();
    assert!(o.stdout.len() >= 3, "frame {n} pixel {x},{y}");
    [o.stdout[0], o.stdout[1], o.stdout[2]]
}

fn is_red(p: [u8; 3]) -> bool {
    p[0] > 180 && p[1] < 70 && p[2] < 70
}
fn is_blue(p: [u8; 3]) -> bool {
    p[2] > 180 && p[0] < 70 && p[1] < 70
}
fn is_bg(p: [u8; 3]) -> bool {
    p.iter().all(|c| *c < 40)
}

#[test]
fn text_sheets_switch_and_text_moves() {
    let tools = match ffmpeg::locate(None) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("SKIPPED: {e}");
            return;
        }
    };
    let dir = std::env::temp_dir().join(format!("clipyard-text-e2e-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // A two-cell sheet: red | blue, 40×20 each.
    let sheet = dir.join("sheet.png");
    let ok = ffmpeg::command(&tools.ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=red:s=40x20:d=1", "-f", "lavfi", "-i", "color=blue:s=40x20:d=1"])
        .args(["-filter_complex", "[0:v][1:v]hstack,format=rgba", "-frames:v", "1"])
        .arg(&sheet)
        .status()
        .unwrap()
        .success();
    assert!(ok, "make the sheet");
    let out = dir.join("text.mp4");
    let png = Some(sheet.to_string_lossy().to_string());
    let plan = RenderPlan {
        version: PLAN_VERSION,
        width: 320,
        height: 180,
        fps: 30,
        duration_ticks: 60,
        background: "#000000".into(),
        video: vec![],
        audio: vec![],
        adjust: vec![],
        overlays: vec![
            // Still: red for 30 frames, then blue (a word highlight switching).
            Overlay {
                id: "still".into(),
                start_ticks: 0,
                end_ticks: 60,
                x: 20,
                y: 20,
                w: 40,
                h: 20,
                png_base64: None,
                png_path: png.clone(),
                sprite: Some(Sprite { cols: 2, cell_w: 40, cell_h: 20, runs: vec![(0, 0), (30, 1)] }),
                motion: None,
            },
            // Moving: starts at frame 10, slides 2 px a frame to the right, fades in over 10 frames,
            // switching from red to blue at its own frame 20 (timeline frame 30).
            Overlay {
                id: "moving".into(),
                start_ticks: 10,
                end_ticks: 60,
                x: 100,
                y: 120,
                w: 40,
                h: 20,
                png_base64: None,
                png_path: png,
                sprite: Some(Sprite { cols: 2, cell_w: 40, cell_h: 20, runs: vec![(0, 0), (20, 1)] }),
                motion: Some(OverlayMotion {
                    x: Some(vec![kf(0, 0.0), kf(50, 100.0)]),
                    y: None,
                    scale: None,
                    rotation: None,
                    opacity: Some(vec![kf(0, 0.0), kf(10, 1.0)]),
                    s_max: 1.0,
                    origin_ticks: 10,
                }),
            },
        ],
        output: Output {
            path: out.to_string_lossy().to_string(),
            format: "mp4".into(),
            encoder: "libx264".into(),
            quality: "high".into(),
            bitrate_mbps: None,
            fps: 0,
            crf: 12,
            preset: "veryfast".into(),
            audio_bitrate_k: 160,
            range: None,
        },
    };
    render::render(&tools, &plan, &dir.join("work"), &AtomicBool::new(false), |_| {}).expect("render");

    // The still sheet: red before frame 30, blue from it.
    assert!(is_red(pixel(&tools, &out, 5, 40, 30)), "still: red at frame 5");
    assert!(is_red(pixel(&tools, &out, 29, 40, 30)), "still: red at frame 29");
    assert!(is_blue(pixel(&tools, &out, 30, 40, 30)), "still: blue from frame 30");
    // The moving one: not there before it starts; faded in by its frame 10; moving right; switched at its frame 20.
    assert!(is_bg(pixel(&tools, &out, 5, 120, 130)), "moving: nothing before it starts");
    // Timeline frame 25 = its frame 15: x offset 30 → box 130..170; red.
    assert!(is_red(pixel(&tools, &out, 25, 150, 130)), "moving: red, shifted 30 px, at frame 25");
    assert!(is_bg(pixel(&tools, &out, 25, 120, 130)), "moving: left its start position");
    // Timeline frame 40 = its frame 30: x offset 60 → box 160..200; blue.
    assert!(is_blue(pixel(&tools, &out, 40, 180, 130)), "moving: blue, shifted 60 px, at frame 40");
    let _ = std::fs::remove_dir_all(&dir);
}
