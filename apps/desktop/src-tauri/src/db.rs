use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{params_from_iter, Connection};
use serde::Serialize;
use serde_json::{Map, Value as JsonValue};
use std::fs::{File, OpenOptions, TryLockError};
use std::path::Path;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};

/// The one open connection. Every database command is `#[tauri::command(async)]`: Tauri runs a plain
/// `#[tauri::command]` on the MAIN (UI) thread, so a slow query or a `synchronous = FULL` commit
/// would freeze the window; an async command runs on the async runtime's thread pool. The mutex
/// still serialises statements, and the web side awaits each call in order, so a transaction
/// (`db_begin` ... `db_commit`) is unaffected.
pub struct DbState(pub Mutex<Option<Connection>>);

/// The lock file beside the ledger. Only one DawaTill process may hold it (review R6-M1).
pub const LOCK_FILE: &str = "dawa.lock";

/// Shown to the owner when another DawaTill on this computer already has the ledger open.
pub const ALREADY_OPEN: &str =
    "DawaTill is already open on this computer. Use the window that is already open, or close it first.";

/// How long a statement waits for another connection's write before "database is locked". Set
/// explicitly (rusqlite's 5 s default is implicit): a long write (a move-in, a rebuild) must make a
/// short one wait, not fail.
pub const BUSY_TIMEOUT_MS: u32 = 15_000;

/// The exclusive OS lock on `dawa.lock`, taken before the ledger is first opened or the device's
/// files are wiped ("Set up as a new device" runs before the ledger is opened), and held for the
/// life of this process (closing or wiping the ledger keeps it: this process still owns the
/// device's files). The single-instance plugin stops a second launch first (lib.rs); this is the
/// guard behind it, so two processes can never run on, or wipe, the same ledger, hub store and
/// sync loop.
pub struct LedgerLock(pub Mutex<Option<File>>);

/// Takes the exclusive lock on `dir/dawa.lock`, or says plainly that another DawaTill holds it.
pub fn acquire_ledger_lock(dir: &Path) -> Result<File, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("failed to create the data folder: {e}"))?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join(LOCK_FILE))
        .map_err(|e| format!("failed to open the lock file: {e}"))?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(TryLockError::WouldBlock) => Err(ALREADY_OPEN.to_string()),
        Err(TryLockError::Error(e)) => Err(format!("failed to lock the ledger: {e}")),
    }
}

/// Holds this process's ledger lock, taking it on first use.
pub fn hold_ledger_lock(lock: &LedgerLock, dir: &Path) -> Result<(), String> {
    let mut held = lock.0.lock().map_err(|e| e.to_string())?;
    if held.is_none() {
        *held = Some(acquire_ledger_lock(dir)?);
    }
    Ok(())
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PragmaStatus {
    pub vfs: String,
    pub journal_mode: String,
    pub synchronous: i64,
    pub foreign_keys: i64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteResponse {
    pub rows: Vec<Map<String, JsonValue>>,
    pub num_affected_rows: usize,
    pub insert_id: Option<i64>,
}

fn json_to_sql(v: &JsonValue) -> SqlValue {
    match v {
        JsonValue::Null => SqlValue::Null,
        JsonValue::Bool(b) => SqlValue::Integer(if *b { 1 } else { 0 }),
        JsonValue::Number(n) => {
            if let Some(i) = n.as_i64() {
                SqlValue::Integer(i)
            } else if let Some(f) = n.as_f64() {
                SqlValue::Real(f)
            } else {
                SqlValue::Null
            }
        }
        JsonValue::String(s) => SqlValue::Text(s.clone()),
        other => SqlValue::Text(other.to_string()),
    }
}

fn sql_to_json(v: ValueRef<'_>) -> JsonValue {
    match v {
        ValueRef::Null => JsonValue::Null,
        ValueRef::Integer(i) => JsonValue::from(i),
        ValueRef::Real(f) => JsonValue::from(f),
        ValueRef::Text(bytes) => JsonValue::String(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => JsonValue::Array(bytes.iter().map(|b| JsonValue::from(*b)).collect()),
    }
}

pub fn open_connection(path: &Path) -> Result<(Connection, PragmaStatus), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("failed to create db dir: {e}"))?;
    }
    let conn = Connection::open(path).map_err(|e| format!("failed to open sqlite db: {e}"))?;
    conn.execute_batch(&format!(
        "PRAGMA busy_timeout = {BUSY_TIMEOUT_MS};
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = FULL;
         PRAGMA foreign_keys = ON;
         PRAGMA secure_delete = ON;"
    ))
    .map_err(|e| format!("failed to apply pragmas: {e}"))?;
    let status = read_pragma_status(&conn)?;
    Ok((conn, status))
}

