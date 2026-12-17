"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

test("1. Tenant context fails closed on invalid tenant_id and blocks unscoped queries on tenant tables", () => {
  const tenantContext = require("../services/tenantContext");
  const { scopeSqlForTenant, sqlTouchesTenantScopedTable } = require("../services/tenantSqlScope");
  const db = require("../db");

  for (const bad of [null, undefined, 0, -1, NaN, "abc", 1.5, "", {}]) {
    assert.throws(
      () => tenantContext.runWithTenant(bad, () => true),
      (err) => err && err.code === "INVALID_TENANT_ID",
      `runWithTenant(${JSON.stringify(bad)}) must fail closed`
    );
    assert.throws(
      () => scopeSqlForTenant("SELECT * FROM hotspot_vouchers", bad),
      (err) => err && err.code === "INVALID_TENANT_ID",
      `scopeSqlForTenant with ${JSON.stringify(bad)} must fail closed`
    );
  }

  // Outside ALS: no fabricated DEFAULT_CONTEXT; strict requireTenantId() fails closed
  assert.equal(tenantContext.getTenantContext(), null);
  assert.equal(tenantContext.getTenantStore(), undefined);
  assert.throws(() => tenantContext.requireTenantId(), (err) => err && err.code === "TENANT_CONTEXT_REQUIRED");

  // Unscoped DML against tenant-scoped table without ALS fails closed
  assert.equal(sqlTouchesTenantScopedTable("SELECT id FROM hotspot_vouchers"), true);
  assert.equal(sqlTouchesTenantScopedTable("SELECT id FROM tenants"), false);
  assert.equal(sqlTouchesTenantScopedTable("CREATE TABLE IF NOT EXISTS hotspot_vouchers(id int)"), false);
  assert.throws(
    () => db.applyTenantScope("SELECT id FROM hotspot_vouchers WHERE status='active'"),
    (err) => err && err.code === "TENANT_CONTEXT_REQUIRED"
  );

  // Explicit runUnscoped() permits legitimate system/boot queries
  const unscoped = tenantContext.runUnscoped(() => db.applyTenantScope("SELECT id FROM hotspot_vouchers"));
  assert.equal(unscoped, "SELECT id FROM hotspot_vouchers");

  // Non-tenant system table query (e.g., tenants lookup during resolver) works outside ALS
  assert.equal(db.applyTenantScope("SELECT * FROM tenants WHERE id = 1"), "SELECT * FROM tenants WHERE id = 1");

  // Valid tenant context strictly scopes SQL to that tenant
  const scoped = tenantContext.runWithTenant(7, () => db.applyTenantScope("SELECT id FROM hotspot_vouchers WHERE status='active'"));
  assert.match(scoped, /tenant_id\s*=\s*7/);
});

test("2. NULL-expiry MAC rows are NEVER expired or deleted on router snapshot absence", async () => {
  const { createHotspotExpirationCleanup } = require("../jobs/hotspotExpirationCleanup");
  const rows = [
    { id: 801, username: "AA:BB:CC:DD:EE:01", status: "active", expires_at: null, comment: "FAZ|DATA_ONLY", cleanup_status: "not_required", mac_address: "AA:BB:CC:DD:EE:01" },
    { id: 802, username: "AA:BB:CC:DD:EE:02", status: "pending_claim", expires_at: null, comment: "", cleanup_status: "not_required", mac_address: "AA:BB:CC:DD:EE:02" },
    { id: 803, username: "AA:BB:CC:DD:EE:03", status: "active", expires_at: new Date("2026-10-10T00:00:00.000Z"), comment: "", cleanup_status: "not_required", mac_address: "AA:BB:CC:DD:EE:03" }
  ];
  const calls = [];
  const database = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT id,username,status")) return { rows };
      return { rows: [] };
    }
  };
  const purged = [];
  const router = {
    async getHotspotExpirationSnapshot() { return { users: [], schedulerNames: [] }; },
    async cleanupExpiredHotspotUser(username) { purged.push(username); return { verified: true, alreadyAbsent: true }; }
  };
  const warnings = [];
  const run = createHotspotExpirationCleanup({
    db: database,
    mikrotikService: router,
    logger: { log() {}, warn(msg) { warnings.push(msg); }, error() {} },
    now: () => new Date("2026-10-11T12:00:00.000Z")
  });
  const result = await run();
  assert.equal(result.expired, 1, "only row 803 with valid past expires_at should expire");
  assert.equal(result.removed, 1);
  assert.deepEqual(purged, ["AA:BB:CC:DD:EE:03"], "NULL-expiry MAC rows 801 and 802 must never be purged");
  assert.ok(warnings.some((w) => w.includes("AA:BB:CC:DD:EE:01") && w.includes("expires_at IS NULL")));
  assert.ok(!calls.some((c) => c.sql.includes("status='expired'") && (c.params.includes(801) || c.params.includes(802))));
});

