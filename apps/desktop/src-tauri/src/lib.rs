mod db;
mod lan;
mod lan_host;
mod licence;
mod machine;
#[cfg(any(target_os = "android", test))]
mod phone;
#[cfg(any(target_os = "android", test))]
mod phone_print;
mod print_commands;
mod printing;
mod savefile;
mod secrets;
#[cfg(not(target_os = "android"))]
mod smtp;
mod smtp_core;
#[cfg(desktop)]
mod update;
// Android: the same commands, answering "not set up" (no in-app updater on a phone).
#[cfg(mobile)]
#[path = "update_mobile.rs"]
mod update;
mod wipe;

use serde::Serialize;
use std::any::Any;
use std::panic::{self, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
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
/// Desktop only: a phone has one app instance and no window to raise.
#[cfg(desktop)]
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

/// Set once a window has opened. Tauri builds the windows in `tauri.conf.json` before it runs the
/// builder's `.setup` closure, so the closure sets it first thing. A failure after that is not a
/// start-up failure, and must not tell the owner to reinstall WebView2.
static WINDOW_OPENED: AtomicBool = AtomicBool::new(false);

/// The text of a panic, for the start-up message: a window that cannot be made (a broken WebView2)
/// panics inside tauri ("Failed to setup app: ...") instead of returning an error.
fn panic_detail(payload: &(dyn Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown error".to_string()
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    let app_name = context
        .config()
        .product_name
        .clone()
        .unwrap_or_else(|| "DawaTill".to_string());
    let builder = tauri::Builder::default();
    // FIRST, before anything else starts: a second launch (the owner clicks the icon again while
    // a slow PC is still starting) brings the open window to the front and exits, so two
    // processes never share the ledger, the hub store or the sync loop (review R6-M1). The
    // lock on dawa.lock (db.rs) stands behind it. Android runs one instance of an app by itself.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        show_existing_window(app)
    }));
    let builder = builder
        .plugin(tauri_plugin_opener::init())
        // Only the shell itself shows these windows (wipe.rs): the page is given no dialog commands.
        .plugin(tauri_plugin_dialog::init())
        .manage(db::DbState(Mutex::new(None)))
        .manage(db::LedgerLock(Mutex::new(None)))
        .manage(update::UpdateState::default())
        .manage(lan::LanState::default())
        .manage(wipe::WipeConfirm::default())
        .setup(|app| {
            WINDOW_OPENED.store(true, Ordering::SeqCst);
            #[cfg(target_os = "windows")]
            if let Ok(resources) = app.path().resource_dir() {
                use std::os::windows::process::CommandExt;
                let voice = resources.join("voice");
                let _ = std::process::Command::new(voice.join("dawa-voice.exe"))
                    .current_dir(voice)
                    .arg("small.meta")
                    .arg(std::process::id().to_string())
                    .creation_flags(0x08000000)
                    .spawn();
            }
            update::register(app)
        });
    #[cfg(not(target_os = "android"))]
    let builder = builder.invoke_handler(tauri::generate_handler![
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
        machine::machine_id_hash,
        secrets::secrets_read_all,
        secrets::secrets_write,
        secrets::secrets_delete,
        wipe::confirm_device_wipe,
        wipe::forget_device_wipe_confirm,
        wipe::device_wipe,
        wipe::start_over_snapshot
    ]);
    // Android registers only the commands available on the phone. The private plugin
    // has no web capability. Mail credentials are never returned to the WebView.
    #[cfg(target_os = "android")]
    let builder = builder
        .plugin(phone::native::init())
        .invoke_handler(tauri::generate_handler![
            app_info,
            db::db_open,
            db::db_execute,
            db::db_begin,
            db::db_commit,
            db::db_rollback,
            db::db_pragma_status,
            db::db_close,
            phone::native::prepare_receipt_pdf,
            phone::native::share_receipt_pdf,
            phone::native::prepare_page_pdf,
            phone::native::prepare_file_pdf,
            phone::native::print_pdf,
            phone::native::share_pdf,
            phone::native::phone_bluetooth_printers,
            phone::native::phone_usb_printers,
            phone::native::phone_print,
            phone::native::phone_voice_problem,
            phone::native::phone_voice_microphone,
            phone::native::phone_voice,
            phone::native::smtp_status,
            phone::native::smtp_save_config,
            phone::native::smtp_clear_config,
            phone::native::smtp_send,
            licence::licence_verify,
            licence::licence_trusted_keys,
            licence::licence_build_id,
            save_download,
            machine::machine_id_hash,
            phone::native::secrets_read_all,
            phone::native::secrets_write,
            phone::native::secrets_delete,
            wipe::confirm_device_wipe,
            wipe::forget_device_wipe_confirm,
            wipe::device_wipe,
            wipe::start_over_snapshot
        ]);
    // The release profile unwinds on panic (Cargo.toml), so a panic out of `run` is caught here.
    let outcome = panic::catch_unwind(AssertUnwindSafe(move || builder.run(context)));
    let detail = match outcome {
        Ok(Ok(())) => return,
        Ok(Err(err)) => err.to_string(),
        Err(payload) => {
            // A crash once a window is open is not a start-up failure: let it end as before.
            if WINDOW_OPENED.load(Ordering::SeqCst) {
                panic::resume_unwind(payload);
            }
            panic_detail(payload.as_ref())
        }
    };
    if WINDOW_OPENED.load(Ordering::SeqCst) {
        eprintln!("error while running tauri application: {detail}");
        std::process::exit(1);
    }
    let text = startup_failed_text(&app_name, &detail);
    eprintln!("{text}");
    show_startup_failed(&app_name, &text);
    std::process::exit(1);
}

#[cfg(test)]
mod startup_tests {
    use super::{panic_detail, startup_failed_text};
    use std::panic;

    #[test]
    fn a_panic_payload_becomes_the_detail_text() {
        let fixed = panic::catch_unwind(|| panic!("Failed to setup app: webview")).unwrap_err();
        let formatted = panic::catch_unwind(|| {
            let what = "error creating webview";
            panic!("Failed to setup app: {what}")
        })
        .unwrap_err();
        assert_eq!(panic_detail(fixed.as_ref()), "Failed to setup app: webview");
        assert_eq!(
            panic_detail(formatted.as_ref()),
            "Failed to setup app: error creating webview"
        );
        let other: Box<dyn std::any::Any + Send> = Box::new(42_u8);
        assert_eq!(panic_detail(other.as_ref()), "unknown error");
    }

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
