//! Compile a validated RenderPlan into FFmpeg arguments and a filter_complex script.
//!
//! Timing is exact by construction:
//!  * the canvas is a `color` source trimmed to exactly the exported frames;
//!  * each video layer is retimed by its speed, normalised to the project rate, padded and trimmed
//!    to exactly `end - start` frames, then offset with `setpts` to its start tick;
//!  * each audio layer is (time-stretched,) resampled to 48 kHz, padded and trimmed to an exact
//!    sample count, delayed by an exact number of samples and mixed over a silent bed.
//!
//! Every per-frame effect mirrors the helpers in `src/model/composition.ts` exactly: opacity and
//! fades are `fade`/`colorchannelmixer` factors, slide/push motion is an `overlay` position
//! expression, a wipe is a `crop` of a padded frame, all driven by the same smoothstep of the
//! frame number. Keyframes become the same piecewise curve (`kf_expr` ↔ `keyframeValue`), and the
//! colour, key, LUT, vignette and mask steps are the ones described in `src/model/look.ts`.

use crate::ffmpeg::FfmpegTools;
use crate::plan::{Curve, Effects, Keyframe, Motion, RenderPlan, Size, Sprite, Transition, VideoLayer};
use std::ffi::OsString;
use std::path::{Path, PathBuf};

pub const SAMPLE_RATE: u64 = 48_000;

pub struct Compiled {
    pub args: Vec<OsString>,
    pub graph: String,
    /// Video encoder the arguments use ("" for audio-only exports).
    pub encoder: String,
}

/// Files prepared for the graph, one entry per plan item.
pub struct Prepared<'a> {
    pub overlay_pngs: &'a [PathBuf],
    /// Per video layer: its mask PNG, when it has a mask.
    pub masks: &'a [Option<PathBuf>],
    /// Per video layer: its baked LUT, as a file name in FFmpeg's working folder.
    pub luts: &'a [Option<String>],
    /// Per adjustment layer: its baked LUT file name.
    pub adjust_luts: &'a [Option<String>],
}

pub fn samples(ticks: u64, fps: u32) -> u64 {
    // Exact for 24/25/30/60 fps at 48 kHz.
    (ticks * SAMPLE_RATE + fps as u64 / 2) / fps as u64
}

fn os<S: Into<OsString>>(s: S) -> OsString {
    s.into()
}

/// FFmpeg `afftdn` settings for each noise reduction level (shared with the preview copies).
pub fn denoise_filter(level: u8) -> Option<&'static str> {
    match level {
        1 => Some("afftdn=nr=6:tn=1"),
        2 => Some("afftdn=nr=12:tn=1"),
        3 => Some("afftdn=nr=20:tn=1"),
        _ => None,
    }
}

/// `atempo` stages for a speed factor (each stage must be within FFmpeg's supported range).
pub fn atempo_chain(rate: f64, major: u32) -> Vec<String> {
    let max = if major >= 7 { 100.0 } else { 2.0 };
    let mut r = rate;
    let mut out = Vec::new();
    while r < 0.5 {
        out.push("atempo=0.5".to_string());
        r /= 0.5;
    }
    while r > max {
        out.push(format!("atempo={max}"));
        r /= max;
    }
    if (r - 1.0).abs() > 1e-9 {
        out.push(format!("atempo={r:.6}"));
    }
    out
}

/// Expression prelude storing the eased progress (0..1) of a window starting at timeline frame
/// `start` lasting `d` frames into register `slot`. Same as `ease(clamp((k - k0) / d))` in TS.
fn eased(slot: u32, fps: u32, start: i64, d: u64) -> String {
    format!("st({slot},clip((floor(t*{fps}+0.5)-({start}))/{d},0,1));st({slot},ld({slot})*ld({slot})*(3-2*ld({slot})));")
}

const fn dip_half(d: u64) -> u64 {
    if d / 2 > 1 {
        d / 2
    } else {
        1
    }
}

fn n9(v: f64) -> String {
    format!("{v:.9}")
}

/// Layer frame number at the current timeline time `t`: `floor(t*fps+0.5) - start`.
fn layer_frame(fps: u32, start: u64) -> String {
    format!("(floor(t*{fps}+0.5)-{start})")
}

/// Keyframe curve as an FFmpeg expression of the clip frame `k` — mirrors `keyframeValue`:
/// `if(lt(K,t0),v0,if(lt(K,t1),seg0,…,vn))`, smooth segments using smoothstep via register 9.
pub fn kf_expr(track: &[Keyframe], k: &str) -> String {
    let n = track.len();
    let mut s = n9(track[n - 1].v);
    for i in (0..n - 1).rev() {
        let (a, b) = (&track[i], &track[i + 1]);
        let p = format!("(({k})-({}))/{}", a.t, b.t - a.t);
        let dv = n9(b.v - a.v);
        let seg = if a.ease == "smooth" {
            format!("(st(9,{p});{}+({dv})*ld(9)*ld(9)*(3-2*ld(9)))", n9(a.v))
        } else {
            format!("({}+({dv})*{p})", n9(a.v))
        };
        s = format!("if(lt({k},{}),{seg},{s})", b.t);
    }
    format!("if(lt({k},{}),{},{s})", track[0].t, n9(track[0].v))
}

/// `crop` showing a text sheet's current cell: the cell index at overlay frame `n` is the first
/// run's cell plus each later run's change, switched on at its frame.
fn sprite_crop(sp: &Sprite) -> String {
    let mut idx = sp.runs[0].1.to_string();
    for w in sp.runs.windows(2) {
        let d = w[1].1 as i64 - w[0].1 as i64;
        if d != 0 {
            idx.push_str(&format!("+gte(n,{})*({d})", w[1].0));
        }
    }
    let (c, cw, ch) = (sp.cols, sp.cell_w, sp.cell_h);
    format!("crop=w={cw}:h={ch}:x='{cw}*mod({idx},{c})':y='{ch}*floor(({idx})/{c})':exact=1")
}

/// The same curve evaluated here (used where FFmpeg needs per-frame values, e.g. `sendcmd`).
pub fn kf_value(track: &[Keyframe], k: f64) -> f64 {
    let n = track.len();
    if k < track[0].t as f64 {
        return track[0].v;
    }
    for i in 0..n - 1 {
        let (a, b) = (&track[i], &track[i + 1]);
        if k < b.t as f64 {
            let p = (k - a.t as f64) / (b.t - a.t) as f64;
            let e = if a.ease == "smooth" { p * p * (3.0 - 2.0 * p) } else { p };
            return a.v + (b.v - a.v) * e;
        }
    }
    track[n - 1].v
}

/// Opacity filters: a fixed `colorchannelmixer`, or one driven per frame by `sendcmd` when keyframed.
/// `offset` is the timeline frame the layer's timestamps start at where these filters sit.
fn opacity_filters(name: &str, fixed: f64, track: Option<&Vec<Keyframe>>, frames: u64, fps: u32, offset: u64) -> String {
    let Some(track) = track else {
        return if fixed < 1.0 { format!(",colorchannelmixer=aa={fixed:.6}") } else { String::new() };
    };
    let val = |k: u64| format!("{:.6}", kf_value(track, k as f64).clamp(0.0, 1.0));
    let first = val(0);
    let mut prev = first.clone();
    let mut cmds = Vec::new();
    for k in 1..frames {
        let v = val(k);
        if v != prev {
            let t = (offset as f64 + k as f64 - 0.5) / fps as f64;
            cmds.push(format!("{t:.6} colorchannelmixer@{name} aa {v}"));
            prev = v;
        }
    }
    if cmds.is_empty() {
        return if first != "1.000000" { format!(",colorchannelmixer=aa={first}") } else { String::new() };
    }
    format!(",sendcmd=c='{}',colorchannelmixer@{name}=aa={first}", cmds.join(";"))
}

/// The `lutrgb` expression of the tone curve — mirrors `curveValue` in `look.ts`.
pub fn curve_expr(c: &Curve) -> String {
    format!(
        "st(0,val/255*{g});st(0,(ld(0)-0.5)*{c}+0.5);\
st(1,clip((ld(0)-0.5)/0.5,0,1));st(0,ld(0)+({h})*ld(1)*ld(1)*(3-2*ld(1)));\
st(1,clip(ld(0)/0.5,0,1));st(0,ld(0)+({s})*(1-ld(1)*ld(1)*(3-2*ld(1))));\
st(1,clip((ld(0)-0.75)/0.25,0,1));st(0,ld(0)+({w})*ld(1)*ld(1)*(3-2*ld(1)));\
st(1,clip(ld(0)/0.25,0,1));st(0,ld(0)+({b})*(1-ld(1)*ld(1)*(3-2*ld(1))));\
st(1,clip(ld(0),0,1));st(0,ld(0)+({br})*4*ld(1)*(1-ld(1)));\
st(0,ld(0)*(1-0.25*({f}))+0.12*({f}));clip(floor(ld(0)*255+0.5),0,255)",
        g = n9(c.gain),
        c = n9(c.contrast),
        h = n9(c.highlights),
        s = n9(c.shadows),
        w = n9(c.whites),
        b = n9(c.blacks),
        br = n9(c.brilliance),
        f = n9(c.fade)
    )
}

