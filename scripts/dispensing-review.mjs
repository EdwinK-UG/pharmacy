import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PackSchema, contentHash, isApproved } from '../packages/core/dist/dispensing/index.js';
import { parseCsvText } from '../packages/ingest/dist/tabular.js';
import { canonicalJson } from '../packages/core/dist/canonical.js';

const packFile = new URL('../packages/core/src/dispensing/packs/ug-ucg-2023.json', import.meta.url);
const sheetDirectory = new URL('../docs/clinical/ug-ucg-2023/', import.meta.url);
const testLabel = 'TEST ONLY — NOT FOR CLINICAL USE';
const headers = [
  'item id',
  'generic',
  'condition',
  'population',
  'field',
  'value as Codex read it',
  'UCG section',
  'printed page',
  'PDF page',
  'short quote',
  "Codex's note",
  'Edwin decision',
  "Edwin's correct value",
  'Edwin note',
  'item content hash',
];

function itemIndex(pack) {
  const conditionNames = new Map(pack.conditions.map(({ id, name }) => [id, name]));
  const items = new Map();
  for (const item of pack.conditions)
    items.set(item.id, { item, generic: '', condition: item.name });
  for (const item of pack.monographs) {
    const conditions = [...new Set(item.regimens.map((row) => conditionNames.get(row.indication)))];
    items.set(item.id, { item, generic: item.generic, condition: conditions.join(' / ') });
    for (const regimen of item.regimens) {
      items.set(regimen.id, {
        item: regimen,
        generic: item.generic,
        condition: conditionNames.get(regimen.indication),
      });
    }
  }
  return items;
}

function populationLabel(population) {
  return Object.entries(population ?? {})
    .map(([key, { value }]) => `${key} ${JSON.stringify(value)}`)
    .join(', ');
}

function flattenClinicalValues(node, path, rows, replace) {
  if (!node || typeof node !== 'object') return;
  if ('unknown' in node || ('value' in node && 'cite' in node)) {
    rows.push({ path, node, replace });
    // Preserve individual citations for population facts nested inside a check.
    if (node.value?.when?.population) {
      flattenClinicalValues(
        node.value.when.population,
        [...path, 'value', 'when', 'population'],
        rows,
      );
    }
    return;
  }
  for (const [key, child] of Object.entries(node)) {
    flattenClinicalValues(child, [...path, key], rows, (value) => {
      node[key] = value;
    });
  }
}

const metadata = new Set([
  'id',
  'generic',
  'indication',
  'name',
  'source',
  'links',
  'status',
  'regimens',
]);
const safeCell = (value) => (/^[\s]*[=+@-]/u.test(value) ? `'${value}` : value);

export function reviewRows(pack) {
  const rows = [];
  for (const { item, generic, condition } of itemIndex(pack).values()) {
    const fields = [];
    for (const [key, value] of Object.entries(item)) {
      if (metadata.has(key)) continue;
      flattenClinicalValues(value, [key], fields, (updated) => {
        item[key] = updated;
      });
    }
    const hash = contentHash(item);
    for (const { path, node, replace } of fields) {
      const citation = node.cite;
      const value = node.unknown ? 'unknown' : canonicalJson(node.value);
      const cells = [
        item.id,
        generic,
        condition,
        populationLabel(item.population),
        path.join('.'),
        value,
        citation?.section ?? '',
        String(citation?.page ?? ''),
        String(citation?.pdfPage ?? ''),
        citation?.quote ?? '',
        node.why ?? item.status.note ?? '',
        '',
        '',
        '',
        hash,
      ].map(safeCell);
      rows.push({ item, cells, replace, path, unknown: node.unknown === true });
    }
  }
  return rows;
}

function csvRow(cells) {
  return cells.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(',');
}

const md = (text) => String(text).replaceAll('|', '\\|').replaceAll('\n', ' ');
const rowKey = (cells) => `${cells[0]}:${cells[4]}`;

