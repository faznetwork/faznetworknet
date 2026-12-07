"use strict";
// Hotspot claim is strict: a TrxID is verified ONLY when it exists, is still
// `unmatched`, and the paid amount matches the selected package price
// EXACTLY. A wrong amount is rejected (400 AMOUNT_MISMATCH), the SMS stays
// unmatched, and it contributes ৳0 to Hotspot earnings until it is claimed.
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const mikrotik = require("../services/mikrotikService");
const paymentController = require("../controllers/paymentController");
const reportController = require("../controllers/reportController");

function responseRecorder() {
  return {
    statusCode: 200, headers: {}, body: null,
    set(key, value) { this.headers[key] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

const PROFILE_METADATA = {
  "1-Hour": { id: "pkg-1-hour", profile_id: "pkg-1-hour", price: 10, validityValue: 1, validityUnit: "hours", validityLabel: "1 Hour", limitBytesTotal: 0 }
};

// Mocked-DB harness for verifyTrx. `txState` tracks the transaction row so
// tests can assert it stayed unmatched (or was finalized to processed).
function installVerifyMocks(txState) {
  const calls = [];
  const oldQuery = db.query, oldTransaction = db.withTransaction;
  const oldProfiles = mikrotik.getHotspotProfiles, oldRecharge = mikrotik.rechargeHotspotUser,
    oldCreate = mikrotik.createHotspotUser, oldUpdate = mikrotik.updateHotspotProfile;
  db.query = async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.startsWith("SELECT * FROM transactions")) return { rows: [{ ...txState }] };
    if (sql.includes("key='hotspot_profile_metadata'")) return { rows: [{ value: JSON.stringify(PROFILE_METADATA) }] };
    if (sql.startsWith("UPDATE transactions SET status='processing'")) {
      if (txState.status !== "unmatched" || txState.used) return { rows: [] };
      txState.status = "processing"; txState.used = true;
      return { rows: [{ id: txState.id }] };
    }
    if (sql.startsWith("UPDATE transactions SET status='unmatched'")) {
      txState.status = "unmatched"; txState.used = false;
      return { rows: [{ id: txState.id }] };
    }
    throw new Error("Unexpected database query: " + sql);
  };
  db.withTransaction = async (callback) => callback({
    query: async (sql, params = []) => {
      calls.push({ sql, params, transactional: true });
      if (sql.startsWith("SELECT pg_advisory_xact_lock")) return { rows: [] };
      if (sql.startsWith("SELECT * FROM hotspot_vouchers")) return { rows: [] };
      if (sql.startsWith("INSERT INTO hotspot_vouchers")) return { rows: [{ id: 41, username: params[0], phone: params[6], status: "pending_claim" }] };
      if (sql.startsWith("INSERT INTO hotspot_voucher_payments")) return { rows: [] };
      if (sql.startsWith("UPDATE transactions SET status='processed'")) {
        if (txState.status !== "processing") return { rows: [] };
        txState.status = "processed";
        return { rows: [{ id: txState.id }] };
      }
      throw new Error("Unexpected transactional query: " + sql);
    }
  });
  mikrotik.getHotspotProfiles = async () => [{ name: "1-Hour", sharedUsers: "1", sessionTimeout: "1h", raw: {} }];
  mikrotik.rechargeHotspotUser = async () => ({});
  mikrotik.createHotspotUser = async () => ({});
  mikrotik.updateHotspotProfile = async () => ({});
  return {
    calls,
    restore() {
      db.query = oldQuery; db.withTransaction = oldTransaction;
      mikrotik.getHotspotProfiles = oldProfiles; mikrotik.rechargeHotspotUser = oldRecharge;
      mikrotik.createHotspotUser = oldCreate; mikrotik.updateHotspotProfile = oldUpdate;
    }
  };
}

function verifyBody(overrides = {}) {
  return {
    ip: "hotspot-strict-trx-test",
    body: { service_type: "hotspot", phone: "01712345678", trxId: "TXN-TEST-9", amount: 10, profile_id: "pkg-1-hour", paymentMethod: "bkash", ...overrides }
  };
}

// Same revenue predicate the totals use: only processed/PAID counts.
function verifiedRevenue(rows) {
  return rows.filter((r) => r.status === "processed" || r.status === "PAID")
    .reduce((total, r) => total + Number(r.amount || 0), 0);
}

test("wrong amount → 400 AMOUNT_MISMATCH, SMS stays unmatched, ৳0 revenue", async () => {
  const txState = { id: 9, trx_id: "TXN-TEST-9", channel: "bkash", sender_phone: "01712345678", amount: 10, status: "unmatched", used: false, matched_username: null };
  const { calls, restore } = installVerifyMocks(txState);
  try {
    const res = responseRecorder();
    await paymentController.verifyTrx(verifyBody({ amount: 20 }), res);
    assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    assert.equal(res.body.code, "AMOUNT_MISMATCH");
    assert.equal(txState.status, "unmatched", "a wrong-amount claim must not move the SMS out of unmatched");
    assert.equal(txState.used, false);
    assert.ok(!calls.some((call) => call.sql.startsWith("UPDATE transactions SET status='processing'")), "no claim may be taken on a wrong amount");
    assert.ok(!calls.some((call) => call.sql.startsWith("INSERT INTO hotspot_vouchers")), "no voucher may be staged on a wrong amount");
    assert.equal(verifiedRevenue([txState]), 0);
  } finally {
    restore();
  }
});

test("correct TrxID + exact amount → verified/processed and counted", async () => {
  const txState = { id: 9, trx_id: "TXN-TEST-9", channel: "bkash", sender_phone: "01712345678", amount: 10, status: "unmatched", used: false, matched_username: null };
  const { calls, restore } = installVerifyMocks(txState);
  try {
    const res = responseRecorder();
    await paymentController.verifyTrx(verifyBody({ amount: 10 }), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.success, true);
    assert.equal(res.body.pending_activation, true);
    assert.equal(res.body.profile, "1-Hour");
    assert.equal(res.body.amount, 10);
    assert.equal(txState.status, "processed", "a verified claim finalizes to processed");
    assert.equal(txState.used, true);
    assert.ok(calls.some((call) => call.sql.startsWith("INSERT INTO hotspot_voucher_payments")), "a verified claim records a Hotspot voucher payment");
    assert.equal(verifiedRevenue([txState]), 10, "only the verified claim counts as revenue");
  } finally {
    restore();
  }
});

test("already-claimed TrxID → 409 ALREADY_CLAIMED, no second voucher, no double count", async () => {
  const txState = { id: 9, trx_id: "TXN-TEST-9", channel: "bkash", sender_phone: "01712345678", amount: 10, status: "processed", used: true, matched_username: "AA:BB:CC:DD:EE:01" };
  const { calls, restore } = installVerifyMocks(txState);
  try {
    const res = responseRecorder();
    await paymentController.verifyTrx(verifyBody({ amount: 10 }), res);
    assert.equal(res.statusCode, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, "ALREADY_CLAIMED");
    assert.ok(!calls.some((call) => call.sql.startsWith("INSERT INTO hotspot_vouchers")), "a claimed TrxID must not stage a second voucher");
    assert.equal(verifiedRevenue([txState]), 10, "the original single verification still counts exactly once");
  } finally {
    restore();
  }
});

// Unclaimed SMS → ৳0 Hotspot earnings until claimed: the Hotspot report
// summary counts only Hotspot-linked verified rows (see fix 5). The fake
// evaluates the summary SQL the way Postgres would: the link gate in the
// SQL decides which rows the SUM sees.
test("an unclaimed SMS contributes ৳0 to Hotspot earnings until claimed", async (t) => {
  const rows = [
    { id: 21, amount: 500, status: "unmatched", used: false, channel: "bkash", claim_flow: null, matched_username: null, hotspotLinked: false },
    { id: 22, amount: 500, status: "PAID", used: true, channel: "bkash", claim_flow: "pppoe", matched_username: "customer-10006", hotspotLinked: false },
    { id: 23, amount: 10, status: "processed", used: true, channel: "bkash", claim_flow: "hotspot", matched_username: "AA:BB:CC:DD:EE:01", hotspotLinked: true }
  ];
  const calls = [];
  t.mock.method(db, "query", async (sql) => {
    calls.push(String(sql));
    const s = String(sql);
    if (s.includes("earnings,COUNT(*)::int sales")) {
      const strict = (r) => r.status === "processed" || r.status === "PAID";
      const gated = /EXISTS \(SELECT 1 FROM hotspot_voucher_payments hp WHERE hp\.transaction_id=t\.id\)/.test(s)
        || /claim_flow IN \('hotspot','manual_hotspot'\)/.test(s);
      const inScope = rows.filter((r) => strict(r) && (!gated || r.hotspotLinked));
      return { rows: [{ earnings: inScope.reduce((sum, r) => sum + r.amount, 0), sales: inScope.length, users: new Set(inScope.map((r) => r.matched_username).filter(Boolean)).size, online_mfs_sales: 0, scratch_card_sales: 0, admin_manual_sales: 0 }] };
    }
    if (s.includes("profile_name,COALESCE(SUM(hp.amount)")) return { rows: [] };
    if (s.includes("SELECT t.sender_phone,COALESCE(hp.profile")) return { rows: [] };
    throw new Error("Unexpected SQL in hotspot earnings fake: " + s.slice(0, 120));
  });
  const res = responseRecorder();
  await reportController.hotspot({ query: {} }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  // Only row 23 (claimed, Hotspot-linked, ৳10) counts. The unclaimed SMS
  // (row 21) and the PPPoE PAID renewal (row 22) contribute ৳0.
  assert.equal(Number(res.body.summary.earnings), 10);
  assert.equal(Number(res.body.summary.sales), 1);
  assert.equal(Number(res.body.summary.users), 1);
  assert.match(calls.join("\n"), /EXISTS \(SELECT 1 FROM hotspot_voucher_payments hp WHERE hp\.transaction_id=t\.id\) OR t\.claim_flow IN \('hotspot','manual_hotspot'\) OR t\.matched_username IS NULL/);
});
