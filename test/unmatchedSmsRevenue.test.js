"use strict";
// Regression: an unmatched (or stuck in-flight) incoming SMS must contribute
// ৳0 to every revenue total. Verified = status IN ('processed','PAID') only.
//
// The controllers send raw SQL to Postgres; the fake db below evaluates each
// revenue query against an in-memory transactions table by reading the status
// predicate OUT OF THE SQL ITSELF, exactly as Postgres would. If a fix is
// reverted (unfiltered SUM, or the `OR used=TRUE` loophole), the fake sums
// the unmatched/processing rows too and the expected totals below fail.
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const paymentController = require("../controllers/paymentController");
const dashboardController = require("../controllers/dashboardController");
const reportController = require("../controllers/reportController");
const walletService = require("../services/customerWalletService");

function res() {
  return {
    statusCode: 200, body: null,
    set() { return this; },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; }
  };
}

// Mixed-status fixture. Expected verified total = 500 + 500 + 100 = 1100
// (rows 1, 2, 6). Row 3 is an unmatched personal transfer, row 4 is a stuck
// in-flight claim (processing + used=true), row 5 is a duplicate.
const MIXED = [
  { id: 1, amount: 500, status: "processed",  used: true,  channel: "bkash", claim_flow: "pppoe",   matched_username: "customer-10006", hotspotLinked: false },
  { id: 2, amount: 500, status: "PAID",       used: true,  channel: "cash",  claim_flow: "pppoe",   matched_username: "customer-10007", hotspotLinked: false },
  { id: 3, amount: 500, status: "unmatched",  used: false, channel: "bkash", claim_flow: null,      matched_username: null,             hotspotLinked: false },
  { id: 4, amount: 300, status: "processing", used: true,  channel: "bkash", claim_flow: "hotspot", matched_username: "AA:BB:CC:DD:EE:FF", hotspotLinked: true },
  { id: 5, amount: 200, status: "duplicate",  used: false, channel: "nagad", claim_flow: null,      matched_username: null,             hotspotLinked: false },
  { id: 6, amount: 100, status: "processed",  used: false, channel: "nagad", claim_flow: "hotspot", matched_username: "AA:BB:CC:DD:EE:01", hotspotLinked: true }
];
const VERIFIED_TOTAL = 1100; // 500 + 500 + 100
const VERIFIED_COUNT = 3;

// The status predicate a query actually applies, derived from its SQL.
function statusPredicate(sql) {
  if (/OR\s+used\s*=\s*TRUE/i.test(sql)) {
    // The old loophole: any used row counts, even a stuck `processing` claim.
    return (r) => ["processed", "paid", "success"].includes(String(r.status).toLowerCase()) || r.used === true;
  }
  if (/status IN \('processed','PAID'\)/.test(sql)) {
    return (r) => r.status === "processed" || r.status === "PAID";
  }
  if (/LOWER\((?:t\.)?status\) IN \('processed','paid'\)/.test(sql)) {
    return (r) => ["processed", "paid"].includes(String(r.status).toLowerCase());
  }
  return () => true; // no status filter at all: every row counts (the bug)
}

// The Hotspot-link gate: present in the fixed Hotspot summary and (before
// fix 6) in the Collection report. When present, only Hotspot-linked rows
// count; when absent, every verified row counts.
function linkPredicate(sql) {
  const gated = /claim_flow IN \('hotspot','manual_hotspot'\)/.test(sql)
    || /EXISTS \(SELECT 1 FROM hotspot_voucher_payments hp WHERE hp\.transaction_id=t\.id\)/.test(sql);
  return gated ? (r) => r.hotspotLinked === true : () => true;
}

const sum = (rows) => rows.reduce((total, r) => total + Number(r.amount || 0), 0);

