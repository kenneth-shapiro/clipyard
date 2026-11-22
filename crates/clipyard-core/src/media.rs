//! Importing user media: probing with ffprobe, fingerprinting, thumbnails and preview proxies.
//! Original files are only ever READ; every derived file goes into Clipyard's cache folder.

use crate::disk;
use crate::error::{CoreError, CoreResult};
use crate::ffmpeg::{command, FfmpegTools};
use crate::render::{parse_rate, run_ffmpeg};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

pub const MAX_DIMENSION: u32 = 16384;
const HASH_CHUNK: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    pub path: String,
    pub name: String,
    pub kind: String,
    pub duration_sec: f64,
    pub width: u32,
    pub height: u32,
    pub codec: String,
    pub audio_codec: Option<String>,
    pub has_video: bool,
    pub has_audio: bool,
    pub source_fps: Option<f64>,
    pub size_bytes: u64,
    pub hash: String,
    pub needs_proxy: bool,
    pub proxy_reason: Option<String>,
    pub thumb_path: Option<String>,
    pub strip_path: Option<String>,
    /// Waveform of a video's sound (shown when that sound is detached onto an audio track).
    #[serde(default)]
    pub wave_path: Option<String>,
}

/// Fast content fingerprint: SHA-256 over the file size plus its first and last 4 MiB.
pub fn file_hash(path: &Path) -> CoreResult<String> {
    let mut f = File::open(path).map_err(|e| CoreError::from_io(&e, "read this file"))?;
    let size = f.metadata().map_err(|e| CoreError::from_io(&e, "read this file"))?.len();
    let mut h = Sha256::new();
    h.update(size.to_le_bytes());
    let mut buf = vec![0u8; HASH_CHUNK as usize];
    let n = read_up_to(&mut f, &mut buf)?;
    h.update(&buf[..n]);
    if size > HASH_CHUNK * 2 {
        f.seek(SeekFrom::Start(size - HASH_CHUNK)).map_err(|e| CoreError::from_io(&e, "read this file"))?;
        let n = read_up_to(&mut f, &mut buf)?;
        h.update(&buf[..n]);
    } else if size > HASH_CHUNK {
        let n = read_up_to(&mut f, &mut buf)?;
        h.update(&buf[..n]);
    }
    let digest = h.finalize();
    Ok(format!("sha256p:{}", digest.iter().map(|b| format!("{b:02x}")).collect::<String>()))
}

fn read_up_to(f: &mut File, buf: &mut [u8]) -> CoreResult<usize> {
    let mut total = 0;
    while total < buf.len() {
        let n = f.read(&mut buf[total..]).map_err(|e| CoreError::from_io(&e, "read this file"))?;
        if n == 0 {
            break;
        }
        total += n;
    }
    Ok(total)
}

fn num(v: &serde_json::Value) -> Option<f64> {
    match v {
        serde_json::Value::String(s) => s.parse().ok(),
        serde_json::Value::Number(n) => n.as_f64(),
        _ => None,
    }
}

const IMAGE_CODECS: [&str; 4] = ["png", "mjpeg", "webp", "bmp"];
const BROWSER_VIDEO: [&str; 4] = ["h264", "vp8", "vp9", "av1"];
const BROWSER_AUDIO: [&str; 9] = ["aac", "mp3", "opus", "vorbis", "flac", "pcm_s16le", "pcm_s24le", "pcm_f32le", "pcm_u8"];
const BROWSER_PIX: [&str; 3] = ["yuv420p", "yuvj420p", "nv12"];

fn rotation_of(stream: &serde_json::Value) -> i64 {
    if let Some(list) = stream["side_data_list"].as_array() {
        for sd in list {
            if let Some(r) = num(&sd["rotation"]) {
                return r as i64;
            }
        }
    }
    num(&stream["tags"]["rotate"]).map(|r| r as i64).unwrap_or(0)
}

