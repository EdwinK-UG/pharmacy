use dawa_voice_whisper::{cpu_supported, decode_pcm, Transcriber, DEFAULT_BEAM_SIZE};
use reqwest::{redirect, Url};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, SystemTime};
use tauri::ipc::{InvokeBody, Request};
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{AppHandle, Manager, State, Wry};

const MAX_MODEL_BYTES: u64 = 3 * 1024 * 1024 * 1024;
const POINTER: &str = "current-sha256";
const HOSTS: &str = "allowed-hosts.json";
const NO_MODEL: &str = "Model not installed.";
const MODEL_INVALID: &str = "The speech model is invalid. Reinstall it in Voice sale settings.";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    bytes: u64,
    total_bytes: Option<u64>,
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
enum ModelStatus {
    Missing,
    Invalid,
    UnsupportedCpu,
    Ready { bytes: u64, sha256: String },
}

struct Installed {
    hash: String,
    bytes: u64,
    modified: Option<SystemTime>,
    model: Arc<Transcriber>,
}

#[derive(Default)]
struct Recording {
    active: Option<(String, Arc<AtomicBool>)>,
    cancelled: VecDeque<String>,
}

#[derive(Default)]
struct VoiceState {
    model: Mutex<Option<Installed>>,
    mutation: AtomicBool,
    progress: Mutex<Option<Progress>>,
    recording: Mutex<Recording>,
}

pub fn plugin() -> TauriPlugin<Wry> {
    Builder::new("voice")
        .setup(|app, _| {
            app.manage(Arc::new(VoiceState::default()));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            voice_model_status,
            voice_model_progress,
            voice_model_install,
            voice_model_remove,
            voice_transcribe,
            voice_cancel
        ])
        .build()
}

fn model_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|path| path.join("voice"))
        .map_err(|_| "Could not locate the desktop speech model folder.".into())
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn model_path(root: &Path, hash: &str) -> PathBuf {
    root.join(format!("model-{hash}.bin"))
}

fn verify_sha256(path: &Path, expected: &str) -> Result<(), &'static str> {
    let mut file = File::open(path).map_err(|_| "Could not read the model.")?;
    let mut hasher = Sha256::new();
    io::copy(&mut file, &mut hasher).map_err(|_| "Could not read the model.")?;
    if format!("{:x}", hasher.finalize()) != expected {
        return Err("The model did not match the expected SHA-256.");
    }
    Ok(())
}

fn check_model_size(metadata: &fs::Metadata) -> Result<(), &'static str> {
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_MODEL_BYTES {
        return Err(MODEL_INVALID);
    }
    Ok(())
}

fn load_installed(
    root: &Path,
    state: &VoiceState,
) -> Result<(ModelStatus, Option<Arc<Transcriber>>), &'static str> {
    let mut cache = state.model.lock().map_err(|_| MODEL_INVALID)?;
    let hash = match fs::read_to_string(root.join(POINTER)) {
        Ok(hash) if is_sha256(&hash) => hash,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            *cache = None;
            return Ok((ModelStatus::Missing, None));
        }
        _ => return Err(MODEL_INVALID),
    };
    let file = model_path(root, &hash);
    let metadata = fs::metadata(&file).map_err(|_| MODEL_INVALID)?;
    check_model_size(&metadata)?;
    let modified = metadata.modified().ok();
    let bytes = metadata.len();
    let matching = cache
        .as_ref()
        .filter(|entry| entry.hash == hash && entry.modified == modified && entry.bytes == bytes);
    let model = if let Some(entry) = matching {
        Arc::clone(&entry.model)
    } else {
        verify_sha256(&file, &hash)?;
        let model = Arc::new(Transcriber::load(&file)?);
        *cache = Some(Installed {
            hash: hash.clone(),
            bytes,
            modified,
            model: Arc::clone(&model),
        });
        model
    };
    Ok((
        ModelStatus::Ready {
            bytes,
            sha256: hash,
        },
        Some(model),
    ))
}

#[tauri::command]
async fn voice_model_status(
    app: AppHandle,
    state: State<'_, Arc<VoiceState>>,
) -> Result<ModelStatus, String> {
    if !cpu_supported() {
        return Ok(ModelStatus::UnsupportedCpu);
    }
    let root = model_dir(&app)?;
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || match load_installed(&root, &state) {
        Ok((status, _)) => status,
        Err(_) => ModelStatus::Invalid,
    })
    .await
    .map_err(|_| MODEL_INVALID.into())
}

#[tauri::command]
fn voice_model_progress(state: State<'_, Arc<VoiceState>>) -> Option<Progress> {
    state.progress.lock().ok()?.clone()
}

fn approved_url(raw: &str, hosts: &[String]) -> Result<Url, &'static str> {
    let url = Url::parse(raw).map_err(|_| "Enter a complete HTTPS model URL.")?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "Use a direct HTTPS model URL without credentials, query parameters, or a custom port.",
        );
    }
    if !hosts.iter().any(|host| url.host_str() == Some(host.trim())) {
        return Err("This model host is not approved in the desktop voice host list.");
    }
    Ok(url)
}

