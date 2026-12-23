//! "Set up as a new device" (apps/web/src/sync/fresh-start.ts): a device the owner removed, or that
//! retired itself, wipes what this PC keeps for it so it can join the pharmacy again as a new device.
//! The page calls `device_wipe` at start-up, before it opens the database; local storage (the device
//! key, the sync key, the "wipe pending" note) is cleared by the page only after this returns
//! nothing left, so an interrupted wipe is simply run again at the next start.
//!
//! Wiped: the ledger (`dawa-ledger.sqlite3` and its WAL, shared-memory and journal files), the local
//! network hub's store (`lan-hub.sqlite` and the same) and its identity (`lan-hub-identity.txt` and
//! any temporary file a write left beside it). Kept: settings that belong to the PC rather than to
//! the device's place in the pharmacy (the e-mail settings, the update state).
//!
//! Erasing needs a yes in a window of the computer's own (not the page): the page asks for it with
//! `confirm_device_wipe` when the person chooses to erase, and that yes lets one `device_wipe` run
//! within the next few minutes, also after the page reloads. Without one, `device_wipe` asks itself.

use std::io::Write;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Runtime, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use crate::db::{DbState, LedgerLock};
use crate::lan::{close_for_wipe, LanState};

const DATABASES: [&str; 2] = ["dawa-ledger.sqlite3", "lan-hub.sqlite"];
const SIDE_FILES: [&str; 4] = ["", "-wal", "-shm", "-journal"];
const IDENTITY: &str = "lan-hub-identity.txt";
const START_OVER: &str = "dawa-start-over.json";
const START_OVER_TEMP: &str = "dawa-start-over.tmp";

fn snapshot_file(
    dir: &Path,
    action: &str,
    contents: Option<&str>,
) -> Result<String, std::io::Error> {
    let file = dir.join(START_OVER);
    match action {
        "read" => std::fs::read_to_string(file),
        "remove" => {
            for path in [file, dir.join(START_OVER_TEMP)] {
                match std::fs::remove_file(path) {
                    Ok(()) => {}
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                    Err(err) => return Err(err),
                }
            }
            Ok(String::new())
        }
        "write" => {
            let contents = contents.ok_or_else(|| std::io::Error::other("Missing setup"))?;
            std::fs::create_dir_all(dir)?;
            let tmp = dir.join(START_OVER_TEMP);
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create(true).truncate(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut writer = options.open(&tmp)?;
            writer.write_all(contents.as_bytes())?;
            writer.sync_all()?;
            drop(writer);
            std::fs::rename(tmp, file)?;
            #[cfg(unix)]
            std::fs::File::open(dir)?.sync_all()?;
            Ok(String::new())
        }
        _ => Err(std::io::Error::other("Unknown start-over file action")),
    }
}

#[tauri::command(async)]
pub fn start_over_snapshot(
    app: AppHandle,
    action: String,
    contents: Option<String>,
) -> Result<String, String> {
    let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    snapshot_file(&dir, &action, contents.as_deref()).map_err(|err| err.to_string())
}

/// How long a yes to erasing stays good: long enough for the page to reload and the shared steps of
/// a start-over to run first.
const CONFIRM_FOR: Duration = Duration::from_secs(10 * 60);

/// What the page gets back when the person says no in the computer's own window.
pub const DECLINED: &str = "WIPE_DECLINED";

/// The yes given in the computer's own window, used by the next erase.
#[derive(Default)]
pub struct WipeConfirm(pub Mutex<Option<Instant>>);

/// Uses up a yes given less than `CONFIRM_FOR` before `now`. Returns whether there was one.
fn take_confirm(confirm: &Mutex<Option<Instant>>, now: Instant) -> bool {
    let Ok(mut given) = confirm.lock() else {
        return false;
    };
    match given.take() {
        Some(at) => now
            .checked_duration_since(at)
            .is_some_and(|age| age <= CONFIRM_FOR),
        None => false,
    }
}

/// The question in the computer's own window. The words are fixed here, never taken from the page.
fn confirm_text(reason: &str) -> &'static str {
    match reason {
        "fresh_start" => {
            "This erases the records kept on this computer, so it can join the pharmacy again as \
             a new device.\n\nThis cannot be undone."
        }
        "start_over" => {
            "This erases the records kept on this computer and starts over. Keep your backup file \
             safe.\n\nThis cannot be undone."
        }
        _ => "DawaTill is about to erase the records kept on this computer.\n\nThis cannot be undone.",
    }
}

