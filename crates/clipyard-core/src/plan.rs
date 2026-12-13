//! Render plan received from the UI (mirrors `src/model/renderPlan.ts`). Validated again here:
//! the orchestrator never trusts the webview's input blindly.

use crate::error::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};

pub const PLAN_VERSION: u32 = 3;
/// Project (timeline) frame rates.
pub const SUPPORTED_FPS: [u32; 4] = [24, 25, 30, 60];
/// Frame rates a file can be exported at (frames are dropped or repeated from the project rate).
pub const OUTPUT_FPS: [u32; 5] = [24, 25, 30, 50, 60];
/// Frame rates a GIF can be made at.
pub const GIF_FPS: [u32; 3] = [10, 15, 20];
pub const MAX_INPUTS: usize = 400;
pub const MAX_DURATION_SEC: u64 = 3 * 60 * 60;
/// +12 dB (10^(12/20) ≈ 3.981), with a hair of slack for float round-trips.
pub const MAX_GAIN: f64 = 3.9811;
pub const MIN_RATE: f64 = 0.1;
pub const MAX_RATE: f64 = 10.0;
pub const TRANSITION_KINDS: [&str; 6] = ["crossfade", "dipBlack", "dipWhite", "slide", "push", "wipe"];
pub const DIRECTIONS: [&str; 4] = ["left", "right", "up", "down"];
pub const MAX_KEYFRAMES: usize = 60;
pub const MAX_KEYFRAME_OFFSET: i64 = 10_000_000;
pub const VIDEO_ENCODERS: [&str; 11] = ["libx264", "libx265", "h264_nvenc", "hevc_nvenc", "h264_amf", "hevc_amf", "h264_qsv", "hevc_qsv", "h264_videotoolbox", "hevc_videotoolbox", "mpeg4"];
pub const FORMATS: [&str; 5] = ["mp4", "mp3", "wav", "m4a", "gif"];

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

/// One keyframe: value `v` at clip frame `t`, with the curve `ease` ("linear" | "smooth") to the next.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Keyframe {
    pub t: i64,
    pub v: f64,
    pub ease: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MotionBase {
    pub x: f64,
    pub y: f64,
    pub scale: f64,
    pub rotation: f64,
    pub opacity: f64,
}

/// Keyframed animation of a layer (mirrors `LayerMotion` in `composition.ts`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Motion {
    pub base: MotionBase,
    #[serde(default)]
    pub x: Option<Vec<Keyframe>>,
    #[serde(default)]
    pub y: Option<Vec<Keyframe>>,
    #[serde(default)]
    pub scale: Option<Vec<Keyframe>>,
    #[serde(default)]
    pub rotation: Option<Vec<Keyframe>>,
    #[serde(default)]
    pub opacity: Option<Vec<Keyframe>>,
    pub s_max: f64,
    pub max_size: Size,
    pub max_box: Size,
}

