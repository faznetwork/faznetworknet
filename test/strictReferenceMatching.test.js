"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const db = require("../db");
const mikrotik = require("../services/mikrotikService");
const notifications = require("../services/notificationDispatcher");
const webhookSettings = require("../services/webhookSettingsService");
const parser = require("../services/paymentWebhookParser");
const paymentController = require("../controllers/paymentController");
const publicPaymentController = require("../controllers/publicPaymentController");

const root = path.resolve(__dirname, "..");
const read = p => fs.readFileSync(path.join(root, p), "utf8");

function responseRecorder() {
  return {
    statusCode: 200, headers: {}, body: null,
    set(key, value) { this.headers[key] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test("strict reference rules are present in the payment sources and UI", () => {
  const webhook = read("controllers/paymentController.js");
  assert.doesNotMatch(webhook, /SELECT username,phone FROM pppoe_users WHERE phone IS NOT NULL/);
  const pub = read("controllers/publicPaymentController.js");
  assert.match(pub, /findByTrxId/);
  assert.match(pub, /findByPhone/);
  const inbox = read("services/rawSmsInbox.js");
  assert.match(inbox, /FROM mfs_sms_inbox/);
  assert.match(inbox, /INTERVAL '30 minutes'/);
  assert.match(pub, /This payment's Reference belongs to another account/);
  assert.match(pub, /This payment has no Username \/ Customer ID in the Send Money Reference/);
  assert.match(pub, /reference: String\(customer\.username\)/);
  assert.doesNotMatch(pub, /SELECT trx_id,reference_user FROM transactions/);
  const page = read("public/payment.html");
  assert.match(page, /Your Reference:/);
  assert.match(page, /MANDATORY for auto-renewal/);
  const dash = read("views/customer-dashboard.ejs");
  assert.match(dash, /No confirmed payments yet/);
  assert.match(dash, /photoUrl/);
  assert.match(dash, /Verified/);
  const selfCare = read("controllers/customerSelfCareController.js");
  assert.match(selfCare, /AND LOWER\(TRIM\(status\)\) IN \('paid','processed','success','completed'\) AND used=true/);
  assert.doesNotMatch(selfCare, /senderMatches/);
  assert.match(selfCare, /async function photo\(req,res\)/);
  assert.doesNotMatch(selfCare, /SELECT c\.\*,p\.plan_name AS linked_plan_name,p\.profile_name AS linked_profile_name,p\.price AS linked_price,p\.rate_limit/);
  const routes = read("routes/customerSelfCareRoutes.js");
  assert.match(routes, /router\.get\("\/photo",controller\.photo\)/);
});

function installWebhookMocks(calls) {
  const customers = require('../controllers/customerController');
  const resolveRouter = customers.getCustomerRouterService;
  customers.getCustomerRouterService = async () => mikrotik;
  let pending;
  const oldQuery = db.query, oldTransaction = db.withTransaction;
  const oldUpdate = mikrotik.updateSecret, oldKick = mikrotik.kickActiveUser;
  const oldGet = webhookSettings.get, oldDispatch = notifications.dispatchNotification, oldDispatchNow = notifications.dispatchNow;
  webhookSettings.get = async () => ({ secret: "test-webhook-secret", senders: parser.OFFICIAL_SENDERS, recipients: {} });
  db.withTransaction = async callback => callback({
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
  mikrotik.kickActiveUser = async username => { calls.push({ router: "kickActiveUser", username }); return { kicked: true, count: 1 }; };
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

test("webhook: valid reference + exact amount still auto-renews PPPoE", async () => {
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
      if (sql.startsWith("INSERT INTO mfs_sms_inbox(channel,trx_id,sender_phone,amount,reference_user,service_type,raw_sms)")) return { rows: [{ id: 702, trx_id: "ABC123456", channel: "bkash", sender_phone: "01712345678", amount: 500, reference_user: "10006", service_type: "pppoe", raw_sms: "bKash Payment Received Tk 500.00 from 01712345678 Ref 10006 TrxID ABC123456", claimed_at: null }] };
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
    assert.ok(calls.some(call => call.router === "updateSecret"));
    assert.ok(calls.some(call => call.router === "kickActiveUser"));
  } finally {
    restore();
  }
});

test("webhook: NO reference + matching sender phone does NOT renew — SMS is recorded in the inbox only", async () => {
  const calls = [];
  const restore = installWebhookMocks(calls);
  try {
    db.query = async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT key,value FROM app_settings WHERE key IN ('personal_payment_webhook_enabled'")) return webhookSettingsRows();
      if (sql.startsWith("SELECT id,status,used FROM transactions")) return { rows: [] };
      if (sql.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))")) return { rows: [] };
      if (sql.startsWith("INSERT INTO mfs_sms_inbox(channel,trx_id,sender_phone,amount,reference_user,service_type,raw_sms)")) return { rows: [{ id: 703, trx_id: "ABC123457", channel: "bkash", sender_phone: "01712345678", amount: 500, reference_user: null, claimed_at: null }] };
      throw new Error("Unexpected database query: " + sql);
    };
    const res = responseRecorder();
    await paymentController.webhook(webhookReq("bKash Payment Received Tk 500.00 from 01712345678 TrxID ABC123457"), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.success, true);
    assert.equal(res.body.status, "received");
    assert.equal(res.body.code, "SMS_RECORDED");
    assert.equal(res.body.matched_username, null);
    assert.ok(!calls.some(call => call.router), "no RouterOS renewal may happen without a reference");
    assert.ok(!calls.some(call => call.sql && call.sql.includes("FROM pppoe_users WHERE phone IS NOT NULL")), "the phone-only fallback must be gone");
    assert.ok(!calls.some(call => call.sql && call.sql.startsWith("INSERT INTO transactions")), "no transactions row may be created for an unmatched SMS");
    const insert = calls.find(call => call.sql && call.sql.startsWith("INSERT INTO mfs_sms_inbox(channel,trx_id,sender_phone,amount,reference_user,service_type,raw_sms)"));
    assert.ok(insert, "the payment must still be recorded for manual matching");
    assert.equal(insert.params[1], "ABC123457");
    assert.equal(insert.params[4], null);
  } finally {
    restore();
  }
});

test("webhook: WRONG reference does NOT renew — SMS is recorded in the inbox only", async () => {
  const calls = [];
  const restore = installWebhookMocks(calls);
  try {
    db.query = async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT key,value FROM app_settings WHERE key IN ('personal_payment_webhook_enabled'")) return webhookSettingsRows();
      if (sql.startsWith("SELECT id,status,used FROM transactions")) return { rows: [] };
      if (sql.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))")) return { rows: [] };
      if (sql.includes("FROM (SELECT username FROM customers WHERE id::text=$1")) return { rows: [] };
      if (sql.startsWith("INSERT INTO mfs_sms_inbox(channel,trx_id,sender_phone,amount,reference_user,service_type,raw_sms)")) return { rows: [{ id: 704, trx_id: "ABC123458", channel: "bkash", sender_phone: "01712345678", amount: 500, reference_user: "99999", claimed_at: null }] };
      throw new Error("Unexpected database query: " + sql);
    };
    const res = responseRecorder();
    await paymentController.webhook(webhookReq("bKash Payment Received Tk 500.00 from 01712345678 Ref 99999 TrxID ABC123458"), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, "received");
    assert.equal(res.body.code, "SMS_RECORDED");
    assert.equal(res.body.matched_username, null);
    assert.ok(!calls.some(call => call.router), "no RouterOS renewal may happen for a wrong reference");
  } finally {
    restore();
  }
});

const publicCustomerRow = {
  id: 10006, username: "customer-10006", full_name: "Test Customer", package_name: "Home 500",
  monthly_bill: 500, expiration_date: "2026-12-25", status: "active", phone: "01712345678",
  plan_name: "Home 500", price: 500, duration_months: 1, profile_name: "HOME-500"
};

test("verifyRenewal: valid reference renews; missing or wrong reference is rejected and manualMatch is never called", async () => {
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
    assert.equal(manualCalls[0].username, "customer-10006");
    res = await run("verify-numeric-ref", "10006");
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

test("confirmPayment sender-phone flow: valid reference renews; missing or wrong reference is rejected before verifyRenewal", async () => {
  const oldQuery = db.query;
  const oldManualMatch = paymentController.manualMatch;
  const manualCalls = [];
  try {
    paymentController.manualMatch = async (req, res) => { manualCalls.push(req.body); return res.json({ success: true, message: "Renewed" }); };
    const run = async (ip, phoneReference) => {
      manualCalls.length = 0;
      db.query = async (sql, params = []) => {
        if (sql.includes("SELECT key,value FROM app_settings WHERE key=ANY")) return { rows: [{ key: "mfs_bkash_number", value: "01700000000" }, { key: "payment_verification_method", value: "sender_phone" }] };
        if (sql.includes("FROM public_payment_sessions WHERE session_id")) return { rows: [{ username: "customer-10006", provider: "bkash", amount: 500, expires_at: new Date(Date.now() + 300000) }] };
        if (sql.includes("REGEXP_REPLACE(COALESCE(sender_phone")) return { rows: [{ trx_id: "ABC123", reference_user: phoneReference }] };
        if (sql.includes("FROM customers c") && sql.includes("LEFT JOIN packages p")) return { rows: [publicCustomerRow] };
        if (sql.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))")) return { rows: [{ id: 56, trx_id: "ABC123", amount: 500, channel: "bkash", claimed_at: null, service_type: "pppoe", reference_user: phoneReference, sender_phone: "01712345678" }] };
        if (sql.startsWith("DELETE FROM public_payment_sessions WHERE session_id")) return { rows: [] };
        throw new Error("Unexpected database query: " + sql);
      };
      const res = responseRecorder();
      await publicPaymentController.confirmPayment({ ip, body: { paymentSessionId: "sess-1", senderPhoneNumber: "01712345678" } }, res);
      return res;
    };
    let res = await run("confirm-valid-ref", "customer-10006");
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(manualCalls.length, 1);
    res = await run("confirm-missing-ref", "");
    assert.equal(res.statusCode, 400);
    assert.match(res.body.message, /no Username \/ Customer ID in the Send Money Reference/);
    assert.equal(manualCalls.length, 0, "a missing reference must not fall through to verifyRenewal");
    res = await run("confirm-wrong-ref", "other-user");
    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /belongs to another account/);
    assert.equal(manualCalls.length, 0);
  } finally {
    db.query = oldQuery; paymentController.manualMatch = oldManualMatch;
  }
});

test("hotspot verifyTrx still succeeds with MAC+profile+amount (regression)", async () => {
  const oldQuery = db.query, oldTransaction = db.withTransaction;
  const oldProfiles = mikrotik.getHotspotProfiles, oldRecharge = mikrotik.rechargeHotspotUser, oldCreate = mikrotik.createHotspotUser, oldUpdate = mikrotik.updateHotspotProfile;
  const oneHourProfile = () => [{ name: "1-Hour", sharedUsers: "1", sessionTimeout: "1h", raw: {} }];
  const profileMetadata = () => ({ "1-Hour": { id: "pkg-1-hour", profile_id: "pkg-1-hour", price: 10, validityValue: 1, validityUnit: "hours", validityLabel: "1 Hour", limitBytesTotal: 0 } });
  let routerWrites = 0;
  try {
    db.query = async (sql, params = []) => {
      if (sql.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))")) return { rows: [{ id: 9, trx_id: "TXN-TEST-9", channel: "bkash", sender_phone: "01712345678", amount: 10, claimed_at: null, service_type: null, reference_user: null, raw_sms: null }] };
      if (sql.startsWith("SELECT * FROM transactions")) return { rows: [] };
      if (sql.includes("key='hotspot_profile_metadata'")) return { rows: [{ value: JSON.stringify(profileMetadata()) }] };
      if (sql.startsWith("UPDATE mfs_sms_inbox SET claimed_at=NOW()")) return { rows: [{ id: 9 }] };
      throw new Error("Unexpected database query: " + sql);
    };
    db.withTransaction = async callback => callback({
      query: async (sql, params = []) => {
        if (sql.startsWith("INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,raw_sms,used,claimed_at,claimed_by,claim_flow,service_type,reference_user,sale_type)")) return { rows: [{ id: 9 }] };
        if (sql.startsWith("UPDATE mfs_sms_inbox SET transaction_id=$1")) return { rows: [{ id: 9 }] };
        if (sql.startsWith("SELECT pg_advisory_xact_lock")) return { rows: [] };
        if (sql.startsWith("SELECT * FROM hotspot_vouchers")) return { rows: [] };
        if (sql.startsWith("INSERT INTO hotspot_vouchers")) return { rows: [{ id: 41, username: params[0], phone: params[6], status: "pending_claim" }] };
        if (sql.startsWith("INSERT INTO hotspot_voucher_payments")) return { rows: [] };
        if (sql.startsWith("UPDATE transactions SET status='processed'")) return { rows: [{ id: 9 }] };
        throw new Error("Unexpected transactional query: " + sql);
      }
    });
    mikrotik.getHotspotProfiles = async () => oneHourProfile();
    mikrotik.rechargeHotspotUser = async () => { routerWrites++; return {}; };
    mikrotik.createHotspotUser = async () => { routerWrites++; return {}; };
    mikrotik.updateHotspotProfile = async () => { routerWrites++; return {}; };
    const res = responseRecorder();
    await paymentController.verifyTrx({ ip: "strict-ref-hotspot-regression", body: { service_type: "hotspot", phone: "01712345678", trxId: "TXN-TEST-9", amount: 10, profile_id: "pkg-1-hour", paymentMethod: "bkash" } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.success, true);
    assert.equal(res.body.pending_activation, true);
    assert.equal(res.body.profile, "1-Hour");
    assert.equal(routerWrites, 0, "hotspot checkout must not write RouterOS users");
  } finally {
    db.query = oldQuery; db.withTransaction = oldTransaction;
    mikrotik.getHotspotProfiles = oldProfiles; mikrotik.rechargeHotspotUser = oldRecharge;
    mikrotik.createHotspotUser = oldCreate; mikrotik.updateHotspotProfile = oldUpdate;
  }
});
