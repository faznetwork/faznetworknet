"use strict";
// MAC reset / router change requests (Self-Care + admin approval):
// a logged-in PPPoE customer verifies by WhatsApp OTP (channel
// 'mac_reset' — a wallet OTP token can never unlock a MAC reset) and
// submits a request; an admin approves (running the shared MAC-unlock
// sequence: router caller-id cleared and verified, then the panel MACs
// cleared) or rejects with a reason. Submitting without a valid
// single-use token returns 401 OTP_REQUIRED. A second approve / reject
// of a non-pending request returns 409.
//
// Harness: self-care handlers use an in-memory customer_verifications
// store (the createControllerFake pattern from
// test/customerWalletTopupCheckout.test.js, channel-scoped); admin
// handlers reuse the installDbStub / installProxyStub pattern from
// test/customerMacLock.test.js. whatsappService is stubbed. No live rows
// are written.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

process.env.OTP_HASH_SECRET = process.env.OTP_HASH_SECRET || "test-otp-secret-mac-reset";
process.env.CUSTOMER_SESSION_SECRET = process.env.CUSTOMER_SESSION_SECRET || "test-mac-reset-secret";

const db = require("../db");
const mikrotik = require("../services/mikrotikService");
const routerStatusProber = require("../services/routerStatusProber");
const whatsappService = require("../services/whatsappService");
const selfCare = require("../controllers/customerSelfCareController");
const customerController = require("../controllers/customerController");

const CUSTOMER_ID = 9005;
const USERNAME = "mac-user";
const PHONE = "01700000003";
const PHONE880 = "8801700000003";
const REQUEST_ID = 66;
const FIXED_CODE = "123456";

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
    tenant_id: 1,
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

function stubWhatsApp(t, sent, connected = true) {
  t.mock.method(whatsappService, "sendMessage", async (args) => {
    sent.push(args);
    return { success: true, messageId: "test-msg-1" };
  });
  t.mock.method(whatsappService, "getStatusSnapshot", async () => ({ connected, status: connected ? "connected" : "disconnected" }));
  return sent;
}

// ---- In-memory customer_verifications store (channel-scoped) -------------
function createVerificationFake({ seedVerifications = [] } = {}) {
  const verifications = seedVerifications.map((v) => ({ ...v }));
  let nextId = verifications.reduce((m, v) => Math.max(m, v.id || 0), 0) + 1;
  const byUsername = { [USERNAME.toLowerCase()]: selfCareCustomerRow() };
  async function fakeQuery(sql, params = []) {
    const s = String(sql);
    if (s.includes("SELECT id,tenant_id,username,phone,whatsapp_phone,wallet_balance,wallet_auto_renew")) {
      const row = byUsername[String(params[0] || "").toLowerCase()];
      return { rows: row ? [{ ...row }] : [] };
    }
    if (s.startsWith("SELECT created_at FROM customer_verifications")) {
      const [channel, target, hourAgo] = params;
      const rows = verifications.filter((v) => v.channel === channel && v.target === target && new Date(v.created_at) > new Date(hourAgo)).sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      return { rows };
    }
    if (s.startsWith("UPDATE customer_verifications SET consumed_at=NOW() WHERE channel=$1 AND target=$2")) {
      const [channel, target] = params;
      verifications.forEach((v) => { if (v.channel === channel && v.target === target && !v.consumed_at) v.consumed_at = new Date(); });
      return { rows: [] };
    }
    if (s.startsWith("INSERT INTO customer_verifications")) {
      const [channel, target, customerId, codeHash, expiresAt] = params;
      const row = { id: nextId++, customer_id: customerId, channel, target, code_hash: codeHash, verification_token_hash: null, token_expires_at: null, expires_at: expiresAt, attempts: 0, consumed_at: null, created_at: new Date() };
      verifications.push(row);
      return { rows: [{ id: row.id }] };
    }
    if (s.startsWith("UPDATE customer_verifications SET consumed_at=NOW() WHERE id=$1")) {
      const row = verifications.find((v) => v.id === params[0]);
      if (row) row.consumed_at = new Date();
      return { rows: [] };
    }
    if (s.startsWith("SELECT id, code_hash, attempts, expires_at FROM customer_verifications")) {
      const [channel, target, customerId] = params;
      const rows = verifications.filter((v) => v.channel === channel && v.target === target && Number(v.customer_id) === Number(customerId) && !v.consumed_at).sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 1);
      return { rows };
    }
    if (s.startsWith("UPDATE customer_verifications SET attempts=$1")) {
      const [attempts, maxAttempts, id] = params;
      const row = verifications.find((v) => v.id === id);
      if (row) { row.attempts = attempts; if (attempts >= maxAttempts) row.consumed_at = new Date(); }
      return { rows: [] };
    }
    if (s.startsWith("UPDATE customer_verifications SET consumed_at=NOW(), verification_token_hash=$1")) {
      const [tokenHash, tokenExpiresAt, id] = params;
      const row = verifications.find((v) => v.id === id);
      if (row) { row.consumed_at = new Date(); row.verification_token_hash = tokenHash; row.token_expires_at = tokenExpiresAt; }
      return { rows: [] };
    }
    if (s.startsWith("UPDATE customer_verifications SET consumed_at=NOW(), verification_token_hash=NULL")) {
      const [tokenHash, channel, target] = params;
      const customerId = params[3];
      const row = verifications.find((v) => v.verification_token_hash === tokenHash && v.channel === channel && v.target === target && new Date(v.token_expires_at) > new Date() && (customerId === undefined || Number(v.customer_id) === Number(customerId)));
      if (row) { row.consumed_at = new Date(); row.verification_token_hash = null; row.token_expires_at = null; return { rows: [{ id: row.id }] }; }
      return { rows: [] };
    }
    if (s.includes("FROM mac_reset_requests WHERE customer_id=$1 AND status='pending'")) return { rows: [] };
    if (s.includes("INSERT INTO mac_reset_requests")) {
      return { rows: [{ id: REQUEST_ID, customer_id: params[0], note: params[1], status: "pending", created_at: "2026-12-07T00:00:00.000Z" }] };
    }
    if (s.includes("FROM mac_reset_requests WHERE customer_id=$1")) return { rows: [] };
    if (s.includes("audit")) return { rows: [] };
    return { rows: [] };
  }
  return { verifications, fakeQuery };
}

