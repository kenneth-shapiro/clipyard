//! Render plan received from the UI (mirrors `src/model/renderPlan.ts`). Validated again here:
//! the orchestrator never trusts the webview's input blindly.

use crate::error::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};

pub const PLAN_VERSION: u32 = 1;
pub const SUPPORTED_FPS: [u32; 4] = [24, 25, 30, 60];
pub const MAX_INPUTS: usize = 400;
pub const MAX_DURATION_SEC: u64 = 3 * 60 * 60;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct Rect {
    pub x: i64,
    pub y: i64,
    pub w: i64,
    pub h: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoLayer {
    pub kind: String,
    pub path: String,
    pub start_ticks: u64,
    pub end_ticks: u64,
    pub in_ticks: u64,
    pub crop: Rect,
    pub rect: Rect,
    pub fade_in_ticks: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioLayer {
    pub path: String,
    pub start_ticks: u64,
    pub end_ticks: u64,
    pub in_ticks: u64,
    pub volume: f64,
    pub fade_in_ticks: u64,
    pub fade_out_ticks: u64,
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
        let inputs = self.video.len() + self.audio.len() + self.overlays.len();
        if inputs > MAX_INPUTS {
            return Err(CoreError::Invalid(format!(
                "This timeline has {inputs} layers; exports support up to {MAX_INPUTS}. Combine or remove some clips or captions."
            )));
        }
        let dur = self.duration_ticks;
        let span_ok = |s: u64, e: u64| e > s && e <= dur;
        for (i, l) in self.video.iter().enumerate() {
            if l.kind != "video" && l.kind != "image" {
                return Err(bad(format!("video layer {i} has unknown kind")));
            }
            if l.path.trim().is_empty() || !span_ok(l.start_ticks, l.end_ticks) {
                return Err(bad(format!("video layer {i} timing or path")));
            }
            if l.fade_in_ticks >= l.end_ticks - l.start_ticks && l.fade_in_ticks > 0 {
                return Err(bad(format!("video layer {i} crossfade is longer than the clip")));
            }
            let c = l.crop;
            if c.x < 0 || c.y < 0 || c.w < 2 || c.h < 2 || c.w % 2 != 0 || c.h % 2 != 0 || c.w > 16384 || c.h > 16384 {
                return Err(bad(format!("video layer {i} crop")));
            }
            let r = l.rect;
            if r.w < 2 || r.h < 2 || r.w % 2 != 0 || r.h % 2 != 0 || r.w > 16384 || r.h > 16384 || r.x.abs() > 32768 || r.y.abs() > 32768 {
                return Err(bad(format!("video layer {i} placement")));
            }
        }
        for (i, l) in self.audio.iter().enumerate() {
            if l.path.trim().is_empty() || !span_ok(l.start_ticks, l.end_ticks) {
                return Err(bad(format!("audio layer {i} timing or path")));
            }
            if !(0.0..=1.0).contains(&l.volume) || !l.volume.is_finite() {
                return Err(bad(format!("audio layer {i} volume")));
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