struct ModelMutation(Arc<VoiceState>);

impl ModelMutation {
    fn start(state: Arc<VoiceState>) -> Result<Self, &'static str> {
        state
            .mutation
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "A speech model change is already in progress.")?;
        Ok(Self(state))
    }
}

impl Drop for ModelMutation {
    fn drop(&mut self) {
        if let Ok(mut progress) = self.0.progress.lock() {
            *progress = None;
        }
        self.0.mutation.store(false, Ordering::Release);
    }
}

struct Temporary(PathBuf);

impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

async fn download_model(url: Url, temp: &Path, state: &VoiceState) -> Result<(), &'static str> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(redirect::Policy::none())
        .no_proxy()
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(60))
        .timeout(Duration::from_secs(60 * 60))
        .build()
        .map_err(|_| "Could not open the model downloader.")?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|_| "Model download failed.")?;
    if !response.status().is_success() {
        return Err("Model download failed. Use a direct file URL that returns the model.");
    }
    let total_bytes = response.content_length();
    if total_bytes.is_some_and(|size| size == 0 || size > MAX_MODEL_BYTES) {
        return Err("The speech model must be between 1 byte and 3 GiB.");
    }
    let mut file = File::create(temp).map_err(|_| "Could not create the temporary model file.")?;
    let mut bytes = 0;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Model download was interrupted.")?
    {
        bytes += chunk.len() as u64;
        if bytes > MAX_MODEL_BYTES {
            return Err("The speech model exceeds 3 GiB.");
        }
        file.write_all(&chunk)
            .map_err(|_| "Could not save the model. Check disk space.")?;
        if let Ok(mut progress) = state.progress.lock() {
            *progress = Some(Progress { bytes, total_bytes });
        }
    }
    file.sync_all()
        .map_err(|_| "Could not save the model. Check disk space.")
}

fn publish_model(
    root: &Path,
    temp: &Path,
    expected: &str,
    state: &VoiceState,
) -> Result<(), &'static str> {
    verify_sha256(temp, expected)?;
    let metadata = fs::metadata(temp).map_err(|_| MODEL_INVALID)?;
    check_model_size(&metadata)?;
    let model = Arc::new(Transcriber::load(temp)?);
    let mut cache = state.model.lock().map_err(|_| MODEL_INVALID)?;
    let file = model_path(root, expected);
    fs::rename(temp, &file).map_err(|_| "Could not save the verified model.")?;
    let pointer = Temporary(root.join("current-sha256.part"));
    let mut pointer_file =
        File::create(&pointer.0).map_err(|_| "Could not set the speech model.")?;
    pointer_file
        .write_all(expected.as_bytes())
        .and_then(|_| pointer_file.sync_all())
        .map_err(|_| "Could not set the speech model.")?;
    drop(pointer_file);
    fs::rename(&pointer.0, root.join(POINTER)).map_err(|_| "Could not set the speech model.")?;
    *cache = Some(Installed {
        hash: expected.to_string(),
        bytes: metadata.len(),
        modified: metadata.modified().ok(),
        model,
    });
    let _ = discard_old_models(root, Some(expected));
    Ok(())
}

fn discard_old_models(root: &Path, keep: Option<&str>) -> io::Result<()> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    for entry in entries {
        let entry = entry?;
        let filename = entry.file_name();
        let Some(hash) = filename
            .to_str()
            .and_then(|name| name.strip_prefix("model-"))
            .and_then(|name| name.strip_suffix(".bin"))
        else {
            continue;
        };
        if is_sha256(hash) && keep != Some(hash) {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

#[tauri::command]
async fn voice_model_install(
    app: AppHandle,
    state: State<'_, Arc<VoiceState>>,
    url: String,
    sha256: String,
) -> Result<(), String> {
    if !cpu_supported() {
        return Err("This computer's CPU does not support the desktop Whisper engine.".into());
    }
    let expected = sha256.trim().to_ascii_lowercase();
    if !is_sha256(&expected) {
        return Err("Enter the model's 64-character SHA-256.".into());
    }
    let root = model_dir(&app)?;
    let mutation = ModelMutation::start(Arc::clone(state.inner()))?;
    let hosts: Vec<String> = fs::read(root.join(HOSTS))
        .ok()
        .and_then(|contents| serde_json::from_slice(&contents).ok())
        .ok_or("Add the model's HTTPS host to voice/allowed-hosts.json on this till first.")?;
    let url = approved_url(url.trim(), &hosts)?;
    let is_installed = {
        let root = root.clone();
        let state = Arc::clone(&mutation.0);
        let expected = expected.clone();
        tauri::async_runtime::spawn_blocking(move || {
            matches!(load_installed(&root, &state),
                Ok((ModelStatus::Ready { sha256, .. }, _)) if sha256 == expected)
        })
        .await
        .map_err(|_| "Could not check the installed speech model.")?
    };
    if is_installed {
        return Ok(());
    }
    let temp = Temporary(root.join("model.part"));
    if let Ok(mut progress) = mutation.0.progress.lock() {
        *progress = Some(Progress {
            bytes: 0,
            total_bytes: None,
        });
    }
    download_model(url, &temp.0, &mutation.0).await?;
    tauri::async_runtime::spawn_blocking(move || {
        publish_model(&root, &temp.0, &expected, &mutation.0)
    })
    .await
    .map_err(|_| "Could not verify the model.")??;
    Ok(())
}

#[tauri::command]
async fn voice_model_remove(
    app: AppHandle,
    state: State<'_, Arc<VoiceState>>,
) -> Result<(), String> {
    let root = model_dir(&app)?;
    let mutation = ModelMutation::start(Arc::clone(state.inner()))?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut cache = mutation
            .0
            .model
            .lock()
            .map_err(|_| "Could not remove the speech model.")?;
        discard_old_models(&root, None).map_err(|_| "Could not remove the speech model file.")?;
        match fs::remove_file(root.join(POINTER)) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Err("Could not remove the speech model."),
        }
        *cache = None;
        let _ = fs::remove_file(root.join("model.part"));
        Ok(())
    })
    .await
    .map_err(|_| "Could not remove the speech model.")?
    .map_err(String::from)
}

