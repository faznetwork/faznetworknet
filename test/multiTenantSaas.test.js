"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");

const tenantContext = require("../services/tenantContext");
const { classifyHost, createTenantResolver, invalidateTenantCache } = require("../middleware/tenantResolver");
const saasTenantService = require("../services/saasTenantService");
const saasTenantController = require("../controllers/saasTenantController");
const { checkTenantQuota } = require("../services/tenantQuotaService");
const { runTenantExpiration } = require("../jobs/tenantExpirationCron");
const appSettings = require("../services/appSettings");
const db = require("../db");

test("host classification resolves isp_site, shared saas_app, dev hosts, and fails closed on arbitrary subdomains", () => {
  const root1 = classifyHost("faznetwork.com", "faznetwork.com");
  assert.equal(root1.kind, "root");
  assert.equal(root1.hostMode, "isp_site");
  assert.equal(classifyHost("www.faznetwork.com", "faznetwork.com").hostMode, "isp_site");
  assert.equal(classifyHost("api.faznetwork.com", "faznetwork.com").hostMode, "isp_site");

  const saasHost = classifyHost("isp.faznetwork.com", "faznetwork.com");
  assert.equal(saasHost.kind, "saas_app");
  assert.equal(saasHost.hostMode, "saas_app");

  assert.equal(classifyHost("localhost:3000", "faznetwork.com").kind, "root");
  assert.equal(classifyHost("faznetwork.onrender.com", "faznetwork.com").kind, "root");

  const sub = classifyHost("speednet.faznetwork.com", "faznetwork.com");
  assert.equal(sub.kind, "disabled_subdomain");

  const custom = classifyHost("billing.alpha-isp.net", "faznetwork.com");
  assert.equal(custom.kind, "disabled_subdomain");
});

test("tenantResolver enforces session-authoritative tenant_id on isp.faznetwork.com and blocks unknown subdomains (404)", async () => {
  invalidateTenantCache();
  const futureDate = new Date(Date.now() + 10 * 86400 * 1000).toISOString();
  const pastDate = new Date(Date.now() - 10 * 86400 * 1000).toISOString();
  const graceDate = new Date(Date.now() - 2 * 86400 * 1000).toISOString();

  const tenantsById = {
    1: { id: 1, slug: "default", name: "Root", is_root: true, status: "active" },
    2: { id: 2, slug: "activeisp", name: "Active ISP", is_root: false, status: "active", expires_at: futureDate },
    3: { id: 3, slug: "suspendedisp", name: "Suspended ISP", is_root: false, status: "suspended", expires_at: futureDate },
    4: { id: 4, slug: "expiredisp", name: "Expired ISP", is_root: false, status: "active", expires_at: pastDate },
    6: { id: 6, slug: "graceisp", name: "Grace ISP", is_root: false, status: "active", expires_at: graceDate },
    7: { id: 7, slug: "lateisp", name: "Late ISP", is_root: false, status: "suspended", expires_at: pastDate },
    5: { id: 5, slug: "pendingisp", name: "Pending ISP", is_root: false, status: "pending_invite", expires_at: futureDate }
  };

  const fakeDb = {
    async query(sql, params = []) {
      if (sql.includes("WHERE id = $1")) {
        const t = tenantsById[Number(params[0])];
        return { rows: t ? [t] : [] };
      }
      return { rows: [tenantsById[1]] };
    }
  };

  const mw = createTenantResolver({ db: fakeDb, baseDomain: "faznetwork.com" });

  function runMiddleware(host, path = "/admin", session = null) {
    return new Promise((resolve) => {
      const req = { headers: { host, accept: "application/json" }, path, originalUrl: path, session: session || {} };
      const res = {
        locals: {},
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(obj) { this.body = obj; resolve({ nextCalled: false, req, res }); return this; },
        render(view, data) { this.body = { view, data }; resolve({ nextCalled: false, req, res }); return this; }
      };
      mw(req, res, () => {
        resolve({ nextCalled: true, req, res, ctxTenantId: tenantContext.getTenantId() });
      });
    });
  }

  // Shared SaaS host resolves cleanly and keeps authenticated session tenant_id=2
  const okSaasAnon = await runMiddleware("isp.faznetwork.com", "/login");
  assert.equal(okSaasAnon.nextCalled, true);
  assert.equal(okSaasAnon.req.hostMode, "saas_app");

  const okActive = await runMiddleware("isp.faznetwork.com", "/admin", { isAdmin: true, tenantId: 2 });
  assert.equal(okActive.nextCalled, true);
  assert.equal(okActive.req.tenantId, 2);
  assert.equal(okActive.ctxTenantId, 2);

  // Arbitrary subdomains and custom domains fail closed (404)
  const unknownRes = await runMiddleware("ghost.faznetwork.com", "/admin");
  assert.equal(unknownRes.nextCalled, false);
  assert.equal(unknownRes.res.statusCode, 404);
  assert.equal(unknownRes.res.body.code, "TENANT_NOT_FOUND");

  const customRes = await runMiddleware("billing.customisp.net", "/admin");
  assert.equal(customRes.nextCalled, false);
  assert.equal(customRes.res.statusCode, 404);

  const suspendedRes = await runMiddleware("isp.faznetwork.com", "/admin", { isAdmin: true, tenantId: 3 });
  assert.equal(suspendedRes.nextCalled, false);
  assert.equal(suspendedRes.res.statusCode, 403);
  assert.equal(suspendedRes.res.body.code, "TENANT_SUSPENDED");

  const expiredRes = await runMiddleware("isp.faznetwork.com", "/admin", { isAdmin: true, tenantId: 4 });
  assert.equal(expiredRes.nextCalled, false);
  assert.equal(expiredRes.res.statusCode, 403);
  assert.equal(expiredRes.res.body.code, "TENANT_EXPIRED");

  const graceRes = await runMiddleware("isp.faznetwork.com", "/admin", { isAdmin: true, tenantId: 6 });
  assert.equal(graceRes.nextCalled, true);
  const lateBilling = await runMiddleware("isp.faznetwork.com", "/admin/billing-plan", { isAdmin: true, tenantId: 7 });
  assert.equal(lateBilling.nextCalled, true);
  const lateAdmin = await runMiddleware("isp.faznetwork.com", "/admin", { isAdmin: true, tenantId: 7 });
  assert.equal(lateAdmin.nextCalled, false);
  assert.equal(lateAdmin.res.body.code, "TENANT_SUSPENDED");

  const pendingBlocked = await runMiddleware("isp.faznetwork.com", "/admin", { isAdmin: true, tenantId: 5 });
  assert.equal(pendingBlocked.nextCalled, false);
  assert.equal(pendingBlocked.res.statusCode, 403);
  assert.equal(pendingBlocked.res.body.code, "TENANT_PENDING_INVITE");

  const pendingInviteAllowed = await runMiddleware("isp.faznetwork.com", "/accept-tenant-invite", { isAdmin: true, tenantId: 5 });
  assert.equal(pendingInviteAllowed.nextCalled, true);
  assert.equal(pendingInviteAllowed.req.tenantId, 5);
});

