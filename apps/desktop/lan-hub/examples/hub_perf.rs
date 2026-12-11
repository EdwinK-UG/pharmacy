//! Loopback performance probe for the hub (PERF-2, R6-S5). Release build:
//!
//!   cargo run --release --example hub_perf [-- --quick]
//!
//! Prints, for a hub on 127.0.0.1 with str0m tills and an "app" thread that answers:
//! - one till: ping round trip p50 / p95 (200 pings), and a 4 MB answer (256 frames of 16 KB);
//! - five tills pinging at once: round trip p50 / p95;
//! - the hub thread's CPU while idle (no till, then five connected idle tills; Linux only);
//! - the store: a prefix-only list of one device's ranges at 55,000 keys of 2 KB, and the query
//!   plan it uses.
//!
//! The tills poll every millisecond so that the numbers are the hub's, not the tills'.

use std::net::{SocketAddr, UdpSocket};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

use dawa_lan_hub::store::{ListQuery, Store};
use dawa_lan_hub::{Config, Event, Hub, Identity};
use str0m::channel::{ChannelConfig, ChannelId};
use str0m::config::Fingerprint;
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event as RtcEvent, IceCreds, Input, Output, Rtc};

const FRAME: usize = 16 * 1024;
const FRAMES: usize = 256;

struct Till {
    rtc: Rtc,
    socket: UdpSocket,
    local: SocketAddr,
    channel: ChannelId,
    open: bool,
}

