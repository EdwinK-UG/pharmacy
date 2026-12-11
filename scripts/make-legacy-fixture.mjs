#!/usr/bin/env node
/**
 * Synthetic fixture generator for "Move in from another system" (section 9).
 *
 * Generates 100% INVENTED pharmacy data reproducing the structure and quirks of
 * Legacy Layout A (both MySQL dump `.sql` and Excel inventory export `.xlsx`).
 * Never uses any real pharmacy, product brand, supplier, customer, or person name.
 *
 * Usage:
 *   node scripts/make-legacy-fixture.mjs                 # writes small fixtures into packages/ingest/test-fixtures/legacy/
 *   node scripts/make-legacy-fixture.mjs --large <path>  # writes a real-size (~25 MB) synthetic dump for benchmarking
 *     [--products N] [--inventory N] [--sales N]         # other sizes (e.g. 5000 / 20000 / 1000000: ~100 MB)
 *   node scripts/make-legacy-fixture.mjs --xlsx <path> [--inventory N]  # a Layout A Excel export of N rows
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const FIXTURES_DIR = resolve(REPO_ROOT, 'packages/ingest/test-fixtures/legacy');
const requireFromIngest = createRequire(resolve(REPO_ROOT, 'packages/ingest/package.json'));
const XLSX = requireFromIngest('xlsx');

// Deterministic PRNG (Mulberry32)
function makeRng(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const INVENTED_PREFIXES = [
  'Zenta',
  'Aurex',
  'Nuva',
  'Karo',
  'Bexa',
  'Veltro',
  'Sola',
  'Dravi',
  'Lumi',
  'Orbi',
  'Tera',
  'Cora',
  'Prax',
  'Miro',
  'Feno',
  'Qura',
  'Valo',
  'Xylo',
  'Nexo',
  'Brava',
];

const INVENTED_SUFFIXES = [
  'mol',
  'cil',
  'cort',
  'zen',
  'tril',
  'rox',
  'derm',
  'fen',
  'stat',
  'mycin',
  'pril',
  'sartan',
  'prazole',
  'cline',
  'zine',
  'tine',
  'virex',
  'guard',
  'care',
  'plus',
];

const INVENTED_GENERICS = [
  'Paracetamol',
  'Amoxicillin',
  'Ibuprofen',
  'Metronidazole',
  'Ciprofloxacin',
  'Omeprazole',
  'Azithromycin',
  'Doxycycline',
  'Cetirizine',
  'Loratadine',
  'Diclofenac',
  'Salbutamol',
  'Fluconazole',
  'Hydrocortisone',
  'Clotrimazole',
  'Zentaprine',
  'Aurexolol',
  'Novacaine',
];

const LEGACY_TYPES = [
  'Tablets ',
  'Capsules ',
  'Injectablesable',
  'Medical Suppllies',
  'Sundries Items',
  'Sundries',
  'Syrup/Suspension',
  'Syrups ',
  'Creams and Ointments',
  'Creams ',
  'Surgical',
  'Surgicals ',
  'Others',
  'Generals',
  'Specials',
  'Bottles',
  'Cosmetics',
  'Medical Supplies',
  'Drops',
  'Injectables',
];

const PACK_HINTS = [
  '500mg Tabs X30',
  "250mg Caps 100's",
  '50g Cream',
  '100ml Syrup',
  '10ml Drops',
  '500mg Tabs X100',
  '200ml Lotion',
  '1g Vial',
  '400mg Tabs',
  'Pack',
];

const SHELVES = ['A1', 'A2', 'B1', 'B3', 'C2', 'FRIDGE-1', '', '', ''];

const SUPPLIERS = [
  [
    'Savannah Pharma Distributors Ltd',
    'Plot 10 Industrial Rd, Kampala',
    'SYN-PHONE-001',
    'Grace N.',
  ],
  ['Nile Valley Medical Supplies', 'Plot 24 River Ave, Jinja', 'SYN-PHONE-002', 'Peter K.'],
  ['Highland Healthcare Wholesale', 'Plot 5 Hill St, Mbarara', 'SYN-PHONE-003', 'Sarah M.'],
  ['Victoria Crest Imports', 'Plot 88 Lake View, Entebbe', 'SYN-PHONE-004', 'David O.'],
  ['East Horizon Diagnostics', 'Plot 14 Market Ln, Mbale', 'SYN-PHONE-005', 'Esther A.'],
  ['Equatorial Meds Supply Co', 'Plot 33 Central Way, Gulu', 'SYN-PHONE-006', 'Samuel B.'],
  ['Rwenzori Surgical & Sundries', 'Plot 7 Peak Rd, Fort Portal', 'SYN-PHONE-007', 'Ruth T.'],
  ['Crestline Generics Uganda', 'Plot 19 West St, Kampala', 'SYN-PHONE-008', 'John W.'],
  ['Sunrise Wellness Distributors', 'Plot 41 East Rd, Mukono', 'SYN-PHONE-009', 'Mary L.'],
  ['Kigezi Health Logistics', 'Plot 2 South Ave, Kabale', 'SYN-PHONE-010', 'Paul R.'],
];

const QUIRKY_EXPIRIES = [
  '2027-06-30',
  '2027-08',
  '2028-2', // leap year -> 2028-02-29
  '2027-3-15',
  '2027-09-5',
  '2027-4',
  '2027', // year alone -> invalid
  '2027-05--15', // repairable
  '2027--07-20', // repairable
  '2027=11-10', // repairable
  '2027/12/25',
  '2027-10-12exp', // trailing letter suffix -> repairable
  '', // blank
  '2025-01-15', // already expired relative to 2026-12-01
];

function sqlEscSingle(str) {
  return str.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function sqlEscDoubleQuote(str) {
  return str.replace(/\\/g, '\\\\').replace(/'/g, "''");
}

function encodeWin1252(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code === 0x2019) {
      // right single quotation mark ’ in Windows-1252
      bytes.push(0x92);
    } else if (code === 0x00e9) {
      // é in Windows-1252 / latin1
      bytes.push(0xe9);
    } else if (code <= 0xff) {
      bytes.push(code);
    } else {
      bytes.push(0x3f); // '?'
    }
  }
  return Uint8Array.from(bytes);
}

/**
 * Builds synthetic dataset (products, inventory rows, suppliers, sales, wholesale credit).
 */
