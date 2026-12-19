//! The local-network hub in the desktop app (ADR-027): the WebRTC side (`dawa-lan-hub`) and the
//! hub's own file of sealed batches. The relay's rules run in the page (`LanHub`); these commands
//! only move bytes. Every command is `async` so nothing here runs on the UI thread.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use dawa_lan_hub::identity_file::load_scoped;
use dawa_lan_hub::queue::EventQueue;
use dawa_lan_hub::store::{ListQuery, Store};
use dawa_lan_hub::{lan_addresses, Config, Hub, Identity, DEFAULT_PORT};
use serde::Serialize;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager, State};

use crate::lan_host::{
    allow_through_firewall, firewall_state, network_identity, AllowOutcome, KeepAwake,
};

/// The hub binds the first free port of `DEFAULT_PORT..DEFAULT_PORT + HUB_PORTS`.
const HUB_PORTS: u16 = 4;

/// Events waiting for the page, at most this many bytes (beyond it the oldest messages go).
const QUEUE_BYTES: usize = 64 * 1024 * 1024;

pub struct LanState {
    hub: Mutex<Option<Running>>,
    store: Mutex<Option<Store>>,
    /// The running hub's events. A new queue for each start, so a wait still parked on an earlier
    /// hub's queue (the page's previous loop) can never take this hub's events.
    queue: Mutex<Arc<EventQueue>>,
    /// Counts hub starts: each hub hands out peer ids from `generation << 32`, so an id of an
    /// earlier hub never names a till of this one.
    generation: Mutex<u64>,
}

impl Default for LanState {
    fn default() -> Self {
        LanState {
            hub: Mutex::new(None),
            store: Mutex::new(None),
            queue: Mutex::new(Arc::new(EventQueue::new(QUEUE_BYTES))),
            generation: Mutex::new(0),
        }
    }
}

struct Running {
    hub: Hub,
    identity: Identity,
    max_sessions_per_ip: usize,
    /// The pharmacy and sync key it serves (its identity belongs to them).
    scope: String,
    /// The network the hub was started on (its default gateway), to notice a move to another one.
    network: Option<String>,
    /// The PC stays awake while the hub runs (dropped, and so released, when it stops).
    _awake: KeepAwake,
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
    /// The network the hub was started on (`lan_network_identity` then), if known.
    network: Option<String>,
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

/// What Windows Firewall does for the hub: `allowed`, `missing`, `blocked` (a rule blocks this
/// program), or `unknown` (not Windows, or it cannot be told).
#[tauri::command(async)]
pub fn lan_firewall_status() -> &'static str {
    firewall_state().as_str()
}

/// Adds the firewall rule through one Windows permission prompt: `allowed`, `declined`, or `asking`
/// (a prompt from an earlier request is still open); an error when it could not be added.
#[tauri::command(async)]
pub fn lan_firewall_allow() -> Result<&'static str, String> {
    Ok(match allow_through_firewall(DEFAULT_PORT, HUB_PORTS)? {
        AllowOutcome::Allowed => "allowed",
        AllowOutcome::Declined => "declined",
        AllowOutcome::AlreadyAsking => "asking",
    })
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
        network: r.network.clone(),
    }
}

/// A pharmacy scope as the page gives it: at most 200 characters of `[A-Za-z0-9_-|.:]`.
fn valid_scope(scope: &str) -> bool {
    scope.len() <= 200
        && scope
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_-|.:".contains(c))
}

/// A new, empty event queue for the hub about to run. The old one is closed, so the page's wait
/// still parked on it returns at once and its next wait takes the new hub's events (R6-N9).
fn replace_queue(state: &LanState) -> Result<Arc<EventQueue>, String> {
    let queue = Arc::new(EventQueue::new(QUEUE_BYTES));
    let old = std::mem::replace(
        &mut *state.queue.lock().map_err(|e| e.to_string())?,
        queue.clone(),
    );
    old.close();
    Ok(queue)
}

/// The first peer id of the next hub: `generation << 32`, a new generation for each start.
fn next_first_peer_id(state: &LanState) -> Result<u64, String> {
    let mut g = state.generation.lock().map_err(|e| e.to_string())?;
    *g += 1;
    Ok((*g << 32) | 1)
}

