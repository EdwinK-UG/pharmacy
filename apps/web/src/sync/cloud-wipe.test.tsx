import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CloudWipeNotice } from './CloudWipeBanner.js';
import { cancelWipeWithOwnerPin, pendingWipeText } from './cloud-wipe.js';

const DUE = Date.UTC(2026, 11, 6, 9, 0, 0);

describe('a cloud copy wipe that waits', () => {
  it('says who asked and when, in Kampala time', () => {
    expect(pendingWipeText('dev-web-pc000001', DUE)).toBe(
      "dev-web-pc000001 asked to delete the cloud copy of this pharmacy's records. It will be deleted after 06/12/2026, 12:00:00 unless you cancel. Records on the tills stay.",
    );
    const html = renderToStaticMarkup(
      <CloudWipeNotice by="dev-web-pc000001" due={DUE} onCancel={() => undefined} />,
    );
    expect(html).toContain('data-testid="cloud-wipe-cancel"');
  });

  it('cancels only with an owner PIN', async () => {
    let outcome: 'cancelled' | 'none' = 'cancelled';
    const cancel = vi.fn(() => Promise.resolve(outcome));
    const auth = {
      user: { id: 'usr-cash', role: 'cashier' },
      service: {
        listUsers: () =>
          Promise.resolve([
            { id: 'usr-owner', role: 'owner' },
            { id: 'usr-cash', role: 'cashier' },
          ]),
        verifyPin: (id: string, pin: string) =>
          Promise.resolve({ ok: id === 'usr-owner' && pin === '246810' }),
      },
    } as never;
    expect(await cancelWipeWithOwnerPin({ auth, cancel, pin: '111111' })).toBe('wrong_pin');
    expect(cancel).not.toHaveBeenCalled();
    expect(await cancelWipeWithOwnerPin({ auth, cancel, pin: '246810' })).toBe('cancelled');
    expect(cancel).toHaveBeenCalledTimes(1);
    outcome = 'none';
    expect(await cancelWipeWithOwnerPin({ auth, cancel, pin: '246810' })).toBe('none');
  });
});
