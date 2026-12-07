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

pub mod identity_file;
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
    /// A session that receives nothing for this long is dropped (a browser sends ICE consent
    /// checks every few seconds while it lives). A till that reconnected from the same address
    /// then gets in: a new session never ends a live one.
    pub idle_timeout: Duration,
    /// Sessions from one IP address at once (a till needs one, two while it reconnects): someone
    /// holding the code cannot take every slot from one machine. Raise it where several tills
    /// share one address (a double NAT: tills behind a travel router on the shop's Wi-Fi).
    pub max_sessions_per_ip: usize,
    /// How long a session that has not opened its channel is protected from being displaced by a
    /// new one at a cap (a real till finishes DTLS within about a second).
    pub half_open_grace: Duration,
    /// The first peer id this hub hands out. The app starts each hub (after a restart) further
    /// on, so an id from an earlier hub never names a till of this one.
    pub first_peer_id: u64,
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
            idle_timeout: Duration::from_secs(20),
            max_sessions_per_ip: 2,
            half_open_grace: Duration::from_secs(2),
            first_peer_id: 1,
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
    started: Arc<AtomicUsize>,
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
        let started = Arc::new(AtomicUsize::new(0));
        let mut run = Runner::new(
            identity,
            config,
            socket,
            rx,
            Box::new(on_event),
            peers.clone(),
            started.clone(),
        )?;
        let thread = std::thread::Builder::new()
            .name("dawa-lan-hub".into())
            .spawn(move || run.run())?;
        Ok(Hub {
            tx,
            local_addr,
            peers,
            started,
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

    /// Sessions started since the hub started (each one an authenticated check), for tests.
    pub fn sessions_started(&self) -> usize {
        self.started.load(Ordering::Relaxed)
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
    /// The till's ICE username fragment (str0m checks its later checks against it).
    remote_ufrag: String,
    channel: Option<ChannelId>,
    created: Instant,
    /// When the last packet from the till arrived (an idle session is dropped).
    last_rx: Instant,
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
    sessions_started: Arc<AtomicUsize>,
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
        sessions_started: Arc<AtomicUsize>,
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
        let first_peer_id = config.first_peer_id.max(1);
        Ok(Runner {
            config,
            socket,
            local,
            rx,
            on_event,
            identity: identity.clone(),
            peers: HashMap::new(),
            by_id: HashMap::new(),
            next_id: first_peer_id,
            started: VecDeque::new(),
            connected,
            sessions_started,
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
        let now = Instant::now();
        // A check for THIS hub (its USERNAME is "<hub ufrag>:<till ufrag>") counts only with a
        // valid MESSAGE-INTEGRITY under the hub's password, checked here before anything else:
        // the ufrag is not secret (it is in the QR and in clear in every till's checks).
        let mut till_ufrag: Option<String> = None;
        if stun_username(data).is_some_and(|u| {
            u.split_once(':')
                .is_some_and(|(ours, _)| ours == self.identity.ufrag)
        }) {
            // Verified first, always (an HMAC is cheap): a correctly signed check is never refused
            // because of what others sent from the same address, which anyone can spoof.
            match authenticated_check(data, &self.identity.ufrag, &self.identity.pwd) {
                Some(theirs) => till_ufrag = Some(theirs),
                None => return, // silently
            }
        }
        if let Some(peer) = self.peers.get(&source) {
            // A check with another till ufrag from a live session's address never ends that
            // session (it could be spoofed by anyone holding the code); it waits until the old
            // one is idle and dropped, then starts as a new session.
            if till_ufrag.as_ref().is_some_and(|t| *t != peer.remote_ufrag) {
                return;
            }
        } else {
            // Only an authenticated check starts a session.
            let Some(theirs) = till_ufrag else {
                return;
            };
            if !valid_ice_text(&theirs, 4) {
                return;
            }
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
            // At a cap (per IP, or overall), the oldest session that never opened its channel
            // makes room, once it has had `half_open_grace` to finish: a signed check from a
            // spoofed address can start a session but never finish DTLS, so such sessions only
            // displace each other, while a real till (done within about a second) always gets in.
            let ip = source.ip();
            let from_ip = self.peers.keys().filter(|a| a.ip() == ip).count();
            let mut victim = None;
            if from_ip >= self.config.max_sessions_per_ip {
                match self.half_open_victim(now, Some(ip)) {
                    Some(v) => victim = Some(v),
                    None => return,
                }
            }
            // One evicted from this IP also frees an overall slot.
            if victim.is_none() && self.peers.len() >= self.config.max_peers {
                match self.half_open_victim(now, None) {
                    Some(v) => victim = Some(v),
                    None => return,
                }
            }
            // The new session first: nothing is evicted for one that could not be made.
            let Some(peer) = self.new_peer(&theirs) else {
                return;
            };
            if let Some(v) = victim {
                self.remove(v);
            }
            self.started.push_back(now);
            self.by_id.insert(peer.id, source);
            self.peers.insert(source, peer);
            self.sessions_started.fetch_add(1, Ordering::Relaxed);
        }
        if let Some(p) = self.peers.get_mut(&source) {
            p.last_rx = now;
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
        // A packet str0m refuses (garbage, or spoofed from this till's address) is ignored, never a
        // reason to end the session: a session that really failed stops being alive and is reaped.
        let _ = peer.rtc.handle_input(input);
    }

    /// The oldest session (from `ip`, or any) whose channel never opened and that is older than
    /// `half_open_grace`: the one a new session may displace at a cap.
    fn half_open_victim(&self, now: Instant, ip: Option<IpAddr>) -> Option<SocketAddr> {
        let grace = self.config.half_open_grace;
        self.peers
            .iter()
            .filter(|(a, p)| {
                ip.is_none_or(|ip| a.ip() == ip)
                    && p.channel.is_none()
                    && now.saturating_duration_since(p.created) >= grace
            })
            .min_by_key(|(_, p)| p.created)
            .map(|(a, _)| *a)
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
            last_rx: now,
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
        let idle = self.config.idle_timeout;
        let gone: Vec<SocketAddr> = self
            .peers
            .iter()
            .filter(|(_, p)| {
                p.dead
                    || !p.rtc.is_alive()
                    || (p.channel.is_none() && now.saturating_duration_since(p.created) > timeout)
                    || now.saturating_duration_since(p.last_rx) > idle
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

/// A private (10/8, 172.16/12, 192.168/16) or carrier-grade NAT (100.64/10, which some
/// hotspots hand out) IPv4 address: the ones a QR code may list (ADR-027 §2).
pub fn is_lan_v4(v4: std::net::Ipv4Addr) -> bool {
    let o = v4.octets();
    v4.is_private() || (o[0] == 100 && (o[1] & 0xC0) == 64)
}

/// A STUN binding request for this hub (USERNAME `"<ufrag>:<till ufrag>"`) whose
/// MESSAGE-INTEGRITY verifies with the hub's password (RFC 8489 short-term credentials, as ICE
/// uses): the till's ufrag. Anything else, `None`. Parsed with bounds checks only; no allocation
/// beyond the username.
pub fn authenticated_check(b: &[u8], ufrag: &str, pwd: &str) -> Option<String> {
    use hmac::{Hmac, KeyInit, Mac};
    if b.len() < 20 || b[0] & 0xC0 != 0 || u16::from_be_bytes([b[0], b[1]]) != 0x0001 {
        return None;
    }
    if u32::from_be_bytes([b[4], b[5], b[6], b[7]]) != 0x2112_A442 {
        return None;
    }
    let declared = u16::from_be_bytes([b[2], b[3]]) as usize;
    if !declared.is_multiple_of(4) || 20 + declared != b.len() {
        return None;
    }
    let mut username: Option<&[u8]> = None;
    let mut integrity: Option<(usize, &[u8])> = None;
    let mut i = 20;
    while i + 4 <= b.len() {
        let t = u16::from_be_bytes([b[i], b[i + 1]]);
        let l = u16::from_be_bytes([b[i + 2], b[i + 3]]) as usize;
        if i + 4 + l > b.len() {
            return None;
        }
        match t {
            0x0006 if username.is_none() => username = Some(&b[i + 4..i + 4 + l]),
            0x0008 => {
                if l != 20 {
                    return None;
                }
                integrity = Some((i, &b[i + 4..i + 24]));
                break; // only FINGERPRINT may follow; it is not covered
            }
            _ => {}
        }
        i += 4 + ((l + 3) & !3);
    }
    let username = std::str::from_utf8(username?).ok()?;
    let (ours, theirs) = username.split_once(':')?;
    if ours != ufrag {
        return None;
    }
    let (at, mac) = integrity?;
    // The HMAC covers the message up to the attribute, with the length field counting it.
    let mut h = <Hmac<sha1::Sha1> as KeyInit>::new_from_slice(pwd.as_bytes()).ok()?;
    let len = ((at + 24 - 20) as u16).to_be_bytes();
    h.update(&b[0..2]);
    h.update(&len);
    h.update(&b[4..at]);
    h.verify_slice(mac).ok()?;
    Some(theirs.to_string())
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
            IpAddr::V4(v4) if is_lan_v4(v4) => Some(IpAddr::V4(v4)),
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

    /// A binding request with USERNAME `user`, signed with `pwd` when given.
    pub(crate) fn binding(user: &str, pwd: Option<&str>) -> Vec<u8> {
        use hmac::{Hmac, KeyInit, Mac};
        let mut attrs = Vec::new();
        let u = user.as_bytes();
        attrs.extend_from_slice(&0x0006u16.to_be_bytes());
        attrs.extend_from_slice(&(u.len() as u16).to_be_bytes());
        attrs.extend_from_slice(u);
        while attrs.len() % 4 != 0 {
            attrs.push(0);
        }
        let mut m = vec![0x00, 0x01, 0, 0, 0x21, 0x12, 0xA4, 0x42];
        m.extend_from_slice(&[7u8; 12]);
        m.extend_from_slice(&attrs);
        if let Some(pwd) = pwd {
            let len = ((m.len() - 20 + 24) as u16).to_be_bytes();
            m[2] = len[0];
            m[3] = len[1];
            let mut h = <Hmac<sha1::Sha1> as KeyInit>::new_from_slice(pwd.as_bytes()).unwrap();
            h.update(&m);
            m.extend_from_slice(&0x0008u16.to_be_bytes());
            m.extend_from_slice(&20u16.to_be_bytes());
            m.extend_from_slice(&h.finalize().into_bytes());
        } else {
            let len = ((m.len() - 20) as u16).to_be_bytes();
            m[2] = len[0];
            m[3] = len[1];
        }
        m
    }

    #[test]
    fn only_a_check_signed_with_the_hub_password_is_authenticated() {
        let ok = binding("hubU:till", Some("p".repeat(22).as_str()));
        assert_eq!(
            authenticated_check(&ok, "hubU", &"p".repeat(22)).as_deref(),
            Some("till")
        );
        // Wrong password, no integrity, another hub, one byte changed, truncated.
        assert!(authenticated_check(&ok, "hubU", &"q".repeat(22)).is_none());
        assert!(
            authenticated_check(&binding("hubU:till", None), "hubU", &"p".repeat(22)).is_none()
        );
        assert!(authenticated_check(&ok, "other", &"p".repeat(22)).is_none());
        let mut flipped = ok.clone();
        flipped[30] ^= 1;
        assert!(authenticated_check(&flipped, "hubU", &"p".repeat(22)).is_none());
        for n in 0..ok.len() {
            assert!(authenticated_check(&ok[..n], "hubU", &"p".repeat(22)).is_none());
        }
    }

    #[test]
    fn cgnat_addresses_are_listed_and_public_ones_are_not() {
        assert!(is_lan_v4("100.64.0.5".parse().unwrap()));
        assert!(is_lan_v4("100.127.255.1".parse().unwrap()));
        assert!(!is_lan_v4("100.128.0.1".parse().unwrap()));
        assert!(is_lan_v4("192.168.1.2".parse().unwrap()));
        assert!(!is_lan_v4("8.8.8.8".parse().unwrap()));
    }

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
            assert!(authenticated_check(&b, "abcd", "pppppppppppppppppppppp").is_none());
        }
        // Mutations of a correctly signed check: never a panic, and never accepted once changed.
        let pwd = "pppppppppppppppppppppp";
        let signed = binding("abcd:till", Some(pwd));
        for _ in 0..100_000 {
            let mut v = signed.clone();
            let i = (next() as usize) % v.len();
            let was = v[i];
            v[i] = next() as u8;
            let r = authenticated_check(&v, "abcd", pwd);
            if v[i] != was && i < v.len() - 24 {
                assert!(r.is_none(), "a changed check was accepted (byte {i})");
            }
        }
    }
}
