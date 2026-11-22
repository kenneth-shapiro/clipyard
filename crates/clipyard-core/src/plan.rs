//! Render plan received from the UI (mirrors `src/model/renderPlan.ts`). Validated again here:
//! the orchestrator never trusts the webview's input blindly.

use crate::error::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};

pub const PLAN_VERSION: u32 = 2;
pub const SUPPORTED_FPS: [u32; 4] = [24, 25, 30, 60];
pub const MAX_INPUTS: usize = 400;
pub const MAX_DURATION_SEC: u64 = 3 * 60 * 60;
/// +12 dB (10^(12/20) ≈ 3.981), with a hair of slack for float round-trips.
pub const MAX_GAIN: f64 = 3.9811;
pub const MIN_RATE: f64 = 0.1;
pub const MAX_RATE: f64 = 10.0;
pub const TRANSITION_KINDS: [&str; 6] = ["crossfade", "dipBlack", "dipWhite", "slide", "push", "wipe"];
pub const DIRECTIONS: [&str; 4] = ["left", "right", "up", "down"];

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct Rect {
    pub x: i64,
    pub y: i64,
    pub w: i64,
    pub h: i64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct Size {
    pub w: i64,
    pub h: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Transition {
    pub kind: String,
    pub direction: String,
    pub duration_ticks: u64,
}

impl Transition {
    pub fn is_dip(&self) -> bool {
        self.kind == "dipBlack" || self.kind == "dipWhite"
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoLayer {
    /// "video" | "image" | "solid"
    pub kind: String,
    /// Media file; empty for solid layers.
    pub path: String,
    #[serde(default)]
    pub color: Option<String>,
    pub start_ticks: u64,
    pub end_ticks: u64,
    /// Media time (seconds) at the layer start.
    pub src_start_sec: f64,
    /// Media seconds per timeline second; 0 = freeze frame.
    pub rate: f64,
    pub crop: Rect,
    pub size: Size,
    /// Box the (rotated) picture occupies on the canvas.
    pub rect: Rect,
    /// Degrees clockwise.
    pub rotation: f64,
    pub flip_h: bool,
    pub flip_v: bool,
    pub opacity: f64,
    pub fade_in_ticks: u64,
    pub fade_out_ticks: u64,
    #[serde(default)]
    pub trans_in: Option<Transition>,
    #[serde(default)]
    pub trans_out: Option<Transition>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioLayer {
    pub path: String,
    pub start_ticks: u64,
    pub end_ticks: u64,
    pub src_start_sec: f64,
    pub rate: f64,
    pub keep_pitch: bool,
    pub volume: f64,
    pub fade_in_ticks: u64,
    pub fade_out_ticks: u64,
    /// 0 = off, 1–3 = light/medium/strong.
    pub denoise: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Overlay {
    pub id: String,
    pub start_ticks: u64,
    pub end_ticks: u64,
    pub x: i64,
    pub y: i64,
    pub w: i64,
    pub h: i64,
    #[serde(default)]
    pub png_base64: Option<String>,
    #[serde(default)]
    pub png_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Output {
    pub path: String,
    pub crf: u32,
    pub preset: String,
    pub audio_bitrate_k: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderPlan {
    pub version: u32,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub duration_ticks: u64,
    pub background: String,
    pub video: Vec<VideoLayer>,
    pub audio: Vec<AudioLayer>,
    pub overlays: Vec<Overlay>,
    pub output: Output,
}

fn bad(msg: impl Into<String>) -> CoreError {
    CoreError::Invalid(format!("The render plan is invalid: {}", msg.into()))
}

pub fn is_hex_color(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit())
}

fn even_size(w: i64, h: i64) -> bool {
    w >= 2 && h >= 2 && w % 2 == 0 && h % 2 == 0 && w <= 16384 && h <= 16384
}

fn valid_transition(t: &Transition, frames: u64) -> bool {
    TRANSITION_KINDS.contains(&t.kind.as_str())
        && DIRECTIONS.contains(&t.direction.as_str())
        && t.duration_ticks >= 1
        && t.duration_ticks <= frames
        && (!t.is_dip() || t.duration_ticks >= 2)
}

impl RenderPlan {
    pub fn validate(&self) -> CoreResult<()> {
        if self.version != PLAN_VERSION {
            return Err(bad(format!("unsupported version {}", self.version)));
        }
        if !(16..=7680).contains(&self.width) || !(16..=7680).contains(&self.height) || self.width % 2 != 0 || self.height % 2 != 0 {
            return Err(bad("canvas size must be even and between 16 and 7680 pixels"));
        }
        if !SUPPORTED_FPS.contains(&self.fps) {
            return Err(bad(format!("unsupported frame rate {}", self.fps)));
        }
        if self.duration_ticks == 0 {
            return Err(CoreError::Invalid("The timeline is empty — nothing to export.".into()));
        }
        if self.duration_ticks > MAX_DURATION_SEC * self.fps as u64 {
            return Err(CoreError::Invalid("Exports are limited to 3 hours.".into()));
        }
        if !is_hex_color(&self.background) {
            return Err(bad("background colour"));
        }
        let inputs = self.video.iter().filter(|l| l.kind != "solid").count() + self.audio.len() + self.overlays.len();
        if inputs > MAX_INPUTS {
            return Err(CoreError::Invalid(format!(
                "This timeline has {inputs} layers; exports support up to {MAX_INPUTS}. Combine or remove some clips or captions."
            )));
        }
        let dur = self.duration_ticks;
        let span_ok = |s: u64, e: u64| e > s && e <= dur;
        for (i, l) in self.video.iter().enumerate() {
            if !["video", "image", "solid"].contains(&l.kind.as_str()) {
                return Err(bad(format!("video layer {i} has unknown kind")));
            }
            if !span_ok(l.start_ticks, l.end_ticks) {
                return Err(bad(format!("video layer {i} timing")));
            }
            let frames = l.end_ticks - l.start_ticks;
            if l.kind == "solid" {
                if !l.color.as_deref().map(is_hex_color).unwrap_or(false) {
                    return Err(bad(format!("video layer {i} colour")));
                }
                match &l.trans_in {
                    Some(t) if t.is_dip() && t.duration_ticks == frames && frames >= 2 => {}
                    _ => return Err(bad(format!("video layer {i} is a solid without its dip"))),
                }
                continue;
            }
            if l.path.trim().is_empty() {
                return Err(bad(format!("video layer {i} has no media")));
            }
            if !l.src_start_sec.is_finite() || l.src_start_sec < 0.0 {
                return Err(bad(format!("video layer {i} source time")));
            }
            let rate_ok = l.rate.is_finite() && (l.rate == 0.0 && l.kind == "video" || (MIN_RATE - 1e-9..=MAX_RATE + 1e-9).contains(&l.rate));
            if !rate_ok {
                return Err(bad(format!("video layer {i} speed")));
            }
            let c = l.crop;
            if c.x < 0 || c.y < 0 || !even_size(c.w, c.h) {
                return Err(bad(format!("video layer {i} crop")));
            }
            let r = l.rect;
            if !even_size(l.size.w, l.size.h) || !even_size(r.w, r.h) || r.x.abs() > 32768 || r.y.abs() > 32768 || r.x % 2 != 0 || r.y % 2 != 0 {
                return Err(bad(format!("video layer {i} placement")));
            }
            if !l.rotation.is_finite() || l.rotation.abs() > 360.0 {
                return Err(bad(format!("video layer {i} rotation")));
            }
            if !(0.0..=1.0).contains(&l.opacity) {
                return Err(bad(format!("video layer {i} opacity")));
            }
            if l.fade_in_ticks + l.fade_out_ticks > frames {
                return Err(bad(format!("video layer {i} fades are longer than the clip")));
            }
            for t in [&l.trans_in, &l.trans_out].into_iter().flatten() {
                if !valid_transition(t, frames) || t.duration_ticks >= frames {
                    return Err(bad(format!("video layer {i} transition")));
                }
            }
        }
        for (i, l) in self.audio.iter().enumerate() {
            if l.path.trim().is_empty() || !span_ok(l.start_ticks, l.end_ticks) {
                return Err(bad(format!("audio layer {i} timing or path")));
            }
            if !l.src_start_sec.is_finite() || l.src_start_sec < 0.0 {
                return Err(bad(format!("audio layer {i} source time")));
            }
            if !l.rate.is_finite() || !(MIN_RATE - 1e-9..=MAX_RATE + 1e-9).contains(&l.rate) {
                return Err(bad(format!("audio layer {i} speed")));
            }
            if !(0.0..=MAX_GAIN).contains(&l.volume) || !l.volume.is_finite() {
                return Err(bad(format!("audio layer {i} volume")));
            }
            if l.denoise > 3 {
                return Err(bad(format!("audio layer {i} noise reduction")));
            }
            if l.fade_in_ticks + l.fade_out_ticks > l.end_ticks - l.start_ticks {
                return Err(bad(format!("audio layer {i} fades are longer than the clip")));
            }
        }
        for (i, o) in self.overlays.iter().enumerate() {
            if !span_ok(o.start_ticks, o.end_ticks) || o.w < 1 || o.h < 1 || o.w > 8192 || o.h > 8192 {
                return Err(bad(format!("overlay {i} timing or size")));
            }
            if o.png_base64.is_none() && o.png_path.is_none() {
                return Err(bad(format!("overlay {i} has no image")));
            }
        }
        let out = self.output.path.to_lowercase();
        if !out.ends_with(".mp4") {
            return Err(CoreError::Invalid("Clipyard exports MP4 files. Use a file name ending in .mp4.".into()));
        }
        if self.output.crf > 51 || !["veryfast", "faster", "medium"].contains(&self.output.preset.as_str()) || !(64..=320).contains(&self.output.audio_bitrate_k) {
            return Err(bad("output quality settings"));
        }
        Ok(())
    }
}
