"use strict";
// Follow-up to PR #310: the server must NEVER accept an unmatched payment.
//
// PR #310 narrowed the transactions status CHECK, but the schema is applied
// as one all-or-nothing query: a single surviving `unmatched` row fails the
// ADD CONSTRAINT and rolls the whole schema application back, so the old
// CHECK (which admits 'unmatched') stayed live and /admin/payments/all kept
// showing unmatched rows as Hotspot. This file proves the three parts of
// the follow-up fix:
//
// (a) db/init.js runs a startup cleanup BEFORE the schema query: migrate
//     claimable unmatched rows into mfs_sms_inbox first, then delete
//     `duplicate` rows, then delete `unmatched` rows (FK-guarded). Only
//     unmatched/duplicate rows are ever removed.
// (b) controllers/paymentController.js list() only ever returns verified
//     rows (status IN ('processed','PAID','processing')) — rows, COUNT(*)
//     and total_transactions — and the reseller paymentHistory() has the
//     same filter.
// (c) The Hotspot label can no longer come from an empty matched_username:
//     the hotspot_vouchers EXISTS only runs when matched_username is
//     non-empty, so NULL-vs-NULL can never compare ''=''.
// (d) No INSERT path writes an unmatched transactions row: an unmatched
//     SMS goes to the inbox only.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const db = require("../db");
const paymentController = require("../controllers/paymentController");
const resellerPortalController = require("../controllers/resellerPortalController");
const dbInit = require("../db/init");
const webhookSettings = require("../services/webhookSettingsService");
const parser = require("../services/paymentWebhookParser");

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

// ---------------------------------------------------------------------------
// (a) Startup cleanup — fake db.query evaluating the cleanup SQL against an
// in-memory transactions table, exactly as Postgres would (same predicates,
// same order, same guards).
// ---------------------------------------------------------------------------
function createCleanupFake({ rows, voucherPayments = [], auditRows = [], tables = { transactions: true, inbox: true } }) {
  const state = {
    transactions: rows.map((r) => ({ ...r })),
    inbox: [],
    voucherPayments: new Set(voucherPayments),
    auditRows: new Set(auditRows),
    tables: { ...tables },
    calls: []
  };
  const query = async (sql) => {
    const s = String(sql);
    state.calls.push(s);
    if (s.includes("to_regclass")) {
      return { rows: [{ transactions_table: state.tables.transactions ? "transactions" : null, inbox_table: state.tables.inbox ? "mfs_sms_inbox" : null }] };
    }
    if (s.startsWith("CREATE TABLE IF NOT EXISTS mfs_sms_inbox")) {
      state.tables.inbox = true;
      return { rows: [], rowCount: 0 };
    }
    if (s.startsWith("INSERT INTO mfs_sms_inbox(channel,trx_id")) {
      let migrated = 0;
      for (const row of state.transactions) {
        if (String(row.status).trim().toLowerCase() !== "unmatched") continue;
        if (!row.trx_id || String(row.trx_id).trim() === "") continue;
        const trxId = String(row.trx_id).trim().toUpperCase();
        if (state.inbox.some((r) => r.trx_id === trxId)) continue; // ON CONFLICT DO NOTHING
        state.inbox.push({ ...row, trx_id: trxId });
        migrated += 1;
      }
      return { rows: [], rowCount: migrated };
    }
    if (s.startsWith("DELETE FROM transactions WHERE LOWER(TRIM(status))='duplicate'")) {
      const before = state.transactions.length;
      state.transactions = state.transactions.filter((r) => String(r.status).trim().toLowerCase() !== "duplicate");
      return { rows: [], rowCount: before - state.transactions.length };
    }
    if (s.startsWith("DELETE FROM transactions") && s.includes("'unmatched'")) {
      const before = state.transactions.length;
      state.transactions = state.transactions.filter((r) =>
        !(String(r.status).trim().toLowerCase() === "unmatched" &&
          !state.voucherPayments.has(r.id) && !state.auditRows.has(r.id)));
      return { rows: [], rowCount: before - state.transactions.length };
    }
    throw new Error("Unexpected cleanup SQL: " + s.slice(0, 120));
  };
  return { state, query };
}

