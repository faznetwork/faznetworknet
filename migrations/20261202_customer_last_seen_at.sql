BEGIN;

-- Customer 360 offline duration: last time the customer was observed online.
-- Stamped by the PPPoE live-session ingest (controllers/pppoeController.js
-- ingestLiveSessions) for every username present in a real session snapshot.
-- NULL until the customer is first seen online after this migration; the
-- 360 modal shows plain "Offline" while it is NULL (no time is invented).
ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NULL;

CREATE INDEX IF NOT EXISTS idx_customers_last_seen_at
  ON public.customers (last_seen_at DESC)
  WHERE last_seen_at IS NOT NULL;

COMMIT;
