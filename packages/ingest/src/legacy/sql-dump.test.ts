import { describe, expect, it } from 'vitest';
import { sha256BytesHex, type ParseWarning } from './bundle.js';
import { IncrementalSha256 } from './sha256.js';
import { readDumpHeader, readDumpTables } from './sql-dump.js';

describe('sql-dump streaming tokenizer', () => {
  it('parses phpMyAdmin header comments in Africa/Kampala (UTC+3) by default', async () => {
    const sql = new TextEncoder().encode(`-- phpMyAdmin SQL Dump
-- Generation Time: Dec 01, 2026 at 06:30 PM
-- Server version: 10.4.28-MariaDB
`);
    const header = await readDumpHeader(sql);
    expect(header.generationTimeRaw).toBe('Dec 01, 2026 at 06:30 PM');
    // 18:30 EAT (UTC+3) === 15:30 UTC
    expect(header.generationTimeIso).toBe('2026-12-01T15:30:00.000Z');
    expect(header.serverVersion).toBe('10.4.28-MariaDB');
  });

  it('reads mysqldump trailing "-- Dump completed on" footer from dumps larger than 16 KB', async () => {
    const padding = `-- ${'x'.repeat(20_000)}\n`;
    const sql = new TextEncoder().encode(
      `-- MySQL dump\n${padding}-- Dump completed on 2026-12-01 18:30:00\n`,
    );
    const header = await readDumpHeader(sql, 'Africa/Kampala');
    expect(header.generationTimeRaw).toBe('2026-12-01 18:30:00');
    expect(header.generationTimeIso).toBe('2026-12-01T15:30:00.000Z');
  });

  it('handles every escape sequence, double-quoted escapes, adjacent string concatenation, comments, _binary, 0x, NULL, and INSERT without column list', async () => {
    const sql = new TextEncoder().encode(`
-- line comment
# hash comment
/* block comment */
/*!40101 SET NAMES utf8mb4 */;

CREATE TABLE \`items\` (
  \`ID\` int NOT NULL,
  \`Name\` varchar(100),
  \`Note\` text,
  \`Bin_Col\` blob,
  PRIMARY KEY (\`ID\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO \`items\` VALUES
(1, 'Tabs 100\\'s', 'line1\\nline2\\r\\t\\\\\\"\\0\\Z', _binary 'abc'),
(2, 'Tabs ' '100''s', "dq\\nline", 0xdeadbeef),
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
    // Mixed-case column names are normalized to lowercase keys
    expect(rows[0]).toEqual({
      id: '1',
      name: "Tabs 100's",
      note: 'line1\nline2\r\t\\"\0\x1a',
      bin_col: 'abc',
    });
    expect(rows[1]).toEqual({
      id: '2',
      name: "Tabs 100's",
      note: 'dq\nline',
      bin_col: '0xdeadbeef',
    });
    expect(rows[2]).toEqual({
      id: '3',
      name: null,
      note: '-42.5',
      bin_col: "X'4142'",
    });
  });

  it('keeps back-quoted columns named like keywords (`key`, `index`) for INSERTs without a column list', async () => {
    const sql = new TextEncoder().encode(`
CREATE TABLE \`inventory\` (
  \`id\` int NOT NULL,
  \`key\` varchar(20),
  \`index\` int,
  \`name\` varchar(100),
  PRIMARY KEY (\`id\`),
  KEY \`name_idx\` (\`name\`),
  UNIQUE KEY \`key_idx\` (\`key\`)
) ENGINE=InnoDB;

INSERT INTO \`inventory\` VALUES (1,'A1',3,'Paracetamol 500mg'),(2,'B2',4,'Amoxicillin 250mg');
`);

    const rows: Record<string, string | null>[] = [];
    const warnings: ParseWarning[] = [];
    for await (const ev of readDumpTables(sql, {
      tables: new Set(['inventory']),
      onWarning: (w) => warnings.push(w),
    })) {
      rows.push(ev.row);
    }

    expect(warnings).toEqual([]);
    expect(rows).toEqual([
      { id: '1', key: 'A1', index: '3', name: 'Paracetamol 500mg' },
      { id: '2', key: 'B2', index: '4', name: 'Amoxicillin 250mg' },
    ]);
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

  it('decodes latin1 tables as Windows-1252 (é and ’), detects UTF-8-in-latin1 without mojibake, and decodes utf8mb4 as UTF-8', async () => {
    const prefix = new TextEncoder().encode(
      `CREATE TABLE \`lat\` (\`v\` varchar(40)) DEFAULT CHARSET=latin1;\nINSERT INTO \`lat\` VALUES ('Cr`,
    );
    const mid = Uint8Array.from([0xe9]); // cp1252 é
    const mid2 = new TextEncoder().encode(`me Children`);
    const apostrophe = Uint8Array.from([0x92]); // cp1252 ’
    const suffix = new TextEncoder().encode(
      `s');\nINSERT INTO \`lat\` VALUES ('UTF8-in-latin1: Crème’s');\nCREATE TABLE \`u8\` (\`v\` varchar(40)) DEFAULT CHARSET=utf8mb4;\nINSERT INTO \`u8\` VALUES ('Crème Children’s');\n`,
    );

    const combined = new Uint8Array(
      prefix.length + mid.length + mid2.length + apostrophe.length + suffix.length,
    );
    let off = 0;
    for (const part of [prefix, mid, mid2, apostrophe, suffix]) {
      combined.set(part, off);
      off += part.length;
    }

    const latRows: Array<string | null> = [];
    const u8Rows: Array<string | null> = [];
    for await (const ev of readDumpTables(combined, { tables: new Set(['lat', 'u8']) })) {
      if (ev.table === 'lat') latRows.push(ev.row.v ?? null);
      else u8Rows.push(ev.row.v ?? null);
    }
    expect(latRows).toEqual(['Créme Children’s', 'UTF8-in-latin1: Crème’s']);
    expect(u8Rows).toEqual(['Crème Children’s']);
  });

  it('recovers at the tuple level inside an extended INSERT so subsequent rows are NOT dropped', async () => {
    const sql = new TextEncoder().encode(`
CREATE TABLE \`ignored\` (\`id\` int, \`secret\` text);
INSERT INTO \`ignored\` VALUES (1, 'has ; inside; still skipped');
CREATE TABLE \`wanted\` (\`id\` int, \`name\` varchar(20));
INSERT INTO \`wanted\` (\`id\`, \`name\`) VALUES
  (1, 'ok1'),
  (2, 'bad' broken_token),
  (3, 'ok3'),
  (4, 'ok4');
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
      { id: '3', name: 'ok3' },
      { id: '4', name: 'ok4' },
    ]);
    expect(warnings.length).toBeGreaterThanOrEqual(1);
    expect(warnings[0]?.offset).toBeGreaterThan(0);
    expect(warnings[0]?.message).toContain('1 row(s) skipped');
  });

  it('IncrementalSha256 matches Web Crypto sha256BytesHex across arbitrary chunk splits', async () => {
    const payload = new TextEncoder().encode(
      'DawaTill streaming SHA-256 verification '.repeat(200),
    );
    const expected = await sha256BytesHex(payload);

    for (const chunkSize of [1, 7, 63, 64, 65, 512]) {
      const hasher = new IncrementalSha256();
      for (let off = 0; off < payload.byteLength; off += chunkSize) {
        hasher.update(payload.subarray(off, Math.min(payload.byteLength, off + chunkSize)));
      }
      expect(hasher.digestHex(), `chunkSize=${String(chunkSize)}`).toBe(expected);
    }
  });
});
