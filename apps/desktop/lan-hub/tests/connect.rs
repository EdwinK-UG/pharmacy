//! A till connecting to the hub with only what the QR code says, over loopback: the channel
//! opens and carries data both ways; a wrong certificate fingerprint is refused; the hub's limits
//! hold. (The browser side of the same thing is `e2e-lan/`, in Chromium.)

use std::net::{SocketAddr, UdpSocket};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use dawa_lan_hub::{Config, Event, Hub, Identity};
use str0m::channel::{ChannelConfig, ChannelId};
use str0m::config::Fingerprint;
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event as RtcEvent, IceCreds, Input, Output, Rtc};

fn loopback_config() -> Config {
    Config {
        bind: SocketAddr::from(([127, 0, 0, 1], 0)),
        ..Config::default()
    }
}

/// A minimal till: full ICE, controlling, DTLS client, pinning `fingerprint`.
struct Till {
    rtc: Rtc,
    socket: UdpSocket,
    local: SocketAddr,
    channel: ChannelId,
    open: bool,
}

impl Till {
    fn new(hub: SocketAddr, ufrag: &str, pwd: &str, fingerprint: [u8; 32]) -> Till {
        Till::new_at("127.0.0.1:0".parse().unwrap(), hub, ufrag, pwd, fingerprint)
    }

    fn new_at(
        at: SocketAddr,
        hub: SocketAddr,
        ufrag: &str,
        pwd: &str,
        fingerprint: [u8; 32],
    ) -> Till {
        Till::with_retry(at, hub, ufrag, pwd, fingerprint, None)
    }

    /// A till whose connectivity check is sent again every `retry_every` (str0m's default starts
    /// at 250 ms and doubles up to 3 s) when the hub drops it.
    fn with_retry(
        at: SocketAddr,
        hub: SocketAddr,
        ufrag: &str,
        pwd: &str,
        fingerprint: [u8; 32],
        retry_every: Option<Duration>,
    ) -> Till {
        let socket = UdpSocket::bind(at).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_millis(5)))
            .unwrap();
        let local = socket.local_addr().unwrap();
        let provider = std::sync::Arc::new(str0m_rust_crypto::default_provider());
        let mut config = Rtc::builder().set_crypto_provider(provider);
        if let Some(every) = retry_every {
            config.set_initial_stun_rto(every);
            config.set_max_stun_rto(every);
        }
        let mut rtc = config.build(Instant::now());
        rtc.add_local_candidate(Candidate::host(local, "udp").unwrap());
        rtc.add_remote_candidate(Candidate::host(hub, "udp").unwrap());
        let mut api = rtc.direct_api();
        api.set_ice_controlling(true);
        api.set_remote_ice_credentials(IceCreds {
            ufrag: ufrag.into(),
            pass: pwd.into(),
        });
        api.set_remote_fingerprint(Fingerprint {
            hash_func: "sha-256".into(),
            bytes: fingerprint.to_vec(),
        });
        api.start_dtls(true).unwrap();
        api.start_sctp(true);
        let channel = api.create_data_channel(ChannelConfig {
            label: "dawa".into(),
            ..Default::default()
        });
        Till {
            rtc,
            socket,
            local,
            channel,
            open: false,
        }
    }

    /// Drives the till for up to `for_ms`; returns messages received.
    fn pump(&mut self, for_ms: u64, mut on_open: impl FnMut(&mut Rtc, ChannelId)) -> Vec<Vec<u8>> {
        let end = Instant::now() + Duration::from_millis(for_ms);
        let mut got = Vec::new();
        let mut buf = vec![0u8; 2048];
        while Instant::now() < end {
            loop {
                match self.rtc.poll_output() {
                    Ok(Output::Timeout(_)) => break,
                    Ok(Output::Transmit(t)) => {
                        let _ = self.socket.send_to(&t.contents, t.destination);
                    }
                    Ok(Output::Event(RtcEvent::ChannelOpen(id, _))) if id == self.channel => {
                        self.open = true;
                        on_open(&mut self.rtc, id);
                    }
                    Ok(Output::Event(RtcEvent::ChannelData(d))) => got.push(d.data),
                    Ok(_) => {}
                    Err(_) => return got,
                }
            }
            if let Ok((n, source)) = self.socket.recv_from(&mut buf) {
                let input = Input::Receive(
                    Instant::now(),
                    Receive {
                        proto: Protocol::Udp,
                        source,
                        destination: self.local,
                        contents: (&buf[..n]).try_into().unwrap(),
                    },
                );
                let _ = self.rtc.handle_input(input);
            }
            let _ = self.rtc.handle_input(Input::Timeout(Instant::now()));
            if !got.is_empty() {
                break;
            }
        }
        got
    }
}

