//! Running FFmpeg jobs (exports and proxies) with progress, cancellation and error mapping.

use crate::disk;
use crate::error::{CoreError, CoreResult};
use crate::ffmpeg::{command, FfmpegTools};
use crate::filtergraph;
use crate::plan::RenderPlan;
use base64::Engine;
use serde::Serialize;
use std::collections::VecDeque;
use std::ffi::OsString;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Default)]
pub struct Progress {
    pub frame: u64,
    pub out_time_sec: f64,
    pub speed: Option<f64>,
}

/// Run ffmpeg with `args`, reporting `-progress` blocks, until it exits or `cancel` becomes true.
/// On success returns the error lines FFmpeg printed anyway (non-fatal decode problems).
pub fn run_ffmpeg(tools: &FfmpegTools, args: &[OsString], cancel: &AtomicBool, on_progress: impl FnMut(&Progress)) -> CoreResult<Vec<String>> {
    run_ffmpeg_in(tools, args, None, cancel, on_progress)
}

/// `run_ffmpeg` with a working folder (relative file names in the filter graph resolve there).
pub fn run_ffmpeg_in(tools: &FfmpegTools, args: &[OsString], cwd: Option<&Path>, cancel: &AtomicBool, mut on_progress: impl FnMut(&Progress)) -> CoreResult<Vec<String>> {
    let mut cmd = command(&tools.ffmpeg);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    let mut child = cmd
        .args(["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-progress", "pipe:1", "-stats_period", "0.25"])
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| CoreError::FfmpegMissing(format!("Couldn't start FFmpeg ({}): {e}", tools.ffmpeg.display())))?;

    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let (tx, rx) = mpsc::channel::<Progress>();
    let reader = thread::spawn(move || {
        let mut cur = Progress::default();
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let Some((k, v)) = line.split_once('=') else { continue };
            let v = v.trim();
            match k.trim() {
                "frame" => cur.frame = v.parse().unwrap_or(cur.frame),
                "out_time_us" => {
                    if let Ok(us) = v.parse::<i64>() {
                        cur.out_time_sec = (us.max(0) as f64) / 1_000_000.0;
                    }
                }
                "speed" => cur.speed = v.trim_end_matches('x').parse().ok(),
                "progress" => {
                    let _ = tx.send(cur.clone());
                }
                _ => {}
            }
        }
    });
    let tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let tail_w = tail.clone();
    let err_reader = thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            let mut t = tail_w.lock().unwrap();
            t.push_back(line);
            if t.len() > 40 {
                t.pop_front();
            }
        }
    });

    let status = loop {
        if cancel.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            let _ = reader.join();
            let _ = err_reader.join();
            return Err(CoreError::Cancelled);
        }
        while let Ok(p) = rx.try_recv() {
            on_progress(&p);
        }
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) => thread::sleep(Duration::from_millis(80)),
            Err(e) => {
                let _ = child.kill();
                return Err(CoreError::Render(format!("Lost track of FFmpeg: {e}")));
            }
        }
    };
    let _ = reader.join();
    let _ = err_reader.join();
    while let Ok(p) = rx.try_recv() {
        on_progress(&p);
    }
    let lines: Vec<String> = tail.lock().unwrap().iter().filter(|l| !l.trim().is_empty()).cloned().collect();
    if !status.success() {
        return Err(classify_failure(&lines.join("\n")));
    }
    Ok(lines)
}

