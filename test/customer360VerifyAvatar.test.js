"use strict";
/* Customer 360 items 1-3: one-time Verify Customer (verify/complete endpoint +
   profile() parity fields + one-time hero visibility), clickable avatar upload,
   and Contact section removal (Email + WhatsApp inside Personal & Compliance). */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

process.env.OTP_HASH_SECRET = "test-otp-secret-for-customer-360";

const controller = require("../controllers/customerController");
const db = require("../db");
const whatsappService = require("../services/whatsappService");
const emailService = require("../services/emailService");

const PHONE = "01712345678";
const PHONE880 = "8801712345678";
const PHONE2 = "01812345678";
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
      const row = { id: nextVerificationId++, channel, target, code_hash: codeHash, verification_token_hash: null, token_expires_at: null, expires_at: expiresAt, attempts: 0, consumed_at: null, created_at: new Date() };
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
    if (s.startsWith("SELECT * FROM customers WHERE (id::text=$1")) {
      const key = String(params[0] || "");
      return { rows: customers.filter((c) => String(c.id) === key || String(c.username).toLowerCase() === key.toLowerCase()) };
    }
    if (s.startsWith("UPDATE customers SET phone_verified_at=NOW()")) {
      const row = customers.find((c) => c.id === params[0]);
      if (!row) return { rows: [] };
      row.phone_verified_at = new Date();
      return { rows: [{ phone_verified_at: row.phone_verified_at, email_verified_at: row.email_verified_at || null }] };
    }
    if (s.startsWith("UPDATE customers SET email_verified_at=NOW()")) {
      const row = customers.find((c) => c.id === params[0]);
      if (!row) return { rows: [] };
      row.email_verified_at = new Date();
      return { rows: [{ phone_verified_at: row.phone_verified_at || null, email_verified_at: row.email_verified_at }] };
    }
    if (s.startsWith("SELECT * FROM customers WHERE LOWER(BTRIM(username))")) {
      const key = String(params[0] || "");
      return { rows: customers.filter((c) => String(c.username).toLowerCase() === key.toLowerCase()) };
    }
    if (s.startsWith("SELECT * FROM pppoe_users WHERE LOWER(BTRIM(username))")) return { rows: [] };
    if (s.includes("FROM pops p LEFT JOIN resellers")) return { rows: [] };
    if (s.startsWith("SELECT id,plan_name,profile_name,price")) return { rows: [] };
    if (s.startsWith("SELECT trx_id,amount,channel AS gateway")) return { rows: [] };
    return { rows: [] };
  }

  const originalQuery = db.query;
  db.query = fakeQuery;
  return { verifications, customers, restore() { db.query = originalQuery; } };
}

