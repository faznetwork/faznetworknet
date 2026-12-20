"use strict";
// Package change requests (Self-Care + admin approval, manual only):
// a logged-in PPPoE customer requests a different package; submitting the
// request NEVER changes the package, profile, monthly bill, or MikroTik
// state and NEVER charges anything. An admin approves (running the shared
// package-change sequence) or rejects with a reason. A second approve /
// reject of a non-pending request returns 409.
//
// Harness: self-care handlers use the t.mock.method(db,'query') pattern
// from test/customerSupportTickets.test.js; admin handlers reuse the
// installDbStub / installProxyStub pattern from
// test/customerMacLock.test.js (resolveCustomer360 + router stubs).
// whatsappService.sendMessage is stubbed. No live rows are written.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

process.env.OTP_HASH_SECRET = process.env.OTP_HASH_SECRET || "test-otp-secret-package-change";
process.env.CUSTOMER_SESSION_SECRET = process.env.CUSTOMER_SESSION_SECRET || "test-package-change-secret";

const db = require("../db");
const mikrotik = require("../services/mikrotikService");
const routerStatusProber = require("../services/routerStatusProber");
const whatsappService = require("../services/whatsappService");
const selfCare = require("../controllers/customerSelfCareController");
const customerController = require("../controllers/customerController");

const CUSTOMER_ID = 9004;
const USERNAME = "pkg-user";
const PHONE = "01700000002";
const PHONE880 = "8801700000002";
const REQUEST_ID = 55;
const CURRENT_PLAN_ID = 40;
const REQUESTED_PLAN_ID = 41;

const CURRENT_PLAN = { id: CURRENT_PLAN_ID, plan_name: "45 Mbps", profile_name: "45 Mbps", pool_name: "PPPoE_Pool", price: 500, duration_months: 1, rate_limit: "45M/45M", remote_address: "PPPoE_Pool" };
const REQUESTED_PLAN = { id: REQUESTED_PLAN_ID, plan_name: "80 Mbps", profile_name: "80 Mbps", pool_name: "PPPoE_Pool", price: 700, duration_months: 1, rate_limit: "80M/80M", remote_address: "PPPoE_Pool" };

// System/internal MikroTik PPP profiles that must NEVER be offered to a
// Self-Care customer (some are priced ৳0 in the packages table).
const SYSTEM_PLAN_DEFAULT = { id: 1, plan_name: "default", profile_name: "default", pool_name: "PPPoE_Pool", price: 0, duration_months: 1, rate_limit: "", remote_address: "PPPoE_Pool" };
const SYSTEM_PLAN_VPN = { id: 2, plan_name: "vpn", profile_name: "vpn", pool_name: "PPPoE_Pool", price: 0, duration_months: 1, rate_limit: "", remote_address: "PPPoE_Pool" };
const SYSTEM_PLAN_DEFAULT_ENC = { id: 3, plan_name: "default-encryption", profile_name: "default-encryption", pool_name: "PPPoE_Pool", price: 0, duration_months: 1, rate_limit: "", remote_address: "PPPoE_Pool" };
const SYSTEM_PLAN_EXPIRED = { id: 4, plan_name: "EXPIRED-PROFILE", profile_name: "EXPIRED-PROFILE", pool_name: "PPPoE_Pool", price: 0, duration_months: 1, rate_limit: "", remote_address: "PPPoE_Pool" };
const ZERO_PRICE_PLAN = { id: 5, plan_name: "Free Trial", profile_name: "Free Trial", pool_name: "PPPoE_Pool", price: 0, duration_months: 1, rate_limit: "10M/10M", remote_address: "PPPoE_Pool" };
const SYSTEM_PLANS = [SYSTEM_PLAN_DEFAULT, SYSTEM_PLAN_VPN, SYSTEM_PLAN_DEFAULT_ENC, SYSTEM_PLAN_EXPIRED];

