//! A few device values kept in the computer's credential store (Windows Credential Manager, the
//! macOS keychain) instead of the app's profile folder, so a copy of the profile folder does not
//! carry them. Only the names in `NAMES` can be read or written, each up to `MAX_LEN` bytes.
//!
//! A credential holds at most 2,560 bytes on Windows, so a value is kept in pieces under one
//! "generation": `<name>#<gen>#<i>` for the pieces and `<name>` for "<gen>:<count>". A write puts
//! the new pieces first and moves `<name>` to them last, then removes the old pieces, so a power cut
//! leaves either the old value or the new one, never a mix.
//!
//! Elsewhere (Linux keeps these keys only until the computer restarts) the store reports itself as
//! not available and the page keeps the values where it kept them before.

use std::collections::HashMap;
use std::sync::Mutex;

#[cfg(any(windows, target_os = "macos"))]
const SERVICE: &str = "ug.dawa.pharmacy.pos";

/// The only values the page may keep here.
pub const NAMES: [&str; 4] = [
    "dawa.device.key.v1",
    "dawa.sync.v1",
    "dawa.backup.keyset.v1",
    "dawa.backup.drive.link.v1",
];

/// The largest value kept, in bytes.
pub const MAX_LEN: usize = 64 * 1024;
/// Bytes in one piece (under Windows' 2,560-byte limit for one credential).
const PIECE: usize = 2_000;

/// Where the pieces are kept. `None` from `get` means there is nothing under that name.
pub trait Backend {
    fn get(&self, user: &str) -> Result<Option<Vec<u8>>, String>;
    fn set(&self, user: &str, value: &[u8]) -> Result<(), String>;
    fn delete(&self, user: &str) -> Result<(), String>;
}

fn check_name(name: &str) -> Result<(), String> {
    if NAMES.contains(&name) {
        Ok(())
    } else {
        Err(format!("not a value kept in the credential store: {name}"))
    }
}

fn head(backend: &dyn Backend, name: &str) -> Result<Option<(u64, usize)>, String> {
    let Some(raw) = backend.get(name)? else {
        return Ok(None);
    };
    let text = String::from_utf8(raw).map_err(|_| format!("{name}: damaged"))?;
    let (gen, count) = text
        .split_once(':')
        .ok_or_else(|| format!("{name}: damaged"))?;
    let gen: u64 = gen.parse().map_err(|_| format!("{name}: damaged"))?;
    let count: usize = count.parse().map_err(|_| format!("{name}: damaged"))?;
    if count > MAX_LEN / PIECE + 1 {
        return Err(format!("{name}: damaged"));
    }
    Ok(Some((gen, count)))
}

fn piece(name: &str, gen: u64, i: usize) -> String {
    format!("{name}#{gen}#{i}")
}

/// The value under `name`, or `None`.
pub fn read(backend: &dyn Backend, name: &str) -> Result<Option<String>, String> {
    check_name(name)?;
    let Some((gen, count)) = head(backend, name)? else {
        return Ok(None);
    };
    let mut bytes = Vec::new();
    for i in 0..count {
        let part = backend
            .get(&piece(name, gen, i))?
            .ok_or_else(|| format!("{name}: a piece is missing"))?;
        bytes.extend_from_slice(&part);
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| format!("{name}: damaged"))
}

/// Keeps `value` under `name`, replacing what was there.
pub fn write(backend: &dyn Backend, name: &str, value: &str) -> Result<(), String> {
    check_name(name)?;
    if value.len() > MAX_LEN {
        return Err(format!("{name}: too long"));
    }
    let old = head(backend, name).unwrap_or(None);
    let gen = old.map_or(1, |(g, _)| g.wrapping_add(1));
    let parts: Vec<&[u8]> = if value.is_empty() {
        Vec::new()
    } else {
        value.as_bytes().chunks(PIECE).collect()
    };
    for (i, part) in parts.iter().enumerate() {
        backend.set(&piece(name, gen, i), part)?;
    }
    backend.set(name, format!("{gen}:{}", parts.len()).as_bytes())?;
    if let Some((old_gen, old_count)) = old {
        for i in 0..old_count {
            let _ = backend.delete(&piece(name, old_gen, i));
        }
    }
    Ok(())
}

