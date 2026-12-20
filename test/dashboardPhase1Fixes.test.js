"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const db = require("../db");
const tenantContext = require("../services/tenantContext");
const dashboardController = require("../controllers/dashboardController");
const paymentController = require("../controllers/paymentController");
const routerStatusProber = require("../services/routerStatusProber");

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    set(k, v) { this.headers[k] = v; return this; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

test("1. pollNocStats() does not gate on /api/router/test so admin/staff can load NOC stats", () => {
  const adminApp = fs.readFileSync(path.join(__dirname, "../public/js/admin-app.js"), "utf8");
  const start = adminApp.indexOf("async function pollNocStats()");
  const end = adminApp.indexOf("function startNocPolling()", start);
  const pollNocCode = adminApp.slice(start, end);
  assert.ok(!pollNocCode.includes("ensureActiveGatewayVerified"), "pollNocStats must not call ensureActiveGatewayVerified()");
  assert.ok(pollNocCode.includes("/api/dashboard/stats"), "pollNocStats must fetch /api/dashboard/stats");
  assert.ok(!pollNocCode.includes("nocFiberValue"), "pollNocStats must not overwrite #nocFiberValue with zeros");
});

test("2. staff does not receive company financial totals from dashboard APIs and does not call /api/olt/status", async (t) => {
  const queries = [];
  t.mock.method(db, "query", async (sql) => {
    queries.push(sql);
    if (sql.includes("AS active_pppoe")) return { rows: [{ total_pppoe: 10, active_pppoe: 9, active_pppoe_current: 8 }] };
    if (sql.includes("AS active_hotspot")) return { rows: [{ active_hotspot: 3, total_hotspot: 5 }] };
    if (sql.includes("AS active_pops")) return { rows: [{ active_pops: 2 }] };
    if (sql.includes("AS expiring_soon")) return { rows: [{ expiring_soon: 1, expiring_hotspot: 0, open_tickets: 2 }] };
    if (sql.includes("SELECT username FROM customers")) return { rows: [] };
    if (sql.includes("hours_remaining")) return { rows: [] };
    throw new Error("Unexpected query for staff: " + sql.slice(0, 80));
  });

  const ovRes = makeRes();
  await tenantContext.run(1, () => dashboardController.businessOverview({ user: { role: "staff" } }, ovRes));
  assert.equal(ovRes.statusCode, 200);
  assert.equal(ovRes.body.financial.redacted, true);
  assert.equal(ovRes.body.financial.monthlyIncome, null);
  assert.equal(ovRes.body.financial.todayCollection, null);
  assert.equal(ovRes.body.infrastructure.activeResellers, null);
  assert.equal(ovRes.body.infrastructure.activeStaff, null);

  const statsRes = makeRes();
  await tenantContext.run(1, () => dashboardController.stats({ query: { interface: "aggregate" }, user: { role: "staff" } }, statsRes));
  assert.equal(statsRes.statusCode, 200);
  assert.equal(statsRes.body.billing.redacted, true);
  assert.equal(statsRes.body.billing.todayAmount, null);
  assert.deepEqual(statsRes.body.recentPayments, []);

  const adminApp = fs.readFileSync(path.join(__dirname, "../public/js/admin-app.js"), "utf8");
  const oltStart = adminApp.indexOf("async function refreshNocOltStatus()");
  const oltEnd = adminApp.indexOf("async function pollNocStats()", oltStart);
  const oltCode = adminApp.slice(oltStart, oltEnd);
  assert.match(oltCode, /if\s*\(\s*role\s*===\s*'staff'\s*\)\s*return/);

  const adminEjs = fs.readFileSync(path.join(__dirname, "../views/admin.ejs"), "utf8");
  assert.match(adminEjs, /data-rbac-roles="super_admin,tenant_admin,admin"[^>]*>.*Monthly income/);
  assert.match(adminEjs, /class="noc-kpi-grid mb-4" data-rbac-roles="super_admin,tenant_admin,admin"/);
});

test("3. dashboard cache and prober tenant resolution fail closed without ALS tenant context", async () => {
  await assert.rejects(
    () => dashboardController.stats({ query: { interface: "aggregate" } }, makeRes()),
    (err) => err && err.code === "TENANT_CONTEXT_REQUIRED"
  );
  assert.throws(
    () => routerStatusProber.getRouterStatusSnapshot(),
    (err) => err && err.code === "TENANT_CONTEXT_REQUIRED"
  );
});

test("4. refreshDashboard() no longer fires dead-DOM /api/pppoe/users, /api/pppoe/active, /api/router/resources, /api/payments/summary calls", () => {
  const adminApp = fs.readFileSync(path.join(__dirname, "../public/js/admin-app.js"), "utf8");
  const start = adminApp.indexOf("async function refreshDashboard()");
  const end = adminApp.indexOf("async function loadRouterMetrics()", start);
  const body = adminApp.slice(start, end);
  assert.ok(!body.includes("/api/pppoe/users"));
  assert.ok(!body.includes("/api/pppoe/active"));
  assert.ok(!body.includes("/api/router/resources"));
  assert.ok(!body.includes("/api/payments/summary"));
  assert.ok(body.includes("pollNocStats()"));
});

test("5. paymentController.list matches paid/PAID case-insensitively and resellers active count excludes deleted_at IS NOT NULL", async (t) => {
  const seenSql = [];
  t.mock.method(db, "query", async (sql) => {
    seenSql.push(sql);
    if (sql.includes("COUNT(*)::int AS count FROM transactions")) return { rows: [{ count: 1 }] };
    if (sql.includes("SELECT t.*,")) return { rows: [] };
    if (sql.includes("total_received")) return { rows: [{ total_received: "500.00", total_transactions: 1 }] };
    return { rows: [] };
  });
  const res = makeRes();
  await tenantContext.run(1, () => paymentController.list({ query: { gateway: "all", service_type: "all", page: "1", limit: "50" } }, res));
  assert.equal(res.statusCode, 200);
  const listQueries = seenSql.join("\n");
  assert.match(listQueries, /LOWER\(t\.status\) IN \('processed','paid','processing'\)/);
  assert.match(listQueries, /LOWER\(t\.status\) IN \('processed','paid'\)/);

  const controllerSrc = fs.readFileSync(path.join(__dirname, "../controllers/dashboardController.js"), "utf8");
  assert.match(controllerSrc, /FROM resellers WHERE status='active' AND deleted_at IS NULL/);
});
