"use strict";
// Usage history: Dhaka-safe dates, cycle/monthly aggregates, renewal
// preservation, Self-Care usage query, 360 usage query.
// Root causes fixed:
//  - usageDate() used toISOString() (UTC), so on the PC (Asia/Dhaka) every
//    usage date and cycle window shifted back one day.
//  - previousCycleStart() treated every cycle as monthly, so 15_days /
//    30_days / custom_days cycles got a 1-month window.
//  - The 360 endpoint returned daily rows + current-cycle summary only:
//    no monthly aggregates, no past-cycle breakdown.
//  - Self-Care had no usage endpoint, query or render at all.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const service = require("../services/customerUsageService");

// Intercept requires while loading a module under test (same pattern as
// customer360PaymentHistory.test.js).
function loadModule(file, mocks) {
  const resolved = path.resolve(__dirname, "../" + file);
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
    return original.call(this, request, parent, isMain);
  };
  try { delete require.cache[resolved]; return require(resolved); }
  finally { Module._load = original; }
}

function responseRecorder() {
  return {
    statusCode: 200, body: null, headers: {},
    set(k, v) { this.headers[k] = v; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

// Dhaka calendar date for a Date (same reading the service uses).
function dhakaDate(d) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
function shiftDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }

// Fake daily rows, relative to today so the test never goes stale.
function fakeDailyRows() {
  return [
    { usage_date: dhakaDate(new Date()), download_bytes: 100, upload_bytes: 10 },
    { usage_date: dhakaDate(shiftDays(new Date(), -5)), download_bytes: 200, upload_bytes: 20 },
    { usage_date: dhakaDate(shiftDays(new Date(), -40)), download_bytes: 300, upload_bytes: 30 },
    { usage_date: dhakaDate(shiftDays(new Date(), -70)), download_bytes: 400, upload_bytes: 40 },
  ];
}
function fakeQuery(rows) {
  return async (sql) => {
    if (sql.includes("FROM customer_usage_daily")) return { rows: rows.map((r) => ({ ...r })) };
    throw new Error("unexpected SQL: " + sql);
  };
}
function fakeCustomer(expiry) {
  return {
    id: 1, username: "user1", expiration_date: expiry, billing_cycle: "monthly",
    billing_duration_days: null, connection_date: dhakaDate(shiftDays(new Date(), -70)),
  };
}

test("usageDate is timezone-safe: UTC timestamps read as Dhaka calendar dates", () => {
  // 2026-12-03T18:00Z is 2026-12-04 00:00 in Dhaka. The old
  // toISOString().slice(0,10) returned 2026-12-03 for this value.
  assert.equal(service.usageDate("2026-12-03T18:00:00.000Z"), "2026-12-04");
  assert.equal(service.usageDate(new Date(Date.UTC(2026, 11, 2, 18))), "2026-12-03");
  // Local-midnight Date (what node-pg returns for a DATE column).
  assert.equal(service.usageDate(new Date(2026, 11, 3)), "2026-12-03");
  assert.equal(service.usageDate("2026-12-03"), "2026-12-03");
  assert.equal(service.usageDate(null), "");
});

test("previousCycleStart honours monthly / 15_days / 30_days / custom_days", () => {
  assert.equal(service.previousCycleStart("2026-12-05", "monthly", null), "2026-11-05");
  assert.equal(service.previousCycleStart("2026-12-05", "15_days", null), "2026-11-20");
  assert.equal(service.previousCycleStart("2026-12-05", "30_days", null), "2026-11-05");
  assert.equal(service.previousCycleStart("2026-12-05", "custom_days", 45), "2026-10-21");
  assert.equal(service.previousCycleStart("2026-12-05", "custom_days", null), "2026-11-05");
});

test("getCustomerUsage: cycle summary, monthly aggregates and cycle history", async () => {
  const rows = fakeDailyRows();
  const customer = fakeCustomer(dhakaDate(shiftDays(new Date(), 2)));
  const usage = await service.getCustomerUsage(fakeQuery(rows), customer);
  // Shape.
  assert.ok(usage.cycle && usage.summary && Array.isArray(usage.daily) && Array.isArray(usage.monthly) && Array.isArray(usage.cycles));
  assert.equal(usage.daily.length, 4);
  // Monthly aggregates cover all retained history, newest first, and sum
  // to the same total as the daily rows.
  assert.ok(usage.monthly.length >= 2);
  const monthlyTotal = usage.monthly.reduce((sum, m) => sum + Number(m.totalBytes), 0);
  assert.equal(monthlyTotal, 1000 + 100);
  assert.ok(usage.monthly[0].month >= usage.monthly[usage.monthly.length - 1].month);
  // Cycle history: current cycle first, past cycles after; every daily row
  // lands in exactly one cycle.
  assert.equal(usage.cycles[0].current, true);
  const cycleTotal = usage.cycles.reduce((sum, c) => sum + Number(c.totalBytes), 0);
  assert.equal(cycleTotal, 1000 + 100);
  // Current-cycle summary counts only rows inside the cycle window.
  const inCycle = rows.filter((r) => r.usage_date >= usage.cycle.startDate && r.usage_date <= usage.cycle.throughDate);
  assert.equal(Number(usage.summary.totalBytes), inCycle.reduce((sum, r) => sum + Number(r.download_bytes) + Number(r.upload_bytes), 0));
  assert.equal(usage.summary.recordedDays, inCycle.length);
});

test("renewal preserves history: expiry advance moves the window, daily rows survive", async () => {
  const rows = fakeDailyRows();
  const before = await service.getCustomerUsage(fakeQuery(rows), fakeCustomer(dhakaDate(shiftDays(new Date(), 2))));
  const after = await service.getCustomerUsage(fakeQuery(rows), fakeCustomer(dhakaDate(shiftDays(new Date(), 32))));
  assert.deepEqual(after.daily, before.daily);
  assert.notEqual(after.cycle.startDate, before.cycle.startDate);
  assert.ok(after.cycle.startDate > before.cycle.startDate);
});

test("360 usage query returns cycle summary + daily + monthly + cycles", async () => {
  const rows = fakeDailyRows();
  const customer = fakeCustomer(dhakaDate(shiftDays(new Date(), 2)));
  const mockDb = {
    query: async (sql) => {
      if (sql.includes("FROM customers")) return { rows: [{ ...customer }] };
      if (sql.includes("FROM customer_usage_daily")) return { rows: rows.map((r) => ({ ...r })) };
      throw new Error("unexpected SQL: " + sql);
    },
  };
  const controller = loadModule("controllers/customerController.js", { "../db": mockDb });
  const req = { params: { id: "1" }, tenantScope: { global: true } };
  const res = responseRecorder();
  await controller.getCustomerUsageRecords(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.ok(res.body.cycle && res.body.summary);
  assert.equal(res.body.daily.length, 4);
  assert.ok(Array.isArray(res.body.monthly) && res.body.monthly.length >= 2);
  assert.ok(Array.isArray(res.body.cycles) && res.body.cycles.length >= 1);
});

test("360 usage query: unknown customer is 404", async () => {
  const mockDb = { query: async () => ({ rows: [] }) };
  const controller = loadModule("controllers/customerController.js", { "../db": mockDb });
  const req = { params: { id: "missing" }, tenantScope: { global: true } };
  const res = responseRecorder();
  await controller.getCustomerUsageRecords(req, res);
  assert.equal(res.statusCode, 404);
});

test("self-care usage query: no token 401, hotspot 400, PPPoE returns history", async (t) => {
  const previousSecret = process.env.CUSTOMER_SESSION_SECRET;
  process.env.CUSTOMER_SESSION_SECRET = "test-self-care-secret";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.CUSTOMER_SESSION_SECRET;
    else process.env.CUSTOMER_SESSION_SECRET = previousSecret;
  });
  const rows = fakeDailyRows();
  const customer = fakeCustomer(dhakaDate(shiftDays(new Date(), 2)));
  const mockDb = {
    query: async (sql) => {
      if (sql.includes("FROM customers")) return { rows: [{ ...customer }] };
      if (sql.includes("FROM customer_usage_daily")) return { rows: rows.map((r) => ({ ...r })) };
      throw new Error("unexpected SQL: " + sql);
    },
  };
  const controller = loadModule("controllers/customerSelfCareController.js", { "../db": mockDb });
  // The cookie name lives in the controller source; read it there so the
  // test never hardcodes (or prints) session internals.
  const source = fs.readFileSync(path.resolve(__dirname, "../controllers/customerSelfCareController.js"), "utf8");
  const cookieName = source.match(/const COOKIE="([^"]+)"/)[1];
  const cookieFor = (payload) => cookieName + "=" + encodeURIComponent(controller.issueToken(payload));
  const pppoeReq = { headers: { cookie: cookieFor({ sub: "user1", type: "pppoe", name: "Test", phone: "01712345678" }) } };
  const hotspotReq = { headers: { cookie: cookieFor({ sub: "01712345678", type: "hotspot", name: "01712345678", phone: "01712345678" }) } };
  const noTokenReq = { headers: { cookie: "" } };

  const res401 = responseRecorder();
  await controller.usage(noTokenReq, res401);
  assert.equal(res401.statusCode, 401);

  const res400 = responseRecorder();
  await controller.usage(hotspotReq, res400);
  assert.equal(res400.statusCode, 400);

  const res200 = responseRecorder();
  await controller.usage(pppoeReq, res200);
  assert.equal(res200.statusCode, 200);
  assert.equal(res200.body.success, true);
  assert.ok(res200.body.cycle && res200.body.summary);
  assert.equal(res200.body.daily.length, 4);
  assert.ok(Array.isArray(res200.body.monthly) && res200.body.monthly.length >= 2);
  assert.ok(Array.isArray(res200.body.cycles) && res200.body.cycles.length >= 1);
});

test("self-care usage query: PPPoE account not found is 404", async (t) => {
  const previousSecret = process.env.CUSTOMER_SESSION_SECRET;
  process.env.CUSTOMER_SESSION_SECRET = "test-self-care-secret";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.CUSTOMER_SESSION_SECRET;
    else process.env.CUSTOMER_SESSION_SECRET = previousSecret;
  });
  const mockDb = { query: async () => ({ rows: [] }) };
  const controller = loadModule("controllers/customerSelfCareController.js", { "../db": mockDb });
  const source = fs.readFileSync(path.resolve(__dirname, "../controllers/customerSelfCareController.js"), "utf8");
  const cookieName = source.match(/const COOKIE="([^"]+)"/)[1];
  const req = { headers: { cookie: cookieName + "=" + encodeURIComponent(controller.issueToken({ sub: "ghost", type: "pppoe", name: "Ghost", phone: "01700000000" })) } };
  const res = responseRecorder();
  await controller.usage(req, res);
  assert.equal(res.statusCode, 404);
});
