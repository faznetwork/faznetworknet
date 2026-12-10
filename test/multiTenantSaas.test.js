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

test("host classification resolves root, subdomain, reserved hosts, and custom domains dynamically", () => {
  assert.equal(classifyHost("faznetwork.com", "faznetwork.com").kind, "root");
  assert.equal(classifyHost("www.faznetwork.com", "faznetwork.com").kind, "root");
  assert.equal(classifyHost("api.faznetwork.com", "faznetwork.com").kind, "root");
  assert.equal(classifyHost("localhost:3000", "faznetwork.com").kind, "root");
  assert.equal(classifyHost("faznetwork.onrender.com", "faznetwork.com").kind, "root");

  const sub = classifyHost("speednet.faznetwork.com", "faznetwork.com");
  assert.equal(sub.kind, "subdomain");
  assert.equal(sub.subdomain, "speednet");

  const custom = classifyHost("billing.alpha-isp.net", "faznetwork.com");
  assert.equal(custom.kind, "custom_domain");
  assert.equal(custom.customDomain, "billing.alpha-isp.net");
});

test("tenantResolver blocks unknown, suspended, and expired tenants while allowing invite bootstrap", async () => {
  invalidateTenantCache();
  const futureDate = new Date(Date.now() + 10 * 86400 * 1000).toISOString();
  const pastDate = new Date(Date.now() - 2 * 86400 * 1000).toISOString();

  const tenantsBySlug = {
    activeisp: { id: 2, slug: "activeisp", name: "Active ISP", is_root: false, status: "active", expires_at: futureDate },
    suspendedisp: { id: 3, slug: "suspendedisp", name: "Suspended ISP", is_root: false, status: "suspended", expires_at: futureDate },
    expiredisp: { id: 4, slug: "expiredisp", name: "Expired ISP", is_root: false, status: "active", expires_at: pastDate },
    pendingisp: { id: 5, slug: "pendingisp", name: "Pending ISP", is_root: false, status: "pending_invite", expires_at: futureDate }
  };

  const fakeDb = {
    async query(sql, params = []) {
      if (sql.includes("LOWER(subdomain)")) {
        const t = tenantsBySlug[String(params[0]).toLowerCase()];
        return { rows: t ? [t] : [] };
      }
      if (sql.includes("LOWER(custom_domain)")) {
        if (String(params[0]).toLowerCase() === "billing.customisp.net") {
          return { rows: [tenantsBySlug.activeisp] };
        }
        return { rows: [] };
      }
      return { rows: [{ id: 1, slug: "default", name: "Root", is_root: true, status: "active" }] };
    }
  };

  const mw = createTenantResolver({ db: fakeDb, baseDomain: "example-isp.com" });

  function runMiddleware(host, path = "/admin") {
    return new Promise((resolve) => {
      const req = { headers: { host, accept: "application/json" }, path, originalUrl: path };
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

  const okActive = await runMiddleware("activeisp.example-isp.com", "/admin");
  assert.equal(okActive.nextCalled, true);
  assert.equal(okActive.req.tenantId, 2);
  assert.equal(okActive.ctxTenantId, 2);

  const okCustom = await runMiddleware("billing.customisp.net", "/admin");
  assert.equal(okCustom.nextCalled, true);
  assert.equal(okCustom.req.tenantId, 2);

  const unknownRes = await runMiddleware("ghost.example-isp.com", "/admin");
  assert.equal(unknownRes.nextCalled, false);
  assert.equal(unknownRes.res.statusCode, 404);
  assert.equal(unknownRes.res.body.code, "TENANT_NOT_FOUND");

  const suspendedRes = await runMiddleware("suspendedisp.example-isp.com", "/admin");
  assert.equal(suspendedRes.nextCalled, false);
  assert.equal(suspendedRes.res.statusCode, 403);
  assert.equal(suspendedRes.res.body.code, "TENANT_SUSPENDED");

  const expiredRes = await runMiddleware("expiredisp.example-isp.com", "/admin");
  assert.equal(expiredRes.nextCalled, false);
  assert.equal(expiredRes.res.statusCode, 403);
  assert.equal(expiredRes.res.body.code, "TENANT_EXPIRED");

  const pendingBlocked = await runMiddleware("pendingisp.example-isp.com", "/admin");
  assert.equal(pendingBlocked.nextCalled, false);
  assert.equal(pendingBlocked.res.statusCode, 403);
  assert.equal(pendingBlocked.res.body.code, "TENANT_PENDING_INVITE");

  const pendingInviteAllowed = await runMiddleware("pendingisp.example-isp.com", "/accept-tenant-invite");
  assert.equal(pendingInviteAllowed.nextCalled, true);
  assert.equal(pendingInviteAllowed.req.tenantId, 5);
});

test("createAndInviteTenant sets 30-day default expiry, sends invite email, resends, accepts, and renews +30d", async () => {
  const state = {
    tenants: [],
    invitations: [],
    adminUsers: [],
    payments: [],
    settings: [],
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
          plan_name: params[4],
          monthly_fee: params[5],
          max_customers: params[6],
          max_routers: params[7],
          vpn_client_id: params[8],
          expires_at: params[9]
        };
        state.tenants.push(row);
        return { rows: [row] };
      }
      if (sql.includes("INSERT INTO tenant_settings")) {
        state.settings.push({ tenant_id: params[0], key: "company_name", value: params[1] });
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
  assert.equal(created.tenant.status, "pending_invite");
  assert.match(created.inviteUrl, /^https:\/\/alphafiber\.platform-saas\.com\/accept-tenant-invite\?token=/);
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

  // 4. Daily auto-expiry cron sends 3-day warning & auto-suspends expired tenants
  const sentWarnings = [];
  const cronResult = await runTenantExpiration({
    skipLock: true,
    emailSvc: { async sendEmail(m) { sentWarnings.push(m); return { success: true }; } },
    query: async (sql) => {
      if (sql.includes("INTERVAL '3 days'")) {
        return { rows: [{ id: 8, name: "Warn ISP", slug: "warnisp", owner_email: "warn@isp.com", plan_name: "Basic", expires_at: new Date(Date.now() + 2 * 86400 * 1000).toISOString() }] };
      }
      if (sql.includes("SET expiry_warned_at = NOW()")) return { rows: [] };
      if (sql.includes("SET status = 'suspended'")) return { rows: [{ id: 9, slug: "lateisp", name: "Late ISP" }] };
      return { rows: [] };
    }
  });
  assert.equal(cronResult.warned, 1);
  assert.equal(cronResult.suspended, 1);
  assert.equal(sentWarnings.length, 1);
  assert.equal(sentWarnings[0].to, "warn@isp.com");
});
