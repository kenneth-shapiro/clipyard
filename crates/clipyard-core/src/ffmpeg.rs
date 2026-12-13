//! Locating and describing the external FFmpeg installation.
//!
//! Clipyard drives an external `ffmpeg`/`ffprobe`: the copy the Windows installer ships next to
//! Clipyard.exe, or a user-installed one (e.g. `winget install Gyan.FFmpeg.Essentials`). Search order:
//!   1. an explicit path chosen in the app (file or folder),
//!   2. the `CLIPYARD_FFMPEG` environment variable,
//!   3. the bundled copy (`ffmpeg` next to Clipyard.exe, or the Mac app's `Resources/ffmpeg`),
//!      then the exe's own folder,
//!   4. every folder on `PATH`,
//!   5. on Mac/Linux, the Homebrew and MacPorts folders; on Windows, the winget links/packages
//!      folders and `C:\ffmpeg\bin`.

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
    // The Windows installer ships FFmpeg in an `ffmpeg` folder next to Clipyard.exe; the Mac app
    // keeps it in Clipyard.app/Contents/Resources/ffmpeg (the exe is in Contents/MacOS).
    if let Some(exe_dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
        dirs.push(exe_dir.join("ffmpeg"));
        if cfg!(target_os = "macos") {
            dirs.push(exe_dir.join("..").join("Resources").join("ffmpeg"));
        }
        dirs.push(exe_dir);
    }
    if let Some(path) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path));
    }
    // Apps opened from Finder don't get the shell's PATH, so look where Homebrew and MacPorts
    // install it too.
    if !cfg!(windows) {
        for d in ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"] {
            dirs.push(PathBuf::from(d));
        }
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

/// Encoders this machine can actually use for exports.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EncoderSupport {
    /// Working video encoders, software first (`libx264`, `libx265`, `h264_nvenc`, `h264_videotoolbox`, …).
    pub video: Vec<String>,
    /// MP3 export (libmp3lame) is available.
    pub mp3: bool,
}

const VIDEO_CANDIDATES: [&str; 10] = ["libx264", "libx265", "h264_nvenc", "hevc_nvenc", "h264_amf", "hevc_amf", "h264_qsv", "hevc_qsv", "h264_videotoolbox", "hevc_videotoolbox"];

fn listed_encoders(tools: &FfmpegTools) -> Vec<String> {
    command(&tools.ffmpeg)
        .args(["-hide_banner", "-encoders"])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).lines().filter_map(|l| l.split_whitespace().nth(1).map(String::from)).collect())
        .unwrap_or_default()
}

/// Try each listed video encoder with a tiny test encode. FFmpeg lists hardware encoders even when
/// the GPU or driver they need is missing, so only a real encode tells which ones work.
pub fn probe_encoders(tools: &FfmpegTools) -> EncoderSupport {
    let listed = listed_encoders(tools);
    let handles: Vec<_> = VIDEO_CANDIDATES
        .iter()
        .filter(|e| listed.iter().any(|l| l == *e))
        .map(|e| {
            let ffmpeg = tools.ffmpeg.clone();
            let enc = e.to_string();
            std::thread::spawn(move || {
                let pix = if enc.ends_with("_qsv") { "nv12" } else { "yuv420p" };
                let ok = command(&ffmpeg)
                    .args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=gray:s=256x256:r=30:d=0.2", "-frames:v", "3", "-pix_fmt", pix, "-c:v", &enc, "-f", "null", "-"])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
                (enc, ok)
            })
        })
        .collect();
    let working: Vec<String> = handles.into_iter().filter_map(|h| h.join().ok()).filter(|(_, ok)| *ok).map(|(e, _)| e).collect();
    let video = VIDEO_CANDIDATES.iter().filter(|e| working.iter().any(|w| w == *e)).map(|e| e.to_string()).collect();
    EncoderSupport { video, mp3: listed.iter().any(|l| l == "libmp3lame") }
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