test("tenantResolver fails CLOSED on lookup error: 503, never an unscoped next()", async () => {
  invalidateTenantCache();
  const failingDb = {
    async query(sql) {
      if (sql.includes("WHERE id = $1")) throw new Error("connection refused");
      return { rows: [{ id: 1, slug: "default", name: "Root", is_root: true, status: "active" }] };
    }
  };
  const mw = createTenantResolver({ db: failingDb, baseDomain: "faznetwork.com" });
  function runMiddleware(host, path, session) {
    return new Promise((resolve) => {
      const req = { headers: { host, accept: "application/json" }, path, originalUrl: path, session: session || {} };
      const res = {
        locals: {},
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(obj) { this.body = obj; resolve({ nextCalled: false, req, res }); return this; },
        render(view, data) { this.body = { view, data }; resolve({ nextCalled: false, req, res }); return this; }
      };
      mw(req, res, () => resolve({ nextCalled: true, req, res }));
    });
  }
  const failed = await runMiddleware("isp.faznetwork.com", "/admin", { isAdmin: true, tenantId: 2 });
  assert.equal(failed.nextCalled, false);
  assert.equal(failed.res.statusCode, 503);
  assert.equal(failed.res.body.code, "TENANT_LOOKUP_FAILED");
  const health = await runMiddleware("isp.faznetwork.com", "/healthz", { isAdmin: true, tenantId: 2 });
  assert.equal(health.nextCalled, true);
});