test("3. RBAC parity for /api/hotspot: super_admin, tenant_admin, admin write; staff read-only; reseller blocked", async () => {
  const { requireRole, requireStaffReadOnly } = require("../middleware/rbac");
  const serverSrc = read("server.js");
  assert.match(serverSrc, /app\.use\("\/api\/hotspot",\s*requireRole\(\["super_admin","tenant_admin","admin","staff"\]\),\s*requireStaffReadOnly,\s*hotspotRoutes\)/);

  const db = require("../db");
  const origQuery = db.query;
  db.query = async (sql) => {
    if (sql.includes("FROM resellers")) return { rows: [{ id: 55, status: "active" }] };
    return { rows: [] };
  };
  const guard = requireRole(["super_admin", "tenant_admin", "admin", "staff"]);
  const runChain = async ({ role, method = "GET", tenantId = 2, sessionTenantId = 2 }) => {
    const req = {
      method,
      originalUrl: "/api/hotspot/users",
      path: "/users",
      tenantId,
      session: role === "reseller"
        ? { isReseller: true, role: "reseller", resellerId: 55, tenantId: sessionTenantId, destroy(cb) { cb && cb(); } }
        : { isAdmin: true, role, tenantId: sessionTenantId }
    };
    let statusCode = 200;
    let body = null;
    let passed = false;
    const res = {
      clearCookie() {},
      status(c) { statusCode = c; return this; },
      json(b) { body = b; return this; }
    };
    await guard(req, res, () => {
      requireStaffReadOnly(req, res, () => { passed = true; });
    });
    return { statusCode, body, passed };
  };

  try {
    assert.equal((await runChain({ role: "super_admin", method: "POST", tenantId: 1, sessionTenantId: 1 })).passed, true);
    assert.equal((await runChain({ role: "tenant_admin", method: "POST", tenantId: 2, sessionTenantId: 2 })).passed, true);
    assert.equal((await runChain({ role: "admin", method: "POST", tenantId: 2, sessionTenantId: 2 })).passed, true);
    assert.equal((await runChain({ role: "staff", method: "GET", tenantId: 2, sessionTenantId: 2 })).passed, true);

    const staffWrite = await runChain({ role: "staff", method: "POST", tenantId: 2, sessionTenantId: 2 });
    assert.equal(staffWrite.passed, false);
    assert.equal(staffWrite.statusCode, 403);

    const resellerRead = await runChain({ role: "reseller", method: "GET", tenantId: 2, sessionTenantId: 2 });
    assert.equal(resellerRead.passed, false);
    assert.equal(resellerRead.statusCode, 403);

    const crossTenant = await runChain({ role: "tenant_admin", method: "GET", tenantId: 3, sessionTenantId: 2 });
    assert.equal(crossTenant.passed, false);
    assert.equal(crossTenant.statusCode, 403);
    assert.equal(crossTenant.body?.code, "TENANT_SESSION_MISMATCH");
  } finally {
    db.query = origQuery;
  }

  const rbacJs = read("public/js/rbac-sidebar.js");
  assert.ok(rbacJs.includes("'hotspot'"), "admin sidebar keys must include hotspot");
});

test("4. Active Sessions returns structured offline payload and UI shows offline banner", async () => {
  const hotspotController = require("../controllers/hotspotController");
  const mikrotikService = require("../services/mikrotikService");
  const origGetSessions = mikrotikService.getActiveHotspotSessions;
  mikrotikService.getActiveHotspotSessions = async () => { throw new Error("Router connection timed out"); };
  try {
    let statusCode = 200;
    let payload = null;
    const res = {
      status(c) { statusCode = c; return this; },
      json(b) { payload = b; return this; }
    };
    await hotspotController.active({}, res);
    assert.equal(statusCode, 200);
    assert.equal(payload.success, true);
    assert.equal(payload.offline, true);
    assert.equal(payload.routerAvailable, false);
    assert.deepEqual(payload.sessions, []);
    assert.deepEqual(payload.users, []);
    assert.match(payload.routerSyncWarning, /unreachable|timed out/i);
  } finally {
    mikrotikService.getActiveHotspotSessions = origGetSessions;
  }

  const earlyJs = read("public/js/admin-app-early.js");
  assert.ok(earlyJs.includes("hsActiveSessionsOfflineBanner"), "Active Sessions UI must render offline banner");
  assert.ok(earlyJs.includes("Router Offline"), "Active Sessions UI must show Router Offline badge");
});

test("5. Dead/duplicate Hotspot routes and settings aliases removed while keeping intentional 302 redirects", () => {
  const hotspotRoutes = read("routes/hotspotRoutes.js");
  for (const dead of ['"/manual-bind"', '"/users/create"', '"/users/update"', '"/generate"', '"/remove"']) {
    assert.ok(!hotspotRoutes.includes(dead), "dead hotspot route must be removed: " + dead);
  }
  assert.ok(hotspotRoutes.includes('"/users/remove"'), "actively used /users/remove must stay");

  const settingsRoutes = read("routes/settingsRoutes.js");
  for (const dead of ['"/website"', '"/hotspot-profile-settings"', '"/hotspot-engine"']) {
    assert.ok(!settingsRoutes.includes(dead), "dead settings alias must be removed: " + dead);
  }
  assert.ok(settingsRoutes.includes('"/hotspot-webhook"'), "live webhook settings route must stay");
  assert.ok(settingsRoutes.includes('"/hotspot-profiles"'), "live hotspot-profiles settings route must stay");

  const adminApp = read("public/js/admin-app.js");
  for (const dead of ["'/admin/hotspot/add-user'", "'/admin/hotspot/users/offline'"]) {
    assert.ok(!adminApp.includes(dead), "dead client SPA route must be removed: " + dead);
  }
  assert.ok(adminApp.includes("'/admin/hotspot/vouchers/cleanup'"), "deep-link cleanup route stays mapped");
  assert.ok(adminApp.includes("'/admin/hotspot/sales'"), "deep-link sales tab mapping stays intact");

  const serverSrc = read("server.js");
  assert.match(serverSrc, /app\.get\("\/admin\/hotspot\/sales".*res\.redirect\(302,"\/admin\/accounts#revenue"\)/);
  assert.match(serverSrc, /app\.get\("\/admin\/reports\/hotspot-revenue".*res\.redirect\(302,"\/admin\/accounts#revenue"\)/);
});
