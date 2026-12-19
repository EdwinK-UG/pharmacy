/** One `execute` request runs one statement: an INSERT is not followed by a rowid read (R1-P8). */
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { describe, expect, it, vi } from 'vitest';
import { runStatement } from './worker-sql.js';

describe('runStatement', () => {
  it('runs an INSERT as one statement and reports the rows it changed', async () => {
    const sqlite3 = await sqlite3InitModule();
    const db = new sqlite3.oo1.DB(':memory:', 'c');
    db.exec('CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER)');
    const exec = vi.spyOn(db, 'exec');
    const selectValue = vi.spyOn(db, 'selectValue');

    const res = runStatement(db, 'INSERT INTO t (id, n) VALUES (?, ?), (?, ?)', ['a', 1, 'b', 2]);

    expect(res).toEqual({ rows: [], numAffectedRows: 2, insertId: null });
    expect(exec).toHaveBeenCalledTimes(1);
    expect(selectValue).not.toHaveBeenCalled();
    expect(runStatement(db, 'SELECT id FROM t ORDER BY id', []).rows).toEqual([
      { id: 'a' },
      { id: 'b' },
    ]);
    db.close();
  });
});
