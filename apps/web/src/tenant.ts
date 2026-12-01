/**
 * The single source of the active pharmacy's identity in the UI: the Ed25519-verified licence
 * (M11, PLAN §14.2). The build-time `brand/*.json` stand-in used in M01–M10 is gone: a brand pack
 * has no identity fields. See `licence/store.ts`.
 */
export {
  getActiveTenantIdentity,
  useTenantIdentity,
  UNLICENSED_IDENTITY,
} from './licence/store.js';