test("createAndInviteTenant sets 30-day default expiry, sends invite email, resends, accepts, and renews +30d", async () => {
  const state = {
    tenants: [],
    invitations: [],
    adminUsers: [],
    payments: [],
    settings: [],
    pops: [],
    emails: []
  };

  const fakeClient = {
    async query(sql, params = []) {
      if (sql.includes("INSERT INTO tenants")) {
        const row = {
          id: state.tenants.length + 2,
          slug: params[0],
          name: params[1],
          owner_email: params[2],
          subdomain: params[0],
          custom_domain: params[3],
          is_root: false,
          status: "pending_invite",
          plan_id: params[4],
          plan_name: params[5],
          monthly_fee: params[6],
          max_customers: params[7],
          max_routers: params[8],
          vpn_client_id: params[9],
          expires_at: params[10]
        };
        state.tenants.push(row);
        return { rows: [row] };
      }
      if (sql.includes("INSERT INTO tenant_settings")) {
        const key = sql.includes("'public_base_url'") ? "public_base_url" : "company_name";
        state.settings.push({ tenant_id: params[0], key, value: params[1] });
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO pops")) {
        state.pops.push({ tenant_id: params[0], name: "FAZ Main (Direct)", status: "active" });
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO tenant_invitations")) {
        const inv = {
          id: state.invitations.length + 1,
          tenant_id: params[0],
          email: params[1],
          token_hash: params[2],
          expires_at: params[3],
          accepted_at: null
        };
        state.invitations.push(inv);
        return { rows: [inv] };
      }
      if (sql.includes("SELECT * FROM tenants WHERE id = $1 FOR UPDATE")) {
        const t = state.tenants.find((x) => x.id === params[0]);
        return { rows: t ? [t] : [] };
      }
      if (sql.includes("UPDATE tenant_invitations SET expires_at = NOW()")) {
        for (const inv of state.invitations) {
          if (inv.tenant_id === params[0] && !inv.accepted_at) inv.expires_at = new Date(Date.now() - 1000).toISOString();
        }
        return { rows: [] };
      }
      if (sql.includes("FROM tenant_invitations ti")) {
        const inv = state.invitations.find((x) => x.token_hash === params[0]);
        if (!inv) return { rows: [] };
        const t = state.tenants.find((x) => x.id === inv.tenant_id);
        return { rows: [{ ...inv, slug: t.slug, name: t.name, tenant_status: t.status }] };
      }
      if (sql.includes("SELECT id FROM admin_users WHERE LOWER(username)")) {
        const dup = state.adminUsers.find((u) => u.username.toLowerCase() === String(params[0]).toLowerCase());
        return { rows: dup ? [dup] : [] };
      }
      if (sql.includes("INSERT INTO admin_users")) {
        const u = {
          id: state.adminUsers.length + 10,
          username: params[0],
          email: params[1],
          password_hash: params[2],
          role: "super_admin",
          tenant_id: params[3]
        };
        state.adminUsers.push(u);
        return { rows: [u] };
      }
      if (sql.includes("UPDATE tenant_invitations SET accepted_at = NOW()")) {
        const inv = state.invitations.find((x) => x.id === params[0]);
        if (inv) inv.accepted_at = new Date().toISOString();
        return { rows: [] };
      }
      if (sql.includes("UPDATE tenants SET status = 'active'")) {
        const t = state.tenants.find((x) => x.id === params[0]);
        if (t) t.status = "active";
        return { rows: [t] };
      }
      if (sql.includes("SET expires_at = GREATEST(expires_at, NOW())")) {
        const t = state.tenants.find((x) => x.id === params[0]);
        const days = Number(params[1]);
        const base = Math.max(Date.now(), new Date(t.expires_at).getTime());
        t.expires_at = new Date(base + days * 86400 * 1000).toISOString();
        t.status = params[2];
        return { rows: [t] };
      }
      if (sql.includes("INSERT INTO tenant_subscription_payments")) {
        const pay = { id: state.payments.length + 1, tenant_id: params[0], amount: params[1], days_added: params[2], note: params[3] };
        state.payments.push(pay);
        return { rows: [pay] };
      }
      throw new Error("Unexpected SQL: " + sql);
    }
  };

  const fakeDb = {
    async withTransaction(fn) { return fn(fakeClient); },
    async query(sql, params) { return fakeClient.query(sql, params); }
  };
  const fakeEmail = {
    async sendEmail(msg) {
      state.emails.push(msg);
      return { success: true, id: "msg-1" };
    }
  };
  const req = { protocol: "https", headers: { host: "platform-saas.com" } };

  // 1. Create & Invite (default 30 days)
  const created = await saasTenantService.createAndInviteTenant(
    { name: "Alpha Fiber", slug: "alphafiber", owner_email: "owner@alphafiber.com", plan_name: "Pro", monthly_fee: 3000, max_customers: 200, max_routers: 3 },
    req,
    { db: fakeDb, emailService: fakeEmail }
  );
  assert.equal(created.emailSent, true);
  // Direct customers use pop_id=NULL; tenant creation seeds no direct POP.
  assert.equal(state.pops.length, 0);
  // ...and defaults its public base URL to its own subdomain, so PGW
  // callbacks and signed links resolve to this tenant's host, not root.
  const seededBase = state.settings.find((s) => s.key === "public_base_url");
  assert.ok(seededBase, "public_base_url must be seeded at tenant creation");
  assert.equal(seededBase.value, "https://platform-saas.com");
  assert.equal(created.tenant.status, "pending_invite");
  assert.match(created.inviteUrl, /^https:\/\/platform-saas\.com\/accept-tenant-invite\?token=/);
  const daysFromNow = (new Date(created.tenant.expires_at).getTime() - Date.now()) / 86400000;
  assert.ok(daysFromNow > 29 && daysFromNow <= 31, "Default validity should be ~30 days");

  // 2. Resend Invite invalidates old token & issues a new one
  const resent = await saasTenantService.resendTenantInvite(created.tenant.id, req, { db: fakeDb, emailService: fakeEmail });
  assert.equal(resent.emailSent, true);
  assert.equal(state.emails.length, 2);

  // 3. Accept Invite activates tenant & hashes password
  const token = new URL(resent.inviteUrl).searchParams.get("token");
  const accepted = await saasTenantService.acceptTenantInvite(
    { token, username: "alpha_admin", password: "StrongPassword#2026" },
    { db: fakeDb }
  );
  assert.equal(accepted.tenant.status, "active");
  assert.equal(accepted.adminUser.tenant_id, created.tenant.id);
  assert.equal(await bcrypt.compare("StrongPassword#2026", state.adminUsers[0].password_hash), true);

  // 4. Renew +30 days extends expires_at & records payment
  const beforeExp = new Date(accepted.tenant.expires_at).getTime();
  const renewed = await saasTenantService.renewTenant(
    created.tenant.id,
    { days: 30, amount: 3000, note: "Monthly invoice #1", actorUserId: 1 },
    { db: fakeDb }
  );
  const afterExp = new Date(renewed.tenant.expires_at).getTime();
  assert.ok(afterExp - beforeExp >= 29 * 86400 * 1000);
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].days_added, 30);
});

test("legacy direct POP boot migration clears references and never re-seeds", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { scopeSqlForTenant } = require("../services/tenantSqlScope");
  const init = require("../db/init");
  assert.equal(typeof init.syncDirectPopPerTenant, "function", "boot sync must export syncDirectPopPerTenant");
  const initSrc = fs.readFileSync(path.join(__dirname, "../db/init.js"), "utf8");
  assert.match(initSrc, /SET pop_id=NULL/);
  assert.match(initSrc, /DELETE FROM public\.pops p WHERE p\.reseller_id IS NULL AND p\.name='FAZ Main \(Direct\)'/);
  assert.doesNotMatch(initSrc, /SELECT t\.id, 'FAZ Main \(Direct\)'/);
  assert.match(initSrc, /await syncDirectPopPerTenant\(\);/);
  const migration = fs.readFileSync(path.join(__dirname, "../db/migrations/20261030_pop_reseller_architecture.sql"), "utf8");
  assert.match(migration, /uq_pops_direct_name_per_tenant/);
  assert.doesNotMatch(migration, /uq_pops_primary_direct_name/);
  // The owner-create fallback query runs inside the tenant's ALS context
  // as SELECT ... FOR UPDATE, so the rewriter injects the tenant condition
  // into WHERE (FOR UPDATE queries never wrap the table in a subquery).
  const fallback = scopeSqlForTenant(
    "SELECT id,reseller_id,status,pppoe_enabled,pppoe_ip_pool FROM pops WHERE reseller_id IS NULL AND name='FAZ Main (Direct)' AND status='active' ORDER BY id ASC LIMIT 1 FOR UPDATE",
    2
  );
  assert.match(fallback, /FROM pops WHERE tenant_id = 2 AND \(reseller_id IS NULL AND name='FAZ Main \(Direct\)' AND status='active'\)/);
});

