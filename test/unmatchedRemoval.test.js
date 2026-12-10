"use strict";
// Removal spec: there is no `unmatched` payment anywhere any more.
//
// (a) No unmatched rows appear in Customer 360, Payments, or Revenue
//     totals — the transactions status CHECK no longer admits the value,
//     and the payment read paths never mention it.
// (d) The one-off migration deletes ONLY unmatched rows (verified
//     `processed`/`PAID` rows, in-flight `processing` rows, admin cash
//     payments and wallet rows are untouched) and migrates every
//     claimable unmatched row into mfs_sms_inbox before deleting it.
//     The DELETE lives ONLY in the migration, never in db/schema.sql.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const db = require("../db");
const paymentController = require("../controllers/paymentController");
const customerController = require("../controllers/customerController");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

function responseRecorder() {
  return {
    statusCode: 200, body: null,
    set() { return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test("the transactions status CHECK admits only verified and in-flight states", () => {
  const schema = read("db/schema.sql");
  const migration = read("migrations/20261207_remove_unmatched_transactions.sql");
  // The transactions table's own CHECK (db/schema.sql:233).
  assert.match(schema, /status VARCHAR\(20\) NOT NULL CHECK \(status IN \('processed','PAID','processing'\)\)/);
  assert.match(migration, /ADD CONSTRAINT transactions_status_check CHECK\(status IN \('processed','PAID','processing'\)\)/);
  // The payment CHECK must not mention the removed values anywhere.
  const paymentCheck = schema.match(/status VARCHAR\(20\) NOT NULL CHECK \(status IN \([^)]+\)\)/)[0];
  assert.doesNotMatch(paymentCheck, /unmatched/);
  assert.doesNotMatch(paymentCheck, /duplicate/);
  // The quarantine table keeps its own forced value (a different domain:
  // rejected/untrusted webhook payloads, not payments).
  assert.match(schema, /status VARCHAR\(20\) NOT NULL DEFAULT 'unmatched' CHECK \(status = 'unmatched'\)/);
});

test("the payment list and summary never return an unmatched count or row", async () => {
  const oldQuery = db.query;
  const seenSql = [];
  try {
    db.query = async (sql, params = []) => {
      seenSql.push(String(sql));
      if (String(sql).startsWith("SELECT COUNT(*)::int AS count FROM transactions t")) return { rows: [{ count: 2 }] };
      if (String(sql).startsWith("SELECT t.*, CASE WHEN")) {
        return { rows: [
          { id: 1, trx_id: "TX-A", amount: 500, status: "PAID", channel: "bkash" },
          { id: 2, trx_id: "TX-B", amount: 10, status: "processed", channel: "nagad" }
        ] };
      }
      if (String(sql).includes("AS total_received")) return { rows: [{ total_received: 510, total_transactions: 2 }] };
      if (String(sql).startsWith("SELECT COALESCE(SUM(amount),0) AS today_collection")) return { rows: [{ today_collection: 510, processed_today: 2 }] };
      if (String(sql).startsWith("SELECT * FROM transactions WHERE LOWER(status)")) return { rows: [] };
      throw new Error("Unexpected database query: " + sql);
    };
    const listRes = responseRecorder();
    await paymentController.list({ query: { gateway: "all", service_type: "all", page: "1", limit: "50" } }, listRes);
    assert.equal(listRes.statusCode, 200, JSON.stringify(listRes.body));
    assert.equal("unmatched_count" in (listRes.body.summary || {}), false, "the list summary must not return an unmatched_count");
    assert.ok(!listRes.body.transactions.some((row) => String(row.status || "").toLowerCase() === "unmatched"));
    const summaryRes = responseRecorder();
    await paymentController.summary({}, summaryRes);
    assert.equal(summaryRes.statusCode, 200, JSON.stringify(summaryRes.body));
    // Defence in depth: the recent-payments query is status-filtered, and
    // no payment read SQL mentions the removed value at all.
    assert.match(seenSql.join("\n"), /SELECT \* FROM transactions WHERE LOWER\(status\) IN \('processed','paid'\) ORDER BY created_at DESC LIMIT 8/);
    assert.doesNotMatch(seenSql.join("\n"), /unmatched/);
  } finally {
    db.query = oldQuery;
  }
});

test("Customer 360 payment queries are status-filtered to verified rows only", () => {
  const source = read("controllers/customerController.js");
  const queries = [...source.matchAll(/SELECT [\s\S]*?FROM transactions WHERE [\s\S]*?LIMIT 50/g)];
  assert.ok(queries.length >= 2, "both 360 payment queries must exist");
  for (const query of queries) {
    assert.match(query[0], /LOWER\(TRIM\(status\)\) IN \('paid','processed'\)/, "a 360 query without a status filter could surface an unverified row");
  }
  assert.doesNotMatch(source, /status\)\)='unmatched'/);
});

