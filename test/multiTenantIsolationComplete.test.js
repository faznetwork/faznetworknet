"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const tenantContext = require("../services/tenantContext");
const { scopeSqlForTenant, TENANT_SCOPED_TABLES } = require("../services/tenantSqlScope");
const { requireRole, normalizeRole } = require("../middleware/rbac");
const saasTenantService = require("../services/saasTenantService");
const routerStatusProber = require("../services/routerStatusProber");

test("1. Tenant owner activates as tenant_admin (ISP Admin), never super_admin, and RBAC blocks root-only routes", async () => {
  assert.equal(normalizeRole("tenant_admin"), "tenant_admin");
  assert.equal(normalizeRole("isp_admin"), "tenant_admin");

  let insertedSql = "";
  const fakeDb = {
    async withTransaction(fn) {
      return fn({
        async query(sql, params = []) {
          if (sql.includes("FROM tenant_invitations ti")) {
            return {
              rows: [{
                id: 1,
                tenant_id: 2,
                email: "owner@ridingisp.com",
                expires_at: new Date(Date.now() + 3600_000).toISOString(),
                accepted_at: null,
                slug: "ridingisp",
                name: "Riding ISP",
                tenant_status: "pending_invite"
              }]
            };
          }
          if (sql.includes("SELECT id FROM admin_users")) return { rows: [] };
          if (sql.includes("INSERT INTO admin_users")) {
            insertedSql = sql;
            return { rows: [{ id: 55, username: params[0], email: params[1], role: "tenant_admin", tenant_id: params[3] }] };
          }
          if (sql.includes("UPDATE tenant_invitations")) return { rows: [] };
          if (sql.includes("UPDATE tenants SET status = 'active'")) {
            return { rows: [{ id: 2, slug: "ridingisp", name: "Riding ISP", status: "active" }] };
          }
          throw new Error("Unexpected SQL: " + sql);
        }
      });
    }
  };

  const accepted = await saasTenantService.acceptTenantInvite(
    { token: "valid-token-1234567890", username: "riding_owner", password: "StrongPassword#2026" },
    { db: fakeDb }
  );
  assert.match(insertedSql, /'tenant_admin'/);
  assert.ok(!insertedSql.includes("'super_admin'"), "Tenant owner must NEVER be created as super_admin");
  assert.equal(accepted.adminUser.role, "tenant_admin");

  // RBAC: tenant_admin IS allowed on workspace admin routes (['super_admin', 'admin'])
  // and workspace owner routes (['super_admin', 'tenant_admin'])
  const makeReq = (role, tenantId = 2, originalUrl = "/api/customers") => ({
    originalUrl,
    tenantId,
    session: { isAdmin: true, role, tenantId, adminUser: "riding_owner" }
  });
  const runGuard = (guard, req) => new Promise((resolve) => {
    let statusCode = 200;
    let body = null;
    const res = {
      status(c) { statusCode = c; return this; },
      json(b) { body = b; resolve({ allowed: false, statusCode, body }); return this; }
    };
    guard(req, res, () => resolve({ allowed: true, statusCode: 200, body: null }));
  });

  const adminGuard = requireRole(["super_admin", "admin"]);
  const settingsGuard = requireRole(["super_admin", "tenant_admin"]);
  const rootPlatformGuard = requireRole(["super_admin"]);

  assert.equal((await runGuard(adminGuard, makeReq("tenant_admin", 2, "/api/customers"))).allowed, true);
  assert.equal((await runGuard(settingsGuard, makeReq("tenant_admin", 2, "/api/settings/general"))).allowed, true);
  assert.equal((await runGuard(rootPlatformGuard, makeReq("tenant_admin", 2, "/api/settings/brand-assets"))).allowed, true);

  const rootSaasCheck = await runGuard(rootPlatformGuard, makeReq("tenant_admin", 2, "/api/saas/tenants"));
  assert.equal(rootSaasCheck.allowed, false);
  assert.equal(rootSaasCheck.statusCode, 403);

  const rootVpnCheck = await runGuard(rootPlatformGuard, makeReq("tenant_admin", 2, "/api/vpn/clients"));
  assert.equal(rootVpnCheck.allowed, false);
  assert.equal(rootVpnCheck.statusCode, 403);

  // Cross-tenant session mismatch is blocked with 403 TENANT_SESSION_MISMATCH
  const crossTenantReq = {
    originalUrl: "/api/customers",
    tenantId: 1,
    session: { isAdmin: true, role: "tenant_admin", tenantId: 2, adminUser: "riding_owner" }
  };
  const crossCheck = await runGuard(adminGuard, crossTenantReq);
  assert.equal(crossCheck.allowed, false);
  assert.equal(crossCheck.statusCode, 403);
  assert.equal(crossCheck.body.code, "TENANT_SESSION_MISMATCH");
});