test("tenant_settings isolation, quota enforcement, root-only SaaS guard, and auto-expiry cron work strictly", async (t) => {
  // 1. Settings isolation between Root (tenant 1) and Child (tenant 2)
  t.mock.method(db, "query", async (sql, params = []) => {
    if (sql.includes("FROM tenant_settings WHERE tenant_id=$1")) {
      return {
        rows: [
          { key: "company_name", value: "Child Net ISP" },
          { key: "pgw_enabled", value: "true" }
        ]
      };
    }
    if (sql.includes("FROM app_settings")) {
      return {
        rows: [
          { key: "company_name", value: "Root FAZ" },
          { key: "pgw_bkash_app_secret", value: "ROOT_SECRET_MUST_NOT_LEAK" }
        ]
      };
    }
    return { rows: [] };
  });

  appSettings.invalidate("all");
  const rootBrand = await tenantContext.runWithTenant({ tenantId: 1, isRoot: true, slug: "default" }, () =>
    appSettings.getAllSettings()
  );
  const childBrand = await tenantContext.runWithTenant({ tenantId: 2, isRoot: false, slug: "childnet" }, () =>
    appSettings.getAllSettings()
  );
  assert.equal(rootBrand.company_name, "Root FAZ");
  assert.equal(childBrand.company_name, "Child Net ISP");
  assert.equal(childBrand.pgw_bkash_app_secret, "", "Root PGW secret must never leak to child tenant");

  // 2. Quota enforcement
  const quotaDb = {
    async query(sql) {
      if (sql.includes("FROM tenants")) {
        return { rows: [{ id: 2, is_root: false, status: "active", max_customers: 100, max_routers: 2 }] };
      }
      if (sql.includes("FROM customers")) return { rows: [{ total: 100 }] };
      if (sql.includes("FROM router_devices")) return { rows: [{ total: 2 }] };
      return { rows: [] };
    }
  };
  const custQuota = await checkTenantQuota("customers", { tenantId: 2, db: quotaDb });
  assert.equal(custQuota.allowed, false);
  assert.equal(custQuota.code, "TENANT_CUSTOMER_QUOTA_EXCEEDED");

  const routerQuota = await checkTenantQuota("routers", { tenantId: 2, db: quotaDb });
  assert.equal(routerQuota.allowed, false);
  assert.equal(routerQuota.code, "TENANT_ROUTER_QUOTA_EXCEEDED");

  // 3. Root-only SaaS guard blocks non-root tenants
  let guardStatus = 200;
  let guardBody = null;
  let nextCalled = false;
  saasTenantController.requireRootTenant(
    { tenantId: 2, isRootTenant: false },
    { status(c) { guardStatus = c; return this; }, json(b) { guardBody = b; return this; } },
    () => { nextCalled = true; }
  );
  assert.equal(nextCalled, false);
  assert.equal(guardStatus, 403);
  assert.equal(guardBody.code, "ROOT_TENANT_ONLY");

  // 4. Dunning ladder: T-3 warning email; suspend only after +7 grace
  const sentWarnings = [];
  const cronResult = await runTenantExpiration({
    skipLock: true,
    emailSvc: { async sendEmail(m) { sentWarnings.push(m); return { success: true }; } },
    whatsappSend: async () => ({ success: true }),
    query: async (sql, params = []) => {
      if (sql.includes("INSERT INTO tenant_billing_events")) return { rows: [{ id: 1 }] };
      if (sql.includes("FROM tenants t")) {
        return { rows: [
          { id: 8, name: "Warn ISP", slug: "warnisp", owner_email: "warn@isp.com", plan_name: "Basic", status: "active", expires_at: new Date(Date.now() + 2 * 86400 * 1000).toISOString() },
          { id: 9, name: "Late ISP", slug: "lateisp", owner_email: "late@isp.com", plan_name: "Basic", status: "active", expires_at: new Date(Date.now() - 8 * 86400 * 1000).toISOString() }
        ] };
      }
      if (sql.includes("SET expiry_warned_at = NOW()")) return { rows: [] };
      if (sql.includes("SET status = 'suspended'")) return { rows: [{ id: params[0] }] };
      return { rows: [] };
    }
  });
  assert.equal(cronResult.warned, 2);
  assert.equal(cronResult.suspended, 1);
  assert.equal(sentWarnings.length, 2);
  assert.equal(sentWarnings[0].to, "warn@isp.com");
});

