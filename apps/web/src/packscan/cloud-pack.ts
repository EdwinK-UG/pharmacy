import type { CloudField, CloudPackResponse } from '@dawa/cloud-reading';
import { packFieldsFromScan, type PackFields } from '../products/scan-code.js';
import { readPackInCloud } from '../reading/cloud-client.js';
import { loadCloudIdentity } from '../reading/identity.js';
import { CloudReadError } from '../reading/policy.js';
import type { ReadingFlow } from '../reading/useReadingFlow.js';
import {
  withCode,
  type BatchSuggestion,
  type DateSuggestion,
  type PackExtraction,
} from './pack-extract.js';
import { readPackPhoto, type PackReading } from './pack-ocr.js';

/**
 * Pack photo, cloud first (ADR-022). Order: the GS1 DataMatrix in the photo (exact, free, offline)
 * when it carries both batch and expiry; otherwise the cloud reader; otherwise (chosen, offline, or
 * any failure) the reader on this computer. Nothing is filled in silently: every value is a
 * suggestion the clerk taps, and a value the reader was unsure of is shown amber ("check this").
 */

/** A value the reader flagged is shown in the lowest band (amber); a sure one in the highest. */
const SURE = 0.9;
const AMBER = 0.4;

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function dateFrom(field: CloudField<string>): DateSuggestion[] {
  const m = field.value ? /^(\d{4})-(\d{2})$/.exec(field.value) : null;
  if (!m) return [];
  const year = Number(m[1]);
  const month = Number(m[2]);
  const iso = `${m[1] as string}-${m[2] as string}-${String(lastDayOfMonth(year, month)).padStart(2, '0')}`;
  return [
    {
      iso,
      month: field.value as string,
      hasDay: false,
      label: `${m[2] as string}/${m[1] as string}`,
      confidence: field.uncertain ? AMBER : Math.max(SURE, field.confidence),
      source: 'labelled',
      raw: field.value as string,
    },
  ];
}

export function extractionFromCloud(resp: CloudPackResponse): PackExtraction {
  const batch: BatchSuggestion[] = resp.batch.value
    ? [
        {
          value: resp.batch.value,
          confidence: resp.batch.uncertain ? AMBER : Math.max(SURE, resp.batch.confidence),
          source: 'labelled',
          raw: resp.batch.value,
        },
      ]
    : [];
  return { batch, expiry: dateFrom(resp.expiry), mfg: dateFrom(resp.mfg) };
}

export function packReadingFromCloud(
  resp: CloudPackResponse,
  code: PackFields | null,
  ms: number,
): PackReading {
  let fields = extractionFromCloud(resp);
  if (code) fields = withCode(fields, code);
  return { lines: [], fields, code, ms, source: 'cloud', notes: resp.notes };
}

export interface CloudPackDeps {
  /**
   * The screen also wants the product in the photo (the count screen's "front of the pack"). The
   * cloud reader reads batch and expiry only, so a photo it finds neither on is read on this
   * computer as well, for the product suggestion.
   */
  wantProducts?: boolean;
  decodeCode?: (img: Blob) => Promise<string | null>;
  cloud?: (file: Blob) => Promise<CloudPackResponse>;
  offline?: (file: Blob) => Promise<PackReading>;
}

/** Null when the clerk cancelled at a prompt. */
export async function readPackWithFlow(
  file: Blob,
  flow: Pick<ReadingFlow, 'read' | 'mode'>,
  deps: CloudPackDeps = {},
): Promise<PackReading | null> {
  const t0 = performance.now();
  // On this computer only: the offline reader decodes the 2D code itself, in the same pass.
  if ((await flow.mode()) === 'offline') {
    const reading = await (deps.offline ?? ((f: Blob) => readPackPhoto(f)))(file);
    return { ...reading, source: 'offline' };
  }
  const decode =
    deps.decodeCode ??
    (async (img: Blob) => {
      const { decodeDataMatrixFromBlob } = await import('../pos/zxing-scanner.js');
      return decodeDataMatrixFromBlob(img);
    });
  const code = await decode(file)
    .then((text) => (text ? packFieldsFromScan(text) : null))
    .catch(() => null);
  // Exact and complete: no photo needs to leave this computer, and nothing needs reading.
  if (code?.batchNo && code.expiryIso) {
    const empty: PackExtraction = { batch: [], expiry: [], mfg: [] };
    return {
      lines: [],
      fields: withCode(empty, code),
      code,
      ms: Math.round(performance.now() - t0),
      source: 'code',
    };
  }
  const outcome = await flow.read<CloudPackResponse, PackReading>({
    cloud: deps.cloud
      ? () => (deps.cloud as (f: Blob) => Promise<CloudPackResponse>)(file)
      : async () => {
          const identity = await loadCloudIdentity();
          if (!identity) throw new CloudReadError('licence_invalid', 'No licence on this computer');
          return readPackInCloud([file], identity);
        },
    offline: () => (deps.offline ?? ((f: Blob) => readPackPhoto(f)))(file),
  });
  if (outcome.source === 'cancelled') return null;
  const ms = Math.round(performance.now() - t0);
  if (outcome.source === 'cloud') {
    const reading = packReadingFromCloud(outcome.value, code, ms);
    const nothing = reading.fields.batch.length === 0 && reading.fields.expiry.length === 0;
    if (deps.wantProducts && nothing) {
      // A front-of-pack photo: the product, not the batch, is what it shows.
      try {
        const local = await (deps.offline ?? ((f: Blob) => readPackPhoto(f)))(file);
        return { ...local, source: 'offline' };
      } catch {
        return reading;
      }
    }
    return reading;
  }
  return {
    ...outcome.value,
    source: 'offline',
    ...(outcome.fellBack ? { fellBack: outcome.fellBack.message } : {}),
  };
}
