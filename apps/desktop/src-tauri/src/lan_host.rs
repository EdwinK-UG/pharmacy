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

/// What Windows Firewall does for this program's hub.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FirewallState {
    /// Our rule is there and enabled, and no rule blocks the program.
    Allowed,
    /// No rule of ours (Windows decides by the network profile).
    Missing,
    /// An enabled inbound rule blocks this program (for example after "Cancel" on Windows' own
    /// prompt): phones cannot reach the hub whatever our rule says.
    Blocked,
    /// Not Windows, or it could not be told.
    Unknown,
}

impl FirewallState {
    pub fn as_str(self) -> &'static str {
        match self {
            FirewallState::Allowed => "allowed",
            FirewallState::Missing => "missing",
            FirewallState::Blocked => "blocked",
            FirewallState::Unknown => "unknown",
        }
    }
}

/// An absolute path in the Windows system folder (`C:\Windows\System32\…`), never a bare name: a
/// bare `netsh.exe` run elevated would be looked up in places a user can write to, such as the
/// per-user install folder (review M1).
#[cfg_attr(not(windows), allow(dead_code))]
fn system_tool(system_dir: &str, tool: &str) -> Result<String, String> {
    let absolute = system_dir.as_bytes().get(1..3) == Some(b":\\".as_slice());
    if !absolute || system_dir.contains('"') || system_dir.ends_with('\\') {
        return Err("The Windows system folder cannot be used".into());
    }
    Ok(format!("{system_dir}\\{tool}"))
}

/// The `netsh` arguments that add the rule. Fixed text: the only value in it is this program's own
/// path (from the system, checked to be absolute and to hold no quote), and the hub's ports.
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

/// The environment variable that carries this program's path to PowerShell (review: no path text
/// is ever parsed as code, whatever quotes it holds; PowerShell takes ‘ ’ ‚ ‛ as quotes too).
const EXE_ENV: &str = "DAWA_LAN_EXE";

/// The PowerShell that lists the enabled inbound rules naming this program (read from
/// `$env:DAWA_LAN_EXE`), one `Action|Name` per line. The path is compared with `-eq` (exact, any
/// case), never given to a cmdlet filter, which may read `[ ]` `*` `?` in it as wildcards (#132 NIT).
/// Both sides are normalised first (#134 S1): environment variables expanded (a stored
/// `%LOCALAPPDATA%\…`), and, for a local path naming a file called as this program (and only
/// then: never a UNC or WebDAV path, `\\…` or `//…`, which would reach out to the network, #134
/// review), its full name as `Get-Item -LiteralPath` gives it (no wildcards). Short `~1` names are
/// not expanded. Fixed text. Action values (`Allow`, `Block`) are enum names, not translated.
const RULES_SCRIPT: &str = "$ErrorActionPreference='SilentlyContinue'; \
     $leaf = [System.IO.Path]::GetFileName($env:DAWA_LAN_EXE); \
     function Norm($p) { $x = [Environment]::ExpandEnvironmentVariables([string]$p); \
       if (-not ($x.StartsWith('\\\\') -or $x.StartsWith('//')) -and \
         [System.IO.Path]::GetFileName($x) -ieq $leaf) { \
         $i = Get-Item -LiteralPath $x; if ($i) { $x = $i.FullName } }; $x }; \
     $me = Norm $env:DAWA_LAN_EXE; \
     Get-NetFirewallApplicationFilter | Where-Object { $_.Program -and (Norm $_.Program) -eq $me } | \
     Get-NetFirewallRule | \
     Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' } | \
     ForEach-Object { \"$($_.Action)|$($_.DisplayName)\" }";

/// The PowerShell arguments and environment that list the rules for `exe`: the script is fixed,
/// the path goes only into the environment.
#[cfg_attr(not(windows), allow(dead_code))]
fn rules_command(exe: &str) -> ([&'static str; 4], (&'static str, String)) {
    (
        ["-NoProfile", "-NonInteractive", "-Command", RULES_SCRIPT],
        (EXE_ENV, exe.to_string()),
    )
}

/// Our rule, as `netsh … show rule name=… verbose` lists it: there only when it names this program
/// (its path, any case), not merely a rule of that name (#132 NIT).
#[cfg_attr(not(windows), allow(dead_code))]
fn named_rule_state(found: bool, listing: &str, exe: &str) -> FirewallState {
    if found && listing.to_lowercase().contains(&exe.to_lowercase()) {
        FirewallState::Allowed
    } else {
        FirewallState::Missing
    }
}

