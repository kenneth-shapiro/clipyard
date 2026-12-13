//! Tauri commands: a thin, validating bridge between the webview and `clipyard-core`.

use clipyard_core::ffmpeg::{self, EncoderSupport, FfmpegTools};
use clipyard_core::lut::{self, Lut};
use clipyard_core::media::{self, MediaInfo};
use clipyard_core::plan::RenderPlan;
use clipyard_core::render::{self, RenderOutcome};
use clipyard_core::samples::{self, SampleSet};
use clipyard_core::speech::{self, SpeechStatus, TranscribeOptions, Transcript};
use clipyard_core::{project_io, CoreError};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;

const MAX_PROJECT_BYTES: u64 = 50 * 1024 * 1024;
const MAX_IMPORT_BATCH: usize = 200;
const MAX_THUMB_BATCH: usize = 1000;

#[derive(Default)]
pub struct AppState {
    tools: Mutex<Option<FfmpegTools>>,
    encoders: Mutex<Option<EncoderSupport>>,
    jobs: Mutex<HashMap<String, Arc<AtomicBool>>>,
    outputs: Mutex<HashSet<PathBuf>>,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    ffmpeg_path: Option<String>,
}

fn dir_or_err(r: tauri::Result<PathBuf>, what: &str) -> Result<PathBuf, CoreError> {
    let p = r.map_err(|e| CoreError::Io(format!("Couldn't find the {what} folder: {e}")))?;
    std::fs::create_dir_all(&p).map_err(|e| CoreError::from_io(&e, &format!("create the {what} folder")))?;
    Ok(p)
}

fn cache_dir(app: &AppHandle) -> Result<PathBuf, CoreError> {
    dir_or_err(app.path().app_cache_dir(), "cache")
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, CoreError> {
    dir_or_err(app.path().app_data_dir(), "app data")
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, CoreError> {
    Ok(dir_or_err(app.path().app_config_dir(), "settings")?.join("settings.json"))
}

fn load_settings(app: &AppHandle) -> Settings {
    settings_path(app)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

/// Let the webview load exactly this file through the asset protocol. Access is granted file by
/// file (media the user picked, plus the thumbnails and preview copies Clipyard made for it); a
/// folder-wide grant on the cache folder proved unreliable and would also expose more than needed.
fn allow(app: &AppHandle, path: &Path) {
    let _ = app.asset_protocol_scope().allow_file(path);
}

/// Grant the cached poster, filmstrip and waveform of a media file, when they exist.
fn allow_thumbs(app: &AppHandle, thumb: &Option<String>, strip: &Option<String>, wave: &Option<String>) {
    for p in [thumb, strip, wave].into_iter().flatten() {
        if Path::new(p).is_file() {
            allow(app, Path::new(p));
        }
    }
}

fn tools(app: &AppHandle) -> Result<FfmpegTools, CoreError> {
    let state = app.state::<AppState>();
    if let Some(t) = state.tools.lock().unwrap().clone() {
        return Ok(t);
    }
    let settings = load_settings(app);
    let found = match settings.ffmpeg_path.as_deref() {
        Some(p) => ffmpeg::locate(Some(Path::new(p))).or_else(|_| ffmpeg::locate(None)),
        None => ffmpeg::locate(None),
    }?;
    *state.tools.lock().unwrap() = Some(found.clone());
    Ok(found)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    version: String,
    cache_dir: String,
    data_dir: String,
    /// True only in debug builds and `test-hooks` builds; the UI exposes its automation hooks then.
    test_hooks: bool,
}

#[tauri::command]
pub fn app_info(app: AppHandle) -> Result<AppInfo, CoreError> {
    Ok(AppInfo {
        version: app.package_info().version.to_string(),
        cache_dir: cache_dir(&app)?.to_string_lossy().to_string(),
        data_dir: data_dir(&app)?.to_string_lossy().to_string(),
        test_hooks: clipyard_core::testing::ENABLED,
    })
}

#[tauri::command]
pub async fn ffmpeg_status(app: AppHandle, refresh: bool) -> Result<FfmpegTools, CoreError> {
    tauri::async_runtime::spawn_blocking(move || {
        if refresh {
            *app.state::<AppState>().tools.lock().unwrap() = None;
        }
        tools(&app)
    })
    .await
    .map_err(|e| CoreError::Io(e.to_string()))?
}

/// Which export encoders work on this machine (probed once per FFmpeg, then cached).
#[tauri::command]
pub async fn export_encoders(app: AppHandle) -> Result<EncoderSupport, CoreError> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(e) = app.state::<AppState>().encoders.lock().unwrap().clone() {
            return Ok(e);
        }
        let t = tools(&app)?;
        let found = ffmpeg::probe_encoders(&t);
        *app.state::<AppState>().encoders.lock().unwrap() = Some(found.clone());
        Ok(found)
    })
    .await
    .map_err(|e| CoreError::Io(e.to_string()))?
}

