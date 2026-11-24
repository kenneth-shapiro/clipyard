// Hide the console window in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(commands::AppState::default())
        .invoke_handler(tauri::generate_handler![
            commands::ffmpeg_status,
            commands::set_ffmpeg_path,
            commands::export_encoders,
            commands::load_lut,
            commands::import_media,
            commands::start_proxy,
            commands::start_variant,
            commands::measure_loudness,
            commands::cancel_job,
            commands::check_paths,
            commands::ensure_thumbnails,
            commands::save_project_file,
            commands::load_project_file,
            commands::write_autosave,
            commands::read_autosave,
            commands::clear_autosave,
            commands::read_text_file,
            commands::write_text_file,
            commands::export_targets_exist,
            commands::folder_exists,
            commands::start_render,
            commands::create_samples,
            commands::open_output,
            commands::reveal_output,
            commands::app_info,
            commands::speech_status,
            commands::install_speech,
            commands::remove_speech_model,
            commands::start_transcription,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Clipyard");
}