test("2. scopeSqlForTenant strictly isolates SELECT, JOIN, CTE, FOR UPDATE, INSERT, UPDATE, and DELETE across all core tables", () => {
  const coreTables = [
    "customers", "router_devices", "packages", "pops", "resellers",
    "network_devices", "olt_onu_inventory", "transactions", "pgw_checkout_sessions",
    "staff_cash_handovers", "ipdr_session_logs", "connection_requests",
    "support_tickets", "inventory_items", "inventory_movements", "admin_users",
    "hotspot_portal_settings", "hotspot_vouchers", "expenses"
  ];
  for (const tbl of coreTables) {
    assert.ok(TENANT_SCOPED_TABLES.has(tbl), `${tbl} must be in TENANT_SCOPED_TABLES`);
  }

  // SELECT with alias + JOIN
  const q1 = scopeSqlForTenant(
    "SELECT c.id, p.name FROM customers c LEFT JOIN pops p ON p.id = c.pop_id WHERE c.status = 'active'",
    2
  );
  assert.match(q1, /FROM \(SELECT \* FROM customers WHERE tenant_id = 2\) c/);
  assert.match(q1, /LEFT JOIN \(SELECT \* FROM pops WHERE tenant_id = 2\) p/);

  // SELECT without alias
  const q2 = scopeSqlForTenant("SELECT COUNT(*) FROM transactions WHERE LOWER(status) = 'paid'", 2);
  assert.match(q2, /FROM \(SELECT \* FROM transactions WHERE tenant_id = 2\) AS transactions WHERE/);

  // CTE (dashboard businessOverview style)
  const q3 = scopeSqlForTenant(
    "WITH paid AS (SELECT SUM(t.amount) FROM transactions t WHERE t.status = 'paid') SELECT * FROM paid",
    2
  );
  assert.match(q3, /FROM \(SELECT \* FROM transactions WHERE tenant_id = 2\) t/);

  // SELECT ... FOR UPDATE (must NOT wrap table in subquery, must inject WHERE tenant_id = 2)
  const q4 = scopeSqlForTenant("SELECT * FROM inventory_items WHERE id=$1 FOR UPDATE", 2);
  assert.ok(!q4.includes("(SELECT * FROM inventory_items"), "FOR UPDATE must not use subquery");
  assert.match(q4, /WHERE tenant_id = 2 AND \(id=\$1\) FOR UPDATE/);

  // FOR UPDATE with JOINs: every JOINed tenant table must be scoped too,
  // via its ON clause (never WHERE — that would break LEFT JOIN semantics).
  // PGW bill-payment path: LEFT JOIN LATERAL over packages.
  const q4a = scopeSqlForTenant(
    "SELECT c.id, p.duration_months FROM customers c LEFT JOIN LATERAL (SELECT p.duration_months FROM packages p WHERE LOWER(p.profile_name) = LOWER(c.profile) ORDER BY p.id ASC LIMIT 1) p ON TRUE WHERE c.id = $1 FOR UPDATE OF c",
    2
  );
  assert.match(q4a, /FROM \(SELECT \* FROM packages WHERE tenant_id = 2\) p WHERE/);
  assert.match(q4a, /WHERE c\.tenant_id = 2 AND \(c\.id = \$1\) FOR UPDATE OF c/);
  // Reseller renew path: INNER + LEFT JOINs with an OR in the ON clause —
  // the OR body must be parenthesised so AND binds after it.
  const q4b = scopeSqlForTenant(
    "SELECT c.id, COALESCE(pkg.price,c.monthly_bill) AS charge, pu.caller_id FROM customers c INNER JOIN pops p ON p.id=c.pop_id AND p.reseller_id=$2 LEFT JOIN packages pkg ON LOWER(pkg.plan_name)=LOWER(c.package_name) OR LOWER(pkg.profile_name)=LOWER(c.profile) LEFT JOIN pppoe_users pu ON LOWER(pu.username)=LOWER(c.username) WHERE c.id=$1 AND c.pop_id=ANY($3::bigint[]) ORDER BY pkg.id ASC LIMIT 1 FOR UPDATE OF c",
    2
  );
  assert.match(q4b, /ON \(p\.id=c\.pop_id AND p\.reseller_id=\$2\) AND p\.tenant_id = 2 LEFT JOIN/);
  assert.match(q4b, /ON \(LOWER\(pkg\.plan_name\)=LOWER\(c\.package_name\) OR LOWER\(pkg\.profile_name\)=LOWER\(c\.profile\)\) AND pkg\.tenant_id = 2 LEFT JOIN/);
  assert.match(q4b, /ON \(LOWER\(pu\.username\)=LOWER\(c\.username\)\) AND pu\.tenant_id = 2 WHERE/);
  assert.match(q4b, /WHERE c\.tenant_id = 2 AND \(c\.id=\$1 AND c\.pop_id=ANY\(\$3::bigint\[\]\)\) ORDER BY/);
  // Multi-table FOR UPDATE OF stays lockable: joined tables keep base-table form.
  const q4c = scopeSqlForTenant(
    "SELECT p.id FROM public.pops p INNER JOIN public.pop_hotspot_bindings b ON b.pop_id=p.id WHERE p.id=$1 FOR UPDATE OF p,b",
    2
  );
  assert.ok(!q4c.includes("(SELECT * FROM pops"), "FOR UPDATE OF must keep base tables");
  assert.ok(!q4c.includes("(SELECT * FROM pop_hotspot_bindings"), "FOR UPDATE OF must keep joined base tables");
  assert.match(q4c, /ON \(b\.pop_id=p\.id\) AND b\.tenant_id = 2 WHERE/);

  // INSERT without tenant_id -> auto-injects tenant_id = 2
  const q5 = scopeSqlForTenant("INSERT INTO packages (plan_name, price) VALUES ($1, $2) RETURNING *", 2);
  assert.equal(q5, "INSERT INTO packages (tenant_id, plan_name, price) VALUES (2, $1, $2) RETURNING *");

  // INSERT with explicit tenant_id -> left untouched
  const q6 = scopeSqlForTenant("INSERT INTO admin_users (username, tenant_id) VALUES ($1, $2)", 2);
  assert.equal(q6, "INSERT INTO admin_users (username, tenant_id) VALUES ($1, $2)");

  // UPDATE -> injects tenant_id = 2 into WHERE
  const q7 = scopeSqlForTenant("UPDATE customers SET status = $2 WHERE id = $1 RETURNING *", 2);
  assert.equal(q7, "UPDATE customers SET status = $2 WHERE tenant_id = 2 AND (id = $1) RETURNING *");

  // DELETE -> injects tenant_id = 2 into WHERE
  const q8 = scopeSqlForTenant("DELETE FROM router_devices WHERE id = $1", 2);
  assert.equal(q8, "DELETE FROM router_devices WHERE tenant_id = 2 AND (id = $1)");

  // String literals containing table names are never mangled
  const q9 = scopeSqlForTenant("SELECT 'FROM customers' AS label FROM packages WHERE name = 'customers'", 2);
  assert.ok(q9.includes("'FROM customers'"));
  assert.ok(q9.includes("'customers'"));
  assert.match(q9, /FROM \(SELECT \* FROM packages WHERE tenant_id = 2\) AS packages/);

  // DDL / system catalog queries are never modified
  const ddl = "ALTER TABLE customers ADD COLUMN IF NOT EXISTS foo TEXT";
  assert.equal(scopeSqlForTenant(ddl, 2), ddl);
});

