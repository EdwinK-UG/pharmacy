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
//!   confirmed to this module by `update_install(backup_confirmed: true)`. The web flow is the real
//!   check; the flag only guards against a caller that skips that flow.
//! - Installing keeps the SQLite file, the licence and the settings (they live in the user's
//!   data folder, not in the install folder); database migrations run on the next start as always.
//!
//! The web layer talks to this module with plain `invoke` calls (it does not use the JS plugin
//! package), and polls `update_progress` while a download runs.

use serde::Serialize;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

/// The feed check gives up after this long, so a bad connection never leaves the screen waiting.
const CHECK_TIMEOUT: Duration = Duration::from_secs(20);

/// A download read that waits longer than this for the next bytes fails (R6-S2). The plugin sets
/// no timeout on the download, so a mobile link that stalls without closing waited forever.
const READ_TIMEOUT: Duration = Duration::from_secs(60);

/// A download that has not grown for this long is stopped and reported as failed, so "Update now"
/// can be pressed again (R6-S2). Backs up `READ_TIMEOUT` in case a read never returns.
const STALL_LIMIT: Duration = Duration::from_secs(90);

/// How often the stall watch looks at the download.
const STALL_CHECK_EVERY: Duration = Duration::from_secs(5);

/// What the screen shows when the download stalled.
const STALLED: &str =
    "The download stopped: no data came for a while. Your till is unchanged. Check the internet and press Check for updates again.";

#[derive(Default)]
pub struct UpdateState {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    /// True once the build carried an `updater` section and the plugin was registered.
    configured: bool,
    /// This build's update channel (the brand), read from its feed address. An update file must
    /// carry this channel's name in its signature (see `signed_file_matches`).
    channel: String,
    /// The update found by the last check, waiting for "Update now".
    pending: Option<Update>,
    progress: Progress,
    /// When the running download last received bytes (or started).
    last_growth: Option<Instant>,
    /// Counts "Update now" presses: a stall watch only acts on its own download.
    attempt: u64,
}

/// True when a download in `phase` has had no new bytes since `last_growth` for `STALL_LIMIT`.
fn stalled(phase: &str, last_growth: Option<Instant>, now: Instant) -> bool {
    phase == "downloading"
        && last_growth.is_some_and(|t| now.saturating_duration_since(t) >= STALL_LIMIT)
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
    // Updates are optional; starting the till is not. Any problem here means "not set up", never a
    // till that will not open.
    let section = app.config().plugins.0.get("updater").cloned();
    let Some(section) = section else {
        return Ok(());
    };
    let channel = channel_from_config(&section);
    match (channel, app.handle().plugin(tauri_plugin_updater::Builder::new().build())) {
        (Some(channel), Ok(())) => {
            if let Ok(mut inner) = app.state::<UpdateState>().inner.lock() {
                inner.configured = true;
                inner.channel = channel;
            }
        }
        (None, _) => eprintln!("updates: the feed address has no brand channel; updates are off"),
        (_, Err(e)) => eprintln!("updates: could not start the updater ({e}); updates are off"),
    }
    Ok(())
}

/// The brand channel from the feed address `.../updates/<brand>/latest.json`.
fn channel_from_config(section: &serde_json::Value) -> Option<String> {
    let url = section.get("endpoints")?.get(0)?.as_str()?;
    channel_from_endpoint(url)
}

fn channel_from_endpoint(url: &str) -> Option<String> {
    let path = url.split(['?', '#']).next()?;
    let mut parts = path.rsplit('/');
    let _file = parts.next()?;
    let channel = parts.next()?;
    let ok = !channel.is_empty()
        && channel.len() <= 41
        && channel.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    ok.then(|| channel.to_string())
}

/// Minimal standard base64 decoder (the signature field is base64 of the minisign text).
fn base64_decode(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut acc: u32 = 0;
    let mut bits = 0;
    for c in input.trim().bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b'\n' | b'\r' => continue,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((acc >> bits) & 0xff) as u8);
        }
    }
    Some(out)
}