test("5. Dynamic SaaS Plans CRUD, plan-to-tenant auto-fill, public signup request & 1-click approval", async () => {
  const saasPlanService = require("../services/saasPlanService");
  const plans = [];
  const signupRequests = [];
  const tenants = [];
  const invitations = [];
  const emails = [];

  const mockDb = {
    async query(sql, params = []) {
      if (sql.includes("INSERT INTO saas_plans")) {
        const row = {
          id: plans.length + 1,
          slug: params[0],
          name: params[1],
          name_bn: params[2],
          min_customers: params[3],
          max_customers: params[4],
          max_routers: params[5],
          monthly_price: Number(params[6]),
          validity_days: params[7],
          is_trial: params[8],
          is_custom: params[9],
          features_json: JSON.parse(params[10]),
          sort_order: params[11],
          is_active: params[12]
        };
        plans.push(row);
        return { rows: [row] };
      }
      if (sql.includes("SELECT * FROM saas_plans WHERE id = $1")) {
        const p = plans.find((x) => x.id === params[0]);
        return { rows: p ? [p] : [] };
      }
      if (sql.includes("SELECT * FROM saas_plans")) {
        return { rows: plans.filter((p) => !sql.includes("is_active = TRUE") || p.is_active) };
      }
      if (sql.includes("UPDATE saas_plans")) {
        const p = plans.find((x) => x.id === params[0]);
        if (!p) return { rows: [] };
        p.name = params[2];
        p.monthly_price = Number(params[7]);
        p.max_customers = params[5];
        return { rows: [p] };
      }
      if (sql.includes("FROM tenants WHERE LOWER(slug)")) {
        const dup = tenants.find((t) => t.slug.toLowerCase() === String(params[0]).toLowerCase());
        return { rows: dup ? [dup] : [] };
      }
      if (sql.includes("FROM saas_signup_requests WHERE LOWER(desired_slug)")) {
        const dup = signupRequests.find((r) => r.desired_slug.toLowerCase() === String(params[0]).toLowerCase() && r.status === "pending");
        return { rows: dup ? [dup] : [] };
      }
      if (sql.includes("INSERT INTO saas_signup_requests")) {
        const reqRow = {
          id: signupRequests.length + 1,
          isp_name: params[0],
          desired_slug: params[1],
          owner_name: params[2],
          owner_email: params[3],
          owner_phone: params[4],
          plan_id: params[5],
          status: "pending",
          notes: params[6]
        };
        signupRequests.push(reqRow);
        return { rows: [reqRow] };
      }
      if (sql.includes("FROM saas_signup_requests r") && sql.includes("WHERE r.id = $1")) {
        const r = signupRequests.find((x) => x.id === params[0]);
        if (!r) return { rows: [] };
        const p = plans.find((x) => x.id === r.plan_id) || {};
        return {
          rows: [{
            ...r,
            plan_name: p.name,
            plan_monthly_price: p.monthly_price,
            plan_max_customers: p.max_customers,
            plan_max_routers: p.max_routers,
            plan_validity_days: p.validity_days,
            plan_is_trial: p.is_trial
          }]
        };
      }
      if (sql.includes("UPDATE saas_signup_requests") && sql.includes("status = 'approved'")) {
        const r = signupRequests.find((x) => x.id === params[0]);
        if (r) { r.status = "approved"; r.tenant_id = params[1]; }
        return { rows: [r] };
      }
      if (sql.includes("INSERT INTO tenants")) {
        const t = {
          id: tenants.length + 2,
          slug: params[0],
          name: params[1],
          owner_email: params[2],
          plan_id: params[4],
          plan_name: params[5],
          monthly_fee: Number(params[6]),
          max_customers: params[7],
          max_routers: params[8],
          expires_at: params[10],
          status: "pending_invite"
        };
        tenants.push(t);
        return { rows: [t] };
      }
      if (sql.includes("INSERT INTO tenant_settings") || sql.includes("INSERT INTO tenant_invitations")) {
        if (sql.includes("tenant_invitations")) invitations.push({ tenant_id: params[0], email: params[1] });
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO pops")) {
        // Tenant creation seeds the tenant's own canonical direct POP.
        return { rows: [] };
      }
      throw new Error("Unexpected SQL in SaaS plan test: " + sql);
    },
    async withTransaction(fn) {
      return fn({ query: this.query.bind(this) });
    }
  };

  // 1. Create a paid tier plan
  const starterPlan = await saasPlanService.createPlan(
    { slug: "tier-20-120", name: "20-120 Customers", name_bn: "২০-১২০ গ্রাহক", min_customers: 20, max_customers: 120, max_routers: 3, monthly_price: 500, validity_days: 30, is_trial: false, features: ["PPPoE", "Hotspot", "OLT"] },
    { db: mockDb }
  );
  assert.equal(starterPlan.validity_days, 30);
  assert.equal(starterPlan.max_customers, 120);

  // 2. Public ISP submits a signup request selecting the paid plan
  const signupReq = await saasPlanService.createSignupRequest(
    { isp_name: "Starlink BD", desired_slug: "starlinkbd", owner_name: "Tanvir Ahmed", owner_email: "tanvir@starlinkbd.com", owner_phone: "01711000000", plan_id: starterPlan.id },
    { db: mockDb }
  );
  assert.equal(signupReq.status, "pending");
  assert.equal(signupReq.desired_slug, "starlinkbd");

  // 3. Duplicate pending slug is rejected with 409
  await assert.rejects(
    saasPlanService.createSignupRequest(
      { isp_name: "Other ISP", desired_slug: "starlinkbd", owner_name: "Test", owner_email: "x@y.com", plan_id: starterPlan.id },
      { db: mockDb }
    ),
    (err) => err.statusCode === 409 && err.code === "SLUG_TAKEN"
  );

  // 4. 1-click Approve & Send Invite auto-fills plan quotas (120 customers, 3 routers, 30 days) and emails owner
  const approved = await saasPlanService.approveSignupRequest(
    signupReq.id,
    { actorUserId: 1, req: { protocol: "https", headers: { host: "platform.example.com" } } },
    { db: mockDb, emailService: { async sendEmail(m) { emails.push(m); return { success: true }; } } }
  );
  assert.equal(approved.request.status, "approved");
  assert.equal(approved.tenant.plan_id, starterPlan.id);
  assert.equal(approved.tenant.max_customers, 120);
  assert.equal(approved.tenant.max_routers, 3);
  assert.equal(approved.emailSent, true);
  assert.equal(emails.length, 1);
  assert.equal(emails[0].to, "tanvir@starlinkbd.com");
});

