"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("RBAC selects id for DB-backed admin_users so req.auth.userId is never null", () => {
  const rbac = read("middleware/rbac.js");
  assert.match(rbac, /SELECT\s+id,\s*role,\s*status\s+FROM\s+admin_users\s+WHERE\s+id=\$1/i);
});

test("persistCustomerRenewal updates billing_status, paid_until, last_paid_at, and uses LOWER(username) without overwriting remote_address", async () => {
  const paymentController = require("../controllers/paymentController");
  const queries = [];
  const fakeQuery = async (sql, params) => {
    queries.push({ sql, params });
    return { rows: [], rowCount: 1 };
  };
  await paymentController.persistCustomerRenewal(
    fakeQuery,
    { id: 42, username: "User1001", plan_name: "20 Mbps", price: 500 },
    { token: "renewal-fixture", profile: "20M", pool: "pppoe-pool", expiration: "2027-01-17", comment: "EXP: 2027-01-17" }
  );
  assert.equal(queries.length, 2);
  assert.match(queries[0].sql, /billing_status='paid'/);
  assert.match(queries[0].sql, /paid_until=\$4/);
  assert.match(queries[0].sql, /last_paid_at=NOW\(\)/);
  assert.match(queries[1].sql, /WHERE LOWER\(username\)=LOWER\(\$4\)/);
  assert.doesNotMatch(queries[1].sql, /remote_address=/);
  assert.ok(!queries[1].params.includes("pppoe-pool"), "must never pass pool name as remote_address");

  // Non-monthly billing cycles (15_days / custom_days) are respected by renewalExpirationDate
  const exp15 = await paymentController.renewalExpirationDate(1, "2026-12-17", new Date("2026-12-17T06:00:00Z"), { billing_cycle: "15_days" });
  assert.equal(exp15, "2027-01-01");
  const expCustom = await paymentController.renewalExpirationDate(1, "2026-12-17", new Date("2026-12-17T06:00:00Z"), { billing_cycle: "custom_days", billing_duration_days: 10 });
  assert.equal(expCustom, "2026-12-27");
});

test("paymentController.summary returns recent.rows (not aggregate r.rows) and allows cash/bank in list", () => {
  const pc = read("controllers/paymentController.js");
  assert.match(pc, /allowedGateways=\["all","cash","bank","bkash"/);
  assert.match(pc, /recent:recent\.rows/);
  assert.doesNotMatch(pc, /recent:r\.rows/);
  assert.match(pc, /AT TIME ZONE 'Asia\/Dhaka'/);
});

test("deleteExpense formats pg Date safely before closed-period check", () => {
  const rc = read("controllers/reportController.js");
  assert.match(rc, /SELECT date, to_char\(date,'YYYY-MM-DD'\) AS date_iso FROM expenses/);
  assert.match(rc, /toIsoDateDhaka\(cur\.rows\[0\]\.date\)/);
  assert.doesNotMatch(rc, /periodKeyOf\(String\(cur\.rows\[0\]\.date\)\.slice\(0,10\)\)/);
});

test("admin-app.js parses ISO timestamps for Expiring Today/Yesterday & 7 Days filters and fixes Hotspot KPI mapping", () => {
  const appJs = read("public/js/admin-app.js");
  assert.match(appJs, /new Intl\.DateTimeFormat\('en-CA', \{ timeZone: 'Asia\/Dhaka'/);
  assert.match(appJs, /'total-users':\{value:counts\.activeSubscribers\?\?counts\.totalUsers/);
  assert.match(appJs, /'active-users':\{value:counts\.onlineNow\?\?counts\.activeUsers/);
  assert.match(appJs, /'expired-users':\{value:counts\.unusedVouchers\?\?0/);
  assert.doesNotMatch(appJs, /view-hotspot-webhook.*15000/);
});

test("rbac-sidebar.js does not overwrite admin-app.js Support/Staff loaders and matches OLT/HR RBAC parity", () => {
  const rbacJs = read("public/js/rbac-sidebar.js");
  assert.match(rbacJs, /if\(typeof window\.loadSupportTickets!=='function'\)\s*window\.loadSupportTickets=/);
  assert.match(rbacJs, /if\(!hadStaffLoader\)\s*window\.loadStaffManagement=/);
  assert.match(rbacJs, /if\(!hadStaffLoader&&form&&!form\.dataset\.rbacSubmitBound\)/);
  assert.match(rbacJs, /href\.startsWith\('\/admin\/hr\/'\)/);

  for (const viewPath of ["views/admin.ejs", "views/partials/admin-shell-open.ejs"]) {
    const html = read(viewPath);
    assert.match(html, /data-rbac-roles="super_admin,tenant_admin,admin"[\s\S]{0,300}device_list/);
  }
});

test("Hotspot clean 8-menu parity, working kick routes, and Accounts Revenue redirects", () => {
  const expectedHrefs = [
    "/admin/hotspot/dashboard",
    "/admin/hotspot/users/all",
    "/admin/hotspot/users/active",
    "/admin/hotspot/profiles",
    "/admin/hotspot/server-profiles",
    "/admin/hotspot/vouchers/generate",
    "/admin/hotspot/vouchers/manage",
    "/admin/settings/hotspot-portal"
  ];
  for (const viewPath of ["views/admin.ejs", "views/partials/admin-shell-open.ejs"]) {
    const html = read(viewPath);
    const hsStart = html.indexOf('data-key="hotspot">Hotspot</span>');
    const ulStart = html.indexOf('<ul class="submenu">', hsStart);
    const ulEnd = html.indexOf("</ul>", ulStart);
    const hsBlock = html.slice(ulStart, ulEnd);
    const found = [...hsBlock.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(found, expectedHrefs, `${viewPath} must contain the exact 8 Hotspot sub-items`);
  }
  const hotspotRoutes = read("routes/hotspotRoutes.js");
  assert.match(hotspotRoutes, /router\.post\("\/active\/disconnect",controller\.kick\)/);
  assert.match(hotspotRoutes, /router\.post\("\/users\/kick",controller\.kick\)/);
  const server = read("server.js");
  assert.match(server, /app\.get\("\/admin\/reports\/hotspot-revenue"[\s\S]{0,120}res\.redirect\(302,"\/admin\/accounts#revenue"\)/);
  assert.match(server, /app\.get\("\/admin\/hotspot\/sales"[\s\S]{0,120}res\.redirect\(302,"\/admin\/accounts#revenue"\)/);
});

test("Remote router diagnostic removed, sessionId validated, public connection-requests rate-limited, and write-CTEs tenant-scoped", () => {
  const remoteRoutes = read("routes/remoteRouterRoutes.js");
  assert.doesNotMatch(remoteRoutes, /REMOTE_ROUTER_DIAG/);
  assert.match(remoteRoutes, /Number\.isSafeInteger\(sid\)/);

  const publicRoutes = read("routes/publicRoutes.js");
  assert.match(publicRoutes, /router\.post\("\/connection-requests",rateLimiter\.publicPayment,connectionRequestController\.submitConnectionRequest\)/);

  const { scopeSqlForTenant } = require("../services/tenantSqlScope");
  const scopedWriteCte = scopeSqlForTenant(
    "WITH target AS (SELECT id FROM customers WHERE status='expired') UPDATE customers SET status='left' WHERE id IN (SELECT id FROM target)",
    7
  );
  assert.match(scopedWriteCte, /tenant_id = 7[\s\S]*UPDATE customers SET status='left' WHERE tenant_id = 7 AND/);
});