// Sends + verifies a MAC reset OTP for the test customer; returns the token.
async function issueMacResetToken(fake, username, phone) {
  const origRandomInt = crypto.randomInt;
  crypto.randomInt = () => Number(FIXED_CODE);
  try {
    const sendRes = mockRes();
    await selfCare.sendMacResetOtp(sessionReq(username, phone), sendRes);
    assert.equal(sendRes.statusCode, 200, "send should succeed: " + JSON.stringify(sendRes.payload));
    const verifyRes = mockRes();
    await selfCare.verifyMacResetOtp({ ...sessionReq(username, phone), body: { code: FIXED_CODE } }, verifyRes);
    assert.equal(verifyRes.statusCode, 200, "verify should succeed: " + JSON.stringify(verifyRes.payload));
    return verifyRes.payload.verificationToken;
  } finally { crypto.randomInt = origRandomInt; }
}

// Sends + verifies a WALLET OTP for the test customer; returns the token.
async function issueWalletToken(fake, username, phone) {
  const origRandomInt = crypto.randomInt;
  crypto.randomInt = () => Number(FIXED_CODE);
  try {
    const sendRes = mockRes();
    await selfCare.sendWalletOtp(sessionReq(username, phone), sendRes);
    assert.equal(sendRes.statusCode, 200, "wallet send should succeed: " + JSON.stringify(sendRes.payload));
    const verifyRes = mockRes();
    await selfCare.verifyWalletOtp({ ...sessionReq(username, phone), body: { code: FIXED_CODE } }, verifyRes);
    assert.equal(verifyRes.statusCode, 200, "wallet verify should succeed: " + JSON.stringify(verifyRes.payload));
    return verifyRes.payload.verificationToken;
  } finally { crypto.randomInt = origRandomInt; }
}

// ---- Admin db stub (resolveCustomer360 + request rows) --------------------
const ADMIN_CUSTOMER = { id: 29, username: "10019", full_name: "Test Customer", phone: "01711111111", whatsapp_phone: "01711111111", password: "secret", package_name: "45 Mbps", profile: "45 Mbps", monthly_bill: 500, expiration_date: "2027-12-19", billing_cycle: "monthly", billing_duration_days: null, status: "active", router_mac: "AA:BB:CC:DD:EE:FF", pop_id: null, billing_expiry_override: false, router_id: null };
const ADMIN_PPPOE_ROW = { username: "10019", profile: "45 Mbps", password: "secret", disabled: false, remote_address: null, caller_id: "AA:BB:CC:DD:EE:FF", service: "pppoe", comment: "EXP: 2027-12-19" };