test("3. Under tenantContext.run(2), routerStatusProber keeps a separate, empty snapshot — never Tenant 1 live status", () => {
  const snap = tenantContext.run(2, () => routerStatusProber.getRouterStatusSnapshot());
  // Tenant 2 has never been probed in this process: its own state starts
  // at "checking" with no data — it must never inherit tenant 1's router.
  assert.equal(snap.state, "checking");
  assert.equal(snap.online, null);
  assert.equal(snap.data, null);
});

test("4. Admin UI renders 'ISP Admin' badge for tenant_admin, shows all ISP sidebar menus, and hides root-only menus", () => {
  const html = fs.readFileSync(path.join(__dirname, "../views/admin.ejs"), "utf8");
  const rbacSidebarJs = fs.readFileSync(path.join(__dirname, "../public/js/rbac-sidebar.js"), "utf8");
  assert.ok(html.includes("currentRole === 'tenant_admin') ? 'ISP Admin'"), "Admin UI must show ISP Admin for tenant_admin");
  assert.match(html, /isRootTenant.*isSuperAdmin.*\/admin\/saas\/tenants/s, "SaaS Tenants menu must be gated to root super_admin");
  assert.match(html, /isRootTenant.*isSuperAdmin[\s\S]{0,650}\/admin\/vpn/, "VPN Server menu must be gated to root super_admin");
  assert.match(rbacSidebarJs, /allowedTopMenus=\(role==='super_admin'\|\|role==='tenant_admin'\)\?null/, "rbac-sidebar.js must not hide top ISP menus for tenant_admin");
  assert.ok(html.includes('data-rbac-roles="super_admin,tenant_admin"'), "Audit Logs must be visible to tenant_admin");
  assert.ok(html.includes('data-rbac-roles="super_admin,tenant_admin,admin"'), "User & Reseller / POP menus must be visible to tenant_admin");
  // Verify core ISP sidebar sections exist in views/admin.ejs
  for (const label of ["Reports", "Payments", "Settings", "Device List", "MikroTik Routers", "OLT Devices", "Hotspot", "Customers"]) {
    assert.ok(html.includes(label), `Admin sidebar must contain ${label}`);
  }
});