/// `unsharp` filters for sharpen (5×5) and clarity (13×13), luma only; `en` is an optional `:enable=…`.
fn unsharp_filters(e: &Effects, en: &str) -> Vec<String> {
    let mut v = Vec::new();
    if e.sharpen > 0.0 {
        v.push(format!("unsharp=lx=5:ly=5:la={:.4}:cx=5:cy=5:ca=0{en}", e.sharpen));
    }
    if e.clarity > 0.0 {
        v.push(format!("unsharp=lx=13:ly=13:la={:.4}:cx=5:cy=5:ca=0{en}", e.clarity));
    }
    v
}

/// RGB colour filters (LUT, white balance, saturation, curve) for a look; `en` is an optional `:enable=…`.
fn rgb_filters(e: &Effects, lut: Option<&str>, en: &str) -> Vec<String> {
    let mut v = Vec::new();
    if let Some(file) = lut {
        v.push(format!("lut3d=file={file}:interp=trilinear{en}"));
    }
    if let Some([r, g, b]) = e.gains {
        v.push(format!("colorchannelmixer=rr={r:.6}:gg={g:.6}:bb={b:.6}{en}"));
    }
    if let Some(s) = e.saturation {
        let m = |i: usize, j: usize| (1.0 - s) * LUMA[j] + if i == j { s } else { 0.0 };
        v.push(format!(
            "colorchannelmixer=rr={:.6}:rg={:.6}:rb={:.6}:gr={:.6}:gg={:.6}:gb={:.6}:br={:.6}:bg={:.6}:bb={:.6}{en}",
            m(0, 0),
            m(0, 1),
            m(0, 2),
            m(1, 0),
            m(1, 1),
            m(1, 2),
            m(2, 0),
            m(2, 1),
            m(2, 2)
        ));
    }
    if let Some(cv) = &e.curve {
        let x = curve_expr(cv);
        v.push(format!("lutrgb=r='{x}':g='{x}':b='{x}'{en}"));
    }
    v
}

/// The vignette: a cos⁴ factor image (computed once) blended into the colour planes — multiply to
/// darken, screen with its inverse to lighten — keeping alpha. Ends the current statement.
fn vignette_blend(c: &mut Chain, angle: f64, w: i64, h: i64, fps: u32, fmt: &str, en: &str) {
    let main = c.cut();
    let vig = c.label();
    let base = format!("floor(255*pow(cos({:.9}*hypot(X-W/2\\,Y-H/2)/hypot(W/2\\,H/2))\\,4)+0.5)", angle.abs());
    let (f, mode) = if angle > 0.0 { (base, "multiply") } else { (format!("255-{base}"), "screen") };
    c.g.push(format!(
        "color=c=black:s={w}x{h}:r={fps},trim=end_frame=1,format=gbrp,geq=g='{f}':b='{f}':r='{f}',format={fmt},loop=loop=-1:size=1,setpts=N/({fps}*TB)[{vig}]"
    ));
    c.cur = format!("[{main}][{vig}]blend=c0_mode={mode}:c1_mode={mode}:c2_mode={mode}:c3_mode=normal:c3_opacity=1:shortest=1{en}");
}

/// BT.601 limited-range Y, U, V of a `#rrggbb` key colour, rounded — mirrors `keyYuv` in `look.ts`.
pub fn key_yuv(hex: &str) -> [u8; 3] {
    let ch = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).unwrap_or(0) as f64 / 255.0;
    let (r, g, b) = (ch(1), ch(3), ch(5));
    let y = 0.299 * r + 0.587 * g + 0.114 * b;
    [16.0 + 219.0 * y, 128.0 + 224.0 * (b - y) / 1.772, 128.0 + 224.0 * (r - y) / 1.402].map(|v| v.round().clamp(0.0, 255.0) as u8)
}

const LUMA: [f64; 3] = [0.2126, 0.7152, 0.0722];

/// A pixel-format conversion that rounds accurately (no bias, no dither): put before `format=…`.
const EXACT_SCALE: &str = "scale=flags=accurate_rnd+full_chroma_int:sws_dither=none";

/// Builds one layer's filter chain, splitting it into several graph statements where a filter
/// needs a second input (key alpha, vignette, mask).
struct Chain<'g> {
    g: &'g mut Vec<String>,
    cur: String,
    prefix: String,
    n: usize,
}

impl Chain<'_> {
    fn add(&mut self, f: &str) {
        self.cur.push(',');
        self.cur.push_str(f);
    }
    fn label(&mut self) -> String {
        self.n += 1;
        format!("{}_{}", self.prefix, self.n)
    }
    /// End the current statement at a fresh label and return it.
    fn cut(&mut self) -> String {
        let l = self.label();
        self.g.push(format!("{}[{l}]", self.cur));
        l
    }
    /// End the current statement with `split` into two fresh labels.
    fn split(&mut self) -> (String, String) {
        let (a, b) = (self.label(), self.label());
        self.g.push(format!("{},split[{a}][{b}]", self.cur));
        (a, b)
    }
}

/// Sharpen → key → RGB looks → vignette → mask, ending in yuva420p (see `look.ts` for the steps).
fn effects_chain(c: &mut Chain, e: &Effects, lut: Option<&str>, mask_input: Option<usize>, frames: u64, fps: u32, size: Size) {
    let (w, h) = (size.w, size.h);
    let sharp = unsharp_filters(e, "");
    if let Some(k) = &e.key {
        // The key reads a BT.601 copy made from the RGB picture (before sharpening); only its alpha is merged back.
        c.add("format=yuva420p");
        let (main, keyed) = c.split();
        let alpha = c.label();
        let [y, u, v] = key_yuv(&k.color);
        c.g.push(format!(
            "[{keyed}]format=gbrp,scale=out_color_matrix=bt601:out_range=tv,format=yuva444p,chromakey=color=0x{y:02x}{u:02x}{v:02x}:similarity={:.6}:blend={:.6}:yuv=1,alphaextract[{alpha}]",
            k.similarity, k.blend
        ));
        if sharp.is_empty() {
            c.cur = format!("[{main}][{alpha}]alphamerge");
        } else {
            let sharpened = c.label();
            c.g.push(format!("[{main}]{}[{sharpened}]", sharp.join(",")));
            c.cur = format!("[{sharpened}][{alpha}]alphamerge");
        }
    } else {
        for f in &sharp {
            c.add(f);
        }
    }
    if e.has_rgb() {
        c.add("format=gbrap");
        // despill subtracts the spill from the channels whose scale is -1 (green by default).
        match e.key.as_ref().and_then(|k| k.spill.as_deref()) {
            Some("green") => c.add("despill=type=green:mix=0.5:expand=0"),
            Some("blue") => c.add("despill=type=blue:mix=0.5:expand=0:green=0:blue=-1"),
            _ => {}
        }
        for f in rgb_filters(e, lut, "") {
            c.add(&f);
        }
        if e.vignette != 0.0 {
            vignette_blend(c, e.vignette, w, h, fps, "gbrap", "");
        }
    }
    c.add("format=yuva420p");
    if let Some(mi) = mask_input {
        // alpha × mask: merge the alpha plane between a transparent copy and the picture.
        let m = c.label();
        c.g.push(format!("[{mi}:v]format=yuva420p,trim=end_frame={frames},setpts=PTS-STARTPTS[{m}]"));
        let (pic, clear) = c.split();
        let z = c.label();
        c.g.push(format!("[{clear}]lutyuv=a=0[{z}]"));
        c.cur = format!("[{z}][{pic}][{m}]maskedmerge=planes=8");
    }
}

struct Motion2 {
    prelude: String,
    dx: String,
    dy: String,
}

/// Slide/push offsets for a layer (expressions in timeline time), mirroring `layerOffset`.
fn motion(l: &VideoLayer, w: u32, h: u32, fps: u32) -> Motion2 {
    let mut m = Motion2 { prelude: String::new(), dx: String::new(), dy: String::new() };
    if let Some(t) = l.trans_in.as_ref().filter(|t| t.kind == "slide" || t.kind == "push") {
        m.prelude.push_str(&eased(0, fps, l.start_ticks as i64, t.duration_ticks));
        match t.direction.as_str() {
            "left" => m.dx.push_str(&format!("+{w}*(1-ld(0))")),
            "right" => m.dx.push_str(&format!("-{w}*(1-ld(0))")),
            "up" => m.dy.push_str(&format!("+{h}*(1-ld(0))")),
            _ => m.dy.push_str(&format!("-{h}*(1-ld(0))")),
        }
    }
    if let Some(t) = l.trans_out.as_ref().filter(|t| t.kind == "push") {
        m.prelude.push_str(&eased(1, fps, l.end_ticks as i64 - t.duration_ticks as i64, t.duration_ticks));
        match t.direction.as_str() {
            "left" => m.dx.push_str(&format!("-{w}*ld(1)")),
            "right" => m.dx.push_str(&format!("+{w}*ld(1)")),
            "up" => m.dy.push_str(&format!("-{h}*ld(1)")),
            _ => m.dy.push_str(&format!("+{h}*ld(1)")),
        }
    }
    m
}

