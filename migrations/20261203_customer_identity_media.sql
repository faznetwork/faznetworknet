BEGIN;

-- Customer identity media (profile photo + NID front/back) stored permanently
-- in PostgreSQL as bytea. Render's filesystem is ephemeral: files written
-- under public/uploads/customers/ vanished on every redeploy/restart while
-- the customers row kept the dead /uploads/... URL. The customers row now
-- keeps only the stable serving URL /api/customers/<id>/media/<slot>.
CREATE TABLE IF NOT EXISTS public.customer_identity_media (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  slot VARCHAR(20) NOT NULL CHECK (slot IN ('photo', 'nid_front', 'nid_back')),
  mime TEXT NOT NULL,
  data BYTEA NOT NULL,
  size_bytes INT NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 2097152),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(customer_id, slot)
);
CREATE INDEX IF NOT EXISTS idx_customer_identity_media_customer ON public.customer_identity_media(customer_id);

COMMIT;
