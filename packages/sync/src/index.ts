export interface SyncOpEnvelope {
  id: string;
  hlc: string;
  type: string;
  payload: unknown;
}

/** Pluggable sync transport interface (PLAN §3.4). */
export interface SyncTransport {
  readonly kind: 'local' | 'file' | 'gdrive' | 'lan-hub' | 'cloud';
  push(ops: SyncOpEnvelope[]): Promise<{ acceptedUpTo: string }>;
  pull(cursor: string | null): AsyncIterable<{ ops: SyncOpEnvelope[]; cursor: string }>;
  putBlob?(key: string, data: Uint8Array): Promise<void>;
  getBlob?(key: string): Promise<Uint8Array>;
}
