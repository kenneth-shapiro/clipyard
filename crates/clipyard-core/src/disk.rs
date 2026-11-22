//! Free-space checks used before exports and proxy generation.

use crate::error::{CoreError, CoreResult};
use std::path::Path;

/// Bytes available to the current user on the volume containing `path` (or its nearest existing ancestor).
///
/// Test and debug builds can override the figure (see [`crate::testing`]); release builds can't.
pub fn available_space(path: &Path) -> CoreResult<u64> {
    if let Some(n) = crate::testing::free_bytes_override() {
        return Ok(n);
    }
    let mut probe = path.to_path_buf();
    while !probe.exists() {
        if !probe.pop() {
            return Err(CoreError::NotFound(format!("The folder {} doesn't exist.", path.display())));
        }
    }
    fs2::available_space(&probe).map_err(|e| CoreError::from_io(&e, "check free disk space"))
}

/// Rough upper estimate of an H.264/AAC export's size.
pub fn estimate_export_bytes(width: u32, height: u32, fps: u32, duration_sec: f64, crf: u32, audio_kbps: u32) -> u64 {
    // Bits per pixel per frame for x264 at the given CRF (generous; real files are usually smaller).
    let bpp = match crf {
        0..=18 => 0.20,
        19..=23 => 0.14,
        _ => 0.08,
    };
    let video_bps = width as f64 * height as f64 * fps as f64 * bpp;
    let total_bits = (video_bps + audio_kbps as f64 * 1000.0) * duration_sec.max(0.0);
    (total_bits / 8.0 * 1.25) as u64 + 16 * 1024 * 1024
}

pub fn ensure_space(dir: &Path, needed: u64, what: &str) -> CoreResult<()> {
    let free = available_space(dir)?;
    if free < needed {
        return Err(CoreError::DiskFull(format!(
            "Not enough disk space to {what}: about {} needed but only {} free on that drive. Free up space or choose another drive.",
            human_bytes(needed),
            human_bytes(free)
        )));
    }
    Ok(())
}

pub fn human_bytes(n: u64) -> String {
    let units = ["B", "KB", "MB", "GB", "TB"];
    let mut v = n as f64;
    let mut i = 0;
    while v >= 1024.0 && i < units.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if i == 0 {
        format!("{n} B")
    } else {
        format!("{v:.1} {}", units[i])
    }
}