/// Starts the hub (or reports the running one). The identity is kept in the app's data folder so
/// the QR code the tills scanned stays valid across restarts.
#[tauri::command(async)]
pub fn lan_hub_start(
    app: AppHandle,
    state: State<'_, LanState>,
    max_sessions_per_ip: Option<usize>,
    scope: Option<String>,
) -> Result<HubInfo, String> {
    let cap = max_sessions_per_ip.unwrap_or(2).clamp(1, 16);
    let scope = scope.unwrap_or_default();
    if !valid_scope(&scope) {
        return Err("Not a pharmacy scope".into());
    }
    let mut guard = state.hub.lock().map_err(|e| e.to_string())?;
    if let Some(r) = guard.as_ref() {
        if r.max_sessions_per_ip == cap && r.scope == scope {
            return Ok(info_of(r));
        }
        // Another tills-per-address setting, or another pharmacy or sync key (a new identity,
        // review S1): start again with it.
        if let Some(old) = guard.take() {
            old.hub.stop();
        }
    }
    let queue = replace_queue(&state)?;
    let first_peer_id = next_first_peer_id(&state)?;
    let file = data_dir(&app)?.join("lan-hub-identity.txt");
    let identity = load_scoped(&file, &scope).map_err(|e| e.to_string())?;
    let mut last_err = String::new();
    // The usual port, or the next few when another program holds it.
    for port in DEFAULT_PORT..DEFAULT_PORT + HUB_PORTS {
        let q = queue.clone();
        let config = Config {
            bind: std::net::SocketAddr::from(([0, 0, 0, 0], port)),
            // More than two only where several tills share one address (a double NAT).
            max_sessions_per_ip: cap,
            first_peer_id,
            ..Config::default()
        };
        match Hub::start(&identity, config, move |e| q.push(e)) {
            Ok(hub) => {
                let running = Running {
                    hub,
                    identity,
                    max_sessions_per_ip: cap,
                    scope: scope.clone(),
                    network: network_identity(),
                    _awake: KeepAwake::start(),
                };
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
    // Nothing of the stopped hub is left for a later one: a fresh, empty queue.
    replace_queue(&state)?;
    Ok(())
}

/// For "Set up as a new device" (wipe.rs): stops the hub and closes its store, so their files can be
/// deleted (Windows cannot delete a file that is open). Returns the store's guard, held closed while
/// the files go, so nothing reopens it meanwhile.
pub(crate) fn close_for_wipe(
    state: &LanState,
) -> Result<std::sync::MutexGuard<'_, Option<Store>>, String> {
    if let Some(r) = state.hub.lock().map_err(|e| e.to_string())?.take() {
        r.hub.stop();
    }
    replace_queue(state)?;
    let mut store = state.store.lock().map_err(|e| e.to_string())?;
    *store = None;
    Ok(store)
}

/// Which network the PC is on now (its default gateway), or null: the page turns the hub off when
/// it differs from the one the hub was started on (ADR-027 §2a).
#[tauri::command(async)]
pub fn lan_network_identity() -> Option<String> {
    network_identity()
}

#[tauri::command(async)]
pub fn lan_hub_info(state: State<'_, LanState>) -> Result<Option<HubInfo>, String> {
    let guard = state.hub.lock().map_err(|e| e.to_string())?;
    Ok(guard.as_ref().map(info_of))
}

/// Waits up to `wait_ms` (at most 20 s) for the hub's next events: tills connecting, their
/// messages (base64) and their leaving.
/// The wait runs on the blocking pool (`spawn_blocking`), never on an async runtime worker.
#[tauri::command]
pub async fn lan_hub_next(
    state: State<'_, LanState>,
    wait_ms: u64,
) -> Result<Vec<HubEvent>, String> {
    let queue = state.queue.lock().map_err(|e| e.to_string())?.clone();
    let events = tauri::async_runtime::spawn_blocking(move || {
        queue.next(Duration::from_millis(wait_ms.min(20_000)), 512)
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(events
        .into_iter()
        .map(|w| HubEvent {
            kind: w.kind,
            peer: w.peer,
            data: w.data,
        })
        .collect())
}

/// The frames of one message, as the page packs them: each is a 4-byte big-endian length and
/// that many bytes. At least one; nothing after the last.
fn unpack_frames(body: &[u8]) -> Result<Vec<Vec<u8>>, String> {
    let mut frames = Vec::new();
    let mut rest = body;
    while !rest.is_empty() {
        let Some((len, tail)) = rest.split_first_chunk::<4>() else {
            return Err("A frame is cut short".into());
        };
        let len = u32::from_be_bytes(*len) as usize;
        if tail.len() < len {
            return Err("A frame is cut short".into());
        }
        frames.push(tail[..len].to_vec());
        rest = &tail[len..];
    }
    if frames.is_empty() {
        return Err("No frame was sent".into());
    }
    Ok(frames)
}

/// One whole message to a till: the raw request body holds its frames (`unpack_frames`), the till
/// is in the `x-peer` header. ONE call per message, queued in one piece (`Hub::send_many`): Tauri
/// runs every command as its own task, so one call per frame let two frames swap places on the
/// way to the hub and broke the till's answer (R6-S1).
#[tauri::command(async)]
pub fn lan_hub_send(state: State<'_, LanState>, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(body) = request.body() else {
        return Err("The message was not sent as bytes".to_string());
    };
    let frames = unpack_frames(body)?;
    let peer: u64 = request
        .headers()
        .get("x-peer")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .ok_or("No till given")?;
    let guard = state.hub.lock().map_err(|e| e.to_string())?;
    if let Some(r) = guard.as_ref() {
        r.hub.send_many(peer, frames);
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
    with_store_at(state, || Ok(data_dir(app)?.join("lan-hub.sqlite")), f)
}

/// The hub's store, opened at `path()` the first time; an error (as text for the page) when it
/// cannot be opened or the query fails. A failed open is tried again on the next call.
fn with_store_at<T>(
    state: &LanState,
    path: impl FnOnce() -> Result<PathBuf, String>,
    f: impl FnOnce(&mut Store) -> rusqlite::Result<T>,
) -> Result<T, String> {
    let mut guard = state.store.lock().map_err(|e| e.to_string())?;
    if guard.is_none() {
        *guard = Some(Store::open(&path()?).map_err(|e| e.to_string())?);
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn a_restart_closes_the_old_queue_so_a_parked_wait_returns_at_once() {
        let state = LanState::default();
        let old = state.queue.lock().unwrap().clone();
        let parked = {
            let old = old.clone();
            std::thread::spawn(move || {
                let t0 = Instant::now();
                let got = old.next(Duration::from_secs(5), 10);
                (got, t0.elapsed())
            })
        };
        std::thread::sleep(Duration::from_millis(30));
        let new = replace_queue(&state).unwrap();
        let (got, waited) = parked.join().unwrap();
        assert!(got.is_empty());
        assert!(waited < Duration::from_secs(2), "waited {waited:?}");
        assert!(old.is_closed());
        assert!(!new.is_closed());
        assert!(Arc::ptr_eq(&new, &state.queue.lock().unwrap()));
        assert!(!Arc::ptr_eq(&new, &old));
    }

    #[test]
    fn each_start_hands_out_peer_ids_of_its_own_generation() {
        let state = LanState::default();
        let a = next_first_peer_id(&state).unwrap();
        let b = next_first_peer_id(&state).unwrap();
        assert_eq!(a, (1 << 32) | 1);
        assert_eq!(b, (2 << 32) | 1);
        // No id the first hub hands out (up to 2^32 - 1 tills) reaches the second's range.
        assert!(a + u32::MAX as u64 - 1 < b);
    }

    #[test]
    fn only_a_pharmacy_scope_is_accepted() {
        assert!(valid_scope(""));
        assert!(valid_scope("ten-1|key.v2:abc_DEF"));
        assert!(valid_scope(&"a".repeat(200)));
        assert!(!valid_scope(&"a".repeat(201)));
        for bad in ["a b", "a\nb", "a/b", "a\\b", "é", "a;b", "a\"b"] {
            assert!(!valid_scope(bad), "{bad:?}");
        }
    }

    #[test]
    fn frames_unpack_in_order_and_a_bad_body_is_refused() {
        let mut body = Vec::new();
        for f in [&b"first"[..], b"", &[7u8; 300][..]] {
            body.extend_from_slice(&(f.len() as u32).to_be_bytes());
            body.extend_from_slice(f);
        }
        let frames = unpack_frames(&body).unwrap();
        assert_eq!(frames, vec![b"first".to_vec(), Vec::new(), vec![7u8; 300]]);
        assert!(unpack_frames(&[]).is_err());
        assert!(unpack_frames(&[0, 0, 0]).is_err());
        assert!(unpack_frames(&[0, 0, 0, 5, 1, 2]).is_err());
        let mut trailing = body.clone();
        trailing.push(9);
        assert!(unpack_frames(&trailing).is_err());
    }

    #[test]
    fn the_store_reports_an_unopenable_file_and_opens_once_it_can() {
        let dir = std::env::temp_dir().join(format!("dawa-lan-store-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("a-folder.sqlite")).unwrap();
        let state = LanState::default();
        // A folder where the file should be: an error for the page, and nothing opened.
        let err =
            with_store_at(&state, || Ok(dir.join("a-folder.sqlite")), |s| s.get("m")).unwrap_err();
        assert!(!err.is_empty());
        assert!(state.store.lock().unwrap().is_none());
        // The data folder itself cannot be found: that error reaches the page too.
        let err =
            with_store_at(&state, || Err("no data folder".into()), |s| s.get("m")).unwrap_err();
        assert_eq!(err, "no data folder");
        // Then a good file: opened once, and kept.
        let path = dir.join("lan-hub.sqlite");
        with_store_at(
            &state,
            || Ok(path.clone()),
            |s| s.commit(&[("m".into(), "{}".into())], &[]),
        )
        .unwrap();
        let got = with_store_at(&state, || panic!("not opened again"), |s| s.get("m")).unwrap();
        assert_eq!(got.as_deref(), Some("{}"));
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
