'use strict';
// Raw-SMS inbox retention (mfs_sms_inbox).
//
// Same shape as jobs/notificationHistoryCleanup.js: batched deletes with
// an allow-listed table name, a `running` guard, an immediate run on boot
// and a 24h interval.
//
// A TrxID claim has no age limit in the claim paths (only the phone
// fallback is 30 minutes), so retention is 60 days — matching the
// notification cleanup — well past any realistic claim window. A customer
// claiming a TrxID older than that gets TRX_NOT_FOUND, not a claim.
//
// Pruned rows: unclaimed rows older than 60 days, and claimed rows older
// than 60 days that are linked to a verified transactions row (the
// transactions row is the durable record). Claimed-but-unlinked rows are
// never pruned: they are the crash window where a claim happened but the
// verified row was not linked yet.
const db = require('../db');
const tenantContext = require('../services/tenantContext');
const RETENTION_DAYS = 60;
const BATCH_SIZE = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
let running = false;

async function deleteInBatches(table) {
  if (table !== 'mfs_sms_inbox') throw new Error('Unsupported raw-SMS retention table.');
  let deleted = 0;
  for (;;) {
    // P2-30: scoper-safe form (same lesson as P1-14). The old
    // WITH...DELETE...USING shape cannot be rewritten by scopeSqlForTenant,
    // so the cleanup ran globally unscoped. DELETE...WHERE id IN (SELECT...)
    // is scoped on both the outer table and the inner SELECT.
    const sql =
      'DELETE FROM ' + table +
      ' WHERE id IN (SELECT id FROM ' + table +
      ' WHERE received_at < NOW() - ($1::int * INTERVAL \'1 day\')' +
      ' AND (claimed_at IS NULL OR transaction_id IS NOT NULL)' +
      ' ORDER BY received_at,id LIMIT ' + BATCH_SIZE + ')' +
      ' RETURNING id';
    const result = await db.query(sql, [RETENTION_DAYS]);
    const count = Number(result.rowCount || 0);
    deleted += count;
    if (count < BATCH_SIZE) break;
  }
  return deleted;
}

async function runRawSmsInboxCleanup() {
  if (running) {
    console.warn('[RAW SMS RETENTION] Previous cleanup is still running; this run is skipped.');
    return { skipped: true };
  }
  running = true;
  try {
    // P2-30: run per tenant so each tenant's 60-day inbox is pruned inside
    // its own ALS scope instead of one global unscoped pass.
    let deleted = 0;
    await tenantContext.forEachActiveTenant(async () => {
      deleted += await deleteInBatches('mfs_sms_inbox');
    });
    const summary = { retentionDays: RETENTION_DAYS, deleted, claimedUnlinkedPreserved: true };
    console.info('[RAW SMS RETENTION] Cleanup completed.', JSON.stringify(summary));
    return summary;
  } catch (error) {
    console.error('[RAW SMS RETENTION] Cleanup failed:', String(error && error.message || error));
    throw error;
  } finally {
    running = false;
  }
}

function startRawSmsInboxCleanup() {
  runRawSmsInboxCleanup().catch(error => console.error('[RAW SMS RETENTION] Initial run failed:', error.message));
  return setInterval(() => runRawSmsInboxCleanup().catch(error => console.error('[RAW SMS RETENTION] Scheduled run failed:', error.message)), DAY_MS);
}

module.exports = { RETENTION_DAYS, BATCH_SIZE, runRawSmsInboxCleanup, startRawSmsInboxCleanup, deleteInBatches };