/// What the listed rules mean: a block wins; then our own rule, by its name (review NIT).
#[cfg_attr(not(windows), allow(dead_code))]
fn classify(rules: &str) -> FirewallState {
    let mut allowed = false;
    for line in rules.lines() {
        let Some((action, name)) = line.trim().split_once('|') else {
            continue;
        };
        if action.eq_ignore_ascii_case("Block") {
            return FirewallState::Blocked;
        }
        if action.eq_ignore_ascii_case("Allow") && name == FIREWALL_RULE {
            allowed = true;
        }
    }
    if allowed {
        FirewallState::Allowed
    } else {
        FirewallState::Missing
    }
}

/// What Windows Firewall does for this program's hub. Reading needs no elevation.
pub fn firewall_state() -> FirewallState {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let exe = match std::env::current_exe() {
            Ok(p) => p.to_string_lossy().into_owned(),
            Err(_) => return FirewallState::Missing,
        };
        let system = windows_system_dir();
        let by_rules = || -> Option<FirewallState> {
            let ps = system_tool(
                system.as_deref()?,
                "WindowsPowerShell\\v1.0\\powershell.exe",
            )
            .ok()?;
            let (args, (key, value)) = rules_command(&exe);
            let out = std::process::Command::new(ps)
                .args(args)
                .env(key, value)
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            Some(classify(&String::from_utf8_lossy(&out.stdout)))
        };
        // Not known from the rules (no PowerShell, its firewall module missing): our rule by name,
        // with netsh. Not known either: "missing", so the owner is asked as before (review).
        let by_name = || -> Option<FirewallState> {
            let netsh = system_tool(system.as_deref()?, "netsh.exe").ok()?;
            let out = std::process::Command::new(netsh)
                .args(["advfirewall", "firewall", "show", "rule"])
                .arg(format!("name={FIREWALL_RULE}"))
                .arg("verbose")
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .ok()?;
            Some(named_rule_state(
                out.status.success(),
                &String::from_utf8_lossy(&out.stdout),
                &exe,
            ))
        };
        by_rules()
            .or_else(by_name)
            .unwrap_or(FirewallState::Missing)
    }
    #[cfg(not(windows))]
    {
        FirewallState::Unknown
    }
}

/// How asking Windows to add the rule ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AllowOutcome {
    Allowed,
    /// The owner chose "No" (or closed the prompt).
    Declined,
    /// Windows' prompt from an earlier request is still open (this one asks nothing).
    AlreadyAsking,
}

