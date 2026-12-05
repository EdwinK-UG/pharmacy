//! The pharmacy's local relay transport (ADR-027).
//!
//! A phone's PWA is served over https and cannot call a plain-http LAN address (mixed content), so
//! the tills reach the hub PC over **WebRTC data channels**. The hub runs ICE-lite on one UDP port
//! with a long-lived DTLS certificate; the till builds the hub's side of the session itself from
//! the QR code (address, ICE credentials, certificate fingerprint) and the browser pins the
//! certificate. No answer travels back, so no signalling server and no internet are needed: the
//! hub learns a till's ICE username from its first connectivity check.
//!
//! This crate only moves messages. The relay's rules (licence, device proofs, chains) run in the
//! app (`@dawa/sync` `LanHub`), which treats every message as untrusted. Resource bounds here:
//! a peer cap, a message-size cap, a per-peer byte budget, an outgoing-queue cap and a connect
//! timeout.

pub mod queue;
pub mod store;

use std::collections::{HashMap, VecDeque};
use std::io;
use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use sha2::{Digest, Sha256};
use str0m::channel::ChannelId;
use str0m::config::{CryptoProvider, DtlsCert, Fingerprint};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event as RtcEvent, IceCreds, Input, Output, Rtc};

/// The hub's identity: its DTLS certificate and ICE credentials. Kept in the app's data folder so
/// the QR code the tills scanned stays valid across restarts. Nothing in it is a pharmacy secret:
/// the QR shows the credentials and the fingerprint, and every op is sealed and signed end to end.
#[derive(Clone)]
pub struct Identity {
    pub cert_der: Vec<u8>,
    pub key_der: Vec<u8>,
    pub ufrag: String,
    pub pwd: String,
}

impl Identity {
    /// A new certificate (ECDSA P-256, self-signed) and new ICE credentials.
    pub fn generate() -> Identity {
        let provider = str0m_rust_crypto::default_provider();
        let cert = provider
            .dtls_provider
            .generate_certificate()
            .expect("the rust-crypto provider generates certificates");
        let creds = IceCreds::new();
        Identity {
            cert_der: cert.certificate,
            key_der: cert.private_key,
            ufrag: creds.ufrag,
            pwd: creds.pass,
        }
    }

    /// SHA-256 of the certificate: what the QR code pins.
    pub fn fingerprint(&self) -> [u8; 32] {
        Sha256::digest(&self.cert_der).into()
    }

    /// The fingerprint as SDP writes it (`AB:CD:…`).
    pub fn fingerprint_sdp(&self) -> String {
        self.fingerprint()
            .iter()
            .map(|b| format!("{b:02X}"))
            .collect::<Vec<_>>()
            .join(":")
    }

    /// The fingerprint as the QR code carries it (base64url, 43 characters).
    pub fn fingerprint_b64u(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.fingerprint())
    }

    /// One line of text for the app's data folder.
    pub fn to_text(&self) -> String {
        format!(
            "dawa-lan-hub-v1 {} {} {} {}",
            STANDARD.encode(&self.cert_der),
            STANDARD.encode(&self.key_der),
            self.ufrag,
            self.pwd
        )
    }

    pub fn from_text(text: &str) -> Option<Identity> {
        let mut parts = text.split_whitespace();
        if parts.next()? != "dawa-lan-hub-v1" {
            return None;
        }
        let cert_der = STANDARD.decode(parts.next()?).ok()?;
        let key_der = STANDARD.decode(parts.next()?).ok()?;
        let ufrag = parts.next()?.to_string();
        let pwd = parts.next()?.to_string();
        if parts.next().is_some() || !valid_ice_text(&ufrag, 4) || !valid_ice_text(&pwd, 22) {
            return None;
        }
        Some(Identity {
            cert_der,
            key_der,
            ufrag,
            pwd,
        })
    }

    fn dtls_cert(&self) -> DtlsCert {
        DtlsCert {
            certificate: self.cert_der.clone(),
            private_key: self.key_der.clone(),
        }
    }
}