/// Placement of a layer box as expressions: top-left (before overlay rounding), box size and the
/// box-to-processed-box ratios. Static layers give plain numbers (mirrors `layerGeom`).
struct Geom {
    x0: String,
    y0: String,
    boxw: String,
    boxh: String,
    procw: i64,
    proch: i64,
}

fn geom(l: &VideoLayer, m: Option<&Motion>, cw: u32, ch: u32, fps: u32) -> Geom {
    let Some(m) = m.filter(|m| m.geometry_animated()) else {
        let r = l.rect;
        return Geom { x0: r.x.to_string(), y0: r.y.to_string(), boxw: r.w.to_string(), boxh: r.h.to_string(), procw: r.w, proch: r.h };
    };
    let k = layer_frame(fps, l.start_ticks);
    let (mbw, mbh) = (m.max_box.w, m.max_box.h);
    let (boxw, boxh) = match &m.scale {
        Some(s) => {
            let s = kf_expr(s, &k);
            let smax = n9(m.s_max);
            (format!("max(2,2*floor({mbw}*({s})/{smax}/2+0.5))"), format!("max(2,2*floor({mbh}*({s})/{smax}/2+0.5))"))
        }
        None => (mbw.to_string(), mbh.to_string()),
    };
    let cx = match &m.x {
        Some(t) => format!("({})*{cw}", kf_expr(t, &k)),
        None => n9(m.base.x * cw as f64),
    };
    let cy = match &m.y {
        Some(t) => format!("({})*{ch}", kf_expr(t, &k)),
        None => n9(m.base.y * ch as f64),
    };
    Geom { x0: format!("({cx})-({boxw})/2"), y0: format!("({cy})-({boxh})/2"), boxw, boxh, procw: mbw, proch: mbh }
}

/// Wipe edge for a layer, mirroring `wipeCut`: (axis is x?, keep the start part?, cut expression in
/// processed-box pixels).
fn wipe(t: &Transition, start: u64, gm: &Geom, w: u32, h: u32, fps: u32) -> (bool, bool, String) {
    let p = eased(2, fps, start as i64, t.duration_ticks);
    let cut = |edge: String, x0: &str, bw: &str, pw: i64| format!("{p}2*floor(clip(({edge}-({x0}))/(({bw})/{pw}),0,{pw})/2)");
    match t.direction.as_str() {
        "right" => (true, true, cut(format!("{w}*ld(2)"), &gm.x0, &gm.boxw, gm.procw)),
        "left" => (true, false, cut(format!("{w}*(1-ld(2))"), &gm.x0, &gm.boxw, gm.procw)),
        "down" => (false, true, cut(format!("{h}*ld(2)"), &gm.y0, &gm.boxh, gm.proch)),
        _ => (false, false, cut(format!("{h}*(1-ld(2))"), &gm.y0, &gm.boxh, gm.proch)),
    }
}

/// Encoder arguments for a quality preset or a target bitrate.
fn video_codec_args(plan: &RenderPlan, tools: &FfmpegTools) -> (String, Vec<OsString>) {
    let out = &plan.output;
    let mut enc = out.encoder.clone();
    if enc == "libx264" && !tools.has_libx264 {
        enc = tools.video_encoder.clone();
    }
    let q = out.quality.as_str();
    let pick = |hi: u32, std: u32, draft: u32| match q {
        "high" => hi,
        "draft" => draft,
        _ => std,
    };
    let rate = out.bitrate_mbps.map(|b| (format!("{b:.2}M"), format!("{:.2}M", b * 1.5), format!("{:.2}M", b * 2.0)));
    let mut a: Vec<String> = vec!["-c:v".into(), enc.clone()];
    let push = |a: &mut Vec<String>, xs: &[&str]| a.extend(xs.iter().map(|s| s.to_string()));
    match enc.as_str() {
        "libx264" | "libx265" => {
            push(&mut a, &["-preset", &out.preset]);
            match &rate {
                Some((b, max, buf)) => push(&mut a, &["-b:v", b, "-maxrate", max, "-bufsize", buf]),
                None => {
                    let crf = if enc == "libx264" { out.crf } else { pick(22, 25, 30) };
                    push(&mut a, &["-crf", &crf.to_string()]);
                }
            }
            if enc == "libx264" {
                push(&mut a, &["-profile:v", "high"]);
            } else {
                push(&mut a, &["-x265-params", "log-level=error", "-tag:v", "hvc1"]);
            }
        }
        "h264_nvenc" | "hevc_nvenc" => {
            push(&mut a, &["-preset", match q {
                "draft" => "p3",
                "high" => "p6",
                _ => "p5",
            }]);
            push(&mut a, &["-tune", "hq", "-rc", "vbr"]);
            match &rate {
                Some((b, max, buf)) => push(&mut a, &["-b:v", b, "-maxrate", max, "-bufsize", buf]),
                // GPU encoders need a lower number than x264's CRF for the same look.
                None => push(&mut a, &["-cq", &pick(17, 20, 25).to_string(), "-b:v", "0"]),
            }
            if enc == "hevc_nvenc" {
                push(&mut a, &["-tag:v", "hvc1"]);
            }
        }
        "h264_amf" | "hevc_amf" => {
            push(&mut a, &["-quality", match q {
                "draft" => "speed",
                "high" => "quality",
                _ => "balanced",
            }]);
            match &rate {
                Some((b, max, buf)) => push(&mut a, &["-rc", "vbr_peak", "-b:v", b, "-maxrate", max, "-bufsize", buf]),
                None => {
                    let qp = pick(16, 20, 25).to_string();
                    push(&mut a, &["-rc", "cqp", "-qp_i", &qp, "-qp_p", &qp]);
                    if enc == "h264_amf" {
                        push(&mut a, &["-qp_b", &qp]);
                    }
                }
            }
            if enc == "hevc_amf" {
                push(&mut a, &["-tag:v", "hvc1"]);
            }
        }
        "h264_qsv" | "hevc_qsv" => {
            push(&mut a, &["-preset", "medium"]);
            match &rate {
                Some((b, max, buf)) => push(&mut a, &["-b:v", b, "-maxrate", max, "-bufsize", buf]),
                None => push(&mut a, &["-global_quality", &pick(17, 21, 26).to_string()]),
            }
            if enc == "hevc_qsv" {
                push(&mut a, &["-tag:v", "hvc1"]);
            }
        }
        "h264_videotoolbox" | "hevc_videotoolbox" => {
            // VideoToolbox's `-q:v` constant-quality mode only exists on Apple Silicon, so always
            // give it a bitrate: the chosen one, or a size-based figure for the quality preset.
            match &rate {
                Some((b, max, _)) => push(&mut a, &["-b:v", b, "-maxrate", max]),
                None => {
                    let bpp = match q {
                        "high" => 0.12,
                        "draft" => 0.04,
                        _ => 0.075,
                    } * if enc == "hevc_videotoolbox" { 0.65 } else { 1.0 };
                    let mbps = (plan.width as f64 * plan.height as f64 * plan.fps as f64 * bpp / 1e6).max(0.5);
                    push(&mut a, &["-b:v", &format!("{mbps:.2}M")]);
                }
            }
            if enc == "h264_videotoolbox" {
                push(&mut a, &["-profile:v", "high"]);
            } else {
                push(&mut a, &["-tag:v", "hvc1"]);
            }
        }
        _ => push(&mut a, &["-q:v", "3"]),
    }
    let pix = if enc.ends_with("_qsv") { "nv12" } else { "yuv420p" };
    push(&mut a, &["-pix_fmt", pix]);
    (enc, a.into_iter().map(OsString::from).collect())
}