const CLEANUP_FIXTURE = [
  { id: 1, trx_id: "PPPOE-1", amount: 500, status: "PAID", note: "verified PPPoE renewal" },
  { id: 2, trx_id: "HOT-1", amount: 10, status: "processed", note: "claimed Hotspot payment" },
  { id: 3, trx_id: "WAL-1", amount: 500, status: "PAID", note: "verified wallet top-up" },
  { id: 4, trx_id: "CASH-1", amount: 500, status: "PAID", note: "admin cash payment" },
  { id: 5, trx_id: "FLY-1", amount: 10, status: "processing", note: "in-flight claim" },
  { id: 6, trx_id: "OLD-1", amount: 500, status: "unmatched", note: "unmatched SMS" }
];

test("(a) startup cleanup deletes ONLY unmatched/duplicate rows and migrates claimable ones first", async () => {
  const oldQuery = db.query;
  const fake = createCleanupFake({
    rows: [...CLEANUP_FIXTURE,
      { id: 7, trx_id: "GUARD-1", amount: 10, status: "unmatched", note: "unmatched row linked to a voucher payment" },
      { id: 8, trx_id: "DUP-1", amount: 500, status: "duplicate", note: "dead duplicate row" }],
    voucherPayments: [7]
  });
  try {
    db.query = fake.query;
    const result = await dbInit.removeUnmatchedTransactions();
    assert.equal(result.skipped, false);
    assert.equal(result.migrated, 2, "both unmatched rows with a usable TrxID are migrated (the guarded one too)");
    assert.deepEqual(fake.state.inbox.map((r) => r.trx_id).sort(), ["GUARD-1", "OLD-1"]);
    assert.equal(result.deletedDuplicates, 1);
    assert.equal(result.deletedUnmatched, 1, "only the unguarded unmatched row is deleted");
    assert.deepEqual(fake.state.transactions.map((r) => r.id), [1, 2, 3, 4, 5, 7],
      "every verified row, the in-flight processing row and the FK-guarded unmatched row survive");
    assert.ok(fake.state.transactions.some((r) => r.status === "processing"), "an in-flight processing row must never be deleted");
  } finally {
    db.query = oldQuery;
  }
});

test("(a) startup cleanup is a no-op once the rows are gone", async () => {
  const oldQuery = db.query;
  const fake = createCleanupFake({ rows: CLEANUP_FIXTURE.slice(0, 5) });
  try {
    db.query = fake.query;
    const result = await dbInit.removeUnmatchedTransactions();
    assert.deepEqual([result.migrated, result.deletedDuplicates, result.deletedUnmatched], [0, 0, 0]);
    assert.deepEqual(fake.state.transactions.map((r) => r.id), [1, 2, 3, 4, 5]);
    assert.equal(fake.state.inbox.length, 0);
  } finally {
    db.query = oldQuery;
  }
});

test("(a) startup cleanup on a fresh database (no tables yet) does nothing and never throws", async () => {
  const oldQuery = db.query;
  const fake = createCleanupFake({ rows: [], tables: { transactions: false, inbox: false } });
  try {
    db.query = fake.query;
    const result = await dbInit.removeUnmatchedTransactions();
    assert.equal(result.skipped, true);
    assert.ok(!fake.state.calls.some((s) => s.startsWith("INSERT INTO") || s.startsWith("DELETE FROM") || s.startsWith("CREATE TABLE")),
      "no write may run before the tables exist");
  } finally {
    db.query = oldQuery;
  }
});

test("(a) startup cleanup creates the inbox table before migrating when it is missing", async () => {
  const oldQuery = db.query;
  const fake = createCleanupFake({ rows: CLEANUP_FIXTURE, tables: { transactions: true, inbox: false } });
  try {
    db.query = fake.query;
    const result = await dbInit.removeUnmatchedTransactions();
    assert.equal(result.inboxCreated, true);
    const createAt = fake.state.calls.findIndex((s) => s.startsWith("CREATE TABLE IF NOT EXISTS mfs_sms_inbox"));
    const migrateAt = fake.state.calls.findIndex((s) => s.startsWith("INSERT INTO mfs_sms_inbox(channel,trx_id"));
    assert.ok(createAt >= 0 && migrateAt > createAt, "the inbox table must exist before any row is migrated into it");
    assert.equal(result.migrated, 1);
    assert.equal(fake.state.inbox[0].trx_id, "OLD-1");
  } finally {
    db.query = oldQuery;
  }
});

