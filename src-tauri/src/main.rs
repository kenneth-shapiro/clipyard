// Hide the console window in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;

use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(commands::AppState::default())
        .setup(|app| {
            // The window is made here rather than from the config so the test build can keep its
            // own browser storage (recent projects, presets): automated runs never touch the user's,
            // and can run while the user's Clipyard is open.
            let config = app.config().app.windows.iter().find(|w| w.label == "main").cloned().ok_or("no main window in the config")?;
            let mut window = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?;
            if cfg!(feature = "test-hooks") {
                window = window.data_directory(app.path().app_local_data_dir()?.join("test-profile"));
            }
            window.build()?;
            Ok(())
        })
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
            commands::default_projects_folder,
            commands::create_project_folder,
            commands::reveal_project,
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
