/** User-facing findings shared by cloud sync and the local network. */
export function historyFindingMessage(code: string): string | null {
  switch (code) {
    case 'removed_history_unverifiable':
      return 'A removed device’s history contains an erased record whose original hash cannot be checked. Contact DawaTill.';
    case 'removed_history_limit':
      return 'A removed device’s history exceeded its verification limit. Contact DawaTill.';
    case 'pull_page_limit':
      return 'A sync page exceeded its size limit. Contact DawaTill.';
    default:
      return null;
  }
}

/** A checkpointed history check is still running or waiting for the next attempt. */
export function isHistoryProgress(finding: { reason: string } | null): boolean {
  return (
    finding?.reason === 'removed_history_checking' ||
    finding?.reason === 'removed_history_incomplete'
  );
}
