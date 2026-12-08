import { describe, expect, it, vi } from 'vitest';
import { PhoneClient } from './phone-client.js';

function fixture() {
  let active = true;
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ expiresAt: 100 }));
  const client = new PhoneClient({
    fetch,
    baseUrl: 'https://reader.test',
    sessionId: 'A'.repeat(22),
    key: new Uint8Array(32),
    token: 'B'.repeat(43),
    canRequest: () => active,
  });
  return { client, fetch, stop: () => (active = false) };
}

describe('phone link request boundary', () => {
  it('checks whether the link is still active after sealing a scan', async () => {
    const { client, fetch, stop } = fixture();
    const sending = client.send({ kind: 'barcode', text: '6001234567890' });
    stop();
    await expect(sending).rejects.toMatchObject({ ended: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('checks whether a stored link is still active after preparing a join', async () => {
    const { client, fetch, stop } = fixture();
    const joining = client.join();
    stop();
    await expect(joining).rejects.toMatchObject({ ended: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sends normally while the link is active', async () => {
    const { client, fetch } = fixture();
    await expect(client.join()).resolves.toBe(100);
    await expect(client.send({ kind: 'barcode', text: '6001234567890' })).resolves.toEqual(
      expect.any(String),
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
