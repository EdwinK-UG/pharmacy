/**
 * Hands a file to the person: the Android share sheet (WhatsApp, Bluetooth, Drive ...) when the
 * browser offers it, else a plain download. Nothing is uploaded by DawaTill.
 */

export type ShareOutcome = 'shared' | 'downloaded' | 'cancelled';

export function canShareFiles(file: File): boolean {
  try {
    return typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] });
  } catch {
    return false;
  }
}

export function downloadFile(file: File): void {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export async function shareOrDownload(file: File, title: string): Promise<ShareOutcome> {
  // Chrome on Android only shares a few file types; text is one of them (the .json name stays).
  const shareable = new File([file], file.name, { type: 'text/plain' });
  if (canShareFiles(shareable)) {
    try {
      await navigator.share({ files: [shareable], title });
      return 'shared';
    } catch (err) {
      // The person closed the share sheet: that is not a failure, and nothing should download.
      if (err instanceof DOMException && err.name === 'AbortError') return 'cancelled';
    }
  }
  downloadFile(file);
  return 'downloaded';
}

export function jsonFile(text: string, name: string): File {
  return new File([text], name, { type: 'application/json' });
}
