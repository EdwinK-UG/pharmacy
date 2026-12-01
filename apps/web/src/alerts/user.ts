import { actorId } from '../auth/session.js';

/**
 * The person whose notification centre and preferences the UI shows: whoever is signed in. Read
 * state and preferences are stored per user id in the ledger, so each person has their own. While
 * the till is locked nobody is signed in and this throws, which pauses the alerts engine.
 */
export const currentUserId = actorId;