// P1-18: a DB provisioned from schema.sql alone (or a boot where the
// tenant-column sync is skipped) must still have tenant_id on the OLT,
// backup, network and payment tables, or every scoped query on them fails
// with 42703. The boot sync stays as a backstop for existing databases.
test("schema.sql declares tenant_id on OLT, backup, network and payment tables", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const schema = fs.readFileSync(path.join(__dirname, "..", "db", "schema.sql"), "utf8");
  const tables = [
    "router_config_backups",
    "olt_onu_inventory",
    "olt_outage_events",
    "network_discovery_sources",
    "network_discovery_runs",
    "network_observations",
    "network_topology_links",
    "transactions",
    "payment_webhook_quarantine",
    "mfs_sms_inbox",
    "pgw_checkout_sessions"
  ];
  for (const table of tables) {
    const start = schema.indexOf("CREATE TABLE IF NOT EXISTS " + table + " (");
    assert.ok(start !== -1, "schema.sql must create " + table);
    const end = schema.indexOf(");", start);
    const block = schema.slice(start, end);
    assert.match(block, /tenant_id INTEGER NOT NULL DEFAULT 1/, table + " must declare tenant_id in its CREATE TABLE");
    assert.ok(schema.includes("idx_" + table + "_tenant_id"), table + " must have a tenant index");
  }
  const init = fs.readFileSync(path.join(__dirname, "..", "db", "init.js"), "utf8");
  assert.match(init, /tenant_id INTEGER NOT NULL DEFAULT 1,\r?\n\s+olt_device_id/, "syncOltOutageTable DDL must declare tenant_id");
  const wallet = fs.readFileSync(path.join(__dirname, "..", "migrations", "20261206_customer_wallet.sql"), "utf8");
  assert.doesNotMatch(wallet, /tenant_id INTEGER NOT NULL DEFAULT/);
  assert.match(wallet, /tenant_id INTEGER NOT NULL,/, "customer_wallet_transactions migration must declare tenant_id");
});

test("Phase 2 2-domain homepage split: faznetwork.com is Owner ISP only, isp.faznetwork.com is SaaS landing", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const ejs = require("ejs");
  const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

  const indexSrc = read("views/index.ejs");
  const headerSrc = read("views/partials/public-header.ejs");
  const footerSrc = read("views/partials/public-footer.ejs");
  const serverSrc = read("server.js");

  assert.ok(!indexSrc.includes('id="saasHighlight"'), "views/index.ejs must not contain #saasHighlight");
  assert.ok(!headerSrc.includes("/saas-pricing"), "public-header must not link /saas-pricing");
  assert.ok(!footerSrc.includes("/saas-pricing"), "public-footer must not link /saas-pricing");

  assert.match(serverSrc, /if\s*\(req\.hostMode\s*===\s*"isp_site"\)\s*return\s*res\.redirect\(302,\s*resolveSaasLandingUrl\(\)\)/);
  assert.match(serverSrc, /if\s*\(req\.tenantClassification\?\.kind\s*===\s*"saas_app"\)\s*\{\s*return\s*saasTenantController\.renderSaasPricingPage\(req,\s*res\);/s);

  const ispHtml = await ejs.renderFile(path.resolve(__dirname, "../views/index.ejs"), {
    title: "FAZ NETWORK",
    officeAddress: "Dhaka",
    helpline: "01700000000",
    canonicalUrl: "https://faznetwork.com",
    packages: [],
    error: null,
    success: null,
    currentPath: "/",
    hostMode: "isp_site",
    isRootTenant: true,
    brandSettings: { company_name: "FAZ NETWORK" }
  });
  assert.ok(!ispHtml.includes("saasHighlight"));
  assert.ok(ispHtml.includes("hotspotPurchaseModal"));

  const saasHtml = await ejs.renderFile(path.resolve(__dirname, "../views/saas-pricing.ejs"), {
    plans: [{ id: 1, name: "Starter", monthly_price: 500, validity_days: 30, min_customers: 20, max_customers: 120, max_routers: 3, is_trial: false, is_custom: false, features_json: [] }],
    baseDomain: "faznetwork.com",
    hostMode: "saas_app",
    isRootTenant: true,
    brandSettings: { company_name: "FAZ NETWORK" }
  });
  assert.ok(saasHtml.includes('href="/login"'));
  assert.ok(!saasHtml.includes('href="/reseller/login"'));
  assert.ok(saasHtml.includes('id="saasPlansGrid"'));
  assert.ok(!saasHtml.includes("hotspotPurchaseModal"));
  assert.ok(!saasHtml.includes('href="/packages"'));
});

test("createAndInviteTenant auto-generates slug when omitted and uses canonical APP_BASE_URL", async (t) => {
  const prevAppBase = process.env.APP_BASE_URL;
  process.env.APP_BASE_URL = "https://isp.faznetwork.com";
  t.after(() => {
    if (prevAppBase === undefined) delete process.env.APP_BASE_URL;
    else process.env.APP_BASE_URL = prevAppBase;
  });
  const fakeDb = {
    async withTransaction(fn) {
      return fn({
        async query(sql, params) {
          if (sql.includes("INSERT INTO tenants")) {
            return { rows: [{ id: 12, slug: params[0], name: params[1], owner_email: params[2], plan_name: params[5], max_customers: params[7], max_routers: params[8], expires_at: params[10], status: "pending_invite" }] };
          }
          return { rows: [] };
        }
      });
    }
  };
  const out = await saasTenantService.createAndInviteTenant(
    { name: "Metro Fiber", owner_email: "owner@metrofiber.example" },
    null,
    { db: fakeDb, emailService: { sendEmail: async () => ({ success: true }) } }
  );
  assert.match(out.tenant.slug, /^metro-fiber-[a-f0-9]{6}$/);
  assert.match(out.inviteUrl, /^https:\/\/isp\.faznetwork\.com\/accept-tenant-invite\?token=/);
});

