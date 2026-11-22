//! Compile a validated RenderPlan into FFmpeg arguments and a filter_complex script.
//!
//! Timing is exact by construction:
//!  * the canvas is a `color` source trimmed to exactly `duration_ticks` frames;
//!  * each video layer is retimed by its speed, normalised to the project rate, padded and trimmed
//!    to exactly `end - start` frames, then offset with `setpts` to its start tick;
//!  * each audio layer is (time-stretched,) resampled to 48 kHz, padded and trimmed to an exact
//!    sample count, delayed by an exact number of samples and mixed over a silent bed.
//!
//! Every per-frame effect mirrors the helpers in `src/model/composition.ts` exactly: opacity and
//! fades are `fade`/`colorchannelmixer` factors, slide/push motion is an `overlay` position
//! expression, a wipe is a `crop` of a padded frame, all driven by the same smoothstep of the
//! frame number.

use crate::ffmpeg::FfmpegTools;
use crate::plan::{RenderPlan, Transition, VideoLayer};
use std::ffi::OsString;
use std::path::{Path, PathBuf};

pub const SAMPLE_RATE: u64 = 48_000;

pub struct Compiled {
    pub args: Vec<OsString>,
    pub graph: String,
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

struct Motion {
    prelude: String,
    dx: String,
    dy: String,
}

/// Slide/push offsets for a layer (expressions in timeline time), mirroring `layerOffset`.
fn motion(l: &VideoLayer, w: u32, h: u32, fps: u32) -> Motion {
    let mut m = Motion { prelude: String::new(), dx: String::new(), dy: String::new() };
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

/// Wipe edge for a layer, mirroring `wipeCut`: (axis is x?, keep the start part?, cut expression).
fn wipe(l: &VideoLayer, t: &Transition, w: u32, h: u32, fps: u32) -> (bool, bool, String) {
    let r = l.rect;
    let p = eased(2, fps, l.start_ticks as i64, t.duration_ticks);
    let cut = |size: i64, edge: String| format!("{p}2*floor(clip({edge},0,{size})/2)");
    match t.direction.as_str() {
        "right" => (true, true, cut(r.w, format!("{w}*ld(2)-({})", r.x))),
        "left" => (true, false, cut(r.w, format!("{w}*(1-ld(2))-({})", r.x))),
        "down" => (false, true, cut(r.h, format!("{h}*ld(2)-({})", r.y))),
        _ => (false, false, cut(r.h, format!("{h}*(1-ld(2))-({})", r.y))),
    }
}

pub fn compile(plan: &RenderPlan, tools: &FfmpegTools, overlay_pngs: &[PathBuf], graph_path: &Path, partial: &Path) -> Compiled {
    let fps = plan.fps;
    let (cw, ch) = (plan.width, plan.height);
    let mut args: Vec<OsString> = Vec::new();
    let mut g: Vec<String> = Vec::new();
    let mut input = 0usize;

    // Canvas + silent bed.
    let bg = plan.background.trim_start_matches('#');
    g.push(format!(
        "color=c=0x{bg}:s={cw}x{ch}:r={fps},trim=end_frame={},setpts=PTS-STARTPTS,format=yuv420p[base0]",
        plan.duration_ticks
    ));
    g.push(format!(
        "anullsrc=r={SAMPLE_RATE}:cl=stereo,atrim=end_sample={},asetpts=PTS-STARTPTS[abed]",
        samples(plan.duration_ticks, fps)
    ));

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
        let freeze = l.kind == "video" && l.rate == 0.0;
        if l.kind == "image" {
            let margin = frames as f64 / fps as f64 + 1.0;
            args.extend([os("-loop"), os("1"), os("-framerate"), os(fps.to_string()), os("-t"), os(format!("{margin:.3}"))]);
        } else {
            let span = if freeze { 2.0 / fps as f64 + 0.5 } else { frames as f64 * l.rate / fps as f64 + 1.0 };
            args.extend([os("-ss"), os(format!("{:.6}", l.src_start_sec)), os("-t"), os(format!("{span:.3}")), os("-an")]);
        }
        args.extend([os("-i"), os(&l.path)]);

        let mut chain = format!("[{input}:v]setpts=PTS-STARTPTS");
        if l.kind == "video" && !freeze && (l.rate - 1.0).abs() > 1e-9 {
            chain.push_str(&format!(",setpts=PTS/{:.6}", l.rate));
        }
        chain.push_str(&format!(",fps={fps}"));
        if freeze {
            chain.push_str(",trim=end_frame=1");
        }
        chain.push_str(&format!(
            ",tpad=stop=-1:stop_mode=clone,trim=end_frame={frames},setpts=PTS-STARTPTS,crop={}:{}:{}:{},scale={}:{}:flags=bicubic,setsar=1",
            l.crop.w, l.crop.h, l.crop.x, l.crop.y, l.size.w, l.size.h
        ));
        if l.flip_h {
            chain.push_str(",hflip");
        }
        if l.flip_v {
            chain.push_str(",vflip");
        }
        chain.push_str(",format=yuva420p");
        if l.rotation != 0.0 {
            chain.push_str(&format!(
                ",rotate=a={:.8}:ow={}:oh={}:fillcolor=black@0:bilinear=1",
                l.rotation.to_radians(),
                l.rect.w,
                l.rect.h
            ));
        }
        if l.opacity < 1.0 {
            chain.push_str(&format!(",colorchannelmixer=aa={:.6}", l.opacity));
        }
        if l.fade_in_ticks > 0 {
            chain.push_str(&format!(",fade=t=in:s=0:n={}:alpha=1", l.fade_in_ticks));
        }
        if l.fade_out_ticks > 0 {
            chain.push_str(&format!(",fade=t=out:s={}:n={}:alpha=1", frames - l.fade_out_ticks, l.fade_out_ticks));
        }
        if let Some(t) = &l.trans_in {
            if t.kind == "crossfade" {
                chain.push_str(&format!(",fade=t=in:s=0:n={}:alpha=1", t.duration_ticks));
            } else if t.is_dip() {
                chain.push_str(&format!(",fade=t=in:s={}:n=1:alpha=1", dip_half(t.duration_ticks) - 1));
            }
        }
        if let Some(t) = l.trans_out.as_ref().filter(|t| t.is_dip()) {
            chain.push_str(&format!(",fade=t=out:s={}:n=1:alpha=1", frames - t.duration_ticks + dip_half(t.duration_ticks) - 1));
        }
        chain.push_str(&format!(",setpts=PTS+{}/({fps}*TB)", l.start_ticks));

        // Placement: static, or expressions for motion and wipes (evaluated per frame on timeline time).
        let m = motion(l, cw, ch, fps);
        let (mut x_expr, mut y_expr) = (format!("{}{}", l.rect.x, m.dx), format!("{}{}", l.rect.y, m.dy));
        let prelude = m.prelude.clone();
        if let Some(t) = l.trans_in.as_ref().filter(|t| t.kind == "wipe") {
            let (axis_x, keep_start, cut) = wipe(l, t, cw, ch, fps);
            let (bw, bh) = (l.rect.w, l.rect.h);
            // Pad to double size with transparency, crop a moving window, and shift the placement
            // back so the picture itself stays put: only its visible part changes.
            match (axis_x, keep_start) {
                (true, true) => {
                    chain.push_str(&format!(",pad=w={}:h={bh}:x={bw}:y=0:color=black@0,crop=w={bw}:h={bh}:x='{cut}':y=0", bw * 2));
                    x_expr = format!("{x_expr}+({cut})-{bw}");
                }
                (true, false) => {
                    chain.push_str(&format!(",pad=w={}:h={bh}:x=0:y=0:color=black@0,crop=w={bw}:h={bh}:x='{cut}':y=0", bw * 2));
                    x_expr = format!("{x_expr}+({cut})");
                }
                (false, true) => {
                    chain.push_str(&format!(",pad=w={bw}:h={}:x=0:y={bh}:color=black@0,crop=w={bw}:h={bh}:x=0:y='{cut}'", bh * 2));
                    y_expr = format!("{y_expr}+({cut})-{bh}");
                }
                (false, false) => {
                    chain.push_str(&format!(",pad=w={bw}:h={}:x=0:y=0:color=black@0,crop=w={bw}:h={bh}:x=0:y='{cut}'", bh * 2));
                    y_expr = format!("{y_expr}+({cut})");
                }
            }
        }
        chain.push_str(&format!("[v{i}]"));
        g.push(chain);
        let place = |e: &str| if e.chars().all(|c| c.is_ascii_digit() || c == '-') { e.to_string() } else { format!("'{prelude}{e}'") };
        g.push(format!(
            "[{base}][v{i}]overlay=x={}:y={}:eof_action=pass:repeatlast=0[{next}]",
            place(&x_expr),
            place(&y_expr)
        ));
        base = next;
        input += 1;
    }

    // Audio layers.
    let mut mix_inputs = vec!["[abed]".to_string()];
    for (i, l) in plan.audio.iter().enumerate() {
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
        chain.push_str(&format!(",apad,atrim=end_sample={n},asetpts=PTS-STARTPTS,volume={:.5}", l.volume));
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

    // Text overlays and captions (PNG rasterised by the UI's shared text renderer).
    for (j, (o, png)) in plan.overlays.iter().zip(overlay_pngs).enumerate() {
        let frames = o.end_ticks - o.start_ticks;
        let margin = frames as f64 / fps as f64 + 1.0;
        args.extend([os("-loop"), os("1"), os("-framerate"), os(fps.to_string()), os("-t"), os(format!("{margin:.3}")), os("-i"), png.as_os_str().to_owned()]);
        g.push(format!(
            "[{input}:v]format=rgba,trim=end_frame={frames},setpts=PTS-STARTPTS+{}/({fps}*TB)[t{j}]",
            o.start_ticks
        ));
        let next = format!("tb{j}");
        g.push(format!("[{base}][t{j}]overlay=x={}:y={}:eof_action=pass:repeatlast=0:format=auto[{next}]", o.x, o.y));
        base = next;
        input += 1;
    }

    g.push(format!("[{base}]format=yuv420p[vout]"));
    g.push(format!(
        "{}amix=inputs={}:duration=first:dropout_transition=0:normalize=0[aout]",
        mix_inputs.join(""),
        mix_inputs.len()
    ));

    // Filter script: FFmpeg 7+ reads option values from files with the `-/option` prefix.
    if tools.major >= 7 {
        args.push(os("-/filter_complex"));
    } else {
        args.push(os("-filter_complex_script"));
    }
    args.push(graph_path.as_os_str().to_owned());
    args.extend([os("-map"), os("[vout]"), os("-map"), os("[aout]")]);
    if tools.video_encoder == "libx264" {
        args.extend([
            os("-c:v"),
            os("libx264"),
            os("-preset"),
            os(&plan.output.preset),
            os("-crf"),
            os(plan.output.crf.to_string()),
            os("-profile:v"),
            os("high"),
        ]);
    } else {
        args.extend([os("-c:v"), os("mpeg4"), os("-q:v"), os("3")]);
    }
    args.extend([
        os("-pix_fmt"),
        os("yuv420p"),
        os("-r"),
        os(fps.to_string()),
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
        partial.as_os_str().to_owned(),
    ]);
    Compiled { args, graph: g.join(";\n") }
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
            }],
            overlays: vec![Overlay { id: "t".into(), start_ticks: 0, end_ticks: 60, x: 10, y: 20, w: 100, h: 50, png_base64: None, png_path: Some("t.png".into()) }],
            output: Output { path: "out.mp4".into(), crf: 21, preset: "faster".into(), audio_bitrate_k: 192 },
        }
    }

    fn compile_graph(p: &RenderPlan) -> Compiled {
        p.validate().unwrap();
        compile(p, &tools(), &vec![PathBuf::from("t.png"); p.overlays.len()], Path::new("g.txt"), Path::new("o.mp4"))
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
        let args: Vec<String> = c.args.iter().map(|a| a.to_string_lossy().to_string()).collect();
        let ss = args.iter().position(|a| a == "-ss").unwrap();
        assert_eq!(args[ss + 1], "0.500000", "source in point 15 ticks = 0.5 s");
        assert!(args.contains(&"-/filter_complex".to_string()));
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
        let args: Vec<String> = c.args.iter().map(|a| a.to_string_lossy().to_string()).collect();
        let t = args.iter().position(|a| a == "-t").unwrap();
        assert_eq!(args[t + 1], "7.000", "2× needs 6 s of source for 3 s of timeline, plus margin");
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
    }

    #[test]
    fn atempo_stages() {
        assert_eq!(atempo_chain(1.0, 9), Vec::<String>::new());
        assert_eq!(atempo_chain(0.1, 9), vec!["atempo=0.5", "atempo=0.5", "atempo=0.5", "atempo=0.800000"]);
        assert_eq!(atempo_chain(8.0, 6), vec!["atempo=2", "atempo=2", "atempo=2.000000"]);
        assert_eq!(atempo_chain(8.0, 9), vec!["atempo=8.000000"]);
    }
}
