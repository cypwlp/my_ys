#![cfg_attr(all(not(debug_assertions), target_os = "windows"), windows_subsystem = "windows")]

mod commands;
mod shell;

use std::sync::{Arc, Mutex};
use tauri::path::BaseDirectory;
use tauri::Manager;

fn bundled_7zip(app: &tauri::App) -> Option<std::path::PathBuf> {
    #[cfg(target_os = "windows")]
    let relative = "binaries/7zip/windows/7z.exe";
    #[cfg(target_os = "macos")]
    let relative = if std::env::consts::ARCH == "aarch64" {
        "binaries/7zip/macos/7zz"
    } else {
        "binaries/7zip/macos-x64/7zz"
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let relative = "binaries/7zip/linux/7zzs";

    app.path()
        .resolve(relative, BaseDirectory::Resource)
        .ok()
        .filter(|path| path.is_file())
}

fn startup_request() -> Option<commands::StartupRequest> {
    let mut action = "open".to_string();
    let mut path = None;
    for arg in std::env::args().skip(1) {
        match arg.as_str() {
            "--extract" => action = "extract".into(),
            "--compress" => action = "compress".into(),
            value if !value.starts_with('-') => path = Some(value.to_string()),
            _ => {}
        }
    }
    let path = path?;
    if !std::path::Path::new(&path).exists() {
        return None;
    }
    if matches!(action.as_str(), "open" | "extract") && !std::path::Path::new(&path).is_file() {
        return None;
    }
    Some(commands::StartupRequest { path, action })
}

fn main() {
    let startup = startup_request();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(move |app| {
            let bundled = bundled_7zip(app);
            app.manage(commands::Shared {
                ops: Arc::new(qarc_core::Ops::discover_from(bundled)),
                jobs: Arc::new(qarc_core::Jobs::default()),
                settings: Mutex::new(qarc_core::Settings::load()),
                startup: Mutex::new(startup),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::open_archive,
            commands::take_startup_request,
            commands::open_member,
            commands::preview_member,
            commands::open_file,
            commands::plan_extract,
            commands::start_extract,
            commands::start_compress,
            commands::start_edit,
            commands::job_snapshot,
            commands::cancel_job,
            commands::clear_jobs,
            commands::hash_file,
            commands::list_engines,
            commands::get_settings,
            commands::set_settings,
            commands::clear_history,
            commands::shell_preview_text,
            commands::shell_is_installed,
            commands::shell_install,
            commands::shell_uninstall,
            commands::path_exists,
            commands::reveal_path,
            commands::recycle_paths
        ])
        .run(tauri::generate_context!())
        .expect("QuickArc 啟動失敗");
}