pub fn read_pragma_status(conn: &Connection) -> Result<PragmaStatus, String> {
    let journal_mode: String = conn
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let synchronous: i64 = conn
        .query_row("PRAGMA synchronous", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let foreign_keys: i64 = conn
        .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    Ok(PragmaStatus {
        vfs: "rusqlite-bundled".to_string(),
        journal_mode: journal_mode.to_lowercase(),
        synchronous,
        foreign_keys,
    })
}

pub fn run_execute(
    conn: &Connection,
    sql: &str,
    params: &[JsonValue],
) -> Result<ExecuteResponse, String> {
    let sql_params: Vec<SqlValue> = params.iter().map(json_to_sql).collect();
    let trimmed = sql.trim_start().to_ascii_uppercase();
    let returns_rows = trimmed.starts_with("SELECT")
        || trimmed.starts_with("PRAGMA")
        || trimmed.starts_with("WITH")
        || trimmed.contains(" RETURNING ");

    if returns_rows {
        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let col_names: Vec<String> = stmt
            .column_names()
            .into_iter()
            .map(|s| s.to_string())
            .collect();
        let mut rows_out = Vec::new();
        let mut rows = stmt
            .query(params_from_iter(sql_params.iter()))
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let mut obj = Map::with_capacity(col_names.len());
            for (idx, name) in col_names.iter().enumerate() {
                let val = row.get_ref(idx).map_err(|e| e.to_string())?;
                obj.insert(name.clone(), sql_to_json(val));
            }
            rows_out.push(obj);
        }
        Ok(ExecuteResponse {
            rows: rows_out,
            num_affected_rows: 0,
            insert_id: None,
        })
    } else {
        let affected = conn
            .execute(sql, params_from_iter(sql_params.iter()))
            .map_err(|e| e.to_string())?;
        let insert_id = if trimmed.starts_with("INSERT") {
            Some(conn.last_insert_rowid())
        } else {
            None
        };
        Ok(ExecuteResponse {
            rows: Vec::new(),
            num_affected_rows: affected,
            insert_id,
        })
    }
}

pub fn validate_db_name(db_name: &str) -> Result<&str, String> {
    if db_name.is_empty()
        || db_name.contains('/')
        || db_name.contains('\\')
        || db_name.contains("..")
    {
        return Err(format!("invalid db_name (must be a plain filename): {db_name}"));
    }
    let mut components = Path::new(db_name).components();
    match (components.next(), components.next()) {
        (Some(std::path::Component::Normal(_)), None) => Ok(db_name),
        _ => Err(format!("invalid db_name (must be a single normal path component): {db_name}")),
    }
}

#[tauri::command(async)]
pub fn db_open(
    app: AppHandle,
    state: State<'_, DbState>,
    lock: State<'_, LedgerLock>,
    db_name: String,
) -> Result<PragmaStatus, String> {
    let valid_name = validate_db_name(&db_name)?;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("failed to resolve app_data_dir: {e}"))?;
    // Before the ledger is touched: another DawaTill on this computer means this one stops here.
    hold_ledger_lock(&lock, &dir)?;
    let path = dir.join(valid_name);
    let (conn, status) = open_connection(&path)?;
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    *guard = Some(conn);
    Ok(status)
}

#[tauri::command(async)]
pub fn db_execute(
    state: State<'_, DbState>,
    sql: String,
    params: Vec<JsonValue>,
) -> Result<ExecuteResponse, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("database not open")?;
    run_execute(conn, &sql, &params)
}

