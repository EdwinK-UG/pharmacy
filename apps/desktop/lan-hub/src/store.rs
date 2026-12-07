//! The hub's store (ADR-027 §1): ordered keys and JSON values in its own SQLite file, next to the
//! ledger but never in it. The app's `LanHub` reads keys directly and commits each transaction's
//! writes in one SQLite transaction (`commit`), so a power cut keeps all of it or none.

use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};

pub struct Store {
    conn: Connection,
}

/// A `list` query, as `LanHubStore.list` asks it.
#[derive(Debug, Default, Clone)]
pub struct ListQuery {
    pub prefix: String,
    pub start: Option<String>,
    pub end: Option<String>,
    pub reverse: bool,
    pub limit: Option<u32>,
}

impl Store {
    pub fn open(path: &Path) -> rusqlite::Result<Store> {
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> rusqlite::Result<Store> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> rusqlite::Result<Store> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = FULL;
             CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) WITHOUT ROWID;",
        )?;
        Ok(Store { conn })
    }

    pub fn get(&self, key: &str) -> rusqlite::Result<Option<String>> {
        self.conn
            .query_row("SELECT value FROM kv WHERE key = ?1", params![key], |r| {
                r.get(0)
            })
            .optional()
    }

    pub fn list(&self, q: &ListQuery) -> rusqlite::Result<Vec<(String, String)>> {
        // Keys are compared bytewise (SQLite's BINARY collation, as JavaScript compares the ASCII
        // keys the hub uses). The prefix is matched as a BLOB: text `length()` and `substr()` stop
        // at a NUL, so a key holding one would never match as text.
        let mut sql = String::from(
            "SELECT key, value FROM kv WHERE substr(CAST(key AS BLOB), 1, length(CAST(?1 AS BLOB))) = CAST(?1 AS BLOB)",
        );
        if q.start.is_some() {
            sql.push_str(" AND key >= ?2");
        }
        if q.end.is_some() {
            sql.push_str(" AND key < ?3");
        }
        sql.push_str(if q.reverse {
            " ORDER BY key DESC"
        } else {
            " ORDER BY key ASC"
        });
        sql.push_str(" LIMIT ?4");
        let limit = q.limit.map(i64::from).unwrap_or(-1);
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map(
            params![
                q.prefix,
                q.start.as_deref().unwrap_or(""),
                q.end.as_deref().unwrap_or(""),
                limit
            ],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )?;
        rows.collect()
    }

    /// One transaction's writes, all or nothing.
    pub fn commit(
        &mut self,
        puts: &[(String, String)],
        deletes: &[String],
    ) -> rusqlite::Result<()> {
        let tx = self.conn.transaction()?;
        for k in deletes {
            tx.execute("DELETE FROM kv WHERE key = ?1", params![k])?;
        }
        for (k, v) in puts {
            tx.execute(
                "INSERT INTO kv (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![k, v],
            )?;
        }
        tx.commit()
    }

    /// Everything, for "start the local relay afresh" (the tills push again from their ledgers).
    pub fn clear(&mut self) -> rusqlite::Result<()> {
        self.conn.execute("DELETE FROM kv", [])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(x: &str) -> String {
        x.to_string()
    }

    fn keys(st: &Store, q: &ListQuery) -> Vec<String> {
        st.list(q).unwrap().into_iter().map(|(k, _)| k).collect()
    }

    /// The key shapes `LanHub` uses (packages/sync/src/lan/hub.ts): batches `b:<epoch>:<n>`,
    /// ranges `r:<epoch>:<device>/<from>`, the meta `m`; and a NUL inside a key still matches.
    #[test]
    fn lists_the_hubs_real_key_shapes_by_prefix_and_range() {
        let mut st = Store::open_in_memory().unwrap();
        let e = "e1a2b3";
        let puts: Vec<(String, String)> = vec![
            (format!("b:{e}:000000000001"), s("1")),
            (format!("b:{e}:000000000002"), s("2")),
            (format!("b:{e}:000000000010"), s("10")),
            (format!("r:{e}:dev-1/000000000001"), s("r1")),
            (format!("r:{e}:dev-1/000000000005"), s("r5")),
            (format!("r:{e}:dev-10/000000000001"), s("other")),
            (format!("r:{e}:dev-2\u{0}000000000001"), s("nul")),
            (s("m"), s("{}")),
        ];
        st.commit(&puts, &[]).unwrap();
        // A device's ranges, and not those of a device whose id it prefixes.
        let q = ListQuery {
            prefix: format!("r:{e}:dev-1/"),
            ..Default::default()
        };
        assert_eq!(
            keys(&st, &q),
            [
                format!("r:{e}:dev-1/000000000001"),
                format!("r:{e}:dev-1/000000000005")
            ]
        );
        // Ranges below a seq (`held`): prefix plus an exclusive end, last first.
        let held = ListQuery {
            prefix: format!("r:{e}:dev-1/"),
            end: Some(format!("r:{e}:dev-1/000000000005")),
            reverse: true,
            limit: Some(1),
            ..Default::default()
        };
        assert_eq!(keys(&st, &held), [format!("r:{e}:dev-1/000000000001")]);
        // Batches after a cursor.
        let after = ListQuery {
            prefix: format!("b:{e}:"),
            start: Some(format!("b:{e}:000000000002")),
            ..Default::default()
        };
        assert_eq!(
            keys(&st, &after),
            [format!("b:{e}:000000000002"), format!("b:{e}:000000000010")]
        );
        // A prefix holding a NUL (the hub's earlier key shape) matches too.
        let nul = ListQuery {
            prefix: format!("r:{e}:dev-2\u{0}"),
            ..Default::default()
        };
        assert_eq!(keys(&st, &nul).len(), 1);
    }

    #[test]
    fn commits_all_or_nothing_and_lists_in_key_order() {
        let mut st = Store::open_in_memory().unwrap();
        st.commit(
            &[
                (s("b:1"), s("1")),
                (s("b:3"), s("3")),
                (s("b:2"), s("2")),
                (s("m"), s("{}")),
            ],
            &[],
        )
        .unwrap();
        let q = ListQuery {
            prefix: s("b:"),
            ..Default::default()
        };
        let keys: Vec<String> = st.list(&q).unwrap().into_iter().map(|(k, _)| k).collect();
        assert_eq!(keys, ["b:1", "b:2", "b:3"]);
        let rev = ListQuery {
            prefix: s("b:"),
            end: Some(s("b:3")),
            reverse: true,
            limit: Some(1),
            ..Default::default()
        };
        assert_eq!(st.list(&rev).unwrap(), vec![(s("b:2"), s("2"))]);
        let from = ListQuery {
            prefix: s("b:"),
            start: Some(s("b:2")),
            ..Default::default()
        };
        assert_eq!(st.list(&from).unwrap().len(), 2);
        st.commit(&[(s("b:2"), s("two"))], &[s("b:1")]).unwrap();
        assert_eq!(st.get("b:2").unwrap(), Some(s("two")));
        assert_eq!(st.get("b:1").unwrap(), None);
        // A prefix with LIKE wildcards is taken literally.
        st.commit(&[(s("r:%x"), s("1")), (s("r:ax"), s("2"))], &[])
            .unwrap();
        let lit = ListQuery {
            prefix: s("r:%"),
            ..Default::default()
        };
        assert_eq!(st.list(&lit).unwrap().len(), 1);
        st.clear().unwrap();
        assert_eq!(st.get("m").unwrap(), None);
    }

    #[test]
    fn survives_reopening_the_file() {
        let dir = std::env::temp_dir().join(format!("dawa-lan-store-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("hub.sqlite");
        {
            let mut st = Store::open(&path).unwrap();
            st.commit(&[(s("m"), s("{\"head\":3}"))], &[]).unwrap();
        }
        let st = Store::open(&path).unwrap();
        assert_eq!(st.get("m").unwrap(), Some(s("{\"head\":3}")));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
