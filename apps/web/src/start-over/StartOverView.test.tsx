import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StartedOverMessage } from '../sync/RemovedGate.js';
import { SharedResetDevices } from './StartOverView.js';

describe('shared start-over messages', () => {
  it('lists devices with missing cloud beacons and warns about unsent changes', () => {
    const html = renderToStaticMarkup(
      <SharedResetDevices
        devices={[
          { deviceId: 'till-local-fixture', at: null, pending: null },
          { deviceId: 'till-cloud-fixture', at: Date.UTC(2026, 11, 7), pending: 3 },
        ]}
      />,
    );
    expect(html).toContain('Open DawaTill on these devices and let them sync first');
    expect(html).toContain('till-local-fixture');
    expect(html).toContain('No cloud sync time available.');
    expect(html).toContain('till-cloud-fixture');
    expect(html).toContain('3 changes may be unsent');
  });

  it('explains the reset and shows the count on the removed device', () => {
    const html = renderToStaticMarkup(
      <StartedOverMessage at="2026-12-07T09:00:00.000Z" unsent={2} />,
    );
    expect(html).toContain('The owner started this pharmacy over on');
    expect(html).toContain('set it up as a new device and scan');
    expect(html).toContain('Unsent changes on this device: 2');
  });
});