impl Motion {
    /// Position, scale or rotation animates (opacity alone keeps the placement static).
    pub fn geometry_animated(&self) -> bool {
        self.x.is_some() || self.y.is_some() || self.scale.is_some() || self.rotation.is_some()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ChromaKey {
    /// Key colour `#rrggbb` (compared in BT.601 YUV).
    pub color: String,
    pub similarity: f64,
    pub blend: f64,
    /// "green" | "blue" spill removal, or none.
    #[serde(default)]
    pub spill: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Lut {
    pub path: String,
    pub intensity: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Curve {
    pub gain: f64,
    pub contrast: f64,
    pub highlights: f64,
    pub shadows: f64,
    #[serde(default)]
    pub whites: f64,
    #[serde(default)]
    pub blacks: f64,
    #[serde(default)]
    pub brilliance: f64,
    #[serde(default)]
    pub fade: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Image {
    #[serde(default)]
    pub png_base64: Option<String>,
    #[serde(default)]
    pub png_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Effects {
    #[serde(default)]
    pub key: Option<ChromaKey>,
    #[serde(default)]
    pub lut: Option<Lut>,
    #[serde(default)]
    pub gains: Option<[f64; 3]>,
    #[serde(default)]
    pub saturation: Option<f64>,
    #[serde(default)]
    pub curve: Option<Curve>,
    /// Signed vignette lens angle (radians): + darkens the edges, − lightens them, 0 = off.
    #[serde(default)]
    pub vignette: f64,
    /// `unsharp` luma amounts for sharpen (5×5) and clarity (13×13); 0 = off.
    #[serde(default)]
    pub sharpen: f64,
    #[serde(default)]
    pub clarity: f64,
    #[serde(default)]
    pub mask: Option<Image>,
}

impl Effects {
    /// Steps that work on RGB pixels.
    pub fn has_rgb(&self) -> bool {
        self.key.as_ref().map(|k| k.spill.is_some()).unwrap_or(false)
            || self.lut.is_some()
            || self.gains.is_some()
            || self.saturation.is_some()
            || self.curve.is_some()
            || self.vignette != 0.0
    }
}

/// An adjustment layer: colour steps applied to the finished video picture over a time range.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdjustLayer {
    pub start_ticks: u64,
    pub end_ticks: u64,
    pub effects: Effects,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BlurFill {
    pub small: Size,
    pub sigma: f64,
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
    /// Frames at the layer start that repeat its first frame: a transition reaching past the start of
    /// the footage. (Repeats at the end need nothing: the graph clones the last frame once it ends.)
    #[serde(default)]
    pub hold_in_ticks: u64,
    pub crop: Rect,
    /// Size the cropped source is scaled to (the largest size reached when scale animates).
    pub size: Size,
    /// Box the (rotated) picture occupies on the canvas (at the first frame when animated).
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
    #[serde(default)]
    pub motion: Option<Motion>,
    #[serde(default)]
    pub effects: Option<Effects>,
    #[serde(default)]
    pub blur_fill: Option<BlurFill>,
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
    #[serde(default)]
    pub volume_keys: Option<Vec<Keyframe>>,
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
    /// The PNG is a sheet of states (word highlight, typewriter) switched at exact frames.
    #[serde(default)]
    pub sprite: Option<Sprite>,
    /// In / Out / Loop movement.
    #[serde(default)]
    pub motion: Option<OverlayMotion>,
}

/// A sheet of equally sized cells, left to right then top to bottom.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Sprite {
    pub cols: u32,
    pub cell_w: u32,
    pub cell_h: u32,
    /// `(frame, cell)`: from that frame of the overlay (0 first) the cell is shown.
    pub runs: Vec<(u64, u32)>,
}

/// Text movement: keyframes (frames from `origin_ticks`) of offsets in pixels, scale, degrees and opacity.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OverlayMotion {
    #[serde(default)]
    pub x: Option<Vec<Keyframe>>,
    #[serde(default)]
    pub y: Option<Vec<Keyframe>>,
    #[serde(default)]
    pub scale: Option<Vec<Keyframe>>,
    #[serde(default)]
    pub rotation: Option<Vec<Keyframe>>,
    #[serde(default)]
    pub opacity: Option<Vec<Keyframe>>,
    /// The cells are drawn at this scale (the largest the animation reaches).
    pub s_max: f64,
    pub origin_ticks: u64,
}

/// Keyframes per property for text movement (loops repeat their points).
pub const MAX_TEXT_KEYFRAMES: usize = 600;
/// Cells on one text sheet.
pub const MAX_SPRITE_CELLS: usize = 4096;

fn valid_text_track(list: &[Keyframe], lo: f64, hi: f64) -> bool {
    !list.is_empty()
        && list.len() <= MAX_TEXT_KEYFRAMES
        && list.iter().enumerate().all(|(i, k)| k.t.abs() <= MAX_KEYFRAME_OFFSET && finite_in(k.v, lo, hi) && (k.ease == "linear" || k.ease == "smooth") && (i == 0 || k.t > list[i - 1].t))
}

fn valid_overlay_motion(m: &OverlayMotion) -> bool {
    let track = |t: &Option<Vec<Keyframe>>, lo: f64, hi: f64| t.as_ref().map(|l| valid_text_track(l, lo, hi)).unwrap_or(true);
    track(&m.x, -100_000.0, 100_000.0)
        && track(&m.y, -100_000.0, 100_000.0)
        && track(&m.scale, 0.01, 10.0)
        && track(&m.rotation, -36_000.0, 36_000.0)
        && track(&m.opacity, 0.0, 1.0)
        && finite_in(m.s_max, 1.0, 10.0)
        && m.scale.as_ref().map(|l| l.iter().all(|k| k.v <= m.s_max + 1e-9)).unwrap_or(true)
        && (m.x.is_some() || m.y.is_some() || m.scale.is_some() || m.rotation.is_some() || m.opacity.is_some())
}

fn valid_sprite(sp: &Sprite, frames: u64) -> bool {
    let cells = sp.runs.iter().map(|r| r.1 as usize + 1).max().unwrap_or(0);
    sp.cols >= 1
        && (1..=16_384).contains(&sp.cell_w)
        && (1..=16_384).contains(&sp.cell_h)
        && cells <= MAX_SPRITE_CELLS
        && (sp.cols as u64 * sp.cell_w as u64) <= 16_384
        && ((cells as u64).div_ceil(sp.cols as u64) * sp.cell_h as u64) <= 16_384
        && !sp.runs.is_empty()
        && sp.runs[0].0 == 0
        && sp.runs.windows(2).all(|w| w[1].0 > w[0].0)
        && sp.runs.last().map(|r| r.0 < frames).unwrap_or(false)
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TickRange {
    pub start_ticks: u64,
    pub end_ticks: u64,
}

fn default_format() -> String {
    "mp4".into()
}
fn default_encoder() -> String {
    "libx264".into()
}
fn default_quality() -> String {
    "standard".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Output {
    pub path: String,
    /// "mp4" | "mp3" | "wav" | "m4a"
    #[serde(default = "default_format")]
    pub format: String,
    #[serde(default = "default_encoder")]
    pub encoder: String,
    /// "high" | "standard" | "draft"
    #[serde(default = "default_quality")]
    pub quality: String,
    /// Target video bitrate (Mbit/s); none = encode at the quality preset.
    #[serde(default)]
    pub bitrate_mbps: Option<f64>,
    /// Output frame rate; 0 = the project rate.
    #[serde(default)]
    pub fps: u32,
    pub crf: u32,
    pub preset: String,
    pub audio_bitrate_k: u32,
    #[serde(default)]
    pub range: Option<TickRange>,
}

impl Output {
    pub fn audio_only(&self) -> bool {
        self.format == "mp3" || self.format == "wav" || self.format == "m4a"
    }
    pub fn is_gif(&self) -> bool {
        self.format == "gif"
    }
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
    #[serde(default)]
    pub adjust: Vec<AdjustLayer>,
    pub overlays: Vec<Overlay>,
    pub output: Output,
}

impl RenderPlan {
    /// Frame rate of the exported file.
    pub fn out_fps(&self) -> u32 {
        if self.output.fps == 0 {
            self.fps
        } else {
            self.output.fps
        }
    }
    /// Exported part of the timeline (project frames, end exclusive).
    pub fn span(&self) -> (u64, u64) {
        self.output.range.map(|r| (r.start_ticks, r.end_ticks)).unwrap_or((0, self.duration_ticks))
    }
    /// Frames the exported file will have.
    pub fn out_frames(&self) -> u64 {
        let (s, e) = self.span();
        let len = e - s;
        let out = self.out_fps();
        if out == self.fps {
            len
        } else {
            ((len * out as u64) as f64 / self.fps as f64).round().max(1.0) as u64
        }
    }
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

fn finite_in(v: f64, lo: f64, hi: f64) -> bool {
    v.is_finite() && v >= lo && v <= hi
}

/// Keyframes: at most MAX_KEYFRAMES, strictly increasing times, values within `lo..=hi`.
pub fn valid_keyframes(list: &[Keyframe], lo: f64, hi: f64) -> bool {
    !list.is_empty()
        && list.len() <= MAX_KEYFRAMES
        && list.iter().enumerate().all(|(i, k)| {
            k.t.abs() <= MAX_KEYFRAME_OFFSET && finite_in(k.v, lo, hi) && (k.ease == "linear" || k.ease == "smooth") && (i == 0 || k.t > list[i - 1].t)
        })
}

fn valid_motion(m: &Motion) -> bool {
    let b = &m.base;
    let track = |t: &Option<Vec<Keyframe>>, lo: f64, hi: f64| t.as_ref().map(|l| valid_keyframes(l, lo, hi)).unwrap_or(true);
    finite_in(b.x, -1.0, 2.0)
        && finite_in(b.y, -1.0, 2.0)
        && finite_in(b.scale, 0.05, 10.0)
        && finite_in(b.rotation, -360.0, 360.0)
        && finite_in(b.opacity, 0.0, 1.0)
        // Animated positions may go well off the canvas (slide-in animations start fully outside it).
        && track(&m.x, -10.0, 11.0)
        && track(&m.y, -10.0, 11.0)
        && track(&m.scale, 0.05, 10.0)
        && track(&m.rotation, -3600.0, 3600.0)
        && track(&m.opacity, 0.0, 1.0)
        && finite_in(m.s_max, 0.05, 10.0)
        && m.scale.as_ref().map(|l| l.iter().all(|k| k.v <= m.s_max + 1e-9)).unwrap_or(true)
        && even_size(m.max_size.w, m.max_size.h)
        && even_size(m.max_box.w, m.max_box.h)
        && (m.x.is_some() || m.y.is_some() || m.scale.is_some() || m.rotation.is_some() || m.opacity.is_some())
}

fn valid_effects(e: &Effects) -> bool {
    let key_ok = e
        .key
        .as_ref()
        .map(|k| is_hex_color(&k.color) && finite_in(k.similarity, 1e-5, 1.0) && finite_in(k.blend, 0.0, 1.0) && k.spill.as_deref().map(|s| s == "green" || s == "blue").unwrap_or(true))
        .unwrap_or(true);
    let lut_ok = e.lut.as_ref().map(|l| !l.path.trim().is_empty() && finite_in(l.intensity, 0.0, 1.0)).unwrap_or(true);
    let gains_ok = e.gains.map(|g| g.iter().all(|v| finite_in(*v, 0.05, 2.0))).unwrap_or(true);
    let sat_ok = e.saturation.map(|s| finite_in(s, 0.0, 2.0)).unwrap_or(true);
    let curve_ok = e
        .curve
        .as_ref()
        .map(|c| {
            finite_in(c.gain, 0.25, 4.0)
                && finite_in(c.contrast, 0.25, 4.0)
                && [c.highlights, c.shadows, c.whites, c.blacks, c.brilliance].iter().all(|v| finite_in(*v, -1.0, 1.0))
                && finite_in(c.fade, 0.0, 1.0)
        })
        .unwrap_or(true);
    let mask_ok = e.mask.as_ref().map(|m| m.png_base64.is_some() || m.png_path.is_some()).unwrap_or(true);
    key_ok && lut_ok && gains_ok && sat_ok && curve_ok && finite_in(e.vignette, -1.6, 1.6) && finite_in(e.sharpen, 0.0, 2.0) && finite_in(e.clarity, 0.0, 2.0) && mask_ok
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
        let masks = self.video.iter().filter(|l| l.effects.as_ref().map(|e| e.mask.is_some()).unwrap_or(false)).count();
        let inputs = self.video.iter().filter(|l| l.kind != "solid" && l.kind != "color").count() + masks + self.audio.len() + self.overlays.len();
        if inputs > MAX_INPUTS {
            return Err(CoreError::Invalid(format!(
                "This timeline has {inputs} layers; exports support up to {MAX_INPUTS}. Combine or remove some clips or captions."
            )));
        }
        let dur = self.duration_ticks;
        let span_ok = |s: u64, e: u64| e > s && e <= dur;
        for (i, l) in self.video.iter().enumerate() {
            if !["video", "image", "solid", "color"].contains(&l.kind.as_str()) {
                return Err(bad(format!("video layer {i} has unknown kind")));
            }
            if !span_ok(l.start_ticks, l.end_ticks) {
                return Err(bad(format!("video layer {i} timing")));
            }
            let frames = l.end_ticks - l.start_ticks;
            if l.kind == "color" {
                // A clip's canvas colour: full canvas, fades and moves with its clip.
                let full = l.rect == Rect { x: 0, y: 0, w: self.width as i64, h: self.height as i64 };
                if !l.color.as_deref().map(is_hex_color).unwrap_or(false) || !full || l.effects.is_some() || l.blur_fill.is_some() {
                    return Err(bad(format!("video layer {i}: canvas colour")));
                }
                if l.motion.as_ref().map(|m| m.geometry_animated() || !valid_motion(m)).unwrap_or(false) || !(0.0..=1.0).contains(&l.opacity) {
                    return Err(bad(format!("video layer {i}: canvas colour animation")));
                }
                if l.fade_in_ticks + l.fade_out_ticks > frames {
                    return Err(bad(format!("video layer {i} fades are longer than the clip")));
                }
                for t in [&l.trans_in, &l.trans_out].into_iter().flatten() {
                    if !valid_transition(t, frames) {
                        return Err(bad(format!("video layer {i} transition")));
                    }
                }
                continue;
            }
            if l.kind == "solid" {
                if !l.color.as_deref().map(is_hex_color).unwrap_or(false) {
                    return Err(bad(format!("video layer {i} colour")));
                }
                match &l.trans_in {
                    Some(t) if t.is_dip() && t.duration_ticks == frames && frames >= 2 => {}
                    _ => return Err(bad(format!("video layer {i} is a solid without its dip"))),
                }
                if l.motion.is_some() || l.effects.is_some() || l.blur_fill.is_some() {
                    return Err(bad(format!("video layer {i}: a solid has no effects")));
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
            // A layer spans its clip plus each transition's half past the cut, so a transition can
            // fill the whole layer (a clip exactly as long as the transition's other half).
            for t in [&l.trans_in, &l.trans_out].into_iter().flatten() {
                if !valid_transition(t, frames) {
                    return Err(bad(format!("video layer {i} transition")));
                }
            }
            if l.hold_in_ticks >= frames || (l.hold_in_ticks > 0 && (l.kind != "video" || l.rate == 0.0)) {
                return Err(bad(format!("video layer {i} repeated frames")));
            }
            if let Some(m) = &l.motion {
                if !valid_motion(m) || (m.geometry_animated() && (m.max_size != l.size)) {
                    return Err(bad(format!("video layer {i} animation")));
                }
            }
            if let Some(e) = &l.effects {
                if !valid_effects(e) {
                    return Err(bad(format!("video layer {i} effects")));
                }
            }
            if let Some(b) = &l.blur_fill {
                if !even_size(b.small.w, b.small.h) || !finite_in(b.sigma, 0.01, 500.0) {
                    return Err(bad(format!("video layer {i} background blur")));
                }
                if l.motion.as_ref().map(|m| m.geometry_animated()).unwrap_or(false) || l.effects.is_some() {
                    return Err(bad(format!("video layer {i}: a background fill is never animated or keyed")));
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
            if let Some(k) = &l.volume_keys {
                if !valid_keyframes(k, 0.0, MAX_GAIN) {
                    return Err(bad(format!("audio layer {i} volume keyframes")));
                }
            }
        }
        for (i, a) in self.adjust.iter().enumerate() {
            if !span_ok(a.start_ticks, a.end_ticks) || a.effects.key.is_some() || a.effects.mask.is_some() || !valid_effects(&a.effects) {
                return Err(bad(format!("adjustment layer {i}")));
            }
        }
        if self.adjust.len() > 200 {
            return Err(bad("too many adjustment layers"));
        }
        for (i, o) in self.overlays.iter().enumerate() {
            if !span_ok(o.start_ticks, o.end_ticks) || o.w < 1 || o.h < 1 || o.w > 8192 || o.h > 8192 {
                return Err(bad(format!("overlay {i} timing or size")));
            }
            if o.png_base64.is_none() && o.png_path.is_none() {
                return Err(bad(format!("overlay {i} has no image")));
            }
            if o.sprite.as_ref().map(|sp| !valid_sprite(sp, o.end_ticks - o.start_ticks)).unwrap_or(false) {
                return Err(bad(format!("overlay {i} sheet")));
            }
            if o.motion.as_ref().map(|m| !valid_overlay_motion(m) || m.origin_ticks > o.start_ticks).unwrap_or(false) {
                return Err(bad(format!("overlay {i} animation")));
            }
        }
        let out = &self.output;
        if !FORMATS.contains(&out.format.as_str()) {
            return Err(bad("output format"));
        }
        let ext = format!(".{}", out.format);
        if !out.path.to_lowercase().ends_with(&ext) {
            return Err(CoreError::Invalid(if out.format == "mp4" {
                "Clipyard exports MP4 files. Use a file name ending in .mp4.".into()
            } else {
                format!("Use a file name ending in {ext} for this format.")
            }));
        }
        if out.audio_only() && (!self.video.is_empty() || !self.overlays.is_empty() || !self.adjust.is_empty()) {
            return Err(bad("an audio-only export has no picture layers"));
        }
        if out.format == "mp4" && !VIDEO_ENCODERS.contains(&out.encoder.as_str()) {
            return Err(bad(format!("unknown video encoder {}", out.encoder)));
        }
        let fps_ok = if out.is_gif() { GIF_FPS.contains(&out.fps) } else { out.fps == 0 || OUTPUT_FPS.contains(&out.fps) };
        if out.crf > 51
            || !["veryfast", "faster", "medium"].contains(&out.preset.as_str())
            || !["high", "standard", "draft"].contains(&out.quality.as_str())
            || !(64..=320).contains(&out.audio_bitrate_k)
            || out.bitrate_mbps.map(|b| !finite_in(b, 0.2, 400.0)).unwrap_or(false)
            || !fps_ok
        {
            return Err(bad("output quality settings"));
        }
        if let Some(r) = out.range {
            if r.end_ticks <= r.start_ticks || r.end_ticks > dur {
                return Err(CoreError::Invalid("The export range is empty or runs past the end of the timeline.".into()));
            }
        }
        Ok(())
    }
}
