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

/// What WebKit (WKWebView on macOS, backed by AVFoundation) plays reliably: H.264 and HEVC in
/// MP4/MOV. VP8/VP9/AV1 and WebM/Matroska depend on the macOS version and the Mac's hardware, so
/// they get a preview copy. HEVC may be 10-bit (Main 10); H.264 may not (VideoToolbox has no
/// High 10). Ogg, WebM and Matroska sound, and Opus/Vorbis/FLAC inside a video file, get a copy too.
const WEBKIT_VIDEO: [&str; 2] = ["h264", "hevc"];
const WEBKIT_AUDIO: [&str; 10] = ["aac", "mp3", "alac", "flac", "pcm_s16le", "pcm_s24le", "pcm_f32le", "pcm_s16be", "pcm_s24be", "pcm_u8"];
const WEBKIT_AUDIO_IN_VIDEO: [&str; 8] = ["aac", "mp3", "alac", "pcm_s16le", "pcm_s24le", "pcm_f32le", "pcm_s16be", "pcm_s24be"];
const WEBKIT_PIX: [&str; 3] = ["yuv420p", "yuvj420p", "nv12"];
const WEBKIT_HEVC_10BIT_PIX: [&str; 2] = ["yuv420p10le", "p010le"];

/// The engine that plays media in the preview: WebView2 (Chromium) on Windows (and the rules
/// Linux has always used), WKWebView (WebKit) on macOS.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Webview {
    Chromium,
    WebKit,
}

/// The webview of the platform this was built for.
pub const WEBVIEW: Webview = if cfg!(target_os = "macos") { Webview::WebKit } else { Webview::Chromium };

/// Whether the webview plays an audio-only file (codec + ffprobe container name) as it is.
fn audio_file_playable(codec: &str, format_name: &str, webview: Webview) -> bool {
    match webview {
        Webview::Chromium => BROWSER_AUDIO.contains(&codec) && ["mp3", "wav", "ogg", "flac", "mov", "mp4", "m4a", "webm"].iter().any(|f| format_name.contains(f)),
        Webview::WebKit => WEBKIT_AUDIO.contains(&codec) && ["mp3", "wav", "flac", "mov", "mp4", "m4a"].iter().any(|f| format_name.contains(f)),
    }
}

/// Largest picture the preview plays directly: 2560×1600 (1440p and below), which WebView2 decodes
/// in hardware. Bigger footage gets a re-encoded preview copy.
const MAX_PREVIEW_PIXELS: u64 = 2560 * 1600;
/// Short side of re-encoded preview copies.
const PREVIEW_SHORT_SIDE: u32 = 1080;

/// The facts about a video file that decide how the preview can play it.
#[derive(Debug, Clone)]
pub struct VideoTraits {
    pub codec: String,
    pub pix_fmt: String,
    /// Displayed size (rotation applied).
    pub width: u32,
    pub height: u32,
    /// ffprobe's container name, e.g. `mov,mp4,m4a,3gp,3g2,mj2` or `matroska,webm`.
    pub format_name: String,
    pub audio_codec: Option<String>,
    /// The video stream's sample-entry tag, e.g. `hvc1`, `hev1`, `avc1` (empty when unknown).
    pub codec_tag: String,
}

/// How the preview plays a video file.
#[derive(Debug, Clone, PartialEq)]
pub enum PreviewPlan {
    /// The webview plays the original file.
    Original,
    /// The picture plays as it is but the container (or the sound) doesn't: copy the picture into
    /// an MP4 untouched, so the preview shows exactly the original pixels.
    Remux { copy_audio: bool },
    /// Re-encode the picture at this size (short side at most 1080).
    Encode { width: u32, height: u32 },
}

/// Decide how this platform's preview plays a video, with the reason shown when it needs a copy.
pub fn preview_plan(t: &VideoTraits) -> (PreviewPlan, Option<String>) {
    preview_plan_for(t, WEBVIEW)
}

/// Decide how the preview plays a video in `webview`, with the reason shown when it needs a copy.
pub fn preview_plan_for(t: &VideoTraits, webview: Webview) -> (PreviewPlan, Option<String>) {
    match webview {
        Webview::Chromium => chromium_plan(t),
        Webview::WebKit => webkit_plan(t),
    }
}

