-- DawaTill marketing site: the activation-request form (apps/site/functions/api/activation-request.ts).
-- Apply once to the D1 database bound to the Pages project as `DB`:
--   wrangler d1 execute <database-name> --remote --file=apps/site/migrations/0001_activation_requests.sql
-- or paste it into  Cloudflare dashboard > Storage & databases > D1 > <database> > Console.
-- Business contact data only. No patient or customer data is ever stored here.

CREATE TABLE IF NOT EXISTS activation_requests (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  reference       TEXT    NOT NULL UNIQUE,           -- shown to the visitor, e.g. DT-261202-K7QH
  created_at      TEXT    NOT NULL,                  -- ISO 8601 UTC
  status          TEXT    NOT NULL DEFAULT 'new',    -- new | contacted | licensed | closed (set by hand)
  request_code    TEXT    NOT NULL,                  -- the DAWA-REQ-... code, signature verified
  code_device_id  TEXT,                              -- device id read from the verified code
  code_licence_id TEXT,                              -- licence hint inside the code, if any
  pharmacy_name   TEXT    NOT NULL,
  town            TEXT    NOT NULL,
  district        TEXT    NOT NULL,
  contact_name    TEXT    NOT NULL,
  phone           TEXT    NOT NULL,
  email           TEXT    NOT NULL,
  nda_licence_no  TEXT,
  computers       INTEGER NOT NULL,
  heard_from      TEXT,
  notes           TEXT,
  consent         INTEGER NOT NULL,                  -- always 1: the form requires the tick
  logo_type       TEXT,                              -- image/png | image/jpeg | image/webp, when a logo was sent
  logo_bytes      INTEGER,                           -- its size
  logo_stored     INTEGER NOT NULL DEFAULT 0,        -- 1 once it is in the private R2 bucket (key = reference)
  notified        INTEGER NOT NULL DEFAULT 0,        -- 1 once the owner e-mail was accepted for delivery
  notify_error    TEXT                               -- why the e-mail did not go (the row is kept anyway)
);

CREATE INDEX IF NOT EXISTS idx_activation_requests_created ON activation_requests (created_at);
CREATE INDEX IF NOT EXISTS idx_activation_requests_status ON activation_requests (status, created_at);
CREATE INDEX IF NOT EXISTS idx_activation_requests_email ON activation_requests (email);
