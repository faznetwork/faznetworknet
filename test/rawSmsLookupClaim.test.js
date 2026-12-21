"use strict";
// Claiming spec: the raw-SMS inbox (mfs_sms_inbox) is the claimable record.
// A transactions row is created ONLY by a successful claim.
//
// (b) Hotspot TrxID + exact amount claiming still works: correct TrxID +
//     exact amount → verified row created and counted; wrong amount →
//     rejected with no transactions row; already-claimed TrxID → rejected.
// (c) PPPoE Reference matching still works: valid Reference + exact amount
//     → verified; missing/wrong Reference → no credit, no transactions
//     row, SMS only in the raw-SMS inbox.
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const mikrotik = require("../services/mikrotikService");
const notifications = require("../services/notificationDispatcher");
const webhookSettings = require("../services/webhookSettingsService");
const parser = require("../services/paymentWebhookParser");
const paymentController = require("../controllers/paymentController");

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

// --- (b) Hotspot verifyTrx harness: inbox row + verified row state. ---
function installVerifyMocks(smsState, verifiedState) {
  const calls = [];
  const oldQuery = db.query, oldTransaction = db.withTransaction;
  const oldProfiles = mikrotik.getHotspotProfiles, oldRecharge = mikrotik.rechargeHotspotUser;
  db.query = async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))")) return { rows: [{ ...smsState }] };
    if (sql.startsWith("SELECT * FROM transactions WHERE UPPER(TRIM(trx_id))")) return { rows: verifiedState.id ? [{ ...verifiedState }] : [] };
    if (sql.includes("key='hotspot_profile_metadata'")) return { rows: [{ value: JSON.stringify(PROFILE_METADATA) }] };
    if (sql.startsWith("UPDATE mfs_sms_inbox SET claimed_at=NOW()")) {
      if (smsState.claimed_at) return { rows: [] };
      smsState.claimed_at = new Date().toISOString();
      return { rows: [{ id: smsState.id }] };
    }
    if (sql.startsWith("UPDATE mfs_sms_inbox SET claimed_at=NULL")) {
      smsState.claimed_at = null;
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
  return {
    calls,
    restore() {
      db.query = oldQuery; db.withTransaction = oldTransaction;
      mikrotik.getHotspotProfiles = oldProfiles; mikrotik.rechargeHotspotUser = oldRecharge;
    }
  };
}

function smsRow(overrides = {}) {
  return {
    id: 9, trx_id: "TXN-TEST-9", channel: "bkash", sender_phone: "01712345678",
    amount: 10, reference_user: null, service_type: null, raw_sms: "sms", claimed_at: null,
    ...overrides
  };
}
function verifyBody(overrides = {}) {
  return {
    ip: "raw-sms-claim-test",
    body: { service_type: "hotspot", phone: "01712345678", trxId: "TXN-TEST-9", amount: 10, profile_id: "pkg-1-hour", paymentMethod: "bkash", ...overrides }
  };
}

test("(b) Hotspot: correct TrxID + exact amount → verified row created and counted", async () => {
  const sms = smsRow();
  const verified = { id: null, trx_id: "TXN-TEST-9", amount: 10, status: null, used: false };
  const { calls, restore } = installVerifyMocks(sms, verified);
  try {
    const res = responseRecorder();
    await paymentController.verifyTrx(verifyBody(), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.success, true);
    assert.ok(sms.claimed_at, "the SMS row is marked claimed");
    assert.equal(verified.status, "processed", "the claim creates a verified row finalized to processed");
    assert.ok(calls.some((c) => c.sql.startsWith("INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,raw_sms,used,claimed_at,claimed_by,claim_flow,service_type,reference_user,sale_type)")),
      "a verified transactions row must be created by the claim");
    assert.ok(calls.some((c) => c.sql.startsWith("INSERT INTO hotspot_voucher_payments")), "the claim records a Hotspot voucher payment");
    assert.equal(verified.status === "processed" || verified.status === "PAID" ? verified.amount : 0, 10, "the verified claim counts as revenue");
  } finally {
    restore();
  }
});

test("(b) Hotspot: wrong amount → rejected, no transactions row, SMS stays unclaimed", async () => {
  const sms = smsRow();
  const verified = { id: null, trx_id: "TXN-TEST-9", amount: 10, status: null, used: false };
  const { calls, restore } = installVerifyMocks(sms, verified);
  try {
    const res = responseRecorder();
    await paymentController.verifyTrx(verifyBody({ amount: 20 }), res);
    assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    assert.equal(res.body.code, "AMOUNT_MISMATCH");
    assert.equal(sms.claimed_at, null, "a wrong-amount claim must not claim the SMS");
    assert.equal(verified.id, null, "a wrong-amount claim must not create a transactions row");
    assert.ok(!calls.some((c) => c.sql.startsWith("INSERT INTO transactions")), "no transactions row may be created for a rejected claim");
    assert.ok(!calls.some((c) => c.sql.startsWith("INSERT INTO hotspot_vouchers")), "no voucher may be staged for a rejected claim");
  } finally {
    restore();
  }
});