/// RFC 8839: ice-char is ALPHA / DIGIT / "+" / "/".
fn valid_ice_text(s: &str, min: usize) -> bool {
    s.len() >= min
        && s.len() <= 256
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

#[derive(Clone, Debug)]
pub struct Config {
    /// Where to listen (default: every interface, UDP 47820).
    pub bind: SocketAddr,
    /// Tills connected (or connecting) at once. A browser may try a few candidate pairs.
    pub max_peers: usize,
    /// Largest message a till may send (the app frames requests in smaller pieces).
    pub max_message_bytes: usize,
    /// Bytes a till may send per second, averaged over a few seconds.
    pub peer_bytes_per_sec: usize,
    /// Bytes waiting to go to one till before it is dropped as too slow.
    pub max_queued_bytes: usize,
    /// A till that has not opened its channel by then is dropped.
    pub connect_timeout: Duration,
    /// New sessions (each a DTLS handshake) started per second, at most.
    pub new_sessions_per_sec: usize,
}

pub const DEFAULT_PORT: u16 = 47820;

impl Default for Config {
    fn default() -> Self {
        Config {
            bind: SocketAddr::from(([0, 0, 0, 0], DEFAULT_PORT)),
            max_peers: 16,
            max_message_bytes: 64 * 1024,
            peer_bytes_per_sec: 4 * 1024 * 1024,
            max_queued_bytes: 16 * 1024 * 1024,
            connect_timeout: Duration::from_secs(15),
            new_sessions_per_sec: 8,
        }
    }
}

/// What the hub tells the app.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    /// A till opened its channel.
    Connected { peer: u64, addr: SocketAddr },
    /// One message from a till.
    Message { peer: u64, data: Vec<u8> },
    /// A till went away (closed, timed out, or dropped for breaking a limit).
    Closed { peer: u64 },
}

enum Cmd {
    Send(u64, Vec<u8>),
    Close(u64),
    Stop,
}

/// A running hub. Dropping it stops the hub.
pub struct Hub {
    tx: Sender<Cmd>,
    local_addr: SocketAddr,
    peers: Arc<AtomicUsize>,
    thread: Option<JoinHandle<()>>,
}