/// WebKit: H.264 and HEVC (8-bit, or 10-bit HEVC) in MP4/MOV play as they are. HEVC must be
/// tagged `hvc1` (AVFoundation refuses `hev1`), so `hev1` files and MKVs holding H.264/HEVC are
/// copied into an MP4 untouched; anything else is re-encoded. When in doubt, make a copy.
fn webkit_plan(t: &VideoTraits) -> (PreviewPlan, Option<String>) {
    let (w, h) = (t.width, t.height);
    let large = (w as u64) * (h as u64) > MAX_PREVIEW_PIXELS;
    let codec = t.codec.as_str();
    let codec_ok = WEBKIT_VIDEO.contains(&codec);
    let pix = t.pix_fmt.as_str();
    let pix_ok = WEBKIT_PIX.contains(&pix) || (codec == "hevc" && WEBKIT_HEVC_10BIT_PIX.contains(&pix));
    let f = t.format_name.as_str();
    let container_ok = f.contains("mp4") || f.contains("mov");
    let tag_ok = codec != "hevc" || t.codec_tag.eq_ignore_ascii_case("hvc1");
    let audio = t.audio_codec.as_deref();
    let reason = if large {
        Some(format!("Large footage ({w}×{h})"))
    } else if !codec_ok {
        Some(format!("{} video can't be previewed directly", t.codec))
    } else if !pix_ok {
        Some(format!("{} pixels can't be previewed directly", t.pix_fmt))
    } else if !container_ok {
        Some("Container can't be previewed directly".to_string())
    } else if !tag_ok {
        Some("This HEVC file's packaging can't be previewed directly".to_string())
    } else if let Some(a) = audio.filter(|a| !WEBKIT_AUDIO_IN_VIDEO.contains(a)) {
        Some(format!("{a} audio can't be previewed directly"))
    } else {
        None
    };
    let plan = if reason.is_none() {
        PreviewPlan::Original
    } else if !large && codec_ok && pix_ok {
        PreviewPlan::Remux { copy_audio: audio.map_or(true, |a| a == "aac" || a == "mp3") }
    } else {
        let (width, height) = encode_size(w, h);
        PreviewPlan::Encode { width, height }
    };
    (plan, reason)
}

/// WebView2 (Chromium): H.264, VP8, VP9 and AV1, 8-bit 4:2:0, in MP4/MOV (or WebM, not H.264).
fn chromium_plan(t: &VideoTraits) -> (PreviewPlan, Option<String>) {
    let (w, h) = (t.width, t.height);
    let large = (w as u64) * (h as u64) > MAX_PREVIEW_PIXELS;
    let codec_ok = BROWSER_VIDEO.contains(&t.codec.as_str());
    let pix_ok = BROWSER_PIX.contains(&t.pix_fmt.as_str());
    let f = t.format_name.as_str();
    let container_ok = f.contains("mp4") || f.contains("mov") || (f.contains("webm") && t.codec != "h264");
    let audio = t.audio_codec.as_deref();
    let reason = if large {
        Some(format!("Large footage ({w}×{h})"))
    } else if !codec_ok {
        Some(format!("{} video can't be previewed directly", t.codec))
    } else if !pix_ok {
        Some(format!("{} pixels can't be previewed directly", t.pix_fmt))
    } else if !container_ok {
        Some("Container can't be previewed directly".to_string())
    } else if let Some(a) = audio.filter(|a| !BROWSER_AUDIO.contains(a)) {
        Some(format!("{a} audio can't be previewed directly"))
    } else {
        None
    };
    let plan = if reason.is_none() {
        PreviewPlan::Original
    } else if !large && t.codec == "h264" && pix_ok {
        PreviewPlan::Remux { copy_audio: audio.map_or(true, |a| a == "aac" || a == "mp3") }
    } else {
        let (width, height) = encode_size(w, h);
        PreviewPlan::Encode { width, height }
    };
    (plan, reason)
}

