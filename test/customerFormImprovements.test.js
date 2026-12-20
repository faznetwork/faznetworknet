"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

process.env.OTP_HASH_SECRET = "test-otp-secret-for-customer-form-improvements";

const helpers = require("../public/js/customerFormHelpers");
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

function canonicalPhone(value) {
  const digits = String(value || "").replace(/[^0-9]/g, "");
  if (/^8801[3-9]\d{8}$/.test(digits)) return digits;
  if (/^01[3-9]\d{8}$/.test(digits)) return "88" + digits;
  if (/^1[3-9]\d{8}$/.test(digits)) return "880" + digits;
  return "";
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
    // Canonical 880-form phone lookup (findCustomerByPhone). params[0] is the
    // canonical phone; params[1] is the excluded id/username when present.
    if (s.includes("phone880")) {
      const canonical = params[0];
      const exclude = params[1] ? String(params[1]).trim() : "";
      const rows = customers.filter((c) => {
        if (canonicalPhone(c.phone) !== canonical) return false;
        if (exclude && (String(c.id) === exclude || String(c.username).toLowerCase() === exclude.toLowerCase())) return false;
        return true;
      }).slice(0, 1).map((c) => ({ id: c.id, full_name: c.full_name, username: c.username, phone: c.phone }));
      return { rows };
    }
    if (s.startsWith("UPDATE customers SET full_name=$1")) {
      const id = params[23];
      const row = customers.find((c) => c.id === id || String(c.id) === String(id));
      if (!row) return { rows: [] };
      row.phone = params[1];
      row.email = params[25];
      row.whatsapp_phone = params[26];
      row.phone_verified_at = params[32] ?? null;
      row.email_verified_at = params[33] ?? null;
      row.latitude = params[34] ?? null;
      row.longitude = params[35] ?? null;
      row.location_url = params[36] ?? null;
      return { rows: [{ ...row }] };
    }
    if (s.includes("FROM packages WHERE LOWER(plan_name)")) return { rows: [packageRow] };
    if (s.includes("FROM pops WHERE")) return { rows: [popRow] };
    if (s.startsWith("SELECT id, username, phone")) {
      const [username, phone] = params;
      return { rows: customers.filter((c) => String(c.username).toLowerCase() === String(username).toLowerCase() || c.phone === phone) };
    }
    if (s.includes("WHERE id<>$1")) {
      const [id, username, phone] = params;
      return { rows: customers.filter((c) => String(c.id) !== String(id) && (String(c.username).toLowerCase() === String(username).toLowerCase() || c.phone === phone)) };
    }
    if (s.startsWith("SELECT * FROM customers WHERE")) {
      const key = String(params[0] || "");
      return { rows: customers.filter((c) => String(c.id) === key || String(c.username).toLowerCase() === key.toLowerCase()) };
    }
    if (s.startsWith("INSERT INTO customers")) {
      const row = {
        id: nextCustomerId++, full_name: params[0], phone: params[1], username: params[3],
        email: params[25], whatsapp_phone: params[26], phone_verified_at: params[30] ?? null,
        email_verified_at: params[31] ?? null, latitude: params[32] ?? null,
        longitude: params[33] ?? null, location_url: params[34] ?? null
      };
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
  return { tenantId: 1, body, auth: { role: "super_admin" }, tenantScope: { global: true } };
}

function legacyCustomerRow(overrides) {
  return {
    id: 1, username: "cust1", full_name: "Test User", phone: PHONE, email: EMAIL,
    password: "pass1234", profile: "45 Mbps", package_name: "45 Mbps", status: "active",
    billing_cycle: "monthly", billing_status: "unpaid", expiration_date: "2027-01-03",
    connection_date: "2026-12-03", billing_expiry_override: false, billing_duration_days: null,
    pop_id: null, whatsapp_phone: null, telegram_link: null, facebook_link: null,
    alternative_phone: null, onu_mac: null, onu_serial: null, fiber_drop_core: null,
    distribution_box: null, remote_address: null, disabled: false,
    phone_verified_at: null, email_verified_at: null,
    latitude: null, longitude: null, location_url: null,
    ...(overrides || {})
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
  return { tenantId: 1, body, params: { id: "cust1" }, auth: { role: "super_admin" }, tenantScope: { global: true } };
}

// ---- pure helpers: phone canonicalisation ----

test("canonicalBdPhone880 maps 01, 880 and 1 forms to the same 880 form", () => {
  assert.equal(helpers.canonicalBdPhone880("01712345678"), PHONE880);
  assert.equal(helpers.canonicalBdPhone880("8801712345678"), PHONE880);
  assert.equal(helpers.canonicalBdPhone880("+880 17-1234-5678"), PHONE880);
  assert.equal(helpers.canonicalBdPhone880("1712345678"), PHONE880);
  assert.equal(helpers.canonicalBdPhone880("123"), "");
  assert.equal(helpers.canonicalBdPhone880(""), "");
  assert.equal(helpers.canonicalBdPhone880(null), "");
});

// ---- pure helpers: name similarity ----

test("nameSimilarity ignores titles and scores identical vs different names", () => {
  assert.equal(helpers.nameSimilarity("Rahim Uddin", "Rahim Uddin"), 1);
  assert.equal(helpers.nameSimilarity("Md. Rahim Uddin", "Rahim Uddin"), 1);
  assert.ok(helpers.nameSimilarity("Rahim Uddin", "Rahim Uddin ") > 0.9);
  assert.ok(helpers.nameSimilarity("Rahim Uddin", "Karim Hossain") < helpers.NID_NAME_MISMATCH_THRESHOLD);
  assert.equal(helpers.nameSimilarity("", ""), 1);
  assert.equal(helpers.nameSimilarity("Rahim", ""), 0);
});

// ---- pure helpers: NID OCR parsing ----

test("parseNidText reads the English Name line from the front", () => {
  const text = "Government of the People's Republic of Bangladesh\nNational ID Card\nName: Md. Rahim Uddin\nDate of Birth: 01 Jan 1990\nFather: Abdul Karim";
  const parsed = helpers.parseNidText(text, "nid_front");
  assert.equal(parsed.name, "Md. Rahim Uddin");
  assert.equal(parsed.address, "");
});

test("parseNidText reads the Bengali name and the Bengali address", () => {
  const parsedName = helpers.parseNidText("নাম: রহিম উদ্দিন\nজন্ম তারিখ: ০১ জানুয়ারি ১৯৯০", "nid_front");
  assert.equal(parsedName.name, "রহিম উদ্দিন");
  const parsedAddress = helpers.parseNidText("ঠিকানা: বাড়ি ১২, রোড ৫, ধানমন্ডি, ঢাকা", "nid_back");
  assert.equal(parsedAddress.address, "বাড়ি ১২, রোড ৫, ধানমন্ডি, ঢাকা");
  assert.equal(parsedAddress.name, "");
});

test("parseNidText never invents a name or address from unreadable text", () => {
  assert.deepEqual(helpers.parseNidText("", "nid_front"), { name: "", address: "" });
  assert.deepEqual(helpers.parseNidText("blurry smudge 1234 !@#", "nid_back"), { name: "", address: "" });
  assert.deepEqual(helpers.parseNidText("Date of Birth: 01 Jan 1990\nSex: Male", "nid_front"), { name: "", address: "" });
});

// ---- pure helpers: Google Maps parsing ----

test("parseMapsInput accepts lat,lng and Google Maps q=, ll= and @ links", () => {
  assert.deepEqual(helpers.parseMapsInput("23.8103, 90.4125"), { latitude: 23.8103, longitude: 90.4125, locationUrl: null });
  const byQ = helpers.parseMapsInput("https://www.google.com/maps?q=23.8103,90.4125");
  assert.equal(byQ.latitude, 23.8103);
  assert.equal(byQ.longitude, 90.4125);
  assert.equal(byQ.locationUrl, "https://www.google.com/maps?q=23.8103,90.4125");
  const byLl = helpers.parseMapsInput("https://www.google.com/maps?ll=23.8,90.4");
  assert.equal(byLl.latitude, 23.8);
  assert.equal(byLl.longitude, 90.4);
  const byAt = helpers.parseMapsInput("https://www.google.com/maps/@23.8103,90.4125,15z");
  assert.equal(byAt.latitude, 23.8103);
  assert.equal(byAt.longitude, 90.4125);
});

test("parseMapsInput saves a place link without coordinates as the location URL", () => {
  const parsed = helpers.parseMapsInput("https://www.google.com/maps/place/Dhaka");
  assert.equal(parsed.latitude, null);
  assert.equal(parsed.longitude, null);
  assert.equal(parsed.locationUrl, "https://www.google.com/maps/place/Dhaka");
});

test("parseMapsInput rejects short links, non-Maps links and out-of-range coordinates", () => {
  assert.match(helpers.parseMapsInput("https://goo.gl/maps/abc123").error, /Short Google Maps links/);
  assert.match(helpers.parseMapsInput("https://maps.app.goo.gl/abc123").error, /Short Google Maps links/);
  assert.match(helpers.parseMapsInput("https://example.com/maps?q=1,2").error, /Google Maps link or coordinates/);
  assert.match(helpers.parseMapsInput("hello").error, /Google Maps link or coordinates/);
  assert.match(helpers.parseMapsInput("100, 200").error, /out of range/);
  assert.match(helpers.parseMapsInput("").error, /Enter coordinates/);
});

test("buildGoogleMapsUrl and customerMapsUrl generate the directions link", () => {
  assert.equal(helpers.buildGoogleMapsUrl(23.8103, 90.4125), "https://www.google.com/maps/search/?api=1&query=23.8103,90.4125");
  assert.equal(helpers.buildGoogleMapsUrl(100, 200), "");
  assert.equal(helpers.customerMapsUrl({ latitude: 23.8, longitude: 90.4 }), "https://www.google.com/maps/search/?api=1&query=23.8,90.4");
  assert.equal(helpers.customerMapsUrl({ latitude: 23.8, longitude: 90.4, location_url: "https://www.google.com/maps?q=1,2" }), "https://www.google.com/maps?q=1,2");
  assert.equal(helpers.customerMapsUrl({}), "");
  assert.equal(helpers.customerMapsUrl(null), "");
  assert.equal(helpers.isValidCoordinate(23.8, 90.4), true);
  assert.equal(helpers.isValidCoordinate(91, 0), false);
  assert.equal(helpers.isValidCoordinate("x", 0), false);
});

// ---- duplicate phone endpoint ----

test("check-phone finds the same number in the other format, with name and username", async () => {
  const fakes = installFakes([legacyCustomerRow()]);
  try {
    const res = mockRes();
    await controller.checkPhone({ query: { phone: PHONE880 }, tenantScope: { global: true } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.exists, true);
    assert.equal(res.payload.customer.id, 1);
    assert.equal(res.payload.customer.full_name, "Test User");
    assert.equal(res.payload.customer.username, "cust1");
  } finally { fakes.restore(); }
});

test("check-phone reports not found and rejects an invalid number", async () => {
  const fakes = installFakes([legacyCustomerRow()]);
  try {
    const missing = mockRes();
    await controller.checkPhone({ query: { phone: "01999999999" }, tenantScope: { global: true } }, missing);
    assert.equal(missing.statusCode, 200);
    assert.equal(missing.payload.exists, false);
    const bad = mockRes();
    await controller.checkPhone({ query: { phone: "123" }, tenantScope: { global: true } }, bad);
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.payload.success, false);
  } finally { fakes.restore(); }
});

test("check-phone excludes the customer being edited (by id and by username)", async () => {
  const fakes = installFakes([legacyCustomerRow()]);
  try {
    const byId = mockRes();
    await controller.checkPhone({ query: { phone: PHONE, excludeId: "1" }, tenantScope: { global: true } }, byId);
    assert.equal(byId.payload.exists, false);
    const byUsername = mockRes();
    await controller.checkPhone({ query: { phone: PHONE880, excludeId: "cust1" }, tenantScope: { global: true } }, byUsername);
    assert.equal(byUsername.payload.exists, false);
  } finally { fakes.restore(); }
});

// ---- backend duplicate enforcement + whatsapp default + location ----

test("create is blocked on a duplicate phone in the other format, with the friendly message", async () => {
  const fakes = installFakes([legacyCustomerRow()]);
  const router = stubRouter();
  try {
    const res = mockRes();
    await controller.createCustomer(createReq(createBody({ phone: PHONE880 })), res);
    assert.equal(res.statusCode, 409, JSON.stringify(res.payload));
    assert.match(res.payload.message, /This phone number already belongs to an existing customer/);
    assert.match(res.payload.message, /Test User/);
    assert.match(res.payload.message, /cust1/);
    assert.equal(fakes.customers.length, 1);
  } finally { fakes.restore(); router.restore(); }
});

test("create defaults whatsapp_phone to the primary phone and saves location", async () => {
  const fakes = installFakes();
  const senders = stubSenders();
  const router = stubRouter();
  try {
    const phoneToken = await verifyTarget("whatsapp", PHONE);
    const emailToken = await verifyTarget("email", EMAIL);
    const res = mockRes();
    await controller.createCustomer(createReq(createBody({
      phoneVerificationToken: phoneToken, emailVerificationToken: emailToken,
      latitude: "23.8103", longitude: "90.4125", locationUrl: "https://www.google.com/maps?q=23.8103,90.4125"
    })), res);
    assert.equal(res.statusCode, 201, JSON.stringify(res.payload));
    assert.equal(fakes.customers.length, 1);
    assert.equal(fakes.customers[0].whatsapp_phone, PHONE);
    assert.equal(fakes.customers[0].latitude, 23.8103);
    assert.equal(fakes.customers[0].longitude, 90.4125);
    assert.equal(fakes.customers[0].location_url, "https://www.google.com/maps?q=23.8103,90.4125");
  } finally { fakes.restore(); senders.restore(); router.restore(); }
});

test("create keeps an explicit whatsappPhone override when one is sent", async () => {
  const fakes = installFakes();
  const senders = stubSenders();
  const router = stubRouter();
  try {
    const phoneToken = await verifyTarget("whatsapp", PHONE);
    const emailToken = await verifyTarget("email", EMAIL);
    const res = mockRes();
    await controller.createCustomer(createReq(createBody({
      phoneVerificationToken: phoneToken, emailVerificationToken: emailToken,
      whatsappPhone: "01899999999"
    })), res);
    assert.equal(res.statusCode, 201, JSON.stringify(res.payload));
    assert.equal(fakes.customers[0].whatsapp_phone, "01899999999");
  } finally { fakes.restore(); senders.restore(); router.restore(); }
});

test("create rejects out-of-range coordinates and creates nothing", async () => {
  const fakes = installFakes();
  const senders = stubSenders();
  const router = stubRouter();
  try {
    const phoneToken = await verifyTarget("whatsapp", PHONE);
    const emailToken = await verifyTarget("email", EMAIL);
    const res = mockRes();
    await controller.createCustomer(createReq(createBody({
      phoneVerificationToken: phoneToken, emailVerificationToken: emailToken,
      latitude: "200", longitude: "90.4125"
    })), res);
    assert.equal(res.statusCode, 400);
    assert.equal(fakes.customers.length, 0);
  } finally { fakes.restore(); senders.restore(); router.restore(); }
});

test("update is blocked on a duplicate phone in the other format", async () => {
  const fakes = installFakes([
    legacyCustomerRow(),
    legacyCustomerRow({ id: 2, username: "cust2", full_name: "Second User", phone: PHONE2_880 })
  ]);
  const router = stubRouter();
  try {
    const res = mockRes();
    await controller.updateCustomer(updateReq(updateBody({ phone: PHONE2 })), res);
    assert.equal(res.statusCode, 409, JSON.stringify(res.payload));
    assert.match(res.payload.message, /This phone number already belongs to an existing customer/);
    assert.match(res.payload.message, /Second User/);
    assert.match(res.payload.message, /cust2/);
  } finally { fakes.restore(); router.restore(); }
});

test("update with the same phone in the 880 form is not a duplicate (exclude-self)", async () => {
  const fakes = installFakes([legacyCustomerRow()]);
  const router = stubRouter();
  try {
    const res = mockRes();
    await controller.updateCustomer(updateReq(updateBody({ phone: PHONE880 })), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(res.payload.success, true);
  } finally { fakes.restore(); router.restore(); }
});

test("update saves new location and preserves the stored location when absent", async () => {
  const stored = legacyCustomerRow({ latitude: 23.8103, longitude: 90.4125, location_url: "https://www.google.com/maps?q=23.8103,90.4125" });
  const fakes = installFakes([stored]);
  const router = stubRouter();
  try {
    const keep = mockRes();
    await controller.updateCustomer(updateReq(updateBody()), keep);
    assert.equal(keep.statusCode, 200, JSON.stringify(keep.payload));
    assert.equal(fakes.customers[0].latitude, 23.8103);
    assert.equal(fakes.customers[0].longitude, 90.4125);
    assert.equal(fakes.customers[0].location_url, "https://www.google.com/maps?q=23.8103,90.4125");
    const change = mockRes();
    await controller.updateCustomer(updateReq(updateBody({
      latitude: "23.9", longitude: "90.5", locationUrl: "https://www.google.com/maps?q=23.9,90.5"
    })), change);
    assert.equal(change.statusCode, 200, JSON.stringify(change.payload));
    assert.equal(fakes.customers[0].latitude, 23.9);
    assert.equal(fakes.customers[0].longitude, 90.5);
    assert.equal(fakes.customers[0].location_url, "https://www.google.com/maps?q=23.9,90.5");
  } finally { fakes.restore(); router.restore(); }
});

// ---- wiring: migration, schema, routes, UI strings ----

test("migration and schema carry the location columns", () => {
  const migration = fs.readFileSync(path.join(__dirname, "..", "migrations", "20261203_customer_location.sql"), "utf8");
  assert.match(migration, /latitude DOUBLE PRECISION NULL/);
  assert.match(migration, /longitude DOUBLE PRECISION NULL/);
  assert.match(migration, /location_url TEXT NULL/);
  const schema = fs.readFileSync(path.join(__dirname, "..", "db", "schema.sql"), "utf8");
  assert.match(schema, /latitude DOUBLE PRECISION NULL/);
  assert.match(schema, /longitude DOUBLE PRECISION NULL/);
  assert.match(schema, /location_url TEXT NULL/);
});

test("check-phone routes are registered for admins and resellers", () => {
  const customerRoutes = fs.readFileSync(path.join(__dirname, "..", "routes", "customerRoutes.js"), "utf8");
  assert.match(customerRoutes, /check-phone/);
  assert.match(customerRoutes, /checkPhone/);
  const resellerRoutes = fs.readFileSync(path.join(__dirname, "..", "routes", "resellerPortalRoutes.js"), "utf8");
  assert.match(resellerRoutes, /customers\/check-phone/);
  assert.ok(resellerRoutes.indexOf("check-phone") < resellerRoutes.indexOf("/customers/:id"), "reseller check-phone must be registered before /customers/:id");
});

test("admin form merged the contact section, has the duplicate/map/OCR UI and the full reset", () => {
  const admin = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.ok(!admin.includes("Contact &amp; Notification Channels"), "the separate contact section must be gone from the Add form");
  assert.match(admin, /Required billing identity, contact email and connection date/);
  assert.ok(!admin.includes('id="customerWhatsappPhone"'), "the duplicate WhatsApp-number input must be gone");
  assert.ok(admin.includes('id="customerFormResetBtn"'), "reset button must have the JS handler id");
  assert.ok(admin.includes('class="btn btn-secondary px-4" id="customerFormResetBtn"'), "reset button must be solid and visible");
  assert.ok(admin.includes('id="phoneDuplicateError"'), "duplicate error div must exist under the Phone field");
  assert.ok(admin.includes('id="installationMapBtn"'), "map button must exist next to Installation Address");
  assert.ok(admin.includes('id="customerLocationModal"'), "location picker modal must exist");
  assert.ok(admin.includes('id="customerLocationGpsBtn"'), "GPS button must exist in the picker");
  assert.ok(admin.includes('id="customerLocationPaste"'), "paste field must exist in the picker");
  assert.ok(admin.includes('id="customerLatitude"'), "latitude hidden input must exist");
  assert.ok(admin.includes('id="customerLongitude"'), "longitude hidden input must exist");
  assert.ok(admin.includes('id="customerLocationUrl"'), "location_url hidden input must exist");
  assert.ok(admin.includes('id="nidOcrStatus"'), "NID OCR status line must exist");
  assert.ok(admin.includes('id="fullNameNidHint"'), "NID name-mismatch hint must exist");
  assert.ok(admin.includes('<script src="/js/customerFormHelpers.js"></script>'), "helpers script must be loaded");
  assert.ok(admin.includes('id="cpAddressMapLink"'), "360 view must have the Open in Google Maps link");
  assert.match(admin, /This phone number already belongs to an existing customer/);
  assert.match(admin, /duplicatePhoneState\.exists/);
  assert.match(admin, /latitude: String\(valueOf\('customerLatitude'\)\)/);
  assert.match(admin, /resetCustomerForm\(\);/);
  assert.match(admin, /runNidOcr\(slot, file\)/);
  assert.match(admin, /Could not read this NID/);
});

test("profile page and reseller form show the map link and the duplicate check", () => {
  const profile = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");
  assert.ok(profile.includes('id="addressMapLink"'), "profile page must have the map link next to the address");
  assert.ok(profile.includes('<script src="/js/customerFormHelpers.js"></script>'), "profile page must load the helpers");
  const resellerEjs = fs.readFileSync(path.join(__dirname, "..", "views", "reseller-customers.ejs"), "utf8");
  assert.ok(resellerEjs.includes('id="resellerPhoneDuplicateError"'), "reseller form must have the duplicate error div");
  const resellerJs = fs.readFileSync(path.join(__dirname, "..", "public", "js", "reseller-customers.js"), "utf8");
  assert.match(resellerJs, /customers\/check-phone/);
  assert.match(resellerJs, /resellerDuplicatePhoneState\.exists/);
  assert.match(resellerJs, /This phone number already belongs to an existing customer/);
  const resellerScripts = fs.readFileSync(path.join(__dirname, "..", "views", "partials", "reseller-scripts.ejs"), "utf8");
  assert.ok(resellerScripts.includes('customerFormHelpers.js'), "reseller pages must load the helpers");
});