function mockRes() {
  return {
    statusCode: 200, payload: null,
    set() { return this; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

function sessionReq(username, phone, body) {
  const token = selfCare.issueToken({ sub: username, type: "pppoe", name: username, phone });
  return { headers: { cookie: "faz_customer_session=" + encodeURIComponent(token) }, body: body || {} };
}

function selfCareCustomerRow(overrides = {}) {
  return {
    id: CUSTOMER_ID,
    username: USERNAME,
    phone: PHONE,
    whatsapp_phone: PHONE,
    wallet_balance: "0.00",
    wallet_auto_renew: false,
    package_name: "45 Mbps",
    profile: "45 Mbps",
    monthly_bill: 500,
    router_mac: "AA:BB:CC:DD:EE:FF",
    ...overrides
  };
}

function adminReq(id, body) {
  return {
    tenantId: 1,
    params: { id: String(id) },
    body: body || {},
    query: {},
    tenantScope: { global: true },
    session: { userId: 1, adminUser: "admin" },
    auth: { role: "admin" },
    ip: "127.0.0.1"
  };
}

function stubWhatsApp(t) {
  const calls = [];
  t.mock.method(whatsappService, "sendMessage", async (args) => {
    calls.push(args);
    return { success: true, messageId: "test-msg-1" };
  });
  return calls;
}

// ---- Self-care db stub ----------------------------------------------------
// Answers resolveWalletCustomer, the package list / lookup, the current
// package lookup, the pending check, the request INSERT (or a 23505
// unique-violation when insertError is set), and the own-requests list.
function mockSelfCareDb(t, { pending = [], insertError = null, planById = null, packages = null } = {}) {
  const seen = [];
  const plans = planById || { [REQUESTED_PLAN_ID]: REQUESTED_PLAN, [CURRENT_PLAN_ID]: CURRENT_PLAN };
  t.mock.method(db, "query", async (sql, params = []) => {
    seen.push({ sql: String(sql), params });
    const s = String(sql);
    if (s.includes("FROM customers WHERE LOWER(username)=LOWER($1)")) return { rows: [selfCareCustomerRow()] };
    if (s.includes("FROM packages ORDER BY price ASC")) return { rows: packages || [CURRENT_PLAN, REQUESTED_PLAN] };
    if (s.includes("SELECT id,plan_name,profile_name,price,rate_limit,duration_months FROM packages WHERE id=$1")) {
      const plan = plans[Number(params[0])];
      return { rows: plan ? [plan] : [] };
    }
    if (s.includes("FROM packages p WHERE LOWER(p.profile_name)")) return { rows: [{ id: CURRENT_PLAN_ID }] };
    if (s.includes("FROM package_change_requests WHERE customer_id=$1 AND status='pending'")) return { rows: pending };
    if (s.includes("INSERT INTO package_change_requests")) {
      if (insertError) throw insertError;
      return { rows: [{ id: REQUEST_ID, customer_id: params[0], current_package_id: params[1], requested_package_id: params[2], note: params[3], status: "pending", created_at: "2026-12-07T00:00:00.000Z" }] };
    }
    if (s.includes("FROM package_change_requests r LEFT JOIN packages cp")) return { rows: pending };
    return { rows: [], rowCount: 1 };
  });
  return seen;
}

// ---- Admin db stub (resolveCustomer360 + request rows) ---------------------
// Same shape as test/customerMacLock.test.js installDbStub, plus the
// package-change request lookup, the requested-plan lookup, the claim /
// reject UPDATEs, and the audit INSERT (recorded, never executed).
const ADMIN_CUSTOMER = { id: 29, username: "10019", full_name: "Test Customer", phone: "01711111111", whatsapp_phone: "01711111111", password: "secret", package_name: "45 Mbps", profile: "45 Mbps", monthly_bill: 500, expiration_date: "2027-12-19", billing_cycle: "monthly", billing_duration_days: null, status: "active", router_mac: "AA:BB:CC:DD:EE:FF", pop_id: null, billing_expiry_override: false, router_id: null };
const ADMIN_PPPOE_ROW = { username: "10019", profile: "45 Mbps", password: "secret", disabled: false, remote_address: null, caller_id: "AA:BB:CC:DD:EE:FF", service: "pppoe", comment: "EXP: 2027-12-19" };

function installAdminDbStub(calls, { request = null, claimRow = null, rejectRow = null, plan = null } = {}) {
  const originalQuery = db.query;
  db.query = async (sql, params = []) => {
    calls.push({ sql, params });
    const s = String(sql);
    if (s.includes("FROM router_devices")) return { rows: [] };
    if (s.includes("FROM customers WHERE (id::text")) return { rows: [{ ...ADMIN_CUSTOMER }] };
    if (s.includes("FROM customers WHERE LOWER(BTRIM(username))")) return { rows: [{ ...ADMIN_CUSTOMER }] };
    if (s.includes("SELECT * FROM pppoe_users WHERE LOWER(username)")) return { rows: [{ ...ADMIN_PPPOE_ROW }] };
    if (s.includes("SELECT * FROM pppoe_users WHERE LOWER(BTRIM(username))")) return { rows: [{ ...ADMIN_PPPOE_ROW }] };
    if (s.includes("FROM pppoe_live_sessions")) return { rows: [] };
    if (s.includes("FROM packages ORDER BY")) return { rows: [CURRENT_PLAN, REQUESTED_PLAN] };
    if (s.includes("FROM transactions WHERE")) return { rows: [] };
    if (s.includes("SELECT caller_id FROM pppoe_users")) return { rows: [{ caller_id: "AA:BB:CC:DD:EE:FF" }] };
    if (s.includes("SELECT id,plan_name AS name")) return { rows: [{ id: 40, name: "45 Mbps", profileName: "45 Mbps", poolName: "PPPoE_Pool", price: 500, durationMonths: 1, rateLimit: "45M/45M", remoteAddress: "PPPoE_Pool" }] };
    if (s.includes("SELECT trx_id,amount,channel AS method")) return { rows: [] };
    if (s.includes("SELECT trx_id,amount,channel AS gateway")) return { rows: [] };
    if (s.includes("SELECT * FROM package_change_requests WHERE id=$1")) return { rows: request ? [request] : [] };
    if (s.includes("SELECT id,plan_name,profile_name,pool_name,price,duration_months,rate_limit,remote_address FROM packages WHERE id=$1")) {
      if (plan) return { rows: [plan] };
      return { rows: Number(params[0]) === REQUESTED_PLAN_ID ? [REQUESTED_PLAN] : [] };
    }
    if (s.includes("UPDATE package_change_requests SET status='approved'")) return { rows: claimRow ? [claimRow] : [] };
    if (s.includes("UPDATE package_change_requests SET status='pending'")) return { rows: [], rowCount: 1 };
    if (s.includes("UPDATE package_change_requests SET status='rejected'")) return { rows: rejectRow ? [rejectRow] : [] };
    if (s.includes("SELECT username,phone,whatsapp_phone FROM customers WHERE id=$1")) return { rows: [{ username: "10019", phone: "01711111111", whatsapp_phone: "01711111111" }] };
    if (s.includes("FROM package_change_requests r")) return { rows: request ? [request] : [] };
    return { rows: [], rowCount: 1 };
  };
  return () => { db.query = originalQuery; };
}

function installRuntimeStub() {
  const pool = mikrotik.runtimePool;
  const originalGetRuntime = pool.getRuntime;
  const fakeRuntime = {
    getActiveSessionsSafe: async () => ({ live_sync: "unavailable", sessions: [], reachable: false, latencyMs: 1, checkedAt: new Date().toISOString() }),
    getPppoeSecret: async () => ({ name: "10019", callerId: "AA:BB:CC:DD:EE:FF" }),
    getActiveSessions: async () => []
  };
  pool.getRuntime = async () => fakeRuntime;
  return () => { pool.getRuntime = originalGetRuntime; };
}

function installProxyStub(name, fn) {
  const hadOwn = Object.prototype.hasOwnProperty.call(mikrotik, name);
  const original = mikrotik[name];
  mikrotik[name] = fn;
  return () => { if (hadOwn) mikrotik[name] = original; else delete mikrotik[name]; };
}

function installProberStub(snapshot) {
  const original = routerStatusProber.getRouterStatusSnapshot;
  routerStatusProber.getRouterStatusSnapshot = () => snapshot;
  return () => { routerStatusProber.getRouterStatusSnapshot = original; };
}

function auditInsertsSeen(calls) {
  return calls
    .filter((call) => call.sql.includes("INSERT INTO audit_logs"))
    .map((call) => ({ customerId: call.params[0], adminId: call.params[1], action: call.params[2], details: JSON.parse(call.params[3] || "{}") }));
}

function packageChangeRequestRow(overrides = {}) {
  return {
    id: REQUEST_ID,
    customer_id: 29,
    current_package_id: CURRENT_PLAN_ID,
    requested_package_id: REQUESTED_PLAN_ID,
    note: "Need more speed for work from home.",
    status: "pending",
    admin_note: null,
    reviewed_by: null,
    created_at: "2026-12-07T00:00:00.000Z",
    updated_at: "2026-12-07T00:00:00.000Z",
    reviewed_at: null,
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// Self-care: create
// ---------------------------------------------------------------------------

test("self-care creates a package change request and returns 201 without changing the package or touching MikroTik", async (t) => {
  const seen = mockSelfCareDb(t);
  const changeCalls = [];
  const restoreChange = installProxyStub("changeSecretProfile", async (username, profile) => { changeCalls.push({ username, profile }); return { username, profile }; });
  const kickCalls = [];
  const restoreKick = installProxyStub("kickActiveUser", async (username) => { kickCalls.push(username); return { username, kicked: true }; });
  try {
    const req = sessionReq(USERNAME, PHONE, { requestedPackageId: REQUESTED_PLAN_ID, note: "Need more speed for work from home." });
    const res = mockRes();
    await selfCare.createPackageChangeRequest(req, res);
    assert.equal(res.statusCode, 201);
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.request.id, REQUEST_ID);
    assert.equal(res.payload.request.status, "pending");
    const insert = seen.find((q) => q.sql.includes("INSERT INTO package_change_requests"));
    assert.ok(insert);
    assert.deepEqual(insert.params, [CUSTOMER_ID, CURRENT_PLAN_ID, REQUESTED_PLAN_ID, "Need more speed for work from home."]);
    // Manual-only: no package/profile/bill change and no router call.
    assert.equal(seen.some((q) => q.sql.includes("UPDATE customers SET package_name")), false);
    assert.equal(seen.some((q) => q.sql.includes("UPDATE pppoe_users SET profile")), false);
    assert.equal(changeCalls.length, 0);
    assert.equal(kickCalls.length, 0);
  } finally {
    restoreChange(); restoreKick();
  }
});

test("self-care package change request rejects a duplicate pending request with 409", async (t) => {
  const seen = mockSelfCareDb(t, { pending: [packageChangeRequestRow({ customer_id: CUSTOMER_ID })] });
  const req = sessionReq(USERNAME, PHONE, { requestedPackageId: REQUESTED_PLAN_ID, note: "Again." });
  const res = mockRes();
  await selfCare.createPackageChangeRequest(req, res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.payload.success, false);
  assert.equal(res.payload.code, "DUPLICATE_PENDING_REQUEST");
  assert.equal(seen.some((q) => q.sql.includes("INSERT INTO package_change_requests")), false);
});

test("self-care package change request maps a unique-violation to 409", async (t) => {
  const insertError = Object.assign(new Error('duplicate key value violates unique constraint "idx_package_change_requests_pending_unique"'), { code: "23505" });
  mockSelfCareDb(t, { insertError });
  const req = sessionReq(USERNAME, PHONE, { requestedPackageId: REQUESTED_PLAN_ID });
  const res = mockRes();
  await selfCare.createPackageChangeRequest(req, res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.payload.code, "DUPLICATE_PENDING_REQUEST");
});

test("self-care package change request rejects an unknown package, the current plan, and an over-long note", async (t) => {
  mockSelfCareDb(t);
  const unknownReq = sessionReq(USERNAME, PHONE, { requestedPackageId: 999 });
  const unknownRes = mockRes();
  await selfCare.createPackageChangeRequest(unknownReq, unknownRes);
  assert.equal(unknownRes.statusCode, 404);

  const sameReq = sessionReq(USERNAME, PHONE, { requestedPackageId: CURRENT_PLAN_ID });
  const sameRes = mockRes();
  await selfCare.createPackageChangeRequest(sameReq, sameRes);
  assert.equal(sameRes.statusCode, 400);
  assert.match(sameRes.payload.message, /already on this plan/);

  const longReq = sessionReq(USERNAME, PHONE, { requestedPackageId: REQUESTED_PLAN_ID, note: "x".repeat(501) });
  const longRes = mockRes();
  await selfCare.createPackageChangeRequest(longReq, longRes);
  assert.equal(longRes.statusCode, 400);

  const missingReq = sessionReq(USERNAME, PHONE, {});
  const missingRes = mockRes();
  await selfCare.createPackageChangeRequest(missingReq, missingRes);
  assert.equal(missingRes.statusCode, 400);
});

test("self-care lists active packages for the picker, cheapest first", async (t) => {
  const seen = mockSelfCareDb(t);
  const res = mockRes();
  await selfCare.listPackages(sessionReq(USERNAME, PHONE), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.deepEqual(res.payload.packages.map((p) => p.id), [CURRENT_PLAN_ID, REQUESTED_PLAN_ID]);
  assert.equal(res.payload.packages[1].name, "80 Mbps");
  assert.equal(res.payload.packages[1].price, 700);
  assert.equal(res.payload.packages[1].rateLimit, "80M/80M");
  const list = seen.find((q) => q.sql.includes("FROM packages ORDER BY price ASC"));
  assert.ok(list);
});

test("self-care package list hides system profiles and ৳0 packages", async (t) => {
  // The packages table also holds internal MikroTik PPP profiles priced
  // ৳0; the picker must only ever show real consumer plans.
  const seen = mockSelfCareDb(t, { packages: [...SYSTEM_PLANS, ZERO_PRICE_PLAN, CURRENT_PLAN, REQUESTED_PLAN] });
  const res = mockRes();
  await selfCare.listPackages(sessionReq(USERNAME, PHONE), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.deepEqual(res.payload.packages.map((p) => p.id), [CURRENT_PLAN_ID, REQUESTED_PLAN_ID]);
  assert.equal(res.payload.packages.some((p) => ["default", "vpn", "default-encryption", "EXPIRED-PROFILE"].includes(p.name)), false);
  assert.equal(res.payload.packages.some((p) => ["default", "vpn", "default-encryption", "EXPIRED-PROFILE"].includes(p.profileName)), false);
  assert.equal(res.payload.packages.some((p) => Number(p.price) <= 0), false);
  const list = seen.find((q) => q.sql.includes("FROM packages ORDER BY price ASC"));
  assert.ok(list);
});

test("self-care package change request rejects a system profile with 400", async (t) => {
  for (const systemPlan of SYSTEM_PLANS) {
    const seen = mockSelfCareDb(t, { planById: { [systemPlan.id]: systemPlan } });
    const req = sessionReq(USERNAME, PHONE, { requestedPackageId: systemPlan.id, note: "Try a system profile." });
    const res = mockRes();
    await selfCare.createPackageChangeRequest(req, res);
    assert.equal(res.statusCode, 400, systemPlan.plan_name + " must be rejected with 400");
    assert.equal(res.payload.success, false);
    assert.equal(seen.some((q) => q.sql.includes("INSERT INTO package_change_requests")), false);
  }
});

test("self-care package change request rejects a ৳0 package with 400", async (t) => {
  const seen = mockSelfCareDb(t, { planById: { [ZERO_PRICE_PLAN.id]: ZERO_PRICE_PLAN } });
  const req = sessionReq(USERNAME, PHONE, { requestedPackageId: ZERO_PRICE_PLAN.id, note: "Free plan." });
  const res = mockRes();
  await selfCare.createPackageChangeRequest(req, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.payload.success, false);
  assert.equal(seen.some((q) => q.sql.includes("INSERT INTO package_change_requests")), false);
});

test("self-care lists only the logged-in customer package change requests, newest first", async (t) => {
  const own = packageChangeRequestRow({ customer_id: CUSTOMER_ID, id: 60 });
  const seen = mockSelfCareDb(t, { pending: [own] });
  const res = mockRes();
  await selfCare.listPackageChangeRequests(sessionReq(USERNAME, PHONE), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.deepEqual(res.payload.requests, [own]);
  const list = seen.find((q) => q.sql.includes("FROM package_change_requests r LEFT JOIN packages cp"));
  assert.ok(list);
  assert.deepEqual(list.params, [CUSTOMER_ID]);
  assert.match(list.sql, /ORDER BY r\.created_at DESC LIMIT 50/);
});

// ---------------------------------------------------------------------------
// Admin: approve
// ---------------------------------------------------------------------------

test("admin approve applies the package change (customers + pppoe_users), audits, and WhatsApps the customer", async (t) => {
  const calls = [];
  const restoreDb = installAdminDbStub(calls, {
    request: packageChangeRequestRow(),
    claimRow: { id: REQUEST_ID, status: "approved", reviewed_at: "2026-12-07T00:00:00.000Z" }
  });
  const restoreRuntime = installRuntimeStub();
  const restoreProber = installProberStub({ state: "offline", online: false, lastSeenAt: new Date().toISOString(), data: { sessions: [] } });
  const changeCalls = [];
  const restoreChange = installProxyStub("changeSecretProfile", async (username, profile) => { changeCalls.push({ username, profile }); return { username, profile }; });
  const kickCalls = [];
  const restoreKick = installProxyStub("kickActiveUser", async (username) => { kickCalls.push(username); return { username, kicked: true, count: 1 }; });
  const waCalls = stubWhatsApp(t);
  try {
    const res = mockRes();
    await require("../services/tenantContext").run(1, () => customerController.approvePackageChangeRequest(adminReq(REQUEST_ID), res));
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.package.name, "80 Mbps");
    assert.equal(res.payload.package.price, 700);
    assert.equal(res.payload.sessionDisconnected, true);
    // Router: profile changed to the requested plan profile, session kicked.
    assert.equal(changeCalls.length, 1);
    assert.equal(changeCalls[0].username, "10019");
    assert.equal(changeCalls[0].profile, "80 Mbps");
    assert.deepEqual(kickCalls, ["10019"]);
    // Panel: package, profile, monthly bill and status updated.
    const customerUpdate = calls.find((c) => c.sql.includes("UPDATE customers SET package_name=$1,profile=$2,monthly_bill=$3,status=$4"));
    assert.ok(customerUpdate);
    assert.deepEqual(customerUpdate.params, ["80 Mbps", "80 Mbps", 700, "active", 29]);
    const pppoeUpdate = calls.find((c) => c.sql.includes("UPDATE pppoe_users SET profile=$1,status=$2,disabled=$3"));
    assert.ok(pppoeUpdate);
    assert.deepEqual(pppoeUpdate.params, ["80 Mbps", "active", false, "10019"]);
    // Audit + WhatsApp.
    const audits = auditInsertsSeen(calls);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, "PACKAGE_CHANGE_REQUEST_APPROVED");
    assert.equal(audits[0].details.requestId, REQUEST_ID);
    assert.equal(audits[0].details.newPackage, "80 Mbps");
    assert.equal(waCalls.length, 1);
    assert.equal(waCalls[0].to, "01711111111");
    assert.equal(waCalls[0].event, "package_change_request");
    assert.match(waCalls[0].message, /package change request was approved/);
    assert.match(waCalls[0].message, /80 Mbps/);
  } finally {
    restoreDb(); restoreRuntime(); restoreProber(); restoreChange(); restoreKick();
  }
});

test("admin approve on a non-pending request returns 409 and changes nothing", async (t) => {
  const calls = [];
  const restoreDb = installAdminDbStub(calls, { request: packageChangeRequestRow({ status: "approved" }) });
  const restoreRuntime = installRuntimeStub();
  const changeCalls = [];
  const restoreChange = installProxyStub("changeSecretProfile", async (username, profile) => { changeCalls.push({ username, profile }); return { username, profile }; });
  const waCalls = stubWhatsApp(t);
  try {
    const res = mockRes();
    await require("../services/tenantContext").run(1, () => customerController.approvePackageChangeRequest(adminReq(REQUEST_ID), res));
    assert.equal(res.statusCode, 409);
    assert.equal(res.payload.code, "REQUEST_NOT_PENDING");
    assert.equal(changeCalls.length, 0);
    assert.equal(calls.some((c) => c.sql.includes("UPDATE customers SET package_name")), false);
    assert.equal(auditInsertsSeen(calls).length, 0);
    assert.equal(waCalls.length, 0);
  } finally {
    restoreDb(); restoreRuntime(); restoreChange();
  }
});

test("admin approve on a missing request returns 404", async (t) => {
  const calls = [];
  const restoreDb = installAdminDbStub(calls, { request: null });
  const restoreRuntime = installRuntimeStub();
  try {
    const res = mockRes();
    await customerController.approvePackageChangeRequest(adminReq(999), res);
    assert.equal(res.statusCode, 404);
  } finally {
    restoreDb(); restoreRuntime();
  }
});

test("admin approve releases the claim back to pending when the package change fails", async (t) => {
  const calls = [];
  const restoreDb = installAdminDbStub(calls, {
    request: packageChangeRequestRow(),
    claimRow: { id: REQUEST_ID, status: "approved", reviewed_at: "2026-12-07T00:00:00.000Z" }
  });
  const restoreRuntime = installRuntimeStub();
  const restoreChange = installProxyStub("changeSecretProfile", async () => { throw new Error("Router unreachable"); });
  const restoreKick = installProxyStub("kickActiveUser", async () => ({ kicked: false }));
  const waCalls = stubWhatsApp(t);
  try {
    const res = mockRes();
    await require("../services/tenantContext").run(1, () => customerController.approvePackageChangeRequest(adminReq(REQUEST_ID), res));
    assert.ok(res.statusCode >= 500, "router failure must surface as a server error, got " + res.statusCode);
    assert.equal(res.payload.success, false);
    // The claim is released so the request can be retried.
    assert.equal(calls.some((c) => c.sql.includes("UPDATE package_change_requests SET status='pending'")), true);
    // No package change, no audit, no WhatsApp.
    assert.equal(calls.some((c) => c.sql.includes("UPDATE customers SET package_name")), false);
    assert.equal(auditInsertsSeen(calls).length, 0);
    assert.equal(waCalls.length, 0);
  } finally {
    restoreDb(); restoreRuntime(); restoreChange(); restoreKick();
  }
});

test("admin approve rejects a system profile package with 400 and changes nothing", async (t) => {
  // Defence in depth: a request created before the Self-Care filter must
  // not apply a system profile (e.g. EXPIRED-PROFILE) when approved.
  const calls = [];
  const restoreDb = installAdminDbStub(calls, { request: packageChangeRequestRow(), plan: SYSTEM_PLAN_EXPIRED });
  const restoreRuntime = installRuntimeStub();
  const changeCalls = [];
  const restoreChange = installProxyStub("changeSecretProfile", async (username, profile) => { changeCalls.push({ username, profile }); return { username, profile }; });
  const waCalls = stubWhatsApp(t);
  try {
    const res = mockRes();
    await require("../services/tenantContext").run(1, () => customerController.approvePackageChangeRequest(adminReq(REQUEST_ID), res));
    assert.equal(res.statusCode, 400);
    assert.equal(res.payload.success, false);
    assert.equal(changeCalls.length, 0);
    assert.equal(calls.some((c) => c.sql.includes("UPDATE package_change_requests SET status='approved'")), false);
    assert.equal(calls.some((c) => c.sql.includes("UPDATE customers SET package_name")), false);
    assert.equal(auditInsertsSeen(calls).length, 0);
    assert.equal(waCalls.length, 0);
  } finally {
    restoreDb(); restoreRuntime(); restoreChange();
  }
});

// ---------------------------------------------------------------------------
// Admin: reject + list
// ---------------------------------------------------------------------------

test("admin reject stores the status and reason and changes nothing (no package, no MikroTik)", async (t) => {
  const calls = [];
  const restoreDb = installAdminDbStub(calls, {
    request: packageChangeRequestRow(),
    rejectRow: { id: REQUEST_ID, status: "rejected", admin_note: "80 Mbps is not available in your area yet.", reviewed_at: "2026-12-07T00:00:00.000Z" }
  });
  const restoreRuntime = installRuntimeStub();
  const changeCalls = [];
  const restoreChange = installProxyStub("changeSecretProfile", async (username, profile) => { changeCalls.push({ username, profile }); return { username, profile }; });
  const waCalls = stubWhatsApp(t);
  try {
    const res = mockRes();
    await customerController.rejectPackageChangeRequest(adminReq(REQUEST_ID, { reason: "80 Mbps is not available in your area yet." }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.request.status, "rejected");
    assert.equal(res.payload.request.admin_note, "80 Mbps is not available in your area yet.");
    const update = calls.find((c) => c.sql.includes("UPDATE package_change_requests SET status='rejected'"));
    assert.ok(update);
    assert.deepEqual(update.params, ["80 Mbps is not available in your area yet.", "admin", REQUEST_ID]);
    assert.equal(changeCalls.length, 0);
    assert.equal(calls.some((c) => c.sql.includes("UPDATE customers SET package_name")), false);
    const audits = auditInsertsSeen(calls);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, "PACKAGE_CHANGE_REQUEST_REJECTED");
    assert.equal(audits[0].details.reason, "80 Mbps is not available in your area yet.");
    assert.equal(waCalls.length, 1);
    assert.equal(waCalls[0].to, "01711111111");
    assert.equal(waCalls[0].event, "package_change_request");
    assert.match(waCalls[0].message, /was not approved/);
    assert.match(waCalls[0].message, /80 Mbps is not available in your area yet\./);
  } finally {
    restoreDb(); restoreRuntime(); restoreChange();
  }
});

test("admin reject requires a reason and refuses a non-pending request", async (t) => {
  const calls = [];
  const restoreDb = installAdminDbStub(calls, { request: packageChangeRequestRow() });
  const restoreRuntime = installRuntimeStub();
  const waCalls = stubWhatsApp(t);
  try {
    const noReasonRes = mockRes();
    await customerController.rejectPackageChangeRequest(adminReq(REQUEST_ID, {}), noReasonRes);
    assert.equal(noReasonRes.statusCode, 400);

    const blankRes = mockRes();
    await customerController.rejectPackageChangeRequest(adminReq(REQUEST_ID, { reason: "   " }), blankRes);
    assert.equal(blankRes.statusCode, 400);

    const longRes = mockRes();
    await customerController.rejectPackageChangeRequest(adminReq(REQUEST_ID, { reason: "x".repeat(501) }), longRes);
    assert.equal(longRes.statusCode, 400);

    assert.equal(calls.some((c) => c.sql.includes("UPDATE package_change_requests SET status='rejected'")), false);
    assert.equal(waCalls.length, 0);
  } finally {
    restoreDb(); restoreRuntime();
  }
});

test("admin reject on a non-pending request returns 409", async (t) => {
  const calls = [];
  const restoreDb = installAdminDbStub(calls, { request: packageChangeRequestRow({ status: "rejected" }) });
  const restoreRuntime = installRuntimeStub();
  try {
    const res = mockRes();
    await customerController.rejectPackageChangeRequest(adminReq(REQUEST_ID, { reason: "Too late." }), res);
    assert.equal(res.statusCode, 409);
    assert.equal(res.payload.code, "REQUEST_NOT_PENDING");
  } finally {
    restoreDb(); restoreRuntime();
  }
});

test("admin list filters by status and customer_id", async (t) => {
  const calls = [];
  const restoreDb = installAdminDbStub(calls, { request: packageChangeRequestRow() });
  const restoreRuntime = installRuntimeStub();
  try {
    const req = adminReq(0);
    req.query = { status: "pending", customer_id: "29" };
    req.params = {};
    const res = mockRes();
    await customerController.listPackageChangeRequests(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.requests.length, 1);
    const list = calls.find((c) => c.sql.includes("FROM package_change_requests r"));
    assert.ok(list);
    assert.deepEqual(list.params, ["pending", 29, null, 1]);
    assert.match(list.sql, /r\.tenant_id=\$4/);
    assert.match(list.sql, /ORDER BY r\.created_at DESC LIMIT 100/);

    const badRes = mockRes();
    await customerController.listPackageChangeRequests({ ...req, query: { status: "bogus" } }, badRes);
    assert.equal(badRes.statusCode, 400);
  } finally {
    restoreDb(); restoreRuntime();
  }
});

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

test("dashboard has the Request Package Change card, the plan picker and the history list", () => {
  const view = fs.readFileSync(path.join(__dirname, "..", "views", "customer-dashboard.ejs"), "utf8");
  assert.match(view, /Request Package Change/);
  assert.match(view, /id="packageOptions"/);
  assert.match(view, /id="packageChangeNote"/);
  assert.match(view, /id="packageChangeSubmitBtn"/);
  assert.match(view, /id="packageChangeHistoryList"/);
  assert.match(view, /id="packageChangePendingBox"/);
  assert.match(view, /\/api\/customer\/packages/);
  assert.match(view, /\/api\/customer\/package-change-requests/);
  assert.match(view, /data-package-option=/);
  assert.match(view, /packageChangeHistoryHtml/);
});

test("dashboard package picker hides system profiles and ৳0 packages", () => {
  // renderPackageOptions must apply the same consumer rule as the backend
  // (utils/consumerPackages.js) so a system profile is never offered even
  // if the API ever returned one — and it must still hide the customer's
  // current plan so only the OTHER plans are offered.
  const view = fs.readFileSync(path.join(__dirname, "..", "views", "customer-dashboard.ejs"), "utf8");
  const fn = view.slice(view.indexOf("function renderPackageOptions()"), view.indexOf("async function refreshPackageRequests()"));
  assert.ok(fn.length > 0, "renderPackageOptions must exist");
  assert.match(fn, /SYSTEM_PACKAGE_NAMES/);
  assert.match(fn, /"default"/);
  assert.match(fn, /"vpn"/);
  assert.match(fn, /"default-encryption"/);
  assert.match(fn, /"expired-profile"/);
  assert.match(fn, /Number\(p\.price\)>0/);
  assert.match(fn, /Number\(p\.id\)!==Number\(currentId\)/);
});

test("admin panel has the Package Change Requests view, nav link, route and loader", () => {
  const view = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.match(view, /id="view-package-change-requests"/);
  assert.match(view, /id="packageChangeRequestsBody"/);
  assert.match(view, /id="packageChangeStatusFilter"/);
  assert.match(view, /href="\/admin\/support\/service-requests"/);
  assert.match(view, /'\/admin\/package-change-requests': \{ view: 'package-change-requests' \}/);
  assert.match(view, /window\.loadPackageChangeRequests = async function/);
  assert.match(view, /data-package-change-approve=/);
  assert.match(view, /data-package-change-reject=/);
  assert.match(view, /\/api\/customers\/package-change-requests\?status=/);
  assert.match(view, /'package-change-requests': 'Package Change Requests'/);
});

test("customer 360 page has the Package Change Requests section with approve/reject controls", () => {
  const view = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");
  assert.match(view, /id="packageChangeRequestsBody"/);
  assert.match(view, /id="refreshPackageChangeRequests"/);
  assert.match(view, /\/api\/customers\/package-change-requests\?status=all&customer_id=/);
  assert.match(view, /data-package-change-approve=/);
  assert.match(view, /data-package-change-reject=/);
  assert.match(view, /loadPackageChangeRequests/);
});

test("self-care profile returns the linked package id and the MAC lock state", async (t) => {
  // The profile() LATERAL now selects the linked plan id and the pppoe
  // caller-id / customers.router_mac feed macLocked + lockedMac.
  const seen = [];
  t.mock.method(db, "query", async (sql, params = []) => {
    seen.push({ sql: String(sql), params });
    const s = String(sql);
    if (s.includes("FROM customers c LEFT JOIN LATERAL")) {
      return { rows: [{ id: CUSTOMER_ID, username: USERNAME, full_name: "Pkg User", phone: PHONE, whatsapp_phone: PHONE, email: null, installation_address: null, area_zone: null, package_name: "45 Mbps", profile: "45 Mbps", monthly_bill: 500, wallet_balance: "0.00", phone_verified_at: new Date(), email_verified_at: null, expiration_date: "2027-12-19", billing_status: "paid", status: "active", linked_plan_id: CURRENT_PLAN_ID, linked_plan_name: "45 Mbps", linked_profile_name: "45 Mbps", linked_price: 500, linked_rate_limit: "45M/45M", linked_duration_months: 1 }] };
    }
    if (s.includes("FROM pppoe_users WHERE LOWER(username)=LOWER($1)")) return { rows: [{ username: USERNAME, caller_id: "AA:BB:CC:DD:EE:FF", profile: "45 Mbps" }] };
    if (s.includes("SELECT * FROM customer_identity_media")) return { rows: [] };
    if (s.includes("FROM transactions WHERE")) return { rows: [] };
    if (s.includes("FROM app_settings")) return { rows: [] };
    return { rows: [], rowCount: 1 };
  });
  const res = mockRes();
  await selfCare.profile(sessionReq(USERNAME, PHONE), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.customer.packageId, CURRENT_PLAN_ID);
  assert.equal(res.payload.customer.macLocked, true);
  assert.equal(res.payload.customer.lockedMac, "AA:BB:CC:DD:EE:FF");
  const profileCall = seen.find((call) => call.sql.includes("FROM customers c LEFT JOIN LATERAL"));
  assert.ok(profileCall);
  assert.match(profileCall.sql, /p\.id AS linked_plan_id/);
});
