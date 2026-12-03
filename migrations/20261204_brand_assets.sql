BEGIN;

-- Brand assets (company logo, favicon, admin avatar, portal logo/banner)
-- stored permanently in PostgreSQL as bytea. Render's filesystem is
-- ephemeral: files written under public/uploads/branding/ vanished on every
-- redeploy/restart while the settings row kept the dead /uploads/... URL.
-- The settings row now keeps only the stable serving URL
-- /api/brand-media/<slot>.
CREATE TABLE IF NOT EXISTS public.brand_assets (
  id BIGSERIAL PRIMARY KEY,
  slot VARCHAR(32) NOT NULL CHECK (slot IN ('logo', 'favicon', 'admin_avatar', 'portal_logo', 'portal_banner', 'portal_banner_mobile')),
  mime TEXT NOT NULL,
  data BYTEA NOT NULL,
  size_bytes INT NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 2097152),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(slot)
);

COMMIT;
