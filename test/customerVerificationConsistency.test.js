"use strict";

// Verification badge consistency: Customer 360 and the Customer List both
// read customers.phone_verified_at. Regressions covered here:
//  - verifying inside Edit Info for an UNCHANGED phone/email used to be
//    silently ignored (token never consumed, stamp stayed NULL), so the
//    customer stayed Unverified everywhere;
//  - Verify Customer (complete) used to report success even when the
//    stamp UPDATE hit 0 rows (tenant mismatch);
//  - editing a verified customer's name/address, or the same phone typed
//    as 88017... instead of 017..., must preserve Verified;
//  - list and 360 payloads expose the same verified truth per tenant.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

process.env.OTP_HASH_SECRET = "test-otp-secret";

const controller = require("../controllers/customerController");
const db = require("../db");
const whatsappService = require("../services/whatsappService");
const emailService = require("../services/emailService");
const mikrotikService = require("../services/mikrotikService");

const PHONE = "01712345678";
const PHONE880 = "8801712345678";
const EMAIL = "customer@example.com";
const FIXED_CODE = "123456";

function mockRes() {
  return {
    statusCode: 200, payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

function installFakes(seedCustomers, options = {}) {
  const verifications = [];
  const customers = (seedCustomers || []).map((c) => ({ ...c }));
  let nextVerificationId = 1;
  const packageRow = { id: 1, plan_name: "45 Mbps", profile_name: "45 Mbps", pool_name: "100 Mbps", rate_limit: "", price: 500, duration_months: 1 };
  const popRow = { id: 1, reseller_id: null, status: "active", pppoe_enabled: true, pppoe_ip_pool: "100 Mbps" };

  async function fakeQuery(sql, params = []) {
    const s = String(sql);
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
      const [channel, target, codeHash, expiresAt] = params;
      const row = { id: nextVerificationId++, customer_id: null, channel, target, code_hash: codeHash, verification_token_hash: null, token_expires_at: null, expires_at: expiresAt, attempts: 0, consumed_at: null, created_at: new Date() };
      verifications.push(row);
      return { rows: [{ id: row.id }] };
    }
    if (s.startsWith("UPDATE customer_verifications SET consumed_at=NOW() WHERE id=$1")) {
      const row = verifications.find((v) => v.id === params[0]);
      if (row) row.consumed_at = new Date();
      return { rows: [] };
    }
    if (s.startsWith("SELECT id, code_hash, attempts, expires_at FROM customer_verifications")) {
      const [channel, target] = params;
      const rows = verifications.filter((v) => v.channel === channel && v.target === target && !v.consumed_at).sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 1);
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
      const row = verifications.find((v) => v.verification_token_hash === tokenHash && v.channel === channel && v.target === target && new Date(v.token_expires_at) > new Date());
      if (row) { row.consumed_at = new Date(); row.verification_token_hash = null; row.token_expires_at = null; return { rows: [{ id: row.id }] }; }
      return { rows: [] };
    }
    // Verify Customer stamp. options.stampBlocked simulates the tenant
    // rewriter making the UPDATE hit 0 rows (row on another tenant).
    if (s.startsWith("UPDATE customers SET phone_verified_at=NOW()") || s.startsWith("UPDATE customers SET email_verified_at=NOW()")) {
      if (options.stampBlocked) return { rows: [] };
      const row = customers.find((c) => c.id === params[0]);
      if (!row) return { rows: [] };
      if (s.includes("phone_verified_at=NOW()")) row.phone_verified_at = new Date();
      else row.email_verified_at = new Date();
      return { rows: [{ phone_verified_at: row.phone_verified_at, email_verified_at: row.email_verified_at }] };
    }
    if (s.startsWith("UPDATE customers SET full_name=$1")) {
      const id = params[23];
      const row = customers.find((c) => c.id === id || String(c.id) === String(id));
      if (!row) return { rows: [] };
      row.full_name = params[0];
      row.phone = params[1];
      row.email = params[25];
      row.phone_verified_at = params[32] ?? null;
      row.email_verified_at = params[33] ?? null;
      return { rows: [{ ...row }] };
    }
    if (s.includes("SELECT c.*,")) {
      // Customer List: tenant POP scope filter is $1 (null = all).
      const popIds = params[0];
      const rows = customers
        .filter((c) => popIds === null || (Array.isArray(popIds) && popIds.includes(c.pop_id)))
        .map((c) => ({ ...c, pop_name: null, pop_area_zone: null, vlan_id: null, mikrotik_ip_pool: null, commission_type: null, commission_rate: null, reseller_id: null, reseller_name: null }));
      return { rows };
    }
    if (s.includes("FROM packages WHERE LOWER(plan_name)")) return { rows: [packageRow] };
    if (s.includes("FROM pops WHERE")) return { rows: [popRow] };
    if (s.startsWith("SELECT * FROM customers WHERE")) {
      const key = String(params[0] || "");
      const popIds = params[1];
      return { rows: customers.filter((c) =>
        (String(c.id) === key || String(c.username).toLowerCase() === key.toLowerCase()) &&
        (popIds === null || popIds === undefined || (Array.isArray(popIds) && popIds.includes(c.pop_id)))) };
    }
    if (s.includes("audit")) return { rows: [] };
    return { rows: [] };
  }

  const originalQuery = db.query;
  const originalWithTransaction = db.withTransaction;
  db.query = fakeQuery;
  db.withTransaction = async (fn) => fn({ query: fakeQuery });
  return { verifications, customers, restore() { db.query = originalQuery; db.withTransaction = originalWithTransaction; } };
}