#[tauri::command(async)]
pub fn db_begin(state: State<'_, DbState>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("database not open")?;
    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn db_commit(state: State<'_, DbState>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("database not open")?;
    conn.execute_batch("COMMIT").map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn db_rollback(state: State<'_, DbState>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("database not open")?;
    conn.execute_batch("ROLLBACK").map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn db_pragma_status(state: State<'_, DbState>) -> Result<PragmaStatus, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("database not open")?;
    read_pragma_status(conn)
}

#[tauri::command(async)]
pub fn db_close(state: State<'_, DbState>) -> Result<(), String> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    *guard = None;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn opens_with_wal_full_and_handles_transactions() {
        let dir = std::env::temp_dir().join(format!(
            "dawa-tauri-db-test-{}",
            std::process::id()
        ));
        let path = dir.join("spike.sqlite3");
        let _ = std::fs::remove_dir_all(&dir);

        let (conn, status) = open_connection(&path).expect("open_connection");
        assert_eq!(status.journal_mode, "wal");
        assert_eq!(status.synchronous, 2); // FULL
        assert_eq!(status.foreign_keys, 1);
        // Erased patient data must not linger in free pages (ADR-024 section 6).
        let secure_delete: i64 = conn
            .query_row("PRAGMA secure_delete", [], |r| r.get(0))
            .expect("secure_delete");
        assert!(secure_delete > 0);

        run_execute(
            &conn,
            "CREATE TABLE spike_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
            &[],
        )
        .expect("create table");

        conn.execute_batch("BEGIN IMMEDIATE").expect("begin");
        run_execute(
            &conn,
            "INSERT INTO spike_kv (key, value) VALUES (?, ?)",
            &[json!("k1"), json!("v1")],
        )
        .expect("insert");
        conn.execute_batch("COMMIT").expect("commit");

        conn.execute_batch("BEGIN IMMEDIATE").expect("begin 2");
        run_execute(
            &conn,
            "INSERT INTO spike_kv (key, value) VALUES (?, ?)",
            &[json!("k2"), json!("v2")],
        )
        .expect("insert 2");
        conn.execute_batch("ROLLBACK").expect("rollback");

        let res = run_execute(&conn, "SELECT key, value FROM spike_kv", &[]).expect("select");
        assert_eq!(res.rows.len(), 1);
        assert_eq!(res.rows[0].get("key"), Some(&json!("k1")));

        drop(conn);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("dawa-tauri-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn a_second_dawatill_cannot_open_the_ledger_and_is_told_why() {
        let dir = temp_dir("lock");
        let first = acquire_ledger_lock(&dir).expect("the first DawaTill takes the lock");
        // A second open of the lock (another process, or another handle) is refused, plainly.
        let second = acquire_ledger_lock(&dir).expect_err("a second DawaTill must not open it");
        assert_eq!(second, ALREADY_OPEN);
        assert!(second.starts_with("DawaTill is already open on this computer."));
        // The same process asking again keeps its own lock (reopening after a wipe, say).
        let lock = LedgerLock(Mutex::new(Some(first)));
        hold_ledger_lock(&lock, &dir).expect("this process already holds it");
        // Once the first DawaTill closes, the next one starts normally.
        drop(lock);
        let again = LedgerLock(Mutex::new(None));
        hold_ledger_lock(&again, &dir).expect("free again");
        drop(again);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn waits_for_another_writer_instead_of_failing_at_once() {
        let dir = temp_dir("busy");
        let path = dir.join("busy.sqlite3");
        let (a, _) = open_connection(&path).expect("open a");
        let (b, _) = open_connection(&path).expect("open b");
        let timeout: i64 = b
            .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
            .expect("busy_timeout");
        assert_eq!(timeout, i64::from(BUSY_TIMEOUT_MS));
        a.execute_batch("CREATE TABLE t (x INTEGER); BEGIN IMMEDIATE; INSERT INTO t VALUES (1);")
            .expect("a writes");
        // Timed from before the thread starts: `b` cannot finish before `a` commits, at least
        // 300 ms later, however slowly the thread starts (PR #169 review), so the check is exact.
        let started = std::time::Instant::now();
        let waiter = std::thread::spawn(move || {
            b.execute_batch("BEGIN IMMEDIATE; INSERT INTO t VALUES (2); COMMIT;")
                .map(|()| started.elapsed())
        });
        std::thread::sleep(std::time::Duration::from_millis(300));
        a.execute_batch("COMMIT").expect("a commits");
        let waited = waiter.join().expect("join").expect("b waited, then wrote");
        assert!(waited >= std::time::Duration::from_millis(300));
        drop(a);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_path_traversal_in_db_name() {
        assert_eq!(validate_db_name("dawa.sqlite3"), Ok("dawa.sqlite3"));
        assert!(validate_db_name("").is_err());
        assert!(validate_db_name("../escape.sqlite3").is_err());
        assert!(validate_db_name("sub/dawa.sqlite3").is_err());
        assert!(validate_db_name("sub\\dawa.sqlite3").is_err());
        assert!(validate_db_name("/dawa.sqlite3").is_err());
        assert!(validate_db_name("..").is_err());
    }
}