impl Till {
    /// Waits up to `for_ms` for the next message, reading each datagram the moment it arrives (a
    /// read that returns on arrival; a short polling timeout would add the till's own delay, which
    /// Windows rounds up to its 15.6 ms timer). Returns the message and when the datagram that
    /// carried it arrived.
    fn next_message_timed(&mut self, for_ms: u64) -> Option<(Vec<u8>, Instant)> {
        let end = Instant::now() + Duration::from_millis(for_ms);
        let mut buf = vec![0u8; 2048];
        let mut arrived = Instant::now();
        let found = loop {
            let mut got = None;
            loop {
                match self.rtc.poll_output() {
                    Ok(Output::Timeout(_)) => break,
                    Ok(Output::Transmit(t)) => {
                        let _ = self.socket.send_to(&t.contents, t.destination);
                    }
                    Ok(Output::Event(RtcEvent::ChannelData(d))) => got = Some(d.data),
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
            if let Some(data) = got {
                break Some((data, arrived));
            }
            let now = Instant::now();
            if now >= end {
                break None;
            }
            let wait = (end - now).min(Duration::from_millis(100));
            self.socket.set_read_timeout(Some(wait)).unwrap();
            if let Ok((n, source)) = self.socket.recv_from(&mut buf) {
                arrived = Instant::now();
                let input = Input::Receive(
                    arrived,
                    Receive {
                        proto: Protocol::Udp,
                        source,
                        destination: self.local,
                        contents: (&buf[..n]).try_into().unwrap(),
                    },
                );
                let _ = self.rtc.handle_input(input);
            }
            let _ = self.rtc.handle_input(Input::Timeout(Instant::now()));
        };
        self.socket
            .set_read_timeout(Some(Duration::from_millis(5)))
            .unwrap();
        found
    }
}

/// A binding request with USERNAME `user`, with MESSAGE-INTEGRITY under `pwd` when given (what a
/// stranger on the Wi-Fi can send: the ufrag is in clear in every till's checks).
fn binding(user: &str, pwd: Option<&str>) -> Vec<u8> {
    use hmac::{Hmac, KeyInit, Mac};
    let u = user.as_bytes();
    let mut m = vec![0x00, 0x01, 0, 0, 0x21, 0x12, 0xA4, 0x42];
    m.extend_from_slice(&[9u8; 12]);
    m.extend_from_slice(&0x0006u16.to_be_bytes());
    m.extend_from_slice(&(u.len() as u16).to_be_bytes());
    m.extend_from_slice(u);
    while m.len() % 4 != 0 {
        m.push(0);
    }
    let base = m.len() - 20;
    let len = (base + if pwd.is_some() { 24 } else { 0 }) as u16;
    m[2..4].copy_from_slice(&len.to_be_bytes());
    if let Some(pwd) = pwd {
        let mut h = <Hmac<sha1::Sha1> as KeyInit>::new_from_slice(pwd.as_bytes()).unwrap();
        h.update(&m);
        m.extend_from_slice(&0x0008u16.to_be_bytes());
        m.extend_from_slice(&20u16.to_be_bytes());
        m.extend_from_slice(&h.finalize().into_bytes());
    }
    m
}

/// The hub's id for the till that connected, and that it still answers it.
fn still_talks(hub: &Hub, rx: &mpsc::Receiver<Event>, till: &mut Till, peer: u64) {
    hub.send(peer, b"still here".to_vec());
    let mut got = Vec::new();
    // Generous: a loaded Windows runner once took over 3 s to deliver it after a flood.
    let deadline = Instant::now() + Duration::from_secs(8);
    while got.is_empty() && Instant::now() < deadline {
        got = till.pump(50, |_, _| {});
    }
    assert_eq!(got, vec![b"still here".to_vec()]);
    assert!(
        rx.try_iter().all(|e| !matches!(e, Event::Closed { .. })),
        "the session was ended"
    );
}

fn connected_peer(rx: &mpsc::Receiver<Event>, till: &mut Till) -> u64 {
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if let Ok(Event::Connected { peer, .. }) = rx.recv_timeout(Duration::from_millis(20)) {
            return peer;
        }
        till.pump(10, |_, _| {});
    }
    panic!("the till did not connect");
}

/// A hub that reports its events.
fn quiet_hub(identity: &Identity, config: Config) -> (Hub, mpsc::Receiver<Event>) {
    let (tx, rx) = mpsc::channel();
    let hub = Hub::start(identity, config, move |e| {
        let _ = tx.send(e);
    })
    .unwrap();
    (hub, rx)
}

#[test]
fn a_till_with_the_qr_details_opens_a_channel_and_talks_both_ways() {
    let identity = Identity::generate();
    let (tx, rx) = mpsc::channel();
    let hub = Hub::start(&identity, loopback_config(), move |e| {
        let _ = tx.send(e);
    })
    .unwrap();
    let mut till = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    till.pump(3000, |rtc, id| {
        let _ = rtc.channel(id).unwrap().write(true, b"hello hub").unwrap();
    });
    assert!(till.open, "the channel opened");
    let mut peer = None;
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if let Ok(e) = rx.recv_timeout(Duration::from_millis(50)) {
            match e {
                Event::Connected { peer: p, .. } => peer = Some(p),
                Event::Message { peer: p, data } => {
                    assert_eq!(Some(p), peer);
                    assert_eq!(data, b"hello hub");
                    break;
                }
                Event::Closed { .. } => panic!("closed early"),
            }
        }
        till.pump(10, |_, _| {});
    }
    let peer = peer.expect("the hub saw the till connect");
    assert_eq!(hub.connected(), 1);
    // A reply larger than one SCTP chunk.
    let big = vec![42u8; 40 * 1024];
    hub.send(peer, big.clone());
    let mut got = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(3);
    while got.is_empty() && Instant::now() < deadline {
        got = till.pump(50, |_, _| {});
    }
    assert_eq!(got, vec![big]);
    hub.stop();
}

