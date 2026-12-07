"use strict";
// PPPoE auto-match is strict: an SMS is credited/renewed ONLY when its Send
// Money Reference matches a customer (username or numeric customer ID) AND
// the amount matches the package price exactly. Anything else stays
// `unmatched` — no RouterOS renewal, no revenue — and must be matched by an
// admin by hand. (The phone number alone is never enough.)
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const mikrotik = require("../services/mikrotikService");
const notifications = require("../services/notificationDispatcher");
const webhookSettings = require("../services/webhookSettingsService");
const parser = require("../services/paymentWebhookParser");
const paymentController = require("../controllers/paymentController");
const publicPaymentController = require("../controllers/publicPaymentController");

function responseRecorder() {
  return {
    statusCode: 200, headers: {}, body: null,
    set(key, value) { this.headers[key] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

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

// Revenue rule (same predicate the revenue totals use): only
// status IN ('processed','PAID') counts.
// - Unmatched/wrong-reference SMS are recorded by the final VALUES($1..$10)
//   insert with their literal status; only processed/PAID rows count.
// - A matched PPPoE renewal is recorded by the 'processing' claim insert and
//   then finalized to PAID by the transactional UPDATE; it counts once the
//   finalize ran. A claim that never finalizes (stuck `processing`) is ৳0.
function verifiedRevenue(calls) {
  let total = 0;
  let claimAmount = 0;
  let finalized = false;
  for (const call of calls) {
    if (!call.sql || !call.sql.startsWith("INSERT INTO transactions(") && !call.sql.startsWith("UPDATE transactions SET status='PAID'")) continue;
    if (call.sql.startsWith("INSERT INTO transactions(") && call.sql.includes("VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)")) {
      const status = call.params[4];
      if (status === "processed" || status === "PAID") total += Number(call.params[3] || 0);
    }
    if (call.sql.includes("VALUES($1,$2,$3,$4,'processing'")) claimAmount = Number(call.params[3] || 0);
    if (call.transactional && call.sql.startsWith("UPDATE transactions SET status='PAID'")) finalized = true;
  }
  if (finalized) total += claimAmount;
  return total;
}
function recordedInsert(calls) {
  return calls.find((call) => call.sql && call.sql.startsWith("INSERT INTO transactions(")
    && call.sql.includes("VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)"));
}

test("webhook: missing reference → unmatched, no credit, ৳0 revenue", async () => {
  const calls = [];
  const restore = installWebhookMocks(calls);
  try {
    db.query = async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT key,value FROM app_settings WHERE key IN ('personal_payment_webhook_enabled'")) return webhookSettingsRows();
      if (sql.startsWith("SELECT id,status,used FROM transactions")) return { rows: [] };
      if (sql.startsWith("INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,raw_sms,used,service_type,reference_user) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)")) return { rows: [{ id: 703 }] };
      throw new Error("Unexpected database query: " + sql);
    };
    const res = responseRecorder();
    await paymentController.webhook(webhookReq("bKash Payment Received Tk 500.00 from 01712345678 TrxID ABC123457"), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "unmatched");
    assert.equal(res.body.matched_username, null);
    assert.ok(!calls.some((call) => call.router), "no RouterOS renewal may happen without a reference");
    const insert = recordedInsert(calls);
    assert.ok(insert, "the payment must still be recorded for manual matching");
    assert.equal(insert.params[4], "unmatched");
    assert.equal(insert.params[5], null);
    assert.equal(verifiedRevenue(calls), 0, "an unmatched SMS contributes ৳0 to revenue");
  } finally {
    restore();
  }
});

test("webhook: phone-alone (sender phone matches a customer, no reference) → unmatched, no credit, ৳0 revenue", async () => {
  const calls = [];
  const restore = installWebhookMocks(calls);
  try {
    db.query = async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT key,value FROM app_settings WHERE key IN ('personal_payment_webhook_enabled'")) return webhookSettingsRows();
      if (sql.startsWith("SELECT id,status,used FROM transactions")) return { rows: [] };
      if (sql.startsWith("INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,raw_sms,used,service_type,reference_user) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)")) return { rows: [{ id: 705 }] };
      throw new Error("Unexpected database query: " + sql);
    };
    const res = responseRecorder();
    // 01712345678 IS the phone of customer-10006, but there is no Ref.
    await paymentController.webhook(webhookReq("bKash Payment Received Tk 500.00 from 01712345678 TrxID ABC123459"), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "unmatched");
    assert.equal(res.body.matched_username, null);
    assert.ok(!calls.some((call) => call.router), "the sender phone alone must never renew a PPPoE account");
    assert.ok(!calls.some((call) => call.sql && call.sql.includes("FROM pppoe_users WHERE phone IS NOT NULL")), "the phone-only fallback must be gone");
    assert.equal(verifiedRevenue(calls), 0);
  } finally {
    restore();
  }
});

test("webhook: wrong reference → unmatched, no credit, ৳0 revenue", async () => {
  const calls = [];
  const restore = installWebhookMocks(calls);
  try {
    db.query = async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT key,value FROM app_settings WHERE key IN ('personal_payment_webhook_enabled'")) return webhookSettingsRows();
      if (sql.startsWith("SELECT id,status,used FROM transactions")) return { rows: [] };
      if (sql.includes("FROM (SELECT username FROM customers WHERE id::text=$1")) return { rows: [] };
      if (sql.startsWith("INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,raw_sms,used,service_type,reference_user) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)")) return { rows: [{ id: 704 }] };
      throw new Error("Unexpected database query: " + sql);
    };
    const res = responseRecorder();
    await paymentController.webhook(webhookReq("bKash Payment Received Tk 500.00 from 01712345678 Ref 99999 TrxID ABC123458"), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "unmatched");
    assert.equal(res.body.matched_username, null);
    assert.ok(!calls.some((call) => call.router), "no RouterOS renewal may happen for a wrong reference");
    assert.equal(verifiedRevenue(calls), 0);
  } finally {
    restore();
  }
});

test("webhook: correct reference + exact amount → matched/PAID and counted", async () => {
  const calls = [];
  const restore = installWebhookMocks(calls);
  try {
    db.query = async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT key,value FROM app_settings WHERE key IN ('personal_payment_webhook_enabled'")) return webhookSettingsRows();
      if (sql.startsWith("SELECT id,status,used FROM transactions")) return { rows: [] };
      if (sql.includes("FROM (SELECT username FROM customers WHERE id::text=$1")) return { rows: [{ normalized_username: "customer-10006", username: "customer-10006" }] };
      if (sql.startsWith("SELECT c.*,p.plan_name,p.pool_name,p.price,p.duration_months,p.profile_name FROM customers c")) return { rows: [{ id: 10006, username: "customer-10006", full_name: "Test Customer", phone: "01712345678", password: "secret", package_name: "Home 500", profile: "HOME-500", plan_name: "Home 500", pool_name: "", price: 500, duration_months: 1, profile_name: "HOME-500", expiration_date: "2026-10-25" }] };
      if (sql.startsWith("INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,raw_sms,used,claimed_at,claimed_by,claim_flow,service_type,reference_user)")) return { rows: [{ id: 702 }] };
      throw new Error("Unexpected database query: " + sql);
    };
    const res = responseRecorder();
    await paymentController.webhook(webhookReq("bKash Payment Received Tk 500.00 from 01712345678 Ref 10006 TrxID ABC123456"), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "PAID");
    assert.equal(res.body.customerRef, "10006");
    assert.equal(res.body.matched_username, "customer-10006");
    assert.ok(calls.some((call) => call.router === "updateSecret"));
    assert.ok(calls.some((call) => call.router === "kickActiveUser"));
    const claim = calls.find((call) => call.sql && call.sql.includes("VALUES($1,$2,$3,$4,'processing'"));
    assert.ok(claim, "the renewal claim must be persisted before the router call");
    assert.equal(claim.params[3], 500);
    assert.ok(calls.some((call) => call.transactional && call.sql.startsWith("UPDATE transactions SET status='PAID'")), "the claim must be finalized to PAID");
    assert.equal(verifiedRevenue(calls), 500, "only the matched payment counts as revenue");
  } finally {
    restore();
  }
});

const publicCustomerRow = {
  id: 10006, username: "customer-10006", full_name: "Test Customer", package_name: "Home 500",
  monthly_bill: 500, expiration_date: "2026-12-25", status: "active", phone: "01712345678",
  plan_name: "Home 500", price: 500, duration_months: 1, profile_name: "HOME-500"
};

test("verifyRenewal: missing reference → 400, wrong reference → 409, correct → renews", async () => {
  const oldQuery = db.query;
  const oldManualMatch = paymentController.manualMatch;
  const manualCalls = [];
  try {
    paymentController.manualMatch = async (req, res) => { manualCalls.push(req.body); return res.json({ success: true, message: "Renewed" }); };
    const run = async (ip, referenceUser) => {
      manualCalls.length = 0;
      db.query = async (sql, params = []) => {
        if (sql.includes("FROM customers c") && sql.includes("LEFT JOIN packages p")) return { rows: [publicCustomerRow] };
        if (sql.includes("FROM transactions WHERE UPPER(TRIM(trx_id))")) return { rows: [{ trx_id: "ABC123", amount: 500, channel: "bkash", status: "unmatched", used: false, service_type: "pppoe", reference_user: referenceUser, matched_username: null, sender_phone: "01712345678" }] };
        throw new Error("Unexpected database query: " + sql);
      };
      const res = responseRecorder();
      await publicPaymentController.verifyRenewal({ ip, body: { username: "customer-10006", trxId: "ABC123", paymentMethod: "bkash", amount: 500 } }, res);
      return res;
    };
    let res = await run("verify-valid-ref", "customer-10006");
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(manualCalls.length, 1);
    res = await run("verify-missing-ref", "");
    assert.equal(res.statusCode, 400);
    assert.match(res.body.message, /no Username \/ Customer ID in the Send Money Reference/);
    assert.equal(manualCalls.length, 0, "a missing reference must never reach manualMatch");
    res = await run("verify-wrong-ref", "other-user");
    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /belongs to another account/);
    assert.equal(manualCalls.length, 0);
  } finally {
    db.query = oldQuery; paymentController.manualMatch = oldManualMatch;
  }
});
