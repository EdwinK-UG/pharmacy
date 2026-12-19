import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ParseWarning } from './bundle.js';
import { readLayoutASqlDump } from './layout-a-sql.js';
import {
  readDumpTables,
  type SqlDumpHeader,
  type SqlDumpSource,
  type TableSchema,
} from './sql-dump.js';

/**
 * T27 (PERF-1, PERF-10): the dump reader was rewritten for speed. Its results must be byte for
 * byte what the old reader gave: every row, warning (code, message, offset, table), schema, header
 * and footer, for every way the file can arrive (a Uint8Array, a Blob, a stream) and every chunk
 * size from 1 byte up. The digests below were recorded from the old reader (aab7760) on these
 * seeded synthetic dumps, before the rewrite. Synthetic data only.
 */

// ---- a seeded generator of synthetic dumps, quirks and damage included ----------------------

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Part = string | Uint8Array;

function bytesOf(parts: readonly Part[]): Uint8Array {
  const enc = new TextEncoder();
  const arrs = parts.map((p) => (typeof p === 'string' ? enc.encode(p) : p));
  const out = new Uint8Array(arrs.reduce((a, b) => a + b.byteLength, 0));
  let off = 0;
  for (const a of arrs) {
    out.set(a, off);
    off += a.byteLength;
  }
  return out;
}

const BOM = Uint8Array.from([0xef, 0xbb, 0xbf]);

const WORDS = ['Zentamol', 'Aurexil', 'Nuvacort', 'Karozen', 'Bexatril', 'Veltrox', 'Soladerm'];

