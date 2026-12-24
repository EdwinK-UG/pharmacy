//! Printing from the phone app: one bounded job to one printer the person picked in Print setup.
//! A network printer takes the bytes on raw TCP port 9100 (here); a paired Bluetooth printer takes
//! them over the serial port profile, and one on a USB cable over its printer interface
//! (`BluetoothPrinters.kt`, `UsbPrinters.kt`).
//!
//! Nothing here ever sends a job twice. Every job ends in one of three ways, so the till can say
//! what happened: all of it was sent, none of it was sent, or it stopped part way (some of it may
//! be on paper, so only a person who looks at the paper may print it again).
use crate::printing::validate_job;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, SocketAddrV4, TcpStream};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// A phone's receipt is a few kilobytes, a big sheet of stickers a few hundred.
const MAX_PHONE_JOB: usize = 1024 * 1024;
const PORT: u16 = 9100;

#[derive(Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Target {
    Bluetooth { address: String },
    Network { address: String },
    /// The maker's and the model's number, like `04b8:0e28`, and the name it gives itself: cheap
    /// printers of different kinds can share the numbers.
    Usb { address: String, name: String },
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Sent,
    NotSent,
    Uncertain,
}

/// `reason` is a fixed word the page turns into a sentence (print/phone-printers.ts).
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct Report {
    pub outcome: Outcome,
    pub reason: Option<String>,
}

impl Report {
    pub fn sent() -> Self {
        Report {
            outcome: Outcome::Sent,
            reason: None,
        }
    }
    pub fn not_sent(reason: &str) -> Self {
        Report {
            outcome: Outcome::NotSent,
            reason: Some(reason.into()),
        }
    }
    pub fn uncertain(reason: &str) -> Self {
        Report {
            outcome: Outcome::Uncertain,
            reason: Some(reason.into()),
        }
    }
}

/// How long to wait. Every wait is bounded, so a job always ends before the till gives up on it.
#[derive(Clone, Copy)]
pub struct Waits {
    pub connect: Duration,
    /// The longest time the printer may take no data at all (out of paper, lid open).
    pub stall: Duration,
    pub whole_job: Duration,
    /// After the last byte: time for the printer to close, or to show that it dropped the job.
    pub finish: Duration,
}

pub const WAITS: Waits = Waits {
    connect: Duration::from_secs(6),
    stall: Duration::from_secs(15),
    whole_job: Duration::from_secs(12 * 60),
    finish: Duration::from_secs(2),
};

/// Refuses anything but a printer address on the pharmacy's own network, a Bluetooth address, or the
/// two numbers of a USB printer.
pub fn check(target: &Target, bytes: &[u8]) -> Result<(), String> {
    validate_job(bytes)?;
    if bytes.len() > MAX_PHONE_JOB {
        return Err("This is too much for one print job. Print fewer at a time.".into());
    }
    match target {
        Target::Network { address } => network_address(address).map(|_| ()),
        Target::Bluetooth { address } => hex_parts(address, 6, 2),
        Target::Usb { address, .. } => hex_parts(address, 2, 4),
    }
}

/// `count` groups of `len` hexadecimal digits with colons between them.
fn hex_parts(address: &str, count: usize, len: usize) -> Result<(), String> {
    let parts: Vec<&str> = address.split(':').collect();
    let ok = parts.len() == count
        && parts
            .iter()
            .all(|p| p.len() == len && p.bytes().all(|b| b.is_ascii_hexdigit()));
    if ok {
        Ok(())
    } else {
        Err("Choose the printer again in Print setup.".into())
    }
}

fn network_address(text: &str) -> Result<Ipv4Addr, String> {
    text.parse::<Ipv4Addr>()
        .ok()
        .filter(|ip| ip.is_private() || ip.is_link_local())
        .ok_or_else(|| "Type the printer's address on this network, like 192.168.1.50.".into())
}

/// The printers with a job on the way. A second job for the same printer is refused, not queued
/// behind the first: a job that waited here could come out long after the till gave up on it.
#[derive(Default)]
pub struct Busy(Mutex<HashSet<String>>);

pub struct Turn<'a>(&'a Busy, String);

