'use strict';
// Applies migrations/20261207_package_change_mac_reset_requests.sql to the live database
// (DATABASE_URL from .env via dotenv).
// Same shape as scripts/apply-wallet-auto-renew-support-tickets-migration.js.
// Note: Render auto-applies the same DDL via db/schema.sql on startup
// (initializeDatabase runs schema.sql on every boot); this script is for a
// live database that has not picked up the schema.sql change yet.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('../db');

const EXPECTED_TABLES = ['package_change_requests', 'mac_reset_requests'];
const EXPECTED_INDEXES = [
  'idx_package_change_requests_pending_unique',
  'idx_package_change_requests_customer_created',
  'idx_mac_reset_requests_pending_unique',
  'idx_mac_reset_requests_customer_created'
];

async function main() {
  const file = path.join(__dirname, '..', 'migrations', '20261207_package_change_mac_reset_requests.sql');
  const sql = fs.readFileSync(file, 'utf8');
  if (!sql.includes('package_change_requests') || !sql.includes('mac_reset_requests')) {
    throw new Error('Migration file does not contain both request tables.');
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
    throw new Error('Request tables verification failed. Missing tables: ' + missingTables.join(','));
  }

  const indexes = await db.query(
    "SELECT indexname FROM pg_indexes " +
    "WHERE schemaname='public' AND indexname=ANY($1::varchar[])",
    [EXPECTED_INDEXES]
  );
  const foundIndexes = indexes.rows.map((row) => row.indexname);
  const missingIndexes = EXPECTED_INDEXES.filter((index) => !foundIndexes.includes(index));
  if (missingIndexes.length) {
    throw new Error('Request indexes verification failed. Missing indexes: ' + missingIndexes.join(','));
  }

  const checks = await db.query(
    "SELECT cls.relname AS table_name, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c " +
    "JOIN pg_class cls ON cls.oid=c.conrelid " +
    "WHERE c.conrelid=ANY(ARRAY['package_change_requests'::regclass,'mac_reset_requests'::regclass]) " +
    "AND c.contype='c' AND pg_get_constraintdef(c.oid) LIKE '%pending%'"
  );
  for (const table of EXPECTED_TABLES) {
    const check = checks.rows.find((row) => row.table_name === table && String(row.def || '').includes('pending') && String(row.def || '').includes('approved') && String(row.def || '').includes('rejected'));
    if (!check) {
      throw new Error(table + ' status CHECK verification failed. Expected a pending/approved/rejected CHECK.');
    }
  }

  console.log('[migration] package change + MAC reset requests applied.');
  console.log('[migration] tables: ' + foundTables.join(', '));
  console.log('[migration] indexes: ' + foundIndexes.join(', '));
  process.exit(0);
}

main().catch((error) => {
  console.error('[migration] FAILED:', error.message);
  process.exit(1);
});