function makeDump(seed: number, statements: number): Uint8Array {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const chance = (p: number) => r() < p;
  const parts: Part[] = [];
  const ws = () => pick([' ', '', '\n', '  ', '\t', '\r\n', ' /* c */ ', '\n-- note\n', '\n# h\n']);

  const str = (): Part[] => {
    const out: Part[] = ["'"];
    const n = Math.floor(r() * 6);
    for (let i = 0; i < n; i++) {
      out.push(
        pick<Part>([
          pick(WORDS),
          ' ',
          "\\'",
          "''",
          '\\\\',
          '\\n',
          '\\r',
          '\\t',
          '\\0',
          '\\b',
          '\\Z',
          '\\"',
          '\\%',
          '\\x',
          ';',
          '),(',
          '(',
          ')',
          ',',
          '`',
          '"',
          '-- ',
          '/*',
          '#',
          'é',
          '’',
          Uint8Array.from([0xe9]),
          Uint8Array.from([0x92]),
          Uint8Array.from([0xc3, 0xa9]),
          '500mg',
        ]),
      );
    }
    out.push("'");
    return out;
  };

  const value = (): Part[] => {
    const k = Math.floor(r() * 16);
    switch (k) {
      case 0:
        return [String(Math.floor(r() * 100000))];
      case 1:
        return [`-${String(Math.floor(r() * 99))}.${String(Math.floor(r() * 99))}`];
      case 2:
        return [pick(['NULL', 'null', 'Null'])];
      case 3:
        return [...str(), ws(), ...str()];
      case 4:
        return ['"', pick(WORDS), pick(['\\n', '""', "'", '\\"', ' ']), '"'];
      case 5:
        return [pick(['_binary ', '_latin1 ', '_utf8mb4 ', '_utf8 ']), ...str()];
      case 6:
        return [pick(["X'4142'", "x'00ff'", "b'0101'", "B'1'", '0xDEADbeef'])];
      case 7:
        return [pick(['TRUE', 'FALSE', 'DEFAULT', '1e5', '+3'])];
      case 8:
        return ['_nointro'];
      default:
        return str();
    }
  };

  const tuple = (cols: number): Part[] => {
    const n = chance(0.1) ? cols + pick([-1, 1]) : cols;
    const out: Part[] = ['('];
    for (let i = 0; i < n; i++) {
      if (i > 0) out.push(ws(), ',', ws());
      out.push(...value());
      if (chance(0.02)) out.push(' broken_token');
    }
    out.push(ws(), ')');
    return out;
  };

  const tables = [
    { name: 't1', cols: 3, charset: 'latin1' },
    { name: 't2', cols: 2, charset: 'utf8mb4' },
    { name: 't3', cols: 4, charset: null },
    { name: 'skipme', cols: 2, charset: 'utf8' },
  ] as const;
  const created = new Set<string>();

  parts.push('-- Generation Time: Oct 15, 2026 at 04:30 PM\n-- Server version: 10.4.21-MariaDB\n');
  for (let s = 0; s < statements; s++) {
    const k = Math.floor(r() * 20);
    if (k === 0) {
      parts.push(
        pick([
          '-- a comment\n',
          '# hash\n',
          '/* block */\n',
          '/*!40101 SET NAMES utf8mb4 */;\n',
          '--\n',
        ]),
      );
    } else if (k === 1) {
      parts.push(
        pick([
          "SET @x = 'a;b';\n",
          'LOCK TABLES `t1` WRITE;\n',
          'UNLOCK TABLES;\n',
          'DROP TABLE IF EXISTS `t2`;\n',
          'USE `db`;\n',
          ';\n',
          '---x;\n',
          '@@weird;\n',
          "CREATE VIEW v AS SELECT 'a;' FROM t1;\n",
          'CREATE PROCEDURE p() BEGIN SELECT 1; END;\n',
        ]),
      );
    } else if (k <= 4) {
      const t = pick(tables);
      created.add(t.name);
      const head = pick([
        `CREATE TABLE \`${t.name}\``,
        `CREATE TABLE IF NOT EXISTS \`${t.name}\``,
        `CREATE TEMPORARY TABLE ${t.name}`,
        `CREATE TABLE \`db\`.\`${t.name}\``,
      ]);
      const cols: string[] = [];
      for (let i = 0; i < t.cols; i++) {
        cols.push(
          `  \`C${String(i)}${i === 1 && chance(0.3) ? '``x' : ''}\` ${pick([
            'int(11) NOT NULL',
            "varchar(50) DEFAULT 'a,(b)'",
            'decimal(10,2) DEFAULT NULL',
            'text',
            "enum('x','y')",
          ])}`,
        );
      }
      if (chance(0.5)) cols.push('  PRIMARY KEY (`C0`)');
      if (chance(0.3)) cols.push('  KEY `k1` (`C1`,`C0`)');
      if (chance(0.2)) cols.push('  CONSTRAINT `fk` FOREIGN KEY (`C0`) REFERENCES `x` (`id`)');
      parts.push(
        `${head} (\n${cols.join(',\n')}\n) ENGINE=InnoDB${
          t.charset ? ` DEFAULT CHARSET=${t.charset}` : ''
        }${chance(0.3) ? " COMMENT='a;b'" : ''};\n`,
      );
    } else {
      const t = pick(tables);
      const verb = pick([
        'INSERT INTO',
        'INSERT IGNORE INTO',
        'INSERT LOW_PRIORITY IGNORE INTO',
        'REPLACE INTO',
        'INSERT',
        'INSERT INTO `db`.',
      ]);
      parts.push(verb, ' ', `\`${t.name}\``, ws());
      let cols: number = created.has(t.name) ? t.cols : t.cols;
      if (chance(0.3) || !created.has(t.name)) {
        if (chance(0.6)) {
          const list: string[] = [];
          for (let i = 0; i < t.cols; i++) list.push(`\`C${String(i)}\``);
          if (chance(0.05)) list.push("'bad'");
          parts.push('(', list.join(', '), ')', ws());
          cols = t.cols;
        }
      }
      parts.push(pick(['VALUES', 'VALUES', 'VALUES', 'value', 'VALUE', 'SELECT']), ws());
      const n = 1 + Math.floor(r() * 6);
      for (let i = 0; i < n; i++) {
        if (i > 0) parts.push(chance(0.03) ? ' garbage ' : '', ',', ws());
        if (chance(0.03)) parts.push(pick(['1, 2', 'oops']));
        else parts.push(...tuple(cols));
      }
      if (chance(0.05)) parts.push(' ON DUPLICATE KEY UPDATE `C0`=VALUES(`C0`)');
      parts.push(';\n');
    }
  }
  parts.push('-- Dump completed on 2026-12-02 18:15:30\n');
  return bytesOf(parts);
}