impl Busy {
    pub fn take(&self, target: &Target) -> Option<Turn<'_>> {
        let key = match target {
            Target::Bluetooth { address } => address.to_ascii_uppercase(),
            Target::Usb { address, name } => format!("{} {name}", address.to_ascii_uppercase()),
            Target::Network { address } => address.clone(),
        };
        let mut jobs = self.0.lock().unwrap_or_else(|e| e.into_inner());
        jobs.insert(key.clone()).then(|| Turn(self, key))
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        let mut jobs = self.0 .0.lock().unwrap_or_else(|e| e.into_inner());
        jobs.remove(&self.1);
    }
}

pub fn send_network(address: &str, bytes: &[u8]) -> Report {
    match network_address(address) {
        Ok(ip) => send(SocketAddr::V4(SocketAddrV4::new(ip, PORT)), bytes, WAITS),
        Err(_) => Report::not_sent("address"),
    }
}

fn send(printer: SocketAddr, bytes: &[u8], waits: Waits) -> Report {
    let started = Instant::now();
    let Ok(mut stream) = TcpStream::connect_timeout(&printer, waits.connect) else {
        return Report::not_sent("unreachable");
    };
    if stream.set_write_timeout(Some(waits.stall)).is_err()
        || stream.set_read_timeout(Some(waits.finish)).is_err()
    {
        return Report::not_sent("unreachable");
    }
    let mut done = 0;
    while done < bytes.len() {
        let end = bytes.len().min(done + 4096);
        let failed = if started.elapsed() > waits.whole_job {
            "slow"
        } else {
            match stream.write(&bytes[done..end]) {
                Ok(0) => "lost",
                Ok(n) => {
                    done += n;
                    continue;
                }
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                    "stalled"
                }
                Err(_) => "lost",
            }
        };
        socket::abandon(&stream);
        return if done == 0 {
            Report::not_sent(failed)
        } else {
            Report::uncertain(failed)
        };
    }
    if let Err(failed) = confirmed(&stream, started, waits) {
        socket::abandon(&stream);
        return Report::uncertain(failed);
    }
    finish(stream, waits.finish)
}

