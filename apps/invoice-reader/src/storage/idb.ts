import type { ReadingMode } from '@dawa/core';
import { generateDeviceKeyPair, type DeviceKeyPair } from '@dawa/licensing';
import {
  DAWATILL_STANDARD_PROFILE,
  DAWATILL_STANDARD_PROFILE_ID,
  invoiceFingerprint,
} from '../export/profiles.js';
import type {
  ClientProduct,
  ExportHistoryEntry,
  ExportProfile,
  LearnedAlias,
  MonthlyUsageCounter,
  ProductListColumnMapping,
} from '../model/types.js';
import { kampalaTodayIso } from '../review/checks.js';

const DB_NAME = 'dawa-invoice-reader-v1';
const DB_VERSION = 1;
const STORE_KV = 'kv';

export interface StoredLicence {
  rawJson: string;
  licenceId: string;
  tradingName: string;
  activatedAt: string;
}

export interface ReaderAppState {
  licence: StoredLicence | null;
  deviceKeys: DeviceKeyPair | null;
  products: ClientProduct[];
  aliases: LearnedAlias[];
  customProfiles: ExportProfile[];
  activeProfileId: string;
  columnMappings: Record<string, ProductListColumnMapping>;
  exportHistory: ExportHistoryEntry[];
  usageByMonth: Record<string, MonthlyUsageCounter>;
  readingMode: ReadingMode;
}

const DEFAULT_STATE: ReaderAppState = {
  licence: null,
  deviceKeys: null,
  products: [],
  aliases: [],
  customProfiles: [],
  activeProfileId: DAWATILL_STANDARD_PROFILE_ID,
  columnMappings: {},
  exportHistory: [],
  usageByMonth: {},
  readingMode: 'cloud',
};

const memoryStore = new Map<string, unknown>();

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined';
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_KV)) {
        db.createObjectStore(STORE_KV);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open local storage'));
  });
}

async function kvGet<T>(key: string): Promise<T | undefined> {
  if (!hasIndexedDb()) {
    return memoryStore.get(key) as T | undefined;
  }
  const db = await openDb();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_KV, 'readonly');
      const req = tx.objectStore(STORE_KV).get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => reject(req.error ?? new Error('Failed to read local storage'));
    });
  } finally {
    db.close();
  }
}

async function kvSet<T>(key: string, value: T): Promise<void> {
  if (!hasIndexedDb()) {
    memoryStore.set(key, value);
    return;
  }
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_KV, 'readwrite');
      tx.objectStore(STORE_KV).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to save to local storage'));
    });
  } finally {
    db.close();
  }
}

async function kvClearAll(): Promise<void> {
  memoryStore.clear();
  if (!hasIndexedDb()) return;
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_KV, 'readwrite');
      tx.objectStore(STORE_KV).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to clear local storage'));
    });
  } finally {
    db.close();
  }
}

export async function loadAppState(): Promise<ReaderAppState> {
  const [
    licence,
    deviceKeys,
    products,
    aliases,
    customProfiles,
    activeProfileId,
    columnMappings,
    exportHistory,
    usageByMonth,
    readingMode,
  ] = await Promise.all([
    kvGet<StoredLicence | null>('licence'),
    kvGet<DeviceKeyPair | null>('deviceKeys'),
    kvGet<ClientProduct[]>('products'),
    kvGet<LearnedAlias[]>('aliases'),
    kvGet<ExportProfile[]>('customProfiles'),
    kvGet<string>('activeProfileId'),
    kvGet<Record<string, ProductListColumnMapping>>('columnMappings'),
    kvGet<ExportHistoryEntry[]>('exportHistory'),
    kvGet<Record<string, MonthlyUsageCounter>>('usageByMonth'),
    kvGet<ReadingMode>('readingMode'),
  ]);

  let keys = deviceKeys ?? null;
  if (!keys) {
    keys = generateDeviceKeyPair();
    await kvSet('deviceKeys', keys);
  }

  return {
    licence: licence ?? DEFAULT_STATE.licence,
    deviceKeys: keys,
    products: products ?? [],
    aliases: aliases ?? [],
    customProfiles: customProfiles ?? [],
    activeProfileId: activeProfileId ?? DAWATILL_STANDARD_PROFILE_ID,
    columnMappings: columnMappings ?? {},
    exportHistory: exportHistory ?? [],
    usageByMonth: usageByMonth ?? {},
    readingMode: readingMode ?? 'cloud',
  };
}

