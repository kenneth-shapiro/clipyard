//! Speech recognition for auto captions. Clipyard runs whisper.cpp's `whisper-cli` as a separate
//! program, as it does FFmpeg. The engine and the speech models are downloaded once, when the user
//! asks for them, into Clipyard's data folder; every download is pinned by size and SHA-256 and
//! checked before it is used. Recognition runs on this computer: no audio leaves it.
//!
//! On Windows the engine is downloaded too. On macOS (and other systems) it ships inside the app
//! (`Contents/Resources/whisper`, built with Metal) or sits in the folder named by the
//! `CLIPYARD_WHISPER` environment variable, so only the models are downloaded.

use crate::disk;
use crate::error::{CoreError, CoreResult};
use crate::ffmpeg::{command, FfmpegTools};
use crate::render::run_ffmpeg;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

/// A file Clipyard downloads, pinned by its size and SHA-256.
#[derive(Debug, Clone, Copy)]
pub struct Download {
    pub url: &'static str,
    pub size: u64,
    pub sha256: &'static str,
}

/// whisper.cpp's Windows build (CPU) from the project's GitHub releases. Only used on Windows.
pub const ENGINE: Download = Download {
    url: "https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip",
    size: 9_168_428,
    sha256: "ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b",
};
#[cfg(windows)]
const ENGINE_DIR: &str = "whisper-b5907";

/// Silero voice-activity model (whisper.cpp's format): finds the stretches with speech, so words
/// are timed exactly after pauses and music or game noise isn't "heard" as words.
pub const VAD_MODEL: Download = Download {
    url: "https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v6.2.0.bin",
    size: 885_098,
    sha256: "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987",
};
const VAD_FILE: &str = "ggml-silero-v6.2.0.bin";

/// Speech models (whisper.cpp's quantised OpenAI Whisper models), pinned to one commit.
#[derive(Debug, Clone, Copy)]
pub struct SpeechModel {
    pub id: &'static str,
    pub name: &'static str,
    pub note: &'static str,
    pub file: &'static str,
    pub download: Download,
}

macro_rules! hf {
    ($file:literal) => {
        concat!("https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/", $file)
    };
}

