-- OLT multi-vendor management + auto-match + Customer 360 live telemetry.
-- Idempotent: CREATE TABLE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS only.
-- This migration intentionally does NOT recreate the retired olt_telemetry
-- table (dropped 2026-10-25). ONU observations live in olt_onu_inventory;
-- the customers ONU cache columns already exist and are only updated for
-- customers matched by the auto-match rules.

CREATE TABLE IF NOT EXISTS olt_onu_inventory (
  id BIGSERIAL PRIMARY KEY,
  olt_device_id BIGINT NOT NULL REFERENCES network_devices(id) ON DELETE CASCADE,
  onu_id VARCHAR(160) NOT NULL,
  pon_port VARCHAR(100),
  onu_mac MACADDR,
  onu_serial VARCHAR(150),
  status VARCHAR(20) NOT NULL DEFAULT 'unknown'
    CHECK (status IN ('online', 'offline', 'los', 'power_off', 'unknown')),
  rx_power_dbm NUMERIC(6,2),
  tx_power_dbm NUMERIC(6,2),
  learned_macs JSONB NOT NULL DEFAULT '[]'::jsonb,
  observed_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (olt_device_id, onu_id)
);
CREATE INDEX IF NOT EXISTS idx_olt_onu_inventory_device_observed
  ON olt_onu_inventory (olt_device_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_olt_onu_inventory_onu_mac
  ON olt_onu_inventory (onu_mac);

ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS connection_mode VARCHAR(20) NOT NULL DEFAULT 'direct'
  CHECK (connection_mode IN ('direct', 'via_mikrotik'));
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS snmp_version VARCHAR(10) NOT NULL DEFAULT 'v2c'
  CHECK (snmp_version IN ('v2c', 'v3'));
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS snmp_port INTEGER
  CHECK (snmp_port IS NULL OR snmp_port BETWEEN 1 AND 65535);
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS snmp_community_encrypted TEXT;
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS technology VARCHAR(10)
  CHECK (technology IN ('epon', 'gpon'));
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS oid_overrides JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS last_test_at TIMESTAMPTZ;
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS last_test_status VARCHAR(40);
ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS last_test_message TEXT;
