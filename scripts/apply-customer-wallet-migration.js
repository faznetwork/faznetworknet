'use strict';
// Applies migrations/20261206_customer_wallet.sql to the live database
// (DATABASE_URL from E:\faznetworknet\.env via dotenv).
// Same shape as scripts/apply-connection-requests-migration.js.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('../db');

const EXPECTED_COLUMNS = [
  'id',
  'customer_id',
  'type',
  'amount',
  'balance_after',
  'reference_trx_id',
  'note',
  'created_by',
  'idempotency_key',
  'created_at'
];

async function main() {
  const file = path.join(__dirname, '..', 'migrations', '20261206_customer_wallet.sql');
  const sql = fs.readFileSync(file, 'utf8');
  if (!sql.includes('CREATE TABLE IF NOT EXISTS customer_wallet_transactions')) {
    throw new Error('Migration file does not contain the customer_wallet_transactions table.');
  }
  await db.query(sql);
  const columns = await db.query(
    "SELECT column_name FROM information_schema.columns " +
    "WHERE table_schema='public' AND table_name='customer_wallet_transactions' ORDER BY ordinal_position"
  );
  const found = columns.rows.map((row) => row.column_name);
  const missing = EXPECTED_COLUMNS.filter((column) => !found.includes(column));
  if (missing.length) {
    throw new Error('customer_wallet_transactions verification failed. Missing columns: ' + missing.join(','));
  }
  const walletBalance = await db.query(
    "SELECT column_name FROM information_schema.columns " +
    "WHERE table_schema='public' AND table_name='customers' AND column_name='wallet_balance'"
  );
  if (!walletBalance.rows.length) {
    throw new Error('customers.wallet_balance verification failed.');
  }
  const indexes = await db.query(
    "SELECT indexname FROM pg_indexes " +
    "WHERE schemaname='public' AND tablename='customer_wallet_transactions' " +
    "AND indexname IN ('idx_customer_wallet_tx_ref', 'idx_customer_wallet_tx_idem')"
  );
  const indexNames = indexes.rows.map((row) => row.indexname);
  for (const name of ['idx_customer_wallet_tx_ref', 'idx_customer_wallet_tx_idem']) {
    if (!indexNames.includes(name)) {
      throw new Error('customer_wallet_transactions verification failed. Missing index: ' + name);
    }
  }
  const triggers = await db.query(
    "SELECT trigger_name FROM information_schema.triggers " +
    "WHERE event_object_schema='public' AND event_object_table='customer_wallet_transactions' " +
    "AND trigger_name='trg_customer_wallet_ledger_append_only'"
  );
  if (!triggers.rows.length) {
    throw new Error('customer_wallet_transactions verification failed. Missing trigger trg_customer_wallet_ledger_append_only.');
  }
  console.log('[migration] customer_wallet_transactions applied.');
  console.log('[migration] columns: ' + found.join(', '));
  console.log('[migration] customers.wallet_balance: present');
  console.log('[migration] unique indexes: ' + indexNames.join(', '));
  console.log('[migration] trigger: trg_customer_wallet_ledger_append_only present');
  process.exit(0);
}

main().catch((error) => {
  console.error('[migration] FAILED:', error.message);
  process.exit(1);
});
