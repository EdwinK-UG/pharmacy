import { describe, expect, it } from 'vitest';
import type { ParseWarning } from './bundle.js';
import { readDumpHeader, readDumpTables } from './sql-dump.js';

describe('sql-dump streaming tokenizer', () => {
  it('parses phpMyAdmin header comments (generation time and server version)', async () => {
    const sql = new TextEncoder().encode(`-- phpMyAdmin SQL Dump
-- Generation Time: Dec 01, 2026 at 06:30 PM
-- Server version: 10.4.28-MariaDB
`);
    const header = await readDumpHeader(sql);
    expect(header.generationTimeRaw).toBe('Dec 01, 2026 at 06:30 PM');
    expect(header.generationTimeIso).toBe('2026-12-01T18:30:00.000Z');
    expect(header.serverVersion).toBe('10.4.28-MariaDB');
  });

  it('handles every escape sequence, comment style, _binary, 0x, NULL, and INSERT without column list', async () => {
    const sql = new TextEncoder().encode(`
-- line comment
# hash comment
/* block comment */
/*!40101 SET NAMES utf8mb4 */;

CREATE TABLE \`items\` (
  \`id\` int NOT NULL,
  \`name\` varchar(100),
  \`note\` text,
  \`bin_col\` blob,
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO \`items\` VALUES
(1, 'Tabs 100\\'s', 'line1\\nline2\\r\\t\\\\\\"\\0\\Z', _binary 'abc'),
(2, 'Tabs 100''s', 'has ),( and ; inside', 0xdeadbeef),
(3, NULL, -42.5, X'4142');
`);

    const rows: Record<string, string | null>[] = [];
    const warnings: ParseWarning[] = [];
    for await (const ev of readDumpTables(sql, {
      tables: new Set(['items']),
      onWarning: (w) => warnings.push(w),
    })) {
      rows.push(ev.row);
    }

    expect(warnings).toEqual([]);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({
      id: '1',
      name: "Tabs 100's",
      note: 'line1\nline2\r\t\\"\0\x1a',
      bin_col: 'abc',
    });
    expect(rows[1]).toEqual({
      id: '2',
      name: "Tabs 100's",
      note: 'has ),( and ; inside',
      bin_col: '0xdeadbeef',
    });
    expect(rows[2]).toEqual({
      id: '3',
      name: null,
      note: '-42.5',
      bin_col: "X'4142'",
    });
  });

  it('produces identical rows across every streaming chunk boundary (down to 1-byte chunks)', async () => {
    const sql = new TextEncoder().encode(`
/* start */
CREATE TABLE \`t\` (\`a\` int, \`b\` varchar(50)) DEFAULT CHARSET=utf8mb4;
-- mid comment
INSERT INTO \`t\` (\`a\`, \`b\`) VALUES (1, 'A\\'B'),(2, 'C''D;),(E'),(3, NULL);
`);

    const expected = [
      { a: '1', b: "A'B" },
      { a: '2', b: "C'D;),(E" },
      { a: '3', b: null },
    ];

    for (const chunkSize of [1, 2, 3, 5, 7, 13, 64]) {
      const rows: Record<string, string | null>[] = [];
      for await (const ev of readDumpTables(sql, {
        tables: new Set(['t']),
        chunkSize,
      })) {
        rows.push(ev.row);
      }
      expect(rows, `chunkSize=${String(chunkSize)}`).toEqual(expected);
    }
  });

  it('decodes latin1 tables as Windows-1252 (é and ’) and utf8mb4 tables as UTF-8', async () => {
    // Build raw bytes: 0xE9 = é, 0x92 = ’ in cp1252
    const prefix = new TextEncoder().encode(
      `CREATE TABLE \`lat\` (\`v\` varchar(40)) DEFAULT CHARSET=latin1;\nINSERT INTO \`lat\` VALUES ('Cr`,
    );
    const mid = Uint8Array.from([0xe9]); // é
    const mid2 = new TextEncoder().encode(`me Children`);
    const apostrophe = Uint8Array.from([0x92]); // ’
    const suffix = new TextEncoder().encode(
      `s');\nCREATE TABLE \`u8\` (\`v\` varchar(40)) DEFAULT CHARSET=utf8mb4;\nINSERT INTO \`u8\` VALUES ('Crème Children’s');\n`,
    );

    const combined = new Uint8Array(
      prefix.length + mid.length + mid2.length + apostrophe.length + suffix.length,
    );
    let off = 0;
    for (const part of [prefix, mid, mid2, apostrophe, suffix]) {
      combined.set(part, off);
      off += part.length;
    }

    const byTable: Record<string, string | null> = {};
    for await (const ev of readDumpTables(combined, { tables: new Set(['lat', 'u8']) })) {
      byTable[ev.table] = ev.row.v ?? null;
    }
    expect(byTable.lat).toBe('Créme Children’s');
    expect(byTable.u8).toBe('Crème Children’s');
  });

  it('skips non-selected tables and recovers from a malformed statement with a warning + byte offset', async () => {
    const sql = new TextEncoder().encode(`
CREATE TABLE \`ignored\` (\`id\` int, \`secret\` text);
INSERT INTO \`ignored\` VALUES (1, 'has ; inside; still skipped');
CREATE TABLE \`wanted\` (\`id\` int, \`name\` varchar(20));
INSERT INTO \`wanted\` (\`id\`, \`name\`) VALUES (1, 'ok1');
INSERT INTO \`wanted\` (\`id\`, \`name\`) VALUES (2, 'bad_missing_paren';
INSERT INTO \`wanted\` (\`id\`, \`name\`) VALUES (3, 'ok2');
`);

    const rows: Record<string, string | null>[] = [];
    const warnings: ParseWarning[] = [];
    for await (const ev of readDumpTables(sql, {
      tables: new Set(['wanted']),
      onWarning: (w) => warnings.push(w),
    })) {
      rows.push(ev.row);
    }

    expect(rows).toEqual([
      { id: '1', name: 'ok1' },
      { id: '3', name: 'ok2' },
    ]);
    expect(warnings.length).toBeGreaterThanOrEqual(1);
    expect(warnings[0]?.offset).toBeGreaterThan(0);
    expect(warnings[0]?.table).toBe('wanted');
  });
});
