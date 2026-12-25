//! Tauri commands for e-mail alerts. SMTP runs here, in the desktop shell: a browser cannot open
//! raw SMTP sockets (QUESTIONS.md Q10). The client's own account is used, so no service from us
//! is involved. The password is kept in the OS credential store; the rest of the settings are a
//! small JSON file in the app data folder. Neither is part of the synced ledger.

use crate::smtp_core::{
    self, EmailMessage, SmtpConfig, SmtpConfigStatus,
};
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

/// The Android phone app has no credential store for the mail password yet (the `keyring` crate
/// has no Android back end): saving a password there says so, and a server that needs no password
/// still works. Desktop builds use the real `keyring` crate and never see this.
#[cfg(mobile)]
mod keyring {
    const NO_STORE: &str = "the phone app cannot keep a mail password yet";

    pub struct Entry;

    impl Entry {
        pub fn new(_service: &str, _user: &str) -> Result<Entry, &'static str> {
            Err(NO_STORE)
        }
        pub fn get_password(&self) -> Result<String, &'static str> {
            Err(NO_STORE)
        }
        pub fn set_password(&self, _password: &str) -> Result<(), &'static str> {
            Err(NO_STORE)
        }
        pub fn delete_credential(&self) -> Result<(), &'static str> {
            Err(NO_STORE)
        }
    }
}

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

/// Writes the settings file so that it is either the old one or the new one, never half of each:
/// the text goes to a `.tmp` file that is flushed to disk and then renamed over the old file (R6-N3).
/// A power cut in the middle used to leave a damaged file and the e-mail alerts stopped.
fn write_settings(path: &Path, text: &str) -> std::io::Result<()> {
    let tmp = path.with_extension("json.tmp");
    let result = (|| -> std::io::Result<()> {
        let mut file = std::fs::File::create(&tmp)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp, path)?;
        // The rename itself reaches the disk once the folder is flushed (not possible on Windows,
        // where the rename is already written through).
        #[cfg(unix)]
        if let Some(dir) = path.parent() {
            std::fs::File::open(dir)?.sync_all()?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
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

/// Saves the SMTP settings. `password` of `None` or "" keeps the stored password only while the
/// server, port, security and user name stay the same; for another account it must be typed again.
#[tauri::command(async)]
pub fn smtp_save_config(
    app: AppHandle,
    config: SmtpConfig,
    password: Option<String>,
) -> Result<(), String> {
    smtp_core::validate_config(&config)?;
    match password.filter(|p| !p.is_empty()) {
        Some(pw) => entry()?
            .set_password(&pw)
            .map_err(|e| format!("could not save the password securely: {e}"))?,
        None => {
            let previous = read_config(&app).ok().flatten();
            let keeps_account = previous
                .as_ref()
                .is_some_and(|old| smtp_core::same_account(old, &config));
            if !keeps_account && read_password().is_some() {
                return Err(
                    "Type the mail password again: the server or user name has changed."
                        .to_string(),
                );
            }
        }
    }
    let json = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    write_settings(&config_path(&app)?, &json).map_err(|e| format!("could not save settings: {e}"))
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

#[cfg(test)]
mod tests {
    use super::write_settings;

    #[test]
    fn settings_are_replaced_whole_and_no_temp_file_is_left() {
        let dir = std::env::temp_dir().join(format!("dawa-smtp-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("smtp-config.json");
        // A temp file left by a power cut during an earlier save does not get in the way.
        std::fs::write(dir.join("smtp-config.json.tmp"), "{\"half").unwrap();

        write_settings(&path, "{\"host\":\"one\"}").unwrap();
        write_settings(&path, "{\"host\":\"two\"}").unwrap();

        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "{\"host\":\"two\"}"
        );
        assert!(!dir.join("smtp-config.json.tmp").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