export async function saveLicence(licence: StoredLicence | null): Promise<void> {
  await kvSet('licence', licence);
}

export async function saveProductsAndAliases(
  products: ClientProduct[],
  aliases: LearnedAlias[],
): Promise<void> {
  await Promise.all([kvSet('products', products), kvSet('aliases', aliases)]);
}

export async function saveAliases(aliases: LearnedAlias[]): Promise<void> {
  await kvSet('aliases', aliases);
}

export async function saveProfiles(
  customProfiles: ExportProfile[],
  activeProfileId: string,
): Promise<void> {
  await Promise.all([
    kvSet('customProfiles', customProfiles),
    kvSet('activeProfileId', activeProfileId),
  ]);
}

export async function saveColumnMappings(
  mappings: Record<string, ProductListColumnMapping>,
): Promise<void> {
  await kvSet('columnMappings', mappings);
}

export async function saveReadingMode(mode: ReadingMode): Promise<void> {
  await kvSet('readingMode', mode);
}

export async function recordExportHistory(
  history: readonly ExportHistoryEntry[],
  entry: Omit<ExportHistoryEntry, 'id' | 'fingerprint' | 'exportedAt'>,
): Promise<ExportHistoryEntry[]> {
  const next: ExportHistoryEntry = {
    ...entry,
    id: `exp-${Date.now().toString(36)}`,
    fingerprint: invoiceFingerprint(entry.supplierName, entry.invoiceNo, entry.invoiceDate),
    exportedAt: new Date().toISOString(),
  };
  const updated = [next, ...history].slice(0, 100);
  await kvSet('exportHistory', updated);
  return updated;
}

export function findDuplicateExport(
  history: readonly ExportHistoryEntry[],
  supplierName: string,
  invoiceNo: string,
  invoiceDate: string,
): ExportHistoryEntry | null {
  if (!invoiceNo.trim()) return null;
  const fp = invoiceFingerprint(supplierName, invoiceNo, invoiceDate);
  return history.find((h) => h.fingerprint === fp) ?? null;
}

export async function bumpMonthlyUsage(
  usageByMonth: Record<string, MonthlyUsageCounter>,
  field: 'cloudReads' | 'offlineReads' | 'exports',
): Promise<Record<string, MonthlyUsageCounter>> {
  const month = kampalaTodayIso().slice(0, 7);
  const current = usageByMonth[month] ?? { month, cloudReads: 0, offlineReads: 0, exports: 0 };
  const updated: Record<string, MonthlyUsageCounter> = {
    ...usageByMonth,
    [month]: {
      ...current,
      [field]: current[field] + 1,
    },
  };
  await kvSet('usageByMonth', updated);
  return updated;
}

export function allProfiles(customProfiles: readonly ExportProfile[]): ExportProfile[] {
  return [DAWATILL_STANDARD_PROFILE, ...customProfiles];
}

/** Clears all local browser data for this app (ADR-036 §9). */
/**
 * Clears this app's data. `readerOnly`: only the reader's own database. Inside DawaTill (the free
 * reader before activation) the browser storage also holds DawaTill's own settings, which also
 * start with "dawa.", so they must never be touched from here.
 */
export async function clearAllLocalData(options: { readerOnly?: boolean } = {}): Promise<void> {
  await kvClearAll();
  if (!options.readerOnly && typeof localStorage !== 'undefined') {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('dawa.')) localStorage.removeItem(key);
    }
  }
}
