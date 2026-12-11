//! The hub's identity on disk (ADR-027 §2a, #130 review N4): the ICE username and password and the
//! DTLS certificate, kept so the code the tills scanned stays valid across restarts, for ONE
//! pharmacy and sync key (`scope`). Another scope, or a file that does not say its scope (one from
//! before scopes were recorded), gets a new identity, and the tills scan the new code. The file is
//! readable by its user only and is replaced atomically.
//!
//! Only a missing file, or one whose contents are not an identity for this scope, gets a new
//! identity. A file that cannot be read for another reason (an antivirus holding it open, a
//! permission problem) is tried again a few times and then reported, never written over: a new
//! identity would make every till's scanned code useless (R6-S4).

use std::io::{ErrorKind, Write};
use std::path::Path;
use std::time::Duration;

use crate::Identity;

/// Reads of a file that exists but cannot be read, before the error is reported.
const READ_TRIES: u32 = 5;
const READ_PAUSE: Duration = Duration::from_millis(100);

/// The identity kept in `file` for `scope`, or a new one (written there) when the file holds none
/// for it. A scope is checked by the caller (no newline in it). An error when the file is there but
/// cannot be read (it is then left as it is).
pub fn load_scoped(file: &Path, scope: &str) -> std::io::Result<Identity> {
    load_scoped_with(file, scope, READ_TRIES, READ_PAUSE)
}

/// What the LAN card shows when this PC's identity file is there but cannot be read (it is kept).
pub const IDENTITY_UNREADABLE: &str =
    "Could not read this PC's local network ID. Close the app and open it again.";

/// The file's text: None when there is no file, or when its bytes are not text (not an identity).
/// Any other error is tried `tries` times, `pause` apart, then returned.
fn read_kept(file: &Path, tries: u32, pause: Duration) -> std::io::Result<Option<String>> {
    let mut attempt = 1;
    loop {
        match std::fs::read_to_string(file) {
            Ok(text) => return Ok(Some(text)),
            Err(e) if e.kind() == ErrorKind::NotFound || e.kind() == ErrorKind::InvalidData => {
                return Ok(None)
            }
            Err(e) if attempt >= tries.max(1) => {
                // The system's reason goes to the log only; the screen gets one plain sentence.
                eprintln!(
                    "lan-hub: the identity file {} could not be read ({e}); it was kept as it is",
                    file.display()
                );
                return Err(std::io::Error::new(e.kind(), IDENTITY_UNREADABLE));
            }
            Err(_) => {
                attempt += 1;
                std::thread::sleep(pause);
            }
        }
    }
}

fn load_scoped_with(
    file: &Path,
    scope: &str,
    tries: u32,
    pause: Duration,
) -> std::io::Result<Identity> {
    if scope.contains('\n') {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "bad scope",
        ));
    }
    let kept = read_kept(file, tries, pause)?.and_then(|text| {
        let (first, rest) = text.split_once('\n')?;
        if first.strip_prefix("scope:")? != scope {
            return None;
        }
        Identity::from_text(rest)
    });
    if let Some(id) = kept {
        // Readable by this user only, whoever wrote it before (review S3).
        restrict(file)?;
        return Ok(id);
    }
    let id = Identity::generate();
    write_atomic(file, &format!("scope:{scope}\n{}", id.to_text()))?;
    Ok(id)
}

/// Writes `text` to a temporary file beside `file` (this user only), syncs it, then renames it over
/// `file`: a crash leaves the old file or the new one, never half of one (review S4).
pub fn write_atomic(file: &Path, text: &str) -> std::io::Result<()> {
    // A fresh, unguessable name, created new (never an existing file or a link someone left).
    write_via(file, text, &temp_name(file))
}