/// Turn FFmpeg's stderr into an actionable error.
pub fn classify_failure(stderr: &str) -> CoreError {
    let lower = stderr.to_lowercase();
    let last = stderr
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with("Conversion failed"))
        .unwrap_or("no details")
        .chars()
        .take(300)
        .collect::<String>();
    if lower.contains("no space left") || lower.contains("not enough space") || lower.contains("disk full") || lower.contains("error number -28") {
        CoreError::DiskFull("The drive ran out of space while writing. Free up space or choose another drive, then try again.".into())
    } else if lower.contains("permission denied") {
        CoreError::Permission(format!("FFmpeg wasn't allowed to read or write a file. Choose another location. ({last})"))
    } else if lower.contains("invalid data found")
        || lower.contains("moov atom not found")
        || lower.contains("error while decoding")
        || lower.contains("corrupt")
        || lower.contains("truncat")
    {
        CoreError::Media(format!("A source file couldn't be decoded — it may be damaged or incomplete. ({last})"))
    } else if lower.contains("no such file") {
        CoreError::NotFound(format!("A source file is missing. Relink it and try again. ({last})"))
    } else {
        CoreError::Render(format!("FFmpeg stopped with an error: {last}"))
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Verification {
    pub duration_sec: f64,
    pub video_duration_sec: Option<f64>,
    pub audio_duration_sec: Option<f64>,
    pub video_frames: Option<u64>,
    pub width: u32,
    pub height: u32,
    pub fps: Option<f64>,
    pub video_codec: String,
    pub audio_codec: Option<String>,
    pub size_bytes: u64,
}

fn num(v: &serde_json::Value) -> Option<f64> {
    match v {
        serde_json::Value::String(s) => s.parse().ok(),
        serde_json::Value::Number(n) => n.as_f64(),
        _ => None,
    }
}

pub fn parse_rate(s: &str) -> Option<f64> {
    let (a, b) = s.split_once('/')?;
    let (a, b): (f64, f64) = (a.parse().ok()?, b.parse().ok()?);
    (b > 0.0 && a > 0.0).then_some(a / b)
}

/// Inspect a finished file with ffprobe (an independent reader) to confirm what was written.
pub fn verify_output(tools: &FfmpegTools, path: &Path) -> CoreResult<Verification> {
    verify_file(tools, path, true)
}

/// `verify_output`, optionally for a sound-only file (no video stream expected).
pub fn verify_file(tools: &FfmpegTools, path: &Path, expect_video: bool) -> CoreResult<Verification> {
    let out = command(&tools.ffprobe)
        .args(["-v", "error", "-count_packets", "-print_format", "json", "-show_format", "-show_streams"])
        .arg(path)
        .output()
        .map_err(|e| CoreError::Render(format!("Couldn't run ffprobe to verify the export: {e}")))?;
    if !out.status.success() {
        return Err(CoreError::Render(format!(
            "The exported file could not be read back: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).map_err(|e| CoreError::Render(format!("Unreadable ffprobe output: {e}")))?;
    let streams = v["streams"].as_array().cloned().unwrap_or_default();
    let vs = streams.iter().find(|s| s["codec_type"] == "video");
    let au = streams.iter().find(|s| s["codec_type"] == "audio");
    let size_bytes = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let audio_duration_sec = au.and_then(|a| num(&a["duration"])).or_else(|| if expect_video { None } else { num(&v["format"]["duration"]) });
    let audio_codec = au.and_then(|a| a["codec_name"].as_str().map(String::from));
    if !expect_video {
        if au.is_none() {
            return Err(CoreError::Render("The exported file has no sound stream.".into()));
        }
        return Ok(Verification {
            duration_sec: num(&v["format"]["duration"]).unwrap_or(0.0),
            video_duration_sec: None,
            audio_duration_sec,
            video_frames: None,
            width: 0,
            height: 0,
            fps: None,
            video_codec: String::new(),
            audio_codec,
            size_bytes,
        });
    }
    let vs = vs.ok_or_else(|| CoreError::Render("The exported file has no video stream.".into()))?;
    Ok(Verification {
        duration_sec: num(&v["format"]["duration"]).unwrap_or(0.0),
        video_duration_sec: num(&vs["duration"]),
        audio_duration_sec,
        video_frames: num(&vs["nb_read_packets"]).map(|f| f as u64),
        width: vs["width"].as_u64().unwrap_or(0) as u32,
        height: vs["height"].as_u64().unwrap_or(0) as u32,
        fps: vs["avg_frame_rate"].as_str().and_then(parse_rate),
        video_codec: vs["codec_name"].as_str().unwrap_or("unknown").to_string(),
        audio_codec,
        size_bytes,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderOutcome {
    pub output_path: String,
    pub encoder: String,
    pub elapsed_sec: f64,
    pub verification: Verification,
    /// Problems FFmpeg reported without failing (e.g. a damaged frame in a source file).
    pub warnings: Vec<String>,
}

/// `out.mp4` → `out.clipyard-partial.mp4` in the same folder (so the final rename is atomic).
pub fn partial_path(out: &Path) -> PathBuf {
    let stem = out.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "export".into());
    let ext = out.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_else(|| "mp4".into());
    out.with_file_name(format!("{stem}.clipyard-partial.{ext}"))
}

fn decode_png(b64: &str, what: &str) -> CoreResult<Vec<u8>> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.as_bytes())
        .map_err(|_| CoreError::Invalid(format!("A {what} image was corrupted.")))?;
    if bytes.len() < 8 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return Err(CoreError::Invalid(format!("A {what} image is not a PNG.")));
    }
    Ok(bytes)
}

/// Render a plan to its output path. `work_dir` holds temporary files (overlay PNGs, filter script)
/// and is removed afterwards. The output only appears once FFmpeg succeeded; partial files are deleted
/// on failure or cancellation.
pub fn render(tools: &FfmpegTools, plan: &RenderPlan, work_dir: &Path, cancel: &AtomicBool, mut on_progress: impl FnMut(f64)) -> CoreResult<RenderOutcome> {
    let started = Instant::now();
    plan.validate()?;
    let out = PathBuf::from(&plan.output.path);
    let out_dir = out
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| CoreError::Invalid("Choose a folder for the export.".into()))?
        .to_path_buf();
    if !out_dir.is_dir() {
        return Err(CoreError::NotFound(format!("The export folder {} doesn't exist.", out_dir.display())));
    }
    let media = plan.video.iter().filter(|l| l.kind != "solid" && l.kind != "color").map(|l| &l.path).chain(plan.audio.iter().map(|l| &l.path));
    for p in media {
        if !Path::new(p).is_file() {
            return Err(CoreError::NotFound(format!("A source file is missing: {p}. Relink it and try again.")));
        }
    }
    let (s, e) = plan.span();
    let duration_sec = (e - s) as f64 / plan.fps as f64;
    let audio_only = plan.output.audio_only();
    let needed = if audio_only {
        let kbps = if plan.output.format == "wav" { 1536 } else { plan.output.audio_bitrate_k };
        (kbps as f64 * 1000.0 / 8.0 * duration_sec * 1.25) as u64 + 4 * 1024 * 1024
    } else if plan.output.is_gif() {
        // Generous: a GIF frame is at most about one byte per pixel.
        plan.width as u64 * plan.height as u64 * plan.out_frames() + 4 * 1024 * 1024
    } else if let Some(mbps) = plan.output.bitrate_mbps {
        ((mbps * 1.5 * 1e6 + plan.output.audio_bitrate_k as f64 * 1000.0) / 8.0 * duration_sec * 1.25) as u64 + 16 * 1024 * 1024
    } else {
        disk::estimate_export_bytes(plan.width, plan.height, plan.out_fps(), duration_sec, plan.output.crf, plan.output.audio_bitrate_k)
    };
    disk::ensure_space(&out_dir, needed, if audio_only { "export this sound" } else { "export this video" })?;

    std::fs::create_dir_all(work_dir).map_err(|e| CoreError::from_io(&e, "create a temporary folder"))?;
    let result = (|| {
        let mut pngs = Vec::with_capacity(plan.overlays.len());
        for (i, o) in plan.overlays.iter().enumerate() {
            if let Some(p) = &o.png_path {
                pngs.push(PathBuf::from(p));
            } else if let Some(b64) = &o.png_base64 {
                let p = work_dir.join(format!("overlay_{i:04}.png"));
                std::fs::write(&p, decode_png(b64, "text overlay")?).map_err(|e| CoreError::from_io(&e, "write temporary overlay images"))?;
                pngs.push(p);
            } else {
                return Err(CoreError::Invalid("A text overlay has no image.".into()));
            }
        }
        // Masks (PNG from the UI's mask renderer) and LUTs (baked with their intensity) per video layer.
        let mut masks = Vec::with_capacity(plan.video.len());
        let mut luts = Vec::with_capacity(plan.video.len());
        for (i, l) in plan.video.iter().enumerate() {
            let fx = l.effects.as_ref();
            masks.push(match fx.and_then(|e| e.mask.as_ref()) {
                Some(m) => Some(match (&m.png_path, &m.png_base64) {
                    (Some(p), _) => PathBuf::from(p),
                    (None, Some(b64)) => {
                        let p = work_dir.join(format!("mask_{i:04}.png"));
                        std::fs::write(&p, decode_png(b64, "mask")?).map_err(|e| CoreError::from_io(&e, "write temporary mask images"))?;
                        p
                    }
                    _ => return Err(CoreError::Invalid("A mask has no image.".into())),
                }),
                None => None,
            });
            luts.push(match fx.and_then(|e| e.lut.as_ref()) {
                Some(lut) => {
                    let table = crate::lut::load_cube(Path::new(&lut.path))?;
                    let name = format!("lut_{i:04}.cube");
                    std::fs::write(work_dir.join(&name), crate::lut::baked_cube(&table, lut.intensity)).map_err(|e| CoreError::from_io(&e, "write a temporary LUT"))?;
                    Some(name)
                }
                None => None,
            });
        }
        let mut adjust_luts = Vec::with_capacity(plan.adjust.len());
        for (j, a) in plan.adjust.iter().enumerate() {
            adjust_luts.push(match &a.effects.lut {
                Some(lut) => {
                    let table = crate::lut::load_cube(Path::new(&lut.path))?;
                    let name = format!("adjust_lut_{j:04}.cube");
                    std::fs::write(work_dir.join(&name), crate::lut::baked_cube(&table, lut.intensity)).map_err(|e| CoreError::from_io(&e, "write a temporary LUT"))?;
                    Some(name)
                }
                None => None,
            });
        }
        let partial = partial_path(&out);
        let graph_path = work_dir.join("graph.txt");
        let prep = filtergraph::Prepared { overlay_pngs: &pngs, masks: &masks, luts: &luts, adjust_luts: &adjust_luts };
        let compiled = filtergraph::compile(plan, tools, &prep, &graph_path, &partial);
        std::fs::write(&graph_path, &compiled.graph).map_err(|e| CoreError::from_io(&e, "write the render script"))?;
        let total = if audio_only { duration_sec.max(1e-3) } else { plan.out_frames().max(1) as f64 };
        let progress = |p: &Progress| {
            let done = if audio_only { p.out_time_sec / total } else { p.frame as f64 / total };
            on_progress(done.clamp(0.0, 1.0))
        };
        let warnings = match run_ffmpeg_in(tools, &compiled.args, Some(work_dir), cancel, progress) {
            Ok(w) => w.into_iter().take(10).map(|l| l.chars().take(240).collect()).collect::<Vec<String>>(),
            Err(e) => {
                let _ = std::fs::remove_file(&partial);
                return Err(e);
            }
        };
        let verification = match verify_file(tools, &partial, !audio_only) {
            Ok(v) => v,
            Err(e) => {
                let _ = std::fs::remove_file(&partial);
                return Err(e);
            }
        };
        std::fs::rename(&partial, &out).map_err(|e| {
            let _ = std::fs::remove_file(&partial);
            CoreError::from_io(&e, "move the finished export into place")
        })?;
        on_progress(1.0);
        Ok(RenderOutcome {
            output_path: out.to_string_lossy().to_string(),
            encoder: compiled.encoder.clone(),
            elapsed_sec: started.elapsed().as_secs_f64(),
            verification,
            warnings,
        })
    })();
    let _ = std::fs::remove_dir_all(work_dir);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn classifies_failures() {
        assert_eq!(classify_failure("av_interleaved_write_frame(): No space left on device").kind(), "diskFull");
        assert_eq!(classify_failure("foo.mp4: Invalid data found when processing input").kind(), "media");
        assert_eq!(classify_failure("something odd").kind(), "render");
        assert_eq!(classify_failure("x: No such file or directory").kind(), "notFound");
    }
    #[test]
    fn partial_name() {
        assert_eq!(partial_path(Path::new(r"C:\out\clip.mp4")), PathBuf::from(r"C:\out\clip.clipyard-partial.mp4"));
    }
}