// Fake db.query: answers each revenue query from `rows` using the predicates
// the SQL itself carries. `calls` records every statement for assertions.
function installFake(t, rows) {
  const calls = [];
  t.mock.method(db, "query", async (sql, params = []) => {
    calls.push(String(sql));
    const s = String(sql);
    const verified = statusPredicate(s);
    const linked = linkPredicate(s);
    const inScope = rows.filter((r) => verified(r) && linked(r));

    // paymentController.summary() — startsWith, because businessOverview's
    // paid CTE also selects an AS today_collection column.
    if (s.startsWith("SELECT COALESCE(SUM(amount),0) AS today_collection")) {
      return { rows: [{ today_collection: sum(inScope), processed_today: rows.filter((r) => r.status === "processed" || r.status === "PAID").length }] };
    }
    // paymentController.list() summary — total_received is FILTER-scoped,
    // total_transactions / unmatched_count are ledger diagnostics (all rows).
    if (s.includes("AS total_received")) {
      const filteredSum = /SUM\(t\.amount\) FILTER \(WHERE t\.status IN \('processed','PAID'\)\)/.test(s)
        ? sum(rows.filter((r) => r.status === "processed" || r.status === "PAID"))
        : sum(rows);
      return { rows: [{ total_received: filteredSum, total_transactions: rows.length, unmatched_count: rows.filter((r) => r.status === "unmatched").length }] };
    }
    // paymentController.list() count + page rows
    if (s.startsWith("SELECT COUNT(*)::int AS count FROM transactions t")) return { rows: [{ count: rows.length }] };
    if (s.startsWith("SELECT t.*, CASE WHEN")) return { rows: [] };
    // paymentController.summary() recent rows (ledger view, not a total)
    if (s.startsWith("SELECT * FROM transactions ORDER BY created_at DESC LIMIT 8")) return { rows: [] };
    // dashboardController.stats() today + MTD
    if (s.includes("AS amount,COUNT(*)::int AS count FROM transactions")) {
      return { rows: [{ amount: sum(inScope), count: inScope.length }] };
    }
    if (s.includes("AS amount FROM transactions WHERE created_at >= (date_trunc('month'")) {
      return { rows: [{ amount: sum(inScope) }] };
    }
    if (s.includes("SELECT username FROM customers")) return { rows: [] };
    if (s.includes("hours_remaining")) return { rows: [] };
    if (s.startsWith("SELECT trx_id,channel,amount,status,created_at FROM transactions")) {
      return { rows: rows.map((r) => ({ trx_id: "TX" + r.id, channel: r.channel, amount: r.amount, status: r.status, created_at: new Date() })) };
    }
    // dashboardController.businessOverview()
    if (s.includes("AS total_income")) {
      const total = sum(inScope);
      return { rows: [{ total_income: total, weekly_income: total, monthly_income: total, yearly_income: total, today_collection: total, outstanding_due: 0, due_accounts: 0 }] };
    }
    if (s.includes("AS total_pppoe")) return { rows: [{ total_pppoe: 0, active_pppoe: 0, active_pppoe_current: 0 }] };
    if (s.includes("AS active_hotspot")) return { rows: [{ active_hotspot: 0, total_hotspot: 0 }] };
    if (s.includes("AS active_pops")) return { rows: [{ active_pops: 0, active_resellers: 0, active_staff: 0 }] };
    if (s.includes("AS expiring_soon")) return { rows: [{ expiring_soon: 0, expiring_hotspot: 0, open_tickets: 0 }] };
    // reportController.collection()
    if (s.includes("::numeric(14,2) total,COALESCE(SUM(t.amount) FILTER(WHERE LOWER(t.channel)='cash')")) {
      return { rows: [{ total: sum(inScope), cash: sum(inScope.filter((r) => String(r.channel).toLowerCase() === "cash")), mfs: sum(inScope.filter((r) => String(r.channel).toLowerCase() !== "cash")), count: inScope.length }] };
    }
    if (s.includes("SELECT t.created_at,t.matched_username,t.sender_phone,t.amount,t.channel,t.trx_id")) return { rows: [] };
    // reportController.hotspot() summary
    if (s.includes("earnings,COUNT(*)::int sales")) {
      return { rows: [{ earnings: sum(inScope), sales: inScope.length, users: new Set(inScope.map((r) => r.matched_username).filter(Boolean)).size, online_mfs_sales: 0, scratch_card_sales: 0, admin_manual_sales: 0 }] };
    }
    if (s.includes("profile_name,COALESCE(SUM(hp.amount)")) return { rows: [] };
    if (s.includes("SELECT t.sender_phone,COALESCE(hp.profile")) return { rows: [] };
    throw new Error("Unexpected SQL in unmatchedSmsRevenue fake: " + s.slice(0, 120));
  });
  return calls;
}