/// One prompt at a time (review S8).
static ASKING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Adds the rule through one elevation prompt (Windows' "User Account Control"). An error when
/// Windows could not ask or `netsh` failed. Off Windows: nothing to do.
pub fn allow_through_firewall(first_port: u16, ports: u16) -> Result<AllowOutcome, String> {
    use std::sync::atomic::Ordering;
    if ASKING.swap(true, Ordering::SeqCst) {
        return Ok(AllowOutcome::AlreadyAsking);
    }
    struct Done;
    impl Drop for Done {
        fn drop(&mut self) {
            ASKING.store(false, Ordering::SeqCst);
        }
    }
    let _done = Done;
    #[cfg(windows)]
    {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let args = firewall_add_args(&exe.to_string_lossy(), first_port, ports)?;
        let netsh = system_tool(
            &windows_system_dir().ok_or("The Windows system folder is unknown")?,
            "netsh.exe",
        )?;
        windows_runas(&netsh, &args)
    }
    #[cfg(not(windows))]
    {
        let _ = firewall_add_args("/x", first_port, ports)?;
        Ok(AllowOutcome::Allowed)
    }
}

#[cfg(windows)]
fn windows_system_dir() -> Option<String> {
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
    let mut buf = [0u16; 512];
    // SAFETY: the buffer and its length match; the call writes at most that many units.
    let n = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if n == 0 || n >= buf.len() {
        return None;
    }
    String::from_utf16(&buf[..n]).ok()
}

#[cfg(windows)]
fn windows_runas(file: &str, args: &str) -> Result<AllowOutcome, String> {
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
                Ok(AllowOutcome::Declined)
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
        Ok(AllowOutcome::Allowed)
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

    #[test]
    fn netsh_and_powershell_run_from_the_system_folder_never_by_bare_name() {
        assert_eq!(
            system_tool(r"C:\Windows\System32", "netsh.exe").expect("path"),
            r"C:\Windows\System32\netsh.exe"
        );
        assert_eq!(
            system_tool(
                r"D:\WINDOWS\system32",
                "WindowsPowerShell\\v1.0\\powershell.exe"
            )
            .expect("path"),
            r"D:\WINDOWS\system32\WindowsPowerShell\v1.0\powershell.exe"
        );
        for bad in [
            "",
            "System32",
            r"\Windows\System32",
            r#"C:\Win"dows"#,
            r"C:\Windows\",
        ] {
            assert!(system_tool(bad, "netsh.exe").is_err(), "{bad}");
        }
    }

    #[test]
    fn a_block_rule_wins_and_only_our_rule_name_allows() {
        assert_eq!(classify(""), FirewallState::Missing);
        assert_eq!(
            classify("Allow|DawaTill local network\n"),
            FirewallState::Allowed
        );
        // Another allow rule for the program (Windows' own, "Private only"): not ours.
        assert_eq!(classify("Allow|dawatill.exe\n"), FirewallState::Missing);
        assert_eq!(
            classify("Allow|DawaTill local network\r\nBlock|dawatill.exe\r\n"),
            FirewallState::Blocked
        );
        assert_eq!(classify("garbage\n"), FirewallState::Missing);
    }

    #[test]
    fn no_path_text_is_ever_parsed_by_powershell() {
        // Every quote PowerShell honours, and the rest of what could end a string or run code.
        for q in [
            '\'', '"', '\u{2018}', '\u{2019}', '\u{201A}', '\u{201B}', '`', '$', ';',
        ] {
            let exe =
                format!(r"C:\Users\O{q}Brien{q}); calc; ({q}\AppData\Local\DawaTill\DawaTill.exe");
            let (args, (key, value)) = rules_command(&exe);
            assert_eq!(args[3], RULES_SCRIPT, "the script is fixed text");
            assert!(!args.iter().any(|a| a.contains("Brien")), "{q}");
            assert_eq!((key, value.as_str()), (EXE_ENV, exe.as_str()));
        }
        // Compared exactly, never as a wildcard pattern: `[`, `]`, `*` and `?` in a path stay text.
        assert!(RULES_SCRIPT.contains("$me = Norm $env:DAWA_LAN_EXE"));
        assert!(!RULES_SCRIPT.contains("-Program"));
        assert!(!RULES_SCRIPT.contains("-like") && !RULES_SCRIPT.contains("-match"));
        // Stored paths with environment variables, or another spelling of the same file, match.
        assert!(RULES_SCRIPT.contains("[Environment]::ExpandEnvironmentVariables"));
        assert!(RULES_SCRIPT.contains("Get-Item -LiteralPath"));
        assert!(RULES_SCRIPT.contains("(Norm $_.Program) -eq $me"));
        // Get-Item only for a local path whose file name is this program's: a rule naming a
        // `\\server\…` path (UNC, WebDAV) or another program is never looked up on disk.
        assert!(RULES_SCRIPT.contains(r"-not ($x.StartsWith('\\') -or $x.StartsWith('//'))"));
        assert!(RULES_SCRIPT.contains("[System.IO.Path]::GetFileName($x) -ieq $leaf"));
        let get_item = RULES_SCRIPT.find("Get-Item").expect("get-item");
        let guard = RULES_SCRIPT.find("StartsWith").expect("guard");
        assert!(guard < get_item, "the guard comes before any Get-Item");
        assert_eq!(RULES_SCRIPT.matches("Get-Item ").count(), 1);
        let (_, (_, v)) = rules_command(r"C:\Users\a[1]*?\DawaTill.exe");
        assert_eq!(v, r"C:\Users\a[1]*?\DawaTill.exe");
    }

    #[test]
    fn our_rule_by_name_counts_only_when_it_names_this_program() {
        let exe = r"C:\Users\x\AppData\Local\DawaTill\DawaTill.exe";
        let listing = "Rule Name: DawaTill local network\r\nProgram: c:\\users\\x\\appdata\\local\\dawatill\\dawatill.exe\r\n";
        assert_eq!(named_rule_state(true, listing, exe), FirewallState::Allowed);
        // A rule of that name for another program (a second brand, a copy elsewhere): not ours.
        let other = "Rule Name: DawaTill local network\r\nProgram: D:\\Other\\DawaTill.exe\r\n";
        assert_eq!(named_rule_state(true, other, exe), FirewallState::Missing);
        assert_eq!(named_rule_state(false, "", exe), FirewallState::Missing);
    }

    #[test]
    fn one_prompt_at_a_time() {
        ASKING.store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            allow_through_firewall(47820, 4),
            Ok(AllowOutcome::AlreadyAsking)
        );
        ASKING.store(false, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(allow_through_firewall(47820, 4), Ok(AllowOutcome::Allowed));
    }
}