test("(b) Hotspot: already-claimed TrxID → rejected, no second voucher", async () => {
  const sms = smsRow({ claimed_at: "2026-12-07T00:00:00.000Z", claimed_by: "01712345678", claim_flow: "hotspot", transaction_id: 902 });
  const verified = { id: 902, trx_id: "TXN-TEST-9", amount: 10, status: "processed", used: true };
  const { calls, restore } = installVerifyMocks(sms, verified);
  try {
    const res = responseRecorder();
    await paymentController.verifyTrx(verifyBody(), res);
    assert.equal(res.statusCode, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, "ALREADY_CLAIMED");
    assert.ok(!calls.some((c) => c.sql.startsWith("INSERT INTO hotspot_vouchers")), "a claimed TrxID must not stage a second voucher");
    assert.ok(!calls.some((c) => c.sql.startsWith("INSERT INTO transactions")), "a claimed TrxID must not create a second verified row");
  } finally {
    restore();
  }
});

// --- (c) PPPoE webhook harness. ---
function installWebhookMocks(calls) {
  const oldQuery = db.query, oldTransaction = db.withTransaction;
  const oldUpdate = mikrotik.updateSecret, oldKick = mikrotik.kickActiveUser;
  const oldGet = webhookSettings.get, oldDispatch = notifications.dispatchNotification, oldDispatchNow = notifications.dispatchNow;
  webhookSettings.get = async () => ({ secret: "test-webhook-secret", senders: parser.OFFICIAL_SENDERS, recipients: {} });
  db.withTransaction = async (callback) => callback({
    query: async (sql, params = []) => {
      calls.push({ sql, params, transactional: true });
      if (sql.startsWith("UPDATE customers SET package_name=")) return { rows: [{ id: 10006 }], rowCount: 1 };
      if (sql.startsWith("UPDATE pppoe_users SET profile=")) return { rows: [{ username: "customer-10006" }], rowCount: 1 };
      if (sql.startsWith("UPDATE transactions SET status='PAID'")) return { rows: [{ id: 702 }], rowCount: 1 };
      throw new Error("Unexpected transactional query: " + sql);
    }
  });
  mikrotik.updateSecret = async (username, options) => { calls.push({ router: "updateSecret", username, options }); return { success: true }; };
  mikrotik.kickActiveUser = async (username) => { calls.push({ router: "kickActiveUser", username }); return { kicked: true, count: 1 }; };
  notifications.dispatchNow = async () => ({ success: true, results: [] });
  notifications.dispatchNotification = () => ({ task: Promise.resolve({ success: true }) });
  return () => {
    db.query = oldQuery; db.withTransaction = oldTransaction;
    mikrotik.updateSecret = oldUpdate; mikrotik.kickActiveUser = oldKick;
    webhookSettings.get = oldGet; notifications.dispatchNotification = oldDispatch; notifications.dispatchNow = oldDispatchNow;
  };
}
function webhookReq(message) {
  return { body: { sender: "bKash", message }, query: {}, headers: {}, get(name) { return name.toLowerCase() === "x-webhook-token" ? "test-webhook-secret" : ""; } };
}
function webhookSettingsRows() {
  return { rows: [
    { key: "personal_payment_webhook_enabled", value: "true" },
    { key: "personal_payment_webhook_secret", value: "test-webhook-secret" }
  ] };
}
function inboxRow(trxId, referenceUser) {
  return { id: 703, trx_id: trxId, channel: "bkash", sender_phone: "01712345678", amount: 500, reference_user: referenceUser, service_type: null, raw_sms: "sms", claimed_at: null };
}