pub const MODELS: [SpeechModel; 3] = [
    SpeechModel {
        id: "base",
        name: "Fast",
        note: "Smallest and quickest; makes more mistakes.",
        file: "ggml-base-q5_1.bin",
        download: Download { url: hf!("ggml-base-q5_1.bin"), size: 59_707_625, sha256: "422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898" },
    },
    SpeechModel {
        id: "small",
        name: "Balanced",
        note: "Accurate for most talking; about a minute and a half for 7 minutes of sound.",
        file: "ggml-small-q5_1.bin",
        download: Download { url: hf!("ggml-small-q5_1.bin"), size: 190_085_487, sha256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb" },
    },
    SpeechModel {
        id: "turbo",
        name: "Most accurate",
        note: "Best with accents and noisy sound; a few times slower.",
        file: "ggml-large-v3-turbo-q5_0.bin",
        download: Download { url: hf!("ggml-large-v3-turbo-q5_0.bin"), size: 574_041_195, sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2" },
    },
];
pub const DEFAULT_MODEL: &str = "small";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelStatus {
    pub id: String,
    pub name: String,
    pub note: String,
    pub size_bytes: u64,
    pub installed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechStatus {
    pub engine_installed: bool,
    pub engine_size_bytes: u64,
    pub models: Vec<ModelStatus>,
    pub default_model: String,
}

fn exe_name(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

/// Where to look for the bundled engine (macOS, Linux): the folder named by `CLIPYARD_WHISPER`
/// when set (and non-empty), otherwise `../Resources/whisper` (inside a macOS app bundle) and
/// `whisper` next to the executable.
#[cfg_attr(windows, allow(dead_code))]
fn engine_search_dirs(env: Option<OsString>, exe: Option<&Path>) -> Vec<PathBuf> {
    if let Some(e) = env.filter(|e| !e.is_empty()) {
        return vec![PathBuf::from(e)];
    }
    match exe.and_then(|e| e.parent()) {
        Some(d) => vec![d.join("..").join("Resources").join("whisper"), d.join("whisper")],
        None => Vec::new(),
    }
}

/// The first of `candidates` holding both engine programs, else the first one (so messages and
/// status still point somewhere sensible).
#[cfg_attr(windows, allow(dead_code))]
fn pick_engine_dir(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates
        .iter()
        .find(|d| d.join(exe_name("whisper-cli")).is_file() && d.join(exe_name("whisper-vad-speech-segments")).is_file())
        .or_else(|| candidates.first())
        .cloned()
}

/// The folder with `whisper-cli` and `whisper-vad-speech-segments`.
#[cfg(windows)]
fn engine_bin_dir(dir: &Path) -> PathBuf {
    dir.join(ENGINE_DIR).join("Release")
}

#[cfg(not(windows))]
fn engine_bin_dir(_dir: &Path) -> PathBuf {
    let exe = std::env::current_exe().ok();
    pick_engine_dir(&engine_search_dirs(std::env::var_os("CLIPYARD_WHISPER"), exe.as_deref())).unwrap_or_else(|| PathBuf::from("whisper"))
}

/// The `whisper-cli` to run: inside the speech folder on Windows, the bundled one elsewhere.
pub fn engine_exe(dir: &Path) -> PathBuf {
    engine_bin_dir(dir).join(exe_name("whisper-cli"))
}

fn vad_exe(dir: &Path) -> PathBuf {
    engine_bin_dir(dir).join(exe_name("whisper-vad-speech-segments"))
}

/// Bytes the engine itself still needs to download (not counting the voice model): the Windows
/// zip; nothing where the engine is bundled.
pub fn engine_download_size() -> u64 {
    if cfg!(windows) {
        ENGINE.size
    } else {
        0
    }
}

fn vad_path(dir: &Path) -> PathBuf {
    dir.join("models").join(VAD_FILE)
}

fn engine_installed(dir: &Path) -> bool {
    engine_exe(dir).is_file() && vad_exe(dir).is_file() && std::fs::metadata(vad_path(dir)).map(|m| m.len() == VAD_MODEL.size).unwrap_or(false)
}

pub fn model(id: &str) -> CoreResult<&'static SpeechModel> {
    MODELS.iter().find(|m| m.id == id).ok_or_else(|| CoreError::Invalid(format!("Unknown speech model “{id}”.")))
}

fn model_path(dir: &Path, m: &SpeechModel) -> PathBuf {
    dir.join("models").join(m.file)
}

fn model_installed(dir: &Path, m: &SpeechModel) -> bool {
    std::fs::metadata(model_path(dir, m)).map(|md| md.is_file() && md.len() == m.download.size).unwrap_or(false)
}

/// What is installed in the speech folder.
pub fn status(dir: &Path) -> SpeechStatus {
    SpeechStatus {
        engine_installed: engine_installed(dir),
        engine_size_bytes: engine_download_size() + VAD_MODEL.size,
        models: MODELS
            .iter()
            .map(|m| ModelStatus { id: m.id.into(), name: m.name.into(), note: m.note.into(), size_bytes: m.download.size, installed: model_installed(dir, m) })
            .collect(),
        default_model: DEFAULT_MODEL.into(),
    }
}

/// A program that comes with the operating system (curl, tar), by its full path where possible so
/// a same-named file elsewhere on `PATH` can't stand in for it.
fn system_tool(name: &str) -> PathBuf {
    #[cfg(windows)]
    if let Some(root) = std::env::var_os("SystemRoot") {
        let p = PathBuf::from(root).join("System32").join(exe_name(name));
        if p.is_file() {
            return p;
        }
    }
    PathBuf::from(name)
}

pub fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut f = File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// Check a downloaded file against its pin.
fn verify(path: &Path, d: &Download) -> CoreResult<()> {
    let len = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let ok = len == d.size && sha256_file(path).map(|h| h == d.sha256).unwrap_or(false);
    if ok {
        Ok(())
    } else {
        Err(CoreError::Media("The download didn't match the expected file, so Clipyard didn't use it. Try again later.".into()))
    }
}

/// Download `d` to `dest` (through a `.partial` file), reporting progress 0–1 and checking the pin.
fn download(d: &Download, dest: &Path, what: &str, cancel: &AtomicBool, mut on_progress: impl FnMut(f64)) -> CoreResult<()> {
    let dir = dest.parent().ok_or_else(|| CoreError::Io("Bad download folder.".into()))?;
    std::fs::create_dir_all(dir).map_err(|e| CoreError::from_io(&e, &format!("create the folder for the {what}")))?;
    disk::ensure_space(dir, d.size + 16 * 1024 * 1024, &format!("download the {what}"))?;
    let partial = dir.join(format!("{}.partial", dest.file_name().unwrap_or_default().to_string_lossy()));
    let _ = std::fs::remove_file(&partial);
    let mut child = command(&system_tool("curl"))
        .args(["--location", "--fail", "--silent", "--show-error", "--retry", "2", "--output"])
        .arg(&partial)
        .arg(d.url)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| CoreError::Io(format!("Couldn't start the download ({e}).")))?;
    let status = loop {
        if cancel.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(&partial);
            return Err(CoreError::Cancelled);
        }
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) => {}
            Err(e) => return Err(CoreError::Io(e.to_string())),
        }
        let got = std::fs::metadata(&partial).map(|m| m.len()).unwrap_or(0);
        on_progress((got as f64 / d.size as f64).clamp(0.0, 0.99));
        thread::sleep(Duration::from_millis(200));
    };
    if !status.success() {
        let mut err = String::new();
        if let Some(mut s) = child.stderr.take() {
            let _ = s.read_to_string(&mut err);
        }
        let _ = std::fs::remove_file(&partial);
        let detail = err.lines().last().unwrap_or("").trim().trim_start_matches("curl: ").to_string();
        return Err(CoreError::Io(format!("Couldn't download the {what}. Check your internet connection and try again.{}", if detail.is_empty() { String::new() } else { format!(" ({detail})") })));
    }
    if let Err(e) = verify(&partial, d) {
        let _ = std::fs::remove_file(&partial);
        return Err(e);
    }
    std::fs::rename(&partial, dest).map_err(|e| {
        let _ = std::fs::remove_file(&partial);
        CoreError::from_io(&e, &format!("save the {what}"))
    })?;
    on_progress(1.0);
    Ok(())
}

/// Make sure the speech engine and its voice-activity model are ready (once). Where the engine is
/// bundled with the app, only the voice model is downloaded.
#[cfg(not(windows))]
pub fn install_engine(dir: &Path, cancel: &AtomicBool, mut on_progress: impl FnMut(f64)) -> CoreResult<()> {
    if !(engine_exe(dir).is_file() && vad_exe(dir).is_file()) {
        return Err(CoreError::NotFound("The speech engine that comes with Clipyard is missing. Reinstall Clipyard to use auto captions.".into()));
    }
    if !std::fs::metadata(vad_path(dir)).map(|m| m.len() == VAD_MODEL.size).unwrap_or(false) {
        download(&VAD_MODEL, &vad_path(dir), "voice detection model", cancel, &mut on_progress)?;
    }
    on_progress(1.0);
    Ok(())
}