/// Probe a file. Fails with an actionable message for empty, unreadable or unsupported files.
pub fn probe(tools: &FfmpegTools, path: &Path) -> CoreResult<MediaInfo> {
    let meta = std::fs::metadata(path).map_err(|e| CoreError::from_io(&e, "open this file"))?;
    if !meta.is_file() {
        return Err(CoreError::Media("This is a folder, not a media file.".into()));
    }
    if meta.len() == 0 {
        return Err(CoreError::Media("This file is empty (0 bytes).".into()));
    }
    let out = command(&tools.ffprobe)
        .args(["-v", "error", "-print_format", "json", "-show_format", "-show_streams"])
        .arg(path)
        .output()
        .map_err(|e| CoreError::FfmpegMissing(format!("Couldn't run ffprobe: {e}")))?;
    if !out.status.success() {
        let detail = String::from_utf8_lossy(&out.stderr).lines().last().unwrap_or("").trim().chars().take(200).collect::<String>();
        return Err(CoreError::Media(format!(
            "Clipyard couldn't read this file. It may be damaged or not a supported audio, video or image format.{}",
            if detail.is_empty() { String::new() } else { format!(" ({detail})") }
        )));
    }
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).map_err(|_| CoreError::Media("ffprobe returned unreadable output for this file.".into()))?;
    let format_name = v["format"]["format_name"].as_str().unwrap_or("").to_string();
    let streams = v["streams"].as_array().cloned().unwrap_or_default();
    let video = streams
        .iter()
        .find(|s| s["codec_type"] == "video" && s["disposition"]["attached_pic"].as_i64().unwrap_or(0) == 0);
    let audio = streams.iter().find(|s| s["codec_type"] == "audio");
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let format_dur = num(&v["format"]["duration"]).filter(|d| d.is_finite() && *d > 0.0);

    let is_image_format = format_name == "image2" || format_name.ends_with("_pipe");
    let mut info = MediaInfo {
        path: path.to_string_lossy().to_string(),
        name,
        kind: String::new(),
        duration_sec: 0.0,
        width: 0,
        height: 0,
        codec: String::new(),
        audio_codec: audio.and_then(|a| a["codec_name"].as_str().map(String::from)),
        has_video: false,
        has_audio: audio.is_some(),
        source_fps: None,
        size_bytes: meta.len(),
        hash: String::new(),
        needs_proxy: false,
        proxy_reason: None,
        thumb_path: None,
        strip_path: None,
        wave_path: None,
    };

    if let Some(vs) = video {
        let codec = vs["codec_name"].as_str().unwrap_or("unknown").to_string();
        let (mut w, mut h) = (vs["width"].as_u64().unwrap_or(0) as u32, vs["height"].as_u64().unwrap_or(0) as u32);
        if rotation_of(vs).rem_euclid(180) == 90 {
            std::mem::swap(&mut w, &mut h);
        }
        if w == 0 || h == 0 || w > MAX_DIMENSION || h > MAX_DIMENSION {
            return Err(CoreError::Media(format!("This file reports an unusable picture size ({w}×{h}).")));
        }
        if codec == "gif" {
            return Err(CoreError::Media("GIF files aren't supported. Convert the GIF to MP4 or PNG first.".into()));
        }
        info.width = w;
        info.height = h;
        info.codec = codec.clone();
        info.has_video = true;
        if is_image_format {
            if !IMAGE_CODECS.contains(&codec.as_str()) {
                return Err(CoreError::Media(format!("{codec} images aren't supported. Use PNG, JPEG, WebP or BMP.")));
            }
            info.kind = "image".into();
            info.has_audio = false;
            info.audio_codec = None;
        } else {
            let dur = format_dur.or_else(|| num(&vs["duration"])).filter(|d| d.is_finite() && *d > 0.0);
            info.duration_sec = dur.ok_or_else(|| CoreError::Media("Couldn't determine how long this video is. It may be damaged.".into()))?;
            info.kind = "video".into();
            info.source_fps = vs["avg_frame_rate"].as_str().and_then(parse_rate).or_else(|| vs["r_frame_rate"].as_str().and_then(parse_rate));
            let pix = vs["pix_fmt"].as_str().unwrap_or("");
            let container_ok = format_name.contains("mp4") || format_name.contains("mov") || (format_name.contains("webm") && codec != "h264");
            let reason = if (w as u64) * (h as u64) > 1920 * 1088 {
                Some(format!("Large footage ({w}×{h})"))
            } else if !BROWSER_VIDEO.contains(&codec.as_str()) {
                Some(format!("{codec} video can't be previewed directly"))
            } else if !BROWSER_PIX.contains(&pix) {
                Some(format!("{pix} pixels can't be previewed directly"))
            } else if !container_ok {
                Some("Container can't be previewed directly".to_string())
            } else if info.audio_codec.as_deref().is_some_and(|a| !BROWSER_AUDIO.contains(&a)) {
                Some(format!("{} audio can't be previewed directly", info.audio_codec.clone().unwrap_or_default()))
            } else {
                None
            };
            info.needs_proxy = reason.is_some();
            info.proxy_reason = reason;
        }
    } else if let Some(a) = audio {
        let codec = a["codec_name"].as_str().unwrap_or("unknown").to_string();
        let dur = format_dur.or_else(|| num(&a["duration"])).filter(|d| d.is_finite() && *d > 0.0);
        info.duration_sec = dur.ok_or_else(|| CoreError::Media("Couldn't determine how long this audio is. It may be damaged.".into()))?;
        info.kind = "audio".into();
        info.codec = codec.clone();
        let playable = BROWSER_AUDIO.contains(&codec.as_str())
            && ["mp3", "wav", "ogg", "flac", "mov", "mp4", "m4a", "webm"].iter().any(|f| format_name.contains(f));
        if !playable {
            info.needs_proxy = true;
            info.proxy_reason = Some(format!("{codec} audio can't be previewed directly"));
        }
    } else {
        return Err(CoreError::Media("This file has no audio or video that Clipyard can use.".into()));
    }
    info.hash = file_hash(path)?;
    Ok(info)
}

