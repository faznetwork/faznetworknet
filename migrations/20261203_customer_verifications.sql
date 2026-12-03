BEGIN;

-- Customer contact verification: 6-digit codes sent by WhatsApp (phone) or
-- email before a customer can be created. Codes are never stored in plain
-- text (HMAC-SHA256 only); a successful check issues a single-use token
-- (sha256 only) that create/update consume to set the verified_at stamps.
CREATE TABLE IF NOT EXISTS public.customer_verifications (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NULL,
  channel VARCHAR(10) NOT NULL CHECK (channel IN ('whatsapp', 'email')),
  target TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  verification_token_hash TEXT NULL,
  token_expires_at TIMESTAMPTZ NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  consumed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_customer_verifications_target ON public.customer_verifications (channel, target, created_at DESC);

ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS phone_verified_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ NULL;

COMMIT;
