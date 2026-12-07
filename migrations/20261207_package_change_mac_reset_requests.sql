-- Package change requests + MAC reset requests (2026-12-07).
-- Idempotent: safe to re-run on an existing database.
-- Render auto-applies this via db/schema.sql on startup; run
-- scripts/apply-package-change-mac-reset-requests-migration.js to apply it
-- to a live database that has not picked up the schema.sql change yet.
--
-- Package change requests are MANUAL ONLY: submitting one never changes
-- the customer's package, profile, monthly bill, or MikroTik state. An
-- admin approves it (which runs the existing package-change sequence) or
-- rejects it with a reason. MAC reset requests are the same shape, gated
-- in Self-Care by a WhatsApp OTP; an admin approve clears the locked
-- caller-id / MAC lock with the existing MAC-unlock sequence.

-- Feature 1: package change requests (pending -> approved / rejected).
CREATE TABLE IF NOT EXISTS package_change_requests (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  current_package_id BIGINT REFERENCES packages(id) ON DELETE SET NULL,
  requested_package_id BIGINT REFERENCES packages(id) ON DELETE SET NULL,
  note TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  admin_note TEXT,
  reviewed_by VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);

-- One pending package change request per customer (DB-level duplicate
-- prevention; the API also checks before inserting and maps a unique
-- violation to 409).
CREATE UNIQUE INDEX IF NOT EXISTS idx_package_change_requests_pending_unique
  ON package_change_requests(customer_id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS idx_package_change_requests_customer_created
  ON package_change_requests(customer_id, created_at DESC);

-- Feature 2: MAC reset / router change requests (pending -> approved / rejected).
CREATE TABLE IF NOT EXISTS mac_reset_requests (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  note TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  admin_note TEXT,
  reviewed_by VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);

-- One pending MAC reset request per customer (same duplicate prevention).
CREATE UNIQUE INDEX IF NOT EXISTS idx_mac_reset_requests_pending_unique
  ON mac_reset_requests(customer_id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS idx_mac_reset_requests_customer_created
  ON mac_reset_requests(customer_id, created_at DESC);