#[test]
fn a_wrong_fingerprint_in_the_qr_never_opens_a_channel() {
    let identity = Identity::generate();
    let (hub, rx) = quiet_hub(&identity, loopback_config());
    let mut wrong = identity.fingerprint();
    wrong[0] ^= 0xff;
    let mut till = Till::new(hub.local_addr(), &identity.ufrag, &identity.pwd, wrong);
    till.pump(2500, |_, _| {});
    assert!(!till.open);
    assert!(rx.try_iter().all(|e| !matches!(e, Event::Connected { .. })));
    assert_eq!(hub.connected(), 0);
}

#[test]
fn checks_for_another_hub_or_with_a_wrong_password_start_nothing() {
    let identity = Identity::generate();
    let (hub, rx) = quiet_hub(&identity, loopback_config());
    let mut other_ufrag = Till::new(
        hub.local_addr(),
        "zzzz",
        &identity.pwd,
        identity.fingerprint(),
    );
    other_ufrag.pump(1500, |_, _| {});
    let mut wrong_pwd = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        "wrongpasswordwrongpassword",
        identity.fingerprint(),
    );
    wrong_pwd.pump(1500, |_, _| {});
    assert!(!other_ufrag.open && !wrong_pwd.open);
    assert!(rx.try_iter().all(|e| !matches!(e, Event::Connected { .. })));
}

