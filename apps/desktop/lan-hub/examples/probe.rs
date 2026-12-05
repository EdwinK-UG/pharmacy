//! LAN probe (ADR-027 `[VALIDATE]`): a hub that echoes whatever a till sends, so the owner (or a
//! tester) can check a phone reaches the PC over WebRTC on a real Wi-Fi or hotspot, before the
//! app's own hub is switched on. It prints a QR code per address of this PC; the phone's camera
//! opens the probe page, which connects and reports PASS or FAIL.
//!
//!   probe [--port 47820] [--page https://…/lan-probe.html] [--bind 0.0.0.0] [--json]
//!
//! `--json` prints one line of JSON with the connection details (for the automated browser test).
//! The identity is kept in `lan-probe-identity.txt` in the working folder, so a code scanned once
//! stays valid when the probe is run again.

use std::net::{IpAddr, SocketAddr};
use std::sync::mpsc;

use dawa_lan_hub::{lan_addresses, Config, Event, Hub, Identity, DEFAULT_PORT};

fn arg(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
}

fn main() {
    let port: u16 = arg("--port")
        .and_then(|p| p.parse().ok())
        .unwrap_or(DEFAULT_PORT);
    let page = arg("--page").unwrap_or_else(|| "https://app.dawatill.app/lan-probe.html".into());
    let bind: IpAddr = arg("--bind")
        .and_then(|b| b.parse().ok())
        .unwrap_or(IpAddr::from([0, 0, 0, 0]));
    let json = std::env::args().any(|a| a == "--json");

    let id_file = "lan-probe-identity.txt";
    let identity = std::fs::read_to_string(id_file)
        .ok()
        .and_then(|t| Identity::from_text(&t))
        .unwrap_or_else(|| {
            let id = Identity::generate();
            let _ = std::fs::write(id_file, id.to_text());
            id
        });

    let (tx, rx) = mpsc::channel();
    let config = Config {
        bind: SocketAddr::new(bind, port),
        ..Config::default()
    };
    let hub = match Hub::start(&identity, config, move |e| {
        let _ = tx.send(e);
    }) {
        Ok(h) => h,
        Err(e) => {
            eprintln!(
                "Could not open UDP port {port}: {e}. Is another probe or the app's hub running?"
            );
            std::process::exit(1);
        }
    };
    let port = hub.local_addr().port();
    let addrs: Vec<String> = if bind.is_unspecified() {
        lan_addresses()
            .iter()
            .map(|ip| format!("{ip}:{port}"))
            .collect()
    } else {
        vec![format!("{bind}:{port}")]
    };
    let fragment = |a: &str| {
        let enc = |s: &str| s.replace('+', "%2B").replace('/', "%2F");
        format!(
            "a={a}&u={}&p={}&f={}",
            enc(&identity.ufrag),
            enc(&identity.pwd),
            identity.fingerprint_b64u()
        )
    };
    if json {
        println!(
            "{{\"port\":{port},\"addrs\":[{}],\"ufrag\":\"{}\",\"pwd\":\"{}\",\"fingerprint\":\"{}\",\"fingerprintSdp\":\"{}\"}}",
            addrs.iter().map(|a| format!("\"{a}\"")).collect::<Vec<_>>().join(","),
            identity.ufrag,
            identity.pwd,
            identity.fingerprint_b64u(),
            identity.fingerprint_sdp()
        );
    } else {
        println!("DawaTill LAN probe (TEST tool). UDP port {port}. Leave this window open.");
        if addrs.is_empty() {
            println!(
                "This PC has no private network address. Connect it to the Wi-Fi or hotspot first."
            );
        }
        for a in &addrs {
            let url = format!("{page}#{}", fragment(a));
            println!("\nAddress {a}. Scan with the phone's camera, or open:\n{url}\n");
            if let Ok(code) = qrcode::QrCode::new(url.as_bytes()) {
                let text = code
                    .render::<qrcode::render::unicode::Dense1x2>()
                    .dark_color(qrcode::render::unicode::Dense1x2::Light)
                    .light_color(qrcode::render::unicode::Dense1x2::Dark)
                    .build();
                println!("{text}");
            }
        }
        println!("Waiting for phones. Press Ctrl+C to stop.");
    }

    let mut bytes: u64 = 0;
    for e in rx {
        match e {
            Event::Connected { peer, addr } => println!("PHONE {peer} CONNECTED from {addr}"),
            Event::Message { peer, data } => {
                bytes += data.len() as u64;
                hub.send(peer, data);
            }
            Event::Closed { peer } => println!("PHONE {peer} LEFT ({bytes} bytes echoed in total)"),
        }
    }
}
