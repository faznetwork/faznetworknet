-- Customer Wallet ledger (2026-12-06).
-- Append-only financial history for the FazNetworkNet Customer Wallet System.
-- Amounts are ALWAYS positive NUMERIC(12,2) taka; the `type` indicates direction
-- (same convention as the reseller finance ledger). The ledger must never be
-- deleted: billing/payment history is never cleaned up.
-- Idempotent: every statement uses IF NOT EXISTS / OR REPLACE / DROP IF EXISTS.

CREATE TABLE IF NOT EXISTS customer_wallet_transactions (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  type VARCHAR(20) NOT NULL CHECK (type IN ('topup', 'renewal_debit', 'admin_credit', 'admin_debit', 'refund', 'referral_bonus')),
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  balance_after NUMERIC(12,2) NOT NULL CHECK (balance_after >= 0),
  reference_trx_id VARCHAR(100) NULL,
  note TEXT NULL,
  created_by VARCHAR(100) NULL,
  idempotency_key VARCHAR(120) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE customer_wallet_transactions ADD COLUMN IF NOT EXISTS renewal_result JSONB;
ALTER TABLE customer_wallet_transactions ALTER COLUMN tenant_id DROP DEFAULT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS pending_pgw_sync TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS pgw_retry_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_pending_pgw_sync ON customers(tenant_id, pgw_retry_at)
  WHERE pending_pgw_sync IS NOT NULL;

-- One TrxID tops up one wallet row only (replay protection for topupWithTrx).
CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_wallet_tx_ref
  ON customer_wallet_transactions (reference_trx_id)
  WHERE reference_trx_id IS NOT NULL;

-- One idempotency key per customer only (replay protection for renew/admin).
CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_wallet_tx_idem
  ON customer_wallet_transactions (customer_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_customer_wallet_tx_tenant_id
  ON customer_wallet_transactions (tenant_id);

CREATE INDEX IF NOT EXISTS idx_customer_wallet_tx_customer_created
  ON customer_wallet_transactions (customer_id, created_at DESC);

ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS wallet_balance NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (wallet_balance >= 0);

-- Also cover installations where an earlier migration created an unconstrained balance.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='customers'::regclass
                 AND conname='customers_wallet_balance_check') THEN
    ALTER TABLE customers ADD CONSTRAINT customers_wallet_balance_check CHECK (wallet_balance >= 0) NOT VALID;
  END IF;
END;
$$;

-- Append-only ledger: reject any UPDATE or DELETE (reseller ledger pattern).
CREATE OR REPLACE FUNCTION customer_wallet_ledger_reject_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'customer_wallet_transactions is append-only';
END;
$$;

DROP TRIGGER IF EXISTS trg_customer_wallet_ledger_append_only ON customer_wallet_transactions;
CREATE TRIGGER trg_customer_wallet_ledger_append_only
  BEFORE UPDATE OR DELETE ON customer_wallet_transactions
  FOR EACH ROW EXECUTE FUNCTION customer_wallet_ledger_reject_mutation();
