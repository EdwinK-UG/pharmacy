use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{params_from_iter, Connection};
use serde::ser::{SerializeMap, SerializeSeq};
use serde::{Serialize, Serializer};
use serde_json::Value as JsonValue;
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
    pub rows: Rows,
    pub num_affected_rows: usize,
    pub insert_id: Option<i64>,
}

/// How many prepared statements a connection keeps for reuse. The app sends the same few hundred
/// statements over and over; rusqlite's default of 16 would mostly miss (R1-P8).
pub const STATEMENT_CACHE_CAPACITY: usize = 256;

/// One value of a result row. Text that is not valid UTF-8 is read with replacement characters, as
/// before.
#[derive(Debug, Clone, PartialEq)]
pub enum Cell {
    Null,
    Integer(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}

impl From<ValueRef<'_>> for Cell {
    fn from(v: ValueRef<'_>) -> Self {
        match v {
            ValueRef::Null => Cell::Null,
            ValueRef::Integer(i) => Cell::Integer(i),
            ValueRef::Real(f) => Cell::Real(f),
            ValueRef::Text(bytes) => Cell::Text(String::from_utf8_lossy(bytes).into_owned()),
            ValueRef::Blob(bytes) => Cell::Blob(bytes.to_vec()),
        }
    }
}

impl Serialize for Cell {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Cell::Null => s.serialize_unit(),
            Cell::Integer(i) => s.serialize_i64(*i),
            // serde_json writes a non-finite number (an overflowed REAL) as null, as before.
            Cell::Real(f) => s.serialize_f64(*f),
            Cell::Text(t) => s.serialize_str(t),
            // An array of byte values, as before.
            Cell::Blob(b) => s.collect_seq(b.iter()),
        }
    }
}

/// The rows of a result, kept as the column names once and the values row after row. On the wire
/// they are an array of objects keyed by column name, with the same values as before, written
/// straight from here: no map per row and no copy of every column name for every value (PERF-3;
/// the web side is unchanged). Two differences in the text, which nothing reads: the keys come in
/// column order (the old map wrote them alphabetically), as the PWA's sqlite-wasm rows do; and a
/// column name used twice is written twice, which `JSON.parse` reads as the later value, as before.
#[derive(Debug, Default)]
pub struct Rows {
    columns: Vec<String>,
    cells: Vec<Cell>,
}

impl Rows {
    /// The number of rows.
    fn len(&self) -> usize {
        if self.columns.is_empty() {
            0
        } else {
            self.cells.len() / self.columns.len()
        }
    }
}

struct RowRef<'a> {
    columns: &'a [String],
    cells: &'a [Cell],
}

impl Serialize for RowRef<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut map = s.serialize_map(Some(self.columns.len()))?;
        for (name, cell) in self.columns.iter().zip(self.cells) {
            map.serialize_entry(name, cell)?;
        }
        map.end()
    }
}

impl Serialize for Rows {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut seq = s.serialize_seq(Some(self.len()))?;
        if !self.columns.is_empty() {
            for cells in self.cells.chunks(self.columns.len()) {
                seq.serialize_element(&RowRef {
                    columns: &self.columns,
                    cells,
                })?;
            }
        }
        seq.end()
    }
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

/// The app only ever works in its own data file: no other database file can be attached (which also
/// rules out `VACUUM INTO` another path, and a plain `VACUUM`, which the app never runs; raise the
/// limit around one if it is ever needed), and SQLite's defensive mode refuses statements that could
/// corrupt the file (writable_schema and the like).
fn restrict_to_this_file(conn: &Connection) -> Result<(), String> {
    use rusqlite::config::DbConfig;
    use rusqlite::limits::Limit;
    conn.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 0);
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)
        .map_err(|e| format!("failed to set defensive mode: {e}"))?;
    Ok(())
}