function renderSheet(pack) {
  const rows = reviewRows(pack);
  const gaps = Map.groupBy(
    rows.filter((row) => row.unknown),
    ({ cells }) => cells[2],
  );
  const markdown = [
    '# Uganda Clinical Guidelines 2023 review sheet',
    '',
    testLabel,
    '',
    `Pack version ${pack.packVersion}. PDF pages in brackets are 1-based.`,
    `${rows.length - rows.filter((row) => row.unknown).length} cited values and ${rows.filter((row) => row.unknown).length} unknowns.`,
    '',
    '| Item | Generic | Condition | Population | Field | Draft value | Section and pages | Short quote | Codex note | Edwin decision | Edwin correct value | Edwin note |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const { cells } of rows) {
    const [item, generic, condition, population, field, value, section, page, pdf, quote, note] =
      cells;
    const location = section ? `${section}, p. ${page} [${pdf}]` : '';
    markdown.push(
      `| ${[item, generic, condition, population, field, value, location, quote, note, '', '', ''].map(md).join(' | ')} |`,
    );
  }
  markdown.push('', '## Unknowns by condition');
  for (const [condition, group] of gaps) {
    markdown.push('', `### ${condition}`, '');
    for (const { cells } of group) markdown.push(`- **${cells[0]} / ${cells[4]}** — ${cells[10]}`);
  }
  return {
    csv: [csvRow(headers), ...rows.map(({ cells }) => csvRow(cells))].join('\r\n') + '\r\n',
    markdown: markdown.join('\n') + '\n',
    rows: rows.length,
  };
}

function replacement(value, node) {
  if (value === '') throw new Error('A change needs a corrected value.');
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    parsed = value;
  }
  if (node.unknown) {
    if (parsed && typeof parsed === 'object' && parsed.unknown === true) return parsed;
    if (!node.cite)
      throw new Error('Add the source citation to this unknown before correcting it.');
  }
  if (parsed && typeof parsed === 'object' && parsed.unknown === true) {
    return { ...parsed, cite: node.cite };
  }
  return { value: parsed, cite: node.cite };
}