#[test]
fn the_hub_takes_no_more_tills_than_its_cap() {
    let identity = Identity::generate();
    let config = Config {
        max_peers: 1,
        ..loopback_config()
    };
    let (hub, _rx) = quiet_hub(&identity, config);
    let mut first = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    first.pump(2500, |_, _| {});
    assert!(first.open);
    let mut second = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    second.pump(2000, |_, _| {});
    assert!(!second.open);
    assert_eq!(hub.connected(), 1);
}

#[test]
fn a_till_sending_an_oversized_message_is_dropped() {
    let identity = Identity::generate();
    let config = Config {
        max_message_bytes: 1024,
        ..loopback_config()
    };
    let (tx, rx) = mpsc::channel();
    let hub = Hub::start(&identity, config, move |e| {
        let _ = tx.send(e);
    })
    .unwrap();
    let mut till = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    till.pump(2500, |rtc, id| {
        let _ = rtc
            .channel(id)
            .unwrap()
            .write(true, &vec![1u8; 4096])
            .unwrap();
    });
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut closed = false;
    let mut messages = 0;
    while Instant::now() < deadline && !closed {
        till.pump(20, |_, _| {});
        for e in rx.try_iter() {
            match e {
                Event::Closed { .. } => closed = true,
                Event::Message { .. } => messages += 1,
                Event::Connected { .. } => {}
            }
        }
    }
    assert!(closed, "the till was dropped");
    assert_eq!(messages, 0, "the oversized message never reached the app");
}

#[test]
fn a_burst_of_frames_from_a_till_all_arrive() {
    // A push of about 1 MB arrives as 64 frames of 16 KB sent back to back.
    let identity = Identity::generate();
    let (tx, rx) = mpsc::channel();
    let hub = Hub::start(&identity, loopback_config(), move |e| {
        let _ = tx.send(e);
    })
    .unwrap();
    let mut till = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    let mut queued: Vec<Vec<u8>> = (0..64u8).map(|i| vec![i; 16 * 1024 + 6]).collect();
    queued.reverse();
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut got = 0usize;
    while Instant::now() < deadline && got < 64 {
        till.pump(5, |_, _| {});
        if till.open {
            // Write as much as the channel takes (as a browser's send queue would).
            while let Some(next) = queued.last() {
                let mut ch = till.rtc.channel(till.channel).unwrap();
                if ch.write(true, next).unwrap() {
                    queued.pop();
                } else {
                    break;
                }
            }
        }
        for e in rx.try_iter() {
            if let Event::Message { data, .. } = e {
                assert_eq!(data.len(), 16 * 1024 + 6);
                got += 1;
            }
        }
    }
    assert_eq!(got, 64, "every frame arrived");
}

#[test]
fn a_till_reconnecting_from_the_same_address_gets_a_new_session() {
    let identity = Identity::generate();
    let (tx, rx) = mpsc::channel();
    let config = Config {
        idle_timeout: Duration::from_secs(2),
        ..loopback_config()
    };
    let hub = Hub::start(&identity, config, move |e| {
        let _ = tx.send(e);
    })
    .unwrap();
    let mut first = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    first.pump(2500, |_, _| {});
    assert!(first.open);
    let addr = first.local;
    drop(first); // the page reloaded: same socket address, a new session
    let mut again = Till::new_at(
        addr,
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    // The old session is never ended by the new one's checks; it is dropped once idle, then the
    // new one (still checking) gets in.
    again.pump(7000, |_, _| {});
    assert!(again.open, "the new session opened");
    let events: Vec<Event> = rx.try_iter().collect();
    assert!(
        events.iter().any(|e| matches!(e, Event::Closed { .. })),
        "the old one was closed"
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e, Event::Connected { .. }))
            .count(),
        2
    );
}