/// Size of a re-encoded preview copy: the short side at most 1080, both sides even.
fn encode_size(w: u32, h: u32) -> (u32, u32) {
    let short = w.min(h).max(1);
    if short <= PREVIEW_SHORT_SIDE {
        return ((w / 2 * 2).max(2), (h / 2 * 2).max(2));
    }
    let s = PREVIEW_SHORT_SIDE as f64 / short as f64;
    let even = |v: f64| (((v / 2.0).round() as u32) * 2).max(2);
    (even(w as f64 * s), even(h as f64 * s))
}

/// The video traits in ffprobe's JSON (`-show_format -show_streams`), or `None` without a picture.
fn traits_of(v: &serde_json::Value) -> Option<VideoTraits> {
    let streams = v["streams"].as_array()?;
    let vs = streams.iter().find(|s| s["codec_type"] == "video" && s["disposition"]["attached_pic"].as_i64().unwrap_or(0) == 0)?;
    let (mut w, mut h) = (vs["width"].as_u64().unwrap_or(0) as u32, vs["height"].as_u64().unwrap_or(0) as u32);
    if rotation_of(vs).rem_euclid(180) == 90 {
        std::mem::swap(&mut w, &mut h);
    }
    Some(VideoTraits {
        codec: vs["codec_name"].as_str().unwrap_or("unknown").to_string(),
        pix_fmt: vs["pix_fmt"].as_str().unwrap_or("").to_string(),
        width: w,
        height: h,
        format_name: v["format"]["format_name"].as_str().unwrap_or("").to_string(),
        audio_codec: streams.iter().find(|s| s["codec_type"] == "audio").and_then(|a| a["codec_name"].as_str().map(String::from)),
        codec_tag: vs["codec_tag_string"].as_str().unwrap_or("").to_string(),
    })
}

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
            let reason = traits_of(&v).and_then(|t| preview_plan(&t).1);
            info.needs_proxy = reason.is_some();
            info.proxy_reason = reason;
        }
    } else if let Some(a) = audio {
        let codec = a["codec_name"].as_str().unwrap_or("unknown").to_string();
        let dur = format_dur.or_else(|| num(&a["duration"])).filter(|d| d.is_finite() && *d > 0.0);
        info.duration_sec = dur.ok_or_else(|| CoreError::Media("Couldn't determine how long this audio is. It may be damaged.".into()))?;
        info.kind = "audio".into();
        info.codec = codec.clone();
        if !audio_file_playable(&codec, &format_name, WEBVIEW) {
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

/// Version of waveform pictures. Pictures drawn with older rules (thin, centred, at the raw level)
/// have other names, so they are redrawn instead of reused.
const WAVE_SUFFIX: &str = "_wave_v2.png";
/// Waveform columns per second of sound, so zooming in on the timeline still shows detail.
const WAVE_COLUMNS_PER_SEC: f64 = 40.0;
const WAVE_MIN_WIDTH: u32 = 1200;
const WAVE_MAX_WIDTH: u32 = 16000;
const WAVE_HEIGHT: u32 = 72;
/// The most a quiet file's waveform is boosted, so near-silence stays flat instead of showing hiss.
const WAVE_MAX_BOOST_DB: f64 = 40.0;

/// True when `path` is a waveform drawn with the current rules (so it can be kept).
pub fn is_current_wave(path: &Path) -> bool {
    path.file_name().is_some_and(|n| n.to_string_lossy().ends_with(WAVE_SUFFIX))
}

/// Width of the waveform picture for this much sound.
fn wave_width(duration_sec: f64) -> u32 {
    let w = if duration_sec.is_finite() { (duration_sec.max(0.0) * WAVE_COLUMNS_PER_SEC).round() } else { 0.0 };
    (w as u32).clamp(WAVE_MIN_WIDTH, WAVE_MAX_WIDTH)
}

/// Loudest sample of the first audio stream, in dB below full scale (`None` when it can't be read).
fn peak_db(tools: &FfmpegTools, src: &OsString) -> Option<f64> {
    let out = command(&tools.ffmpeg)
        .args(["-hide_banner", "-nostdin", "-loglevel", "info", "-i"])
        .arg(src)
        .args(["-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-"])
        .output()
        .ok()?;
    parse_max_volume(&String::from_utf8_lossy(&out.stderr))
}

fn parse_max_volume(log: &str) -> Option<f64> {
    let line = log.lines().rev().find(|l| l.contains("max_volume:"))?;
    let v = line.split("max_volume:").nth(1)?.trim().trim_end_matches("dB").trim();
    v.parse::<f64>().ok().filter(|v| v.is_finite())
}

/// How much to raise a file's level so its loudest moment fills the waveform's height.
fn wave_boost_db(peak_db: Option<f64>) -> f64 {
    peak_db.map(|p| (-p).clamp(0.0, WAVE_MAX_BOOST_DB)).unwrap_or(0.0)
}

/// The ffmpeg filter that draws the waveform: the sound's peaks as bars rising from the bottom
/// (bottom-up), scaled so the file's loudest moment reaches the top.
fn wave_filter(width: u32, boost_db: f64) -> String {
    format!(
        "[0:a:0]aformat=channel_layouts=mono,volume={boost_db:.1}dB,\
         showwavespic=s={width}x{h2}:colors=0x5fd4c4:filter=peak:draw=full:scale=lin,\
         crop=iw:ih/2:0:0[wave]",
        h2 = WAVE_HEIGHT * 2
    )
}

/// Draw the waveform of `src`'s first audio stream into `out` (reused when it exists). Removes the
/// picture older versions drew for the same media.
fn waveform(tools: &FfmpegTools, src: &OsString, duration_sec: f64, out: &Path) -> bool {
    if !out.is_file() {
        let boost = wave_boost_db(peak_db(tools, src));
        let args: Vec<OsString> = vec![
            "-i".into(), src.clone(), "-filter_complex".into(), wave_filter(wave_width(duration_sec), boost).into(),
            "-map".into(), "[wave]".into(), "-frames:v".into(), "1".into(), out.as_os_str().to_owned(),
        ];
        run_quiet(tools, &args);
    }
    if let Some(name) = out.file_name().map(|n| n.to_string_lossy().to_string()) {
        let _ = std::fs::remove_file(out.with_file_name(name.replace(WAVE_SUFFIX, "_wave.png")));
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
                let wave = dir.join(format!("{key}{WAVE_SUFFIX}"));
                info.wave_path = waveform(tools, &src, info.duration_sec, &wave).then(|| wave.to_string_lossy().to_string());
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
            let wave = dir.join(format!("{key}{WAVE_SUFFIX}"));
            info.strip_path = waveform(tools, &src, info.duration_sec, &wave).then(|| wave.to_string_lossy().to_string());
            info.wave_path = info.strip_path.clone();
        }
        _ => {}
    }
}

/// Version of video preview copies. Copies made with older rules (540p) have other names, so they
/// are rebuilt instead of reused.
const VIDEO_PROXY_SUFFIX: &str = "_preview_v2.mp4";

/// Where the preview copy of a media item lives in the cache.
pub fn proxy_path(info: &MediaInfo, cache: &Path) -> PathBuf {
    let name = if info.kind == "audio" { format!("{}_preview.m4a", cache_key(info)) } else { format!("{}{VIDEO_PROXY_SUFFIX}", cache_key(info)) };
    cache.join("proxies").join(name)
}

/// True when `path` is a preview copy made with the current rules (so it can be kept).
pub fn is_current_proxy(path: &Path) -> bool {
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    name.ends_with(VIDEO_PROXY_SUFFIX) || name.ends_with("_preview.m4a")
}

/// The low-resolution copy older versions made for this video.
fn legacy_proxy_path(info: &MediaInfo, cache: &Path) -> PathBuf {
    cache.join("proxies").join(format!("{}_preview.mp4", cache_key(info)))
}

/// Read the traits that decide how the preview plays a video file.
fn video_traits(tools: &FfmpegTools, path: &Path) -> CoreResult<VideoTraits> {
    if !path.is_file() {
        return Err(CoreError::NotFound(format!("{} is missing. Relink it first.", path.display())));
    }
    let out = command(&tools.ffprobe)
        .args(["-v", "error", "-print_format", "json", "-show_format", "-show_streams"])
        .arg(path)
        .output()
        .map_err(|e| CoreError::FfmpegMissing(format!("Couldn't run ffprobe: {e}")))?;
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap_or_default();
    traits_of(&v).filter(|_| out.status.success()).ok_or_else(|| CoreError::Media("Clipyard couldn't read the picture of this file.".into()))
}

/// Make the copy the preview plays, when it needs one, and return its path; `None` when the
/// preview plays the original. Video that only the container (or the sound) stops the preview
/// from playing is copied into an MP4 without re-encoding the picture, so the preview shows the
/// original pixels; anything else is re-encoded with its short side at most 1080. Reuses an
/// existing copy and removes the low-resolution copy older versions made. Never touches the original.
pub fn make_proxy(tools: &FfmpegTools, info: &MediaInfo, cache: &Path, cancel: &AtomicBool, mut on_progress: impl FnMut(f64)) -> CoreResult<Option<PathBuf>> {
    let src = Path::new(&info.path);
    let traits = if info.kind == "audio" { None } else { Some(video_traits(tools, src)?) };
    let plan = traits.as_ref().map(|t| preview_plan(t).0);
    let legacy = legacy_proxy_path(info, cache);
    if plan == Some(PreviewPlan::Original) {
        let _ = std::fs::remove_file(&legacy);
        on_progress(1.0);
        return Ok(None);
    }
    let out = proxy_path(info, cache);
    if out.is_file() {
        let _ = std::fs::remove_file(&legacy);
        on_progress(1.0);
        return Ok(Some(out));
    }
    let dir = out.parent().unwrap().to_path_buf();
    std::fs::create_dir_all(&dir).map_err(|e| CoreError::from_io(&e, "create the preview cache folder"))?;
    let tmp = out.with_extension(format!("partial.{}", out.extension().unwrap().to_string_lossy()));
    let total = info.duration_sec.max(0.001);
    let mut run = |args: Vec<OsString>| -> CoreResult<()> {
        let mut all: Vec<OsString> = vec!["-i".into(), src.as_os_str().to_owned()];
        all.extend(args);
        all.extend(["-movflags".into(), "+faststart".into(), "-f".into(), "mp4".into(), tmp.clone().into()]);
        let r = run_ffmpeg(tools, &all, cancel, |p| on_progress((p.out_time_sec / total).clamp(0.0, 0.99))).map(|_| ());
        if r.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        r
    };
    let encode_space = (info.duration_sec * 1_250_000.0) as u64 + 32 * 1024 * 1024;
    match plan {
        None => {
            disk::ensure_space(&dir, (info.duration_sec * 30_000.0) as u64 + 16 * 1024 * 1024, "create a preview copy")?;
            run(vec!["-vn".into(), "-map".into(), "0:a:0".into(), "-c:a".into(), "aac".into(), "-b:a".into(), "160k".into()])?;
        }
        Some(PreviewPlan::Remux { copy_audio }) => {
            // The copy is about as big as the original.
            let size = std::fs::metadata(src).map(|m| m.len()).unwrap_or(0);
            disk::ensure_space(&dir, size + 64 * 1024 * 1024, "create a preview copy")?;
            let mut args: Vec<OsString> = vec!["-map".into(), "0:v:0".into(), "-map".into(), "0:a:0?".into(), "-c:v".into(), "copy".into()];
            // WebKit only plays HEVC tagged hvc1 (FFmpeg writes hev1 unless told).
            if traits.as_ref().is_some_and(|t| t.codec == "hevc") {
                args.extend(["-tag:v".into(), "hvc1".into()]);
            }
            args.extend(audio_args(copy_audio));
            if let Err(e) = run(args) {
                if e.kind() == "cancelled" || e.kind() == "diskFull" {
                    return Err(e);
                }
                // Some streams can't be repackaged as they are; re-encode those instead.
                let t = traits.as_ref().unwrap();
                let (w, h) = encode_size(t.width, t.height);
                disk::ensure_space(&dir, encode_space, "create a preview copy")?;
                run(encode_args(tools, w, h))?;
            }
        }
        Some(PreviewPlan::Encode { width, height }) => {
            disk::ensure_space(&dir, encode_space, "create a preview copy")?;
            run(encode_args(tools, width, height))?;
        }
        Some(PreviewPlan::Original) => unreachable!(),
    }
    std::fs::rename(&tmp, &out).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        CoreError::from_io(&e, "save the preview copy")
    })?;
    let _ = std::fs::remove_file(&legacy);
    on_progress(1.0);
    Ok(Some(out))
}

