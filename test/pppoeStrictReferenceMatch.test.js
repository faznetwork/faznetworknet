"use strict";
// PPPoE auto-match is strict: an SMS is credited/renewed ONLY when its Send
// Money Reference matches a customer (username or numeric customer ID) AND
// the amount matches the package price exactly. Anything else is recorded
// in the raw-SMS inbox only — no RouterOS renewal, no revenue, no
// transactions row — and must be matched by an admin by hand.
// (The phone number alone is never enough.)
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
  const customers = require('../controllers/customerController');
  const resolveRouter = customers.getCustomerRouterService;
  customers.getCustomerRouterService = async () => mikrotik;
  let pending;
  const oldQuery = db.query, oldTransaction = db.withTransaction;
  const oldUpdate = mikrotik.updateSecret, oldKick = mikrotik.kickActiveUser;
  const oldGet = webhookSettings.get, oldDispatch = notifications.dispatchNotification, oldDispatchNow = notifications.dispatchNow;
  webhookSettings.get = async () => ({ secret: "test-webhook-secret", senders: parser.OFFICIAL_SENDERS, recipients: {} });
  db.withTransaction = async (callback) => callback({
    query: async (sql, params = []) => {
      calls.push({ sql, params, transactional: true });
      if (sql.includes('FOR UPDATE OF c') && sql.includes('SELECT c.*')) {
        assert.deepEqual(params,[10006,1,'customer-10006']);
        return db.query(sql.replace(/\s+/g,' '),params);
      }
      if (sql.startsWith('UPDATE customers SET package_name=')) pending=params[6];
      if (sql.includes('SELECT c.id,c.tenant_id,c.username,c.password,c.profile')) {
        assert.ok(pending);
        assert.deepEqual(params,[1,10006,pending]);
        return {rows:[{id:10006,tenant_id:1,username:'customer-10006',profile:'HOME-500',expiration_date:'2027-01-01',pending_pgw_sync:pending}]};
      }
      if (sql.startsWith('UPDATE customers SET pending_pgw_sync=NULL')) return {rowCount:1,rows:[]};
      if (/^(UPDATE mfs_sms_inbox|INSERT INTO transactions)/.test(sql)) return db.query(sql,params);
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
    customers.getCustomerRouterService = resolveRouter;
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
// - Unmatched/wrong-reference SMS are recorded ONLY in mfs_sms_inbox; no
//   transactions row exists, so they contribute ৳0.
// - A matched PPPoE renewal creates a verified row via the 'processing'
//   claim insert and is then finalized to PAID by the transactional UPDATE;
//   it counts once the finalize ran. A claim that never finalizes (stuck
//   `processing`) is ৳0.
function verifiedRevenue(calls) {
  let claimAmount = 0;
  let finalized = false;
  for (const call of calls) {
    if (!call.sql) continue;
    if (call.sql.includes("VALUES($1,$2,$3,$4::numeric,'processing'")) claimAmount = Number(call.params[3] || 0);
    if (call.transactional && call.sql.startsWith("UPDATE transactions SET status='PAID'")) finalized = true;
  }
  return finalized ? claimAmount : 0;
}
function recordedInsert(calls) {
  return calls.find((call) => call.sql && call.sql.startsWith("INSERT INTO mfs_sms_inbox("));
}
function inboxRow(trxId, referenceUser) {
  return { id: 703, trx_id: trxId, channel: "bkash", sender_phone: "01712345678", amount: 500, reference_user: referenceUser, service_type: null, raw_sms: "sms", claimed_at: null };
}

test("webhook: missing reference → inbox only, no credit, ৳0 revenue", async () => {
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
    assert.equal(res.body.matched_username, null);
    assert.ok(!calls.some((call) => call.router), "no RouterOS renewal may happen without a reference");
    assert.ok(!calls.some((call) => call.sql && call.sql.startsWith("INSERT INTO transactions")), "no transactions row may be created for an unmatched SMS");
    const insert = recordedInsert(calls);
    assert.ok(insert, "the payment must still be recorded for manual matching");
    assert.equal(insert.params[1], "ABC123457");
    assert.equal(insert.params[4], null);
    assert.equal(verifiedRevenue(calls), 0, "an unmatched SMS contributes ৳0 to revenue");
  } finally {
    restore();
  }
});

test("webhook: phone-alone (sender phone matches a customer, no reference) → inbox only, no credit, ৳0 revenue", async () => {
  const calls = [];
  const restore = installWebhookMocks(calls);
  try {
    db.query = async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT key,value FROM app_settings WHERE key IN ('personal_payment_webhook_enabled'")) return webhookSettingsRows();
      if (sql.startsWith("SELECT id,status,used FROM transactions")) return { rows: [] };
      if (sql.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))")) return { rows: [] };
      if (sql.startsWith("INSERT INTO mfs_sms_inbox(channel,trx_id,sender_phone,amount,reference_user,service_type,raw_sms)")) return { rows: [inboxRow("ABC123459", null)] };
      throw new Error("Unexpected database query: " + sql);
    };
    const res = responseRecorder();
    // 01712345678 IS the phone of customer-10006, but there is no Ref.
    await paymentController.webhook(webhookReq("bKash Payment Received Tk 500.00 from 01712345678 TrxID ABC123459"), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "received");
    assert.equal(res.body.code, "SMS_RECORDED");
    assert.equal(res.body.matched_username, null);
    assert.ok(!calls.some((call) => call.router), "the sender phone alone must never renew a PPPoE account");
    assert.ok(!calls.some((call) => call.sql && call.sql.includes("FROM pppoe_users WHERE phone IS NOT NULL")), "the phone-only fallback must be gone");
    assert.equal(verifiedRevenue(calls), 0);
  } finally {
    restore();
  }
});

test("webhook: wrong reference → inbox only, no credit, ৳0 revenue", async () => {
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
    await require("../services/tenantContext").runWithTenant({tenantId:1}, () => paymentController.webhook(webhookReq("bKash Payment Received Tk 500.00 from 01712345678 Ref 10006 TrxID ABC123456"), res));
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "PAID");
    assert.equal(res.body.customerRef, "10006");
    assert.equal(res.body.matched_username, "customer-10006");
    assert.ok(calls.some((call) => call.router === "updateSecret"));
    assert.ok(calls.some((call) => call.router === "kickActiveUser"));
    const claim = calls.find((call) => call.sql && call.sql.includes("VALUES($1,$2,$3,$4::numeric,'processing'"));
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
        if (sql.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))")) return { rows: [{ id: 55, trx_id: "ABC123", amount: 500, channel: "bkash", claimed_at: null, service_type: "pppoe", reference_user: referenceUser, sender_phone: "01712345678" }] };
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
