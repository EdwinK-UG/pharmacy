//! Hub events waiting for the app: the app asks for them with a long poll (`next`), so no event
//! system is needed between the shell and the page. Bounded: a page that stops asking cannot make
//! the hub grow memory without end (the oldest messages are dropped, and their tills reconnect).

use std::collections::VecDeque;
use std::sync::{Condvar, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;

use crate::Event;

/// One event as the page receives it (JSON).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireEvent {
    pub kind: &'static str,
    pub peer: u64,
    /// The message, base64 (messages only).
    pub data: Option<String>,
}

impl WireEvent {
    pub fn to_json(&self) -> String {
        match &self.data {
            Some(d) => format!(
                "{{\"kind\":\"{}\",\"peer\":{},\"data\":\"{}\"}}",
                self.kind, self.peer, d
            ),
            None => format!("{{\"kind\":\"{}\",\"peer\":{}}}", self.kind, self.peer),
        }
    }
}

impl From<Event> for WireEvent {
    fn from(e: Event) -> WireEvent {
        match e {
            Event::Connected { peer, .. } => WireEvent {
                kind: "connected",
                peer,
                data: None,
            },
            Event::Message { peer, data } => WireEvent {
                kind: "message",
                peer,
                data: Some(STANDARD.encode(data)),
            },
            Event::Closed { peer } => WireEvent {
                kind: "closed",
                peer,
                data: None,
            },
        }
    }
}

pub struct EventQueue {
    inner: Mutex<(VecDeque<WireEvent>, usize)>,
    ready: Condvar,
    max_bytes: usize,
}

impl EventQueue {
    pub fn new(max_bytes: usize) -> EventQueue {
        EventQueue {
            inner: Mutex::new((VecDeque::new(), 0)),
            ready: Condvar::new(),
            max_bytes,
        }
    }

    pub fn push(&self, e: Event) {
        let w = WireEvent::from(e);
        let size = w.data.as_ref().map_or(0, |d| d.len());
        let mut g = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        g.0.push_back(w);
        g.1 += size;
        while g.1 > self.max_bytes {
            // Drop the oldest message (never a connect or close: the page must see those).
            let Some(i) = g.0.iter().position(|x| x.data.is_some()) else {
                break;
            };
            if let Some(old) = g.0.remove(i) {
                g.1 -= old.data.map_or(0, |d| d.len());
            }
        }
        self.ready.notify_all();
    }

    /// Up to `max` events, waiting at most `wait` for the first one.
    pub fn next(&self, wait: Duration, max: usize) -> Vec<WireEvent> {
        let g = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let (mut g, _) = self
            .ready
            .wait_timeout_while(g, wait, |q| q.0.is_empty())
            .unwrap_or_else(|p| p.into_inner());
        let n = g.0.len().min(max);
        let out: Vec<WireEvent> = g.0.drain(..n).collect();
        g.1 -= out
            .iter()
            .map(|w| w.data.as_ref().map_or(0, |d| d.len()))
            .sum::<usize>();
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::time::Instant;

    #[test]
    fn waits_for_events_and_bounds_memory() {
        let q = Arc::new(EventQueue::new(20));
        let t0 = Instant::now();
        assert!(q.next(Duration::from_millis(30), 10).is_empty());
        assert!(t0.elapsed() >= Duration::from_millis(25));
        let q2 = q.clone();
        let h = std::thread::spawn(move || q2.next(Duration::from_secs(5), 10));
        std::thread::sleep(Duration::from_millis(20));
        q.push(Event::Connected {
            peer: 1,
            addr: "127.0.0.1:1".parse().unwrap(),
        });
        let got = h.join().unwrap();
        assert_eq!(got[0].to_json(), "{\"kind\":\"connected\",\"peer\":1}");
        // Over the cap the oldest message goes; connects and closes stay.
        q.push(Event::Message {
            peer: 1,
            data: vec![0; 9],
        }); // 12 base64 chars
        q.push(Event::Message {
            peer: 1,
            data: vec![1; 9],
        });
        q.push(Event::Closed { peer: 1 });
        let got = q.next(Duration::from_millis(1), 10);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].data.as_deref(), Some("AQEBAQEBAQEB"));
        assert_eq!(got[1].kind, "closed");
    }
}