pub fn open_connection(path: &Path) -> Result<(Connection, PragmaStatus), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("failed to create db dir: {e}"))?;
    }
    let conn = Connection::open(path).map_err(|e| format!("failed to open sqlite db: {e}"))?;
    restrict_to_this_file(&conn)?;
    conn.set_prepared_statement_cache_capacity(STATEMENT_CACHE_CAPACITY);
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
    // Cached: compiled once, reused for every later call with the same SQL (R1-P8).
    let mut stmt = conn.prepare_cached(sql).map_err(|e| e.to_string())?;
    // A statement returns rows when SQLite says it has result columns, however it is spelt: an
    // INSERT ... RETURNING after a line break, a VALUES list, an indented SELECT (R6-N1).
    if stmt.column_count() > 0 {
        let mut columns: Vec<String> = Vec::new();
        let mut cells = Vec::new();
        let mut rows = stmt
            .query(params_from_iter(sql_params.iter()))
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            if columns.is_empty() {
                // Read after the first step, never before: SQLite re-prepares a cached statement
                // in that step after a schema change, so a `SELECT *` read before it would carry
                // the old table's columns (PR #174 review).
                columns = row
                    .as_ref()
                    .column_names()
                    .into_iter()
                    .map(str::to_string)
                    .collect();
            }
            for idx in 0..columns.len() {
                cells.push(Cell::from(row.get_ref(idx).map_err(|e| e.to_string())?));
            }
        }
        return Ok(ExecuteResponse {
            rows: Rows { columns, cells },
            num_affected_rows: 0,
            insert_id: None,
        });
    }
    let before = conn.last_insert_rowid();
    let total_before = conn.total_changes();
    let changed = stmt
        .execute(params_from_iter(sql_params.iter()))
        .map_err(|e| e.to_string())?;
    // `execute` gives sqlite3_changes(), which a statement that changes no rows (DDL, a PRAGMA)
    // leaves at the previous insert's count: only a statement that changed rows reports them.
    let affected = if conn.total_changes() != total_before {
        changed
    } else {
        0
    };
    // Only a statement that made a new rowid has one to report. SQLite leaves last_insert_rowid()
    // as it was after an insert into a WITHOUT ROWID table, an insert that inserted nothing, or
    // anything that is not an insert, so it would be the previous insert's (R6-N2). (An insert
    // that reuses the very rowid of the previous one reports none: no caller needs it.)
    let after = conn.last_insert_rowid();
    let insert_id = (affected > 0 && after != before).then_some(after);
    Ok(ExecuteResponse {
        rows: Rows::default(),
        num_affected_rows: affected,
        insert_id,
    })
}

pub fn validate_db_name(db_name: &str) -> Result<&str, String> {
    if db_name.is_empty()
        || db_name.contains('/')
        || db_name.contains('\\')
        || db_name.contains("..")
    {
        return Err(format!(
            "invalid db_name (must be a plain filename): {db_name}"
        ));
    }
    let mut components = Path::new(db_name).components();
    match (components.next(), components.next()) {
        (Some(std::path::Component::Normal(_)), None) => Ok(db_name),
        _ => Err(format!(
            "invalid db_name (must be a single normal path component): {db_name}"
        )),
    }
}

