//! What the hub PC itself needs while the local-network hub runs (ADR-027 §2a): staying awake, and
//! telling which network it is on.

/// Keeps the system awake (the screen may sleep) for as long as it lives. On Windows a thread of its
/// own holds `ES_SYSTEM_REQUIRED`: the state belongs to the thread that set it, so it cannot be set
/// from a command (which runs on any pool thread).
pub struct KeepAwake {
    stop: Option<std::sync::mpsc::Sender<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl KeepAwake {
    pub fn start() -> KeepAwake {
        #[cfg(windows)]
        {
            let (tx, rx) = std::sync::mpsc::channel::<()>();
            let thread = std::thread::Builder::new()
                .name("dawa-lan-awake".into())
                .spawn(move || {
                    use windows_sys::Win32::System::Power::{
                        SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED,
                    };
                    // SAFETY: plain flags, no pointers.
                    unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) };
                    // Until the hub stops (a message, or the sender dropped).
                    let _ = rx.recv();
                    unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
                })
                .ok();
            KeepAwake {
                stop: Some(tx),
                thread,
            }
        }
        #[cfg(not(windows))]
        {
            KeepAwake {
                stop: None,
                thread: None,
            }
        }
    }
}

impl Drop for KeepAwake {
    fn drop(&mut self) {
        if let Some(tx) = self.stop.take() {
            let _ = tx.send(());
        }
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// Which network this PC is on, for the hub to notice when it moves to another one (ADR-027 §2a):
/// the default gateway's address and, when known, its hardware (MAC) address, never this PC's own
/// address (a new DHCP lease on the same network keeps the hub on). None when there is no default
/// route (no network) or off Windows.
pub fn network_identity() -> Option<String> {
    #[cfg(windows)]
    {
        windows_identity()
    }
    #[cfg(not(windows))]
    {
        None
    }
}

#[cfg(windows)]
fn windows_identity() -> Option<String> {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        FreeMibTable, GetIpForwardTable2, GetIpNetTable2, MIB_IPFORWARD_ROW2, MIB_IPFORWARD_TABLE2,
        MIB_IPNET_ROW2, MIB_IPNET_TABLE2,
    };
    use windows_sys::Win32::Networking::WinSock::AF_INET;

    // SAFETY: the tables are allocated by the API and freed with FreeMibTable; rows are read only
    // within NumEntries.
    unsafe {
        let mut routes: *mut MIB_IPFORWARD_TABLE2 = std::ptr::null_mut();
        if GetIpForwardTable2(AF_INET, &mut routes) != 0 || routes.is_null() {
            return None;
        }
        let rows: &[MIB_IPFORWARD_ROW2] =
            std::slice::from_raw_parts((*routes).Table.as_ptr(), (*routes).NumEntries as usize);
        // The default route with the lowest metric.
        let best = rows
            .iter()
            .filter(|r| r.DestinationPrefix.PrefixLength == 0 && !r.Loopback)
            .filter(|r| r.NextHop.si_family == AF_INET && r.NextHop.Ipv4.sin_addr.S_un.S_addr != 0)
            .min_by_key(|r| r.Metric)
            .map(|r| (r.NextHop.Ipv4.sin_addr.S_un.S_addr, r.InterfaceLuid.Value));
        FreeMibTable(routes as *const core::ffi::c_void);
        let (gw, luid) = best?;
        let ip = std::net::Ipv4Addr::from(u32::from_be(gw));

        let mut mac: Option<String> = None;
        let mut neighbours: *mut MIB_IPNET_TABLE2 = std::ptr::null_mut();
        if GetIpNetTable2(AF_INET, &mut neighbours) == 0 && !neighbours.is_null() {
            let rows: &[MIB_IPNET_ROW2] = std::slice::from_raw_parts(
                (*neighbours).Table.as_ptr(),
                (*neighbours).NumEntries as usize,
            );
            mac = rows
                .iter()
                .find(|n| {
                    n.InterfaceLuid.Value == luid
                        && n.Address.si_family == AF_INET
                        && n.Address.Ipv4.sin_addr.S_un.S_addr == gw
                        && n.PhysicalAddressLength > 0
                        && n.PhysicalAddressLength <= 32
                })
                .map(|n| {
                    n.PhysicalAddress[..n.PhysicalAddressLength as usize]
                        .iter()
                        .map(|b| format!("{b:02x}"))
                        .collect::<Vec<_>>()
                        .join(":")
                });
            FreeMibTable(neighbours as *const core::ffi::c_void);
        }
        Some(match mac {
            Some(m) => format!("gw {ip} {m}"),
            None => format!("gw {ip}"),
        })
    }
}
