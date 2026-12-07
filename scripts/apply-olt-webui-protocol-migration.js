'use strict';
// Applies migrations/20261207_olt_webui_protocol.sql to the live database
// (DATABASE_URL from .env via dotenv).
// Same shape as scripts/apply-olt-multivendor-automatch-migration.js.
// Note: Render auto-applies the same DDL via db/schema.sql on startup
// (initializeDatabase runs schema.sql on every boot); this script is for a
// live database that has not picked up the schema.sql change yet.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('../db');

const EXPECTED_COLUMNS = ['protocol'];

async function main() {
  const file = path.join(__dirname, '..', 'migrations', '20261207_olt_webui_protocol.sql');
  const sql = fs.readFileSync(file, 'utf8');
  if (!sql.includes('protocol') || !sql.includes('web-https') || !sql.includes('web-http')) {
    throw new Error('Migration file does not contain the OLT protocol column and Web UI values.');
  }
  await db.query(sql);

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

  console.log('[migration] OLT Web UI protocol applied.');
  console.log('[migration] network_devices columns: ' + foundColumns.join(', '));
  process.exit(0);
}

main().catch((error) => {
  console.error('[migration] FAILED:', error.message);
  process.exit(1);
});