pub fn compile(plan: &RenderPlan, tools: &FfmpegTools, prep: &Prepared, graph_path: &Path, partial: &Path) -> Compiled {
    let fps = plan.fps;
    let (cw, ch) = (plan.width, plan.height);
    let (span_start, span_end) = plan.span();
    let audio_only = plan.output.audio_only();
    let gif = plan.output.is_gif();
    let mut args: Vec<OsString> = Vec::new();
    let mut g: Vec<String> = Vec::new();
    let mut input = 0usize;

    // Canvas + silent bed, up to the end of the exported range.
    let bg = plan.background.trim_start_matches('#');
    if !audio_only {
        g.push(format!("color=c=0x{bg}:s={cw}x{ch}:r={fps},trim=end_frame={span_end},setpts=PTS-STARTPTS,format=yuv420p[base0]"));
    }
    if !gif {
        g.push(format!("anullsrc=r={SAMPLE_RATE}:cl=stereo,atrim=end_sample={},asetpts=PTS-STARTPTS[abed]", samples(span_end, fps)));
    }

    // Video layers, bottom to top.
    let mut base = "base0".to_string();
    for (i, l) in plan.video.iter().enumerate() {
        let frames = l.end_ticks - l.start_ticks;
        let next = format!("base{}", i + 1);
        if l.kind == "solid" {
            // Dip colour: fades in over the first half, out over the second (`videoAlpha` for solids).
            let color = l.color.as_deref().unwrap_or("#000000").trim_start_matches('#').to_string();
            let h = dip_half(frames);
            g.push(format!(
                "color=c=0x{color}:s={cw}x{ch}:r={fps},trim=end_frame={frames},setpts=PTS-STARTPTS,format=yuva420p,\
fade=t=in:s=0:n={h}:alpha=1,fade=t=out:s={h}:n={}:alpha=1,setpts=PTS+{}/({fps}*TB)[v{i}]",
                frames - h,
                l.start_ticks
            ));
            g.push(format!("[{base}][v{i}]overlay=x=0:y=0:eof_action=pass:repeatlast=0[{next}]"));
            base = next;
            continue;
        }
        let mut c = if l.kind == "color" {
            // A clip's canvas colour: a full-canvas colour that fades and moves with its clip.
            let color = l.color.as_deref().unwrap_or("#000000").trim_start_matches('#').to_string();
            Chain {
                g: &mut g,
                cur: format!("color=c=0x{color}:s={cw}x{ch}:r={fps},trim=end_frame={frames},setpts=PTS-STARTPTS,format=yuva420p"),
                prefix: format!("L{i}"),
                n: 0,
            }
        } else {
            let freeze = l.kind == "video" && l.rate == 0.0;
            if l.kind == "image" {
                let margin = frames as f64 / fps as f64 + 1.0;
                args.extend([os("-loop"), os("1"), os("-framerate"), os(fps.to_string()), os("-t"), os(format!("{margin:.3}"))]);
            } else {
                let span = if freeze { 2.0 / fps as f64 + 0.5 } else { frames as f64 * l.rate / fps as f64 + 1.0 };
                args.extend([os("-ss"), os(format!("{:.6}", l.src_start_sec)), os("-t"), os(format!("{span:.3}")), os("-an")]);
            }
            args.extend([os("-i"), os(&l.path)]);
            let media_input = input;
            input += 1;
            let mask_input = match prep.masks.get(i).and_then(|m| m.as_ref()) {
                Some(png) if l.effects.as_ref().map(|e| e.mask.is_some()).unwrap_or(false) => {
                    let margin = frames as f64 / fps as f64 + 1.0;
                    args.extend([os("-loop"), os("1"), os("-framerate"), os(fps.to_string()), os("-t"), os(format!("{margin:.3}")), os("-i"), png.as_os_str().to_owned()]);
                    input += 1;
                    Some(input - 1)
                }
                _ => None,
            };

            let mut timing = format!("[{media_input}:v]setpts=PTS-STARTPTS");
            if l.kind == "video" && !freeze && (l.rate - 1.0).abs() > 1e-9 {
                timing.push_str(&format!(",setpts=PTS/{:.6}", l.rate));
            }
            timing.push_str(&format!(",fps={fps}"));
            if freeze {
                timing.push_str(",trim=end_frame=1");
            }
            // A transition reaching past the start of the footage repeats the first frame.
            if l.hold_in_ticks > 0 {
                timing.push_str(&format!(",tpad=start={}:start_mode=clone", l.hold_in_ticks));
            }
            timing.push_str(&format!(",tpad=stop=-1:stop_mode=clone,trim=end_frame={frames},setpts=PTS-STARTPTS,crop={}:{}:{}:{}", l.crop.w, l.crop.h, l.crop.x, l.crop.y));
            let mut c = Chain { g: &mut g, cur: timing, prefix: format!("L{i}"), n: 0 };
            match &l.blur_fill {
                // Background fill: shrink, blur, scale back up to cover the canvas.
                Some(b) => c.add(&format!("scale={}:{}:flags=area,gblur=sigma={:.4},scale={}:{}:flags=bilinear,setsar=1", b.small.w, b.small.h, b.sigma, l.size.w, l.size.h)),
                None => c.add(&format!("scale={}:{}:flags=bicubic,setsar=1", l.size.w, l.size.h)),
            }
            if l.flip_h {
                c.add("hflip");
            }
            if l.flip_v {
                c.add("vflip");
            }
            match &l.effects {
                Some(e) => effects_chain(&mut c, e, prep.luts.get(i).and_then(|x| x.as_deref()), mask_input, frames, fps, l.size),
                None => c.add("format=yuva420p"),
            }
            c
        };

        let mo = l.motion.as_ref();
        let animated = mo.map(|m| m.geometry_animated()).unwrap_or(false);
        let opacity_track = mo.and_then(|m| m.opacity.as_ref());
        let gm = geom(l, mo, cw, ch, fps);
        if animated {
            // Timestamps move to the timeline first, so every per-frame expression below reads timeline time.
            let m = mo.unwrap();
            c.add(&format!("setpts=PTS+{}/({fps}*TB)", l.start_ticks));
            let (mbw, mbh) = (m.max_box.w, m.max_box.h);
            if let Some(r) = &m.rotation {
                c.add(&format!("rotate=a='({})*PI/180':ow={mbw}:oh={mbh}:fillcolor=black@0:bilinear=1", kf_expr(r, &layer_frame(fps, l.start_ticks))));
            } else if m.base.rotation != 0.0 {
                c.add(&format!("rotate=a={:.8}:ow={mbw}:oh={mbh}:fillcolor=black@0:bilinear=1", m.base.rotation.to_radians()));
            }
            let op = opacity_filters(&format!("op{i}"), l.opacity, opacity_track, frames, fps, l.start_ticks);
            c.cur.push_str(&op);
        } else {
            if l.rotation != 0.0 {
                c.add(&format!("rotate=a={:.8}:ow={}:oh={}:fillcolor=black@0:bilinear=1", l.rotation.to_radians(), l.rect.w, l.rect.h));
            }
            let op = opacity_filters(&format!("op{i}"), l.opacity, opacity_track, frames, fps, 0);
            c.cur.push_str(&op);
        }
        if l.fade_in_ticks > 0 {
            c.add(&format!("fade=t=in:s=0:n={}:alpha=1", l.fade_in_ticks));
        }
        if l.fade_out_ticks > 0 {
            c.add(&format!("fade=t=out:s={}:n={}:alpha=1", frames - l.fade_out_ticks, l.fade_out_ticks));
        }
        if let Some(t) = &l.trans_in {
            if t.kind == "crossfade" {
                c.add(&format!("fade=t=in:s=0:n={}:alpha=1", t.duration_ticks));
            } else if t.is_dip() {
                c.add(&format!("fade=t=in:s={}:n=1:alpha=1", dip_half(t.duration_ticks) - 1));
            }
        }
        if let Some(t) = l.trans_out.as_ref().filter(|t| t.is_dip()) {
            c.add(&format!("fade=t=out:s={}:n=1:alpha=1", frames - t.duration_ticks + dip_half(t.duration_ticks) - 1));
        }
        if !animated {
            c.add(&format!("setpts=PTS+{}/({fps}*TB)", l.start_ticks));
        }

        // Placement: static, or expressions for keyframes, motion and wipes (evaluated per frame on timeline time).
        let m = motion(l, cw, ch, fps);
        let (mut x_expr, mut y_expr) = (format!("{}{}", gm.x0, m.dx), format!("{}{}", gm.y0, m.dy));
        let prelude = m.prelude.clone();
        if let Some(t) = l.trans_in.as_ref().filter(|t| t.kind == "wipe") {
            let (axis_x, keep_start, cut) = wipe(t, l.start_ticks, &gm, cw, ch, fps);
            let (bw, bh) = (gm.procw, gm.proch);
            // Pad to double size with transparency, crop a moving window, and shift the placement
            // back so the picture itself stays put: only its visible part changes. Shifts are in
            // processed-box pixels, scaled to the box shown (`overlay_w/bw`; 1 for static layers).
            let sx = if animated { format!("*overlay_w/{bw}") } else { String::new() };
            let sy = if animated { format!("*overlay_h/{bh}") } else { String::new() };
            match (axis_x, keep_start) {
                (true, true) => {
                    c.add(&format!("pad=w={}:h={bh}:x={bw}:y=0:color=black@0,crop=w={bw}:h={bh}:x='{cut}':y=0", bw * 2));
                    x_expr = format!("{x_expr}+(({cut})-{bw}){sx}");
                }
                (true, false) => {
                    c.add(&format!("pad=w={}:h={bh}:x=0:y=0:color=black@0,crop=w={bw}:h={bh}:x='{cut}':y=0", bw * 2));
                    x_expr = format!("{x_expr}+({cut}){sx}");
                }
                (false, true) => {
                    c.add(&format!("pad=w={bw}:h={}:x=0:y={bh}:color=black@0,crop=w={bw}:h={bh}:x=0:y='{cut}'", bh * 2));
                    y_expr = format!("{y_expr}+(({cut})-{bh}){sy}");
                }
                (false, false) => {
                    c.add(&format!("pad=w={bw}:h={}:x=0:y=0:color=black@0,crop=w={bw}:h={bh}:x=0:y='{cut}'", bh * 2));
                    y_expr = format!("{y_expr}+({cut}){sy}");
                }
            }
        }
        if animated && mo.map(|m| m.scale.is_some()).unwrap_or(false) {
            // The box shown changes size every frame (the overlay reads its size per frame).
            c.add(&format!("scale=w='{}':h='{}':eval=frame:flags=bicubic", gm.boxw, gm.boxh));
        }
        c.cur.push_str(&format!("[v{i}]"));
        let stmt = std::mem::take(&mut c.cur);
        c.g.push(stmt);
        let place = |e: &str| if e.chars().all(|c| c.is_ascii_digit() || c == '-') { e.to_string() } else { format!("'{prelude}{e}'") };
        g.push(format!(
            "[{base}][v{i}]overlay=x={}:y={}:eof_action=pass:repeatlast=0[{next}]",
            place(&x_expr),
            place(&y_expr)
        ));
        base = next;
    }

    // Adjustment layers: colour steps on the finished video picture, switched on for their frames only.
    // The RGB conversion around them runs on every frame (formats can't be switched per frame), so it
    // uses accurate rounding: swscale's default round trip darkens the picture by about half a level.
    for (j, a) in plan.adjust.iter().enumerate() {
        let en = format!(":enable='between(floor(t*{fps}+0.5),{},{})'", a.start_ticks, a.end_ticks - 1);
        let e = &a.effects;
        let mut c = Chain { g: &mut g, cur: format!("[{base}]null"), prefix: format!("A{j}"), n: 0 };
        for f in unsharp_filters(e, &en) {
            c.add(&f);
        }
        if e.has_rgb() {
            c.add(&format!("{EXACT_SCALE},format=gbrp"));
            for f in rgb_filters(e, prep.adjust_luts.get(j).and_then(|x| x.as_deref()), &en) {
                c.add(&f);
            }
            if e.vignette != 0.0 {
                vignette_blend(&mut c, e.vignette, cw as i64, ch as i64, fps, "gbrp", &en);
            }
            c.add(&format!("{EXACT_SCALE},format=yuv420p"));
        }
        let next = format!("adj{j}");
        let stmt = format!("{}[{next}]", std::mem::take(&mut c.cur));
        c.g.push(stmt);
        base = next;
    }

    // Audio layers (a GIF has none).
    let mut mix_inputs = vec!["[abed]".to_string()];
    for (i, l) in plan.audio.iter().enumerate().filter(|_| !gif) {
        let len = l.end_ticks - l.start_ticks;
        let margin = len as f64 * l.rate / fps as f64 + 1.0;
        args.extend([
            os("-ss"),
            os(format!("{:.6}", l.src_start_sec)),
            os("-t"),
            os(format!("{margin:.3}")),
            os("-vn"),
            os("-i"),
            os(&l.path),
        ]);
        let n = samples(len, fps);
        let mut chain = format!("[{input}:a]asetpts=PTS-STARTPTS");
        if let Some(f) = denoise_filter(l.denoise) {
            chain.push_str(&format!(",{f}"));
        }
        chain.push_str(&format!(",aresample={SAMPLE_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo"));
        if (l.rate - 1.0).abs() > 1e-9 {
            if l.keep_pitch {
                for stage in atempo_chain(l.rate, tools.major) {
                    chain.push_str(&format!(",{stage}"));
                }
            } else {
                // Pitch follows speed: play the samples faster/slower, then resample back.
                let sr = (SAMPLE_RATE as f64 * l.rate).round() as u64;
                chain.push_str(&format!(",asetrate={sr},aresample={SAMPLE_RATE}"));
            }
        }
        chain.push_str(&format!(",apad,atrim=end_sample={n},asetpts=PTS-STARTPTS"));
        match &l.volume_keys {
            Some(k) => chain.push_str(&format!(",volume=volume='{}':eval=frame", kf_expr(k, &format!("(t*{fps})")))),
            None => chain.push_str(&format!(",volume={:.5}", l.volume)),
        }
        if l.fade_in_ticks > 0 {
            chain.push_str(&format!(",afade=t=in:ss=0:ns={}", samples(l.fade_in_ticks, fps)));
        }
        if l.fade_out_ticks > 0 {
            let ns = samples(l.fade_out_ticks, fps);
            chain.push_str(&format!(",afade=t=out:ss={}:ns={ns}", n.saturating_sub(ns)));
        }
        let delay = samples(l.start_ticks, fps);
        if delay > 0 {
            chain.push_str(&format!(",adelay=delays={delay}S:all=1"));
        }
        chain.push_str(&format!("[a{i}]"));
        g.push(chain);
        mix_inputs.push(format!("[a{i}]"));
        input += 1;
    }

    // Text overlays and captions (PNG rasterised by the UI's shared text renderer). The picture is
    // decoded once and repeated; a sheet of states is cropped to the current cell; movement uses
    // the same keyframe expressions as clips, evaluated on timeline time.
    for (j, (o, png)) in plan.overlays.iter().zip(prep.overlay_pngs).enumerate() {
        let frames = o.end_ticks - o.start_ticks;
        args.extend([os("-i"), png.as_os_str().to_owned()]);
        let mut chain = format!("[{input}:v]format=rgba,loop=loop=-1:size=1,setpts=N/({fps}*TB),trim=end_frame={frames}");
        let (mut w, mut h) = (o.w, o.h);
        if let Some(sp) = &o.sprite {
            chain.push_str(&format!(",{}", sprite_crop(sp)));
            (w, h) = (sp.cell_w as i64, sp.cell_h as i64);
        }
        chain.push_str(&format!(",setpts=PTS-STARTPTS+{}/({fps}*TB)", o.start_ticks));
        let (x, y) = match &o.motion {
            None => (o.x.to_string(), o.y.to_string()),
            Some(m) => {
                let k = layer_frame(fps, m.origin_ticks);
                let (mut bw, mut bh) = (w, h);
                if let Some(r) = &m.rotation {
                    let d = 2 * ((((w * w + h * h) as f64).sqrt() / 2.0).ceil() as i64);
                    chain.push_str(&format!(",rotate=a='({})*PI/180':ow={d}:oh={d}:fillcolor=black@0:bilinear=1", kf_expr(r, &k)));
                    (bw, bh) = (d, d);
                }
                // Opacity values are listed per overlay frame, so its keyframes count from the overlay start.
                let shift = (o.start_ticks - m.origin_ticks) as i64;
                let op = m.opacity.as_ref().map(|t| t.iter().map(|kf| Keyframe { t: kf.t - shift, ..kf.clone() }).collect::<Vec<_>>());
                chain.push_str(&opacity_filters(&format!("top{j}"), 1.0, op.as_ref(), frames, fps, o.start_ticks));
                if let Some(s) = &m.scale {
                    let e = kf_expr(s, &k);
                    let smax = n9(m.s_max);
                    chain.push_str(&format!(
                        ",scale=w='max(2,2*floor({bw}*({e})/{smax}/2+0.5))':h='max(2,2*floor({bh}*({e})/{smax}/2+0.5))':eval=frame:flags=bicubic"
                    ));
                }
                let (cx, cy) = (o.x as f64 + o.w as f64 / 2.0, o.y as f64 + o.h as f64 / 2.0);
                let off = |t: &Option<Vec<Keyframe>>| t.as_ref().map(|t| kf_expr(t, &k)).unwrap_or_else(|| "0".into());
                (format!("'{}+({})-overlay_w/2'", n9(cx), off(&m.x)), format!("'{}+({})-overlay_h/2'", n9(cy), off(&m.y)))
            }
        };
        g.push(format!("{chain}[t{j}]"));
        let next = format!("tb{j}");
        g.push(format!("[{base}][t{j}]overlay=x={x}:y={y}:eof_action=pass:repeatlast=0:format=auto[{next}]"));
        base = next;
        input += 1;
    }

    // The exported range, at the output frame rate.
    if !audio_only {
        let mut tail = String::new();
        if span_start > 0 {
            tail.push_str(&format!("trim=start_frame={span_start},setpts=PTS-STARTPTS,"));
        }
        let out_fps = plan.out_fps();
        if out_fps != fps {
            tail.push_str(&format!("fps={out_fps}:round=near,tpad=stop=-1:stop_mode=clone,trim=end_frame={},", plan.out_frames()));
        }
        if gif {
            // One palette for the whole GIF (built from the frames that change), dithered.
            g.push(format!("[{base}]{tail}split[gifa][gifb]"));
            g.push("[gifa]palettegen=stats_mode=diff[gifp]".to_string());
            g.push("[gifb][gifp]paletteuse=dither=sierra2_4a[vout]".to_string());
        } else {
            g.push(format!("[{base}]{tail}format=yuv420p[vout]"));
        }
    }
    if !gif {
        let mut mix = format!("{}amix=inputs={}:duration=first:dropout_transition=0:normalize=0", mix_inputs.join(""), mix_inputs.len());
        if span_start > 0 {
            mix.push_str(&format!(",atrim=start_sample={},asetpts=PTS-STARTPTS", samples(span_start, fps)));
        }
        g.push(format!("{mix}[aout]"));
    }

    // Filter script: FFmpeg 7+ reads option values from files with the `-/option` prefix.
    if tools.major >= 7 {
        args.push(os("-/filter_complex"));
    } else {
        args.push(os("-filter_complex_script"));
    }
    args.push(graph_path.as_os_str().to_owned());
    let mut encoder = String::new();
    if audio_only {
        args.extend([os("-map"), os("[aout]")]);
        let k = format!("{}k", plan.output.audio_bitrate_k);
        let a: Vec<&str> = match plan.output.format.as_str() {
            "mp3" => vec!["-c:a", "libmp3lame", "-b:a", &k, "-f", "mp3"],
            "wav" => vec!["-c:a", "pcm_s16le", "-f", "wav"],
            _ => vec!["-c:a", "aac", "-b:a", &k, "-movflags", "+faststart", "-f", "mp4"],
        };
        args.extend(a.into_iter().map(os));
        args.extend([os("-ar"), os(SAMPLE_RATE.to_string()), os("-ac"), os("2")]);
    } else if gif {
        args.extend([os("-map"), os("[vout]"), os("-loop"), os("0"), os("-r"), os(plan.out_fps().to_string()), os("-f"), os("gif")]);
        encoder = "gif".into();
    } else {
        args.extend([os("-map"), os("[vout]"), os("-map"), os("[aout]")]);
        let (enc, venc) = video_codec_args(plan, tools);
        encoder = enc;
        args.extend(venc);
        args.extend([
            os("-r"),
            os(plan.out_fps().to_string()),
            os("-fps_mode"),
            os("cfr"),
            os("-c:a"),
            os("aac"),
            os("-b:a"),
            os(format!("{}k", plan.output.audio_bitrate_k)),
            os("-ar"),
            os(SAMPLE_RATE.to_string()),
            os("-ac"),
            os("2"),
            os("-movflags"),
            os("+faststart"),
            os("-f"),
            os("mp4"),
        ]);
    }
    args.push(partial.as_os_str().to_owned());
    Compiled { args, graph: g.join(";\n"), encoder }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plan::*;

    fn tools() -> FfmpegTools {
        FfmpegTools {
            ffmpeg: "ffmpeg".into(),
            ffprobe: "ffprobe".into(),
            version: "9.0".into(),
            major: 9,
            video_encoder: "libx264".into(),
            has_libx264: true,
        }
    }

    pub fn video_layer() -> VideoLayer {
        VideoLayer {
            kind: "video".into(),
            path: "a.mp4".into(),
            color: None,
            start_ticks: 30,
            end_ticks: 120,
            src_start_sec: 0.5,
            rate: 1.0,
            hold_in_ticks: 0,
            crop: Rect { x: 0, y: 0, w: 1280, h: 720 },
            size: Size { w: 1080, h: 608 },
            rect: Rect { x: 0, y: 656, w: 1080, h: 608 },
            rotation: 0.0,
            flip_h: false,
            flip_v: false,
            opacity: 1.0,
            fade_in_ticks: 0,
            fade_out_ticks: 0,
            trans_in: Some(Transition { kind: "crossfade".into(), direction: "left".into(), duration_ticks: 10 }),
            trans_out: None,
            motion: None,
            effects: None,
            blur_fill: None,
        }
    }

    fn output() -> Output {
        Output {
            path: "out.mp4".into(),
            format: "mp4".into(),
            encoder: "libx264".into(),
            quality: "standard".into(),
            bitrate_mbps: None,
            fps: 0,
            crf: 21,
            preset: "faster".into(),
            audio_bitrate_k: 192,
            range: None,
        }
    }

    fn plan() -> RenderPlan {
        RenderPlan {
            version: PLAN_VERSION,
            width: 1080,
            height: 1920,
            fps: 30,
            duration_ticks: 300,
            background: "#101114".into(),
            video: vec![video_layer()],
            audio: vec![AudioLayer {
                path: "a.mp4".into(),
                start_ticks: 30,
                end_ticks: 120,
                src_start_sec: 0.5,
                rate: 1.0,
                keep_pitch: true,
                volume: 0.8,
                fade_in_ticks: 0,
                fade_out_ticks: 30,
                denoise: 0,
                volume_keys: None,
            }],
            adjust: vec![],
            overlays: vec![Overlay { id: "t".into(), start_ticks: 0, end_ticks: 60, x: 10, y: 20, w: 100, h: 50, png_base64: None, png_path: Some("t.png".into()), sprite: None, motion: None }],
            output: output(),
        }
    }

    fn compile_graph(p: &RenderPlan) -> Compiled {
        p.validate().unwrap();
        let pngs = vec![PathBuf::from("t.png"); p.overlays.len()];
        let masks: Vec<Option<PathBuf>> = p.video.iter().map(|l| l.effects.as_ref().and_then(|e| e.mask.as_ref()).map(|_| PathBuf::from("m.png"))).collect();
        let luts: Vec<Option<String>> = p.video.iter().enumerate().map(|(i, l)| l.effects.as_ref().and_then(|e| e.lut.as_ref()).map(|_| format!("lut_{i}.cube"))).collect();
        let adjust_luts: Vec<Option<String>> = p.adjust.iter().enumerate().map(|(j, a)| a.effects.lut.as_ref().map(|_| format!("adjust_lut_{j}.cube"))).collect();
        compile(p, &tools(), &Prepared { overlay_pngs: &pngs, masks: &masks, luts: &luts, adjust_luts: &adjust_luts }, Path::new("g.txt"), Path::new("o.mp4"))
    }

    fn look() -> Effects {
        Effects { key: None, lut: None, gains: None, saturation: None, curve: None, vignette: 0.0, sharpen: 0.0, clarity: 0.0, mask: None }
    }

    fn args_of(c: &Compiled) -> Vec<String> {
        c.args.iter().map(|a| a.to_string_lossy().to_string()).collect()
    }

    #[test]
    fn compiles_exact_timing() {
        let p = plan();
        let c = compile_graph(&p);
        assert!(c.graph.contains("trim=end_frame=300"), "canvas trimmed to duration");
        assert!(c.graph.contains("atrim=end_sample=480000"), "silent bed = 10 s at 48 kHz");
        assert!(c.graph.contains("trim=end_frame=90"), "layer is exactly 90 frames");
        assert!(c.graph.contains("setpts=PTS+30/(30*TB)"), "layer offset to tick 30");
        assert!(c.graph.contains("fade=t=in:s=0:n=10:alpha=1"));
        assert!(c.graph.contains("atrim=end_sample=144000"));
        assert!(c.graph.contains("afade=t=out:ss=96000:ns=48000"));
        assert!(c.graph.contains("adelay=delays=48000S:all=1"));
        assert!(c.graph.contains("amix=inputs=2:duration=first"));
        assert!(c.graph.contains("overlay=x=0:y=656:"), "static placement stays numeric");
        let args = args_of(&c);
        let ss = args.iter().position(|a| a == "-ss").unwrap();
        assert_eq!(args[ss + 1], "0.500000", "source in point 15 ticks = 0.5 s");
        assert!(args.contains(&"-/filter_complex".to_string()));
        assert_eq!(c.encoder, "libx264");
    }

    #[test]
    fn compiles_speed_freeze_look_and_audio() {
        let mut p = plan();
        let v = &mut p.video[0];
        v.rate = 2.0;
        v.rotation = 90.0;
        v.rect = Rect { x: 236, y: 420, w: 608, h: 1080 };
        v.flip_h = true;
        v.opacity = 0.5;
        v.fade_in_ticks = 6;
        v.fade_out_ticks = 9;
        let mut freeze = video_layer();
        freeze.start_ticks = 120;
        freeze.end_ticks = 180;
        freeze.rate = 0.0;
        freeze.trans_in = None;
        p.video.push(freeze);
        let a = &mut p.audio[0];
        a.rate = 0.25;
        a.denoise = 2;
        a.volume = 2.5;
        let c = compile_graph(&p);
        assert!(c.graph.contains("setpts=PTS/2.000000"), "speed retimes video");
        assert!(c.graph.contains("hflip"));
        assert!(c.graph.contains("rotate=a=1.57079633:ow=608:oh=1080:fillcolor=black@0"));
        assert!(c.graph.contains("colorchannelmixer=aa=0.500000"));
        assert!(c.graph.contains("fade=t=out:s=81:n=9:alpha=1"), "picture fade-out over the last 9 frames");
        assert!(c.graph.contains("trim=end_frame=1,tpad=stop=-1:stop_mode=clone,trim=end_frame=60"), "freeze holds one frame");
        assert!(c.graph.contains("afftdn=nr=12:tn=1"));
        assert!(c.graph.contains("atempo=0.5,atempo=0.500000"), "0.25× in two atempo stages");
        assert!(c.graph.contains("volume=2.50000"));
        let args = args_of(&c);
        let t = args.iter().position(|a| a == "-t").unwrap();
        assert_eq!(args[t + 1], "7.000", "2× needs 6 s of source for 3 s of timeline, plus margin");
    }

    #[test]
    fn repeats_the_first_frame_where_a_transition_runs_past_the_footage() {
        let mut p = plan();
        p.video[0].hold_in_ticks = 4;
        p.validate().unwrap();
        let c = compile_graph(&p);
        assert!(
            c.graph.contains(",fps=30,tpad=start=4:start_mode=clone,tpad=stop=-1:stop_mode=clone,trim=end_frame=90"),
            "4 repeated frames, then the footage (the end clones its last frame as it runs out)"
        );
        // A still has nothing to run out of; a hold as long as the layer is malformed.
        p.video[0].kind = "image".into();
        assert!(p.validate().is_err());
        p.video[0].kind = "video".into();
        p.video[0].hold_in_ticks = 90;
        assert!(p.validate().is_err());
    }

    #[test]
    fn compiles_transitions() {
        let mut p = plan();
        // Outgoing layer pushed left, incoming slides/wipes in; a dip adds a solid.
        let mut out = video_layer();
        out.start_ticks = 0;
        out.end_ticks = 60;
        out.trans_in = None;
        out.trans_out = Some(Transition { kind: "push".into(), direction: "left".into(), duration_ticks: 12 });
        let mut inc = video_layer();
        inc.start_ticks = 48;
        inc.end_ticks = 150;
        inc.trans_in = Some(Transition { kind: "push".into(), direction: "left".into(), duration_ticks: 12 });
        let mut wiped = video_layer();
        wiped.start_ticks = 150;
        wiped.end_ticks = 200;
        wiped.trans_in = Some(Transition { kind: "wipe".into(), direction: "right".into(), duration_ticks: 10 });
        let mut dipped = video_layer();
        dipped.start_ticks = 200;
        dipped.end_ticks = 260;
        dipped.trans_in = Some(Transition { kind: "dipBlack".into(), direction: "left".into(), duration_ticks: 10 });
        let mut solid = video_layer();
        solid.kind = "solid".into();
        solid.path = String::new();
        solid.color = Some("#000000".into());
        solid.start_ticks = 200;
        solid.end_ticks = 210;
        solid.trans_in = dipped.trans_in.clone();
        p.video = vec![out, inc, wiped, dipped, solid];
        let c = compile_graph(&p);
        assert!(c.graph.contains("st(1,clip((floor(t*30+0.5)-(48))/12,0,1))"), "push-out window starts 12 frames before the end");
        assert!(c.graph.contains("-1080*ld(1)"), "outgoing moves left by the canvas width");
        assert!(c.graph.contains("+1080*(1-ld(0))"), "incoming arrives from the right");
        assert!(c.graph.contains("pad=w=2160:h=608:x=1080:y=0:color=black@0,crop=w=1080:h=608:x='"), "wipe crops a padded frame");
        assert!(c.graph.contains("fade=t=in:s=4:n=1:alpha=1"), "dip: incoming appears at its midpoint (frame 5)");
        assert!(c.graph.contains("color=c=0x000000:s=1080x1920:r=30,trim=end_frame=10"), "dip colour layer");
        assert!(c.graph.contains("fade=t=in:s=0:n=5:alpha=1,fade=t=out:s=5:n=5:alpha=1"));
        // Solid layers don't consume inputs: 4 video inputs + 1 audio + 1 overlay.
        let inputs = c.args.iter().filter(|a| a.to_string_lossy() == "-i").count();
        assert_eq!(inputs, 6);
    }

    fn kf(t: i64, v: f64, ease: &str) -> Keyframe {
        Keyframe { t, v, ease: ease.into() }
    }

    #[test]
    fn keyframe_curve_matches_its_expression_shape() {
        let track = vec![kf(0, 1.0, "smooth"), kf(30, 2.0, "linear"), kf(60, 1.5, "linear")];
        assert_eq!(kf_value(&track, -5.0), 1.0);
        assert_eq!(kf_value(&track, 15.0), 1.5, "smoothstep(0.5) = 0.5");
        assert!((kf_value(&track, 7.5) - (1.0 + 0.15625)).abs() < 1e-12, "smoothstep(0.25) = 0.15625");
        assert!((kf_value(&track, 45.0) - 1.75).abs() < 1e-12);
        assert_eq!(kf_value(&track, 99.0), 1.5);
        let e = kf_expr(&track, "K");
        assert!(e.starts_with("if(lt(K,0),1.000000000,if(lt(K,30),(st(9,((K)-(0))/30);1.000000000+(1.000000000)*ld(9)*ld(9)*(3-2*ld(9))),"), "{e}");
        assert!(e.ends_with("if(lt(K,60),(2.000000000+(-0.500000000)*((K)-(30))/30),1.500000000)))"), "{e}");
    }

    #[test]
    fn curve_expression_has_every_step() {
        let e = curve_expr(&Curve { gain: 1.0, contrast: 1.0, highlights: 0.1, shadows: 0.2, whites: 0.3, blacks: 0.4, brilliance: 0.5, fade: 0.6 });
        for part in ["clip((ld(0)-0.75)/0.25,0,1)", "clip(ld(0)/0.25,0,1)", "(0.500000000)*4*ld(1)*(1-ld(1))", "ld(0)*(1-0.25*(0.600000000))+0.12*(0.600000000)"] {
            assert!(e.contains(part), "{part} in {e}");
        }
    }

    #[test]
    fn compiles_keyframes() {
        let mut p = plan();
        let v = &mut p.video[0];
        v.trans_in = Some(Transition { kind: "wipe".into(), direction: "right".into(), duration_ticks: 10 });
        v.size = Size { w: 1620, h: 912 };
        v.motion = Some(Motion {
            base: MotionBase { x: 0.5, y: 0.5, scale: 1.0, rotation: 0.0, opacity: 1.0 },
            x: Some(vec![kf(0, 0.4, "linear"), kf(60, 0.6, "smooth")]),
            y: None,
            scale: Some(vec![kf(0, 1.0, "linear"), kf(60, 1.5, "linear")]),
            rotation: Some(vec![kf(0, 0.0, "linear"), kf(60, 360.0, "linear")]),
            opacity: Some(vec![kf(0, 0.0, "linear"), kf(10, 1.0, "linear")]),
            s_max: 1.5,
            max_size: Size { w: 1620, h: 912 },
            max_box: Size { w: 1860, h: 1860 },
        });
        p.audio[0].volume_keys = Some(vec![kf(0, 1.0, "linear"), kf(30, 0.0, "linear")]);
        let c = compile_graph(&p);
        let g = &c.graph;
        assert!(g.contains("scale=1620:912:flags=bicubic"), "content processed at its largest size");
        assert!(g.contains("rotate=a='(if(lt((floor(t*30+0.5)-30),0)"), "rotation follows its curve");
        assert!(g.contains(":ow=1860:oh=1860:"), "rotation box fits every angle");
        assert!(g.contains("sendcmd=c='"), "opacity changes per frame");
        assert!(g.contains("colorchannelmixer@op0 aa 0.100000"), "frame 1 of a 10-frame fade-in");
        assert!(g.contains("colorchannelmixer@op0=aa=0.000000"));
        assert!(g.contains("scale=w='max(2,2*floor(1860*("), "box scales per frame");
        assert!(g.contains(":eval=frame:flags=bicubic[v0]"));
        assert!(g.contains("*overlay_w/1860"), "wipe shift scales with the box");
        assert!(g.contains("volume=volume='if(lt((t*30),0),1.000000000"), "volume keyframes");
        // setpts moves to the timeline before the per-frame filters.
        let i_set = g.find("setpts=PTS+30/(30*TB)").unwrap();
        let i_rot = g.find("rotate=a=").unwrap();
        assert!(i_set < i_rot);
    }

    #[test]
    fn compiles_effects_and_fill() {
        let mut p = plan();
        let v = &mut p.video[0];
        v.effects = Some(Effects {
            key: Some(ChromaKey { color: "#00b140".into(), similarity: 0.13, blend: 0.05, spill: Some("green".into()) }),
            lut: Some(Lut { path: "look.cube".into(), intensity: 0.7 }),
            gains: Some([1.1, 1.0, 0.9]),
            saturation: Some(1.4),
            curve: Some(Curve { gain: 1.0, contrast: 1.2, highlights: 0.0, shadows: 0.1, whites: 0.05, blacks: -0.05, brilliance: 0.1, fade: 0.2 }),
            vignette: 0.55,
            sharpen: 0.6,
            clarity: 0.0,
            mask: Some(Image { png_base64: None, png_path: Some("m.png".into()) }),
        });
        let mut fill = video_layer();
        fill.blur_fill = Some(BlurFill { small: Size { w: 136, h: 240 }, sigma: 6.8 });
        fill.size = Size { w: 3414, h: 1920 };
        fill.rect = Rect { x: -1166, y: 0, w: 3414, h: 1920 };
        p.video.insert(0, fill);
        let c = compile_graph(&p);
        let g = &c.graph;
        // Same numbers as `keyYuv` in look.ts (asserted in batchA.test.ts too).
        assert_eq!(key_yuv("#00b140"), [111, 105, 58]);
        let [y, u, vv] = key_yuv("#00b140");
        assert!(g.contains(&format!("chromakey=color=0x{y:02x}{u:02x}{vv:02x}:similarity=0.130000:blend=0.050000:yuv=1,alphaextract")), "{g}");
        assert!(g.contains("unsharp=lx=5:ly=5:la=0.6000:cx=5:cy=5:ca=0[L1_"), "sharpened before the key's alpha is merged back");
        assert!(g.contains("alphamerge,format=gbrap,despill=type=green:mix=0.5:expand=0,lut3d=file=lut_1.cube:interp=trilinear"));
        assert!(g.contains("colorchannelmixer=rr=1.100000:gg=1.000000:bb=0.900000"));
        assert!(g.contains("lutrgb=r='st(0,val/255*1.000000000)"));
        assert!(g.contains("blend=c0_mode=multiply"), "vignette");
        assert!(g.contains("maskedmerge=planes=8"), "mask");
        assert!(g.contains("scale=136:240:flags=area,gblur=sigma=6.8000,scale=3414:1920:flags=bilinear"), "blurred fill");
        // fill + layer + mask PNG + audio + overlay
        assert_eq!(c.args.iter().filter(|a| a.to_string_lossy() == "-i").count(), 5);
    }

    #[test]
    fn videotoolbox_args() {
        let mut p = plan();
        p.output.encoder = "hevc_videotoolbox".into();
        p.output.bitrate_mbps = None;
        let a = args_of(&compile_graph(&p));
        assert!(a.windows(2).any(|w| w == ["-c:v", "hevc_videotoolbox"]));
        assert!(a.windows(2).any(|w| w[0] == "-b:v" && w[1].ends_with('M')));
        assert!(a.windows(2).any(|w| w == ["-tag:v", "hvc1"]));
        assert!(a.windows(2).any(|w| w == ["-pix_fmt", "yuv420p"]));
        p.output.encoder = "h264_videotoolbox".into();
        p.output.bitrate_mbps = Some(8.0);
        let a = args_of(&compile_graph(&p));
        assert!(a.windows(2).any(|w| w == ["-b:v", "8.00M"]));
        assert!(a.windows(2).any(|w| w == ["-profile:v", "high"]));
        assert!(!a.iter().any(|x| x == "hvc1"));
    }

    #[test]
    fn compiles_output_options() {
        let mut p = plan();
        p.output.range = Some(TickRange { start_ticks: 60, end_ticks: 240 });
        p.output.fps = 60;
        p.output.encoder = "hevc_nvenc".into();
        p.output.bitrate_mbps = Some(12.0);
        let c = compile_graph(&p);
        assert!(c.graph.contains("trim=end_frame=240,setpts"), "canvas ends with the range");
        assert!(c.graph.contains("trim=start_frame=60,setpts=PTS-STARTPTS,fps=60:round=near,tpad=stop=-1:stop_mode=clone,trim=end_frame=360,format=yuv420p[vout]"));
        assert!(c.graph.contains("atrim=start_sample=96000"));
        let a = args_of(&c);
        assert!(a.windows(2).any(|w| w == ["-c:v", "hevc_nvenc"]));
        assert!(a.windows(2).any(|w| w == ["-b:v", "12.00M"]));
        assert!(a.windows(2).any(|w| w == ["-tag:v", "hvc1"]));
        assert!(a.windows(2).any(|w| w == ["-r", "60"]));
        assert_eq!(p.out_frames(), 360);

        let mut au = plan();
        au.output.format = "mp3".into();
        au.output.path = "out.mp3".into();
        au.video.clear();
        au.overlays.clear();
        let c = compile_graph(&au);
        assert!(!c.graph.contains("[vout]") && !c.graph.contains("color=c="), "no picture");
        let a = args_of(&c);
        assert!(a.windows(2).any(|w| w == ["-c:a", "libmp3lame"]));
        assert!(!a.contains(&"-c:v".to_string()));
    }

    #[test]
    fn rejects_bad_plans() {
        let mut p = plan();
        p.output.path = "out.mov".into();
        assert!(p.validate().is_err());
        let mut p = plan();
        p.video[0].end_ticks = 400;
        assert!(p.validate().is_err());
        let mut p = plan();
        p.fps = 29;
        assert!(p.validate().is_err());
        let mut p = plan();
        p.audio[0].volume = 4.5;
        assert!(p.validate().is_err(), "more than +12 dB");
        let mut p = plan();
        p.video[0].rate = 20.0;
        assert!(p.validate().is_err());
        let mut p = plan();
        p.video[0].trans_in = Some(Transition { kind: "spin".into(), direction: "left".into(), duration_ticks: 10 });
        assert!(p.validate().is_err());
        let mut p = plan();
        p.video[0].rect.x = 1;
        assert!(p.validate().is_err(), "placement must be on even pixels");
        let mut p = plan();
        p.output.encoder = "evil".into();
        assert!(p.validate().is_err(), "unknown encoder");
        let mut p = plan();
        p.output.format = "mp3".into();
        p.output.path = "a.mp3".into();
        assert!(p.validate().is_err(), "audio-only export with picture layers");
        let mut p = plan();
        p.audio[0].volume_keys = Some(vec![kf(10, 1.0, "linear"), kf(5, 1.0, "linear")]);
        assert!(p.validate().is_err(), "keyframes out of order");
        let mut p = plan();
        p.output.range = Some(TickRange { start_ticks: 100, end_ticks: 100 });
        assert!(p.validate().is_err(), "empty range");
        let mut p = plan();
        p.video[0].effects = Some(Effects { gains: Some([9.0, 1.0, 1.0]), ..look() });
        assert!(p.validate().is_err(), "gain out of range");
        let mut p = plan();
        p.adjust = vec![AdjustLayer { start_ticks: 0, end_ticks: 10, effects: Effects { key: Some(ChromaKey { color: "#00ff00".into(), similarity: 0.1, blend: 0.0, spill: None }), ..look() } }];
        assert!(p.validate().is_err(), "adjustment layers have no key");
        let mut p = plan();
        p.output.format = "gif".into();
        p.output.path = "a.gif".into();
        p.output.fps = 30;
        assert!(p.validate().is_err(), "GIF frame rates are 10/15/20");
    }

    #[test]
    fn compiles_adjustment_layers_canvas_colour_and_gif() {
        let mut p = plan();
        p.adjust = vec![AdjustLayer {
            start_ticks: 30,
            end_ticks: 90,
            effects: Effects { saturation: Some(0.0), clarity: 0.4, vignette: -0.5, lut: Some(Lut { path: "x.cube".into(), intensity: 1.0 }), ..look() },
        }];
        let mut canvas = video_layer();
        canvas.kind = "color".into();
        canvas.path = String::new();
        canvas.color = Some("#ff8800".into());
        canvas.rect = Rect { x: 0, y: 0, w: 1080, h: 1920 };
        canvas.size = Size { w: 1080, h: 1920 };
        p.video.insert(0, canvas);
        let c = compile_graph(&p);
        let g = &c.graph;
        assert!(g.contains("color=c=0xff8800:s=1080x1920:r=30,trim=end_frame=90,setpts=PTS-STARTPTS,format=yuva420p,fade=t=in:s=0:n=10:alpha=1"), "canvas colour fades in with its clip: {g}");
        let en = ":enable='between(floor(t*30+0.5),30,89)'";
        assert!(g.contains(&format!("unsharp=lx=13:ly=13:la=0.4000:cx=5:cy=5:ca=0{en},{EXACT_SCALE},format=gbrp,lut3d=file=adjust_lut_0.cube:interp=trilinear{en}")), "{g}");
        assert!(g.contains(&format!("{EXACT_SCALE},format=yuv420p[adj0]")), "back to YUV without darkening: {g}");
        assert!(g.contains("blend=c0_mode=screen"), "a negative vignette lightens");
        assert!(g.contains("format=gbrp,loop=loop=-1"), "the vignette image matches the base format");
        assert_eq!(c.args.iter().filter(|a| a.to_string_lossy() == "-i").count(), 3, "the canvas colour needs no input");

        let mut gp = plan();
        gp.output.format = "gif".into();
        gp.output.path = "clip.gif".into();
        gp.output.fps = 15;
        let c = compile_graph(&gp);
        assert!(c.graph.contains("fps=15:round=near,tpad=stop=-1:stop_mode=clone,trim=end_frame=150,split[gifa][gifb]"));
        assert!(c.graph.contains("paletteuse=dither=sierra2_4a[vout]"));
        assert!(!c.graph.contains("anullsrc") && !c.graph.contains("amix"), "a GIF has no sound");
        let a = args_of(&c);
        assert!(a.windows(2).any(|w| w == ["-f", "gif"]) && !a.contains(&"[aout]".to_string()));
    }

    #[test]
    fn atempo_stages() {
        assert_eq!(atempo_chain(1.0, 9), Vec::<String>::new());
        assert_eq!(atempo_chain(0.1, 9), vec!["atempo=0.5", "atempo=0.5", "atempo=0.5", "atempo=0.800000"]);
        assert_eq!(atempo_chain(8.0, 6), vec!["atempo=2", "atempo=2", "atempo=2.000000"]);
        assert_eq!(atempo_chain(8.0, 9), vec!["atempo=8.000000"]);
    }
}
