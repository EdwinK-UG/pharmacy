//! A stable id of this computer, for the licence check of the page (`licence/device.ts`): the page
//! mixes it into the device's fingerprint, so a copy of the app's files on another computer does not
//! look like the computer the licence was set up on.
//!
//! The raw id never leaves this module: the page gets a hash of it, made for this app only. Windows
//! reads the id that Windows set at install (`MachineGuid`); Linux reads `/etc/machine-id`. Where
//! no id can be read the page gets nothing and keeps its earlier fingerprint.

use sha2::{Digest, Sha256};

/// The hash the page sees: SHA-256 over a fixed label and the id, as lowercase hex.
pub fn hash_of(id: &str) -> Option<String> {
    let id = id.trim().to_lowercase();
    // An id of only zeros or dashes is a placeholder some images ship with, not a real one.
    if id.chars().all(|c| c == '0' || c == '-') {
        return None;
    }
    let mut h = Sha256::new();
    h.update(b"dawa-machine-v1\n");
    h.update(id.as_bytes());
    Some(
        h.finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>(),
    )
}

#[cfg(windows)]
fn read_id() -> Option<String> {
    use windows_sys::Win32::System::Registry::{
        RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RRF_SUBKEY_WOW6464KEY,
    };
    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }
    let key = wide("SOFTWARE\\Microsoft\\Cryptography");
    let value = wide("MachineGuid");
    let mut buf = [0u16; 128];
    let mut size = (buf.len() * 2) as u32;
    // SAFETY: the key and value names end with a zero, and `size` is the buffer's length in bytes.
    let status = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            key.as_ptr(),
            value.as_ptr(),
            RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY,
            std::ptr::null_mut(),
            buf.as_mut_ptr().cast(),
            &mut size,
        )
    };
    if status != 0 {
        return None;
    }
    let len = (size as usize / 2).min(buf.len());
    let text = String::from_utf16_lossy(&buf[..len]);
    Some(text.trim_end_matches('\0').to_string())
}

#[cfg(target_os = "linux")]
fn read_id() -> Option<String> {
    ["/etc/machine-id", "/var/lib/dbus/machine-id"]
        .iter()
        .find_map(|p| std::fs::read_to_string(p).ok())
}

#[cfg(not(any(windows, target_os = "linux")))]
fn read_id() -> Option<String> {
    None
}

/// This computer's id, hashed (see the module note). `None` when it cannot be read.
#[tauri::command]
pub fn machine_id_hash() -> Option<String> {
    read_id().and_then(|id| hash_of(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_same_id_gives_the_same_hash_whatever_its_case_or_spaces() {
        let a = hash_of("3F2504E0-4F89-11D3-9A0C-0305E82C3301").unwrap();
        let b = hash_of("  3f2504e0-4f89-11d3-9a0c-0305e82c3301\n").unwrap();
        assert_eq!(a, b);
        assert_eq!(a.len(), 64);
        assert!(!a.contains("3f2504e0"));
    }

    #[test]
    fn different_computers_give_different_hashes() {
        assert_ne!(hash_of("aaaa-1"), hash_of("aaaa-2"));
    }

    #[test]
    fn an_empty_or_placeholder_id_gives_nothing() {
        assert_eq!(hash_of(""), None);
        assert_eq!(hash_of("00000000-0000-0000-0000-000000000000"), None);
    }
}