test("(a) initializeDatabase runs the cleanup BEFORE applying the schema", async () => {
  const oldQuery = db.query;
  const oldTestConnection = db.testConnection;
  const fake = createCleanupFake({ rows: CLEANUP_FIXTURE });
  const calls = [];
  try {
    db.testConnection = async () => true;
    db.query = async (sql) => {
      calls.push(String(sql));
      if (/^(ALTER TABLE transactions ADD COLUMN IF NOT EXISTS renewal_key|CREATE UNIQUE INDEX IF NOT EXISTS idx_(direct_renewal_key|pgw_external_trx|transactions_normalized_trx) )/.test(sql)) return { rows: [] };
      if (String(sql).includes("network_devices_router_id_fkey") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS customer_wallet_transactions") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS public.pop_hotspot_bindings") ||
          String(sql).includes("ADD COLUMN IF NOT EXISTS last_seen_at") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS public.brand_assets") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS wallet_topup_requests")) return { rows: [] };
      if (String(sql).includes("CREATE TABLE IF NOT EXISTS transactions")) return { rows: [] };
      return fake.query(sql);
    };
    const result = await dbInit.initializeDatabase();
    assert.equal(result.skipped, false);
    assert.equal(result.connected, true);
    const deleteAt = calls.findIndex((s) => s.startsWith("DELETE FROM transactions"));
    const schemaAt = calls.findIndex((s) => s.includes("CREATE TABLE IF NOT EXISTS transactions"));
    const walletAt = calls.findIndex(s => s.includes("CREATE TABLE IF NOT EXISTS customer_wallet_transactions"));
    assert.ok(walletAt > schemaAt);
    const assignmentsAt = calls.findIndex(s => s.includes("network_devices_router_id_fkey"));
    assert.ok(assignmentsAt > schemaAt, "OLT assignments require the router and zone tables");
    for (const part of ["wallet_balance >= 0", "idx_customer_wallet_tx_idem", "trg_customer_wallet_ledger_append_only", "renewal_result JSONB"]) assert.ok(calls[walletAt].includes(part));
    assert.ok(deleteAt >= 0 && schemaAt > deleteAt, "the unmatched DELETE must run before the schema query, so the narrowed CHECK validates a clean table");
    // Hotfix follow-up to PR #313: the OLT column sync runs between the
    // cleanup and the schema query (cleanup -> sync -> schema), so the
    // network_devices columns exist even if the schema query rolls back.
    // The fake has no network_devices_table in its to_regclass rows, so
    // the sync clean-skips here — only its probe position is asserted.
    const syncAt = calls.findIndex((s) => s.includes("to_regclass('public.network_devices')"));
    assert.ok(syncAt > deleteAt && schemaAt > syncAt, "the OLT column sync probe must run after the cleanup and before the schema query");
    assert.equal(fake.state.transactions.length, 5, "the unmatched row is gone before the schema is applied");
  } finally {
    db.query = oldQuery;
    db.testConnection = oldTestConnection;
  }
});

test("(a) a cleanup failure never fails the boot", async () => {
  const oldQuery = db.query;
  const oldTestConnection = db.testConnection;
  const calls = [];
  try {
    db.testConnection = async () => true;
    db.query = async (sql) => {
      calls.push(String(sql));
      if (/^(ALTER TABLE transactions ADD COLUMN IF NOT EXISTS renewal_key|CREATE UNIQUE INDEX IF NOT EXISTS idx_(direct_renewal_key|pgw_external_trx|transactions_normalized_trx) )/.test(sql)) return { rows: [] };
      if (String(sql).includes("network_devices_router_id_fkey") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS customer_wallet_transactions") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS public.pop_hotspot_bindings") ||
          String(sql).includes("ADD COLUMN IF NOT EXISTS last_seen_at") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS public.brand_assets") ||
          String(sql).includes("CREATE TABLE IF NOT EXISTS wallet_topup_requests")) return { rows: [] };
      if (String(sql).includes("to_regclass")) throw new Error("connection reset during probe");
      if (String(sql).includes("CREATE TABLE IF NOT EXISTS transactions")) return { rows: [] };
      throw new Error("Unexpected SQL: " + String(sql).slice(0, 80));
    };
    const result = await dbInit.initializeDatabase();
    assert.equal(result.skipped, false, "the schema application still runs after a cleanup failure");
    assert.ok(calls.some((s) => s.includes("CREATE TABLE IF NOT EXISTS transactions")));
  } finally {
    db.query = oldQuery;
    db.testConnection = oldTestConnection;
  }
});