/// Name for this media's cache files: the first 24 hex digits of its content hash. The hash comes
/// from the project file, so anything that isn't a well-formed Clipyard hash (a hand-edited
/// project) falls back to a digest of the path. Text from a project file never becomes part of a
/// cache path, so it can't steer where thumbnails or preview copies are written.
fn cache_key(info: &MediaInfo) -> String {
    let hex: String = info.hash.strip_prefix("sha256p:").unwrap_or("").chars().take(24).collect();
    if hex.len() == 24 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return hex.to_ascii_lowercase();
    }
    Sha256::digest(info.path.as_bytes()).iter().take(12).map(|b| format!("{b:02x}")).collect()
}

/// Just enough of a [`MediaInfo`] to locate and build cache files for already-imported media.
fn stub_info(path: &Path, kind: &str, has_audio: bool, duration_sec: f64, hash: &str) -> MediaInfo {
    MediaInfo {
        path: path.to_string_lossy().to_string(),
        name: String::new(),
        kind: kind.to_string(),
        duration_sec: if duration_sec.is_finite() { duration_sec.max(0.0) } else { 0.0 },
        width: 0,
        height: 0,
        codec: String::new(),
        audio_codec: None,
        has_video: kind != "audio",
        has_audio: kind == "audio" || has_audio,
        source_fps: None,
        size_bytes: 0,
        hash: hash.to_string(),
        needs_proxy: false,
        proxy_reason: None,
        thumb_path: None,
        strip_path: None,
        wave_path: None,
    }
}

/// Cached picture files for a media item.
pub struct Thumbs {
    pub thumb_path: Option<String>,
    pub strip_path: Option<String>,
    pub wave_path: Option<String>,
}

/// Rebuild the poster, filmstrip and waveforms for media imported earlier, e.g. after the cache was
/// cleared or when the project was made on another computer. Files already cached are reused.
pub fn ensure_thumbnails(tools: &FfmpegTools, path: &Path, kind: &str, has_audio: bool, duration_sec: f64, hash: &str, cache: &Path) -> Thumbs {
    let mut info = stub_info(path, kind, has_audio, duration_sec, hash);
    make_thumbnails(tools, &mut info, cache);
    Thumbs { thumb_path: info.thumb_path, strip_path: info.strip_path, wave_path: info.wave_path }
}

fn waveform(tools: &FfmpegTools, src: &OsString, out: &Path) -> bool {
    if !out.is_file() {
        let args: Vec<OsString> = vec![
            "-i".into(), src.clone(), "-filter_complex".into(),
            "[0:a:0]aformat=channel_layouts=mono,showwavespic=s=1200x72:colors=0x5fd4c4[wave]".into(),
            "-map".into(), "[wave]".into(), "-frames:v".into(), "1".into(), out.as_os_str().to_owned(),
        ];
        run_quiet(tools, &args);
    }
    out.is_file()
}