#[test]
fn checks_with_the_ufrag_but_no_valid_integrity_take_no_slot() {
    let identity = Identity::generate();
    let config = Config {
        max_peers: 2,
        ..loopback_config()
    };
    let (hub, _rx) = quiet_hub(&identity, config);
    // The review's attack: checks that carry only "<hub ufrag>:evil" (or a wrong password) would
    // each hold a slot for the connect timeout. They must start nothing, and get no answer.
    let attacker = UdpSocket::bind("127.0.0.1:0").unwrap();
    attacker
        .set_read_timeout(Some(Duration::from_millis(200)))
        .unwrap();
    for i in 0..40 {
        let user = format!("{}:evil{i}", identity.ufrag);
        let _ = attacker.send_to(&binding(&user, None), hub.local_addr());
        let _ = attacker.send_to(
            &binding(&user, Some("wrongpasswordwrongpassword")),
            hub.local_addr(),
        );
    }
    let mut buf = [0u8; 2048];
    assert!(attacker.recv_from(&mut buf).is_err(), "the hub answered");
    assert_eq!(
        hub.sessions_started(),
        0,
        "an unauthenticated check started a session"
    );
    let mut till = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    till.pump(2500, |_, _| {});
    assert!(till.open, "a genuine till still gets in at once");
}

#[test]
fn a_check_with_another_ufrag_from_a_live_tills_address_does_not_end_its_session() {
    let identity = Identity::generate();
    let (hub, rx) = quiet_hub(&identity, loopback_config());
    let mut till = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    let peer = connected_peer(&rx, &mut till);
    // Sent from the till's own address (as a spoofer would), even correctly signed: the code's
    // password is known to anyone holding it.
    for i in 0..5 {
        let user = format!("{}:evil{i}", identity.ufrag);
        let _ = till
            .socket
            .send_to(&binding(&user, Some(&identity.pwd)), hub.local_addr());
        let _ = till.socket.send_to(&binding(&user, None), hub.local_addr());
    }
    till.pump(500, |_, _| {});
    assert_eq!(
        hub.sessions_started(),
        1,
        "a spoofed check started a session"
    );
    still_talks(&hub, &rx, &mut till, peer);
}

#[test]
fn dtls_and_sctp_garbage_from_a_live_tills_address_does_not_end_its_session() {
    let identity = Identity::generate();
    let (hub, rx) = quiet_hub(&identity, loopback_config());
    let mut till = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    let peer = connected_peer(&rx, &mut till);
    let mut x: u32 = 777;
    for i in 0..3000u32 {
        x = x.wrapping_mul(1_103_515_245).wrapping_add(12345);
        let len = 13 + (x % 300) as usize;
        let mut pkt: Vec<u8> = (0..len)
            .map(|j| (x.rotate_left(j as u32) ^ i) as u8)
            .collect();
        // DTLS record types (20..=25) with this session's version, or a STUN header.
        pkt[0] = if i % 3 == 0 { 0 } else { 20 + (x % 6) as u8 };
        if i % 3 != 0 {
            pkt[1] = 0xFE;
            pkt[2] = 0xFD;
        } else {
            pkt[1] = 1;
            pkt[4..8].copy_from_slice(&[0x21, 0x12, 0xA4, 0x42]);
        }
        let _ = till.socket.send_to(&pkt, hub.local_addr());
        if i % 100 == 0 {
            till.pump(5, |_, _| {});
        }
    }
    till.pump(300, |_, _| {});
    still_talks(&hub, &rx, &mut till, peer);
}

#[test]
fn badly_signed_checks_spoofed_from_a_tills_ip_neither_end_its_session_nor_keep_tills_out() {
    let identity = Identity::generate();
    let config = Config {
        // Short, so a till whose checks were dropped would be reaped within the test (but well
        // above the gap between a till's keepalive checks, on a slow runner too).
        idle_timeout: Duration::from_secs(6),
        ..loopback_config()
    };
    let (hub, rx) = quiet_hub(&identity, config);
    let mut till = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    let peer = connected_peer(&rx, &mut till);
    // The review's attack: wrongly signed checks with the till's IP (here: loopback), all along.
    let attacker = UdpSocket::bind("127.0.0.1:0").unwrap();
    let flood = |n: usize| {
        for i in 0..n {
            let user = format!("{}:spoof{i}", identity.ufrag);
            let _ = attacker.send_to(
                &binding(&user, Some("wrongpasswordwrongpassword")),
                hub.local_addr(),
            );
        }
    };
    let end = Instant::now() + Duration::from_secs(13);
    while Instant::now() < end {
        flood(25);
        till.pump(300, |_, _| {});
    }
    // Past twice the idle timeout: the till's own checks kept its session alive.
    still_talks(&hub, &rx, &mut till, peer);
    // And a till connecting now gets in, the flood going on.
    let mut late = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    let end = Instant::now() + Duration::from_secs(4);
    while Instant::now() < end && !late.open {
        flood(25);
        late.pump(100, |_, _| {});
    }
    assert!(late.open, "a genuine till was kept out by spoofed checks");
}