impl Till {
    fn new(hub: SocketAddr, identity: &Identity) -> Till {
        let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        let local = socket.local_addr().unwrap();
        let provider = Arc::new(str0m_rust_crypto::default_provider());
        let mut rtc = Rtc::builder()
            .set_crypto_provider(provider)
            .build(Instant::now());
        rtc.add_local_candidate(Candidate::host(local, "udp").unwrap());
        rtc.add_remote_candidate(Candidate::host(hub, "udp").unwrap());
        let mut api = rtc.direct_api();
        api.set_ice_controlling(true);
        api.set_remote_ice_credentials(IceCreds {
            ufrag: identity.ufrag.clone(),
            pass: identity.pwd.clone(),
        });
        api.set_remote_fingerprint(Fingerprint {
            hash_func: "sha-256".into(),
            bytes: identity.fingerprint().to_vec(),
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

    /// One turn: wait up to 1 ms for datagrams and feed each to the session, taking its output
    /// (messages, packets to send) after every datagram, as a browser does; then feed the clock.
    /// Returns the messages that arrived.
    fn step(&mut self) -> Vec<Vec<u8>> {
        let mut got = Vec::new();
        let mut buf = vec![0u8; 2048];
        self.flush(&mut got);
        self.socket
            .set_read_timeout(Some(Duration::from_millis(1)))
            .unwrap();
        while let Ok((n, source)) = self.socket.recv_from(&mut buf) {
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
            self.flush(&mut got);
            self.socket.set_nonblocking(true).unwrap();
        }
        self.socket.set_nonblocking(false).unwrap();
        let _ = self.rtc.handle_input(Input::Timeout(Instant::now()));
        self.flush(&mut got);
        got
    }

    /// Sends what the session has to send and collects its messages.
    fn flush(&mut self, got: &mut Vec<Vec<u8>>) {
        loop {
            match self.rtc.poll_output() {
                Ok(Output::Timeout(_)) => break,
                Ok(Output::Transmit(t)) => {
                    let _ = self.socket.send_to(&t.contents, t.destination);
                }
                Ok(Output::Event(RtcEvent::ChannelOpen(id, _))) if id == self.channel => {
                    self.open = true;
                }
                Ok(Output::Event(RtcEvent::ChannelData(d))) => got.push(d.data),
                Ok(_) => {}
                Err(e) => panic!("till: {e}"),
            }
        }
    }

    fn connect(&mut self) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !self.open {
            assert!(Instant::now() < deadline, "the till did not connect");
            self.step();
        }
    }

    fn send(&mut self, data: &[u8]) {
        let mut ch = self.rtc.channel(self.channel).expect("open channel");
        assert!(ch.write(true, data).unwrap(), "channel buffer full");
    }

    /// Sends `msg` and waits for `want` bytes back; the time it took.
    fn round_trip(&mut self, msg: &[u8], want: usize) -> Duration {
        let t0 = Instant::now();
        self.send(msg);
        let mut got = 0;
        while got < want {
            assert!(t0.elapsed() < Duration::from_secs(30), "no answer");
            got += self.step().iter().map(|m| m.len()).sum::<usize>();
        }
        t0.elapsed()
    }
}

/// A hub whose "app" answers "ping" with "pong" and "big" with 4 MB in 16 KB frames, from its
/// own thread through `Hub::send`, as the desktop app does.
fn start_hub(identity: &Identity) -> Arc<Hub> {
    let (tx, rx) = mpsc::channel::<Event>();
    let config = Config {
        bind: SocketAddr::from(([127, 0, 0, 1], 0)),
        max_sessions_per_ip: 16,
        new_sessions_per_sec: 16,
        ..Config::default()
    };
    let hub = Arc::new(
        Hub::start(identity, config, move |e| {
            let _ = tx.send(e);
        })
        .unwrap(),
    );
    let app = Arc::downgrade(&hub);
    thread::spawn(move || {
        let frame = vec![7u8; FRAME];
        for e in rx {
            let Some(hub) = app.upgrade() else { break };
            if let Event::Message { peer, data } = e {
                match data.as_slice() {
                    b"ping" => hub.send(peer, b"pong".to_vec()),
                    b"big" => {
                        for _ in 0..FRAMES {
                            hub.send(peer, frame.clone());
                        }
                    }
                    _ => {}
                }
            }
        }
    });
    hub
}

fn percentile(sorted: &[Duration], p: f64) -> f64 {
    let i = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    sorted[i].as_secs_f64() * 1000.0
}

fn report(label: &str, mut v: Vec<Duration>) {
    v.sort();
    println!(
        "{label}: p50 {:.2} ms, p95 {:.2} ms ({} samples)",
        percentile(&v, 0.5),
        percentile(&v, 0.95),
        v.len()
    );
}

/// CPU time used so far by the hub's thread (Linux: /proc schedstat, nanoseconds).
fn hub_thread_cpu_ns() -> Option<u64> {
    let tasks = std::fs::read_dir("/proc/self/task").ok()?;
    let mut best = None;
    for t in tasks.flatten() {
        let comm = std::fs::read_to_string(t.path().join("comm")).unwrap_or_default();
        if comm.trim() == "dawa-lan-hub" {
            let stat = std::fs::read_to_string(t.path().join("schedstat")).ok()?;
            best = stat.split_whitespace().next()?.parse::<u64>().ok();
        }
    }
    best
}

fn idle_cpu(label: &str, tills: &mut [Till], d: Duration) {
    let Some(before) = hub_thread_cpu_ns() else {
        println!("{label}: (thread CPU time is read on Linux only)");
        return;
    };
    let t0 = Instant::now();
    if tills.is_empty() {
        thread::sleep(d);
    } else {
        // Keep the tills alive (their own CPU is not counted).
        while t0.elapsed() < d {
            for t in tills.iter_mut() {
                t.step();
            }
        }
    }
    let used = hub_thread_cpu_ns().unwrap_or(before) - before;
    println!(
        "{label}: {:.2}% of one core",
        used as f64 / t0.elapsed().as_nanos() as f64 * 100.0
    );
}

fn network(quick: bool) {
    let identity = Identity::generate();
    let hub = start_hub(&identity);
    let addr = hub.local_addr();
    thread::sleep(Duration::from_millis(200)); // the thread names itself once it runs
    idle_cpu(
        "idle hub, no till",
        &mut [],
        Duration::from_secs(if quick { 2 } else { 5 }),
    );

    let mut till = Till::new(addr, &identity);
    till.connect();
    for _ in 0..20 {
        till.round_trip(b"ping", 4); // warm up
    }
    let pings = (0..if quick { 50 } else { 200 })
        .map(|_| till.round_trip(b"ping", 4))
        .collect();
    report("1 till, ping round trip", pings);
    let mut big: Vec<Duration> = (0..if quick { 3 } else { 15 })
        .map(|_| till.round_trip(b"big", FRAME * FRAMES))
        .collect();
    big.sort();
    println!(
        "  (each: {})",
        big.iter()
            .map(|d| format!("{:.3}", d.as_secs_f64()))
            .collect::<Vec<_>>()
            .join(" ")
    );
    println!(
        "1 till, 4 MB answer: median {:.3} s ({:.1} MB/s)",
        big[big.len() / 2].as_secs_f64(),
        (FRAME * FRAMES) as f64 / 1e6 / big[big.len() / 2].as_secs_f64()
    );

    // Five tills at once, each in its own thread.
    let mut others: Vec<Till> = (0..4).map(|_| Till::new(addr, &identity)).collect();
    for t in others.iter_mut() {
        t.connect();
    }
    others.push(till);
    let n = if quick { 40 } else { 100 };
    let handles: Vec<_> = others
        .into_iter()
        .map(|mut t| {
            thread::spawn(move || {
                let v: Vec<Duration> = (0..n).map(|_| t.round_trip(b"ping", 4)).collect();
                (t, v)
            })
        })
        .collect();
    let mut all = Vec::new();
    let mut tills = Vec::new();
    for h in handles {
        let (t, v) = h.join().unwrap();
        tills.push(t);
        all.extend(v);
    }
    report("5 tills at once, ping round trip", all);
    idle_cpu(
        "idle hub, 5 connected tills",
        &mut tills,
        Duration::from_secs(if quick { 2 } else { 5 }),
    );
}

fn store(quick: bool) {
    let dir = std::env::temp_dir().join(format!("dawa-hub-perf-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("hub.sqlite");
    let mut st = Store::open(&path).unwrap();
    let value = "x".repeat(2048);
    let e = "e1a2b3";
    // 55,000 keys: batches, and the ranges of 50 devices (the shapes hub.ts uses).
    let mut puts = Vec::with_capacity(55_000);
    for n in 0..50_000u64 {
        puts.push((format!("b:{e}:{n:012}"), value.clone()));
    }
    for d in 0..50 {
        for n in 0..100u64 {
            puts.push((format!("r:{e}:dev-{d}/{:012}", n * 10), value.clone()));
        }
    }
    st.commit(&puts, &[]).unwrap();
    let q = ListQuery {
        prefix: format!("r:{e}:dev-7/"),
        ..Default::default()
    };
    assert_eq!(st.list(&q).unwrap().len(), 100);
    let runs = if quick { 20 } else { 200 };
    let t0 = Instant::now();
    for _ in 0..runs {
        assert_eq!(st.list(&q).unwrap().len(), 100);
    }
    println!(
        "store, 55,000 keys: prefix-only list of one device's ranges {:.3} ms/call",
        t0.elapsed().as_secs_f64() * 1000.0 / runs as f64
    );
    let pull = ListQuery {
        prefix: format!("b:{e}:"),
        start: Some(format!("b:{e}:{:012}", 40_000)),
        limit: Some(50),
        ..Default::default()
    };
    let t0 = Instant::now();
    for _ in 0..runs {
        assert_eq!(st.list(&pull).unwrap().len(), 50);
    }
    println!(
        "store, 55,000 keys: a pull page (prefix + start, 50 keys) {:.3} ms/call",
        t0.elapsed().as_secs_f64() * 1000.0 / runs as f64
    );
    drop(st);
    let _ = std::fs::remove_dir_all(&dir);
}

fn main() {
    let quick = std::env::args().any(|a| a == "--quick");
    network(quick);
    store(quick);
}