fn run_quiet(tools: &FfmpegTools, args: &[OsString]) -> bool {
    command(&tools.ffmpeg)
        .args(["-hide_banner", "-nostdin", "-y", "-loglevel", "error"])
        .args(args)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Create a poster thumbnail and a filmstrip (video) or waveform (audio). Failures are non-fatal.
pub fn make_thumbnails(tools: &FfmpegTools, info: &mut MediaInfo, cache: &Path) {
    let dir = cache.join("thumbs");
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let key = cache_key(info);
    let src = OsString::from(&info.path);
    match info.kind.as_str() {
        "video" => {
            let thumb = dir.join(format!("{key}_poster.jpg"));
            if !thumb.is_file() {
                let t = (info.duration_sec * 0.1).min(1.0);
                let args: Vec<OsString> = vec![
                    "-ss".into(), format!("{t:.3}").into(), "-i".into(), src.clone(),
                    "-frames:v".into(), "1".into(), "-vf".into(), "scale=320:-2".into(), "-q:v".into(), "5".into(), thumb.clone().into(),
                ];
                run_quiet(tools, &args);
            }
            let strip = dir.join(format!("{key}_strip.jpg"));
            if !strip.is_file() {
                let n = 8;
                let mut args: Vec<OsString> = Vec::new();
                let mut graph = String::new();
                for i in 0..n {
                    let t = info.duration_sec * (i as f64 + 0.5) / n as f64;
                    args.extend(["-ss".into(), format!("{t:.3}").into(), "-i".into(), src.clone()]);
                    graph.push_str(&format!("[{i}:v]scale=-2:72,setsar=1[s{i}];"));
                }
                for i in 0..n {
                    graph.push_str(&format!("[s{i}]"));
                }
                graph.push_str(&format!("hstack=inputs={n}"));
                args.extend(["-filter_complex".into(), graph.into(), "-frames:v".into(), "1".into(), "-q:v".into(), "6".into(), strip.clone().into()]);
                run_quiet(tools, &args);
            }
            info.thumb_path = thumb.is_file().then(|| thumb.to_string_lossy().to_string());
            info.strip_path = strip.is_file().then(|| strip.to_string_lossy().to_string());
            if info.has_audio {
                let wave = dir.join(format!("{key}_wave.png"));
                info.wave_path = waveform(tools, &src, &wave).then(|| wave.to_string_lossy().to_string());
            }
        }
        "image" => {
            let thumb = dir.join(format!("{key}_poster.jpg"));
            if !thumb.is_file() {
                let args: Vec<OsString> = vec!["-i".into(), src, "-frames:v".into(), "1".into(), "-vf".into(), "scale=320:-2".into(), thumb.clone().into()];
                run_quiet(tools, &args);
            }
            info.thumb_path = thumb.is_file().then(|| thumb.to_string_lossy().to_string());
            info.strip_path = info.thumb_path.clone();
        }
        "audio" => {
            let wave = dir.join(format!("{key}_wave.png"));
            info.strip_path = waveform(tools, &src, &wave).then(|| wave.to_string_lossy().to_string());
            info.wave_path = info.strip_path.clone();
        }
        _ => {}
    }
}

pub fn proxy_path(info: &MediaInfo, cache: &Path) -> PathBuf {
    let ext = if info.kind == "audio" { "m4a" } else { "mp4" };
    cache.join("proxies").join(format!("{}_preview.{ext}", cache_key(info)))
}

/// Build a low-resolution H.264/AAC preview copy. Reuses an existing proxy. Never touches the original.
pub fn make_proxy(tools: &FfmpegTools, info: &MediaInfo, cache: &Path, cancel: &AtomicBool, mut on_progress: impl FnMut(f64)) -> CoreResult<PathBuf> {
    let out = proxy_path(info, cache);
    if out.is_file() {
        on_progress(1.0);
        return Ok(out);
    }
    let dir = out.parent().unwrap().to_path_buf();
    std::fs::create_dir_all(&dir).map_err(|e| CoreError::from_io(&e, "create the preview cache folder"))?;
    // Preview copies are ~1.2 Mbit/s; require that plus a margin.
    disk::ensure_space(&dir, (info.duration_sec * 200_000.0) as u64 + 32 * 1024 * 1024, "create a preview copy")?;
    let tmp = out.with_extension(format!("partial.{}", out.extension().unwrap().to_string_lossy()));
    let mut args: Vec<OsString> = vec!["-i".into(), OsString::from(&info.path)];
    if info.kind == "audio" {
        args.extend(["-vn".into(), "-map".into(), "0:a:0".into(), "-c:a".into(), "aac".into(), "-b:a".into(), "160k".into()]);
    } else {
        let h = (info.height.min(540) / 2) * 2;
        args.extend([
            "-map".into(), "0:v:0".into(), "-map".into(), "0:a:0?".into(),
            "-vf".into(), format!("scale=-2:{h}").into(),
            "-c:v".into(), tools.video_encoder.clone().into(),
        ]);
        if tools.video_encoder == "libx264" {
            args.extend(["-preset".into(), "veryfast".into(), "-crf".into(), "26".into(), "-g".into(), "15".into()]);
        }
        args.extend(["-pix_fmt".into(), "yuv420p".into(), "-c:a".into(), "aac".into(), "-b:a".into(), "128k".into(), "-ac".into(), "2".into()]);
    }
    args.extend(["-movflags".into(), "+faststart".into(), "-f".into(), "mp4".into(), tmp.clone().into()]);
    let total = info.duration_sec.max(0.001);
    let result = run_ffmpeg(tools, &args, cancel, |p| on_progress((p.out_time_sec / total).clamp(0.0, 0.99)));
    if let Err(e) = result.map(|_| ()) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    std::fs::rename(&tmp, &out).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        CoreError::from_io(&e, "save the preview copy")
    })?;
    on_progress(1.0);
    Ok(out)
}