#[test]
fn one_address_gets_at_most_two_sessions() {
    let identity = Identity::generate();
    let (hub, _rx) = quiet_hub(&identity, loopback_config());
    let mut tills: Vec<Till> = (0..3)
        .map(|_| {
            Till::new(
                hub.local_addr(),
                &identity.ufrag,
                &identity.pwd,
                identity.fingerprint(),
            )
        })
        .collect();
    let end = Instant::now() + Duration::from_secs(4);
    while Instant::now() < end {
        for t in tills.iter_mut() {
            t.pump(20, |_, _| {});
        }
    }
    // Someone holding the code cannot take every slot from one machine.
    assert_eq!(tills.iter().filter(|t| t.open).count(), 2);
    assert_eq!(hub.sessions_started(), 2);
}

#[test]
fn half_open_signed_sessions_spoofed_on_a_tills_ip_cannot_keep_the_till_out() {
    let identity = Identity::generate();
    let (hub, _rx) = quiet_hub(&identity, loopback_config());
    // The review's lockout: two sockets on the till's IP (here: loopback) keep sending correctly
    // signed checks under their own ufrags, and never do DTLS (a spoofer gets no answer back).
    let spoofers: Vec<UdpSocket> = (0..2)
        .map(|_| UdpSocket::bind("127.0.0.1:0").unwrap())
        .collect();
    let spoof = |round: usize| {
        for (i, s) in spoofers.iter().enumerate() {
            let user = format!("{}:half{i}x{round}", identity.ufrag);
            let _ = s.send_to(&binding(&user, Some(&identity.pwd)), hub.local_addr());
        }
    };
    spoof(0);
    std::thread::sleep(Duration::from_millis(200));
    let mut till = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    let end = Instant::now() + Duration::from_secs(10);
    let mut round = 1;
    while Instant::now() < end && !till.open {
        spoof(round);
        round += 1;
        till.pump(250, |_, _| {});
    }
    assert!(till.open, "half-open spoofed sessions kept the till out");
    assert!(hub.sessions_started() > 2, "the spoofed sessions were made");
}

/// Two signed checks that never go on to DTLS: two half-open sessions on loopback.
fn two_half_open(identity: &Identity, hub: &Hub, tag: &str) -> Vec<UdpSocket> {
    let socks: Vec<UdpSocket> = (0..2)
        .map(|_| UdpSocket::bind("127.0.0.1:0").unwrap())
        .collect();
    for (i, s) in socks.iter().enumerate() {
        let user = format!("{}:{tag}{i}", identity.ufrag);
        let _ = s.send_to(&binding(&user, Some(&identity.pwd)), hub.local_addr());
    }
    socks
}

#[test]
fn a_fresh_half_open_session_keeps_its_slot_for_the_grace_then_makes_room() {
    let identity = Identity::generate();
    let (hub, _rx) = quiet_hub(&identity, loopback_config());
    let _held = two_half_open(&identity, &hub, "fresh");
    std::thread::sleep(Duration::from_millis(100));
    let mut till = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    // Within the 2 s grace the two sessions keep their slots (a real till may be one of them).
    till.pump(1200, |_, _| {});
    assert!(!till.open, "a session younger than the grace was displaced");
    // After it, the till's retried checks displace them.
    let end = Instant::now() + Duration::from_secs(6);
    while Instant::now() < end && !till.open {
        till.pump(100, |_, _| {});
    }
    assert!(till.open);
}

