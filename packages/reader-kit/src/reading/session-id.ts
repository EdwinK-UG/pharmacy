/** An opaque id shared by the pages of one invoice, so the cloud reader counts them once. */
export function newReadSessionId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `rd-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}
