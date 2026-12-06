-- Wallet top-up requests (2026-12-06).
-- Cash In top-ups whose TrxID has not arrived in the SMS logs yet are parked
-- here as 'pending' for admin approval instead of being credited. Never
-- auto-credit unverified funds: a request is credited only when an admin
-- approves it (or when the TrxID arrives and the customer tops up again
-- through the Cash In path, which credits directly). One TrxID can only ever
-- have one request (UNIQUE on trx_id).
-- Idempotent: every statement uses IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS wallet_topup_requests (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  trx_id VARCHAR(100) NOT NULL UNIQUE,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  method VARCHAR(20) CHECK (method IN ('bkash', 'nagad')),
  channel VARCHAR(20) CHECK (channel IN ('send_money', 'cash_in')),
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  otp_verified_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_by BIGINT NULL,
  reviewed_at TIMESTAMPTZ NULL,
  note TEXT NULL
);