test("the migration deletes ONLY unmatched rows and migrates claimable ones first", () => {
  const migration = read("migrations/20261207_remove_unmatched_transactions.sql").replace(/\r\n/g, "\n");
  // Order: migrate into the inbox, delete duplicates, delete unmatched,
  // then narrow the CHECK — the CHECK change cannot fail on a row that
  // is already gone.
  const migrateAt = migration.indexOf("INSERT INTO mfs_sms_inbox(channel,trx_id");
  const duplicateAt = migration.indexOf("DELETE FROM transactions WHERE LOWER(TRIM(status))='duplicate'");
  const unmatchedAt = migration.indexOf("DELETE FROM transactions\nWHERE LOWER(TRIM(status))='unmatched'");
  const checkAt = migration.indexOf("ADD CONSTRAINT transactions_status_check");
  assert.ok(migrateAt > 0 && duplicateAt > migrateAt && unmatchedAt > duplicateAt && checkAt > unmatchedAt,
    "migration steps must run in order: migrate, delete duplicates, delete unmatched, narrow CHECK");
  // The unmatched DELETE is guarded against voucher payments and audit rows.
  assert.match(migration, /NOT EXISTS \(SELECT 1 FROM hotspot_voucher_payments WHERE transaction_id = transactions\.id\)/);
  assert.match(migration, /NOT EXISTS \(SELECT 1 FROM payment_reconciliation_audit WHERE transaction_id = transactions\.id\)/);
  // Only a row with a usable TrxID is migrated (a row with no TrxID cannot
  // be claimed and is deleted, not migrated).
  assert.match(migration, /AND trx_id IS NOT NULL AND TRIM\(trx_id\)<>''/);
  assert.match(migration, /ON CONFLICT \(trx_id\) DO NOTHING/);

  // Simulate the migration's predicates against the spec fixture: a
  // verified PPPoE PAID row, a claimed Hotspot processed row, a verified
  // wallet top-up, an admin cash PAID row, an in-flight processing row,
  // and one unmatched row. The JS below mirrors the migration SQL exactly
  // (same WHERE conditions, same guard).
  const voucherPayments = new Set();
  const auditRows = new Set();
  const rows = [
    { id: 1, trx_id: "PPPOE-1", amount: 500, status: "PAID", note: "verified PPPoE renewal" },
    { id: 2, trx_id: "HOT-1", amount: 10, status: "processed", note: "claimed Hotspot payment" },
    { id: 3, trx_id: "WAL-1", amount: 500, status: "PAID", note: "verified wallet top-up" },
    { id: 4, trx_id: "CASH-1", amount: 500, status: "PAID", note: "admin cash payment" },
    { id: 5, trx_id: "FLY-1", amount: 10, status: "processing", note: "in-flight claim" },
    { id: 6, trx_id: "OLD-1", amount: 500, status: "unmatched", note: "unmatched SMS" }
  ];
  const inbox = [];
  for (const row of rows.filter((r) => String(r.status).trim().toLowerCase() === "unmatched" && r.trx_id && String(r.trx_id).trim() !== "")) {
    if (!inbox.some((r) => r.trx_id === String(row.trx_id).trim().toUpperCase())) inbox.push({ ...row, trx_id: String(row.trx_id).trim().toUpperCase() });
  }
  const remaining = rows.filter((r) =>
    !(String(r.status).trim().toLowerCase() === "duplicate") &&
    !(String(r.status).trim().toLowerCase() === "unmatched" && !voucherPayments.has(r.id) && !auditRows.has(r.id)));
  assert.equal(inbox.length, 1, "the claimable unmatched row survives as a raw-SMS row");
  assert.equal(inbox[0].trx_id, "OLD-1");
  assert.deepEqual(remaining.map((r) => r.id), [1, 2, 3, 4, 5],
    "only the unmatched row is gone; every verified row and the in-flight processing row are untouched");
  assert.ok(remaining.some((r) => r.status === "processing"), "an in-flight processing row must never be deleted");
});

test("the DELETE lives only in the migration, never in db/schema.sql", () => {
  const schema = read("db/schema.sql");
  assert.doesNotMatch(schema, /DELETE FROM transactions/);
  assert.doesNotMatch(schema, /DELETE FROM mfs_sms_inbox/);
  const applyScript = read("scripts/apply-remove-unmatched-transactions-migration.js");
  assert.match(applyScript, /20261207_remove_unmatched_transactions\.sql/);
  assert.match(applyScript, /information_schema/);
});