test("(a) the startup cleanup keeps the migration's order and guards (source)", () => {
  const init = read("db/init.js");
  // Order by the call sites (the SQL constants are defined above them).
  const migrateAt = init.indexOf("db.query(MIGRATE_UNMATCHED_SQL)");
  const duplicateAt = init.indexOf("db.query(DELETE_DUPLICATES_SQL)");
  const unmatchedAt = init.indexOf("db.query(DELETE_UNMATCHED_SQL)");
  const schemaAt = init.indexOf("db.query(schema)");
  assert.ok(migrateAt > 0 && duplicateAt > migrateAt && unmatchedAt > duplicateAt && schemaAt > unmatchedAt,
    "init.js must run: migrate, delete duplicates, delete unmatched, then apply the schema");
  assert.match(init, /NOT EXISTS \(SELECT 1 FROM hotspot_voucher_payments WHERE transaction_id = transactions\.id\)/);
  assert.match(init, /NOT EXISTS \(SELECT 1 FROM payment_reconciliation_audit WHERE transaction_id = transactions\.id\)/);
  assert.match(init, /AND trx_id IS NOT NULL AND TRIM\(trx_id\)<>''/);
  assert.match(init, /ON CONFLICT \(trx_id\) DO NOTHING/);
  assert.doesNotMatch(read("db/schema.sql"), /DELETE FROM transactions/, "the DELETE must never live in db/schema.sql");
});

