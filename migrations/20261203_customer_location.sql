BEGIN;

-- Customer installation location: GPS coordinates picked from Google Maps
-- in the Add Customer form (or pasted as a Maps link). NULL until a pin is
-- saved; the profile page and Customer 360 open Google Maps to the pin.
ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION NULL,
  ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION NULL,
  ADD COLUMN IF NOT EXISTS location_url TEXT NULL;

COMMIT;
