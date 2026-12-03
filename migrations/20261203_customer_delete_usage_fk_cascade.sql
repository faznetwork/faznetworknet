-- Customer delete FK repair: converge the live usage FKs to ON DELETE CASCADE.
--
-- The live database still has ON DELETE SET NULL on
--   customer_usage_counters.customer_id  (NOT NULL, primary key)
--   customer_usage_daily.customer_id     (NOT NULL, part of primary key)
-- so deleting a customer failed with:
--   null value in column "customer_id" of relation "customer_usage_counters"
--   violates not-null constraint
-- db/schema.sql already declares both FKs as ON DELETE CASCADE; the live
-- database drifted from it. This migration converges the live constraints.
--
-- Idempotent: running it twice is a no-op. Each branch checks the current
-- constraint definition first (missing -> add; present but not CASCADE ->
-- drop + re-add; already CASCADE -> leave alone).
--
-- NOTE: reseller_ledger_entries.customer_id is ON DELETE RESTRICT on purpose
-- (finance protection) and is intentionally NOT changed here. Live check:
-- zero ledger rows carry a customer_id, so it blocks no delete today.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customer_usage_counters_customer_id_fkey') THEN
    ALTER TABLE public.customer_usage_counters
      ADD CONSTRAINT customer_usage_counters_customer_id_fkey
      FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;
  ELSIF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customer_usage_counters_customer_id_fkey' AND pg_get_constraintdef(oid) NOT LIKE '%ON DELETE CASCADE%') THEN
    ALTER TABLE public.customer_usage_counters DROP CONSTRAINT customer_usage_counters_customer_id_fkey;
    ALTER TABLE public.customer_usage_counters
      ADD CONSTRAINT customer_usage_counters_customer_id_fkey
      FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customer_usage_daily_customer_id_fkey') THEN
    ALTER TABLE public.customer_usage_daily
      ADD CONSTRAINT customer_usage_daily_customer_id_fkey
      FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;
  ELSIF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customer_usage_daily_customer_id_fkey' AND pg_get_constraintdef(oid) NOT LIKE '%ON DELETE CASCADE%') THEN
    ALTER TABLE public.customer_usage_daily DROP CONSTRAINT customer_usage_daily_customer_id_fkey;
    ALTER TABLE public.customer_usage_daily
      ADD CONSTRAINT customer_usage_daily_customer_id_fkey
      FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;
  END IF;
END $$;

COMMIT;