/// `write` only hands the bytes to the phone. Wait until the printer's side has confirmed them all,
/// so a phone that lost its Wi-Fi does not say "sent".
fn confirmed(stream: &TcpStream, started: Instant, waits: Waits) -> Result<(), &'static str> {
    let mut left = usize::MAX;
    let mut since = Instant::now();
    loop {
        if !matches!(stream.take_error(), Ok(None)) {
            return Err("lost");
        }
        let now = match socket::unconfirmed(stream) {
            Some(0) => return Ok(()),
            Some(bytes) => bytes,
            None => return Err("lost"),
        };
        if now < left {
            left = now;
            since = Instant::now();
        }
        if since.elapsed() > waits.stall {
            return Err("stalled");
        }
        if started.elapsed() > waits.whole_job {
            return Err("slow");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
mod socket {
    use std::net::TcpStream;
    use std::os::fd::AsRawFd;

    /// Bytes the other side has not confirmed yet. `None` when Android does not say.
    pub fn unconfirmed(stream: &TcpStream) -> Option<usize> {
        let mut bytes: libc::c_int = 0;
        // SAFETY: the socket is open, and this call writes one int.
        let failed = unsafe { libc::ioctl(stream.as_raw_fd(), libc::TIOCOUTQ, &mut bytes) } != 0;
        if failed {
            None
        } else {
            Some(bytes.max(0) as usize)
        }
    }

    /// Closing would otherwise leave the phone trying to deliver the rest for minutes, and it could
    /// come out after someone printed the receipt again. This throws the rest away.
    pub fn abandon(stream: &TcpStream) {
        let now = libc::linger {
            l_onoff: 1,
            l_linger: 0,
        };
        // SAFETY: the socket is open, and the option is read from a value of its own type.
        unsafe {
            libc::setsockopt(
                stream.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_LINGER,
                (&raw const now).cast(),
                std::mem::size_of::<libc::linger>() as libc::socklen_t,
            );
        }
    }
}

/// Only the phone app prints this way. The other systems build it, and test what they can.
#[cfg(not(any(target_os = "linux", target_os = "android")))]
mod socket {
    use std::net::{Shutdown, TcpStream};

    pub fn unconfirmed(_: &TcpStream) -> Option<usize> {
        Some(0)
    }

    pub fn abandon(stream: &TcpStream) {
        let _ = stream.shutdown(Shutdown::Both);
    }
}

/// The printer's side has every byte. Say that this was all and give it a moment: a connection it
/// breaks off now means it may have thrown the job away.
fn finish(mut stream: TcpStream, wait: Duration) -> Report {
    let until = Instant::now() + wait;
    if stream.shutdown(Shutdown::Write).is_err() {
        return Report::uncertain("lost");
    }
    let mut reply = [0u8; 256];
    while Instant::now() < until {
        match stream.read(&mut reply) {
            Ok(0) => break,
            Ok(_) => {}
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            // Many printers keep the connection open. That is no sign of trouble.
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => break,
            Err(_) => return Report::uncertain("lost"),
        }
    }
    Report::sent()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    const QUICK: Waits = Waits {
        connect: Duration::from_millis(500),
        stall: Duration::from_millis(300),
        whole_job: Duration::from_secs(5),
        finish: Duration::from_millis(300),
    };

    fn printer() -> (TcpListener, SocketAddr) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        (listener, address)
    }

    #[test]
    fn the_printer_gets_exactly_the_job_once() {
        let (listener, address) = printer();
        let job: Vec<u8> = (0..20_000u32).map(|n| (n % 251) as u8).collect();
        let reader = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut got = Vec::new();
            stream.read_to_end(&mut got).unwrap();
            drop(stream);
            listener.set_nonblocking(true).unwrap();
            thread::sleep(Duration::from_millis(200));
            assert!(listener.accept().is_err(), "a second connection was made");
            got
        });
        assert_eq!(send(address, &job, QUICK), Report::sent());
        assert_eq!(reader.join().unwrap(), job);
    }

    #[test]
    fn a_printer_that_keeps_the_line_open_still_counts_as_sent() {
        let (listener, address) = printer();
        let reader = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut got = [0u8; 5];
            stream.read_exact(&mut got).unwrap();
            thread::sleep(Duration::from_millis(600));
            got
        });
        assert_eq!(send(address, b"hello", QUICK), Report::sent());
        assert_eq!(&reader.join().unwrap(), b"hello");
    }

    #[test]
    fn a_printer_that_is_off_got_nothing() {
        let (listener, address) = printer();
        drop(listener);
        assert_eq!(
            send(address, b"hello", QUICK),
            Report::not_sent("unreachable")
        );
    }

    #[test]
    fn a_printer_that_stops_taking_data_leaves_an_uncertain_job() {
        let (listener, address) = printer();
        let holder = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            thread::sleep(Duration::from_millis(1500));
            drop(stream);
        });
        let started = Instant::now();
        let report = send(address, &vec![0x20; 32 * 1024 * 1024], QUICK);
        assert_eq!(report, Report::uncertain("stalled"));
        assert!(started.elapsed() < Duration::from_secs(5));
        holder.join().unwrap();
    }

    /// An ordinary receipt fits in the phone's own buffer, so writing it always succeeds.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn a_receipt_the_printer_never_took_is_not_called_sent() {
        use std::os::fd::AsRawFd;
        let (listener, address) = printer();
        // The smallest window there is: the printer's side confirms only the first few kilobytes.
        let smallest: libc::c_int = 1;
        let set = unsafe {
            libc::setsockopt(
                listener.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_RCVBUF,
                (&raw const smallest).cast(),
                std::mem::size_of::<libc::c_int>() as libc::socklen_t,
            )
        };
        assert_eq!(set, 0);
        let holder = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            thread::sleep(Duration::from_millis(1200));
            // The till gave up. What was still on the way must not arrive now.
            let mut late = Vec::new();
            let _ = stream.read_to_end(&mut late);
            late.len()
        });
        let job = vec![0x20; 8_000];
        assert_eq!(send(address, &job, QUICK), Report::uncertain("stalled"));
        assert!(holder.join().unwrap() < job.len());
    }

    #[test]
    fn a_connection_that_breaks_part_way_leaves_an_uncertain_job() {
        let (listener, address) = printer();
        let breaker = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut some = [0u8; 1000];
            stream.read_exact(&mut some).unwrap();
            // Closing with unread data resets the connection.
        });
        let report = send(address, &vec![0x20; 32 * 1024 * 1024], QUICK);
        assert_eq!(report.outcome, Outcome::Uncertain);
        breaker.join().unwrap();
    }

    #[test]
    fn only_printers_on_this_network_are_accepted() {
        let net = |a: &str| Target::Network { address: a.into() };
        for good in ["192.168.1.50", "10.0.2.2", "172.16.0.9", "169.254.3.4"] {
            assert!(check(&net(good), b"x").is_ok(), "{good}");
        }
        for bad in [
            "8.8.8.8",
            "127.0.0.1",
            "0.0.0.0",
            "255.255.255.255",
            "printer.local",
            "192.168.1.50:22",
            "",
        ] {
            assert!(check(&net(bad), b"x").is_err(), "{bad}");
        }
        let bt = |a: &str| Target::Bluetooth { address: a.into() };
        assert!(check(&bt("66:32:0A:b1:C2:d3"), b"x").is_ok());
        for bad in ["66:32:0A:B1:C2", "66:32:0A:B1:C2:ZZ", "6632.0AB1.C2D3", ""] {
            assert!(check(&bt(bad), b"x").is_err(), "{bad}");
        }
        let usb = |a: &str| Target::Usb {
            address: a.into(),
            name: "TM-T20III".into(),
        };
        assert!(check(&usb("04b8:0E28"), b"x").is_ok());
        for bad in ["04b8", "04b8:0e2", "04b8:0e28:1", "/dev/bus/usb/001/002", ""] {
            assert!(check(&usb(bad), b"x").is_err(), "{bad}");
        }
        assert_eq!(send_network("8.8.8.8", b"x"), Report::not_sent("address"));
        assert!(check(&net("10.0.0.5"), b"").is_err());
        assert!(check(&net("10.0.0.5"), &vec![1; MAX_PHONE_JOB]).is_ok());
        assert!(check(&net("10.0.0.5"), &vec![1; MAX_PHONE_JOB + 1]).is_err());
    }

    #[test]
    fn one_job_at_a_time_for_a_printer() {
        let busy = Busy::default();
        let one = Target::Bluetooth {
            address: "66:32:0a:b1:c2:d3".into(),
        };
        let same = Target::Bluetooth {
            address: "66:32:0A:B1:C2:D3".into(),
        };
        let other = Target::Network {
            address: "10.0.0.5".into(),
        };
        let turn = busy.take(&one).unwrap();
        assert!(busy.take(&same).is_none());
        assert!(busy.take(&other).is_some());
        drop(turn);
        assert!(busy.take(&same).is_some());
    }

    #[test]
    fn the_page_and_the_phone_speak_the_same_words() {
        let target: Target =
            serde_json::from_str(r#"{"kind":"network","address":"10.0.0.5"}"#).unwrap();
        assert_eq!(
            target,
            Target::Network {
                address: "10.0.0.5".into()
            }
        );
        let cable: Target =
            serde_json::from_str(r#"{"kind":"usb","address":"04b8:0e28","name":"TM-T20III"}"#)
                .unwrap();
        assert_eq!(
            cable,
            Target::Usb {
                address: "04b8:0e28".into(),
                name: "TM-T20III".into()
            }
        );
        assert!(serde_json::from_str::<Target>(r#"{"kind":"serial","address":"1"}"#).is_err());
        assert_eq!(
            serde_json::to_string(&Report::not_sent("busy")).unwrap(),
            r#"{"outcome":"notSent","reason":"busy"}"#
        );
        assert_eq!(
            serde_json::to_string(&Report::sent()).unwrap(),
            r#"{"outcome":"sent","reason":null}"#
        );
        let from_phone: Report = serde_json::from_str(r#"{"outcome":"uncertain"}"#).unwrap();
        assert_eq!(from_phone.outcome, Outcome::Uncertain);
    }
}