// Run every revenue total the fix touched against the same fixture rows.
async function runAllTotals(rows, iface) {
  const paymentSummary = res();
  await paymentController.summary({}, paymentSummary);
  const listRes = res();
  await paymentController.list({ query: { gateway: "all", service_type: "all", page: "1", limit: "50" } }, listRes);
  const statsRes = res();
  await dashboardController.stats({ query: { interface: iface } }, statsRes);
  const overviewRes = res();
  await dashboardController.businessOverview({}, overviewRes);
  const collectionRes = res();
  await reportController.collection({ query: {} }, collectionRes);
  const hotspotRes = res();
  await reportController.hotspot({ query: {} }, hotspotRes);
  return {
    paymentToday: Number(paymentSummary.body.summary.today_collection),
    paymentProcessedToday: Number(paymentSummary.body.summary.processed_today),
    listTotalReceived: Number(listRes.body.summary.total_received),
    listTotalTransactions: Number(listRes.body.summary.total_transactions),
    listUnmatchedCount: Number(listRes.body.summary.unmatched_count),
    statsToday: Number(statsRes.body.billing.todayAmount),
    statsTodayCount: Number(statsRes.body.billing.todayTransactions),
    statsMtd: Number(statsRes.body.billing.mtdAmount),
    overviewTotal: Number(overviewRes.body.financial.totalIncome),
    overviewMonthly: Number(overviewRes.body.financial.monthlyIncome),
    overviewYearly: Number(overviewRes.body.financial.yearlyIncome),
    overviewToday: Number(overviewRes.body.financial.todayCollection),
    collectionTotal: Number(collectionRes.body.summary.total),
    collectionCash: Number(collectionRes.body.summary.cash),
    collectionMfs: Number(collectionRes.body.summary.mfs),
    collectionCount: Number(collectionRes.body.summary.count),
    hotspotEarnings: Number(hotspotRes.body.summary.earnings),
    hotspotSales: Number(hotspotRes.body.summary.sales),
    hotspotUsers: Number(hotspotRes.body.summary.users)
  };
}

test("unmatched SMS contributes ৳0: mixed statuses sum only processed/PAID", async (t) => {
  const calls = installFake(t, MIXED);
  const totals = await runAllTotals(MIXED, "aggregate");

  assert.equal(totals.paymentToday, VERIFIED_TOTAL);
  assert.equal(totals.paymentProcessedToday, VERIFIED_COUNT);
  assert.equal(totals.listTotalReceived, VERIFIED_TOTAL);
  assert.equal(totals.listTotalTransactions, MIXED.length, "ledger diagnostics still count every row");
  assert.equal(totals.listUnmatchedCount, 1, "ledger diagnostics still count the unmatched row");
  assert.equal(totals.statsToday, VERIFIED_TOTAL);
  assert.equal(totals.statsTodayCount, VERIFIED_COUNT);
  assert.equal(totals.statsMtd, VERIFIED_TOTAL);
  assert.equal(totals.overviewTotal, VERIFIED_TOTAL);
  assert.equal(totals.overviewMonthly, VERIFIED_TOTAL);
  assert.equal(totals.overviewYearly, VERIFIED_TOTAL);
  assert.equal(totals.overviewToday, VERIFIED_TOTAL);
  // Collection counts ALL verified payments (PPPoE included): 500 + 500 + 100.
  assert.equal(totals.collectionTotal, VERIFIED_TOTAL);
  assert.equal(totals.collectionCash, 500);
  assert.equal(totals.collectionMfs, 600);
  assert.equal(totals.collectionCount, VERIFIED_COUNT);
  // Hotspot earnings count only Hotspot-linked verified rows: row 6 (৳100).
  // PPPoE PAID renewals, cash markPaid rows and wallet rows are excluded.
  assert.equal(totals.hotspotEarnings, 100);
  assert.equal(totals.hotspotSales, 1);
  assert.equal(totals.hotspotUsers, 1);

  // The SQL itself must carry the strict filter — no `OR used=TRUE` loophole.
  const sql = calls.join("\n");
  assert.match(sql, /FROM transactions WHERE created_at::date=CURRENT_DATE AND status IN \('processed','PAID'\)/);
  assert.match(sql, /SUM\(t\.amount\) FILTER \(WHERE t\.status IN \('processed','PAID'\)\)/);
  assert.match(sql, /LOWER\(status\) IN \('processed','paid'\)/);
  assert.match(sql, /LOWER\(t\.status\) IN \('processed','paid'\)/);
  assert.match(sql, /EXISTS \(SELECT 1 FROM hotspot_voucher_payments hp WHERE hp\.transaction_id=t\.id\) OR t\.claim_flow IN \('hotspot','manual_hotspot'\) OR t\.matched_username IS NULL/);
  assert.doesNotMatch(sql, /OR used=TRUE/);
  assert.doesNotMatch(sql, /OR t\.used=TRUE/);
  assert.doesNotMatch(sql, /'success'/);
});