function buildSyntheticDataset({ productCount, inventoryCount, salesCount, seed }) {
  const rng = makeRng(seed);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];

  const products = [];
  for (let i = 1; i <= productCount; i++) {
    const sno = String(1000 + i);
    const baseName = `${INVENTED_PREFIXES[(i - 1) % INVENTED_PREFIXES.length]}${INVENTED_SUFFIXES[Math.floor((i - 1) / INVENTED_PREFIXES.length) % INVENTED_SUFFIXES.length]}`;
    const hint = PACK_HINTS[i % PACK_HINTS.length];
    let tradeName = `${baseName} ${String(i)} ${hint}`;

    // Inject special characters, cp1252 bytes (é, ’), and SQL delimiters `),(` and `;` on fixed rows
    if (i === 1) tradeName = "Zentamol 500mg Tabs 100's";
    else if (i === 2)
      tradeName = 'Aurexil Cr\u00e9me 50g'; // é (0xE9 in cp1252)
    else if (i === 3)
      tradeName = 'Nuvacort Children\u2019s Syrup 100ml'; // ’ (0x92 in cp1252)
    else if (i === 4)
      tradeName = 'Karozen (A),(B); Special Tabs X30'; // contains ),( and ;
    else if (i === 5) tradeName = 'Bexatril 100ml Drops';
    // Duplicates: same name & same price (i=10 & i=11), same name & different price (i=12 & i=13)
    else if (i === 10 || i === 11) tradeName = 'Veltrox 500mg Tabs X30';
    else if (i === 12 || i === 13) tradeName = 'Soladerm Cream 30g';

    const type = LEGACY_TYPES[(i - 1) % LEGACY_TYPES.length];

    // Generic name: ~50% identical to trade_name, some garbled copies (edit dist <= 2), rest real generic
    let genericName;
    if (i === 1) {
      genericName = 'Zentamol 500mg Tabs 100s'; // differs only by apostrophe
    } else if (i === 6) {
      genericName = tradeName.slice(0, -1) + 'x'; // edit dist 1 garbled copy
    } else if (i % 2 === 0) {
      genericName = tradeName; // identical -> no generic
    } else {
      genericName = pick(INVENTED_GENERICS);
    }

    // Sell price quirks: blank, "0", non-numeric, normal
    let sellPrice;
    if (i === 10 || i === 11) sellPrice = '4500';
    else if (i === 12) sellPrice = '6000';
    else if (i === 13) sellPrice = '7500';
    else if (i === 14) sellPrice = '';
    else if (i === 15) sellPrice = '0';
    else if (i === 16) sellPrice = 'N/A';
    else sellPrice = String((Math.floor(rng() * 40) + 1) * 500);

    // Wholesale price: sometimes 0, occasionally > sellPrice
    let wsell;
    if (i === 17)
      wsell = Number(sellPrice) + 2000; // wsell > sell
    else if (rng() < 0.4) wsell = 0;
    else wsell = Math.max(500, Math.round((Number(sellPrice) || 2000) * 0.8));

    const bin = SHELVES[i % SHELVES.length];
    products.push({ sno, tradeName, genericName, type, sellPrice, wsell, bin });
  }

  const inventory = [];
  for (let idx = 1; idx <= inventoryCount; idx++) {
    let sno;
    let qty;
    let expiry;
    let batch = `B${String(202600 + idx)}`;
    let cost = Number((200 + rng() * 5000 + rng()).toFixed(4)); // fractional cost!

    if (idx === 1) {
      // Exact fractional cost rounding test: 316.6666 -> 317
      sno = products[0].sno;
      qty = 25;
      cost = 316.6666;
      expiry = '2027-06-30';
      batch = 'ZM-01';
    } else if (idx === 2) {
      // Duplicate Sno+Batch+Expiry to test merging with weighted average cost
      sno = products[0].sno;
      qty = 15;
      cost = 400.0;
      expiry = '2027-06-30';
      batch = 'ZM-01';
    } else if (idx === 3) {
      // Blank batch number
      sno = products[1].sno;
      qty = 10;
      expiry = '2028-2';
      batch = '';
    } else if (idx === 4) {
      // Orphan sno = 0 with positive stock
      sno = '0';
      qty = 12;
      expiry = '2027-09-30';
      batch = 'ORPHAN-0';
    } else if (idx === 5) {
      // Orphan unknown sno with positive stock
      sno = '999999';
      qty = 8;
      expiry = '2027-10-31';
      batch = 'ORPHAN-999';
    } else if (idx <= 18) {
      // Cover every quirky expiry format on positive rows
      sno = products[(idx - 1) % products.length].sno;
      qty = 5 + idx;
      expiry = QUIRKY_EXPIRIES[(idx - 6 + QUIRKY_EXPIRIES.length) % QUIRKY_EXPIRIES.length];
    } else {
      sno =
        products[
          Math.floor(
            rng() * Math.min(products.length, Math.max(60, Math.floor(products.length * 0.4))),
          )
        ].sno;
      const r = rng();
      // ~25% positive, ~25% negative, ~50% zero
      if (r < 0.25) qty = Math.floor(rng() * 80) + 1;
      else if (r < 0.5) qty = -(Math.floor(rng() * 20) + 1);
      else qty = 0;
      expiry = QUIRKY_EXPIRIES[idx % QUIRKY_EXPIRIES.length];
    }

    const qtySold = Math.floor(rng() * 50);
    const dt = `2026-${String((idx % 11) + 1).padStart(2, '0')}-${String((idx % 27) + 1).padStart(2, '0')} 10:15:00`;
    inventory.push({
      pid: idx,
      invoiceId: 500 + (idx % 40),
      sno,
      batch,
      cost,
      qty,
      qtySold,
      expiry,
      dt,
    });
  }

  return { products, inventory, suppliers: SUPPLIERS, salesCount, rng };
}

