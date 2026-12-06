'use strict';
// Applies migrations/20261206_wallet_topup_requests.sql to the live database
// (DATABASE_URL from E:\faznetworknet\.env via dotenv).
// Same shape as scripts/apply-customer-wallet-migration.js.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('../db');

const EXPECTED_COLUMNS = [
  'id',
  'customer_id',
  'trx_id',
  'amount',
  'method',
  'channel',
  'status',
  'otp_verified_at',
  'created_at',
  'reviewed_by',
  'reviewed_at',
  'note'
];

async function main() {
  const file = path.join(__dirname, '..', 'migrations', '20261206_wallet_topup_requests.sql');
  const sql = fs.readFileSync(file, 'utf8');
  if (!sql.includes('CREATE TABLE IF NOT EXISTS wallet_topup_requests')) {
    throw new Error('Migration file does not contain the wallet_topup_requests table.');
  }
  await db.query(sql);
  const columns = await db.query(
    "SELECT column_name FROM information_schema.columns " +
    "WHERE table_schema='public' AND table_name='wallet_topup_requests' ORDER BY ordinal_position"
  );
  const found = columns.rows.map((row) => row.column_name);
  const missing = EXPECTED_COLUMNS.filter((column) => !found.includes(column));
  if (missing.length) {
    throw new Error('wallet_topup_requests verification failed. Missing columns: ' + missing.join(','));
  }
  const indexes = await db.query(
    "SELECT indexname, indexdef FROM pg_indexes " +
    "WHERE schemaname='public' AND tablename='wallet_topup_requests' " +
    "AND indexname='wallet_topup_requests_trx_id_key'"
  );
  if (!indexes.rows.length || !String(indexes.rows[0].indexdef || '').toUpperCase().includes('UNIQUE')) {
    throw new Error('wallet_topup_requests verification failed. Missing unique index wallet_topup_requests_trx_id_key.');
  }
  const count = await db.query('SELECT COUNT(*)::int AS n FROM wallet_topup_requests');
  const rows = Number(count.rows[0]?.n || 0);
  console.log('[migration] wallet_topup_requests applied.');
  console.log('[migration] columns: ' + found.join(', '));
  console.log('[migration] unique index: wallet_topup_requests_trx_id_key (UNIQUE on trx_id)');
  console.log('[migration] rows: ' + rows + ' (0 expected on first apply)');
  process.exit(0);
}

main().catch((error) => {
  console.error('[migration] FAILED:', error.message);
  process.exit(1);
});