/// `write_atomic` through the temporary file `tmp`.
fn write_via(file: &Path, text: &str, tmp: &Path) -> std::io::Result<()> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    // Removed on failure only once this call created it: never a file someone else put there.
    let mut created = false;
    let written = (|| {
        let mut f = opts.open(tmp)?;
        created = true;
        restrict(tmp)?;
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(tmp, file)
    })();
    if written.is_err() && created {
        let _ = std::fs::remove_file(tmp);
    }
    written?;
    restrict(file)
}

/// `.<file>.<16 hex digits>.tmp` beside `file`, a new random name each time.
fn temp_name(file: &Path) -> std::path::PathBuf {
    file.with_file_name(format!(
        ".{}.{:016x}.tmp",
        file.file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        random_u64()
    ))
}

/// 64 random bits from the standard library's per-process random hash keys.
fn random_u64() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
    );
    h.finish()
}

/// This user only. On Windows the app's data folder is in the user's own profile, which only that
/// user (and administrators) can read: nothing to change there.
fn restrict(file: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    {
        let _ = file;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("dawa-idfile-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).expect("dir");
        d
    }

    #[test]
    fn one_identity_per_scope_and_none_adopted_without_one() {
        let d = dir("scope");
        let file = d.join("lan-hub-identity.txt");
        // A file from before scopes were recorded: not adopted (review S2).
        let legacy = Identity::generate();
        std::fs::write(&file, legacy.to_text()).expect("write");
        let a = load_scoped(&file, "lic_A|k1").expect("load");
        assert_ne!(a.to_text(), legacy.to_text());
        // The same scope: the same identity, across loads.
        assert_eq!(
            load_scoped(&file, "lic_A|k1").expect("load").to_text(),
            a.to_text()
        );
        // A new sync key: a new identity (a removed device's code stops working).
        let b = load_scoped(&file, "lic_A|k2").expect("load");
        assert_ne!(b.to_text(), a.to_text());
        assert_eq!(
            load_scoped(&file, "lic_A|k2").expect("load").to_text(),
            b.to_text()
        );
        // Garbage, or no file: a new identity.
        std::fs::write(&file, "scope:lic_A|k2\nnot an identity").expect("write");
        assert_ne!(
            load_scoped(&file, "lic_A|k2").expect("load").to_text(),
            b.to_text()
        );
        std::fs::remove_file(&file).expect("rm");
        load_scoped(&file, "lic_A|k2").expect("load");
        assert!(file.exists());
        // No temporary file left behind.
        assert_eq!(leftovers(&d), Vec::<String>::new());
        assert!(load_scoped(&file, "a\nscope:b").is_err());
    }

    fn leftovers(d: &Path) -> Vec<String> {
        std::fs::read_dir(d)
            .expect("dir")
            .map(|e| e.expect("entry").file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".tmp"))
            .collect()
    }

    #[test]
    fn a_failed_write_leaves_the_kept_file_whole_and_no_temporary_file() {
        let d = dir("atomic");
        let file = d.join("lan-hub-identity.txt");
        let a = load_scoped(&file, "s").expect("load");
        let before = std::fs::read_to_string(&file).expect("read");
        // The rename cannot land (a directory stands where the file would go): the write fails,
        // after its temporary file was written in full.
        let blocked = d.join("blocked");
        std::fs::create_dir_all(blocked.join("x")).expect("dir");
        assert!(write_atomic(&blocked, "new").is_err());
        assert_eq!(leftovers(&d), Vec::<String>::new());
        // The kept file was never touched, and still loads.
        assert_eq!(std::fs::read_to_string(&file).expect("read"), before);
        assert_eq!(
            load_scoped(&file, "s").expect("load").to_text(),
            a.to_text()
        );
        // A temporary file a crash left behind changes nothing either.
        std::fs::write(d.join(".lan-hub-identity.txt.0000000000000001.tmp"), "half").expect("w");
        assert_eq!(
            load_scoped(&file, "s").expect("load").to_text(),
            a.to_text()
        );
        // Two writes in a row never reuse a temporary name.
        write_atomic(&file, &before).expect("write");
        write_atomic(&file, &before).expect("write");
        assert_eq!(std::fs::read_to_string(&file).expect("read"), before);
    }

    #[test]
    fn the_temporary_name_is_new_each_time_and_never_reused() {
        let file = Path::new("/x/lan-hub-identity.txt");
        let names: std::collections::HashSet<_> = (0..64).map(|_| temp_name(file)).collect();
        // A fixed (or guessable-in-advance) name would repeat here.
        assert_eq!(names.len(), 64);
        for n in &names {
            let s = n.file_name().expect("name").to_string_lossy().into_owned();
            assert!(
                s.starts_with(".lan-hub-identity.txt.") && s.ends_with(".tmp"),
                "{s}"
            );
            assert_eq!(n.parent(), file.parent());
        }
    }

    #[test]
    fn a_file_already_at_the_temporary_name_is_never_written_or_removed() {
        // Had the name been taken (by anyone), the write fails, and what is there stays: it was
        // not created by this write, so it is not removed (#134 NIT).
        let d = dir("taken");
        let file = d.join("lan-hub-identity.txt");
        std::fs::write(&file, "kept").expect("w");
        let taken = temp_name(&file);
        std::fs::write(&taken, "someone else's").expect("w");
        assert!(write_via(&file, "new", &taken).is_err());
        assert_eq!(
            std::fs::read_to_string(&taken).expect("r"),
            "someone else's"
        );
        assert_eq!(std::fs::read_to_string(&file).expect("r"), "kept");
        // One this write created, and that failed later (its rename): removed.
        let mine = temp_name(&file);
        let blocked = d.join("blocked");
        std::fs::create_dir_all(blocked.join("x")).expect("dir");
        assert!(write_via(&blocked, "new", &mine).is_err());
        assert!(!mine.exists());
    }

    #[cfg(unix)]
    #[test]
    fn readable_by_its_user_only_on_every_write_and_load() {
        use std::os::unix::fs::PermissionsExt;
        let d = dir("mode");
        let file = d.join("lan-hub-identity.txt");
        let mode = |f: &Path| std::fs::metadata(f).expect("meta").permissions().mode() & 0o777;
        load_scoped(&file, "s").expect("load");
        assert_eq!(mode(&file), 0o600);
        // Opened up by someone: restricted again on the next load (review S3).
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).expect("chmod");
        load_scoped(&file, "s").expect("load");
        assert_eq!(mode(&file), 0o600);
        // Rotated: the new file too.
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).expect("chmod");
        load_scoped(&file, "t").expect("load");
        assert_eq!(mode(&file), 0o600);
    }

    #[test]
    fn a_file_that_cannot_be_read_is_reported_and_never_replaced() {
        // A directory where the file should be: it exists, but reading it fails (EISDIR on Linux,
        // access denied on Windows), as a file an antivirus holds open does.
        let d = dir("unreadable");
        let file = d.join("lan-hub-identity.txt");
        std::fs::create_dir_all(&file).unwrap();
        let t0 = std::time::Instant::now();
        let err = load_scoped_with(&file, "ph1", 3, Duration::from_millis(20))
            .err()
            .expect("an error, not a new identity");
        // One plain sentence for the screen: no system text ("os error", the path).
        assert_eq!(err.to_string(), IDENTITY_UNREADABLE);
        assert!(t0.elapsed() >= Duration::from_millis(35), "it tried again");
        assert!(file.is_dir(), "the path was left as it was");
        assert!(leftovers(&d).is_empty(), "no temporary file");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_file_whose_bytes_are_not_text_gets_a_new_identity() {
        let d = dir("not-text");
        let file = d.join("lan-hub-identity.txt");
        std::fs::write(&file, [0xff, 0xfe, 0x00, 0x9f]).unwrap();
        let id = load_scoped(&file, "ph1").unwrap();
        let again = load_scoped(&file, "ph1").unwrap();
        assert_eq!(id.fingerprint(), again.fingerprint(), "the new one is kept");
        let _ = std::fs::remove_dir_all(&d);
    }
}