/// Download and unpack the speech engine and its voice-activity model (once).
#[cfg(windows)]
pub fn install_engine(dir: &Path, cancel: &AtomicBool, mut on_progress: impl FnMut(f64)) -> CoreResult<()> {
    if engine_installed(dir) {
        on_progress(1.0);
        return Ok(());
    }
    if !std::fs::metadata(vad_path(dir)).map(|m| m.len() == VAD_MODEL.size).unwrap_or(false) {
        download(&VAD_MODEL, &vad_path(dir), "voice detection model", cancel, |p| on_progress(p * 0.05))?;
    }
    if engine_exe(dir).is_file() && vad_exe(dir).is_file() {
        on_progress(1.0);
        return Ok(());
    }
    let zip = dir.join("downloads").join("whisper-bin-x64.zip");
    download(&ENGINE, &zip, "speech engine", cancel, |p| on_progress(0.05 + p * 0.9))?;
    let tmp = dir.join(format!("{ENGINE_DIR}.partial"));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| CoreError::from_io(&e, "unpack the speech engine"))?;
    let out = command(&system_tool("tar")).arg("-xf").arg(&zip).arg("-C").arg(&tmp).output();
    let unpacked = out.map(|o| o.status.success()).unwrap_or(false)
        && tmp.join("Release").join(exe_name("whisper-cli")).is_file()
        && tmp.join("Release").join(exe_name("whisper-vad-speech-segments")).is_file();
    if !unpacked {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(CoreError::Io("Couldn't unpack the speech engine.".into()));
    }
    let final_dir = dir.join(ENGINE_DIR);
    let _ = std::fs::remove_dir_all(&final_dir);
    std::fs::rename(&tmp, &final_dir).map_err(|e| CoreError::from_io(&e, "install the speech engine"))?;
    let _ = std::fs::remove_file(&zip);
    on_progress(1.0);
    Ok(())
}

/// Download a speech model (once).
pub fn install_model(dir: &Path, id: &str, cancel: &AtomicBool, mut on_progress: impl FnMut(f64)) -> CoreResult<()> {
    let m = model(id)?;
    if model_installed(dir, m) {
        on_progress(1.0);
        return Ok(());
    }
    download(&m.download, &model_path(dir, m), "speech model", cancel, on_progress)
}

/// Delete a downloaded speech model to free its space.
pub fn remove_model(dir: &Path, id: &str) -> CoreResult<()> {
    let p = model_path(dir, model(id)?);
    match std::fs::remove_file(&p) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(CoreError::from_io(&e, "delete the speech model")),
    }
}

/// A recognised word, with its time in the transcribed audio.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Word {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    /// How sure the recogniser was (0–1, the least sure of the word's pieces).
    pub p: f32,
}

/// A stretch of speech the recogniser heard as one phrase.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    pub words: Vec<Word>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Transcript {
    pub language: String,
    pub segments: Vec<Segment>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscribeOptions {
    pub model: String,
    /// "auto" or a language code ("en", "es", …).
    pub language: String,
    /// Names and words to expect (spelling hints), passed to the recogniser as a prompt.
    #[serde(default)]
    pub hints: String,
}

/// "auto", or a short lowercase language code: anything else is refused before it reaches the
/// command line.
pub fn valid_language(lang: &str) -> bool {
    lang == "auto" || ((2..=3).contains(&lang.len()) && lang.chars().all(|c| c.is_ascii_lowercase()))
}

/// Spelling hints as a single line of plain text, at most 300 characters.
pub fn clean_hints(hints: &str) -> String {
    let one_line: String = hints.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    one_line.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(300).collect()
}

/// Turn whisper.cpp's full JSON output into words and phrases. Tokens that start with a space
/// begin a new word; the rest (word pieces, punctuation) join the word before them. Special
/// tokens (`[_BEG_]`, `[_TT_…]`, `<|…|>`) are dropped.
pub fn parse_whisper_json(text: &str) -> CoreResult<Transcript> {
    let v: serde_json::Value = serde_json::from_str(text).map_err(|e| CoreError::Media(format!("Couldn't read the speech recogniser's result ({e}).")))?;
    let language = v.pointer("/result/language").and_then(|l| l.as_str()).unwrap_or("").to_string();
    let ms = |x: Option<&serde_json::Value>| x.and_then(|n| n.as_f64()).map(|n| n.max(0.0).round() as u64).unwrap_or(0);
    let mut segments = Vec::new();
    for s in v.get("transcription").and_then(|t| t.as_array()).into_iter().flatten() {
        let mut words: Vec<Word> = Vec::new();
        for t in s.get("tokens").and_then(|t| t.as_array()).into_iter().flatten() {
            let raw = t.get("text").and_then(|x| x.as_str()).unwrap_or("");
            if raw.starts_with("[_") || raw.starts_with("<|") || raw.is_empty() {
                continue;
            }
            let (from, to) = (ms(t.pointer("/offsets/from")), ms(t.pointer("/offsets/to")));
            let p = t.get("p").and_then(|x| x.as_f64()).unwrap_or(1.0) as f32;
            let starts_word = raw.starts_with(' ') || words.is_empty();
            let piece = raw.trim();
            if piece.is_empty() {
                continue;
            }
            if starts_word {
                words.push(Word { start_ms: from, end_ms: to.max(from), text: piece.to_string(), p });
            } else if let Some(w) = words.last_mut() {
                w.text.push_str(piece);
                w.end_ms = w.end_ms.max(to);
                w.p = w.p.min(p);
            }
        }
        let text = s.get("text").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
        if words.is_empty() && text.is_empty() {
            continue;
        }
        segments.push(Segment { start_ms: ms(s.pointer("/offsets/from")), end_ms: ms(s.pointer("/offsets/to")), text, words });
    }
    Ok(Transcript { language, segments })
}