/** A small Layout A dump with the old system's quirks, for the bundle check. */
/**
 * A synthetic Layout A dump. `stamp` says where the dump time is written: phpMyAdmin puts it in
 * the header, mysqldump only in the footer ("-- Dump completed on …").
 */
function makeLayoutA(
  seed: number,
  products: number,
  sales: number,
  stamp: 'both' | 'header' | 'footer' = 'both',
): Uint8Array {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const parts: Part[] = [
    stamp === 'footer'
      ? '-- MySQL dump 10.13\n\n'
      : '-- phpMyAdmin SQL Dump\n-- Generation Time: Dec 01, 2026 at 06:00 PM\n\n',
    'CREATE TABLE `medicine_list` (`sno` int, `trade_name` varchar(80), `generic_name` varchar(80), `type` varchar(20), `sell_price` varchar(10), `wsell` int, `bin` varchar(10)) DEFAULT CHARSET=latin1;\n',
    'CREATE TABLE `inventory` (`pid` int, `sno` int, `batch` varchar(20), `cost_price` double, `quantity` varchar(10), `expiry_date` varchar(20)) DEFAULT CHARSET=latin1;\n',
    'CREATE TABLE `supplier` (`id` int, `name` varchar(50), `phone` varchar(20)) DEFAULT CHARSET=latin1;\n',
    'CREATE TABLE `types` (`id` int, `name` varchar(20)) DEFAULT CHARSET=latin1;\n',
    'CREATE TABLE `sales_list` (`id` int, `sno` varchar(10), `quantity` varchar(10), `datetime` datetime) DEFAULT CHARSET=latin1;\n',
    'CREATE TABLE `wsa_credit_details` (`id` int, `customer` varchar(50), `amount` varchar(20), `datetime` datetime) DEFAULT CHARSET=latin1;\n',
    "INSERT INTO `types` VALUES (1,'Tablets'),(2,'Syrup'),(3,'Cream');\n",
    "INSERT INTO `supplier` VALUES (1,'Synthetic Medical Supplies Ltd','0700000001'),(2,'Synthetic Pharma Ltd',NULL);\n",
  ];
  const prices = ['1000', '2500', '', '0', 'N/A', '3,500', '1200.50'];
  parts.push('INSERT INTO `medicine_list` VALUES ');
  for (let i = 1; i <= products; i++) {
    if (i > 1) parts.push(',\n');
    parts.push(
      `(${String(1000 + i)},'${pick(WORDS)} ${String(i)}${pick(["''s", "\\'s", ' 500mg', ''])}',`,
    );
    const generic = Math.floor(r() * 3);
    if (generic === 0) parts.push("'Paracetamol'");
    else if (generic === 1) parts.push("'Cr", Uint8Array.from([0xe9]), "me'");
    else parts.push('NULL');
    parts.push(
      `,'${pick(['Tablets', 'Syrup', 'Cream'])}','${pick(prices)}',${String(Math.floor(r() * 3000))},'A${String(i % 9)}')`,
    );
  }
  parts.push(';\n');
  const qtys = ['10', '0', '-3', '12 tabs', '1O', '', '2.5', '1,200', 'NULL'];
  const exps = ['2027-06-30', '30/06/2027', '06/27', '2027-02-30', '0000-00-00', '', '2026-13-01'];
  parts.push('INSERT INTO `inventory` VALUES ');
  for (let i = 1; i <= products; i++) {
    if (i > 1) parts.push(',');
    const q = pick(qtys);
    parts.push(
      `(${String(i)},${String(1000 + 1 + Math.floor(r() * (products + 2)))},'B-${String(i)}',${String(
        Math.floor(r() * 5000) / 10,
      )},${q === 'NULL' ? 'NULL' : `'${q}'`},'${pick(exps)}')`,
    );
  }
  parts.push(';\n');
  for (let b = 0; b < sales; b += 100) {
    parts.push('INSERT INTO `sales_list` VALUES ');
    for (let i = b; i < Math.min(sales, b + 100); i++) {
      if (i > b) parts.push(',');
      const day = 1 + Math.floor(r() * 28);
      const month = 1 + Math.floor(r() * 12);
      const year = pick(['2025', '2026']);
      parts.push(
        `(${String(i)},'${String(1001 + Math.floor(r() * products))}','${pick(['1', '2', '3', '0', 'x'])}','${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')} ${String(Math.floor(r() * 24)).padStart(2, '0')}:${String(Math.floor(r() * 60)).padStart(2, '0')}:00')`,
      );
    }
    parts.push(';\n');
  }
  parts.push(
    "INSERT INTO `wsa_credit_details` VALUES (1,'Synthetic Clinic','150000','2026-11-20 10:00:00'),(2,'Another Clinic','abc','2026-11-21 10:00:00'),(3,'Synthetic Clinic','50,000','2025-01-01 10:00:00');\n",
  );
  if (stamp !== 'header') parts.push('-- Dump completed on 2026-12-01 18:00:00\n');
  return bytesOf(parts);
}