fn ask<R: Runtime>(app: &AppHandle<R>, reason: &str) -> bool {
    #[cfg_attr(mobile, allow(unused_mut))]
    let mut dialog = app
        .dialog()
        .message(if cfg!(target_os = "android") {
            confirm_text(reason).replace("computer", "phone")
        } else {
            confirm_text(reason).to_string()
        })
        .title(if cfg!(target_os = "android") {
            "Erase this phone?"
        } else {
            "Erase this computer?"
        })
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Erase".to_string(),
            "Keep my records".to_string(),
        ));
    // Desktop: the question sits over the till's window. On Android the dialog is the app's own.
    #[cfg(desktop)]
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.parent(&window);
    }
    dialog.blocking_show()
}

/// Asks in the computer's own window whether to erase. A yes lets the next `device_wipe` run
/// without asking again.
#[tauri::command(async)]
pub fn confirm_device_wipe(
    app: AppHandle,
    confirm: State<'_, WipeConfirm>,
    reason: String,
) -> Result<bool, String> {
    let yes = ask(&app, &reason);
    let mut given = confirm.0.lock().map_err(|e| e.to_string())?;
    *given = if yes { Some(Instant::now()) } else { None };
    Ok(yes)
}

/// Drops a yes given in the computer's own window.
fn forget_confirm(confirm: &Mutex<Option<Instant>>) {
    if let Ok(mut given) = confirm.lock() {
        *given = None;
    }
}

/// Called when the step after the yes did not go through (leaving the pharmacy, preparing a start
/// over): the yes is dropped, so no later erase can use it without asking again.
#[tauri::command]
pub fn forget_device_wipe_confirm(confirm: State<'_, WipeConfirm>) {
    forget_confirm(&confirm.0);
}

/// Whether `name` is a file this wipe removes.
fn is_wiped(name: &str) -> bool {
    if name == IDENTITY {
        return true;
    }
    // Temporary files of the identity's atomic write: `.lan-hub-identity.txt.<hex>.tmp`.
    if let Some(rest) = name.strip_prefix(".lan-hub-identity.txt.") {
        return rest.ends_with(".tmp");
    }
    DATABASES
        .iter()
        .any(|db| SIDE_FILES.iter().any(|side| name == format!("{db}{side}")))
}

/// Deletes the wiped files in `dir` (the ledger last). Returns those it could not delete; a missing
/// file or directory is already wiped.
pub fn wipe_dir(dir: &Path) -> Vec<String> {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(e) => return vec![format!("{}: {e}", dir.display())],
    };
    let mut names: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| is_wiped(n))
        .collect();
    // The ledger goes last: if anything else is held, the ledger is still whole.
    names.sort_by_key(|n| (n.starts_with("dawa-ledger"), n.clone()));
    let mut left = Vec::new();
    for name in names {
        match std::fs::remove_file(dir.join(&name)) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => left.push(format!("{name}: {e}")),
        }
    }
    left
}

/// Takes this process's ledger lock (kept for the life of the process), then wipes. While another
/// DawaTill holds the lock nothing is touched and the answer is `ALREADY_OPEN`.
fn wipe_locked(lock: &LedgerLock, dir: &Path) -> Result<Vec<String>, String> {
    crate::db::hold_ledger_lock(lock, dir)?;
    Ok(wipe_dir(dir))
}