/// Loudness of a 16-bit mono WAV in 10 ms frames, as "is there sound here" flags. The threshold
/// sits well above the recording's own quiet floor, so steady background (game sound, hiss) under
/// a voice doesn't count as the voice starting.
fn voiced_frames(wav: &[u8]) -> Option<(Vec<bool>, u32)> {
    let (rate, data) = pcm16_mono(wav)?;
    let frame = (rate / 100) as usize;
    let db: Vec<f64> = data
        .chunks(frame * 2)
        .map(|c| {
            let n = (c.len() / 2).max(1) as f64;
            let sum: f64 = c.chunks_exact(2).map(|s| (i16::from_le_bytes([s[0], s[1]]) as f64 / 32768.0).powi(2)).sum();
            10.0 * (sum / n).max(1e-12).log10()
        })
        .collect();
    let mut sorted = db.clone();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let floor = sorted.get(sorted.len() * 15 / 100).copied().unwrap_or(-120.0);
    let threshold = (floor + 12.0).max(-55.0);
    Some((db.iter().map(|d| *d > threshold).collect(), 10))
}

/// Sample rate and sample bytes of a 16-bit mono PCM WAV.
fn pcm16_mono(wav: &[u8]) -> Option<(u32, &[u8])> {
    if wav.len() < 12 || &wav[0..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return None;
    }
    let (mut pos, mut rate, mut data) = (12usize, 0u32, None);
    while pos + 8 <= wav.len() {
        let id = &wav[pos..pos + 4];
        let len = u32::from_le_bytes(wav[pos + 4..pos + 8].try_into().ok()?) as usize;
        let body = pos + 8;
        if id == b"fmt " && body + 16 <= wav.len() {
            let channels = u16::from_le_bytes([wav[body + 2], wav[body + 3]]);
            let bits = u16::from_le_bytes([wav[body + 14], wav[body + 15]]);
            if channels != 1 || bits != 16 {
                return None;
            }
            rate = u32::from_le_bytes(wav[body + 4..body + 8].try_into().ok()?);
        } else if id == b"data" {
            data = Some(&wav[body..(body + len).min(wav.len())]);
            break;
        }
        pos = body + len + (len & 1);
    }
    let data = data?;
    (rate >= 100).then_some((rate, data))
}

fn wav16_bytes(rate: u32, samples: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(44 + samples.len());
    v.extend(b"RIFF");
    v.extend(((36 + samples.len()) as u32).to_le_bytes());
    v.extend(b"WAVEfmt ");
    v.extend(16u32.to_le_bytes());
    v.extend(1u16.to_le_bytes()); // PCM
    v.extend(1u16.to_le_bytes()); // mono
    v.extend(rate.to_le_bytes());
    v.extend((rate * 2).to_le_bytes());
    v.extend(2u16.to_le_bytes());
    v.extend(16u16.to_le_bytes());
    v.extend(b"data");
    v.extend((samples.len() as u32).to_le_bytes());
    v.extend(samples);
    v
}

/// The speech stretches `whisper-vad-speech-segments` prints (centiseconds), in milliseconds.
fn parse_vad_output(text: &str) -> Vec<(u64, u64)> {
    let num = |s: &str, key: &str| -> Option<f64> { s.split(key).nth(1)?.split(',').next()?.trim().parse::<f64>().ok() };
    text.lines()
        .filter(|l| l.trim_start().starts_with("Speech segment"))
        .filter_map(|l| {
            let (s, e) = (num(l, "start =")?, num(l, "end =")?);
            (s.is_finite() && e.is_finite() && e > s && s >= 0.0).then(|| ((s * 10.0).round() as u64, (e * 10.0).round() as u64))
        })
        .collect()
}

/// A stretch of the original sound placed in the speech-only audio.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Span {
    orig_ms: u64,
    joined_ms: u64,
    len_ms: u64,
}

const SPEECH_PAD_MS: u64 = 150;
const SPEECH_GAP_MS: u64 = 300;

/// Join the speech stretches (each widened by a little padding, merged where they touch) into
/// one speech-only WAV, with short silences between them so phrases stay apart. Returns the WAV
/// and where each stretch went, to map times back.
fn join_speech(rate: u32, samples: &[u8], speech: &[(u64, u64)]) -> (Vec<u8>, Vec<Span>) {
    let total_ms = (samples.len() as u64 / 2) * 1000 / rate as u64;
    let mut merged: Vec<(u64, u64)> = Vec::new();
    let mut sorted = speech.to_vec();
    sorted.sort();
    for (s, e) in sorted {
        let (s, e) = (s.saturating_sub(SPEECH_PAD_MS), (e + SPEECH_PAD_MS).min(total_ms));
        if e <= s {
            continue;
        }
        match merged.last_mut() {
            Some(last) if s <= last.1 + SPEECH_GAP_MS => last.1 = last.1.max(e),
            _ => merged.push((s, e)),
        }
    }
    let byte = |ms: u64| ((ms * rate as u64 / 1000) as usize * 2).min(samples.len());
    let gap = vec![0u8; byte(SPEECH_GAP_MS).min(rate as usize)];
    let mut out: Vec<u8> = Vec::new();
    let mut spans = Vec::new();
    for (i, (s, e)) in merged.iter().enumerate() {
        if i > 0 {
            out.extend(&gap);
        }
        let joined_ms = (out.len() as u64 / 2) * 1000 / rate as u64;
        out.extend(&samples[byte(*s)..byte(*e)]);
        spans.push(Span { orig_ms: *s, joined_ms, len_ms: e - s });
    }
    (wav16_bytes(rate, &out), spans)
}

