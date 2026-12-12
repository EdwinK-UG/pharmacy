mod db;
mod lan;
mod lan_host;
mod licence;
mod print_commands;
mod printing;
mod savefile;
mod smtp;
mod smtp_core;
mod update;
mod wipe;

use serde::Serialize;
use std::sync::Mutex;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager};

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

/// Saves a file the app produced (report, backup, data export) into the Downloads folder, with no
/// dialog, and returns where it went. The bytes arrive as the raw request body (no JSON round
/// trip, so a large backup is not inflated); the name is a percent-encoded `x-file-name` header.
#[tauri::command(async)]
fn save_download(app: AppHandle, request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("The file was not sent as bytes".to_string());
    };
    let raw_name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("download");
    let name = savefile::decode_header_name(raw_name);
    let dir = savefile::download_dir(
        app.path().download_dir().ok(),
        std::env::var("DAWA_DOWNLOAD_DIR").ok(),
    )?;
    let saved = savefile::write_download(&dir, &name, data)?;
    Ok(saved.to_string_lossy().into_owned())
}

/// Brings the window that is already open to the front (a second launch of DawaTill lands here).
fn show_existing_window(app: &AppHandle) {
    let window = app
        .get_webview_window("main")
        .or_else(|| app.webview_windows().into_values().next());
    if let Some(window) = window {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// What the owner reads when the app cannot start at all (R6-N10). Without it the window never
/// appears and nothing says why: the app is built without a console on Windows. The usual cause
/// is a missing or broken WebView2 (some "cleaner" tools remove it).
fn startup_failed_text(app_name: &str, detail: &str) -> String {
    format!(
        "{app_name} could not start.\n\n\
         The usual cause is that Microsoft Edge WebView2 is missing or damaged on this PC. \
         Install the \"Microsoft Edge WebView2 Runtime\" from the USB stick (install guide, \
         section 2), then open {app_name} again. Your records are kept.\n\n\
         Details: {detail}"
    )
}

#[cfg(windows)]
fn show_startup_failed(app_name: &str, text: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let (text, title) = (wide(text), wide(app_name));
    // SAFETY: both strings are NUL-terminated UTF-16 that live until the call returns; no owner
    // window.
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}

#[cfg(not(windows))]
fn show_startup_failed(_app_name: &str, _text: &str) {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    let app_name = context
        .config()
        .product_name
        .clone()
        .unwrap_or_else(|| "DawaTill".to_string());
    let result = tauri::Builder::default()
        // FIRST, before anything else starts: a second launch (the owner clicks the icon again while
        // a slow PC is still starting) brings the open window to the front and exits, so two
        // processes never share the ledger, the hub store or the sync loop (review R6-M1). The
        // lock on dawa.lock (db.rs) stands behind it.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_existing_window(app)
        }))
        .plugin(tauri_plugin_opener::init())
        .manage(db::DbState(Mutex::new(None)))
        .manage(db::LedgerLock(Mutex::new(None)))
        .manage(update::UpdateState::default())
        .manage(lan::LanState::default())
        .setup(|app| update::register(app))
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
            print_commands::print_raw,
            save_download,
            update::update_status,
            update::update_check,
            update::update_install,
            update::update_progress,
            lan::lan_hub_start,
            lan::lan_hub_stop,
            lan::lan_hub_info,
            lan::lan_network_identity,
            lan::lan_firewall_status,
            lan::lan_firewall_allow,
            lan::lan_hub_next,
            lan::lan_hub_send,
            lan::lan_hub_close_peer,
            lan::lan_store_get,
            lan::lan_store_list,
            lan::lan_store_commit,
            wipe::device_wipe,
            wipe::start_over_snapshot
        ])
        .run(context);
    if let Err(err) = result {
        let text = startup_failed_text(&app_name, &err.to_string());
        eprintln!("{text}");
        show_startup_failed(&app_name, &text);
        std::process::exit(1);
    }
}

#[cfg(test)]
mod startup_tests {
    use super::startup_failed_text;

    #[test]
    fn the_startup_message_names_the_app_the_fix_and_the_error() {
        let text = startup_failed_text("Shop Till", "failed to create webview");
        assert!(text.starts_with("Shop Till could not start."));
        assert!(text.contains("Microsoft Edge WebView2 Runtime"));
        assert!(text.contains("open Shop Till again"));
        assert!(text.contains("Your records are kept."));
        assert!(text.ends_with("Details: failed to create webview"));
    }
}
