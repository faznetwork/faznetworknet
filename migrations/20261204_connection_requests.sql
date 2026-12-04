-- New Connection Request leads (public /new-connection form).
-- Idempotent: safe to re-run on an existing database.
CREATE TABLE IF NOT EXISTS connection_requests (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(150) NOT NULL,
  phone VARCHAR(20) NOT NULL,
  address TEXT NOT NULL,
  area VARCHAR(150) NOT NULL,
  package_id BIGINT REFERENCES packages(id) ON DELETE SET NULL,
  package_name VARCHAR(120) NOT NULL,
  package_speed VARCHAR(100),
  package_price NUMERIC(12,2),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','contacted','installed','cancelled')),
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_connection_requests_status_created ON connection_requests(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_connection_requests_phone ON connection_requests(phone);
