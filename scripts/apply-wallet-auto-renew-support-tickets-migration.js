'use strict';
// Applies migrations/20261207_wallet_auto_renew_support_tickets.sql to the live database
// (DATABASE_URL from .env via dotenv).
// Same shape as scripts/apply-customer-wallet-migration.js.
// Note: Render auto-applies the same DDL via db/schema.sql on startup
// (initializeDatabase runs schema.sql on every boot); this script is for a
// live database that has not picked up the schema.sql change yet.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('../db');

const EXPECTED_CUSTOMER_COLUMNS = ['wallet_auto_renew'];
const EXPECTED_TICKET_COLUMNS = ['customer_id', 'admin_note'];
const CUSTOMER_CATEGORIES = ['red_light_los', 'slow_speed', 'no_internet', 'router_wifi_setup', 'billing_other'];

async function main() {
  const file = path.join(__dirname, '..', 'migrations', '20261207_wallet_auto_renew_support_tickets.sql');
  const sql = fs.readFileSync(file, 'utf8');
  if (!sql.includes('wallet_auto_renew')) {
    throw new Error('Migration file does not contain the wallet_auto_renew column.');
  }
  await db.query(sql);

  const customerColumns = await db.query(
    "SELECT column_name FROM information_schema.columns " +
    "WHERE table_schema='public' AND table_name='customers' AND column_name=ANY($1::varchar[]) ORDER BY ordinal_position",
    [EXPECTED_CUSTOMER_COLUMNS]
  );
  const foundCustomer = customerColumns.rows.map((row) => row.column_name);
  const missingCustomer = EXPECTED_CUSTOMER_COLUMNS.filter((column) => !foundCustomer.includes(column));
  if (missingCustomer.length) {
    throw new Error('customers verification failed. Missing columns: ' + missingCustomer.join(','));
  }

  const ticketColumns = await db.query(
    "SELECT column_name FROM information_schema.columns " +
    "WHERE table_schema='public' AND table_name='support_tickets' AND column_name=ANY($1::varchar[]) ORDER BY ordinal_position",
    [EXPECTED_TICKET_COLUMNS]
  );
  const foundTicket = ticketColumns.rows.map((row) => row.column_name);
  const missingTicket = EXPECTED_TICKET_COLUMNS.filter((column) => !foundTicket.includes(column));
  if (missingTicket.length) {
    throw new Error('support_tickets verification failed. Missing columns: ' + missingTicket.join(','));
  }

  const checks = await db.query(
    "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint " +
    "WHERE conrelid='support_tickets'::regclass AND contype='c' AND conname='support_tickets_category_check'"
  );
  const checkDef = String(checks.rows[0] && checks.rows[0].def || '');
  const missingCategories = CUSTOMER_CATEGORIES.filter((category) => !checkDef.includes(category));
  if (missingCategories.length) {
    throw new Error('support_tickets category CHECK verification failed. Missing categories: ' + missingCategories.join(','));
  }

  const indexes = await db.query(
    "SELECT indexname FROM pg_indexes " +
    "WHERE schemaname='public' AND tablename='support_tickets' " +
    "AND indexname='idx_support_tickets_customer_created'"
  );
  if (!indexes.rows.length) {
    throw new Error('support_tickets verification failed. Missing index: idx_support_tickets_customer_created');
  }

  console.log('[migration] wallet auto-renew + support tickets applied.');
  console.log('[migration] customers.wallet_auto_renew: present');
  console.log('[migration] support_tickets columns: ' + foundTicket.join(', '));
  console.log('[migration] support_tickets category CHECK: ' + CUSTOMER_CATEGORIES.join(', '));
  console.log('[migration] index: idx_support_tickets_customer_created present');
  process.exit(0);
}

main().catch((error) => {
  console.error('[migration] FAILED:', error.message);
  process.exit(1);
});