// ───────────────────────────── derived copies (reverse, noise reduction) ─────────────────────────────

const REVERSE_CHUNK_SEC: f64 = 2.0;

/// Where a derived copy of a media item lives in the cache (named by content hash, like proxies).
pub fn variant_path(info: &MediaInfo, cache: &Path, variant: &str) -> CoreResult<PathBuf> {
    let key = cache_key(info);
    let dir = cache.join("variants");
    match variant {
        "reverse" => Ok(dir.join(format!("{key}_rev.{}", if info.kind == "audio" || !info.has_video { "m4a" } else { "mp4" }))),
        "denoise1" | "denoise2" | "denoise3" => Ok(dir.join(format!("{key}_{variant}.m4a"))),
        _ => Err(CoreError::Invalid(format!("Unknown media variant “{variant}”."))),
    }
}

/// Build a reversed or noise-reduced copy (reusing a cached one). Never touches the original.
pub fn make_variant(tools: &FfmpegTools, info: &MediaInfo, cache: &Path, variant: &str, cancel: &AtomicBool, mut on_progress: impl FnMut(f64)) -> CoreResult<PathBuf> {
    let out = variant_path(info, cache, variant)?;
    if out.is_file() {
        on_progress(1.0);
        return Ok(out);
    }
    let dir = out.parent().unwrap().to_path_buf();
    std::fs::create_dir_all(&dir).map_err(|e| CoreError::from_io(&e, "create the cache folder"))?;
    if variant == "reverse" {
        make_reversed(tools, info, &out, cancel, on_progress)?;
    } else {
        let level = variant.trim_start_matches("denoise").parse::<u8>().unwrap_or(0);
        make_denoised(tools, info, &out, level, cancel, on_progress)?;
    }
    Ok(out)
}

fn finish(tmp: &Path, out: &Path, what: &str) -> CoreResult<()> {
    std::fs::rename(tmp, out).map_err(|e| {
        let _ = std::fs::remove_file(tmp);
        CoreError::from_io(&e, what)
    })
}