/// Read a `.cube` LUT for the preview (the export reads the file again itself).
#[tauri::command]
pub async fn load_lut(path: String) -> Result<Lut, CoreError> {
    require_ext(&path, &["cube"])?;
    tauri::async_runtime::spawn_blocking(move || lut::load_cube(Path::new(&path)))
        .await
        .map_err(|e| CoreError::Io(e.to_string()))?
}

#[tauri::command]
pub async fn set_ffmpeg_path(app: AppHandle, path: String) -> Result<FfmpegTools, CoreError> {
    tauri::async_runtime::spawn_blocking(move || {
        let found = ffmpeg::locate(Some(Path::new(&path)))?;
        let settings = Settings { ffmpeg_path: Some(found.ffmpeg.to_string_lossy().to_string()) };
        let text = serde_json::to_vec_pretty(&settings).unwrap_or_default();
        project_io::write_atomic(&settings_path(&app)?, &text, "save settings")?;
        *app.state::<AppState>().tools.lock().unwrap() = Some(found.clone());
        *app.state::<AppState>().encoders.lock().unwrap() = None;
        Ok(found)
    })
    .await
    .map_err(|e| CoreError::Io(e.to_string()))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum ImportResult {
    Ok { info: MediaInfo },
    Error { path: String, kind: String, message: String },
}

#[tauri::command]
pub async fn import_media(app: AppHandle, paths: Vec<String>) -> Result<Vec<ImportResult>, CoreError> {
    if paths.len() > MAX_IMPORT_BATCH {
        return Err(CoreError::Invalid(format!("Import at most {MAX_IMPORT_BATCH} files at a time.")));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let t = tools(&app)?;
        let cache = cache_dir(&app)?;
        let mut out = Vec::with_capacity(paths.len());
        for p in paths {
            let path = PathBuf::from(&p);
            match media::import(&t, &path, &cache) {
                Ok(info) => {
                    allow(&app, &path);
                    allow_thumbs(&app, &info.thumb_path, &info.strip_path, &info.wave_path);
                    out.push(ImportResult::Ok { info });
                }
                Err(e) => out.push(ImportResult::Error { path: p, kind: e.kind().into(), message: e.to_string() }),
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| CoreError::Io(e.to_string()))?
}

fn register_job(app: &AppHandle, id: &str) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    app.state::<AppState>().jobs.lock().unwrap().insert(id.to_string(), flag.clone());
    flag
}

fn finish_job(app: &AppHandle, id: &str) {
    app.state::<AppState>().jobs.lock().unwrap().remove(id);
}

/// Make (or reuse) the copy the preview plays; `None` when the preview plays the original.
#[tauri::command]
pub async fn start_proxy(app: AppHandle, job_id: String, info: MediaInfo) -> Result<Option<String>, CoreError> {
    let cancel = register_job(&app, &job_id);
    let app2 = app.clone();
    let id2 = job_id.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let t = tools(&app2)?;
        let cache = cache_dir(&app2)?;
        let mut last = Instant::now();
        let p = media::make_proxy(&t, &info, &cache, &cancel, |progress| {
            if last.elapsed().as_millis() > 200 || progress >= 1.0 {
                last = Instant::now();
                let _ = app2.emit("proxy-progress", json!({ "jobId": id2, "progress": progress }));
            }
        })?;
        if let Some(p) = &p {
            allow(&app2, p);
        }
        Ok(p.map(|p| p.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| CoreError::Io(e.to_string()))?;
    finish_job(&app, &job_id);
    res
}

/// Build (or reuse) a reversed or noise-reduced copy of a media file. Progress is reported on the
/// same `proxy-progress` event as preview copies.
#[tauri::command]
pub async fn start_variant(app: AppHandle, job_id: String, info: MediaInfo, variant: String) -> Result<String, CoreError> {
    if !["reverse", "denoise1", "denoise2", "denoise3"].contains(&variant.as_str()) {
        return Err(CoreError::Invalid(format!("Unknown media variant “{variant}”.")));
    }
    if !Path::new(&info.path).is_file() {
        return Err(CoreError::NotFound(format!("{} is missing. Relink it first.", info.name)));
    }
    let cancel = register_job(&app, &job_id);
    let app2 = app.clone();
    let id2 = job_id.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let t = tools(&app2)?;
        let cache = cache_dir(&app2)?;
        let mut last = Instant::now();
        let p = media::make_variant(&t, &info, &cache, &variant, &cancel, |progress| {
            if last.elapsed().as_millis() > 200 || progress >= 1.0 {
                last = Instant::now();
                let _ = app2.emit("proxy-progress", json!({ "jobId": id2, "progress": progress }));
            }
        })?;
        allow(&app2, &p);
        Ok(p.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| CoreError::Io(e.to_string()))?;
    finish_job(&app, &job_id);
    res
}

/// Integrated loudness (LUFS) of a stretch of a media file's sound; null when silent.
#[tauri::command]
pub async fn measure_loudness(app: AppHandle, path: String, start_sec: f64, duration_sec: f64) -> Result<Option<f64>, CoreError> {
    if !start_sec.is_finite() || !duration_sec.is_finite() || duration_sec <= 0.0 || duration_sec > 4.0 * 3600.0 {
        return Err(CoreError::Invalid("That stretch of media can't be measured.".into()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let t = tools(&app)?;
        media::measure_loudness(&t, Path::new(&path), start_sec, duration_sec)
    })
    .await
    .map_err(|e| CoreError::Io(e.to_string()))?
}

#[tauri::command]
pub fn cancel_job(state: State<'_, AppState>, job_id: String) -> bool {
    match state.jobs.lock().unwrap().get(&job_id) {
        Some(flag) => {
            flag.store(true, Ordering::SeqCst);
            true
        }
        None => false,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathCheck {
    id: String,
    local_path: String,
    relative_path: Option<String>,
    project_dir: Option<String>,
    proxy_path: Option<String>,
    kind: Option<String>,
    #[serde(default)]
    has_audio: bool,
    thumb_path: Option<String>,
    strip_path: Option<String>,
    wave_path: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathCheckResult {
    id: String,
    /// "ok" | "moved" (found via relative path) | "missing"
    status: &'static str,
    resolved_path: Option<String>,
    /// False when the preview copy is gone or was made with older rules (the 540p copies), so
    /// it should be rebuilt.
    proxy_ok: bool,
    /// False when the cached poster/filmstrip/waveform is gone and should be rebuilt.
    thumbs_ok: bool,
}

fn is_file(p: &Option<String>) -> bool {
    p.as_deref().map(|p| Path::new(p).is_file()).unwrap_or(false)
}

/// Detect missing media after opening a project; also grants the webview access to found files.
#[tauri::command]
pub fn check_paths(app: AppHandle, items: Vec<PathCheck>) -> Vec<PathCheckResult> {
    items
        .into_iter()
        .map(|it| {
            let proxy_ok = is_file(&it.proxy_path) && it.proxy_path.as_deref().is_some_and(|p| media::is_current_proxy(Path::new(p)));
            if let Some(p) = it.proxy_path.as_deref().filter(|_| proxy_ok) {
                allow(&app, Path::new(p));
            }
            // Waveforms drawn by older versions (thin and hard to see) are redrawn too.
            let wave_ok = |p: &Option<String>| is_file(p) && p.as_deref().is_some_and(|p| media::is_current_wave(Path::new(p)));
            let thumbs_ok = match it.kind.as_deref() {
                Some("audio") => wave_ok(&it.strip_path),
                // A video with sound also needs its waveform (shown under the clip, and when the sound is detached).
                Some("video") => is_file(&it.thumb_path) && is_file(&it.strip_path) && (!it.has_audio || wave_ok(&it.wave_path)),
                Some("image") => is_file(&it.thumb_path) && is_file(&it.strip_path),
                _ => true,
            };
            allow_thumbs(&app, &it.thumb_path, &it.strip_path, &it.wave_path);
            let abs = PathBuf::from(&it.local_path);
            if abs.is_file() {
                allow(&app, &abs);
                return PathCheckResult { id: it.id, status: "ok", resolved_path: Some(it.local_path), proxy_ok, thumbs_ok };
            }
            if let (Some(rel), Some(dir)) = (it.relative_path.as_deref(), it.project_dir.as_deref()) {
                let candidate = Path::new(dir).join(rel);
                if candidate.is_file() {
                    let c = candidate.canonicalize().unwrap_or(candidate);
                    let shown = c.to_string_lossy().trim_start_matches(r"\\?\").to_string();
                    allow(&app, Path::new(&shown));
                    return PathCheckResult { id: it.id, status: "moved", resolved_path: Some(shown), proxy_ok, thumbs_ok };
                }
            }
            PathCheckResult { id: it.id, status: "missing", resolved_path: None, proxy_ok, thumbs_ok }
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbRequest {
    id: String,
    path: String,
    kind: String,
    #[serde(default)]
    has_audio: bool,
    duration_sec: f64,
    hash: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbResult {
    id: String,
    thumb_path: Option<String>,
    strip_path: Option<String>,
    wave_path: Option<String>,
}

/// Rebuild thumbnails, filmstrips and waveforms missing from the cache (it was cleared, or the
/// project was made on another computer), and let the webview load the new files.
#[tauri::command]
pub async fn ensure_thumbnails(app: AppHandle, items: Vec<ThumbRequest>) -> Result<Vec<ThumbResult>, CoreError> {
    if items.len() > MAX_THUMB_BATCH {
        return Err(CoreError::Invalid(format!("Rebuild at most {MAX_THUMB_BATCH} thumbnails at a time.")));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let t = tools(&app)?;
        let cache = cache_dir(&app)?;
        Ok(items
            .into_iter()
            .filter(|it| matches!(it.kind.as_str(), "video" | "image" | "audio") && Path::new(&it.path).is_file())
            .map(|it| {
                let th = media::ensure_thumbnails(&t, Path::new(&it.path), &it.kind, it.has_audio, it.duration_sec, &it.hash, &cache);
                allow_thumbs(&app, &th.thumb_path, &th.strip_path, &th.wave_path);
                ThumbResult { id: it.id, thumb_path: th.thumb_path, strip_path: th.strip_path, wave_path: th.wave_path }
            })
            .collect())
    })
    .await
    .map_err(|e| CoreError::Io(e.to_string()))?
}

fn require_ext(path: &str, exts: &[&str]) -> Result<(), CoreError> {
    let lower = path.to_lowercase();
    if exts.iter().any(|e| lower.ends_with(&format!(".{e}"))) {
        Ok(())
    } else {
        Err(CoreError::Invalid(format!("Expected a file ending in {}.", exts.iter().map(|e| format!(".{e}")).collect::<Vec<_>>().join(" or "))))
    }
}

#[tauri::command]
pub fn save_project_file(path: String, contents: String) -> Result<(), CoreError> {
    require_ext(&path, &["clipyard"])?;
    if contents.len() as u64 > MAX_PROJECT_BYTES {
        return Err(CoreError::Invalid("The project is too large to save.".into()));
    }
    project_io::write_atomic(Path::new(&path), contents.as_bytes(), "save the project")
}

#[tauri::command]
pub fn load_project_file(path: String) -> Result<String, CoreError> {
    require_ext(&path, &["clipyard", "json"])?;
    project_io::read_text_limited(Path::new(&path), MAX_PROJECT_BYTES, "open the project")
}

/// Where new projects go unless the user picks another folder: `Videos\Clipyard Projects`
/// (Documents, then the home folder, when there's no Videos folder). The test build keeps its
/// projects in its own data folder so test runs never fill the user's Videos folder.
#[tauri::command]
pub fn default_projects_folder(app: AppHandle) -> Result<String, CoreError> {
    if cfg!(feature = "test-hooks") {
        return Ok(data_dir(&app)?.join("test-projects").to_string_lossy().into_owned());
    }
    let p = app.path();
    let base = p
        .video_dir()
        .or_else(|_| p.document_dir())
        .or_else(|_| p.home_dir())
        .map_err(|e| CoreError::Io(format!("Couldn't find a folder for projects: {e}")))?;
    Ok(base.join("Clipyard Projects").to_string_lossy().into_owned())
}

/// Make a new folder for a project in `root` and return the project file's path inside it.
#[tauri::command]
pub fn create_project_folder(root: String, name: String) -> Result<String, CoreError> {
    let path = project_io::create_project_folder(Path::new(&root), &name)?;
    Ok(path.to_string_lossy().into_owned())
}

fn autosave_path(app: &AppHandle) -> Result<PathBuf, CoreError> {
    // The test build recovers (and clears) its own file, never the user's.
    let name = if cfg!(feature = "test-hooks") { "autosave-test.clipyard" } else { "autosave.clipyard" };
    Ok(data_dir(app)?.join(name))
}

#[tauri::command]
pub fn write_autosave(app: AppHandle, contents: String) -> Result<(), CoreError> {
    if contents.len() as u64 > MAX_PROJECT_BYTES {
        return Err(CoreError::Invalid("The project is too large to autosave.".into()));
    }
    project_io::write_atomic(&autosave_path(&app)?, contents.as_bytes(), "autosave your changes")
}

#[tauri::command]
pub fn read_autosave(app: AppHandle) -> Result<Option<String>, CoreError> {
    let p = autosave_path(&app)?;
    if !p.is_file() {
        return Ok(None);
    }
    project_io::read_text_limited(&p, MAX_PROJECT_BYTES, "read the recovery file").map(Some)
}

#[tauri::command]
pub fn clear_autosave(app: AppHandle) -> Result<(), CoreError> {
    let p = autosave_path(&app)?;
    if p.is_file() {
        std::fs::remove_file(&p).map_err(|e| CoreError::from_io(&e, "clear the recovery file"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn read_text_file(path: String, max_bytes: u64) -> Result<String, CoreError> {
    require_ext(&path, &["srt"])?;
    project_io::read_text_limited(Path::new(&path), max_bytes.min(10 * 1024 * 1024), "read the captions file")
}

#[tauri::command]
pub fn write_text_file(path: String, contents: String) -> Result<(), CoreError> {
    require_ext(&path, &["srt"])?;
    project_io::write_atomic(Path::new(&path), contents.as_bytes(), "save the captions file")
}

/// Which of these export destinations already exist (so the export dialog can ask before
/// replacing them). Only export file types are checked.
#[tauri::command]
pub fn export_targets_exist(paths: Vec<String>) -> Result<Vec<bool>, CoreError> {
    paths
        .iter()
        .map(|p| {
            require_ext(p, &["mp4", "mp3", "wav", "m4a", "gif", "srt"])?;
            Ok(Path::new(p).is_file())
        })
        .collect()
}

/// Whether a folder exists (the export dialog's "Export to" field).
#[tauri::command]
pub fn folder_exists(path: String) -> bool {
    Path::new(&path).is_dir()
}

#[tauri::command]
pub async fn start_render(app: AppHandle, job_id: String, plan: RenderPlan) -> Result<RenderOutcome, CoreError> {
    let cancel = register_job(&app, &job_id);
    let app2 = app.clone();
    let id2 = job_id.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let t = tools(&app2)?;
        let work = cache_dir(&app2)?.join("jobs").join(&id2);
        let mut last = Instant::now();
        let mut last_p = -1.0;
        let outcome = render::render(&t, &plan, &work, &cancel, |p| {
            if last.elapsed().as_millis() >= 150 || p >= 1.0 || p - last_p > 0.05 {
                last = Instant::now();
                last_p = p;
                let _ = app2.emit("render-progress", json!({ "jobId": id2, "progress": p }));
            }
        })?;
        app2.state::<AppState>().outputs.lock().unwrap().insert(PathBuf::from(&outcome.output_path));
        Ok(outcome)
    })
    .await
    .map_err(|e| CoreError::Io(e.to_string()))?;
    finish_job(&app, &job_id);
    res
}

/// Where the speech engine and models live: the local (not roaming) app data folder, since the
/// models are large.
fn speech_dir(app: &AppHandle) -> Result<PathBuf, CoreError> {
    Ok(dir_or_err(app.path().app_local_data_dir(), "app data")?.join("speech"))
}

/// Job ids name working folders, so only plain ids are accepted.
fn check_job_id(id: &str) -> Result<(), CoreError> {
    if !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        Ok(())
    } else {
        Err(CoreError::Invalid("Bad job id.".into()))
    }
}

/// Whether the speech engine and each speech model are downloaded.
#[tauri::command]
pub fn speech_status(app: AppHandle) -> Result<SpeechStatus, CoreError> {
    Ok(speech::status(&speech_dir(&app)?))
}

/// Download the speech engine (when missing) and a speech model, checking each against its pin.
/// Progress (0–1 over both downloads) is reported on `speech-progress`.
#[tauri::command]
pub async fn install_speech(app: AppHandle, job_id: String, model: String) -> Result<SpeechStatus, CoreError> {
    let m = speech::model(&model)?;
    let cancel = register_job(&app, &job_id);
    let app2 = app.clone();
    let id2 = job_id.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let dir = speech_dir(&app2)?;
        let before = speech::status(&dir);
        let engine_bytes = if before.engine_installed { 0 } else { speech::engine_download_size() + speech::VAD_MODEL.size };
        let model_bytes = if before.models.iter().any(|s| s.id == m.id && s.installed) { 0 } else { m.download.size };
        let share = engine_bytes as f64 / (engine_bytes + model_bytes).max(1) as f64;
        let mut last = Instant::now();
        let mut emit = |p: f64| {
            if last.elapsed().as_millis() >= 200 || p >= 1.0 {
                last = Instant::now();
                let _ = app2.emit("speech-progress", json!({ "jobId": id2, "progress": p }));
            }
        };
        speech::install_engine(&dir, &cancel, |p| emit(p * share))?;
        speech::install_model(&dir, m.id, &cancel, |p| emit(share + p * (1.0 - share)))?;
        Ok(speech::status(&dir))
    })
    .await
    .map_err(|e| CoreError::Io(e.to_string()))?;
    finish_job(&app, &job_id);
    res
}

/// Delete a downloaded speech model.
#[tauri::command]
pub fn remove_speech_model(app: AppHandle, model: String) -> Result<SpeechStatus, CoreError> {
    let dir = speech_dir(&app)?;
    speech::remove_model(&dir, &model)?;
    Ok(speech::status(&dir))
}

/// Auto captions: mix the timeline's sound (an audio-only WAV plan, built like an export), then
/// recognise the speech in it. Times in the result are from the start of the plan's range.
/// Progress (0–1) is reported on `speech-progress`.
#[tauri::command]
pub async fn start_transcription(app: AppHandle, job_id: String, plan: RenderPlan, options: TranscribeOptions) -> Result<Transcript, CoreError> {
    check_job_id(&job_id)?;
    if plan.output.format != "wav" {
        return Err(CoreError::Invalid("Auto captions need the timeline's sound as WAV.".into()));
    }
    if !speech::valid_language(&options.language) {
        return Err(CoreError::Invalid("Unknown language.".into()));
    }
    speech::model(&options.model)?;
    let cancel = register_job(&app, &job_id);
    let app2 = app.clone();
    let id2 = job_id.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let t = tools(&app2)?;
        let dir = speech_dir(&app2)?;
        let work = cache_dir(&app2)?.join("jobs").join(format!("speech-{id2}"));
        std::fs::create_dir_all(&work).map_err(|e| CoreError::from_io(&e, "create a working folder"))?;
        let mut plan = plan;
        let wav = work.join("timeline.wav");
        plan.output.path = wav.to_string_lossy().to_string();
        let mut last = Instant::now();
        let mut emit = |p: f64| {
            if last.elapsed().as_millis() >= 200 || p >= 1.0 {
                last = Instant::now();
                let _ = app2.emit("speech-progress", json!({ "jobId": id2, "progress": p }));
            }
        };
        let result = render::render(&t, &plan, &work.join("render"), &cancel, |p| emit(p * 0.08))
            .and_then(|_| speech::transcribe(&t, &dir, &wav, &work, &options, &cancel, |p| emit(0.08 + p * 0.92)));
        let _ = std::fs::remove_dir_all(&work);
        result
    })
    .await
    .map_err(|e| CoreError::Io(e.to_string()))?;
    finish_job(&app, &job_id);
    res
}

#[tauri::command]
pub async fn create_samples(app: AppHandle) -> Result<SampleSet, CoreError> {
    tauri::async_runtime::spawn_blocking(move || {
        let t = tools(&app)?;
        let dir = samples::sample_dir(&data_dir(&app)?);
        let set = samples::ensure_samples(&t, &dir)?;
        for m in &set.media {
            allow(&app, Path::new(m));
        }
        Ok(set)
    })
    .await
    .map_err(|e| CoreError::Io(e.to_string()))?
}

fn exported(state: &State<'_, AppState>, path: &str) -> Result<PathBuf, CoreError> {
    let p = PathBuf::from(path);
    if !state.outputs.lock().unwrap().contains(&p) {
        return Err(CoreError::Invalid("Only files exported in this session can be opened from here.".into()));
    }
    if !p.is_file() {
        return Err(CoreError::NotFound("The exported file was moved or deleted.".into()));
    }
    Ok(p)
}

/// Open a finished export in the system's default video player (an independent player).
#[tauri::command]
pub fn open_output(app: AppHandle, state: State<'_, AppState>, path: String) -> Result<(), CoreError> {
    let p = exported(&state, &path)?;
    app.opener()
        .open_path(p.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| CoreError::Io(format!("Couldn't open the video player: {e}")))
}

#[tauri::command]
pub fn reveal_output(app: AppHandle, state: State<'_, AppState>, path: String) -> Result<(), CoreError> {
    let p = exported(&state, &path)?;
    app.opener().reveal_item_in_dir(p).map_err(|e| CoreError::Io(format!("Couldn't open the folder: {e}")))
}

/// Show a project file in File Explorer (only `.clipyard` files that exist).
#[tauri::command]
pub fn reveal_project(app: AppHandle, path: String) -> Result<(), CoreError> {
    require_ext(&path, &["clipyard"])?;
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err(CoreError::NotFound("The project file isn't there any more.".into()));
    }
    app.opener().reveal_item_in_dir(p).map_err(|e| CoreError::Io(format!("Couldn't open the folder: {e}")))
}