function stubSenders() {
  const origWa = whatsappService.sendMessage;
  const origEmail = emailService.sendEmail;
  whatsappService.sendMessage = async () => ({ success: true, messageId: "test-wa" });
  emailService.sendEmail = async () => ({ success: true });
  return { restore() { whatsappService.sendMessage = origWa; emailService.sendEmail = origEmail; } };
}

function stubRouter() {
  const origTest = mikrotikService.testConnection;
  const origSecret = mikrotikService.getPppoeSecret;
  const origKick = mikrotikService.kickActiveUser;
  mikrotikService.testConnection = async () => false;
  mikrotikService.getPppoeSecret = async () => null;
  mikrotikService.kickActiveUser = async () => ({});
  return { restore() { mikrotikService.testConnection = origTest; mikrotikService.getPppoeSecret = origSecret; mikrotikService.kickActiveUser = origKick; } };
}

async function verifyTarget(channel, target) {
  const origRandomInt = crypto.randomInt;
  crypto.randomInt = () => Number(FIXED_CODE);
  try {
    const sendRes = mockRes();
    await controller.sendVerificationCode({ body: { channel, target } }, sendRes);
    assert.equal(sendRes.statusCode, 200, "send should succeed: " + JSON.stringify(sendRes.payload));
    const checkRes = mockRes();
    await controller.checkVerificationCode({ body: { channel, target, code: FIXED_CODE } }, checkRes);
    assert.equal(checkRes.statusCode, 200, "check should succeed: " + JSON.stringify(checkRes.payload));
    return checkRes.payload.verificationToken;
  } finally { crypto.randomInt = origRandomInt; }
}

function customerRow(overrides = {}) {
  return {
    id: 1, username: "cust1", full_name: "Test User", phone: PHONE, email: EMAIL,
    password: "pass1234", profile: "45 Mbps", package_name: "45 Mbps",
    billing_cycle: "monthly", billing_status: "unpaid", expiration_date: "2027-01-03",
    connection_date: "2026-12-03", billing_expiry_override: false, billing_duration_days: null,
    pop_id: 1, tenant_id: 1, whatsapp_phone: null, telegram_link: null, facebook_link: null,
    alternative_phone: null, onu_mac: null, onu_serial: null, fiber_drop_core: null,
    distribution_box: null, remote_address: null, disabled: false, status: "active",
    wallet_balance: 0, monthly_bill: 500,
    phone_verified_at: null, email_verified_at: null,
    ...overrides
  };
}

function updateBody(overrides) {
  return {
    username: "cust1", fullName: "Test User", phone: PHONE, email: EMAIL, password: "pass1234",
    profile: "45 Mbps", package: "45 Mbps", connectionDate: "2026-12-03",
    activationDate: "2026-12-03", expirationDate: "2027-01-03",
    ...(overrides || {})
  };
}

function adminReq(body, params) {
  return { tenantId: 1, body: body || {}, params: params || {}, query: {}, auth: { role: "super_admin" }, tenantScope: { global: true } };
}

async function listVerified(req) {
  const res = mockRes();
  const tenantContext = require("../services/tenantContext");
  await tenantContext.run(1, () => controller.listCustomers(req || adminReq({}, {}), res));
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  return res.payload.users;
}

async function profile360(id, tenantScope) {
  const res = mockRes();
  const tenantContext = require("../services/tenantContext");
  await tenantContext.run(1, () => controller.getCustomerProfileById({ params: { id }, tenantScope: tenantScope || { global: true } }, res));
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  return res.payload.customer;
}