test("a lone unmatched SMS totals exactly ৳0 in every revenue total", async (t) => {
  const onlyUnmatched = [{ id: 9, amount: 500, status: "unmatched", used: false, channel: "bkash", claim_flow: null, matched_username: null, hotspotLinked: false }];
  installFake(t, onlyUnmatched);
  const totals = await runAllTotals(onlyUnmatched, "ether1");
  assert.equal(totals.paymentToday, 0);
  assert.equal(totals.listTotalReceived, 0);
  assert.equal(totals.listTotalTransactions, 1, "the ledger still lists the row");
  assert.equal(totals.listUnmatchedCount, 1);
  assert.equal(totals.statsToday, 0);
  assert.equal(totals.statsTodayCount, 0);
  assert.equal(totals.statsMtd, 0);
  assert.equal(totals.overviewTotal, 0);
  assert.equal(totals.overviewMonthly, 0);
  assert.equal(totals.overviewYearly, 0);
  assert.equal(totals.overviewToday, 0);
  assert.equal(totals.collectionTotal, 0);
  assert.equal(totals.collectionCount, 0);
  assert.equal(totals.hotspotEarnings, 0);
  assert.equal(totals.hotspotSales, 0);
});

test("boundary: a stuck `processing` claim with used=true is NOT revenue", async (t) => {
  const stuck = [
    { id: 10, amount: 300, status: "processing", used: true, channel: "bkash", claim_flow: "hotspot", matched_username: "AA:BB:CC:DD:EE:FF", hotspotLinked: true },
    { id: 11, amount: 100, status: "processed", used: true, channel: "bkash", claim_flow: "pppoe", matched_username: "customer-10006", hotspotLinked: false }
  ];
  installFake(t, stuck);
  const totals = await runAllTotals(stuck, "ether2");
  assert.equal(totals.paymentToday, 100);
  assert.equal(totals.statsToday, 100);
  assert.equal(totals.statsMtd, 100);
  assert.equal(totals.overviewTotal, 100);
  assert.equal(totals.collectionTotal, 100);
  assert.equal(totals.hotspotEarnings, 0, "the stuck Hotspot claim is not Hotspot earnings either");
});

