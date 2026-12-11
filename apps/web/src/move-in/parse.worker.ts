/// <reference lib="webworker" />
import {
  inspectMoveInSpreadsheet,
  MOVE_IN_TEMPLATE_HEADERS,
  readLayoutASqlDump,
  readMoveInSheets,
  readMoveInSpreadsheet,
  type MoveInBundle,
  type MoveInColumnMap,
  type ParsedSpreadsheetPreview,
} from '@dawa/ingest/legacy';

export type ParseWorkerRequest =
  | {
      id: number;
      kind: 'parse-file';
      file: File;
      asOfOverride?: string | null;
      savedColumnMap?: MoveInColumnMap | null;
    }
  | {
      id: number;
      kind: 'apply-mapping';
      file: File;
      columnMap: MoveInColumnMap;
      asOfOverride?: string | null;
    };

export type ParseWorkerResponse =
  | {
      id: number;
      type: 'progress';
      bytesRead: number;
      totalBytes: number | null;
      label: string;
    }
  | {
      id: number;
      type: 'needs-mapping';
      preview: ParsedSpreadsheetPreview;
    }
  | {
      id: number;
      type: 'bundle';
      bundle: MoveInBundle;
    }
  | {
      id: number;
      type: 'error';
      message: string;
    };

function isExactTemplateHeaders(headers: readonly string[]): boolean {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
  const got = headers.map(norm);
  const expected = MOVE_IN_TEMPLATE_HEADERS.map(norm);
  if (got.length < expected.length) return false;
  return expected.every((h, idx) => got[idx] === h);
}

function fileExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

async function readSpreadsheetInput(
  file: File,
): Promise<{ kind: 'xlsx'; data: Uint8Array } | { kind: 'csv'; text: string }> {
  const ext = fileExtension(file.name);
  if (ext === 'csv') {
    const text = await file.text();
    return { kind: 'csv', text };
  }
  const buf = await file.arrayBuffer();
  return { kind: 'xlsx', data: new Uint8Array(buf) };
}

self.onmessage = (event: MessageEvent<ParseWorkerRequest>) => {
  const msg = event.data;
  void (async () => {
    try {
      if (msg.kind === 'parse-file') {
        const ext = fileExtension(msg.file.name);
        if (ext === 'sql') {
          let lastSent = 0;
          const bundle = await readLayoutASqlDump(msg.file, {
            fileName: msg.file.name,
            ...(msg.asOfOverride ? { asOf: msg.asOfOverride } : {}),
            onProgress: (bytesRead, totalBytes) => {
              const now = Date.now();
              if (now - lastSent < 100 && totalBytes !== null && bytesRead < totalBytes) return;
              lastSent = now;
              const resp: ParseWorkerResponse = {
                id: msg.id,
                type: 'progress',
                bytesRead,
                totalBytes,
                label: 'Reading database file…',
              };
              self.postMessage(resp);
            },
          });
          const done: ParseWorkerResponse = { id: msg.id, type: 'bundle', bundle };
          self.postMessage(done);
          return;
        }

        if (ext === 'xlsx' || ext === 'xls' || ext === 'csv') {
          const readingMsg: ParseWorkerResponse = {
            id: msg.id,
            type: 'progress',
            bytesRead: 0,
            totalBytes: msg.file.size,
            label: 'Reading spreadsheet…',
          };
          self.postMessage(readingMsg);

          const input = await readSpreadsheetInput(msg.file);
          // Parsed once for the preview and the bundle (T27 PERF-8).
          const sheets = readMoveInSheets(input);
          const preview = inspectMoveInSpreadsheet(input, sheets);

          if (preview.isLayoutAExcel || isExactTemplateHeaders(preview.headers)) {
            const bundle = await readMoveInSpreadsheet(input, {
              fileName: msg.file.name,
              asOf: msg.asOfOverride ?? null,
              sheets,
            });
            const done: ParseWorkerResponse = { id: msg.id, type: 'bundle', bundle };
            self.postMessage(done);
            return;
          }

          const needsMap: ParseWorkerResponse = {
            id: msg.id,
            type: 'needs-mapping',
            preview,
          };
          self.postMessage(needsMap);
          return;
        }

        const errResp: ParseWorkerResponse = {
          id: msg.id,
          type: 'error',
          message: 'Unsupported file type. Choose a .sql, .xlsx, .xls, or .csv file.',
        };
        self.postMessage(errResp);
        return;
      }

      if (msg.kind === 'apply-mapping') {
        const readingMsg: ParseWorkerResponse = {
          id: msg.id,
          type: 'progress',
          bytesRead: 0,
          totalBytes: msg.file.size,
          label: 'Reading mapped columns…',
        };
        self.postMessage(readingMsg);

        const input = await readSpreadsheetInput(msg.file);
        const bundle = await readMoveInSpreadsheet(input, {
          fileName: msg.file.name,
          asOf: msg.asOfOverride ?? null,
          columnMap: msg.columnMap,
        });
        const done: ParseWorkerResponse = { id: msg.id, type: 'bundle', bundle };
        self.postMessage(done);
      }
    } catch (err) {
      const errResp: ParseWorkerResponse = {
        id: msg.id,
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      };
      self.postMessage(errResp);
    }
  })();
};
