export const SHARED_RESET_MESSAGE =
  'Connect this device to the internet and sync before starting over.';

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
