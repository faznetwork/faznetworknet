"use strict";
// Hotspot claim is strict: a TrxID is verified ONLY when it exists as an
// unclaimed raw-SMS row and the paid amount matches the selected package
// price EXACTLY. A wrong amount is rejected (400 AMOUNT_MISMATCH), the SMS
// stays unclaimed in the inbox, and it contributes ৳0 to Hotspot earnings
// until it is claimed.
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

// Mocked-DB harness for verifyTrx. `smsState` is the raw-SMS inbox row
// (the claimable record); `verifiedState` is the verified transactions row
// created by a successful claim — null until claimed.
function installVerifyMocks(smsState, verifiedState) {
  const calls = [];
  const oldQuery = db.query, oldTransaction = db.withTransaction;
  const oldProfiles = mikrotik.getHotspotProfiles, oldRecharge = mikrotik.rechargeHotspotUser,
    oldCreate = mikrotik.createHotspotUser, oldUpdate = mikrotik.updateHotspotProfile;
  db.query = async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))")) return { rows: [{ ...smsState }] };
    if (sql.startsWith("SELECT * FROM transactions WHERE UPPER(TRIM(trx_id))")) return { rows: verifiedState ? [{ ...verifiedState }] : [] };
    if (sql.includes("key='hotspot_profile_metadata'")) return { rows: [{ value: JSON.stringify(PROFILE_METADATA) }] };
    if (sql.startsWith("UPDATE mfs_sms_inbox SET claimed_at=NOW()")) {
      if (smsState.claimed_at) return { rows: [] };
      smsState.claimed_at = new Date().toISOString(); smsState.claimed_by = params[0]; smsState.claim_flow = params[1];
      return { rows: [{ id: smsState.id }] };
    }
    if (sql.startsWith("UPDATE mfs_sms_inbox SET claimed_at=NULL")) {
      smsState.claimed_at = null; smsState.claimed_by = null; smsState.claim_flow = null;
      return { rows: [{ id: smsState.id }] };
    }
    throw new Error("Unexpected database query: " + sql);
  };
  db.withTransaction = async (callback) => callback({
    query: async (sql, params = []) => {
      calls.push({ sql, params, transactional: true });
      if (sql.startsWith("SELECT pg_advisory_xact_lock")) return { rows: [] };
      if (sql.startsWith("INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,raw_sms,used,claimed_at,claimed_by,claim_flow,service_type,reference_user,sale_type)")) {
        verifiedState.id = 902; verifiedState.status = "processing"; verifiedState.used = true;
        return { rows: [{ id: 902 }] };
      }
      if (sql.startsWith("UPDATE mfs_sms_inbox SET transaction_id=$1")) return { rows: [{ id: smsState.id }] };
      if (sql.startsWith("SELECT * FROM hotspot_vouchers")) return { rows: [] };
      if (sql.startsWith("INSERT INTO hotspot_vouchers")) return { rows: [{ id: 41, username: params[0], phone: params[6], status: "pending_claim" }] };
      if (sql.startsWith("INSERT INTO hotspot_voucher_payments")) return { rows: [] };
      if (sql.startsWith("UPDATE transactions SET status='processed'")) {
        if (verifiedState.status !== "processing") return { rows: [] };
        verifiedState.status = "processed";
        return { rows: [{ id: verifiedState.id }] };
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

test("wrong amount → 400 AMOUNT_MISMATCH, SMS stays unclaimed, ৳0 revenue", async () => {
  const smsState = { id: 9, trx_id: "TXN-TEST-9", channel: "bkash", sender_phone: "01712345678", amount: 10, reference_user: null, service_type: null, raw_sms: "sms", claimed_at: null };
  const verifiedState = { id: null, trx_id: "TXN-TEST-9", amount: 10, status: null, used: false };
  const { calls, restore } = installVerifyMocks(smsState, verifiedState);
  try {
    const res = responseRecorder();
    await paymentController.verifyTrx(verifyBody({ amount: 20 }), res);
    assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    assert.equal(res.body.code, "AMOUNT_MISMATCH");
    assert.equal(smsState.claimed_at, null, "a wrong-amount claim must not claim the SMS");
    assert.equal(verifiedState.id, null, "a wrong-amount claim must not create a transactions row");
    assert.ok(!calls.some((call) => call.sql.startsWith("UPDATE mfs_sms_inbox SET claimed_at=NOW()")), "no claim may be taken on a wrong amount");
    assert.ok(!calls.some((call) => call.sql.startsWith("INSERT INTO hotspot_vouchers")), "no voucher may be staged on a wrong amount");
    assert.equal(verifiedRevenue([verifiedState].filter((r) => r.id)), 0);
  } finally {
    restore();
  }
});

test("correct TrxID + exact amount → verified/processed and counted", async () => {
  const smsState = { id: 9, trx_id: "TXN-TEST-9", channel: "bkash", sender_phone: "01712345678", amount: 10, reference_user: null, service_type: null, raw_sms: "sms", claimed_at: null };
  const verifiedState = { id: null, trx_id: "TXN-TEST-9", amount: 10, status: null, used: false };
  const { calls, restore } = installVerifyMocks(smsState, verifiedState);
  try {
    const res = responseRecorder();
    await paymentController.verifyTrx(verifyBody({ amount: 10 }), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.success, true);
    assert.equal(res.body.pending_activation, true);
    assert.equal(res.body.profile, "1-Hour");
    assert.equal(res.body.amount, 10);
    assert.ok(smsState.claimed_at, "a verified claim marks the SMS claimed");
    assert.equal(verifiedState.status, "processed", "a verified claim finalizes to processed");
    assert.equal(verifiedState.used, true);
    assert.ok(calls.some((call) => call.sql.startsWith("INSERT INTO hotspot_voucher_payments")), "a verified claim records a Hotspot voucher payment");
    assert.equal(verifiedRevenue([verifiedState]), 10, "only the verified claim counts as revenue");
  } finally {
    restore();
  }
});

test("already-claimed TrxID → 409 ALREADY_CLAIMED, no second voucher, no double count", async () => {
  const smsState = { id: 9, trx_id: "TXN-TEST-9", channel: "bkash", sender_phone: "01712345678", amount: 10, reference_user: null, service_type: null, raw_sms: "sms", claimed_at: "2026-12-07T00:00:00.000Z", claimed_by: "01712345678", claim_flow: "hotspot", transaction_id: 902 };
  const verifiedState = { id: 902, trx_id: "TXN-TEST-9", amount: 10, status: "processed", used: true, matched_username: "01712345678" };
  const { calls, restore } = installVerifyMocks(smsState, verifiedState);
  try {
    const res = responseRecorder();
    await paymentController.verifyTrx(verifyBody({ amount: 10 }), res);
    assert.equal(res.statusCode, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, "ALREADY_CLAIMED");
    assert.ok(!calls.some((call) => call.sql.startsWith("INSERT INTO hotspot_vouchers")), "a claimed TrxID must not stage a second voucher");
    assert.equal(verifiedRevenue([verifiedState]), 10, "the original single verification still counts exactly once");
  } finally {
    restore();
  }
});

// Unclaimed SMS → ৳0 Hotspot earnings until claimed: the Hotspot report
// summary counts only Hotspot-linked verified rows (see fix 5). An unclaimed
// SMS has no transactions row at all, so it cannot appear in the SUM. The
// fake evaluates the summary SQL the way Postgres would: the link gate in
// the SQL decides which rows the SUM sees.
test("an unclaimed SMS contributes ৳0 to Hotspot earnings until claimed", async (t) => {
  const rows = [
    { id: 22, amount: 500, status: "PAID", used: true, channel: "bkash", claim_flow: "pppoe", matched_username: "customer-10006", hotspotLinked: false },
    { id: 23, amount: 10, status: "processed", used: true, channel: "bkash", claim_flow: "hotspot", matched_username: "AA:BB:CC:DD:EE:01", hotspotLinked: true }
  ];
  const calls = [];
  t.mock.method(db, "query", async (sql) => {
    calls.push(String(sql));
    const s = String(sql);
    if (s.includes("earnings") && s.includes("online_mfs_sales")) {
      const strict = (r) => r.status === "processed" || r.status === "PAID";
      const gated = /hp\.transaction_id IS NOT NULL|EXISTS \(SELECT 1 FROM hotspot_voucher_payments hp WHERE hp\.transaction_id=t\.id\)/.test(s)
        || /claim_flow.*IN \('hotspot','manual_hotspot'\)/.test(s);
      const inScope = rows.filter((r) => strict(r) && (!gated || r.hotspotLinked));
      return { rows: [{ earnings: inScope.reduce((sum, r) => sum + r.amount, 0), sales: inScope.length, users: new Set(inScope.map((r) => r.matched_username).filter(Boolean)).size, online_mfs_sales: 0, scratch_card_sales: 0, admin_manual_sales: 0 }] };
    }
    if (s.includes("AS profile_name,COALESCE(MAX(hp.amount)") || s.includes("profile_name,COALESCE(MAX(hp.amount)")) return { rows: [] };
    if (s.includes("SELECT t.sender_phone,")) return { rows: [] };
    throw new Error("Unexpected SQL in hotspot earnings fake: " + s.slice(0, 120));
  });
  const res = responseRecorder();
  await reportController.hotspot({ query: {}, tenantId: 1 }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  // Only row 23 (claimed, Hotspot-linked, ৳10) counts. The PPPoE PAID
  // renewal (row 22) contributes ৳0, and the unclaimed SMS has no row.
  assert.equal(Number(res.body.summary.earnings), 10);
  assert.equal(Number(res.body.summary.sales), 1);
  assert.equal(Number(res.body.summary.users), 1);
  assert.match(calls.join("\n"), /hp\.transaction_id IS NOT NULL OR COALESCE\(t\.claim_flow,''\) IN \('hotspot','manual_hotspot'\)/);
});