#[test]
fn at_the_overall_cap_a_half_open_session_makes_room_too() {
    let identity = Identity::generate();
    let config = Config {
        max_peers: 2,
        max_sessions_per_ip: 16, // only the overall cap is in play here
        ..loopback_config()
    };
    let (hub, _rx) = quiet_hub(&identity, config);
    let _held = two_half_open(&identity, &hub, "all");
    let mut till = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    let end = Instant::now() + Duration::from_secs(8);
    while Instant::now() < end && !till.open {
        till.pump(100, |_, _| {});
    }
    assert!(till.open, "the overall cap kept the till out");
    assert_eq!(hub.connected(), 1);
}

#[test]
fn peer_ids_start_where_the_app_says() {
    let identity = Identity::generate();
    let config = Config {
        first_peer_id: 1 << 32,
        ..loopback_config()
    };
    let (hub, rx) = quiet_hub(&identity, config);
    let mut till = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    assert!(connected_peer(&rx, &mut till) >= 1 << 32);
}

#[test]
fn garbage_from_the_network_gets_no_answer_and_breaks_nothing() {
    let identity = Identity::generate();
    let (hub, _rx) = quiet_hub(&identity, loopback_config());
    let probe = UdpSocket::bind("127.0.0.1:0").unwrap();
    probe
        .set_read_timeout(Some(Duration::from_millis(300)))
        .unwrap();
    let mut x: u32 = 12345;
    for i in 0..2000u32 {
        x = x.wrapping_mul(1_103_515_245).wrapping_add(12345);
        let len = (x % 200) as usize;
        let mut pkt: Vec<u8> = (0..len)
            .map(|j| (x.rotate_left(j as u32) ^ i) as u8)
            .collect();
        if i % 2 == 0 && pkt.len() >= 20 {
            // Looks like a STUN binding request, with no valid username or integrity.
            pkt[0] = 0;
            pkt[1] = 1;
            pkt[4..8].copy_from_slice(&[0x21, 0x12, 0xA4, 0x42]);
        }
        let _ = probe.send_to(&pkt, hub.local_addr());
    }
    let mut buf = [0u8; 2048];
    assert!(
        probe.recv_from(&mut buf).is_err(),
        "the hub answered garbage"
    );
    // And a genuine till still connects.
    let mut till = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    till.pump(3000, |_, _| {});
    assert!(till.open);
}

#[test]
fn new_sessions_are_rate_limited() {
    let identity = Identity::generate();
    let config = Config {
        new_sessions_per_sec: 1,
        ..loopback_config()
    };
    let (hub, _rx) = quiet_hub(&identity, config);
    // Each till sends its check again every 250 ms, as a browser keeps checking, so when the
    // second one gets in depends on the hub's one-second window, not on where str0m's doubling
    // retry wait happens to fall (1.75 s, then 3.75 s, then 6.75 s after the start: a late
    // first session on a slow runner can push it past the deadline).
    let retry = Some(Duration::from_millis(250));
    let at: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let mut a = Till::with_retry(
        at,
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
        retry,
    );
    let mut b = Till::with_retry(
        at,
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
        retry,
    );
    // Both start at once; the second's checks are dropped until the next second, then it gets in.
    let start = Instant::now();
    let end = start + Duration::from_secs(6);
    while Instant::now() < end && !(a.open && b.open) {
        a.pump(20, |_, _| {});
        b.pump(20, |_, _| {});
    }
    assert!(a.open && b.open, "both connect, one after the other");
    // The second session starts more than a second after the first, which started after `start`.
    assert!(
        start.elapsed() > Duration::from_secs(1),
        "the second till got in within the first second"
    );
    assert_eq!(
        hub.sessions_started(),
        2,
        "one session each, none started twice"
    );
}

