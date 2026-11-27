export type PaperProfile = 'receipt_80mm' | 'label_50x30mm' | 'label_60x40mm';

export interface PrintJob {
  id: string;
  profile: PaperProfile;
  payload: Uint8Array | string;
}

export interface PrinterTransport {
  readonly kind: 'tauri_escpos' | 'browser_print' | 'mock';
  print(job: PrintJob): Promise<void>;
}