/**
 * Serialises a Layout A synthetic MySQL dump as a Uint8Array (with cp1252 bytes in latin1 tables).
 */
function buildSqlDumpBytes(dataset) {
  const parts = [];
  const pushUtf8 = (s) => parts.push(new TextEncoder().encode(s));
  const pushWin1252 = (s) => parts.push(encodeWin1252(s));

  pushUtf8(`-- phpMyAdmin SQL Dump
-- version 5.2.1
-- Generation Time: Dec 01, 2026 at 06:30 PM
-- Server version: 10.4.28-MariaDB
# Hash line comment test

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET NAMES utf8mb4 */;

-- Ignored sensitive tables (must be skipped while streaming)
CREATE TABLE \`users\` (
  \`id\` int(11) NOT NULL,
  \`username\` varchar(50) NOT NULL,
  \`password_hash\` varchar(128) NOT NULL,
  \`avatar\` blob
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO \`users\` VALUES (1,'synthetic_admin','$2y$10$syntheticplaceholderhash',_binary '\\x00\\x01\\x02'),(2,'synthetic_clerk','$2y$10$syntheticplaceholder2',0xdeadbeef);

CREATE TABLE \`customer\` (
  \`id\` int(11) NOT NULL,
  \`name\` varchar(80) NOT NULL,
  \`phone\` varchar(30) DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

INSERT INTO \`customer\` (\`id\`, \`name\`, \`phone\`) VALUES (1,'Synthetic Walk-in One','SYN-PHONE-999');

CREATE TABLE \`types\` (
  \`id\` int(11) NOT NULL,
  \`name\` varchar(40) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

INSERT INTO \`types\` (\`id\`, \`name\`) VALUES ${LEGACY_TYPES.map((t, i) => `(${String(i + 1)},'${sqlEscSingle(t)}')`).join(',')};

CREATE TABLE \`supplier\` (
  \`id\` int(11) NOT NULL,
  \`name\` varchar(80) NOT NULL,
  \`address\` varchar(120) DEFAULT NULL,
  \`phone\` varchar(40) DEFAULT NULL,
  \`contact_person\` varchar(60) DEFAULT NULL,
  \`notes\` text
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO \`supplier\` (\`id\`, \`name\`, \`address\`, \`phone\`, \`contact_person\`, \`notes\`) VALUES
${dataset.suppliers.map((s, i) => `(${String(i + 1)},'${sqlEscSingle(s[0])}','${sqlEscSingle(s[1])}','${sqlEscSingle(s[2])}','${sqlEscSingle(s[3])}','Synthetic note ignored')`).join(',\n')};

CREATE TABLE \`medicine_list\` (
  \`sno\` int(11) NOT NULL,
  \`trade_name\` varchar(50) NOT NULL,
  \`generic_name\` varchar(50) DEFAULT NULL,
  \`type\` varchar(20) DEFAULT NULL,
  \`sell_price\` varchar(7) DEFAULT NULL,
  \`wsell\` int(11) DEFAULT 0,
  \`bin\` varchar(20) DEFAULT NULL,
  PRIMARY KEY (\`sno\`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

`);

  // Emit first product using INSERT WITHOUT column list and '' apostrophe escape!
  const firstProd = dataset.products[0];
  pushWin1252(
    `INSERT INTO \`medicine_list\` VALUES (${firstProd.sno},'${sqlEscDoubleQuote(firstProd.tradeName)}','${sqlEscDoubleQuote(firstProd.genericName)}','${sqlEscDoubleQuote(firstProd.type)}','${sqlEscDoubleQuote(firstProd.sellPrice)}',${String(firstProd.wsell)},'${sqlEscDoubleQuote(firstProd.bin)}');\n`,
  );

  // Remaining products in chunks of 100 with explicit column list and \' escape
  for (let start = 1; start < dataset.products.length; start += 100) {
    const slice = dataset.products.slice(start, start + 100);
    const tuples = slice.map(
      (p) =>
        `(${p.sno},'${sqlEscSingle(p.tradeName)}','${sqlEscSingle(p.genericName)}','${sqlEscSingle(p.type)}','${sqlEscSingle(p.sellPrice)}',${String(p.wsell)},${p.bin ? `'${sqlEscSingle(p.bin)}'` : 'NULL'})`,
    );
    pushWin1252(
      `INSERT INTO \`medicine_list\` (\`sno\`, \`trade_name\`, \`generic_name\`, \`type\`, \`sell_price\`, \`wsell\`, \`bin\`) VALUES\n${tuples.join(',\n')};\n`,
    );
  }

  pushUtf8(`
CREATE TABLE \`inventory\` (
  \`pid\` int(11) NOT NULL,
  \`invoice_id\` int(11) DEFAULT NULL,
  \`sno\` int(11) NOT NULL,
  \`batch\` varchar(20) DEFAULT NULL,
  \`cost_price\` double DEFAULT 0,
  \`quantity\` int(11) DEFAULT 0,
  \`qty_sold\` int(11) DEFAULT 0,
  \`expiry_date\` varchar(20) DEFAULT NULL,
  \`datetime\` datetime DEFAULT NULL,
  PRIMARY KEY (\`pid\`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

`);

  for (let start = 0; start < dataset.inventory.length; start += 100) {
    const slice = dataset.inventory.slice(start, start + 100);
    const tuples = slice.map(
      (inv) =>
        `(${String(inv.pid)},${String(inv.invoiceId)},${inv.sno},'${sqlEscSingle(inv.batch)}',${String(inv.cost)},${String(inv.qty)},${String(inv.qtySold)},'${sqlEscSingle(inv.expiry)}','${inv.dt}')`,
    );
    pushWin1252(
      `INSERT INTO \`inventory\` (\`pid\`, \`invoice_id\`, \`sno\`, \`batch\`, \`cost_price\`, \`quantity\`, \`qty_sold\`, \`expiry_date\`, \`datetime\`) VALUES\n${tuples.join(',\n')};\n`,
    );
  }

  pushUtf8(`
CREATE TABLE \`sales_list\` (
  \`transaction_id\` int(11) NOT NULL,
  \`invoice\` varchar(20) DEFAULT NULL,
  \`product\` varchar(50) DEFAULT NULL,
  \`quantity\` varchar(10) DEFAULT NULL,
  \`amount\` varchar(15) DEFAULT NULL,
  \`sno\` varchar(15) DEFAULT NULL,
  \`price\` varchar(15) DEFAULT NULL,
  \`profit\` double DEFAULT 0,
  \`datetime\` datetime DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

`);

  // Emit sales_list: include exact 12-month boundary rows on products[20] & products[21]
  // Generation time is 2026-12-01T18:30:00Z -> 12 months before is 2025-12-01T18:30:00Z
  const boundaryRows = [];
  if (dataset.products.length > 22) {
    // Sold inside 12-month window (exact boundary)
    boundaryRows.push(
      `(1,'INV-1','${sqlEscSingle(dataset.products[20].tradeName)}','2','6000','${dataset.products[20].sno}','3000',800,'2025-12-01 18:30:00')`,
    );
    // Sold 1 second BEFORE 12-month window -> should NOT count in qtySold12m!
    boundaryRows.push(
      `(2,'INV-2','${sqlEscSingle(dataset.products[21].tradeName)}','3','9000','${dataset.products[21].sno}','3000',1200,'2025-12-01 18:29:59')`,
    );
  }
  if (boundaryRows.length > 0) {
    pushWin1252(
      `INSERT INTO \`sales_list\` (\`transaction_id\`, \`invoice\`, \`product\`, \`quantity\`, \`amount\`, \`sno\`, \`price\`, \`profit\`, \`datetime\`) VALUES\n${boundaryRows.join(',\n')};\n`,
    );
  }

  const rng = dataset.rng;
  const activePool = Math.min(
    dataset.products.length,
    Math.max(40, Math.floor(dataset.products.length * 0.35)),
  );
  const batchSize = 500;
  for (let start = 0; start < dataset.salesCount; start += batchSize) {
    const end = Math.min(dataset.salesCount, start + batchSize);
    const tuples = [];
    for (let s = start; s < end; s++) {
      // Skip indices 20 & 21 so their boundary test values stay clean!
      let pIdx = Math.floor(rng() * activePool);
      if (pIdx === 20 || pIdx === 21) pIdx = 0;
      const p = dataset.products[pIdx];
      const qty = Math.floor(rng() * 5) + 1;
      const price = Number(p.sellPrice) || 2000;
      const year = rng() < 0.75 ? 2026 : 2024;
      const month = String(Math.floor(rng() * 11) + 1).padStart(2, '0');
      const day = String(Math.floor(rng() * 27) + 1).padStart(2, '0');
      tuples.push(
        `(${String(s + 10)},'INV-${String(s + 10)}','${sqlEscSingle(p.tradeName)}','${String(qty)}','${String(qty * price)}','${p.sno}','${String(price)}',500,'${String(year)}-${month}-${day} 12:00:00')`,
      );
    }
    pushWin1252(
      `INSERT INTO \`sales_list\` (\`transaction_id\`, \`invoice\`, \`product\`, \`quantity\`, \`amount\`, \`sno\`, \`price\`, \`profit\`, \`datetime\`) VALUES\n${tuples.join(',\n')};\n`,
    );
  }

  // Wholesale credit details (for Done report sheet only)
  pushUtf8(`
CREATE TABLE \`wsa_credit_details\` (
  \`id\` int(11) NOT NULL,
  \`customer\` varchar(80) NOT NULL,
  \`amount\` double NOT NULL,
  \`datetime\` datetime NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO \`wsa_credit_details\` (\`id\`, \`customer\`, \`amount\`, \`datetime\`) VALUES
(1,'Synthetic Clinic Alpha Ltd',450000,'2026-06-15 11:00:00'),
(2,'Synthetic Clinic Alpha Ltd',125000,'2026-10-20 14:30:00'),
(3,'Synthetic Health Centre Beta',300000,'2026-09-05 09:00:00'),
(4,'Synthetic Old Account Gamma',999000,'2024-01-10 08:00:00');
`);

  const totalLen = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(totalLen);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

/**
 * Builds the synthetic Layout A Excel inventory export (section 4.3 & 9).
 * Uses the same Sno values as the SQL dump so importing Excel then SQL yields zero duplicates.
 */
function buildLayoutAExcelBytes(dataset, { extraRowsUpTo = 41 } = {}) {
  const headers = [
    'Sno',
    'Brand Name',
    'Generic Name',
    'Formulatiopn', // intentional typo matching Layout A
    'Retail Price',
    'Wholesale Price',
    'Batch',
    'Cost Price',
    'Quantity Available',
    'Quantity Stocked',
    'Stock Date',
    'Expiry Date',
  ];

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([headers]);

  const prodBySno = new Map(dataset.products.map((p) => [p.sno, p]));

  // Build rows with all Section 4.3 & 9 quirks
  const rowsSpec = [
    // Row 1: Product 1 (sno 1001), older Stock Date, price 2500, fractional cost 2785.714285714286, real Excel date cell
    {
      sno: dataset.products[0].sno,
      brand: dataset.products[0].tradeName,
      generic: 'Zentamol 500mg Tabs 100s', // differs only by apostrophe
      form: dataset.products[0].type,
      retail: 2500,
      wsell: 2000,
      batch: 'ZM-01',
      cost: 2785.714285714286,
      qtyAvail: 20,
      qtyStocked: 50,
      stockDate: '15/06/26',
      expiryCell: { t: 'n', v: 46560, z: 'dd/mm/yyyy' }, // 2027-06-22
    },
    // Row 2: Same Sno 1001 & same batch ZM-01, NEWER Stock Date 02/12/26 -> newer price 3000 wins!
    {
      sno: dataset.products[0].sno,
      brand: dataset.products[0].tradeName,
      generic: 'Zentamol 500mg Tabs 100s',
      form: dataset.products[0].type,
      retail: 3000,
      wsell: 2400,
      batch: 'ZM-01',
      cost: 2900.0,
      qtyAvail: 10,
      qtyStocked: 5, // Quantity Stocked < Quantity Available -> soft flag!
      stockDate: '02/12/26',
      expiryCell: { t: 'n', v: 46560, z: 'dd/mm/yyyy' }, // 2027-06-22 (merges with Row 1!)
    },
    // Row 3: #VALUE! error cell in Expiry Date + blank batch
    {
      sno: dataset.products[1].sno,
      brand: dataset.products[1].tradeName,
      generic: dataset.products[1].genericName,
      form: dataset.products[1].type,
      retail: Number(dataset.products[1].sellPrice) || 4000,
      wsell: dataset.products[1].wsell,
      batch: '', // blank batch
      cost: 1500.5,
      qtyAvail: 12,
      qtyStocked: 20,
      stockDate: '10/08/26',
      expiryCell: { t: 'e', v: 0x0f, w: '#VALUE!' },
    },
    // Row 4: time-only cell in Expiry Date
    {
      sno: dataset.products[2].sno,
      brand: dataset.products[2].tradeName,
      generic: dataset.products[2].genericName,
      form: dataset.products[2].type,
      retail: Number(dataset.products[2].sellPrice) || 5000,
      wsell: dataset.products[2].wsell,
      batch: 'NV-10',
      cost: 2200,
      qtyAvail: 8,
      qtyStocked: 15,
      stockDate: '11/09/26',
      expiryCell: { t: 'n', v: 0.5, z: 'hh:mm:ss' },
    },
    // Row 5: negative date serial (-693626) in Expiry Date (must not crash!)
    {
      sno: dataset.products[3].sno,
      brand: dataset.products[3].tradeName,
      generic: dataset.products[3].genericName,
      form: dataset.products[3].type,
      retail: Number(dataset.products[3].sellPrice) || 3500,
      wsell: dataset.products[3].wsell,
      batch: 'KZ-04',
      cost: 1200,
      qtyAvail: 6,
      qtyStocked: 10,
      stockDate: '20/10/26',
      expiryCell: { t: 'n', v: -693626, z: 'yyyy-mm-dd' },
    },
    // Row 6: negative Quantity Available (should go to negativeStock, not lots)
    {
      sno: dataset.products[4].sno,
      brand: dataset.products[4].tradeName,
      generic: dataset.products[4].genericName,
      form: dataset.products[4].type,
      retail: Number(dataset.products[4].sellPrice) || 3000,
      wsell: dataset.products[4].wsell,
      batch: 'BX-NEG',
      cost: 1000,
      qtyAvail: -4,
      qtyStocked: 10,
      stockDate: '05/05/26',
      expiryCell: { t: 'n', v: 46600, z: 'dd/mm/yyyy' },
    },
    // Row 7: zero Quantity Available (product goes to Out of stock now, unticked)
    {
      sno: dataset.products[5].sno,
      brand: dataset.products[5].tradeName,
      generic: dataset.products[5].genericName,
      form: dataset.products[5].type,
      retail: Number(dataset.products[5].sellPrice) || 2500,
      wsell: dataset.products[5].wsell,
      batch: 'ZERO-1',
      cost: 800,
      qtyAvail: 0,
      qtyStocked: 20,
      stockDate: '01/03/26',
      expiryCell: { t: 'n', v: 46700, z: 'dd/mm/yyyy' },
    },
    // Row 8: month-only mm/yyyy Excel date cell (serial 46539 = 2027-06-01 -> must become 2027-06-30)
    {
      sno: dataset.products[6].sno,
      brand: dataset.products[6].tradeName,
      generic: dataset.products[6].genericName,
      form: dataset.products[6].type,
      retail: Number(dataset.products[6].sellPrice) || 3200,
      wsell: dataset.products[6].wsell,
      batch: 'MON-ONLY-1',
      cost: 1100,
      qtyAvail: 9,
      qtyStocked: 10,
      stockDate: '01/11/26',
      expiryCell: { t: 'n', v: 46539, z: 'mm/yyyy' },
    },
  ];

  // Add another 35 rows from dataset.inventory so the sheet has ~42 rows
  // (the --xlsx bench option raises extraRowsUpTo to fill the whole sheet).
  for (let i = 6; i < Math.min(dataset.inventory.length, extraRowsUpTo); i++) {
    const inv = dataset.inventory[i];
    const p = prodBySno.get(inv.sno);
    if (!p) continue;
    rowsSpec.push({
      sno: p.sno,
      brand: p.tradeName,
      generic: p.genericName,
      form: p.type,
      retail: Number(p.sellPrice) || 0,
      wsell: p.wsell,
      batch: inv.batch,
      cost: inv.cost,
      qtyAvail: inv.qty,
      qtyStocked: Math.max(0, inv.qty) + 10,
      stockDate: `${String((i % 27) + 1).padStart(2, '0')}/${String((i % 11) + 1).padStart(2, '0')}/26`,
      expiryCell: { t: 'n', v: 46400 + i * 10, z: 'dd/mm/yyyy' },
    });
  }

  for (let i = 0; i < rowsSpec.length; i++) {
    const r = i + 1;
    const item = rowsSpec[i];
    const vals = [
      Number(item.sno),
      item.brand,
      item.generic,
      item.form,
      item.retail,
      item.wsell,
      item.batch,
      item.cost,
      item.qtyAvail,
      item.qtyStocked,
      item.stockDate,
    ];
    for (let c = 0; c < vals.length; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      const v = vals[c];
      ws[addr] = typeof v === 'number' ? { t: 'n', v } : { t: 's', v: String(v) };
    }
    const expAddr = XLSX.utils.encode_cell({ r, c: 11 });
    ws[expAddr] = item.expiryCell;
  }

  ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rowsSpec.length, c: 11 } });
  XLSX.utils.book_append_sheet(wb, ws, 'inventory');

  const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  return out instanceof Uint8Array ? out : new Uint8Array(out);
}

