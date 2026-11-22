//! Headless access to the Clipyard render orchestrator (used by the acceptance tests).
//!
//!   clipyard-cli ffmpeg
//!   clipyard-cli probe <file>
//!   clipyard-cli samples <dir>
//!   clipyard-cli render <plan.json> [--cancel-after <seconds>]
//!   clipyard-cli verify <file.mp4>
//!   clipyard-cli sync <file.mp4>
//!   clipyard-cli save <dest> <source-file>     (atomic project write)

use clipyard_core::{analysis, ffmpeg, media, plan::RenderPlan, project_io, render, samples, CoreError};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

fn fail(e: CoreError) -> ! {
    println!("{}", serde_json::json!({ "ok": false, "error": { "kind": e.kind(), "message": e.to_string() } }));
    std::process::exit(2);
}

fn ok<T: serde::Serialize>(v: T) {
    println!("{}", serde_json::json!({ "ok": true, "result": v }));
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().map(String::as_str).unwrap_or("");
    let tools = || ffmpeg::locate(None).unwrap_or_else(|e| fail(e));
    match cmd {
        "ffmpeg" => ok(tools()),
        "probe" => {
            let t = tools();
            let cache = std::env::temp_dir().join("clipyard-cli-cache");
            ok(media::import(&t, Path::new(&args[1]), &cache).unwrap_or_else(|e| fail(e)))
        }
        "samples" => ok(samples::ensure_samples(&tools(), Path::new(&args[1])).unwrap_or_else(|e| fail(e))),
        "render" => {
            let t = tools();
            let text = std::fs::read_to_string(&args[1]).unwrap_or_else(|e| fail(CoreError::from_io(&e, "read the plan")));
            let plan: RenderPlan = serde_json::from_str(&text).unwrap_or_else(|e| fail(CoreError::Invalid(format!("Bad plan JSON: {e}"))));
            let cancel = Arc::new(AtomicBool::new(false));
            if let Some(i) = args.iter().position(|a| a == "--cancel-after") {
                let secs: f64 = args.get(i + 1).and_then(|s| s.parse().ok()).unwrap_or(1.0);
                let c = cancel.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs_f64(secs));
                    c.store(true, Ordering::SeqCst);
                });
            }
            let work = std::env::temp_dir().join(format!("clipyard-cli-job-{}", std::process::id()));
            let mut last = -1i32;
            let outcome = render::render(&t, &plan, &work, &cancel, |p| {
                let pct = (p * 100.0) as i32;
                if pct / 10 != last / 10 {
                    eprintln!("progress {pct}%");
                    last = pct;
                }
            });
            ok(outcome.unwrap_or_else(|e| fail(e)))
        }
        "verify" => ok(render::verify_output(&tools(), Path::new(&args[1])).unwrap_or_else(|e| fail(e))),
        "sync" => ok(analysis::sync_report(&tools(), Path::new(&args[1])).unwrap_or_else(|e| fail(e))),
        "save" => {
            let data = std::fs::read(&args[2]).unwrap_or_else(|e| fail(CoreError::from_io(&e, "read the source")));
            project_io::write_atomic(&PathBuf::from(&args[1]), &data, "save the project").unwrap_or_else(|e| fail(e));
            ok("saved")
        }
        _ => {
            eprintln!("usage: clipyard-cli <ffmpeg|probe|samples|render|verify|sync|save> ...");
            std::process::exit(1);
        }
    }
}