export function applyReview(originalPack, csv, reviewer, date) {
  const pack = structuredClone(originalPack);
  const rows = reviewRows(pack);
  const byKey = new Map(rows.map((row) => [rowKey(row.cells), row]));
  const allRowsForItem = Map.groupBy(rows, ({ item }) => item.id);
  const [head, ...input] = parseCsvText(csv);
  if (JSON.stringify(head) !== JSON.stringify(headers))
    throw new Error('Use the generated CSV headers.');
  const decisions = new Map();
  const seen = new Set();
  for (const cells of input) {
    const [decision, corrected, note] = cells.slice(11, 14);
    if (!decision) continue;
    const key = rowKey(cells);
    const row = byKey.get(key);
    if (seen.has(key)) throw new Error(`Decision repeated for ${key}.`);
    seen.add(key);
    if (
      !row ||
      cells.length !== headers.length ||
      row.cells[5] !== cells[5] ||
      row.cells[14] !== cells[14]
    ) {
      throw new Error(`Stale or unrecognized row ${key}. Generate a new sheet.`);
    }
    if (!['approve', 'change', 'reject'].includes(decision))
      throw new Error(`Invalid decision on ${key}.`);
    if (decision !== 'change' && corrected)
      throw new Error(`Use change to supply a new value on ${key}.`);
    const group = decisions.get(row.item.id) ?? [];
    group.push({ row, decision, corrected, note });
    decisions.set(row.item.id, group);
  }

  const summary = { approved: 0, changed: 0, rejected: 0, stale: 0 };
  const original = new Map([...itemIndex(pack)].map(([id, { item }]) => [id, contentHash(item)]));
  const changedNodes = new Set();
  for (const [id, group] of decisions) {
    if (
      group.some(({ decision }) => decision === 'reject') &&
      group.some(({ decision }) => decision !== 'reject')
    ) {
      throw new Error(`Combine only reject decisions for ${id}, or review it again.`);
    }
    if (
      group.every(({ decision }) => decision === 'approve') &&
      group.length !== allRowsForItem.get(id).length
    ) {
      throw new Error(`Approve every row for ${id} on the same sheet.`);
    }
    for (const { row, decision, corrected } of group) {
      if (decision !== 'change') continue;
      if (
        group.some(
          ({ row: other, decision: otherDecision }) =>
            other !== row &&
            otherDecision === 'change' &&
            other.path.join('.').startsWith(row.path.join('.') + '.'),
        )
      ) {
        throw new Error(`Correct the parent or its nested fields in separate reviews for ${id}.`);
      }
      const node = row.path.reduce((current, key) => current[key], row.item);
      row.replace(replacement(corrected, node));
      changedNodes.add(id);
    }
  }
  for (const [id, group] of decisions) {
    const item = group[0].row.item;
    const hash = contentHash(item);
    const note = group
      .map((entry) => entry.note)
      .filter(Boolean)
      .join('\n');
    if (group[0].decision === 'reject') {
      item.status = { state: 'rejected', contentHash: hash, ...(note && { note }) };
      summary.rejected++;
    } else if (changedNodes.has(id)) {
      item.status = {
        state: 'draft',
        contentHash: hash,
        note: note || 'Corrected in pharmacist review.',
      };
      summary.changed++;
    } else {
      if (original.get(id) !== hash)
        throw new Error(`Clinical content changed during review of ${id}.`);
      item.status = {
        state: 'approved',
        contentHash: hash,
        approvedBy: reviewer,
        approvedAt: date,
        ...(note && { note }),
      };
      summary.approved++;
    }
  }
  const items = [...itemIndex(pack).values()].map(({ item }) => item);
  for (const item of items) {
    if (item.status.state === 'approved' && !isApproved(item)) {
      item.status = {
        state: 'draft',
        contentHash: contentHash(item),
        note: 'Clinical content changed after approval.',
      };
      summary.stale++;
    } else if (item.status.state === 'draft') {
      item.status.contentHash = contentHash(item);
    }
  }
  if (decisions.size > 0) pack.packVersion++;
  if (items.every(isApproved)) delete pack.label;
  else pack.label = testLabel;
  return { pack: PackSchema.parse(pack), summary, decisions: decisions.size };
}

function main([task, ...args]) {
  if (task === 'sheet' && !args.length) {
    const sheet = renderSheet(PackSchema.parse(JSON.parse(readFileSync(packFile, 'utf8'))));
    writeFileSync(new URL('review-sheet.csv', sheetDirectory), sheet.csv);
    writeFileSync(new URL('review-sheet.md', sheetDirectory), sheet.markdown);
    console.log(`Wrote ${sheet.rows} review rows.`);
    return;
  }
  const [csv, flag, name] = args;
  if (task !== 'apply' || args.length !== 3 || flag !== '--by' || !name?.trim()) {
    throw new Error('Usage: pnpm rules:apply-review <csv> --by "<pharmacist name>"');
  }

  const packPath = fileURLToPath(packFile);
  const lockPath = `${packPath}.review.lock`;
  const tempPath = `${packPath}.${process.pid}.tmp`;
  const lock = openSync(lockPath, 'wx');
  try {
    const pack = PackSchema.parse(JSON.parse(readFileSync(packPath, 'utf8')));
    const date = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Africa/Kampala',
      dateStyle: 'short',
    }).format();
    const result = applyReview(pack, readFileSync(csv, 'utf8'), name.trim(), date);
    if (result.decisions) {
      writeFileSync(tempPath, JSON.stringify(result.pack, null, 2) + '\n', { flag: 'wx' });
      renameSync(tempPath, packPath);
    }
    console.log(result.summary);
  } finally {
    closeSync(lock);
    rmSync(tempPath, { force: true });
    rmSync(lockPath);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
