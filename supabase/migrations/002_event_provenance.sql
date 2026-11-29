-- 002: provenance for Proof Ledger rows. Existing rows were written by the server routes, so they default to
-- source = 'server'. Only the server marks rows verified; browser-reported rows are verified = false.
ALTER TABLE arena_events ADD COLUMN IF NOT EXISTS source varchar(16) NOT NULL DEFAULT 'server';
ALTER TABLE arena_events ADD COLUMN IF NOT EXISTS verified boolean NOT NULL DEFAULT false;

-- One ledger row per on-chain transaction signature (NULL signatures stay allowed).
DELETE FROM arena_events a
USING arena_events b
WHERE a.tx_signature IS NOT NULL
  AND a.tx_signature = b.tx_signature
  AND a.created_at > b.created_at;
CREATE UNIQUE INDEX IF NOT EXISTS arena_events_tx_signature_key ON arena_events (tx_signature);

-- Keep the public ledger small: details payloads are capped at ~4 KB (existing rows are not re-checked).
ALTER TABLE arena_events DROP CONSTRAINT IF EXISTS arena_events_details_size;
ALTER TABLE arena_events ADD CONSTRAINT arena_events_details_size CHECK (pg_column_size(details) <= 4096) NOT VALID;
