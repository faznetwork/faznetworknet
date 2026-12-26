"use strict";
process.env.CUSTOMER_SESSION_SECRET = "self-care-profile-test-secret-only";
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const mikrotik = require("../services/mikrotikService");
const paymentController = require("../controllers/paymentController");
const controller = require("../controllers/customerSelfCareController");
const { issueToken } = controller;

function responseRecorder() {
  return {
    statusCode: 200, headers: {}, body: null, sent: null,
    set(key, value) { this.headers[key] = value; return this; },
    setHeader(key, value) { this.headers[key] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    send(body) { this.sent = body; return this; }
  };
}
function requestWithCookie(token, body) {
  return { headers: { cookie: "faz_customer_session=" + encodeURIComponent(token) }, body: body || {}, ip: "127.0.0.1" };
}
const customerRow = {
  id: 10006, username: "customer-10006", full_name: "Test Customer",
  phone: "01712345678", whatsapp_phone: "01712345679", email: "test@example.com",
  installation_address: "House 1, Road 2, Dhanmondi", area_zone: "Dhanmondi",
  package_name: "Home 500", profile: "HOME-500", monthly_bill: 500,
  phone_verified_at: new Date("2026-11-01T00:00:00Z"), email_verified_at: null,
  expiration_date: "2026-12-25", billing_status: "paid", status: "active",
  linked_plan_name: "Home 500", linked_profile_name: "HOME-500",
  linked_price: 500, linked_rate_limit: "10M/10M", linked_duration_months: 1
};
const pppoeRow = { username: "customer-10006", phone: "01712345678", profile: "HOME-500", expiry_date: "2026-12-25", billing_status: "paid" };

// Simulates the DB-side filter: rows only survive when the SQL carries the
// confirmed-payments filter. If the code regresses to the old unfiltered
// query, the mock returns the unmatched rows too and the test fails.
function profileQuery(captured, options = {}) {
  const customer = options.customer || customerRow;
  const pppoe = options.pppoe || pppoeRow;
  const photoExists = options.photoExists !== false;
  return async (sql, params = []) => {
    captured.push({ sql, params });
    if (sql.includes("FROM customers c LEFT JOIN LATERAL")) return { rows: [customer] };
    if (sql.includes("FROM pppoe_users WHERE") && sql.includes("LOWER(username)")) return { rows: [pppoe] };
    if (sql.includes("SELECT key,value FROM app_settings WHERE key=ANY")) return { rows: [] };
    if (sql.includes("FROM customer_identity_media WHERE customer_id")) return { rows: photoExists ? [{ "1": 1 }] : [] };
    if (sql.includes("FROM transactions WHERE") && sql.includes("LOWER(TRIM(COALESCE(matched_username")) {
      const strict = sql.includes("LOWER(TRIM(status)) IN ('paid','processed','success','completed')") && sql.includes("used=true");
      const all = [
        { trx_id: "PAIDTXN1", channel: "bkash", amount: 500, status: "PAID", created_at: new Date("2026-12-01"), used: true, matched_username: "customer-10006" },
        { trx_id: "PHONETXN1", channel: "bkash", amount: 500, status: "unmatched", created_at: new Date("2026-12-02"), used: false, matched_username: null, sender_phone: "01712345678" },
        { trx_id: "UNMATCHED1", channel: "nagad", amount: 500, status: "unmatched", created_at: new Date("2026-12-03"), used: false, matched_username: "customer-10006" }
      ];
      if (options.noPayments) return { rows: [] };
      return { rows: strict ? all.filter(row => row.matched_username === "customer-10006" && ["paid", "processed", "success", "completed"].includes(String(row.status).toLowerCase()) && row.used === true) : all };
    }
    throw new Error("Unexpected database query: " + sql);
  };
}

test("profile returns photoUrl, verified status and full fields, and only confirmed matched payments", async () => {
  const oldQuery = db.query;
  const oldSessions = mikrotik.getActiveSessions, oldTraffic = mikrotik.getPppoeLiveTraffic;
  const captured = [];
  try {
    db.query = profileQuery(captured);
    mikrotik.getActiveSessions = async () => [{ username: "customer-10006", address: "10.20.0.5", uptime: "1h2m" }];
    mikrotik.getPppoeLiveTraffic = async () => ({ ip: "10.20.0.5", uptime: "1h2m", txBitsPerSecond: 1000000, rxBitsPerSecond: 500000, downloadBytes: 1000, uploadBytes: 500 });
    const token = issueToken({ sub: "customer-10006", type: "pppoe", name: "Test Customer" });
    const res = responseRecorder();
    await controller.profile(requestWithCookie(token), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.success, true);
    const c = res.body.customer;
    assert.equal(c.photoUrl, "/api/customer/photo");
    assert.equal(c.verified, true);
    assert.ok(c.phoneVerifiedAt);
    assert.equal(c.email, "test@example.com");
    assert.equal(c.whatsappPhone, "01712345679");
    assert.equal(c.address, "House 1, Road 2, Dhanmondi");
    assert.equal(c.areaZone, "Dhanmondi");
    assert.equal(c.username, "customer-10006");
    assert.equal(c.billingStatus, "paid");
    assert.deepEqual(c.payments.map(p => p.trx_id), ["PAIDTXN1"]);
    assert.ok(c.payments.every(p => String(p.status).toLowerCase() !== "unmatched"));
    const paymentsCall = captured.find(call => call.sql.includes("FROM transactions WHERE") && call.sql.includes("LOWER(TRIM(COALESCE(matched_username"));
    assert.ok(paymentsCall, "profile must query transactions");
    assert.match(paymentsCall.sql, /LOWER\(TRIM\(status\)\) IN \('paid','processed','success','completed'\)/);
    assert.match(paymentsCall.sql, /used=true/);
    assert.doesNotMatch(paymentsCall.sql, /sender_phone/);
    const customerCall = captured.find(call => call.sql.includes("FROM customers c LEFT JOIN LATERAL"));
    assert.doesNotMatch(customerCall.sql, /SELECT c\.\*,/);
    assert.match(customerCall.sql, /c\.phone_verified_at/);
  } finally {
    db.query = oldQuery; mikrotik.getActiveSessions = oldSessions; mikrotik.getPppoeLiveTraffic = oldTraffic;
  }
});

test("profile with no confirmed payments returns an empty list and never derives pending from unmatched rows", async () => {
  const oldQuery = db.query;
  const oldSessions = mikrotik.getActiveSessions, oldTraffic = mikrotik.getPppoeLiveTraffic;
  try {
    db.query = profileQuery([], { noPayments: true, photoExists: false, customer: { ...customerRow, billing_status: "", phone_verified_at: null }, pppoe: { ...pppoeRow, billing_status: "" } });
    mikrotik.getActiveSessions = async () => [];
    mikrotik.getPppoeLiveTraffic = async () => null;
    const token = issueToken({ sub: "customer-10006", type: "pppoe", name: "Test Customer" });
    const res = responseRecorder();
    await controller.profile(requestWithCookie(token), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.customer.payments, []);
    assert.equal(res.body.customer.billingStatus, "unpaid");
    assert.equal(res.body.customer.photoUrl, null);
    assert.equal(res.body.customer.verified, false);
  } finally {
    db.query = oldQuery; mikrotik.getActiveSessions = oldSessions; mikrotik.getPppoeLiveTraffic = oldTraffic;
  }
});

test("customer photo route serves only the logged-in customer's own photo bytes", async () => {
  const oldQuery = db.query;
  const photoBytes = Buffer.from("fake-jpeg-bytes");
  const lookedUp = [], mediaFor = [];
  try {
    db.query = async (sql, params = []) => {
      if (sql.includes("FROM customers WHERE") && sql.includes("LOWER(username)")) { lookedUp.push(params[0]); return { rows: [{ id: 10006 }] }; }
      if (sql.includes("FROM customer_identity_media WHERE customer_id")) { mediaFor.push(params[0]); return { rows: [{ mime: "image/jpeg", data: photoBytes, size_bytes: photoBytes.length }] }; }
      throw new Error("Unexpected database query: " + sql);
    };
    const token = issueToken({ sub: "customer-10006", type: "pppoe", name: "Test Customer" });
    const res = responseRecorder();
    await controller.photo(requestWithCookie(token), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(res.sent, photoBytes);
    assert.equal(res.headers["Content-Type"], "image/jpeg");
    assert.match(String(res.headers["Cache-Control"] || ""), /no-store/);
    assert.deepEqual(lookedUp, ["customer-10006"], "the photo lookup must use the token subject, never a request parameter");
    assert.deepEqual(mediaFor, [10006], "the media lookup must use the logged-in customer's own id");
  } finally {
    db.query = oldQuery;
  }
});

test("customer photo route rejects unauthenticated requests and 404s when no photo is saved", async () => {
  const oldQuery = db.query;
  try {
    const anon = responseRecorder();
    await controller.photo({ headers: { cookie: "" } }, anon);
    assert.equal(anon.statusCode, 401);
    db.query = async (sql, params = []) => {
      if (sql.includes("FROM customers WHERE") && sql.includes("LOWER(username)")) return { rows: [{ id: 10006 }] };
      if (sql.includes("FROM customer_identity_media WHERE customer_id")) return { rows: [] };
      throw new Error("Unexpected database query: " + sql);
    };
    const token = issueToken({ sub: "customer-10006", type: "pppoe", name: "Test Customer" });
    const res = responseRecorder();
    await controller.photo(requestWithCookie(token), res);
    assert.equal(res.statusCode, 404);
    const hotspotToken = issueToken({ sub: "01712345678", type: "hotspot", name: "01712345678" });
    const hotspotRes = responseRecorder();
    await controller.photo(requestWithCookie(hotspotToken), hotspotRes);
    assert.equal(hotspotRes.statusCode, 404, "hotspot accounts have no photo concept");
  } finally {
    db.query = oldQuery;
  }
});

test("self-care renew accepts only a reference or matched_username link — phone-alone is rejected", async () => {
  const oldQuery = db.query;
  const oldManualMatch = paymentController.manualMatch;
  const manualCalls = [];
  try {
    paymentController.manualMatch = async (req, res) => { manualCalls.push(req.body); return res.json({ success: true, message: "Renewed" }); };
    const runRenew = async (txRow) => {
      manualCalls.length = 0;
      db.query = async (sql, params = []) => {
        if (sql.includes("LEFT JOIN packages p")) return { rows: [customerRow] };
        if (sql.includes("FROM pppoe_users WHERE LOWER(username)")) return { rows: [{ id: 77, username: "customer-10006", phone: "01712345678" }] };
        if (sql.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))")) return { rows: [txRow] };
        if (sql.includes("FROM transactions WHERE UPPER(TRIM(trx_id))")) return { rows: [] };
        throw new Error("Unexpected database query: " + sql);
      };
      const token = issueToken({ sub: "customer-10006", type: "pppoe", name: "Test Customer" });
      const res = responseRecorder();
      await controller.renew(requestWithCookie(token, { trxId: "TXN1" }), res);
      return res;
    };
    const base = { id: 55, trx_id: "TXN1", service_type: "pppoe", amount: 500, sender_phone: "01712345678", claimed_at: null };
    // Phone-alone: sender phone matches the registered phone, no reference.
    let res = await runRenew({ ...base, reference_user: "", matched_username: "" });
    assert.equal(res.statusCode, 403);
    assert.match(res.body.message, /manual verification/);
    assert.equal(manualCalls.length, 0, "phone-alone must not reach manualMatch");
    // Exact username reference renews.
    res = await runRenew({ ...base, reference_user: "customer-10006", matched_username: "" });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(manualCalls.length, 1);
    // Numeric customer-id reference renews.
    res = await runRenew({ ...base, reference_user: "10006", matched_username: "" });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(manualCalls.length, 1);
    // A matched_username link alone no longer renews: only the Send Money
    // Reference links a payment (the old matched-username path was removed
    // with the unmatched rows — the webhook always sets reference_user).
    res = await runRenew({ ...base, reference_user: "", matched_username: "customer-10006" });
    assert.equal(res.statusCode, 403, JSON.stringify(res.body));
    assert.equal(manualCalls.length, 0, "a matched_username link alone must not reach manualMatch");
    // A reference belonging to another account is rejected.
    res = await runRenew({ ...base, reference_user: "other-user", matched_username: "" });
    assert.equal(res.statusCode, 403);
    assert.equal(manualCalls.length, 0);
  } finally {
    db.query = oldQuery; paymentController.manualMatch = oldManualMatch;
  }
});
