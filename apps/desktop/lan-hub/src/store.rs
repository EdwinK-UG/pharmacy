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
        let (low, high) = key_range(q);
        let sql = list_sql(high.is_some(), q.reverse);
        let limit = q.limit.map(i64::from).unwrap_or(-1);
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(
            params![q.prefix, low, high.unwrap_or_default(), limit],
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

/// The keys a `list` query can return, as ONE range `[low, high)`: the prefix as a range
/// (`prefix <= key < successor`) narrowed by `start` and `end`. SQLite then walks the primary key
/// over that range instead of reading the whole table (a prefix-only list of one device's ranges
/// went through every key), and with a single range it never has to choose between bounds.
///
/// Keys compare bytewise (SQLite's BINARY collation, Rust's `str` order, and JavaScript's order
/// for the ASCII keys the hub uses). The prefix range holds every key that starts with the
/// prefix: UTF-8 keeps code-point order bytewise, and no character's encoding is a prefix of
/// another's.
fn key_range(q: &ListQuery) -> (String, Option<String>) {
    let mut low = q.prefix.clone();
    if let Some(start) = &q.start {
        if *start > low {
            low = start.clone();
        }
    }
    let mut high = prefix_successor(&q.prefix);
    if let Some(end) = &q.end {
        if high.as_ref().is_none_or(|h| end < h) {
            high = Some(end.clone());
        }
    }
    (low, high)
}

/// The SQL for one `list` query: the key range (indexed), then the exact prefix test as the
/// filter. The prefix is matched as a BLOB: text `length()` and `substr()` stop at a NUL, so a key
/// holding one would never match as text.
fn list_sql(bounded: bool, reverse: bool) -> String {
    let mut sql = String::from("SELECT key, value FROM kv WHERE key >= ?2");
    if bounded {
        sql.push_str(" AND key < ?3");
    }
    sql.push_str(" AND substr(CAST(key AS BLOB), 1, length(CAST(?1 AS BLOB))) = CAST(?1 AS BLOB)");
    sql.push_str(if reverse {
        " ORDER BY key DESC"
    } else {
        " ORDER BY key ASC"
    });
    sql.push_str(" LIMIT ?4");
    sql
}

/// The smallest text greater than every text that starts with `prefix`: the prefix with its last
/// character replaced by the next one (a surrogate is skipped; a last character with no next one
/// is dropped and the one before it moves on). None when there is no such text (an empty prefix,
/// or one made only of the highest character).
fn prefix_successor(prefix: &str) -> Option<String> {
    let mut chars: Vec<char> = prefix.chars().collect();
    while let Some(last) = chars.pop() {
        let mut next = last as u32 + 1;
        if next == 0xD800 {
            next = 0xE000;
        }
        if let Some(c) = char::from_u32(next) {
            chars.push(c);
            return Some(chars.into_iter().collect());
        }
    }
    None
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

    /// How SQLite runs a query: the detail column of EXPLAIN QUERY PLAN, one line per step.
    fn plan(st: &Store, q: &ListQuery) -> String {
        let (low, high) = key_range(q);
        let sql = format!("EXPLAIN QUERY PLAN {}", list_sql(high.is_some(), q.reverse));
        let mut stmt = st.conn.prepare(&sql).unwrap();
        let rows = stmt
            .query_map(
                params![
                    q.prefix,
                    low,
                    high.unwrap_or_default(),
                    q.limit.unwrap_or(0)
                ],
                |r| r.get::<_, String>(3),
            )
            .unwrap();
        rows.map(|r| r.unwrap()).collect::<Vec<_>>().join(" | ")
    }

    /// R6-S5: every list the hub asks for walks the primary key over a range, never the whole
    /// table (a prefix-only list used to read every key), and needs no sort.
    #[test]
    fn every_list_shape_uses_the_primary_key_range() {
        let mut st = Store::open_in_memory().unwrap();
        let puts: Vec<(String, String)> = (0..200)
            .map(|n| (format!("b:e1:{n:012}"), s("v")))
            .chain((0..50).map(|n| (format!("r:e1:dev-{}/{n:012}", n % 5), s("v"))))
            .collect();
        st.commit(&puts, &[]).unwrap();
        let shapes = [
            // dropPastBound, servesErased, epoch rollover: prefix only.
            ListQuery {
                prefix: s("r:e1:dev-1/"),
                ..Default::default()
            },
            // The pull path: prefix and a start, a page at a time.
            ListQuery {
                prefix: s("b:e1:"),
                start: Some(s("b:e1:000000000100")),
                limit: Some(50),
                ..Default::default()
            },
            // `held`: prefix and an end, last first.
            ListQuery {
                prefix: s("r:e1:dev-1/"),
                end: Some(s("r:e1:dev-1/000000000030")),
                reverse: true,
                limit: Some(1),
                ..Default::default()
            },
        ];
        for q in &shapes {
            let p = plan(&st, q);
            assert!(
                p.contains("SEARCH kv USING PRIMARY KEY (key>? AND key<?)"),
                "{q:?}: {p}"
            );
            assert!(!p.contains("SCAN"), "{q:?}: {p}");
            assert!(!p.contains("TEMP B-TREE"), "{q:?}: {p}");
        }
    }

    #[test]
    fn the_prefix_range_holds_exactly_the_keys_that_start_with_the_prefix() {
        assert_eq!(prefix_successor("r:e1:dev-1/"), Some(s("r:e1:dev-10")));
        assert_eq!(prefix_successor("a\u{0}"), Some(s("a\u{1}")));
        assert_eq!(prefix_successor("a\u{D7FF}"), Some(s("a\u{E000}")));
        assert_eq!(prefix_successor("a\u{10FFFF}"), Some(s("b")));
        assert_eq!(prefix_successor("\u{10FFFF}\u{10FFFF}"), None);
        assert_eq!(prefix_successor(""), None);
        // Keys on both sides of the range's ends, the ends themselves, and characters of every
        // UTF-8 length.
        let mut st = Store::open_in_memory().unwrap();
        let all = [
            "r:e1:dev-1",
            "r:e1:dev-1/",
            "r:e1:dev-1/x",
            "r:e1:dev-1/\u{10FFFF}",
            "r:e1:dev-10",
            "r:e1:dev-1.",
            "r:e1:dev-1/\u{0}",
            "r:e1:dev-1/é",
            "r:e1:dev-1/€",
            "r:e1:dev-1/😀",
            "r:é",
            "r:é/x",
            "r:ê",
            "r:\u{10FFFF}",
            "r:\u{10FFFF}x",
            "s:",
        ];
        let puts: Vec<(String, String)> = all.iter().map(|k| (s(k), s("v"))).collect();
        st.commit(&puts, &[]).unwrap();
        for prefix in ["r:e1:dev-1/", "r:é", "r:\u{10FFFF}", "r:", ""] {
            let mut want: Vec<String> = all
                .iter()
                .filter(|k| k.starts_with(prefix))
                .map(|k| s(k))
                .collect();
            want.sort();
            let q = ListQuery {
                prefix: s(prefix),
                ..Default::default()
            };
            assert_eq!(keys(&st, &q), want, "prefix {prefix:?}");
            let rev = ListQuery { reverse: true, ..q };
            want.reverse();
            assert_eq!(keys(&st, &rev), want, "prefix {prefix:?}, reversed");
        }
        // A start below the prefix and an end past its range change nothing; inside, they cut.
        let q = ListQuery {
            prefix: s("r:e1:dev-1/"),
            start: Some(s("a")),
            end: Some(s("z")),
            ..Default::default()
        };
        assert_eq!(keys(&st, &q).len(), 7);
        let cut = ListQuery {
            prefix: s("r:e1:dev-1/"),
            start: Some(s("r:e1:dev-1/x")),
            end: Some(s("r:e1:dev-1/\u{10FFFF}")),
            ..Default::default()
        };
        assert_eq!(
            keys(&st, &cut),
            [
                s("r:e1:dev-1/x"),
                s("r:e1:dev-1/é"),
                s("r:e1:dev-1/€"),
                s("r:e1:dev-1/😀")
            ]
        );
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
