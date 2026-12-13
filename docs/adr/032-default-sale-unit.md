# ADR-032: The unit a pick adds at the till (strip by default)

- **Status:** Accepted (owner decision 2026-12-13)
- **Date:** 2026-12-13
- **Milestone:** Phase 2 follow-up (owner answers of 2026-12-13)
- **PLAN references:** §13 (the core enforces the rules); ADR-025 §2 (ops are validated on every
  device)

## Context

Until now a product picked from the search list at the till went into the cart as its biggest
unit, the whole pack. At most counters tablets sell by the strip, so staff changed the unit on
almost every line.

The owner's answer: "The default setting should be a strip, like strips of tablets. They usually
have like 10 tablets in them." The size of a strip differs from product to product (10, 12, 14),
so it cannot be one number for the whole pharmacy.

## Decision

1. A new setting, `pos.defaultSaleUnit`, says which unit a pick adds: `strip` (default), `pack`
   or `single`. The owner changes it in Settings, under "Selling at the till".
2. The strip is found from the product's own units: the smallest unit that holds more than one
   base unit and is not the whole pack. Each product keeps its own strip size.
3. Quick add fills in a strip of 10 (owner: "Quick add should use 10"); the person can change or
   clear it. When the product comes from the drug register, the register's own pack is used
   instead. When 10 does not fit the pack (a pack of 10, or of 15), no separate strip is added and
   the form says so, rather than refusing to save. A strip size the person types must still fit.
4. A product with no such unit (only a pack, or pack and tablet) adds the whole pack, as before.
   A unit that cannot be sold on its own (`splittable` false on a bigger unit) is never picked;
   the whole pack is used instead.
5. A scanned barcode still adds the whole pack, and so does "Sell from the next batch". The unit
   can be changed on any cart line as before.
6. The search list shows the price of the unit a pick will add.

## Consequences

- The default needs no op: a ledger with no `pos.defaultSaleUnit` row behaves as `strip`.
- The key is new, so `setting.changed` for it is refused by older app versions (unknown setting
  key). Update every device before the owner changes the setting. Sync stays off in production
  (`SYNC_ENABLED` false), so today this only matters for a ledger opened on an older version.
- No new op type; `OP_SCHEMA_VERSION` stays 1.
- Follow-up idea: a scan could add the unit its barcode belongs to. The till's catalogue does not
  load a barcode's unit level today.
