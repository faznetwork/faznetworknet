-- Wallet auto-renew opt-in + customer support tickets (2026-12-07).
-- Idempotent: safe to re-run on an existing database.
-- Render auto-applies this via db/schema.sql on startup; run
-- scripts/apply-wallet-auto-renew-support-tickets-migration.js to apply it
-- to a live database that has not picked up the schema.sql change yet.

-- Feature 1: opt-in auto-renew from wallet (default OFF).
ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS wallet_auto_renew BOOLEAN NOT NULL DEFAULT FALSE;

-- Feature 2: link staff/customer tickets to the customer row + an admin note.
ALTER TABLE support_tickets
  ADD COLUMN IF NOT EXISTS customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL;
ALTER TABLE support_tickets
  ADD COLUMN IF NOT EXISTS admin_note TEXT;

-- Widen the category CHECK to include the customer-facing categories
-- alongside the existing staff categories. The old CHECK is auto-named
-- support_tickets_category_check; drop any category CHECK that does not
-- already allow the new categories, then add the widened one (named, so
-- re-running this migration is a no-op).
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.conrelid = 'support_tickets'::regclass
      AND c.contype = 'c'
      AND a.attname = 'category'
      AND pg_get_constraintdef(c.oid) NOT LIKE '%red_light_los%'
  LOOP
    EXECUTE 'ALTER TABLE support_tickets DROP CONSTRAINT ' || quote_ident(r.conname);
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'support_tickets'::regclass
      AND conname = 'support_tickets_category_check'
      AND pg_get_constraintdef(oid) LIKE '%red_light_los%'
  ) THEN
    ALTER TABLE support_tickets ADD CONSTRAINT support_tickets_category_check
      CHECK (category IN ('general','software','website','red_light_los','slow_speed','no_internet','router_wifi_setup','billing_other'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_support_tickets_customer_created
  ON support_tickets(customer_id, created_at DESC);