test("shared saas_app login returns 409 disambiguation when username/phone collides across tenants", async (t) => {
  const prevSecret = process.env.CUSTOMER_SESSION_SECRET;
  process.env.CUSTOMER_SESSION_SECRET = "test-customer-secret";
  delete require.cache[require.resolve("../controllers/customerSelfCareController")];
  t.after(() => {
    if (prevSecret === undefined) delete process.env.CUSTOMER_SESSION_SECRET;
    else process.env.CUSTOMER_SESSION_SECRET = prevSecret;
    delete require.cache[require.resolve("../controllers/customerSelfCareController")];
  });
  const bcrypt = require("bcryptjs");
  const rbacAuth = require("../controllers/rbacAuthController");
  const selfCare = require("../controllers/customerSelfCareController");
  const secretHash = await bcrypt.hash("secret", 4);
  t.mock.method(db, "query", async (sql) => {
    if (String(sql).includes("FROM admin_users u")) {
      return {
        rows: [
          { id: 1, username: "ops", tenant_id: 1, tenant_name: "Root ISP", status: "active", password_hash: secretHash },
          { id: 2, username: "ops", tenant_id: 2, tenant_name: "Alpha ISP", status: "active", password_hash: secretHash }
        ]
      };
    }
    if (String(sql).includes("FROM customers c")) {
      return {
        rows: [
          { id: 10, username: "rahim", tenant_id: 1, tenant_name: "Root ISP" },
          { id: 20, username: "rahim", tenant_id: 3, tenant_name: "Beta ISP" }
        ]
      };
    }
    return { rows: [] };
  });

  const adminRes = {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    render(v, d) { this.body = { v, d }; return this; }
  };
  await rbacAuth.login({
    hostMode: "saas_app",
    tenantId: 1,
    headers: { accept: "application/json" },
    body: { username: "ops", password: "secret" }
  }, adminRes);
  assert.equal(adminRes.statusCode, 409);
  assert.equal(adminRes.body.requires_tenant_selection, true);
  assert.equal(adminRes.body.accounts.length, 2);

  const custRes = {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }
  };
  await selfCare.login({
    hostMode: "saas_app",
    tenantId: 1,
    ip: "127.0.0.1",
    body: { type: "pppoe", identifier: "rahim", password: "secret" }
  }, custRes);
  assert.equal(custRes.statusCode, 409);
  assert.equal(custRes.body.requires_tenant_selection, true);
  assert.equal(custRes.body.tenants.length, 2);
});

test("BP-08: is_trial plans are rejected in creation, reactivation, signup, approval, and self-service billing", async () => {
  const saasPlanService = require("../services/saasPlanService");
  const saasBillingService = require("../services/saasBillingService");

  const legacyTrialPlan = {
    id: 99,
    slug: "trial-14d",
    name: "14-Day Free Trial",
    monthly_price: 0,
    validity_days: 14,
    max_customers: 120,
    max_routers: 2,
    is_trial: true,
    is_custom: false,
    is_active: false
  };
  const mockDb = {
    async query(sql, params = []) {
      if (sql.includes("FROM saas_plans WHERE id = $1 AND is_active = TRUE AND is_trial = FALSE")) {
        return { rows: [] };
      }
      if (sql.includes("FROM saas_plans WHERE id = $1 AND is_trial = FALSE")) {
        return { rows: [] };
      }
      if (sql.includes("FROM saas_plans WHERE id = $1")) {
        return { rows: Number(params[0]) === 99 ? [legacyTrialPlan] : [] };
      }
      if (sql.includes("FROM saas_signup_requests WHERE LOWER(desired_slug)")) {
        return { rows: [] };
      }
      if (sql.includes("FROM tenants WHERE LOWER(slug)")) {
        return { rows: [] };
      }
      if (sql.includes("FROM saas_signup_requests r")) {
        return {
          rows: [{
            id: 501,
            isp_name: "Legacy Trial ISP",
            desired_slug: "legacy-trial-isp",
            owner_name: "Owner",
            owner_email: "owner@legacytrial.com",
            plan_id: 99,
            status: "pending",
            plan_is_trial: true
          }]
        };
      }
      if (sql.includes("FROM tenants WHERE id = $1")) {
        return { rows: [{ id: 7, name: "Legacy Tenant", is_root: false, plan_id: 99, plan_name: "Standard", monthly_fee: 500, max_customers: 120, max_routers: 3 }] };
      }
      return { rows: [] };
    },
    async withTransaction(fn) {
      return fn({ query: this.query.bind(this) });
    }
  };

  await assert.rejects(
    saasPlanService.createPlan({ slug: "new-trial", name: "Free Trial", monthly_price: 0, is_trial: true }, { db: mockDb }),
    (err) => err.statusCode === 400 && err.code === "TRIAL_PLAN_DISABLED"
  );

  await assert.rejects(
    saasPlanService.updatePlan(99, { slug: "trial-14d", name: "14-Day Free Trial", monthly_price: 0, is_active: true }, { db: mockDb }),
    (err) => err.statusCode === 400 && err.code === "TRIAL_PLAN_DISABLED"
  );

  await assert.rejects(
    saasPlanService.createSignupRequest({ isp_name: "Test ISP", owner_name: "Owner", owner_email: "owner@test.com", plan_id: 99 }, { db: mockDb }),
    (err) => err.statusCode === 400
  );

  await assert.rejects(
    saasPlanService.approveSignupRequest(501, { actorUserId: 1 }, { db: mockDb }),
    (err) => err.statusCode === 400 && err.code === "TRIAL_PLAN_DISABLED"
  );

  await assert.rejects(
    saasBillingService.createInvoice(7, 99, { db: mockDb }),
    (err) => err.statusCode === 400 && err.code === "PLAN_UNAVAILABLE"
  );
});