fn valid_recording_id(id: &str) -> bool {
    id.len() == 36
        && id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
}

#[tauri::command]
fn voice_cancel(state: State<'_, Arc<VoiceState>>, id: String) {
    if !valid_recording_id(&id) {
        return;
    }
    if let Ok(mut recording) = state.recording.lock() {
        if let Some((_, cancel)) = recording
            .active
            .as_ref()
            .filter(|(active, _)| active == &id)
        {
            cancel.store(true, Ordering::Relaxed);
        } else {
            // Cancellation can reach Rust before the raw transcription request.
            if recording.cancelled.len() == 16 {
                recording.cancelled.pop_front();
            }
            recording.cancelled.push_back(id);
        }
    }
}

struct Transcription(Arc<VoiceState>);

impl Drop for Transcription {
    fn drop(&mut self) {
        if let Ok(mut recording) = self.0.recording.lock() {
            recording.active = None;
        }
    }
}

#[tauri::command]
async fn voice_transcribe(
    app: AppHandle,
    state: State<'_, Arc<VoiceState>>,
    request: Request<'_>,
) -> Result<String, String> {
    if !cpu_supported() {
        return Err("This computer's CPU does not support the desktop Whisper engine.".into());
    }
    let root = model_dir(&app)?;
    let id = request
        .headers()
        .get("x-voice-id")
        .and_then(|v| v.to_str().ok())
        .filter(|id| valid_recording_id(id))
        .ok_or("Invalid transcription session.")?;
    let prompt = request
        .headers()
        .get("x-voice-prompt")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if prompt.len() > 4096 {
        return Err("The stock name prompt is invalid.".into());
    }
    let prompt = String::from_utf8(
        base64::Engine::decode(&base64::engine::general_purpose::STANDARD, prompt)
            .map_err(|_| "The stock name prompt is invalid.")?,
    )
    .map_err(|_| "The stock name prompt is invalid.")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Audio must be sent as Float32 bytes.".into());
    };
    let pcm = decode_pcm(bytes)?;
    let cancel = Arc::new(AtomicBool::new(false));
    let active = {
        let mut recording = state
            .recording
            .lock()
            .map_err(|_| "Could not start transcription.")?;
        if recording.cancelled.iter().any(|cancelled| cancelled == id) {
            return Err("Transcription cancelled.".into());
        }
        if recording.active.is_some() {
            return Err("Whisper is still processing the previous recording.".into());
        }
        recording.active = Some((id.to_string(), Arc::clone(&cancel)));
        Transcription(Arc::clone(state.inner()))
    };

    tauri::async_runtime::spawn_blocking(move || {
        let (_, model) = load_installed(&root, &active.0)?;
        model
            .ok_or(NO_MODEL)?
            .transcribe(&pcm, &prompt, DEFAULT_BEAM_SIZE, cancel)
    })
    .await
    .map_err(|_| "Whisper could not finish.")?
    .map_err(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_a_mismatched_hash_without_publishing_a_model() {
        let root = std::env::temp_dir().join(format!(
            "dawa-voice-check-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let file = root.join("model.part");
        fs::write(&file, b"test bytes").unwrap();
        let good_hash = format!("{:x}", Sha256::digest(b"test bytes"));
        assert!(verify_sha256(&file, &good_hash).is_ok());
        assert_eq!(
            publish_model(&root, &file, &"0".repeat(64), &VoiceState::default()),
            Err("The model did not match the expected SHA-256.")
        );
        assert!(!root.join(POINTER).exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn accepts_only_direct_https_urls_on_the_exact_approved_host() {
        let hosts = ["models.example.com".into()];
        assert!(approved_url("https://models.example.com/ggml-small.en-q5_0.bin", &hosts).is_ok());
        for url in [
            "http://models.example.com/model",
            "https://models.example.com.evil.example/model",
            "https://models.example.com:8443/model",
            "https://owner:pass@models.example.com/model",
            "https://models.example.com/model?token=abc",
        ] {
            assert!(approved_url(url, &hosts).is_err());
        }
    }
}
