'use strict';
// Applies migrations/20261204_connection_requests.sql to the live database
// (DATABASE_URL from E:\faznetworknet\.env). Idempotent: safe to re-run.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('../db');

async function main() {
  const file = path.join(__dirname, '..', 'migrations', '20261204_connection_requests.sql');
  const sql = fs.readFileSync(file, 'utf8');
  if (!sql.includes('CREATE TABLE IF NOT EXISTS connection_requests')) {
    throw new Error('Migration file does not contain the connection_requests table.');
  }
  await db.query(sql);
  const check = await db.query(
    "SELECT column_name, data_type FROM information_schema.columns " +
    "WHERE table_schema='public' AND table_name='connection_requests' ORDER BY ordinal_position"
  );
  const columns = check.rows.map((row) => row.column_name);
  if (!columns.includes('id') || !columns.includes('status') || !columns.includes('package_name')) {
    throw new Error('connection_requests table verification failed. Columns found: ' + columns.join(','));
  }
  const statusCheck = await db.query(
    "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint " +
    "WHERE conrelid='public.connection_requests'::regclass AND contype='c'"
  );
  console.log('[migration] connection_requests applied.');
  console.log('[migration] columns: ' + columns.join(', '));
  console.log('[migration] check constraints: ' + JSON.stringify(statusCheck.rows.map((row) => row.def)));
  process.exit(0);
}

main().catch((error) => {
  console.error('[migration] FAILED:', error.message);
  process.exit(1);
});