/// PERF-2: the app's commands ring a doorbell (one byte from the hub's own loopback socket to its
/// port) that only wakes the hub's thread. Neither the doorbell nor a stranger's single bytes and
/// empty datagrams, which look the same, start a session, end one or reach the app.
#[test]
fn the_doorbell_and_stray_bytes_only_wake_the_hub() {
    let identity = Identity::generate();
    let (hub, rx) = quiet_hub(&identity, loopback_config());
    let addr = hub.local_addr();
    let stranger = UdpSocket::bind("127.0.0.1:0").unwrap();
    // Commands for tills that do not exist, each ringing the doorbell, and stray bytes.
    for i in 0..500 {
        hub.send(1_000 + i, vec![0]);
        hub.close(2_000 + i);
        stranger.send_to(&[0], addr).unwrap();
        stranger.send_to(&[], addr).unwrap();
    }
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(hub.sessions_started(), 0);
    assert_eq!(hub.connected(), 0);
    assert!(rx.try_recv().is_err(), "the app heard nothing");

    // A real till still connects and talks, and more of the same ends nothing.
    let mut till = Till::new(addr, &identity.ufrag, &identity.pwd, identity.fingerprint());
    let peer = connected_peer(&rx, &mut till);
    for _ in 0..200 {
        hub.send(peer + 1_000, vec![1]);
        stranger.send_to(&[0], addr).unwrap();
    }
    still_talks(&hub, &rx, &mut till, peer);
    assert_eq!(hub.sessions_started(), 1);
}

/// PERF-2: a message from the app goes out when it is sent, not at the hub's next turn, and a
/// stop does not wait for one either (the old loop woke only every 10 ms, or on a till's packet).
#[test]
fn the_app_wakes_the_hub_instead_of_waiting_for_its_next_turn() {
    let identity = Identity::generate();
    let (hub, rx) = quiet_hub(&identity, loopback_config());
    let mut till = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    let peer = connected_peer(&rx, &mut till);
    // The till stays quiet while it waits, so only the doorbell can wake the hub. Timed to the
    // arrival of the packet that carries the message, so the till's own reading adds nothing. The
    // median of 20 sends stays far under the hub's longest wait (50 ms), also on a slow runner.
    let mut took = Vec::new();
    for i in 0..20u8 {
        till.pump(30, |_, _| {}); // let consent checks and acks settle
        let t0 = Instant::now();
        hub.send(peer, vec![i]);
        let (got, arrived) = till.next_message_timed(5_000).expect("the message arrived");
        assert_eq!(got, vec![i]);
        took.push(arrived.saturating_duration_since(t0));
    }
    took.sort();
    assert!(
        took[took.len() / 2] < Duration::from_millis(10),
        "median {:?}",
        took[took.len() / 2]
    );
    let t0 = Instant::now();
    hub.stop();
    assert!(
        t0.elapsed() < Duration::from_secs(1),
        "stop took {:?}",
        t0.elapsed()
    );
}

/// R6-S1: the frames of one message, given to the hub in one call, reach the till in order and
/// none is lost, even while the app keeps sending other messages from another thread.
#[test]
fn a_message_sent_in_one_call_arrives_whole_and_in_order() {
    let identity = Identity::generate();
    let (hub, rx) = quiet_hub(&identity, loopback_config());
    let hub = std::sync::Arc::new(hub);
    let mut till = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    let peer = connected_peer(&rx, &mut till);
    // Another thread sends small notices meanwhile (as the page's head notices are).
    let other = {
        let hub = hub.clone();
        std::thread::spawn(move || {
            for i in 0..200u32 {
                hub.send(peer, [&[0xEEu8][..], &i.to_be_bytes()].concat());
            }
        })
    };
    let frames: Vec<Vec<u8>> = (0..300u32)
        .map(|i| [&[0xAAu8][..], &i.to_be_bytes(), &[i as u8; 100][..]].concat())
        .collect();
    hub.send_many(peer, frames.clone());
    other.join().unwrap();
    let mut got: Vec<Vec<u8>> = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    while got.iter().filter(|m| m[0] == 0xAA).count() < frames.len() && Instant::now() < deadline {
        got.extend(till.pump(20, |_, _| {}));
    }
    let message: Vec<Vec<u8>> = got.iter().filter(|m| m[0] == 0xAA).cloned().collect();
    assert_eq!(
        message, frames,
        "the message's frames, all of them, in order"
    );
    // The other thread's notices are never split into the message: its frames are contiguous.
    let first = got.iter().position(|m| m[0] == 0xAA).unwrap();
    assert!(got[first..first + frames.len()]
        .iter()
        .all(|m| m[0] == 0xAA));
}
