import {
  BackupCorruptError,
  BackupFormatError,
  DriveAuthError,
  DriveNetworkError,
  RecoveryKeyError,
  RestoreVerificationError,
  WrongKeyError,
} from '@dawa/backup';

/**
 * The one sentence this feature must never soften (PLAN §3.4): without the passphrase AND the
 * recovery key, an encrypted backup is unreadable by anyone, for ever. Shown wherever keys are
 * created, printed or used.
 */
export const LOSS_WARNING =
  'If you lose BOTH your passphrase AND your recovery key, your backups cannot be restored. Nobody can open them for you, not even the people who sold you this software.';

export const CREDENTIALS_NOTE =
  'Backups never contain PINs or passwords. After a restore, the owner sets a new PIN and password, then sets everyone else’s PIN from the Users page.';

export function describeBackupError(err: unknown): string {
  if (err instanceof WrongKeyError) {
    return err.by === 'passphrase'
      ? 'That passphrase does not open this backup. Check it, or use your recovery key instead.'
      : 'That recovery key does not open this backup. Check the 24 words against your printed sheet.';
  }
  if (err instanceof RecoveryKeyError) return err.message;
  if (err instanceof BackupCorruptError) {
    return 'This backup is damaged or has been changed, so it cannot be used. Try an earlier backup.';
  }
  if (err instanceof BackupFormatError || err instanceof RestoreVerificationError) {
    return err.message;
  }
  if (err instanceof DriveNetworkError) {
    return 'Could not reach Google Drive. Check the internet connection and try again.';
  }
  if (err instanceof DriveAuthError) {
    return 'Google Drive needs you to connect again.';
  }
  return err instanceof Error ? err.message : String(err);
}
