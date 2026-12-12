"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

process.env.OTP_HASH_SECRET = "test-otp-secret-for-customer-verification";

const controller = require("../controllers/customerController");
const db = require("../db");
const whatsappService = require("../services/whatsappService");
const emailService = require("../services/emailService");
const mikrotikService = require("../services/mikrotikService");

const PHONE = "01712345678";
const PHONE880 = "8801712345678";
const PHONE2 = "01812345678";
const PHONE2_880 = "8801812345678";
const EMAIL = "customer@example.com";
const FIXED_CODE = "123456";

function mockRes() {
  return {
    statusCode: 200, payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

function installFakes(seedCustomers) {
  const verifications = [];
  const customers = (seedCustomers || []).map((c) => ({ ...c }));
  let nextVerificationId = 1;
  let nextCustomerId = 100;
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
    if (s.startsWith("UPDATE customers SET full_name=$1")) {
      const id = params[23];
      const row = customers.find((c) => c.id === id || String(c.id) === String(id));
      if (!row) return { rows: [] };
      row.phone = params[1];
      row.email = params[25];
      row.phone_verified_at = params[32] ?? null;
      row.email_verified_at = params[33] ?? null;
      return { rows: [{ ...row }] };
    }
    if (s.includes("FROM packages WHERE LOWER(plan_name)")) return { rows: [packageRow] };
    if (s.includes("FROM pops WHERE")) return { rows: [popRow] };
    if (s.startsWith("SELECT id, username, phone FROM customers")) {
      const [username, phone] = params;
      return { rows: customers.filter((c) => String(c.username).toLowerCase() === String(username).toLowerCase() || c.phone === phone) };
    }
    if (s.startsWith("SELECT * FROM customers WHERE")) {
      const key = String(params[0] || "");
      return { rows: customers.filter((c) => String(c.id) === key || String(c.username).toLowerCase() === key.toLowerCase()) };
    }
    if (s.startsWith("INSERT INTO customers")) {
      const row = { id: nextCustomerId++, full_name: params[0], phone: params[1], username: params[3], email: params[25], phone_verified_at: params[30] ?? null, email_verified_at: params[31] ?? null };
      customers.push(row);
      return { rows: [{ id: row.id, username: row.username }] };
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
  const sent = { whatsapp: [], email: [] };
  const origWa = whatsappService.sendMessage;
  const origEmail = emailService.sendEmail;
  whatsappService.sendMessage = async (args) => { sent.whatsapp.push(args); return { success: true, messageId: "test-wa" }; };
  emailService.sendEmail = async (args) => { sent.email.push(args); return { success: true }; };
  return { sent, restore() { whatsappService.sendMessage = origWa; emailService.sendEmail = origEmail; } };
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

function createBody(overrides) {
  return {
    fullName: "Test User", phone: PHONE, connectionDate: "2026-12-03", activationDate: "2026-12-03",
    expirationDate: "2027-01-03", username: "testuser1", password: "pass1234",
    profile: "45 Mbps", package: "45 Mbps", email: EMAIL,
    ...(overrides || {})
  };
}

function createReq(body) {
  return { body, auth: { role: "super_admin" }, tenantScope: { global: true } };
}

function legacyCustomerRow() {
  return {
    id: 1, username: "cust1", full_name: "Test User", phone: PHONE, email: EMAIL,
    password: "pass1234", profile: "45 Mbps", package_name: "45 Mbps", status: "active",
    billing_cycle: "monthly", billing_status: "unpaid", expiration_date: "2027-01-03",
    connection_date: "2026-12-03", billing_expiry_override: false, billing_duration_days: null,
    pop_id: null, whatsapp_phone: null, telegram_link: null, facebook_link: null,
    alternative_phone: null, onu_mac: null, onu_serial: null, fiber_drop_core: null,
    distribution_box: null, remote_address: null, disabled: false,
    phone_verified_at: null, email_verified_at: null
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

function updateReq(body) {
  return { body, params: { id: "cust1" }, auth: { role: "super_admin" }, tenantScope: { global: true } };
}

// ---- send / check ----

test("send WhatsApp code stores only a hash and never returns the code", async () => {
  const fakes = installFakes();
  const senders = stubSenders();
  const origRandomInt = crypto.randomInt;
  crypto.randomInt = () => Number(FIXED_CODE);
  try {
    const res = mockRes();
    await controller.sendVerificationCode({ body: { channel: "whatsapp", target: PHONE } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.success, true);
    assert.equal(JSON.stringify(res.payload).includes(FIXED_CODE), false, "response must not contain the code");
    assert.equal(senders.sent.whatsapp.length, 1);
    assert.equal(senders.sent.whatsapp[0].to, PHONE880);
    assert.match(senders.sent.whatsapp[0].message, /^FAZ NETWORK verification code: \d{6}\. It expires in 10 minutes\.$/);
    assert.equal(senders.sent.whatsapp[0].sensitive, true, "OTP must be marked sensitive so it is never logged");
    assert.equal(fakes.verifications.length, 1);
    const row = fakes.verifications[0];
    assert.equal(row.channel, "whatsapp");
    assert.equal(row.target, PHONE880);
    assert.notEqual(row.code_hash, FIXED_CODE);
    const expected = crypto.createHmac("sha256", process.env.OTP_HASH_SECRET).update("whatsapp:" + PHONE880 + ":" + FIXED_CODE).digest("hex");
    assert.equal(row.code_hash, expected);
  } finally { crypto.randomInt = origRandomInt; fakes.restore(); senders.restore(); }
});

test("send email code uses the panel email sender with the FAZ NETWORK subject", async () => {
  const fakes = installFakes();
  const senders = stubSenders();
  try {
    const res = mockRes();
    await controller.sendVerificationCode({ body: { channel: "email", target: "Customer@Example.com" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(senders.sent.email.length, 1);
    assert.equal(senders.sent.email[0].to, EMAIL);
    assert.equal(senders.sent.email[0].subject, "FAZ NETWORK verification code");
    assert.match(senders.sent.email[0].text, /^FAZ NETWORK verification code: \d{6}\. It expires in 10 minutes\.$/);
    assert.equal(senders.sent.email[0].sensitive, true);
    assert.equal(fakes.verifications[0].target, EMAIL);
  } finally { fakes.restore(); senders.restore(); }
});

test("send rejects an invalid phone and an invalid email", async () => {
  const fakes = installFakes();
  const senders = stubSenders();
  try {
    const badPhone = mockRes();
    await controller.sendVerificationCode({ body: { channel: "whatsapp", target: "123" } }, badPhone);
    assert.equal(badPhone.statusCode, 400);
    const badEmail = mockRes();
    await controller.sendVerificationCode({ body: { channel: "email", target: "not-an-email" } }, badEmail);
    assert.equal(badEmail.statusCode, 400);
    assert.equal(fakes.verifications.length, 0);
  } finally { fakes.restore(); senders.restore(); }
});

test("send returns 503 with a clear error when WhatsApp is disconnected", async () => {
  const fakes = installFakes();
  const origWa = whatsappService.sendMessage;
  whatsappService.sendMessage = async () => { throw new Error("WhatsApp is not linked. Connect WhatsApp first."); };
  try {
    const res = mockRes();
    await controller.sendVerificationCode({ body: { channel: "whatsapp", target: PHONE } }, res);
    assert.equal(res.statusCode, 503);
    assert.match(res.payload.message, /WhatsApp is not linked/);
    assert.equal(fakes.verifications[0].consumed_at !== null, true, "undelivered code must be invalidated");
  } finally { whatsappService.sendMessage = origWa; fakes.restore(); }
});

test("send returns 503 with a clear error when email is not configured", async () => {
  const fakes = installFakes();
  const origEmail = emailService.sendEmail;
  emailService.sendEmail = async () => ({ success: false, error: "SMTP is not configured." });
  try {
    const res = mockRes();
    await controller.sendVerificationCode({ body: { channel: "email", target: EMAIL } }, res);
    assert.equal(res.statusCode, 503);
    assert.match(res.payload.message, /SMTP is not configured/);
  } finally { emailService.sendEmail = origEmail; fakes.restore(); }
});

test("resend within 60 seconds is rejected with a cooldown", async () => {
  const fakes = installFakes();
  const senders = stubSenders();
  try {
    const first = mockRes();
    await controller.sendVerificationCode({ body: { channel: "whatsapp", target: PHONE } }, first);
    assert.equal(first.statusCode, 200);
    const second = mockRes();
    await controller.sendVerificationCode({ body: { channel: "whatsapp", target: PHONE } }, second);
    assert.equal(second.statusCode, 429);
    assert.ok(Number(second.payload.retryAfterSeconds) > 0);
  } finally { fakes.restore(); senders.restore(); }
});

test("more than 3 sends in an hour is rejected", async () => {
  const fakes = installFakes();
  const senders = stubSenders();
  try {
    for (let i = 0; i < 3; i++) {
      const res = mockRes();
      await controller.sendVerificationCode({ body: { channel: "whatsapp", target: PHONE } }, res);
      assert.equal(res.statusCode, 200, "send " + (i + 1) + " should succeed");
      fakes.verifications[fakes.verifications.length - 1].created_at = new Date(Date.now() - 61 * 1000);
    }
    const fourth = mockRes();
    await controller.sendVerificationCode({ body: { channel: "whatsapp", target: PHONE } }, fourth);
    assert.equal(fourth.statusCode, 429);
  } finally { fakes.restore(); senders.restore(); }
});

test("check succeeds and issues a single-use token whose hash only is stored", async () => {
  const fakes = installFakes();
  const senders = stubSenders();
  try {
    const token = await verifyTarget("whatsapp", PHONE);
    assert.match(token, /^[0-9a-f]{64}$/);
    const row = fakes.verifications[0];
    assert.equal(row.verification_token_hash, crypto.createHash("sha256").update(token).digest("hex"));
    assert.equal(String(JSON.stringify(fakes.verifications)).includes(token), false, "plain token must never be stored");
  } finally { fakes.restore(); senders.restore(); }
});

test("wrong code fails and counts attempts; 5 wrong attempts lock the code", async () => {
  const fakes = installFakes();
  const senders = stubSenders();
  const origRandomInt = crypto.randomInt;
  crypto.randomInt = () => Number(FIXED_CODE);
  try {
    const sendRes = mockRes();
    await controller.sendVerificationCode({ body: { channel: "whatsapp", target: PHONE } }, sendRes);
    assert.equal(sendRes.statusCode, 200);
    for (let i = 0; i < 5; i++) {
      const res = mockRes();
      await controller.checkVerificationCode({ body: { channel: "whatsapp", target: PHONE, code: "000000" } }, res);
      assert.equal(res.statusCode, 400);
    }
    assert.equal(fakes.verifications[0].attempts, 5);
    const locked = mockRes();
    await controller.checkVerificationCode({ body: { channel: "whatsapp", target: PHONE, code: FIXED_CODE } }, locked);
    assert.equal(locked.statusCode, 400);
  } finally { crypto.randomInt = origRandomInt; fakes.restore(); senders.restore(); }
});

test("expired code fails", async () => {
  const fakes = installFakes();
  const senders = stubSenders();
  const origRandomInt = crypto.randomInt;
  crypto.randomInt = () => Number(FIXED_CODE);
  try {
    const sendRes = mockRes();
    await controller.sendVerificationCode({ body: { channel: "whatsapp", target: PHONE } }, sendRes);
    assert.equal(sendRes.statusCode, 200);
    fakes.verifications[0].expires_at = new Date(Date.now() - 1000);
    const res = mockRes();
    await controller.checkVerificationCode({ body: { channel: "whatsapp", target: PHONE, code: FIXED_CODE } }, res);
    assert.equal(res.statusCode, 400);
  } finally { crypto.randomInt = origRandomInt; fakes.restore(); senders.restore(); }
});

// ---- mandatory create rule ----

test("create without any token is rejected with 400", async () => {
  const fakes = installFakes();
  const router = stubRouter();
  try {
    const res = mockRes();
    await controller.createCustomer(createReq(createBody()), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.payload.code, "VERIFICATION_REQUIRED");
    assert.match(res.payload.message, /Verify the phone number first/);
    assert.equal(fakes.customers.length, 0);
  } finally { fakes.restore(); router.restore(); }
});

test("create with a valid phone token but an email without a token is rejected", async () => {
  const fakes = installFakes();
  const senders = stubSenders();
  const router = stubRouter();
  try {
    const phoneToken = await verifyTarget("whatsapp", PHONE);
    const res = mockRes();
    await controller.createCustomer(createReq(createBody({ phoneVerificationToken: phoneToken })), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.payload.code, "VERIFICATION_REQUIRED");
    assert.match(res.payload.message, /Verify the email address first/);
    assert.equal(fakes.customers.length, 0);
  } finally { fakes.restore(); senders.restore(); router.restore(); }
});

test("create with both tokens marks phone_verified_at and email_verified_at", async () => {
  const fakes = installFakes();
  const senders = stubSenders();
  const router = stubRouter();
  try {
    const phoneToken = await verifyTarget("whatsapp", PHONE);
    const emailToken = await verifyTarget("email", EMAIL);
    const res = mockRes();
    await controller.createCustomer(createReq(createBody({ phoneVerificationToken: phoneToken, emailVerificationToken: emailToken })), res);
    assert.equal(res.statusCode, 201, JSON.stringify(res.payload));
    assert.equal(res.payload.success, true);
    assert.equal(fakes.customers.length, 1);
    assert.ok(fakes.customers[0].phone_verified_at instanceof Date);
    assert.ok(fakes.customers[0].email_verified_at instanceof Date);
  } finally { fakes.restore(); senders.restore(); router.restore(); }
});

test("create with a token for a different number is rejected", async () => {
  const fakes = installFakes();
  const senders = stubSenders();
  const router = stubRouter();
  try {
    const phoneToken = await verifyTarget("whatsapp", PHONE);
    const res = mockRes();
    await controller.createCustomer(createReq(createBody({ phone: PHONE2, phoneVerificationToken: phoneToken })), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.payload.code, "VERIFICATION_REQUIRED");
    assert.equal(fakes.customers.length, 0);
  } finally { fakes.restore(); senders.restore(); router.restore(); }
});

test("a verification token cannot be reused", async () => {
  const fakes = installFakes();
  const senders = stubSenders();
  const router = stubRouter();
  try {
    const phoneToken = await verifyTarget("whatsapp", PHONE);
    const emailToken = await verifyTarget("email", EMAIL);
    const first = mockRes();
    await controller.createCustomer(createReq(createBody({ phoneVerificationToken: phoneToken, emailVerificationToken: emailToken })), first);
    assert.equal(first.statusCode, 201, JSON.stringify(first.payload));
    // Remove the created row so the duplicate check does not mask the token check.
    fakes.customers.length = 0;
    // Backdate the earlier sends so the 60s resend cooldown does not block a fresh code.
    fakes.verifications.forEach((v) => { v.created_at = new Date(Date.now() - 61 * 1000); });
    const phoneToken2 = await verifyTarget("whatsapp", PHONE);
    const second = mockRes();
    await controller.createCustomer(createReq(createBody({ phoneVerificationToken: phoneToken, emailVerificationToken: emailToken })), second);
    assert.equal(second.statusCode, 400);
    assert.equal(second.payload.code, "VERIFICATION_REQUIRED");
    // A fresh token works again.
    fakes.verifications.forEach((v) => { v.created_at = new Date(Date.now() - 61 * 1000); });
    const emailToken2 = await verifyTarget("email", EMAIL);
    const third = mockRes();
    await controller.createCustomer(createReq(createBody({ phoneVerificationToken: phoneToken2, emailVerificationToken: emailToken2 })), third);
    assert.equal(third.statusCode, 201, JSON.stringify(third.payload));
  } finally { fakes.restore(); senders.restore(); router.restore(); }
});

test("create without an email needs no email token", async () => {
  const fakes = installFakes();
  const senders = stubSenders();
  const router = stubRouter();
  try {
    const phoneToken = await verifyTarget("whatsapp", PHONE);
    const res = mockRes();
    await controller.createCustomer(createReq(createBody({ email: "", phoneVerificationToken: phoneToken })), res);
    assert.equal(res.statusCode, 201, JSON.stringify(res.payload));
    assert.ok(fakes.customers[0].phone_verified_at instanceof Date);
    assert.equal(fakes.customers[0].email_verified_at, null);
  } finally { fakes.restore(); senders.restore(); router.restore(); }
});

// ---- update rule ----

test("update with unchanged phone/email and no token succeeds and keeps the legacy NULL stamps", async () => {
  const fakes = installFakes([legacyCustomerRow()]);
  const router = stubRouter();
  try {
    const res = mockRes();
    await controller.updateCustomer(updateReq(updateBody()), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(res.payload.success, true);
    assert.equal(fakes.customers[0].phone_verified_at, null);
    assert.equal(fakes.customers[0].email_verified_at, null);
  } finally { fakes.restore(); router.restore(); }
});

test("update with a changed phone and no token is rejected", async () => {
  const fakes = installFakes([legacyCustomerRow()]);
  const router = stubRouter();
  try {
    const res = mockRes();
    await controller.updateCustomer(updateReq(updateBody({ phone: PHONE2 })), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.payload.code, "VERIFICATION_REQUIRED");
    assert.match(res.payload.message, /Verify the phone number first/);
  } finally { fakes.restore(); router.restore(); }
});

test("update with a changed phone and a valid token updates phone_verified_at", async () => {
  const fakes = installFakes([legacyCustomerRow()]);
  const senders = stubSenders();
  const router = stubRouter();
  try {
    const phoneToken = await verifyTarget("whatsapp", PHONE2);
    const res = mockRes();
    await controller.updateCustomer(updateReq(updateBody({ phone: PHONE2, phoneVerificationToken: phoneToken })), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.ok(fakes.customers[0].phone_verified_at instanceof Date);
    assert.equal(fakes.customers[0].phone, PHONE2);
  } finally { fakes.restore(); senders.restore(); router.restore(); }
});

test("update with a changed email and no token is rejected", async () => {
  const fakes = installFakes([legacyCustomerRow()]);
  const router = stubRouter();
  try {
    const res = mockRes();
    await controller.updateCustomer(updateReq(updateBody({ email: "new@example.com" })), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.payload.code, "VERIFICATION_REQUIRED");
    assert.match(res.payload.message, /Verify the email address first/);
  } finally { fakes.restore(); router.restore(); }
});

// ---- wiring / UI strings ----

test("migration and schema carry the verification table and verified_at columns", () => {
  const migration = fs.readFileSync(path.join(__dirname, "..", "migrations", "20261203_customer_verifications.sql"), "utf8");
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.customer_verifications/);
  assert.match(migration, /code_hash TEXT NOT NULL/);
  assert.match(migration, /phone_verified_at TIMESTAMPTZ/);
  assert.match(migration, /email_verified_at TIMESTAMPTZ/);
  const schema = fs.readFileSync(path.join(__dirname, "..", "db", "schema.sql"), "utf8");
  assert.match(schema, /phone_verified_at TIMESTAMPTZ NULL/);
  assert.match(schema, /email_verified_at TIMESTAMPTZ NULL/);
});

test("verify routes are registered for admins and resellers", () => {
  const customerRoutes = fs.readFileSync(path.join(__dirname, "..", "routes", "customerRoutes.js"), "utf8");
  assert.match(customerRoutes, /router\.post\('\/verify\/send',requireAdminOnly,controller\.sendVerificationCode\)/);
  assert.match(customerRoutes, /router\.post\('\/verify\/check',requireAdminOnly,controller\.checkVerificationCode\)/);
  const resellerRoutes = fs.readFileSync(path.join(__dirname, "..", "routes", "resellerPortalRoutes.js"), "utf8");
  assert.match(resellerRoutes, /router\.post\('\/customers\/verify\/send', customerController\.sendVerificationCode\)/);
  assert.match(resellerRoutes, /router\.post\('\/customers\/verify\/check', customerController\.checkVerificationCode\)/);
});

test("admin form has Verify buttons, code boxes, badges and the mandatory submit block", () => {
  const admin = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  for (const id of ["phoneVerifyBtn", "phoneVerifyBox", "phoneVerifyCode", "phoneVerifyConfirmBtn", "phoneVerifyResendBtn", "phoneVerifiedBadge", "emailVerifyBtn", "emailVerifyBox", "emailVerifyCode", "emailVerifyConfirmBtn", "emailVerifyResendBtn", "emailVerifiedBadge", "cpPhoneVerifyBtn", "cpPhoneVerifiedBadge", "cpEmailVerifyBtn", "cpEmailVerifiedBadge"]) {
    assert.ok(admin.includes('id="' + id + '"'), "admin.ejs must contain " + id);
  }
  assert.match(admin, /Verify the phone number first/);
  assert.match(admin, /Verify the email address first/);
  assert.match(admin, /phoneVerificationToken/);
  assert.match(admin, /emailVerificationToken/);
});

test("reseller form and profile page have the same Verify UI", () => {
  const resellerEjs = fs.readFileSync(path.join(__dirname, "..", "views", "reseller-customers.ejs"), "utf8");
  assert.ok(resellerEjs.includes('id="resellerPhoneVerifyBtn"'));
  assert.ok(resellerEjs.includes('id="resellerPhoneVerifyBox"'));
  assert.ok(resellerEjs.includes('id="resellerPhoneVerifiedBadge"'));
  const resellerJs = fs.readFileSync(path.join(__dirname, "..", "public", "js", "reseller-customers.js"), "utf8");
  assert.match(resellerJs, /Verify the phone number first/);
  assert.match(resellerJs, /customers\/verify\/send/);
  assert.match(resellerJs, /phoneVerificationToken/);
  const profile = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");
  for (const id of ["profilePhoneVerifyBtn", "profilePhoneVerifyBox", "profilePhoneVerifiedBadge", "profileEmailVerifyBtn", "profileEmailVerifyBox", "profileEmailVerifiedBadge", "phoneVerifiedBadge", "emailVerifiedBadge"]) {
    assert.ok(profile.includes('id="' + id + '"'), "customer-profile.ejs must contain " + id);
  }
  assert.match(profile, /Verify the phone number first/);
  assert.match(profile, /Verify the email address first/);
});

test("WhatsApp sender supports the sensitive flag so OTP codes are never logged", () => {
  const service = fs.readFileSync(path.join(__dirname, "..", "services", "whatsappService.js"), "utf8");
  assert.match(service, /sensitive = false/);
  assert.match(service, /sensitive \? "\[sensitive message payload omitted\]"/);
});
