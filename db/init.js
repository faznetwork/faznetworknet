const fs = require("fs");
const path = require("path");
const db = require("../db");

// Startup cleanup: remove every `unmatched` (and dead `duplicate`) row from
// transactions BEFORE the schema is applied, so the narrowed status CHECK in
// db/schema.sql validates against a clean table. PR #310 narrowed the CHECK
// but the schema is applied as one all-or-nothing query: a single surviving
// `unmatched` row fails the ADD CONSTRAINT and rolls the whole schema
// application back, leaving the old CHECK (which admits 'unmatched') in
// place while the app boots anyway.
//
// Order matters — same as migrations/20261207_remove_unmatched_transactions.sql:
//   (1) migrate every claimable unmatched row INTO mfs_sms_inbox first, so a
//       TrxID + amount that could still be claimed survives as a raw-SMS row
//       (ON CONFLICT (trx_id) DO NOTHING — an SMS recorded by the webhook
//       already wins);
//   (2) delete `duplicate` rows;
//   (3) delete `unmatched` rows, guarded so a row linked to a voucher
//       payment or a reconciliation audit row is never removed.
// Verified rows ('processed', 'PAID'), in-flight rows ('processing'),
// admin cash rows and wallet ledger rows are never touched.
// Idempotent: a no-op once the rows are gone. Never fails the boot: any
// error is logged and the schema application still runs. Fail closed: if
// the migrate step fails, the deletes do not run, so no claimable TrxID
// is ever destroyed by a half-finished cleanup.
//
// The DELETEs live here and in the one-off migration file, never in
// db/schema.sql (test/unmatchedRemoval.test.js forbids DELETEs there:
// schema.sql is declarative re-run DDL, and a DELETE inside its single
// implicit transaction would roll back with everything else on failure).

// Same DDL as db/schema.sql — only used when the inbox table does not exist
// yet (a fresh database, or one that predates the inbox), so a claimable
// unmatched row is never deleted without somewhere to migrate to first.
const CREATE_INBOX_SQL = [
  "CREATE TABLE IF NOT EXISTS mfs_sms_inbox (",
  "  id BIGSERIAL PRIMARY KEY,",
  "  trx_id VARCHAR(100) NOT NULL UNIQUE,",
  "  channel VARCHAR(20),",
  "  sender_phone VARCHAR(40),",
  "  amount NUMERIC(12,2) NOT NULL,",
  "  reference_user VARCHAR(100),",
  "  service_type VARCHAR(20),",
  "  raw_sms TEXT,",
  "  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),",
  "  claimed_at TIMESTAMPTZ,",
  "  claimed_by VARCHAR(100),",
  "  claim_flow VARCHAR(40),",
  "  transaction_id BIGINT REFERENCES transactions(id) ON DELETE SET NULL",
  ")",
  "CREATE INDEX IF NOT EXISTS idx_mfs_sms_inbox_phone_lookup",
  "  ON mfs_sms_inbox(channel, sender_phone, amount, received_at)",
  "CREATE INDEX IF NOT EXISTS idx_mfs_sms_inbox_claimed",
  "  ON mfs_sms_inbox(claimed_at) WHERE claimed_at IS NULL",
].join("\n");

const MIGRATE_UNMATCHED_SQL =
  "INSERT INTO mfs_sms_inbox(channel,trx_id,sender_phone,amount,reference_user,service_type,raw_sms,received_at) " +
  "SELECT channel,UPPER(TRIM(trx_id)),sender_phone,amount,reference_user,service_type,raw_sms,created_at " +
  "FROM transactions " +
  "WHERE LOWER(TRIM(status))='unmatched' " +
  "  AND trx_id IS NOT NULL AND TRIM(trx_id)<>'' " +
  "ON CONFLICT (trx_id) DO NOTHING";

const DELETE_DUPLICATES_SQL =
  "DELETE FROM transactions WHERE LOWER(TRIM(status))='duplicate'";

const DELETE_UNMATCHED_SQL =
  "DELETE FROM transactions " +
  "WHERE LOWER(TRIM(status))='unmatched' " +
  "  AND NOT EXISTS (SELECT 1 FROM hotspot_voucher_payments WHERE transaction_id = transactions.id) " +
  "  AND NOT EXISTS (SELECT 1 FROM payment_reconciliation_audit WHERE transaction_id = transactions.id)";

async function removeUnmatchedTransactions() {
  const result = { skipped: false, inboxCreated: false, migrated: 0, deletedDuplicates: 0, deletedUnmatched: 0 };
  try {
    // to_regclass returns NULL instead of erroring when a table does not
    // exist yet, so a fresh database (schema not applied) is a clean skip.
    const probe = await db.query(
      "SELECT to_regclass('public.transactions') AS transactions_table, to_regclass('public.mfs_sms_inbox') AS inbox_table"
    );
    const hasTransactions = Boolean(probe.rows[0] && probe.rows[0].transactions_table);
    const hasInbox = Boolean(probe.rows[0] && probe.rows[0].inbox_table);
    if (!hasTransactions) {
      console.log("[Database] Unmatched-transaction cleanup skipped: transactions table does not exist yet.");
      return { ...result, skipped: true };
    }
    if (!hasInbox) {
      await db.query(CREATE_INBOX_SQL);
      result.inboxCreated = true;
    }
    const migrated = await db.query(MIGRATE_UNMATCHED_SQL);
    result.migrated = Number(migrated.rowCount || 0);
    const deletedDuplicates = await db.query(DELETE_DUPLICATES_SQL);
    result.deletedDuplicates = Number(deletedDuplicates.rowCount || 0);
    const deletedUnmatched = await db.query(DELETE_UNMATCHED_SQL);
    result.deletedUnmatched = Number(deletedUnmatched.rowCount || 0);
    if (result.migrated || result.deletedDuplicates || result.deletedUnmatched) {
      console.log(
        "[Database] Unmatched-transaction cleanup: migrated " + result.migrated +
        " claimable row(s) to mfs_sms_inbox, deleted " + result.deletedDuplicates +
        " duplicate row(s) and " + result.deletedUnmatched + " unmatched row(s)."
      );
    } else {
      console.log("[Database] Unmatched-transaction cleanup: no unmatched or duplicate rows found.");
    }
    return result;
  } catch (error) {
    // Never fail the boot on cleanup: log and let the schema application
    // run (it will still fail closed on the narrowed CHECK if unmatched
    // rows survive, exactly as before — the manual migration script
    // remains the fallback for that case).
    console.warn("[Database] Unmatched-transaction cleanup stopped early after an error; the migrate step runs before any delete, so no claimable TrxID was destroyed — rerun the one-off migration if unmatched rows remain:", error.message);
    return { ...result, skipped: true, error: error.message };
  }
}

async function initializeDatabase() {
  const connected = await db.testConnection();
  if (!connected) {
    console.warn("[Database] Schema initialization skipped because PostgreSQL is unavailable.");
    return { skipped: true, connected: false };
  }
  // Runs BEFORE the schema query: the narrowed transactions status CHECK
  // in db/schema.sql only applies once every `unmatched`/`duplicate` row
  // is already gone.
  await removeUnmatchedTransactions();
  const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  await db.query(schema);
  console.log("[Database] Schema initialized.");
  return { skipped: false, connected: true };
}
module.exports = { initializeDatabase, removeUnmatchedTransactions };