test("trial-7d: allowed on brand-new ISP signup with 10-customer/1-router/7-day limits, blocks duplicates, and blocked in self-service renewal", async () => {
  const saasPlanService = require("../services/saasPlanService");
  const saasBillingService = require("../services/saasBillingService");

  const trial7d = {
    id: 7,
    slug: "trial-7d",
    name: "7-Day Free Trial",
    monthly_price: 0,
    validity_days: 7,
    min_customers: 1,
    max_customers: 10,
    max_routers: 1,
    is_trial: true,
    is_custom: false,
    is_active: true
  };
  let existingTrialCount = 0;
  let capturedInviteInput = null;
  const mockDb = {
    async query(sql, params = []) {
      if (sql.includes("FROM saas_plans WHERE id = $1")) return { rows: Number(params[0]) === 7 ? [trial7d] : [] };
      if (sql.includes("FROM saas_signup_requests WHERE LOWER(desired_slug)")) return { rows: [] };
      if (sql.includes("FROM tenants WHERE LOWER(slug)")) return { rows: [] };
      if (sql.includes("FROM tenants WHERE LOWER(owner_email)")) return { rows: [] };
      if (sql.includes("FROM tenants WHERE id = $1")) return { rows: [{ id: 12, is_root: false, monthly_fee: 0, plan_id: 7 }] };
      if (sql.includes("FROM saas_signup_requests r") && sql.includes("p.is_trial = TRUE")) {
        return { rows: existingTrialCount > 0 ? [{ id: 1 }] : [] };
      }
      if (sql.includes("INSERT INTO saas_signup_requests")) {
        existingTrialCount++;
        return { rows: [{ id: 700, isp_name: params[0], desired_slug: params[1], owner_name: params[2], owner_email: params[3], owner_phone: params[4], plan_id: params[5], status: "pending" }] };
      }
      if (sql.includes("FROM saas_signup_requests r") && sql.includes("WHERE r.id = $1")) {
        return { rows: [{ id: 700, isp_name: "New ISP", desired_slug: "new-isp", owner_name: "Owner", owner_email: "new@isp.com", plan_id: 7, status: "pending", plan_slug: "trial-7d", plan_name: "7-Day Free Trial", plan_is_trial: true }] };
      }
      if (sql.includes("UPDATE saas_signup_requests")) {
        return { rows: [{ id: 700, status: "approved", tenant_id: 12 }] };
      }
      return { rows: [] };
    },
    async withTransaction(fn) { return fn({ query: this.query.bind(this) }); }
  };

  const reqRow = await saasPlanService.createSignupRequest(
    { isp_name: "New ISP", desired_slug: "new-isp", owner_name: "Owner", owner_email: "new@isp.com", owner_phone: "01712345678", plan_id: 7 },
    { db: mockDb }
  );
  assert.equal(reqRow.plan_id, 7);

  // Duplicate trial request for same email/phone is blocked
  await assert.rejects(
    saasPlanService.createSignupRequest(
      { isp_name: "New ISP 2", desired_slug: "new-isp-2", owner_name: "Owner", owner_email: "new@isp.com", owner_phone: "01712345678", plan_id: 7 },
      { db: mockDb }
    ),
    (err) => err.statusCode === 409 && err.code === "TRIAL_ALREADY_USED"
  );

  // Approval enforces 10 customers, 1 router, 7 days, status='trial'
  const approved = await saasPlanService.approveSignupRequest(
    700,
    { actorUserId: 1 },
    {
      db: mockDb,
      saasTenantService: {
        async createAndInviteTenant(input) {
          capturedInviteInput = input;
          return { tenant: { id: 12, ...input }, emailSent: true };
        }
      }
    }
  );
  assert.equal(approved.request.status, "approved");
  assert.equal(capturedInviteInput.max_customers, 10);
  assert.equal(capturedInviteInput.max_routers, 1);
  assert.equal(capturedInviteInput.validity_days, 7);
  assert.equal(capturedInviteInput.status, "trial");

  // Self-service renewal/invoice on trial-7d is strictly forbidden
  await assert.rejects(
    saasBillingService.createInvoice(12, 7, { db: mockDb }),
    (err) => err.statusCode === 400 && err.code === "PLAN_UNAVAILABLE"
  );
});

test("submitSignupRequest dispatches non-blocking Root notification and still returns 201 on alert failure", async () => {
  const saasPlanService = require("../services/saasPlanService");
  const appSettingsService = require("../services/appSettings");
  const whatsappService = require("../services/whatsappService");
  const emailService = require("../services/emailService");
  const saasTenantController = require("../controllers/saasTenantController");

  const origCreate = saasPlanService.createSignupRequest;
  const origGetPlan = saasPlanService.getPlanById;
  const origGetSettings = appSettingsService.getAllSettings;
  const origSendWa = whatsappService.sendMessage;
  const origSendEmail = emailService.sendEmail;

  const waCalls = [];
  const emailCalls = [];

  saasPlanService.createSignupRequest = async (body) => ({
    id: 88,
    isp_name: body.isp_name,
    owner_name: body.owner_name,
    owner_phone: body.owner_phone,
    owner_email: body.owner_email,
    plan_id: 2,
    status: "pending"
  });
  saasPlanService.getPlanById = async () => ({ id: 2, name: "20-120 Customers" });
  appSettingsService.getAllSettings = async () => ({
    whatsapp_number: "01711223344",
    support_email: "root@faznetwork.com"
  });
  whatsappService.sendMessage = async (opts) => {
    waCalls.push(opts);
    throw new Error("whatsapp down");
  };
  emailService.sendEmail = async (opts) => {
    emailCalls.push(opts);
    throw new Error("smtp down");
  };

  try {
    const res = {
      statusCode: 200,
      payload: null,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.payload = b; return this; }
    };
    await saasTenantController.submitSignupRequest(
      {
        protocol: "https",
        headers: { host: "isp.faznetwork.com" },
        body: {
          isp_name: "Alpha Fiber",
          owner_name: "Karim",
          owner_phone: "01700000001",
          owner_email: "karim@alphafiber.net",
          plan_id: 2
        }
      },
      res
    );

    assert.equal(res.statusCode, 201);
    assert.equal(res.payload.success, true);

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(waCalls.length, 1);
    assert.equal(waCalls[0].tenantId, 1);
    assert.ok(waCalls[0].message.includes("Alpha Fiber"));
    assert.ok(waCalls[0].message.includes("/admin/saas/tenants"));
    assert.equal(emailCalls.length, 1);
    assert.equal(emailCalls[0].tenantId, 1);
    assert.equal(emailCalls[0].to, "root@faznetwork.com");
  } finally {
    saasPlanService.createSignupRequest = origCreate;
    saasPlanService.getPlanById = origGetPlan;
    appSettingsService.getAllSettings = origGetSettings;
    whatsappService.sendMessage = origSendWa;
    emailService.sendEmail = origSendEmail;
  }
});