/// The file name the signing step recorded in the SIGNED trusted comment
/// (`trusted comment: timestamp:...\tfile:<name>`), from the feed's `signature` field.
fn signed_file_name(signature_b64: &str) -> Option<String> {
    let text = String::from_utf8(base64_decode(signature_b64)?).ok()?;
    // A minisign signature has four lines: untrusted comment, signature, TRUSTED comment, global
    // signature. Only line 3 is covered by the global signature, so only line 3 may be read: the
    // first line is unsigned and could be edited by anyone to say anything. (This is exactly where
    // the updater plugin reads it from.)
    let mut lines = text.lines();
    let _untrusted = lines.next()?;
    let _signature = lines.next()?;
    let trusted = lines.next()?.strip_prefix("trusted comment: ")?;
    trusted
        .split('\t')
        .find_map(|part| part.trim().strip_prefix("file:"))
        .map(str::to_string)
}

/// The version and the brand are not signed fields of the feed, but the file NAME is signed, and
/// the publish step names every file `<brand>-<version>-x64-setup.exe`. So a feed that points a
/// brand at another brand's file, or at an older file labelled with a newer version, is refused
/// even though the signature itself is genuine. (A tampered comment fails the plugin's own check.)
pub fn signed_file_matches(channel: &str, version: &str, signature_b64: &str) -> bool {
    signed_file_name(signature_b64)
        .is_some_and(|name| name == format!("{channel}-{version}-x64-setup.exe"))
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
    let channel = {
        let inner = lock(&state)?;
        if !inner.configured {
            return Err("Updates are not set up in this copy of the app.".to_string());
        }
        inner.channel.clone()
    };
    // The client settings travel with the update found here, so they also apply to its download.
    let updater = app
        .updater_builder()
        .timeout(CHECK_TIMEOUT)
        .configure_client(|client| client.read_timeout(READ_TIMEOUT))
        .build()
        .map_err(|e| friendly(&e))?;
    let found = updater.check().await.map_err(|e| friendly(&e))?;
    let mut inner = lock(&state)?;
    match found {
        Some(update)
            if version_is_newer(&current, &update.version)
                && signed_file_matches(&channel, &update.version, &update.signature) =>
        {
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
        // Nothing newer, or the feed offered the same or an older build, or a file that is not
        // this brand's file for that version: none of these is ever installed.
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
    let (update, attempt) = {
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
        inner.last_growth = Some(Instant::now());
        inner.attempt += 1;
        (update, inner.attempt)
    };
    let handle = app.clone();
    let watch_handle = app.clone();
    let task = tauri::async_runtime::spawn(async move {
        let progress_handle = handle.clone();
        let finish_handle = handle.clone();
        let result = update
            .download_and_install(
                move |chunk, total| {
                    let state = progress_handle.state::<UpdateState>();
                    if let Ok(mut inner) = state.inner.lock() {
                        inner.progress.downloaded += chunk as u64;
                        inner.progress.total = total;
                        if chunk > 0 {
                            inner.last_growth = Some(Instant::now());
                        }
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
    // The stall watch: stops a download that has had no bytes for STALL_LIMIT and reports it as
    // failed, so the till is never left "downloading" until the app is restarted. It ends when the
    // download moves on (installing, failed) or another attempt starts.
    std::thread::spawn(move || loop {
        std::thread::sleep(STALL_CHECK_EVERY);
        let state = watch_handle.state::<UpdateState>();
        let Ok(mut inner) = state.inner.lock() else {
            return;
        };
        if inner.attempt != attempt || inner.progress.phase != "downloading" {
            return;
        }
        if stalled(&inner.progress.phase, inner.last_growth, Instant::now()) {
            task.abort();
            inner.progress = Progress {
                phase: "failed".into(),
                error: Some(STALLED.to_string()),
                ..Progress::default()
            };
            return;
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
    use super::{
        channel_from_endpoint, signed_file_matches, signed_file_name, stalled, version_is_newer,
        STALL_LIMIT,
    };
    use std::time::{Duration, Instant};

    #[test]
    fn a_download_with_no_new_bytes_for_the_limit_is_stalled() {
        let start = Instant::now();
        let later = |d: Duration| start + d;
        // still within the limit: not stalled
        assert!(!stalled(
            "downloading",
            Some(start),
            later(STALL_LIMIT - Duration::from_secs(1))
        ));
        // no bytes for the whole limit: stalled
        assert!(stalled("downloading", Some(start), later(STALL_LIMIT)));
        // only a download can stall: installing, failed and idle never are
        for phase in ["installing", "failed", "idle"] {
            assert!(!stalled(phase, Some(start), later(STALL_LIMIT * 2)));
        }
        // nothing started
        assert!(!stalled("downloading", None, later(STALL_LIMIT * 2)));
    }

    /// A real signature (made with a throw-away key) of a file named `default-0.3.1-x64-setup.exe`.
    const SIG: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVSL3JCZlZlWHc4dlZEellvaGpOZ0I5SUp0SWtSMStHQnc4ZWFmaGV6RlpLRjV5NlROeG9uUDFZbnIrellUb3NhaEx4bDYyY2NiYkJhcTRKQ1VMLzFKVEk3L2ZLUVlpUWcwPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2MjY1MjQxCWZpbGU6ZGVmYXVsdC0wLjMuMS14NjQtc2V0dXAuZXhlClpSSnNUVWh6RGpGZWIxSGJOUFE3VDZPOVRNcksza1JJQ0ZYaEdBTmFZV3Irb2JKUzdaOVNpdHdiYTB3eUhvZlZnTmpPM24xQlBhV1N0WDNTRmhPdENBPT0K";

    #[test]
    fn the_signed_file_name_binds_brand_and_version() {
        assert_eq!(
            signed_file_name(SIG).as_deref(),
            Some("default-0.3.1-x64-setup.exe")
        );
        assert!(signed_file_matches("default", "0.3.1", SIG));
        // another brand's file, an older file labelled newer, or garbage: all refused
        assert!(!signed_file_matches("titanium", "0.3.1", SIG));
        assert!(!signed_file_matches("default", "9.9.9", SIG));
        assert!(!signed_file_matches("default", "0.3.1", "not base64 !!"));
        assert!(!signed_file_matches("default", "0.3.1", ""));
    }

    fn base64_encode(bytes: &[u8]) -> String {
        const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::new();
        for chunk in bytes.chunks(3) {
            let n = (u32::from(chunk[0]) << 16)
                | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
                | u32::from(*chunk.get(2).unwrap_or(&0));
            out.push(T[(n >> 18) as usize & 63] as char);
            out.push(T[(n >> 12) as usize & 63] as char);
            out.push(if chunk.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
            out.push(if chunk.len() > 2 { T[n as usize & 63] as char } else { '=' });
        }
        out
    }

    #[test]
    fn an_edited_first_line_cannot_forge_the_signed_name() {
        // The unsigned first line is changed to look like a trusted comment for another file.
        // The real signature (line 2), trusted comment (line 3) and global signature (line 4)
        // are untouched, so the plugin's own check would still pass; ours must refuse.
        let text = String::from_utf8(super::base64_decode(SIG).unwrap()).unwrap();
        let mut lines: Vec<&str> = text.lines().collect();
        let forged_line =
            "trusted comment: timestamp:0\tfile:default-9.9.9-x64-setup.exe";
        lines[0] = forged_line;
        let forged = base64_encode(format!("{}\n", lines.join("\n")).as_bytes());
        assert!(!signed_file_matches("default", "9.9.9", &forged));
        assert_eq!(
            signed_file_name(&forged).as_deref(),
            Some("default-0.3.1-x64-setup.exe")
        );
        assert!(signed_file_matches("default", "0.3.1", &forged));
        // and the honest signature still round-trips through our encoder
        assert_eq!(
            super::base64_decode(&base64_encode(text.as_bytes())).unwrap(),
            text.as_bytes()
        );
    }

    #[test]
    fn the_channel_comes_from_the_feed_address() {
        assert_eq!(
            channel_from_endpoint("https://downloads.dawatill.app/updates/titanium/latest.json")
                .as_deref(),
            Some("titanium")
        );
        assert_eq!(
            channel_from_endpoint("http://127.0.0.1:8099/updates/default/latest.json").as_deref(),
            Some("default")
        );
        assert_eq!(channel_from_endpoint("latest.json"), None);
        assert_eq!(channel_from_endpoint("https://x/Updates/Bad Name/latest.json"), None);
    }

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