/// A time in the speech-only audio, back on the original sound's clock. Times that fall in a
/// gap between stretches go to the next stretch's start (`end` false) or the last one's end.
fn map_back(t: u64, spans: &[Span], end: bool) -> u64 {
    for (i, s) in spans.iter().enumerate() {
        if t < s.joined_ms {
            return if end && i > 0 { spans[i - 1].orig_ms + spans[i - 1].len_ms } else { s.orig_ms };
        }
        if t <= s.joined_ms + s.len_ms {
            return s.orig_ms + (t - s.joined_ms);
        }
    }
    spans.last().map(|s| s.orig_ms + s.len_ms).unwrap_or(t)
}

fn map_transcript(t: &mut Transcript, spans: &[Span]) {
    for seg in &mut t.segments {
        for w in &mut seg.words {
            w.start_ms = map_back(w.start_ms, spans, false);
            w.end_ms = map_back(w.end_ms, spans, true).max(w.start_ms);
        }
        seg.start_ms = map_back(seg.start_ms, spans, false);
        seg.end_ms = map_back(seg.end_ms, spans, true).max(seg.start_ms);
        if let (Some(f), Some(l)) = (seg.words.first(), seg.words.last()) {
            seg.start_ms = seg.start_ms.min(f.start_ms);
            seg.end_ms = seg.end_ms.max(l.end_ms);
        }
    }
}

/// The recogniser sometimes starts the first word of a phrase at the start of the pause before
/// it. Where a word "starts" in silence, move its start to where the sound begins (never past
/// 80 ms before the word's end, and never when the sound can't be read).
fn tighten_word_starts(t: &mut Transcript, voiced: &[bool], frame_ms: u32) {
    let at = |ms: u64| voiced.get((ms / frame_ms as u64) as usize).copied();
    for w in t.segments.iter_mut().flat_map(|s| s.words.iter_mut()) {
        if at(w.start_ms) != Some(false) || w.end_ms <= w.start_ms + 80 {
            continue;
        }
        let limit = w.end_ms - 80;
        let mut ms = w.start_ms;
        while ms < limit && at(ms) == Some(false) {
            ms += frame_ms as u64;
        }
        if ms < limit {
            w.start_ms = ms;
        }
    }
    for s in &mut t.segments {
        if let Some(first) = s.words.first() {
            s.start_ms = s.start_ms.max(first.start_ms.min(s.end_ms));
        }
    }
}

/// The percentage in a `whisper-cli --print-progress` line.
fn progress_of(line: &str) -> Option<f64> {
    let rest = line.split("progress =").nth(1)?;
    rest.trim().trim_end_matches('%').trim().parse::<f64>().ok().map(|p| (p / 100.0).clamp(0.0, 1.0))
}

