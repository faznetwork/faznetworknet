BEGIN;

-- Customer identity verification: customer photo + NID front/back photos.
-- URLs are written by POST /api/customers/:id/identity-photos (files live
-- under public/uploads/customers/). NULL until a photo is uploaded; the
-- 360 views show initials/text fallback while NULL (no image is invented).
ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS photo_url TEXT NULL,
  ADD COLUMN IF NOT EXISTS nid_front_url TEXT NULL,
  ADD COLUMN IF NOT EXISTS nid_back_url TEXT NULL;

COMMIT;
