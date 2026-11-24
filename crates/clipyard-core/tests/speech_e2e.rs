//! Real speech recognition with whisper.cpp. Runs when `CLIPYARD_SPEECH_DIR` points at a speech
//! folder with the engine and the default model installed (as the app installs them); skipped
//! otherwise, since the model is a large download.

use clipyard_core::ffmpeg;
use clipyard_core::speech::{self, TranscribeOptions};
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;

#[test]
fn recognises_words_and_their_timing() {
    let Some(dir) = std::env::var_os("CLIPYARD_SPEECH_DIR").map(PathBuf::from) else {
        eprintln!("skipped: set CLIPYARD_SPEECH_DIR to a speech folder with the engine and the default model");
        return;
    };
    if !cfg!(windows) {
        eprintln!("skipped: the spoken test sentence comes from Windows' own text-to-speech");
        return;
    }
    let status = speech::status(&dir);
    assert!(status.engine_installed && status.models.iter().any(|m| m.id == speech::DEFAULT_MODEL && m.installed), "engine and default model installed in {}", dir.display());
    let tools = ffmpeg::locate(None).expect("FFmpeg");
    let work = std::env::temp_dir().join(format!("clipyard-speech-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).unwrap();
    // One second of silence, then a sentence spoken by Windows' text-to-speech.
    let said = work.join("said.wav");
    let script = format!(
        "Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile('{}'); $s.Speak('Welcome back to the channel. Today we are testing automatic captions.'); $s.Dispose()",
        said.display()
    );
    let ok = std::process::Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-Command", &script]).status().unwrap().success();
    assert!(ok && said.is_file(), "text-to-speech");
    let input = work.join("input.wav");
    let ok = ffmpeg::command(&tools.ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=22050:cl=mono:d=1", "-i"])
        .arg(&said)
        .args(["-filter_complex", "[0:a][1:a]concat=n=2:v=0:a=1[a]", "-map", "[a]"])
        .arg(&input)
        .status()
        .unwrap()
        .success();
    assert!(ok, "pad with a second of silence");

    let mut last = 0.0;
    let opts = TranscribeOptions { model: speech::DEFAULT_MODEL.into(), language: "auto".into(), hints: String::new() };
    let t = speech::transcribe(&tools, &dir, &input, &work.join("job"), &opts, &AtomicBool::new(false), |p| {
        assert!(p >= last, "progress only goes up");
        last = p;
    })
    .expect("transcribe");
    assert_eq!(last, 1.0);
    assert_eq!(t.language, "en");
    let words: Vec<_> = t.segments.iter().flat_map(|s| s.words.iter()).collect();
    let text = words.iter().map(|w| w.text.to_lowercase()).collect::<Vec<_>>().join(" ");
    for expected in ["welcome", "channel", "testing", "captions"] {
        assert!(text.contains(expected), "heard “{expected}” in: {text}");
    }
    // Words come in order, start with the sound (after the second of silence), and stay inside the
    // clip. The voice starts at about 1.09 s; each sentence's first word is checked against the
    // sound rather than the recogniser's own guess.
    assert!((950..=1250).contains(&words[0].start_ms), "the first word starts with the voice: {}", words[0].start_ms);
    // The second sentence starts at about 3.37 s, after a pause.
    let today = words.iter().find(|w| w.text.to_lowercase().starts_with("today")).expect("heard “today”");
    assert!((3200..=3600).contains(&today.start_ms), "the word after the pause is timed with the voice: {}", today.start_ms);
    assert!(words.windows(2).all(|w| w[0].start_ms <= w[1].start_ms), "words are in order");
    assert!(words.iter().all(|w| w.end_ms >= w.start_ms && w.end_ms < 9_000));
    let _ = std::fs::remove_dir_all(&work);
}
