"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const TEST_KEY = crypto.randomBytes(32).toString("hex");
process.env.EMAIL_PAYLOAD_ENCRYPTION_KEY = TEST_KEY;

const db = require("../db");
const dbInit = require("../db/init");
const emailService = require("../services/emailService");
const webhookSettingsService = require("../services/webhookSettingsService");
const rateLimiter = require("../middleware/postgresRateLimiter");

test("db/init.js CREATE_INBOX_SQL terminates each statement with a semicolon", () => {
  const sql = dbInit.CREATE_INBOX_SQL;
  assert.match(sql, /\);\s*\nCREATE INDEX IF NOT EXISTS idx_mfs_sms_inbox_phone_lookup/);
  assert.match(sql, /received_at\);\s*\nCREATE INDEX IF NOT EXISTS idx_mfs_sms_inbox_claimed/);
  assert.match(sql, /WHERE claimed_at IS NULL;\s*$/);
});

test("db/init.js syncRateLimitsAndIndexes creates rate_limits and high-traffic indexes", async () => {
  const executed = [];
  const origQuery = db.query;
  db.query = async (sql) => {
    executed.push(String(sql));
    if (sql.includes("to_regclass('public.customers')")) return { rows: [{ t: "customers" }] };
    if (sql.includes("to_regclass('public.olt_onu_inventory')")) return { rows: [{ t: "olt_onu_inventory" }] };
    if (sql.includes("information_schema.columns")) return { rows: [] };
    return { rows: [] };
  };
  try {
    const res = await dbInit.syncRateLimitsAndIndexes();
    assert.equal(res.skipped, false);
    assert.equal(res.error, null);
    assert.ok(res.created.includes("rate_limits"));
    assert.ok(res.created.includes("idx_customers_username_lower"));
    assert.ok(res.created.includes("idx_customers_onu_mac"));
    assert.ok(res.created.includes("idx_customers_router_mac"));
    assert.ok(res.created.includes("idx_olt_onu_inventory_device_pon"));
    assert.ok(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS rate_limits")));
  } finally {
    db.query = origQuery;
  }
});

test("server.js configures helmet, explicit CORS allowlist, rate limiters, and has no duplicate monitor route", () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.match(serverSrc, /require\("helmet"\)/);
  assert.match(serverSrc, /app\.use\(helmet\(/);
  assert.doesNotMatch(serverSrc, /app\.use\(cors\(\)\)/);
  assert.match(serverSrc, /isAllowedCorsOrigin/);
  assert.match(serverSrc, /app\.post\("\/login",\s*rateLimiter\.adminLogin/);
  assert.match(serverSrc, /app\.post\("\/api\/public\/payment\/check-bill",\s*rateLimiter\.publicPayment/);
  assert.match(serverSrc, /app\.post\("\/api\/public\/payment\/session",\s*rateLimiter\.publicPayment/);
  assert.match(serverSrc, /app\.post\("\/api\/public\/payment\/confirm",\s*rateLimiter\.publicPayment/);

  const monitorMatches = serverSrc.match(/app\.get\(\/\^\\\/admin\\\/monitor\\\/\(usage\|online\)\\\/\?\$\//g) || [];
  assert.equal(monitorMatches.length, 1, "Monitor route must not be duplicated");

  const customerRoutes = fs.readFileSync(path.join(__dirname, "..", "routes", "customerSelfCareRoutes.js"), "utf8");
  assert.match(customerRoutes, /rateLimiter\.customerLogin/);

  const paymentRoutes = fs.readFileSync(path.join(__dirname, "..", "routes", "paymentRoutes.js"), "utf8");
  assert.match(paymentRoutes, /rateLimiter\.verifyTrx/);
});

test("postgresRateLimiter enforces 429 once request_count exceeds max", async () => {
  const origQuery = db.query;
  let count = 0;
  db.query = async (sql) => {
    if (sql.includes("DELETE FROM rate_limits")) return { rows: [] };
    count += 1;
    return { rows: [{ request_count: count, retry_after_seconds: 60 }] };
  };
  try {
    const limiter = rateLimiter.createRateLimiter({ name: "unit-test", windowMs: 60000, max: 2, message: "Slow down" });
    const mkReq = () => ({ ip: "203.0.113.10", originalUrl: "/api/verify-trx", path: "/verify-trx", get: () => "application/json" });
    const mkRes = () => {
      const headers = {};
      return {
        statusCode: 200,
        body: null,
        headers,
        set(k, v) { headers[k] = v; return this; },
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; }
      };
    };

    let nextCalls = 0;
    await limiter(mkReq(), mkRes(), () => { nextCalls += 1; });
    await limiter(mkReq(), mkRes(), () => { nextCalls += 1; });
    assert.equal(nextCalls, 2);

    const blockedRes = mkRes();
    await limiter(mkReq(), blockedRes, () => { nextCalls += 1; });
    assert.equal(nextCalls, 2);
    assert.equal(blockedRes.statusCode, 429);
    assert.equal(blockedRes.body.code, "RATE_LIMITED");
    assert.equal(blockedRes.headers["Retry-After"], "60");
  } finally {
    db.query = origQuery;
  }
});

test("SMS and webhook secrets encrypt at rest with legacy plaintext fallback and masked output", () => {
  const encrypted = webhookSettingsService.encryptForStorage("my-webhook-token-9876");
  assert.ok(encrypted.startsWith("enc:v1:"));
  assert.notEqual(encrypted, "my-webhook-token-9876");
  assert.equal(webhookSettingsService.decryptFromStorage(encrypted), "my-webhook-token-9876");

  // Legacy plaintext row must still decrypt cleanly
  assert.equal(webhookSettingsService.decryptFromStorage("legacy-plain-token"), "legacy-plain-token");

  // Sanitized webhook settings must never expose raw secret
  const sanitized = webhookSettingsService.sanitize({
    secret: "my-webhook-token-9876",
    secretConfigured: true,
    secretMasked: emailService.maskEmailSecret("my-webhook-token-9876"),
    senders: { bkash: ["bkash"] },
    recipients: { bkash: "" }
  });
  assert.equal(Object.prototype.hasOwnProperty.call(sanitized, "secret"), false);
  assert.equal(sanitized.secretConfigured, true);
  assert.match(sanitized.secretMasked, /9876$/);
});
