-- Panel-master Hotspot Server Profiles (tenant-scoped, offline-resilient).
CREATE TABLE IF NOT EXISTS public.hotspot_server_profiles (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  name VARCHAR(100) NOT NULL,
  router_id VARCHAR(100),
  hotspot_address VARCHAR(64) NOT NULL DEFAULT '',
  dns_name VARCHAR(255) NOT NULL DEFAULT '',
  html_directory VARCHAR(255) NOT NULL DEFAULT '',
  html_directory_override VARCHAR(255) NOT NULL DEFAULT '',
  login_by TEXT NOT NULL DEFAULT 'mac,http-pap,http-chap,cookie',
  http_cookie_lifetime VARCHAR(64) NOT NULL DEFAULT '3d',
  http_proxy VARCHAR(64) NOT NULL DEFAULT '',
  smtp_server VARCHAR(64) NOT NULL DEFAULT '',
  mac_auth_password VARCHAR(255) NOT NULL DEFAULT '',
  ssl_certificate VARCHAR(255) NOT NULL DEFAULT 'none',
  trial_uptime_limit VARCHAR(64) NOT NULL DEFAULT '',
  trial_uptime_reset VARCHAR(64) NOT NULL DEFAULT '',
  trial_user_profile VARCHAR(100) NOT NULL DEFAULT '',
  split_user_domain BOOLEAN NOT NULL DEFAULT FALSE,
  use_radius BOOLEAN NOT NULL DEFAULT FALSE,
  radius_accounting BOOLEAN NOT NULL DEFAULT FALSE,
  radius_default_domain VARCHAR(255) NOT NULL DEFAULT '',
  radius_location_id VARCHAR(255) NOT NULL DEFAULT '',
  radius_location_name VARCHAR(255) NOT NULL DEFAULT '',
  radius_mac_format VARCHAR(64) NOT NULL DEFAULT '',
  radius_interim_update VARCHAR(64) NOT NULL DEFAULT 'received',
  nas_port_type VARCHAR(64) NOT NULL DEFAULT '',
  rate_limit VARCHAR(128) NOT NULL DEFAULT '',
  sync_status VARCHAR(24) NOT NULL DEFAULT 'synced',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_hotspot_server_profiles_tenant_name
  ON public.hotspot_server_profiles (tenant_id, LOWER(name));
CREATE INDEX IF NOT EXISTS idx_hotspot_server_profiles_tenant
  ON public.hotspot_server_profiles (tenant_id, id ASC);
