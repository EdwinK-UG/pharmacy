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

/// The Windows Firewall rule that lets phones reach the hub on any network profile, Public included
/// (ADR-027 §2a): inbound UDP to this program on the hub's ports, from the local subnet only.
pub const FIREWALL_RULE: &str = "DawaTill local network";

/// The `netsh` arguments that add the rule. Fixed text: the only value in it is this program's own
/// path (from the system, checked to hold no quote), and the hub's ports.
fn firewall_add_args(exe: &str, first_port: u16, ports: u16) -> Result<String, String> {
    // An absolute path: a drive (`C:\`), a UNC share, or (off Windows) a root.
    let absolute = exe.as_bytes().get(1..3) == Some(b":\\".as_slice())
        || exe.starts_with("\\\\")
        || exe.starts_with('/');
    if exe.contains('"') || !absolute {
        return Err("This program's path cannot be used in a firewall rule".into());
    }
    let last = first_port + ports.saturating_sub(1);
    Ok(format!(
        "advfirewall firewall add rule name=\"{FIREWALL_RULE}\" dir=in action=allow \
         program=\"{exe}\" protocol=UDP localport={first_port}-{last} remoteip=localsubnet \
         profile=any enable=yes"
    ))
}

/// Whether the rule for this program is there: `Some(true)` or `Some(false)`, `None` where it
/// cannot be told (off Windows, or `netsh` did not run). Reading needs no elevation.
pub fn firewall_rule_present() -> Option<bool> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let exe = std::env::current_exe()
            .ok()?
            .to_string_lossy()
            .to_lowercase();
        let out = std::process::Command::new("netsh")
            .args(["advfirewall", "firewall", "show", "rule"])
            .arg(format!("name={FIREWALL_RULE}"))
            .arg("verbose")
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()?;
        if !out.status.success() {
            // "No rules match the specified criteria."
            return Some(false);
        }
        Some(
            String::from_utf8_lossy(&out.stdout)
                .to_lowercase()
                .contains(&exe),
        )
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// Adds the rule through one elevation prompt (UAC). `Ok(true)` once added, `Ok(false)` when the
/// owner declined the prompt; an error otherwise. Off Windows there is nothing to do: `Ok(true)`.
pub fn allow_through_firewall(first_port: u16, ports: u16) -> Result<bool, String> {
    #[cfg(windows)]
    {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let args = firewall_add_args(&exe.to_string_lossy(), first_port, ports)?;
        windows_runas("netsh.exe", &args)
    }
    #[cfg(not(windows))]
    {
        let _ = firewall_add_args("/x", first_port, ports)?;
        Ok(true)
    }
}

#[cfg(windows)]
fn windows_runas(file: &str, args: &str) -> Result<bool, String> {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_CANCELLED, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
    use windows_sys::Win32::UI::Shell::{
        ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

    let wide = |s: &str| {
        s.encode_utf16()
            .chain(std::iter::once(0))
            .collect::<Vec<u16>>()
    };
    let verb = wide("runas");
    let file = wide(file);
    let params = wide(args);
    // SAFETY: the strings outlive the call; the struct is zeroed and then filled as documented.
    unsafe {
        let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
        info.lpVerb = verb.as_ptr();
        info.lpFile = file.as_ptr();
        info.lpParameters = params.as_ptr();
        info.nShow = SW_HIDE;
        if ShellExecuteExW(&mut info) == 0 {
            return if GetLastError() == ERROR_CANCELLED {
                Ok(false)
            } else {
                Err("Windows could not ask for permission".into())
            };
        }
        if info.hProcess.is_null() {
            return Err("Windows did not run the firewall change".into());
        }
        let waited = WaitForSingleObject(info.hProcess, 60_000);
        let mut code: u32 = 1;
        let got = GetExitCodeProcess(info.hProcess, &mut code);
        CloseHandle(info.hProcess);
        if waited != WAIT_OBJECT_0 || got == 0 || code != 0 {
            return Err("The firewall rule could not be added".into());
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_rule_is_fixed_text_around_the_program_path() {
        let a = firewall_add_args(r"C:\Users\x\AppData\Local\DawaTill\DawaTill.exe", 47820, 4)
            .expect("args");
        assert!(a.contains(r#"program="C:\Users\x\AppData\Local\DawaTill\DawaTill.exe""#));
        assert!(a.contains("localport=47820-47823"));
        assert!(a.contains("remoteip=localsubnet"));
        assert!(a.contains("protocol=UDP"));
        assert!(a.contains("profile=any"));
        // A quote could end the value and add arguments: refused. So is a relative path.
        assert!(firewall_add_args(r#"C:\a" remoteip=any "x.exe"#, 47820, 4).is_err());
        assert!(firewall_add_args("DawaTill.exe", 47820, 4).is_err());
        assert!(firewall_add_args("", 47820, 4).is_err());
    }
}