function stubSenders() {
  const sent = { whatsapp: [], email: [] };
  const origWa = whatsappService.sendMessage;
  const origEmail = emailService.sendEmail;
  whatsappService.sendMessage = async (args) => { sent.whatsapp.push(args); return { success: true, messageId: "test-wa" }; };
  emailService.sendEmail = async (args) => { sent.email.push(args); return { success: true }; };
  return { sent, restore() { whatsappService.sendMessage = origWa; emailService.sendEmail = origEmail; } };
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

function seedCustomer(overrides) {
  return {
    id: 1, username: "cust1", full_name: "Test User", phone: PHONE, email: EMAIL,
    whatsapp_phone: PHONE2, password: "pass1234", profile: "45 Mbps", package_name: "45 Mbps",
    status: "active", billing_cycle: "monthly", billing_status: "unpaid",
    expiration_date: "2027-01-03", connection_date: "2026-12-03",
    billing_expiry_override: false, billing_duration_days: null, pop_id: null,
    phone_verified_at: null, email_verified_at: null,
    ...(overrides || {})
  };
}

function completeReq(id, body) {
  return { params: { id: String(id) }, body, tenantScope: { global: true } };
}

// ---- verify/complete endpoint ----

test("verify/complete stamps phone_verified_at for a valid WhatsApp token", async () => {
  const fakes = installFakes([seedCustomer()]);
  const senders = stubSenders();
  try {
    const token = await verifyTarget("whatsapp", PHONE);
    const res = mockRes();
    await controller.completeCustomerVerification(completeReq(1, { channel: "whatsapp", token }), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(res.payload.success, true);
    assert.ok(fakes.customers[0].phone_verified_at instanceof Date);
    assert.equal(fakes.customers[0].email_verified_at, null);
    assert.ok(res.payload.phone_verified_at);
  } finally { fakes.restore(); senders.restore(); }
});

test("verify/complete stamps email_verified_at for a valid email token", async () => {
  const fakes = installFakes([seedCustomer()]);
  const senders = stubSenders();
  try {
    const token = await verifyTarget("email", EMAIL);
    const res = mockRes();
    await controller.completeCustomerVerification(completeReq("cust1", { channel: "email", token }), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.ok(fakes.customers[0].email_verified_at instanceof Date);
    assert.equal(fakes.customers[0].phone_verified_at, null);
  } finally { fakes.restore(); senders.restore(); }
});

test("verify/complete rejects a token issued for a different target", async () => {
  const fakes = installFakes([seedCustomer({ phone: PHONE2 })]);
  const senders = stubSenders();
  try {
    const token = await verifyTarget("whatsapp", PHONE);
    const res = mockRes();
    await controller.completeCustomerVerification(completeReq(1, { channel: "whatsapp", token }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.payload.code, "VERIFICATION_TOKEN_INVALID");
    assert.equal(fakes.customers[0].phone_verified_at, null);
  } finally { fakes.restore(); senders.restore(); }
});

test("verify/complete rejects a reused token (single-use)", async () => {
  const fakes = installFakes([seedCustomer()]);
  const senders = stubSenders();
  try {
    const token = await verifyTarget("whatsapp", PHONE);
    const first = mockRes();
    await controller.completeCustomerVerification(completeReq(1, { channel: "whatsapp", token }), first);
    assert.equal(first.statusCode, 200, JSON.stringify(first.payload));
    const second = mockRes();
    await controller.completeCustomerVerification(completeReq(1, { channel: "whatsapp", token }), second);
    assert.equal(second.statusCode, 400);
    assert.equal(second.payload.code, "VERIFICATION_TOKEN_INVALID");
  } finally { fakes.restore(); senders.restore(); }
});

test("verify/complete rejects an expired token", async () => {
  const fakes = installFakes([seedCustomer()]);
  const senders = stubSenders();
  try {
    const token = await verifyTarget("whatsapp", PHONE);
    fakes.verifications[0].token_expires_at = new Date(Date.now() - 1000);
    const res = mockRes();
    await controller.completeCustomerVerification(completeReq(1, { channel: "whatsapp", token }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.payload.code, "VERIFICATION_TOKEN_INVALID");
    assert.equal(fakes.customers[0].phone_verified_at, null);
  } finally { fakes.restore(); senders.restore(); }
});

test("verify/complete returns 404 for a non-existent customer", async () => {
  const fakes = installFakes([seedCustomer()]);
  const senders = stubSenders();
  try {
    const token = await verifyTarget("whatsapp", PHONE);
    const res = mockRes();
    await controller.completeCustomerVerification(completeReq(999, { channel: "whatsapp", token }), res);
    assert.equal(res.statusCode, 404);
    assert.match(res.payload.message, /Customer not found/);
  } finally { fakes.restore(); senders.restore(); }
});

test("verify/complete rejects an invalid channel and a missing token", async () => {
  const fakes = installFakes([seedCustomer()]);
  try {
    const badChannel = mockRes();
    await controller.completeCustomerVerification(completeReq(1, { channel: "sms", token: "abc" }), badChannel);
    assert.equal(badChannel.statusCode, 400);
    const noToken = mockRes();
    await controller.completeCustomerVerification(completeReq(1, { channel: "whatsapp", token: "" }), noToken);
    assert.equal(noToken.statusCode, 400);
  } finally { fakes.restore(); }
});

// ---- profile() parity fields ----

test("profile() returns email, whatsapp_phone, phone_verified_at and email_verified_at", async () => {
  const verifiedAt = new Date("2026-12-01T00:00:00.000Z");
  const fakes = installFakes([seedCustomer({ phone_verified_at: verifiedAt })]);
  try {
    const res = mockRes();
    const tenantContext = require("../services/tenantContext");
    await tenantContext.run(1, () => controller.profile({ query: { username: "cust1" }, tenantScope: { global: true } }, res));
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.customer.email, EMAIL);
    assert.equal(res.payload.customer.whatsapp_phone, PHONE2);
    assert.equal(new Date(res.payload.customer.phone_verified_at).getTime(), verifiedAt.getTime());
    assert.equal(res.payload.customer.email_verified_at, null);
  } finally { fakes.restore(); }
});

test("profile() returns the four fields as null for a legacy unverified customer", async () => {
  const fakes = installFakes([seedCustomer({ email: null, whatsapp_phone: null })]);
  try {
    const res = mockRes();
    const tenantContext = require("../services/tenantContext");
    await tenantContext.run(1, () => controller.profile({ query: { username: "cust1" }, tenantScope: { global: true } }, res));
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(res.payload.customer.email, null);
    assert.equal(res.payload.customer.whatsapp_phone, null);
    assert.equal(res.payload.customer.phone_verified_at, null);
    assert.equal(res.payload.customer.email_verified_at, null);
  } finally { fakes.restore(); }
});

// ---- wiring / UI strings ----

test("verify/complete route is registered behind the same admin auth as the other verify endpoints", () => {
  const routes = fs.readFileSync(path.join(__dirname, "..", "routes", "customerRoutes.js"), "utf8");
  assert.match(routes, /router\.post\('\/:id\/verify\/complete',requireAdminOnly,controller\.completeCustomerVerification\)/);
  assert.match(routes, /router\.post\('\/verify\/send',requireAdminOnly,controller\.sendVerificationCode\)/);
  assert.match(routes, /router\.post\('\/verify\/check',requireAdminOnly,controller\.checkVerificationCode\)/);
  assert.ok(typeof controller.completeCustomerVerification === "function");
});

test("profile page: one-time Verify Customer button, Verified badge, verify modal and avatar upload", () => {
  const profile = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");
  for (const id of ["verifyCustomerBtn", "customerVerifiedBadge", "verifyCustomerModal", "verifyCustomerPhoneSendBtn", "verifyCustomerPhoneCode", "verifyCustomerPhoneConfirmBtn", "verifyCustomerPhoneResendBtn", "verifyCustomerPhoneDone", "verifyCustomerEmailRow", "verifyCustomerEmailSendBtn", "heroAvatarFileInput", "heroAvatarCamera"]) {
    assert.ok(profile.includes('id="' + id + '"'), "customer-profile.ejs must contain " + id);
  }
  assert.ok(profile.includes("Verify Customer"), "profile page must show the Verify Customer button");
  assert.match(profile, /\/verify\/complete/);
  assert.match(profile, /\/api\/customers\/verify\/send/);
  assert.match(profile, /\/api\/customers\/verify\/check/);
  // Avatar upload: file picker + existing identity-photos endpoint, slot `photo`
  // (via the shared uploadIdentitySlot uploader, same 60s timeout as NID).
  assert.match(profile, /accept="image\/\*"/);
  assert.match(profile, /async function uploadHeroAvatar\(file\)\{return uploadIdentitySlot\('photo',file\);\}/);
  assert.match(profile, /form\.append\(slot,file\)/);
  assert.match(profile, /\/identity-photos/);
  // One-time visibility: button shows only while unverified, badge only once verified.
  assert.match(profile, /\$\('verifyCustomerBtn'\)\?\.classList\.toggle\('d-none',Boolean\(c\.phone_verified_at\)\)/);
  assert.match(profile, /\$\('customerVerifiedBadge'\)\?\.classList\.toggle\('d-none',!c\.phone_verified_at\)/);
});

test("360 modal: one-time Verify Customer button, Verified badge, verify modal and avatar upload", () => {
  const admin = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  for (const id of ["cpVerifyCustomerBtn", "cpCustomerVerifiedBadge", "cpVerifyCustomerModal", "cpvPhoneSendBtn", "cpvPhoneCode", "cpvPhoneConfirmBtn", "cpvPhoneResendBtn", "cpvPhoneDone", "cpvEmailRow", "cpvEmailSendBtn", "cpAvatarFileInput", "cpCustomerPhotoCamera"]) {
    assert.ok(admin.includes('id="' + id + '"'), "admin.ejs must contain " + id);
  }
  assert.ok(admin.includes("Verify Customer"), "360 modal must show the Verify Customer button");
  assert.match(admin, /\/verify\/complete/);
  assert.match(admin, /\/api\/customers\/verify\/send/);
  assert.match(admin, /\/api\/customers\/verify\/check/);
  assert.match(admin, /form\.append\('photo',file\)/);
  assert.match(admin, /\/identity-photos/);
  assert.match(admin, /cpVerifyBtn\.classList\.toggle\('d-none',cpVerified\)/);
  assert.match(admin, /cpVerifiedBadge\.classList\.toggle\('d-none',!cpVerified\)/);
});

test("Contact section removed; Email + merged Phone / WhatsApp live inside Personal & Compliance on both 360 surfaces", () => {
  const profile = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");
  assert.ok(!profile.includes("Contact & Notification Channels"), "profile page must not contain the Contact section");
  const profileHeading = profile.indexOf("<span>Personal &amp; Compliance</span>");
  assert.ok(profileHeading > 0, "profile page must have a Personal & Compliance section");
  const profileEmail = profile.indexOf('<div class="label">Email</div><div id="contactEmail"');
  const profileWa = profile.indexOf('<div class="label">Phone / WhatsApp</div><div id="phone2"');
  assert.ok(profileEmail > profileHeading && profileWa > profileHeading, "profile Email + merged Phone / WhatsApp must sit inside Personal & Compliance");
  // Merged row: no separate WhatsApp row and no fallback to the primary phone.
  assert.doesNotMatch(profile, /contactWhatsapp/);
  assert.doesNotMatch(profile, /c\.whatsapp_phone\|\|c\.phone/);
  // A secondary WhatsApp note shows only when a different number is stored (digit-normalized).
  assert.match(profile, /waNorm\(c\.whatsapp_phone\)!==waNorm\(c\.phone\)/);

  const admin = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.ok(!admin.includes("Customer Contact &amp; Notifications"), "360 modal must not contain the Contact section");
  assert.ok(!admin.includes('id="cpNotificationReadiness"'), "360 modal must not contain the contact-readiness note");
  const adminHeading = admin.indexOf("Personal &amp; Compliance");
  assert.ok(adminHeading > 0, "360 modal must have a Personal & Compliance section");
  assert.ok(admin.indexOf('id="cpEmail"') > adminHeading, "modal Email must sit inside Personal & Compliance");
  assert.ok(admin.indexOf('id="cpWhatsappNumber"') > adminHeading, "modal WhatsApp must sit inside Personal & Compliance");
  // The edit-form Email/WhatsApp inputs (and their Verify boxes) are kept, only the box is gone.
  for (const id of ["cpEmail", "cpEmailVerifyBtn", "cpEmailVerifyBox", "cpWhatsappNumber"]) {
    assert.ok(admin.includes('id="' + id + '"'), "admin.ejs must keep " + id);
  }
});
