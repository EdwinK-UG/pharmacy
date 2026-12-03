//! In-app updates (UPD1): "Check for updates" and "Update now" from inside the desktop app.
//!
//! How it fits together:
//! - Each brand pack has its OWN update feed (`.../updates/<brand>/latest.json`, see
//!   `apps/desktop/scripts/update-config.mjs`), so a Titanium till only ever hears about
//!   Titanium-branded builds that trust the real licence keys.
//! - The updater plugin is registered ONLY when the build carries an `updater` section (a feed
//!   address and the PUBLIC signing key). A build without it (a dev or test build, or one made
//!   before the owner has made the update key) simply reports "updates are not set up here".
//! - Every download is checked against the PUBLIC key compiled into this app before anything is
//!   installed; a file that was tampered with, or signed by anyone else, is refused.
//! - The plugin's own rule is that the feed's version must be NEWER than the running one, so an
//!   older build can never be pushed onto a till (a downgrade is refused). `version_is_newer`
//!   repeats that check here so the screen can never offer one either.
//! - The backup before an update is made by the web app (it owns the encryption keys) and is
//!   confirmed to this module by `update_install(backup_confirmed: true)`; nothing is installed
//!   without it.
//! - Installing keeps the SQLite file, the licence and the settings (they live in the user's
//!   data folder, not in the install folder); database migrations run on the next start as always.
//!
//! The web layer talks to this module with plain `invoke` calls (it does not use the JS plugin
//! package), and polls `update_progress` while a download runs.

use serde::Serialize;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

/// The feed check gives up after this long, so a bad connection never leaves the screen waiting.
const CHECK_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Default)]
pub struct UpdateState {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    /// True once the build carried an `updater` section and the plugin was registered.
    configured: bool,
    /// The update found by the last check, waiting for "Update now".
    pending: Option<Update>,
    progress: Progress,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    /// `idle`, `downloading`, `installing` or `failed`.
    pub phase: String,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub error: Option<String>,
}

