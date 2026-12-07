'use strict';
// Applies migrations/20261207_olt_multivendor_automatch.sql to the live database
// (DATABASE_URL from .env via dotenv).
// Same shape as scripts/apply-package-change-mac-reset-requests-migration.js.
// Note: Render auto-applies the same DDL via db/schema.sql on startup
// (initializeDatabase runs schema.sql on every boot); this script is for a
// live database that has not picked up the schema.sql change yet.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('../db');

const EXPECTED_TABLES = ['olt_onu_inventory'];
const EXPECTED_INDEXES = [
  'idx_olt_onu_inventory_device_observed',
  'idx_olt_onu_inventory_onu_mac'
];
const EXPECTED_COLUMNS = [
  'connection_mode',
  'snmp_version',
  'snmp_port',
  'snmp_community_encrypted',
  'technology',
  'oid_overrides',
  'last_test_at',
  'last_test_status',
  'last_test_message'
];

async function main() {
  const file = path.join(__dirname, '..', 'migrations', '20261207_olt_multivendor_automatch.sql');
  const sql = fs.readFileSync(file, 'utf8');
  if (!sql.includes('olt_onu_inventory') || !sql.includes('connection_mode')) {
    throw new Error('Migration file does not contain the OLT inventory table and device columns.');
  }
  if (/olt_telemetry/i.test(sql)) {
    throw new Error('Migration must not recreate the retired olt_telemetry table.');
  }
  await db.query(sql);

  const tables = await db.query(
    "SELECT table_name FROM information_schema.tables " +
    "WHERE table_schema='public' AND table_name=ANY($1::varchar[]) ORDER BY table_name",
    [EXPECTED_TABLES]
  );
  const foundTables = tables.rows.map((row) => row.table_name);
  const missingTables = EXPECTED_TABLES.filter((table) => !foundTables.includes(table));
  if (missingTables.length) {
    throw new Error('OLT tables verification failed. Missing tables: ' + missingTables.join(','));
  }

  const indexes = await db.query(
    "SELECT indexname FROM pg_indexes " +
    "WHERE schemaname='public' AND indexname=ANY($1::varchar[])",
    [EXPECTED_INDEXES]
  );
  const foundIndexes = indexes.rows.map((row) => row.indexname);
  const missingIndexes = EXPECTED_INDEXES.filter((index) => !foundIndexes.includes(index));
  if (missingIndexes.length) {
    throw new Error('OLT indexes verification failed. Missing indexes: ' + missingIndexes.join(','));
  }

  const columns = await db.query(
    "SELECT column_name FROM information_schema.columns " +
    "WHERE table_schema='public' AND table_name='network_devices' AND column_name=ANY($1::varchar[])",
    [EXPECTED_COLUMNS]
  );
  const foundColumns = columns.rows.map((row) => row.column_name);
  const missingColumns = EXPECTED_COLUMNS.filter((column) => !foundColumns.includes(column));
  if (missingColumns.length) {
    throw new Error('network_devices columns verification failed. Missing columns: ' + missingColumns.join(','));
  }

  console.log('[migration] OLT multi-vendor auto-match applied.');
  console.log('[migration] tables: ' + foundTables.join(', '));
  console.log('[migration] indexes: ' + foundIndexes.join(', '));
  console.log('[migration] network_devices columns: ' + foundColumns.join(', '));
  process.exit(0);
}

main().catch((error) => {
  console.error('[migration] FAILED:', error.message);
  process.exit(1);
});