test("(c) PPPoE: valid Reference + exact amount → verified PAID and renewed", async (t) => {
  const calls = [];
  const restore = installWebhookMocks(calls);
  try {
    db.query = async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT key,value FROM app_settings WHERE key IN ('personal_payment_webhook_enabled'")) return webhookSettingsRows();
      if (sql.startsWith("SELECT id,status,used FROM transactions")) return { rows: [] };
      if (sql.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))")) return { rows: [] };
      if (sql.includes("FROM (SELECT username FROM customers WHERE id::text=$1")) return { rows: [{ normalized_username: "customer-10006", username: "customer-10006" }] };
      if (sql.startsWith("SELECT c.*,p.plan_name,p.pool_name,p.price,p.duration_months,p.profile_name FROM customers c")) return { rows: [{ id: 10006, username: "customer-10006", full_name: "Test Customer", phone: "01712345678", password: "secret", package_name: "Home 500", profile: "HOME-500", plan_name: "Home 500", pool_name: "", price: 500, duration_months: 1, profile_name: "HOME-500", expiration_date: "2026-10-25" }] };
      if (sql.startsWith("INSERT INTO mfs_sms_inbox(channel,trx_id,sender_phone,amount,reference_user,service_type,raw_sms)")) return { rows: [inboxRow("ABC123456", "10006")] };
      if (sql.startsWith("UPDATE mfs_sms_inbox SET claimed_at=NOW()")) return { rows: [{ id: 702 }] };
      if (sql.startsWith("INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,raw_sms,used,claimed_at,claimed_by,claim_flow,service_type,reference_user,sale_type)")) return { rows: [{ id: 702 }] };
      if (sql.startsWith("UPDATE mfs_sms_inbox SET transaction_id=$1")) return { rows: [{ id: 702 }] };
      throw new Error("Unexpected database query: " + sql);
    };
    const res = responseRecorder();
    await require("./paymentRenewalFixture")(t, mikrotik, () => paymentController.webhook(webhookReq("bKash Payment Received Tk 500.00 from 01712345678 Ref 10006 TrxID ABC123456"), res));
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "PAID");
    assert.equal(res.body.matched_username, "customer-10006");
    assert.ok(calls.some((call) => call.router === "updateSecret"), "a matched PPPoE payment renews on RouterOS");
    assert.ok(calls.some((call) => call.transactional && call.sql.startsWith("UPDATE transactions SET status='PAID'")), "the claim finalizes to PAID");
  } finally {
    restore();
  }
});

test("(c) PPPoE: missing Reference → no credit, no transactions row, SMS only in the inbox", async () => {
  const calls = [];
  const restore = installWebhookMocks(calls);
  try {
    db.query = async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT key,value FROM app_settings WHERE key IN ('personal_payment_webhook_enabled'")) return webhookSettingsRows();
      if (sql.startsWith("SELECT id,status,used FROM transactions")) return { rows: [] };
      if (sql.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))")) return { rows: [] };
      if (sql.startsWith("INSERT INTO mfs_sms_inbox(channel,trx_id,sender_phone,amount,reference_user,service_type,raw_sms)")) return { rows: [inboxRow("ABC123457", null)] };
      throw new Error("Unexpected database query: " + sql);
    };
    const res = responseRecorder();
    await paymentController.webhook(webhookReq("bKash Payment Received Tk 500.00 from 01712345678 TrxID ABC123457"), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "received");
    assert.equal(res.body.code, "SMS_RECORDED");
    assert.ok(!calls.some((call) => call.router), "no RouterOS renewal without a reference");
    assert.ok(!calls.some((call) => call.sql && call.sql.startsWith("INSERT INTO transactions")), "no transactions row for an unmatched SMS");
    const insert = calls.find((call) => call.sql && call.sql.startsWith("INSERT INTO mfs_sms_inbox("));
    assert.ok(insert, "the SMS is recorded in the raw-SMS inbox for manual matching");
    assert.equal(insert.params[1], "ABC123457");
  } finally {
    restore();
  }
});

test("(c) PPPoE: wrong Reference → no credit, no transactions row, SMS only in the inbox", async () => {
  const calls = [];
  const restore = installWebhookMocks(calls);
  try {
    db.query = async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT key,value FROM app_settings WHERE key IN ('personal_payment_webhook_enabled'")) return webhookSettingsRows();
      if (sql.startsWith("SELECT id,status,used FROM transactions")) return { rows: [] };
      if (sql.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))")) return { rows: [] };
      if (sql.includes("FROM (SELECT username FROM customers WHERE id::text=$1")) return { rows: [] };
      if (sql.startsWith("INSERT INTO mfs_sms_inbox(channel,trx_id,sender_phone,amount,reference_user,service_type,raw_sms)")) return { rows: [inboxRow("ABC123458", "99999")] };
      throw new Error("Unexpected database query: " + sql);
    };
    const res = responseRecorder();
    await paymentController.webhook(webhookReq("bKash Payment Received Tk 500.00 from 01712345678 Ref 99999 TrxID ABC123458"), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "received");
    assert.equal(res.body.code, "SMS_RECORDED");
    assert.ok(!calls.some((call) => call.router), "no RouterOS renewal for a wrong reference");
    assert.ok(!calls.some((call) => call.sql && call.sql.startsWith("INSERT INTO transactions")), "no transactions row for a wrong reference");
  } finally {
    restore();
  }
});
