//! Compile a validated RenderPlan into FFmpeg arguments and a filter_complex script.
//!
//! Timing is exact by construction:
//!  * the canvas is a `color` source trimmed to exactly `duration_ticks` frames;
//!  * each video layer is normalised to the project rate, padded and trimmed to exactly
//!    `end - start` frames, then offset with `setpts` to its start tick;
//!  * each audio layer is resampled to 48 kHz, padded and trimmed to an exact sample count,
//!    delayed by an exact number of samples and mixed over a silent bed of the full duration.

use crate::ffmpeg::FfmpegTools;
use crate::plan::RenderPlan;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

pub const SAMPLE_RATE: u64 = 48_000;

pub struct Compiled {
    pub args: Vec<OsString>,
    pub graph: String,
}

fn sec(ticks: u64, fps: u32) -> String {
    format!("{:.6}", ticks as f64 / fps as f64)
}

pub fn samples(ticks: u64, fps: u32) -> u64 {
    // Exact for 24/25/30/60 fps at 48 kHz.
    (ticks * SAMPLE_RATE + fps as u64 / 2) / fps as u64
}

fn os<S: Into<OsString>>(s: S) -> OsString {
    s.into()
}

pub fn compile(plan: &RenderPlan, tools: &FfmpegTools, overlay_pngs: &[PathBuf], graph_path: &Path, partial: &Path) -> Compiled {
    let fps = plan.fps;
    let mut args: Vec<OsString> = Vec::new();
    let mut g: Vec<String> = Vec::new();
    let mut input = 0usize;

    // Canvas + silent bed.
    let bg = plan.background.trim_start_matches('#');
    g.push(format!(
        "color=c=0x{bg}:s={}x{}:r={fps},trim=end_frame={},setpts=PTS-STARTPTS,format=yuv420p[base0]",
        plan.width, plan.height, plan.duration_ticks
    ));
    g.push(format!(
        "anullsrc=r={SAMPLE_RATE}:cl=stereo,atrim=end_sample={},asetpts=PTS-STARTPTS[abed]",
        samples(plan.duration_ticks, fps)
    ));

    // Video layers, bottom to top.
    let mut base = "base0".to_string();
    for (i, l) in plan.video.iter().enumerate() {
        let frames = l.end_ticks - l.start_ticks;
        let margin = sec(frames, fps).parse::<f64>().unwrap_or(0.0) + 1.0;
        if l.kind == "image" {
            args.extend([os("-loop"), os("1"), os("-framerate"), os(fps.to_string()), os("-t"), os(format!("{margin:.3}"))]);
        } else {
            args.extend([os("-ss"), os(sec(l.in_ticks, fps)), os("-t"), os(format!("{margin:.3}")), os("-an")]);
        }
        args.extend([os("-i"), os(&l.path)]);
        let mut chain = format!(
            "[{input}:v]setpts=PTS-STARTPTS,fps={fps},tpad=stop=-1:stop_mode=clone,trim=end_frame={frames},setpts=PTS-STARTPTS,\
crop={}:{}:{}:{},scale={}:{}:flags=bicubic,setsar=1,format=yuva420p",
            l.crop.w, l.crop.h, l.crop.x, l.crop.y, l.rect.w, l.rect.h
        );
        if l.fade_in_ticks > 0 {
            chain.push_str(&format!(",fade=t=in:s=0:n={}:alpha=1", l.fade_in_ticks));
        }
        chain.push_str(&format!(",setpts=PTS+{}/({fps}*TB)[v{i}]", l.start_ticks));
        g.push(chain);
        let next = format!("base{}", i + 1);
        g.push(format!("[{base}][v{i}]overlay=x={}:y={}:eof_action=pass:repeatlast=0[{next}]", l.rect.x, l.rect.y));
        base = next;
        input += 1;
    }

    // Audio layers.
    let mut mix_inputs = vec!["[abed]".to_string()];
    for (i, l) in plan.audio.iter().enumerate() {
        let len = l.end_ticks - l.start_ticks;
        let margin = len as f64 / fps as f64 + 1.0;
        args.extend([os("-ss"), os(sec(l.in_ticks, fps)), os("-t"), os(format!("{margin:.3}")), os("-vn"), os("-i"), os(&l.path)]);
        let n = samples(len, fps);
        let mut chain = format!(
            "[{input}:a]asetpts=PTS-STARTPTS,aresample={SAMPLE_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=end_sample={n},asetpts=PTS-STARTPTS,volume={:.4}",
            l.volume
        );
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

    fn plan() -> RenderPlan {
        RenderPlan {
            version: 1,
            width: 1080,
            height: 1920,
            fps: 30,
            duration_ticks: 300,
            background: "#101114".into(),
            video: vec![VideoLayer {
                kind: "video".into(),
                path: "a.mp4".into(),
                start_ticks: 30,
                end_ticks: 120,
                in_ticks: 15,
                crop: Rect { x: 0, y: 0, w: 1280, h: 720 },
                rect: Rect { x: 0, y: 656, w: 1080, h: 608 },
                fade_in_ticks: 10,
            }],
            audio: vec![AudioLayer {
                path: "a.mp4".into(),
                start_ticks: 30,
                end_ticks: 120,
                in_ticks: 15,
                volume: 0.8,
                fade_in_ticks: 0,
                fade_out_ticks: 30,
            }],
            overlays: vec![Overlay { id: "t".into(), start_ticks: 0, end_ticks: 60, x: 10, y: 20, w: 100, h: 50, png_base64: None, png_path: Some("t.png".into()) }],
            output: Output { path: "out.mp4".into(), crf: 21, preset: "faster".into(), audio_bitrate_k: 192 },
        }
    }

    #[test]
    fn compiles_exact_timing() {
        let p = plan();
        p.validate().unwrap();
        let c = compile(&p, &tools(), &[PathBuf::from("t.png")], Path::new("g.txt"), Path::new("o.mp4"));
        assert!(c.graph.contains("trim=end_frame=300"), "canvas trimmed to duration");
        assert!(c.graph.contains("atrim=end_sample=480000"), "silent bed = 10 s at 48 kHz");
        assert!(c.graph.contains("trim=end_frame=90"), "layer is exactly 90 frames");
        assert!(c.graph.contains("setpts=PTS+30/(30*TB)"), "layer offset to tick 30");
        assert!(c.graph.contains("fade=t=in:s=0:n=10:alpha=1"));
        assert!(c.graph.contains("atrim=end_sample=144000"));
        assert!(c.graph.contains("afade=t=out:ss=96000:ns=48000"));
        assert!(c.graph.contains("adelay=delays=48000S:all=1"));
        assert!(c.graph.contains("amix=inputs=2:duration=first"));
        let args: Vec<String> = c.args.iter().map(|a| a.to_string_lossy().to_string()).collect();
        let ss = args.iter().position(|a| a == "-ss").unwrap();
        assert_eq!(args[ss + 1], "0.500000", "source in point 15 ticks = 0.5 s");
        assert!(args.contains(&"-/filter_complex".to_string()));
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
        p.audio[0].volume = 1.5;
        assert!(p.validate().is_err());
    }
}
