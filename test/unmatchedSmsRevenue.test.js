"use strict";
// Regression: a raw-SMS inbox row (or stuck in-flight claim) must contribute
// ৳0 to every revenue total. Verified = status IN ('processed','PAID') only.
// There is no `unmatched` transactions row any more: an SMS that does not
// match a customer lives ONLY in mfs_sms_inbox, which no revenue query
// touches.
//
// The controllers send raw SQL to Postgres; the fake db below evaluates each
// revenue query against an in-memory transactions table by reading the status
// predicate OUT OF THE SQL ITSELF, exactly as Postgres would. If a fix is
// reverted (unfiltered SUM, or the `OR used=TRUE` loophole), the fake sums
// the processing rows too and the expected totals below fail.
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const paymentController = require("../controllers/paymentController");
const dashboardController = require("../controllers/dashboardController");
const tenantContext = require("../services/tenantContext");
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
// (rows 1, 2, 6). Row 4 is a stuck in-flight claim (processing + used=true).
// There is no unmatched/duplicate row: those statuses no longer exist in
// transactions — an unmatched SMS lives only in mfs_sms_inbox.
const MIXED = [
  { id: 1, amount: 500, status: "processed",  used: true,  channel: "bkash", claim_flow: "pppoe",   matched_username: "customer-10006", hotspotLinked: false },
  { id: 2, amount: 500, status: "PAID",       used: true,  channel: "cash",  claim_flow: "pppoe",   matched_username: "customer-10007", hotspotLinked: false },
  { id: 4, amount: 300, status: "processing", used: true,  channel: "bkash", claim_flow: "hotspot", matched_username: "AA:BB:CC:DD:EE:FF", hotspotLinked: true },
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
  const wherePart = sql.split(/\bWHERE\b/i).slice(-1)[0] || "";
  const gated = /claim_flow.*IN \('hotspot','manual_hotspot'\)/.test(wherePart)
    || /EXISTS \(SELECT 1 FROM hotspot_voucher_payments hp WHERE hp\.transaction_id=t\.id\)/.test(wherePart);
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
    // total_transactions is a ledger diagnostic (all rows). There is no
    // unmatched_count any more.
    if (s.includes("AS total_received")) {
      const filteredSum = /SUM\(t\.amount\) FILTER \(WHERE (?:LOWER\()?t\.status(?:\))? IN \('processed','(?:PAID|paid)'\)\)/.test(s)
        ? sum(rows.filter((r) => ["processed", "paid"].includes(String(r.status || "").toLowerCase())))
        : sum(rows);
      return { rows: [{ total_received: filteredSum, total_transactions: rows.length }] };
    }
    // paymentController.list() count + page rows
    if (s.startsWith("SELECT COUNT(*)::int AS count FROM transactions t")) return { rows: [{ count: rows.length }] };
    if (s.startsWith("SELECT t.*, CASE WHEN")) return { rows: [] };
    // paymentController.summary() recent rows (ledger view, not a total) —
    // status-filtered to verified rows only.
    if (s.startsWith("SELECT * FROM transactions WHERE LOWER(status) IN ('processed','paid') ORDER BY created_at DESC LIMIT 8")) return { rows: [] };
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
    if (s.includes("AS pppoe_total") && s.includes("AS hotspot_total")) {
      return { rows: [{ total: sum(inScope), cash: sum(inScope.filter((r) => String(r.channel).toLowerCase() === "cash")), bank: 0, mfs: sum(inScope.filter((r) => String(r.channel).toLowerCase() !== "cash")), pppoe_total: sum(inScope), hotspot_total: 0, count: inScope.length, pppoe_count: inScope.length, hotspot_count: 0 }] };
    }
    if (s.includes("AS package_name,COUNT(*)::int AS count")) return { rows: [] };
    if (s.includes("SELECT t.id,t.created_at,t.matched_username,t.sender_phone,t.amount,t.channel,t.trx_id")) return { rows: [] };
    // reportController.hotspot() summary
    if (s.includes("AS earnings") && s.includes("online_mfs_sales")) {
      return { rows: [{ earnings: sum(inScope), sales: inScope.length, users: new Set(inScope.map((r) => r.matched_username).filter(Boolean)).size, online_mfs_sales: 0, scratch_card_sales: 0, admin_manual_sales: 0 }] };
    }
    if (s.includes("AS profile_name,COALESCE(MAX(hp.amount)")) return { rows: [] };
    if (s.includes("SELECT t.sender_phone,")) return { rows: [] };
    throw new Error("Unexpected SQL in unmatchedSmsRevenue fake: " + s.slice(0, 120));
  });
  return calls;
}

