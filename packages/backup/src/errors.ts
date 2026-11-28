/** Not a Dawa backup, an unsupported version, or cut short. */
export class BackupFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupFormatError';
  }
}

/** The passphrase or recovery key did not open this backup. */
export class WrongKeyError extends Error {
  constructor(readonly by: 'passphrase' | 'recovery') {
    super(
      by === 'passphrase'
        ? 'That passphrase does not open this backup'
        : 'That recovery key does not open this backup',
    );
    this.name = 'WrongKeyError';
  }
}

/** The key was right but the content failed its check: edited, damaged or cut short. */
export class BackupCorruptError extends Error {
  constructor(message = 'This backup is damaged or has been changed, so it cannot be restored') {
    super(message);
    this.name = 'BackupCorruptError';
  }
}

/** A restore on this PC was cut short: finish it (enter the backup key) before backing up. */
export class RestoreUnfinishedError extends Error {
  constructor() {
    super(
      'A restore on this computer was not finished. Finish it first (enter the backup passphrase or recovery key), then back up',
    );
    this.name = 'RestoreUnfinishedError';
  }
}

/** The ledger already fails its hash check, so a backup would hide the damage: refused. */
export class BackupIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupIntegrityError';
  }
}

/** The restored data did not match what the backup said it held; nothing was changed. */
export class RestoreVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RestoreVerificationError';
  }
}