/// Recognise the speech in `audio` (any file FFmpeg reads). `work` is a scratch folder.
pub fn transcribe(tools: &FfmpegTools, dir: &Path, audio: &Path, work: &Path, opts: &TranscribeOptions, cancel: &AtomicBool, mut on_progress: impl FnMut(f64)) -> CoreResult<Transcript> {
    if !valid_language(&opts.language) {
        return Err(CoreError::Invalid("Unknown language.".into()));
    }
    let m = model(&opts.model)?;
    let exe = engine_exe(dir);
    if !engine_installed(dir) {
        return Err(CoreError::NotFound("The speech engine isn't installed yet.".into()));
    }
    if !model_installed(dir, m) {
        return Err(CoreError::NotFound(format!("The “{}” speech model isn't downloaded yet.", m.name)));
    }
    std::fs::create_dir_all(work).map_err(|e| CoreError::from_io(&e, "create a working folder"))?;
    // whisper.cpp reads 16 kHz mono 16-bit WAV.
    let wav = work.join("speech-16k.wav");
    let conv: Vec<OsString> = vec![
        "-i".into(), audio.as_os_str().to_owned(), "-vn".into(), "-ac".into(), "1".into(), "-ar".into(), "16000".into(),
        "-c:a".into(), "pcm_s16le".into(), "-f".into(), "wav".into(), wav.clone().into(),
    ];
    run_ffmpeg(tools, &conv, cancel, |_| {})?;
    on_progress(0.02);
    let threads = thread::available_parallelism().map(|n| n.get() / 2).unwrap_or(4).clamp(1, 8);

    // Find the speech, and recognise only that (joined with short gaps); word times are mapped
    // back onto the original sound afterwards.
    let vad = command(&vad_exe(dir))
        .current_dir(exe.parent().unwrap_or(dir))
        .arg("-f")
        .arg(&wav)
        .arg("-vm")
        .arg(vad_path(dir))
        .args(["-t", &threads.to_string(), "-np"])
        .stderr(Stdio::null())
        .output()
        .map_err(|e| CoreError::Io(format!("Couldn't start the speech engine ({e}).")))?;
    if cancel.load(Ordering::SeqCst) {
        return Err(CoreError::Cancelled);
    }
    if !vad.status.success() {
        return Err(CoreError::Media("Speech detection failed.".into()));
    }
    let speech = parse_vad_output(&String::from_utf8_lossy(&vad.stdout));
    if speech.is_empty() {
        on_progress(1.0);
        return Ok(Transcript { language: if opts.language == "auto" { String::new() } else { opts.language.clone() }, segments: Vec::new() });
    }
    let wav_bytes = std::fs::read(&wav).map_err(|e| CoreError::from_io(&e, "read the sound"))?;
    let (rate, samples) = pcm16_mono(&wav_bytes).ok_or_else(|| CoreError::Media("Couldn't read the sound.".into()))?;
    let (joined, spans) = join_speech(rate, samples, &speech);
    drop(wav_bytes);
    let speech_wav = work.join("speech-only.wav");
    std::fs::write(&speech_wav, &joined).map_err(|e| CoreError::from_io(&e, "write the speech audio"))?;
    on_progress(0.05);

    let out_base = work.join("transcript");
    let _ = std::fs::remove_file(out_base.with_extension("json"));
    let mut args: Vec<OsString> = vec![
        "-m".into(), model_path(dir, m).into(), "-f".into(), speech_wav.clone().into(), "-l".into(), opts.language.clone().into(),
        "-t".into(), threads.to_string().into(), "-bs".into(), "1".into(), "-bo".into(), "1".into(),
        "-oj".into(), "-ojf".into(), "-pp".into(), "-of".into(), out_base.clone().into(),
    ];
    let hints = clean_hints(&opts.hints);
    if !hints.is_empty() {
        args.extend(["--prompt".into(), hints.into()]);
    }
    let mut child = command(&exe)
        .current_dir(exe.parent().unwrap_or(dir))
        .args(&args)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| CoreError::Io(format!("Couldn't start the speech engine ({e}).")))?;
    let stderr = child.stderr.take().expect("piped stderr");
    let (tx, rx) = mpsc::channel::<f64>();
    let reader = thread::spawn(move || {
        let mut tail: Vec<String> = Vec::new();
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            if let Some(p) = progress_of(&line) {
                let _ = tx.send(p);
            } else {
                tail.push(line);
                if tail.len() > 20 {
                    tail.remove(0);
                }
            }
        }
        tail
    });
    let status = loop {
        if cancel.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(CoreError::Cancelled);
        }
        while let Ok(p) = rx.try_recv() {
            on_progress(0.05 + 0.94 * p);
        }
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) => thread::sleep(Duration::from_millis(150)),
            Err(e) => return Err(CoreError::Io(e.to_string())),
        }
    };
    let tail = reader.join().unwrap_or_default();
    let json = out_base.with_extension("json");
    if !status.success() || !json.is_file() {
        let why = tail.iter().rev().find(|l| l.to_lowercase().contains("error")).cloned().unwrap_or_default();
        return Err(CoreError::Media(format!("Speech recognition failed.{}", if why.is_empty() { String::new() } else { format!(" ({})", why.trim()) })));
    }
    let bytes = std::fs::read(&json).map_err(|e| CoreError::from_io(&e, "read the speech recogniser's result"))?;
    let mut t = parse_whisper_json(&String::from_utf8_lossy(&bytes))?;
    if let Some((voiced, frame_ms)) = voiced_frames(&joined) {
        tighten_word_starts(&mut t, &voiced, frame_ms);
    }
    map_transcript(&mut t, &spans);
    on_progress(1.0);
    Ok(t)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downloads_are_pinned() {
        for d in std::iter::once(&ENGINE).chain(MODELS.iter().map(|m| &m.download)) {
            assert!(d.url.starts_with("https://github.com/ggml-org/whisper.cpp/") || d.url.starts_with("https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c"), "{}", d.url);
            assert_eq!(d.sha256.len(), 64);
            assert!(d.sha256.chars().all(|c| c.is_ascii_hexdigit()) && d.size > 1_000_000);
        }
        assert!(model(DEFAULT_MODEL).is_ok() && model("nope").is_err());
        let ids: std::collections::HashSet<_> = MODELS.iter().map(|m| m.id).collect();
        assert_eq!(ids.len(), MODELS.len());
    }

    #[test]
    fn the_bundled_engine_is_found_beside_the_app_or_by_env() {
        let root = std::env::temp_dir().join(format!("clipyard-eng-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let exe = root.join("Clipyard.app").join("Contents").join("MacOS").join("clipyard");
        let res = root.join("Clipyard.app").join("Contents").join("Resources").join("whisper");
        let c = engine_search_dirs(None, Some(&exe));
        assert_eq!(c.len(), 2);
        assert!(c[0].ends_with(Path::new("MacOS").join("..").join("Resources").join("whisper")));
        assert!(c[1].ends_with(Path::new("MacOS").join("whisper")));
        // An explicit folder wins and is the only place looked at; empty counts as unset.
        assert_eq!(engine_search_dirs(Some("/opt/w".into()), Some(&exe)), vec![PathBuf::from("/opt/w")]);
        assert_eq!(engine_search_dirs(Some("".into()), Some(&exe)).len(), 2);
        assert!(engine_search_dirs(None, None).is_empty());
        assert_eq!(pick_engine_dir(&[]), None);
        // Nothing installed: the first candidate. Both programs present: that folder.
        assert_eq!(pick_engine_dir(&c), Some(c[0].clone()));
        let beside = root.join("Clipyard.app").join("Contents").join("MacOS").join("whisper");
        std::fs::create_dir_all(&beside).unwrap();
        std::fs::write(beside.join(exe_name("whisper-cli")), b"x").unwrap();
        assert_eq!(pick_engine_dir(&c), Some(c[0].clone()), "one program isn't an engine");
        std::fs::write(beside.join(exe_name("whisper-vad-speech-segments")), b"x").unwrap();
        assert_eq!(pick_engine_dir(&c), Some(c[1].clone()));
        std::fs::create_dir_all(&res).unwrap();
        std::fs::write(res.join(exe_name("whisper-cli")), b"x").unwrap();
        std::fs::write(res.join(exe_name("whisper-vad-speech-segments")), b"x").unwrap();
        assert_eq!(pick_engine_dir(&c), Some(c[0].clone()), "the bundle's folder comes first");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_engine_download_is_only_promised_where_there_is_one() {
        let s = status(&std::env::temp_dir().join("clipyard-no-such-speech-dir"));
        if cfg!(windows) {
            assert_eq!(s.engine_size_bytes, ENGINE.size + VAD_MODEL.size);
        } else {
            assert_eq!(engine_download_size(), 0);
            assert_eq!(s.engine_size_bytes, VAD_MODEL.size, "only the small voice model is fetched");
        }
    }

    #[test]
    fn a_file_must_match_its_pin() {
        let dir = std::env::temp_dir().join(format!("clipyard-pin-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("x.bin");
        std::fs::write(&f, b"hello").unwrap();
        let good = Download { url: "", size: 5, sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" };
        assert!(verify(&f, &good).is_ok());
        assert!(verify(&f, &Download { size: 6, ..good }).is_err(), "wrong size");
        assert!(verify(&f, &Download { sha256: "00", ..good }).is_err(), "wrong hash");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn downloads_go_through_a_partial_file_and_are_checked() {
        let dir = std::env::temp_dir().join(format!("clipyard-dl-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("source.bin");
        std::fs::write(&src, b"hello").unwrap();
        let url: &'static str = Box::leak(format!("file:///{}", src.to_string_lossy().replace('\\', "/")).into_boxed_str());
        let hello = Download { url, size: 5, sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" };
        let dest = dir.join("out").join("x.bin");
        let mut seen = Vec::new();
        download(&hello, &dest, "test file", &AtomicBool::new(false), |p| seen.push(p)).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"hello");
        assert_eq!(seen.last(), Some(&1.0));
        assert!(!dir.join("out").join("x.bin.partial").exists());
        // A file that doesn't match its pin is thrown away.
        let wrong = Download { sha256: "0000000000000000000000000000000000000000000000000000000000000000", ..hello };
        let dest2 = dir.join("out").join("y.bin");
        assert!(download(&wrong, &dest2, "test file", &AtomicBool::new(false), |_| {}).is_err());
        assert!(!dest2.exists() && !dir.join("out").join("y.bin.partial").exists());
        // Cancelling stops it and leaves nothing behind.
        let r = download(&hello, &dir.join("out").join("z.bin"), "test file", &AtomicBool::new(true), |_| {});
        assert!(matches!(r, Err(CoreError::Cancelled)));
        assert!(!dir.join("out").join("z.bin").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn options_are_checked_before_the_command_line() {
        assert!(valid_language("auto") && valid_language("en") && valid_language("haw"));
        for bad in ["", "EN", "e", "english", "en;rm", "-l", "zh-CN"] {
            assert!(!valid_language(bad), "{bad}");
        }
        assert_eq!(clean_hints("  Shappy,\nKVK\t  Rise of Kingdoms "), "Shappy, KVK Rise of Kingdoms");
        assert_eq!(clean_hints(&"x".repeat(500)).len(), 300);
        assert_eq!(progress_of("whisper_print_progress_callback: progress =  45%"), Some(0.45));
        assert_eq!(progress_of("whisper_init_from_file: loading model"), None);
    }

    #[test]
    fn whisper_tokens_become_words() {
        let json = r#"{
          "result": {"language": "en"},
          "transcription": [
            {"offsets": {"from": 0, "to": 4400}, "text": " What is up, Shappie Gaming.",
             "tokens": [
               {"text": "[_BEG_]", "offsets": {"from": 0, "to": 0}, "p": 0.4},
               {"text": " What", "offsets": {"from": 30, "to": 290}, "p": 0.51},
               {"text": " is", "offsets": {"from": 340, "to": 530}, "p": 0.99},
               {"text": " up", "offsets": {"from": 540, "to": 720}, "p": 0.99},
               {"text": ",", "offsets": {"from": 720, "to": 730}, "p": 0.9},
               {"text": " Sh", "offsets": {"from": 900, "to": 980}, "p": 0.5},
               {"text": "app", "offsets": {"from": 980, "to": 1100}, "p": 0.8},
               {"text": "ie", "offsets": {"from": 1100, "to": 1200}, "p": 0.7},
               {"text": " Gaming", "offsets": {"from": 1250, "to": 1600}, "p": 0.95},
               {"text": ".", "offsets": {"from": 1600, "to": 1610}, "p": 0.9},
               {"text": "[_TT_220]", "offsets": {"from": 4400, "to": 4400}, "p": 0.3}
             ]},
            {"offsets": {"from": 4400, "to": 4400}, "text": "", "tokens": []}
          ]
        }"#;
        let t = parse_whisper_json(json).unwrap();
        assert_eq!(t.language, "en");
        assert_eq!(t.segments.len(), 1, "empty segments are dropped");
        let w: Vec<(&str, u64, u64)> = t.segments[0].words.iter().map(|w| (w.text.as_str(), w.start_ms, w.end_ms)).collect();
        assert_eq!(w, vec![("What", 30, 290), ("is", 340, 530), ("up,", 540, 730), ("Shappie", 900, 1200), ("Gaming.", 1250, 1610)]);
        assert_eq!(t.segments[0].words[3].p, 0.5, "a word is as sure as its least sure piece");
        assert_eq!(t.segments[0].text, "What is up, Shappie Gaming.");
        assert!(parse_whisper_json("not json").is_err());
    }

    fn wav16(samples: &[i16]) -> Vec<u8> {
        let data: Vec<u8> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();
        let mut v = Vec::new();
        v.extend(b"RIFF");
        v.extend(((36 + data.len()) as u32).to_le_bytes());
        v.extend(b"WAVEfmt ");
        v.extend(16u32.to_le_bytes());
        v.extend(1u16.to_le_bytes()); // PCM
        v.extend(1u16.to_le_bytes()); // mono
        v.extend(16000u32.to_le_bytes());
        v.extend(32000u32.to_le_bytes());
        v.extend(2u16.to_le_bytes());
        v.extend(16u16.to_le_bytes());
        v.extend(b"LIST");
        v.extend(4u32.to_le_bytes());
        v.extend(b"INFO");
        v.extend(b"data");
        v.extend((data.len() as u32).to_le_bytes());
        v.extend(data);
        v
    }

    #[test]
    fn speech_is_joined_and_word_times_map_back() {
        let out = "\nDetected 2 speech segments:\nSpeech segment 0: start = 109.00, end = 259.00\nSpeech segment 1: start = 333.00, end = 576.00\n";
        assert_eq!(parse_vad_output(out), vec![(1090, 2590), (3330, 5760)]);
        assert!(parse_vad_output("Detected 0 speech segments:").is_empty());
        // 8 s of 16 kHz sound; speech at 1.09–2.59 s and 3.33–5.76 s.
        let samples = vec![0u8; 16000 * 2 * 8];
        let (wav, spans) = join_speech(16000, &samples, &[(3330, 5760), (1090, 2590)]);
        // Padded by 150 ms each side; a 300 ms gap between.
        assert_eq!(spans, vec![Span { orig_ms: 940, joined_ms: 0, len_ms: 1800 }, Span { orig_ms: 3180, joined_ms: 2100, len_ms: 2730 }]);
        let (_, data) = pcm16_mono(&wav).unwrap();
        assert_eq!(data.len() as u64, (1800 + 300 + 2730) * 32);
        assert_eq!(map_back(0, &spans, false), 940);
        assert_eq!(map_back(180, &spans, false), 1120, "inside the first stretch");
        assert_eq!(map_back(2250, &spans, false), 3330, "inside the second stretch");
        assert_eq!(map_back(1950, &spans, false), 3180, "a start in the gap goes to the next stretch");
        assert_eq!(map_back(1950, &spans, true), 2740, "an end in the gap stays with the stretch before");
        assert_eq!(map_back(99_999, &spans, true), 5910);
        // Stretches closer than the gap merge into one.
        let (_, merged) = join_speech(16000, &samples, &[(1000, 2000), (2200, 3000)]);
        assert_eq!(merged, vec![Span { orig_ms: 850, joined_ms: 0, len_ms: 2300 }]);
    }

    #[test]
    fn a_word_that_starts_in_silence_starts_with_the_sound() {
        // 1 s of quiet hiss, then 1 s of tone.
        let samples: Vec<i16> = (0..32000).map(|i| if i < 16000 { ((i % 7) as i16 - 3) * 3 } else { (((i as f64) * 0.2).sin() * 8000.0) as i16 }).collect();
        let (voiced, frame) = voiced_frames(&wav16(&samples)).expect("reads the WAV, past a LIST chunk");
        assert_eq!(frame, 10);
        assert_eq!(voiced.len(), 200);
        assert!(!voiced[50] && voiced[150]);
        let mut t = Transcript {
            language: "en".into(),
            segments: vec![Segment {
                start_ms: 0,
                end_ms: 1900,
                text: "Welcome back".into(),
                words: vec![
                    Word { start_ms: 0, end_ms: 1400, text: "Welcome".into(), p: 0.9 },
                    Word { start_ms: 1450, end_ms: 1900, text: "back".into(), p: 0.9 },
                ],
            }],
        };
        tighten_word_starts(&mut t, &voiced, frame);
        assert_eq!(t.segments[0].words[0].start_ms, 1000, "moved to where the sound starts");
        assert_eq!(t.segments[0].words[1].start_ms, 1450, "a word already in sound stays");
        assert_eq!(t.segments[0].start_ms, 1000);
        // A word wholly inside silence keeps its time (nothing better to go on).
        let mut quiet = Transcript { language: "en".into(), segments: vec![Segment { start_ms: 0, end_ms: 500, text: "hm".into(), words: vec![Word { start_ms: 100, end_ms: 500, text: "hm".into(), p: 0.5 }] }] };
        tighten_word_starts(&mut quiet, &voiced, frame);
        assert_eq!(quiet.segments[0].words[0].start_ms, 100);
        assert!(voiced_frames(b"not a wav").is_none());
    }
}
