//! Tauri commands for e-mail alerts. SMTP runs here, in the desktop shell: a browser cannot open
//! raw SMTP sockets (QUESTIONS.md Q10). The client's own account is used, so no service from us
//! is involved. The password is kept in the OS credential store; the rest of the settings are a
//! small JSON file in the app data folder. Neither is part of the synced ledger.

use crate::smtp_core::{
    self, EmailMessage, SmtpConfig, SmtpConfigStatus,
};
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

const KEYRING_SERVICE: &str = "ug.dawa.pharmacy.pos";
const KEYRING_USER: &str = "smtp-password";

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("failed to resolve app_data_dir: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("failed to create app data dir: {e}"))?;
    Ok(dir.join("smtp-config.json"))
}

fn read_config(app: &AppHandle) -> Result<Option<SmtpConfig>, String> {
    let path = config_path(app)?;
    match std::fs::read_to_string(&path) {
        Ok(s) => serde_json::from_str(&s)
            .map(Some)
            .map_err(|e| format!("SMTP settings file is damaged: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("could not read SMTP settings: {e}")),
    }
}

fn entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER)
        .map_err(|e| format!("could not open the credential store: {e}"))
}

fn read_password() -> Option<String> {
    entry().ok().and_then(|e| e.get_password().ok())
}

#[tauri::command(async)]
pub fn smtp_status(app: AppHandle) -> Result<SmtpConfigStatus, String> {
    Ok(match read_config(&app)? {
        Some(cfg) => SmtpConfigStatus::from_config(&cfg, read_password().is_some()),
        None => SmtpConfigStatus::none(),
    })
}

/// Saves the SMTP settings. `password` of `None` or "" keeps the stored password (so the owner
/// can change the host without retyping it).
#[tauri::command(async)]
pub fn smtp_save_config(
    app: AppHandle,
    config: SmtpConfig,
    password: Option<String>,
) -> Result<(), String> {
    smtp_core::validate_config(&config)?;
    if let Some(pw) = password.filter(|p| !p.is_empty()) {
        entry()?
            .set_password(&pw)
            .map_err(|e| format!("could not save the password securely: {e}"))?;
    }
    let json = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    std::fs::write(config_path(&app)?, json).map_err(|e| format!("could not save settings: {e}"))
}

#[tauri::command(async)]
pub fn smtp_clear_config(app: AppHandle) -> Result<(), String> {
    if let Ok(e) = entry() {
        let _ = e.delete_credential();
    }
    match std::fs::remove_file(config_path(&app)?) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("could not remove settings: {e}")),
    }
}

/// Sends one message with the saved account. Blocking network I/O runs off the UI thread.
#[tauri::command]
pub async fn smtp_send(app: AppHandle, message: EmailMessage) -> Result<(), String> {
    let cfg = read_config(&app)?
        .ok_or_else(|| "SMTP is not set up yet. Enter your mail server details first.".to_string())?;
    let password = read_password();
    tauri::async_runtime::spawn_blocking(move || {
        smtp_core::send_message(&cfg, password.as_deref(), &message)
    })
    .await
    .map_err(|e| format!("e-mail task failed: {e}"))?
}