// Run every revenue total the fix touched against the same fixture rows.
async function runAllTotals(rows, iface) {
  return tenantContext.run(1, async () => {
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
  await reportController.hotspot({ query: {}, tenantId: 1 }, hotspotRes);
  return {
    paymentToday: Number(paymentSummary.body.summary.today_collection),
    paymentProcessedToday: Number(paymentSummary.body.summary.processed_today),
    listTotalReceived: Number(listRes.body.summary.total_received),
    listTotalTransactions: Number(listRes.body.summary.total_transactions),
    listHasUnmatchedCount: "unmatched_count" in (listRes.body.summary || {}),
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
  });
}

test("inbox-only SMS contributes ৳0: mixed statuses sum only processed/PAID", async (t) => {
  const calls = installFake(t, MIXED);
  const totals = await runAllTotals(MIXED, "aggregate");

  assert.equal(totals.paymentToday, VERIFIED_TOTAL);
  assert.equal(totals.paymentProcessedToday, VERIFIED_COUNT);
  assert.equal(totals.listTotalReceived, VERIFIED_TOTAL);
  assert.equal(totals.listTotalTransactions, MIXED.length, "ledger diagnostics still count every row");
  assert.equal(totals.listHasUnmatchedCount, false, "the list summary must not return an unmatched_count");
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
  assert.match(sql, /FROM transactions WHERE created_at >= \(\(NOW\(\) AT TIME ZONE 'Asia\/Dhaka'\)::date\)::timestamp AT TIME ZONE 'Asia\/Dhaka' AND created_at < \(\(\(NOW\(\) AT TIME ZONE 'Asia\/Dhaka'\)::date \+ 1\)::timestamp AT TIME ZONE 'Asia\/Dhaka'\) AND LOWER\(status\) IN \('processed','paid'\)/);
  assert.match(sql, /SUM\(t\.amount\) FILTER \(WHERE (?:LOWER\()?t\.status(?:\))? IN \('processed','(?:PAID|paid)'\)\)/);
  assert.match(sql, /LOWER\(status\) IN \('processed','paid'\)/);
  assert.match(sql, /LOWER\(t\.status\) IN \('processed','paid'\)/);
  assert.match(sql, /hp\.transaction_id IS NOT NULL OR COALESCE\(t\.claim_flow,''\) IN \('hotspot','manual_hotspot'\)/);
  assert.doesNotMatch(sql, /OR used=TRUE/);
  assert.doesNotMatch(sql, /OR t\.used=TRUE/);
  assert.doesNotMatch(sql, /'success'/);
  assert.doesNotMatch(sql, /mfs_sms_inbox/, "no revenue query may read the raw-SMS inbox");
});

test("an inbox-only SMS (no transactions row) totals exactly ৳0 in every revenue total", async (t) => {
  // The SMS lives only in mfs_sms_inbox, so the transactions table is
  // empty: every total is 0 and the ledger lists nothing.
  const noRows = [];
  const calls = installFake(t, noRows);
  const totals = await runAllTotals(noRows, "ether1");
  assert.equal(totals.paymentToday, 0);
  assert.equal(totals.listTotalReceived, 0);
  assert.equal(totals.listTotalTransactions, 0, "no transactions row exists for an inbox-only SMS");
  assert.equal(totals.listHasUnmatchedCount, false);
  assert.doesNotMatch(calls.join("\n"), /mfs_sms_inbox/, "no revenue query may read the raw-SMS inbox");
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
// Fix 7: wallet approveTopupRequest claims an arrived SMS from
// mfs_sms_inbox and records a verified PAID transactions row for it.
// A conflict or an existing claim cannot authorize another credit.
const cashInSms = "Cash In Received. Amount: Tk 1200.00 TxnID: 76TEST001";
// ---------------------------------------------------------------------------
const CUSTOMER_ID = 10006;
function createWalletFake({ sms, existingTx }) {
  const state = {
    balanceCents: 0,
    ledger: [],
    sms: sms ? { raw_sms: cashInSms, ...sms } : null,
    txRows: existingTx ? [{ ...existingTx }] : [],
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
      if (sql.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))")) {
        const found = state.sms && String(state.sms.trx_id).toUpperCase() === String(values[0]).toUpperCase() ? state.sms : null;
        return { rows: found ? [{ ...found }] : [] };
      }
      if (sql.startsWith("INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,used,claimed_at,claimed_by,claim_flow,service_type,reference_user)")) {
        // ON CONFLICT (trx_id) DO NOTHING: an existing verified row wins.
        if (state.txRows.some((row) => String(row.trx_id).toUpperCase() === String(values[1]).toUpperCase())) return { rows: [] };
        const row = { id: 7001, trx_id: values[1], status: "PAID", used: true };
        state.txRows.push(row);
        return { rows: [{ id: row.id }] };
      }
      if (sql.startsWith("UPDATE mfs_sms_inbox SET claimed_at=NOW()")) {
        assert.match(sql, /claimed_at IS NULL/);
        if (!state.sms || state.sms.claimed_at || state.sms.id !== values[2]) return { rows: [] };
        Object.assign(state.sms, {claimed_at:new Date().toISOString(), claimed_by:values[0], claim_flow:values[1]});
        return { rowCount: 1, rows: [{...state.sms}] };
      }
      if (sql.startsWith("UPDATE mfs_sms_inbox SET transaction_id=$1")) {
        assert.equal(state.sms.id, values[1]);
        assert.ok(state.sms.claimed_at);
        state.sms.transaction_id = values[0];
        return { rowCount: 1, rows: [{id:state.sms.id}] };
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

test("wallet approve claims an arrived SMS as a verified PAID row", async (t) => {
  const fake = createWalletFake({ sms: { id: 55, trx_id: "76TEST001", channel: "nagad", sender_phone: "01712345678", amount: 1200, reference_user: null, claimed_at: null, transaction_id: null } });
  t.mock.method(db, "withTransaction", fake.withTransaction);
  const result = await tenantContext.run(1, () => walletService.approveTopupRequest({ customerId: CUSTOMER_ID, requestId: 1, adminId: "admin" }));
  assert.equal(result.balanceAfter, 1200);
  assert.equal(fake.state.txRows.length, 1, "one verified PAID transactions row is recorded");
  assert.equal(fake.state.txRows[0].status, "PAID");
  assert.ok(fake.state.sms.claimed_at, "the SMS row is marked claimed");
  assert.equal(fake.state.sms.transaction_id, 7001, "the SMS row links to the verified row");
  assert.equal(fake.state.requests[0].status, "approved");
});

test("wallet approve must NOT re-claim an SMS that is already claimed", async (t) => {
  const fake = createWalletFake({ sms: { id: 55, trx_id: "76TEST001", channel: "nagad", sender_phone: "01712345678", amount: 1200, reference_user: null, claimed_at: "2026-12-07T00:00:00.000Z", claimed_by: "customer-10006", claim_flow: "wallet", transaction_id: 7001 }, existingTx: { id: 7001, trx_id: "76TEST001", status: "PAID", used: true } });
  t.mock.method(db, "withTransaction", fake.withTransaction);
  await assert.rejects(
    tenantContext.run(1, () => walletService.approveTopupRequest({ customerId: CUSTOMER_ID, requestId: 1, adminId: "admin" })),
    {code:"TRX_ALREADY_USED"}
  );
  assert.equal(fake.state.balanceCents, 0);
  assert.equal(fake.state.ledger.length, 0);
  assert.equal(fake.state.requests[0].status, "pending");
  assert.equal(fake.state.txRows.length, 1, "no second transactions row is created");
  assert.equal(fake.state.sms.claimed_at, "2026-12-07T00:00:00.000Z", "the earlier claim is untouched");
  assert.equal(fake.state.sms.transaction_id, 7001);
  assert.equal(fake.state.txRows[0].status, "PAID");
});

test("wallet approve rejects an existing verified TrxID without crediting or relinking the SMS", async (t) => {
  const fake = createWalletFake({
    sms: { id: 55, trx_id: "76TEST001", channel: "nagad", sender_phone: "01712345678", amount: 1200, reference_user: null, claimed_at: null, transaction_id: null },
    existingTx: { id: 7001, trx_id: "76TEST001", status: "PAID", used: true }
  });
  t.mock.method(db, "withTransaction", fake.withTransaction);
  await assert.rejects(
    tenantContext.run(1, () => walletService.approveTopupRequest({ customerId: CUSTOMER_ID, requestId: 1, adminId: "admin" })),
    {code:"TRX_ALREADY_USED"}
  );
  assert.equal(fake.state.balanceCents, 0);
  assert.equal(fake.state.ledger.length, 0);
  assert.equal(fake.state.requests[0].status, "pending");
  assert.equal(fake.state.txRows.length, 1, "ON CONFLICT DO NOTHING leaves the one verified row");
  assert.equal(fake.state.sms.claimed_at, null);
  assert.equal(fake.state.sms.transaction_id, null);
  assert.deepEqual(fake.state.txRows[0], { id: 7001, trx_id: "76TEST001", status: "PAID", used: true });
});