// CLI entry point
const args = process.argv.slice(2);
const numArg = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : fallback;
};
const largeIdx = args.indexOf('--large');
const xlsxIdx = args.indexOf('--xlsx');
if (xlsxIdx >= 0) {
  const outPath = args[xlsxIdx + 1];
  if (!outPath) {
    console.error(
      'Usage: node scripts/make-legacy-fixture.mjs --xlsx <output.xlsx> [--inventory N]',
    );
    process.exit(1);
  }
  const inventoryCount = numArg('--inventory', 20000);
  const ds = buildSyntheticDataset({
    productCount: numArg('--products', Math.max(200, Math.ceil(inventoryCount / 2))),
    inventoryCount,
    salesCount: 0,
    seed: 20261201,
  });
  const xlsxBytes = buildLayoutAExcelBytes(ds, { extraRowsUpTo: inventoryCount });
  mkdirSync(dirname(resolve(outPath)), { recursive: true });
  writeFileSync(resolve(outPath), xlsxBytes);
  console.log(
    `Generated synthetic Layout A Excel export: ${resolve(outPath)} (${String(inventoryCount)} rows)`,
  );
} else if (largeIdx >= 0) {
  const outPath = args[largeIdx + 1];
  if (!outPath) {
    console.error('Usage: node scripts/make-legacy-fixture.mjs --large <output.sql>');
    process.exit(1);
  }
  const ds = buildSyntheticDataset({
    productCount: numArg('--products', 6500),
    inventoryCount: numArg('--inventory', 2900),
    salesCount: numArg('--sales', 211000),
    seed: 20261201,
  });
  const sqlBytes = buildSqlDumpBytes(ds);
  mkdirSync(dirname(resolve(outPath)), { recursive: true });
  writeFileSync(resolve(outPath), sqlBytes);
  console.log(
    `Generated large synthetic dump: ${resolve(outPath)} (${(sqlBytes.byteLength / (1024 * 1024)).toFixed(2)} MB)`,
  );
} else {
  mkdirSync(FIXTURES_DIR, { recursive: true });
  const ds = buildSyntheticDataset({
    productCount: 200,
    inventoryCount: 120,
    salesCount: 600,
    seed: 20261201,
  });
  const sqlBytes = buildSqlDumpBytes(ds);
  const xlsxBytes = buildLayoutAExcelBytes(ds);

  const sqlPath = resolve(FIXTURES_DIR, 'synthetic-layout-a-small.sql');
  const xlsxPath = resolve(FIXTURES_DIR, 'synthetic-layout-a-small.xlsx');
  writeFileSync(sqlPath, sqlBytes);
  writeFileSync(xlsxPath, xlsxBytes);
  console.log(`Wrote ${sqlPath} (${String(sqlBytes.byteLength)} bytes)`);
  console.log(`Wrote ${xlsxPath} (${String(xlsxBytes.byteLength)} bytes)`);
}