function installAdminDbStub(calls, { request = null, claimRow = null, rejectRow = null } = {}) {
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
    if (s.includes("FROM packages ORDER BY")) return { rows: [{ id: 40, plan_name: "45 Mbps", profile_name: "45 Mbps", pool_name: "PPPoE_Pool", price: 500, duration_months: 1, rate_limit: "45M/45M", remote_address: "PPPoE_Pool" }] };
    if (s.includes("FROM transactions WHERE")) return { rows: [] };
    if (s.includes("SELECT caller_id FROM pppoe_users")) return { rows: [{ caller_id: "AA:BB:CC:DD:EE:FF" }] };
    if (s.includes("SELECT id,plan_name AS name")) return { rows: [{ id: 40, name: "45 Mbps", profileName: "45 Mbps", poolName: "PPPoE_Pool", price: 500, durationMonths: 1, rateLimit: "45M/45M", remoteAddress: "PPPoE_Pool" }] };
    if (s.includes("SELECT trx_id,amount,channel AS method")) return { rows: [] };
    if (s.includes("SELECT trx_id,amount,channel AS gateway")) return { rows: [] };
    if (s.includes("SELECT * FROM mac_reset_requests WHERE id=$1")) return { rows: request ? [request] : [] };
    if (s.includes("UPDATE mac_reset_requests SET status='approved'")) return { rows: claimRow ? [claimRow] : [] };
    if (s.includes("UPDATE mac_reset_requests SET status='pending'")) return { rows: [], rowCount: 1 };
    if (s.includes("UPDATE mac_reset_requests SET status='rejected'")) return { rows: rejectRow ? [rejectRow] : [] };
    if (s.includes("SELECT username,phone,whatsapp_phone FROM customers WHERE id=$1")) return { rows: [{ username: "10019", phone: "01711111111", whatsapp_phone: "01711111111" }] };
    if (s.includes("FROM mac_reset_requests r")) return { rows: request ? [request] : [] };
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

function macResetRequestRow(overrides = {}) {
  return {
    id: REQUEST_ID,
    customer_id: 29,
    note: "Installed a new router.",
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
// Self-care: OTP send / verify (channel 'mac_reset')
// ---------------------------------------------------------------------------

test("MAC reset OTP send writes a mac_reset row and verify returns a single-use token", async (t) => {
  const fake = createVerificationFake();
  const sent = [];
  t.mock.method(db, "query", fake.fakeQuery);
  stubWhatsApp(t, sent, true);
  const token = await issueMacResetToken(fake, USERNAME, PHONE);
  assert.ok(typeof token === "string" && token.length > 20);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, PHONE880);
  assert.match(sent[0].message, /FAZ NETWORK verification code: 123456/);
  // The row is channel-bound: a wallet-channel verify must not see it.
  const row = fake.verifications.find((v) => v.channel === "mac_reset");
  assert.ok(row);
  assert.equal(row.target, PHONE880);
  assert.equal(row.customer_id, CUSTOMER_ID);
});

test("MAC reset OTP send returns 503 WHATSAPP_UNAVAILABLE and inserts no row when WhatsApp is disconnected", async (t) => {
  const fake = createVerificationFake();
  const sent = [];
  t.mock.method(db, "query", fake.fakeQuery);
  stubWhatsApp(t, sent, false);
  const res = mockRes();
  await selfCare.sendMacResetOtp(sessionReq(USERNAME, PHONE), res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.payload.code, "WHATSAPP_UNAVAILABLE");
  assert.equal(res.payload.message, "WhatsApp is temporarily unavailable. Please try again in a few minutes.");
  assert.equal(fake.verifications.length, 0);
  assert.equal(sent.length, 0);
});

test("MAC reset OTP verify rejects a wrong code and a missing code", async (t) => {
  const fake = createVerificationFake();
  t.mock.method(db, "query", fake.fakeQuery);
  stubWhatsApp(t, [], true);
  const origRandomInt = crypto.randomInt;
  crypto.randomInt = () => Number(FIXED_CODE);
  try {
    const sendRes = mockRes();
    await selfCare.sendMacResetOtp(sessionReq(USERNAME, PHONE), sendRes);
    assert.equal(sendRes.statusCode, 200);
  } finally { crypto.randomInt = origRandomInt; }

  const wrongRes = mockRes();
  await selfCare.verifyMacResetOtp({ ...sessionReq(USERNAME, PHONE), body: { code: "000000" } }, wrongRes);
  assert.equal(wrongRes.statusCode, 400);

  const missingRes = mockRes();
  await selfCare.verifyMacResetOtp({ ...sessionReq(USERNAME, PHONE), body: {} }, missingRes);
  assert.equal(missingRes.statusCode, 400);
});

// ---------------------------------------------------------------------------
// Self-care: create
// ---------------------------------------------------------------------------

test("self-care creates a MAC reset request with a valid mac_reset token and returns 201", async (t) => {
  const fake = createVerificationFake();
  const seen = [];
  const wrapped = async (sql, params = []) => {
    seen.push({ sql: String(sql), params });
    return fake.fakeQuery(sql, params);
  };
  t.mock.method(db, "query", wrapped);
  stubWhatsApp(t, [], true);
  const token = await issueMacResetToken(fake, USERNAME, PHONE);
  const req = sessionReq(USERNAME, PHONE, { verificationToken: token, note: "Installed a new router." });
  const res = mockRes();
  await selfCare.createMacResetRequest(req, res);
  assert.equal(res.statusCode, 201);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.request.id, REQUEST_ID);
  assert.equal(res.payload.request.status, "pending");
  const insert = seen.find((q) => q.sql.includes("INSERT INTO mac_reset_requests"));
  assert.ok(insert);
  assert.deepEqual(insert.params, [CUSTOMER_ID, "Installed a new router.", 1]);
  // The token is single-use: the consume UPDATE ran against channel mac_reset.
  const consume = seen.find((q) => q.sql.includes("UPDATE customer_verifications SET consumed_at=NOW(), verification_token_hash=NULL"));
  assert.ok(consume);
  assert.equal(consume.params[1], "mac_reset");
  assert.equal(consume.params[3], CUSTOMER_ID);
});

test("self-care MAC reset submit without a token returns 401 OTP_REQUIRED", async (t) => {
  const fake = createVerificationFake();
  t.mock.method(db, "query", fake.fakeQuery);
  const res = mockRes();
  await selfCare.createMacResetRequest(sessionReq(USERNAME, PHONE, { note: "Installed a new router." }), res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.payload.code, "OTP_REQUIRED");
  const res2 = mockRes();
  await selfCare.createMacResetRequest(sessionReq(USERNAME, PHONE, { verificationToken: "   " }), res2);
  assert.equal(res2.statusCode, 401);
  assert.equal(res2.payload.code, "OTP_REQUIRED");
});

test("self-care MAC reset submit with a consumed token returns 401 OTP_REQUIRED", async (t) => {
  const fake = createVerificationFake();
  t.mock.method(db, "query", fake.fakeQuery);
  stubWhatsApp(t, [], true);
  const token = await issueMacResetToken(fake, USERNAME, PHONE);
  // First submit consumes the token.
  const firstRes = mockRes();
  await selfCare.createMacResetRequest(sessionReq(USERNAME, PHONE, { verificationToken: token, note: "Installed a new router." }), firstRes);
  assert.equal(firstRes.statusCode, 201);
  // Second submit with the same token is refused.
  const secondRes = mockRes();
  await selfCare.createMacResetRequest(sessionReq(USERNAME, PHONE, { verificationToken: token, note: "Again." }), secondRes);
  assert.equal(secondRes.statusCode, 401);
  assert.equal(secondRes.payload.code, "OTP_REQUIRED");
});

test("self-care MAC reset submit with an expired token returns 401 OTP_REQUIRED", async (t) => {
  const token = crypto.randomBytes(32).toString("hex");
  const fake = createVerificationFake({
    seedVerifications: [{
      id: 1, channel: "mac_reset", target: PHONE880, customer_id: CUSTOMER_ID,
      code_hash: "x", verification_token_hash: customerController.hashVerificationToken(token),
      token_expires_at: new Date(Date.now() - 60000), expires_at: new Date(Date.now() - 60000),
      attempts: 0, consumed_at: null, created_at: new Date(Date.now() - 3600000)
    }]
  });
  t.mock.method(db, "query", fake.fakeQuery);
  const res = mockRes();
  await selfCare.createMacResetRequest(sessionReq(USERNAME, PHONE, { verificationToken: token }), res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.payload.code, "OTP_REQUIRED");
});

test("self-care MAC reset submit rejects a wallet-channel token (channel isolation)", async (t) => {
  const fake = createVerificationFake();
  t.mock.method(db, "query", fake.fakeQuery);
  stubWhatsApp(t, [], true);
  const walletToken = await issueWalletToken(fake, USERNAME, PHONE);
  const res = mockRes();
  await selfCare.createMacResetRequest(sessionReq(USERNAME, PHONE, { verificationToken: walletToken, note: "Installed a new router." }), res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.payload.code, "OTP_REQUIRED");
  // And a mac_reset token cannot top up the wallet either: the wallet
  // top-up consume is channel-bound to 'whatsapp'.
  const macToken = await issueMacResetToken(fake, USERNAME, PHONE);
  const topupRes = mockRes();
  await selfCare.topupWallet(sessionReq(USERNAME, PHONE, { amount: 100, method: "bkash", trxId: "MACRESET001", verificationToken: macToken }), topupRes);
  assert.equal(topupRes.statusCode, 401);
  assert.equal(topupRes.payload.code, "OTP_REQUIRED");
});

test("self-care MAC reset submit rejects a duplicate pending request with 409", async (t) => {
  const fake = createVerificationFake();
  const seen = [];
  const wrapped = async (sql, params = []) => {
    seen.push({ sql: String(sql), params });
    const s = String(sql);
    if (s.includes("FROM mac_reset_requests WHERE customer_id=$1 AND status='pending'")) return { rows: [macResetRequestRow({ customer_id: CUSTOMER_ID })] };
    return fake.fakeQuery(sql, params);
  };
  t.mock.method(db, "query", wrapped);
  stubWhatsApp(t, [], true);
  const token = await issueMacResetToken(fake, USERNAME, PHONE);
  const res = mockRes();
  await selfCare.createMacResetRequest(sessionReq(USERNAME, PHONE, { verificationToken: token, note: "Again." }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.payload.code, "DUPLICATE_PENDING_REQUEST");
  assert.equal(seen.some((q) => q.sql.includes("INSERT INTO mac_reset_requests")), false);
});

test("self-care MAC reset submit rejects an over-long note", async (t) => {
  const fake = createVerificationFake();
  t.mock.method(db, "query", fake.fakeQuery);
  stubWhatsApp(t, [], true);
  const token = await issueMacResetToken(fake, USERNAME, PHONE);
  const res = mockRes();
  await selfCare.createMacResetRequest(sessionReq(USERNAME, PHONE, { verificationToken: token, note: "x".repeat(501) }), res);
  assert.equal(res.statusCode, 400);
});

test("self-care lists only the logged-in customer MAC reset requests, newest first", async (t) => {
  const own = macResetRequestRow({ customer_id: CUSTOMER_ID, id: 70 });
  const fake = createVerificationFake();
  const seen = [];
  const wrapped = async (sql, params = []) => {
    seen.push({ sql: String(sql), params });
    const s = String(sql);
    if (s.includes("FROM mac_reset_requests WHERE customer_id=$1")) return { rows: [own] };
    return fake.fakeQuery(sql, params);
  };
  t.mock.method(db, "query", wrapped);
  const res = mockRes();
  await selfCare.listMacResetRequests(sessionReq(USERNAME, PHONE), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.deepEqual(res.payload.requests, [own]);
  const list = seen.find((q) => q.sql.includes("FROM mac_reset_requests WHERE customer_id=$1"));
  assert.ok(list);
  assert.deepEqual(list.params, [CUSTOMER_ID, 1]);
  assert.match(list.sql, /ORDER BY created_at DESC LIMIT 50/);
});

// ---------------------------------------------------------------------------
// Admin: approve
// ---------------------------------------------------------------------------

test("admin approve clears the router caller-id and both stored MACs, audits, and WhatsApps the customer", async (t) => {
  const calls = [];
  const restoreDb = installAdminDbStub(calls, {
    request: macResetRequestRow(),
    claimRow: { id: REQUEST_ID, status: "approved", reviewed_at: "2026-12-07T00:00:00.000Z" }
  });
  const restoreRuntime = installRuntimeStub();
  const restoreProber = installProberStub({ state: "offline", online: false, lastSeenAt: new Date().toISOString(), data: { sessions: [] } });
  let secretNow = "AA:BB:CC:DD:EE:FF";
  const restoreGetSecret = installProxyStub("getPppoeSecret", async () => ({ name: "10019", callerId: secretNow }));
  const setCalls = [];
  const restoreSetCaller = installProxyStub("setSecretCallerId", async (username, callerId) => {
    setCalls.push({ username, callerId });
    if (callerId === "") secretNow = "";
    return { username, callerId };
  });
  const waCalls = stubWhatsApp(t, [], true);
  try {
    const res = mockRes();
    await require("../services/tenantContext").run(1, () => customerController.approveMacResetRequest(adminReq(REQUEST_ID), res));
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.previousMac, "AA:BB:CC:DD:EE:FF");
    assert.equal(res.payload.alreadyUnlocked, false);
    assert.equal(setCalls.length, 1);
    assert.equal(setCalls[0].username, "10019");
    assert.equal(setCalls[0].callerId, "", "unlock must send an explicit empty caller-id");
    const customerUpdate = calls.find((c) => c.sql.includes("UPDATE customers SET router_mac=NULL"));
    assert.ok(customerUpdate, "must clear customers.router_mac");
    const pppoeUpdate = calls.find((c) => c.sql.includes("UPDATE pppoe_users SET caller_id=NULL"));
    assert.ok(pppoeUpdate, "must clear pppoe_users.caller_id");
    const audits = auditInsertsSeen(calls);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, "MAC_RESET_REQUEST_APPROVED");
    assert.equal(audits[0].details.requestId, REQUEST_ID);
    assert.equal(audits[0].details.previousMac, "AA:BB:CC:DD:EE:FF");
    assert.equal(waCalls.length, 1);
    assert.equal(waCalls[0].to, "01711111111");
    assert.equal(waCalls[0].event, "mac_reset_request");
    assert.match(waCalls[0].message, /MAC reset request was approved/);
  } finally {
    restoreDb(); restoreRuntime(); restoreProber(); restoreGetSecret(); restoreSetCaller();
  }
});

test("admin approve on a non-pending MAC reset request returns 409 and changes nothing", async (t) => {
  const calls = [];
  const restoreDb = installAdminDbStub(calls, { request: macResetRequestRow({ status: "approved" }) });
  const restoreRuntime = installRuntimeStub();
  const setCalls = [];
  const restoreSetCaller = installProxyStub("setSecretCallerId", async (username, callerId) => { setCalls.push({ username, callerId }); return { username, callerId }; });
  const waCalls = stubWhatsApp(t, [], true);
  try {
    const res = mockRes();
    await require("../services/tenantContext").run(1, () => customerController.approveMacResetRequest(adminReq(REQUEST_ID), res));
    assert.equal(res.statusCode, 409);
    assert.equal(res.payload.code, "REQUEST_NOT_PENDING");
    assert.equal(setCalls.length, 0);
    assert.equal(calls.some((c) => c.sql.includes("UPDATE customers SET router_mac=NULL")), false);
    assert.equal(auditInsertsSeen(calls).length, 0);
    assert.equal(waCalls.length, 0);
  } finally {
    restoreDb(); restoreRuntime(); restoreSetCaller();
  }
});

test("admin approve on a missing MAC reset request returns 404", async (t) => {
  const calls = [];
  const restoreDb = installAdminDbStub(calls, { request: null });
  const restoreRuntime = installRuntimeStub();
  try {
    const res = mockRes();
    await customerController.approveMacResetRequest(adminReq(999), res);
    assert.equal(res.statusCode, 404);
  } finally {
    restoreDb(); restoreRuntime();
  }
});

test("admin approve releases the claim back to pending when the router does not confirm the unlock", async (t) => {
  const calls = [];
  const restoreDb = installAdminDbStub(calls, {
    request: macResetRequestRow(),
    claimRow: { id: REQUEST_ID, status: "approved", reviewed_at: "2026-12-07T00:00:00.000Z" }
  });
  const restoreRuntime = installRuntimeStub();
  // The router accepts the clear but the verify re-read still shows a MAC.
  const restoreGetSecret = installProxyStub("getPppoeSecret", async () => ({ name: "10019", callerId: "AA:BB:CC:DD:EE:FF" }));
  const setCalls = [];
  const restoreSetCaller = installProxyStub("setSecretCallerId", async (username, callerId) => { setCalls.push({ username, callerId }); return { username, callerId }; });
  const waCalls = stubWhatsApp(t, [], true);
  try {
    const res = mockRes();
    await require("../services/tenantContext").run(1, () => customerController.approveMacResetRequest(adminReq(REQUEST_ID), res));
    assert.equal(res.statusCode, 502);
    assert.equal(res.payload.success, false);
    assert.equal(setCalls.length, 1, "the router clear was attempted");
    // No panel change, no audit, no WhatsApp — and the claim is released.
    assert.equal(calls.some((c) => c.sql.includes("UPDATE customers SET router_mac=NULL")), false);
    assert.equal(calls.some((c) => c.sql.includes("UPDATE mac_reset_requests SET status='pending'")), true);
    assert.equal(auditInsertsSeen(calls).length, 0);
    assert.equal(waCalls.length, 0);
  } finally {
    restoreDb(); restoreRuntime(); restoreGetSecret(); restoreSetCaller();
  }
});

// ---------------------------------------------------------------------------
// Admin: reject + list
// ---------------------------------------------------------------------------

test("admin reject stores the status and reason and changes nothing (no MAC unlock)", async (t) => {
  const calls = [];
  const restoreDb = installAdminDbStub(calls, {
    request: macResetRequestRow(),
    rejectRow: { id: REQUEST_ID, status: "rejected", admin_note: "Your router MAC is already unlocked.", reviewed_at: "2026-12-07T00:00:00.000Z" }
  });
  const restoreRuntime = installRuntimeStub();
  const setCalls = [];
  const restoreSetCaller = installProxyStub("setSecretCallerId", async (username, callerId) => { setCalls.push({ username, callerId }); return { username, callerId }; });
  const waCalls = stubWhatsApp(t, [], true);
  try {
    const res = mockRes();
    await customerController.rejectMacResetRequest(adminReq(REQUEST_ID, { reason: "Your router MAC is already unlocked." }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.request.status, "rejected");
    assert.equal(res.payload.request.admin_note, "Your router MAC is already unlocked.");
    const update = calls.find((c) => c.sql.includes("UPDATE mac_reset_requests SET status='rejected'"));
    assert.ok(update);
    assert.deepEqual(update.params, ["Your router MAC is already unlocked.", "admin", REQUEST_ID]);
    assert.equal(setCalls.length, 0);
    assert.equal(calls.some((c) => c.sql.includes("UPDATE customers SET router_mac=NULL")), false);
    const audits = auditInsertsSeen(calls);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, "MAC_RESET_REQUEST_REJECTED");
    assert.equal(audits[0].details.reason, "Your router MAC is already unlocked.");
    assert.equal(waCalls.length, 1);
    assert.equal(waCalls[0].to, "01711111111");
    assert.equal(waCalls[0].event, "mac_reset_request");
    assert.match(waCalls[0].message, /was not approved/);
    assert.match(waCalls[0].message, /Your router MAC is already unlocked\./);
  } finally {
    restoreDb(); restoreRuntime(); restoreSetCaller();
  }
});

test("admin reject requires a reason and refuses a non-pending request", async (t) => {
  const calls = [];
  const restoreDb = installAdminDbStub(calls, { request: macResetRequestRow() });
  const restoreRuntime = installRuntimeStub();
  const waCalls = stubWhatsApp(t, [], true);
  try {
    const noReasonRes = mockRes();
    await customerController.rejectMacResetRequest(adminReq(REQUEST_ID, {}), noReasonRes);
    assert.equal(noReasonRes.statusCode, 400);

    const blankRes = mockRes();
    await customerController.rejectMacResetRequest(adminReq(REQUEST_ID, { reason: "   " }), blankRes);
    assert.equal(blankRes.statusCode, 400);

    const longRes = mockRes();
    await customerController.rejectMacResetRequest(adminReq(REQUEST_ID, { reason: "x".repeat(501) }), longRes);
    assert.equal(longRes.statusCode, 400);

    assert.equal(calls.some((c) => c.sql.includes("UPDATE mac_reset_requests SET status='rejected'")), false);
    assert.equal(waCalls.length, 0);
  } finally {
    restoreDb(); restoreRuntime();
  }
});

test("admin reject on a non-pending MAC reset request returns 409", async (t) => {
  const calls = [];
  const restoreDb = installAdminDbStub(calls, { request: macResetRequestRow({ status: "rejected" }) });
  const restoreRuntime = installRuntimeStub();
  try {
    const res = mockRes();
    await customerController.rejectMacResetRequest(adminReq(REQUEST_ID, { reason: "Too late." }), res);
    assert.equal(res.statusCode, 409);
    assert.equal(res.payload.code, "REQUEST_NOT_PENDING");
  } finally {
    restoreDb(); restoreRuntime();
  }
});

test("admin list filters MAC reset requests by status and customer_id", async (t) => {
  const calls = [];
  const restoreDb = installAdminDbStub(calls, { request: macResetRequestRow() });
  const restoreRuntime = installRuntimeStub();
  try {
    const req = adminReq(0);
    req.query = { status: "pending", customer_id: "29" };
    req.params = {};
    const res = mockRes();
    await customerController.listMacResetRequests(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.requests.length, 1);
    const list = calls.find((c) => c.sql.includes("FROM mac_reset_requests r"));
    assert.ok(list);
    assert.deepEqual(list.params, ["pending", 29, null, 1]);
    assert.match(list.sql, /r\.tenant_id=\$4/);
    assert.match(list.sql, /ORDER BY r\.created_at DESC LIMIT 100/);

    const badRes = mockRes();
    await customerController.listMacResetRequests({ ...req, query: { status: "bogus" } }, badRes);
    assert.equal(badRes.statusCode, 400);
  } finally {
    restoreDb(); restoreRuntime();
  }
});

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

test("dashboard has the Router Changed / Request MAC Unlock action with the OTP flow and the history list", () => {
  const view = fs.readFileSync(path.join(__dirname, "..", "views", "customer-dashboard.ejs"), "utf8");
  assert.match(view, /Router Changed \/ Request MAC Unlock/);
  assert.match(view, /Router MAC lock/);
  assert.match(view, /id="macResetRequestBtn"/);
  assert.match(view, /id="macResetOtpCode"/);
  assert.match(view, /id="macResetOtpVerifyBtn"/);
  assert.match(view, /id="macResetNote"/);
  assert.match(view, /id="macResetSubmitBtn"/);
  assert.match(view, /id="macResetHistoryList"/);
  assert.match(view, /\/api\/customer\/mac-reset\/otp\/send/);
  assert.match(view, /\/api\/customer\/mac-reset\/otp\/verify/);
  assert.match(view, /\/api\/customer\/mac-reset-requests/);
  assert.match(view, /macResetHistoryHtml/);
});

test("admin panel has the MAC Reset Requests view, nav link, route and loader", () => {
  const view = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.match(view, /id="view-mac-reset-requests"/);
  assert.match(view, /id="macResetRequestsBody"/);
  assert.match(view, /id="macResetStatusFilter"/);
  assert.match(view, /href="\/admin\/support\/service-requests"/);
  assert.match(view, /'\/admin\/mac-reset-requests': \{ view: 'mac-reset-requests' \}/);
  assert.match(view, /window\.loadMacResetRequests = async function/);
  assert.match(view, /data-mac-reset-approve=/);
  assert.match(view, /data-mac-reset-reject=/);
  assert.match(view, /Approve &amp; Unlock MAC/);
  assert.match(view, /\/api\/customers\/mac-reset-requests\?status=/);
  assert.match(view, /'mac-reset-requests': 'MAC Reset Requests'/);
});

test("customer 360 page has the MAC Reset Requests section with approve/reject controls", () => {
  const view = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");
  assert.match(view, /id="macResetRequestsBody"/);
  assert.match(view, /id="refreshMacResetRequests"/);
  assert.match(view, /\/api\/customers\/mac-reset-requests\?status=all&customer_id=/);
  assert.match(view, /data-mac-reset-approve=/);
  assert.match(view, /data-mac-reset-reject=/);
  assert.match(view, /loadMacResetRequests/);
});
