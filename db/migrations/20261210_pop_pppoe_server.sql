-- FAZ NETWORK | POP PPPoE Server / Interface (optional, nullable)
-- Adds optional PPPoE Server and PPPoE Interface columns to pops so a POP can
-- pin a dedicated PPPoE server (populated from live MikroTik data) or leave
-- them NULL to share the ISP Owner's main PPPoE server.
-- Forward-only additive migration. Safe to re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '90s';
SELECT pg_advisory_xact_lock(hashtext('faznetwork:pop-pppoe-server:v1'));

DO $preflight$
BEGIN
  IF to_regclass('public.pops') IS NULL THEN
    RAISE EXCEPTION 'POP PPPoE server migration aborted: public.pops does not exist.';
  END IF;
END
$preflight$;

ALTER TABLE public.pops
  ADD COLUMN IF NOT EXISTS pppoe_server VARCHAR(100),
  ADD COLUMN IF NOT EXISTS pppoe_interface VARCHAR(100);

DO $verify$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='pops'
      AND column_name='pppoe_server' AND udt_name='varchar'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='pops'
      AND column_name='pppoe_interface' AND udt_name='varchar'
  ) THEN
    RAISE EXCEPTION 'POP PPPoE server migration verification failed: required columns are missing.';
  END IF;
END
$verify$;

COMMIT;

-- Read-only verification:
-- SELECT id,name,pppoe_enabled,pppoe_ip_pool,pppoe_server,pppoe_interface,vlan_id
-- FROM public.pops ORDER BY id;