test("5. Authenticated tenant_admin (tenant_id=2) passes full RBAC + loadTenantScope chain on all ISP endpoints and is blocked on /api/saas/tenants", async () => {
  const { loadTenantScope, requireAdminOnly } = require("../middleware/tenantScope");
  const saasTenantController = require("../controllers/saasTenantController");

  const runChain = async (middlewares, originalUrl) => {
    const req = {
      method: "GET",
      originalUrl,
      path: originalUrl,
      tenantId: 2,
      isRootTenant: false,
      session: { isAdmin: true, role: "tenant_admin", tenantId: 2, adminUser: "rabbi1" }
    };
    let statusCode = 200;
    let body = null;
    let passed = false;
    const res = {
      status(c) { statusCode = c; return this; },
      json(b) { body = b; return this; }
    };
    let idx = 0;
    const next = async () => {
      if (idx >= middlewares.length) {
        passed = true;
        return;
      }
      const mw = middlewares[idx++];
      await mw(req, res, next);
    };
    await next();
    return { passed, statusCode, body, tenantScope: req.tenantScope };
  };

  const ispEndpoints = [
    { url: "/api/customers", chain: [requireRole(["super_admin", "admin", "staff"]), loadTenantScope] },
    { url: "/api/dashboard/stats", chain: [requireRole(["super_admin", "admin", "staff"])] },
    { url: "/api/packages", chain: [requireRole(["super_admin", "admin"]), loadTenantScope] },
    { url: "/api/pops", chain: [requireRole(["super_admin", "admin", "reseller"]), loadTenantScope, requireAdminOnly] },
    { url: "/api/mikrotik/devices", chain: [requireRole(["super_admin", "admin"])] },
    { url: "/api/payments/transactions", chain: [requireRole(["super_admin", "admin"])] },
    { url: "/api/settings/general", chain: [requireRole(["super_admin", "tenant_admin"])] },
    { url: "/api/settings/brand-assets", chain: [requireRole(["super_admin"])] },
    { url: "/api/inventory", chain: [requireRole(["super_admin", "admin", "staff"])] },
    { url: "/api/resellers", chain: [requireRole(["super_admin", "admin"]), loadTenantScope] }
  ];

  for (const ep of ispEndpoints) {
    const result = await runChain(ep.chain, ep.url);
    assert.equal(result.passed, true, `tenant_admin should be authorized on ${ep.url} (got ${result.statusCode}: ${JSON.stringify(result.body)})`);
    assert.notEqual(result.statusCode, 403, `${ep.url} must not return 403`);
    assert.notEqual(result.body?.message, "Tenant access is not authorized.");
  }

  // Root-only SaaS endpoint MUST be blocked with 403
  const saasRes = await runChain([requireRole(["super_admin"]), saasTenantController.requireRootTenant], "/api/saas/tenants");
  assert.equal(saasRes.passed, false);
  assert.equal(saasRes.statusCode, 403);
});