test("Verify Customer stamps the customer and both 360 and list show Verified", async () => {
  const fakes = installFakes([customerRow()]);
  const senders = stubSenders();
  try {
    const token = await verifyTarget("whatsapp", PHONE);
    const res = mockRes();
    await controller.completeCustomerVerification(adminReq({ channel: "whatsapp", token }, { id: "cust1" }), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.ok(res.payload.phone_verified_at, "stamp must be returned");
    assert.ok(fakes.customers[0].phone_verified_at instanceof Date);

    const c360 = await profile360("cust1");
    assert.equal(c360.verified, true);
    assert.ok(c360.phone_verified_at);
    const users = await listVerified();
    assert.equal(users.length, 1);
    assert.equal(users[0].verified, true);
    assert.ok(users[0].phone_verified_at);
  } finally { fakes.restore(); senders.restore(); }
});

test("Verify Customer never reports success when the stamp does not land", async () => {
  const fakes = installFakes([customerRow()], { stampBlocked: true });
  const senders = stubSenders();
  try {
    const token = await verifyTarget("whatsapp", PHONE);
    const res = mockRes();
    await controller.completeCustomerVerification(adminReq({ channel: "whatsapp", token }, { id: "cust1" }), res);
    assert.equal(res.statusCode, 409);
    assert.equal(res.payload.code, "VERIFICATION_NOT_SAVED");
    assert.equal(fakes.customers[0].phone_verified_at, null);
  } finally { fakes.restore(); senders.restore(); }
});

test("verifying inside Edit Info for the unchanged phone stamps Verified", async () => {
  const fakes = installFakes([customerRow()]);
  const senders = stubSenders();
  const router = stubRouter();
  try {
    const phoneToken = await verifyTarget("whatsapp", PHONE);
    const res = mockRes();
    await controller.updateCustomer(adminReq(updateBody({ phoneVerificationToken: phoneToken }), { id: "cust1" }), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.ok(fakes.customers[0].phone_verified_at instanceof Date, "edit-flow verification must stamp");

    const c360 = await profile360("cust1");
    assert.equal(c360.verified, true);
    const users = await listVerified();
    assert.equal(users[0].verified, true);
  } finally { fakes.restore(); senders.restore(); router.restore(); }
});

test("verifying inside Edit Info for the unchanged email stamps email_verified_at", async () => {
  const fakes = installFakes([customerRow()]);
  const senders = stubSenders();
  const router = stubRouter();
  try {
    const emailToken = await verifyTarget("email", EMAIL);
    const res = mockRes();
    await controller.updateCustomer(adminReq(updateBody({ emailVerificationToken: emailToken }), { id: "cust1" }), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.ok(fakes.customers[0].email_verified_at instanceof Date);
  } finally { fakes.restore(); senders.restore(); router.restore(); }
});

test("an invalid token for an unchanged phone is rejected, not silently ignored", async () => {
  const fakes = installFakes([customerRow()]);
  const router = stubRouter();
  try {
    const res = mockRes();
    await controller.updateCustomer(adminReq(updateBody({ phoneVerificationToken: "deadbeef".repeat(8) }), { id: "cust1" }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.payload.code, "VERIFICATION_TOKEN_INVALID");
    assert.equal(fakes.customers[0].phone_verified_at, null);
  } finally { fakes.restore(); router.restore(); }
});

test("editing name/address of a verified customer preserves Verified", async () => {
  const stamp = new Date("2026-12-01T10:00:00Z");
  const fakes = installFakes([customerRow({ phone_verified_at: stamp, email_verified_at: stamp })]);
  const router = stubRouter();
  try {
    const res = mockRes();
    await controller.updateCustomer(adminReq(updateBody({ fullName: "Renamed User", installationAddress: "New address" }), { id: "cust1" }), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(fakes.customers[0].full_name, "Renamed User");
    assert.equal(new Date(fakes.customers[0].phone_verified_at).getTime(), stamp.getTime());
    const users = await listVerified();
    assert.equal(users[0].verified, true);
  } finally { fakes.restore(); router.restore(); }
});

test("same phone typed as 88017... instead of 017... preserves Verified without a token", async () => {
  const stamp = new Date("2026-12-01T10:00:00Z");
  const fakes = installFakes([customerRow({ phone_verified_at: stamp })]);
  const router = stubRouter();
  try {
    const res = mockRes();
    await controller.updateCustomer(adminReq(updateBody({ phone: PHONE880 }), { id: "cust1" }), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(new Date(fakes.customers[0].phone_verified_at).getTime(), stamp.getTime());
    const c360 = await profile360("cust1");
    assert.equal(c360.verified, true);
  } finally { fakes.restore(); router.restore(); }
});

test("verified truth is consistent across tenants (tenant_id >= 1)", async () => {
  const stamp = new Date("2026-12-01T10:00:00Z");
  const fakes = installFakes([
    customerRow({ id: 1, username: "rootcust", pop_id: 1, tenant_id: 1, phone_verified_at: stamp }),
    customerRow({ id: 2, username: "tenantcust", phone: "01812345678", pop_id: 2, tenant_id: 2, phone_verified_at: stamp }),
    customerRow({ id: 3, username: "tenantlegacy", phone: "01912345678", pop_id: 2, tenant_id: 2 })
  ]);
  try {
    // Tenant 2 scope: only its POP customers, verified flag from the stamp.
    const tenantReq = { body: {}, params: {}, query: {}, auth: { role: "tenant_admin" }, tenantScope: { global: false, popIds: [2] } };
    const users = await listVerified(tenantReq);
    assert.deepEqual(users.map((u) => [u.username, u.verified]), [["tenantcust", true], ["tenantlegacy", false]]);
    const c360 = await profile360("tenantcust", { global: false, popIds: [2] });
    assert.equal(c360.verified, true);
    const legacy = await profile360("tenantlegacy", { global: false, popIds: [2] });
    assert.equal(legacy.verified, false);
    assert.equal(legacy.phone_verified_at, null);
  } finally { fakes.restore(); }
});