/// The sound, noise-reduced with exactly the filter the export applies.
fn make_denoised(tools: &FfmpegTools, info: &MediaInfo, out: &Path, level: u8, cancel: &AtomicBool, mut on_progress: impl FnMut(f64)) -> CoreResult<()> {
    if !info.has_audio {
        return Err(CoreError::Media("This media has no sound to clean up.".into()));
    }
    let filter = crate::filtergraph::denoise_filter(level).ok_or_else(|| CoreError::Invalid("Unknown noise reduction level.".into()))?;
    disk::ensure_space(out.parent().unwrap(), (info.duration_sec * 30_000.0) as u64 + 16 * 1024 * 1024, "create a noise-reduced copy")?;
    let tmp = out.with_extension("partial.m4a");
    let args: Vec<OsString> = vec![
        "-i".into(), OsString::from(&info.path), "-map".into(), "0:a:0".into(), "-vn".into(),
        "-af".into(), filter.into(), "-c:a".into(), "aac".into(), "-b:a".into(), "192k".into(),
        "-movflags".into(), "+faststart".into(), "-f".into(), "mp4".into(), tmp.clone().into(),
    ];
    let total = info.duration_sec.max(0.001);
    if let Err(e) = run_ffmpeg(tools, &args, cancel, |p| on_progress((p.out_time_sec / total).clamp(0.0, 0.99))) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    finish(&tmp, out, "save the noise-reduced copy")?;
    on_progress(1.0);
    Ok(())
}

/// The whole media played backwards, picture and sound. Built in short chunks (each reversed in
/// memory, then joined in reverse order) so long files never need to fit in memory at once.
fn make_reversed(tools: &FfmpegTools, info: &MediaInfo, out: &Path, cancel: &AtomicBool, mut on_progress: impl FnMut(f64)) -> CoreResult<()> {
    let video = info.kind != "audio" && info.has_video;
    let audio = info.has_audio;
    if !video && !audio {
        return Err(CoreError::Media("This media has nothing to reverse.".into()));
    }
    let total = info.duration_sec.max(0.04);
    let n = ((total / REVERSE_CHUNK_SEC).ceil() as usize).max(1);
    let dir = out.parent().unwrap().to_path_buf();
    let est = if video {
        let fps = info.source_fps.unwrap_or(30.0).round().clamp(1.0, 240.0) as u32;
        disk::estimate_export_bytes(info.width.max(2), info.height.max(2), fps, total, 16, 256)
    } else {
        (total * 400_000.0) as u64
    };
    // Chunks and the joined copy exist side by side for a moment.
    disk::ensure_space(&dir, est * 2 + 64 * 1024 * 1024, "create a reversed copy")?;
    let work = dir.join(format!(".rev-{}-{}", cache_key(info), std::process::id()));
    std::fs::create_dir_all(&work).map_err(|e| CoreError::from_io(&e, "create a temporary folder"))?;
    let ext = if video { "mp4" } else { "m4a" };
    let tmp = out.with_extension(format!("partial.{ext}"));
    let result = (|| -> CoreResult<()> {
        let mut list = String::new();
        for j in 0..n {
            if cancel.load(Ordering::SeqCst) {
                return Err(CoreError::Cancelled);
            }
            // Output chunk j is source chunk (n - 1 - j), reversed.
            let start = (n - 1 - j) as f64 * REVERSE_CHUNK_SEC;
            let chunk = work.join(format!("c{j:05}.{}", if video { "mkv" } else { "wav" }));
            let mut args: Vec<OsString> = vec![
                "-ss".into(), format!("{start:.6}").into(), "-t".into(), format!("{REVERSE_CHUNK_SEC:.3}").into(),
                "-i".into(), OsString::from(&info.path),
            ];
            if video {
                args.extend(["-map".into(), "0:v:0".into(), "-vf".into(), "reverse".into()]);
                if tools.video_encoder == "libx264" {
                    args.extend(["-c:v".into(), "libx264".into(), "-preset".into(), "veryfast".into(), "-crf".into(), "16".into()]);
                } else {
                    args.extend(["-c:v".into(), "mpeg4".into(), "-q:v".into(), "2".into()]);
                }
                args.extend(["-pix_fmt".into(), "yuv420p".into()]);
            }
            if audio {
                args.extend([
                    "-map".into(), "0:a:0".into(), "-af".into(), "areverse".into(),
                    "-c:a".into(), "pcm_s16le".into(), "-ar".into(), "48000".into(), "-ac".into(), "2".into(),
                ]);
            }
            args.extend(["-f".into(), (if video { "matroska" } else { "wav" }).into(), chunk.clone().into()]);
            run_ffmpeg(tools, &args, cancel, |_| {})?;
            list.push_str(&format!("file '{}'\n", chunk.file_name().unwrap().to_string_lossy()));
            on_progress((j + 1) as f64 / n as f64 * 0.95);
        }
        let list_path = work.join("list.txt");
        std::fs::write(&list_path, list).map_err(|e| CoreError::from_io(&e, "write a temporary file"))?;
        let mut args: Vec<OsString> = vec!["-f".into(), "concat".into(), "-safe".into(), "0".into(), "-i".into(), list_path.into()];
        if video {
            args.extend(["-map".into(), "0:v:0".into(), "-c:v".into(), "copy".into()]);
        }
        if audio {
            // One AAC encode for the whole file (per-chunk AAC would add a gap at every join).
            args.extend(["-map".into(), "0:a:0".into(), "-c:a".into(), "aac".into(), "-b:a".into(), "256k".into()]);
        }
        args.extend(["-movflags".into(), "+faststart".into(), "-f".into(), "mp4".into(), tmp.clone().into()]);
        run_ffmpeg(tools, &args, cancel, |_| {})?;
        finish(&tmp, out, "save the reversed copy")
    })();
    let _ = std::fs::remove_dir_all(&work);
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result?;
    on_progress(1.0);
    Ok(())
}