impl Default for Progress {
    fn default() -> Self {
        Progress {
            phase: "idle".into(),
            downloaded: 0,
            total: None,
            error: None,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    /// False when this build has no update feed (nothing to check).
    pub configured: bool,
    pub current_version: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub available: bool,
    pub current_version: String,
    pub version: Option<String>,
    /// The release notes written for this version (plain text), if the feed has any.
    pub notes: Option<String>,
    pub date: Option<String>,
}

/// Registers the updater plugin when (and only when) the build config has an `updater` section.
/// Called from `setup`, where the merged build config is available.
pub fn register(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let configured = app.config().plugins.0.contains_key("updater");
    if configured {
        app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
    }
    if let Ok(mut inner) = app.state::<UpdateState>().inner.lock() {
        inner.configured = configured;
    }
    Ok(())
}

/// Dotted numeric version compare ("0.2.10" > "0.2.9"); a pre-release tag after `-` or build
/// metadata after `+` is ignored for the number but a version WITH a tag is older than the same
/// number without one. Returns false for anything it cannot read, so a strange feed never offers
/// an update.
pub fn version_is_newer(current: &str, candidate: &str) -> bool {
    fn parse(v: &str) -> Option<(Vec<u64>, bool)> {
        let v = v.trim().trim_start_matches('v');
        let v = v.split('+').next()?;
        let (core, pre) = match v.split_once('-') {
            Some((c, _)) => (c, true),
            None => (v, false),
        };
        let nums = core
            .split('.')
            .map(|p| p.parse::<u64>().ok())
            .collect::<Option<Vec<_>>>()?;
        if nums.is_empty() {
            return None;
        }
        Some((nums, pre))
    }
    let (Some((a, a_pre)), Some((b, b_pre))) = (parse(current), parse(candidate)) else {
        return false;
    };
    let len = a.len().max(b.len());
    for i in 0..len {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        if y != x {
            return y > x;
        }
    }
    // Same number: a release beats its own pre-release, nothing else is "newer".
    a_pre && !b_pre
}

/// Plain-English reasons for the screen. The raw error (which can name internal paths or hosts)
/// stays out of it, but the kind of problem is kept so the owner knows what to do.
fn friendly(err: &tauri_plugin_updater::Error) -> String {
    use tauri_plugin_updater::Error;
    match err {
        Error::Reqwest(_) | Error::Network(_) => {
            "Could not reach the update server. Check that this computer is online and try again."
                .to_string()
        }
        Error::Minisign(_) | Error::Base64(_) | Error::SignatureUtf8(_) => {
            "The update did not pass the safety check, so it was not installed. Your till is unchanged."
                .to_string()
        }
        Error::ReleaseNotFound | Error::EmptyEndpoints => {
            "No update information is available for this app yet.".to_string()
        }
        _ => "The update could not be completed. Your till is unchanged. Please try again later."
            .to_string(),
    }
}

fn lock<'a>(state: &'a State<'_, UpdateState>) -> Result<std::sync::MutexGuard<'a, Inner>, String> {
    state
        .inner
        .lock()
        .map_err(|_| "The update service is busy. Please try again.".to_string())
}

#[tauri::command]
pub fn update_status(app: AppHandle, state: State<'_, UpdateState>) -> UpdateStatus {
    let configured = state.inner.lock().map(|i| i.configured).unwrap_or(false);
    UpdateStatus {
        configured,
        current_version: app.package_info().version.to_string(),
    }
}

/// Asks the brand's feed whether a newer version exists. Never installs anything.
#[tauri::command]
pub async fn update_check(
    app: AppHandle,
    state: State<'_, UpdateState>,
) -> Result<CheckResult, String> {
    let current = app.package_info().version.to_string();
    if !lock(&state)?.configured {
        return Err("Updates are not set up in this copy of the app.".to_string());
    }
    let updater = app
        .updater_builder()
        .timeout(CHECK_TIMEOUT)
        .build()
        .map_err(|e| friendly(&e))?;
    let found = updater.check().await.map_err(|e| friendly(&e))?;
    let mut inner = lock(&state)?;
    match found {
        Some(update) if version_is_newer(&current, &update.version) => {
            let result = CheckResult {
                available: true,
                current_version: current,
                version: Some(update.version.clone()),
                notes: update.body.clone(),
                date: update.date.map(|d| d.to_string()),
            };
            inner.pending = Some(update);
            Ok(result)
        }
        // Nothing newer (or the feed offered the same or an older build, which is never installed).
        _ => {
            inner.pending = None;
            Ok(CheckResult {
                available: false,
                current_version: current,
                version: None,
                notes: None,
                date: None,
            })
        }
    }
}

/// Downloads, verifies and installs the update found by `update_check`, then restarts the app.
/// Returns at once; the screen follows along with `update_progress`. `backup_confirmed` must be
/// true: the web app makes the backup first and refuses to get here if it fails.
#[tauri::command]
pub fn update_install(
    app: AppHandle,
    state: State<'_, UpdateState>,
    backup_confirmed: bool,
) -> Result<(), String> {
    if !backup_confirmed {
        return Err("Back up first: nothing is updated without a fresh backup.".to_string());
    }
    let update = {
        let mut inner = lock(&state)?;
        if inner.progress.phase == "downloading" || inner.progress.phase == "installing" {
            return Err("An update is already in progress.".to_string());
        }
        let Some(update) = inner.pending.take() else {
            return Err("Check for updates first.".to_string());
        };
        inner.progress = Progress {
            phase: "downloading".into(),
            ..Progress::default()
        };
        update
    };
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let progress_handle = handle.clone();
        let finish_handle = handle.clone();
        let result = update
            .download_and_install(
                move |chunk, total| {
                    let state = progress_handle.state::<UpdateState>();
                    if let Ok(mut inner) = state.inner.lock() {
                        inner.progress.downloaded += chunk as u64;
                        inner.progress.total = total;
                    };
                },
                move || {
                    let state = finish_handle.state::<UpdateState>();
                    if let Ok(mut inner) = state.inner.lock() {
                        inner.progress.phase = "installing".into();
                    };
                },
            )
            .await;
        match result {
            // On Windows the installer takes over and ends this process; elsewhere restart here.
            Ok(()) => handle.restart(),
            Err(e) => {
                let state = handle.state::<UpdateState>();
                if let Ok(mut inner) = state.inner.lock() {
                    inner.progress = Progress {
                        phase: "failed".into(),
                        error: Some(friendly(&e)),
                        ..Progress::default()
                    };
                };
            }
        }
    });
    Ok(())
}

#[tauri::command]
pub fn update_progress(state: State<'_, UpdateState>) -> Progress {
    state
        .inner
        .lock()
        .map(|i| i.progress.clone())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::version_is_newer;

    #[test]
    fn newer_versions_are_offered() {
        assert!(version_is_newer("0.2.0", "0.2.1"));
        assert!(version_is_newer("0.2.9", "0.2.10"));
        assert!(version_is_newer("0.9.9", "1.0.0"));
        assert!(version_is_newer("1.0", "1.0.1"));
        assert!(version_is_newer("v0.2.0", "v0.3.0"));
    }

    #[test]
    fn same_or_older_versions_are_refused() {
        assert!(!version_is_newer("0.2.0", "0.2.0"));
        assert!(!version_is_newer("0.2.1", "0.2.0"));
        assert!(!version_is_newer("1.0.0", "0.9.9"));
        assert!(!version_is_newer("0.2.10", "0.2.9"));
    }

    #[test]
    fn a_release_beats_its_own_pre_release_but_not_the_reverse() {
        assert!(version_is_newer("0.3.0-beta.1", "0.3.0"));
        assert!(!version_is_newer("0.3.0", "0.3.0-beta.1"));
        assert!(!version_is_newer("0.3.0-beta.1", "0.3.0-beta.2"));
    }

    #[test]
    fn unreadable_versions_are_never_offered() {
        assert!(!version_is_newer("0.2.0", ""));
        assert!(!version_is_newer("0.2.0", "latest"));
        assert!(!version_is_newer("nonsense", "0.3.0"));
    }
}