// ---- what a read gives, as one digest ---------------------------------------------------------

const ALL = new Set(['t1', 't2', 't3', 'medicine_list', 'inventory', 'sales_list']);

type Source = 'bytes' | 'blob' | 'stream';

function asSource(bytes: Uint8Array, kind: Source, streamChunk: number): SqlDumpSource {
  if (kind === 'bytes') return bytes;
  if (kind === 'blob') return new Blob([bytes.slice().buffer]);
  let off = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (off >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(bytes.byteLength, off + streamChunk);
      controller.enqueue(bytes.slice(off, end));
      off = end;
    },
  });
}

async function readDigest(
  bytes: Uint8Array,
  kind: Source,
  chunkSize: number | undefined,
): Promise<string> {
  const rows: unknown[] = [];
  const warnings: ParseWarning[] = [];
  const schemas: TableSchema[] = [];
  let header: SqlDumpHeader | null = null;
  let footer: SqlDumpHeader | null = null;
  const seen = createHash('sha256');
  let lastProgress: [number, number | null] | null = null;
  for await (const ev of readDumpTables(asSource(bytes, kind, chunkSize ?? 4096), {
    tables: ALL,
    ...(chunkSize !== undefined ? { chunkSize } : {}),
    onWarning: (w) => warnings.push(w),
    onSchema: (s) => schemas.push(s),
    onHeader: (h) => {
      header = h;
    },
    onFooter: (f) => {
      footer = f;
    },
    onChunk: (c) => seen.update(c),
    onProgress: (read, total) => {
      lastProgress = [read, total];
    },
  })) {
    rows.push([ev.table, ev.row]);
  }
  const everything = JSON.stringify({
    rows,
    warnings,
    schemas,
    header,
    footer,
    bytesSeen: seen.digest('hex'),
    lastRead: (lastProgress as [number, number | null] | null)?.[0] ?? null,
  });
  return createHash('sha256').update(everything).digest('hex').slice(0, 24);
}

const DUMPS: Array<{ name: string; bytes: () => Uint8Array }> = [
  { name: 'seed-1', bytes: () => makeDump(1, 60) },
  { name: 'seed-2', bytes: () => makeDump(2, 120) },
  { name: 'seed-3', bytes: () => makeDump(3, 90) },
  { name: 'seed-4-large', bytes: () => makeDump(4, 600) },
  { name: 'seed-5-truncated', bytes: () => makeDump(5, 80).slice(0, -57) },
  {
    name: 'seed-6-cut-in-string',
    bytes: () => bytesOf([makeDump(6, 40), "INSERT INTO `t2` VALUES (1, 'never ends"]),
  },
  { name: 'layout-a', bytes: () => makeLayoutA(7, 120, 900) },
  // A value that is only a UTF-8 byte order mark is not a value (PR #193 review): the old reader
  // warned and dropped the row. A BOM before a digit or inside a string reads as it always did.
  {
    name: 'bom-only-value',
    bytes: () =>
      bytesOf([
        'CREATE TABLE `t1` (`a` int, `b` varchar(9));\nINSERT INTO `t1` VALUES (1,',
        BOM,
        '),(2,3),(4,',
        BOM,
        "5),(6,'",
        BOM,
        "x'),(7,",
        BOM,
        ' ),(8,9);\n',
      ]),
  },
];

/**
 * Recorded from the old reader (aab7760), before the rewrite. The Layout A digests, the BOM case
 * and the dump-time cases were recorded again from the old reader at 3710779 (PR #193 review), after
 * the supplier was renamed to an obviously made-up one.
 */
