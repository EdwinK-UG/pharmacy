mod db;
mod licence;
mod print_commands;
mod printing;
mod smtp;
mod smtp_core;

use serde::Serialize;
use std::sync::Mutex;

#[derive(Serialize)]
struct AppInfo {
    name: &'static str,
    version: &'static str,
    shell: &'static str,
}

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo {
        name: "dawa-desktop",
        version: env!("CARGO_PKG_VERSION"),
        shell: "tauri-2",
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(db::DbState(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            app_info,
            db::db_open,
            db::db_execute,
            db::db_begin,
            db::db_commit,
            db::db_rollback,
            db::db_pragma_status,
            db::db_close,
            smtp::smtp_status,
            smtp::smtp_save_config,
            smtp::smtp_clear_config,
            smtp::smtp_send,
            licence::licence_verify,
            licence::licence_trusted_keys,
            licence::licence_build_id,
            print_commands::print_list_printers,
            print_commands::print_raw
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