/// Removes the value under `name`. Nothing there is not an error.
pub fn delete(backend: &dyn Backend, name: &str) -> Result<(), String> {
    check_name(name)?;
    let old = head(backend, name).unwrap_or(None);
    // The head goes first: from then on the value is gone, whatever pieces are left.
    backend.delete(name)?;
    if let Some((gen, count)) = old {
        for i in 0..count {
            let _ = backend.delete(&piece(name, gen, i));
        }
    }
    Ok(())
}

/// Every kept value, by name. A value that cannot be read is left out: its name is in `unread`,
/// and why in `problems`.
pub fn read_all(backend: &dyn Backend) -> (HashMap<String, String>, Vec<String>, Vec<String>) {
    let mut values = HashMap::new();
    let mut unread = Vec::new();
    let mut problems = Vec::new();
    for name in NAMES {
        match read(backend, name) {
            Ok(Some(v)) => {
                values.insert(name.to_string(), v);
            }
            Ok(None) => {}
            Err(e) => {
                unread.push(name.to_string());
                problems.push(format!("{name}: {e}"));
            }
        }
    }
    (values, unread, problems)
}

/// The computer's credential store.
#[cfg(any(windows, target_os = "macos"))]
struct Keyring;

#[cfg(any(windows, target_os = "macos"))]
impl Backend for Keyring {
    fn get(&self, user: &str) -> Result<Option<Vec<u8>>, String> {
        let entry = keyring::Entry::new(SERVICE, user).map_err(|e| e.to_string())?;
        match entry.get_secret() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    fn set(&self, user: &str, value: &[u8]) -> Result<(), String> {
        keyring::Entry::new(SERVICE, user)
            .and_then(|e| e.set_secret(value))
            .map_err(|e| e.to_string())
    }
    fn delete(&self, user: &str) -> Result<(), String> {
        let entry = keyring::Entry::new(SERVICE, user).map_err(|e| e.to_string())?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

#[cfg(any(windows, target_os = "macos"))]
fn backend() -> Result<Keyring, String> {
    Ok(Keyring)
}

#[cfg(not(any(windows, target_os = "macos")))]
fn backend() -> Result<NoStore, String> {
    Err(UNAVAILABLE.to_string())
}

/// No credential store on this system (see the module comment).
#[cfg(not(any(windows, target_os = "macos")))]
struct NoStore;

#[cfg(not(any(windows, target_os = "macos")))]
impl Backend for NoStore {
    fn get(&self, _: &str) -> Result<Option<Vec<u8>>, String> {
        Err(UNAVAILABLE.to_string())
    }
    fn set(&self, _: &str, _: &[u8]) -> Result<(), String> {
        Err(UNAVAILABLE.to_string())
    }
    fn delete(&self, _: &str) -> Result<(), String> {
        Err(UNAVAILABLE.to_string())
    }
}

/// What the page gets when this system has no credential store for these values.
pub const UNAVAILABLE: &str = "SECRET_STORE_UNAVAILABLE";

/// One write at a time, so two quick writes of one value cannot mix their pieces.
static LOCK: Mutex<()> = Mutex::new(());

#[derive(serde::Serialize)]
pub struct SecretsRead {
    values: HashMap<String, String>,
    /// Names whose value is kept but could not be read now.
    unread: Vec<String>,
    problems: Vec<String>,
}

#[cfg(not(target_os = "android"))]
#[tauri::command(async)]
pub fn secrets_read_all() -> Result<SecretsRead, String> {
    let store = backend()?;
    let _guard = LOCK.lock().map_err(|e| e.to_string())?;
    let (values, unread, problems) = read_all(&store);
    Ok(SecretsRead {
        values,
        unread,
        problems,
    })
}

#[cfg(not(target_os = "android"))]
#[tauri::command(async)]
pub fn secrets_write(name: String, value: String) -> Result<(), String> {
    let store = backend()?;
    let _guard = LOCK.lock().map_err(|e| e.to_string())?;
    write(&store, &name, &value)
}

#[cfg(not(target_os = "android"))]
#[tauri::command(async)]
pub fn secrets_delete(name: String) -> Result<(), String> {
    let store = backend()?;
    let _guard = LOCK.lock().map_err(|e| e.to_string())?;
    delete(&store, &name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Default)]
    struct Memory {
        items: RefCell<HashMap<String, Vec<u8>>>,
        /// Fails every `set` after this many (a power cut mid-write).
        sets_left: RefCell<Option<usize>>,
    }

    impl Backend for Memory {
        fn get(&self, user: &str) -> Result<Option<Vec<u8>>, String> {
            Ok(self.items.borrow().get(user).cloned())
        }
        fn set(&self, user: &str, value: &[u8]) -> Result<(), String> {
            let mut left = self.sets_left.borrow_mut();
            if let Some(n) = left.as_mut() {
                if *n == 0 {
                    return Err("power cut".to_string());
                }
                *n -= 1;
            }
            assert!(
                value.len() <= 2_560,
                "one credential holds at most 2,560 bytes"
            );
            self.items
                .borrow_mut()
                .insert(user.to_string(), value.to_vec());
            Ok(())
        }
        fn delete(&self, user: &str) -> Result<(), String> {
            self.items.borrow_mut().remove(user);
            Ok(())
        }
    }

    const SYNC: &str = "dawa.sync.v1";

    #[test]
    fn keeps_short_and_long_values_and_reads_them_back() {
        let m = Memory::default();
        assert_eq!(read(&m, SYNC).unwrap(), None);
        write(&m, SYNC, "{\"key\":\"abc\"}").unwrap();
        assert_eq!(
            read(&m, SYNC).unwrap().as_deref(),
            Some("{\"key\":\"abc\"}")
        );
        let long: String = "é0123456789".repeat(900); // multi-byte characters across pieces
        write(&m, SYNC, &long).unwrap();
        assert_eq!(read(&m, SYNC).unwrap(), Some(long));
        // Only the newest pieces are left, plus the head.
        let count = m.items.borrow().len();
        let (_, pieces) = head(&m, SYNC).unwrap().unwrap();
        assert_eq!(count, pieces + 1);
        write(&m, SYNC, "").unwrap();
        assert_eq!(read(&m, SYNC).unwrap().as_deref(), Some(""));
    }

    #[test]
    fn delete_leaves_nothing_and_is_repeatable() {
        let m = Memory::default();
        write(&m, SYNC, &"x".repeat(5_000)).unwrap();
        delete(&m, SYNC).unwrap();
        assert!(m.items.borrow().is_empty());
        assert_eq!(read(&m, SYNC).unwrap(), None);
        delete(&m, SYNC).unwrap();
    }

    #[test]
    fn a_write_cut_short_keeps_the_old_value() {
        let m = Memory::default();
        write(&m, SYNC, &"a".repeat(4_500)).unwrap();
        *m.sets_left.borrow_mut() = Some(2); // two of the three new pieces, then the cut
        assert!(write(&m, SYNC, &"b".repeat(4_500)).is_err());
        assert_eq!(read(&m, SYNC).unwrap(), Some("a".repeat(4_500)));
        *m.sets_left.borrow_mut() = None;
        write(&m, SYNC, &"b".repeat(4_500)).unwrap();
        assert_eq!(read(&m, SYNC).unwrap(), Some("b".repeat(4_500)));
    }

    #[test]
    fn only_the_listed_names_and_sizes() {
        let m = Memory::default();
        assert!(write(&m, "smtp-password", "x").is_err());
        assert!(read(&m, "anything").is_err());
        assert!(delete(&m, "dawa.deviceId").is_err());
        assert!(write(&m, SYNC, &"x".repeat(MAX_LEN + 1)).is_err());
        assert!(m.items.borrow().is_empty());
    }

    #[test]
    fn read_all_lists_what_it_could_not_read() {
        let m = Memory::default();
        write(&m, "dawa.device.key.v1", "dk").unwrap();
        write(&m, SYNC, "sk").unwrap();
        m.items
            .borrow_mut()
            .insert("dawa.backup.keyset.v1".to_string(), b"not a head".to_vec());
        let (values, unread, problems) = read_all(&m);
        assert_eq!(values.len(), 2);
        assert_eq!(values["dawa.device.key.v1"], "dk");
        assert_eq!(unread, vec!["dawa.backup.keyset.v1".to_string()]);
        assert_eq!(problems.len(), 1);
    }
}