// ---------------------------------------------------------------------------
// Fix 7: wallet approveTopupRequest may only claim an `unmatched` row.
// The fake honours the status predicate the SQL itself carries: if the
// UPDATE lacks LOWER(status)='unmatched', a non-unmatched row gets flipped
// and the test below fails.
// ---------------------------------------------------------------------------
const CUSTOMER_ID = 10006;
function createWalletFake({ tx }) {
  const state = {
    balanceCents: 0,
    ledger: [],
    tx: tx ? { ...tx } : null,
    requests: [{ id: 1, customer_id: CUSTOMER_ID, trx_id: "76TEST001", amount: "1200.00", method: "nagad", channel: "cash_in", status: "pending" }]
  };
  const client = {
    async query(sql, values = []) {
      if (sql.includes("pg_advisory_xact_lock")) return { rows: [] };
      if (sql.includes("FROM wallet_topup_requests WHERE id=$1 AND customer_id=$2")) {
        const found = state.requests.find((r) => r.id === Number(values[0]) && r.customer_id === Number(values[1]));
        return { rows: found ? [{ ...found }] : [] };
      }
      if (sql.includes("FROM customer_wallet_transactions WHERE reference_trx_id=$1")) {
        return { rows: state.ledger.filter((row) => row.reference_trx_id === values[0]) };
      }
      if (sql.includes("FROM customers WHERE id=$1 LIMIT 1 FOR UPDATE")) {
        return { rows: [{ id: CUSTOMER_ID, username: "customer-10006", phone: "01712345678", wallet_balance: "0.00" }] };
      }
      if (sql.includes("UPDATE customers SET wallet_balance=$1::numeric WHERE id=$2 AND wallet_balance=$3::numeric")) {
        state.balanceCents = walletService.moneyCents(values[0]);
        return { rowCount: 1, rows: [{ wallet_balance: values[0] }] };
      }
      if (sql.includes("INSERT INTO customer_wallet_transactions")) {
        const row = { id: state.ledger.length + 1, customer_id: values[0], reference_trx_id: values[4], idempotency_key: values[7] };
        state.ledger.push(row);
        return { rowCount: 1, rows: [{ id: row.id }] };
      }
      if (sql.includes("SET status='PAID', used=true, claimed_at=COALESCE")) {
        // Only claim when the SQL's own predicate allows this row: unmatched
        // status and unused. Mirrors Postgres evaluating the WHERE clause.
        const requiresUnmatched = sql.includes("LOWER(status)='unmatched'");
        const statusOk = !requiresUnmatched || String(state.tx?.status || "").toLowerCase() === "unmatched";
        if (state.tx && state.tx.trx_id === values[1] && !state.tx.used && statusOk) {
          state.tx.used = true;
          state.tx.status = "PAID";
        }
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("UPDATE wallet_topup_requests SET status='approved'")) {
        const row = state.requests.find((r) => r.id === Number(values[1]) && r.status === "pending");
        if (!row) return { rowCount: 0, rows: [] };
        row.status = "approved";
        return { rowCount: 1, rows: [{ id: row.id }] };
      }
      throw new Error("Unexpected SQL in wallet fake: " + sql.slice(0, 120));
    }
  };
  return { state, withTransaction: (callback) => callback(client) };
}

test("wallet approve claims an arrived unmatched TrxID as PAID", async (t) => {
  const fake = createWalletFake({ tx: { id: 7001, trx_id: "76TEST001", status: "unmatched", used: false } });
  t.mock.method(db, "withTransaction", fake.withTransaction);
  const result = await walletService.approveTopupRequest({ customerId: CUSTOMER_ID, requestId: 1, adminId: "admin" });
  assert.equal(result.balanceAfter, 1200);
  assert.equal(fake.state.tx.status, "PAID");
  assert.equal(fake.state.tx.used, true);
  assert.equal(fake.state.requests[0].status, "approved");
});

test("wallet approve must NOT claim a row that is already verified (processed, unused)", async (t) => {
  const fake = createWalletFake({ tx: { id: 7001, trx_id: "76TEST001", status: "processed", used: false } });
  t.mock.method(db, "withTransaction", fake.withTransaction);
  const result = await walletService.approveTopupRequest({ customerId: CUSTOMER_ID, requestId: 1, adminId: "admin" });
  assert.equal(result.balanceAfter, 1200, "the wallet credit itself still succeeds");
  assert.equal(fake.state.tx.status, "processed", "a verified PPPoE payment must not be re-stamped PAID for the wallet");
  assert.equal(fake.state.tx.used, false);
  assert.equal(fake.state.requests[0].status, "approved");
});
