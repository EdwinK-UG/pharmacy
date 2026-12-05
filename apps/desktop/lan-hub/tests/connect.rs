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
        let socket = UdpSocket::bind(at).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_millis(5)))
            .unwrap();
        let local = socket.local_addr().unwrap();
        let provider = std::sync::Arc::new(str0m_rust_crypto::default_provider());
        let mut rtc = Rtc::builder()
            .set_crypto_provider(provider)
            .build(Instant::now());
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
    let hub = Hub::start(&identity, loopback_config(), move |e| {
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
    again.pump(3000, |_, _| {});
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
    let mut a = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    let mut b = Till::new(
        hub.local_addr(),
        &identity.ufrag,
        &identity.pwd,
        identity.fingerprint(),
    );
    // Both start at once; the second's checks are dropped until the next second, then it gets in.
    let end = Instant::now() + Duration::from_secs(6);
    while Instant::now() < end && !(a.open && b.open) {
        a.pump(20, |_, _| {});
        b.pump(20, |_, _| {});
    }
    assert!(a.open && b.open, "both connect, one after the other");
}
