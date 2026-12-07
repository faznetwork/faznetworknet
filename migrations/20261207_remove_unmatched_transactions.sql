-- Remove `unmatched` transactions: raw-SMS inbox + cleanup (one-off).
--
-- Run once via scripts/apply-remove-unmatched-transactions-migration.js.
-- Idempotent: safe to run twice.
--
-- Order matters:
--   (1) create mfs_sms_inbox (same DDL as db/schema.sql);
--   (2) migrate every claimable unmatched row INTO mfs_sms_inbox first, so
--       a TrxID + amount that could still be claimed survives as a raw-SMS
--       row (ON CONFLICT (trx_id) DO NOTHING — an SMS recorded by the new
--       webhook already wins). A row with no usable TrxID cannot be claimed
--       and is not migrated; it is deleted by step (4) below.
--   (3) delete any `duplicate`-status rows first, so the narrowed CHECK in
--       step (5) cannot fail on them. `duplicate` was a dead value: never
--       INSERTed as a status anywhere; the real dedup is the trx_id UNIQUE
--       constraint plus the webhook's duplicate_ignored early return.
--   (4) delete ONLY `status='unmatched'` transactions rows, guarded so a
--       row linked to a voucher payment or a reconciliation audit row is
--       never removed (an unmatched row has neither, but the guard makes
--       the DELETE safe even if that invariant ever breaks). Verified rows
--       ('processed', 'PAID') and in-flight rows ('processing') are never
--       touched, and neither are admin-recorded cash payments (status
--       'PAID') or wallet ledger entries (the ledger references TrxIDs as
--       plain text, not a foreign key, so deleting an unmatched row cannot
--       break it — and the TrxID stays reserved in the ledger).
--   (5) narrow the transactions status CHECK to the verified states only.
--       Runs last, after every `unmatched`/`duplicate` row is gone.
-- The DELETEs live ONLY here, never in db/schema.sql: data deletion on
-- every boot is the wrong place for a one-off cleanup.

CREATE TABLE IF NOT EXISTS mfs_sms_inbox (
  id BIGSERIAL PRIMARY KEY,
  trx_id VARCHAR(100) NOT NULL UNIQUE,
  channel VARCHAR(20),
  sender_phone VARCHAR(40),
  amount NUMERIC(12,2) NOT NULL,
  reference_user VARCHAR(100),
  service_type VARCHAR(20),
  raw_sms TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  claimed_at TIMESTAMPTZ,
  claimed_by VARCHAR(100),
  claim_flow VARCHAR(40),
  transaction_id BIGINT REFERENCES transactions(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_mfs_sms_inbox_phone_lookup
  ON mfs_sms_inbox(channel, sender_phone, amount, received_at);
CREATE INDEX IF NOT EXISTS idx_mfs_sms_inbox_claimed
  ON mfs_sms_inbox(claimed_at) WHERE claimed_at IS NULL;

INSERT INTO mfs_sms_inbox(channel,trx_id,sender_phone,amount,reference_user,service_type,raw_sms,received_at)
SELECT channel,UPPER(TRIM(trx_id)),sender_phone,amount,reference_user,service_type,raw_sms,created_at
FROM transactions
WHERE LOWER(TRIM(status))='unmatched'
  AND trx_id IS NOT NULL AND TRIM(trx_id)<>''
ON CONFLICT (trx_id) DO NOTHING;

DELETE FROM transactions WHERE LOWER(TRIM(status))='duplicate';

DELETE FROM transactions
WHERE LOWER(TRIM(status))='unmatched'
  AND NOT EXISTS (SELECT 1 FROM hotspot_voucher_payments WHERE transaction_id = transactions.id)
  AND NOT EXISTS (SELECT 1 FROM payment_reconciliation_audit WHERE transaction_id = transactions.id);

ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_status_check;
ALTER TABLE transactions ADD CONSTRAINT transactions_status_check CHECK(status IN ('processed','PAID','processing'));
