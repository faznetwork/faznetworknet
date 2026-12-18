-- DB-first cache columns on router_devices for zero-router-hammering Network UI & POP dropdowns.
ALTER TABLE public.router_devices
  ADD COLUMN IF NOT EXISTS resource_cache_json JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.router_devices
  ADD COLUMN IF NOT EXISTS resource_cached_at TIMESTAMPTZ NULL;

ALTER TABLE public.router_devices
  ADD COLUMN IF NOT EXISTS telemetry_json JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.router_devices
  ADD COLUMN IF NOT EXISTS telemetry_cached_at TIMESTAMPTZ NULL;