// ---------------------------------------------------------------------------
// (b) list() — the fake evaluates the status predicate OUT OF THE SQL ITSELF,
// exactly as Postgres would, so a missing filter surfaces here.
// ---------------------------------------------------------------------------
function statusPredicateFromSql(sql) {
  // The list summary query also carries a narrower FILTER clause
  // (t.status IN ('processed','PAID')); the row-scope filter is the
  // WHERE/AND one, which admits 'processing' too — take the widest
  // status list present in the SQL.
  const matches = [...String(sql).matchAll(/(?:LOWER\()?t\.status(?:\))? IN \((?:'[^']+',?)+\)/g)];
  if (!matches.length) return () => true; // no status filter at all: every row counts (the bug)
  let allowed = [];
  let caseInsensitive = false;
  for (const match of matches) {
    const values = [...match[0].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    if (values.length > allowed.length) {
      allowed = values;
      caseInsensitive = match[0].startsWith("LOWER(");
    }
  }
  return (row) => caseInsensitive
    ? allowed.map((v) => v.toLowerCase()).includes(String(row.status || "").toLowerCase())
    : allowed.includes(row.status);
}

const LIST_FIXTURE = [
  { id: 1, trx_id: "PPPOE-1", amount: 500, status: "PAID", channel: "bkash", service_type: "pppoe", matched_username: "customer-10006" },
  { id: 2, trx_id: "HOT-1", amount: 10, status: "processed", channel: "nagad", service_type: "hotspot", matched_username: "AA:BB:CC:DD:EE:FF" },
  { id: 5, trx_id: "FLY-1", amount: 10, status: "processing", channel: "bkash", service_type: "hotspot", matched_username: "AA:BB:CC:DD:EE:01" },
  { id: 6, trx_id: "OLD-1", amount: 500, status: "unmatched", channel: "bkash", service_type: null, matched_username: null },
  { id: 8, trx_id: "DUP-1", amount: 500, status: "duplicate", channel: "bkash", service_type: null, matched_username: null }
];

function installListFake(rows) {
  const calls = [];
  const oldQuery = db.query;
  db.query = async (sql, params = []) => {
    const s = String(sql);
    calls.push(s);
    const inScope = rows.filter(statusPredicateFromSql(s));
    if (s.startsWith("SELECT COUNT(*)::int AS count FROM transactions t")) return { rows: [{ count: inScope.length }] };
    if (s.startsWith("SELECT t.*, CASE WHEN")) return { rows: inScope.map((r) => ({ ...r, customer_type: "pppoe" })) };
    if (s.includes("AS total_received")) {
      return { rows: [{ total_received: inScope.filter((r) => ["processed", "PAID"].includes(r.status)).reduce((t, r) => t + r.amount, 0), total_transactions: inScope.length }] };
    }
    throw new Error("Unexpected payment list query: " + s.slice(0, 120));
  };
  return { calls, restore: () => { db.query = oldQuery; } };
}

test("(b) the payments list() endpoint never returns an unmatched row", async () => {
  const fake = installListFake(LIST_FIXTURE);
  try {
    const res = responseRecorder();
    await paymentController.list({ query: { gateway: "all", service_type: "all", page: "1", limit: "50" } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.total, 3, "the COUNT(*) must exclude unmatched/duplicate rows");
    assert.equal(res.body.transactions.length, 3);
    assert.ok(!res.body.transactions.some((row) => ["unmatched", "duplicate"].includes(String(row.status || "").toLowerCase())));
    assert.equal(res.body.summary.total_transactions, 3, "total_transactions must exclude unmatched/duplicate rows too");
    assert.ok(fake.calls.every((s) => s.includes("LOWER(t.status) IN ('processed','paid','processing')")),
      "every list query (rows, count, summary) must carry the verified-status filter");
  } finally {
    fake.restore();
  }
});

test("(b) reseller paymentHistory() carries the same verified-status filter", async () => {
  const oldQuery = db.query;
  const calls = [];
  try {
    db.query = async (sql, params = []) => {
      const s = String(sql);
      calls.push(s);
      if (s.includes("FROM customers c")) return { rows: [{ id: 7, username: "user1" }] };
      if (s.includes("FROM transactions t")) {
        const inScope = LIST_FIXTURE.filter(statusPredicateFromSql(s));
        return { rows: inScope.map((r) => ({ id: r.id, trx_id: r.trx_id, amount: r.amount, channel: r.channel, status: r.status, created_at: new Date() })) };
      }
      throw new Error("Unexpected reseller history query: " + s.slice(0, 120));
    };
    const res = responseRecorder();
    await resellerPortalController.paymentHistory(
      { params: { id: "user1" }, auth: { resellerId: 2 }, tenantScope: { popIds: [1] } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.ok(!res.body.payments.some((row) => ["unmatched", "duplicate"].includes(String(row.status || "").toLowerCase())));
    assert.ok(calls.some((s) => s.includes("FROM transactions t") && s.includes("t.status IN ('processed','PAID','processing')")),
      "the reseller history query must filter to verified statuses, not rely on the JOIN alone");
  } finally {
    db.query = oldQuery;
  }
});

// ---------------------------------------------------------------------------
// (c) Hotspot labeling — the mirror below implements the FIXED
// hotspotTransactionSql exactly (same disjuncts, same non-empty guard on
// the hotspot_vouchers EXISTS); the source assertions tie the mirror to
// the real SQL text in controllers/paymentController.js.
// ---------------------------------------------------------------------------
function mirrorCustomerType(row, vouchers, voucherPayments) {
  const norm = (v) => String(v ?? "").trim().toLowerCase();
  const nonEmpty = (v) => String(v ?? "").trim() !== "";
  const isMac = (v) => /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(String(v ?? "").trim());
  const pppoe = norm(row.service_type) === "pppoe";
  if (pppoe) return "pppoe";
  const hotspot =
    norm(row.service_type) === "hotspot" ||
    String(row.trx_id || "").trim().toUpperCase().startsWith("SCRATCH-") ||
    voucherPayments.has(row.id) ||
    (nonEmpty(row.matched_username) && vouchers.some((hv) =>
      norm(hv.mac_address) === norm(row.matched_username) ||
      norm(hv.username) === norm(row.matched_username) ||
      norm(hv.password) === norm(row.matched_username))) ||
    isMac(row.matched_username);
  return hotspot ? "hotspot" : "unassigned";
}

test("(c) an unmatched/NULL-username row is never labeled 'hotspot'", () => {
  const vouchers = [{ id: 1, mac_address: null, username: "user-1", password: "pass-1" }];
  const voucherPayments = new Set();
  // The exact ''='' trap: voucher mac_address NULL, transaction username NULL.
  assert.equal(mirrorCustomerType(
    { id: 6, trx_id: "OLD-1", service_type: null, matched_username: null }, vouchers, voucherPayments), "unassigned");
  assert.equal(mirrorCustomerType(
    { id: 9, trx_id: "OLD-2", service_type: null, matched_username: "" }, vouchers, voucherPayments), "unassigned");
  // A stuck in-flight claim with no username is unassigned too, not Hotspot.
  assert.equal(mirrorCustomerType(
    { id: 5, trx_id: "FLY-1", status: "processing", service_type: null, matched_username: null }, vouchers, voucherPayments), "unassigned");
  // A legitimate Hotspot row with a real MAC/username IS still 'hotspot'.
  assert.equal(mirrorCustomerType(
    { id: 2, trx_id: "HOT-1", service_type: null, matched_username: "AA:BB:CC:DD:EE:FF" },
    [{ id: 1, mac_address: "AA:BB:CC:DD:EE:FF", username: null, password: null }], voucherPayments), "hotspot");
  assert.equal(mirrorCustomerType(
    { id: 3, trx_id: "HOT-2", service_type: null, matched_username: "AA:BB:CC:DD:EE:01" }, vouchers, voucherPayments), "hotspot",
    "a MAC-shaped username still labels Hotspot through the regex disjunct");
  assert.equal(mirrorCustomerType(
    { id: 4, trx_id: "HOT-3", service_type: "hotspot", matched_username: null }, vouchers, voucherPayments), "hotspot");
});

test("(c) the hotspot_vouchers EXISTS in list() is guarded by a non-empty matched_username (source)", () => {
  const source = read("controllers/paymentController.js");
  const match = source.match(/const hotspotTransactionSql="([^"]+)";/);
  assert.ok(match, "hotspotTransactionSql must exist");
  assert.match(match[1], /BTRIM\(COALESCE\(t\.matched_username,''\)\)<>'' AND EXISTS \(SELECT 1 FROM hotspot_vouchers hv WHERE/,
    "the voucher EXISTS must only run when matched_username is non-empty, so '' can never equal ''");
  assert.match(match[1], /hotspot_vouchers hv WHERE/);
  assert.match(match[1], /hv\.mac_address/);
  assert.match(match[1], /hv\.password/);
});

test("(c) list() with the Hotspot filter never surfaces a NULL-username row", async () => {
  const rows = [
    { id: 5, trx_id: "FLY-1", amount: 10, status: "processing", channel: "bkash", service_type: null, matched_username: null },
    { id: 2, trx_id: "HOT-1", amount: 10, status: "processed", channel: "nagad", service_type: null, matched_username: "AA:BB:CC:DD:EE:FF" }
  ];
  const vouchers = [{ id: 1, mac_address: null, username: "user-1", password: "pass-1" }];
  const oldQuery = db.query;
  try {
    db.query = async (sql, params = []) => {
      const s = String(sql);
      // The fake applies the same predicates the SQL carries: the verified
      // status filter, plus the Hotspot predicate (mirror of
      // hotspotTransactionSql) when service_type=hotspot is requested.
      const inScope = rows.filter(statusPredicateFromSql(s));
      const hotspotOnly = s.includes("hotspot_voucher_payments") && s.includes("hotspot_vouchers")
        ? inScope.filter((r) => mirrorCustomerType(r, vouchers, new Set()) === "hotspot")
        : inScope;
      if (s.startsWith("SELECT COUNT(*)::int AS count FROM transactions t")) return { rows: [{ count: hotspotOnly.length }] };
      if (s.startsWith("SELECT t.*, CASE WHEN")) return { rows: hotspotOnly.map((r) => ({ ...r, customer_type: mirrorCustomerType(r, vouchers, new Set()) })) };
      if (s.includes("AS total_received")) return { rows: [{ total_received: 0, total_transactions: hotspotOnly.length }] };
      throw new Error("Unexpected payment list query: " + s.slice(0, 120));
    };
    const res = responseRecorder();
    await paymentController.list({ query: { gateway: "all", service_type: "hotspot", page: "1", limit: "50" } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.total, 1, "only the real-MAC Hotspot row appears under the Hotspot filter");
    assert.equal(res.body.transactions[0].id, 2);
    assert.equal(res.body.transactions[0].customer_type, "hotspot");
  } finally {
    db.query = oldQuery;
  }
});

// ---------------------------------------------------------------------------
// (d) No INSERT path writes an unmatched transactions row.
// ---------------------------------------------------------------------------
test("(d) no INSERT INTO transactions anywhere writes status 'unmatched' (source)", () => {
  const skipDirs = new Set(["node_modules", ".git", "test"]);
  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) walk(path.join(dir, entry.name));
      } else if (/\.(js|sql)$/.test(entry.name)) {
        files.push(path.join(dir, entry.name));
      }
    }
  })(root);
  assert.ok(files.length > 50, "the source scan must cover the app, found " + files.length + " files");
  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    let at = 0;
    while ((at = content.indexOf("INSERT INTO transactions", at)) !== -1) {
      const window = content.slice(at, at + 800);
      assert.doesNotMatch(window, /'unmatched'/,
        file + ": an INSERT INTO transactions writes 'unmatched'");
      at += 1;
    }
  }
  // The only 'unmatched' status literal written by app code goes to the
  // separate quarantine table for rejected/untrusted webhook payloads —
  // never to transactions.
  const controller = read("controllers/paymentController.js");
  assert.match(controller, /INSERT INTO payment_webhook_quarantine\(status,rejection_code,raw_payload\) VALUES\('unmatched'/);
});

test("(d) an unmatched SMS goes to the inbox only and creates zero transactions rows", async () => {
  const oldQuery = db.query;
  const oldGet = webhookSettings.get;
  const calls = [];
  try {
    webhookSettings.get = async () => ({ secret: "test-webhook-secret", senders: parser.OFFICIAL_SENDERS, recipients: {} });
    db.query = async (sql, params = []) => {
      const s = String(sql);
      calls.push(s);
      if (s.includes("SELECT key,value FROM app_settings WHERE key IN ('personal_payment_webhook_enabled'")) {
        return { rows: [
          { key: "personal_payment_webhook_enabled", value: "true" },
          { key: "personal_payment_webhook_secret", value: "test-webhook-secret" }
        ] };
      }
      if (s.startsWith("SELECT id,status,used FROM transactions")) return { rows: [] };
      if (s.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))")) return { rows: [] };
      if (s.startsWith("INSERT INTO mfs_sms_inbox(channel,trx_id,sender_phone,amount,reference_user,service_type,raw_sms)")) {
        return { rows: [{ id: 801, trx_id: "ZZZ111222", channel: "bkash", sender_phone: "01799999999", amount: 500, reference_user: null, service_type: null, raw_sms: "sms", claimed_at: null }] };
      }
      throw new Error("Unexpected database query: " + s.slice(0, 120));
    };
    // No Ref in the SMS: no PPPoE customer can be resolved, so the payment
    // is recorded in the raw-SMS inbox only and never becomes a row.
    const req = {
      body: { sender: "bKash", message: "bKash Payment Received Tk 500.00 from 01799999999 TrxID ZZZ111222" },
      query: {}, headers: {},
      get(name) { return name.toLowerCase() === "x-webhook-token" ? "test-webhook-secret" : ""; }
    };
    const res = responseRecorder();
    await paymentController.webhook(req, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "received");
    assert.equal(res.body.code, "SMS_RECORDED");
    assert.ok(calls.some((s) => s.startsWith("INSERT INTO mfs_sms_inbox")), "the SMS must be recorded in the inbox");
    assert.ok(!calls.some((s) => s.startsWith("INSERT INTO transactions")),
      "an unmatched SMS must not create a transactions row");
  } finally {
    db.query = oldQuery;
    webhookSettings.get = oldGet;
  }
});
