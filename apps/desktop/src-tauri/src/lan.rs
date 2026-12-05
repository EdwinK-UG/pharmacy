//! The local-network hub in the desktop app (ADR-027): the WebRTC side (`dawa-lan-hub`) and the
//! hub's own file of sealed batches. The relay's rules run in the page (`LanHub`); these commands
//! only move bytes. Every command is `async` so nothing here runs on the UI thread.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use dawa_lan_hub::queue::EventQueue;
use dawa_lan_hub::store::{ListQuery, Store};
use dawa_lan_hub::{lan_addresses, Config, Hub, Identity, DEFAULT_PORT};
use serde::Serialize;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager, State};

/// Events waiting for the page, at most this many bytes (beyond it the oldest messages go).
const QUEUE_BYTES: usize = 64 * 1024 * 1024;

pub struct LanState {
    hub: Mutex<Option<Running>>,
    store: Mutex<Option<Store>>,
    queue: Arc<EventQueue>,
}

impl Default for LanState {
    fn default() -> Self {
        LanState {
            hub: Mutex::new(None),
            store: Mutex::new(None),
            queue: Arc::new(EventQueue::new(QUEUE_BYTES)),
        }
    }
}

struct Running {
    hub: Hub,
    identity: Identity,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HubInfo {
    port: u16,
    /// `ip:port` per private address of this PC (what the QR code lists).
    addrs: Vec<String>,
    ufrag: String,
    pwd: String,
    /// SHA-256 of the hub's certificate, base64url.
    fingerprint: String,
    /// Tills connected now.
    connected: usize,
}

#[derive(Serialize)]
pub struct HubEvent {
    kind: &'static str,
    peer: u64,
    data: Option<String>,
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("failed to resolve app_data_dir: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn info_of(r: &Running) -> HubInfo {
    let port = r.hub.local_addr().port();
    HubInfo {
        port,
        addrs: lan_addresses()
            .iter()
            .map(|ip| format!("{ip}:{port}"))
            .collect(),
        ufrag: r.identity.ufrag.clone(),
        pwd: r.identity.pwd.clone(),
        fingerprint: r.identity.fingerprint_b64u(),
        connected: r.hub.connected(),
    }
}

/// Starts the hub (or reports the running one). The identity is kept in the app's data folder so
/// the QR code the tills scanned stays valid across restarts.
#[tauri::command(async)]
pub fn lan_hub_start(
    app: AppHandle,
    state: State<'_, LanState>,
    max_sessions_per_ip: Option<usize>,
) -> Result<HubInfo, String> {
    let mut guard = state.hub.lock().map_err(|e| e.to_string())?;
    if let Some(r) = guard.as_ref() {
        return Ok(info_of(r));
    }
    let file = data_dir(&app)?.join("lan-hub-identity.txt");
    let identity = match std::fs::read_to_string(&file)
        .ok()
        .and_then(|t| Identity::from_text(&t))
    {
        Some(id) => id,
        None => {
            let id = Identity::generate();
            std::fs::write(&file, id.to_text()).map_err(|e| e.to_string())?;
            id
        }
    };
    let mut last_err = String::new();
    // The usual port, or the next few when another program holds it.
    for port in DEFAULT_PORT..DEFAULT_PORT + 4 {
        let q = state.queue.clone();
        let config = Config {
            bind: std::net::SocketAddr::from(([0, 0, 0, 0], port)),
            // More than two only where several tills share one address (a double NAT).
            max_sessions_per_ip: max_sessions_per_ip.unwrap_or(2).clamp(1, 16),
            ..Config::default()
        };
        match Hub::start(&identity, config, move |e| q.push(e)) {
            Ok(hub) => {
                let running = Running { hub, identity };
                let info = info_of(&running);
                *guard = Some(running);
                return Ok(info);
            }
            Err(e) => last_err = e.to_string(),
        }
    }
    Err(format!(
        "The local network port could not be opened: {last_err}"
    ))
}

#[tauri::command(async)]
pub fn lan_hub_stop(state: State<'_, LanState>) -> Result<(), String> {
    let running = state.hub.lock().map_err(|e| e.to_string())?.take();
    if let Some(r) = running {
        r.hub.stop();
    }
    Ok(())
}

#[tauri::command(async)]
pub fn lan_hub_info(state: State<'_, LanState>) -> Result<Option<HubInfo>, String> {
    let guard = state.hub.lock().map_err(|e| e.to_string())?;
    Ok(guard.as_ref().map(info_of))
}

/// Waits up to `wait_ms` (at most 20 s) for the hub's next events: tills connecting, their
/// messages (base64) and their leaving.
#[tauri::command(async)]
pub fn lan_hub_next(state: State<'_, LanState>, wait_ms: u64) -> Vec<HubEvent> {
    let queue = state.queue.clone();
    queue
        .next(Duration::from_millis(wait_ms.min(20_000)), 512)
        .into_iter()
        .map(|w| HubEvent {
            kind: w.kind,
            peer: w.peer,
            data: w.data,
        })
        .collect()
}

/// One message to a till: the bytes are the raw request body, the till in the `x-peer` header.
#[tauri::command(async)]
pub fn lan_hub_send(state: State<'_, LanState>, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("The message was not sent as bytes".to_string());
    };
    let peer: u64 = request
        .headers()
        .get("x-peer")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .ok_or("No till given")?;
    let guard = state.hub.lock().map_err(|e| e.to_string())?;
    if let Some(r) = guard.as_ref() {
        r.hub.send(peer, data.clone());
    }
    Ok(())
}

#[tauri::command(async)]
pub fn lan_hub_close_peer(state: State<'_, LanState>, peer: u64) -> Result<(), String> {
    let guard = state.hub.lock().map_err(|e| e.to_string())?;
    if let Some(r) = guard.as_ref() {
        r.hub.close(peer);
    }
    Ok(())
}

fn with_store<T>(
    app: &AppHandle,
    state: &State<'_, LanState>,
    f: impl FnOnce(&mut Store) -> rusqlite::Result<T>,
) -> Result<T, String> {
    let mut guard = state.store.lock().map_err(|e| e.to_string())?;
    if guard.is_none() {
        let path = data_dir(app)?.join("lan-hub.sqlite");
        *guard = Some(Store::open(&path).map_err(|e| e.to_string())?);
    }
    let store = guard
        .as_mut()
        .ok_or("The local network store is not open")?;
    f(store).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn lan_store_get(
    app: AppHandle,
    state: State<'_, LanState>,
    key: String,
) -> Result<Option<String>, String> {
    with_store(&app, &state, |s| s.get(&key))
}

#[tauri::command(async)]
pub fn lan_store_list(
    app: AppHandle,
    state: State<'_, LanState>,
    prefix: String,
    start: Option<String>,
    end: Option<String>,
    reverse: Option<bool>,
    limit: Option<u32>,
) -> Result<Vec<(String, String)>, String> {
    let q = ListQuery {
        prefix,
        start,
        end,
        reverse: reverse.unwrap_or(false),
        limit,
    };
    with_store(&app, &state, |s| s.list(&q))
}

#[tauri::command(async)]
pub fn lan_store_commit(
    app: AppHandle,
    state: State<'_, LanState>,
    puts: Vec<(String, String)>,
    deletes: Vec<String>,
) -> Result<(), String> {
    with_store(&app, &state, |s| s.commit(&puts, &deletes))
}