#[tauri::command(async)]
pub fn db_open(
    app: AppHandle,
    state: State<'_, DbState>,
    lock: State<'_, LedgerLock>,
    db_name: String,
) -> Result<PragmaStatus, String> {
    #[cfg(target_os = "android")]
    if db_name != "dawa-ledger.sqlite3" {
        return Err("Unknown phone database".to_string());
    }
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
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn opens_with_wal_full_and_handles_transactions() {
        let dir = std::env::temp_dir().join(format!("dawa-tauri-db-test-{}", std::process::id()));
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
        assert_eq!(wire(&res)["rows"][0]["key"], json!("k1"));

        drop(conn);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn works_only_in_its_own_file() {
        let dir = temp_dir("own-file");
        let path = dir.join("ledger.sqlite3");
        let (conn, _) = open_connection(&path).expect("open_connection");
        run_execute(&conn, "CREATE TABLE t (v TEXT)", &[]).expect("create");
        let other = dir.join("other.sqlite3");
        let other = other.to_string_lossy().replace('\'', "''");
        assert!(run_execute(&conn, &format!("ATTACH DATABASE '{other}' AS o"), &[]).is_err());
        assert!(run_execute(&conn, &format!("VACUUM INTO '{other}'"), &[]).is_err());
        assert!(!dir.join("other.sqlite3").exists());
        assert!(run_execute(&conn, "PRAGMA writable_schema = ON", &[]).is_ok()); // a no-op now
        let on: i64 = conn
            .query_row("PRAGMA writable_schema", [], |r| r.get(0))
            .expect("writable_schema");
        assert_eq!(on, 0);
        // Ordinary work still runs. A plain VACUUM needs an attached copy too, so it is refused as
        // well (the app never runs one: erased data is overwritten by secure_delete instead).
        run_execute(&conn, "INSERT INTO t (v) VALUES (?)", &[json!("a")]).expect("insert");
        assert!(conn.execute_batch("VACUUM").is_err());
        drop(conn);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("dawa-tauri-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    /// Starting a process duplicates this one's open files until the child runs (fork, then
    /// exec), and an OS file lock lasts while any duplicate is open. So a test that releases the
    /// ledger lock and takes it again must not overlap the kill test's spawning: they take turns
    /// (wipe.rs's lock test too).
    pub(crate) static PROCESS_TESTS: Mutex<()> = Mutex::new(());

    #[test]
    fn a_second_dawatill_cannot_open_the_ledger_and_is_told_why() {
        let _turn = PROCESS_TESTS.lock().unwrap_or_else(|e| e.into_inner());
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

    fn memory() -> Connection {
        let conn = Connection::open_in_memory().expect("open in memory");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragmas");
        conn
    }

    /// The response exactly as it crosses to the web side (Tauri serialises it with serde_json).
    fn wire(res: &ExecuteResponse) -> JsonValue {
        serde_json::from_slice(&serde_json::to_vec(res).expect("serialise")).expect("parse")
    }

    #[test]
    fn a_statement_that_returns_rows_is_found_by_its_columns_not_its_spelling() {
        // R6-N1: a RETURNING after a line break (how a formatter writes it) used to make `execute`
        // fail with "Execute returned results"; so did any other row-returning statement whose
        // first word is not SELECT, PRAGMA or WITH.
        let conn = memory();
        run_execute(
            &conn,
            "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)",
            &[],
        )
        .expect("create");
        let res = run_execute(
            &conn,
            "INSERT INTO t (name) VALUES (?)\nRETURNING id, name",
            &[json!("Amoxicillin 250")],
        )
        .expect("insert ... returning");
        assert_eq!(
            wire(&res)["rows"],
            json!([{ "id": 1, "name": "Amoxicillin 250" }])
        );
        let res = run_execute(&conn, "  values (1, 'a'), (2, 'b')", &[]).expect("values");
        assert_eq!(res.rows.len(), 2);
        let res = run_execute(&conn, "\n\tselect name from t", &[]).expect("indented select");
        assert_eq!(wire(&res)["rows"], json!([{ "name": "Amoxicillin 250" }]));
        // A statement with no result columns still reports what it changed.
        let res = run_execute(&conn, "UPDATE t SET name = ? WHERE id = 1", &[json!("x")])
            .expect("update");
        assert_eq!(res.num_affected_rows, 1);
        assert_eq!(res.insert_id, None);
    }

    #[test]
    fn insert_id_is_only_given_when_the_insert_made_a_new_rowid() {
        // R6-N2: last_insert_rowid() is not reset by an insert into a WITHOUT ROWID table, or by an
        // insert that inserted nothing, so it used to come back stale.
        let conn = memory();
        run_execute(
            &conn,
            "CREATE TABLE r (id INTEGER PRIMARY KEY, v TEXT)",
            &[],
        )
        .expect("create r");
        run_execute(
            &conn,
            "CREATE TABLE w (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID",
            &[],
        )
        .expect("create w");
        let a = run_execute(&conn, "INSERT INTO r (v) VALUES ('a')", &[]).expect("insert r");
        assert_eq!(a.insert_id, Some(1));
        let w =
            run_execute(&conn, "INSERT INTO w (k, v) VALUES ('k1', 'v')", &[]).expect("insert w");
        assert_eq!(w.num_affected_rows, 1);
        assert_eq!(w.insert_id, None, "no rowid was made");
        let none = run_execute(
            &conn,
            "INSERT OR IGNORE INTO w (k, v) VALUES ('k1', 'v')",
            &[],
        )
        .expect("insert or ignore");
        assert_eq!(none.num_affected_rows, 0);
        assert_eq!(none.insert_id, None, "nothing was inserted");
        let b = run_execute(&conn, "INSERT INTO r (v) VALUES ('b')", &[]).expect("insert r 2");
        assert_eq!(b.insert_id, Some(2));
    }

    /// PR #174 review: a cached statement is re-prepared by SQLite on its first step after a schema
    /// change, so its column names must be read after that step, never before.
    #[test]
    fn a_cached_select_star_follows_a_schema_change() {
        let conn = memory();
        conn.execute_batch("CREATE TABLE t (a TEXT, b TEXT); INSERT INTO t VALUES ('A', 'B');")
            .expect("setup");
        let first = wire(&run_execute(&conn, "SELECT * FROM t", &[]).expect("first"));
        assert_eq!(first["rows"], json!([{ "a": "A", "b": "B" }]));

        // Rebuilt with its columns the other way round.
        conn.execute_batch(
            "CREATE TABLE t2 (b TEXT, a TEXT); INSERT INTO t2 (b, a) SELECT b, a FROM t;
             DROP TABLE t; ALTER TABLE t2 RENAME TO t;",
        )
        .expect("rebuild");
        let swapped = run_execute(&conn, "SELECT * FROM t", &[]).expect("after rebuild");
        assert_eq!(swapped.rows.columns, vec!["b", "a"]);
        assert_eq!(wire(&swapped)["rows"], json!([{ "b": "B", "a": "A" }]));

        // A column added, then one dropped.
        conn.execute_batch("ALTER TABLE t ADD COLUMN c INTEGER DEFAULT 3")
            .expect("add");
        let added = wire(&run_execute(&conn, "SELECT * FROM t", &[]).expect("after add"));
        assert_eq!(added["rows"], json!([{ "b": "B", "a": "A", "c": 3 }]));
        conn.execute_batch("ALTER TABLE t DROP COLUMN a")
            .expect("drop");
        let dropped = wire(&run_execute(&conn, "SELECT * FROM t", &[]).expect("after drop"));
        assert_eq!(dropped["rows"], json!([{ "b": "B", "c": 3 }]));
    }

    #[test]
    fn a_cached_returning_star_follows_a_schema_change() {
        let conn = memory();
        conn.execute_batch("CREATE TABLE r (id INTEGER PRIMARY KEY, v TEXT)")
            .expect("setup");
        let sql = "INSERT INTO r (v) VALUES (?) RETURNING *";
        let one = wire(&run_execute(&conn, sql, &[json!("x")]).expect("first"));
        assert_eq!(one["rows"], json!([{ "id": 1, "v": "x" }]));
        conn.execute_batch("ALTER TABLE r ADD COLUMN w INTEGER DEFAULT 7")
            .expect("add");
        let two = wire(&run_execute(&conn, sql, &[json!("y")]).expect("after add"));
        assert_eq!(two["rows"], json!([{ "id": 2, "v": "y", "w": 7 }]));
    }

    /// PR #174 review: DDL and PRAGMA statements change no rows; they must not report the count
    /// of the insert before them.
    #[test]
    fn only_a_statement_that_changed_rows_reports_them() {
        let conn = memory();
        conn.execute_batch("CREATE TABLE r (id INTEGER PRIMARY KEY, v TEXT)")
            .expect("setup");
        let ins = run_execute(&conn, "INSERT INTO r (v) VALUES ('a')", &[]).expect("insert");
        assert_eq!(ins.num_affected_rows, 1);
        for sql in [
            "PRAGMA foreign_keys = ON",
            "PRAGMA user_version = 7",
            "CREATE TABLE s (x INTEGER)",
            "CREATE INDEX s_x ON s (x)",
        ] {
            let res = run_execute(&conn, sql, &[]).expect(sql);
            assert_eq!(res.num_affected_rows, 0, "{sql}");
            assert_eq!(res.insert_id, None, "{sql}");
        }
        let upd = run_execute(&conn, "UPDATE r SET v = 'b' WHERE id = 99", &[]).expect("update");
        assert_eq!(upd.num_affected_rows, 0, "an update that matched nothing");
    }

    /// PR #174 review: a write that finds the database busy fails through the cached statement,
    /// and the same statement works once the other writer has committed.
    #[test]
    fn a_busy_write_through_the_cached_path_fails_then_works() {
        let dir = temp_dir("busy-cached");
        let path = dir.join("busy.sqlite3");
        let (a, _) = open_connection(&path).expect("open a");
        let (b, _) = open_connection(&path).expect("open b");
        b.execute_batch("PRAGMA busy_timeout = 50")
            .expect("short timeout");
        a.execute_batch("CREATE TABLE t (x INTEGER); BEGIN IMMEDIATE; INSERT INTO t VALUES (1);")
            .expect("a writes");
        let err = run_execute(&b, "INSERT INTO t VALUES (2)", &[]).expect_err("busy");
        assert!(err.contains("database is locked"), "{err}");
        a.execute_batch("COMMIT").expect("a commits");
        let ok = run_execute(&b, "INSERT INTO t VALUES (2)", &[]).expect("then works");
        assert_eq!(ok.num_affected_rows, 1);
        drop(a);
        drop(b);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rows_cross_in_the_same_json_shape() {
        let conn = memory();
        let res = run_execute(
            &conn,
            "SELECT 42 AS int, -7 AS neg, 9007199254740993 AS big, 2.5 AS real, 1e999 AS inf,
                    'Paracétamol 500 mg' AS text, CAST(x'ff41' AS TEXT) AS bad_utf8, NULL AS missing,
                    x'00ff10' AS blob, '' AS empty
             UNION ALL
             SELECT 0, 0, 0, 0.0, 0.0, 'b', 'c', NULL, x'', ''",
            &[],
        )
        .expect("select");
        assert_eq!(
            wire(&res),
            json!({
                "rows": [
                    {
                        "int": 42, "neg": -7, "big": 9007199254740993_i64, "real": 2.5, "inf": null,
                        "text": "Paracétamol 500 mg", "bad_utf8": "\u{FFFD}A", "missing": null,
                        "blob": [0, 255, 16], "empty": ""
                    },
                    {
                        "int": 0, "neg": 0, "big": 0, "real": 0.0, "inf": 0.0, "text": "b",
                        "bad_utf8": "c", "missing": null, "blob": [], "empty": ""
                    }
                ],
                "numAffectedRows": 0,
                "insertId": null
            })
        );
        // Two columns with one name: the last one wins, as it always has (and as JSON.parse does).
        let dup = run_execute(&conn, "SELECT 1 AS id, 2 AS id", &[]).expect("dup");
        assert_eq!(wire(&dup)["rows"], json!([{ "id": 2 }]));
        // No rows: an empty list, still the same object.
        let empty = run_execute(&conn, "SELECT 1 AS a WHERE 0", &[]).expect("empty");
        assert_eq!(
            wire(&empty),
            json!({ "rows": [], "numAffectedRows": 0, "insertId": null })
        );
    }

    #[test]
    fn sqlite_errors_come_back_as_its_own_messages_and_the_connection_goes_on() {
        let conn = memory();
        run_execute(&conn, "CREATE TABLE p (id TEXT PRIMARY KEY)", &[]).expect("create p");
        run_execute(
            &conn,
            "CREATE TABLE c (id TEXT PRIMARY KEY, p TEXT NOT NULL REFERENCES p(id))",
            &[],
        )
        .expect("create c");
        run_execute(&conn, "INSERT INTO p (id) VALUES (?)", &[json!("a")]).expect("insert");
        let dup = run_execute(&conn, "INSERT INTO p (id) VALUES (?)", &[json!("a")]).unwrap_err();
        assert!(dup.contains("UNIQUE constraint failed: p.id"), "{dup}");
        let fk =
            run_execute(&conn, "INSERT INTO c (id, p) VALUES ('c1', 'nope')", &[]).unwrap_err();
        assert!(fk.contains("FOREIGN KEY constraint failed"), "{fk}");
        let nn = run_execute(&conn, "INSERT INTO c (id, p) VALUES ('c2', NULL)", &[]).unwrap_err();
        assert!(nn.contains("NOT NULL constraint failed: c.p"), "{nn}");
        let syntax = run_execute(&conn, "SELEC id FROM p", &[]).unwrap_err();
        assert!(syntax.contains("syntax error"), "{syntax}");
        let missing = run_execute(&conn, "SELECT id FROM nowhere", &[]).unwrap_err();
        assert!(missing.contains("no such table: nowhere"), "{missing}");
        let params = run_execute(&conn, "SELECT ?", &[]).unwrap_err();
        assert!(!params.is_empty());
        // The same statements work right after their failures (nothing stuck in a statement cache).
        run_execute(&conn, "INSERT INTO p (id) VALUES (?)", &[json!("b")]).expect("insert again");
        let ok = run_execute(&conn, "SELECT id FROM p ORDER BY id", &[]).expect("select");
        assert_eq!(wire(&ok)["rows"], json!([{ "id": "a" }, { "id": "b" }]));
    }

    #[test]
    fn a_large_result_set_comes_back_whole_and_in_order() {
        let conn = memory();
        run_execute(
            &conn,
            "CREATE TABLE big (id INTEGER PRIMARY KEY, name TEXT, qty INTEGER)",
            &[],
        )
        .expect("create");
        conn.execute_batch(
            "WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 60000)
             INSERT INTO big SELECT i, 'Product ' || i, i % 97 FROM s",
        )
        .expect("fill");
        let res =
            run_execute(&conn, "SELECT id, name, qty FROM big ORDER BY id", &[]).expect("select");
        assert_eq!(res.rows.len(), 60_000);
        let rows = wire(&res)["rows"].clone();
        assert_eq!(rows[0], json!({ "id": 1, "name": "Product 1", "qty": 1 }));
        assert_eq!(
            rows[59_999],
            json!({ "id": 60000, "name": "Product 60000", "qty": 60000 % 97 })
        );
    }

    #[test]
    fn a_second_connection_reads_only_committed_data_and_waits_to_write() {
        let dir = temp_dir("two");
        let path = dir.join("two.sqlite3");
        let (a, _) = open_connection(&path).expect("open a");
        let (b, _) = open_connection(&path).expect("open b");
        run_execute(&a, "CREATE TABLE t (x INTEGER)", &[]).expect("create");
        a.execute_batch("BEGIN IMMEDIATE").expect("begin");
        run_execute(&a, "INSERT INTO t VALUES (1)", &[]).expect("insert");
        // WAL: the reader sees the last commit, not the open transaction, and is not blocked.
        let seen = run_execute(&b, "SELECT COUNT(*) AS n FROM t", &[]).expect("read during write");
        assert_eq!(wire(&seen)["rows"], json!([{ "n": 0 }]));
        a.execute_batch("COMMIT").expect("commit");
        let seen = run_execute(&b, "SELECT COUNT(*) AS n FROM t", &[]).expect("read after");
        assert_eq!(wire(&seen)["rows"], json!([{ "n": 1 }]));
        drop((a, b));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The kill test's child: commits one row at a time through `open_connection` and `run_execute`
    /// (as the app does), and prints each number only after its COMMIT returned. Does nothing
    /// unless started by `a_killed_writer_never_loses_an_acknowledged_commit`.
    #[test]
    fn kill_test_child_writer() {
        use std::io::Write;
        let Ok(path) = std::env::var(KILL_CHILD_ENV) else {
            return;
        };
        let (conn, _) = open_connection(Path::new(&path)).expect("child open");
        run_execute(
            &conn,
            "CREATE TABLE IF NOT EXISTS acked (n INTEGER PRIMARY KEY, pad TEXT NOT NULL)",
            &[],
        )
        .expect("child create");
        let start: i64 = conn
            .query_row("SELECT COALESCE(MAX(n), 0) FROM acked", [], |r| r.get(0))
            .expect("child max");
        let stdout = std::io::stdout();
        let mut out = stdout.lock();
        let pad = "x".repeat(300);
        // Until the parent kills this process.
        let mut n = start;
        loop {
            n += 1;
            conn.execute_batch("BEGIN IMMEDIATE").expect("child begin");
            run_execute(
                &conn,
                "INSERT INTO acked (n, pad) VALUES (?, ?)",
                &[json!(n), json!(pad)],
            )
            .expect("child insert");
            conn.execute_batch("COMMIT").expect("child commit");
            writeln!(out, "ACK {n}").expect("child print");
            out.flush().expect("child flush");
        }
    }

    const KILL_CHILD_ENV: &str = "DAWA_KILL_TEST_DB";

    /// Rounds of the kill test. With 12, a writer that acknowledged before COMMIT was caught in
    /// only about 2 runs of 3; with 60 (about 20 ms a round) it is caught every time (PR #174
    /// review: 10 of 10 there, and 20 of 20 here).
    const KILL_ROUNDS: i64 = 60;

    /// Review R6 test item 1: a till whose DawaTill process dies at any moment (here: killed
    /// outright at a random point, mid-transaction or mid-commit) must reopen to an intact ledger
    /// that still holds every commit it was told had succeeded. This proves the commits are atomic
    /// when the process dies; it is not a power-cut test: a killed process leaves the OS's
    /// unwritten pages in place, so it does not test that they reach the disk (fsync).
    #[test]
    fn a_killed_writer_never_loses_an_acknowledged_commit() {
        use std::io::{BufRead, BufReader};
        use std::process::{Command, Stdio};
        let _turn = PROCESS_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp_dir("kill");
        let path = dir.join("kill.sqlite3");
        std::fs::create_dir_all(&dir).expect("dir");
        let exe = std::env::current_exe().expect("test binary");
        let mut seed = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos() as u64
            | 1;
        let mut next = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let mut acked: i64 = 0;
        for round in 0..KILL_ROUNDS {
            let mut child = Command::new(&exe)
                .args([
                    "--exact",
                    "db::tests::kill_test_child_writer",
                    "--nocapture",
                    "--test-threads=1",
                ])
                .env(KILL_CHILD_ENV, &path)
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn the writer");
            let mut lines = BufReader::new(child.stdout.take().expect("stdout")).lines();
            let wanted = 5 + (next() % 150) as i64;
            let mut seen = 0;
            while seen < wanted {
                let line = lines
                    .next()
                    .expect("the writer stopped early")
                    .expect("read");
                if let Some(n) = line.strip_prefix("ACK ") {
                    acked = acked.max(n.parse().expect("number"));
                    seen += 1;
                }
            }
            // Somewhere inside the next BEGIN / INSERT / COMMIT.
            std::thread::sleep(std::time::Duration::from_micros(next() % 3_000));
            child.kill().expect("kill");
            // Every "ACK" printed before the kill was a commit that returned: it counts too.
            for line in lines.map_while(Result::ok) {
                if let Some(n) = line.strip_prefix("ACK ") {
                    acked = acked.max(n.parse().expect("number"));
                }
            }
            child.wait().expect("reap");

            let (conn, _) = open_connection(&path).expect("reopen after the kill");
            let check: String = conn
                .query_row("PRAGMA integrity_check", [], |r| r.get(0))
                .expect("integrity_check");
            assert_eq!(check, "ok", "round {round}");
            let (count, max): (i64, i64) = conn
                .query_row(
                    "SELECT COUNT(*), COALESCE(MAX(n), 0) FROM acked WHERE n <= ?",
                    [acked],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .expect("count");
            assert_eq!(
                (count, max),
                (acked, acked),
                "round {round}: a commit was lost"
            );
        }
        assert!(acked >= KILL_ROUNDS * 5);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// PERF-3 / R1-P8 bench (not a test): the POS start-up catalogue reads on a real ledger, and
    /// a point query through `prepare` vs `prepare_cached`. Make a ledger with
    /// `node scripts/generate-demo-db.mjs tmp/demo-20k.sqlite3 --products 20000 --days 2`, then
    /// `DAWA_BENCH_DB=$PWD/tmp/demo-20k.sqlite3 cargo test --release --lib bench_ -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn bench_run_execute_on_a_20k_shelf() {
        let path = std::env::var("DAWA_BENCH_DB").expect("set DAWA_BENCH_DB to a demo ledger");
        let conn = Connection::open(&path).expect("open");
        // apps/web/src/pos/catalogue.ts loadWholeCatalogue: the six reads, as Kysely writes them.
        let reads: [(&str, Vec<JsonValue>); 6] = [
            (
                r#"select "id", "brand_name", "generic_id", "strength_value", "strength_unit", "dosage_form", "reg_class", "kind" from "products" where "active" = ?"#,
                vec![json!(1)],
            ),
            (
                r#"select "id", "inn_name", "synonyms" from "generics""#,
                vec![],
            ),
            (
                r#"select "product_id", "level", "name", "base_qty", "sell_price", "splittable" from "product_units""#,
                vec![],
            ),
            (
                r#"select "code", "product_id" from "product_barcodes""#,
                vec![],
            ),
            (
                r#"select "b"."id", "b"."product_id", "b"."batch_no", "b"."expiry_date", "b"."status", "b"."cost_per_base_unit", "s"."qty_base" from "batches" as "b" left join "stock_levels" as "s" on "s"."batch_id" = "b"."id" order by "b"."id" asc"#,
                vec![],
            ),
            (
                r#"select "id", "brand_name" from "products" where "lifecycle" = ?"#,
                vec![json!("discontinued")],
            ),
        ];
        let mut times = Vec::new();
        let (mut rows, mut bytes) = (0, 0);
        for i in 0..9 {
            let t = std::time::Instant::now();
            let (mut r, mut b) = (0, 0);
            for (sql, params) in &reads {
                let res = run_execute(&conn, sql, params).expect("read");
                r += res.rows.len();
                b += serde_json::to_vec(&res).expect("json").len();
            }
            if i >= 2 {
                times.push(t.elapsed().as_secs_f64() * 1000.0);
            }
            (rows, bytes) = (r, b);
        }
        times.sort_by(|a, b| a.partial_cmp(b).expect("number"));
        println!(
            "catalogue reads + JSON: median {:.1} ms (min {:.1}, max {:.1}), {rows} rows, {bytes} bytes of JSON",
            times[times.len() / 2],
            times[0],
            times[times.len() - 1]
        );

        let ids: Vec<String> = conn
            .prepare("SELECT id FROM products LIMIT 2000")
            .expect("ids")
            .query_map([], |r| r.get(0))
            .expect("ids")
            .collect::<Result<_, _>>()
            .expect("ids");
        let point = r#"select "id", "brand_name", "reg_class" from "products" where "id" = ?"#;
        let per_call = |f: &dyn Fn(&str)| {
            let t = std::time::Instant::now();
            for _ in 0..10 {
                for id in &ids {
                    f(id);
                }
            }
            t.elapsed().as_secs_f64() * 1e6 / (10.0 * ids.len() as f64)
        };
        let prepare = per_call(&|id| {
            conn.prepare(point)
                .expect("prepare")
                .query_row([id], |r| r.get::<_, String>(0))
                .expect("row");
        });
        let cached = per_call(&|id| {
            conn.prepare_cached(point)
                .expect("prepare_cached")
                .query_row([id], |r| r.get::<_, String>(0))
                .expect("row");
        });
        let through = per_call(&|id| {
            run_execute(&conn, point, &[json!(id)]).expect("run_execute");
        });
        println!(
            "point query: prepare {prepare:.2} µs, prepare_cached {cached:.2} µs, run_execute {through:.2} µs per call"
        );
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
