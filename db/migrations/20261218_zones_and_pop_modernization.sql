-- Phase 1: System-Wide Master Zones / Areas & POP Modernization
-- Idempotent migration: safe to re-run. Does NOT drop tables/columns or alter historical financial records.

-- 1. Tenant-scoped master Zones / Areas table
CREATE TABLE IF NOT EXISTS public.zones (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  pop_id INTEGER NULL REFERENCES public.pops(id) ON DELETE SET NULL,
  name VARCHAR(100) NOT NULL,
  code VARCHAR(32) NULL,
  notes TEXT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_zones_tenant_lower_name
  ON public.zones (tenant_id, LOWER(name));

CREATE INDEX IF NOT EXISTS idx_zones_tenant_pop
  ON public.zones (tenant_id, pop_id);

CREATE INDEX IF NOT EXISTS idx_zones_tenant_active
  ON public.zones (tenant_id, is_active, name);

-- 2. Modernize public.pops with ownership type and optional OLT / Router references
ALTER TABLE public.pops
  ADD COLUMN IF NOT EXISTS pop_type VARCHAR(20) NOT NULL DEFAULT 'own';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'pops_pop_type_check' AND conrelid = 'public.pops'::regclass
  ) THEN
    ALTER TABLE public.pops
      ADD CONSTRAINT pops_pop_type_check CHECK (pop_type IN ('own', 'reseller'));
  END IF;
END $$;

ALTER TABLE public.pops
  ADD COLUMN IF NOT EXISTS olt_id BIGINT NULL;

ALTER TABLE public.pops
  ADD COLUMN IF NOT EXISTS router_id BIGINT NULL;

CREATE INDEX IF NOT EXISTS idx_pops_tenant_type
  ON public.pops (tenant_id, pop_type, status);

CREATE INDEX IF NOT EXISTS idx_pops_olt_id
  ON public.pops (tenant_id, olt_id) WHERE olt_id IS NOT NULL;

-- Backfill existing Reseller POPs cleanly
UPDATE public.pops
SET pop_type = 'reseller'
WHERE reseller_id IS NOT NULL AND pop_type <> 'reseller';

-- 3. Add nullable zone_id to customers, hotspot_vouchers, and connection_requests
ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS zone_id INTEGER NULL REFERENCES public.zones(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_customers_tenant_zone
  ON public.customers (tenant_id, zone_id) WHERE zone_id IS NOT NULL;

ALTER TABLE public.hotspot_vouchers
  ADD COLUMN IF NOT EXISTS zone_id INTEGER NULL REFERENCES public.zones(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_hotspot_vouchers_tenant_zone
  ON public.hotspot_vouchers (tenant_id, zone_id) WHERE zone_id IS NOT NULL;

ALTER TABLE public.connection_requests
  ADD COLUMN IF NOT EXISTS zone_id INTEGER NULL REFERENCES public.zones(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_connection_requests_tenant_zone
  ON public.connection_requests (tenant_id, zone_id) WHERE zone_id IS NOT NULL;

-- 4. Relax pop_hotspot_bindings so shared-router Hotspot works without mandatory ip_pool / server
DO $$
BEGIN
  IF to_regclass('public.pop_hotspot_bindings') IS NOT NULL THEN
    ALTER TABLE public.pop_hotspot_bindings
      ALTER COLUMN ip_pool DROP NOT NULL;
    ALTER TABLE public.pop_hotspot_bindings
      ALTER COLUMN hotspot_server SET DEFAULT 'all';
  END IF;
END $$;
