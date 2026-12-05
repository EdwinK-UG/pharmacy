//! The hub's WebRTC side on standard input and output (TEST tool): what the desktop app does with
//! Tauri commands, for the browser E2E (`e2e-lan/`), where the relay's rules (`LanHub`) run in
//! Node. Out: one JSON line `{"info":{…}}`, then one line per event
//! (`{"kind":"message","peer":1,"data":"<base64>"}`). In: `{"send":1,"data":"<base64>"}` or
//! `{"close":1}` per line.
//!
//!   bridge [--bind 127.0.0.1] [--port 47820]

use std::io::{BufRead, Write};
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use dawa_lan_hub::queue::EventQueue;
use dawa_lan_hub::{Config, Hub, Identity, DEFAULT_PORT};

fn arg(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
}

fn main() {
    let bind: IpAddr = arg("--bind")
        .and_then(|b| b.parse().ok())
        .unwrap_or(IpAddr::from([127, 0, 0, 1]));
    let port: u16 = arg("--port")
        .and_then(|p| p.parse().ok())
        .unwrap_or(DEFAULT_PORT);
    let identity = Identity::generate();
    let queue = Arc::new(EventQueue::new(64 * 1024 * 1024));
    let q = queue.clone();
    let hub = Hub::start(
        &identity,
        Config {
            bind: SocketAddr::new(bind, port),
            ..Config::default()
        },
        move |e| q.push(e),
    )
    .expect("the UDP port opens");
    println!(
        "{}",
        serde_json::json!({ "info": {
            "addrs": [hub.local_addr().to_string()],
            "ufrag": identity.ufrag,
            "pwd": identity.pwd,
            "fingerprint": identity.fingerprint_b64u(),
        }})
    );
    std::thread::spawn(move || loop {
        let events = queue.next(Duration::from_secs(1), 256);
        let mut out = std::io::stdout().lock();
        for e in events {
            let _ = writeln!(out, "{}", e.to_json());
        }
        let _ = out.flush();
    });
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        if let (Some(peer), Some(data)) = (v["send"].as_u64(), v["data"].as_str()) {
            if let Ok(bytes) = STANDARD.decode(data) {
                hub.send(peer, bytes);
            }
        } else if let Some(peer) = v["close"].as_u64() {
            hub.close(peer);
        }
    }
}