test("6. P0/P1 Total Isolation: tenant_id=2 gets zero Root env/WhatsApp/SMS/Brand/Webhook leaks", async () => {
  const emailService = require("../services/emailService");
  const whatsappService = require("../services/whatsappService");
  const brandMedia = require("../controllers/brandMediaController");
  const db = require("../db");

  // 1. Resend env fallback is blocked for tenant_id=2 even if RESEND_API_KEY is set
  const prevResend = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = "re_root_secret_should_never_leak";
  try {
    const t2Key = tenantContext.run(2, () => emailService.resolveResendApiKey({}));
    assert.equal(t2Key.apiKey, "");
    assert.equal(t2Key.source, "none");
    const t1Key = tenantContext.run(1, () => emailService.resolveResendApiKey({}));
    assert.equal(t1Key.source, "env");
  } finally {
    if (prevResend === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = prevResend;
  }

  // 2. Tenant 2 gets its own WhatsApp session state — disconnected and
  // unlinked until it links its own device. It never sees tenant 1's
  // socket, QR, or account, and there is no `isolated` fake-status field:
  // per-tenant WhatsApp is real now, not a blocked placeholder.
  const waStatus = await tenantContext.run(2, () => whatsappService.getStatusSnapshot());
  assert.equal(waStatus.connected, false);
  assert.equal(waStatus.isLinked, false);
  assert.equal(waStatus.qrDataUrl, null);
  assert.equal(waStatus.account, null);
  assert.equal(waStatus.isolated, undefined);
  const waSend = await tenantContext.run(2, () => whatsappService.sendMessage({ to: "01700000000", message: "test" }));
  assert.equal(waSend.skipped, true);
  assert.equal(waSend.isolated, undefined);
  assert.match(waSend.reason, /not linked/i);

  // 3. All 26+ newly scoped tables + app_settings redirect are isolated in tenantSqlScope
  const newlyScopedTables = [
    "sms_delivery_logs", "sms_notification_log", "email_outbox", "notification_templates",
    "broadcast_logs", "broadcast_recipients", "brand_assets", "admin_audit_logs",
    "automation_call_requests", "customer_usage_daily", "network_observations",
    "reseller_billing_accounts", "reseller_ledger_entries", "pppoe_live_sessions"
  ];
  for (const tbl of newlyScopedTables) {
    assert.ok(TENANT_SCOPED_TABLES.has(tbl), `${tbl} must be in TENANT_SCOPED_TABLES`);
    const q = scopeSqlForTenant(`SELECT * FROM ${tbl} LIMIT 10`, 2);
    assert.match(q, new RegExp(`FROM \\(SELECT \\* FROM ${tbl} WHERE tenant_id = 2\\)`));
  }
  const appSettingsRead = scopeSqlForTenant("SELECT key, value FROM app_settings WHERE key = 'sms_api_key'", 2);
  assert.match(appSettingsRead, /FROM \(SELECT key, value, updated_at FROM tenant_settings WHERE tenant_id = 2\) AS app_settings/);

  // 4. Writing brand_assets as tenant_id=2 writes with tenant_id=2 and ON CONFLICT (tenant_id, slot)
  const originalQuery = db.query;
  const captured = [];
  db.query = async (sql, params) => {
    captured.push({ sql, params });
    return { rows: [] };
  };
  try {
    await tenantContext.run(2, () => brandMedia.saveBrandAsset("logo", "image/png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
    assert.equal(captured.length, 1);
    assert.match(captured[0].sql, /ON CONFLICT \(tenant_id, slot\)/);
    assert.equal(captured[0].params[0], 2);
    assert.equal(captured[0].params[1], "logo");
  } finally {
    db.query = originalQuery;
  }
});

test("7. GROUP BY primary-key functional dependency, webhook_settings parameter casting, and settings/general with 0 routers", async () => {
  // 1. Resellers & POPs GROUP BY p.id, r.id keep base tables and inject qualified WHERE tenant_id = 2
  const resellerSql = scopeSqlForTenant(
    "SELECT r.id, r.name, COUNT(p.id) AS pop_count FROM resellers r LEFT JOIN pops p ON p.reseller_id = r.id GROUP BY r.id ORDER BY r.name ASC",
    2
  );
  assert.ok(!resellerSql.includes("(SELECT * FROM resellers"), "GROUP BY r.id must keep resellers as base table for PK functional dependency");
  assert.match(resellerSql, /WHERE r\.tenant_id = 2/);
  assert.match(resellerSql, /LEFT JOIN \(SELECT \* FROM pops WHERE tenant_id = 2\) p/);

  const popSql = scopeSqlForTenant(
    "SELECT p.id, p.reseller_id, r.name AS reseller_name, COUNT(c.id) AS cust_cnt FROM pops p LEFT JOIN resellers r ON r.id = p.reseller_id LEFT JOIN customers c ON c.pop_id = p.id WHERE p.reseller_id IS NOT NULL GROUP BY p.id, r.id",
    2
  );
  assert.ok(!popSql.includes("(SELECT * FROM pops"), "GROUP BY p.id must keep pops as base table");
  assert.ok(!popSql.includes("(SELECT * FROM resellers"), "GROUP BY r.id must keep resellers as base table");
  assert.match(popSql, /p\.tenant_id = 2/);
  assert.match(popSql, /\(r\.tenant_id IS NULL OR r\.tenant_id = 2\)/);
  assert.match(popSql, /LEFT JOIN \(SELECT \* FROM customers WHERE tenant_id = 2\) c/);

  // 2. webhookSettingsService casts $1::smallint, $1::integer cleanly
  const whSrc = fs.readFileSync(path.join(__dirname, "../services/webhookSettingsService.js"), "utf8");
  assert.match(whSrc, /VALUES\(\$1::smallint,\s*\$1::integer,/);
});

test("8. hrController ORDER BY fix, forEachActiveTenant isolation, emailWorker tenant switch, and per-tenant UNIQUE migration", async () => {
  // 1. hrController.js has valid template interpolation (no escaped \${order})
  const hrSrc = fs.readFileSync(path.join(__dirname, "../controllers/hrController.js"), "utf8");
  assert.ok(!hrSrc.includes("\\${order}"), "hrController.js must not have escaped \\${order}");
  assert.ok(hrSrc.includes("ORDER BY ${order} LIMIT 2000"));

  // 2. forEachActiveTenant isolates errors per tenant and switches tenantContext.getCurrentTenantId()
  const seen = [];
  const res = await tenantContext.forEachActiveTenant(
    async (tid) => {
      seen.push(tenantContext.getCurrentTenantId());
      if (tid === 2) throw new Error("Tenant 2 has no router");
      return `ok-${tid}`;
    },
    {
      db: {
        async query() {
          return {
            rows: [
              { id: 1, slug: "default", name: "Root", is_root: true },
              { id: 2, slug: "ridingisp", name: "Riding ISP", is_root: false },
              { id: 3, slug: "fastnet", name: "FastNet", is_root: false }
            ]
          };
        }
      }
    }
  );
  assert.deepEqual(seen, [1, 2, 3]);
  assert.equal(res[0].ok, true);
  assert.equal(res[1].ok, false);
  assert.equal(res[2].ok, true);

  // 3. emailWorker.js switches tenantContext per job.tenant_id
  const workerSrc = fs.readFileSync(path.join(__dirname, "../services/emailWorker.js"), "utf8");
  assert.match(workerSrc, /tenantContext\.run\(jobTenantId/);

  // 4. db/init.js exports syncMultiTenantUniqueConstraints covering all 14 tenant tables
  const initMod = require("../db/init");
  assert.equal(typeof initMod.syncMultiTenantUniqueConstraints, "function");
  const initSrc = fs.readFileSync(path.join(__dirname, "../db/init.js"), "utf8");
  for (const idx of [
    "brand_assets_slot_key",
    "uq_customers_tenant_username",
    "uq_packages_tenant_plan_name",
    "uq_router_devices_tenant_name",
    "uq_resellers_tenant_username",
    "uq_admin_users_tenant_username_ci",
    "uq_hotspot_vouchers_tenant_live_username_ci",
    "uq_pppoe_users_tenant_username",
    "uq_ip_pools_tenant_device_name",
    "uq_notification_templates_tenant_event_channel",
    "uq_hr_departments_tenant_name_ci",
    "uq_hr_employees_tenant_code",
    "idx_whatsapp_sessions_tenant",
    "idx_whatsapp_socket_lease_tenant",
    "idx_whatsapp_connection_events_tenant"
  ]) {
    assert.ok(initSrc.includes(idx), `db/init.js must include ${idx}`);
  }
});