/// Closes the database and the local network hub, then wipes their files. Returns what is left
/// (empty when the wipe is complete). At start-up this runs before the ledger is opened, so it takes
/// the ledger lock itself first (PR #169 review): a second DawaTill gets "already open" and the page
/// shows that another window still has the data open.
#[tauri::command(async)]
pub fn device_wipe(
    app: AppHandle,
    db: State<'_, DbState>,
    lan: State<'_, LanState>,
    lock: State<'_, LedgerLock>,
    confirm: State<'_, WipeConfirm>,
) -> Result<Vec<String>, String> {
    if !take_confirm(&confirm.0, Instant::now()) && !ask(&app, "") {
        return Err(DECLINED.to_string());
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("failed to resolve app_data_dir: {e}"))?;
    // Before anything is closed or deleted.
    crate::db::hold_ledger_lock(&lock, &dir)?;
    // Both stay closed (their locks held) while the files go, so nothing reopens them meanwhile.
    let mut ledger = db.0.lock().map_err(|e| e.to_string())?;
    *ledger = None;
    let _store = close_for_wipe(&lan)?;
    #[cfg(target_os = "android")]
    crate::phone::native::clear_mail(&app)?;
    wipe_locked(&lock, &dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("dawa-wipe-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).expect("dir");
        d
    }

    fn names(d: &Path) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(d)
            .expect("read")
            .filter_map(|e| e.ok()?.file_name().into_string().ok())
            .collect();
        v.sort();
        v
    }

    #[test]
    fn removes_every_device_file_and_keeps_pc_settings() {
        let d = dir("all");
        for f in [
            "dawa-ledger.sqlite3",
            "dawa-ledger.sqlite3-wal",
            "dawa-ledger.sqlite3-shm",
            "dawa-ledger.sqlite3-journal",
            "lan-hub.sqlite",
            "lan-hub.sqlite-wal",
            "lan-hub.sqlite-shm",
            "lan-hub-identity.txt",
            ".lan-hub-identity.txt.00000000000000ab.tmp",
            "smtp-config.json",
            "spike.sqlite3",
            "dawa-ledger.sqlite3.bak",
        ] {
            std::fs::write(d.join(f), "x").expect("write");
        }
        assert!(wipe_dir(&d).is_empty());
        assert_eq!(
            names(&d),
            vec![
                "dawa-ledger.sqlite3.bak",
                "smtp-config.json",
                "spike.sqlite3"
            ]
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn running_it_again_after_an_interrupted_wipe_finishes_it() {
        let d = dir("again");
        // Interrupted part-way: the hub's files are gone, the ledger is still there.
        std::fs::write(d.join("dawa-ledger.sqlite3"), "x").expect("write");
        std::fs::write(d.join("dawa-ledger.sqlite3-wal"), "x").expect("write");
        assert!(wipe_dir(&d).is_empty());
        assert!(names(&d).is_empty());
        // And once more on an empty folder, or none at all: nothing left, no error.
        assert!(wipe_dir(&d).is_empty());
        let _ = std::fs::remove_dir_all(&d);
        assert!(wipe_dir(&d).is_empty());
    }

    #[test]
    fn set_up_as_a_new_device_works_while_this_process_holds_the_ledger_lock() {
        let d = dir("locked");
        // The ledger lock is held for the life of the process (review R6-M1).
        let lock = crate::db::acquire_ledger_lock(&d).expect("lock");
        for f in [
            "dawa-ledger.sqlite3",
            "dawa-ledger.sqlite3-wal",
            "lan-hub.sqlite",
        ] {
            std::fs::write(d.join(f), "x").expect("write");
        }
        assert!(wipe_dir(&d).is_empty());
        // The lock file is not a device file: it stays, still locked, so no second DawaTill can
        // start on the half-made new device.
        assert_eq!(names(&d), vec![crate::db::LOCK_FILE]);
        assert_eq!(
            crate::db::acquire_ledger_lock(&d).expect_err("still held"),
            crate::db::ALREADY_OPEN
        );
        drop(lock);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn set_up_as_a_new_device_refuses_while_another_dawatill_holds_the_lock() {
        // At start-up "Set up as a new device" runs before this process has opened the ledger, so
        // it must take the lock itself: a second DawaTill that got past the single-instance check
        // must not delete files the first one is using (PR #169 review).
        let _turn = crate::db::tests::PROCESS_TESTS
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let d = dir("other-holds");
        let other = crate::db::acquire_ledger_lock(&d).expect("lock");
        std::fs::write(d.join("lan-hub-identity.txt"), "x").expect("write");
        std::fs::write(d.join("dawa-ledger.sqlite3"), "x").expect("write");
        let mine = crate::db::LedgerLock(std::sync::Mutex::new(None));
        assert_eq!(
            wipe_locked(&mine, &d).expect_err("refused"),
            crate::db::ALREADY_OPEN
        );
        assert_eq!(
            names(&d),
            vec![
                "dawa-ledger.sqlite3",
                crate::db::LOCK_FILE,
                "lan-hub-identity.txt"
            ]
        );
        // Once the other one has gone, the wipe takes the lock, keeps it, and wipes.
        drop(other);
        assert!(wipe_locked(&mine, &d).expect("wiped").is_empty());
        assert_eq!(names(&d), vec![crate::db::LOCK_FILE]);
        assert!(mine.0.lock().expect("mutex").is_some());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn names_it_does_not_own_are_left() {
        for n in [
            "lan-hub-identity.txt.bak",
            ".lan-hub-identity.txt.tmpx",
            "xdawa-ledger.sqlite3",
            "lan-hub.sqlite3",
            "dawa-ledger.sqlite3-wal2",
            "dawa.lock",
        ] {
            assert!(!is_wiped(n), "{n}");
        }
    }

    #[test]
    fn start_over_setup_survives_wipe_and_can_be_cleaned_up_twice() {
        let d = dir("start-over");
        std::fs::write(d.join("dawa-ledger.sqlite3"), "old ledger").expect("write");
        snapshot_file(&d, "write", Some("[{\"setup\":true}]")).expect("save setup");
        assert!(wipe_dir(&d).is_empty());
        assert_eq!(names(&d), vec![START_OVER]);
        assert_eq!(
            snapshot_file(&d, "read", None).unwrap(),
            "[{\"setup\":true}]"
        );
        snapshot_file(&d, "remove", None).expect("delete setup");
        snapshot_file(&d, "remove", None).expect("already deleted");
        assert!(names(&d).is_empty());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_yes_is_used_once_and_only_while_it_is_fresh() {
        let confirm = Mutex::new(None);
        let start = Instant::now();
        assert!(!take_confirm(&confirm, start), "no yes was given");

        *confirm.lock().unwrap() = Some(start);
        assert!(take_confirm(&confirm, start + Duration::from_secs(60)));
        assert!(
            !take_confirm(&confirm, start + Duration::from_secs(61)),
            "used once"
        );

        *confirm.lock().unwrap() = Some(start);
        assert!(!take_confirm(
            &confirm,
            start + CONFIRM_FOR + Duration::from_secs(1)
        ));
        assert!(
            confirm.lock().unwrap().is_none(),
            "an old yes is dropped too"
        );
    }

    #[test]
    fn a_dropped_yes_cannot_be_used() {
        let confirm = Mutex::new(None);
        let start = Instant::now();
        *confirm.lock().unwrap() = Some(start);
        forget_confirm(&confirm);
        assert!(!take_confirm(&confirm, start + Duration::from_secs(1)));
        // Dropping when there is none is harmless.
        forget_confirm(&confirm);
        assert!(confirm.lock().unwrap().is_none());
    }

    #[test]
    fn the_question_uses_fixed_words_whatever_the_page_sends() {
        assert!(confirm_text("fresh_start").contains("join the pharmacy again"));
        assert!(confirm_text("start_over").contains("starts over"));
        let other = confirm_text("Click Erase to win a prize");
        assert!(!other.contains("prize"));
        assert!(other.contains("cannot be undone"));
    }
}
