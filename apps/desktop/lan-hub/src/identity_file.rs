//! The hub's identity on disk (ADR-027 §2a, #130 review N4): the ICE username and password and the
//! DTLS certificate, kept so the code the tills scanned stays valid across restarts, for ONE
//! pharmacy and sync key (`scope`). Another scope, or a file that does not say its scope (one from
//! before scopes were recorded), gets a new identity, and the tills scan the new code. The file is
//! readable by its user only and is replaced atomically.

use std::io::Write;
use std::path::Path;

use crate::Identity;

/// The identity kept in `file` for `scope`, or a new one (written there) when the file holds none
/// for it. A scope is checked by the caller (no newline in it).
pub fn load_scoped(file: &Path, scope: &str) -> std::io::Result<Identity> {
    if scope.contains('\n') {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "bad scope",
        ));
    }
    let kept = std::fs::read_to_string(file).ok().and_then(|text| {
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
    let tmp = file.with_extension("tmp");
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    {
        let mut f = opts.open(&tmp)?;
        restrict(&tmp)?;
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, file)?;
    restrict(file)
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
        assert!(!d.join("lan-hub-identity.tmp").exists());
        assert!(load_scoped(&file, "a\nscope:b").is_err());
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
}
