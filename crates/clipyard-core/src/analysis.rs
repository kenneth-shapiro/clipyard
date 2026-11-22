//! Measurements on rendered files, used by the acceptance checks: find white flash frames and
//! 1 kHz beeps (as produced by the `sync-pulse` sample) and report the audio/video offset.

use crate::error::{CoreError, CoreResult};
use crate::ffmpeg::{command, FfmpegTools};
use serde::Serialize;
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub flashes: Vec<f64>,
    pub beeps: Vec<f64>,
    /// (flash, beep, beep - flash in ms) for every flash with a beep within 500 ms.
    pub pairs: Vec<(f64, f64, f64)>,
    pub max_abs_offset_ms: f64,
}

/// Start times of runs of unusually bright frames. The threshold is relative (halfway between the
/// median and the brightest frame) so letterboxed or partially covered flashes are still found.
pub fn flash_times(tools: &FfmpegTools, path: &Path) -> CoreResult<Vec<f64>> {
    let out = command(&tools.ffmpeg)
        .args(["-hide_banner", "-nostdin", "-loglevel", "error", "-i"])
        .arg(path)
        .args(["-an", "-vf", "signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG:file=-", "-f", "null", "-"])
        .output()
        .map_err(|e| CoreError::Render(format!("Couldn't run FFmpeg: {e}")))?;
    let text = String::from_utf8_lossy(&out.stdout);
    let mut frames: Vec<(f64, f64)> = Vec::new();
    let mut pts = 0.0;
    for line in text.lines() {
        if let Some(i) = line.find("pts_time:") {
            pts = line[i + 9..].split_whitespace().next().and_then(|s| s.parse().ok()).unwrap_or(pts);
        } else if let Some(v) = line.strip_prefix("lavfi.signalstats.YAVG=") {
            frames.push((pts, v.trim().parse().unwrap_or(0.0)));
        }
    }
    if frames.is_empty() {
        return Ok(Vec::new());
    }
    let mut ys: Vec<f64> = frames.iter().map(|f| f.1).collect();
    ys.sort_by(f64::total_cmp);
    let median = ys[ys.len() / 2];
    let max = *ys.last().unwrap();
    if max - median < 20.0 {
        return Ok(Vec::new());
    }
    let threshold = median + (max - median) * 0.5;
    let mut times = Vec::new();
    let mut prev_bright = false;
    for (t, y) in frames {
        let bright = y > threshold;
        if bright && !prev_bright {
            times.push(t);
        }
        prev_bright = bright;
    }
    Ok(times)
}

/// Onset times of 1 kHz tones (band-passed, then the end of each silence).
pub fn beep_times(tools: &FfmpegTools, path: &Path) -> CoreResult<Vec<f64>> {
    let out = command(&tools.ffmpeg)
        .args(["-hide_banner", "-nostdin", "-loglevel", "info", "-i"])
        .arg(path)
        .args([
            "-vn",
            "-af",
            "highpass=f=800,highpass=f=800,lowpass=f=1250,lowpass=f=1250,silencedetect=n=-30dB:d=0.02",
            "-f",
            "null",
            "-",
        ])
        .output()
        .map_err(|e| CoreError::Render(format!("Couldn't run FFmpeg: {e}")))?;
    let text = String::from_utf8_lossy(&out.stderr);
    let mut times = Vec::new();
    for line in text.lines() {
        if let Some(i) = line.find("silence_end:") {
            if let Some(t) = line[i + 12..].split('|').next().and_then(|s| s.trim().parse::<f64>().ok()) {
                times.push(t);
            }
        }
    }
    Ok(times)
}

pub fn sync_report(tools: &FfmpegTools, path: &Path) -> CoreResult<SyncReport> {
    let flashes = flash_times(tools, path)?;
    let beeps = beep_times(tools, path)?;
    let mut pairs = Vec::new();
    for &f in &flashes {
        if let Some(&b) = beeps.iter().min_by(|a, b| (*a - f).abs().total_cmp(&(*b - f).abs())) {
            if (b - f).abs() < 0.5 {
                pairs.push((f, b, (b - f) * 1000.0));
            }
        }
    }
    let max_abs_offset_ms = pairs.iter().map(|p| p.2.abs()).fold(0.0, f64::max);
    Ok(SyncReport { flashes, beeps, pairs, max_abs_offset_ms })
}
