export const SHARED_RESET_MESSAGE =
  'This device syncs with your other devices. Starting over a shared pharmacy comes in a later update.';

export function canConfirmStartOver(input: {
  owner: boolean;
  shared: boolean;
  testBuild: boolean;
  skipBackup: boolean;
  backupChecksum: string | null;
  pharmacyName: string;
  typedName: string;
  pin: string;
}): boolean {
  return (
    input.owner &&
    !input.shared &&
    (input.backupChecksum !== null || (input.testBuild && input.skipBackup)) &&
    input.pharmacyName !== '' &&
    input.typedName === input.pharmacyName &&
    /^\d{4,8}$/.test(input.pin)
  );
}