/// Integrated loudness (LUFS, EBU R128) of `dur_sec` of a file's sound from `start_sec`.
/// `None` when that stretch is silent.
pub fn measure_loudness(tools: &FfmpegTools, path: &Path, start_sec: f64, dur_sec: f64) -> CoreResult<Option<f64>> {
    if !path.is_file() {
        return Err(CoreError::NotFound(format!("{} is missing.", path.display())));
    }
    let out = command(&tools.ffmpeg)
        .args(["-hide_banner", "-nostdin", "-ss", &format!("{:.6}", start_sec.max(0.0)), "-t", &format!("{:.6}", dur_sec.max(0.05)), "-i"])
        .arg(path)
        .args(["-vn", "-map", "0:a:0", "-af", "loudnorm=print_format=json", "-f", "null", "-"])
        .output()
        .map_err(|e| CoreError::FfmpegMissing(format!("Couldn't start FFmpeg: {e}")))?;
    if !out.status.success() {
        return Err(CoreError::Media("Couldn't read the sound of this clip.".into()));
    }
    let text = String::from_utf8_lossy(&out.stderr);
    let json = match (text.rfind('{'), text.rfind('}')) {
        (Some(a), Some(b)) if b > a => &text[a..=b],
        _ => return Err(CoreError::Media("FFmpeg did not report a loudness.".into())),
    };
    let v: serde_json::Value = serde_json::from_str(json).map_err(|_| CoreError::Media("FFmpeg reported an unreadable loudness.".into()))?;
    let i = v["input_i"].as_str().unwrap_or("-inf");
    Ok(i.parse::<f64>().ok().filter(|x| x.is_finite() && *x > -70.0))
}

/// Probe + thumbnails in one step (what "import" does).
pub fn import(tools: &FfmpegTools, path: &Path, cache: &Path) -> CoreResult<MediaInfo> {
    let mut info = probe(tools, path)?;
    make_thumbnails(tools, &mut info, cache);
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_paths_never_come_from_project_text() {
        let cache = Path::new("C:/cache");
        let good = stub_info(Path::new("C:/a.mp4"), "video", false, 1.0, "sha256p:0123456789ABCDEF0123456789abcdef0123");
        assert_eq!(cache_key(&good), "0123456789abcdef01234567");

        for hash in ["sha256p:..\\..\\..\\..\\Windows\\evil", "sha256p:../../../../etc/x", "", "not-a-hash", "sha256p:12ab"] {
            let bad = stub_info(Path::new("C:/a.mp4"), "video", false, 1.0, hash);
            assert_eq!(variant_path(&bad, cache, "reverse").unwrap().parent().unwrap(), cache.join("variants"));
            let key = cache_key(&bad);
            assert_eq!(key.len(), 24, "{hash}");
            assert!(key.chars().all(|c| c.is_ascii_hexdigit()), "{hash} -> {key}");
            assert_eq!(proxy_path(&bad, cache).parent().unwrap(), cache.join("proxies"));
        }
    }
}