impl Hub {
    /// Binds the UDP port and starts the hub's thread. `on_event` runs on that thread.
    pub fn start(
        identity: &Identity,
        config: Config,
        on_event: impl FnMut(Event) + Send + 'static,
    ) -> io::Result<Hub> {
        let socket = UdpSocket::bind(config.bind)?;
        socket.set_read_timeout(Some(Duration::from_millis(10)))?;
        let local_addr = socket.local_addr()?;
        let (tx, rx) = mpsc::channel();
        let peers = Arc::new(AtomicUsize::new(0));
        let mut run = Runner::new(
            identity,
            config,
            socket,
            rx,
            Box::new(on_event),
            peers.clone(),
        )?;
        let thread = std::thread::Builder::new()
            .name("dawa-lan-hub".into())
            .spawn(move || run.run())?;
        Ok(Hub {
            tx,
            local_addr,
            peers,
            thread: Some(thread),
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    /// Tills with an open channel.
    pub fn connected(&self) -> usize {
        self.peers.load(Ordering::Relaxed)
    }

    /// Queues one message to a till (dropped if the till is gone).
    pub fn send(&self, peer: u64, data: Vec<u8>) {
        let _ = self.tx.send(Cmd::Send(peer, data));
    }

    pub fn close(&self, peer: u64) {
        let _ = self.tx.send(Cmd::Close(peer));
    }

    pub fn stop(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        let _ = self.tx.send(Cmd::Stop);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for Hub {
    fn drop(&mut self) {
        self.shutdown();
    }
}

struct Peer {
    id: u64,
    rtc: Rtc,
    /// The till's ICE username fragment: a check with another one from the same address is a
    /// new session (the till reconnected), which replaces this one.
    remote_ufrag: String,
    channel: Option<ChannelId>,
    created: Instant,
    /// Byte budget (a token bucket refilled at `peer_bytes_per_sec`, up to two seconds' worth).
    budget: f64,
    refilled: Instant,
    queue: VecDeque<Vec<u8>>,
    queued: usize,
    dead: bool,
}

struct Runner {
    config: Config,
    socket: UdpSocket,
    local: Vec<SocketAddr>,
    rx: Receiver<Cmd>,
    on_event: Box<dyn FnMut(Event) + Send>,
    identity: Identity,
    peers: HashMap<SocketAddr, Peer>,
    by_id: HashMap<u64, SocketAddr>,
    next_id: u64,
    /// When the last sessions started (the per-second cap).
    started: VecDeque<Instant>,
    connected: Arc<AtomicUsize>,
    provider: Arc<CryptoProvider>,
}

impl Runner {
    fn new(
        identity: &Identity,
        config: Config,
        socket: UdpSocket,
        rx: Receiver<Cmd>,
        on_event: Box<dyn FnMut(Event) + Send>,
        connected: Arc<AtomicUsize>,
    ) -> io::Result<Runner> {
        let port = socket.local_addr()?.port();
        // The host candidates the hub answers on: its own addresses (an unspecified bind answers
        // on all of them).
        let bound = socket.local_addr()?.ip();
        let local: Vec<SocketAddr> = if bound.is_unspecified() {
            let mut v: Vec<SocketAddr> = lan_addresses()
                .into_iter()
                .map(|ip| SocketAddr::new(ip, port))
                .collect();
            v.push(SocketAddr::new(IpAddr::from([127, 0, 0, 1]), port));
            v
        } else {
            vec![SocketAddr::new(bound, port)]
        };
        Ok(Runner {
            config,
            socket,
            local,
            rx,
            on_event,
            identity: identity.clone(),
            peers: HashMap::new(),
            by_id: HashMap::new(),
            next_id: 1,
            started: VecDeque::new(),
            connected,
            provider: Arc::new(str0m_rust_crypto::default_provider()),
        })
    }

    fn run(&mut self) {
        let mut buf = vec![0u8; 2048];
        loop {
            // Commands from the app.
            loop {
                match self.rx.try_recv() {
                    Ok(Cmd::Send(id, data)) => self.enqueue(id, data),
                    Ok(Cmd::Close(id)) => self.mark_dead(id),
                    Ok(Cmd::Stop) | Err(TryRecvError::Disconnected) => {
                        for p in self.peers.values_mut() {
                            p.rtc.disconnect();
                        }
                        return;
                    }
                    Err(TryRecvError::Empty) => break,
                }
            }
            // Network input (the read timeout paces the loop).
            match self.socket.recv_from(&mut buf) {
                Ok((n, source)) => {
                    let data = buf[..n].to_vec();
                    self.receive(source, &data);
                }
                Err(e)
                    if e.kind() == io::ErrorKind::WouldBlock
                        || e.kind() == io::ErrorKind::TimedOut => {}
                Err(_) => {} // e.g. an ICMP "port unreachable" reported on Windows: ignore
            }
            let now = Instant::now();
            let ids: Vec<SocketAddr> = self.peers.keys().copied().collect();
            for addr in ids {
                self.drive(addr, now);
            }
            self.reap(now);
        }
    }

    fn receive(&mut self, source: SocketAddr, data: &[u8]) {
        // A till that reconnects from the same address with a new session: drop the old one.
        if let Some(theirs) = stun_username(data)
            .and_then(|u| {
                u.split_once(':')
                    .map(|(o, t)| (o.to_string(), t.to_string()))
            })
            .filter(|(ours, _)| *ours == self.identity.ufrag)
            .map(|(_, t)| t)
        {
            if self
                .peers
                .get(&source)
                .is_some_and(|p| p.remote_ufrag != theirs)
            {
                self.remove(source);
            }
        }
        if !self.peers.contains_key(&source) {
            // Only a connectivity check for THIS hub starts a session (its USERNAME is
            // "<hub ufrag>:<till ufrag>" and its integrity is checked with the hub's password).
            let Some(username) = stun_username(data) else {
                return;
            };
            let Some((ours, theirs)) = username.split_once(':') else {
                return;
            };
            if ours != self.identity.ufrag || !valid_ice_text(theirs, 4) {
                return;
            }
            if self.peers.len() >= self.config.max_peers {
                return;
            }
            let now = Instant::now();
            while self
                .started
                .front()
                .is_some_and(|t| now.saturating_duration_since(*t) > Duration::from_secs(1))
            {
                self.started.pop_front();
            }
            if self.started.len() >= self.config.new_sessions_per_sec {
                return; // silently: the browser retries its check
            }
            self.started.push_back(now);
            let Some(peer) = self.new_peer(theirs) else {
                return;
            };
            self.by_id.insert(peer.id, source);
            self.peers.insert(source, peer);
        }
        let Some(local) = self.local_for(source) else {
            return;
        };
        let Some(peer) = self.peers.get_mut(&source) else {
            return;
        };
        let Ok(contents) = data.try_into() else {
            return;
        };
        let input = Input::Receive(
            Instant::now(),
            Receive {
                proto: Protocol::Udp,
                source,
                destination: local,
                contents,
            },
        );
        if peer.rtc.handle_input(input).is_err() {
            peer.dead = true;
        }
    }

    /// The hub address a till reached: the one on the same network (the first private one
    /// otherwise). str0m needs the destination to match a local candidate.
    fn local_for(&self, source: SocketAddr) -> Option<SocketAddr> {
        if source.ip().is_loopback() {
            return self.local.iter().copied().find(|a| a.ip().is_loopback());
        }
        let same = self
            .local
            .iter()
            .copied()
            .find(|a| same_subnet24(a.ip(), source.ip()));
        same.or_else(|| self.local.iter().copied().find(|a| !a.ip().is_loopback()))
    }

    fn new_peer(&mut self, remote_ufrag: &str) -> Option<Peer> {
        let mut rtc = Rtc::builder()
            .set_crypto_provider(self.provider.clone())
            .set_dtls_cert(self.identity.dtls_cert())
            .set_ice_lite(true)
            // The till's certificate is unknown (it sends no answer); the app authenticates the
            // till by its device proof on every request instead. The till pins OURS.
            .set_fingerprint_verification(false)
            .set_local_ice_credentials(IceCreds {
                ufrag: self.identity.ufrag.clone(),
                pass: self.identity.pwd.clone(),
            })
            .build(Instant::now());
        for a in &self.local {
            if let Ok(c) = Candidate::host(*a, "udp") {
                rtc.add_local_candidate(c);
            }
        }
        let mut api = rtc.direct_api();
        api.set_ice_controlling(false);
        // A lite agent answers checks signed with its own password; the till's password is
        // never needed, so a placeholder stands in.
        api.set_remote_ice_credentials(IceCreds {
            ufrag: remote_ufrag.to_string(),
            pass: "dawahubunusedpassword000".into(),
        });
        api.set_remote_fingerprint(Fingerprint {
            hash_func: "sha-256".into(),
            bytes: vec![0; 32],
        });
        api.start_dtls(false).ok()?;
        api.start_sctp(false);
        let id = self.next_id;
        self.next_id += 1;
        let now = Instant::now();
        Some(Peer {
            id,
            rtc,
            channel: None,
            created: now,
            budget: self.config.peer_bytes_per_sec as f64 * 2.0,
            refilled: now,
            queue: VecDeque::new(),
            queued: 0,
            dead: false,
            remote_ufrag: remote_ufrag.to_string(),
        })
    }

    fn enqueue(&mut self, id: u64, data: Vec<u8>) {
        let Some(addr) = self.by_id.get(&id) else {
            return;
        };
        let Some(peer) = self.peers.get_mut(addr) else {
            return;
        };
        peer.queued += data.len();
        peer.queue.push_back(data);
        if peer.queued > self.config.max_queued_bytes {
            peer.dead = true; // a till that does not read is dropped, not buffered without end
        }
    }

    fn mark_dead(&mut self, id: u64) {
        if let Some(addr) = self.by_id.get(&id) {
            if let Some(p) = self.peers.get_mut(addr) {
                p.dead = true;
            }
        }
    }

    fn drive(&mut self, addr: SocketAddr, now: Instant) {
        let Some(peer) = self.peers.get_mut(&addr) else {
            return;
        };
        if peer.dead {
            return;
        }
        if peer.rtc.handle_input(Input::Timeout(now)).is_err() {
            peer.dead = true;
            return;
        }
        // Send what is queued, as far as the channel takes it.
        if let Some(ch) = peer.channel {
            while let Some(next) = peer.queue.front() {
                let Some(mut c) = peer.rtc.channel(ch) else {
                    break;
                };
                match c.write(true, next) {
                    Ok(true) => {
                        peer.queued -= next.len();
                        peer.queue.pop_front();
                    }
                    Ok(false) => break,
                    Err(_) => {
                        peer.dead = true;
                        break;
                    }
                }
            }
        }
        let mut events = Vec::new();
        loop {
            match peer.rtc.poll_output() {
                Ok(Output::Timeout(_)) => break,
                Ok(Output::Transmit(t)) => {
                    let _ = self.socket.send_to(&t.contents, t.destination);
                }
                Ok(Output::Event(RtcEvent::ChannelOpen(id, _label))) => {
                    if peer.channel.is_none() {
                        peer.channel = Some(id);
                        events.push(Event::Connected {
                            peer: peer.id,
                            addr,
                        });
                    }
                }
                Ok(Output::Event(RtcEvent::ChannelData(d))) => {
                    if Some(d.id) != peer.channel {
                        continue;
                    }
                    if d.data.len() > self.config.max_message_bytes {
                        peer.dead = true;
                        break;
                    }
                    let rate = self.config.peer_bytes_per_sec as f64;
                    let elapsed = now.saturating_duration_since(peer.refilled).as_secs_f64();
                    peer.budget = (peer.budget + elapsed * rate).min(rate * 2.0);
                    peer.refilled = now;
                    peer.budget -= d.data.len() as f64;
                    if peer.budget < 0.0 {
                        peer.dead = true; // over its budget: dropped (it reconnects and retries)
                        break;
                    }
                    events.push(Event::Message {
                        peer: peer.id,
                        data: d.data,
                    });
                }
                Ok(Output::Event(RtcEvent::ChannelClose(id))) => {
                    if Some(id) == peer.channel {
                        peer.dead = true;
                    }
                }
                Ok(Output::Event(_)) => {}
                Err(_) => {
                    peer.dead = true;
                    break;
                }
            }
        }
        for e in events {
            if matches!(e, Event::Connected { .. }) {
                self.connected.fetch_add(1, Ordering::Relaxed);
            }
            (self.on_event)(e);
        }
    }

    fn reap(&mut self, now: Instant) {
        let timeout = self.config.connect_timeout;
        let gone: Vec<SocketAddr> = self
            .peers
            .iter()
            .filter(|(_, p)| {
                p.dead
                    || !p.rtc.is_alive()
                    || (p.channel.is_none() && now.saturating_duration_since(p.created) > timeout)
            })
            .map(|(a, _)| *a)
            .collect();
        for addr in gone {
            self.remove(addr);
        }
    }

    fn remove(&mut self, addr: SocketAddr) {
        if let Some(mut p) = self.peers.remove(&addr) {
            p.rtc.disconnect();
            self.by_id.remove(&p.id);
            if p.channel.is_some() {
                self.connected.fetch_sub(1, Ordering::Relaxed);
                (self.on_event)(Event::Closed { peer: p.id });
            }
        }
    }
}

fn same_subnet24(a: IpAddr, b: IpAddr) -> bool {
    match (a, b) {
        (IpAddr::V4(a), IpAddr::V4(b)) => a.octets()[..3] == b.octets()[..3],
        _ => false,
    }
}

/// The USERNAME attribute of a STUN binding request, if `b` is one.
pub fn stun_username(b: &[u8]) -> Option<String> {
    if b.len() < 20 || b[0] & 0xC0 != 0 || u16::from_be_bytes([b[0], b[1]]) != 0x0001 {
        return None;
    }
    if u32::from_be_bytes([b[4], b[5], b[6], b[7]]) != 0x2112_A442 {
        return None;
    }
    let mut i = 20;
    while i + 4 <= b.len() {
        let t = u16::from_be_bytes([b[i], b[i + 1]]);
        let l = u16::from_be_bytes([b[i + 2], b[i + 3]]) as usize;
        if i + 4 + l > b.len() {
            return None;
        }
        if t == 0x0006 {
            return String::from_utf8(b[i + 4..i + 4 + l].to_vec()).ok();
        }
        i += 4 + ((l + 3) & !3);
    }
    None
}

/// This PC's private IPv4 addresses (Wi-Fi, Ethernet, a hotspot it hosts): what the QR lists.
/// At most four; loopback and link-local are left out.
pub fn lan_addresses() -> Vec<IpAddr> {
    let mut out: Vec<IpAddr> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|i| match i.ip() {
            IpAddr::V4(v4) if v4.is_private() && !v4.is_loopback() && !v4.is_link_local() => {
                Some(IpAddr::V4(v4))
            }
            _ => None,
        })
        .collect();
    out.sort();
    out.dedup();
    out.truncate(4);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_round_trips_and_rejects_junk() {
        let id = Identity::generate();
        let back = Identity::from_text(&id.to_text()).expect("parses");
        assert_eq!(back.fingerprint(), id.fingerprint());
        assert_eq!(back.ufrag, id.ufrag);
        assert_eq!(id.fingerprint_b64u().len(), 43);
        assert_eq!(id.fingerprint_sdp().len(), 32 * 3 - 1);
        assert!(Identity::from_text("dawa-lan-hub-v1 AA== AA== bad! pwd").is_none());
        assert!(Identity::from_text("something else").is_none());
    }

    #[test]
    fn reads_the_username_of_a_binding_request_only() {
        let mut m = vec![0x00, 0x01, 0x00, 0x0c, 0x21, 0x12, 0xA4, 0x42];
        m.extend_from_slice(&[7; 12]);
        m.extend_from_slice(&[0x00, 0x06, 0x00, 0x07]);
        m.extend_from_slice(b"abcd:xy\0");
        assert_eq!(stun_username(&m).as_deref(), Some("abcd:xy"));
        m[0] = 0x01; // 0x0101: a binding success response
        assert_eq!(stun_username(&m), None);
        assert_eq!(stun_username(b"\x16\xfe\xfd"), None); // DTLS
    }

    /// The parsing before authentication is the hub's only exposure to anyone on the network:
    /// random, truncated and mutated packets never panic.
    #[test]
    fn stun_parsing_survives_garbage() {
        let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut next = || {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x
        };
        let mut valid = vec![0x00, 0x01, 0x00, 0x0c, 0x21, 0x12, 0xA4, 0x42];
        valid.extend_from_slice(&[7; 12]);
        valid.extend_from_slice(&[0x00, 0x06, 0x00, 0x07]);
        valid.extend_from_slice(b"abcd:xy\0");
        for round in 0..200_000 {
            let mut b: Vec<u8> = if round % 2 == 0 {
                (0..(next() % 96) as usize).map(|_| next() as u8).collect()
            } else {
                let mut v = valid.clone();
                let i = (next() as usize) % v.len();
                v[i] = next() as u8;
                v.truncate((next() as usize) % (v.len() + 1));
                v
            };
            if round % 3 == 0 && b.len() >= 8 {
                b[4..8].copy_from_slice(&[0x21, 0x12, 0xA4, 0x42]);
            }
            let _ = stun_username(&b);
        }
    }
}