const EXPECTED: Record<string, string> = {
  'seed-1': '832ccc7c24ffca50674e07ab',
  'seed-2': '3c1b8ffda4490d018b3bdf5d',
  'seed-3': '0aebbc6aa620b9a2667dc834',
  'seed-4-large': '5254a0503cb194455948c287',
  'seed-5-truncated': '684f401bfb2497107ae7037e',
  'seed-6-cut-in-string': 'f0d0175fe12e2cae11e7d087',
  'layout-a': '9bee717847369faf7a75595d',
  'layout-a-bundle': 'b4a9196967dc7023ad65a317',
  'bom-only-value': 'bc85bfa4e70dc1d764140eb5',
  'layout-a-footer-only': '273bd8825d3d3c00c853306d',
  'layout-a-header-only': '152498d6ddc5cb88da9a243a',
  'layout-a-header-early-sales': '2f78ce68d4e75c82205578b9',
};

describe('the dump reader gives exactly what the old reader gave (T27)', () => {
  for (const d of DUMPS) {
    it(`${d.name}: every source kind and chunk size`, async () => {
      const bytes = d.bytes();
      const digests = new Set<string>();
      for (const kind of ['bytes', 'blob', 'stream'] as const) {
        for (const chunk of [undefined, 1, 2, 3, 5, 7, 13, 64, 4096]) {
          if (chunk === 1 && bytes.byteLength > 60_000 && kind !== 'bytes') continue;
          digests.add(await readDigest(bytes, kind, chunk));
        }
      }
      expect([...digests]).toHaveLength(1);
      const [digest] = [...digests];
      expect(digest).toBe(EXPECTED[d.name]);
    }, 120_000);
  }

  it('a Layout A bundle is the same as before', async () => {
    const bytes = makeLayoutA(8, 300, 5000);
    const bundles = new Set<string>();
    for (const source of [bytes, new Blob([bytes.slice().buffer])]) {
      for (const chunkSize of [undefined, 7, 64]) {
        const b = await readLayoutASqlDump(source, {
          fileName: 'synthetic.sql',
          ...(chunkSize !== undefined ? { chunkSize } : {}),
        });
        bundles.add(createHash('sha256').update(JSON.stringify(b)).digest('hex').slice(0, 24));
      }
    }
    expect([...bundles]).toHaveLength(1);
    const [digest] = [...bundles];
    expect(digest).toBe(EXPECTED['layout-a-bundle']);
  }, 120_000);

  // PR #193 review (MUST): a one-pass stream hands rows over in batches, so the dump time in the
  // footer, or even in the header, can be seen while sales are still to come. The bundle must not
  // depend on that. More than 1,000 sales rows, credits last, read at small and large pulls.
  // `header-early-sales`: few products, so sales start inside the first 16 KB. There the old
  // reader's small-pull streams counted fewer sales than its Uint8Array read; the new reader gives
  // the Uint8Array answer for every source (recorded from the old reader's Uint8Array read).
  for (const [name, stamp, products] of [
    ['footer-only', 'footer', 300],
    ['header-only', 'header', 300],
    ['header-early-sales', 'header', 5],
  ] as const) {
    it(`a Layout A bundle (${name}) is the same however it arrives`, async () => {
      const bytes = makeLayoutA(9, products, 5000, stamp);
      const bundles = new Map<string, string>();
      const sources: Array<[string, () => Uint8Array | Blob | ReadableStream<Uint8Array>]> = [
        ['bytes', () => bytes],
        ['blob', () => new Blob([bytes.slice().buffer])],
        ...[7, 1024, 65_536].map(
          (pull) =>
            [`stream ${String(pull)}`, () => asSource(bytes, 'stream', pull)] as [
              string,
              () => ReadableStream<Uint8Array>,
            ],
        ),
      ];
      for (const [name, source] of sources) {
        const b = await readLayoutASqlDump(source(), { fileName: 'synthetic.sql' });
        bundles.set(
          name,
          createHash('sha256').update(JSON.stringify(b)).digest('hex').slice(0, 24),
        );
      }
      expect(Object.fromEntries(bundles)).toEqual(
        Object.fromEntries([...bundles.keys()].map((k) => [k, EXPECTED[`layout-a-${name}`]])),
      );
    }, 120_000);
  }
});
