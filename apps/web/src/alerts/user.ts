/**
 * The person whose notification centre and preferences the UI shows. A stand-in until M10 gives
 * every user a login: preferences and read state are already stored per user id in the ledger,
 * so switching to the signed-in user is a one-line change.
 */
export const CURRENT_USER_ID = 'usr-owner';
