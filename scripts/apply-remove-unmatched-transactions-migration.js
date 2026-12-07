'use strict';
// Applies migrations/20261207_remove_unmatched_transactions.sql to the live
// database (DATABASE_URL from environment).
// Same shape as scripts/apply-customer-wallet-migration.js: read file, run,
// verify via information_schema/pg_indexes, exit 0/1.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('../db');

const EXPECTED_COLUMNS = [
  'id',
  'trx_id',
  'channel',
  'sender_phone',
  'amount',
  'reference_user',
  'service_type',
  'raw_sms',
  'received_at',
  'claimed_at',
  'claimed_by',
  'claim_flow',
  'transaction_id'
];

async function main() {
  const file = path.join(__dirname, '..', 'migrations', '20261207_remove_unmatched_transactions.sql');
  const sql = fs.readFileSync(file, 'utf8');
  if (!sql.includes('CREATE TABLE IF NOT EXISTS mfs_sms_inbox')) {
    throw new Error('Migration file does not contain the mfs_sms_inbox table.');
  }
  if (!sql.includes("LOWER(TRIM(status))='unmatched'")) {
    throw new Error('Migration file does not contain the unmatched cleanup DELETE.');
  }
  await db.query(sql);
  const columns = await db.query(
    'SELECT column_name FROM information_schema.columns ' +
    "WHERE table_schema='public' AND table_name='mfs_sms_inbox' ORDER BY ordinal_position"
  );
  const found = columns.rows.map((row) => row.column_name);
  const missing = EXPECTED_COLUMNS.filter((column) => !found.includes(column));
  if (missing.length) {
    throw new Error('mfs_sms_inbox verification failed. Missing columns: ' + missing.join(','));
  }
  const indexes = await db.query(
    'SELECT indexname FROM pg_indexes ' +
    "WHERE schemaname='public' AND tablename='mfs_sms_inbox' " +
    "AND indexname IN ('idx_mfs_sms_inbox_phone_lookup', 'idx_mfs_sms_inbox_claimed')"
  );
  const indexNames = indexes.rows.map((row) => row.indexname);
  for (const name of ['idx_mfs_sms_inbox_phone_lookup', 'idx_mfs_sms_inbox_claimed']) {
    if (!indexNames.includes(name)) {
      throw new Error('mfs_sms_inbox verification failed. Missing index: ' + name);
    }
  }
  const remaining = await db.query(
    "SELECT COUNT(*)::int AS count FROM transactions WHERE LOWER(TRIM(status)) IN ('unmatched','duplicate')"
  );
  if (Number(remaining.rows[0]?.count || 0) !== 0) {
    throw new Error('Unmatched cleanup verification failed. Remaining unmatched/duplicate transactions: ' + remaining.rows[0].count);
  }
  const check = await db.query(
    'SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint ' +
    "WHERE conname='transactions_status_check' AND conrelid='transactions'::regclass"
  );
  const definition = String(check.rows[0]?.definition || '');
  if (!definition || definition.includes('unmatched') || definition.includes('duplicate')) {
    throw new Error('transactions status CHECK verification failed. Definition: ' + definition);
  }
  console.log('[migration] mfs_sms_inbox applied.');
  console.log('[migration] columns: ' + found.join(', '));
  console.log('[migration] indexes: ' + indexNames.join(', '));
  console.log('[migration] remaining unmatched/duplicate transactions: 0');
  console.log('[migration] transactions_status_check: ' + definition);
  process.exit(0);
}

main().catch((error) => {
  console.error('[migration] FAILED:', error.message);
  process.exit(1);
});
