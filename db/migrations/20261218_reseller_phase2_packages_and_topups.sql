-- Phase 2: Per-Reseller Allowed Packages & Wholesale Rates + Reseller Top-Up Requests
-- Idempotent migration: safe to re-run. Does NOT alter historical GL entries or balances.

-- 1. Tenant-scoped per-reseller allowed packages & wholesale rate overrides
CREATE TABLE IF NOT EXISTS public.reseller_allowed_packages (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  reseller_id INTEGER NOT NULL,
  service_type VARCHAR(16) NOT NULL CHECK (service_type IN ('pppoe', 'hotspot')),
  package_key VARCHAR(120) NOT NULL,
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  wholesale_price NUMERIC(14,2) NULL CHECK (wholesale_price IS NULL OR wholesale_price >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_reseller_allowed_packages_key
  ON public.reseller_allowed_packages (tenant_id, reseller_id, service_type, LOWER(package_key));

CREATE INDEX IF NOT EXISTS idx_reseller_allowed_packages_lookup
  ON public.reseller_allowed_packages (tenant_id, reseller_id, service_type, is_enabled);

-- 2. Tenant-scoped reseller wallet top-up / receivable settlement requests
CREATE TABLE IF NOT EXISTS public.reseller_topup_requests (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  reseller_id INTEGER NOT NULL,
  request_type VARCHAR(24) NOT NULL DEFAULT 'wallet_topup' CHECK (request_type IN ('wallet_topup', 'receivable_settlement')),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  payment_method VARCHAR(60) NOT NULL,
  reference_code VARCHAR(120) NULL,
  notes TEXT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  admin_note TEXT NULL,
  reviewed_by VARCHAR(100) NULL,
  reviewed_at TIMESTAMPTZ NULL,
  ledger_entry_id BIGINT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_reseller_topup_requests_tenant_status
  ON public.reseller_topup_requests (tenant_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_reseller_topup_requests_reseller
  ON public.reseller_topup_requests (tenant_id, reseller_id, created_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='resellers') THEN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reseller_allowed_packages_reseller_fkey' AND conrelid = 'public.reseller_allowed_packages'::regclass) THEN
      ALTER TABLE public.reseller_allowed_packages
        ADD CONSTRAINT reseller_allowed_packages_reseller_fkey FOREIGN KEY (reseller_id) REFERENCES public.resellers(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reseller_topup_requests_reseller_fkey' AND conrelid = 'public.reseller_topup_requests'::regclass) THEN
      ALTER TABLE public.reseller_topup_requests
        ADD CONSTRAINT reseller_topup_requests_reseller_fkey FOREIGN KEY (reseller_id) REFERENCES public.resellers(id) ON DELETE CASCADE;
    END IF;
  END IF;
END $$;
