//! Locating and describing the external FFmpeg installation.
//!
//! Clipyard does not bundle codecs. It drives a user-installed `ffmpeg`/`ffprobe` (e.g. the
//! gyan.dev Windows builds via `winget install Gyan.FFmpeg.Essentials`). Search order:
//!   1. an explicit path chosen in the app (file or folder),
//!   2. the `CLIPYARD_FFMPEG` environment variable,
//!   3. every folder on `PATH`,
//!   4. the winget links/packages folders and `C:\ffmpeg\bin`.

use crate::error::{CoreError, CoreResult};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FfmpegTools {
    pub ffmpeg: PathBuf,
    pub ffprobe: PathBuf,
    pub version: String,
    pub major: u32,
    /// Encoder used for exports: `libx264` when available, otherwise `mpeg4`.
    pub video_encoder: String,
    pub has_libx264: bool,
}

const EXE: &str = if cfg!(windows) { ".exe" } else { "" };

/// A `Command` that never flashes a console window on Windows and never reads stdin.
pub fn command(program: &Path) -> Command {
    let mut c = Command::new(program);
    c.stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c
}

fn pair_in(dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let ff = dir.join(format!("ffmpeg{EXE}"));
    let fp = dir.join(format!("ffprobe{EXE}"));
    (ff.is_file() && fp.is_file()).then_some((ff, fp))
}

fn dir_of(p: &Path) -> PathBuf {
    if p.is_file() {
        p.parent().map(Path::to_path_buf).unwrap_or_default()
    } else {
        p.to_path_buf()
    }
}

fn candidates() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Ok(p) = std::env::var("CLIPYARD_FFMPEG") {
        dirs.push(dir_of(Path::new(&p)));
    }
    if let Some(path) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let local = PathBuf::from(local);
        dirs.push(local.join("Microsoft").join("WinGet").join("Links"));
        let pkgs = local.join("Microsoft").join("WinGet").join("Packages");
        if let Ok(entries) = std::fs::read_dir(&pkgs) {
            for e in entries.flatten() {
                let name = e.file_name().to_string_lossy().to_lowercase();
                if name.contains("ffmpeg") {
                    if let Ok(inner) = std::fs::read_dir(e.path()) {
                        for i in inner.flatten() {
                            dirs.push(i.path().join("bin"));
                        }
                    }
                }
            }
        }
    }
    dirs.push(PathBuf::from(r"C:\ffmpeg\bin"));
    dirs
}

/// Find FFmpeg. With `explicit`, only that file/folder is tried (and a clear error is returned if it
/// doesn't contain working `ffmpeg` + `ffprobe`); otherwise the automatic search order is used.
pub fn locate(explicit: Option<&Path>) -> CoreResult<FfmpegTools> {
    if let Some(p) = explicit {
        let dir = dir_of(p);
        return match pair_in(&dir) {
            Some((ffmpeg, ffprobe)) => describe(ffmpeg, ffprobe),
            None => Err(CoreError::FfmpegMissing(format!(
                "No ffmpeg and ffprobe were found in {}. Choose the folder that contains both.",
                dir.display()
            ))),
        };
    }
    for dir in candidates() {
        if let Some((ffmpeg, ffprobe)) = pair_in(&dir) {
            if let Ok(tools) = describe(ffmpeg, ffprobe) {
                return Ok(tools);
            }
        }
    }
    Err(CoreError::FfmpegMissing(
        "FFmpeg was not found. Install it (for example: winget install Gyan.FFmpeg.Essentials) and restart Clipyard, or choose ffmpeg.exe manually.".into(),
    ))
}

fn describe(ffmpeg: PathBuf, ffprobe: PathBuf) -> CoreResult<FfmpegTools> {
    let out = command(&ffmpeg)
        .args(["-hide_banner", "-version"])
        .output()
        .map_err(|e| CoreError::FfmpegMissing(format!("Couldn't run {}: {e}", ffmpeg.display())))?;
    if !out.status.success() {
        return Err(CoreError::FfmpegMissing(format!("{} did not run correctly.", ffmpeg.display())));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let first = text.lines().next().unwrap_or_default().to_string();
    let version = first.strip_prefix("ffmpeg version ").unwrap_or(&first).split_whitespace().next().unwrap_or("unknown").to_string();
    let major = parse_major(&version);
    let enc = command(&ffmpeg).args(["-hide_banner", "-encoders"]).output().map_err(|e| CoreError::FfmpegMissing(e.to_string()))?;
    let enc_text = String::from_utf8_lossy(&enc.stdout);
    let has_libx264 = enc_text.lines().any(|l| l.split_whitespace().nth(1) == Some("libx264"));
    let has_aac = enc_text.lines().any(|l| l.split_whitespace().nth(1) == Some("aac"));
    if !has_aac {
        return Err(CoreError::FfmpegMissing("This FFmpeg build has no AAC encoder, which Clipyard needs for audio.".into()));
    }
    // Probe ffprobe too.
    let probe_ok = command(&ffprobe).args(["-hide_banner", "-version"]).output().map(|o| o.status.success()).unwrap_or(false);
    if !probe_ok {
        return Err(CoreError::FfmpegMissing(format!("{} did not run correctly.", ffprobe.display())));
    }
    Ok(FfmpegTools {
        ffmpeg,
        ffprobe,
        version,
        major,
        video_encoder: if has_libx264 { "libx264".into() } else { "mpeg4".into() },
        has_libx264,
    })
}

/// "9.0.2-essentials_build-www.gyan.dev" → 9; "n7.1" → 7; git builds ("N-1234-g...") → 99 (assume modern).
pub fn parse_major(version: &str) -> u32 {
    let v = version.trim_start_matches(|c: char| !c.is_ascii_digit() && c != 'N');
    if v.starts_with('N') {
        return 99;
    }
    v.split(|c: char| !c.is_ascii_digit()).next().and_then(|s| s.parse().ok()).unwrap_or(99)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_versions() {
        assert_eq!(parse_major("9.0.2-essentials_build-www.gyan.dev"), 9);
        assert_eq!(parse_major("n7.1"), 7);
        assert_eq!(parse_major("6.1.1"), 6);
        assert_eq!(parse_major("N-112233-gabc"), 99);
    }
}
