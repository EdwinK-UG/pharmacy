//! The update commands on Android (and any other mobile build). The in-app updater is a desktop
//! feature (`update.rs`, Windows installer feeds); a phone build gets a newer version as a new APK.
//! The commands still exist so the page's calls answer "not set up" instead of failing, and the
//! Updates screen stays hidden (the page also hides it on Android).

use serde::Serialize;
use tauri::{AppHandle, State};

/// What the screen reads when it asks anyway.
const NOT_ON_PHONE: &str =
    "Updates come as a new app file on Android. This phone app cannot update itself.";

#[derive(Default)]
pub struct UpdateState;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub phase: String,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub configured: bool,
    pub current_version: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub available: bool,
    pub current_version: String,
    pub version: Option<String>,
    pub notes: Option<String>,
    pub date: Option<String>,
}

/// Nothing to register: there is no updater plugin on mobile.
pub fn register(_app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    Ok(())
}

#[tauri::command]
pub fn update_status(app: AppHandle, _state: State<'_, UpdateState>) -> UpdateStatus {
    UpdateStatus {
        configured: false,
        current_version: app.package_info().version.to_string(),
    }
}

#[tauri::command]
pub async fn update_check(_state: State<'_, UpdateState>) -> Result<CheckResult, String> {
    Err(NOT_ON_PHONE.to_string())
}

#[tauri::command]
pub fn update_install(
    _state: State<'_, UpdateState>,
    backup_confirmed: bool,
) -> Result<(), String> {
    let _ = backup_confirmed;
    Err(NOT_ON_PHONE.to_string())
}

#[tauri::command]
pub fn update_progress(_state: State<'_, UpdateState>) -> Progress {
    Progress {
        phase: "idle".into(),
        downloaded: 0,
        total: None,
        error: None,
    }
}
