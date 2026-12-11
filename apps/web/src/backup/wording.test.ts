import { describe, expect, it } from 'vitest';
import { SNAPSHOT_OWED } from './status.js';
import { driveStatusLine } from './wording.js';

const base = {
  driveRunning: false,
  driveError: null,
  driveErrorKind: null,
  drivePending: null,
  driveLastOkMs: null,
};
const ago = () => '2 min ago';

describe('Drive status line (R2-M1 review)', () => {
  it('says the daily backup is owed, not that the last attempt failed, when changes still went up', () => {
    expect(
      driveStatusLine(
        { ...base, driveError: 'Google Drive error 503', driveErrorKind: SNAPSHOT_OWED },
        ago,
      ),
    ).toBe('Daily backup not in Drive yet: Google Drive error 503. It will try again.');
  });

  it('says the last attempt failed when the whole pass failed', () => {
    expect(
      driveStatusLine({ ...base, driveError: 'Offline', driveErrorKind: 'DriveNetworkError' }, ago),
    ).toBe('Last attempt failed: Offline. It will try again.');
  });

  it('shows the last upload and the changes waiting', () => {
    expect(driveStatusLine({ ...base, driveLastOkMs: 1, drivePending: 3 }, ago)).toBe(
      'Last upload 2 min ago · 3 changes waiting to upload',
    );
    expect(driveStatusLine(base, ago)).toBe('Nothing uploaded yet');
    expect(driveStatusLine({ ...base, driveRunning: true }, ago)).toBe('Uploading…');
  });
});