fn audio_args(copy: bool) -> Vec<OsString> {
    if copy {
        vec!["-c:a".into(), "copy".into()]
    } else {
        vec!["-c:a".into(), "aac".into(), "-b:a".into(), "192k".into(), "-ac".into(), "2".into()]
    }
}

/// Re-encode the picture at `w`×`h`: sharp enough for text, keyframes every 15 frames for scrubbing.
fn encode_args(tools: &FfmpegTools, w: u32, h: u32) -> Vec<OsString> {
    let mut args: Vec<OsString> = vec![
        "-map".into(), "0:v:0".into(), "-map".into(), "0:a:0?".into(),
        "-vf".into(), format!("scale={w}:{h}").into(),
        "-c:v".into(), tools.video_encoder.clone().into(),
    ];
    if tools.video_encoder == "libx264" {
        args.extend(["-preset".into(), "veryfast".into(), "-crf".into(), "20".into()]);
    } else {
        args.extend(["-b:v".into(), "8M".into()]);
    }
    args.extend(["-g".into(), "15".into(), "-pix_fmt".into(), "yuv420p".into()]);
    args.extend(audio_args(false));
    args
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

    fn traits(codec: &str, pix: &str, w: u32, h: u32, format: &str, audio: Option<&str>) -> VideoTraits {
        VideoTraits { codec: codec.into(), pix_fmt: pix.into(), width: w, height: h, format_name: format.into(), audio_codec: audio.map(String::from), codec_tag: String::new() }
    }

    /// The Windows (WebView2) rules, whatever platform the tests run on.
    fn preview_plan(t: &VideoTraits) -> (PreviewPlan, Option<String>) {
        preview_plan_for(t, Webview::Chromium)
    }

    fn tagged(mut t: VideoTraits, tag: &str) -> VideoTraits {
        t.codec_tag = tag.into();
        t
    }

    #[test]
    fn windows_builds_use_the_chromium_rules() {
        #[cfg(not(target_os = "macos"))]
        assert_eq!(WEBVIEW, Webview::Chromium);
        #[cfg(target_os = "macos")]
        assert_eq!(WEBVIEW, Webview::WebKit);
    }

    #[test]
    fn webkit_plays_h264_and_hevc_in_mp4_and_copies_the_rest() {
        let wk = |t: VideoTraits| preview_plan_for(&t, Webview::WebKit);
        let enc = |w, h| PreviewPlan::Encode { width: w, height: h };
        // H.264 and hvc1-tagged HEVC (8- and 10-bit) in MP4/MOV play as they are.
        assert_eq!(wk(traits("h264", "yuv420p", 1920, 1080, MP4, Some("aac"))), (PreviewPlan::Original, None));
        assert_eq!(wk(tagged(traits("hevc", "yuv420p", 1080, 1920, MP4, Some("aac")), "hvc1")), (PreviewPlan::Original, None));
        assert_eq!(wk(tagged(traits("hevc", "yuv420p10le", 2560, 1440, MP4, Some("aac")), "hvc1")).0, PreviewPlan::Original);
        assert_eq!(wk(traits("h264", "yuv420p", 1920, 1080, MP4, Some("pcm_s16be"))).0, PreviewPlan::Original);
        // HEVC tagged hev1 (or untagged) is repackaged untouched; so are MKVs holding H.264/HEVC.
        let (plan, reason) = wk(tagged(traits("hevc", "yuv420p", 1920, 1080, MP4, Some("aac")), "hev1"));
        assert_eq!(plan, PreviewPlan::Remux { copy_audio: true });
        assert!(reason.is_some());
        assert_eq!(wk(tagged(traits("hevc", "yuv420p10le", 1920, 1080, MKV, Some("opus")), "hev1")).0, PreviewPlan::Remux { copy_audio: false });
        assert_eq!(wk(traits("h264", "yuv420p", 2560, 1440, MKV, Some("aac"))).0, PreviewPlan::Remux { copy_audio: true });
        // Opus / Vorbis / FLAC / AC-3 sound in a video file is re-encoded to AAC.
        for a in ["opus", "vorbis", "flac", "ac3"] {
            assert_eq!(wk(traits("h264", "yuv420p", 1920, 1080, MP4, Some(a))).0, PreviewPlan::Remux { copy_audio: false }, "{a}");
        }
        // WebM / VP9 / AV1 / 10-bit H.264 / 4:2:2 HEVC / ProRes are re-encoded; large footage too.
        assert_eq!(wk(traits("vp9", "yuv420p", 1920, 1080, MKV, Some("opus"))).0, enc(1920, 1080));
        assert_eq!(wk(traits("av1", "yuv420p", 1920, 1080, MP4, Some("aac"))).0, enc(1920, 1080));
        assert_eq!(wk(traits("h264", "yuv420p10le", 1920, 1080, MP4, None)).0, enc(1920, 1080));
        assert_eq!(wk(tagged(traits("hevc", "yuv422p10le", 1920, 1080, MP4, None), "hvc1")).0, enc(1920, 1080));
        assert_eq!(wk(traits("prores", "yuv422p10le", 1920, 1080, MP4, Some("pcm_s16le"))).0, enc(1920, 1080));
        assert_eq!(wk(tagged(traits("hevc", "yuv420p", 3840, 2160, MP4, Some("aac")), "hvc1")).0, enc(1920, 1080));
    }

    #[test]
    fn audio_files_play_directly_by_webview() {
        assert!(audio_file_playable("opus", "ogg", Webview::Chromium));
        assert!(!audio_file_playable("opus", "ogg", Webview::WebKit));
        assert!(!audio_file_playable("vorbis", "ogg", Webview::WebKit));
        assert!(!audio_file_playable("opus", "matroska,webm", Webview::WebKit));
        for (c, f) in [("mp3", "mp3"), ("pcm_s16le", "wav"), ("flac", "flac"), ("aac", "mov,mp4,m4a,3gp,3g2,mj2"), ("alac", "mov,mp4,m4a,3gp,3g2,mj2")] {
            assert!(audio_file_playable(c, f, Webview::WebKit), "{c} in {f}");
        }
    }

    const MKV: &str = "matroska,webm";
    const MP4: &str = "mov,mp4,m4a,3gp,3g2,mj2";

    #[test]
    fn preview_plays_1440p_and_remuxes_what_only_the_container_blocks() {
        // 1440p H.264 MP4 plays as it is (it used to get a 540p copy).
        assert_eq!(preview_plan(&traits("h264", "yuv420p", 2560, 1440, MP4, Some("aac"))), (PreviewPlan::Original, None));
        // OBS's 1440p H.264 MKV: the picture is copied untouched, AAC sound too.
        let (plan, reason) = preview_plan(&traits("h264", "yuv420p", 2560, 1440, MKV, Some("aac")));
        assert_eq!(plan, PreviewPlan::Remux { copy_audio: true });
        assert_eq!(reason.as_deref(), Some("Container can't be previewed directly"));
        // MP3 is copied; other sound is re-encoded to AAC; no sound at all is fine.
        assert_eq!(preview_plan(&traits("h264", "yuv420p", 1920, 1080, MKV, Some("mp3"))).0, PreviewPlan::Remux { copy_audio: true });
        assert_eq!(preview_plan(&traits("h264", "nv12", 1920, 1080, MKV, Some("flac"))).0, PreviewPlan::Remux { copy_audio: false });
        assert_eq!(preview_plan(&traits("h264", "yuv420p", 1920, 1080, MP4, Some("ac3"))).0, PreviewPlan::Remux { copy_audio: false });
        assert_eq!(preview_plan(&traits("h264", "yuv420p", 1080, 1920, MKV, None)).0, PreviewPlan::Remux { copy_audio: true });
        // Portrait 1600×2560 is within the limit too.
        assert_eq!(preview_plan(&traits("h264", "yuv420p", 1600, 2560, MP4, Some("aac"))).0, PreviewPlan::Original);
    }

    #[test]
    fn preview_reencodes_big_or_unplayable_pictures_with_a_1080_short_side() {
        let enc = |w, h| PreviewPlan::Encode { width: w, height: h };
        // 4K: landscape and portrait both keep a 1080 short side (portrait used to become 304×540).
        let (plan, reason) = preview_plan(&traits("h264", "yuv420p", 3840, 2160, MP4, Some("aac")));
        assert_eq!(plan, enc(1920, 1080));
        assert_eq!(reason.as_deref(), Some("Large footage (3840×2160)"));
        assert_eq!(preview_plan(&traits("h264", "yuv420p", 2160, 3840, MKV, Some("aac"))).0, enc(1080, 1920));
        assert_eq!(preview_plan(&traits("h264", "yuv420p", 4096, 2160, MP4, None)).0, enc(2048, 1080));
        // HEVC, 10-bit and 4:4:4 H.264 can't be copied: re-encoded, never upscaled.
        assert_eq!(preview_plan(&traits("hevc", "yuv420p", 1080, 1920, MP4, Some("aac"))).0, enc(1080, 1920));
        assert_eq!(preview_plan(&traits("h264", "yuv420p10le", 2560, 1440, MKV, None)).0, enc(1920, 1080));
        assert_eq!(preview_plan(&traits("h264", "yuv444p", 1279, 721, MP4, None)).0, enc(1278, 720));
        assert_eq!(preview_plan(&traits("prores", "yuv422p10le", 1920, 1080, MP4, Some("pcm_s16le"))).1.as_deref(), Some("prores video can't be previewed directly"));
    }

    #[test]
    fn only_current_copies_are_kept() {
        let cache = Path::new("C:/cache");
        let v = stub_info(Path::new("C:/a.mkv"), "video", true, 1.0, "sha256p:0123456789abcdef0123456789abcdef0123");
        let a = stub_info(Path::new("C:/a.wav"), "audio", true, 1.0, "sha256p:0123456789abcdef0123456789abcdef0123");
        assert!(is_current_proxy(&proxy_path(&v, cache)));
        assert!(is_current_proxy(&proxy_path(&a, cache)));
        assert!(!is_current_proxy(&legacy_proxy_path(&v, cache)), "the old 540p copies are rebuilt");
    }

    #[test]
    fn waveforms_fill_their_height_and_keep_detail() {
        // Quiet game footage (loudest moment −12.4 dB) is raised so that moment reaches the top.
        let log = "[Parsed_volumedetect_0 @ 0000] mean_volume: -37.8 dB\n[Parsed_volumedetect_0 @ 0000] max_volume: -12.4 dB\n";
        assert_eq!(parse_max_volume(log), Some(-12.4));
        assert_eq!(wave_boost_db(Some(-12.4)), 12.4);
        // Never lowered, never boosted past 40 dB (near-silence stays flat), unknown = as recorded.
        assert_eq!(wave_boost_db(Some(0.0)), 0.0);
        assert_eq!(wave_boost_db(Some(-91.0)), 40.0);
        assert_eq!(wave_boost_db(parse_max_volume("no stats here")), 0.0);
        // Peaks, full strength, bars from the bottom.
        let f = wave_filter(2000, 12.4);
        assert!(f.contains("volume=12.4dB") && f.contains("s=2000x144") && f.contains("filter=peak") && f.contains("draw=full") && f.contains("crop=iw:ih/2:0:0"), "{f}");
        // 40 columns a second (7.5 minutes of sound: 16000, the most), at least 1200.
        assert_eq!(wave_width(3.0), 1200);
        assert_eq!(wave_width(100.0), 4000);
        assert_eq!(wave_width(454.0), 16000);
        assert_eq!(wave_width(f64::NAN), 1200);
        // Pictures drawn by older versions are redrawn.
        assert!(is_current_wave(Path::new("C:/cache/thumbs/0123_wave_v2.png")));
        assert!(!is_current_wave(Path::new("C:/cache/thumbs/0123_wave.png")));
    }
}
